import { Prisma, User } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

type PrismaLike = PrismaService | Prisma.TransactionClient;

export interface SafeEmailLookupResult {
  user: User | null;
  ambiguous: boolean;
}

/**
 * 431a - Normaliza un correo electrónico de usuario para guardarlo o comparar duplicados:
 * elimina espacios al inicio/fin y convierte a minúsculas.
 */
export function normalizeUserEmail(email: string): string {
  return (email || '').trim().toLowerCase();
}

/**
 * 431a - Busca un usuario por correo sin distinguir mayúsculas ni espacios al inicio/fin.
 * Consulta SQL parametrizada (sin concatenar el correo).
 *
 * Regla de desempate ante cuentas repetidas que solo difieren en mayúsculas:
 * - 0 coincidencias -> { user: null, ambiguous: false }
 * - 1 coincidencia  -> { user, ambiguous: false }
 * - 2+ coincidencias:
 *     * Si existe coincidencia exacta (primero tal cual, luego sin espacios extremos) -> gana la exacta.
 *     * Si no hay coincidencia exacta -> { user: null, ambiguous: true } (nunca entra a una cuenta ambigua).
 */
export async function findUserByEmailSafe(
  prisma: PrismaLike,
  rawEmail: string,
): Promise<SafeEmailLookupResult> {
  const trimmed = (rawEmail || '').trim();
  if (!trimmed) {
    return { user: null, ambiguous: false };
  }

  const candidates = await prisma.$queryRaw<{ id: string; email: string }[]>`
    SELECT "id", "email"
    FROM "users"
    WHERE LOWER(BTRIM("email")) = LOWER(${trimmed})
  `;

  if (candidates.length === 0) {
    return { user: null, ambiguous: false };
  }

  if (candidates.length === 1) {
    const user = await prisma.user.findUnique({
      where: { id: candidates[0].id },
    });
    return { user, ambiguous: false };
  }

  const exact =
    candidates.find((c) => c.email === rawEmail) ||
    candidates.find((c) => c.email === trimmed);

  if (!exact) {
    return { user: null, ambiguous: true };
  }

  const user = await prisma.user.findUnique({
    where: { id: exact.id },
  });
  return { user, ambiguous: false };
}

/**
 * 431a - Verifica si ya existe algún usuario con el mismo correo al ignorar mayúsculas y espacios.
 * Consulta SQL parametrizada.
 */
export async function findConflictingUserByEmail(
  prisma: PrismaLike,
  rawEmail: string,
  excludeUserId?: string,
): Promise<{ id: string; email: string } | null> {
  const normalized = normalizeUserEmail(rawEmail);
  if (!normalized) {
    return null;
  }

  const rows = excludeUserId
    ? await prisma.$queryRaw<{ id: string; email: string }[]>`
        SELECT "id", "email"
        FROM "users"
        WHERE LOWER(BTRIM("email")) = ${normalized}
          AND "id" <> ${excludeUserId}
        LIMIT 1
      `
    : await prisma.$queryRaw<{ id: string; email: string }[]>`
        SELECT "id", "email"
        FROM "users"
        WHERE LOWER(BTRIM("email")) = ${normalized}
        LIMIT 1
      `;

  return rows[0] ?? null;
}
