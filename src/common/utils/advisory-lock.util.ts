import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';

/**
 * 384b — Helper único de candados de sesión PostgreSQL sobre conexión dedicada efímera.
 *
 * Por qué existe:
 * - Un candado de sesión (`pg_try_advisory_lock` / `pg_advisory_lock`) pertenece a una
 *   conexión física de PostgreSQL.
 * - Si se toma y se suelta sobre el pool compartido de Prisma (`connection_limit=25`),
 *   el `unlock` puede caer en otra conexión del pool y el candado queda tomado en una
 *   conexión `idle` hasta que muera el proceso.
 * - Este helper crea un `PrismaClient` efímero con `connection_limit=1` exclusivo para
 *   el par `lock`/`unlock` (el trabajo de negocio sigue usando el `PrismaService` principal,
 *   sin transacciones largas ni conexiones `idle in transaction`), y al terminar hace
 *   `unlock` + `$disconnect()` en `finally`.
 */

const DEFAULT_LOCK_POOL_TIMEOUT_SEC = '10';
const DEFAULT_BLOCKING_LOCK_TIMEOUT_MS = 10_000;

export interface AdvisoryLockLimiter {
  acquire(): Promise<void>;
  release(): void;
  readonly activeCount: number;
  readonly pendingCount: number;
}

/**
 * Semáforo FIFO simple en memoria para limitar el número máximo de clientes efímeros
 * simultáneos (p. ej. máximo 3 en `PushService.send`).
 */
export function createAdvisoryLockLimiter(maxConcurrent: number): AdvisoryLockLimiter {
  const limit = Math.max(1, Math.floor(maxConcurrent));
  let active = 0;
  const queue: Array<() => void> = [];

  return {
    acquire(): Promise<void> {
      if (active < limit) {
        active++;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        queue.push(() => {
          active++;
          resolve();
        });
      });
    },
    release(): void {
      active = Math.max(0, active - 1);
      const next = queue.shift();
      if (next) {
        next();
      }
    },
    get activeCount(): number {
      return active;
    },
    get pendingCount(): number {
      return queue.length;
    },
  };
}

/**
 * Arma la URL de conexión dedicada usando la API estándar `URL` (nunca concatenando strings).
 * Nunca se debe escribir su valor en logs.
 */
export function buildDedicatedLockDatabaseUrl(rawUrl?: string): string {
  const baseUrl = (rawUrl ?? process.env.DATABASE_URL ?? '').trim();
  if (!baseUrl) {
    throw new Error('DATABASE_URL no está configurada para el candado dedicado.');
  }
  const parsed = new URL(baseUrl);
  parsed.searchParams.set('connection_limit', '1');
  if (!parsed.searchParams.has('pool_timeout')) {
    parsed.searchParams.set('pool_timeout', DEFAULT_LOCK_POOL_TIMEOUT_SEC);
  }
  return parsed.toString();
}

function sanitizeDbErrorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err ?? 'desconocido');
  return raw.replace(/postgres(?:ql)?:\/\/[^\s"'<>]+/gi, '[redacted-db-url]');
}

function isPostgresLockTimeoutError(err: any): boolean {
  const pgCode = err?.meta?.code ?? err?.code;
  if (pgCode === '55P03') return true;
  const msg = String(err?.message || '');
  return /55P03|canceling statement due to lock timeout|lock timeout/i.test(msg);
}

async function safeDisconnectLockClient(
  client: PrismaClient,
  logger: Logger,
  lockLabel: string,
  jobName: string,
): Promise<void> {
  try {
    await client.$disconnect();
  } catch (err: unknown) {
    logger.warn(
      `[AdvisoryLock] No se pudo desconectar cliente efímero para ${lockLabel} (${jobName}): ${sanitizeDbErrorMessage(err)}`,
    );
  }
}

export type DedicatedTryLockResult<T> =
  | { acquired: true; result: T }
  | { acquired: false };

/**
 * Toma `pg_try_advisory_lock(lockId)` en una conexión dedicada (`connection_limit=1`).
 * - Si otra instancia ya tiene el candado, registra un aviso claro con `[lockId]` y `jobName`
 *   y retorna `{ acquired: false }` sin correr `fn`.
 * - Si no logra conectar a la base, registra el error y propaga la excepción (el trabajo no corre sin protección).
 * - Al finalizar, suelta el candado en la misma conexión y cierra el cliente con `$disconnect()`.
 */
export async function withDedicatedTryAdvisoryLock<T>(
  options: {
    lockId: number;
    jobName: string;
    logger: Logger;
    limiter?: AdvisoryLockLimiter;
  },
  fn: () => Promise<T>,
): Promise<DedicatedTryLockResult<T>> {
  const { lockId, jobName, logger, limiter } = options;
  const lockLabel = `[lockId=${lockId}]`;

  if (limiter) {
    await limiter.acquire();
  }

  let lockClient: PrismaClient | null = null;
  let acquired = false;

  try {
    const dbUrl = buildDedicatedLockDatabaseUrl();
    lockClient = new PrismaClient({
      datasources: { db: { url: dbUrl } },
    });

    try {
      await lockClient.$connect();
    } catch (connectErr: unknown) {
      logger.error(
        `[AdvisoryLock] Error conectando cliente dedicado para ${lockLabel} (${jobName}); el trabajo no se ejecutará sin protección: ${sanitizeDbErrorMessage(connectErr)}`,
      );
      throw connectErr;
    }

    const rows = await lockClient.$queryRaw<Array<{ locked: boolean }>>`
      SELECT pg_try_advisory_lock(${lockId}::int) AS locked
    `;
    if (!rows[0]?.locked) {
      logger.warn(
        `[AdvisoryLock] Candado ${lockLabel} tomado por otra instancia; se omite ${jobName}.`,
      );
      return { acquired: false };
    }

    acquired = true;
    const result = await fn();
    return { acquired: true, result };
  } finally {
    if (lockClient) {
      if (acquired) {
        await lockClient
          .$executeRaw`SELECT pg_advisory_unlock(${lockId}::int)`
          .catch((unlockErr: unknown) => {
            logger.warn(
              `[AdvisoryLock] Advertencia al liberar ${lockLabel} (${jobName}) antes de desconectar: ${sanitizeDbErrorMessage(unlockErr)}`,
            );
          });
      }
      await safeDisconnectLockClient(lockClient, logger, lockLabel, jobName);
    }
    if (limiter) {
      limiter.release();
    }
  }
}

export type DedicatedBlockingLockResult<T> =
  | { acquired: true; result: T }
  | { acquired: false; timedOut: true };

/**
 * Toma `pg_advisory_lock(namespaceId, lockKey)` con `SET lock_timeout` en una conexión
 * dedicada (`connection_limit=1`), opcionalmente acotado por un semáforo de concurrencia.
 * - Ante `lock_timeout` (`55P03`), registra `warn` con `[lockId=<namespaceId>:<lockKey>]` y
 *   retorna `{ acquired: false, timedOut: true }`.
 * - Si no logra conectar, registra el error y propaga la excepción (el trabajo no corre sin protección).
 * - Al finalizar, suelta el candado en la misma conexión y cierra el cliente con `$disconnect()`.
 */
export async function withDedicatedBlockingAdvisoryLock2<T>(
  options: {
    namespaceId: number;
    lockKey: number;
    jobName: string;
    logger: Logger;
    lockTimeoutMs?: number;
    limiter?: AdvisoryLockLimiter;
  },
  fn: () => Promise<T>,
): Promise<DedicatedBlockingLockResult<T>> {
  const { namespaceId, lockKey, jobName, logger, limiter } = options;
  const rawTimeout = options.lockTimeoutMs ?? DEFAULT_BLOCKING_LOCK_TIMEOUT_MS;
  const lockTimeoutMs =
    Number.isFinite(rawTimeout) && rawTimeout >= 500
      ? Math.floor(rawTimeout)
      : DEFAULT_BLOCKING_LOCK_TIMEOUT_MS;
  const lockLabel = `[lockId=${namespaceId}:${lockKey}]`;

  if (limiter) {
    await limiter.acquire();
  }

  let lockClient: PrismaClient | null = null;
  let acquired = false;

  try {
    const dbUrl = buildDedicatedLockDatabaseUrl();
    lockClient = new PrismaClient({
      datasources: { db: { url: dbUrl } },
    });

    try {
      await lockClient.$connect();
    } catch (connectErr: unknown) {
      logger.error(
        `[AdvisoryLock] Error conectando cliente dedicado para ${lockLabel} (${jobName}); el envío no se ejecutará sin protección: ${sanitizeDbErrorMessage(connectErr)}`,
      );
      throw connectErr;
    }

    await lockClient.$executeRawUnsafe(`SET lock_timeout = '${lockTimeoutMs}ms'`);

    try {
      await lockClient.$executeRaw`
        SELECT pg_advisory_lock(${namespaceId}::int, ${lockKey}::int)
      `;
    } catch (lockErr: unknown) {
      if (isPostgresLockTimeoutError(lockErr)) {
        logger.warn(
          `[AdvisoryLock] Timeout esperando candado ${lockLabel} en ${jobName} tras ${lockTimeoutMs}ms (55P03); se omite el envío.`,
        );
        return { acquired: false, timedOut: true };
      }
      throw lockErr;
    }

    acquired = true;
    const result = await fn();
    return { acquired: true, result };
  } finally {
    if (lockClient) {
      if (acquired) {
        await lockClient
          .$executeRaw`SELECT pg_advisory_unlock(${namespaceId}::int, ${lockKey}::int)`
          .catch((unlockErr: unknown) => {
            logger.warn(
              `[AdvisoryLock] Advertencia al liberar ${lockLabel} (${jobName}) antes de desconectar: ${sanitizeDbErrorMessage(unlockErr)}`,
            );
          });
      }
      await safeDisconnectLockClient(lockClient, logger, lockLabel, jobName);
    }
    if (limiter) {
      limiter.release();
    }
  }
}
