import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { BillStatus, OcrJobStatus } from '@prisma/client';
import { BillsService } from '../bills/bills.service';
import { OcrQueueService } from './ocr-queue.service';
import { FakeOcrDb, deferred, flush } from './ocr-fake-db.testing-spec';

/**
 * Ligação da fila de OCR com o ledger de créditos (reserva, renovação, consumo e
 * devolução), contra um banco FALSO em memória (ver ocr-fake-db.testing-spec.ts).
 *
 * Estes testes são a rede de proteção contra apagar a ligação com o ledger sem
 * perceber: a idempotência reescreveu o enqueue, o claim e a falha final, e cada
 * cenário da ligação original continua valendo na estrutura nova.
 *
 * O QUE PROVAM: quando cada chamada ao ledger acontece (e quando NÃO acontece), com a
 * guarda de execução, a troca de imagem e as transações do BillsService.
 *
 * O QUE NÃO PROVAM (só um Postgres real prova): o bloqueio da linha do usuário
 * (FOR UPDATE) contra a chave estrangeira da conta, que é o motivo de a reserva rodar
 * DEPOIS do commit; a corrida real entre processadores; o ledger em si (ver
 * credits.service.spec.ts).
 */
describe('OcrQueueService e créditos (ligação com o ledger, banco falso)', () => {
  const USER = 'user-1';
  const OLD_KEY = 'bills/user-1/old.jpg';
  const NEW_KEY = 'bills/user-1/new.jpg';
  const KEY_A = '3f6c1a52-0d1e-4b7e-9a2f-5d6f7a8b9c01';

  let db: FakeOcrDb;
  let client: any;
  let credits: Record<string, jest.Mock | number>;
  let metrics: Record<string, jest.Mock>;
  let ocrService: { processImage: jest.Mock };
  let queue: any;

  const okResult = (name = 'Item') => ({
    rawText: 'texto bruto de teste suficientemente longo',
    establishmentName: 'Bar do Teste',
    totalAmount: 10,
    items: [
      {
        name,
        quantity: 1,
        measurementUnit: 'UNIT',
        unitPrice: 10,
        totalPrice: 10,
      },
    ],
  });

  const build = (enforced: boolean, env: Record<string, string> = {}) => {
    process.env.CREDITS_ENFORCEMENT_ENABLED = enforced ? 'true' : 'false';
    // Uma execução por chamada de processPendingJobs, para o teste controlar cada passo
    process.env.OCR_QUEUE_MAX_JOBS_PER_RUN = '1';
    process.env.OCR_QUEUE_RETRY_DELAY_MS = '0';
    delete process.env.OCR_QUEUE_MAX_ATTEMPTS;
    Object.assign(process.env, env);

    client = db.client();
    const Ctor = OcrQueueService as unknown as new (
      ...args: unknown[]
    ) => unknown;
    queue = new Ctor(
      client,
      ocrService,
      metrics,
      { isUsingS3: () => false, getSignedUrl: jest.fn() },
      credits,
    );
  };

  const seed = (jobData: Record<string, unknown> = {}) => {
    const bill = db.addBill({ imageKey: OLD_KEY });
    const job = db.addJob(bill.id, { imageKey: OLD_KEY, ...jobData });
    return { bill, job };
  };

  const reserve = () => credits.reserve as jest.Mock;
  const renew = () => credits.renewReservation as jest.Mock;
  const consume = () => credits.consume as jest.Mock;
  const release = () => credits.release as jest.Mock;

  beforeEach(() => {
    process.env.VERCEL = '1';
    db = new FakeOcrDb();
    ocrService = { processImage: jest.fn() };
    credits = {
      reserve: jest.fn().mockResolvedValue({ reserved: true }),
      renewReservation: jest.fn().mockResolvedValue(true),
      reservationTtl: 15 * 60 * 1000,
      consume: jest.fn().mockResolvedValue(undefined),
      release: jest.fn().mockResolvedValue(undefined),
      releaseExpired: jest.fn().mockResolvedValue(0),
    };
    metrics = {
      recordOcrQueued: jest.fn(),
      recordOcrStarted: jest.fn(),
      recordOcrCompleted: jest.fn(),
      recordOcrRetry: jest.fn(),
      recordOcrFailed: jest.fn(),
    };
    jest.spyOn(Logger.prototype, 'log').mockImplementation();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
    build(true);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.CREDITS_ENFORCEMENT_ENABLED;
    delete process.env.OCR_QUEUE_MAX_JOBS_PER_RUN;
    delete process.env.OCR_QUEUE_RETRY_DELAY_MS;
    delete process.env.OCR_QUEUE_MAX_ATTEMPTS;
    delete process.env.VERCEL;
  });

  describe('reserva ao enfileirar (sem transação)', () => {
    it('reserva um crédito ao enfileirar quando a cobrança está ligada', async () => {
      const bill = db.addBill({ imageKey: OLD_KEY });

      const { job, enqueued } = await queue.enqueue(bill.id, USER);

      expect(enqueued).toBe(true);
      expect(reserve()).toHaveBeenCalledTimes(1);
      expect(reserve()).toHaveBeenCalledWith(USER, job.id);
      expect(metrics.recordOcrQueued).toHaveBeenCalledTimes(1);
    });

    it('não toca no ledger enquanto a cobrança está desligada', async () => {
      build(false);
      const bill = db.addBill({ imageKey: OLD_KEY });

      await queue.enqueue(bill.id, USER);

      expect(reserve()).not.toHaveBeenCalled();
      expect(db.jobs).toHaveLength(1);
    });

    it('propaga a falta de saldo em vez de enfileirar silenciosamente', async () => {
      reserve().mockRejectedValue(new Error('Créditos insuficientes'));
      const bill = db.addBill({ imageKey: OLD_KEY });

      await expect(queue.enqueue(bill.id, USER)).rejects.toThrow(
        'Créditos insuficientes',
      );
    });

    it('recriar um job FAILED reserva de novo (é trabalho novo)', async () => {
      const bill = db.addBill({ imageKey: OLD_KEY });
      const failed = db.addJob(bill.id, {
        status: OcrJobStatus.FAILED,
        imageKey: OLD_KEY,
      });

      const { job, enqueued } = await queue.enqueue(bill.id, USER);

      expect(enqueued).toBe(true);
      expect(job.id).toBe(failed.id);
      expect(reserve()).toHaveBeenCalledWith(USER, failed.id);
    });

    it('job RUNNING ativo não é trabalho novo: não reserva nem conta', async () => {
      const bill = db.addBill({ imageKey: OLD_KEY });
      db.addJob(bill.id, {
        status: OcrJobStatus.RUNNING,
        attempts: 1,
        imageKey: OLD_KEY,
      });

      const { enqueued } = await queue.enqueue(bill.id, USER);

      expect(enqueued).toBe(false);
      expect(reserve()).not.toHaveBeenCalled();
      expect(metrics.recordOcrQueued).not.toHaveBeenCalled();
    });
  });

  describe('reserva ao enfileirar (dentro de uma transação)', () => {
    it('com transação não reserva nem conta dentro dela: quem chama faz depois do commit', async () => {
      const bill = db.addBill({ imageKey: OLD_KEY });

      const { job, enqueued } = await queue.enqueue(bill.id, USER, {
        tx: db.client(),
      });

      expect(enqueued).toBe(true);
      expect(reserve()).not.toHaveBeenCalled();
      expect(metrics.recordOcrQueued).not.toHaveBeenCalled();

      await queue.reserveCredit(USER, job.id);
      queue.recordEnqueued();

      expect(reserve()).toHaveBeenCalledWith(USER, job.id);
      expect(metrics.recordOcrQueued).toHaveBeenCalledTimes(1);
    });

    it('reserveCredit com a cobrança desligada não chama o ledger', async () => {
      build(false);

      await queue.reserveCredit(USER, 'job-1');

      expect(reserve()).not.toHaveBeenCalled();
    });
  });

  describe('BillsService: a reserva vem DEPOIS do commit', () => {
    let service: BillsService;

    const buildBills = (enforced: boolean) => {
      build(enforced);
      const storage = {
        isOwnedObjectKey: jest.fn().mockReturnValue(true),
        getFileUrl: jest.fn(async (key: string) => `https://img.test/${key}`),
      };
      const ServiceCtor = BillsService as unknown as new (
        ...args: unknown[]
      ) => BillsService;
      service = new ServiceCtor(client, storage, queue, {});
    };

    it('criar conta com imagem reserva uma vez, com o id do trabalho criado', async () => {
      buildBills(true);

      await service.create(undefined, USER, { imageKey: OLD_KEY } as any);

      expect(db.jobs).toHaveLength(1);
      expect(reserve()).toHaveBeenCalledTimes(1);
      expect(reserve()).toHaveBeenCalledWith(USER, db.jobs[0].id);
      expect(metrics.recordOcrQueued).toHaveBeenCalledTimes(1);
    });

    it('corrida de chave de idempotência: só a vencedora reserva (a perdedora sofre rollback)', async () => {
      buildBills(true);
      const dto = { imageKey: OLD_KEY } as any;

      await Promise.all([
        service.create(undefined, USER, dto, KEY_A),
        service.create(undefined, USER, dto, KEY_A),
      ]);

      expect(db.bills).toHaveLength(1);
      expect(db.jobs).toHaveLength(1);
      expect(reserve()).toHaveBeenCalledTimes(1);
      expect(reserve()).toHaveBeenCalledWith(USER, db.jobs[0].id);
    });

    it('replay da mesma chave não reserva de novo', async () => {
      buildBills(true);
      const dto = { imageKey: OLD_KEY } as any;

      await service.create(undefined, USER, dto, KEY_A);
      const second: any = await service.create(undefined, USER, dto, KEY_A);

      expect(second.idempotentReplay).toBe(true);
      expect(reserve()).toHaveBeenCalledTimes(1);
    });

    it('anexar imagem nova a uma conta já lida reserva o trabalho recriado', async () => {
      buildBills(true);
      const bill = db.addBill({
        imageKey: OLD_KEY,
        status: BillStatus.REVIEWING,
      });
      const job = db.addJob(bill.id, {
        status: OcrJobStatus.COMPLETED,
        imageKey: OLD_KEY,
      });

      await service.attachUploadedImage(
        bill.id,
        { imageKey: NEW_KEY } as any,
        USER,
      );

      expect(reserve()).toHaveBeenCalledTimes(1);
      expect(reserve()).toHaveBeenCalledWith(USER, job.id);
    });

    it('pedir nova leitura (retryOcr) reserva o trabalho recriado', async () => {
      buildBills(true);
      const bill = db.addBill({
        imageKey: OLD_KEY,
        status: BillStatus.OCR_FAILED,
      });
      const job = db.addJob(bill.id, {
        status: OcrJobStatus.FAILED,
        imageKey: OLD_KEY,
      });

      await service.retryOcr(bill.id, USER);

      expect(reserve()).toHaveBeenCalledTimes(1);
      expect(reserve()).toHaveBeenCalledWith(USER, job.id);
    });

    it('[CARACTERIZAÇÃO] sem saldo o erro sobe DEPOIS do commit: a conta e o job já existem (corrigido pelo #245, que reserva na transação)', async () => {
      buildBills(true);
      reserve().mockRejectedValue(new Error('Créditos insuficientes'));

      await expect(
        service.create(undefined, USER, { imageKey: OLD_KEY } as any),
      ).rejects.toThrow('Créditos insuficientes');

      expect(db.bills).toHaveLength(1);
      expect(db.jobs).toHaveLength(1);
    });

    it('com a cobrança desligada não reserva', async () => {
      buildBills(false);

      await service.create(undefined, USER, { imageKey: OLD_KEY } as any);

      expect(db.jobs).toHaveLength(1);
      expect(reserve()).not.toHaveBeenCalled();
    });
  });

  describe('renovação da reserva ao reivindicar o trabalho', () => {
    it('adia o vencimento quando a cobrança está ligada, e o claim devolve o token da execução', async () => {
      const { job } = seed();

      const claimed = await queue.claimNextJob();

      expect(renew()).toHaveBeenCalledWith(job.id);
      expect(claimed).toMatchObject({
        id: job.id,
        attempts: 0,
        claimToken: 1,
        imageKey: OLD_KEY,
      });
    });

    it('não toca na reserva quando a cobrança está desligada', async () => {
      build(false);
      seed();

      await queue.claimNextJob();

      expect(renew()).not.toHaveBeenCalled();
    });

    it('não renova quando a reivindicação perde a corrida', async () => {
      seed();
      jest.spyOn(client.ocrJob, 'update').mockRejectedValueOnce(
        Object.assign(new Error('Record to update not found.'), {
          code: 'P2025',
        }),
      );

      const claimed = await queue.claimNextJob();

      expect(claimed).toBeNull();
      expect(renew()).not.toHaveBeenCalled();
    });
  });

  describe('consumo ao salvar o resultado', () => {
    it('consome o crédito só quando a leitura é salva', async () => {
      const { bill, job } = seed();
      ocrService.processImage.mockResolvedValue(okResult());

      await queue.processPendingJobs();

      expect(bill.status).toBe(BillStatus.REVIEWING);
      expect(consume()).toHaveBeenCalledTimes(1);
      expect(consume()).toHaveBeenCalledWith(job.id);
    });

    it('resultado descartado por execução obsoleta não consome (só a execução dona consome, uma vez)', async () => {
      const { job } = seed();
      const gateA = deferred<any>();
      const gateB = deferred<any>();
      ocrService.processImage
        .mockReturnValueOnce(gateA.promise)
        .mockReturnValueOnce(gateB.promise);

      const runA = queue.processPendingJobs();
      await flush();
      // O lock de A vence e B reivindica o job
      job.lockedAt = new Date(Date.now() - 10 * 60 * 1000);
      const runB = queue.processPendingJobs();
      await flush();

      gateB.resolve(okResult('Resultado B'));
      await runB;
      gateA.resolve(okResult('Resultado A'));
      await runA;

      expect(consume()).toHaveBeenCalledTimes(1);
      expect(consume()).toHaveBeenCalledWith(job.id);
    });
  });

  describe('devolução na falha definitiva', () => {
    it('falha final libera o crédito com o id do trabalho', async () => {
      build(true, { OCR_QUEUE_MAX_ATTEMPTS: '1' });
      const { bill, job } = seed();
      ocrService.processImage.mockRejectedValue(new Error('falha do provedor'));

      await queue.processPendingJobs();

      expect(job.status).toBe(OcrJobStatus.FAILED);
      expect(bill.status).toBe(BillStatus.OCR_FAILED);
      expect(release()).toHaveBeenCalledTimes(1);
      expect(release()).toHaveBeenCalledWith(
        job.id,
        expect.stringContaining('Falha na leitura'),
      );
    });

    it('falha com retentativa pendente NÃO libera (a leitura ainda pode dar certo)', async () => {
      const { job } = seed();
      ocrService.processImage.mockRejectedValue(new Error('falha transitória'));

      await queue.processPendingJobs();

      expect(job.status).toBe(OcrJobStatus.PENDING);
      expect(release()).not.toHaveBeenCalled();
    });

    it('falha tardia de uma execução obsoleta NÃO libera (a execução dona continua)', async () => {
      build(true, { OCR_QUEUE_MAX_ATTEMPTS: '1' });
      const { job } = seed();
      const gateA = deferred<any>();
      const gateB = deferred<any>();
      ocrService.processImage
        .mockReturnValueOnce(gateA.promise)
        .mockReturnValueOnce(gateB.promise);

      const runA = queue.processPendingJobs();
      await flush();
      job.lockedAt = new Date(Date.now() - 10 * 60 * 1000);
      const runB = queue.processPendingJobs();
      await flush();

      // A falha de forma definitiva, mas já perdeu o job para B
      gateA.reject(new Error('falha tardia de A'));
      await runA;

      expect(release()).not.toHaveBeenCalled();
      expect(job.status).toBe(OcrJobStatus.RUNNING);

      gateB.resolve(okResult('Resultado B'));
      await runB;
      expect(consume()).toHaveBeenCalledTimes(1);
      expect(release()).not.toHaveBeenCalled();
    });

    it('falha final de uma imagem antiga reenfileira a nova e NÃO libera (a mesma reserva continua)', async () => {
      build(true, { OCR_QUEUE_MAX_ATTEMPTS: '1' });
      const { bill, job } = seed();
      const gate = deferred<any>();
      ocrService.processImage.mockReturnValueOnce(gate.promise);

      const run = queue.processPendingJobs();
      await flush();
      // A conta passa a apontar para a imagem nova enquanto a antiga é lida
      bill.imageKey = NEW_KEY;
      bill.imageUrl = 'https://img.test/new.jpg';
      gate.reject(new Error('falha da imagem antiga'));
      await run;

      expect(job).toMatchObject({
        status: OcrJobStatus.PENDING,
        attempts: 0,
        imageKey: NEW_KEY,
      });
      expect(bill.status).toBe(BillStatus.PENDING_OCR);
      expect(release()).not.toHaveBeenCalled();
    });

    it('falha ao devolver o crédito não muda o desfecho, e o log leva só o nome do erro', async () => {
      build(true, { OCR_QUEUE_MAX_ATTEMPTS: '1' });
      const { bill, job } = seed();
      ocrService.processImage.mockRejectedValue(new Error('falha do provedor'));
      release().mockRejectedValue(new Error('URL assinada secreta no erro'));

      await expect(queue.processPendingJobs()).resolves.toBeDefined();

      expect(job.status).toBe(OcrJobStatus.FAILED);
      expect(bill.status).toBe(BillStatus.OCR_FAILED);
      const logged = (Logger.prototype.error as jest.Mock).mock.calls
        .map(([message]) => String(message))
        .filter((message) => message.includes('CREDIT_RELEASE_FAILED'));
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain(job.id);
      expect(logged[0]).not.toContain('secreta');
    });
  });

  it('com a cobrança desligada, sucesso e falha final não tocam no ledger', async () => {
    build(false, { OCR_QUEUE_MAX_ATTEMPTS: '1' });
    seed();
    seed();
    ocrService.processImage
      .mockResolvedValueOnce(okResult())
      .mockRejectedValueOnce(new Error('falha do provedor'));

    await queue.processPendingJobs();
    await queue.processPendingJobs();

    expect(reserve()).not.toHaveBeenCalled();
    expect(renew()).not.toHaveBeenCalled();
    expect(consume()).not.toHaveBeenCalled();
    expect(release()).not.toHaveBeenCalled();
  });

  describe('aviso de subida: prazo da reserva x pior caso da fila', () => {
    // Os padrões da fila: 3 tentativas x 120 s de lock + 2 esperas de 30 s = 420 s
    const construir = (reservationTtl: number) => {
      delete process.env.OCR_QUEUE_MAX_ATTEMPTS;
      delete process.env.OCR_QUEUE_LOCK_TIMEOUT_MS;
      process.env.OCR_QUEUE_RETRY_DELAY_MS = '30000';
      const Ctor = OcrQueueService as unknown as new (
        ...args: unknown[]
      ) => any;
      return new Ctor({}, {}, {}, {}, { reservationTtl });
    };

    it('com os padrões (pior caso de 7 min contra 15 min) não avisa', () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      construir(15 * 60 * 1000).onModuleInit();

      expect(warn).not.toHaveBeenCalled();
    });

    it('prazo menor que o pior caso avisa uma vez, com os dois valores', () => {
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();

      construir(60 * 1000).onModuleInit();

      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('60000ms');
      expect(String(warn.mock.calls[0][0])).toContain('420000ms');
    });
  });

  describe('devolução de reservas expiradas no ciclo da fila', () => {
    const prismaSemTrabalho = () => ({
      ocrJob: {
        updateMany: jest.fn().mockResolvedValue({ count: 0 }),
        findFirst: jest.fn().mockResolvedValue(null),
        findMany: jest.fn().mockResolvedValue([{ id: 'job-ativo' }]),
      },
    });

    it('devolve as vencidas a cada ciclo, pulando trabalhos na fila ou rodando', async () => {
      prisma = prismaSemTrabalho();
      const service = buildService(true);

      await service.processPendingJobs();

      expect(credits.releaseExpired).toHaveBeenCalledTimes(1);
      const stillActive = credits.releaseExpired.mock.calls[0][0];
      const ativos = await stillActive(['job-ativo', 'job-perdido']);

      expect(ativos).toEqual(new Set(['job-ativo']));
      expect(prisma.ocrJob.findMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['job-ativo', 'job-perdido'] },
          status: { in: ['PENDING', 'RUNNING'] },
        },
        select: { id: true },
      });
    });

    it('não devolve a reserva de uma releitura em andamento (chave id:n)', async () => {
      prisma = prismaSemTrabalho();
      const service = buildService(true);

      await service.processPendingJobs();
      const stillActive = credits.releaseExpired.mock.calls[0][0];
      const ativos = await stillActive([
        'job-ativo:2',
        'job-perdido:3',
        'job-ativo:2',
      ]);

      expect(ativos).toEqual(new Set(['job-ativo:2']));
      expect(prisma.ocrJob.findMany).toHaveBeenCalledWith({
        where: {
          id: { in: ['job-ativo', 'job-perdido'] },
          status: { in: ['PENDING', 'RUNNING'] },
        },
        select: { id: true },
      });
    });

    it('não toca no ledger enquanto a cobrança está desligada', async () => {
      prisma = prismaSemTrabalho();
      const service = buildService(false);

      await service.processPendingJobs();

      expect(credits.releaseExpired).not.toHaveBeenCalled();
    });

    it('uma falha ao devolver não impede a fila de rodar', async () => {
      prisma = prismaSemTrabalho();
      credits.releaseExpired.mockRejectedValue(new Error('banco fora'));
      const service = buildService(true);

      await expect(service.processPendingJobs()).resolves.toEqual({
        processed: 0,
        activeWorkers: 0,
      });
      expect(prisma.ocrJob.findFirst).toHaveBeenCalled();
    });
  });
});
