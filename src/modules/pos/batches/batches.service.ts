import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InventoryAdjustmentType, Prisma, StockMovementType } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { UpdateBatchDto } from './dto/update-batch.dto';
import { RegularizeBatchDto, RegularizeBatchMode } from './dto/regularize-batch.dto';
import {
  canUserViewCosts,
  ResolvedUserPermissionsContext,
} from '../../../common/utils/user-permissions.util';
import { parseAndValidateExpiryDate } from '../../../common/utils/expiry-date.util';
import { getStockMovementTypeLabel } from '../../../common/utils/stock-movement.util';

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export interface BatchAllocation {
  batchId: string;
  batchNumber: string;
  expiryDate: Date | null;
  quantity: number;
  cost: number | null;
  batchStockBefore?: number;
  batchStockAfter?: number;
}

export interface OfflineBatchAllocationResult {
  allocations: Array<{
    batchId: string;
    batchNumber: string;
    expiryDate: Date | null;
    quantity: number;
    cost: number | null;
    isExpired: boolean;
    batchStockBefore?: number;
    batchStockAfter?: number;
  }>;
  unallocatedQty: number;
  hasExpiredAllocations: boolean;
  totalAllocated: number;
  productStockAfter?: number;
}

export interface BatchReturnResult {
  batchId: string;
  batchNumber: string;
  quantity: number;
  batchStockBefore: number;
  batchStockAfter: number;
  isFallback: boolean;
}

@Injectable()
export class BatchesService {
  private readonly logger = new Logger(BatchesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  /**
   * Determina si un producto debe gestionar inventario por lotes.
   * Requiere que AMBOS flags (negocio y producto) sean true.
   */
  isTracked(
    business: { tracksBatches?: boolean | null } | null | undefined,
    product: { tracksBatches?: boolean | null } | null | undefined,
  ): boolean {
    return Boolean(business?.tracksBatches && product?.tracksBatches);
  }

  private getManaguaTodayYmd(): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Managua' }).format(
      new Date(),
    );
  }

  private getManaguaDateCompact(date?: Date): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Managua' })
      .format(date || new Date())
      .replace(/-/g, '');
  }

  private parseYmdToUtcDate(raw: Date | string): Date {
    const parsed = parseAndValidateExpiryDate(raw);
    if (!parsed) {
      throw new BadRequestException('La fecha de vencimiento no es válida.');
    }
    return parsed;
  }

  async getBatchesSum(
    tx: Prisma.TransactionClient | PrismaService,
    businessId: string,
    productId: string,
  ): Promise<number> {
    const result: any[] = await (tx as any).$queryRawUnsafe(
      `SELECT COALESCE(SUM("quantity"), 0)::numeric AS total FROM "pos_product_batches" WHERE "businessId" = $1 AND "productId" = $2;`,
      businessId,
      productId,
    );
    return round3(result.length > 0 ? Number(result[0].total) : 0);
  }

  private extractDateYmd(val: Date | string | null | undefined): string | null {
    if (!val) return null;
    if (val instanceof Date) {
      return isNaN(val.getTime()) ? null : val.toISOString().slice(0, 10);
    }
    const str = String(val).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
      return str.slice(0, 10);
    }
    const parsed = new Date(str);
    return isNaN(parsed.getTime()) ? null : parsed.toISOString().slice(0, 10);
  }

  private toManaguaYmd(val: Date | string | null | undefined): string | null {
    if (!val) return null;
    if (typeof val === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(val.trim())) {
      return val.trim();
    }
    const d = val instanceof Date ? val : new Date(val);
    if (isNaN(d.getTime())) return null;
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Managua' }).format(d);
  }

  private computeDaysToExpiry(
    expiryDate: Date | string | null | undefined,
    todayYmd: string,
  ): number | null {
    const expiryYmd = this.extractDateYmd(expiryDate);
    if (!expiryYmd) return null;
    const [ey, em, ed] = expiryYmd.split('-').map(Number);
    const [ty, tm, td] = todayYmd.split('-').map(Number);
    if ([ey, em, ed, ty, tm, td].some((n) => isNaN(n))) return null;
    const diffMs = Date.UTC(ey, em - 1, ed) - Date.UTC(ty, tm - 1, td);
    return Math.round(diffMs / 86400000);
  }

  /**
   * Recibe mercancía en un lote (compras o entradas).
   * Si el lote ya existe para este producto:
   * - Si las fechas de vencimiento difieren, rechaza con error claro.
   * - Si coincide o no tiene fecha, acumula la cantidad.
   * Mantiene Product.stock sincronizado con la suma de lotes.
   */
  async receive(
    tx: Prisma.TransactionClient,
    params: {
      businessId: string;
      productId: string;
      batchNumber: string;
      expiryDate?: Date | string | null;
      qty: number;
      cost?: number | null;
      purchaseItemId?: string | null;
    },
  ) {
    const trimmedBatch = params.batchNumber.trim();
    if (!trimmedBatch) {
      throw new BadRequestException('El número de lote no puede estar vacío');
    }

    let normalizedExpiry: Date | null = null;
    if (params.expiryDate) {
      normalizedExpiry = this.parseYmdToUtcDate(params.expiryDate);
    }

    const existing = await tx.productBatch.findUnique({
      where: {
        businessId_productId_batchNumber: {
          businessId: params.businessId,
          productId: params.productId,
          batchNumber: trimmedBatch,
        },
      },
    });

    let batch;
    if (existing) {
      const existingDateStr = existing.expiryDate
        ? new Date(existing.expiryDate).toISOString().slice(0, 10)
        : null;
      const newDateStr = normalizedExpiry
        ? normalizedExpiry.toISOString().slice(0, 10)
        : null;

      if (existingDateStr && newDateStr && existingDateStr !== newDateStr) {
        throw new BadRequestException(
          `El lote "${trimmedBatch}" ya existe con una fecha de vencimiento distinta (${existingDateStr} vs ${newDateStr}). No se puede sobrescribir.`,
        );
      }

      const newQty = round3(Number(existing.quantity) + params.qty);
      batch = await tx.productBatch.update({
        where: { id: existing.id },
        data: {
          quantity: newQty,
          ...(params.cost != null && { cost: new Prisma.Decimal(params.cost.toString()) }),
          ...(normalizedExpiry && !existing.expiryDate && { expiryDate: normalizedExpiry }),
          ...(params.purchaseItemId && { purchaseItemId: params.purchaseItemId }),
          updatedAt: new Date(),
        },
      });
    } else {
      batch = await tx.productBatch.create({
        data: {
          businessId: params.businessId,
          productId: params.productId,
          batchNumber: trimmedBatch,
          expiryDate: normalizedExpiry,
          quantity: params.qty,
          cost: params.cost != null ? new Prisma.Decimal(params.cost.toString()) : null,
          purchaseItemId: params.purchaseItemId ?? null,
        },
      });
    }

    await this.syncProductStock(tx, params.productId);
    return batch;
  }

  /**
   * Asignación FEFO (First Expired, First Out) con bloqueo a nivel de fila (FOR UPDATE).
   * Solo asigna lotes con quantity > 0 y no vencidos (expiryDate >= hoy o null).
   * Si no alcanza o solo hay vencidos, arroja error descriptivo.
   */
  async allocateFefo(
    tx: Prisma.TransactionClient,
    params: {
      businessId: string;
      productId: string;
      qty: number;
    },
  ): Promise<BatchAllocation[]> {
    const todayStr = new Date().toISOString().slice(0, 10);

    const batches: Array<{
      id: string;
      batchNumber: string;
      expiryDate: Date | null;
      quantity: any;
      cost: any;
    }> = await tx.$queryRawUnsafe(
      `SELECT "id", "batchNumber", "expiryDate", "quantity", "cost"
       FROM "pos_product_batches"
       WHERE "businessId" = $1
         AND "productId" = $2
         AND "quantity" > 0
         AND ("expiryDate" IS NULL OR "expiryDate" >= $3::date)
       ORDER BY "expiryDate" ASC NULLS LAST, "createdAt" ASC
       FOR UPDATE;`,
      params.businessId,
      params.productId,
      todayStr,
    );

    const totalAvailable = batches.reduce((sum, b) => sum + Number(b.quantity), 0);
    const requestedQty = round3(params.qty);

    if (totalAvailable < requestedQty) {
      // Verificar si existen lotes vencidos con stock para emitir el error preciso exigido
      const expiredBatches: any[] = await tx.$queryRawUnsafe(
        `SELECT "batchNumber", "expiryDate", "quantity"
         FROM "pos_product_batches"
         WHERE "businessId" = $1
           AND "productId" = $2
           AND "quantity" > 0
           AND "expiryDate" < $3::date
         ORDER BY "expiryDate" ASC
         LIMIT 1;`,
        params.businessId,
        params.productId,
        todayStr,
      );

      if (expiredBatches.length > 0) {
        const exp = expiredBatches[0];
        const d = new Date(exp.expiryDate);
        const day = String(d.getUTCDate()).padStart(2, '0');
        const month = String(d.getUTCMonth() + 1).padStart(2, '0');
        const year = d.getUTCFullYear();
        const formattedDate = `${day}/${month}/${year}`;
        throw new BadRequestException(
          `No se puede vender: producto vencido el ${formattedDate} (Lote: ${exp.batchNumber})`,
        );
      }

      throw new BadRequestException(
        `Stock insuficiente en lotes vigentes para el producto (disponible en lotes vigentes: ${round3(totalAvailable)}, solicitado: ${requestedQty})`,
      );
    }

    let remaining = requestedQty;
    const allocations: BatchAllocation[] = [];

    for (const batch of batches) {
      if (remaining <= 0) break;
      const batchQty = Number(batch.quantity);
      const take = Math.min(batchQty, remaining);
      const newBatchQty = round3(batchQty - take);

      await tx.productBatch.update({
        where: { id: batch.id },
        data: { quantity: newBatchQty },
      });

      allocations.push({
        batchId: batch.id,
        batchNumber: batch.batchNumber,
        expiryDate: batch.expiryDate,
        quantity: take,
        cost: batch.cost != null ? Number(batch.cost) : null,
        batchStockBefore: round3(batchQty),
        batchStockAfter: newBatchQty,
      });

      remaining = round3(remaining - take);
    }

    await this.syncProductStock(tx, params.productId);
    return allocations;
  }

  /**
   * Asignación de lotes para ventas OFFLINE sincronizadas (186d).
   * Regla no negociable: Una venta offline YA OCURRIÓ, el cliente se llevó el producto.
   * Por motivos de inventario/lotes la venta NUNCA se rechaza.
   * Orden de asignación:
   * (a) Lotes vigentes (expiryDate IS NULL o >= hoy) ordenados por FEFO.
   * (b) Si no alcanza, lotes vencidos ordenados por FEFO (marcados como isExpired: true).
   * (c) Si aún falta, la cantidad restante queda sin lote (unallocatedQty > 0).
   * Ningún lote queda con cantidad negativa (mínimo 0).
   * Product.stock se sincroniza con la suma de lotes restantes (invariante del modelo).
   */
  async allocateOffline(
    tx: Prisma.TransactionClient,
    params: {
      businessId: string;
      productId: string;
      qty: number;
    },
  ): Promise<OfflineBatchAllocationResult> {
    const todayStr = new Date().toISOString().slice(0, 10);
    const requestedQty = round3(params.qty);

    if (requestedQty <= 0) {
      return {
        allocations: [],
        unallocatedQty: 0,
        hasExpiredAllocations: false,
        totalAllocated: 0,
      };
    }

    // Consulta con bloqueo FOR UPDATE: primero lotes vigentes, luego vencidos
    const batches: Array<{
      id: string;
      batchNumber: string;
      expiryDate: Date | null;
      quantity: any;
      cost: any;
    }> = await tx.$queryRawUnsafe(
      `SELECT "id", "batchNumber", "expiryDate", "quantity", "cost"
       FROM "pos_product_batches"
       WHERE "businessId" = $1
         AND "productId" = $2
         AND "quantity" > 0
       ORDER BY
         CASE WHEN ("expiryDate" IS NULL OR "expiryDate" >= $3::date) THEN 0 ELSE 1 END ASC,
         "expiryDate" ASC NULLS LAST,
         "createdAt" ASC
       FOR UPDATE;`,
      params.businessId,
      params.productId,
      todayStr,
    );

    let remaining = requestedQty;
    const allocations: OfflineBatchAllocationResult['allocations'] = [];
    let hasExpiredAllocations = false;
    let totalAllocated = 0;

    for (const batch of batches) {
      if (remaining <= 0) break;
      const batchQty = Number(batch.quantity);
      if (batchQty <= 0) continue;

      const take = Math.min(batchQty, remaining);
      const newBatchQty = round3(batchQty - take);

      await tx.productBatch.update({
        where: { id: batch.id },
        data: { quantity: newBatchQty },
      });

      const isExpired = Boolean(
        batch.expiryDate &&
          new Date(batch.expiryDate).toISOString().slice(0, 10) < todayStr,
      );

      if (isExpired) {
        hasExpiredAllocations = true;
      }

      allocations.push({
        batchId: batch.id,
        batchNumber: batch.batchNumber,
        expiryDate: batch.expiryDate,
        quantity: take,
        cost: batch.cost != null ? Number(batch.cost) : null,
        isExpired,
        batchStockBefore: round3(batchQty),
        batchStockAfter: newBatchQty,
      });

      totalAllocated = round3(totalAllocated + take);
      remaining = round3(remaining - take);
    }

    const unallocatedQty = round3(Math.max(0, remaining));

    const productStockAfter = await this.syncProductStock(tx, params.productId);

    return {
      allocations,
      unallocatedQty,
      hasExpiredAllocations,
      totalAllocated,
      productStockAfter,
    };
  }

  /**
   * Reingresa cantidades a los lotes originales de donde salió una venta.
   * Si no existen asignaciones previas (SaleItemBatch) o queda remanente sin asignar,
   * devuelve el stock al lote vigente más próximo a vencer o crea DEV-AAAAMMDD.
   * Nunca pierde stock en silencio.
   */
  async returnToBatches(
    tx: Prisma.TransactionClient,
    saleItemId: string,
    returnQty: number,
    fallbackContext?: {
      businessId: string;
      productId: string;
      cost?: number | null;
      occurredAt?: Date;
    },
  ): Promise<BatchReturnResult[]> {
    const allocations = await tx.saleItemBatch.findMany({
      where: { saleItemId },
      include: { batch: true },
      orderBy: { createdAt: 'desc' },
    });

    const results: BatchReturnResult[] = [];
    let toReturn = round3(returnQty);
    let resolvedProductId: string | null =
      fallbackContext?.productId || allocations[0]?.batch?.productId || null;
    let resolvedBusinessId: string | null =
      fallbackContext?.businessId || allocations[0]?.batch?.businessId || null;
    let resolvedCost: number | null =
      fallbackContext?.cost !== undefined ? fallbackContext.cost : null;

    for (const alloc of allocations) {
      if (toReturn <= 0) break;
      const allocQty = Number(alloc.quantity);
      const restoreQty = Math.min(allocQty, toReturn);
      if (restoreQty <= 0) continue;

      const currentBatch = await tx.productBatch.findUnique({
        where: { id: alloc.batchId },
        select: { id: true, batchNumber: true, quantity: true, productId: true, businessId: true },
      });
      if (!currentBatch) continue;

      const batchBefore = round3(Number(currentBatch.quantity));
      const batchAfter = round3(batchBefore + restoreQty);

      await tx.productBatch.update({
        where: { id: currentBatch.id },
        data: {
          quantity: { increment: restoreQty },
        },
      });

      results.push({
        batchId: currentBatch.id,
        batchNumber: currentBatch.batchNumber,
        quantity: restoreQty,
        batchStockBefore: batchBefore,
        batchStockAfter: batchAfter,
        isFallback: false,
      });

      resolvedProductId = currentBatch.productId;
      resolvedBusinessId = currentBatch.businessId;
      toReturn = round3(toReturn - restoreQty);
    }

    // Fallback: si no había SaleItemBatch o quedó remanente por devolver
    if (toReturn > 0) {
      if (!resolvedProductId || !resolvedBusinessId) {
        const saleItem = await tx.saleItem.findUnique({
          where: { id: saleItemId },
          include: {
            sale: { select: { businessId: true } },
            product: { select: { id: true, cost: true } },
          },
        });
        if (saleItem?.productId && saleItem.sale?.businessId) {
          resolvedProductId = resolvedProductId || saleItem.productId;
          resolvedBusinessId = resolvedBusinessId || saleItem.sale.businessId;
          if (resolvedCost === null && saleItem.product?.cost != null) {
            resolvedCost = Number(saleItem.product.cost);
          }
        }
      }

      if (resolvedProductId && resolvedBusinessId) {
        const todayYmd = this.getManaguaTodayYmd();
        const candidateBatches: Array<{
          id: string;
          batchNumber: string;
          quantity: any;
        }> = await tx.$queryRawUnsafe(
          `SELECT "id", "batchNumber", "quantity"
           FROM "pos_product_batches"
           WHERE "businessId" = $1
             AND "productId" = $2
             AND ("expiryDate" IS NULL OR "expiryDate" >= $3::date)
           ORDER BY "expiryDate" ASC NULLS LAST, "createdAt" ASC
           LIMIT 1
           FOR UPDATE;`,
          resolvedBusinessId,
          resolvedProductId,
          todayYmd,
        );

        if (candidateBatches.length > 0) {
          const target = candidateBatches[0];
          const batchBefore = round3(Number(target.quantity));
          const batchAfter = round3(batchBefore + toReturn);

          await tx.productBatch.update({
            where: { id: target.id },
            data: { quantity: { increment: toReturn } },
          });

          results.push({
            batchId: target.id,
            batchNumber: target.batchNumber,
            quantity: toReturn,
            batchStockBefore: batchBefore,
            batchStockAfter: batchAfter,
            isFallback: true,
          });
        } else {
          const devBatchNumber = `DEV-${this.getManaguaDateCompact(fallbackContext?.occurredAt)}`;
          const existingDev = await tx.productBatch.findUnique({
            where: {
              businessId_productId_batchNumber: {
                businessId: resolvedBusinessId,
                productId: resolvedProductId,
                batchNumber: devBatchNumber,
              },
            },
          });

          if (existingDev) {
            const batchBefore = round3(Number(existingDev.quantity));
            const batchAfter = round3(batchBefore + toReturn);
            await tx.productBatch.update({
              where: { id: existingDev.id },
              data: { quantity: { increment: toReturn } },
            });
            results.push({
              batchId: existingDev.id,
              batchNumber: existingDev.batchNumber,
              quantity: toReturn,
              batchStockBefore: batchBefore,
              batchStockAfter: batchAfter,
              isFallback: true,
            });
          } else {
            const createdDev = await tx.productBatch.create({
              data: {
                businessId: resolvedBusinessId,
                productId: resolvedProductId,
                batchNumber: devBatchNumber,
                expiryDate: null,
                quantity: toReturn,
                cost: resolvedCost != null ? new Prisma.Decimal(resolvedCost.toString()) : null,
              },
            });
            results.push({
              batchId: createdDev.id,
              batchNumber: createdDev.batchNumber,
              quantity: toReturn,
              batchStockBefore: 0,
              batchStockAfter: toReturn,
              isFallback: true,
            });
          }
        }
      }
    }

    if (resolvedProductId) {
      await this.syncProductStock(tx, resolvedProductId);
    }

    return results;
  }

  /**
   * Ajuste de stock por lote.
   * - Si delta < 0:
   *   - Si tipo es EXPIRED: requiere batchId (incluso si está vencido).
   *   - Si no hay batchId: aplica salida FEFO.
   * - Si delta > 0:
   *   - Si no hay batchId: crea/incrementa lote 'AJUSTE' sin fecha.
   */
  async adjust(
    tx: Prisma.TransactionClient,
    params: {
      businessId: string;
      productId: string;
      delta: number;
      type?: InventoryAdjustmentType;
      batchId?: string;
    },
  ) {
    const delta = round3(params.delta);

    if (delta < 0) {
      const take = Math.abs(delta);

      if (params.type === InventoryAdjustmentType.EXPIRED) {
        if (!params.batchId) {
          throw new BadRequestException(
            'El ajuste por vencimiento (EXPIRED) requiere especificar el lote (batchId)',
          );
        }
        const batch = await tx.productBatch.findFirst({
          where: {
            id: params.batchId,
            businessId: params.businessId,
            productId: params.productId,
          },
        });
        if (!batch) {
          throw new NotFoundException(`Lote '${params.batchId}' no encontrado`);
        }
        if (Number(batch.quantity) < take) {
          throw new BadRequestException(
            `El lote ${batch.batchNumber} solo tiene ${batch.quantity} unidades (solicitado a dar de baja: ${take})`,
          );
        }
        const updated = await tx.productBatch.update({
          where: { id: batch.id },
          data: { quantity: { decrement: take } },
        });
        await this.syncProductStock(tx, params.productId);
        return { batchId: updated.id, batchNumber: updated.batchNumber, quantity: -take };
      }

      if (params.batchId) {
        const batch = await tx.productBatch.findFirst({
          where: {
            id: params.batchId,
            businessId: params.businessId,
            productId: params.productId,
          },
        });
        if (!batch) {
          throw new NotFoundException(`Lote '${params.batchId}' no encontrado`);
        }
        if (Number(batch.quantity) < take) {
          throw new BadRequestException(
            `El lote ${batch.batchNumber} solo tiene ${batch.quantity} unidades (solicitado: ${take})`,
          );
        }
        const updated = await tx.productBatch.update({
          where: { id: batch.id },
          data: { quantity: { decrement: take } },
        });
        await this.syncProductStock(tx, params.productId);
        return { batchId: updated.id, batchNumber: updated.batchNumber, quantity: -take };
      }

      // Sin batchId específico: salida FEFO
      const allocs = await this.allocateFefo(tx, {
        businessId: params.businessId,
        productId: params.productId,
        qty: take,
      });
      return allocs[0];
    }

    if (delta > 0) {
      if (params.batchId) {
        const batch = await tx.productBatch.findFirst({
          where: {
            id: params.batchId,
            businessId: params.businessId,
            productId: params.productId,
          },
        });
        if (!batch) {
          throw new NotFoundException(`Lote '${params.batchId}' no encontrado`);
        }
        const updated = await tx.productBatch.update({
          where: { id: batch.id },
          data: { quantity: { increment: delta } },
        });
        await this.syncProductStock(tx, params.productId);
        return { batchId: updated.id, batchNumber: updated.batchNumber, quantity: delta };
      }

      // Delta positivo sin batchId -> acumula o crea lote 'AJUSTE'
      const batch = await this.receive(tx, {
        businessId: params.businessId,
        productId: params.productId,
        batchNumber: 'AJUSTE',
        expiryDate: null,
        qty: delta,
      });
      return { batchId: batch.id, batchNumber: 'AJUSTE', quantity: delta };
    }

    return null;
  }

  /**
   * Crea un lote inicial por la diferencia (currentStock - SUM(lotes)) cuando un producto
   * activa tracksBatches o se crea con stock inicial. Si el nombre 'INICIAL' ya existe,
   * usa 'INICIAL-2', 'INICIAL-3', etc.
   */
  async ensureInitialBatch(
    tx: Prisma.TransactionClient | PrismaService,
    businessId: string,
    productId: string,
    currentStock: number,
    cost?: number | null,
    customBatch?: { batchNumber?: string; expiryDate?: Date | null },
    options?: {
      userId?: string;
      recordMovement?: boolean;
      concept?: string;
    },
  ) {
    const normalizedStock = round3(Number(currentStock));
    if (normalizedStock <= 0) return null;

    const batchesSum = await this.getBatchesSum(tx, businessId, productId);
    const diff = round3(normalizedStock - batchesSum);
    if (diff <= 0) return null;

    const baseBatchNumber = customBatch?.batchNumber?.trim() || 'INICIAL';
    const expiryDate =
      customBatch?.expiryDate !== undefined && customBatch?.expiryDate !== null
        ? this.parseYmdToUtcDate(customBatch.expiryDate)
        : null;

    const existingBatches: Array<{ batchNumber: string }> = await (tx as any).productBatch.findMany({
      where: { businessId, productId },
      select: { batchNumber: true },
    });
    const usedNames = new Set(existingBatches.map((b) => b.batchNumber));

    let batchNumber = baseBatchNumber;
    let suffix = 2;
    while (usedNames.has(batchNumber)) {
      batchNumber = `${baseBatchNumber}-${suffix}`;
      suffix++;
    }

    const batch = await (tx as any).productBatch.create({
      data: {
        businessId,
        productId,
        batchNumber,
        expiryDate,
        quantity: diff,
        cost: cost != null ? new Prisma.Decimal(cost.toString()) : null,
      },
    });

    await this.syncProductStock(tx as any, productId);

    if (options?.recordMovement) {
      let resolvedUserId =
        options.userId && options.userId !== 'system' ? options.userId : undefined;
      if (!resolvedUserId) {
        const fallbackUser = await (tx as any).user.findFirst({
          where: { businessId },
          select: { id: true },
        });
        resolvedUserId = fallbackUser?.id;
      }

      if (resolvedUserId) {
        await (tx as any).stockMovement.create({
          data: {
            businessId,
            productId,
            userId: resolvedUserId,
            type: StockMovementType.INITIAL,
            quantity: diff,
            stockBefore: normalizedStock,
            stockAfter: normalizedStock,
            cost: cost != null ? new Prisma.Decimal(cost.toString()) : null,
            concept:
              options.concept ||
              `Activación de control de lotes (Lote: ${batchNumber}, lote 0 → ${diff})`,
            batchId: batch.id,
          },
        });
      }
    }

    return batch;
  }

  /**
   * Invariante estricto: Product.stock = SUM(ProductBatch.quantity)
   */
  async syncProductStock(tx: Prisma.TransactionClient, productId: string): Promise<number> {
    const result: any[] = await tx.$queryRawUnsafe(
      `SELECT COALESCE(SUM("quantity"), 0)::numeric AS total FROM "pos_product_batches" WHERE "productId" = $1;`,
      productId,
    );
    const total = round3(result.length > 0 ? Number(result[0].total) : 0);
    await tx.product.update({
      where: { id: productId },
      data: { stock: total },
    });
    return total;
  }

  /**
   * Lista productos del negocio con control de lotes donde Product.stock != SUM(ProductBatch.quantity).
   */
  async getMismatches(businessId: string) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { tracksBatches: true },
    });
    if (!business?.tracksBatches) {
      return { data: [], total: 0 };
    }

    const rows: Array<{
      productId: string;
      name: string;
      sku: string | null;
      productStock: any;
      batchesSum: any;
      difference: any;
    }> = await this.prisma.$queryRawUnsafe(
      `SELECT
        p."id" AS "productId",
        p."name" AS "name",
        p."sku" AS "sku",
        ROUND(p."stock"::numeric, 3) AS "productStock",
        ROUND(COALESCE(lotes."suma_lotes", 0)::numeric, 3) AS "batchesSum",
        ROUND((p."stock" - COALESCE(lotes."suma_lotes", 0))::numeric, 3) AS "difference"
      FROM "pos_products" p
      LEFT JOIN (
        SELECT "productId", SUM("quantity") AS "suma_lotes"
        FROM "pos_product_batches"
        WHERE "businessId" = $1
        GROUP BY "productId"
      ) lotes ON lotes."productId" = p."id"
      WHERE p."businessId" = $1
        AND p."tracksBatches" = true
        AND p."trackStock" = true
        AND ROUND(p."stock"::numeric, 3) <> ROUND(COALESCE(lotes."suma_lotes", 0)::numeric, 3)
      ORDER BY ABS(p."stock" - COALESCE(lotes."suma_lotes", 0)) DESC, p."name" ASC;`,
      businessId,
    );

    const data = rows.map((r) => ({
      productId: r.productId,
      name: r.name,
      sku: r.sku || null,
      productStock: round3(Number(r.productStock ?? 0)),
      batchesSum: round3(Number(r.batchesSum ?? 0)),
      difference: round3(Number(r.difference ?? 0)),
    }));

    return {
      data,
      total: data.length,
    };
  }

  /**
   * Regulariza el desfase entre Product.stock y SUM(ProductBatch.quantity) para un producto.
   * Modos: CREATE_BATCH, ASSIGN_TO_BATCH, MATCH_BATCHES, REDUCE_BATCH.
   * Todo en una sola transacción con SELECT ... FOR UPDATE sobre el producto.
   */
  async regularizeProductBatches(
    businessId: string,
    productId: string,
    dto: RegularizeBatchDto,
    userId: string,
    userRole: string,
  ) {
    if (!userId || !userId.trim() || userId === 'system') {
      throw new BadRequestException(
        'Se requiere un usuario autenticado para regularizar lotes.',
      );
    }

    const reason = dto.reason?.trim();
    if (!reason) {
      throw new BadRequestException('El motivo es obligatorio');
    }

    const parsedExpiry =
      dto.expiryDate !== undefined && dto.expiryDate !== null && dto.expiryDate.trim() !== ''
        ? this.parseYmdToUtcDate(dto.expiryDate)
        : null;

    return this.prisma.$transaction(async (tx) => {
      const business = await tx.business.findUnique({
        where: { id: businessId },
        select: { id: true, tracksBatches: true },
      });
      if (!business?.tracksBatches) {
        throw new BadRequestException(
          'El negocio no tiene habilitado el control de lotes.',
        );
      }

      const lockedRows = await tx.$queryRaw<
        Array<{
          id: string;
          name: string;
          sku: string | null;
          stock: Prisma.Decimal;
          cost: Prisma.Decimal | null;
          trackStock: boolean;
          tracksBatches: boolean;
        }>
      >`
        SELECT "id", "name", "sku", "stock", "cost", "trackStock", "tracksBatches"
        FROM "pos_products"
        WHERE "id" = ${productId} AND "businessId" = ${businessId}
        FOR UPDATE
      `;

      if (!lockedRows.length) {
        throw new NotFoundException('Producto no encontrado');
      }

      const lockedProduct = lockedRows[0];
      if (!lockedProduct.tracksBatches || !lockedProduct.trackStock) {
        throw new BadRequestException(
          'Este producto no tiene habilitado el control de lotes.',
        );
      }

      const productStockBefore = round3(Number(lockedProduct.stock));
      const batchesSumBefore = await this.getBatchesSum(tx, businessId, productId);
      const diff = round3(productStockBefore - batchesSumBefore);

      if (diff === 0) {
        throw new BadRequestException(
          'El stock del producto ya coincide con sus lotes.',
        );
      }

      const costDec =
        lockedProduct.cost != null
          ? new Prisma.Decimal(lockedProduct.cost.toString())
          : null;

      let affectedBatch: {
        id: string;
        batchNumber: string;
        expiryDate: Date | null;
        quantity: number;
      } | null = null;
      let batchQtyBefore: number | null = null;
      let batchQtyAfter: number | null = null;
      let productStockAfter = productStockBefore;
      let movementQty = 0;
      let adjustmentQtyDelta = 0;
      let concept = '';
      let adjustmentNotes = '';

      if (dto.mode === RegularizeBatchMode.CREATE_BATCH) {
        if (diff < 0) {
          throw new BadRequestException(
            `El modo CREATE_BATCH solo aplica cuando el stock del producto supera la suma de lotes (diferencia actual: ${diff}). Usá REDUCE_BATCH o MATCH_BATCHES.`,
          );
        }

        const explicitBatchNumber = dto.batchNumber?.trim();
        let targetBatchNumber: string;
        if (explicitBatchNumber) {
          const existing = await tx.productBatch.findUnique({
            where: {
              businessId_productId_batchNumber: {
                businessId,
                productId,
                batchNumber: explicitBatchNumber,
              },
            },
          });
          if (existing) {
            throw new ConflictException(
              `Ya existe un lote con el número '${explicitBatchNumber}' para este producto`,
            );
          }
          targetBatchNumber = explicitBatchNumber;
        } else {
          const baseName = `REG-${this.getManaguaDateCompact()}`;
          const existingBatches = await tx.productBatch.findMany({
            where: { businessId, productId },
            select: { batchNumber: true },
          });
          const usedNames = new Set(existingBatches.map((b) => b.batchNumber));
          targetBatchNumber = baseName;
          let suffix = 2;
          while (usedNames.has(targetBatchNumber)) {
            targetBatchNumber = `${baseName}-${suffix}`;
            suffix++;
          }
        }

        const created = await tx.productBatch.create({
          data: {
            businessId,
            productId,
            batchNumber: targetBatchNumber,
            expiryDate: parsedExpiry,
            quantity: diff,
            cost: costDec,
          },
        });

        productStockAfter = await this.syncProductStock(tx, productId);
        batchQtyBefore = 0;
        batchQtyAfter = diff;
        movementQty = diff;
        adjustmentQtyDelta = 0;
        affectedBatch = {
          id: created.id,
          batchNumber: created.batchNumber,
          expiryDate: created.expiryDate,
          quantity: diff,
        };
        concept = `Regularización de lote (nuevo lote ${created.batchNumber}, lote 0 → ${diff}): ${reason}`;
        adjustmentNotes = `Regularización CREATE_BATCH: lote ${created.batchNumber} (+${diff}); stock producto ${productStockBefore} → ${productStockAfter}; suma lotes ${batchesSumBefore} → ${productStockAfter}`;
      } else if (dto.mode === RegularizeBatchMode.ASSIGN_TO_BATCH) {
        if (diff < 0) {
          throw new BadRequestException(
            `El modo ASSIGN_TO_BATCH solo aplica cuando el stock del producto supera la suma de lotes (diferencia actual: ${diff}). Usá REDUCE_BATCH o MATCH_BATCHES.`,
          );
        }
        if (!dto.batchId?.trim()) {
          throw new BadRequestException(
            'El campo batchId es obligatorio para el modo ASSIGN_TO_BATCH.',
          );
        }

        const targetBatch = await tx.productBatch.findFirst({
          where: { id: dto.batchId.trim(), businessId, productId },
        });
        if (!targetBatch) {
          throw new NotFoundException('Lote no encontrado para este producto');
        }

        batchQtyBefore = round3(Number(targetBatch.quantity));
        batchQtyAfter = round3(batchQtyBefore + diff);

        const updatedBatch = await tx.productBatch.update({
          where: { id: targetBatch.id },
          data: { quantity: batchQtyAfter },
        });

        productStockAfter = await this.syncProductStock(tx, productId);
        movementQty = diff;
        adjustmentQtyDelta = 0;
        affectedBatch = {
          id: updatedBatch.id,
          batchNumber: updatedBatch.batchNumber,
          expiryDate: updatedBatch.expiryDate,
          quantity: batchQtyAfter,
        };
        concept = `Regularización de lote (asignado a ${updatedBatch.batchNumber}, lote ${batchQtyBefore} → ${batchQtyAfter}): ${reason}`;
        adjustmentNotes = `Regularización ASSIGN_TO_BATCH: lote ${updatedBatch.batchNumber} (${batchQtyBefore} → ${batchQtyAfter}); stock producto ${productStockBefore} → ${productStockAfter}`;
      } else if (dto.mode === RegularizeBatchMode.MATCH_BATCHES) {
        productStockAfter = await this.syncProductStock(tx, productId);
        const stockDelta = round3(productStockAfter - productStockBefore);
        movementQty = stockDelta;
        adjustmentQtyDelta = stockDelta;
        concept = `Regularización de stock a suma de lotes (${productStockBefore} → ${productStockAfter}): ${reason}`;
        adjustmentNotes = `Regularización MATCH_BATCHES: stock producto ajustado de ${productStockBefore} a ${productStockAfter} según suma de lotes (${batchesSumBefore})`;
      } else if (dto.mode === RegularizeBatchMode.REDUCE_BATCH) {
        if (diff > 0) {
          throw new BadRequestException(
            `El modo REDUCE_BATCH solo aplica cuando la suma de lotes supera el stock del producto (diferencia actual: +${diff}). Usá CREATE_BATCH, ASSIGN_TO_BATCH o MATCH_BATCHES.`,
          );
        }
        if (!dto.batchId?.trim()) {
          throw new BadRequestException(
            'El campo batchId es obligatorio para el modo REDUCE_BATCH.',
          );
        }

        const reduceBy = round3(Math.abs(diff));
        const targetBatch = await tx.productBatch.findFirst({
          where: { id: dto.batchId.trim(), businessId, productId },
        });
        if (!targetBatch) {
          throw new NotFoundException('Lote no encontrado para este producto');
        }

        batchQtyBefore = round3(Number(targetBatch.quantity));
        if (batchQtyBefore < reduceBy) {
          throw new BadRequestException(
            `El lote '${targetBatch.batchNumber}' solo tiene ${batchQtyBefore} unidades y se necesita descontar ${reduceBy}.`,
          );
        }

        batchQtyAfter = round3(batchQtyBefore - reduceBy);
        const updatedBatch = await tx.productBatch.update({
          where: { id: targetBatch.id },
          data: { quantity: batchQtyAfter },
        });

        productStockAfter = await this.syncProductStock(tx, productId);
        movementQty = -reduceBy;
        adjustmentQtyDelta = 0;
        affectedBatch = {
          id: updatedBatch.id,
          batchNumber: updatedBatch.batchNumber,
          expiryDate: updatedBatch.expiryDate,
          quantity: batchQtyAfter,
        };
        concept = `Regularización de lote (reducción en ${updatedBatch.batchNumber}, lote ${batchQtyBefore} → ${batchQtyAfter}): ${reason}`;
        adjustmentNotes = `Regularización REDUCE_BATCH: lote ${updatedBatch.batchNumber} (${batchQtyBefore} → ${batchQtyAfter}); stock producto ${productStockBefore} → ${productStockAfter}`;
      }

      const batchesSumAfter = await this.getBatchesSum(tx, businessId, productId);

      const adjustment = await tx.inventoryAdjustment.create({
        data: {
          businessId,
          productId,
          type: InventoryAdjustmentType.CORRECTION,
          qtyDelta: adjustmentQtyDelta,
          reason: `Regularización de lotes (${dto.mode}): ${reason}`,
          notes: adjustmentNotes,
          userId,
          approvedById: null,
          costAtTime: costDec,
        },
      });

      const movement = await tx.stockMovement.create({
        data: {
          businessId,
          productId,
          userId,
          type: StockMovementType.REGULARIZACION,
          quantity: movementQty,
          stockBefore: productStockBefore,
          stockAfter: productStockAfter,
          cost: costDec,
          concept: concept.slice(0, 300),
          reference: adjustment.id,
          batchId: affectedBatch?.id ?? null,
        },
      });

      await tx.posAuditLog.create({
        data: {
          businessId,
          userId,
          userRole: userRole || 'ENCARGADO',
          action: 'BATCH_REGULARIZE',
          entityType: 'Product',
          entityId: productId,
          before: {
            productStock: productStockBefore,
            batchesSum: batchesSumBefore,
            difference: diff,
            ...(batchQtyBefore !== null ? { batchQuantity: batchQtyBefore } : {}),
          },
          after: {
            mode: dto.mode,
            productStock: productStockAfter,
            batchesSum: batchesSumAfter,
            difference: round3(productStockAfter - batchesSumAfter),
            ...(affectedBatch
              ? {
                  batchId: affectedBatch.id,
                  batchNumber: affectedBatch.batchNumber,
                  expiryDateYmd: this.extractDateYmd(affectedBatch.expiryDate),
                  batchQuantity: batchQtyAfter,
                }
              : {}),
          },
          reason,
        },
      });

      return {
        product: {
          id: lockedProduct.id,
          name: lockedProduct.name,
          sku: lockedProduct.sku || null,
          stock: productStockAfter,
        },
        mode: dto.mode,
        stockBalance: {
          productStock: productStockAfter,
          batchesSum: batchesSumAfter,
          difference: round3(productStockAfter - batchesSumAfter),
        },
        batch: affectedBatch
          ? {
              id: affectedBatch.id,
              batchNumber: affectedBatch.batchNumber,
              expiryDate: affectedBatch.expiryDate,
              expiryDateYmd: this.extractDateYmd(affectedBatch.expiryDate),
              quantity: affectedBatch.quantity,
            }
          : null,
        movementId: movement.id,
        adjustmentId: adjustment.id,
      };
    });
  }

  /**
   * Lista los lotes de un producto.
   */
  async getBatchesByProduct(
    businessId: string,
    productId: string,
    userRole?: string,
    userPermissions?: ResolvedUserPermissionsContext,
  ) {
    const hideCost = !canUserViewCosts(userPermissions, userRole);
    const product = await this.prisma.product.findFirst({
      where: { id: productId, businessId },
      select: { id: true, name: true, tracksBatches: true, stock: true },
    });
    if (!product) {
      throw new NotFoundException(`Producto '${productId}' no encontrado`);
    }

    const batches = await this.prisma.productBatch.findMany({
      where: { businessId, productId },
      orderBy: [{ expiryDate: 'asc' }, { createdAt: 'asc' }],
    });

    const todayYmd = this.getManaguaTodayYmd();
    const productStock = round3(Number(product.stock));
    const batchesSum = round3(
      batches.reduce((sum, b) => sum + Number(b.quantity), 0),
    );
    const difference = round3(productStock - batchesSum);

    return {
      product,
      stockBalance: {
        productStock,
        batchesSum,
        difference,
      },
      batches: batches.map((b) => {
        const daysRemaining = this.computeDaysToExpiry(b.expiryDate, todayYmd);
        let status = 'NORMAL';
        if (daysRemaining !== null) {
          if (daysRemaining < 0) status = 'VENCIDO';
          else if (daysRemaining <= 30) status = 'CRITICO';
          else if (daysRemaining <= 60) status = 'PROXIMO';
        }
        return {
          id: b.id,
          batchNumber: b.batchNumber,
          expiryDate: b.expiryDate,
          expiryDateYmd: this.extractDateYmd(b.expiryDate),
          daysRemaining,
          quantity: Number(b.quantity),
          ...(hideCost ? {} : { cost: b.cost != null ? Number(b.cost) : null }),
          status,
          createdAt: b.createdAt,
          updatedAt: b.updatedAt,
        };
      }),
    };
  }

  /**
   * Reporte y alertas de lotes próximos a vencer o vencidos con existencias > 0.
   * Agrupa en VENCIDO, CRITICO (<=30), PROXIMO (31-60), NORMAL (>60 o sin fecha).
   * Calcula valueAtRisk = SUM(quantity * cost).
   */
  async getExpiringBatches(
    businessId: string,
    daysThreshold: number = 30,
    userRole?: string,
    userPermissions?: ResolvedUserPermissionsContext,
  ) {
    const hideCost = !canUserViewCosts(userPermissions, userRole);
    const batches = await this.prisma.productBatch.findMany({
      where: {
        businessId,
        quantity: { gt: 0 },
      },
      include: {
        product: {
          select: {
            id: true,
            name: true,
            sku: true,
            barcode: true,
            cost: true,
          },
        },
      },
      orderBy: [{ expiryDate: 'asc' }, { createdAt: 'asc' }],
    });

    const todayYmd = this.getManaguaTodayYmd();

    const items: any[] = [];
    let totalValueAtRisk = 0;
    let totalUnits = 0;

    const summary = {
      vencidos: { count: 0, units: 0, valueAtRisk: 0 },
      criticos: { count: 0, units: 0, valueAtRisk: 0 },
      proximos: { count: 0, units: 0, valueAtRisk: 0 },
      normales: { count: 0, units: 0, valueAtRisk: 0 },
    };

    for (const b of batches) {
      const qty = Number(b.quantity);
      const unitCost = b.cost != null ? Number(b.cost) : Number(b.product?.cost ?? 0);
      const val = round2(qty * unitCost);

      let status: 'VENCIDO' | 'CRITICO' | 'PROXIMO' | 'NORMAL' = 'NORMAL';
      const daysRemaining = this.computeDaysToExpiry(b.expiryDate, todayYmd);

      if (daysRemaining !== null) {
        if (daysRemaining < 0) {
          status = 'VENCIDO';
          summary.vencidos.count++;
          summary.vencidos.units = round3(summary.vencidos.units + qty);
          summary.vencidos.valueAtRisk = round2(summary.vencidos.valueAtRisk + val);
        } else if (daysRemaining <= 30) {
          status = 'CRITICO';
          summary.criticos.count++;
          summary.criticos.units = round3(summary.criticos.units + qty);
          summary.criticos.valueAtRisk = round2(summary.criticos.valueAtRisk + val);
        } else if (daysRemaining <= 60) {
          status = 'PROXIMO';
          summary.proximos.count++;
          summary.proximos.units = round3(summary.proximos.units + qty);
          summary.proximos.valueAtRisk = round2(summary.proximos.valueAtRisk + val);
        } else {
          status = 'NORMAL';
          summary.normales.count++;
          summary.normales.units = round3(summary.normales.units + qty);
          summary.normales.valueAtRisk = round2(summary.normales.valueAtRisk + val);
        }
      } else {
        status = 'NORMAL';
        summary.normales.count++;
        summary.normales.units = round3(summary.normales.units + qty);
        summary.normales.valueAtRisk = round2(summary.normales.valueAtRisk + val);
      }

      totalUnits = round3(totalUnits + qty);
      totalValueAtRisk = round2(totalValueAtRisk + val);

      const sanitizedProduct =
        hideCost && b.product
          ? (() => {
              const { cost: _c, ...restProd } = b.product as any;
              return restProd;
            })()
          : b.product;

      items.push({
        id: b.id,
        batchNumber: b.batchNumber,
        expiryDate: b.expiryDate,
        expiryDateYmd: this.extractDateYmd(b.expiryDate),
        quantity: qty,
        ...(hideCost ? {} : { unitCost, valueAtRisk: val }),
        daysRemaining,
        status,
        product: sanitizedProduct,
      });
    }

    const finalSummary = hideCost
      ? {
          vencidos: { count: summary.vencidos.count, units: summary.vencidos.units },
          criticos: { count: summary.criticos.count, units: summary.criticos.units },
          proximos: { count: summary.proximos.count, units: summary.proximos.units },
          normales: { count: summary.normales.count, units: summary.normales.units },
        }
      : summary;

    return {
      thresholdDays: daysThreshold,
      summary: finalSummary,
      totalBatches: items.length,
      totalUnits,
      ...(hideCost ? {} : { totalValueAtRisk }),
      items,
    };
  }

  /**
   * Actualiza el número de lote y/o la fecha de vencimiento de un lote existente.
   * Sirve para ponerle fecha real a lotes 'INICIAL'. NO permite modificar quantity.
   */
  async updateBatch(
    businessId: string,
    id: string,
    dto: UpdateBatchDto,
    userId: string,
    userRole: string,
  ) {
    const batch = await this.prisma.productBatch.findFirst({
      where: { id, businessId },
      include: { product: { select: { id: true, name: true, sku: true } } },
    });
    if (!batch) {
      throw new NotFoundException('Lote no encontrado');
    }

    const dataToUpdate: any = {};

    if (dto.batchNumber !== undefined && dto.batchNumber.trim() !== batch.batchNumber) {
      const newBatchNumber = dto.batchNumber.trim();
      if (!newBatchNumber) {
        throw new BadRequestException('El número de lote no puede estar vacío');
      }
      const existing = await this.prisma.productBatch.findFirst({
        where: {
          businessId,
          productId: batch.productId,
          batchNumber: newBatchNumber,
          id: { not: id },
        },
      });
      if (existing) {
        throw new ConflictException(
          `Ya existe un lote con el número '${newBatchNumber}' para este producto`,
        );
      }
      dataToUpdate.batchNumber = newBatchNumber;
    }

    if (dto.expiryDate !== undefined) {
      dataToUpdate.expiryDate = dto.expiryDate ? this.parseYmdToUtcDate(dto.expiryDate) : null;
    }

    const updated = await this.prisma.productBatch.update({
      where: { id },
      data: dataToUpdate,
    });

    await this.auditService.record({
      businessId,
      userId,
      userRole,
      action: 'BATCH_UPDATE',
      entityType: 'ProductBatch',
      entityId: batch.id,
      before: { batchNumber: batch.batchNumber, expiryDate: batch.expiryDate },
      after: { batchNumber: updated.batchNumber, expiryDate: updated.expiryDate },
      reason: 'Edición de número de lote o fecha de vencimiento',
    });

    return {
      ...updated,
      expiryDateYmd: this.extractDateYmd(updated.expiryDate),
    };
  }

  /**
   * Reporte de trazabilidad completa de un lote: compras de origen, ventas,
   * devoluciones, ajustes y bajas por vencimiento.
   */
  async getBatchTraceability(
    businessId: string,
    params: { batchId?: string; productId?: string; batchNumber?: string },
  ) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { tracksBatches: true },
    });
    if (!business?.tracksBatches) {
      return null;
    }

    const where: any = { businessId };
    if (params.batchId) {
      where.id = params.batchId;
    } else if (params.productId && params.batchNumber) {
      where.productId = params.productId;
      where.batchNumber = params.batchNumber.trim();
    } else {
      throw new BadRequestException('Debe proporcionar batchId o productId y batchNumber');
    }

    const batch = await this.prisma.productBatch.findFirst({
      where,
      include: {
        product: {
          select: {
            id: true,
            name: true,
            sku: true,
            barcode: true,
            unit: true,
            cost: true,
            price: true,
          },
        },
        purchaseItem: {
          include: {
            purchase: {
              select: {
                id: true,
                invoiceNumber: true,
                purchaseDate: true,
                createdAt: true,
                supplier: { select: { id: true, name: true } },
              },
            },
          },
        },
      },
    });

    if (!batch) {
      throw new NotFoundException('Lote no encontrado');
    }

    const saleItemBatches: any[] = await this.prisma.saleItemBatch.findMany({
      where: { batchId: batch.id },
      include: {
        saleItem: {
          select: {
            id: true,
            productName: true,
            unitPrice: true,
            sale: {
              select: {
                id: true,
                invoiceNumber: true,
                createdAt: true,
                status: true,
                cashier: { select: { id: true, name: true } },
              },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const movements = await this.prisma.stockMovement.findMany({
      where: { businessId, batchId: batch.id },
      include: {
        user: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'asc' },
    });

    let totalSold = 0;
    const salesList = [];
    for (const sib of saleItemBatches) {
      const q = Number(sib.quantity);
      totalSold += q;
      salesList.push({
        saleId: sib.saleItem?.sale?.id,
        invoiceNumber: sib.saleItem?.sale?.invoiceNumber,
        date: sib.saleItem?.sale?.createdAt || sib.createdAt,
        quantity: q,
        unitPrice: sib.saleItem?.unitPrice,
        cashierName: sib.saleItem?.sale?.cashier?.name || null,
        status: sib.saleItem?.sale?.status,
      });
    }
    totalSold = round3(totalSold);

    let totalReturned = 0;
    let totalExpired = 0;
    let totalAdjusted = 0;
    let totalRegularized = 0;
    let totalPurchaseCorrections = 0;
    let totalSupplierReturns = 0;

    for (const m of movements) {
      const mq = Number(m.quantity);
      if (m.type === 'DEVOLUCION') {
        totalReturned += mq;
      } else if (m.type === StockMovementType.CORRECCION_COMPRA) {
        totalPurchaseCorrections += mq;
      } else if (m.type === StockMovementType.DEVOLUCION_PROVEEDOR) {
        totalSupplierReturns += mq;
      } else if (m.type === StockMovementType.REGULARIZACION) {
        totalRegularized += mq;
        // Excluir REGULARIZACION de totalAdjusted cuando el stock del producto no cambió
        if (round3(Number(m.stockBefore)) !== round3(Number(m.stockAfter))) {
          totalAdjusted += mq;
        }
      } else if (
        m.type === 'AJUSTE' &&
        (m.concept.toLowerCase().includes('expired') || m.concept.toLowerCase().includes('vencid'))
      ) {
        totalExpired += Math.abs(mq);
      } else if (m.type === 'AJUSTE') {
        totalAdjusted += mq;
      }
    }
    totalReturned = round3(totalReturned);
    totalExpired = round3(totalExpired);
    totalAdjusted = round3(totalAdjusted);
    totalRegularized = round3(totalRegularized);
    totalPurchaseCorrections = round3(totalPurchaseCorrections);
    totalSupplierReturns = round3(totalSupplierReturns);

    const currentBalance = round3(Number(batch.quantity));

    let totalReceived = batch.purchaseItem
      ? round3(
          Number(batch.purchaseItem.quantity) *
            Number((batch.purchaseItem as any).conversionFactor ?? 1),
        )
      : round3(
          currentBalance +
            totalSold -
            totalReturned +
            totalExpired -
            totalAdjusted -
            totalSupplierReturns,
        );

    if (totalReceived < 0) {
      totalReceived = currentBalance;
    }

    const balanceDiff = round3(
      currentBalance -
        (totalReceived -
          totalSold +
          totalReturned -
          totalExpired +
          totalAdjusted +
          totalSupplierReturns),
    );
    if (balanceDiff !== 0) {
      totalReceived = round3(totalReceived + balanceDiff);
    }

    const todayYmd = this.getManaguaTodayYmd();
    const daysToExpiry = this.computeDaysToExpiry(batch.expiryDate, todayYmd);
    const isExpired = daysToExpiry !== null && daysToExpiry < 0;
    const batchStatus: 'SIN_FECHA' | 'VENCIDO' | 'CRITICO' | 'PROXIMO' | 'NORMAL' =
      !batch.expiryDate
        ? 'SIN_FECHA'
        : daysToExpiry !== null && daysToExpiry < 0
          ? 'VENCIDO'
          : daysToExpiry !== null && daysToExpiry <= 30
            ? 'CRITICO'
            : daysToExpiry !== null && daysToExpiry <= 60
              ? 'PROXIMO'
              : 'NORMAL';

    const unitCost = round2(Number(batch.cost ?? batch.product.cost ?? 0));
    const unitPrice = round2(Number(batch.product.price ?? 0));
    const soldRevenue = round2(
      salesList
        .filter((s) => !s.status || s.status === 'COMPLETED')
        .reduce((acc, s) => acc + Number(s.quantity) * Number(s.unitPrice || 0), 0),
    );
    const pendingExpiredUnits = isExpired ? currentBalance : 0;
    const pendingExpiredLossAmount = round2(pendingExpiredUnits * unitCost);
    const writtenOffLossAmount = round2(totalExpired * unitCost);
    const totalExpiredUnits = round3(totalExpired + pendingExpiredUnits);
    const totalExpiredLossAmount = round2(writtenOffLossAmount + pendingExpiredLossAmount);

    const allProductBatches = await this.prisma.productBatch.findMany({
      where: {
        businessId,
        productId: batch.productId,
        quantity: { gt: 0 },
      },
      select: {
        id: true,
        quantity: true,
        cost: true,
        expiryDate: true,
      },
    });

    let prodTotalStock = 0;
    let prodSellableStock = 0;
    let prodExpiredStock = 0;
    let prodTotalInvestedCost = 0;
    let prodSellableInvestedCost = 0;
    let prodExpiredInvestedCost = 0;

    for (const pb of allProductBatches) {
      const pbQty = round3(Number(pb.quantity));
      const pbCost = round2(Number(pb.cost ?? batch.product.cost ?? 0));
      const pbInv = round2(pbQty * pbCost);
      const pbDays = this.computeDaysToExpiry(pb.expiryDate, todayYmd);
      const pbExpired = pbDays !== null && pbDays < 0;

      prodTotalStock = round3(prodTotalStock + pbQty);
      prodTotalInvestedCost = round2(prodTotalInvestedCost + pbInv);

      if (pbExpired) {
        prodExpiredStock = round3(prodExpiredStock + pbQty);
        prodExpiredInvestedCost = round2(prodExpiredInvestedCost + pbInv);
      } else {
        prodSellableStock = round3(prodSellableStock + pbQty);
        prodSellableInvestedCost = round2(prodSellableInvestedCost + pbInv);
      }
    }

    const financials = {
      unitCost,
      unitPrice,
      initialInvestedCost: round2(totalReceived * unitCost),
      currentInvestedCost: round2(currentBalance * unitCost),
      currentSaleValue: round2(currentBalance * unitPrice),
      soldRevenue,
      writtenOffUnits: totalExpired,
      writtenOffLossAmount,
      pendingExpiredUnits,
      pendingExpiredLossAmount,
      totalExpiredUnits,
      totalExpiredLossAmount,
      potentialRevenueLost: round2(totalExpiredUnits * unitPrice),
    };

    const productInvestment = {
      activeBatchCount: allProductBatches.length,
      totalStock: prodTotalStock,
      sellableStock: prodSellableStock,
      expiredStock: prodExpiredStock,
      totalInvestedCost: prodTotalInvestedCost,
      sellableInvestedCost: prodSellableInvestedCost,
      expiredInvestedCost: prodExpiredInvestedCost,
      totalSaleValue: round2(prodTotalStock * unitPrice),
    };

    return {
      batch: {
        id: batch.id,
        batchNumber: batch.batchNumber,
        expiryDate: batch.expiryDate,
        expiryDateYmd: this.extractDateYmd(batch.expiryDate),
        currentQuantity: currentBalance,
        cost: batch.cost != null ? Number(batch.cost) : null,
        effectiveCost: unitCost,
        status: batchStatus,
        isExpired,
        daysToExpiry,
        createdAt: batch.createdAt,
        product: batch.product,
        purchase: batch.purchaseItem?.purchase
          ? {
              id: batch.purchaseItem.purchase.id,
              invoiceNumber: batch.purchaseItem.purchase.invoiceNumber,
              purchaseDate:
                batch.purchaseItem.purchase.purchaseDate || batch.purchaseItem.purchase.createdAt,
              supplierName: batch.purchaseItem.purchase.supplier?.name || null,
            }
          : null,
      },
      totals: {
        totalReceived,
        totalSold,
        totalReturned,
        totalExpired,
        totalAdjusted,
        totalRegularized,
        totalPurchaseCorrections,
        currentBalance,
        sellableBalance: isExpired ? 0 : currentBalance,
        expiredInStock: pendingExpiredUnits,
        totalExpiredWithPending: totalExpiredUnits,
      },
      financials,
      productInvestment,
      sales: salesList,
      movements: movements.map((m) => ({
        id: m.id,
        date: m.createdAt,
        type: m.type,
        typeLabel: getStockMovementTypeLabel(m.type),
        quantity: Number(m.quantity),
        stockBefore: Number(m.stockBefore),
        stockAfter: Number(m.stockAfter),
        concept: m.concept,
        reference: m.reference,
        userName: m.user?.name || null,
      })),
    };
  }

  /**
   * Ventas del periodo agrupadas por producto y lote.
   */
  async getSalesByBatch(
    businessId: string,
    query: {
      from?: string;
      to?: string;
      productId?: string;
      page?: number;
      limit?: number;
    },
  ) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { tracksBatches: true },
    });
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(100, Math.max(1, query.limit || 20));

    if (!business?.tracksBatches) {
      return {
        data: [],
        meta: { page, limit, total: 0, totalPages: 0 },
      };
    }

    const conditions: string[] = [`s."businessId" = $1`, `s."status" = 'COMPLETED'`];
    const params: any[] = [businessId];
    let pIdx = 2;

    if (query.from) {
      const fromDate = new Date(query.from);
      fromDate.setHours(0, 0, 0, 0);
      conditions.push(`s."createdAt" >= $${pIdx++}`);
      params.push(fromDate);
    }

    if (query.to) {
      const toDate = new Date(query.to);
      toDate.setHours(23, 59, 59, 999);
      conditions.push(`s."createdAt" <= $${pIdx++}`);
      params.push(toDate);
    }

    if (query.productId) {
      conditions.push(`b."productId" = $${pIdx++}`);
      params.push(query.productId);
    }

    const whereClause = conditions.join(' AND ');

    const countSql = `
      SELECT COUNT(DISTINCT (b."productId", sib."batchId"))::int as total
      FROM "pos_sale_item_batches" sib
      JOIN "pos_sale_items" si ON si.id = sib."saleItemId"
      JOIN "pos_sales" s ON s.id = si."saleId"
      JOIN "pos_product_batches" b ON b.id = sib."batchId"
      WHERE ${whereClause};
    `;
    const countRes: any[] = await this.prisma.$queryRawUnsafe(countSql, ...params);
    const total = Number(countRes[0]?.total ?? 0);
    const totalPages = Math.ceil(total / limit);
    const offset = (page - 1) * limit;

    const dataSql = `
      SELECT
        p.id as "productId",
        p.name as "productName",
        p.sku as "productSku",
        b.id as "batchId",
        b."batchNumber" as "batchNumber",
        b."expiryDate" as "expiryDate",
        SUM(sib.quantity)::numeric as "totalQuantitySold",
        SUM(sib.quantity * si."unitPrice")::numeric as "totalRevenue",
        COUNT(DISTINCT s.id)::int as "salesCount"
      FROM "pos_sale_item_batches" sib
      JOIN "pos_sale_items" si ON si.id = sib."saleItemId"
      JOIN "pos_sales" s ON s.id = si."saleId"
      JOIN "pos_product_batches" b ON b.id = sib."batchId"
      JOIN "pos_products" p ON p.id = b."productId"
      WHERE ${whereClause}
      GROUP BY p.id, p.name, p.sku, b.id, b."batchNumber", b."expiryDate"
      ORDER BY "totalQuantitySold" DESC
      LIMIT ${limit} OFFSET ${offset};
    `;

    const rawRows: any[] = await this.prisma.$queryRawUnsafe(dataSql, ...params);
    const data = rawRows.map((r) => ({
      productId: r.productId,
      productName: r.productName,
      productSku: r.productSku || null,
      batchId: r.batchId,
      batchNumber: r.batchNumber,
      expiryDate: r.expiryDate || null,
      expiryDateYmd: this.extractDateYmd(r.expiryDate),
      totalQuantitySold: round3(Number(r.totalQuantitySold ?? 0)),
      totalRevenue: round2(Number(r.totalRevenue ?? 0)),
      salesCount: Number(r.salesCount ?? 0),
    }));

    return {
      data,
      meta: {
        page,
        limit,
        total,
        totalPages,
      },
    };
  }

  /**
   * Mermas por vencimiento (ajustes EXPIRED y lotes vencidos aún en stock) con pérdida calculada.
   */
  async getExpiredLoss(
    businessId: string,
    query: { from?: string; to?: string },
  ) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { tracksBatches: true },
    });
    if (!business?.tracksBatches) {
      return {
        data: [],
        pendingBatches: [],
        totals: {
          totalQuantityExpired: 0,
          totalLossAmount: 0,
          writtenOffQuantity: 0,
          writtenOffLossAmount: 0,
          writtenOffCount: 0,
          pendingQuantity: 0,
          pendingLossAmount: 0,
          pendingBatchesCount: 0,
          totalPotentialRevenueLoss: 0,
        },
      };
    }

    const where: any = {
      businessId,
      type: InventoryAdjustmentType.EXPIRED,
    };

    if (query.from || query.to) {
      where.createdAt = {};
      if (query.from) {
        const fromDate = new Date(query.from);
        fromDate.setHours(0, 0, 0, 0);
        where.createdAt.gte = fromDate;
      }
      if (query.to) {
        const toDate = new Date(query.to);
        toDate.setHours(23, 59, 59, 999);
        where.createdAt.lte = toDate;
      }
    }

    const adjustments = await this.prisma.inventoryAdjustment.findMany({
      where,
      include: {
        product: {
          select: {
            id: true,
            name: true,
            sku: true,
            barcode: true,
            cost: true,
            price: true,
            unit: true,
            stock: true,
          },
        },
        user: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const adjIds = adjustments.map((a) => a.id);
    const movements =
      adjIds.length > 0
        ? await this.prisma.stockMovement.findMany({
            where: {
              businessId,
              reference: { in: adjIds },
            },
            include: {
              batch: { select: { id: true, batchNumber: true, expiryDate: true, cost: true } },
            },
          })
        : [];

    const movementByRef = new Map(movements.map((m) => [m.reference, m]));

    let writtenOffQuantity = 0;
    let writtenOffLossAmount = 0;
    let writtenOffRevenueLoss = 0;

    const writeOffItems = adjustments.map((adj) => {
      const mov = movementByRef.get(adj.id);
      const batch = mov?.batch;
      const qty = round3(Math.abs(Number(adj.qtyDelta)));
      const unitCost = round2(Number(batch?.cost ?? adj.costAtTime ?? adj.product.cost ?? 0));
      const unitPrice = round2(Number(adj.product.price ?? 0));
      const lossAmount = round2(qty * unitCost);
      const potentialRevenueLoss = round2(qty * unitPrice);

      writtenOffQuantity += qty;
      writtenOffLossAmount += lossAmount;
      writtenOffRevenueLoss += potentialRevenueLoss;

      return {
        id: adj.id,
        date: adj.createdAt,
        productId: adj.product.id,
        productName: adj.product.name,
        productSku: adj.product.sku || null,
        productUnit: adj.product.unit || 'UND',
        productStock: Number(adj.product.stock ?? 0),
        batchId: batch?.id || null,
        batchNumber: batch?.batchNumber || null,
        expiryDate: batch?.expiryDate || null,
        expiryDateYmd: this.extractDateYmd(batch?.expiryDate),
        quantity: qty,
        unitCost,
        unitPrice,
        lossAmount,
        potentialRevenueLoss,
        reason: adj.reason,
        notes: adj.notes,
        userName: adj.user?.name || null,
        source: 'WRITE_OFF' as const,
      };
    });

    const todayYmd = this.getManaguaTodayYmd();
    const toYmd = this.toManaguaYmd(query.to);

    const candidateBatches = await this.prisma.productBatch.findMany({
      where: {
        businessId,
        quantity: { gt: 0 },
        expiryDate: { not: null },
      },
      include: {
        product: {
          select: {
            id: true,
            name: true,
            sku: true,
            barcode: true,
            cost: true,
            price: true,
            unit: true,
            stock: true,
          },
        },
      },
      orderBy: [{ expiryDate: 'asc' }, { createdAt: 'asc' }],
    });

    let pendingQuantity = 0;
    let pendingLossAmount = 0;
    let pendingRevenueLoss = 0;

    const pendingBatches = candidateBatches
      .filter((b) => {
        const days = this.computeDaysToExpiry(b.expiryDate, todayYmd);
        if (days === null || days >= 0) return false;
        if (toYmd) {
          const expYmd = this.extractDateYmd(b.expiryDate);
          if (expYmd && expYmd > toYmd) return false;
        }
        return true;
      })
      .map((b) => {
        const qty = round3(Number(b.quantity));
        const unitCost = round2(Number(b.cost ?? b.product.cost ?? 0));
        const unitPrice = round2(Number(b.product.price ?? 0));
        const lossAmount = round2(qty * unitCost);
        const potentialRevenueLoss = round2(qty * unitPrice);
        const daysToExpiry = this.computeDaysToExpiry(b.expiryDate, todayYmd) ?? -1;

        pendingQuantity += qty;
        pendingLossAmount += lossAmount;
        pendingRevenueLoss += potentialRevenueLoss;

        return {
          id: `pending-batch-${b.id}`,
          date: b.expiryDate as Date,
          productId: b.product.id,
          productName: b.product.name,
          productSku: b.product.sku || null,
          productUnit: b.product.unit || 'UND',
          productStock: Number(b.product.stock ?? qty),
          batchId: b.id,
          batchNumber: b.batchNumber,
          expiryDate: b.expiryDate,
          expiryDateYmd: this.extractDateYmd(b.expiryDate),
          daysExpired: Math.abs(daysToExpiry),
          quantity: qty,
          unitCost,
          unitPrice,
          lossAmount,
          potentialRevenueLoss,
          reason: 'Lote vencido en inventario (pendiente de dar de baja)',
          notes: undefined,
          userName: null,
          source: 'EXPIRED_IN_STOCK' as const,
        };
      });

    return {
      data: writeOffItems,
      pendingBatches,
      totals: {
        totalQuantityExpired: round3(writtenOffQuantity + pendingQuantity),
        totalLossAmount: round2(writtenOffLossAmount + pendingLossAmount),
        writtenOffQuantity: round3(writtenOffQuantity),
        writtenOffLossAmount: round2(writtenOffLossAmount),
        writtenOffCount: writeOffItems.length,
        pendingQuantity: round3(pendingQuantity),
        pendingLossAmount: round2(pendingLossAmount),
        pendingBatchesCount: pendingBatches.length,
        totalPotentialRevenueLoss: round2(writtenOffRevenueLoss + pendingRevenueLoss),
      },
    };
  }
}
