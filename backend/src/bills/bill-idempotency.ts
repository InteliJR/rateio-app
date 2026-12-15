import { createHash } from 'crypto';
import {
  BadRequestException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { isUUID } from 'class-validator';
import { IdempotencyKey, Prisma } from '@prisma/client';

export const IDEMPOTENCY_OPERATIONS = {
  CREATE_WITH_IMAGE: 'CREATE_WITH_IMAGE',
  ATTACH_IMAGE: 'ATTACH_IMAGE',
  RETRY_OCR: 'RETRY_OCR',
} as const;

export type IdempotencyOperation =
  (typeof IDEMPOTENCY_OPERATIONS)[keyof typeof IDEMPOTENCY_OPERATIONS];

type HashPayload = Record<string, string | number | null | undefined>;

/**
 * Hash do que identifica a requisição. Em envios multipart cobre os metadados (nome
 * do estabelecimento, tipo e tamanho do arquivo) e o SHA-256 dos bytes da foto
 * (`contentSha256`): a mesma chave com a mesma foto é replay, e com OUTRA foto é
 * recusada com 422. Sem os bytes disponíveis, o campo fica de fora e o hash volta a
 * cobrir só os metadados.
 */
export function hashIdempotentRequest(
  operation: IdempotencyOperation,
  payload: HashPayload,
): string {
  const normalized = Object.keys(payload)
    .sort()
    .map((field) => [field, payload[field] ?? null]);

  return createHash('sha256')
    .update(JSON.stringify([operation, normalized]))
    .digest('hex');
}

/**
 * Valida o cabeçalho Idempotency-Key. Ausente = sem idempotência (comportamento
 * anterior); presente e fora do formato UUID = 400.
 */
export function parseIdempotencyKey(
  value: string | string[] | undefined,
): string | undefined {
  if (value === undefined || value === '') {
    return undefined;
  }

  if (typeof value !== 'string' || !isUUID(value)) {
    throw new BadRequestException('Idempotency-Key deve ser um UUID.');
  }

  return value.toLowerCase();
}

export function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { code?: string }).code === 'P2002'
  );
}

/**
 * A violação de unicidade é da chave de idempotência (userId + key)?
 *
 * O Prisma informa a constraint violada em `meta.target`: normalmente a lista de
 * colunas (['userId', 'key']), às vezes o nome do índice. Outra constraint (por
 * exemplo credit_transactions.idempotencyKey, que também é única, ou ocr_jobs.billId)
 * NÃO é conflito de chave de idempotência e tem de continuar sendo um erro.
 *
 * Tolerante de propósito: se o alvo não vier, ou vier num formato desconhecido,
 * devolve true e a consulta da chave decide (o comportamento anterior). Assim um
 * formato inesperado nunca transforma um replay legítimo em erro.
 */
export function isIdempotencyKeyViolation(error: unknown): boolean {
  if (!isUniqueViolation(error)) {
    return false;
  }

  const target = (error as { meta?: { target?: unknown } }).meta?.target;
  const names = Array.isArray(target)
    ? target.map(String)
    : typeof target === 'string' && target !== ''
      ? [target]
      : [];

  if (names.length === 0) {
    return true;
  }

  const byColumns = names.includes('userId') && names.includes('key');
  const byIndexName = names.some((name) => name.includes('idempotency_keys'));

  return byColumns || byIndexName;
}

/**
 * Procura uma chave já usada pelo usuário. Devolve o registro quando é um replay
 * legítimo, null quando a chave é nova e lança 422 se a chave já foi usada em
 * outra operação ou com outro payload.
 */
export async function findIdempotentReplay(
  client: Pick<Prisma.TransactionClient, 'idempotencyKey'>,
  userId: string,
  key: string,
  operation: IdempotencyOperation,
  requestHash: string,
): Promise<IdempotencyKey | null> {
  const record = await client.idempotencyKey.findUnique({
    where: { userId_key: { userId, key } },
  });

  if (!record) {
    return null;
  }

  if (record.operation !== operation || record.requestHash !== requestHash) {
    throw new UnprocessableEntityException(
      'Chave de idempotência já utilizada com outra requisição.',
    );
  }

  return record;
}
