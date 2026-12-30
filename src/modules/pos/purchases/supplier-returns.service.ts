import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import {
  MovementType,
  PayableAccountStatus,
  PosPaymentMethod,
  Prisma,
  PurchaseStatus,
  StockMovementType,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { BatchesService } from '../batches/batches.service';
import { WarehousesService } from '../warehouses/warehouses.service';
import { validateProductQuantity, round3 } from '../products/product-unit.util';
import { assertNotVariantParent } from '../products/variant.utils';
import {
  parseAndValidateDateInRange,
  parseAndValidateExpiryDate,
} from '../../../common/utils/expiry-date.util';
import {
  buildBusinessDateRange,
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
} from '../../../common/utils/date.util';
import {
  isWebClientPlatform,
  NON_WEB_REGISTER_SOURCE_WHERE,
} from '../cash-register/cash-register-platform.util';
import {
  ApplySupplierCreditDto,
  CreateSupplierReturnDto,
  ReceiveReplacementDto,
  VoidSupplierReturnChildDto,
  VoidSupplierReturnDto,
} from './dto/supplier-return.dto';

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

@Injectable()
export class SupplierReturnsService {
  private readonly logger = new Logger(SupplierReturnsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly batchesService: BatchesService,
    private readonly warehousesService: WarehousesService,
  ) {}

  private async allocateReturnNumber(
    tx: Prisma.TransactionClient,
    businessId: string,
  ): Promise<string> {
    const rows = await tx.$queryRaw<Array<{ lastNumber: number }>>`
      INSERT INTO "pos_supplier_return_counters" ("businessId", "lastNumber")
      VALUES (${businessId}, 1)
      ON CONFLICT ("businessId")
      DO UPDATE SET "lastNumber" = "pos_supplier_return_counters"."lastNumber" + 1
      RETURNING "lastNumber"
    `;
    const nextNum = Number(rows[0]?.lastNumber || 1);
    return `DPR-${String(nextNum).padStart(4, '0')}`;
  }

  /**
   * 443a (#6): Resuelve el lote real asociado a un PurchaseItem aunque otra compra
   * posterior con el mismo número de lote haya sobrescrito ProductBatch.purchaseItemId.
   */
  private async resolveBatchForPurchaseItem(
    db: PrismaService | Prisma.TransactionClient,
    businessId: string,
    purchaseId: string,
    item: { id: string; productId: string; lotNumber?: string | null },
  ) {
    const byItem = await db.productBatch.findFirst({
      where: {
        businessId,
        productId: item.productId,
        purchaseItemId: item.id,
      },
    });
    if (byItem) return byItem;

    const trimmedLot = (item.lotNumber || '').trim();
    if (trimmedLot) {
      const byNumber = await db.productBatch.findUnique({
        where: {
          businessId_productId_batchNumber: {
            businessId,
            productId: item.productId,
            batchNumber: trimmedLot,
          },
        },
      });
      if (byNumber) return byNumber;
    }

    const purchaseMove = await db.stockMovement.findFirst({
      where: {
        businessId,
        reference: purchaseId,
        productId: item.productId,
        type: StockMovementType.COMPRA,
        batchId: { not: null },
      },
      orderBy: { createdAt: 'asc' },
      select: { batchId: true },
    });
    if (purchaseMove?.batchId) {
      return db.productBatch.findFirst({
        where: { id: purchaseMove.batchId, businessId, productId: item.productId },
      });
    }

    return null;
  }

  private async resolveOpenCashShift(
    tx: Prisma.TransactionClient,
    businessId: string,
    userId: string,
    clientInfo?: { deviceId?: string; clientPlatform?: string },
  ) {
    const isWeb = isWebClientPlatform(clientInfo?.clientPlatform);
    const cleanDeviceId = clientInfo?.deviceId?.trim() || null;
    let openShift: any = null;

    if (isWeb) {
      openShift = await tx.cashRegister.findFirst({
        where: {
          businessId,
          cashierId: userId,
          status: 'OPEN',
          registerSource: 'WEB',
        },
        orderBy: { openedAt: 'desc' },
      });
    } else {
      if (cleanDeviceId) {
        openShift = await tx.cashRegister.findFirst({
          where: {
            businessId,
            deviceId: cleanDeviceId,
            status: 'OPEN',
            ...NON_WEB_REGISTER_SOURCE_WHERE,
          },
          orderBy: { openedAt: 'desc' },
        });
      }
      if (!openShift) {
        openShift = await tx.cashRegister.findFirst({
          where: {
            businessId,
            cashierId: userId,
            status: 'OPEN',
            ...NON_WEB_REGISTER_SOURCE_WHERE,
          },
          orderBy: { openedAt: 'desc' },
        });
      }
    }

    if (!openShift) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: isWeb ? 'NO_OPEN_SHIFT' : 'NO_OPEN_CASH_REGISTER',
        message:
          'No hay un turno de caja abierto para registrar el ingreso en efectivo del reembolso.',
      });
    }

    return openShift;
  }

  private async resolveAutoReplacementBatchNumber(
    tx: Prisma.TransactionClient,
    businessId: string,
    productId: string,
    baseDate: Date,
    assignedInTx: Set<string>,
  ): Promise<string> {
    const ymd = formatDateInTimezone(baseDate, DEFAULT_BUSINESS_TIMEZONE).replace(/-/g, '');
    const prefix = `REP-${ymd}`;
    const existing = await tx.productBatch.findMany({
      where: {
        businessId,
        productId,
        batchNumber: { startsWith: prefix },
      },
      select: { batchNumber: true },
    });
    const taken = new Set<string>([...existing.map((e) => e.batchNumber), ...assignedInTx]);
    if (!taken.has(prefix)) {
      assignedInTx.add(prefix);
      return prefix;
    }
    let suffix = 2;
    while (taken.has(`${prefix}-${suffix}`)) {
      suffix++;
    }
    const candidate = `${prefix}-${suffix}`;
    assignedInTx.add(candidate);
    return candidate;
  }

  async getReturnableItemsForPurchase(purchaseId: string, businessId: string) {
    const purchase = await this.prisma.purchase.findFirst({
      where: { id: purchaseId, businessId },
      include: {
        supplier: { select: { id: true, name: true, phone: true, taxId: true } },
        payableAccount: true,
        items: {
          include: {
            product: {
              select: {
                id: true,
                name: true,
                sku: true,
                barcode: true,
                unit: true,
                stock: true,
                cost: true,
                trackStock: true,
                tracksBatches: true,
              },
            },
            presentation: {
              select: { id: true, name: true, factor: true },
            },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!purchase) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'PURCHASE_NOT_FOUND',
        message: 'Compra no encontrada.',
      });
    }

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true, tracksBatches: true },
    });

    const itemIds = purchase.items.map((i) => i.id);
    const activeReturnItems =
      itemIds.length > 0
        ? await this.prisma.supplierReturnItem.findMany({
            where: {
              purchaseItemId: { in: itemIds },
              supplierReturn: { businessId, status: 'ACTIVE' },
            },
            select: {
              purchaseItemId: true,
              baseQuantity: true,
              subtotal: true,
            },
          })
        : [];

    const returnedBaseByItem = new Map<string, number>();
    const returnedSubtotalByItem = new Map<string, Prisma.Decimal>();
    for (const ri of activeReturnItems) {
      if (!ri.purchaseItemId) continue;
      returnedBaseByItem.set(
        ri.purchaseItemId,
        round3((returnedBaseByItem.get(ri.purchaseItemId) || 0) + Number(ri.baseQuantity)),
      );
      returnedSubtotalByItem.set(
        ri.purchaseItemId,
        (returnedSubtotalByItem.get(ri.purchaseItemId) || new Prisma.Decimal(0)).plus(
          new Prisma.Decimal(ri.subtotal.toString()),
        ),
      );
    }

    const items = [];
    for (const item of purchase.items) {
      const factor = Number(item.conversionFactor ?? 1);
      const purchasedQty = Number(item.quantity);
      const purchasedBaseQty = round3(purchasedQty * factor);
      const alreadyReturnedBaseQty = returnedBaseByItem.get(item.id) || 0;
      const remainingByPurchaseBaseQty = Math.max(
        0,
        round3(purchasedBaseQty - alreadyReturnedBaseQty),
      );
      const isTracked = this.batchesService.isTracked(business, item.product);
      const batch = isTracked
        ? await this.resolveBatchForPurchaseItem(this.prisma, businessId, purchase.id, item)
        : null;

      const currentStock = round3(Number(item.product.stock));
      const batchQuantity = batch ? round3(Number(batch.quantity)) : null;

      let maxReturnableBaseQty = remainingByPurchaseBaseQty;
      if (item.product.trackStock) {
        maxReturnableBaseQty = Math.min(maxReturnableBaseQty, Math.max(0, currentStock));
        if (isTracked) {
          maxReturnableBaseQty = Math.min(
            maxReturnableBaseQty,
            Math.max(0, batchQuantity ?? 0),
          );
        }
      }
      maxReturnableBaseQty = round3(Math.max(0, maxReturnableBaseQty));

      const unitCostDec = new Prisma.Decimal(item.unitCost.toString());
      const baseUnitCostDec =
        factor !== 1
          ? unitCostDec.dividedBy(new Prisma.Decimal(factor)).toDecimalPlaces(4)
          : unitCostDec.toDecimalPlaces(4);
      const itemSubtotalDec = new Prisma.Decimal(item.subtotal.toString()).toDecimalPlaces(2);
      const itemTaxDec =
        purchase.costIncludesTax === false && item.taxAmount != null
          ? new Prisma.Decimal(item.taxAmount.toString()).toDecimalPlaces(2)
          : new Prisma.Decimal(0);
      const financialSubtotalDec = itemSubtotalDec.plus(itemTaxDec).toDecimalPlaces(2);

      items.push({
        purchaseItemId: item.id,
        productId: item.productId,
        productName: item.product.name,
        sku: item.product.sku,
        barcode: item.product.barcode,
        unit: item.product.unit,
        trackStock: item.product.trackStock,
        tracksBatches: isTracked,
        presentationId: item.presentationId,
        presentationName: item.presentationName,
        conversionFactor: factor,
        packagingLevels: item.packagingLevels ?? null,
        purchasedQuantity: purchasedQty,
        purchasedBaseQuantity: purchasedBaseQty,
        alreadyReturnedBaseQuantity: alreadyReturnedBaseQty,
        remainingByPurchaseBaseQuantity: remainingByPurchaseBaseQty,
        currentStock,
        batchId: batch?.id ?? null,
        batchNumber: batch?.batchNumber ?? item.lotNumber ?? null,
        batchExpiryDate: batch?.expiryDate ?? item.expiryDate ?? null,
        batchQuantity,
        maxReturnableBaseQuantity: maxReturnableBaseQty,
        unitCostExact: Number(unitCostDec.toDecimalPlaces(4)),
        baseUnitCostExact: Number(baseUnitCostDec),
        subtotal: Number(itemSubtotalDec),
        taxExempt: item.taxExempt ?? null,
        taxAmount: item.taxAmount != null ? Number(new Prisma.Decimal(item.taxAmount.toString()).toDecimalPlaces(2)) : null,
        financialSubtotal: Number(financialSubtotalDec),
        alreadyReturnedSubtotal: Number(
          (returnedSubtotalByItem.get(item.id) || new Prisma.Decimal(0)).toDecimalPlaces(2),
        ),
      });
    }

    const pa = purchase.payableAccount;
    return {
      purchaseId: purchase.id,
      invoiceNumber: purchase.invoiceNumber,
      purchaseDate: purchase.purchaseDate,
      status: purchase.status,
      total: Number(new Prisma.Decimal(purchase.total.toString()).toDecimalPlaces(2)),
      subtotal: purchase.subtotal != null ? Number(new Prisma.Decimal(purchase.subtotal.toString()).toDecimalPlaces(2)) : null,
      discountAmount: purchase.discountAmount != null ? Number(new Prisma.Decimal(purchase.discountAmount.toString()).toDecimalPlaces(2)) : null,
      taxAmount: purchase.taxAmount != null ? Number(new Prisma.Decimal(purchase.taxAmount.toString()).toDecimalPlaces(2)) : null,
      costIncludesTax: purchase.costIncludesTax ?? null,
      supplier: purchase.supplier,
      payableAccount: pa
        ? {
            id: pa.id,
            originalAmount: Number(pa.originalAmount),
            returnedAmount: Number(pa.returnedAmount ?? 0),
            grossOriginalAmount: round2(Number(pa.originalAmount) + Number(pa.returnedAmount ?? 0)),
            balance: Number(pa.balance),
            paidAmount: round2(Number(pa.originalAmount) - Number(pa.balance)),
            status: pa.status,
            dueDate: pa.dueDate,
          }
        : null,
      items,
    };
  }

  async create(
    dto: CreateSupplierReturnDto,
    businessId: string,
    userId: string,
    clientInfo?: { deviceId?: string; clientPlatform?: string },
  ) {
    const parsedReturnDate = parseAndValidateDateInRange(dto.returnDate, {
      fieldLabel: 'La fecha de devolución',
      preserveTime: true,
      code: 'INVALID_RETURN_DATE',
    });

    const isFromPurchase = Boolean(dto.purchaseId && dto.purchaseId.trim());
    const cleanPurchaseId = dto.purchaseId?.trim() || null;

    if (!isFromPurchase && dto.resolution === 'DEBT_DISCOUNT') {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'DEBT_DISCOUNT_REQUIRES_PURCHASE',
        message:
          'El descuento de deuda solo aplica a devoluciones asociadas a una compra a crédito.',
      });
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const business = await tx.business.findUnique({
        where: { id: businessId },
        select: { id: true, tracksBatches: true },
      });

      let purchase: any = null;
      let payableAccount: any = null;

      if (cleanPurchaseId) {
        await tx.$queryRaw`SELECT id FROM pos_purchases WHERE id = ${cleanPurchaseId} FOR UPDATE`;
        purchase = await tx.purchase.findFirst({
          where: { id: cleanPurchaseId, businessId },
          include: {
            supplier: true,
            items: {
              include: {
                product: true,
              },
            },
            payableAccount: true,
          },
        });

        if (!purchase) {
          throw new NotFoundException({
            statusCode: 404,
            error: 'Not Found',
            code: 'PURCHASE_NOT_FOUND',
            message: 'Compra no encontrada.',
          });
        }

        if (purchase.status !== PurchaseStatus.RECEIVED) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: 'PURCHASE_VOIDED_CANNOT_RETURN',
            message: 'No podés registrar una devolución sobre una compra anulada.',
          });
        }

        if (purchase.payableAccount) {
          await tx.$queryRaw`SELECT id FROM pos_payable_accounts WHERE id = ${purchase.payableAccount.id} FOR UPDATE`;
          payableAccount = await tx.payableAccount.findUnique({
            where: { id: purchase.payableAccount.id },
          });
        }
      }

      const resolvedSupplierId = (dto.supplierId?.trim() || purchase?.supplierId || '').trim();
      if (!resolvedSupplierId) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'SUPPLIER_REQUIRED',
          message: 'Debés seleccionar un proveedor para registrar la devolución.',
        });
      }

      const supplier = await tx.supplier.findFirst({
        where: { id: resolvedSupplierId, businessId },
        select: { id: true, name: true },
      });
      if (!supplier) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'SUPPLIER_NOT_FOUND',
          message: 'Proveedor no encontrado en este negocio.',
        });
      }

      // Validar correspondencia de ítems y recolectar productos/lotes a bloquear en orden determinístico
      const purchaseItemMap = new Map<string, any>();
      if (purchase) {
        for (const pi of purchase.items) {
          purchaseItemMap.set(pi.id, pi);
        }
      }

      const productIdsToLock = new Set<string>();
      for (const line of dto.items) {
        if (purchase) {
          const piId = line.purchaseItemId?.trim();
          if (!piId) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'PURCHASE_ITEM_ID_REQUIRED',
              message:
                'Cada línea de una devolución desde compra debe indicar purchaseItemId.',
            });
          }
          const pi = purchaseItemMap.get(piId);
          if (!pi) {
            throw new NotFoundException({
              statusCode: 404,
              error: 'Not Found',
              code: 'PURCHASE_ITEM_NOT_FOUND',
              message: `El ítem de compra "${piId}" no pertenece a esta compra.`,
            });
          }
          if (line.productId && line.productId !== pi.productId) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'PURCHASE_ITEM_PRODUCT_MISMATCH',
              message: 'El producto indicado no coincide con el ítem de la compra.',
            });
          }
          productIdsToLock.add(pi.productId);
        } else {
          const pid = line.productId?.trim();
          if (!pid) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'PRODUCT_ID_REQUIRED',
              message: 'Cada línea de una devolución sin compra debe indicar productId.',
            });
          }
          productIdsToLock.add(pid);
        }
      }

      for (const pid of Array.from(productIdsToLock).sort()) {
        await tx.$queryRaw`SELECT id FROM pos_products WHERE id = ${pid} FOR UPDATE`;
      }

      // 468b: Si la compra original entró a una bodega secundaria, bloquear y validar en esa bodega
      const returnWhId = (purchase as any)?.warehouseId || null;
      const returnWhRecord = returnWhId
        ? await tx.posWarehouse.findFirst({
            where: { id: returnWhId, businessId },
            select: { id: true, name: true, isMain: true },
          })
        : null;
      const isSecondaryReturnWh = Boolean(returnWhRecord && !returnWhRecord.isMain);
      const lockedReturnWhStocks = isSecondaryReturnWh
        ? await this.warehousesService.ensureAndLockWarehouseStocksInTx(
            tx,
            businessId,
            [returnWhRecord!.id],
            Array.from(productIdsToLock),
          )
        : null;

      const products = await tx.product.findMany({
        where: { id: { in: Array.from(productIdsToLock) }, businessId },
      });
      const productMap = new Map(products.map((p) => [p.id, p]));

      // Devoluciones previas activas sobre esta compra
      const alreadyReturnedBaseByPurchaseItem = new Map<string, number>();
      const alreadyReturnedSubtotalByPurchaseItem = new Map<string, Prisma.Decimal>();
      if (purchase && purchase.items.length > 0) {
        const prevItems = await tx.supplierReturnItem.findMany({
          where: {
            purchaseItemId: { in: purchase.items.map((i: any) => i.id) },
            supplierReturn: { businessId, status: 'ACTIVE' },
          },
          select: { purchaseItemId: true, baseQuantity: true, subtotal: true },
        });
        for (const prev of prevItems) {
          if (!prev.purchaseItemId) continue;
          alreadyReturnedBaseByPurchaseItem.set(
            prev.purchaseItemId,
            round3(
              (alreadyReturnedBaseByPurchaseItem.get(prev.purchaseItemId) || 0) +
                Number(prev.baseQuantity),
            ),
          );
          alreadyReturnedSubtotalByPurchaseItem.set(
            prev.purchaseItemId,
            (
              alreadyReturnedSubtotalByPurchaseItem.get(prev.purchaseItemId) ||
              new Prisma.Decimal(0)
            ).plus(new Prisma.Decimal(prev.subtotal.toString())),
          );
        }
      }

      interface PreparedReturnLine {
        purchaseItem: any | null;
        product: any;
        isTracked: boolean;
        batchId: string | null;
        batchNumber: string | null;
        presentationId: string | null;
        presentationName: string | null;
        conversionFactor: number;
        quantity: number;
        baseQuantity: number;
        unitCostDec: Prisma.Decimal;
        baseUnitCostDec: Prisma.Decimal;
        subtotalDec: Prisma.Decimal;
        reason: string | null;
        notes: string | null;
      }

      const preparedLines: PreparedReturnLine[] = [];
      const batchIdsToLock = new Set<string>();
      const runningReturnedBaseByPurchaseItem = new Map<string, number>(
        alreadyReturnedBaseByPurchaseItem,
      );
      const runningReturnedSubtotalByPurchaseItem = new Map<string, Prisma.Decimal>(
        alreadyReturnedSubtotalByPurchaseItem,
      );

      for (const line of dto.items) {
        const pi = purchase ? purchaseItemMap.get(line.purchaseItemId!.trim()) : null;
        const productId = pi ? pi.productId : line.productId!.trim();
        const product = productMap.get(productId);
        if (!product) {
          throw new NotFoundException({
            statusCode: 404,
            error: 'Not Found',
            code: 'PRODUCT_NOT_FOUND',
            message: `Producto "${productId}" no encontrado en este negocio.`,
          });
        }
        assertNotVariantParent(product);

        const isTracked = this.batchesService.isTracked(business, product);

        // Resolver presentación y factor de conversión
        let presentationId: string | null = null;
        let presentationName: string | null = null;
        let conversionFactor = 1;

        if (line.presentationId) {
          const pres = await tx.productPresentation.findFirst({
            where: { id: line.presentationId, businessId, productId: product.id },
          });
          if (!pres) {
            throw new NotFoundException({
              statusCode: 404,
              error: 'Not Found',
              code: 'PRESENTATION_NOT_FOUND',
              message: `La presentación seleccionada no existe para "${product.name}".`,
            });
          }
          presentationId = pres.id;
          presentationName = pres.name;
          conversionFactor = Number(pres.factor);
        } else if (line.conversionFactor != null && Number(line.conversionFactor) !== 1) {
          conversionFactor = round3(Number(line.conversionFactor));
          presentationName = line.presentationName?.trim() || (pi?.presentationName ?? 'Empaque');
        } else if (line.presentationName && pi && line.presentationName.trim() === pi.presentationName) {
          conversionFactor = Number(pi.conversionFactor ?? 1);
          presentationName = pi.presentationName;
          presentationId = pi.presentationId ?? null;
        }

        const prodUnitCode = (product.unit || 'UND').trim().toUpperCase();
        const unitRow =
          conversionFactor === 1
            ? await tx.posUnit.findUnique({
                where: { businessId_code: { businessId, code: prodUnitCode } },
                select: { allowsDecimals: true },
              })
            : null;
        const validQty = validateProductQuantity(
          conversionFactor > 1 ? presentationName || 'Empaque' : prodUnitCode,
          Number(line.quantity),
          product.name,
          false,
          conversionFactor > 1 ? false : unitRow?.allowsDecimals,
        );
        const baseQuantity = round3(validQty * conversionFactor);

        // Resolver lote si aplica
        let resolvedBatch: any = null;
        if (isTracked) {
          if (pi) {
            if (line.batchId) {
              resolvedBatch = await tx.productBatch.findFirst({
                where: { id: line.batchId, businessId, productId: product.id },
              });
            }
            if (!resolvedBatch) {
              resolvedBatch = await this.resolveBatchForPurchaseItem(
                tx,
                businessId,
                purchase.id,
                pi,
              );
            }
          } else {
            if (line.batchId) {
              resolvedBatch = await tx.productBatch.findFirst({
                where: { id: line.batchId, businessId, productId: product.id },
              });
            } else if (line.batchNumber?.trim()) {
              resolvedBatch = await tx.productBatch.findUnique({
                where: {
                  businessId_productId_batchNumber: {
                    businessId,
                    productId: product.id,
                    batchNumber: line.batchNumber.trim(),
                  },
                },
              });
            } else {
              throw new BadRequestException({
                statusCode: 400,
                error: 'Bad Request',
                code: 'BATCH_REQUIRED_FOR_TRACKED_PRODUCT',
                message: `El producto "${product.name}" maneja control de lotes; indicá el lote a devolver.`,
              });
            }
          }

          if (!resolvedBatch) {
            throw new UnprocessableEntityException({
              statusCode: 422,
              error: 'Unprocessable Entity',
              code: 'BATCH_NOT_FOUND',
              message: `No se encontró un lote válido para devolver de "${product.name}".`,
            });
          }
          batchIdsToLock.add(resolvedBatch.id);
        }

        // Calcular costos y subtotales
        let unitCostDec: Prisma.Decimal;
        let baseUnitCostDec: Prisma.Decimal;
        let subtotalDec: Prisma.Decimal;

        if (pi) {
          const piFactor = Number(pi.conversionFactor ?? 1);
          const piPurchasedBase = round3(Number(pi.quantity) * piFactor);
          const alreadyRetBase = runningReturnedBaseByPurchaseItem.get(pi.id) || 0;
          const nextRetBase = round3(alreadyRetBase + baseQuantity);

          if (nextRetBase > piPurchasedBase + 0.0005) {
            const remaining = Math.max(0, round3(piPurchasedBase - alreadyRetBase));
            throw new UnprocessableEntityException({
              statusCode: 422,
              error: 'Unprocessable Entity',
              code: 'RETURN_QTY_EXCEEDS_PURCHASED',
              message: `No podés devolver ${baseQuantity} unidades base de "${product.name}": solo quedan ${remaining} devolvibles en esa línea de compra.`,
            });
          }

          const piUnitCostDec = new Prisma.Decimal(pi.unitCost.toString());
          const piSubtotalDec = new Prisma.Decimal(pi.subtotal.toString()).toDecimalPlaces(2);
          // 452a (Decisión 2): Kárdex usa costo de inventario (pi.unitCost); deuda/crédito/reembolso
          // incluye el IVA de la línea si los costos se guardaron sin IVA (costIncludesTax === false).
          const piTaxDec =
            purchase?.costIncludesTax === false && pi.taxAmount != null
              ? new Prisma.Decimal(pi.taxAmount.toString()).toDecimalPlaces(2)
              : new Prisma.Decimal(0);
          const piFinancialTotalDec = piSubtotalDec.plus(piTaxDec).toDecimalPlaces(2);

          baseUnitCostDec =
            piFactor !== 1
              ? piUnitCostDec.dividedBy(new Prisma.Decimal(piFactor)).toDecimalPlaces(4)
              : piUnitCostDec.toDecimalPlaces(4);

          const samePresentation = Math.abs(conversionFactor - piFactor) <= 0.0005;
          unitCostDec = samePresentation
            ? piUnitCostDec.toDecimalPlaces(4)
            : baseUnitCostDec.times(new Prisma.Decimal(conversionFactor)).toDecimalPlaces(4);

          const isCompletingItem = Math.abs(nextRetBase - piPurchasedBase) <= 0.0005;
          if (isCompletingItem) {
            const prevSub =
              runningReturnedSubtotalByPurchaseItem.get(pi.id) || new Prisma.Decimal(0);
            subtotalDec = Prisma.Decimal.max(
              new Prisma.Decimal(0),
              piFinancialTotalDec.minus(prevSub),
            ).toDecimalPlaces(2);
          } else if (piTaxDec.gt(0) && piPurchasedBase > 0) {
            subtotalDec = piFinancialTotalDec
              .times(new Prisma.Decimal(baseQuantity))
              .dividedBy(new Prisma.Decimal(piPurchasedBase))
              .toDecimalPlaces(2);
          } else if (samePresentation) {
            subtotalDec = new Prisma.Decimal(validQty).times(piUnitCostDec).toDecimalPlaces(2);
          } else {
            subtotalDec = new Prisma.Decimal(baseQuantity)
              .times(baseUnitCostDec)
              .toDecimalPlaces(2);
          }

          runningReturnedBaseByPurchaseItem.set(pi.id, nextRetBase);
          runningReturnedSubtotalByPurchaseItem.set(
            pi.id,
            (runningReturnedSubtotalByPurchaseItem.get(pi.id) || new Prisma.Decimal(0)).plus(
              subtotalDec,
            ),
          );
        } else {
          if (line.unitCost !== undefined && line.unitCost !== null) {
            unitCostDec = new Prisma.Decimal(line.unitCost).toDecimalPlaces(4);
            baseUnitCostDec =
              conversionFactor !== 1
                ? unitCostDec.dividedBy(new Prisma.Decimal(conversionFactor)).toDecimalPlaces(4)
                : unitCostDec;
          } else {
            const fallbackBase =
              resolvedBatch?.cost != null
                ? new Prisma.Decimal(resolvedBatch.cost.toString())
                : product.cost != null
                  ? new Prisma.Decimal(product.cost.toString())
                  : new Prisma.Decimal(0);
            baseUnitCostDec = fallbackBase.toDecimalPlaces(4);
            unitCostDec = baseUnitCostDec
              .times(new Prisma.Decimal(conversionFactor))
              .toDecimalPlaces(4);
          }
          subtotalDec = new Prisma.Decimal(validQty).times(unitCostDec).toDecimalPlaces(2);
        }

        preparedLines.push({
          purchaseItem: pi,
          product,
          isTracked,
          batchId: resolvedBatch?.id ?? null,
          batchNumber: resolvedBatch?.batchNumber ?? pi?.lotNumber ?? null,
          presentationId,
          presentationName,
          conversionFactor,
          quantity: validQty,
          baseQuantity,
          unitCostDec,
          baseUnitCostDec,
          subtotalDec,
          reason: line.reason || null,
          notes: line.notes ? line.notes.trim() : null,
        });
      }

      // Bloquear lotes involucrados en orden determinístico y validar stock físico acumulado
      for (const bid of Array.from(batchIdsToLock).sort()) {
        await tx.$queryRaw`SELECT id FROM pos_product_batches WHERE id = ${bid} FOR UPDATE`;
      }
      const lockedBatches =
        batchIdsToLock.size > 0
          ? await tx.productBatch.findMany({
              where: { id: { in: Array.from(batchIdsToLock) } },
            })
          : [];
      const batchMap = new Map(lockedBatches.map((b) => [b.id, b]));

      const reqQtyByProduct = new Map<string, number>();
      const reqQtyByBatch = new Map<string, number>();
      for (const line of preparedLines) {
        if (!line.product.trackStock) continue;
        reqQtyByProduct.set(
          line.product.id,
          round3((reqQtyByProduct.get(line.product.id) || 0) + line.baseQuantity),
        );
        if (line.isTracked && line.batchId) {
          reqQtyByBatch.set(
            line.batchId,
            round3((reqQtyByBatch.get(line.batchId) || 0) + line.baseQuantity),
          );
        }
      }

      for (const [pid, reqQty] of reqQtyByProduct.entries()) {
        const prod = productMap.get(pid)!;
        if (isSecondaryReturnWh && lockedReturnWhStocks && returnWhRecord) {
          const whRow = lockedReturnWhStocks.get(`${returnWhRecord.id}:${pid}`);
          const avail = whRow ? whRow.quantity : 0;
          if (reqQty > avail + 0.0005) {
            throw new UnprocessableEntityException({
              statusCode: 422,
              error: 'Unprocessable Entity',
              code: 'RETURN_INSUFFICIENT_STOCK',
              message: `Existencia insuficiente en "${returnWhRecord.name}" para devolver "${prod.name}" (disponible en "${returnWhRecord.name}": ${avail}, solicitado: ${reqQty}).`,
            });
          }
        } else {
          const avail = round3(Number(prod.stock));
          if (reqQty > avail + 0.0005) {
            throw new UnprocessableEntityException({
              statusCode: 422,
              error: 'Unprocessable Entity',
              code: 'RETURN_INSUFFICIENT_STOCK',
              message: `Stock insuficiente para devolver "${prod.name}" (disponible: ${avail}, solicitado: ${reqQty}).`,
            });
          }
        }
      }

      for (const [bid, reqQty] of reqQtyByBatch.entries()) {
        const b = batchMap.get(bid)!;
        const prod = productMap.get(b.productId)!;
        const avail = round3(Number(b.quantity));
        if (reqQty > avail + 0.0005) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: 'RETURN_INSUFFICIENT_BATCH_STOCK',
            message: `Stock insuficiente en el lote "${b.batchNumber}" de "${prod.name}" (disponible en lote: ${avail}, solicitado: ${reqQty}).`,
          });
        }
      }

      // Calcular total monetario
      let totalAmountDec = new Prisma.Decimal(0);
      for (const line of preparedLines) {
        totalAmountDec = totalAmountDec.plus(line.subtotalDec);
      }
      totalAmountDec = totalAmountDec.toDecimalPlaces(2);

      // 452a (Decisión 2): Si se completa la devolución del 100 % de una compra con desglose financiero,
      // absorber cualquier residuo pequeño de redondeo respecto a purchase.total para que la deuda quede en 0.00.
      const purchaseHasFinancialBreakdown =
        purchase &&
        (purchase.costIncludesTax !== null ||
          purchase.taxAmount !== null ||
          purchase.discountAmount !== null);
      if (purchase && purchaseHasFinancialBreakdown && preparedLines.length > 0) {
        const allItemsFullyReturned = purchase.items.every((pi: any) => {
          const piPurchasedBase = round3(Number(pi.quantity) * Number(pi.conversionFactor ?? 1));
          const totalRetBase = runningReturnedBaseByPurchaseItem.get(pi.id) || 0;
          return totalRetBase >= piPurchasedBase - 0.0005;
        });

        if (allItemsFullyReturned) {
          const prevReturnsAgg = await tx.supplierReturn.aggregate({
            where: { purchaseId: purchase.id, businessId, status: 'ACTIVE' },
            _sum: { totalAmount: true },
          });
          const prevReturnsTotalDec = new Prisma.Decimal(
            (prevReturnsAgg._sum.totalAmount ?? 0).toString(),
          ).toDecimalPlaces(2);
          const purchaseTotalDec = new Prisma.Decimal(
            purchase.total.toString(),
          ).toDecimalPlaces(2);
          const expectedFinalDec = purchaseTotalDec
            .minus(prevReturnsTotalDec)
            .toDecimalPlaces(2);
          const residualDec = expectedFinalDec.minus(totalAmountDec).toDecimalPlaces(2);

          if (residualDec.abs().gt(0) && residualDec.abs().lte(2.0)) {
            const lastLine = preparedLines[preparedLines.length - 1];
            const adjustedLast = lastLine.subtotalDec.plus(residualDec).toDecimalPlaces(2);
            if (adjustedLast.gte(0)) {
              lastLine.subtotalDec = adjustedLast;
              totalAmountDec = expectedFinalDec;
            }
          }
        }
      }

      // Resolver impacto financiero según resolución elegida
      let appliedToPayableDec = new Prisma.Decimal(0);
      let payableAccountIdToSave: string | null = null;
      let supplierCreditAmountDec = new Prisma.Decimal(0);
      let supplierCreditRemainingDec = new Prisma.Decimal(0);
      let refundAmountDec = new Prisma.Decimal(0);
      let refundMethodToSave: PosPaymentMethod | null = null;
      let effectiveExcessResolution: string | null = null;
      let replacementStatus: string | null = null;
      let openShift: any = null;

      if (dto.resolution === 'DEBT_DISCOUNT') {
        if (
          !payableAccount ||
          (payableAccount.status !== PayableAccountStatus.PENDING &&
            payableAccount.status !== PayableAccountStatus.PARTIALLY_PAID) ||
          new Prisma.Decimal(payableAccount.balance.toString()).lte(0)
        ) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: 'PAYABLE_NOT_AVAILABLE_FOR_DISCOUNT',
            message:
              'Esta compra no tiene saldo pendiente en cuentas por pagar. Elegí saldo a favor, reposición pendiente o reembolso en dinero.',
          });
        }

        const currentBalanceDec = new Prisma.Decimal(payableAccount.balance.toString());
        appliedToPayableDec = Prisma.Decimal.min(totalAmountDec, currentBalanceDec).toDecimalPlaces(
          2,
        );
        payableAccountIdToSave = payableAccount.id;

        const excessDec = totalAmountDec.minus(appliedToPayableDec).toDecimalPlaces(2);
        if (excessDec.gt(0)) {
          effectiveExcessResolution = dto.excessResolution || 'SUPPLIER_CREDIT';
          if (effectiveExcessResolution === 'CASH_REFUND') {
            refundAmountDec = excessDec;
            refundMethodToSave = dto.refundMethod || PosPaymentMethod.EFECTIVO;
          } else {
            supplierCreditAmountDec = excessDec;
            supplierCreditRemainingDec = excessDec;
          }
        }
      } else if (dto.resolution === 'SUPPLIER_CREDIT') {
        supplierCreditAmountDec = totalAmountDec;
        supplierCreditRemainingDec = totalAmountDec;
      } else if (dto.resolution === 'PENDING_REPLACEMENT') {
        replacementStatus = 'PENDING';
      } else if (dto.resolution === 'CASH_REFUND') {
        refundAmountDec = totalAmountDec;
        refundMethodToSave = dto.refundMethod || PosPaymentMethod.EFECTIVO;
      }

      if (dto.addToCurrentShift && refundAmountDec.gt(0)) {
        if (refundMethodToSave !== PosPaymentMethod.EFECTIVO) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'CASH_REFUND_REQUIRES_CASH_METHOD',
            message:
              'El ingreso en el turno de caja solo aplica cuando el método de reembolso es EFECTIVO.',
          });
        }
        openShift = await this.resolveOpenCashShift(tx, businessId, userId, clientInfo);
      }

      // Reservar correlativo DPR-0001
      const returnNumber = await this.allocateReturnNumber(tx, businessId);

      // Crear CashMovement ENTRADA si corresponde
      let cashMovementId: string | null = null;
      if (openShift && refundAmountDec.gt(0)) {
        const cm = await tx.cashMovement.create({
          data: {
            businessId,
            cashRegisterId: openShift.id,
            userId,
            type: MovementType.ENTRADA,
            amount: refundAmountDec,
            concept: `Reembolso devolución a proveedor ${returnNumber} (${supplier.name})`,
            currency: 'NIO',
            exchangeRate: new Prisma.Decimal(1),
            amountBase: refundAmountDec,
          },
        });
        cashMovementId = cm.id;
      }

      // Crear cabecera de devolución
      const createdReturn = await tx.supplierReturn.create({
        data: {
          businessId,
          returnNumber,
          purchaseId: purchase?.id ?? null,
          supplierId: supplier.id,
          reason: dto.reason,
          notes: dto.notes ? dto.notes.trim() : null,
          resolution: dto.resolution,
          excessResolution: effectiveExcessResolution,
          totalAmount: totalAmountDec,
          appliedToPayableAmount: appliedToPayableDec,
          payableAccountId: payableAccountIdToSave,
          supplierCreditAmount: supplierCreditAmountDec,
          supplierCreditRemaining: supplierCreditRemainingDec,
          refundAmount: refundAmountDec,
          refundMethod: refundMethodToSave,
          cashMovementId,
          replacementStatus,
          status: 'ACTIVE',
          returnDate: parsedReturnDate ?? new Date(),
          createdById: userId,
        },
      });

      // Aplicar descuento a PayableAccount si corresponde
      if (payableAccount && appliedToPayableDec.gt(0)) {
        const nextOriginal = new Prisma.Decimal(payableAccount.originalAmount.toString())
          .minus(appliedToPayableDec)
          .toDecimalPlaces(2);
        const nextBalance = new Prisma.Decimal(payableAccount.balance.toString())
          .minus(appliedToPayableDec)
          .toDecimalPlaces(2);
        const nextReturned = new Prisma.Decimal((payableAccount.returnedAmount ?? 0).toString())
          .plus(appliedToPayableDec)
          .toDecimalPlaces(2);
        const nextStatus = nextBalance.lte(0)
          ? PayableAccountStatus.PAID
          : payableAccount.status;

        await tx.payableAccount.update({
          where: { id: payableAccount.id },
          data: {
            originalAmount: nextOriginal,
            balance: nextBalance,
            returnedAmount: nextReturned,
            status: nextStatus,
          },
        });
      }

      // Descontar stock/lotes, crear ítems de devolución y movimientos de kárdex
      const runningStockByProduct = new Map<string, number>(
        Array.from(productMap.values()).map((p) => [
          p.id,
          isSecondaryReturnWh && lockedReturnWhStocks && returnWhRecord
            ? (lockedReturnWhStocks.get(`${returnWhRecord.id}:${p.id}`)?.quantity ?? 0)
            : round3(Number(p.stock)),
        ]),
      );

      for (const line of preparedLines) {
        await tx.supplierReturnItem.create({
          data: {
            supplierReturnId: createdReturn.id,
            purchaseItemId: line.purchaseItem?.id ?? null,
            productId: line.product.id,
            batchId: line.batchId,
            batchNumber: line.batchNumber,
            presentationId: line.presentationId,
            presentationName: line.presentationName,
            conversionFactor: new Prisma.Decimal(line.conversionFactor),
            quantity: new Prisma.Decimal(line.quantity),
            baseQuantity: new Prisma.Decimal(line.baseQuantity),
            unitCost: line.unitCostDec,
            baseUnitCost: line.baseUnitCostDec,
            subtotal: line.subtotalDec,
            reason: line.reason,
            notes: line.notes,
          },
        });

        if (line.product.trackStock) {
          const stockBefore = runningStockByProduct.get(line.product.id) ?? 0;
          const stockAfter = round3(stockBefore - line.baseQuantity);
          runningStockByProduct.set(line.product.id, stockAfter);

          if (isSecondaryReturnWh && lockedReturnWhStocks && returnWhRecord) {
            const whRow = lockedReturnWhStocks.get(`${returnWhRecord.id}:${line.product.id}`)!;
            await tx.posWarehouseStock.update({
              where: { id: whRow.id },
              data: { quantity: { decrement: line.baseQuantity } },
            });
          } else if (line.isTracked && line.batchId) {
            await tx.productBatch.update({
              where: { id: line.batchId },
              data: { quantity: { decrement: line.baseQuantity } },
            });
            await this.batchesService.syncProductStock(tx, line.product.id);
          } else {
            await tx.product.update({
              where: { id: line.product.id },
              data: { stock: { decrement: line.baseQuantity } },
            });
          }

          await tx.stockMovement.create({
            data: {
              businessId,
              productId: line.product.id,
              userId,
              warehouseId: isSecondaryReturnWh ? returnWhRecord!.id : null,
              type: StockMovementType.DEVOLUCION_PROVEEDOR,
              quantity: -line.baseQuantity,
              stockBefore,
              stockAfter,
              cost: line.baseUnitCostDec,
              concept: line.presentationName
                ? `Devolución a proveedor ${returnNumber} (${line.quantity} × ${line.presentationName})${isSecondaryReturnWh ? ` [${returnWhRecord!.name}]` : ''}`
                : `Devolución a proveedor ${returnNumber}${isSecondaryReturnWh ? ` [${returnWhRecord!.name}]` : ''}`,
              reference: createdReturn.id,
              batchId: line.batchId,
            },
          });
        }
      }

      await this.auditService.record(
        {
          businessId,
          userId,
          userRole: UserRole.ENCARGADO,
          action: 'SUPPLIER_RETURN_CREATED',
          entityType: 'SupplierReturn',
          entityId: createdReturn.id,
          after: {
            returnNumber,
            purchaseId: createdReturn.purchaseId,
            supplierId: supplier.id,
            reason: createdReturn.reason,
            resolution: createdReturn.resolution,
            totalAmount: Number(totalAmountDec),
            appliedToPayableAmount: Number(appliedToPayableDec),
            supplierCreditAmount: Number(supplierCreditAmountDec),
            refundAmount: Number(refundAmountDec),
            cashMovementId,
            itemsCount: preparedLines.length,
          },
        },
        tx as any,
      );

      return this.loadFormattedReturn(tx, createdReturn.id, businessId);
    });

    this.logger.log(
      `[create] Devolución a proveedor creada: ${result.returnNumber} businessId=${businessId} total=${result.totalAmount}`,
    );
    return result;
  }

  async findAll(
    businessId: string,
    query: {
      from?: string;
      to?: string;
      supplierId?: string;
      purchaseId?: string;
      status?: string;
      resolution?: string;
      reason?: string;
      search?: string;
      page?: number;
      limit?: number;
    },
  ) {
    const where: Prisma.SupplierReturnWhereInput = { businessId };

    if (query.supplierId) where.supplierId = query.supplierId;
    if (query.purchaseId) where.purchaseId = query.purchaseId;
    if (query.status) where.status = query.status;
    if (query.resolution) where.resolution = query.resolution;
    if (query.reason) where.reason = query.reason;

    if (query.from || query.to) {
      const range = buildBusinessDateRange(query.from, query.to, DEFAULT_BUSINESS_TIMEZONE);
      where.returnDate = {};
      if (range.gte) where.returnDate.gte = range.gte;
      if (range.lte) where.returnDate.lte = range.lte;
    }

    if (query.search && query.search.trim()) {
      const term = query.search.trim();
      where.OR = [
        { returnNumber: { contains: term, mode: 'insensitive' } },
        { supplier: { name: { contains: term, mode: 'insensitive' } } },
        { purchase: { invoiceNumber: { contains: term, mode: 'insensitive' } } },
      ];
    }

    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 20));
    const skip = (page - 1) * limit;

    const [total, rows] = await Promise.all([
      this.prisma.supplierReturn.count({ where }),
      this.prisma.supplierReturn.findMany({
        where,
        skip,
        take: limit,
        orderBy: [{ returnDate: 'desc' }, { createdAt: 'desc' }],
        include: {
          supplier: { select: { id: true, name: true, phone: true, taxId: true } },
          purchase: { select: { id: true, invoiceNumber: true, purchaseDate: true, total: true } },
          createdBy: { select: { id: true, name: true, email: true } },
          voidedBy: { select: { id: true, name: true, email: true } },
          _count: { select: { items: true, replacements: true, creditApplications: true } },
        },
      }),
    ]);

    return {
      data: rows.map((r) => ({
        id: r.id,
        returnNumber: r.returnNumber,
        purchaseId: r.purchaseId,
        purchase: r.purchase
          ? {
              ...r.purchase,
              total: Number(r.purchase.total),
            }
          : null,
        supplierId: r.supplierId,
        supplier: r.supplier,
        reason: r.reason,
        notes: r.notes,
        resolution: r.resolution,
        excessResolution: r.excessResolution,
        totalAmount: Number(r.totalAmount),
        appliedToPayableAmount: Number(r.appliedToPayableAmount),
        payableAccountId: r.payableAccountId,
        supplierCreditAmount: Number(r.supplierCreditAmount),
        supplierCreditRemaining: Number(r.supplierCreditRemaining),
        refundAmount: Number(r.refundAmount),
        refundMethod: r.refundMethod,
        hasCashMovement: Boolean(r.cashMovementId),
        replacementStatus: r.replacementStatus,
        status: r.status,
        returnDate: r.returnDate,
        createdBy: r.createdBy,
        voidedAt: r.voidedAt,
        voidedBy: r.voidedBy,
        voidReason: r.voidReason,
        itemsCount: r._count.items,
        replacementsCount: r._count.replacements,
        creditApplicationsCount: r._count.creditApplications,
        createdAt: r.createdAt,
      })),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  async findOne(id: string, businessId: string) {
    return this.loadFormattedReturn(this.prisma, id, businessId);
  }

  async voidReturn(
    id: string,
    dto: VoidSupplierReturnDto,
    businessId: string,
    userId: string,
  ) {
    const cleanReason = (dto.reason || '').trim();
    if (!cleanReason) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'VOID_REASON_REQUIRED',
        message: 'El motivo de anulación es obligatorio.',
      });
    }

    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM pos_supplier_returns WHERE id = ${id} FOR UPDATE`;

      const sr = await tx.supplierReturn.findFirst({
        where: { id, businessId },
        include: {
          supplier: { select: { id: true, name: true } },
          purchase: {
            select: {
              id: true,
              warehouseId: true,
              warehouse: { select: { id: true, name: true, isMain: true, isActive: true } },
            },
          },
          items: { include: { product: true } },
          replacements: { where: { status: 'ACTIVE' }, select: { id: true } },
          creditApplications: { where: { status: 'ACTIVE' }, select: { id: true } },
          cashMovement: {
            include: { cashRegister: { select: { id: true, status: true } } },
          },
        },
      });

      if (!sr) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'SUPPLIER_RETURN_NOT_FOUND',
          message: 'Devolución a proveedor no encontrada.',
        });
      }

      if (sr.status === 'VOIDED') {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'SUPPLIER_RETURN_ALREADY_VOIDED',
          message: 'Esta devolución ya fue anulada previamente.',
        });
      }

      if (sr.replacements.length > 0) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'SUPPLIER_RETURN_HAS_ACTIVE_REPLACEMENTS',
          message:
            'No podés anular esta devolución porque ya tiene reposiciones recibidas activas. Anulá primero las reposiciones.',
        });
      }

      if (
        sr.creditApplications.length > 0 ||
        new Prisma.Decimal(sr.supplierCreditRemaining.toString()).lt(
          new Prisma.Decimal(sr.supplierCreditAmount.toString()),
        )
      ) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'SUPPLIER_RETURN_HAS_ACTIVE_CREDIT_APPLICATIONS',
          message:
            'No podés anular esta devolución porque su saldo a favor ya fue aplicado a una deuda. Anulá primero esas aplicaciones.',
        });
      }

      // Bloquear PayableAccount si hubo descuento de deuda
      const appliedDec = new Prisma.Decimal(sr.appliedToPayableAmount.toString());
      if (sr.payableAccountId && appliedDec.gt(0)) {
        await tx.$queryRaw`SELECT id FROM pos_payable_accounts WHERE id = ${sr.payableAccountId} FOR UPDATE`;
        const payable = await tx.payableAccount.findUnique({
          where: { id: sr.payableAccountId },
          include: {
            payments: { where: { isVoided: false }, select: { amount: true } },
          },
        });
        if (!payable) {
          throw new NotFoundException({
            statusCode: 404,
            error: 'Not Found',
            code: 'PAYABLE_NOT_FOUND',
            message: 'Cuenta por pagar asociada no encontrada.',
          });
        }
        if (payable.status === PayableAccountStatus.CANCELLED) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: 'PAYABLE_CANCELLED_CANNOT_VOID_RETURN',
            message:
              'No podés anular esta devolución porque la cuenta por pagar asociada está cancelada.',
          });
        }

        const nextOriginal = new Prisma.Decimal(payable.originalAmount.toString())
          .plus(appliedDec)
          .toDecimalPlaces(2);
        const nextBalance = new Prisma.Decimal(payable.balance.toString())
          .plus(appliedDec)
          .toDecimalPlaces(2);
        const nextReturned = Prisma.Decimal.max(
          new Prisma.Decimal(0),
          new Prisma.Decimal((payable.returnedAmount ?? 0).toString()).minus(appliedDec),
        ).toDecimalPlaces(2);

        let activePaidDec = new Prisma.Decimal(0);
        for (const p of payable.payments) {
          activePaidDec = activePaidDec.plus(new Prisma.Decimal(p.amount.toString()));
        }

        const nextStatus = nextBalance.lte(0)
          ? PayableAccountStatus.PAID
          : activePaidDec.gt(0)
            ? PayableAccountStatus.PARTIALLY_PAID
            : PayableAccountStatus.PENDING;

        await tx.payableAccount.update({
          where: { id: payable.id },
          data: {
            originalAmount: nextOriginal,
            balance: nextBalance,
            returnedAmount: nextReturned,
            status: nextStatus,
          },
        });
      }

      // Compensar CashMovement si el turno sigue abierto
      let finalVoidReason = cleanReason;
      if (sr.cashMovement) {
        const shift = sr.cashMovement.cashRegister;
        if (shift && shift.status === 'OPEN') {
          await tx.cashMovement.create({
            data: {
              businessId,
              cashRegisterId: shift.id,
              userId,
              type: MovementType.SALIDA,
              amount: sr.refundAmount,
              concept: `Reversión por anulación devolución a proveedor ${sr.returnNumber}: ${cleanReason}`,
              currency: 'NIO',
              exchangeRate: new Prisma.Decimal(1),
              amountBase: sr.refundAmount,
            },
          });
        } else {
          finalVoidReason +=
            ' (Turno de caja original cerrado; no se alteró arqueo histórico)';
        }
      }

      // Bloquear productos y lotes en orden determinístico y reintegrar inventario
      const productIds = Array.from(new Set(sr.items.map((i) => i.productId))).sort();
      for (const pid of productIds) {
        await tx.$queryRaw`SELECT id FROM pos_products WHERE id = ${pid} FOR UPDATE`;
      }
      const batchIds = Array.from(
        new Set(sr.items.map((i) => i.batchId).filter((b): b is string => Boolean(b))),
      ).sort();
      for (const bid of batchIds) {
        await tx.$queryRaw`SELECT id FROM pos_product_batches WHERE id = ${bid} FOR UPDATE`;
      }

      const business = await tx.business.findUnique({
        where: { id: businessId },
        select: { id: true, tracksBatches: true },
      });

      const voidReturnWh =
        sr.purchase?.warehouse && !sr.purchase.warehouse.isMain
          ? sr.purchase.warehouse
          : null;

      // 468c: No devolver existencia a una bodega desactivada al anular la devolución
      if (voidReturnWh && !voidReturnWh.isActive) {
        const hasTrackedReturnQty = sr.items.some(
          (item) => item.product?.trackStock && round3(Number(item.baseQuantity)) > 0,
        );
        if (hasTrackedReturnQty) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: 'WAREHOUSE_INACTIVE',
            message: `Activá primero la bodega ${voidReturnWh.name}.`,
          });
        }
      }
      const lockedVoidReturnWhStocks = voidReturnWh
        ? await this.warehousesService.ensureAndLockWarehouseStocksInTx(
            tx,
            businessId,
            [voidReturnWh.id],
            productIds,
          )
        : null;

      const freshProducts = await tx.product.findMany({
        where: { id: { in: productIds } },
      });
      const runningStockByProduct = new Map<string, number>(
        freshProducts.map((p) => [
          p.id,
          voidReturnWh && lockedVoidReturnWhStocks
            ? (lockedVoidReturnWhStocks.get(`${voidReturnWh.id}:${p.id}`)?.quantity ?? 0)
            : round3(Number(p.stock)),
        ]),
      );
      const freshProductMap = new Map(freshProducts.map((p) => [p.id, p]));

      for (const item of sr.items) {
        const prod = freshProductMap.get(item.productId)!;
        if (!prod.trackStock) continue;

        const baseQty = round3(Number(item.baseQuantity));
        const stockBefore = runningStockByProduct.get(prod.id) ?? 0;
        const stockAfter = round3(stockBefore + baseQty);
        runningStockByProduct.set(prod.id, stockAfter);

        const isTracked = this.batchesService.isTracked(business, prod);
        if (voidReturnWh && lockedVoidReturnWhStocks) {
          const whRow = lockedVoidReturnWhStocks.get(`${voidReturnWh.id}:${prod.id}`)!;
          await tx.posWarehouseStock.update({
            where: { id: whRow.id },
            data: { quantity: { increment: baseQty } },
          });
        } else if (isTracked && item.batchId) {
          const existingBatch = await tx.productBatch.findUnique({
            where: { id: item.batchId },
          });
          if (existingBatch) {
            await tx.productBatch.update({
              where: { id: existingBatch.id },
              data: { quantity: { increment: baseQty } },
            });
            await this.batchesService.syncProductStock(tx, prod.id);
          } else {
            await tx.product.update({
              where: { id: prod.id },
              data: { stock: { increment: baseQty } },
            });
          }
        } else {
          await tx.product.update({
            where: { id: prod.id },
            data: { stock: { increment: baseQty } },
          });
        }

        await tx.stockMovement.create({
          data: {
            businessId,
            productId: prod.id,
            userId,
            warehouseId: voidReturnWh ? voidReturnWh.id : null,
            type: StockMovementType.DEVOLUCION_PROVEEDOR,
            quantity: baseQty,
            stockBefore,
            stockAfter,
            cost: new Prisma.Decimal(item.baseUnitCost.toString()),
            concept: `Anulación devolución a proveedor ${sr.returnNumber}${voidReturnWh ? ` [${voidReturnWh.name}]` : ''}: ${cleanReason}`,
            reference: sr.id,
            batchId: item.batchId,
          },
        });
      }

      await tx.supplierReturn.update({
        where: { id: sr.id },
        data: {
          status: 'VOIDED',
          supplierCreditRemaining: new Prisma.Decimal(0),
          replacementStatus: sr.replacementStatus ? 'CANCELLED' : null,
          voidedAt: new Date(),
          voidedById: userId,
          voidReason: finalVoidReason.slice(0, 500),
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId,
          userRole: UserRole.ENCARGADO,
          action: 'SUPPLIER_RETURN_VOIDED',
          entityType: 'SupplierReturn',
          entityId: sr.id,
          reason: finalVoidReason,
          before: { status: sr.status },
          after: { status: 'VOIDED', restoredPayableAmount: Number(appliedDec) },
        },
        tx as any,
      );

      return this.loadFormattedReturn(tx, sr.id, businessId);
    });

    this.logger.log(
      `[voidReturn] Devolución a proveedor anulada: ${result.returnNumber} businessId=${businessId}`,
    );
    return result;
  }

  /**
   * 443a (#3a): Recibir reposición total o parcial de una devolución PENDING_REPLACEMENT.
   * Suma stock con lote y vencimiento nuevos, registra kárdex DEVOLUCION_PROVEEDOR y NO crea compra ni deuda.
   */
  async receiveReplacement(
    supplierReturnId: string,
    dto: ReceiveReplacementDto,
    businessId: string,
    userId: string,
  ) {
    const parsedReceivedAt = parseAndValidateDateInRange(dto.receivedAt, {
      fieldLabel: 'La fecha de recepción',
      preserveTime: true,
      code: 'INVALID_RECEIVED_DATE',
    });

    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM pos_supplier_returns WHERE id = ${supplierReturnId} FOR UPDATE`;

      const sr = await tx.supplierReturn.findFirst({
        where: { id: supplierReturnId, businessId },
        include: {
          items: { include: { product: true } },
          replacements: {
            where: { status: 'ACTIVE' },
            include: { items: true },
          },
        },
      });

      if (!sr) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'SUPPLIER_RETURN_NOT_FOUND',
          message: 'Devolución a proveedor no encontrada.',
        });
      }

      if (sr.status !== 'ACTIVE') {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'SUPPLIER_RETURN_NOT_ACTIVE',
          message: 'No podés recibir reposición en una devolución anulada.',
        });
      }

      if (sr.resolution !== 'PENDING_REPLACEMENT') {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'SUPPLIER_RETURN_NOT_PENDING_REPLACEMENT',
          message:
            'Esta devolución no tiene resolución de reposición pendiente.',
        });
      }

      const business = await tx.business.findUnique({
        where: { id: businessId },
        select: { id: true, tracksBatches: true },
      });

      const returnItemMap = new Map(sr.items.map((i) => [i.id, i]));
      const alreadyReceivedBaseByItem = new Map<string, number>();
      for (const rep of sr.replacements) {
        for (const ri of rep.items) {
          alreadyReceivedBaseByItem.set(
            ri.returnItemId,
            round3((alreadyReceivedBaseByItem.get(ri.returnItemId) || 0) + Number(ri.baseQuantity)),
          );
        }
      }

      // Bloquear productos involucrados en orden determinístico
      const productIdsToLock = new Set<string>();
      for (const line of dto.items) {
        const retItem = returnItemMap.get(line.returnItemId);
        if (!retItem) {
          throw new NotFoundException({
            statusCode: 404,
            error: 'Not Found',
            code: 'RETURN_ITEM_NOT_FOUND',
            message: `El ítem "${line.returnItemId}" no pertenece a esta devolución.`,
          });
        }
        productIdsToLock.add(retItem.productId);
      }
      for (const pid of Array.from(productIdsToLock).sort()) {
        await tx.$queryRaw`SELECT id FROM pos_products WHERE id = ${pid} FOR UPDATE`;
      }
      const freshProducts = await tx.product.findMany({
        where: { id: { in: Array.from(productIdsToLock) } },
      });
      const productMap = new Map(freshProducts.map((p) => [p.id, p]));
      const runningStockByProduct = new Map(
        freshProducts.map((p) => [p.id, round3(Number(p.stock))]),
      );

      const runningReceivedBaseByItem = new Map(alreadyReceivedBaseByItem);
      const assignedBatchesByProduct = new Map<string, Set<string>>();

      interface PreparedRepLine {
        retItem: any;
        product: any;
        isTracked: boolean;
        conversionFactor: number;
        quantity: number;
        baseQuantity: number;
        lotNumber: string | null;
        isAutoGeneratedLot: boolean;
        expiryDate: Date | null;
      }

      const preparedRepLines: PreparedRepLine[] = [];
      const effectiveReceivedAt = parsedReceivedAt ?? new Date();

      for (let idx = 0; idx < dto.items.length; idx++) {
        const line = dto.items[idx];
        const retItem = returnItemMap.get(line.returnItemId)!;
        const prod = productMap.get(retItem.productId)!;
        const isTracked = this.batchesService.isTracked(business, prod);

        const factor =
          line.conversionFactor != null ? round3(Number(line.conversionFactor)) : 1;
        const prodUnitCode = (prod.unit || 'UND').trim().toUpperCase();
        const unitRow =
          factor === 1
            ? await tx.posUnit.findUnique({
                where: { businessId_code: { businessId, code: prodUnitCode } },
                select: { allowsDecimals: true },
              })
            : null;
        const validQty = validateProductQuantity(
          factor > 1 ? retItem.presentationName || 'Empaque' : prodUnitCode,
          Number(line.quantity),
          prod.name,
          false,
          factor > 1 ? false : unitRow?.allowsDecimals,
        );
        const baseQuantity = round3(validQty * factor);

        const returnedTotalBase = round3(Number(retItem.baseQuantity));
        const prevRecBase = runningReceivedBaseByItem.get(retItem.id) || 0;
        const nextRecBase = round3(prevRecBase + baseQuantity);

        if (nextRecBase > returnedTotalBase + 0.0005) {
          const pending = Math.max(0, round3(returnedTotalBase - prevRecBase));
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: 'REPLACEMENT_QTY_EXCEEDS_RETURNED',
            message: `No podés recibir ${baseQuantity} unidades base de "${prod.name}": solo faltan ${pending} por reponer.`,
          });
        }
        runningReceivedBaseByItem.set(retItem.id, nextRecBase);

        const parsedExpiry = parseAndValidateExpiryDate(line.expiryDate, {
          itemIndex: idx + 1,
          productName: prod.name,
        });
        const rawLot = (line.lotNumber || line.batchNumber || '').trim();

        let finalLot: string | null = null;
        let isAutoGeneratedLot = false;
        if (isTracked) {
          if (!parsedExpiry) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'EXPIRY_DATE_REQUIRED',
              message: `El producto "${prod.name}" tiene control de lotes activado; la fecha de vencimiento del lote de reposición es obligatoria.`,
            });
          }
          let assignedSet = assignedBatchesByProduct.get(prod.id);
          if (!assignedSet) {
            assignedSet = new Set<string>();
            assignedBatchesByProduct.set(prod.id, assignedSet);
          }
          if (rawLot) {
            finalLot = rawLot;
            assignedSet.add(rawLot);
          } else {
            isAutoGeneratedLot = true;
            finalLot = await this.resolveAutoReplacementBatchNumber(
              tx,
              businessId,
              prod.id,
              effectiveReceivedAt,
              assignedSet,
            );
          }
        } else {
          finalLot = rawLot || null;
        }

        preparedRepLines.push({
          retItem,
          product: prod,
          isTracked,
          conversionFactor: factor,
          quantity: validQty,
          baseQuantity,
          lotNumber: finalLot,
          isAutoGeneratedLot,
          expiryDate: parsedExpiry,
        });
      }

      const replacement = await tx.supplierReturnReplacement.create({
        data: {
          businessId,
          supplierReturnId: sr.id,
          receivedAt: effectiveReceivedAt,
          notes: dto.notes ? dto.notes.trim() : null,
          status: 'ACTIVE',
          receivedById: userId,
        },
      });

      for (const line of preparedRepLines) {
        let receivedBatchId: string | null = null;
        let receivedBatchNumber: string | null = line.lotNumber;

        if (line.product.trackStock) {
          const stockBefore = runningStockByProduct.get(line.product.id) ?? 0;
          const stockAfter = round3(stockBefore + line.baseQuantity);
          runningStockByProduct.set(line.product.id, stockAfter);

          if (line.isTracked) {
            const batch = await this.batchesService.receive(tx, {
              businessId,
              productId: line.product.id,
              batchNumber: line.lotNumber!,
              expiryDate: line.expiryDate,
              qty: line.baseQuantity,
              cost: Number(line.retItem.baseUnitCost),
              purchaseItemId: null,
            });
            receivedBatchId = batch.id;
            receivedBatchNumber = batch.batchNumber;
          } else {
            await tx.product.update({
              where: { id: line.product.id },
              data: { stock: { increment: line.baseQuantity } },
            });
          }

          await tx.stockMovement.create({
            data: {
              businessId,
              productId: line.product.id,
              userId,
              type: StockMovementType.DEVOLUCION_PROVEEDOR,
              quantity: line.baseQuantity,
              stockBefore,
              stockAfter,
              cost: new Prisma.Decimal(line.retItem.baseUnitCost.toString()),
              concept: receivedBatchNumber
                ? `Reposición devolución a proveedor ${sr.returnNumber} (lote ${receivedBatchNumber})`
                : `Reposición devolución a proveedor ${sr.returnNumber}`,
              reference: sr.id,
              batchId: receivedBatchId,
            },
          });
        }

        await tx.supplierReturnReplacementItem.create({
          data: {
            replacementId: replacement.id,
            returnItemId: line.retItem.id,
            productId: line.product.id,
            batchId: receivedBatchId,
            batchNumber: receivedBatchNumber,
            expiryDate: line.expiryDate,
            conversionFactor: new Prisma.Decimal(line.conversionFactor),
            quantity: new Prisma.Decimal(line.quantity),
            baseQuantity: new Prisma.Decimal(line.baseQuantity),
          },
        });
      }

      // Recalcular replacementStatus
      let allCompleted = true;
      let anyReceived = false;
      for (const item of sr.items) {
        const rec = runningReceivedBaseByItem.get(item.id) || 0;
        const target = round3(Number(item.baseQuantity));
        if (rec > 0.0005) anyReceived = true;
        if (rec + 0.0005 < target) allCompleted = false;
      }
      const nextRepStatus = allCompleted ? 'RECEIVED' : anyReceived ? 'PARTIAL' : 'PENDING';

      await tx.supplierReturn.update({
        where: { id: sr.id },
        data: { replacementStatus: nextRepStatus },
      });

      await this.auditService.record(
        {
          businessId,
          userId,
          userRole: UserRole.ENCARGADO,
          action: 'SUPPLIER_RETURN_REPLACEMENT_RECEIVED',
          entityType: 'SupplierReturnReplacement',
          entityId: replacement.id,
          after: {
            supplierReturnId: sr.id,
            returnNumber: sr.returnNumber,
            replacementStatus: nextRepStatus,
            itemsCount: preparedRepLines.length,
          },
        },
        tx as any,
      );

      const formattedReturn = await this.loadFormattedReturn(tx, sr.id, businessId);
      return {
        replacementId: replacement.id,
        supplierReturn: formattedReturn,
      };
    });

    this.logger.log(
      `[receiveReplacement] Reposición recibida: replacementId=${result.replacementId} return=${result.supplierReturn.returnNumber}`,
    );
    return result;
  }

  async voidReplacement(
    supplierReturnId: string,
    replacementId: string,
    dto: VoidSupplierReturnChildDto,
    businessId: string,
    userId: string,
  ) {
    const cleanReason = (dto.reason || '').trim();
    if (!cleanReason) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'VOID_REASON_REQUIRED',
        message: 'El motivo de anulación es obligatorio.',
      });
    }

    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM pos_supplier_returns WHERE id = ${supplierReturnId} FOR UPDATE`;

      const sr = await tx.supplierReturn.findFirst({
        where: { id: supplierReturnId, businessId },
        include: {
          items: true,
        },
      });
      if (!sr) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'SUPPLIER_RETURN_NOT_FOUND',
          message: 'Devolución a proveedor no encontrada.',
        });
      }

      const replacement = await tx.supplierReturnReplacement.findFirst({
        where: { id: replacementId, supplierReturnId: sr.id, businessId },
        include: {
          items: { include: { product: true, returnItem: true } },
        },
      });
      if (!replacement) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'REPLACEMENT_NOT_FOUND',
          message: 'Recepción de reposición no encontrada en esta devolución.',
        });
      }
      if (replacement.status === 'VOIDED') {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'REPLACEMENT_ALREADY_VOIDED',
          message: 'Esta recepción de reposición ya fue anulada previamente.',
        });
      }

      const business = await tx.business.findUnique({
        where: { id: businessId },
        select: { id: true, tracksBatches: true },
      });

      // Bloquear productos y lotes en orden determinístico
      const productIds = Array.from(new Set(replacement.items.map((i) => i.productId))).sort();
      for (const pid of productIds) {
        await tx.$queryRaw`SELECT id FROM pos_products WHERE id = ${pid} FOR UPDATE`;
      }
      const batchIds = Array.from(
        new Set(replacement.items.map((i) => i.batchId).filter((b): b is string => Boolean(b))),
      ).sort();
      for (const bid of batchIds) {
        await tx.$queryRaw`SELECT id FROM pos_product_batches WHERE id = ${bid} FOR UPDATE`;
      }

      const freshProducts = await tx.product.findMany({ where: { id: { in: productIds } } });
      const productMap = new Map(freshProducts.map((p) => [p.id, p]));
      const freshBatches =
        batchIds.length > 0
          ? await tx.productBatch.findMany({ where: { id: { in: batchIds } } })
          : [];
      const batchMap = new Map(freshBatches.map((b) => [b.id, b]));

      // Validar stock/lote suficiente para revertir
      const revertByProduct = new Map<string, number>();
      const revertByBatch = new Map<string, number>();
      for (const ri of replacement.items) {
        const prod = productMap.get(ri.productId)!;
        if (!prod.trackStock) continue;
        const baseQty = round3(Number(ri.baseQuantity));
        revertByProduct.set(prod.id, round3((revertByProduct.get(prod.id) || 0) + baseQty));
        if (this.batchesService.isTracked(business, prod) && ri.batchId) {
          revertByBatch.set(ri.batchId, round3((revertByBatch.get(ri.batchId) || 0) + baseQty));
        }
      }

      for (const [pid, qty] of revertByProduct.entries()) {
        const prod = productMap.get(pid)!;
        const avail = round3(Number(prod.stock));
        if (qty > avail + 0.0005) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: 'REPLACEMENT_VOID_INSUFFICIENT_STOCK',
            message: `No podés anular la reposición: stock insuficiente de "${prod.name}" (disponible: ${avail}, a revertir: ${qty}).`,
          });
        }
      }
      for (const [bid, qty] of revertByBatch.entries()) {
        const batch = batchMap.get(bid);
        const avail = batch ? round3(Number(batch.quantity)) : 0;
        if (qty > avail + 0.0005) {
          const prod = productMap.get(batch?.productId || '') || { name: 'producto' };
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: 'REPLACEMENT_VOID_INSUFFICIENT_STOCK',
            message: `No podés anular la reposición: el lote "${batch?.batchNumber || bid}" de "${prod.name}" ya tuvo salidas (disponible: ${avail}, a revertir: ${qty}).`,
          });
        }
      }

      const runningStockByProduct = new Map(
        freshProducts.map((p) => [p.id, round3(Number(p.stock))]),
      );

      for (const ri of replacement.items) {
        const prod = productMap.get(ri.productId)!;
        if (!prod.trackStock) continue;

        const baseQty = round3(Number(ri.baseQuantity));
        const stockBefore = runningStockByProduct.get(prod.id) ?? 0;
        const stockAfter = round3(stockBefore - baseQty);
        runningStockByProduct.set(prod.id, stockAfter);

        if (this.batchesService.isTracked(business, prod) && ri.batchId) {
          await tx.productBatch.update({
            where: { id: ri.batchId },
            data: { quantity: { decrement: baseQty } },
          });
          await this.batchesService.syncProductStock(tx, prod.id);
        } else {
          await tx.product.update({
            where: { id: prod.id },
            data: { stock: { decrement: baseQty } },
          });
        }

        await tx.stockMovement.create({
          data: {
            businessId,
            productId: prod.id,
            userId,
            type: StockMovementType.DEVOLUCION_PROVEEDOR,
            quantity: -baseQty,
            stockBefore,
            stockAfter,
            cost: new Prisma.Decimal(ri.returnItem.baseUnitCost.toString()),
            concept: `Anulación reposición devolución a proveedor ${sr.returnNumber}: ${cleanReason}`,
            reference: sr.id,
            batchId: ri.batchId,
          },
        });
      }

      await tx.supplierReturnReplacement.update({
        where: { id: replacement.id },
        data: {
          status: 'VOIDED',
          voidedAt: new Date(),
          voidedById: userId,
          voidReason: cleanReason,
        },
      });

      // Recalcular replacementStatus tras anulación
      const remainingActiveReps = await tx.supplierReturnReplacement.findMany({
        where: { supplierReturnId: sr.id, status: 'ACTIVE' },
        include: { items: true },
      });
      const recByItem = new Map<string, number>();
      for (const r of remainingActiveReps) {
        for (const it of r.items) {
          recByItem.set(
            it.returnItemId,
            round3((recByItem.get(it.returnItemId) || 0) + Number(it.baseQuantity)),
          );
        }
      }
      let allCompleted = true;
      let anyReceived = false;
      for (const item of sr.items) {
        const rec = recByItem.get(item.id) || 0;
        const target = round3(Number(item.baseQuantity));
        if (rec > 0.0005) anyReceived = true;
        if (rec + 0.0005 < target) allCompleted = false;
      }
      const nextRepStatus = allCompleted ? 'RECEIVED' : anyReceived ? 'PARTIAL' : 'PENDING';

      await tx.supplierReturn.update({
        where: { id: sr.id },
        data: { replacementStatus: nextRepStatus },
      });

      await this.auditService.record(
        {
          businessId,
          userId,
          userRole: UserRole.ENCARGADO,
          action: 'SUPPLIER_RETURN_REPLACEMENT_VOIDED',
          entityType: 'SupplierReturnReplacement',
          entityId: replacement.id,
          reason: cleanReason,
          after: { supplierReturnId: sr.id, replacementStatus: nextRepStatus },
        },
        tx as any,
      );

      return this.loadFormattedReturn(tx, sr.id, businessId);
    });

    this.logger.log(
      `[voidReplacement] Reposición anulada: replacementId=${replacementId} return=${result.returnNumber}`,
    );
    return result;
  }

  /**
   * 443a (#3b): Aplicar saldo a favor de una devolución a una cuenta por pagar pendiente del MISMO proveedor.
   * No crea SupplierPayment ni CashMovement; reduce PayableAccount.originalAmount y balance, y suma returnedAmount
   * para que paidAmount = originalAmount - balance siga siendo exactamente los pagos en dinero y voidPayment no se rompa.
   */
  async applyCredit(
    supplierReturnId: string,
    dto: ApplySupplierCreditDto,
    businessId: string,
    userId: string,
  ) {
    const amountDec = new Prisma.Decimal(dto.amount).toDecimalPlaces(2);
    if (amountDec.lte(0)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_CREDIT_AMOUNT',
        message: 'El monto a aplicar debe ser mayor que cero.',
      });
    }

    const result = await this.prisma.$transaction(async (tx) => {
      // Orden consistente de bloqueos: pos_supplier_returns -> pos_payable_accounts
      await tx.$queryRaw`SELECT id FROM pos_supplier_returns WHERE id = ${supplierReturnId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM pos_payable_accounts WHERE id = ${dto.payableAccountId} FOR UPDATE`;

      const sr = await tx.supplierReturn.findFirst({
        where: { id: supplierReturnId, businessId },
      });
      if (!sr) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'SUPPLIER_RETURN_NOT_FOUND',
          message: 'Devolución a proveedor no encontrada.',
        });
      }

      if (sr.status !== 'ACTIVE') {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'SUPPLIER_RETURN_NOT_ACTIVE',
          message: 'No podés aplicar saldo a favor de una devolución anulada.',
        });
      }

      const creditRemDec = new Prisma.Decimal(sr.supplierCreditRemaining.toString());
      if (creditRemDec.lte(0)) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'NO_SUPPLIER_CREDIT_AVAILABLE',
          message: 'Esta devolución no tiene saldo a favor disponible.',
        });
      }

      if (amountDec.gt(creditRemDec)) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'CREDIT_AMOUNT_EXCEEDS_AVAILABLE',
          message: `El monto a aplicar (C$${amountDec.toFixed(2)}) supera el saldo a favor disponible (C$${creditRemDec.toFixed(2)}).`,
        });
      }

      const payable = await tx.payableAccount.findFirst({
        where: { id: dto.payableAccountId, businessId },
      });
      if (!payable) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'PAYABLE_NOT_FOUND',
          message: 'Cuenta por pagar no encontrada.',
        });
      }

      if (payable.supplierId !== sr.supplierId) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'CREDIT_SUPPLIER_MISMATCH',
          message:
            'El saldo a favor solo puede aplicarse a cuentas por pagar del mismo proveedor.',
        });
      }

      if (
        payable.status !== PayableAccountStatus.PENDING &&
        payable.status !== PayableAccountStatus.PARTIALLY_PAID
      ) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'PAYABLE_NOT_ACTIVE',
          message: `La cuenta por pagar destino no admite aplicaciones (estado: ${payable.status}).`,
        });
      }

      const payableBalanceDec = new Prisma.Decimal(payable.balance.toString());
      if (amountDec.gt(payableBalanceDec)) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'CREDIT_AMOUNT_EXCEEDS_PAYABLE_BALANCE',
          message: `El monto a aplicar (C$${amountDec.toFixed(2)}) supera el saldo pendiente de la deuda (C$${payableBalanceDec.toFixed(2)}).`,
        });
      }

      const application = await tx.supplierCreditApplication.create({
        data: {
          businessId,
          supplierReturnId: sr.id,
          payableAccountId: payable.id,
          supplierId: sr.supplierId,
          amount: amountDec,
          notes: dto.notes ? dto.notes.trim() : null,
          status: 'ACTIVE',
          appliedById: userId,
        },
      });

      const nextCreditRem = creditRemDec.minus(amountDec).toDecimalPlaces(2);
      await tx.supplierReturn.update({
        where: { id: sr.id },
        data: { supplierCreditRemaining: nextCreditRem },
      });

      const nextOriginal = new Prisma.Decimal(payable.originalAmount.toString())
        .minus(amountDec)
        .toDecimalPlaces(2);
      const nextBalance = payableBalanceDec.minus(amountDec).toDecimalPlaces(2);
      const nextReturned = new Prisma.Decimal((payable.returnedAmount ?? 0).toString())
        .plus(amountDec)
        .toDecimalPlaces(2);
      const nextStatus = nextBalance.lte(0) ? PayableAccountStatus.PAID : payable.status;

      const updatedPayable = await tx.payableAccount.update({
        where: { id: payable.id },
        data: {
          originalAmount: nextOriginal,
          balance: nextBalance,
          returnedAmount: nextReturned,
          status: nextStatus,
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId,
          userRole: UserRole.ENCARGADO,
          action: 'SUPPLIER_CREDIT_APPLIED',
          entityType: 'SupplierCreditApplication',
          entityId: application.id,
          after: {
            supplierReturnId: sr.id,
            returnNumber: sr.returnNumber,
            payableAccountId: payable.id,
            amount: Number(amountDec),
            remainingCredit: Number(nextCreditRem),
            newPayableBalance: Number(nextBalance),
            newPayableStatus: nextStatus,
          },
        },
        tx as any,
      );

      return {
        applicationId: application.id,
        amount: Number(amountDec),
        supplierReturnId: sr.id,
        supplierCreditRemaining: Number(nextCreditRem),
        payableAccount: {
          id: updatedPayable.id,
          originalAmount: Number(updatedPayable.originalAmount),
          returnedAmount: Number(updatedPayable.returnedAmount),
          grossOriginalAmount: round2(
            Number(updatedPayable.originalAmount) + Number(updatedPayable.returnedAmount),
          ),
          balance: Number(updatedPayable.balance),
          paidAmount: round2(
            Number(updatedPayable.originalAmount) - Number(updatedPayable.balance),
          ),
          status: updatedPayable.status,
        },
      };
    });

    this.logger.log(
      `[applyCredit] Saldo a favor aplicado: applicationId=${result.applicationId} monto=${result.amount}`,
    );
    return result;
  }

  async voidCreditApplication(
    supplierReturnId: string,
    applicationId: string,
    dto: VoidSupplierReturnChildDto,
    businessId: string,
    userId: string,
  ) {
    const cleanReason = (dto.reason || '').trim();
    if (!cleanReason) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'VOID_REASON_REQUIRED',
        message: 'El motivo de anulación es obligatorio.',
      });
    }

    const result = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM pos_supplier_returns WHERE id = ${supplierReturnId} FOR UPDATE`;

      const application = await tx.supplierCreditApplication.findFirst({
        where: { id: applicationId, supplierReturnId, businessId },
      });
      if (!application) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'CREDIT_APPLICATION_NOT_FOUND',
          message: 'Aplicación de saldo a favor no encontrada.',
        });
      }

      if (application.status === 'VOIDED') {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'CREDIT_APPLICATION_ALREADY_VOIDED',
          message: 'Esta aplicación de saldo a favor ya fue anulada previamente.',
        });
      }

      await tx.$queryRaw`SELECT id FROM pos_payable_accounts WHERE id = ${application.payableAccountId} FOR UPDATE`;

      const sr = await tx.supplierReturn.findUniqueOrThrow({ where: { id: supplierReturnId } });
      const payable = await tx.payableAccount.findUnique({
        where: { id: application.payableAccountId },
        include: {
          payments: { where: { isVoided: false }, select: { amount: true } },
        },
      });
      if (!payable) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'PAYABLE_NOT_FOUND',
          message: 'Cuenta por pagar asociada no encontrada.',
        });
      }
      if (payable.status === PayableAccountStatus.CANCELLED) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'PAYABLE_CANCELLED_CANNOT_VOID_CREDIT',
          message:
            'No podés anular esta aplicación porque la cuenta por pagar destino está cancelada.',
        });
      }

      const amountDec = new Prisma.Decimal(application.amount.toString());

      const nextCreditRem = new Prisma.Decimal(sr.supplierCreditRemaining.toString())
        .plus(amountDec)
        .toDecimalPlaces(2);
      await tx.supplierReturn.update({
        where: { id: sr.id },
        data: { supplierCreditRemaining: nextCreditRem },
      });

      const nextOriginal = new Prisma.Decimal(payable.originalAmount.toString())
        .plus(amountDec)
        .toDecimalPlaces(2);
      const nextBalance = new Prisma.Decimal(payable.balance.toString())
        .plus(amountDec)
        .toDecimalPlaces(2);
      const nextReturned = Prisma.Decimal.max(
        new Prisma.Decimal(0),
        new Prisma.Decimal((payable.returnedAmount ?? 0).toString()).minus(amountDec),
      ).toDecimalPlaces(2);

      let activePaidDec = new Prisma.Decimal(0);
      for (const p of payable.payments) {
        activePaidDec = activePaidDec.plus(new Prisma.Decimal(p.amount.toString()));
      }

      const nextStatus = nextBalance.lte(0)
        ? PayableAccountStatus.PAID
        : activePaidDec.gt(0)
          ? PayableAccountStatus.PARTIALLY_PAID
          : PayableAccountStatus.PENDING;

      const updatedPayable = await tx.payableAccount.update({
        where: { id: payable.id },
        data: {
          originalAmount: nextOriginal,
          balance: nextBalance,
          returnedAmount: nextReturned,
          status: nextStatus,
        },
      });

      await tx.supplierCreditApplication.update({
        where: { id: application.id },
        data: {
          status: 'VOIDED',
          voidedAt: new Date(),
          voidedById: userId,
          voidReason: cleanReason,
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId,
          userRole: UserRole.ENCARGADO,
          action: 'SUPPLIER_CREDIT_APPLICATION_VOIDED',
          entityType: 'SupplierCreditApplication',
          entityId: application.id,
          reason: cleanReason,
          after: {
            supplierReturnId: sr.id,
            payableAccountId: payable.id,
            restoredAmount: Number(amountDec),
            remainingCredit: Number(nextCreditRem),
            newPayableBalance: Number(nextBalance),
            newPayableStatus: nextStatus,
          },
        },
        tx as any,
      );

      return {
        applicationId: application.id,
        status: 'VOIDED',
        supplierReturnId: sr.id,
        supplierCreditRemaining: Number(nextCreditRem),
        payableAccount: {
          id: updatedPayable.id,
          originalAmount: Number(updatedPayable.originalAmount),
          returnedAmount: Number(updatedPayable.returnedAmount),
          grossOriginalAmount: round2(
            Number(updatedPayable.originalAmount) + Number(updatedPayable.returnedAmount),
          ),
          balance: Number(updatedPayable.balance),
          paidAmount: round2(
            Number(updatedPayable.originalAmount) - Number(updatedPayable.balance),
          ),
          status: updatedPayable.status,
        },
      };
    });

    this.logger.log(
      `[voidCreditApplication] Aplicación de saldo a favor anulada: applicationId=${applicationId}`,
    );
    return result;
  }

  private async loadFormattedReturn(
    db: PrismaService | Prisma.TransactionClient,
    id: string,
    businessId: string,
  ) {
    const sr = await db.supplierReturn.findFirst({
      where: { id, businessId },
      include: {
        supplier: { select: { id: true, name: true, phone: true, taxId: true } },
        purchase: {
          select: {
            id: true,
            invoiceNumber: true,
            purchaseDate: true,
            total: true,
            status: true,
          },
        },
        payableAccount: {
          select: {
            id: true,
            originalAmount: true,
            returnedAmount: true,
            balance: true,
            status: true,
            dueDate: true,
          },
        },
        cashMovement: {
          select: {
            id: true,
            cashRegisterId: true,
            type: true,
            amount: true,
            concept: true,
            createdAt: true,
          },
        },
        createdBy: { select: { id: true, name: true, email: true } },
        voidedBy: { select: { id: true, name: true, email: true } },
        items: {
          include: {
            product: { select: { id: true, name: true, sku: true, barcode: true, unit: true } },
            batch: { select: { id: true, batchNumber: true, expiryDate: true, quantity: true } },
            replacementItems: {
              where: { replacement: { status: 'ACTIVE' } },
              select: { baseQuantity: true },
            },
          },
          orderBy: { createdAt: 'asc' },
        },
        replacements: {
          include: {
            receivedBy: { select: { id: true, name: true, email: true } },
            voidedBy: { select: { id: true, name: true, email: true } },
            items: {
              include: {
                product: { select: { id: true, name: true, unit: true } },
                batch: { select: { id: true, batchNumber: true, expiryDate: true } },
              },
              orderBy: { createdAt: 'asc' },
            },
          },
          orderBy: { receivedAt: 'desc' },
        },
        creditApplications: {
          include: {
            payableAccount: {
              select: {
                id: true,
                purchaseId: true,
                balance: true,
                status: true,
                purchase: { select: { id: true, invoiceNumber: true } },
              },
            },
            appliedBy: { select: { id: true, name: true, email: true } },
            voidedBy: { select: { id: true, name: true, email: true } },
          },
          orderBy: { appliedAt: 'desc' },
        },
      },
    });

    if (!sr) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'SUPPLIER_RETURN_NOT_FOUND',
        message: 'Devolución a proveedor no encontrada.',
      });
    }

    return {
      id: sr.id,
      returnNumber: sr.returnNumber,
      purchaseId: sr.purchaseId,
      purchase: sr.purchase
        ? {
            ...sr.purchase,
            total: Number(sr.purchase.total),
          }
        : null,
      supplierId: sr.supplierId,
      supplier: sr.supplier,
      reason: sr.reason,
      notes: sr.notes,
      resolution: sr.resolution,
      excessResolution: sr.excessResolution,
      totalAmount: Number(sr.totalAmount),
      appliedToPayableAmount: Number(sr.appliedToPayableAmount),
      payableAccountId: sr.payableAccountId,
      payableAccount: sr.payableAccount
        ? {
            id: sr.payableAccount.id,
            originalAmount: Number(sr.payableAccount.originalAmount),
            returnedAmount: Number(sr.payableAccount.returnedAmount ?? 0),
            grossOriginalAmount: round2(
              Number(sr.payableAccount.originalAmount) +
                Number(sr.payableAccount.returnedAmount ?? 0),
            ),
            balance: Number(sr.payableAccount.balance),
            paidAmount: round2(
              Number(sr.payableAccount.originalAmount) - Number(sr.payableAccount.balance),
            ),
            status: sr.payableAccount.status,
            dueDate: sr.payableAccount.dueDate,
          }
        : null,
      supplierCreditAmount: Number(sr.supplierCreditAmount),
      supplierCreditRemaining: Number(sr.supplierCreditRemaining),
      refundAmount: Number(sr.refundAmount),
      refundMethod: sr.refundMethod,
      cashMovementId: sr.cashMovementId,
      cashMovement: sr.cashMovement
        ? {
            ...sr.cashMovement,
            amount: Number(sr.cashMovement.amount),
          }
        : null,
      replacementStatus: sr.replacementStatus,
      status: sr.status,
      returnDate: sr.returnDate,
      createdBy: sr.createdBy,
      voidedAt: sr.voidedAt,
      voidedBy: sr.voidedBy,
      voidReason: sr.voidReason,
      createdAt: sr.createdAt,
      updatedAt: sr.updatedAt,
      items: sr.items.map((it) => {
        const baseQty = Number(it.baseQuantity);
        const replacedBaseQty = round3(
          it.replacementItems.reduce((acc, r) => acc + Number(r.baseQuantity), 0),
        );
        return {
          id: it.id,
          purchaseItemId: it.purchaseItemId,
          productId: it.productId,
          product: it.product,
          batchId: it.batchId,
          batchNumber: it.batchNumber,
          batch: it.batch
            ? {
                ...it.batch,
                quantity: Number(it.batch.quantity),
              }
            : null,
          presentationId: it.presentationId,
          presentationName: it.presentationName,
          conversionFactor: Number(it.conversionFactor),
          quantity: Number(it.quantity),
          baseQuantity: baseQty,
          replacedBaseQuantity: replacedBaseQty,
          pendingReplacementBaseQuantity: Math.max(0, round3(baseQty - replacedBaseQty)),
          unitCost: Number(new Prisma.Decimal(it.unitCost.toString()).toDecimalPlaces(4)),
          baseUnitCost: Number(new Prisma.Decimal(it.baseUnitCost.toString()).toDecimalPlaces(4)),
          subtotal: Number(it.subtotal),
          reason: it.reason,
          notes: it.notes,
        };
      }),
      replacements: sr.replacements.map((rep) => ({
        id: rep.id,
        receivedAt: rep.receivedAt,
        notes: rep.notes,
        status: rep.status,
        receivedBy: rep.receivedBy,
        voidedAt: rep.voidedAt,
        voidedBy: rep.voidedBy,
        voidReason: rep.voidReason,
        items: rep.items.map((ri) => ({
          id: ri.id,
          returnItemId: ri.returnItemId,
          productId: ri.productId,
          product: ri.product,
          batchId: ri.batchId,
          batchNumber: ri.batchNumber,
          expiryDate: ri.expiryDate,
          conversionFactor: Number(ri.conversionFactor),
          quantity: Number(ri.quantity),
          baseQuantity: Number(ri.baseQuantity),
        })),
      })),
      creditApplications: sr.creditApplications.map((app) => ({
        id: app.id,
        payableAccountId: app.payableAccountId,
        invoiceNumber: app.payableAccount?.purchase?.invoiceNumber ?? null,
        amount: Number(app.amount),
        notes: app.notes,
        status: app.status,
        appliedAt: app.appliedAt,
        appliedBy: app.appliedBy,
        voidedAt: app.voidedAt,
        voidedBy: app.voidedBy,
        voidReason: app.voidReason,
      })),
    };
  }
}
