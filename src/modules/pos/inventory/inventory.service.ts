import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  UnprocessableEntityException,
  Logger,
} from '@nestjs/common';
import { InventoryAdjustmentType, Prisma, StockMovementType, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { PoliciesService } from '../policies/policies.service';
import { ApprovalsService } from '../approvals/approvals.service';
import { AuditService } from '../audit/audit.service';
import { PosAction } from '../permissions/permissions.service';
import { CreateAdjustmentDto } from './dto/create-adjustment.dto';
import { BatchCountDto } from './dto/batch-count.dto';
import { validateProductQuantity, round3 } from '../products/product-unit.util';
import { assertNotVariantParent } from '../products/variant.utils';

import { BatchesService } from '../batches/batches.service';
import { WarehousesService } from '../warehouses/warehouses.service';
import { buildBusinessDateRange } from '../../../common/utils/date.util';
import { PushService } from '../push/push.service';

@Injectable()
export class InventoryService {
  private readonly logger = new Logger(InventoryService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly policiesService: PoliciesService,
    private readonly approvalsService: ApprovalsService,
    private readonly auditService: AuditService,
    private readonly batchesService: BatchesService,
    private readonly pushService: PushService,
    private readonly warehousesService: WarehousesService,
  ) {}

  async createAdjustment(
    dto: CreateAdjustmentDto,
    businessId: string,
    userId: string,
    userRole: string,
  ) {
    const policies = await this.policiesService.get(businessId);
    let approvedById: string | null = null;

    if (userRole === UserRole.CAJERO && (policies.inventoryAdjustRequireApproval ?? true)) {
      if (!dto.approvalToken) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'APPROVAL_REQUIRED',
          message: {
            code: 'APPROVAL_REQUIRED',
            message: 'El ajuste de inventario requiere aprobación de un encargado.',
          },
        });
      }
    }

    if (!dto.reason || !dto.reason.trim()) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'ADJUSTMENT_REASON_REQUIRED',
        message: {
          code: 'ADJUSTMENT_REASON_REQUIRED',
          message: 'El motivo del ajuste es obligatorio.',
        },
      });
    }

    let crossedMinStock = false;

    const result = await this.prisma.$transaction(async (tx) => {
      if (dto.approvalToken) {
        approvedById = await this.approvalsService.consumeToken(
          businessId,
          PosAction.AJUSTE_INVENTARIO,
          dto.approvalToken,
          tx,
        );
      }

      // 468b: Resolver bodega opcional (vacío o principal -> null)
      const targetWh = await this.warehousesService.resolveWarehouseForOperation(
        tx,
        businessId,
        dto.warehouseId,
      );
      const isSecondaryWh = Boolean(targetWh && !targetWh.isMain);
      const effectiveWarehouseId = isSecondaryWh ? targetWh!.id : null;

      // Lock product row to prevent race conditions with sales (orden estricto: pos_products -> pos_warehouse_stocks)
      await tx.$queryRaw`SELECT id FROM pos_products WHERE id = ${dto.productId} FOR UPDATE`;
      const product = await tx.product.findFirst({
        where: { id: dto.productId, businessId },
      });

      if (!product) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'PRODUCT_NOT_FOUND',
          message: {
            code: 'PRODUCT_NOT_FOUND',
            message: 'Producto no encontrado.',
          },
        });
      }
      assertNotVariantParent(product);

      if (!product.trackStock) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'PRODUCT_DOES_NOT_TRACK_STOCK',
          message: {
            code: 'PRODUCT_DOES_NOT_TRACK_STOCK',
            message: `El producto "${product.name}" no tiene activado el control de inventario (trackStock).`,
          },
        });
      }

      const business = await tx.business.findUnique({
        where: { id: businessId },
        select: { id: true, tracksBatches: true },
      });
      const isTracked = this.batchesService.isTracked(business, product);

      let lockedWhRow: { id: string; warehouseId: string; productId: string; quantity: number } | null = null;
      if (isSecondaryWh && effectiveWarehouseId) {
        this.warehousesService.assertProductEligibleForSecondaryWarehouse(product);
        if (isTracked) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'BATCH_PRODUCT_WAREHOUSE_NOT_SUPPORTED',
            message: `El producto "${product.name}" usa control de lotes y vencimientos. En esta versión solo puede ajustarse en la bodega principal.`,
          });
        }
        const lockedMap = await this.warehousesService.ensureAndLockWarehouseStocksInTx(
          tx,
          businessId,
          [effectiveWarehouseId],
          [product.id],
        );
        lockedWhRow = lockedMap.get(`${effectiveWarehouseId}:${product.id}`) || null;
      }

      const currentStock = isSecondaryWh
        ? (lockedWhRow?.quantity ?? 0)
        : Number(product.stock);
      const prodUnitCode = (product.unit || 'UND').trim().toUpperCase();
      const unitRow = await tx.posUnit.findUnique({
        where: { businessId_code: { businessId, code: prodUnitCode } },
        select: { allowsDecimals: true },
      });

      let qtyDelta: number;
      if (dto.type === InventoryAdjustmentType.COUNT) {
        if (dto.countedQty === undefined || dto.countedQty === null) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'COUNTED_QTY_REQUIRED',
            message: {
              code: 'COUNTED_QTY_REQUIRED',
              message: 'countedQty es requerido para ajustes tipo COUNT.',
            },
          });
        }
        const validCounted = validateProductQuantity(
          prodUnitCode,
          dto.countedQty,
          product.name,
          false,
          unitRow?.allowsDecimals,
        );
        qtyDelta = round3(validCounted - currentStock);
      } else {
        if (dto.qtyDelta === undefined || dto.qtyDelta === null) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'QTY_DELTA_REQUIRED',
            message: {
              code: 'QTY_DELTA_REQUIRED',
              message: 'qtyDelta es requerido para este tipo de ajuste.',
            },
          });
        }
        validateProductQuantity(
          prodUnitCode,
          Math.abs(dto.qtyDelta),
          product.name,
          false,
          unitRow?.allowsDecimals,
        );
        qtyDelta = round3(dto.qtyDelta);
      }

      const stockBefore = currentStock;
      const stockAfter = round3(stockBefore + qtyDelta);
      const minStockNum = Number((product as any).minStock || 0);
      if (!isSecondaryWh && product.trackStock && minStockNum > 0 && stockBefore > minStockNum && stockAfter <= minStockNum) {
        crossedMinStock = true;
      }

      // 468b: Las bodegas secundarias NUNCA quedan en negativo, aunque allowNegativeStock = true
      if (stockAfter < 0 && (isSecondaryWh || !policies.allowNegativeStock)) {
        const whScopeMsg = isSecondaryWh ? ` en "${targetWh!.name}"` : '';
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'INSUFFICIENT_STOCK',
          message: {
            code: 'INSUFFICIENT_STOCK',
            message: `Existencia insuficiente${whScopeMsg} para realizar el ajuste en "${product.name}". Disponible: ${stockBefore}, cambio solicitado: ${qtyDelta}, resultante: ${stockAfter}.`,
            productId: product.id,
            productName: product.name,
            available: stockBefore,
            requested: Math.abs(qtyDelta),
            resultingStock: stockAfter,
          },
          details: {
            productId: product.id,
            productName: product.name,
            available: stockBefore,
            requested: Math.abs(qtyDelta),
            resultingStock: stockAfter,
          },
        });
      }

      let adjustedBatchId: string | null = null;
      if (isSecondaryWh && lockedWhRow) {
        await tx.posWarehouseStock.update({
          where: { id: lockedWhRow.id },
          data: { quantity: stockAfter },
        });
      } else if (isTracked) {
        const adjustRes = await this.batchesService.adjust(tx, {
          businessId,
          productId: product.id,
          delta: qtyDelta,
          type: dto.type,
          batchId: dto.batchId,
        });
        if (adjustRes) {
          adjustedBatchId = adjustRes.batchId;
        }
      } else {
        await tx.product.update({
          where: { id: product.id },
          data: { stock: stockAfter },
        });
      }

      const costAtTimeDec = product.cost != null ? new Prisma.Decimal(product.cost.toString()) : null;
      const costImpactDec = costAtTimeDec != null
        ? new Prisma.Decimal(qtyDelta).times(costAtTimeDec)
        : new Prisma.Decimal(0);

      const adjustment = await tx.inventoryAdjustment.create({
        data: {
          businessId,
          warehouseId: effectiveWarehouseId,
          productId: product.id,
          type: dto.type,
          qtyDelta,
          reason: dto.reason.trim(),
          notes: dto.notes ? dto.notes.trim() : null,
          userId,
          approvedById: approvedById || null,
          costAtTime: costAtTimeDec,
        },
        include: {
          product: { select: { id: true, name: true, barcode: true, sku: true, stock: true } },
          user: { select: { id: true, name: true, email: true } },
          approvedBy: { select: { id: true, name: true, email: true } },
        },
      });

      await tx.stockMovement.create({
        data: {
          businessId,
          warehouseId: effectiveWarehouseId,
          productId: product.id,
          userId,
          type: StockMovementType.AJUSTE,
          quantity: qtyDelta,
          stockBefore,
          stockAfter,
          cost: costAtTimeDec,
          concept: isSecondaryWh
            ? `Ajuste ${dto.type} [${targetWh!.name}]: ${dto.reason.trim()}`
            : `Ajuste ${dto.type}: ${dto.reason.trim()}`,
          reference: adjustment.id,
          batchId: adjustedBatchId,
        },
      });

      const costImpact = Number(costImpactDec.toDecimalPlaces(2));

      await this.auditService.record(
        {
          businessId,
          userId,
          userRole,
          action: 'INVENTORY_ADJUSTED',
          entityType: 'InventoryAdjustment',
          entityId: adjustment.id,
          reason: dto.reason.trim(),
          after: {
            productId: product.id,
            productName: product.name,
            type: dto.type,
            qtyDelta,
            stockBefore,
            stockAfter,
            costImpact,
            approvedById,
          },
        },
        tx as any,
      );

      if (userRole === UserRole.CAJERO) {
        const copy: any = { ...adjustment };
        delete copy.costAtTime;
        return {
          ...copy,
          stockBefore,
          stockAfter,
        };
      }

      return {
        ...adjustment,
        stockBefore,
        stockAfter,
        costImpact,
      };
    });

    this.logger.log(`[createAdjustment] Ajuste creado: id=${result.id} producto=${dto.productId} delta=${result.qtyDelta}`);

    // 300b (#1 STOCK_BAJO): efecto secundario después del commit, sin bloquear
    if (crossedMinStock) {
      try {
        void Promise.resolve(
          this.pushService.notifyLowStockCrossed(businessId, [dto.productId]),
        ).catch(() => {});
      } catch {}
    }

    return result;
  }

  async batchCount(
    dto: BatchCountDto,
    businessId: string,
    userId: string,
    userRole: string,
  ) {
    if (!dto.lines || dto.lines.length === 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'BATCH_LINES_REQUIRED',
        message: {
          code: 'BATCH_LINES_REQUIRED',
          message: 'Debe incluir al menos una línea en el conteo físico.',
        },
      });
    }

    if (dto.lines.length > 200) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'BATCH_SIZE_EXCEEDED',
        message: {
          code: 'BATCH_SIZE_EXCEEDED',
          message: 'El conteo por lotes no puede exceder las 200 líneas.',
        },
      });
    }

    const policies = await this.policiesService.get(businessId);

    // Sort product IDs to prevent deadlock across concurrent transactions
    const sortedLines = [...dto.lines].sort((a, b) => a.productId.localeCompare(b.productId));

    const crossedMinStockIds = new Set<string>();

    const result = await this.prisma.$transaction(async (tx) => {
      const targetWh = await this.warehousesService.resolveWarehouseForOperation(
        tx,
        businessId,
        dto.warehouseId,
      );
      const isSecondaryWh = Boolean(targetWh && !targetWh.isMain);
      const effectiveWarehouseId = isSecondaryWh ? targetWh!.id : null;

      // 468b: Orden estricto: pos_products ORDER BY id ASC -> pos_warehouse_stocks ORDER BY id ASC
      const orderedCountProdIds = Array.from(
        new Set(sortedLines.map((l) => l.productId)),
      ).sort();
      if (orderedCountProdIds.length > 0) {
        await tx.$executeRaw`
          SELECT "id" FROM "pos_products"
          WHERE "businessId" = ${businessId}
            AND "id" = ANY(${orderedCountProdIds}::text[])
          ORDER BY "id" ASC
          FOR UPDATE;
        `;
      }
      const lockedCountWhStocks = isSecondaryWh && effectiveWarehouseId
        ? await this.warehousesService.ensureAndLockWarehouseStocksInTx(
            tx,
            businessId,
            [effectiveWarehouseId],
            orderedCountProdIds,
          )
        : null;

      const processedAdjustments: any[] = [];
      let totalCostImpactDec = new Prisma.Decimal(0);

      for (const line of sortedLines) {
        const product = await tx.product.findFirst({
          where: { id: line.productId, businessId },
        });

        if (!product) {
          throw new NotFoundException({
            statusCode: 404,
            error: 'Not Found',
            code: 'PRODUCT_NOT_FOUND',
            message: {
              code: 'PRODUCT_NOT_FOUND',
              message: `Producto con ID "${line.productId}" no encontrado.`,
            },
          });
        }
        assertNotVariantParent(product);

        if (!product.trackStock) {
          continue; // Productos sin trackStock se omiten del conteo físico
        }

        const prodUnitCode = (product.unit || 'UND').trim().toUpperCase();
        const unitRow = await tx.posUnit.findUnique({
          where: { businessId_code: { businessId, code: prodUnitCode } },
          select: { allowsDecimals: true },
        });
        const validCounted = validateProductQuantity(
          prodUnitCode,
          line.countedQty,
          product.name,
          false,
          unitRow?.allowsDecimals,
        );
        const business = await tx.business.findUnique({
          where: { id: businessId },
          select: { id: true, tracksBatches: true },
        });
        const isTracked = this.batchesService.isTracked(business, product);

        if (isSecondaryWh) {
          this.warehousesService.assertProductEligibleForSecondaryWarehouse(product);
          if (isTracked) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'BATCH_PRODUCT_WAREHOUSE_NOT_SUPPORTED',
              message: `El producto "${product.name}" usa control de lotes y vencimientos. En esta versión solo puede contarse en la bodega principal.`,
            });
          }
        }

        const whRow = isSecondaryWh && lockedCountWhStocks && effectiveWarehouseId
          ? lockedCountWhStocks.get(`${effectiveWarehouseId}:${product.id}`)!
          : null;
        const stockBefore = isSecondaryWh ? (whRow?.quantity ?? 0) : Number(product.stock);
        const batchesSum = !isSecondaryWh && isTracked
          ? await this.batchesService.getBatchesSum(tx, businessId, product.id)
          : stockBefore;
        const qtyDelta = !isSecondaryWh && isTracked
          ? round3(validCounted - batchesSum)
          : round3(validCounted - stockBefore);
        const stockAfter = validCounted;

        if (stockAfter < 0 && (isSecondaryWh || !policies.allowNegativeStock)) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: 'INSUFFICIENT_STOCK',
            message: {
              code: 'INSUFFICIENT_STOCK',
              message: `El conteo para "${product.name}" no puede ser negativo (${stockAfter}).`,
              productId: product.id,
              productName: product.name,
              available: stockBefore,
              resultingStock: stockAfter,
            },
            details: {
              productId: product.id,
              productName: product.name,
              available: stockBefore,
              resultingStock: stockAfter,
            },
          });
        }

        let batchIdForMovement: string | null = null;
        if (isSecondaryWh && whRow) {
          await tx.posWarehouseStock.update({
            where: { id: whRow.id },
            data: { quantity: stockAfter },
          });
        } else if (isTracked) {
          if (qtyDelta !== 0) {
            const adjRes = await this.batchesService.adjust(tx, {
              businessId,
              productId: product.id,
              delta: qtyDelta,
              type: InventoryAdjustmentType.COUNT,
            });
            if (adjRes) {
              batchIdForMovement = adjRes.batchId;
            }
          } else {
            await this.batchesService.syncProductStock(tx, product.id);
          }
        } else {
          await tx.product.update({
            where: { id: product.id },
            data: { stock: stockAfter },
          });
        }

        const costAtTimeDec = product.cost != null ? new Prisma.Decimal(product.cost.toString()) : null;
        const costImpactDec = costAtTimeDec != null
          ? new Prisma.Decimal(qtyDelta).times(costAtTimeDec)
          : new Prisma.Decimal(0);

        totalCostImpactDec = totalCostImpactDec.plus(costImpactDec);

        const adjustment = await tx.inventoryAdjustment.create({
          data: {
            businessId,
            warehouseId: effectiveWarehouseId,
            productId: product.id,
            type: InventoryAdjustmentType.COUNT,
            qtyDelta,
            reason: dto.reason.trim(),
            notes: isSecondaryWh
              ? `Conteo por lotes en ${targetWh!.name} (${dto.lines.length} productos)`
              : `Conteo por lotes (${dto.lines.length} productos)`,
            userId,
            costAtTime: costAtTimeDec,
          },
        });

        await tx.stockMovement.create({
          data: {
            businessId,
            warehouseId: effectiveWarehouseId,
            productId: product.id,
            userId,
            type: StockMovementType.AJUSTE,
            quantity: qtyDelta,
            stockBefore,
            stockAfter,
            cost: costAtTimeDec,
            concept: `Conteo físico: ${dto.reason.trim()}`,
            reference: adjustment.id,
            batchId: batchIdForMovement,
          },
        });

        const costImpact = Number(costImpactDec.toDecimalPlaces(2));

        const minStockNum = Number((product as any).minStock || 0);
        if (!isSecondaryWh && product.trackStock && minStockNum > 0 && stockBefore > minStockNum && stockAfter <= minStockNum) {
          crossedMinStockIds.add(product.id);
        }

        processedAdjustments.push({
          adjustmentId: adjustment.id,
          productId: product.id,
          productName: product.name,
          stockBefore,
          countedQty: line.countedQty,
          qtyDelta,
          costImpact,
        });
      }

      const totalCostImpact = Number(totalCostImpactDec.toDecimalPlaces(2));

      await this.auditService.record(
        {
          businessId,
          userId,
          userRole,
          action: 'INVENTORY_BATCH_COUNT',
          entityType: 'InventoryAdjustment',
          entityId: businessId,
          reason: dto.reason.trim(),
          after: {
            linesCount: processedAdjustments.length,
            totalCostImpact,
          },
        },
        tx as any,
      );

      return {
        processedCount: processedAdjustments.length,
        totalCostImpact,
        adjustments: processedAdjustments,
      };
    });

    this.logger.log(`[batchCount] Conteo por lotes procesado: ${result.processedCount} líneas`);

    // 300b (#1 STOCK_BAJO): efecto secundario después del commit, sin bloquear
    if (crossedMinStockIds.size > 0) {
      try {
        void Promise.resolve(
          this.pushService.notifyLowStockCrossed(businessId, Array.from(crossedMinStockIds)),
        ).catch(() => {});
      } catch {}
    }

    return result;
  }

  async findAllAdjustments(
    businessId: string,
    filters?: {
      productId?: string;
      type?: string;
      from?: string;
      to?: string;
      page?: number;
      limit?: number;
    },
  ) {
    const where: any = { businessId };
    if (filters?.productId) where.productId = filters.productId;
    if (filters?.type) where.type = filters.type;

    if (filters?.from || filters?.to) {
      where.createdAt = buildBusinessDateRange(filters.from, filters.to);
    }

    const page = Math.max(1, Number(filters?.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(filters?.limit) || 20));
    const skip = (page - 1) * limit;

    const [total, adjustments] = await Promise.all([
      this.prisma.inventoryAdjustment.count({ where }),
      this.prisma.inventoryAdjustment.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          product: { select: { id: true, name: true, barcode: true, sku: true, stock: true } },
          user: { select: { id: true, name: true } },
          approvedBy: { select: { id: true, name: true } },
        },
      }),
    ]);

    return {
      data: adjustments,
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findOneAdjustment(id: string, businessId: string) {
    const adjustment = await this.prisma.inventoryAdjustment.findFirst({
      where: { id, businessId },
      include: {
        product: true,
        user: { select: { id: true, name: true, email: true } },
        approvedBy: { select: { id: true, name: true, email: true } },
      },
    });

    if (!adjustment) {
      throw new NotFoundException('Ajuste de inventario no encontrado');
    }

    return adjustment;
  }
}
