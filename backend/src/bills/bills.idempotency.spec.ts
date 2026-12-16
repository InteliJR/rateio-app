import 'reflect-metadata';
import {
  BadRequestException,
  Logger,
  UnprocessableEntityException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { BillStatus, OcrJobStatus } from '@prisma/client';
import { BillsService } from './bills.service';
import {
  IdempotencyOperation,
  hashIdempotentRequest,
  isIdempotencyKeyViolation,
  parseIdempotencyKey,
} from './bill-idempotency';
import { OcrQueueService } from '../ocr/ocr-queue.service';
import { FakeOcrDb } from '../ocr/ocr-fake-db.testing-spec';

/**
 * Idempotência das operações de criar/anexar/reprocessar (cabeçalho Idempotency-Key),
 * contra um banco FALSO em memória (ver ocr-fake-db.testing-spec.ts), com a fila real.
 *
 * O QUE ESTES TESTES PROVAM: a lógica de replay, de conflito (422), de rollback da
 * transação e de "um job por conta" nas operações do BillsService.
 *
 * O QUE NÃO PROVAM (só um Postgres real prova): o índice único real em
 * (userId, key) e o erro P2002 real, a espera da requisição perdedora pelo índice,
 * isolamento de transação e o SQL da migração. A corrida entre duas requisições
 * com a mesma chave é simulada intercalando instruções do banco falso.
 */
describe('BillsService: idempotência (Idempotency-Key, banco falso)', () => {
  const USER = 'user-1';
  const KEY_A = '3f6c1a52-0d1e-4b7e-9a2f-5d6f7a8b9c01';
  const KEY_B = '9b1d5c3e-7a44-4f0e-8c25-1a2b3c4d5e02';
  const IMAGE_1 = 'bills/user-1/foto-1.jpg';
  const IMAGE_2 = 'bills/user-1/foto-2.jpg';

  let db: FakeOcrDb;
  let queue: any;
  let storage: Record<string, jest.Mock>;
  let metrics: Record<string, jest.Mock>;
  let service: BillsService;

  beforeEach(() => {
    // Na Vercel o processamento é disparado por cron; aqui não dispara a fila
    process.env.VERCEL = '1';
    db = new FakeOcrDb();
    metrics = {
      recordOcrQueued: jest.fn(),
      recordOcrStarted: jest.fn(),
      recordOcrCompleted: jest.fn(),
      recordOcrRetry: jest.fn(),
      recordOcrFailed: jest.fn(),
    };
    storage = {
      isOwnedObjectKey: jest.fn().mockReturnValue(true),
      getFileUrl: jest.fn(async (key: string) => `https://img.test/${key}`),
      validateFileType: jest.fn().mockReturnValue(true),
      validateFileSize: jest.fn().mockReturnValue(true),
      uploadFile: jest.fn(async () => ({
        key: IMAGE_2,
        url: `https://img.test/${IMAGE_2}`,
      })),
      deleteFile: jest.fn(async () => undefined),
    };

    const QueueCtor = OcrQueueService as unknown as new (
      ...args: unknown[]
    ) => unknown;
    queue = new QueueCtor(db.client(), {}, metrics, storage);

    const ServiceCtor = BillsService as unknown as new (
      ...args: unknown[]
    ) => BillsService;
    service = new ServiceCtor(db.client(), storage, queue, {});

    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.VERCEL;
  });

  describe('cenário 1: criar conta com imagem', () => {
    it('o mesmo envio com a mesma chave gera 1 conta e 1 job', async () => {
      const first: any = await service.create(
        undefined,
        USER,
        { imageKey: IMAGE_1, establishmentName: 'Bar' } as any,
        KEY_A,
      );
      const second: any = await service.create(
        undefined,
        USER,
        { imageKey: IMAGE_1, establishmentName: 'Bar' } as any,
        KEY_A,
      );

      expect(first.idempotentReplay).toBeUndefined();
      expect(second.idempotentReplay).toBe(true);
      expect(second.id).toBe(first.id);
      expect(db.bills).toHaveLength(1);
      expect(db.jobs).toHaveLength(1);
      expect(db.idempotencyKeys).toHaveLength(1);
      expect(db.idempotencyKeys[0]).toMatchObject({
        userId: USER,
        key: KEY_A,
        operation: 'CREATE_WITH_IMAGE',
        billId: first.id,
        ocrJobId: db.jobs[0].id,
      });
      expect(metrics.recordOcrQueued).toHaveBeenCalledTimes(1);
    });

    it('dois envios simultâneos com a mesma chave geram 1 conta e 1 job', async () => {
      const dto = { imageKey: IMAGE_1 } as any;

      const [a, b]: any[] = await Promise.all([
        service.create(undefined, USER, dto, KEY_A),
        service.create(undefined, USER, dto, KEY_A),
      ]);

      expect(a.id).toBe(b.id);
      expect([a, b].filter((r) => r.idempotentReplay)).toHaveLength(1);
      // A transação perdedora foi desfeita: sem conta nem job órfãos
      expect(db.bills).toHaveLength(1);
      expect(db.jobs).toHaveLength(1);
      expect(db.idempotencyKeys).toHaveLength(1);
      // E a perdedora não conta na métrica: só a vencedora enfileirou de fato
      expect(metrics.recordOcrQueued).toHaveBeenCalledTimes(1);
    });

    it('sem o cabeçalho o comportamento anterior é preservado (uma conta por chamada)', async () => {
      const dto = { imageKey: IMAGE_1 } as any;

      const a: any = await service.create(undefined, USER, dto);
      const b: any = await service.create(undefined, USER, dto);

      expect(a.id).not.toBe(b.id);
      expect(a.idempotentReplay).toBeUndefined();
      expect(db.bills).toHaveLength(2);
      expect(db.jobs).toHaveLength(2);
      expect(db.idempotencyKeys).toHaveLength(0);
    });

    it('a mesma chave com outro payload é recusada com 422 e nada é criado', async () => {
      await service.create(
        undefined,
        USER,
        { imageKey: IMAGE_1 } as any,
        KEY_A,
      );

      await expect(
        service.create(undefined, USER, { imageKey: IMAGE_2 } as any, KEY_A),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);

      expect(db.bills).toHaveLength(1);
      expect(db.jobs).toHaveLength(1);
    });

    it('a chave vale por usuário: outro usuário com a mesma chave cria a própria conta', async () => {
      await service.create(
        undefined,
        USER,
        { imageKey: IMAGE_1 } as any,
        KEY_A,
      );

      const other: any = await service.create(
        undefined,
        'user-2',
        { imageKey: IMAGE_1 } as any,
        KEY_A,
      );

      expect(other.idempotentReplay).toBeUndefined();
      expect(db.bills).toHaveLength(2);
    });

    it('falha ao enfileirar desfaz a conta (mesma transação)', async () => {
      jest.spyOn(queue, 'enqueue').mockRejectedValueOnce(new Error('falha'));

      await expect(
        service.create(undefined, USER, { imageKey: IMAGE_1 } as any, KEY_A),
      ).rejects.toThrow('falha');

      expect(db.bills).toHaveLength(0);
      expect(db.idempotencyKeys).toHaveLength(0);
    });

    it('multipart: consulta a chave ANTES do upload ao S3 e o hash cobre só metadados', async () => {
      const file = { mimetype: 'image/jpeg', size: 1000 } as any;

      const first: any = await service.create(file, USER, {} as any, KEY_A);
      const second: any = await service.create(file, USER, {} as any, KEY_A);

      expect(second.idempotentReplay).toBe(true);
      expect(second.id).toBe(first.id);
      // Replay não envia o arquivo de novo
      expect(storage.uploadFile).toHaveBeenCalledTimes(1);

      // Outro tamanho com a mesma chave: 422 antes de qualquer upload
      await expect(
        service.create(
          { mimetype: 'image/jpeg', size: 2000 } as any,
          USER,
          {} as any,
          KEY_A,
        ),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
      expect(storage.uploadFile).toHaveBeenCalledTimes(1);
    });
  });

  describe('cenário 2: anexar imagem', () => {
    it('com o job RUNNING não altera o job, só aponta a conta para a imagem nova', async () => {
      const bill = db.addBill({
        imageKey: IMAGE_1,
        status: BillStatus.PENDING_OCR,
      });
      const job = db.addJob(bill.id, {
        status: OcrJobStatus.RUNNING,
        attempts: 1,
        lockedAt: new Date(),
        imageKey: IMAGE_1,
      });
      const before = { ...job };

      const result: any = await service.attachUploadedImage(
        bill.id,
        { imageKey: IMAGE_2 },
        USER,
        KEY_A,
      );

      expect(result.imageKey).toBe(IMAGE_2);
      expect(bill.status).toBe(BillStatus.PENDING_OCR);
      expect({ ...job }).toEqual(before);
      expect(db.jobs).toHaveLength(1);
    });

    it('a mesma chave duas vezes enfileira uma vez e devolve a conta no replay', async () => {
      const bill = db.addBill({
        imageKey: IMAGE_1,
        status: BillStatus.REVIEWING,
      });
      db.addJob(bill.id, {
        status: OcrJobStatus.COMPLETED,
        imageKey: IMAGE_1,
        attempts: 1,
      });

      const first: any = await service.attachUploadedImage(
        bill.id,
        { imageKey: IMAGE_2 },
        USER,
        KEY_A,
      );
      const second: any = await service.attachUploadedImage(
        bill.id,
        { imageKey: IMAGE_2 },
        USER,
        KEY_A,
      );

      expect(first.idempotentReplay).toBeUndefined();
      expect(second.idempotentReplay).toBe(true);
      expect(db.jobs).toHaveLength(1);
      expect(db.jobs[0]).toMatchObject({
        status: OcrJobStatus.PENDING,
        attempts: 0,
        imageKey: IMAGE_2,
      });
      expect(metrics.recordOcrQueued).toHaveBeenCalledTimes(1);
    });

    it('a mesma chave em outra operação é recusada com 422', async () => {
      const bill = db.addBill({ imageKey: IMAGE_1 });
      await service.attachUploadedImage(
        bill.id,
        { imageKey: IMAGE_2 },
        USER,
        KEY_A,
      );
      db.addBill({ id: 'bill-ocr-failed', status: BillStatus.OCR_FAILED });

      await expect(
        service.retryOcr('bill-ocr-failed', USER, KEY_A),
      ).rejects.toBeInstanceOf(UnprocessableEntityException);
    });

    it('falha ao enfileirar desfaz a troca de imagem da conta', async () => {
      const bill = db.addBill({
        imageKey: IMAGE_1,
        status: BillStatus.REVIEWING,
      });
      jest.spyOn(queue, 'enqueue').mockRejectedValueOnce(new Error('falha'));

      await expect(
        service.attachUploadedImage(
          bill.id,
          { imageKey: IMAGE_2 },
          USER,
          KEY_A,
        ),
      ).rejects.toThrow('falha');

      expect(bill.imageKey).toBe(IMAGE_1);
      expect(bill.status).toBe(BillStatus.REVIEWING);
      expect(db.idempotencyKeys).toHaveLength(0);
    });
  });

  describe('cenário 6: pedir nova leitura (retryOcr)', () => {
    const seedFailed = () => {
      const bill = db.addBill({
        id: 'bill-failed',
        imageKey: IMAGE_1,
        status: BillStatus.OCR_FAILED,
      });
      const job = db.addJob(bill.id, {
        status: OcrJobStatus.FAILED,
        attempts: 3,
        imageKey: IMAGE_1,
        lastError: 'erro',
      });
      db.addItem(bill.id, { name: 'item parcial' });
      return { bill, job };
    };

    it('dois retryOcr simultâneos geram 1 job', async () => {
      const { bill, job } = seedFailed();

      const results = await Promise.allSettled([
        service.retryOcr(bill.id, USER),
        service.retryOcr(bill.id, USER),
      ]);

      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      const rejected = results.find((r) => r.status === 'rejected') as any;
      expect(rejected.reason).toBeInstanceOf(BadRequestException);
      expect(db.jobs).toHaveLength(1);
      expect(job).toMatchObject({ status: OcrJobStatus.PENDING, attempts: 0 });
      expect(bill.status).toBe(BillStatus.PENDING_OCR);
      expect(db.items).toHaveLength(0);
      expect(metrics.recordOcrQueued).toHaveBeenCalledTimes(1);
    });

    it('dois retryOcr seguidos sem chave: o segundo é recusado e continua 1 job', async () => {
      const { bill } = seedFailed();

      await service.retryOcr(bill.id, USER);
      await expect(service.retryOcr(bill.id, USER)).rejects.toBeInstanceOf(
        BadRequestException,
      );

      expect(db.jobs).toHaveLength(1);
      expect(metrics.recordOcrQueued).toHaveBeenCalledTimes(1);
    });

    it('dois retryOcr seguidos com a mesma chave: o segundo é replay, sem novo job', async () => {
      const { bill } = seedFailed();

      const first: any = await service.retryOcr(bill.id, USER, KEY_B);
      const second: any = await service.retryOcr(bill.id, USER, KEY_B);

      expect(first.idempotentReplay).toBeUndefined();
      expect(second.idempotentReplay).toBe(true);
      expect(db.jobs).toHaveLength(1);
      expect(metrics.recordOcrQueued).toHaveBeenCalledTimes(1);
    });

    it('conta fora de OCR_FAILED continua sendo recusada (regra existente)', async () => {
      const bill = db.addBill({ status: BillStatus.REVIEWING });

      await expect(service.retryOcr(bill.id, USER)).rejects.toBeInstanceOf(
        BadRequestException,
      );
    });
  });

  // Pontos da revisão do #239: P2002 de outra constraint, imagem sem dono no S3 e hash
  // do conteúdo no multipart.
  describe('revisão do #239', () => {
    const WINNER_KEY = 'bills/user-1/vencedora.jpg';
    const sha = (buffer: Buffer) =>
      createHash('sha256').update(buffer).digest('hex');
    const p2002 = (target?: unknown) =>
      Object.assign(new Error('Unique constraint failed'), {
        code: 'P2002',
        ...(target === undefined ? {} : { meta: { target } }),
      });

    // Uma requisição concorrente com a MESMA chave confirma entre a consulta da
    // chave e a transação desta requisição
    const commitWinner = (
      operation: IdempotencyOperation,
      payload: Record<string, string | number | null | undefined>,
      billData: Record<string, unknown> = { imageKey: WINNER_KEY },
    ) => {
      const winner = db.addBill(billData);
      db.idempotencyKeys.push({
        id: 'idem-vencedora',
        userId: USER,
        key: KEY_A,
        operation,
        requestHash: hashIdempotentRequest(operation, payload),
        billId: winner.id,
        ocrJobId: 'job-vencedora',
        createdAt: new Date(),
      });
      return winner;
    };

    describe('ponto 1: só a violação da chave de idempotência vira replay', () => {
      const dto = { imageKey: IMAGE_1 } as any;
      const payload = { imageKey: IMAGE_1, establishmentName: undefined };

      const failEnqueueWith = (error: Error, withWinner: boolean) =>
        jest.spyOn(queue, 'enqueue').mockImplementationOnce(async () => {
          if (withWinner) commitWinner('CREATE_WITH_IMAGE', payload);
          throw error;
        });

      it('P2002 de OUTRA constraint (credit_transactions.idempotencyKey) com a chave já gravada continua sendo erro', async () => {
        failEnqueueWith(p2002(['idempotencyKey']), true);

        await expect(
          service.create(undefined, USER, dto, KEY_A),
        ).rejects.toMatchObject({ code: 'P2002' });
      });

      it('P2002 de outra constraint sem chave gravada continua sendo erro', async () => {
        failEnqueueWith(p2002(['ocrJobId']), false);

        await expect(
          service.create(undefined, USER, dto, KEY_A),
        ).rejects.toMatchObject({ code: 'P2002' });
      });

      it.each([
        ['colunas (userId, key)', ['userId', 'key']],
        ['nome do índice', ['idempotency_keys_userId_key_key']],
        ['nome do índice como texto', 'idempotency_keys_userId_key_key'],
        ['alvo ausente (formato desconhecido)', undefined],
      ])(
        'P2002 com %s é a corrida da chave: devolve o replay',
        async (_n, target) => {
          failEnqueueWith(p2002(target), true);

          const result: any = await service.create(undefined, USER, dto, KEY_A);

          expect(result.idempotentReplay).toBe(true);
          expect(result.imageKey).toBe(WINNER_KEY);
        },
      );
    });

    describe('isIdempotencyKeyViolation', () => {
      it.each([
        [p2002(['userId', 'key']), true],
        [p2002(['key', 'userId']), true],
        [p2002(['idempotency_keys_userId_key_key']), true],
        [p2002('idempotency_keys_pkey'), true],
        [p2002(), true],
        [p2002([]), true],
        [p2002(''), true],
        [p2002({ nome: 'formato estranho' }), true],
        [p2002(['idempotencyKey']), false],
        [p2002(['ocrJobId']), false],
        [p2002(['billId']), false],
        [p2002(['key']), false],
        [p2002(['userId']), false],
        [p2002('credit_transactions_idempotencyKey_key'), false],
        [Object.assign(new Error('x'), { code: 'P2025' }), false],
        [new Error('sem código'), false],
        [null, false],
        ['P2002', false],
        [undefined, false],
      ])('%p -> %p', (error, expected) => {
        expect(isIdempotencyKeyViolation(error)).toBe(expected);
      });
    });

    describe('ponto 3: imagem recém-enviada sem dono é apagada do S3', () => {
      const bytes = Buffer.from('bytes da foto A');
      const file = () =>
        ({
          mimetype: 'image/jpeg',
          size: bytes.length,
          buffer: bytes,
        }) as any;
      const createPayload = {
        establishmentName: undefined,
        mimetype: 'image/jpeg',
        size: bytes.length,
        contentSha256: sha(bytes),
      };

      // O replay de outra requisição vence a corrida enquanto este envio sobe o arquivo
      const replayWinsDuringUpload = () => {
        let winner: any;
        storage.uploadFile.mockImplementationOnce(async () => {
          winner = commitWinner('CREATE_WITH_IMAGE', createPayload);
          return { key: IMAGE_2, url: `https://img.test/${IMAGE_2}` };
        });
        return () => winner;
      };

      it('o replay vence a corrida: devolve a conta da vencedora e apaga a imagem recém-enviada', async () => {
        const winner = replayWinsDuringUpload();

        const result: any = await service.create(
          file(),
          USER,
          {} as any,
          KEY_A,
        );

        expect(result.idempotentReplay).toBe(true);
        expect(result.id).toBe(winner().id);
        expect(storage.deleteFile).toHaveBeenCalledTimes(1);
        expect(storage.deleteFile).toHaveBeenCalledWith(IMAGE_2);
        // Nenhuma conta ficou apontando para a imagem apagada
        expect(db.bills.some((b) => b.imageKey === IMAGE_2)).toBe(false);
      });

      it('envio normal: a imagem fica e nada é apagado', async () => {
        const result: any = await service.create(
          file(),
          USER,
          {} as any,
          KEY_A,
        );

        expect(result.imageKey).toBe(IMAGE_2);
        expect(storage.deleteFile).not.toHaveBeenCalled();
      });

      it('a gravação falha depois do upload: apaga a imagem e propaga o erro original', async () => {
        jest.spyOn(queue, 'enqueue').mockRejectedValueOnce(new Error('falha'));

        await expect(
          service.create(file(), USER, {} as any, KEY_A),
        ).rejects.toThrow('falha');

        expect(storage.deleteFile).toHaveBeenCalledWith(IMAGE_2);
        expect(db.bills).toHaveLength(0);
      });

      it('não apaga uma imagem que alguma conta usa (falha depois de um commit que aconteceu)', async () => {
        db.addBill({ imageKey: IMAGE_2 });
        jest.spyOn(queue, 'enqueue').mockRejectedValueOnce(new Error('falha'));

        await expect(
          service.create(file(), USER, {} as any, KEY_A),
        ).rejects.toThrow('falha');

        expect(storage.deleteFile).not.toHaveBeenCalled();
      });

      it('falha ao apagar do S3 nunca muda a resposta: o replay é devolvido mesmo assim', async () => {
        const winner = replayWinsDuringUpload();
        storage.deleteFile.mockRejectedValueOnce(new Error('S3 fora do ar'));
        jest.spyOn(console, 'warn').mockImplementation();

        const result: any = await service.create(
          file(),
          USER,
          {} as any,
          KEY_A,
        );

        expect(result.idempotentReplay).toBe(true);
        expect(result.id).toBe(winner().id);
        expect(console.warn).toHaveBeenCalledTimes(1);
        // O log leva só o nome do erro, nunca a mensagem
        expect(
          JSON.stringify((console.warn as jest.Mock).mock.calls),
        ).not.toContain('S3 fora do ar');
      });

      it('anexar por multipart (uploadImage): o replay que vence também apaga a imagem recém-enviada', async () => {
        const bill = db.addBill({
          imageKey: IMAGE_1,
          status: BillStatus.REVIEWING,
        });
        storage.uploadFile.mockImplementationOnce(async () => {
          db.idempotencyKeys.push({
            id: 'idem-vencedora',
            userId: USER,
            key: KEY_A,
            operation: 'ATTACH_IMAGE',
            requestHash: hashIdempotentRequest('ATTACH_IMAGE', {
              billId: bill.id,
              mimetype: 'image/jpeg',
              size: bytes.length,
              contentSha256: sha(bytes),
            }),
            billId: bill.id,
            ocrJobId: 'job-vencedora',
            createdAt: new Date(),
          });
          return { key: IMAGE_2, url: `https://img.test/${IMAGE_2}` };
        });

        const result: any = await service.uploadImage(
          bill.id,
          file(),
          USER,
          KEY_A,
        );

        expect(result.idempotentReplay).toBe(true);
        expect(storage.deleteFile).toHaveBeenCalledWith(IMAGE_2);
        expect(bill.imageKey).toBe(IMAGE_1);
      });
    });

    describe('ponto 5: o hash do multipart cobre os bytes da foto', () => {
      const fotoA = Buffer.from('foto A: bytes de uma nota');
      const fotoB = Buffer.from(
        'foto B: bytes de outra nota'.slice(0, fotoA.length),
      );
      const multipart = (buffer?: Buffer) =>
        ({ mimetype: 'image/jpeg', size: fotoA.length, buffer }) as any;

      it('mesmo tipo e tamanho, bytes diferentes: as duas fotos têm o mesmo tamanho', () => {
        // Premissa do teste: o hash só por metadados NÃO as distinguiria
        expect(fotoB.length).toBe(fotoA.length);
        expect(fotoB.equals(fotoA)).toBe(false);
      });

      it('a mesma chave com a MESMA foto é replay, sem novo upload', async () => {
        const first: any = await service.create(
          multipart(fotoA),
          USER,
          {} as any,
          KEY_A,
        );
        const second: any = await service.create(
          multipart(fotoA),
          USER,
          {} as any,
          KEY_A,
        );

        expect(second.idempotentReplay).toBe(true);
        expect(second.id).toBe(first.id);
        expect(storage.uploadFile).toHaveBeenCalledTimes(1);
      });

      it('a mesma chave com OUTRA foto do mesmo tipo e tamanho é 422, antes de qualquer upload', async () => {
        await service.create(multipart(fotoA), USER, {} as any, KEY_A);

        await expect(
          service.create(multipart(fotoB), USER, {} as any, KEY_A),
        ).rejects.toBeInstanceOf(UnprocessableEntityException);

        expect(storage.uploadFile).toHaveBeenCalledTimes(1);
        expect(db.bills).toHaveLength(1);
        expect(storage.deleteFile).not.toHaveBeenCalled();
      });

      it('anexar por multipart: a mesma chave com outra foto também é 422', async () => {
        const bill = db.addBill({
          imageKey: IMAGE_1,
          status: BillStatus.REVIEWING,
        });
        await service.uploadImage(bill.id, multipart(fotoA), USER, KEY_A);

        await expect(
          service.uploadImage(bill.id, multipart(fotoB), USER, KEY_A),
        ).rejects.toBeInstanceOf(UnprocessableEntityException);

        expect(storage.uploadFile).toHaveBeenCalledTimes(1);
      });

      it('sem os bytes (armazenamento em disco) o hash volta a cobrir só os metadados', async () => {
        const first: any = await service.create(
          multipart(undefined),
          USER,
          {} as any,
          KEY_A,
        );
        const second: any = await service.create(
          multipart(undefined),
          USER,
          {} as any,
          KEY_A,
        );

        expect(second.idempotentReplay).toBe(true);
        expect(second.id).toBe(first.id);
      });
    });
  });

  describe('cabeçalho Idempotency-Key', () => {
    it('ausente: sem idempotência', () => {
      expect(parseIdempotencyKey(undefined)).toBeUndefined();
      expect(parseIdempotencyKey('')).toBeUndefined();
    });

    it('UUID válido é aceito (normalizado em minúsculas)', () => {
      expect(parseIdempotencyKey(KEY_A.toUpperCase())).toBe(KEY_A);
    });

    it('valor que não é UUID é recusado com 400', () => {
      expect(() => parseIdempotencyKey('nao-e-uuid')).toThrow(
        BadRequestException,
      );
    });
  });
});
