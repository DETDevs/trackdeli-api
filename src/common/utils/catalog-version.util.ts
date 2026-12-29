import { Prisma, PrismaClient } from '@prisma/client';

type PrismaLike = PrismaClient | Prisma.TransactionClient;

/**
 * 458a — Sella businesses."catalogUpdatedAt" con UTC actual mediante SQL directo
 * (sin modificar otras columnas ni depender del TZ de la sesión de Postgres).
 * Se usa ante borrados físicos (categorías, clientes, etc.) y cambios de configuración
 * o módulos que afectan el contenido de /pos/catalog-snapshot.
 */
export async function touchBusinessCatalogVersion(
  db: PrismaLike,
  businessId: string | null | undefined,
): Promise<void> {
  if (!businessId) return;
  const nowIso = new Date().toISOString();
  await (db as any).$executeRaw`
    UPDATE "businesses"
    SET "catalogUpdatedAt" = (CAST(${nowIso} AS TIMESTAMPTZ) AT TIME ZONE 'UTC')
    WHERE "id" = ${businessId}
  `;
}

/**
 * 458a — Sella businesses."catalogUpdatedAt" para todas las sucursales de una organización
 * (por ejemplo al activar o desactivar catálogo compartido).
 */
export async function touchOrganizationCatalogVersion(
  db: PrismaLike,
  organizationId: string | null | undefined,
): Promise<void> {
  if (!organizationId) return;
  const nowIso = new Date().toISOString();
  await (db as any).$executeRaw`
    UPDATE "businesses"
    SET "catalogUpdatedAt" = (CAST(${nowIso} AS TIMESTAMPTZ) AT TIME ZONE 'UTC')
    WHERE "organizationId" = ${organizationId}
  `;
}
