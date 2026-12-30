import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma, StockMovementType } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { round3, validateProductQuantity } from '../products/product-unit.util';
import { assertNotVariantParent } from '../products/variant.utils';
import {
  CreateWarehouseDto,
  CreateWarehouseTransferDto,
  UpdateWarehouseDto,
  VoidWarehouseTransferDto,
} from './dto/warehouse.dto';

export interface ResolvedWarehouseContext {
  id: string;
  name: string;
  code: string | null;
  isMain: boolean;
  isActive: boolean;
}

export interface WarehouseAuditMeta {
  terminalId?: string;
  ipAddress?: string;
}

@Injectable()
export class WarehousesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  // ─── Helpers reutilizables para otros módulos (468b Etapas 1, 2 y 3) ───

  async isWarehousesEnabled(
    businessId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<boolean> {
    const db = tx || this.prisma;
    const biz = await db.business.findUnique({
      where: { id: businessId },
      select: { warehousesEnabled: true },
    });
    return Boolean(biz?.warehousesEnabled);
  }

  async assertWarehousesEnabled(
    businessId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    const enabled = await this.isWarehousesEnabled(businessId, tx);
    if (!enabled) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'WAREHOUSES_NOT_ENABLED',
        message: 'El módulo de bodegas no está activo para este negocio.',
      });
    }
  }

  async ensureMainWarehouseInTx(
    tx: Prisma.TransactionClient,
    businessId: string,
  ): Promise<ResolvedWarehouseContext> {
    const existing = await tx.posWarehouse.findFirst({
      where: { businessId, isMain: true },
      select: { id: true, name: true, code: true, isMain: true, isActive: true },
    });
    if (existing) return existing;

    try {
      return await tx.posWarehouse.create({
        data: {
          businessId,
          name: 'Principal',
          code: 'PRIN',
          isMain: true,
          isActive: true,
        },
        select: { id: true, name: true, code: true, isMain: true, isActive: true },
      });
    } catch (err: any) {
      if (err?.code === 'P2002') {
        const retry = await tx.posWarehouse.findFirst({
          where: { businessId, isMain: true },
          select: { id: true, name: true, code: true, isMain: true, isActive: true },
        });
        if (retry) return retry;
      }
      throw err;
    }
  }

  async assertCanDeactivateWarehousesFeatureInTx(
    tx: Prisma.TransactionClient,
    businessId: string,
  ): Promise<void> {
    const nonMainWithStock = await tx.posWarehouseStock.findFirst({
      where: {
        businessId,
        quantity: { gt: 0 },
        warehouse: { isMain: false },
      },
      include: {
        warehouse: { select: { name: true } },
        product: { select: { name: true } },
      },
    });
    if (nonMainWithStock) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'WAREHOUSES_HAVE_STOCK',
        message: `No podés desactivar bodegas porque "${nonMainWithStock.warehouse.name}" todavía tiene existencia (ej. "${nonMainWithStock.product.name}"). Traspasá todo a la bodega principal primero.`,
      });
    }
  }

  /**
   * Resuelve la bodega destino/origen para compras, ajustes y conteos (Etapa 2).
   * - Sin warehouseId: devuelve null (bodega principal, comportamiento idéntico al actual).
   * - Con warehouseId: exige warehousesEnabled = true, valida pertenencia al negocio y estado activo.
   *   Si apunta a la bodega principal, devuelve isMain = true.
   */
  async resolveWarehouseForOperation(
    tx: Prisma.TransactionClient,
    businessId: string,
    warehouseId?: string | null,
    opts?: { allowInactive?: boolean },
  ): Promise<ResolvedWarehouseContext | null> {
    const cleanId = warehouseId?.trim();
    if (!cleanId) return null;

    await this.assertWarehousesEnabled(businessId, tx);

    const wh = await tx.posWarehouse.findFirst({
      where: { id: cleanId, businessId },
      select: { id: true, name: true, code: true, isMain: true, isActive: true },
    });
    if (!wh) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'WAREHOUSE_NOT_FOUND',
        message: 'La bodega indicada no existe en este negocio.',
      });
    }
    if (!wh.isActive && !opts?.allowInactive) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'WAREHOUSE_INACTIVE',
        message: `La bodega "${wh.name}" está desactivada.`,
      });
    }
    return wh;
  }

  /**
   * Suma de existencias en bodegas secundarias (isMain = false) para un producto.
   */
  async getOtherWarehousesStockSum(
    tx: Prisma.TransactionClient | PrismaService,
    businessId: string,
    productId: string,
  ): Promise<number> {
    const agg = await tx.posWarehouseStock.aggregate({
      where: {
        businessId,
        productId,
        warehouse: { isMain: false },
      },
      _sum: { quantity: true },
    });
    return round3(Number(agg._sum.quantity || 0));
  }

  /**
   * Mapa productId -> suma de existencias en bodegas secundarias (isMain = false).
   */
  async getOtherWarehousesStockMap(
    tx: Prisma.TransactionClient | PrismaService,
    businessId: string,
    productIds?: string[],
  ): Promise<Map<string, number>> {
    const map = new Map<string, number>();
    if (productIds && productIds.length === 0) return map;

    const rows = await tx.posWarehouseStock.groupBy({
      by: ['productId'],
      where: {
        businessId,
        ...(productIds ? { productId: { in: productIds } } : {}),
        quantity: { gt: 0 },
        warehouse: { isMain: false },
      },
      _sum: { quantity: true },
    });
    for (const r of rows) {
      map.set(r.productId, round3(Number(r._sum.quantity || 0)));
    }
    return map;
  }

  /**
   * Mapa productId -> lista de bodegas secundarias con existencia > 0 (para alertas en Etapa 3).
   */
  async getOtherWarehousesBreakdownMap(
    tx: Prisma.TransactionClient | PrismaService,
    businessId: string,
    productIds?: string[],
  ): Promise<Map<string, Array<{ warehouseId: string; warehouseName: string; quantity: number }>>> {
    const map = new Map<
      string,
      Array<{ warehouseId: string; warehouseName: string; quantity: number }>
    >();
    if (productIds && productIds.length === 0) return map;

    const rows = await tx.posWarehouseStock.findMany({
      where: {
        businessId,
        ...(productIds ? { productId: { in: productIds } } : {}),
        quantity: { gt: 0 },
        warehouse: { isMain: false, isActive: true },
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
      const list = map.get(r.productId) || [];
      list.push({
        warehouseId: r.warehouseId,
        warehouseName: r.warehouse.name,
        quantity: round3(Number(r.quantity)),
      });
      map.set(r.productId, list);
    }
    return map;
  }

  /**
   * Garantiza filas en pos_warehouse_stocks (cantidad 0 si no existen) y las bloquea
   * en orden determinístico ORDER BY id ASC FOR UPDATE.
   * SIEMPRE llamar DESPUÉS de bloquear pos_products ORDER BY id ASC FOR UPDATE.
   */
  async ensureAndLockWarehouseStocksInTx(
    tx: Prisma.TransactionClient,
    businessId: string,
    warehouseIds: string[],
    productIds: string[],
  ): Promise<Map<string, { id: string; warehouseId: string; productId: string; quantity: number }>> {
    const uniqueWh = Array.from(new Set(warehouseIds.filter(Boolean))).sort();
    const uniqueProd = Array.from(new Set(productIds.filter(Boolean))).sort();
    const out = new Map<
      string,
      { id: string; warehouseId: string; productId: string; quantity: number }
    >();
    if (uniqueWh.length === 0 || uniqueProd.length === 0) return out;

    for (const whId of uniqueWh) {
      for (const pid of uniqueProd) {
        const newId = randomUUID();
        await tx.$executeRaw`
          INSERT INTO "pos_warehouse_stocks" ("id", "businessId", "warehouseId", "productId", "quantity", "updatedAt")
          VALUES (${newId}, ${businessId}, ${whId}, ${pid}, 0, NOW())
          ON CONFLICT ("warehouseId", "productId") DO NOTHING;
        `;
      }
    }

    const lockedRows = await tx.$queryRaw<
      Array<{ id: string; warehouseId: string; productId: string; quantity: Prisma.Decimal }>
    >`
      SELECT "id", "warehouseId", "productId", "quantity"
      FROM "pos_warehouse_stocks"
      WHERE "businessId" = ${businessId}
        AND "warehouseId" = ANY(${uniqueWh}::text[])
        AND "productId" = ANY(${uniqueProd}::text[])
      ORDER BY "id" ASC
      FOR UPDATE;
    `;

    for (const r of lockedRows) {
      out.set(`${r.warehouseId}:${r.productId}`, {
        id: r.id,
        warehouseId: r.warehouseId,
        productId: r.productId,
        quantity: round3(Number(r.quantity)),
      });
    }
    return out;
  }

  /**
   * Valida que un producto sea elegible para bodegas secundarias (Decisiones 468b).
   */
  assertProductEligibleForSecondaryWarehouse(product: {
    name: string;
    isActive?: boolean;
    trackStock: boolean;
    isRecipe?: boolean;
    isVariantParent?: boolean;
    type?: string;
    tracksBatches?: boolean;
  }): void {
    if (product.isActive === false) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'PRODUCT_INACTIVE',
        message: `El producto "${product.name}" está inactivo.`,
      });
    }
    assertNotVariantParent(product as any);
    if (product.type === 'SERVICE' || product.isRecipe || !product.trackStock) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'PRODUCT_NOT_ELIGIBLE_FOR_WAREHOUSE',
        message: `El producto "${product.name}" no lleva existencia por bodega (combos, recetas, servicios o sin control de inventario).`,
      });
    }
    if (product.tracksBatches) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'BATCH_PRODUCT_WAREHOUSE_NOT_SUPPORTED',
        message: `El producto "${product.name}" usa control de lotes y vencimientos. En esta versión solo puede manejarse en la bodega principal.`,
      });
    }
  }

  private async allocateTransferNumberInTx(
    tx: Prisma.TransactionClient,
    businessId: string,
  ): Promise<string> {
    const rows = await tx.$queryRaw<Array<{ lastNumber: number }>>`
      INSERT INTO "pos_warehouse_transfer_counters" ("businessId", "lastNumber")
      VALUES (${businessId}, 1)
      ON CONFLICT ("businessId")
      DO UPDATE SET "lastNumber" = "pos_warehouse_transfer_counters"."lastNumber" + 1
      RETURNING "lastNumber";
    `;
    const next = Number(rows[0]?.lastNumber || 1);
    return `TB-${String(next).padStart(4, '0')}`;
  }

  // ─── CRUD de Bodegas ───

  async listWarehouses(businessId: string, includeInactive = false) {
    await this.assertWarehousesEnabled(businessId);

    const warehouses = await this.prisma.posWarehouse.findMany({
      where: {
        businessId,
        ...(includeInactive ? {} : { isActive: true }),
      },
      orderBy: [{ isMain: 'desc' }, { name: 'asc' }],
    });

    const [mainAgg, secondaryAggs] = await Promise.all([
      this.prisma.product.aggregate({
        where: {
          businessId,
          isActive: true,
          trackStock: true,
          isVariantParent: false,
          stock: { gt: 0 },
        },
        _count: { id: true },
        _sum: { stock: true },
      }),
      this.prisma.posWarehouseStock.groupBy({
        by: ['warehouseId'],
        where: { businessId, quantity: { gt: 0 } },
        _count: { productId: true },
        _sum: { quantity: true },
      }),
    ]);

    const secMap = new Map(
      secondaryAggs.map((a) => [
        a.warehouseId,
        {
          productsWithStockCount: a._count.productId,
          totalUnits: round3(Number(a._sum.quantity || 0)),
        },
      ]),
    );

    return {
      warehouses: warehouses.map((w) => {
        const stats = w.isMain
          ? {
              productsWithStockCount: mainAgg._count.id,
              totalUnits: round3(Number(mainAgg._sum.stock || 0)),
            }
          : secMap.get(w.id) || { productsWithStockCount: 0, totalUnits: 0 };

        return {
          id: w.id,
          businessId: w.businessId,
          name: w.name,
          code: w.code,
          isMain: w.isMain,
          isActive: w.isActive,
          notes: w.notes,
          productsWithStockCount: stats.productsWithStockCount,
          totalUnits: stats.totalUnits,
          createdAt: w.createdAt,
          updatedAt: w.updatedAt,
        };
      }),
    };
  }

  async createWarehouse(
    businessId: string,
    dto: CreateWarehouseDto,
    actor: JwtPayload,
    auditMeta?: WarehouseAuditMeta,
  ) {
    await this.assertWarehousesEnabled(businessId);

    const name = dto.name.trim();
    if (!name) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'WAREHOUSE_NAME_REQUIRED',
        message: 'El nombre de la bodega es obligatorio.',
      });
    }
    const code = dto.code?.trim() ? dto.code.trim().toUpperCase() : null;
    const notes = dto.notes?.trim() ? dto.notes.trim() : null;

    const dup = await this.prisma.posWarehouse.findFirst({
      where: {
        businessId,
        name: { equals: name, mode: 'insensitive' },
      },
      select: { id: true },
    });
    if (dup) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'WAREHOUSE_NAME_TAKEN',
        message: `Ya existe una bodega llamada "${name}" en este negocio.`,
      });
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        const created = await tx.posWarehouse.create({
          data: {
            businessId,
            name,
            code,
            isMain: false,
            isActive: true,
            notes,
          },
        });

        await this.auditService.record(
          {
            businessId,
            userId: actor.sub,
            userRole: actor.role,
            action: 'WAREHOUSE_CREATED',
            entityType: 'PosWarehouse',
            entityId: created.id,
            after: {
              name: created.name,
              code: created.code,
              isMain: created.isMain,
              isActive: created.isActive,
              notes: created.notes,
            },
            terminalId: auditMeta?.terminalId,
            ipAddress: auditMeta?.ipAddress,
          },
          tx,
        );

        return created;
      });
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'WAREHOUSE_NAME_TAKEN',
          message: `Ya existe una bodega llamada "${name}" en este negocio.`,
        });
      }
      throw err;
    }
  }

  async updateWarehouse(
    businessId: string,
    warehouseId: string,
    dto: UpdateWarehouseDto,
    actor: JwtPayload,
    auditMeta?: WarehouseAuditMeta,
  ) {
    await this.assertWarehousesEnabled(businessId);

    const existing = await this.prisma.posWarehouse.findFirst({
      where: { id: warehouseId, businessId },
    });
    if (!existing) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'WAREHOUSE_NOT_FOUND',
        message: 'Bodega no encontrada.',
      });
    }

    const updateData: Prisma.PosWarehouseUpdateInput = {};
    if (dto.name !== undefined) {
      const cleanName = dto.name.trim();
      if (!cleanName) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'WAREHOUSE_NAME_REQUIRED',
          message: 'El nombre de la bodega no puede estar vacío.',
        });
      }
      if (cleanName.toLowerCase() !== existing.name.trim().toLowerCase()) {
        const dup = await this.prisma.posWarehouse.findFirst({
          where: {
            businessId,
            id: { not: existing.id },
            name: { equals: cleanName, mode: 'insensitive' },
          },
          select: { id: true },
        });
        if (dup) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'WAREHOUSE_NAME_TAKEN',
            message: `Ya existe una bodega llamada "${cleanName}" en este negocio.`,
          });
        }
      }
      updateData.name = cleanName;
    }

    if (dto.code !== undefined) {
      updateData.code = dto.code && dto.code.trim() ? dto.code.trim().toUpperCase() : null;
    }
    if (dto.notes !== undefined) {
      updateData.notes = dto.notes && dto.notes.trim() ? dto.notes.trim() : null;
    }

    const wantsDeactivate = dto.isActive === false && existing.isActive;
    if (wantsDeactivate) {
      if (existing.isMain) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'MAIN_WAREHOUSE_CANNOT_BE_DEACTIVATED',
          message: 'La bodega principal no se puede desactivar.',
        });
      }
    }
    if (dto.isActive !== undefined) {
      updateData.isActive = dto.isActive;
    }

    try {
      return await this.prisma.$transaction(async (tx) => {
        if (wantsDeactivate) {
          const stockCount = await tx.posWarehouseStock.count({
            where: { businessId, warehouseId: existing.id, quantity: { gt: 0 } },
          });
          if (stockCount > 0) {
            throw new ConflictException({
              statusCode: 409,
              error: 'Conflict',
              code: 'WAREHOUSE_HAS_STOCK',
              message: `No podés desactivar "${existing.name}" porque tiene ${stockCount} producto(s) con existencia. Traspasalos primero.`,
            });
          }
        }

        const updated = await tx.posWarehouse.update({
          where: { id: existing.id },
          data: updateData,
        });

        await this.auditService.record(
          {
            businessId,
            userId: actor.sub,
            userRole: actor.role,
            action: wantsDeactivate ? 'WAREHOUSE_DEACTIVATED' : 'WAREHOUSE_UPDATED',
            entityType: 'PosWarehouse',
            entityId: updated.id,
            before: {
              name: existing.name,
              code: existing.code,
              isActive: existing.isActive,
              notes: existing.notes,
            },
            after: {
              name: updated.name,
              code: updated.code,
              isActive: updated.isActive,
              notes: updated.notes,
            },
            terminalId: auditMeta?.terminalId,
            ipAddress: auditMeta?.ipAddress,
          },
          tx,
        );

        return updated;
      });
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'WAREHOUSE_NAME_TAKEN',
          message: 'Ya existe otra bodega con ese nombre en este negocio.',
        });
      }
      throw err;
    }
  }

  async deactivateWarehouse(
    businessId: string,
    warehouseId: string,
    actor: JwtPayload,
    auditMeta?: WarehouseAuditMeta,
  ) {
    return this.updateWarehouse(
      businessId,
      warehouseId,
      { isActive: false },
      actor,
      auditMeta,
    );
  }

  // ─── Consulta de existencia por producto ───

  async getProductStockByWarehouses(businessId: string, productId: string) {
    await this.assertWarehousesEnabled(businessId);

    const product = await this.prisma.product.findFirst({
      where: { id: productId, businessId },
      select: {
        id: true,
        name: true,
        unit: true,
        trackStock: true,
        tracksBatches: true,
        isRecipe: true,
        isVariantParent: true,
        type: true,
        stock: true,
        reservedStock: true,
      },
    });
    if (!product) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'PRODUCT_NOT_FOUND',
        message: 'Producto no encontrado.',
      });
    }

    const [warehouses, stocks] = await Promise.all([
      this.prisma.posWarehouse.findMany({
        where: { businessId },
        orderBy: [{ isMain: 'desc' }, { name: 'asc' }],
      }),
      this.prisma.posWarehouseStock.findMany({
        where: { businessId, productId: product.id },
        select: { warehouseId: true, quantity: true },
      }),
    ]);

    const stockByWh = new Map(stocks.map((s) => [s.warehouseId, round3(Number(s.quantity))]));
    const mainWarehouse = warehouses.find((w) => w.isMain) || null;
    const mainStock = round3(Number(product.stock));
    const reservedStock = round3(Number(product.reservedStock || 0));
    const mainAvailable = round3(mainStock - reservedStock);

    let otherWarehousesStock = 0;
    const breakdown = warehouses
      .filter((w) => w.isActive || (stockByWh.get(w.id) || 0) > 0)
      .map((w) => {
        const qty = w.isMain ? mainStock : stockByWh.get(w.id) || 0;
        if (!w.isMain) {
          otherWarehousesStock = round3(otherWarehousesStock + qty);
        }
        return {
          warehouseId: w.id,
          name: w.name,
          code: w.code,
          isMain: w.isMain,
          isActive: w.isActive,
          quantity: qty,
          ...(w.isMain ? { reservedStock, available: mainAvailable } : {}),
        };
      });

    return {
      productId: product.id,
      productName: product.name,
      unit: product.unit || 'UND',
      trackStock: product.trackStock,
      tracksBatches: product.tracksBatches,
      mainWarehouseId: mainWarehouse?.id ?? null,
      mainWarehouseName: mainWarehouse?.name ?? 'Principal',
      mainStock,
      reservedStock,
      mainAvailable,
      otherWarehousesStock,
      totalStock: round3(mainStock + otherWarehousesStock),
      warehouses: breakdown,
    };
  }

  // ─── Traspasos entre bodegas (un paso, atómico, sin tocar businesses) ───

  private formatTransfer(t: any, idempotentReplay = false) {
    return {
      id: t.id,
      businessId: t.businessId,
      transferNumber: t.transferNumber,
      status: t.status,
      fromWarehouseId: t.fromWarehouseId,
      fromWarehouseName: t.fromWarehouse?.name ?? null,
      fromWarehouseIsMain: Boolean(t.fromWarehouse?.isMain),
      toWarehouseId: t.toWarehouseId,
      toWarehouseName: t.toWarehouse?.name ?? null,
      toWarehouseIsMain: Boolean(t.toWarehouse?.isMain),
      notes: t.notes ?? null,
      clientRequestId: t.clientRequestId ?? null,
      createdById: t.createdById,
      createdByName: t.createdBy?.name ?? null,
      voidedAt: t.voidedAt ?? null,
      voidedById: t.voidedById ?? null,
      voidedByName: t.voidedBy?.name ?? null,
      voidReason: t.voidReason ?? null,
      createdAt: t.createdAt,
      items: (t.items || []).map((it: any) => ({
        id: it.id,
        productId: it.productId,
        productName: it.productNameSnapshot,
        unit: it.unitSnapshot,
        presentationId: it.presentationId ?? null,
        presentationName: it.presentationName ?? null,
        conversionFactor: round3(Number(it.conversionFactor)),
        quantity: round3(Number(it.quantity)),
        baseQuantity: round3(Number(it.baseQuantity)),
        fromStockBefore: round3(Number(it.fromStockBefore)),
        fromStockAfter: round3(Number(it.fromStockAfter)),
        toStockBefore: round3(Number(it.toStockBefore)),
        toStockAfter: round3(Number(it.toStockAfter)),
      })),
      ...(idempotentReplay ? { idempotentReplay: true } : {}),
    };
  }

  async createTransfer(
    businessId: string,
    dto: CreateWarehouseTransferDto,
    actor: JwtPayload,
    auditMeta?: WarehouseAuditMeta,
  ) {
    await this.assertWarehousesEnabled(businessId);

    const fromId = dto.fromWarehouseId.trim();
    const toId = dto.toWarehouseId.trim();
    if (fromId === toId) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'SAME_WAREHOUSE',
        message: 'La bodega de origen y la de destino no pueden ser la misma.',
      });
    }

    const cleanClientReqId = dto.clientRequestId?.trim() || null;
    if (cleanClientReqId) {
      const existing = await this.prisma.posWarehouseTransfer.findUnique({
        where: {
          businessId_clientRequestId: {
            businessId,
            clientRequestId: cleanClientReqId,
          },
        },
        include: {
          fromWarehouse: { select: { id: true, name: true, isMain: true } },
          toWarehouse: { select: { id: true, name: true, isMain: true } },
          createdBy: { select: { id: true, name: true } },
          voidedBy: { select: { id: true, name: true } },
          items: true,
        },
      });
      if (existing) {
        return this.formatTransfer(existing, true);
      }
    }

    const notes = dto.notes?.trim() ? dto.notes.trim() : null;

    try {
      const result = await this.prisma.$transaction(async (tx) => {
        if (cleanClientReqId) {
          const existingInTx = await tx.posWarehouseTransfer.findUnique({
            where: {
              businessId_clientRequestId: {
                businessId,
                clientRequestId: cleanClientReqId,
              },
            },
            include: {
              fromWarehouse: { select: { id: true, name: true, isMain: true } },
              toWarehouse: { select: { id: true, name: true, isMain: true } },
              createdBy: { select: { id: true, name: true } },
              voidedBy: { select: { id: true, name: true } },
              items: true,
            },
          });
          if (existingInTx) {
            return { transfer: existingInTx, replay: true };
          }
        }

        const [fromWh, toWh] = await Promise.all([
          tx.posWarehouse.findFirst({
            where: { id: fromId, businessId },
            select: { id: true, name: true, isMain: true, isActive: true },
          }),
          tx.posWarehouse.findFirst({
            where: { id: toId, businessId },
            select: { id: true, name: true, isMain: true, isActive: true },
          }),
        ]);

        if (!fromWh) {
          throw new NotFoundException({
            statusCode: 404,
            error: 'Not Found',
            code: 'SOURCE_WAREHOUSE_NOT_FOUND',
            message: 'La bodega de origen no existe en este negocio.',
          });
        }
        if (!toWh) {
          throw new NotFoundException({
            statusCode: 404,
            error: 'Not Found',
            code: 'DESTINATION_WAREHOUSE_NOT_FOUND',
            message: 'La bodega de destino no existe en este negocio.',
          });
        }
        if (!fromWh.isActive) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'WAREHOUSE_INACTIVE',
            message: `La bodega de origen "${fromWh.name}" está desactivada.`,
          });
        }
        if (!toWh.isActive) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'WAREHOUSE_INACTIVE',
            message: `La bodega de destino "${toWh.name}" está desactivada.`,
          });
        }

        // 1. Orden de bloqueos estricto: pos_products ORDER BY id ASC FOR UPDATE primero (sin tocar businesses)
        const uniqueProdIds = Array.from(
          new Set(dto.items.map((it) => it.productId.trim()).filter(Boolean)),
        ).sort();

        await tx.$executeRaw`
          SELECT "id" FROM "pos_products"
          WHERE "businessId" = ${businessId}
            AND "id" = ANY(${uniqueProdIds}::text[])
          ORDER BY "id" ASC
          FOR UPDATE;
        `;

        const [products, units] = await Promise.all([
          tx.product.findMany({
            where: { businessId, id: { in: uniqueProdIds } },
            select: {
              id: true,
              name: true,
              unit: true,
              type: true,
              isActive: true,
              trackStock: true,
              tracksBatches: true,
              isRecipe: true,
              isVariantParent: true,
              stock: true,
              reservedStock: true,
              cost: true,
            },
          }),
          tx.posUnit.findMany({
            where: { businessId },
            select: { code: true, allowsDecimals: true },
          }),
        ]);
        const prodMap = new Map(products.map((p) => [p.id, p]));
        const unitDecimalsMap = new Map(
          units.map((u) => [u.code.toUpperCase(), u.allowsDecimals]),
        );

        // Validar productos y resolver presentaciones
        const preparedLines: Array<{
          product: (typeof products)[number];
          presentationId: string | null;
          presentationName: string | null;
          conversionFactor: number;
          quantity: number;
          baseQuantity: number;
        }> = [];
        const totalDemandByProd = new Map<string, number>();

        for (const rawItem of dto.items) {
          const pid = rawItem.productId.trim();
          const product = prodMap.get(pid);
          if (!product) {
            throw new NotFoundException({
              statusCode: 404,
              error: 'Not Found',
              code: 'PRODUCT_NOT_FOUND',
              message: `El producto "${pid}" no existe en este negocio.`,
            });
          }

          this.assertProductEligibleForSecondaryWarehouse(product);

          const unitCode = (product.unit || 'UND').trim().toUpperCase();
          let presentationId: string | null = null;
          let presentationName: string | null = null;
          let conversionFactor = 1;
          let validQty: number;
          let baseQty: number;

          if (rawItem.presentationId?.trim()) {
            const pres = await tx.productPresentation.findFirst({
              where: {
                id: rawItem.presentationId.trim(),
                businessId,
                productId: product.id,
                isActive: true,
              },
              select: { id: true, name: true, factor: true },
            });
            if (!pres) {
              throw new BadRequestException({
                statusCode: 400,
                error: 'Bad Request',
                code: 'PRESENTATION_NOT_FOUND',
                message: `La presentación seleccionada no existe para "${product.name}".`,
              });
            }
            validQty = validateProductQuantity(
              pres.name,
              Number(rawItem.quantity),
              product.name,
              false,
              false,
            );
            conversionFactor = round3(Number(pres.factor));
            presentationId = pres.id;
            presentationName = pres.name;
            baseQty = round3(validQty * conversionFactor);
          } else {
            validQty = validateProductQuantity(
              unitCode,
              Number(rawItem.quantity),
              product.name,
              false,
              unitDecimalsMap.get(unitCode),
            );
            baseQty = validQty;
          }

          if (baseQty <= 0) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'INVALID_QUANTITY',
              message: `La cantidad para "${product.name}" debe ser mayor a cero.`,
            });
          }

          preparedLines.push({
            product,
            presentationId,
            presentationName,
            conversionFactor,
            quantity: validQty,
            baseQuantity: baseQty,
          });
          totalDemandByProd.set(
            product.id,
            round3((totalDemandByProd.get(product.id) || 0) + baseQty),
          );
        }

        // 2. Bloquear saldos de bodegas secundarias involucradas en orden determinístico por id
        const secondaryWhIds = [fromWh, toWh]
          .filter((w) => !w.isMain)
          .map((w) => w.id);
        const lockedWhStocks = await this.ensureAndLockWarehouseStocksInTx(
          tx,
          businessId,
          secondaryWhIds,
          uniqueProdIds,
        );

        // Validar disponibilidad total por producto en bodega de origen
        for (const [pid, totalNeed] of totalDemandByProd.entries()) {
          const prod = prodMap.get(pid)!;
          if (fromWh.isMain) {
            const stock = round3(Number(prod.stock));
            const reserved = round3(Number(prod.reservedStock || 0));
            const available = round3(stock - reserved);
            if (available < totalNeed) {
              throw new UnprocessableEntityException({
                statusCode: 422,
                error: 'Unprocessable Entity',
                code: 'INSUFFICIENT_AVAILABLE_STOCK',
                message: `Existencia disponible insuficiente en "${fromWh.name}" para "${prod.name}". Disponible libre: ${Math.max(0, available)} (existencia: ${stock}, reservado: ${reserved}), solicitado: ${totalNeed}.`,
                details: {
                  productId: pid,
                  productName: prod.name,
                  warehouseId: fromWh.id,
                  warehouseName: fromWh.name,
                  stock,
                  reservedStock: reserved,
                  available: Math.max(0, available),
                  requested: totalNeed,
                },
              });
            }
          } else {
            const whRow = lockedWhStocks.get(`${fromWh.id}:${pid}`);
            const avail = whRow ? whRow.quantity : 0;
            if (avail < totalNeed) {
              throw new UnprocessableEntityException({
                statusCode: 422,
                error: 'Unprocessable Entity',
                code: 'INSUFFICIENT_WAREHOUSE_STOCK',
                message: `Existencia insuficiente en "${fromWh.name}" para "${prod.name}". Disponible: ${avail}, solicitado: ${totalNeed}.`,
                details: {
                  productId: pid,
                  productName: prod.name,
                  warehouseId: fromWh.id,
                  warehouseName: fromWh.name,
                  available: avail,
                  requested: totalNeed,
                },
              });
            }
          }
        }

        const transferNumber = await this.allocateTransferNumberInTx(tx, businessId);

        // Saldos en ejecución para soportar múltiples líneas del mismo producto en un traspaso
        const runningMain = new Map<string, number>();
        const runningSec = new Map<string, number>();
        for (const pid of uniqueProdIds) {
          runningMain.set(pid, round3(Number(prodMap.get(pid)!.stock)));
        }
        for (const [key, row] of lockedWhStocks.entries()) {
          runningSec.set(key, row.quantity);
        }

        const itemCreates: Array<{
          productId: string;
          productNameSnapshot: string;
          unitSnapshot: string;
          presentationId: string | null;
          presentationName: string | null;
          conversionFactor: Prisma.Decimal;
          quantity: Prisma.Decimal;
          baseQuantity: Prisma.Decimal;
          fromStockBefore: Prisma.Decimal;
          fromStockAfter: Prisma.Decimal;
          toStockBefore: Prisma.Decimal;
          toStockAfter: Prisma.Decimal;
          cost: Prisma.Decimal | null;
        }> = [];

        for (const line of preparedLines) {
          const pid = line.product.id;
          const baseQty = line.baseQuantity;

          const fromBefore = fromWh.isMain
            ? runningMain.get(pid)!
            : runningSec.get(`${fromWh.id}:${pid}`) || 0;
          const fromAfter = round3(fromBefore - baseQty);
          if (fromWh.isMain) {
            runningMain.set(pid, fromAfter);
          } else {
            runningSec.set(`${fromWh.id}:${pid}`, fromAfter);
          }

          const toBefore = toWh.isMain
            ? runningMain.get(pid)!
            : runningSec.get(`${toWh.id}:${pid}`) || 0;
          const toAfter = round3(toBefore + baseQty);
          if (toWh.isMain) {
            runningMain.set(pid, toAfter);
          } else {
            runningSec.set(`${toWh.id}:${pid}`, toAfter);
          }

          itemCreates.push({
            productId: pid,
            productNameSnapshot: line.product.name,
            unitSnapshot: (line.product.unit || 'UND').trim().toUpperCase(),
            presentationId: line.presentationId,
            presentationName: line.presentationName,
            conversionFactor: new Prisma.Decimal(line.conversionFactor.toFixed(3)),
            quantity: new Prisma.Decimal(line.quantity.toFixed(3)),
            baseQuantity: new Prisma.Decimal(baseQty.toFixed(3)),
            fromStockBefore: new Prisma.Decimal(fromBefore.toFixed(3)),
            fromStockAfter: new Prisma.Decimal(fromAfter.toFixed(3)),
            toStockBefore: new Prisma.Decimal(toBefore.toFixed(3)),
            toStockAfter: new Prisma.Decimal(toAfter.toFixed(3)),
            cost: line.product.cost != null ? new Prisma.Decimal(line.product.cost.toString()) : null,
          });
        }

        // Persistir saldos finales
        for (const [pid, totalQty] of totalDemandByProd.entries()) {
          if (fromWh.isMain) {
            await tx.product.update({
              where: { id: pid },
              data: { stock: { decrement: totalQty } },
            });
          } else {
            const row = lockedWhStocks.get(`${fromWh.id}:${pid}`)!;
            await tx.posWarehouseStock.update({
              where: { id: row.id },
              data: { quantity: { decrement: totalQty } },
            });
          }

          if (toWh.isMain) {
            await tx.product.update({
              where: { id: pid },
              data: { stock: { increment: totalQty } },
            });
          } else {
            const row = lockedWhStocks.get(`${toWh.id}:${pid}`)!;
            await tx.posWarehouseStock.update({
              where: { id: row.id },
              data: { quantity: { increment: totalQty } },
            });
          }
        }

        const transfer = await tx.posWarehouseTransfer.create({
          data: {
            businessId,
            transferNumber,
            fromWarehouseId: fromWh.id,
            toWarehouseId: toWh.id,
            status: 'COMPLETED',
            notes,
            clientRequestId: cleanClientReqId,
            createdById: actor.sub,
            items: {
              create: itemCreates.map(({ cost: _c, ...rest }) => rest),
            },
          },
          include: {
            fromWarehouse: { select: { id: true, name: true, isMain: true } },
            toWarehouse: { select: { id: true, name: true, isMain: true } },
            createdBy: { select: { id: true, name: true } },
            voidedBy: { select: { id: true, name: true } },
            items: true,
          },
        });

        // Dos movimientos de kárdex por línea: salida en origen y entrada en destino
        const fromMovementWhId = fromWh.isMain ? null : fromWh.id;
        const toMovementWhId = toWh.isMain ? null : toWh.id;

        for (const ic of itemCreates) {
          const baseQtyNum = round3(Number(ic.baseQuantity));
          const presSuffix = ic.presentationName
            ? ` (${Number(ic.quantity)} × ${ic.presentationName})`
            : '';

          await tx.stockMovement.create({
            data: {
              businessId,
              productId: ic.productId,
              userId: actor.sub,
              warehouseId: fromMovementWhId,
              type: StockMovementType.TRASLADO,
              quantity: -baseQtyNum,
              stockBefore: ic.fromStockBefore,
              stockAfter: ic.fromStockAfter,
              cost: ic.cost,
              concept: `Traspaso ${transferNumber} hacia ${toWh.name}${presSuffix}`,
              reference: transfer.id,
            },
          });

          await tx.stockMovement.create({
            data: {
              businessId,
              productId: ic.productId,
              userId: actor.sub,
              warehouseId: toMovementWhId,
              type: StockMovementType.TRASLADO,
              quantity: baseQtyNum,
              stockBefore: ic.toStockBefore,
              stockAfter: ic.toStockAfter,
              cost: ic.cost,
              concept: `Traspaso ${transferNumber} desde ${fromWh.name}${presSuffix}`,
              reference: transfer.id,
            },
          });
        }

        await this.auditService.record(
          {
            businessId,
            userId: actor.sub,
            userRole: actor.role,
            action: 'WAREHOUSE_TRANSFER_CREATED',
            entityType: 'PosWarehouseTransfer',
            entityId: transfer.id,
            before: {
              fromWarehouseId: fromWh.id,
              fromWarehouseName: fromWh.name,
              toWarehouseId: toWh.id,
              toWarehouseName: toWh.name,
              items: itemCreates.map((ic) => ({
                productId: ic.productId,
                productName: ic.productNameSnapshot,
                fromStockBefore: round3(Number(ic.fromStockBefore)),
                toStockBefore: round3(Number(ic.toStockBefore)),
              })),
            },
            after: {
              transferNumber,
              fromWarehouseId: fromWh.id,
              fromWarehouseName: fromWh.name,
              toWarehouseId: toWh.id,
              toWarehouseName: toWh.name,
              notes,
              items: itemCreates.map((ic) => ({
                productId: ic.productId,
                productName: ic.productNameSnapshot,
                quantity: round3(Number(ic.quantity)),
                baseQuantity: round3(Number(ic.baseQuantity)),
                fromStockAfter: round3(Number(ic.fromStockAfter)),
                toStockAfter: round3(Number(ic.toStockAfter)),
              })),
            },
            reason: notes || `Traspaso ${transferNumber}: ${fromWh.name} → ${toWh.name}`,
            terminalId: auditMeta?.terminalId,
            ipAddress: auditMeta?.ipAddress,
          },
          tx,
        );

        return { transfer, replay: false };
      });

      return this.formatTransfer(result.transfer, result.replay);
    } catch (err: any) {
      if (err?.code === 'P2002' && cleanClientReqId) {
        const existing = await this.prisma.posWarehouseTransfer.findUnique({
          where: {
            businessId_clientRequestId: {
              businessId,
              clientRequestId: cleanClientReqId,
            },
          },
          include: {
            fromWarehouse: { select: { id: true, name: true, isMain: true } },
            toWarehouse: { select: { id: true, name: true, isMain: true } },
            createdBy: { select: { id: true, name: true } },
            voidedBy: { select: { id: true, name: true } },
            items: true,
          },
        });
        if (existing) {
          return this.formatTransfer(existing, true);
        }
      }
      throw err;
    }
  }

  async voidTransfer(
    businessId: string,
    transferId: string,
    dto: VoidWarehouseTransferDto,
    actor: JwtPayload,
    auditMeta?: WarehouseAuditMeta,
  ) {
    await this.assertWarehousesEnabled(businessId);
    const reason = dto.reason.trim();
    if (!reason) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'VOID_REASON_REQUIRED',
        message: 'Indicá el motivo de la anulación.',
      });
    }

    const voided = await this.prisma.$transaction(async (tx) => {
      const lockedTransferRows = await tx.$queryRaw<
        Array<{ id: string; status: string }>
      >`
        SELECT "id", "status"
        FROM "pos_warehouse_transfers"
        WHERE "id" = ${transferId} AND "businessId" = ${businessId}
        FOR UPDATE;
      `;
      if (!lockedTransferRows.length) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'WAREHOUSE_TRANSFER_NOT_FOUND',
          message: 'Traspaso no encontrado.',
        });
      }
      if (lockedTransferRows[0].status === 'VOIDED') {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'WAREHOUSE_TRANSFER_ALREADY_VOIDED',
          message: 'Este traspaso ya fue anulado.',
        });
      }

      const transfer = await tx.posWarehouseTransfer.findFirst({
        where: { id: transferId, businessId },
        include: {
          fromWarehouse: { select: { id: true, name: true, isMain: true, isActive: true } },
          toWarehouse: { select: { id: true, name: true, isMain: true, isActive: true } },
          items: true,
        },
      });
      if (!transfer) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'WAREHOUSE_TRANSFER_NOT_FOUND',
          message: 'Traspaso no encontrado.',
        });
      }

      // Al anular: devolvemos de toWarehouse (ahora origen) hacia fromWarehouse (ahora destino)
      const revFromWh = transfer.toWarehouse;
      const revToWh = transfer.fromWarehouse;

      // 468c: No permitir que la existencia regrese a una bodega desactivada
      if (!revToWh.isActive) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'WAREHOUSE_INACTIVE',
          message: `Activá primero la bodega ${revToWh.name}.`,
        });
      }
      if (!revFromWh.isActive) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'WAREHOUSE_INACTIVE',
          message: `Activá primero la bodega ${revFromWh.name}.`,
        });
      }

      const uniqueProdIds = Array.from(
        new Set(transfer.items.map((it) => it.productId)),
      ).sort();

      // Orden estricto: pos_products ORDER BY id ASC FOR UPDATE -> pos_warehouse_stocks ORDER BY id ASC FOR UPDATE
      await tx.$executeRaw`
        SELECT "id" FROM "pos_products"
        WHERE "businessId" = ${businessId}
          AND "id" = ANY(${uniqueProdIds}::text[])
        ORDER BY "id" ASC
        FOR UPDATE;
      `;

      const products = await tx.product.findMany({
        where: { businessId, id: { in: uniqueProdIds } },
        select: { id: true, name: true, stock: true, reservedStock: true, cost: true },
      });
      const prodMap = new Map(products.map((p) => [p.id, p]));

      const secondaryWhIds = [revFromWh, revToWh]
        .filter((w) => !w.isMain)
        .map((w) => w.id);
      const lockedWhStocks = await this.ensureAndLockWarehouseStocksInTx(
        tx,
        businessId,
        secondaryWhIds,
        uniqueProdIds,
      );

      const totalRevertByProd = new Map<string, number>();
      for (const it of transfer.items) {
        totalRevertByProd.set(
          it.productId,
          round3((totalRevertByProd.get(it.productId) || 0) + Number(it.baseQuantity)),
        );
      }

      // Validar que haya existencia suficiente en el destino original para revertir
      for (const [pid, need] of totalRevertByProd.entries()) {
        const prod = prodMap.get(pid);
        const prodName = prod?.name || pid;
        if (revFromWh.isMain) {
          const stock = round3(Number(prod?.stock || 0));
          const reserved = round3(Number(prod?.reservedStock || 0));
          const avail = round3(stock - reserved);
          if (avail < need) {
            throw new UnprocessableEntityException({
              statusCode: 422,
              error: 'Unprocessable Entity',
              code: 'INSUFFICIENT_STOCK_TO_VOID_TRANSFER',
              message: `No se puede anular ${transfer.transferNumber}: en "${revFromWh.name}" solo hay ${Math.max(0, avail)} disponibles de "${prodName}" y se necesitan ${need}.`,
            });
          }
        } else {
          const row = lockedWhStocks.get(`${revFromWh.id}:${pid}`);
          const avail = row ? row.quantity : 0;
          if (avail < need) {
            throw new UnprocessableEntityException({
              statusCode: 422,
              error: 'Unprocessable Entity',
              code: 'INSUFFICIENT_STOCK_TO_VOID_TRANSFER',
              message: `No se puede anular ${transfer.transferNumber}: en "${revFromWh.name}" solo hay ${avail} de "${prodName}" y se necesitan ${need}.`,
            });
          }
        }
      }

      const runningMain = new Map<string, number>();
      const runningSec = new Map<string, number>();
      for (const pid of uniqueProdIds) {
        runningMain.set(pid, round3(Number(prodMap.get(pid)?.stock || 0)));
      }
      for (const [key, row] of lockedWhStocks.entries()) {
        runningSec.set(key, row.quantity);
      }

      const revFromWhMoveId = revFromWh.isMain ? null : revFromWh.id;
      const revToWhMoveId = revToWh.isMain ? null : revToWh.id;
      const auditItems: any[] = [];

      for (const it of transfer.items) {
        const pid = it.productId;
        const baseQty = round3(Number(it.baseQuantity));
        const prod = prodMap.get(pid);
        const costDec =
          prod?.cost != null ? new Prisma.Decimal(prod.cost.toString()) : null;

        const fromBefore = revFromWh.isMain
          ? runningMain.get(pid)!
          : runningSec.get(`${revFromWh.id}:${pid}`) || 0;
        const fromAfter = round3(fromBefore - baseQty);
        if (revFromWh.isMain) runningMain.set(pid, fromAfter);
        else runningSec.set(`${revFromWh.id}:${pid}`, fromAfter);

        const toBefore = revToWh.isMain
          ? runningMain.get(pid)!
          : runningSec.get(`${revToWh.id}:${pid}`) || 0;
        const toAfter = round3(toBefore + baseQty);
        if (revToWh.isMain) runningMain.set(pid, toAfter);
        else runningSec.set(`${revToWh.id}:${pid}`, toAfter);

        await tx.stockMovement.create({
          data: {
            businessId,
            productId: pid,
            userId: actor.sub,
            warehouseId: revFromWhMoveId,
            type: StockMovementType.TRASLADO,
            quantity: -baseQty,
            stockBefore: new Prisma.Decimal(fromBefore.toFixed(3)),
            stockAfter: new Prisma.Decimal(fromAfter.toFixed(3)),
            cost: costDec,
            concept: `Anulación traspaso ${transfer.transferNumber} hacia ${revToWh.name}: ${reason}`,
            reference: transfer.id,
          },
        });

        await tx.stockMovement.create({
          data: {
            businessId,
            productId: pid,
            userId: actor.sub,
            warehouseId: revToWhMoveId,
            type: StockMovementType.TRASLADO,
            quantity: baseQty,
            stockBefore: new Prisma.Decimal(toBefore.toFixed(3)),
            stockAfter: new Prisma.Decimal(toAfter.toFixed(3)),
            cost: costDec,
            concept: `Anulación traspaso ${transfer.transferNumber} desde ${revFromWh.name}: ${reason}`,
            reference: transfer.id,
          },
        });

        auditItems.push({
          productId: pid,
          productName: it.productNameSnapshot,
          baseQuantity: baseQty,
          fromBefore,
          fromAfter,
          toBefore,
          toAfter,
        });
      }

      for (const [pid, qty] of totalRevertByProd.entries()) {
        if (revFromWh.isMain) {
          await tx.product.update({
            where: { id: pid },
            data: { stock: { decrement: qty } },
          });
        } else {
          const row = lockedWhStocks.get(`${revFromWh.id}:${pid}`)!;
          await tx.posWarehouseStock.update({
            where: { id: row.id },
            data: { quantity: { decrement: qty } },
          });
        }

        if (revToWh.isMain) {
          await tx.product.update({
            where: { id: pid },
            data: { stock: { increment: qty } },
          });
        } else {
          const row = lockedWhStocks.get(`${revToWh.id}:${pid}`)!;
          await tx.posWarehouseStock.update({
            where: { id: row.id },
            data: { quantity: { increment: qty } },
          });
        }
      }

      const updatedTransfer = await tx.posWarehouseTransfer.update({
        where: { id: transfer.id },
        data: {
          status: 'VOIDED',
          voidedAt: new Date(),
          voidedById: actor.sub,
          voidReason: reason,
        },
        include: {
          fromWarehouse: { select: { id: true, name: true, isMain: true } },
          toWarehouse: { select: { id: true, name: true, isMain: true } },
          createdBy: { select: { id: true, name: true } },
          voidedBy: { select: { id: true, name: true } },
          items: true,
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role,
          action: 'WAREHOUSE_TRANSFER_VOIDED',
          entityType: 'PosWarehouseTransfer',
          entityId: transfer.id,
          before: {
            transferNumber: transfer.transferNumber,
            status: 'COMPLETED',
            fromWarehouseId: transfer.fromWarehouseId,
            toWarehouseId: transfer.toWarehouseId,
          },
          after: {
            transferNumber: transfer.transferNumber,
            status: 'VOIDED',
            voidReason: reason,
            reversedFromWarehouse: revFromWh.name,
            reversedToWarehouse: revToWh.name,
            items: auditItems,
          },
          reason,
          terminalId: auditMeta?.terminalId,
          ipAddress: auditMeta?.ipAddress,
        },
        tx,
      );

      return updatedTransfer;
    });

    return this.formatTransfer(voided);
  }

  async listTransfers(
    businessId: string,
    query: {
      warehouseId?: string;
      status?: string;
      page?: number;
      limit?: number;
    },
  ) {
    await this.assertWarehousesEnabled(businessId);
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const skip = (page - 1) * limit;

    const where: Prisma.PosWarehouseTransferWhereInput = { businessId };
    if (query.warehouseId?.trim()) {
      const wid = query.warehouseId.trim();
      where.OR = [{ fromWarehouseId: wid }, { toWarehouseId: wid }];
    }
    if (query.status?.trim()) {
      where.status = query.status.trim().toUpperCase();
    }

    const [total, rows] = await Promise.all([
      this.prisma.posWarehouseTransfer.count({ where }),
      this.prisma.posWarehouseTransfer.findMany({
        where,
        include: {
          fromWarehouse: { select: { id: true, name: true, isMain: true } },
          toWarehouse: { select: { id: true, name: true, isMain: true } },
          createdBy: { select: { id: true, name: true } },
          voidedBy: { select: { id: true, name: true } },
          items: true,
        },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
      }),
    ]);

    return {
      data: rows.map((r) => this.formatTransfer(r)),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async getTransferById(businessId: string, transferId: string) {
    await this.assertWarehousesEnabled(businessId);
    const row = await this.prisma.posWarehouseTransfer.findFirst({
      where: { id: transferId, businessId },
      include: {
        fromWarehouse: { select: { id: true, name: true, isMain: true } },
        toWarehouse: { select: { id: true, name: true, isMain: true } },
        createdBy: { select: { id: true, name: true } },
        voidedBy: { select: { id: true, name: true } },
        items: true,
      },
    });
    if (!row) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'WAREHOUSE_TRANSFER_NOT_FOUND',
        message: 'Traspaso no encontrado.',
      });
    }
    return this.formatTransfer(row);
  }
}
