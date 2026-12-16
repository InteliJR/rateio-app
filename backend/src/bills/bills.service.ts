import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
} from '@nestjs/common';
import { createHash } from 'crypto';
import { PrismaService } from '../prisma/prisma.service';
import { StorageService } from '../storage/storage.service';
import { OcrQueueService } from '../ocr/ocr-queue.service';
import {
  IDEMPOTENCY_OPERATIONS,
  IdempotencyOperation,
  findIdempotentReplay,
  hashIdempotentRequest,
  isIdempotencyKeyViolation,
} from './bill-idempotency';
import { CreateBillDto } from './dto/create-bill.dto';
import { UpdateBillDto } from './dto/update-bill.dto';
import { FinalizeBillDto } from './dto/finalize-bill.dto';
import {
  AttachUploadedImageDto,
  PresignedUploadDto,
} from './dto/presigned-upload.dto';
import { CreateBillItemDto } from './dto/create-bill-item.dto';
import { UpdateBillItemDto } from './dto/update-bill-item.dto';
import { BatchUpdateBillItemsDto } from './dto/update-bill.dto';
import { FeesService } from '../fees/fees.service';
import { CreateFeeDto } from '../fees/dto/create-fee.dto';
import { BillStatus, MeasurementUnit, Prisma } from '@prisma/client';

// Campos permitidos para ordenação
export type BillSortField = 'createdAt' | 'totalAmount';
export type SortOrder = 'asc' | 'desc';

// Interface para filtros de busca
export interface BillFilters {
  status?: BillStatus;
  startDate?: Date;
  endDate?: Date;
  search?: string;
  sortBy?: BillSortField;
  sortOrder?: SortOrder;
}

const round2 = (value: number) => Math.round(value * 100) / 100;

const parseSelectedParticipantIds = (description?: string | null): string[] => {
  if (!description) return [];

  try {
    const parsed = JSON.parse(description);
    if (
      parsed &&
      typeof parsed === 'object' &&
      Array.isArray(parsed.selectedParticipantIds)
    ) {
      return parsed.selectedParticipantIds.filter(
        (value: unknown): value is string => typeof value === 'string',
      );
    }
  } catch {
    return [];
  }

  return [];
};

const distributeEvenly = (total: number, participantIds: string[]) => {
  if (participantIds.length === 0 || total <= 0) {
    return {} as Record<string, number>;
  }

  const baseShare = round2(total / participantIds.length);
  const distribution: Record<string, number> = {};

  participantIds.forEach((participantId, index) => {
    distribution[participantId] =
      index === participantIds.length - 1
        ? round2(total - baseShare * (participantIds.length - 1))
        : baseShare;
  });

  return distribution;
};

const distributeProportionally = (
  total: number,
  participantTotals: Record<string, number>,
) => {
  const participantIds = Object.keys(participantTotals).filter(
    (participantId) => participantTotals[participantId] > 0,
  );

  if (participantIds.length === 0 || total <= 0) {
    return {} as Record<string, number>;
  }

  let allocated = 0;
  const distribution: Record<string, number> = {};

  participantIds.forEach((participantId, index) => {
    const participantSubtotal = participantTotals[participantId];
    const amount =
      index === participantIds.length - 1
        ? round2(total - allocated)
        : round2(
            participantSubtotal *
              (total /
                Object.values(participantTotals).reduce(
                  (acc, value) => acc + value,
                  0,
                )),
          );

    distribution[participantId] = amount;
    allocated = round2(allocated + amount);
  });

  return distribution;
};

const buildFeeDistribution = (
  fee: {
    type: string;
    value: number | string | Prisma.Decimal;
    description?: string | null;
  },
  participantTotals: Record<string, number>,
  participantIds: string[],
) => {
  if (fee.type === 'SERVICE_PERCENTAGE') {
    const selectedParticipantIds = parseSelectedParticipantIds(
      fee.description,
    ).filter(
      (participantId) =>
        participantIds.includes(participantId) &&
        participantTotals[participantId] > 0,
    );
    const feePayers =
      selectedParticipantIds.length > 0
        ? selectedParticipantIds
        : participantIds.filter(
            (participantId) => participantTotals[participantId] > 0,
          );
    const selectedParticipantTotals = feePayers.reduce<Record<string, number>>(
      (acc, participantId) => {
        acc[participantId] = participantTotals[participantId] ?? 0;
        return acc;
      },
      {},
    );
    const subtotal = Object.values(selectedParticipantTotals).reduce(
      (acc, value) => acc + value,
      0,
    );
    const total = round2(subtotal * (Number(fee.value) / 100));
    return distributeProportionally(total, selectedParticipantTotals);
  }

  const selectedParticipantIds = parseSelectedParticipantIds(
    fee.description,
  ).filter((participantId) => participantIds.includes(participantId));
  const feePayers =
    selectedParticipantIds.length > 0 ? selectedParticipantIds : participantIds;

  return distributeEvenly(round2(Number(fee.value)), feePayers);
};

type IdempotencyContext = {
  key: string;
  operation: IdempotencyOperation;
  requestHash: string;
};

@Injectable()
export class BillsService {
  constructor(
    private prisma: PrismaService,
    private storage: StorageService,
    private ocrQueue: OcrQueueService,
    private feesService: FeesService,
  ) {}

  private triggerOcrProcessing() {
    if (process.env.VERCEL) {
      return;
    }

    void this.ocrQueue.processPendingJobs().catch((error) => {
      console.error(
        '[BillsService] Falha ao disparar processamento OCR:',
        error,
      );
    });
  }

  /**
   * Chamado DEPOIS do commit da transação que enfileirou a leitura. Só aqui a leitura
   * existe de fato: registrar a métrica dentro da transação contaria também a
   * perdedora de uma corrida de chave de idempotência, que sofre rollback.
   *
   * A reserva do crédito (com a cobrança ligada) também vem aqui, fora da transação,
   * como sempre foi: ela trava a linha do usuário (FOR UPDATE), que a transação da
   * conta já segura pela chave estrangeira. Sem saldo, o erro sobe como antes.
   */
  private async onEnqueueCommitted(userId: string, jobId: string) {
    this.ocrQueue.recordEnqueued();
    await this.ocrQueue.reserveCredit(userId, jobId);
    this.triggerOcrProcessing();
  }

  /** SHA-256 dos bytes da foto enviada; sem o buffer (armazenamento em disco), não há hash. */
  private hashContent(file: Express.Multer.File): string | undefined {
    return file.buffer
      ? createHash('sha256').update(file.buffer).digest('hex')
      : undefined;
  }

  /**
   * Roda a gravação que usa uma imagem RECÉM-ENVIADA ao S3 e, se nenhuma conta ficar
   * apontando para ela, apaga o arquivo: ou o replay de uma chave venceu a corrida (a
   * conta devolvida aponta para a imagem da vencedora), ou a gravação falhou. Sem isso o
   * arquivo ficaria no bucket sem dono: custo de armazenamento silencioso a cada
   * reenvio por timeout.
   */
  private async discardUploadIfUnused<T extends { imageKey: string | null }>(
    imageKey: string,
    save: () => Promise<T>,
  ): Promise<T> {
    let result: T;

    try {
      result = await save();
    } catch (error) {
      await this.deleteUploadIfUnused(imageKey);
      throw error;
    }

    if (result.imageKey !== imageKey) {
      await this.deleteUploadIfUnused(imageKey);
    }

    return result;
  }

  /**
   * Melhor esforço: uma falha aqui nunca muda a resposta ao usuário, só deixa o arquivo
   * para uma limpeza futura. Antes de apagar, confere que nenhuma conta aponta para ele
   * (a gravação pode ter falhado depois de um commit que na verdade aconteceu).
   */
  private async deleteUploadIfUnused(imageKey: string): Promise<void> {
    try {
      const inUse = await this.prisma.bill.count({ where: { imageKey } });

      if (inUse === 0) {
        await this.storage.deleteFile(imageKey);
      }
    } catch (error) {
      // Só o nome do erro: a mensagem pode citar a chave do arquivo
      console.warn(
        '[BillsService] Não foi possível apagar a imagem sem dono do S3:',
        error instanceof Error ? error.name : 'erro desconhecido',
      );
    }
  }

  async createImageUploadUrl(userId: string, dto: PresignedUploadDto) {
    return this.storage.createPresignedUploadUrl(
      'bills',
      userId,
      dto.filename,
      dto.mimeType,
      dto.size,
    );
  }

  /**
   * Replay de uma operação idempotente: devolve a conta atual quando a chave já foi
   * usada com a mesma requisição (422 se foi usada com outra). Sem chave, não faz nada.
   */
  private async replayIdempotent(
    userId: string,
    idempotency: IdempotencyContext | undefined,
  ) {
    if (!idempotency) {
      return null;
    }

    const record = await findIdempotentReplay(
      this.prisma,
      userId,
      idempotency.key,
      idempotency.operation,
      idempotency.requestHash,
    );

    if (!record) {
      return null;
    }

    const bill = await this.prisma.bill.findUnique({
      where: { id: record.billId },
    });

    if (!bill) {
      return null;
    }

    return {
      ...bill,
      message: 'Requisição repetida: resultado anterior devolvido.',
      idempotentReplay: true,
    };
  }

  // Duas requisições simultâneas com a mesma chave: a perdedora recebe violação de
  // unicidade, e então devolve o resultado da vencedora.
  private async resolveIdempotentConflict(
    error: unknown,
    userId: string,
    idempotency: IdempotencyContext | undefined,
  ) {
    // Só a violação da CHAVE de idempotência vale como corrida: outra constraint única
    // (por exemplo a da reserva de crédito) é um erro e não pode virar "replay".
    if (idempotency && isIdempotencyKeyViolation(error)) {
      const replay = await this.replayIdempotent(userId, idempotency);
      if (replay) {
        return replay;
      }
    }

    throw error;
  }

  private buildIdempotency(
    key: string | undefined,
    operation: IdempotencyOperation,
    payload: Record<string, string | number | null | undefined>,
  ): IdempotencyContext | undefined {
    if (!key) {
      return undefined;
    }

    return {
      key,
      operation,
      requestHash: hashIdempotentRequest(operation, payload),
    };
  }

  // Cria a conta, o job e o registro da chave na mesma transação
  private async createBillWithImage(
    userId: string,
    image: { imageUrl: string; imageKey: string },
    establishmentName: string | undefined,
    idempotency: IdempotencyContext | undefined,
  ) {
    let created: {
      bill: Prisma.BillGetPayload<object>;
      enqueued: boolean;
      jobId: string;
    };

    try {
      created = await this.prisma.$transaction(async (tx) => {
        const bill = await tx.bill.create({
          data: {
            userId,
            imageUrl: image.imageUrl,
            imageKey: image.imageKey,
            status: BillStatus.PENDING_OCR,
            establishmentName,
          },
        });

        const { job, enqueued } = await this.ocrQueue.enqueue(bill.id, userId, {
          imageKey: image.imageKey,
          tx,
        });

        if (idempotency) {
          await tx.idempotencyKey.create({
            data: {
              userId,
              key: idempotency.key,
              operation: idempotency.operation,
              requestHash: idempotency.requestHash,
              billId: bill.id,
              ocrJobId: job.id,
            },
          });
        }

        return { bill, enqueued, jobId: job.id };
      });
    } catch (error) {
      return this.resolveIdempotentConflict(error, userId, idempotency);
    }

    if (created.enqueued) {
      await this.onEnqueueCommitted(userId, created.jobId);
    }

    return {
      ...created.bill,
      message: 'Conta criada. OCR enfileirado para processamento.',
    };
  }

  private async enqueueUploadedImageBill(
    userId: string,
    imageKey: string,
    establishmentName?: string,
    idempotencyKey?: string,
  ) {
    if (!this.storage.isOwnedObjectKey(imageKey, 'bills', userId)) {
      throw new BadRequestException(
        'Chave de imagem invalida para este usuario.',
      );
    }

    const idempotency = this.buildIdempotency(
      idempotencyKey,
      IDEMPOTENCY_OPERATIONS.CREATE_WITH_IMAGE,
      { imageKey, establishmentName },
    );
    const replay = await this.replayIdempotent(userId, idempotency);
    if (replay) {
      return replay;
    }

    const imageUrl = await this.storage.getFileUrl(imageKey);

    return this.createBillWithImage(
      userId,
      { imageUrl, imageKey },
      establishmentName,
      idempotency,
    );
  }

  /**
   * Criar conta com upload de imagem e OCR
   */
  async create(
    file: Express.Multer.File | undefined,
    userId: string,
    createBillDto: CreateBillDto,
    idempotencyKey?: string,
  ) {
    if (createBillDto.imageKey) {
      return this.enqueueUploadedImageBill(
        userId,
        createBillDto.imageKey,
        createBillDto.establishmentName,
        idempotencyKey,
      );
    }

    // Se tiver arquivo, fluxo normal de OCR
    if (file) {
      // 1. Validar arquivo
      if (!this.storage.validateFileType(file.mimetype)) {
        throw new BadRequestException(
          'Apenas imagens são permitidas (JPEG, PNG, WebP)',
        );
      }

      if (!this.storage.validateFileSize(file.size)) {
        throw new BadRequestException('Tamanho máximo: 10MB');
      }

      // 2. Consultar a chave ANTES do upload ao S3 (evita enviar o arquivo de novo).
      // O hash cobre os metadados (nome do estabelecimento, tipo e tamanho) e o SHA-256
      // dos bytes: a mesma chave com a mesma foto é replay, com outra foto é 422.
      const idempotency = this.buildIdempotency(
        idempotencyKey,
        IDEMPOTENCY_OPERATIONS.CREATE_WITH_IMAGE,
        {
          establishmentName: createBillDto.establishmentName,
          mimetype: file.mimetype,
          size: file.size,
          contentSha256: this.hashContent(file),
        },
      );
      const replay = await this.replayIdempotent(userId, idempotency);
      if (replay) {
        return replay;
      }

      // 3. Upload da imagem para S3
      const { key, url } = await this.storage.uploadFile(file, 'bills');

      // 4. Criar a conta (PENDING_OCR) e enfileirar na mesma transação. Se o replay
      // de outra requisição vencer a corrida (ou a gravação falhar), a imagem recém-
      // enviada fica sem dono e é apagada do S3.
      return this.discardUploadIfUnused(key, () =>
        this.createBillWithImage(
          userId,
          { imageUrl: url, imageKey: key },
          createBillDto.establishmentName,
          idempotency,
        ),
      );
    }

    // Fluxo manual (sem imagem)
    try {
      const establishmentName =
        createBillDto.billName || createBillDto.establishmentName;

      const bill = await this.prisma.bill.create({
        data: {
          userId,
          status: BillStatus.DIVIDING, // Vai direto para divisão
          establishmentName,
          imageUrl: '',
          imageKey: '',
        } as any,
      });

      // Adicionar taxa de serviço se houver
      if (
        createBillDto.serviceFeePercentage !== undefined &&
        createBillDto.serviceFeePercentage !== null &&
        !isNaN(Number(createBillDto.serviceFeePercentage)) &&
        Number(createBillDto.serviceFeePercentage) >= 0 &&
        Number(createBillDto.serviceFeePercentage) <= 100
      ) {
        try {
          await this.prisma.fee.create({
            data: {
              billId: bill.id,
              type: 'SERVICE_PERCENTAGE',
              value: Number(createBillDto.serviceFeePercentage),
            },
          });
        } catch (feeError) {
          console.error(
            '[BillsService] Erro ao criar taxa de serviço:',
            feeError,
          );
          // Se falhar ao criar a fee, deletar a bill criada para manter consistência
          await this.prisma.bill.delete({ where: { id: bill.id } });
          throw new BadRequestException(
            `Erro ao criar taxa de serviço: ${feeError instanceof Error ? feeError.message : 'Erro desconhecido'}`,
          );
        }
      }

      // Adicionar couvert se houver (valor total informado pelo usuario)
      if (
        createBillDto.coverChargeValue !== undefined &&
        createBillDto.coverChargeValue !== null &&
        !isNaN(Number(createBillDto.coverChargeValue)) &&
        Number(createBillDto.coverChargeValue) > 0
      ) {
        try {
          await this.prisma.fee.create({
            data: {
              billId: bill.id,
              type: 'COVER_CHARGE',
              value: Number(createBillDto.coverChargeValue),
              description: 'Couvert artistico',
            },
          });
        } catch (feeError) {
          console.error('[BillsService] Erro ao criar couvert:', feeError);
          // Se falhar ao criar couvert, deletar fees e bill criadas
          await this.prisma.fee
            .deleteMany({ where: { billId: bill.id } })
            .catch(() => {});
          await this.prisma.bill.delete({ where: { id: bill.id } });
          throw new BadRequestException(
            `Erro ao criar couvert: ${feeError instanceof Error ? feeError.message : 'Erro desconhecido'}`,
          );
        }
      }

      // Adicionar participantes iniciais
      if (
        createBillDto.participantCount !== undefined &&
        createBillDto.participantCount !== null &&
        !isNaN(Number(createBillDto.participantCount)) &&
        Number(createBillDto.participantCount) > 0
      ) {
        try {
          const participantCount = Number(createBillDto.participantCount);
          const participantNames = createBillDto.participantNames || [];

          const participants = Array.from(
            { length: participantCount },
            (_, i) => ({
              billId: bill.id,
              // Usar nome fornecido se existir, senão usar nome padrão
              name: participantNames[i]?.trim() || `Pessoa ${i + 1}`,
            }),
          );
          await this.prisma.participant.createMany({ data: participants });
        } catch (participantError) {
          console.error(
            '[BillsService] Erro ao criar participantes:',
            participantError,
          );
          // Se falhar ao criar participantes, deletar a bill e fee criadas
          await this.prisma.fee
            .deleteMany({ where: { billId: bill.id } })
            .catch(() => {});
          await this.prisma.bill.delete({ where: { id: bill.id } });
          throw new BadRequestException(
            `Erro ao criar participantes: ${participantError instanceof Error ? participantError.message : 'Erro desconhecido'}`,
          );
        }
      }

      return bill;
    } catch (error) {
      console.error('[BillsService] Erro ao criar conta:', error);
      if (error instanceof BadRequestException) {
        throw error;
      }
      throw new BadRequestException(
        `Erro ao criar conta: ${error instanceof Error ? error.message : 'Erro desconhecido'}`,
      );
    }
  }

  // Troca a imagem da conta, volta para PENDING_OCR e enfileira na mesma transação
  private async attachImageToBill(
    billId: string,
    userId: string,
    image: { imageUrl: string; imageKey: string },
    message: string,
    idempotency: IdempotencyContext | undefined,
  ) {
    let attached: {
      bill: Prisma.BillGetPayload<object>;
      enqueued: boolean;
      jobId: string;
    };

    try {
      attached = await this.prisma.$transaction(async (tx) => {
        const bill = await tx.bill.update({
          where: { id: billId },
          data: {
            imageUrl: image.imageUrl,
            imageKey: image.imageKey,
            status: BillStatus.PENDING_OCR,
          },
        });

        const { job, enqueued } = await this.ocrQueue.enqueue(bill.id, userId, {
          imageKey: image.imageKey,
          tx,
        });

        if (idempotency) {
          await tx.idempotencyKey.create({
            data: {
              userId,
              key: idempotency.key,
              operation: idempotency.operation,
              requestHash: idempotency.requestHash,
              billId: bill.id,
              ocrJobId: job.id,
            },
          });
        }

        return { bill, enqueued, jobId: job.id };
      });
    } catch (error) {
      return this.resolveIdempotentConflict(error, userId, idempotency);
    }

    if (attached.enqueued) {
      await this.onEnqueueCommitted(userId, attached.jobId);
    }

    return { ...attached.bill, message };
  }

  /**
   * Upload de imagem para conta existente + OCR
   */
  async uploadImage(
    billId: string,
    file: Express.Multer.File,
    userId: string,
    idempotencyKey?: string,
  ) {
    const bill = await this.prisma.bill.findFirst({
      where: { id: billId, userId },
    });

    if (!bill) {
      throw new NotFoundException('Conta não encontrada');
    }

    if (!file) {
      throw new BadRequestException('Arquivo de imagem obrigatório');
    }

    // 1. Validar arquivo
    if (!this.storage.validateFileType(file.mimetype)) {
      throw new BadRequestException(
        'Apenas imagens são permitidas (JPEG, PNG, WebP)',
      );
    }

    if (!this.storage.validateFileSize(file.size)) {
      throw new BadRequestException('Tamanho máximo: 10MB');
    }

    // 2. Consultar a chave ANTES do upload ao S3. O hash cobre a conta, os metadados do
    // arquivo (tipo e tamanho) e o SHA-256 dos bytes: outra foto com a mesma chave é 422.
    const idempotency = this.buildIdempotency(
      idempotencyKey,
      IDEMPOTENCY_OPERATIONS.ATTACH_IMAGE,
      {
        billId,
        mimetype: file.mimetype,
        size: file.size,
        contentSha256: this.hashContent(file),
      },
    );
    const replay = await this.replayIdempotent(userId, idempotency);
    if (replay) {
      return replay;
    }

    // 3. Upload da imagem para o S3
    const { url, key } = await this.storage.uploadFile(file, 'bills');

    // 4. Atualizar a conta com a imagem e enfileirar. Se o replay de outra requisição
    // vencer a corrida (ou a gravação falhar), a imagem recém-enviada é apagada.
    return this.discardUploadIfUnused(key, () =>
      this.attachImageToBill(
        billId,
        userId,
        { imageUrl: url, imageKey: key },
        'Imagem enviada. OCR enfileirado para processamento.',
        idempotency,
      ),
    );
  }

  async attachUploadedImage(
    billId: string,
    dto: AttachUploadedImageDto,
    userId: string,
    idempotencyKey?: string,
  ) {
    const bill = await this.prisma.bill.findFirst({
      where: { id: billId, userId },
    });

    if (!bill) {
      throw new NotFoundException('Conta nao encontrada');
    }

    if (!this.storage.isOwnedObjectKey(dto.imageKey, 'bills', userId)) {
      throw new BadRequestException(
        'Chave de imagem invalida para este usuario.',
      );
    }

    const idempotency = this.buildIdempotency(
      idempotencyKey,
      IDEMPOTENCY_OPERATIONS.ATTACH_IMAGE,
      { billId, imageKey: dto.imageKey },
    );
    const replay = await this.replayIdempotent(userId, idempotency);
    if (replay) {
      return replay;
    }

    const imageUrl = await this.storage.getFileUrl(dto.imageKey);

    return this.attachImageToBill(
      billId,
      userId,
      { imageUrl, imageKey: dto.imageKey },
      'Imagem enviada. OCR enfileirado para processamento.',
      idempotency,
    );
  }

  /**
   * Reprocessar OCR de uma conta que falhou anteriormente
   */
  async retryOcr(billId: string, userId: string, idempotencyKey?: string) {
    const bill = await this.prisma.bill.findFirst({
      where: { id: billId, userId },
    });

    if (!bill) {
      throw new NotFoundException('Conta não encontrada');
    }

    // Replay antes de checar o status: depois do primeiro pedido a conta já não está em OCR_FAILED
    const idempotency = this.buildIdempotency(
      idempotencyKey,
      IDEMPOTENCY_OPERATIONS.RETRY_OCR,
      { billId },
    );
    const replay = await this.replayIdempotent(userId, idempotency);
    if (replay) {
      return replay;
    }

    if (bill.status !== BillStatus.OCR_FAILED) {
      throw new BadRequestException(
        'Reprocessamento OCR só é permitido para contas com status OCR_FAILED',
      );
    }

    if (!bill.imageUrl) {
      throw new BadRequestException('Conta não possui imagem para reprocessar');
    }

    let retried: {
      bill: Prisma.BillGetPayload<object>;
      enqueued: boolean;
      jobId: string;
    };

    try {
      retried = await this.prisma.$transaction(async (tx) => {
        // Atômico: só um pedido consegue tirar a conta de OCR_FAILED
        const flipped = await tx.bill.updateMany({
          where: { id: billId, userId, status: BillStatus.OCR_FAILED },
          data: { status: BillStatus.PENDING_OCR },
        });

        if (flipped.count === 0) {
          throw new BadRequestException(
            'Reprocessamento OCR só é permitido para contas com status OCR_FAILED',
          );
        }

        // Remover itens existentes (pode haver itens parciais de tentativa anterior)
        await tx.billItem.deleteMany({ where: { billId } });

        const { job, enqueued } = await this.ocrQueue.enqueue(billId, userId, {
          imageKey: bill.imageKey ?? null,
          reprocess: true,
          tx,
        });

        if (idempotency) {
          await tx.idempotencyKey.create({
            data: {
              userId,
              key: idempotency.key,
              operation: idempotency.operation,
              requestHash: idempotency.requestHash,
              billId,
              ocrJobId: job.id,
            },
          });
        }

        return {
          bill: await tx.bill.findUniqueOrThrow({ where: { id: billId } }),
          enqueued,
          jobId: job.id,
        };
      });
    } catch (error) {
      return this.resolveIdempotentConflict(error, userId, idempotency);
    }

    if (retried.enqueued) {
      await this.onEnqueueCommitted(userId, retried.jobId);
    }

    return {
      ...retried.bill,
      message: 'OCR reenfileirado para processamento.',
    };
  }

  /**
   * Buscar todas as contas do usuário com paginação e filtros
   */
  async findAllByUser(
    userId: string,
    page: number = 1,
    limit: number = 10,
    filters?: BillFilters,
  ) {
    // Garantir valores mínimos
    const validPage = Math.max(1, page);
    const validLimit = Math.max(1, Math.min(100, limit)); // Limitar máximo de 100
    const skip = (validPage - 1) * validLimit;

    // Construir condições de filtro
    const where: Prisma.BillWhereInput = { userId };

    if (filters?.status) {
      where.status = filters.status;
    }

    if (filters?.startDate || filters?.endDate) {
      where.createdAt = {};
      if (filters.startDate) {
        where.createdAt.gte = filters.startDate;
      }
      if (filters.endDate) {
        where.createdAt.lte = filters.endDate;
      }
    }

    if (filters?.search) {
      where.establishmentName = {
        contains: filters.search,
        mode: 'insensitive',
      };
    }

    // Construir ordenação
    const sortField = filters?.sortBy || 'createdAt';
    const sortOrder = filters?.sortOrder || 'desc';
    const orderBy: Prisma.BillOrderByWithRelationInput = {
      [sortField]: sortOrder,
    };

    // Buscar total de registros
    const total = await this.prisma.bill.count({ where });

    // Buscar dados paginados com campos seletivos
    const data = await this.prisma.bill.findMany({
      where,
      select: {
        id: true,
        status: true,
        imageUrl: true,
        totalAmount: true,
        establishmentName: true,
        createdAt: true,
        updatedAt: true,
        // Contagem de itens e participantes (leve)
        _count: {
          select: {
            items: true,
            participants: true,
          },
        },
        // Apenas resumo das taxas
        fees: {
          select: {
            id: true,
            type: true,
            value: true,
          },
        },
      },
      orderBy,
      skip,
      take: validLimit,
    });

    // Calcular total de páginas
    const totalPages = Math.ceil(total / validLimit);

    return {
      data,
      meta: {
        total,
        page: validPage,
        limit: validLimit,
        totalPages,
      },
    };
  }

  /**
   * Buscar conta específica
   */
  async findOne(id: string, userId: string) {
    const bill = await this.prisma.bill.findUnique({
      where: { id },
      select: {
        id: true,
        userId: true,
        status: true,
        imageUrl: true,
        imageKey: true,
        totalAmount: true,
        establishmentName: true,
        ocrRawText: true,
        createdAt: true,
        updatedAt: true,
        // Itens com divisões
        items: {
          select: {
            id: true,
            name: true,
            quantity: true,
            measurementUnit: true,
            unitPrice: true,
            totalPrice: true,
            divisions: {
              select: {
                id: true,
                shareAmount: true,
                participant: {
                  select: {
                    id: true,
                    name: true,
                  },
                },
              },
            },
          },
        },
        // Participantes com divisões
        participants: {
          select: {
            id: true,
            name: true,
            divisions: {
              select: {
                id: true,
                shareAmount: true,
                billItemId: true,
              },
            },
          },
        },
        // Taxas
        fees: {
          select: {
            id: true,
            type: true,
            description: true,
            value: true,
          },
        },
      },
    });

    if (!bill) {
      throw new NotFoundException('Conta não encontrada');
    }

    if (bill.userId !== userId) {
      throw new ForbiddenException('Você não tem acesso a esta conta');
    }

    if (bill.status === BillStatus.PENDING_OCR) {
      this.triggerOcrProcessing();
    }

    // Gerar nova URL pré-assinada (caso a antiga tenha expirado)
    let freshUrl = bill.imageUrl;
    if (bill.imageKey) {
      freshUrl = await this.storage.getSignedUrl(bill.imageKey);
    }

    return {
      ...bill,
      imageUrl: freshUrl,
    };
  }

  /**
   * Retornar resumo da conta com valores por participante
   */
  async getSummary(id: string, userId: string) {
    // Buscar conta com todas as relações
    const bill = await this.prisma.bill.findUnique({
      where: { id },
      include: {
        items: {
          include: {
            divisions: {
              include: {
                participant: true,
              },
            },
          },
        },
        participants: {
          include: {
            divisions: {
              include: {
                billItem: true,
              },
            },
          },
        },
        fees: true,
      },
    });

    if (!bill) {
      throw new NotFoundException('Conta não encontrada');
    }

    if (bill.userId !== userId) {
      throw new ForbiddenException('Você não tem acesso a esta conta');
    }

    // Calcular subtotal (soma de todos os itens)
    const subtotal = bill.items.reduce(
      (acc, item) => acc + Number(item.totalPrice),
      0,
    );

    const participantIds = bill.participants.map(
      (participant) => participant.id,
    );

    // Calcular valor total real das taxas (por tipo)
    let totalFees = 0;
    for (const fee of bill.fees) {
      const feeDistribution = buildFeeDistribution(
        fee,
        bill.participants.reduce<Record<string, number>>((acc, participant) => {
          acc[participant.id] = participant.divisions.reduce(
            (divisionAcc, division) =>
              divisionAcc + Number(division.shareAmount),
            0,
          );
          return acc;
        }, {}),
        participantIds,
      );
      totalFees += Object.values(feeDistribution).reduce(
        (acc, value) => acc + value,
        0,
      );
    }

    // 1ª passagem: calcular subtotal dos itens por participante
    const participantRawData = bill.participants.map((participant) => {
      const itemsSubtotal = participant.divisions.reduce(
        (acc, division) => acc + Number(division.shareAmount),
        0,
      );

      const items = participant.divisions.map((division) => ({
        id: division.billItem.id,
        name: division.billItem.name,
        quantity: Number(division.billItem.quantity),
        measurementUnit: division.billItem.measurementUnit,
        unitPrice: Number(division.billItem.unitPrice),
        totalPrice: Number(division.billItem.totalPrice),
        shareAmount: Number(division.shareAmount),
      }));

      return { participant, itemsSubtotal, items };
    });

    const participantTotals = participantRawData.reduce<Record<string, number>>(
      (acc, data) => {
        acc[data.participant.id] = data.itemsSubtotal;
        return acc;
      },
      {},
    );

    // 2ª passagem: calcular taxas já com a regra correta por participante
    const participantFeeBreakdown = participantRawData.map((data) => {
      const feeDetails = bill.fees.map((fee) => {
        const feeDistribution = buildFeeDistribution(
          fee,
          participantTotals,
          participantIds,
        );

        return {
          id: fee.id,
          type: fee.type,
          description: fee.description,
          originalValue: Number(fee.value),
          rawFeeValue: feeDistribution[data.participant.id] ?? 0,
        };
      });

      const rawFees = feeDetails.reduce((acc, f) => acc + f.rawFeeValue, 0);
      return { ...data, feeDetails, rawFees };
    });

    // 3ª passagem: arredondar com correção de resto no último participante
    const totalRawFees = participantFeeBreakdown.reduce(
      (acc, d) => acc + d.rawFees,
      0,
    );
    let runningFeesSum = 0;
    const participants = participantFeeBreakdown.map((data, idx) => {
      const isLast = idx === participantFeeBreakdown.length - 1;

      let participantFees: number;
      if (isLast) {
        // Último absorve o resto do arredondamento para garantir soma exata
        participantFees =
          Math.round((totalRawFees - runningFeesSum) * 100) / 100;
      } else {
        participantFees = Math.round(data.rawFees * 100) / 100;
        runningFeesSum += participantFees;
      }

      const subtotalRounded = Math.round(data.itemsSubtotal * 100) / 100;
      const total = Math.round((subtotalRounded + participantFees) * 100) / 100;

      const feeDetails = data.feeDetails.map((f) => ({
        id: f.id,
        type: f.type,
        description: f.description,
        originalValue: f.originalValue,
        participantShare: Math.round(f.rawFeeValue * 100) / 100,
      }));

      return {
        id: data.participant.id,
        name: data.participant.name,
        subtotal: subtotalRounded,
        fees: participantFees,
        total,
        items: data.items,
        feeDetails,
      };
    });

    // Gerar nova URL pré-assinada (caso a antiga tenha expirado)
    const freshUrl = bill.imageKey
      ? await this.storage.getSignedUrl(bill.imageKey)
      : null;

    // Mapear itens gerais da conta
    const billItems = bill.items.map((item) => ({
      id: item.id,
      name: item.name,
      quantity: Number(item.quantity),
      measurementUnit: item.measurementUnit,
      unitPrice: Number(item.unitPrice),
      totalPrice: Number(item.totalPrice),
    }));

    return {
      bill: {
        id: bill.id,
        status: bill.status,
        establishmentName: bill.establishmentName,
        imageUrl: freshUrl,
        createdAt: bill.createdAt,
        updatedAt: bill.updatedAt,
      },
      items: billItems,
      participants,
      summary: {
        subtotal: Math.round(subtotal * 100) / 100,
        totalFees: Math.round(totalFees * 100) / 100,
        total: Math.round((subtotal + totalFees) * 100) / 100,
      },
    };
  }

  /**
   * Atualizar conta
   */
  async update(id: string, userId: string, updateBillDto: UpdateBillDto) {
    const bill = await this.findOne(id, userId);

    // Se enviou novos itens, atualizar
    if (updateBillDto.items) {
      // Deletar itens antigos
      await this.prisma.billItem.deleteMany({
        where: { billId: id },
      });

      // Criar novos itens
      const items = updateBillDto.items.map((item) => ({
        billId: id,
        ...item,
      }));

      await this.prisma.billItem.createMany({ data: items });
    }

    // Atualizar conta
    return this.prisma.bill.update({
      where: { id },
      data: {
        status: updateBillDto.status,
        establishmentName: updateBillDto.establishmentName,
        totalAmount: updateBillDto.totalAmount,
      },
      select: {
        id: true,
        status: true,
        imageUrl: true,
        totalAmount: true,
        establishmentName: true,
        createdAt: true,
        updatedAt: true,
        items: {
          select: {
            id: true,
            name: true,
            quantity: true,
            measurementUnit: true,
            unitPrice: true,
            totalPrice: true,
          },
        },
        participants: {
          select: {
            id: true,
            name: true,
          },
        },
        fees: {
          select: {
            id: true,
            type: true,
            description: true,
            value: true,
          },
        },
      },
    });
  }

  /**
   * Deletar conta (e imagem do S3)
   */
  async remove(id: string, userId: string) {
    const bill = await this.findOne(id, userId);

    // Deletar imagem do S3 se existir
    if (bill.imageKey) {
      await this.storage.deleteFile(bill.imageKey);
    }

    // Deletar conta (cascade deleta itens, participantes, divisões)
    await this.prisma.bill.delete({
      where: { id },
    });

    return { message: 'Conta deletada com sucesso' };
  }

  async validateFinalize(
    id: string,
    userId: string,
    finalizeBillDto: FinalizeBillDto,
  ) {
    const bill = await this.prisma.bill.findUnique({
      where: { id },
    });

    if (!bill) {
      throw new NotFoundException('Conta não encontrada');
    }

    // Validar se a conta pertence ao usuário
    if (bill.userId !== userId) {
      throw new ForbiddenException('Você não tem acesso a esta conta');
    }

    if (
      !(
        bill.status === BillStatus.DIVIDING ||
        bill.status === BillStatus.REVIEWING ||
        bill.status === BillStatus.PENDING_OCR ||
        bill.status === BillStatus.OCR_FAILED
      )
    ) {
      throw new BadRequestException(
        'Conta não está em um estado válido para finalização',
      );
    }

    const [billItens, participants] = await Promise.all([
      this.prisma.billItem.findMany({
        where: { billId: id },
      }),
      this.prisma.participant.findMany({
        where: { billId: id },
      }),
    ]);

    if (billItens.length === 0) {
      throw new BadRequestException('Conta não possui itens para finalizar');
    }

    const validItemIds = new Set(billItens.map((item) => item.id));
    const validParticipantIds = new Set(participants.map((p) => p.id));
    const seenPairs = new Set<string>();

    for (const division of finalizeBillDto.divisions) {
      if (!validItemIds.has(division.billItemId)) {
        throw new BadRequestException(
          'Divisão referencia item inválido ou de outra conta',
        );
      }
      if (!validParticipantIds.has(division.participantId)) {
        throw new BadRequestException(
          'Divisão referencia participante inválido ou de outra conta',
        );
      }
      const pairKey = `${division.billItemId}:${division.participantId}`;
      if (seenPairs.has(pairKey)) {
        throw new BadRequestException(
          'Divisão duplicada para o mesmo item e participante',
        );
      }
      seenPairs.add(pairKey);
    }

    for (const item of billItens) {
      const divisions = finalizeBillDto.divisions.filter(
        (div) => div.billItemId === item.id,
      );

      if (divisions.length === 0) {
        throw new BadRequestException(
          `Item "${item.name}" não possui divisões`,
        );
      }

      const divisionSum = divisions.reduce(
        (acc, div) => acc + Number(div.shareAmount),
        0,
      );
      const itemTotal = Number(item.totalPrice);

      // Usar tolerância para comparação de decimais (evitar problemas de ponto flutuante)
      if (Math.abs(divisionSum - itemTotal) > 0.01) {
        throw new BadRequestException(
          `Soma das divisões (${divisionSum.toFixed(2)}) para o item "${item.name}" não corresponde ao preço total (${itemTotal.toFixed(2)})`,
        );
      }
    }
  }

  async finalize(id: string, userId: string, finalizeBillDto: FinalizeBillDto) {
    await this.validateFinalize(id, userId, finalizeBillDto);

    // Buscar participantes da conta para calcular taxas proporcionais
    const participants = await this.prisma.participant.findMany({
      where: { billId: id },
    });

    // Calcular total por participante da conta (sem taxas)
    const participantTotals: Record<string, number> = {};
    for (const participant of participants) {
      participantTotals[participant.id] = 0;
    }

    for (const division of finalizeBillDto.divisions) {
      if (!participantTotals[division.participantId]) {
        participantTotals[division.participantId] = 0;
      }
      participantTotals[division.participantId] += Number(division.shareAmount);
    }

    // Calcular subtotal (soma de todos os itens divididos)
    const subtotal = Object.values(participantTotals).reduce(
      (acc, val) => acc + val,
      0,
    );

    // Persistir divisões (usar upsert para evitar duplicatas)
    // As divisões já podem ter sido criadas na tela de divisão
    for (const division of finalizeBillDto.divisions) {
      await this.prisma.division.upsert({
        where: {
          billItemId_participantId: {
            billItemId: division.billItemId,
            participantId: division.participantId,
          },
        },
        update: {
          shareAmount: division.shareAmount,
        },
        create: {
          billItemId: division.billItemId,
          participantId: division.participantId,
          shareAmount: division.shareAmount,
        },
      });
    }

    // Persistir taxas e calcular valor total das taxas
    // Deletar taxas existentes antes de criar novas (para evitar duplicatas)
    await this.prisma.fee.deleteMany({
      where: { billId: id },
    });

    let totalFees = 0;
    const persistedFees: Awaited<ReturnType<typeof this.prisma.fee.create>>[] =
      [];
    if (finalizeBillDto.fees && finalizeBillDto.fees.length > 0) {
      for (const fee of finalizeBillDto.fees) {
        const storedValue = fee.value;

        const persistedFee = await this.prisma.fee.create({
          data: {
            billId: id,
            type: fee.type,
            description: fee.description,
            value: storedValue,
          },
        });
        persistedFees.push(persistedFee);

        // Calcular valor real da taxa para o sumário de retorno
        const feeDistribution = buildFeeDistribution(
          fee,
          participantTotals,
          Object.keys(participantTotals),
        );
        totalFees += Object.values(feeDistribution).reduce(
          (acc, value) => acc + value,
          0,
        );
      }
    }

    // Calcular total por participante incluindo taxas
    const participantTotalsWithFees: Record<
      string,
      { subtotal: number; fees: number; total: number }
    > = {};
    const participantIds = Object.keys(participantTotals);
    const feeDistributions = (finalizeBillDto.fees || []).map((fee) =>
      buildFeeDistribution(fee, participantTotals, participantIds),
    );

    for (const participantId of participantIds) {
      const participantSubtotal = participantTotals[participantId];
      const totalParticipantFees = round2(
        feeDistributions.reduce(
          (acc, distribution) => acc + (distribution[participantId] ?? 0),
          0,
        ),
      );

      participantTotalsWithFees[participantId] = {
        subtotal: round2(participantSubtotal),
        fees: totalParticipantFees,
        total: round2(participantSubtotal + totalParticipantFees),
      };
    }

    // Atualizar status da conta para COMPLETED
    const bill = await this.prisma.bill.update({
      where: { id },
      data: {
        status: BillStatus.COMPLETED,
      },
      include: {
        items: true,
        participants: true,
        fees: true,
      },
    });

    // Retornar resumo da finalização com valores por participante
    return {
      bill,
      summary: {
        subtotal,
        totalFees,
        grandTotal: subtotal + totalFees,
      },
      participantTotals: participantTotalsWithFees,
      fees: persistedFees,
    };
  }

  /**
   * Validar que a conta pertence ao usuário
   */
  private async validateBillOwnership(billId: string, userId: string) {
    const bill = await this.prisma.bill.findUnique({
      where: { id: billId },
    });

    if (!bill) {
      throw new NotFoundException('Conta não encontrada');
    }

    if (bill.userId !== userId) {
      throw new ForbiddenException('Você não tem acesso a esta conta');
    }

    return bill;
  }

  /**
   * Verificar se a conta é a mais recente do usuário
   */
  private async isLatestBillForUser(
    billId: string,
    userId: string,
  ): Promise<boolean> {
    const latestBill = await this.prisma.bill.findFirst({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      select: { id: true },
    });

    return latestBill?.id === billId;
  }

  /**
   * Recalcular o totalAmount da conta baseado nos itens + taxas
   * Permite edição livre durante REVIEWING e DIVIDING
   * Bloqueia apenas COMPLETED (exceto se for a conta mais recente do usuário)
   */
  private async recalculateBillTotal(billId: string) {
    const bill = await this.prisma.bill.findUnique({
      where: { id: billId },
      include: {
        items: true,
        fees: true,
        participants: { select: { id: true } },
      },
    });

    if (!bill) {
      throw new NotFoundException('Conta não encontrada');
    }

    // Bloquear edição de contas finalizadas, EXCETO se for a conta mais recente do usuário
    if (bill.status === 'COMPLETED') {
      const isLatest = await this.isLatestBillForUser(billId, bill.userId);
      if (!isLatest) {
        throw new BadRequestException(
          'Não é possível modificar uma conta finalizada.',
        );
      }
    }

    // Calcular soma dos itens
    const itemsSum = bill.items.reduce(
      (acc, item) => acc + Number(item.totalPrice),
      0,
    );

    const recalcParticipantCount = bill.participants.length;

    // Calcular soma real das taxas (por tipo)
    const feesSum = bill.fees.reduce((acc, fee) => {
      if (fee.type === 'SERVICE_PERCENTAGE') {
        return acc + itemsSum * (Number(fee.value) / 100);
      }
      if (fee.type === 'COVER_CHARGE') {
        // fee.value é por pessoa na criação; taxa total = valor × nº participantes
        return acc + Number(fee.value);
      }
      return acc + Number(fee.value);
    }, 0);

    const calculatedTotal = itemsSum + feesSum;

    // Durante REVIEWING e DIVIDING: recalcular total automaticamente
    // Isso permite que o usuário adicione/corrija itens que o OCR não detectou
    await this.prisma.bill.update({
      where: { id: billId },
      data: { totalAmount: calculatedTotal },
    });

    return calculatedTotal;
  }

  /**
   * Validar que a soma dos itens não ultrapassa o totalAmount da conta
   * Chama recalculateBillTotal que decide entre validar ou recalcular
   */
  private async validateItemsTotal(billId: string) {
    await this.recalculateBillTotal(billId);
  }

  /**
   * Criar item individual
   */
  async createItem(
    billId: string,
    userId: string,
    createBillItemDto: CreateBillItemDto,
  ) {
    // Validar ownership
    await this.validateBillOwnership(billId, userId);

    // Validar que totalPrice = unitPrice * quantity (com tolerância)
    const expectedTotal =
      createBillItemDto.unitPrice * createBillItemDto.quantity;
    const difference = Math.abs(createBillItemDto.totalPrice - expectedTotal);
    if (difference > 0.01) {
      throw new BadRequestException(
        `O preço total (${createBillItemDto.totalPrice}) deve ser igual a quantidade × preço unitário (${expectedTotal})`,
      );
    }

    // Criar item
    const item = await this.prisma.billItem.create({
      data: {
        billId,
        name: createBillItemDto.name,
        quantity: createBillItemDto.quantity,
        measurementUnit: createBillItemDto.measurementUnit,
        unitPrice: createBillItemDto.unitPrice,
        totalPrice: createBillItemDto.totalPrice,
      },
    });

    // Validar soma dos itens vs totalAmount
    await this.validateItemsTotal(billId);

    return item;
  }

  /**
   * Atualizar item individual
   */
  async updateItem(
    billId: string,
    itemId: string,
    userId: string,
    updateBillItemDto: UpdateBillItemDto,
  ) {
    // Validar ownership da conta
    await this.validateBillOwnership(billId, userId);

    // Validar que o item pertence à conta
    const item = await this.prisma.billItem.findUnique({
      where: { id: itemId },
    });

    if (!item) {
      throw new NotFoundException('Item não encontrado');
    }

    if (item.billId !== billId) {
      throw new BadRequestException('Item não pertence a esta conta');
    }

    // Preparar dados para atualização
    const updateData: {
      name?: string;
      quantity?: number;
      measurementUnit?: MeasurementUnit;
      unitPrice?: number;
      totalPrice?: number;
    } = {};

    if (updateBillItemDto.name !== undefined) {
      const trimmedName = updateBillItemDto.name.trim();
      if (!trimmedName) {
        throw new BadRequestException('O nome do item não pode estar vazio');
      }
      updateData.name = trimmedName;
    }

    if (updateBillItemDto.quantity !== undefined) {
      updateData.quantity = updateBillItemDto.quantity;
    }

    if (updateBillItemDto.measurementUnit !== undefined) {
      updateData.measurementUnit = updateBillItemDto.measurementUnit;
    }

    if (updateBillItemDto.unitPrice !== undefined) {
      updateData.unitPrice = updateBillItemDto.unitPrice;
    }

    if (updateBillItemDto.totalPrice !== undefined) {
      updateData.totalPrice = updateBillItemDto.totalPrice;
    }

    // Se atualizou quantity ou unitPrice, recalcular totalPrice se não foi fornecido
    if (
      (updateBillItemDto.quantity !== undefined ||
        updateBillItemDto.unitPrice !== undefined) &&
      updateBillItemDto.totalPrice === undefined
    ) {
      const finalQuantity = updateBillItemDto.quantity ?? Number(item.quantity);
      const finalUnitPrice =
        updateBillItemDto.unitPrice ?? Number(item.unitPrice);
      updateData.totalPrice = finalQuantity * finalUnitPrice;
    }

    // Validar que totalPrice = unitPrice * quantity (com tolerância)
    const finalQuantity = updateData.quantity ?? Number(item.quantity);
    const finalUnitPrice = updateData.unitPrice ?? Number(item.unitPrice);
    const finalTotalPrice = updateData.totalPrice ?? Number(item.totalPrice);
    const expectedTotal = finalQuantity * finalUnitPrice;
    const difference = Math.abs(finalTotalPrice - expectedTotal);

    if (difference > 0.01) {
      throw new BadRequestException(
        `O preço total (${finalTotalPrice}) deve ser igual a quantidade × preço unitário (${expectedTotal})`,
      );
    }

    // Atualizar item
    const updatedItem = await this.prisma.billItem.update({
      where: { id: itemId },
      data: updateData,
    });

    // Validar soma dos itens vs totalAmount
    await this.validateItemsTotal(billId);

    return updatedItem;
  }

  /**
   * Deletar item individual
   */
  async deleteItem(billId: string, itemId: string, userId: string) {
    // Validar ownership da conta
    await this.validateBillOwnership(billId, userId);

    // Validar que o item pertence à conta
    const item = await this.prisma.billItem.findUnique({
      where: { id: itemId },
    });

    if (!item) {
      throw new NotFoundException('Item não encontrado');
    }

    if (item.billId !== billId) {
      throw new BadRequestException('Item não pertence a esta conta');
    }

    // Deletar item
    await this.prisma.billItem.delete({
      where: { id: itemId },
    });

    // Validar soma dos itens vs totalAmount (após deletar)
    await this.validateItemsTotal(billId);

    return { message: 'Item removido com sucesso' };
  }

  /**
   * Atualizar itens em lote
   * Substitui todos os itens existentes pelos itens fornecidos
   */
  async batchUpdateItems(
    billId: string,
    userId: string,
    batchUpdateDto: BatchUpdateBillItemsDto,
  ) {
    // Validar ownership
    await this.validateBillOwnership(billId, userId);

    // Validar cada item
    for (const itemDto of batchUpdateDto.items) {
      // Validar que totalPrice = unitPrice * quantity (com tolerância)
      const expectedTotal = itemDto.unitPrice * itemDto.quantity;
      const difference = Math.abs(itemDto.totalPrice - expectedTotal);
      if (difference > 0.01) {
        throw new BadRequestException(
          `Item "${itemDto.name}": o preço total (${itemDto.totalPrice}) deve ser igual a quantidade × preço unitário (${expectedTotal})`,
        );
      }
    }

    // Deletar todos os itens existentes
    await this.prisma.billItem.deleteMany({
      where: { billId },
    });

    // Criar novos itens
    const items = batchUpdateDto.items.map((item) => ({
      billId,
      name: item.name,
      quantity: item.quantity,
      measurementUnit: item.measurementUnit,
      unitPrice: item.unitPrice,
      totalPrice: item.totalPrice,
    }));

    await this.prisma.billItem.createMany({ data: items });

    // Validar soma dos itens vs totalAmount
    await this.validateItemsTotal(billId);

    // Retornar todos os itens criados
    const allItems = await this.prisma.billItem.findMany({
      where: { billId },
      orderBy: { createdAt: 'asc' },
    });

    return {
      message: `${items.length} item(ns) atualizado(s)`,
      items: allItems,
    };
  }

  /**
   * Criar taxa/couvert
   */
  async createFee(billId: string, userId: string, createFeeDto: CreateFeeDto) {
    // Validar ownership
    await this.validateBillOwnership(billId, userId);

    // Garantir que o billId do DTO corresponde ao parâmetro
    if (createFeeDto.billId !== billId) {
      throw new BadRequestException(
        'O ID da conta no body deve corresponder ao ID na URL',
      );
    }

    // Reutilizar FeesService
    return this.feesService.create(userId, createFeeDto);
  }

  /**
   * Duplicar conta (reutilizar) - cria uma nova conta com os mesmos itens, participantes e taxas
   * A nova conta fica em status DIVIDING para edição
   */
  async duplicate(billId: string, userId: string) {
    // 1. Buscar conta original com todos os dados
    const originalBill = await this.prisma.bill.findFirst({
      where: { id: billId, userId },
      include: {
        items: true,
        participants: true,
        fees: true,
      },
    });

    if (!originalBill) {
      throw new NotFoundException('Conta não encontrada');
    }

    // 2. Criar nova conta (sem imagem, status DIVIDING para edição)
    const newBill = await this.prisma.bill.create({
      data: {
        userId,
        status: BillStatus.DIVIDING,
        establishmentName: originalBill.establishmentName
          ? `${originalBill.establishmentName} (Cópia)`
          : 'Conta Reutilizada',
        imageUrl: '', // Nova conta não tem imagem
        imageKey: '',
        totalAmount: originalBill.totalAmount,
      },
    });

    // 3. Duplicar participantes
    if (originalBill.participants.length > 0) {
      const participantsData = originalBill.participants.map((p) => ({
        billId: newBill.id,
        name: p.name,
      }));
      await this.prisma.participant.createMany({ data: participantsData });
    }

    // 4. Duplicar itens (sem divisões - usuário vai refazer)
    if (originalBill.items.length > 0) {
      const itemsData = originalBill.items.map((item) => ({
        billId: newBill.id,
        name: item.name,
        quantity: item.quantity,
        measurementUnit: item.measurementUnit,
        unitPrice: item.unitPrice,
        totalPrice: item.totalPrice,
      }));
      await this.prisma.billItem.createMany({ data: itemsData });
    }

    // 5. Duplicar taxas
    if (originalBill.fees.length > 0) {
      const feesData = originalBill.fees.map((fee) => ({
        billId: newBill.id,
        type: fee.type,
        value: fee.value,
        description: fee.description,
      }));
      await this.prisma.fee.createMany({ data: feesData });
    }

    // 6. Retornar nova conta com dados completos
    const newBillWithData = await this.prisma.bill.findUnique({
      where: { id: newBill.id },
      include: {
        items: true,
        participants: true,
        fees: true,
      },
    });

    return {
      ...newBillWithData,
      message:
        'Conta duplicada com sucesso. Você pode editar os itens e participantes.',
    };
  }
}
