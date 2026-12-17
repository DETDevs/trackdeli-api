import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  UnprocessableEntityException,
  ForbiddenException,
  Logger,
} from '@nestjs/common';
import {
  Prisma,
  PurchaseStatus,
  StockMovementType,
  UserRole,
  BusinessProductType,
  PayableAccountStatus,
  PosPaymentMethod,
  MovementType,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { PoliciesService } from '../policies/policies.service';
import { AuditService } from '../audit/audit.service';
import { BusinessProductsService } from '../../business-products/business-products.service';
import { CreatePurchaseDto } from './dto/create-purchase.dto';
import { VoidPurchaseDto } from './dto/void-purchase.dto';
import { ApplyPurchasePriceUpdatesDto } from './dto/apply-price-updates.dto';
import { CorrectPurchaseDto } from './dto/correct-purchase.dto';
import { PreviewPriceSuggestionsDto } from './dto/preview-price-suggestions.dto';
import { normalizePurchaseInvoiceNumber } from './purchase-invoice.util';
import { normalizeSupplierCode } from './ai/invoice-matcher.util';
import { buildBusinessDateRange } from '../../../common/utils/date.util';
import {
  parseAndValidateDateInRange,
  parseAndValidateExpiryDate,
} from '../../../common/utils/expiry-date.util';
import { validateProductQuantity, round3 } from '../products/product-unit.util';

export interface PurchasePriceSuggestionItem {
  productId: string;
  name: string;
  sku: string | null;
  previousCost: number;
  newCost: number;
  costChangePercent: number | null;
  currentPrice: number;
  suggestedPrice: number;
  previousSupplierName: string | null;
  comparisonLabel: string;
}

export interface PurchasePriceSuggestions {
  sameSupplier: PurchasePriceSuggestionItem[];
  otherSupplier: PurchasePriceSuggestionItem[];
  general: PurchasePriceSuggestionItem[];
}

/**
 * 386b — Fórmula estándar del API para precio sugerido por margen configurado
 * (idéntica a la usada en create() y applyPriceUpdates()).
 */
export function calculatePriceFromMarkup(cost: number, markupPct: number): number {
  return Math.round(cost * (1 + markupPct / 100) * 100) / 100;
}

export interface PriceSuggestionCandidate {
  productId: string;
  name: string;
  sku: string | null;
  newCost: number;
  currentPrice: number;
  effectiveMarkup: number;
}

/**
 * 386e — Lógica pura compartida por buildPurchasePriceSuggestions (#386b)
 * y previewPriceSuggestions (#386e): agrupa, compara contra el mismo proveedor
 * o el costo previo y calcula el precio sugerido y las etiquetas.
 */
export function computePurchasePriceSuggestions(params: {
  candidates: Iterable<PriceSuggestionCandidate>;
  oldCostByProduct: Map<string, number | null>;
  sameSupplierCostByProduct: Map<string, number>;
  lastAnySupplierByProduct: Map<string, string | null>;
  supplierName: string | null;
  currencySymbol: string;
}): PurchasePriceSuggestions {
  const {
    candidates,
    oldCostByProduct,
    sameSupplierCostByProduct,
    lastAnySupplierByProduct,
    supplierName,
    currencySymbol,
  } = params;

  const hasSupplier = Boolean(supplierName);
  const sameSupplier: PurchasePriceSuggestionItem[] = [];
  const otherSupplier: PurchasePriceSuggestionItem[] = [];
  const general: PurchasePriceSuggestionItem[] = [];

  for (const cand of candidates) {
    const suggestedPrice = calculatePriceFromMarkup(
      cand.newCost,
      cand.effectiveMarkup,
    );

    if (hasSupplier) {
      if (sameSupplierCostByProduct.has(cand.productId)) {
        const previousCost = sameSupplierCostByProduct.get(cand.productId)!;
        if (Math.abs(cand.newCost - previousCost) < 0.005) {
          continue;
        }
        const costChangePercent =
          previousCost > 0
            ? Math.round(((cand.newCost - previousCost) / previousCost) * 1000) / 10
            : null;

        sameSupplier.push({
          productId: cand.productId,
          name: cand.name,
          sku: cand.sku,
          previousCost,
          newCost: cand.newCost,
          costChangePercent,
          currentPrice: cand.currentPrice,
          suggestedPrice,
          previousSupplierName: supplierName,
          comparisonLabel: `Antes con ${supplierName}: ${currencySymbol}${previousCost.toFixed(2)}`,
        });
      } else {
        const previousCost = oldCostByProduct.get(cand.productId) ?? null;
        if (previousCost == null || Math.abs(cand.newCost - previousCost) < 0.005) {
          continue;
        }
        const costChangePercent =
          previousCost > 0
            ? Math.round(((cand.newCost - previousCost) / previousCost) * 1000) / 10
            : null;
        const prevSupplierName = lastAnySupplierByProduct.get(cand.productId) ?? null;
        const comparisonLabel = prevSupplierName
          ? `Costo anterior de otro proveedor: ${prevSupplierName}`
          : 'Costo anterior del catálogo';

        otherSupplier.push({
          productId: cand.productId,
          name: cand.name,
          sku: cand.sku,
          previousCost,
          newCost: cand.newCost,
          costChangePercent,
          currentPrice: cand.currentPrice,
          suggestedPrice,
          previousSupplierName: prevSupplierName,
          comparisonLabel,
        });
      }
    } else {
      const previousCost = oldCostByProduct.get(cand.productId) ?? null;
      if (previousCost == null || Math.abs(cand.newCost - previousCost) < 0.005) {
        continue;
      }
      const costChangePercent =
        previousCost > 0
          ? Math.round(((cand.newCost - previousCost) / previousCost) * 1000) / 10
          : null;
      const prevSupplierName = lastAnySupplierByProduct.get(cand.productId) ?? null;

      general.push({
        productId: cand.productId,
        name: cand.name,
        sku: cand.sku,
        previousCost,
        newCost: cand.newCost,
        costChangePercent,
        currentPrice: cand.currentPrice,
        suggestedPrice,
        previousSupplierName: prevSupplierName,
        comparisonLabel: `Costo anterior: ${currencySymbol}${previousCost.toFixed(2)}`,
      });
    }
  }

  return { sameSupplier, otherSupplier, general };
}
import { assertNotVariantParent } from '../products/variant.utils';

import { BatchesService } from '../batches/batches.service';
import { recalculateDependentParentsForComponents } from '../../../common/utils/service-combo.util';

@Injectable()
export class PurchasesService {
  private readonly logger = new Logger(PurchasesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly policiesService: PoliciesService,
    private readonly auditService: AuditService,
    private readonly businessProductsService: BusinessProductsService,
    private readonly batchesService: BatchesService,
  ) {}

  async create(dto: CreatePurchaseDto, businessId: string, userId: string) {
    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'PURCHASE_ITEMS_REQUIRED',
        message: {
          code: 'PURCHASE_ITEMS_REQUIRED',
          message: 'La compra debe contener al menos un ítem.',
        },
      });
    }

    const parsedPurchaseDate = parseAndValidateDateInRange(dto.purchaseDate, {
      fieldLabel: 'La fecha de compra',
      preserveTime: true,
      code: 'INVALID_PURCHASE_DATE',
    });

    const parsedDueDate = parseAndValidateDateInRange(dto.dueDate, {
      fieldLabel: 'La fecha de vencimiento',
      preserveTime: true,
      code: 'INVALID_DUE_DATE',
    });

    const isCredit = dto.paymentCondition === 'CREDITO';
    if (isCredit) {
      if (!dto.supplierId) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'SUPPLIER_REQUIRED_FOR_CREDIT',
          message: 'Debe especificar un proveedor para registrar una compra a crédito.',
        });
      }
      if (!parsedDueDate) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'DUE_DATE_REQUIRED_FOR_CREDIT',
          message: 'La fecha de vencimiento es obligatoria para compras a crédito.',
        });
      }

      const hasFinanzas = await this.businessProductsService.isActive(
        businessId,
        BusinessProductType.CARTERA_COBRO,
      );
      if (!hasFinanzas) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'FINANZAS_MODULE_REQUIRED',
          message: 'Este negocio no tiene el módulo de Finanzas contratado para realizar compras a crédito.',
        });
      }
    }

    if (dto.supplierId) {
      const supplier = await this.prisma.supplier.findFirst({
        where: { id: dto.supplierId, businessId },
      });
      if (!supplier) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'SUPPLIER_NOT_FOUND',
          message: {
            code: 'SUPPLIER_NOT_FOUND',
            message: 'Proveedor no encontrado en este negocio.',
          },
        });
      }
    }

    const trimmedInvoice = dto.invoiceNumber ? dto.invoiceNumber.trim() : null;
    const duplicateInvoiceWarning = await this.findDuplicateInvoice(
      this.prisma,
      businessId,
      dto.supplierId || null,
      trimmedInvoice,
    );
    if (duplicateInvoiceWarning && !dto.force) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'DUPLICATE_PURCHASE_INVOICE',
        message: {
          code: 'DUPLICATE_PURCHASE_INVOICE',
          message: `Ya existe una compra registrada con la factura "${duplicateInvoiceWarning.invoiceNumber}" para este proveedor. Envíe "force: true" para registrarla de todos modos.`,
          existingPurchaseId: duplicateInvoiceWarning.purchaseId,
          duplicateInvoiceWarning,
        },
        duplicateInvoiceWarning,
      });
    }

    let calculatedTotalDec = new Prisma.Decimal(0);
    for (const item of dto.items) {
      const itemSubtotal = new Prisma.Decimal(item.quantity).times(new Prisma.Decimal(item.unitCost));
      calculatedTotalDec = calculatedTotalDec.plus(itemSubtotal);
    }

    let downPaymentDec = new Prisma.Decimal(0);
    const downPaymentMethod = dto.downPaymentMethod || PosPaymentMethod.EFECTIVO;
    const deductFromShift = Boolean(dto.deductFromCurrentShift);

    if (isCredit && dto.downPayment !== undefined && dto.downPayment !== null) {
      downPaymentDec = new Prisma.Decimal(dto.downPayment);
      if (downPaymentDec.isNaN() || downPaymentDec.lte(0)) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_DOWN_PAYMENT',
          message: 'El anticipo debe ser mayor a 0.',
        });
      }
      if (downPaymentDec.gte(calculatedTotalDec)) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_DOWN_PAYMENT',
          message: 'El anticipo debe ser menor al total de la compra. Si abona el total completo, use condición CONTADO.',
        });
      }
    }

    const result = await this.prisma.$transaction(async (tx) => {
      let openShift: any = null;
      if (isCredit && deductFromShift && downPaymentDec.gt(0) && downPaymentMethod === PosPaymentMethod.EFECTIVO) {
        openShift = await tx.cashRegister.findFirst({
          where: { businessId, cashierId: userId, status: 'OPEN' },
        });
        if (!openShift) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'NO_OPEN_CASH_SHIFT',
            message: 'No hay un turno de caja abierto para registrar la salida de efectivo del anticipo.',
          });
        }
      }

      const purchase = await tx.purchase.create({
        data: {
          businessId,
          supplierId: dto.supplierId || null,
          invoiceNumber: trimmedInvoice,
          purchaseDate: parsedPurchaseDate ?? new Date(),
          notes: dto.notes ? dto.notes.trim() : null,
          status: PurchaseStatus.RECEIVED,
          total: calculatedTotalDec,
          createdById: userId,
        },
      });

      const business = await tx.business.findUnique({
        where: { id: businessId },
        select: { id: true, tracksBatches: true, autoUpdatePriceOnPurchase: true, defaultMarkupPct: true },
      });

      const assignedBatchesByProduct = new Map<string, Set<string>>();

      for (let itemIdx = 0; itemIdx < dto.items.length; itemIdx++) {
        const item = dto.items[itemIdx];
        // Lock product row to prevent race conditions
        await tx.$queryRaw`SELECT id FROM pos_products WHERE id = ${item.productId} FOR UPDATE`;
        const product = await tx.product.findFirst({
          where: { id: item.productId, businessId },
        });

        if (!product) {
          throw new NotFoundException({
            statusCode: 404,
            error: 'Not Found',
            code: 'PRODUCT_NOT_FOUND',
            message: {
              code: 'PRODUCT_NOT_FOUND',
              message: `Producto con ID "${item.productId}" no encontrado.`,
            },
          });
        }
        assertNotVariantParent(product);

        const isTracked = this.batchesService.isTracked(business, product);

        let productAssigned = assignedBatchesByProduct.get(product.id);
        if (!productAssigned) {
          productAssigned = new Set<string>();
          assignedBatchesByProduct.set(product.id, productAssigned);
        }

        let finalLotNumber: string | null = null;
        let isAutoGenerated = false;

        const parsedExpiryDate = parseAndValidateExpiryDate(item.expiryDate, {
          itemIndex: itemIdx + 1,
          productName: product.name,
        });

        const rawLot = (item.lotNumber || (item as any).batchNumber || '').trim();

        if (isTracked) {
          if (!parsedExpiryDate) {
            throw new BadRequestException(
              `El producto "${product.name}" tiene control de lotes activado; la fecha de vencimiento es obligatoria.`,
            );
          }

          if (rawLot) {
            finalLotNumber = rawLot;
            productAssigned.add(rawLot);
          } else {
            isAutoGenerated = true;
            const basePrefix = this.generateBatchBasePrefix(dto.purchaseDate || purchase.purchaseDate);
            finalLotNumber = await this.resolveAutoBatchNumber(
              tx,
              businessId,
              product.id,
              basePrefix,
              productAssigned,
            );
          }
        } else {
          finalLotNumber = rawLot || null;
        }

        let presentationId: string | null = null;
        let presentationName: string | null = null;
        let conversionFactor = 1;
        let validQty: number;

        if (item.presentationId) {
          const presentation = await tx.productPresentation.findFirst({
            where: {
              id: item.presentationId,
              businessId,
              productId: product.id,
            },
          });
          if (!presentation) {
            throw new NotFoundException({
              statusCode: 404,
              error: 'Not Found',
              code: 'PRESENTATION_NOT_FOUND',
              message: `La presentación seleccionada no existe para "${product.name}".`,
            });
          }
          if (!presentation.isActive) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'PRESENTATION_INACTIVE',
              message: `La presentación "${presentation.name}" de "${product.name}" está desactivada.`,
            });
          }

          validQty = validateProductQuantity(
            presentation.name,
            item.quantity,
            product.name,
            false,
            false,
          );
          conversionFactor = Number(presentation.factor);
          presentationId = presentation.id;
          presentationName = presentation.name;
        } else {
          const prodUnitCode = (product.unit || 'UND').trim().toUpperCase();
          const unitRow = await tx.posUnit.findUnique({
            where: { businessId_code: { businessId, code: prodUnitCode } },
            select: { allowsDecimals: true },
          });
          validQty = validateProductQuantity(
            prodUnitCode,
            item.quantity,
            product.name,
            false,
            unitRow?.allowsDecimals,
          );
        }

        const baseQty = round3(validQty * conversionFactor);
        const factorDec = new Prisma.Decimal(conversionFactor);
        const unitCostDec = new Prisma.Decimal(item.unitCost);
        const baseUnitCostDec =
          conversionFactor !== 1
            ? unitCostDec.dividedBy(factorDec).toDecimalPlaces(4)
            : unitCostDec;
        const itemSubtotal = new Prisma.Decimal(validQty).times(unitCostDec);

        const createdPurchaseItem = await tx.purchaseItem.create({
          data: {
            purchaseId: purchase.id,
            productId: product.id,
            quantity: validQty,
            unitCost: unitCostDec,
            subtotal: itemSubtotal,
            lotNumber: finalLotNumber,
            expiryDate: parsedExpiryDate,
            presentationId,
            presentationName,
            conversionFactor: factorDec,
          },
        });

        const stockBefore = Number(product.stock);
        const stockAfter = round3(stockBefore + baseQty);
        const oldCostDec = product.cost != null ? new Prisma.Decimal(product.cost.toString()) : null;
        const newCostNum = Number(baseUnitCostDec);

        let createdBatchId: string | null = null;
        if (product.trackStock) {
          if (isTracked) {
            let batch;
            let currentLot = finalLotNumber!;
            let autoSuffix = 1;
            while (true) {
              try {
                batch = await this.batchesService.receive(tx, {
                  businessId,
                  productId: product.id,
                  batchNumber: currentLot,
                  expiryDate: parsedExpiryDate,
                  qty: baseQty,
                  cost: newCostNum,
                  purchaseItemId: createdPurchaseItem.id,
                });
                break;
              } catch (err: any) {
                if (isAutoGenerated && err?.code === 'P2002' && autoSuffix < 100) {
                  autoSuffix++;
                  const basePrefix = this.generateBatchBasePrefix(dto.purchaseDate || purchase.purchaseDate);
                  currentLot = `${basePrefix}-${autoSuffix}`;
                  productAssigned.add(currentLot);
                  await tx.purchaseItem.update({
                    where: { id: createdPurchaseItem.id },
                    data: { lotNumber: currentLot },
                  });
                  continue;
                }
                throw err;
              }
            }
            const effectiveMarkup = product.markupPct != null ? product.markupPct : business?.defaultMarkupPct;
            const shouldUpdatePrice = Boolean(item.updatePrice) || (Boolean(business?.autoUpdatePriceOnPurchase) && effectiveMarkup != null);

            let newCalculatedPrice: number | null = null;
            if (shouldUpdatePrice) {
              if (item.newPrice != null && Number(item.newPrice) >= 0) {
                newCalculatedPrice = Number(item.newPrice);
              } else if (effectiveMarkup != null) {
                newCalculatedPrice = Math.round(newCostNum * (1 + effectiveMarkup / 100) * 100) / 100;
              }
            }

            createdBatchId = batch.id;
            await tx.product.update({
              where: { id: product.id },
              data: {
                cost: newCostNum,
                ...(newCalculatedPrice != null && { price: newCalculatedPrice }),
              },
            });

            if (newCalculatedPrice != null && newCalculatedPrice !== product.price) {
              await this.auditService.record(
                {
                  businessId,
                  userId,
                  userRole: 'ENCARGADO',
                  action: 'PRODUCT_PRICE_UPDATED',
                  entityType: 'Product',
                  entityId: product.id,
                  before: { price: product.price, cost: oldCostDec != null ? Number(oldCostDec) : null },
                  after: { price: newCalculatedPrice, cost: newCostNum, markupPct: effectiveMarkup },
                  reason: `Actualización de precio por compra factura ${trimmedInvoice || 'S/N'}`,
                },
                tx,
              );
            }
          } else {
            const effectiveMarkup = product.markupPct != null ? product.markupPct : business?.defaultMarkupPct;
            const shouldUpdatePrice = Boolean(item.updatePrice) || (Boolean(business?.autoUpdatePriceOnPurchase) && effectiveMarkup != null);

            let newCalculatedPrice: number | null = null;
            if (shouldUpdatePrice) {
              if (item.newPrice != null && Number(item.newPrice) >= 0) {
                newCalculatedPrice = Number(item.newPrice);
              } else if (effectiveMarkup != null) {
                newCalculatedPrice = Math.round(newCostNum * (1 + effectiveMarkup / 100) * 100) / 100;
              }
            }

            await tx.product.update({
              where: { id: product.id },
              data: {
                stock: { increment: baseQty },
                cost: newCostNum,
                ...(newCalculatedPrice != null && { price: newCalculatedPrice }),
              },
            });

            if (newCalculatedPrice != null && newCalculatedPrice !== product.price) {
              await this.auditService.record(
                {
                  businessId,
                  userId,
                  userRole: 'ENCARGADO',
                  action: 'PRODUCT_PRICE_UPDATED',
                  entityType: 'Product',
                  entityId: product.id,
                  before: { price: product.price, cost: oldCostDec != null ? Number(oldCostDec) : null },
                  after: { price: newCalculatedPrice, cost: newCostNum, markupPct: effectiveMarkup },
                  reason: `Actualización de precio por compra factura ${trimmedInvoice || 'S/N'}`,
                },
                tx,
              );
            }
          }

          await tx.stockMovement.create({
            data: {
              businessId,
              productId: product.id,
              userId,
              type: StockMovementType.COMPRA,
              quantity: baseQty,
              stockBefore,
              stockAfter,
              cost: baseUnitCostDec,
              concept: presentationName
                ? `Compra factura ${trimmedInvoice || 'S/N'} (${validQty} × ${presentationName})`
                : `Compra factura ${trimmedInvoice || 'S/N'}`,
              reference: purchase.id,
              batchId: createdBatchId,
            },
          });
        } else {
          const effectiveMarkup = product.markupPct != null ? product.markupPct : business?.defaultMarkupPct;
          const shouldUpdatePrice = Boolean(item.updatePrice) || (Boolean(business?.autoUpdatePriceOnPurchase) && effectiveMarkup != null);

          let newCalculatedPrice: number | null = null;
          if (shouldUpdatePrice) {
            if (item.newPrice != null && Number(item.newPrice) >= 0) {
              newCalculatedPrice = Number(item.newPrice);
            } else if (effectiveMarkup != null) {
              newCalculatedPrice = Math.round(newCostNum * (1 + effectiveMarkup / 100) * 100) / 100;
            }
          }

          await tx.product.update({
            where: { id: product.id },
            data: {
              cost: newCostNum,
              ...(newCalculatedPrice != null && { price: newCalculatedPrice }),
            },
          });

          if (newCalculatedPrice != null && newCalculatedPrice !== product.price) {
            await this.auditService.record(
              {
                businessId,
                userId,
                userRole: 'ENCARGADO',
                action: 'PRODUCT_PRICE_UPDATED',
                entityType: 'Product',
                entityId: product.id,
                before: { price: product.price, cost: oldCostDec != null ? Number(oldCostDec) : null },
                after: { price: newCalculatedPrice, cost: newCostNum, markupPct: effectiveMarkup },
                reason: `Actualización de precio por compra factura ${trimmedInvoice || 'S/N'}`,
              },
              tx,
            );
          }
        }

        await tx.productCostHistory.create({
          data: {
            businessId,
            productId: product.id,
            oldCost: oldCostDec,
            newCost: baseUnitCostDec,
            purchaseId: purchase.id,
            reason: presentationName
              ? `Compra factura ${trimmedInvoice || 'S/N'} (${presentationName})`
              : `Compra factura ${trimmedInvoice || 'S/N'}`,
          },
        });
      }

      // 380a: Recalcular padres SERVICE/CHARGED y COMBO/SUM afectados por cambios de costo/precio en la compra
      const touchedProductIds = Array.from(
        new Set(dto.items.map((it) => it.productId).filter((pid): pid is string => Boolean(pid))),
      );
      if (touchedProductIds.length > 0) {
        await recalculateDependentParentsForComponents(tx, businessId, touchedProductIds);
      }

      // 382a: Aprender códigos de proveedor en la misma transacción (solo si viene supplierId y supplierCode)
      if (dto.supplierId) {
        const codesToLearn = new Map<
          string,
          { productId: string; presentationId: string | null }
        >();
        for (const item of dto.items) {
          const normalizedCode = normalizeSupplierCode(item.supplierCode);
          if (normalizedCode) {
            codesToLearn.set(normalizedCode, {
              productId: item.productId,
              presentationId: item.presentationId || null,
            });
          }
        }
        if (codesToLearn.size > 0) {
          const now = new Date();
          for (const [supplierCode, mapping] of codesToLearn.entries()) {
            await tx.supplierProductCode.upsert({
              where: {
                businessId_supplierId_supplierCode: {
                  businessId,
                  supplierId: dto.supplierId,
                  supplierCode,
                },
              },
              create: {
                businessId,
                supplierId: dto.supplierId,
                supplierCode,
                productId: mapping.productId,
                presentationId: mapping.presentationId,
                lastUsedAt: now,
              },
              update: {
                productId: mapping.productId,
                presentationId: mapping.presentationId,
                lastUsedAt: now,
              },
            });
          }
        }
      }

      // If credit purchase, create PayableAccount and optional down payment
      if (isCredit) {
        const initialBalance = calculatedTotalDec.minus(downPaymentDec);
        const payableStatus = downPaymentDec.gt(0)
          ? PayableAccountStatus.PARTIALLY_PAID
          : PayableAccountStatus.PENDING;

        const payable = await tx.payableAccount.create({
          data: {
            businessId,
            purchaseId: purchase.id,
            supplierId: dto.supplierId!,
            originalAmount: calculatedTotalDec,
            balance: initialBalance,
            status: payableStatus,
            dueDate: parsedDueDate!,
            notes: dto.notes ? dto.notes.trim() : null,
          },
        });

        if (downPaymentDec.gt(0)) {
          let cashMovementId: string | null = null;
          if (deductFromShift && downPaymentMethod === PosPaymentMethod.EFECTIVO && openShift) {
            const cm = await tx.cashMovement.create({
              data: {
                businessId,
                cashRegisterId: openShift.id,
                userId,
                type: MovementType.SALIDA,
                amount: downPaymentDec,
                concept: `Anticipo compra factura ${trimmedInvoice || purchase.id}`,
                currency: 'NIO',
                exchangeRate: new Prisma.Decimal(1),
                amountBase: downPaymentDec,
              },
            });
            cashMovementId = cm.id;
          }

          await tx.supplierPayment.create({
            data: {
              payableAccountId: payable.id,
              amount: downPaymentDec,
              paymentMethod: downPaymentMethod,
              paidAt: new Date(),
              notes: 'Anticipo compra',
              paidByUserId: userId,
              cashMovementId,
            },
          });
        }
      }

      await this.auditService.record(
        {
          businessId,
          userId,
          userRole: UserRole.ENCARGADO,
          action: 'PURCHASE_CREATED',
          entityType: 'Purchase',
          entityId: purchase.id,
          after: {
            invoiceNumber: trimmedInvoice,
            supplierId: dto.supplierId,
            total: Number(calculatedTotalDec),
            itemsCount: dto.items.length,
            isCredit,
            downPayment: Number(downPaymentDec),
          },
        },
        tx as any,
      );

      return tx.purchase.findUniqueOrThrow({
        where: { id: purchase.id },
        include: {
          supplier: true,
          createdBy: { select: { id: true, name: true, email: true } },
          correctedBy: { select: { id: true, name: true, email: true } },
          items: { include: { product: true } },
          payableAccount: {
            include: {
              payments: {
                include: {
                  paidByUser: { select: { id: true, name: true } },
                },
              },
            },
          },
        },
      });
    });

    this.logger.log(`[create] Compra registrada: id=${result.id} factura=${trimmedInvoice} total=${calculatedTotalDec.toFixed(2)}`);

    // 386b: Calcular precios sugeridos por cambio de costo DESPUÉS del commit (aditivo, nunca rompe el 201)
    let priceSuggestions: PurchasePriceSuggestions | undefined;
    try {
      priceSuggestions = await this.buildPurchasePriceSuggestions({
        purchase: result,
        dto,
        businessId,
      });
    } catch (err: any) {
      this.logger.warn(
        `[create] No se pudieron calcular sugerencias de precio tras registrar la compra: ${err?.message || 'error inesperado'}`,
      );
    }

    const formatted = this.formatPurchase(result);
    return {
      ...formatted,
      ...(duplicateInvoiceWarning ? { duplicateInvoiceWarning } : {}),
      ...(priceSuggestions ? { priceSuggestions } : {}),
    };
  }

  /**
   * 386b — Calcula sugerencias de precio por cambio de costo DESPUÉS del commit de la compra,
   * comparando contra el mismo proveedor cuando existe historial de compras RECEIVED para ese proveedor.
   * Todas las consultas van en lote (sin N+1).
   */
  async buildPurchasePriceSuggestions(params: {
    purchase: any;
    dto: CreatePurchaseDto;
    businessId: string;
  }): Promise<PurchasePriceSuggestions> {
    const empty: PurchasePriceSuggestions = {
      sameSupplier: [],
      otherSupplier: [],
      general: [],
    };

    const { purchase, dto, businessId } = params;
    const purchaseItems: any[] = Array.isArray(purchase?.items) ? purchase.items : [];
    if (purchaseItems.length === 0) {
      return empty;
    }

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        currency: true,
        defaultMarkupPct: true,
        autoUpdatePriceOnPurchase: true,
      },
    });

    // Si autoUpdatePriceOnPurchase está activo, los productos con margen ya actualizaron su precio en create()
    if (business?.autoUpdatePriceOnPurchase) {
      return empty;
    }

    const defaultMarkupPct =
      business?.defaultMarkupPct != null ? Number(business.defaultMarkupPct) : null;
    const currencySymbol =
      (business?.currency || 'NIO').toUpperCase() === 'USD' ? 'US$' : 'C$';

    // Identificar productos cuyo precio se actualizó explícitamente (updatePrice: true) en esta compra
    const explicitlyUpdatedProductIds = new Set<string>();
    for (const reqItem of dto.items || []) {
      if (reqItem.updatePrice && reqItem.productId) {
        explicitlyUpdatedProductIds.add(reqItem.productId);
      }
    }

    // Consolidar la última línea por producto con margen configurado (y no actualizado en esta compra)
    const candidateByProduct = new Map<
      string,
      {
        productId: string;
        name: string;
        sku: string | null;
        newCost: number;
        currentPrice: number;
        effectiveMarkup: number;
      }
    >();

    for (const item of purchaseItems) {
      const prod = item.product;
      if (!prod || !item.productId) continue;
      if (explicitlyUpdatedProductIds.has(item.productId)) continue;

      const effectiveMarkup =
        prod.markupPct != null ? Number(prod.markupPct) : defaultMarkupPct;
      if (effectiveMarkup == null || !Number.isFinite(effectiveMarkup)) continue;

      const factor =
        item.conversionFactor != null && Number(item.conversionFactor) > 0
          ? Number(item.conversionFactor)
          : 1;
      const newCost = Number(
        new Prisma.Decimal(item.unitCost.toString()).div(factor).toDecimalPlaces(4),
      );

      candidateByProduct.set(item.productId, {
        productId: item.productId,
        name: prod.name,
        sku: prod.sku ?? null,
        newCost,
        currentPrice: Number(prod.price ?? 0),
        effectiveMarkup,
      });
    }

    const candidateProductIds = Array.from(candidateByProduct.keys());
    if (candidateProductIds.length === 0) {
      return empty;
    }

    const supplierId: string | null = purchase.supplierId || null;
    const supplierName: string | null = purchase.supplier?.name?.trim() || null;
    const hasSupplier = Boolean(supplierId && supplierName);

    // Consultas en lote (máximo 3 consultas sin importar cuántas líneas tenga la compra)
    const [costHistories, supplierMaps] = await Promise.all([
      this.prisma.productCostHistory.findMany({
        where: {
          businessId,
          purchaseId: purchase.id,
          productId: { in: candidateProductIds },
        },
        orderBy: { date: 'asc' },
        select: {
          productId: true,
          oldCost: true,
          newCost: true,
        },
      }),
      this.fetchSupplierComparisonMaps({
        businessId,
        candidateProductIds,
        supplierId: hasSupplier ? supplierId : null,
        excludePurchaseId: purchase.id,
      }),
    ]);

    // Primer oldCost por producto en esta compra (costo real previo a registrar la compra)
    const oldCostByProduct = new Map<string, number | null>();
    for (const h of costHistories) {
      if (!oldCostByProduct.has(h.productId)) {
        oldCostByProduct.set(
          h.productId,
          h.oldCost != null ? Number(h.oldCost) : null,
        );
      }
    }

    return computePurchasePriceSuggestions({
      candidates: candidateByProduct.values(),
      oldCostByProduct,
      sameSupplierCostByProduct: supplierMaps.sameSupplierCostByProduct,
      lastAnySupplierByProduct: supplierMaps.lastAnySupplierByProduct,
      supplierName: hasSupplier ? supplierName : null,
      currencySymbol,
    });
  }

  /**
   * 386e — Vista previa de precios sugeridos antes de guardar la compra (solo lectura).
   * Nunca lanza error al cliente: si algo falla, registra WARN y devuelve { priceSuggestions: null }.
   */
  async previewPriceSuggestions(
    dto: PreviewPriceSuggestionsDto,
    businessId: string,
  ): Promise<{ priceSuggestions: PurchasePriceSuggestions | null }> {
    try {
      const priceSuggestions = await this.computePreviewPriceSuggestions(
        dto,
        businessId,
      );
      return { priceSuggestions };
    } catch (err: any) {
      this.logger.warn(
        `[previewPriceSuggestions] No se pudieron calcular sugerencias de precio: ${err?.message || 'error inesperado'}`,
      );
      return { priceSuggestions: null };
    }
  }

  /**
   * 386e — Cálculo de vista previa en solo lectura usando consultas en lote y la
   * misma función pura computePurchasePriceSuggestions que usa el guardado (#386b).
   */
  async computePreviewPriceSuggestions(
    dto: PreviewPriceSuggestionsDto,
    businessId: string,
  ): Promise<PurchasePriceSuggestions> {
    const empty: PurchasePriceSuggestions = {
      sameSupplier: [],
      otherSupplier: [],
      general: [],
    };

    const rawItems = Array.isArray(dto?.items) ? dto.items : [];
    if (rawItems.length === 0) {
      return empty;
    }

    const uniqueProductIds = Array.from(
      new Set(
        rawItems
          .map((it) => (typeof it.productId === 'string' ? it.productId.trim() : ''))
          .filter(Boolean),
      ),
    );
    if (uniqueProductIds.length === 0) {
      return empty;
    }

    const presentationIds = Array.from(
      new Set(
        rawItems
          .filter(
            (it) =>
              !(it.conversionFactor != null && Number(it.conversionFactor) > 0) &&
              typeof it.presentationId === 'string' &&
              it.presentationId.trim().length > 0,
          )
          .map((it) => it.presentationId!.trim()),
      ),
    );

    const rawSupplierId =
      typeof dto.supplierId === 'string' && dto.supplierId.trim().length > 0
        ? dto.supplierId.trim()
        : null;

    // Lote 1: negocio, productos del negocio, proveedor (si viene) y presentaciones (si aplica)
    const [business, products, supplier, presentations] = await Promise.all([
      this.prisma.business.findUnique({
        where: { id: businessId },
        select: {
          currency: true,
          defaultMarkupPct: true,
          autoUpdatePriceOnPurchase: true,
        },
      }),
      this.prisma.product.findMany({
        where: {
          businessId,
          id: { in: uniqueProductIds },
        },
        select: {
          id: true,
          name: true,
          sku: true,
          cost: true,
          price: true,
          markupPct: true,
        },
      }),
      rawSupplierId
        ? this.prisma.supplier.findFirst({
            where: { id: rawSupplierId, businessId },
            select: { id: true, name: true },
          })
        : Promise.resolve(null),
      presentationIds.length > 0
        ? this.prisma.productPresentation.findMany({
            where: {
              businessId,
              id: { in: presentationIds },
            },
            select: {
              id: true,
              productId: true,
              factor: true,
              isActive: true,
            },
          })
        : Promise.resolve([]),
    ]);

    if (rawSupplierId && !supplier) {
      this.logger.warn(
        '[previewPriceSuggestions] El proveedor indicado no pertenece al negocio o no existe; se calcula sin proveedor.',
      );
    }

    // Si autoUpdatePriceOnPurchase está activo, al guardar el precio se actualiza solo
    if (business?.autoUpdatePriceOnPurchase) {
      return empty;
    }

    const defaultMarkupPct =
      business?.defaultMarkupPct != null ? Number(business.defaultMarkupPct) : null;
    const currencySymbol =
      (business?.currency || 'NIO').toUpperCase() === 'USD' ? 'US$' : 'C$';

    const productById = new Map(products.map((p) => [p.id, p]));
    const presentationById = new Map(presentations.map((pr) => [pr.id, pr]));

    const explicitlyUpdatedProductIds = new Set<string>();
    for (const reqItem of rawItems) {
      if (reqItem.updatePrice && reqItem.productId) {
        explicitlyUpdatedProductIds.add(reqItem.productId.trim());
      }
    }

    const candidateByProduct = new Map<string, PriceSuggestionCandidate>();
    const oldCostByProduct = new Map<string, number | null>();

    for (const item of rawItems) {
      const pid = typeof item.productId === 'string' ? item.productId.trim() : '';
      if (!pid || explicitlyUpdatedProductIds.has(pid)) continue;

      const prod = productById.get(pid);
      if (!prod) continue; // Ignorar productos que no pertenecen al negocio

      const effectiveMarkup =
        prod.markupPct != null ? Number(prod.markupPct) : defaultMarkupPct;
      if (effectiveMarkup == null || !Number.isFinite(effectiveMarkup)) continue;

      let factor = 1;
      if (item.conversionFactor != null && Number(item.conversionFactor) > 0) {
        factor = Number(item.conversionFactor);
      } else if (item.presentationId) {
        const pres = presentationById.get(item.presentationId.trim());
        if (pres && pres.productId === prod.id && pres.isActive && Number(pres.factor) > 0) {
          factor = Number(pres.factor);
        }
      }

      const newCost = Number(
        new Prisma.Decimal(item.unitCost).div(factor).toDecimalPlaces(4),
      );

      candidateByProduct.set(prod.id, {
        productId: prod.id,
        name: prod.name,
        sku: prod.sku ?? null,
        newCost,
        currentPrice: Number(prod.price ?? 0),
        effectiveMarkup,
      });

      if (!oldCostByProduct.has(prod.id)) {
        oldCostByProduct.set(
          prod.id,
          prod.cost != null ? Number(prod.cost) : null,
        );
      }
    }

    const candidateProductIds = Array.from(candidateByProduct.keys());
    if (candidateProductIds.length === 0) {
      return empty;
    }

    const supplierId = supplier?.id ?? null;
    const supplierName = supplier?.name?.trim() || null;
    const hasSupplier = Boolean(supplierId && supplierName);

    // Lote 2: historial por proveedor en consultas en bloque (máximo 2 queries)
    const supplierMaps = await this.fetchSupplierComparisonMaps({
      businessId,
      candidateProductIds,
      supplierId: hasSupplier ? supplierId : null,
      excludePurchaseId: null,
    });

    return computePurchasePriceSuggestions({
      candidates: candidateByProduct.values(),
      oldCostByProduct,
      sameSupplierCostByProduct: supplierMaps.sameSupplierCostByProduct,
      lastAnySupplierByProduct: supplierMaps.lastAnySupplierByProduct,
      supplierName: hasSupplier ? supplierName : null,
      currencySymbol,
    });
  }

  /**
   * 386b / 386e — Consultas en lote (sin N+1) para obtener el último costo RECEIVED
   * con el mismo proveedor y el nombre del proveedor de la última compra RECEIVED previa.
   */
  private async fetchSupplierComparisonMaps(params: {
    businessId: string;
    candidateProductIds: string[];
    supplierId: string | null;
    excludePurchaseId: string | null;
  }): Promise<{
    sameSupplierCostByProduct: Map<string, number>;
    lastAnySupplierByProduct: Map<string, string | null>;
  }> {
    const { businessId, candidateProductIds, supplierId, excludePurchaseId } = params;
    const excludeClause = excludePurchaseId
      ? Prisma.sql`AND p."id" <> ${excludePurchaseId}`
      : Prisma.empty;

    const [sameSupplierLastRows, anyPreviousPurchaseRows] = await Promise.all([
      supplierId
        ? this.prisma.$queryRaw<
            Array<{ productId: string; unitCost: any; conversionFactor: any }>
          >`
            SELECT DISTINCT ON (pi."productId")
              pi."productId",
              pi."unitCost",
              pi."conversionFactor"
            FROM "pos_purchase_items" pi
            INNER JOIN "pos_purchases" p ON p."id" = pi."purchaseId"
            WHERE p."businessId" = ${businessId}
              AND p."supplierId" = ${supplierId}
              AND p."status" = 'RECEIVED'
              ${excludeClause}
              AND pi."productId" = ANY(${candidateProductIds}::text[])
            ORDER BY pi."productId", p."purchaseDate" DESC, pi."createdAt" DESC
          `
        : Promise.resolve(
            [] as Array<{ productId: string; unitCost: any; conversionFactor: any }>,
          ),
      this.prisma.$queryRaw<Array<{ productId: string; supplierName: string | null }>>`
        SELECT DISTINCT ON (pi."productId")
          pi."productId",
          s."name" AS "supplierName"
        FROM "pos_purchase_items" pi
        INNER JOIN "pos_purchases" p ON p."id" = pi."purchaseId"
        LEFT JOIN "pos_suppliers" s ON s."id" = p."supplierId"
        WHERE p."businessId" = ${businessId}
          AND p."status" = 'RECEIVED'
          ${excludeClause}
          AND pi."productId" = ANY(${candidateProductIds}::text[])
        ORDER BY pi."productId", p."purchaseDate" DESC, pi."createdAt" DESC
      `,
    ]);

    const sameSupplierCostByProduct = new Map<string, number>();
    for (const row of sameSupplierLastRows) {
      const factor =
        row.conversionFactor != null && Number(row.conversionFactor) > 0
          ? Number(row.conversionFactor)
          : 1;
      const baseCost = Number(
        new Prisma.Decimal(row.unitCost.toString()).div(factor).toDecimalPlaces(4),
      );
      sameSupplierCostByProduct.set(row.productId, baseCost);
    }

    const lastAnySupplierByProduct = new Map<string, string | null>();
    for (const row of anyPreviousPurchaseRows) {
      lastAnySupplierByProduct.set(row.productId, row.supplierName?.trim() || null);
    }

    return { sameSupplierCostByProduct, lastAnySupplierByProduct };
  }

  /**
   * 381a: Busca otra compra RECEIVED del mismo proveedor cuyo número de factura normalizado
   * (trim, mayúsculas, sin espacios ni ceros a la izquierda) coincida.
   * Vacío, "S/N", "SN" y "S-N" nunca se consideran duplicados.
   */
  async findDuplicateInvoice(
    db: PrismaService | Prisma.TransactionClient,
    businessId: string,
    supplierId: string | null | undefined,
    invoiceNumber: string | null | undefined,
    excludeId?: string,
  ): Promise<{ purchaseId: string; invoiceNumber: string; date: Date; total: number } | null> {
    if (!supplierId) return null;
    const normalizedTarget = normalizePurchaseInvoiceNumber(invoiceNumber);
    if (!normalizedTarget) return null;

    const candidates = await db.purchase.findMany({
      where: {
        businessId,
        supplierId,
        status: PurchaseStatus.RECEIVED,
        invoiceNumber: { not: null },
        ...(excludeId ? { id: { not: excludeId } } : {}),
      },
      select: {
        id: true,
        invoiceNumber: true,
        purchaseDate: true,
        total: true,
      },
      orderBy: { purchaseDate: 'desc' },
    });

    for (const c of candidates) {
      if (normalizePurchaseInvoiceNumber(c.invoiceNumber) === normalizedTarget) {
        return {
          purchaseId: c.id,
          invoiceNumber: c.invoiceNumber || '',
          date: c.purchaseDate,
          total: Number(new Prisma.Decimal(c.total.toString()).toDecimalPlaces(2)),
        };
      }
    }

    return null;
  }

  async checkDuplicateInvoice(
    businessId: string,
    query: { supplierId?: string; invoiceNumber?: string; excludeId?: string },
  ) {
    const duplicate = await this.findDuplicateInvoice(
      this.prisma,
      businessId,
      query.supplierId?.trim() || null,
      query.invoiceNumber,
      query.excludeId?.trim() || undefined,
    );
    return {
      isDuplicate: Boolean(duplicate),
      duplicate,
    };
  }

  async getRevisions(purchaseId: string, businessId: string) {
    const purchase = await this.prisma.purchase.findFirst({
      where: { id: purchaseId, businessId },
      select: { id: true, revision: true, invoiceNumber: true },
    });
    if (!purchase) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'PURCHASE_NOT_FOUND',
        message: 'Compra no encontrada.',
      });
    }

    const revisions = await this.prisma.purchaseRevision.findMany({
      where: { purchaseId, businessId },
      orderBy: { revisionNumber: 'asc' },
    });

    return {
      purchaseId: purchase.id,
      invoiceNumber: purchase.invoiceNumber,
      currentRevision: purchase.revision,
      revisions,
    };
  }

  /**
   * 381a: Corregir una compra en estado RECEIVED dentro de una sola transacción.
   * Ajusta stock por diferencia (delta) por producto y lote, recalcula último costo preservando
   * el costo original previo a la compra para futuras anulaciones, ajusta cuenta por pagar en crédito
   * sin tocar pagos/caja/cierres, guarda historial en pos_purchase_revisions y audita PURCHASE_CORRECTED.
   */
  async correctPurchase(
    id: string,
    dto: CorrectPurchaseDto,
    businessId: string,
    userId: string,
    userRole: string = UserRole.ENCARGADO,
  ) {
    const reason = (dto.reason || '').trim();
    if (reason.length < 5 || reason.length > 300) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'CORRECTION_REASON_REQUIRED',
        message: 'El motivo de la corrección es obligatorio y debe tener entre 5 y 300 caracteres.',
      });
    }

    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'PURCHASE_ITEMS_REQUIRED',
        message: 'La compra debe contener al menos un ítem.',
      });
    }

    const parsedPurchaseDate = parseAndValidateDateInRange(dto.purchaseDate, {
      fieldLabel: 'La fecha de compra',
      preserveTime: true,
      code: 'INVALID_PURCHASE_DATE',
    });

    const parsedDueDate = parseAndValidateDateInRange(dto.dueDate, {
      fieldLabel: 'La fecha de vencimiento',
      preserveTime: true,
      code: 'INVALID_DUE_DATE',
    });

    const policies = await this.policiesService.get(businessId);

    const { updatedPurchase, duplicateInvoiceWarning } = await this.prisma.$transaction(
      async (tx) => {
        // 1. Bloquear fila de la compra
        await tx.$queryRaw`SELECT id FROM pos_purchases WHERE id = ${id} FOR UPDATE`;
        const purchase = await tx.purchase.findFirst({
          where: { id, businessId },
          include: {
            supplier: true,
            createdBy: { select: { id: true, name: true, email: true } },
            correctedBy: { select: { id: true, name: true, email: true } },
            items: {
              include: {
                product: true,
                presentation: true,
                batches: {
                  include: {
                    _count: { select: { saleAllocations: true } },
                  },
                },
              },
              orderBy: { createdAt: 'asc' },
            },
            payableAccount: {
              include: {
                payments: {
                  where: { isVoided: false },
                },
              },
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

        if (purchase.status !== PurchaseStatus.RECEIVED) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'PURCHASE_NOT_EDITABLE',
            message:
              'Solo se pueden corregir compras en estado Recibida. Una compra anulada no se puede corregir.',
          });
        }

        // 2. Validar que condición de pago y anticipo no cambien
        const isCredit = Boolean(purchase.payableAccount);
        const currentCondition = isCredit ? 'CREDITO' : 'CONTADO';
        if (dto.paymentCondition && dto.paymentCondition !== currentCondition) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: 'PURCHASE_CORRECTION_PAYMENT_CONDITION',
            message:
              'La forma de pago no se puede cambiar al corregir. Si se registró mal, anulá la compra y registrala de nuevo.',
          });
        }
        if (dto.downPayment !== undefined && dto.downPayment !== null) {
          const origDownPaymentObj = purchase.payableAccount?.payments.find(
            (p) => p.notes === 'Anticipo compra',
          );
          const origDownPayment = origDownPaymentObj ? Number(origDownPaymentObj.amount) : 0;
          if (Math.abs(Number(dto.downPayment) - origDownPayment) > 0.005) {
            throw new UnprocessableEntityException({
              statusCode: 422,
              error: 'Unprocessable Entity',
              code: 'PURCHASE_CORRECTION_PAYMENT_CONDITION',
              message:
                'La forma de pago no se puede cambiar al corregir. Si se registró mal, anulá la compra y registrala de nuevo.',
            });
          }
        }

        // 3. Validar cabecera (proveedor, factura duplicada)
        const nextSupplierId =
          dto.supplierId !== undefined ? dto.supplierId?.trim() || null : purchase.supplierId;
        if (isCredit && !nextSupplierId) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'SUPPLIER_REQUIRED_FOR_CREDIT',
            message: 'Debés especificar un proveedor para una compra a crédito.',
          });
        }
        let nextSupplierName: string | null = purchase.supplier?.name || null;
        if (nextSupplierId) {
          const sup = await tx.supplier.findFirst({
            where: { id: nextSupplierId, businessId },
            select: { id: true, name: true },
          });
          if (!sup) {
            throw new NotFoundException({
              statusCode: 404,
              error: 'Not Found',
              code: 'SUPPLIER_NOT_FOUND',
              message: 'Proveedor no encontrado en este negocio.',
            });
          }
          nextSupplierName = sup.name;
        } else {
          nextSupplierName = null;
        }

        const nextInvoiceNumber =
          dto.invoiceNumber !== undefined
            ? dto.invoiceNumber?.trim() || null
            : purchase.invoiceNumber;
        const nextPurchaseDate = parsedPurchaseDate ?? purchase.purchaseDate;
        const nextNotes =
          dto.notes !== undefined ? dto.notes?.trim() || null : purchase.notes;
        const nextDueDate =
          isCredit && purchase.payableAccount
            ? parsedDueDate ?? purchase.payableAccount.dueDate
            : null;

        const dupWarning = await this.findDuplicateInvoice(
          tx,
          businessId,
          nextSupplierId,
          nextInvoiceNumber,
          purchase.id,
        );
        if (dupWarning && !dto.force) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'DUPLICATE_PURCHASE_INVOICE',
            message: {
              code: 'DUPLICATE_PURCHASE_INVOICE',
              message: `Ya existe una compra registrada con la factura "${dupWarning.invoiceNumber}" para este proveedor. Envíe "force: true" para guardarla de todos modos.`,
              existingPurchaseId: dupWarning.purchaseId,
              duplicateInvoiceWarning: dupWarning,
            },
            duplicateInvoiceWarning: dupWarning,
          });
        }

        // 4. Bloquear todos los productos afectados en orden determinista de ID (evitar deadlocks)
        const allProductIds = Array.from(
          new Set([
            ...purchase.items.map((i) => i.productId),
            ...dto.items.map((i) => i.productId),
          ]),
        ).sort();
        for (const pid of allProductIds) {
          await tx.$queryRaw`SELECT id FROM pos_products WHERE id = ${pid} FOR UPDATE`;
        }

        const [productsList, business, actorUser] = await Promise.all([
          tx.product.findMany({
            where: { id: { in: allProductIds }, businessId },
          }),
          tx.business.findUnique({
            where: { id: businessId },
            select: {
              id: true,
              tracksBatches: true,
              autoUpdatePriceOnPurchase: true,
              defaultMarkupPct: true,
            },
          }),
          tx.user.findUnique({
            where: { id: userId },
            select: { id: true, name: true, email: true },
          }),
        ]);
        const productMap = new Map(productsList.map((p) => [p.id, p]));
        const originalProductIds = new Set(purchase.items.map((i) => i.productId));
        const actorName = (actorUser?.name || actorUser?.email || 'Usuario').trim().slice(0, 120);

        // 5. Validar y normalizar cada línea entrante
        type NormalizedIncomingLine = {
          requestedId: string | null;
          productId: string;
          product: any;
          isTracked: boolean;
          presentationId: string | null;
          presentationName: string | null;
          conversionFactor: number;
          quantity: number;
          baseQty: number;
          unitCostDec: Prisma.Decimal;
          baseUnitCostDec: Prisma.Decimal;
          subtotalDec: Prisma.Decimal;
          lotNumber: string | null;
          expiryDate: Date | null;
          updatePrice: boolean;
          newPrice?: number;
        };

        const incomingLines: NormalizedIncomingLine[] = [];
        let newTotalDec = new Prisma.Decimal(0);

        for (let idx = 0; idx < dto.items.length; idx++) {
          const item = dto.items[idx];
          const product = productMap.get(item.productId);
          if (!product) {
            throw new NotFoundException({
              statusCode: 404,
              error: 'Not Found',
              code: 'PRODUCT_NOT_FOUND',
              message: `Producto con ID "${item.productId}" no encontrado.`,
            });
          }
          if (!product.isActive && !originalProductIds.has(product.id)) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'PRODUCT_INACTIVE',
              message: `El producto "${product.name}" está desactivado.`,
            });
          }
          assertNotVariantParent(product);

          const isTracked = this.batchesService.isTracked(business, product);
          const parsedExpiryDate = parseAndValidateExpiryDate(item.expiryDate ?? undefined, {
            itemIndex: idx + 1,
            productName: product.name,
          });
          const rawLot = (item.lotNumber || item.batchNumber || '').trim();
          if (isTracked && !parsedExpiryDate) {
            throw new BadRequestException(
              `El producto "${product.name}" tiene control de lotes activado; la fecha de vencimiento es obligatoria.`,
            );
          }

          let presentationId: string | null = null;
          let presentationName: string | null = null;
          let conversionFactor = 1;
          let validQty: number;

          if (item.presentationId) {
            const presentation = await tx.productPresentation.findFirst({
              where: { id: item.presentationId, businessId, productId: product.id },
            });
            if (!presentation) {
              throw new NotFoundException({
                statusCode: 404,
                error: 'Not Found',
                code: 'PRESENTATION_NOT_FOUND',
                message: `La presentación seleccionada no existe para "${product.name}".`,
              });
            }
            if (!presentation.isActive) {
              throw new BadRequestException({
                statusCode: 400,
                error: 'Bad Request',
                code: 'PRESENTATION_INACTIVE',
                message: `La presentación "${presentation.name}" de "${product.name}" está desactivada.`,
              });
            }
            validQty = validateProductQuantity(
              presentation.name,
              item.quantity,
              product.name,
              false,
              false,
            );
            conversionFactor = Number(presentation.factor);
            presentationId = presentation.id;
            presentationName = presentation.name;
          } else {
            const prodUnitCode = (product.unit || 'UND').trim().toUpperCase();
            const unitRow = await tx.posUnit.findUnique({
              where: { businessId_code: { businessId, code: prodUnitCode } },
              select: { allowsDecimals: true },
            });
            validQty = validateProductQuantity(
              prodUnitCode,
              item.quantity,
              product.name,
              false,
              unitRow?.allowsDecimals,
            );
          }

          const baseQty = round3(validQty * conversionFactor);
          const factorDec = new Prisma.Decimal(conversionFactor);
          const unitCostDec = new Prisma.Decimal(item.unitCost);
          const baseUnitCostDec =
            conversionFactor !== 1
              ? unitCostDec.dividedBy(factorDec).toDecimalPlaces(4)
              : unitCostDec;
          const subtotalDec = new Prisma.Decimal(validQty).times(unitCostDec).toDecimalPlaces(2);
          newTotalDec = newTotalDec.plus(subtotalDec);

          incomingLines.push({
            requestedId: item.id?.trim() || null,
            productId: product.id,
            product,
            isTracked,
            presentationId,
            presentationName,
            conversionFactor,
            quantity: validQty,
            baseQty,
            unitCostDec,
            baseUnitCostDec,
            subtotalDec,
            lotNumber: rawLot || null,
            expiryDate: parsedExpiryDate,
            updatePrice: Boolean(item.updatePrice),
            newPrice: item.newPrice,
          });
        }
        newTotalDec = newTotalDec.toDecimalPlaces(2);

        // 6. Emparejar líneas entrantes con líneas originales
        const remainingOld = [...purchase.items];
        const matchedPairs: Array<{ oldItem: any; newLine: NormalizedIncomingLine }> = [];
        const unmatchedIncoming: NormalizedIncomingLine[] = [];

        // Paso A: match por id explícito
        for (const line of incomingLines) {
          if (line.requestedId) {
            const idxOld = remainingOld.findIndex(
              (o) => o.id === line.requestedId && o.productId === line.productId,
            );
            if (idxOld >= 0) {
              const [oldItem] = remainingOld.splice(idxOld, 1);
              matchedPairs.push({ oldItem, newLine: line });
              continue;
            }
          }
          unmatchedIncoming.push(line);
        }

        // Paso B: match por (productId, presentationId, lotNumber)
        const stillUnmatched: NormalizedIncomingLine[] = [];
        for (const line of unmatchedIncoming) {
          const idxOld = remainingOld.findIndex(
            (o) =>
              o.productId === line.productId &&
              (o.presentationId || null) === line.presentationId &&
              (o.lotNumber || null) === line.lotNumber,
          );
          if (idxOld >= 0) {
            const [oldItem] = remainingOld.splice(idxOld, 1);
            matchedPairs.push({ oldItem, newLine: line });
          } else {
            stillUnmatched.push(line);
          }
        }

        // Paso C: match por (productId, presentationId) o solo productId
        const addedLines: NormalizedIncomingLine[] = [];
        for (const line of stillUnmatched) {
          let idxOld = remainingOld.findIndex(
            (o) =>
              o.productId === line.productId &&
              (o.presentationId || null) === line.presentationId,
          );
          if (idxOld < 0) {
            idxOld = remainingOld.findIndex((o) => o.productId === line.productId);
          }
          if (idxOld >= 0) {
            const [oldItem] = remainingOld.splice(idxOld, 1);
            matchedPairs.push({ oldItem, newLine: line });
          } else {
            addedLines.push(line);
          }
        }
        const removedItems = remainingOld;

        // 7. Detectar si no hubo cambios reales (400 PURCHASE_NO_CHANGES)
        const toYmd = (d: Date | null | undefined) =>
          d ? new Date(d).toISOString().slice(0, 10) : null;

        const headerChanges: Record<string, { before: any; after: any }> = {};
        if ((nextSupplierId || null) !== (purchase.supplierId || null)) {
          headerChanges.supplierId = {
            before: purchase.supplierId || null,
            after: nextSupplierId || null,
          };
        }
        if ((nextInvoiceNumber || null) !== (purchase.invoiceNumber || null)) {
          headerChanges.invoiceNumber = {
            before: purchase.invoiceNumber || null,
            after: nextInvoiceNumber || null,
          };
        }
        if (
          parsedPurchaseDate &&
          nextPurchaseDate.toISOString() !== purchase.purchaseDate.toISOString()
        ) {
          headerChanges.purchaseDate = {
            before: purchase.purchaseDate.toISOString(),
            after: nextPurchaseDate.toISOString(),
          };
        }
        if ((nextNotes || null) !== (purchase.notes || null)) {
          headerChanges.notes = {
            before: purchase.notes || null,
            after: nextNotes || null,
          };
        }
        if (
          isCredit &&
          purchase.payableAccount &&
          parsedDueDate &&
          nextDueDate &&
          nextDueDate.toISOString() !== purchase.payableAccount.dueDate.toISOString()
        ) {
          headerChanges.dueDate = {
            before: purchase.payableAccount.dueDate.toISOString(),
            after: nextDueDate.toISOString(),
          };
        }

        const modifiedItemsSummary: any[] = [];
        for (const { oldItem, newLine } of matchedPairs) {
          const oldQty = Number(oldItem.quantity);
          const oldUnitCost = Number(oldItem.unitCost);
          const oldPresId = oldItem.presentationId || null;
          const oldLot = oldItem.lotNumber || null;
          const oldExp = toYmd(oldItem.expiryDate);
          const newExp = toYmd(newLine.expiryDate);
          const effectiveNewLot = newLine.lotNumber ?? (newLine.isTracked ? oldLot : null);

          const changed =
            Math.abs(newLine.quantity - oldQty) > 0.0005 ||
            Math.abs(Number(newLine.unitCostDec) - oldUnitCost) > 0.00005 ||
            oldPresId !== newLine.presentationId ||
            oldLot !== effectiveNewLot ||
            oldExp !== newExp ||
            newLine.updatePrice;

          if (changed) {
            modifiedItemsSummary.push({
              productId: newLine.productId,
              productName: newLine.product.name,
              before: {
                quantity: oldQty,
                unitCost: round3(oldUnitCost),
                subtotal: Number(new Prisma.Decimal(oldItem.subtotal.toString()).toDecimalPlaces(2)),
                presentationId: oldPresId,
                presentationName: oldItem.presentationName || null,
                lotNumber: oldLot,
                expiryDate: oldExp,
              },
              after: {
                quantity: newLine.quantity,
                unitCost: Number(newLine.unitCostDec),
                subtotal: Number(newLine.subtotalDec),
                presentationId: newLine.presentationId,
                presentationName: newLine.presentationName,
                lotNumber: effectiveNewLot,
                expiryDate: newExp,
              },
            });
          }
        }

        if (
          Object.keys(headerChanges).length === 0 &&
          addedLines.length === 0 &&
          removedItems.length === 0 &&
          modifiedItemsSummary.length === 0
        ) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'PURCHASE_NO_CHANGES',
            message: 'No se detectaron cambios en la compra.',
          });
        }

        // 8. Validar PayableAccount en compras a crédito antes de mutar
        let paidTotalDec = new Prisma.Decimal(0);
        if (isCredit && purchase.payableAccount) {
          for (const p of purchase.payableAccount.payments) {
            paidTotalDec = paidTotalDec.plus(new Prisma.Decimal(p.amount.toString()));
          }
          paidTotalDec = paidTotalDec.toDecimalPlaces(2);
          if (newTotalDec.lt(paidTotalDec)) {
            throw new UnprocessableEntityException({
              statusCode: 422,
              error: 'Unprocessable Entity',
              code: 'PURCHASE_CORRECTION_BELOW_PAID',
              message: `El nuevo total (C$${newTotalDec.toFixed(2)}) no puede ser menor a lo ya abonado al proveedor (C$${paidTotalDec.toFixed(2)}). Anulá o ajustá los abonos primero.`,
            });
          }
        }

        // 9. Bloquear lotes afectados y validar stock negativo / lotes con salidas ANTES de mutar
        const batchByOldItemId = new Map<string, any>();
        const batchIdsToLock: string[] = [];

        for (const oldItem of purchase.items) {
          const prod = productMap.get(oldItem.productId);
          if (!prod || !prod.trackStock || !this.batchesService.isTracked(business, prod)) continue;
          let b = oldItem.batches?.[0] || null;
          if (!b && oldItem.lotNumber) {
            b = await tx.productBatch.findFirst({
              where: { businessId, productId: prod.id, batchNumber: oldItem.lotNumber },
              include: { _count: { select: { saleAllocations: true } } },
            });
          }
          if (b) {
            batchByOldItemId.set(oldItem.id, b);
            batchIdsToLock.push(b.id);
          }
        }
        for (const bid of Array.from(new Set(batchIdsToLock)).sort()) {
          await tx.$queryRaw`SELECT id FROM pos_product_batches WHERE id = ${bid} FOR UPDATE`;
        }
        // Recargar cantidades frescas de lotes tras FOR UPDATE
        if (batchIdsToLock.length > 0) {
          const freshBatches = await tx.productBatch.findMany({
            where: { id: { in: Array.from(new Set(batchIdsToLock)) } },
            include: { _count: { select: { saleAllocations: true } } },
          });
          const freshMap = new Map(freshBatches.map((b) => [b.id, b]));
          for (const [oldId, oldB] of batchByOldItemId.entries()) {
            const fb = freshMap.get(oldB.id);
            if (fb) batchByOldItemId.set(oldId, fb);
          }
        }

        const negativeStockViolations: Array<{
          productId: string;
          productName: string;
          stockActual: number;
          cantidadQueSeQuitaria: number;
          batchNumber?: string;
        }> = [];

        // 9a. Validación por lote en productos con control de lotes
        for (const oldItem of removedItems) {
          const prod = productMap.get(oldItem.productId);
          if (!prod || !prod.trackStock || !this.batchesService.isTracked(business, prod)) continue;
          const oldFactor = Number(oldItem.conversionFactor ?? 1);
          const oldBaseQty = round3(Number(oldItem.quantity) * oldFactor);
          const b = batchByOldItemId.get(oldItem.id);
          if (b && Number(b.quantity) < oldBaseQty - 0.0005) {
            negativeStockViolations.push({
              productId: prod.id,
              productName: prod.name,
              stockActual: round3(Number(b.quantity)),
              cantidadQueSeQuitaria: oldBaseQty,
              batchNumber: b.batchNumber,
            });
          }
        }

        for (const { oldItem, newLine } of matchedPairs) {
          if (!newLine.product.trackStock || !newLine.isTracked) continue;
          const oldFactor = Number(oldItem.conversionFactor ?? 1);
          const oldBaseQty = round3(Number(oldItem.quantity) * oldFactor);
          const delta = round3(newLine.baseQty - oldBaseQty);
          const b = batchByOldItemId.get(oldItem.id);

          if (b) {
            const hasSales =
              (b._count?.saleAllocations || 0) > 0 || Number(b.quantity) < oldBaseQty - 0.0005;
            const effectiveNewLot = newLine.lotNumber || b.batchNumber;
            const lotChanged = effectiveNewLot !== b.batchNumber;
            const expiryChanged = toYmd(newLine.expiryDate) !== toYmd(b.expiryDate);

            if (hasSales && (lotChanged || expiryChanged)) {
              throw new UnprocessableEntityException({
                statusCode: 422,
                error: 'Unprocessable Entity',
                code: 'PURCHASE_BATCH_HAS_SALES',
                message: `No se puede cambiar el número de lote ni la fecha de vencimiento de "${newLine.product.name}" (lote "${b.batchNumber}") porque ese lote ya tiene salidas registradas.`,
              });
            }

            if (delta < 0 && Number(b.quantity) + delta < -0.0005) {
              negativeStockViolations.push({
                productId: newLine.productId,
                productName: newLine.product.name,
                stockActual: round3(Number(b.quantity)),
                cantidadQueSeQuitaria: round3(Math.abs(delta)),
                batchNumber: b.batchNumber,
              });
            }
          }
        }

        // 9b. Validación por delta neto en productos SIN control de lotes
        const nonBatchDeltaByProduct = new Map<string, number>();
        for (const oldItem of purchase.items) {
          const prod = productMap.get(oldItem.productId);
          if (!prod || !prod.trackStock || this.batchesService.isTracked(business, prod)) continue;
          const oldBaseQty = round3(Number(oldItem.quantity) * Number(oldItem.conversionFactor ?? 1));
          nonBatchDeltaByProduct.set(
            prod.id,
            round3((nonBatchDeltaByProduct.get(prod.id) || 0) - oldBaseQty),
          );
        }
        for (const line of incomingLines) {
          if (!line.product.trackStock || line.isTracked) continue;
          nonBatchDeltaByProduct.set(
            line.productId,
            round3((nonBatchDeltaByProduct.get(line.productId) || 0) + line.baseQty),
          );
        }

        for (const [pid, netDelta] of nonBatchDeltaByProduct.entries()) {
          if (netDelta < 0) {
            const prod = productMap.get(pid)!;
            const currentStock = round3(Number(prod.stock));
            const resultingStock = round3(currentStock + netDelta);
            if (resultingStock < 0 && !policies.allowNegativeStock) {
              negativeStockViolations.push({
                productId: prod.id,
                productName: prod.name,
                stockActual: currentStock,
                cantidadQueSeQuitaria: round3(Math.abs(netDelta)),
              });
            }
          }
        }

        if (negativeStockViolations.length > 0) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: 'PURCHASE_CORRECTION_NEGATIVE_STOCK',
            message:
              'La corrección dejaría stock negativo en uno o más productos. Revisá las cantidades ya vendidas.',
            items: negativeStockViolations,
          });
        }

        // 10. Construir snapshot previo y resumen de cambios
        const nextRevision = (purchase.revision || 0) + 1;
        const previousSnapshot = {
          revision: purchase.revision || 0,
          supplierId: purchase.supplierId,
          supplierName: purchase.supplier?.name || null,
          invoiceNumber: purchase.invoiceNumber,
          purchaseDate: purchase.purchaseDate.toISOString(),
          notes: purchase.notes,
          total: Number(new Prisma.Decimal(purchase.total.toString()).toDecimalPlaces(2)),
          paymentCondition: currentCondition,
          dueDate: purchase.payableAccount?.dueDate
            ? purchase.payableAccount.dueDate.toISOString()
            : null,
          items: purchase.items.map((i) => ({
            id: i.id,
            productId: i.productId,
            productName: i.product?.name || '',
            quantity: Number(i.quantity),
            unitCost: Number(new Prisma.Decimal(i.unitCost.toString()).toDecimalPlaces(4)),
            subtotal: Number(new Prisma.Decimal(i.subtotal.toString()).toDecimalPlaces(2)),
            lotNumber: i.lotNumber || null,
            expiryDate: toYmd(i.expiryDate),
            presentationId: i.presentationId || null,
            presentationName: i.presentationName || null,
            conversionFactor: Number(i.conversionFactor ?? 1),
          })),
        };

        const changesSummary = {
          headerChanges,
          addedItems: addedLines.map((l) => ({
            productId: l.productId,
            productName: l.product.name,
            quantity: l.quantity,
            unitCost: Number(l.unitCostDec),
            subtotal: Number(l.subtotalDec),
            presentationId: l.presentationId,
            presentationName: l.presentationName,
            lotNumber: l.lotNumber,
            expiryDate: toYmd(l.expiryDate),
          })),
          removedItems: removedItems.map((i) => ({
            productId: i.productId,
            productName: i.product?.name || '',
            quantity: Number(i.quantity),
            unitCost: Number(new Prisma.Decimal(i.unitCost.toString()).toDecimalPlaces(4)),
            subtotal: Number(new Prisma.Decimal(i.subtotal.toString()).toDecimalPlaces(2)),
            presentationId: i.presentationId || null,
            presentationName: i.presentationName || null,
            lotNumber: i.lotNumber || null,
            expiryDate: toYmd(i.expiryDate),
          })),
          modifiedItems: modifiedItemsSummary,
          totalBefore: previousSnapshot.total,
          totalAfter: Number(newTotalDec),
          totalDelta: Number(
            newTotalDec.minus(new Prisma.Decimal(purchase.total.toString())).toDecimalPlaces(2),
          ),
        };

        const revConceptPrefix = `Corrección compra ${nextInvoiceNumber || purchase.id} (rev ${nextRevision}): ${reason}`;

        // 11. Aplicar cambios en líneas, stock y lotes (por diferencia)
        const assignedBatchesByProduct = new Map<string, Set<string>>();

        // 11a. Líneas eliminadas
        for (const oldItem of removedItems) {
          const prod = productMap.get(oldItem.productId);
          const oldBaseQty = round3(Number(oldItem.quantity) * Number(oldItem.conversionFactor ?? 1));

          if (prod && prod.trackStock && this.batchesService.isTracked(business, prod)) {
            const b = batchByOldItemId.get(oldItem.id);
            const freshProdBefore = await tx.product.findUniqueOrThrow({
              where: { id: prod.id },
              select: { stock: true, cost: true },
            });
            const stockBefore = round3(Number(freshProdBefore.stock));

            if (b) {
              await tx.productBatch.update({
                where: { id: b.id },
                data: { quantity: { decrement: oldBaseQty } },
              });
              await this.batchesService.syncProductStock(tx, prod.id);
            } else {
              await this.batchesService.adjust(tx, {
                businessId,
                productId: prod.id,
                delta: -oldBaseQty,
              });
            }

            const freshProdAfter = await tx.product.findUniqueOrThrow({
              where: { id: prod.id },
              select: { stock: true },
            });

            await tx.stockMovement.create({
              data: {
                businessId,
                productId: prod.id,
                userId,
                type: StockMovementType.CORRECCION_COMPRA,
                quantity: -oldBaseQty,
                stockBefore,
                stockAfter: round3(Number(freshProdAfter.stock)),
                cost: oldItem.unitCost,
                concept: revConceptPrefix,
                reference: purchase.id,
                batchId: b?.id || null,
              },
            });
          }

          await tx.purchaseItem.delete({ where: { id: oldItem.id } });
        }

        // 11b. Líneas emparejadas (modificadas o sin cambios)
        for (const { oldItem, newLine } of matchedPairs) {
          const oldBaseQty = round3(Number(oldItem.quantity) * Number(oldItem.conversionFactor ?? 1));
          const delta = round3(newLine.baseQty - oldBaseQty);
          let finalLot = newLine.lotNumber;

          if (newLine.product.trackStock && newLine.isTracked) {
            const b = batchByOldItemId.get(oldItem.id);
            finalLot = newLine.lotNumber || b?.batchNumber || oldItem.lotNumber || null;

            if (b) {
              const freshProdBefore = await tx.product.findUniqueOrThrow({
                where: { id: newLine.productId },
                select: { stock: true },
              });
              const stockBefore = round3(Number(freshProdBefore.stock));
              const hasSales =
                (b._count?.saleAllocations || 0) > 0 || Number(b.quantity) < oldBaseQty - 0.0005;

              const batchUpdateData: Record<string, any> = {
                cost: newLine.baseUnitCostDec,
              };
              if (delta !== 0) {
                batchUpdateData.quantity = round3(Number(b.quantity) + delta);
              }
              if (!hasSales) {
                if (finalLot && finalLot !== b.batchNumber) {
                  batchUpdateData.batchNumber = finalLot;
                }
                if (newLine.expiryDate) {
                  batchUpdateData.expiryDate = newLine.expiryDate;
                }
              }

              await tx.productBatch.update({
                where: { id: b.id },
                data: batchUpdateData,
              });

              if (delta !== 0) {
                await this.batchesService.syncProductStock(tx, newLine.productId);
                const freshProdAfter = await tx.product.findUniqueOrThrow({
                  where: { id: newLine.productId },
                  select: { stock: true },
                });
                await tx.stockMovement.create({
                  data: {
                    businessId,
                    productId: newLine.productId,
                    userId,
                    type: StockMovementType.CORRECCION_COMPRA,
                    quantity: delta,
                    stockBefore,
                    stockAfter: round3(Number(freshProdAfter.stock)),
                    cost: newLine.baseUnitCostDec,
                    concept: revConceptPrefix,
                    reference: purchase.id,
                    batchId: b.id,
                  },
                });
              }
            }
          }

          await tx.purchaseItem.update({
            where: { id: oldItem.id },
            data: {
              quantity: newLine.quantity,
              unitCost: newLine.unitCostDec,
              subtotal: newLine.subtotalDec,
              lotNumber: finalLot,
              expiryDate: newLine.expiryDate,
              presentationId: newLine.presentationId,
              presentationName: newLine.presentationName,
              conversionFactor: new Prisma.Decimal(newLine.conversionFactor),
            },
          });
        }

        // 11c. Líneas agregadas
        for (const line of addedLines) {
          let finalLot = line.lotNumber;
          let isAutoGenerated = false;
          if (line.isTracked && !finalLot) {
            isAutoGenerated = true;
            let assigned = assignedBatchesByProduct.get(line.productId);
            if (!assigned) {
              assigned = new Set<string>();
              assignedBatchesByProduct.set(line.productId, assigned);
            }
            const basePrefix = this.generateBatchBasePrefix(dto.purchaseDate || nextPurchaseDate);
            finalLot = await this.resolveAutoBatchNumber(
              tx,
              businessId,
              line.productId,
              basePrefix,
              assigned,
            );
          }

          const createdItem = await tx.purchaseItem.create({
            data: {
              purchaseId: purchase.id,
              productId: line.productId,
              quantity: line.quantity,
              unitCost: line.unitCostDec,
              subtotal: line.subtotalDec,
              lotNumber: finalLot,
              expiryDate: line.expiryDate,
              presentationId: line.presentationId,
              presentationName: line.presentationName,
              conversionFactor: new Prisma.Decimal(line.conversionFactor),
            },
          });

          if (line.product.trackStock && line.isTracked) {
            const freshProdBefore = await tx.product.findUniqueOrThrow({
              where: { id: line.productId },
              select: { stock: true },
            });
            const stockBefore = round3(Number(freshProdBefore.stock));

            let batch;
            let currentLot = finalLot!;
            let autoSuffix = 1;
            while (true) {
              try {
                batch = await this.batchesService.receive(tx, {
                  businessId,
                  productId: line.productId,
                  batchNumber: currentLot,
                  expiryDate: line.expiryDate,
                  qty: line.baseQty,
                  cost: Number(line.baseUnitCostDec),
                  purchaseItemId: createdItem.id,
                });
                break;
              } catch (err: any) {
                if (isAutoGenerated && err?.code === 'P2002' && autoSuffix < 100) {
                  autoSuffix++;
                  const basePrefix = this.generateBatchBasePrefix(
                    dto.purchaseDate || nextPurchaseDate,
                  );
                  currentLot = `${basePrefix}-${autoSuffix}`;
                  await tx.purchaseItem.update({
                    where: { id: createdItem.id },
                    data: { lotNumber: currentLot },
                  });
                  continue;
                }
                throw err;
              }
            }

            const freshProdAfter = await tx.product.findUniqueOrThrow({
              where: { id: line.productId },
              select: { stock: true },
            });
            await tx.stockMovement.create({
              data: {
                businessId,
                productId: line.productId,
                userId,
                type: StockMovementType.CORRECCION_COMPRA,
                quantity: line.baseQty,
                stockBefore,
                stockAfter: round3(Number(freshProdAfter.stock)),
                cost: line.baseUnitCostDec,
                concept: revConceptPrefix,
                reference: purchase.id,
                batchId: batch.id,
              },
            });
          }
        }

        // 11d. Ajustes de stock para productos SIN lotes (1 movimiento limpio por producto afectado)
        const latestBaseCostByProduct = new Map<string, Prisma.Decimal>();
        const explicitPriceUpdateByProduct = new Map<
          string,
          { updatePrice: boolean; newPrice?: number }
        >();
        for (const line of incomingLines) {
          latestBaseCostByProduct.set(line.productId, line.baseUnitCostDec);
          if (line.updatePrice) {
            explicitPriceUpdateByProduct.set(line.productId, {
              updatePrice: true,
              newPrice: line.newPrice,
            });
          }
        }

        for (const [pid, netDelta] of nonBatchDeltaByProduct.entries()) {
          if (netDelta === 0) continue;
          const freshProd = await tx.product.findUniqueOrThrow({
            where: { id: pid },
            select: { stock: true, cost: true },
          });
          const stockBefore = round3(Number(freshProd.stock));
          const stockAfter = round3(stockBefore + netDelta);

          await tx.product.update({
            where: { id: pid },
            data: { stock: { increment: netDelta } },
          });

          const movCost =
            latestBaseCostByProduct.get(pid) ??
            (freshProd.cost != null ? new Prisma.Decimal(freshProd.cost.toString()) : null);

          await tx.stockMovement.create({
            data: {
              businessId,
              productId: pid,
              userId,
              type: StockMovementType.CORRECCION_COMPRA,
              quantity: netDelta,
              stockBefore,
              stockAfter,
              cost: movCost,
              concept: revConceptPrefix,
              reference: purchase.id,
              batchId: null,
            },
          });
        }

        // 12. Recalcular último costo de cada producto afectado (preservando el oldCost ORIGINAL previo a la compra)
        const incomingProductIds = new Set(incomingLines.map((l) => l.productId));

        for (const pid of allProductIds) {
          const prod = productMap.get(pid)!;
          const [lastCostHistory, firstPurchaseCostHistory] = await Promise.all([
            tx.productCostHistory.findFirst({
              where: { productId: pid },
              orderBy: { date: 'desc' },
            }),
            tx.productCostHistory.findFirst({
              where: { productId: pid, purchaseId: purchase.id },
              orderBy: { date: 'asc' },
            }),
          ]);

          const nextHistoryDate = new Date(
            Math.max(Date.now(), (lastCostHistory?.date?.getTime() || 0) + 1),
          );

          if (incomingProductIds.has(pid)) {
            const newBaseCostDec = latestBaseCostByProduct.get(pid)!;
            const newBaseCostNum = Number(newBaseCostDec);
            const wasInOriginal = originalProductIds.has(pid);
            const hasLaterOtherPurchase =
              Boolean(lastCostHistory) &&
              lastCostHistory!.purchaseId !== purchase.id &&
              (wasInOriginal || lastCostHistory!.date > purchase.purchaseDate);

            const priceReq = explicitPriceUpdateByProduct.get(pid);
            let newCalculatedPrice: number | null = null;
            if (priceReq?.updatePrice) {
              const effectiveMarkup =
                prod.markupPct != null ? prod.markupPct : business?.defaultMarkupPct;
              if (priceReq.newPrice != null && Number(priceReq.newPrice) >= 0) {
                newCalculatedPrice = Number(priceReq.newPrice);
              } else if (effectiveMarkup != null) {
                newCalculatedPrice =
                  Math.round(newBaseCostNum * (1 + effectiveMarkup / 100) * 100) / 100;
              }
            }

            if (!hasLaterOtherPurchase) {
              const currentCostNum = prod.cost != null ? Number(prod.cost) : null;
              const costChanged =
                currentCostNum === null || Math.abs(currentCostNum - newBaseCostNum) > 0.00005;

              if (costChanged || newCalculatedPrice !== null) {
                await tx.product.update({
                  where: { id: pid },
                  data: {
                    ...(costChanged ? { cost: newBaseCostNum } : {}),
                    ...(newCalculatedPrice !== null ? { price: newCalculatedPrice } : {}),
                  },
                });
              }

              if (costChanged) {
                // Guardar como oldCost el costo ORIGINAL de antes de esta compra (para que anular vuelva a A)
                const originalPrePurchaseOldCost = firstPurchaseCostHistory
                  ? firstPurchaseCostHistory.oldCost
                  : prod.cost != null
                    ? new Prisma.Decimal(prod.cost.toString())
                    : null;

                await tx.productCostHistory.create({
                  data: {
                    businessId,
                    productId: pid,
                    oldCost: originalPrePurchaseOldCost,
                    newCost: newBaseCostDec,
                    purchaseId: purchase.id,
                    date: nextHistoryDate,
                    reason: `Corrección compra ${nextInvoiceNumber || purchase.id} (rev ${nextRevision})`,
                  },
                });
              }

              if (newCalculatedPrice !== null && newCalculatedPrice !== prod.price) {
                await this.auditService.record(
                  {
                    businessId,
                    userId,
                    userRole,
                    action: 'PRODUCT_PRICE_UPDATED',
                    entityType: 'Product',
                    entityId: pid,
                    before: { price: prod.price, cost: currentCostNum },
                    after: { price: newCalculatedPrice, cost: newBaseCostNum },
                    reason: `Actualización de precio por corrección compra ${nextInvoiceNumber || purchase.id} (rev ${nextRevision})`,
                  },
                  tx,
                );
              }
            } else if (newCalculatedPrice !== null && newCalculatedPrice !== prod.price) {
              await tx.product.update({
                where: { id: pid },
                data: { price: newCalculatedPrice },
              });
            }
          } else {
            // Producto eliminado de la compra: si esta compra era el último costo, revertir al costo original previo
            if (lastCostHistory && lastCostHistory.purchaseId === purchase.id) {
              const originalOldCost = firstPurchaseCostHistory?.oldCost ?? lastCostHistory.oldCost;
              if (originalOldCost !== null) {
                await tx.product.update({
                  where: { id: pid },
                  data: { cost: Number(originalOldCost) },
                });
                await tx.productCostHistory.create({
                  data: {
                    businessId,
                    productId: pid,
                    oldCost: lastCostHistory.newCost,
                    newCost: originalOldCost,
                    purchaseId: purchase.id,
                    date: nextHistoryDate,
                    reason: `Reversión costo por eliminación en corrección compra ${nextInvoiceNumber || purchase.id} (rev ${nextRevision})`,
                  },
                });
              }
            }
          }
        }

        // 380a: Recalcular padres SERVICE/CHARGED y COMBO/SUM afectados en la misma transacción
        if (allProductIds.length > 0) {
          await recalculateDependentParentsForComponents(tx, businessId, allProductIds);
        }

        // 13. Ajustar cuenta por pagar en compras a crédito (nunca tocar SupplierPayment, CashMovement ni cierres)
        if (isCredit && purchase.payableAccount) {
          const newBalance = newTotalDec.minus(paidTotalDec).toDecimalPlaces(2);
          const newPayableStatus = newBalance.eq(0)
            ? PayableAccountStatus.PAID
            : paidTotalDec.gt(0)
              ? PayableAccountStatus.PARTIALLY_PAID
              : PayableAccountStatus.PENDING;

          await tx.payableAccount.update({
            where: { id: purchase.payableAccount.id },
            data: {
              supplierId: nextSupplierId!,
              originalAmount: newTotalDec,
              balance: newBalance,
              status: newPayableStatus,
              ...(nextDueDate ? { dueDate: nextDueDate } : {}),
              notes: nextNotes,
            },
          });
        }

        // 14. Actualizar cabecera de la compra y guardar revisión
        const now = new Date();
        const savedPurchase = await tx.purchase.update({
          where: { id: purchase.id },
          data: {
            supplierId: nextSupplierId,
            invoiceNumber: nextInvoiceNumber,
            purchaseDate: nextPurchaseDate,
            notes: nextNotes,
            total: newTotalDec,
            revision: nextRevision,
            correctedAt: now,
            correctedById: userId,
            lastCorrectionReason: reason,
          },
          include: {
            supplier: true,
            createdBy: { select: { id: true, name: true, email: true } },
            correctedBy: { select: { id: true, name: true, email: true } },
            voidedBy: { select: { id: true, name: true, email: true } },
            items: { include: { product: true }, orderBy: { createdAt: 'asc' } },
            payableAccount: {
              include: {
                payments: {
                  include: {
                    paidByUser: { select: { id: true, name: true } },
                  },
                },
              },
            },
          },
        });

        await tx.purchaseRevision.create({
          data: {
            businessId,
            purchaseId: purchase.id,
            revisionNumber: nextRevision,
            reason,
            correctedById: userId,
            correctedByName: actorName,
            previousSnapshot: previousSnapshot as any,
            changesSummary: changesSummary as any,
          },
        });

        await this.auditService.record(
          {
            businessId,
            userId,
            userRole,
            action: 'PURCHASE_CORRECTED',
            entityType: 'Purchase',
            entityId: purchase.id,
            reason,
            before: {
              revision: purchase.revision || 0,
              total: previousSnapshot.total,
              itemsCount: purchase.items.length,
            },
            after: {
              purchaseId: purchase.id,
              revisionNumber: nextRevision,
              reason,
              total: Number(newTotalDec),
              itemsCount: incomingLines.length,
            },
          },
          tx as any,
        );

        return { updatedPurchase: savedPurchase, duplicateInvoiceWarning: dupWarning };
      },
    );

    this.logger.log(
      `[correctPurchase] Compra corregida: id=${id} rev=${updatedPurchase.revision} total=${Number(updatedPurchase.total).toFixed(2)}`,
    );
    const formatted = this.formatPurchase(updatedPurchase);
    return duplicateInvoiceWarning
      ? { ...formatted, duplicateInvoiceWarning }
      : formatted;
  }

  async voidPurchase(id: string, businessId: string, userId: string, dto: VoidPurchaseDto) {
    if (!dto.reason || !dto.reason.trim()) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'VOID_REASON_REQUIRED',
        message: {
          code: 'VOID_REASON_REQUIRED',
          message: 'El motivo de anulación es obligatorio.',
        },
      });
    }

    const policies = await this.policiesService.get(businessId);

    const result = await this.prisma.$transaction(async (tx) => {
      // Lock purchase row
      await tx.$queryRaw`SELECT id FROM pos_purchases WHERE id = ${id} FOR UPDATE`;
      const purchase = await tx.purchase.findFirst({
        where: { id, businessId },
        include: {
          items: { include: { product: true } },
        },
      });

      if (!purchase) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'PURCHASE_NOT_FOUND',
          message: {
            code: 'PURCHASE_NOT_FOUND',
            message: 'Compra no encontrada.',
          },
        });
      }

      if (purchase.status === PurchaseStatus.VOIDED) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'PURCHASE_ALREADY_VOIDED',
          message: {
            code: 'PURCHASE_ALREADY_VOIDED',
            message: 'Esta compra ya fue anulada previamente.',
          },
        });
      }

      // Check if purchase has an associated payable account
      const payable = await tx.payableAccount.findUnique({
        where: { purchaseId: id },
        include: {
          payments: {
            where: { isVoided: false },
          },
        },
      });

      if (payable) {
        if (payable.payments.length > 0) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: 'PURCHASE_HAS_ACTIVE_PAYMENTS',
            message: 'No se puede anular una compra con abonos activos en cuentas por pagar. Anule los abonos primero.',
          });
        }

        await tx.payableAccount.update({
          where: { id: payable.id },
          data: {
            status: PayableAccountStatus.CANCELLED,
          },
        });
      }

      // Check negative stock constraints for tracked items (acumulando cantidad base por producto)
      const voidRevertByProduct = new Map<string, { product: any; totalRevertBaseQty: number }>();
      for (const item of purchase.items) {
        await tx.$queryRaw`SELECT id FROM pos_products WHERE id = ${item.productId} FOR UPDATE`;
        const product = await tx.product.findUniqueOrThrow({ where: { id: item.productId } });
        if (product.trackStock) {
          const factor = (item as any).conversionFactor != null ? Number((item as any).conversionFactor) : 1;
          const baseQty = round3(Number(item.quantity) * factor);
          const existingEntry = voidRevertByProduct.get(product.id);
          if (existingEntry) {
            existingEntry.totalRevertBaseQty = round3(existingEntry.totalRevertBaseQty + baseQty);
          } else {
            voidRevertByProduct.set(product.id, { product, totalRevertBaseQty: baseQty });
          }
        }
      }

      for (const { product, totalRevertBaseQty } of voidRevertByProduct.values()) {
        const currentStock = Number(product.stock);
        const resultingStock = round3(currentStock - totalRevertBaseQty);
        if (resultingStock < 0 && !policies.allowNegativeStock) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: 'PURCHASE_VOID_INSUFFICIENT_STOCK',
            message: {
              code: 'PURCHASE_VOID_INSUFFICIENT_STOCK',
              message: `No se puede anular la compra: el stock de "${product.name}" quedaría en ${resultingStock} (disponible actual: ${currentStock}, a revertir: ${totalRevertBaseQty}).`,
              productId: product.id,
              productName: product.name,
              currentStock,
              revertQuantity: totalRevertBaseQty,
              resultingStock,
            },
          });
        }
      }

      const business = await tx.business.findUnique({
        where: { id: purchase.businessId },
        select: { id: true, tracksBatches: true },
      });

      // Revert stock and handle cost history (cantidad base)
      for (const item of purchase.items) {
        const product = await tx.product.findUniqueOrThrow({ where: { id: item.productId } });
        const factor = (item as any).conversionFactor != null ? Number((item as any).conversionFactor) : 1;
        const qty = round3(Number(item.quantity) * factor);
        const stockBefore = Number(product.stock);
        const stockAfter = round3(stockBefore - qty);
        const isTracked = this.batchesService.isTracked(business, product);

        let batchIdForMovement: string | null = null;

        if (product.trackStock) {
          if (isTracked) {
            const batch = (await tx.productBatch.findFirst({
              where: { businessId: purchase.businessId, productId: product.id, purchaseItemId: item.id },
            })) || (item.lotNumber ? await tx.productBatch.findFirst({
              where: { businessId: purchase.businessId, productId: product.id, batchNumber: item.lotNumber },
            }) : null);

            if (batch) {
              batchIdForMovement = batch.id;
              if (Number(batch.quantity) < qty) {
                throw new BadRequestException(
                  `No se puede anular la compra: el lote "${batch.batchNumber}" ya tiene unidades vendidas (disponible en lote: ${batch.quantity}, comprado: ${qty})`,
                );
              }
              await tx.productBatch.update({
                where: { id: batch.id },
                data: { quantity: { decrement: qty } },
              });
              await this.batchesService.syncProductStock(tx, product.id);
            } else {
              await this.batchesService.adjust(tx, {
                businessId: purchase.businessId,
                productId: product.id,
                delta: -qty,
              });
            }
          } else {
            await tx.product.update({
              where: { id: product.id },
              data: { stock: { decrement: qty } },
            });
          }

          await tx.stockMovement.create({
            data: {
              businessId,
              productId: product.id,
              userId,
              type: StockMovementType.AJUSTE,
              quantity: -qty,
              stockBefore,
              stockAfter,
              cost: product.cost != null ? new Prisma.Decimal(product.cost.toString()) : null,
              concept: (item as any).presentationName
                ? `Anulación compra ${purchase.invoiceNumber || purchase.id} (${item.quantity} × ${(item as any).presentationName}): ${dto.reason.trim()}`
                : `Anulación compra ${purchase.invoiceNumber || purchase.id}: ${dto.reason.trim()}`,
              reference: purchase.id,
              batchId: batchIdForMovement,
            },
          });
        }

        // Cost reversion: only revert to oldCost if this purchase was the last cost change
        const lastCostHistory = await tx.productCostHistory.findFirst({
          where: { productId: product.id },
          orderBy: { date: 'desc' },
        });

        if (lastCostHistory && lastCostHistory.purchaseId === purchase.id && lastCostHistory.oldCost !== null) {
          await tx.product.update({
            where: { id: product.id },
            data: { cost: Number(lastCostHistory.oldCost) },
          });

          await tx.productCostHistory.create({
            data: {
              businessId,
              productId: product.id,
              oldCost: lastCostHistory.newCost,
              newCost: lastCostHistory.oldCost,
              purchaseId: purchase.id,
              reason: `Reversión costo por anulación compra ${purchase.invoiceNumber || purchase.id}`,
            },
          });
        }
      }

      const updated = await tx.purchase.update({
        where: { id: purchase.id },
        data: {
          status: PurchaseStatus.VOIDED,
          voidedAt: new Date(),
          voidedById: userId,
          voidReason: dto.reason.trim(),
        },
        include: {
          supplier: true,
          createdBy: { select: { id: true, name: true, email: true } },
          correctedBy: { select: { id: true, name: true, email: true } },
          voidedBy: { select: { id: true, name: true, email: true } },
          items: { include: { product: true } },
          payableAccount: {
            include: {
              payments: {
                include: {
                  paidByUser: { select: { id: true, name: true } },
                },
              },
            },
          },
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId,
          userRole: UserRole.ENCARGADO,
          action: 'PURCHASE_VOIDED',
          entityType: 'Purchase',
          entityId: purchase.id,
          reason: dto.reason.trim(),
          before: { status: purchase.status },
          after: { status: PurchaseStatus.VOIDED, voidReason: dto.reason.trim() },
        },
        tx as any,
      );

      return updated;
    });

    this.logger.log(`[voidPurchase] Compra anulada: id=${id} businessId=${businessId}`);
    return this.formatPurchase(result);
  }

  async findAll(
    businessId: string,
    filters?: {
      from?: string;
      to?: string;
      supplierId?: string;
      status?: string;
      page?: number;
      limit?: number;
    },
  ) {
    const where: any = { businessId };
    if (filters?.supplierId) where.supplierId = filters.supplierId;
    if (filters?.status) where.status = filters.status;

    if (filters?.from || filters?.to) {
      where.purchaseDate = buildBusinessDateRange(filters.from, filters.to);
    }

    const page = Math.max(1, Number(filters?.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(filters?.limit) || 20));
    const skip = (page - 1) * limit;

    const [total, purchases] = await Promise.all([
      this.prisma.purchase.count({ where }),
      this.prisma.purchase.findMany({
        where,
        skip,
        take: limit,
        orderBy: { purchaseDate: 'desc' },
        include: {
          supplier: true,
          createdBy: { select: { id: true, name: true, email: true } },
          correctedBy: { select: { id: true, name: true, email: true } },
          voidedBy: { select: { id: true, name: true, email: true } },
          items: { include: { product: true } },
          payableAccount: {
            include: {
              payments: {
                include: {
                  paidByUser: { select: { id: true, name: true } },
                },
              },
            },
          },
        },
      }),
    ]);

    return {
      data: purchases.map((p) => this.formatPurchase(p)),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(id: string, businessId: string) {
    const purchase = await this.prisma.purchase.findFirst({
      where: { id, businessId },
      include: {
        supplier: true,
        createdBy: { select: { id: true, name: true, email: true } },
        correctedBy: { select: { id: true, name: true, email: true } },
        voidedBy: { select: { id: true, name: true, email: true } },
        items: { include: { product: true } },
        payableAccount: {
          include: {
            payments: {
              include: {
                paidByUser: { select: { id: true, name: true } },
              },
            },
          },
        },
      },
    });

    if (!purchase) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'PURCHASE_NOT_FOUND',
        message: {
          code: 'PURCHASE_NOT_FOUND',
          message: 'Compra no encontrada.',
        },
      });
    }

    return this.formatPurchase(purchase);
  }

  private generateBatchBasePrefix(purchaseDate: Date | string | null | undefined): string {
    if (typeof purchaseDate === 'string' && purchaseDate.trim()) {
      const trimmed = purchaseDate.trim();
      const matchYMD = trimmed.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
      if (matchYMD) {
        const yy = matchYMD[1].slice(2);
        const mm = matchYMD[2].padStart(2, '0');
        const dd = matchYMD[3].padStart(2, '0');
        return `L-${yy}${mm}${dd}`;
      }
      const matchDMY = trimmed.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})/);
      if (matchDMY) {
        const yy = matchDMY[3].slice(2);
        const mm = matchDMY[2].padStart(2, '0');
        const dd = matchDMY[1].padStart(2, '0');
        return `L-${yy}${mm}${dd}`;
      }
    }

    const d = purchaseDate instanceof Date ? purchaseDate : (purchaseDate ? new Date(purchaseDate) : new Date());
    const validDate = isNaN(d.getTime()) ? new Date() : d;
    const iso = validDate.toISOString().slice(0, 10);
    const yy = iso.slice(2, 4);
    const mm = iso.slice(5, 7);
    const dd = iso.slice(8, 10);
    return `L-${yy}${mm}${dd}`;
  }

  private async resolveAutoBatchNumber(
    tx: Prisma.TransactionClient,
    businessId: string,
    productId: string,
    basePrefix: string,
    assignedInPurchase: Set<string>,
  ): Promise<string> {
    const existingBatches = await tx.productBatch.findMany({
      where: {
        businessId,
        productId,
        batchNumber: {
          startsWith: basePrefix,
        },
      },
      select: { batchNumber: true },
    });

    const takenNumbers = new Set<string>(existingBatches.map((b) => b.batchNumber));
    for (const num of assignedInPurchase) {
      takenNumbers.add(num);
    }

    if (!takenNumbers.has(basePrefix)) {
      assignedInPurchase.add(basePrefix);
      return basePrefix;
    }

    let suffix = 2;
    while (true) {
      const candidate = `${basePrefix}-${suffix}`;
      if (!takenNumbers.has(candidate)) {
        assignedInPurchase.add(candidate);
        return candidate;
      }
      suffix++;
    }
  }

  private formatPurchase(purchase: any) {
    return {
      ...purchase,
      revision: purchase.revision ?? 0,
      correctedAt: purchase.correctedAt ?? null,
      correctedById: purchase.correctedById ?? null,
      correctedByName: purchase.correctedBy?.name ?? purchase.correctedBy?.email ?? null,
      lastCorrectionReason: purchase.lastCorrectionReason ?? null,
      total: Number(new Prisma.Decimal(purchase.total != null ? purchase.total.toString() : 0).toDecimalPlaces(2)),
      items: (purchase.items || []).map((i: any) => ({
        ...i,
        quantity: Number(i.quantity),
        unitCost: Number(new Prisma.Decimal(i.unitCost != null ? i.unitCost.toString() : 0).toDecimalPlaces(2)),
        subtotal: Number(new Prisma.Decimal(i.subtotal != null ? i.subtotal.toString() : 0).toDecimalPlaces(2)),
        batchNumber: i.lotNumber ?? null,
        presentationId: i.presentationId ?? null,
        presentationName: i.presentationName ?? null,
        conversionFactor: i.conversionFactor != null ? Number(i.conversionFactor) : 1,
      })),
      payableAccount: purchase.payableAccount
        ? {
            ...purchase.payableAccount,
            originalAmount: Number(new Prisma.Decimal(purchase.payableAccount.originalAmount != null ? purchase.payableAccount.originalAmount.toString() : 0).toDecimalPlaces(2)),
            balance: Number(new Prisma.Decimal(purchase.payableAccount.balance != null ? purchase.payableAccount.balance.toString() : 0).toDecimalPlaces(2)),
            payments: (purchase.payableAccount.payments || []).map((p: any) => ({
              ...p,
              amount: Number(new Prisma.Decimal(p.amount != null ? p.amount.toString() : 0).toDecimalPlaces(2)),
              paidBy: p.paidByUser,
            })),
          }
        : null,
    };
  }

  async applyPriceUpdates(
    purchaseId: string,
    businessId: string,
    userId: string,
    userRole: string,
    dto: ApplyPurchasePriceUpdatesDto,
  ) {
    const purchase = await this.prisma.purchase.findFirst({
      where: { id: purchaseId, businessId },
      include: {
        items: {
          include: {
            product: true,
          },
        },
      },
    });

    if (!purchase) {
      throw new NotFoundException('Compra no encontrada');
    }

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { defaultMarkupPct: true },
    });

    const results: Array<{ productId: string; productName: string; oldPrice: number; newPrice: number; markupPct: number | null }> = [];

    await this.prisma.$transaction(async (tx) => {
      for (const item of purchase.items) {
        if (!item.product) continue;
        const requested = dto.items?.find((i) => i.productId === item.productId);
        if (dto.items && dto.items.length > 0 && !requested) {
          continue;
        }

        const product = item.product;
        const effectiveMarkup = requested?.markupPct ?? product.markupPct ?? business?.defaultMarkupPct ?? null;
        let newPrice: number | null = null;

        if (requested?.newPrice != null && requested.newPrice >= 0) {
          newPrice = Number(requested.newPrice);
        } else if (effectiveMarkup != null) {
          const factor = (item as any).conversionFactor != null ? Number((item as any).conversionFactor) : 1;
          const cost = Number(item.unitCost) / (factor || 1);
          newPrice = Math.round(cost * (1 + effectiveMarkup / 100) * 100) / 100;
        }

        if (newPrice != null && newPrice !== product.price) {
          await tx.product.update({
            where: { id: product.id },
            data: {
              price: newPrice,
              ...(requested?.markupPct != null && { markupPct: requested.markupPct }),
            },
          });

          const factor = (item as any).conversionFactor != null ? Number((item as any).conversionFactor) : 1;
          const baseItemCost = Number(item.unitCost) / (factor || 1);

          await this.auditService.record(
            {
              businessId,
              userId,
              userRole,
              action: 'PRODUCT_PRICE_UPDATED',
              entityType: 'Product',
              entityId: product.id,
              before: { price: product.price, cost: product.cost },
              after: { price: newPrice, cost: baseItemCost, markupPct: effectiveMarkup },
              reason: `Actualización de precio posterior a compra factura ${purchase.invoiceNumber || purchase.id}`,
            },
            tx,
          );

          results.push({
            productId: product.id,
            productName: product.name,
            oldPrice: product.price,
            newPrice,
            markupPct: effectiveMarkup,
          });
        }
      }

      if (results.length > 0) {
        await recalculateDependentParentsForComponents(
          tx,
          businessId,
          results.map((r) => r.productId),
        );
      }
    });

    return {
      updatedCount: results.length,
      updatedProducts: results,
    };
  }
}

