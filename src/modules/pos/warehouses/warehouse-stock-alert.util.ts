import { PrismaClient } from '@prisma/client';

export interface OtherWarehouseStockEntry {
  warehouseId: string;
  warehouseName: string;
  quantity: number;
}

function round3(value: number): number {
  return Math.round((Number(value) || 0) * 1000) / 1000;
}

function formatQty(value: number): string {
  const r = round3(value);
  return Number.isInteger(r) ? String(r) : String(r);
}

/**
 * 468b (Etapa 3): mensaje en voseo sugiriendo traspasar cuando hay existencia en otras bodegas.
 * Ej: "Traspasá: hay 20 en Bodega Norte" o "Traspasá: hay 20 en Bodega Norte y 5 en Bodega Sur".
 */
export function formatWarehouseTransferSuggestion(
  entries: OtherWarehouseStockEntry[],
): string | null {
  if (!entries || entries.length === 0) return null;
  if (entries.length === 1) {
    return `Traspasá: hay ${formatQty(entries[0].quantity)} en ${entries[0].warehouseName}`;
  }
  const parts = entries.map((e) => `${formatQty(e.quantity)} en ${e.warehouseName}`);
  const last = parts.pop()!;
  return `Traspasá: hay ${parts.join(', ')} y ${last}`;
}

/**
 * 468b (Etapa 3): carga el desglose de existencia en bodegas secundarias (> 0)
 * para un lote de productIds de un negocio.
 */
export async function loadOtherWarehousesStockMap(
  prisma: Pick<PrismaClient, 'posWarehouseStock'>,
  businessId: string,
  productIds: string[],
): Promise<Map<string, OtherWarehouseStockEntry[]>> {
  const map = new Map<string, OtherWarehouseStockEntry[]>();
  const uniqueIds = Array.from(new Set(productIds.filter(Boolean)));
  if (uniqueIds.length === 0) return map;

  const rows = await prisma.posWarehouseStock.findMany({
    where: {
      businessId,
      productId: { in: uniqueIds },
      quantity: { gt: 0 },
      warehouse: { isMain: false },
    },
    select: {
      productId: true,
      warehouseId: true,
      quantity: true,
      warehouse: { select: { name: true } },
    },
    orderBy: [{ quantity: 'desc' }, { warehouse: { name: 'asc' } }],
  });

  for (const r of rows) {
    const qty = round3(Number(r.quantity || 0));
    if (qty <= 0) continue;
    const list = map.get(r.productId) || [];
    list.push({
      warehouseId: r.warehouseId,
      warehouseName: r.warehouse.name,
      quantity: qty,
    });
    map.set(r.productId, list);
  }

  return map;
}
