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
import {
  isWebClientPlatform,
  NON_WEB_REGISTER_SOURCE_WHERE,
} from '../cash-register/cash-register-platform.util';
import { PackagingSuggestionDto } from './dto/packaging-suggestion.dto';
import { PackagingLevelInputDto } from './dto/create-purchase.dto';
import { normalizePurchaseInvoiceNumber } from './purchase-invoice.util';
import {
  hasAnyPurchaseFinancialFields,
  resolvePurchaseFinancials,
  ResolvedPurchaseFinancials,
} from './purchase-financials.util';
import { roundUpSuggestedPrice } from '../../../common/utils/suggested-price.util';
import { normalizeSupplierCode } from './ai/invoice-matcher.util';
import {
  computeFactorFromLevels,
  computePresentationSuggestedPrice,
  normalizePackagingName,
  normalizeStoredPackagingLevels,
  PackagingAlert,
  PackagingMemoryEntry,
  PackagingProposal,
  resolvePackagingProposalAndAlert,
  StoredPackagingLevel,
} from './ai/invoice-packaging.util';
import {
  MAX_SELLABLE_PRESENTATIONS_PER_PRODUCT,
  MAX_TOTAL_PRESENTATIONS_PER_PRODUCT,
} from '../products/product-presentations.service';
import { SharedCatalogService } from '../shared-catalog/shared-catalog.service';
import { buildBusinessDateRange } from '../../../common/utils/date.util';
import {
  parseAndValidateDateInRange,
  parseAndValidateExpiryDate,
} from '../../../common/utils/expiry-date.util';
import { validateProductQuantity, round3 } from '../products/product-unit.util';

export interface PresentationPriceSuggestionItem {
  presentationId: string | null;
  name: string;
  factor: number;
  isNew: boolean;
  sellEnabled: boolean;
  previousCost: number | null;
  newCost: number;
  currentPrice: number | null;
  suggestedPrice: number | null;
}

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
  /** 390c: Precios sugeridos por presentación (solo presente cuando el producto tiene presentaciones relevantes) */
  presentations?: PresentationPriceSuggestionItem[];
}

export interface PurchasePriceSuggestions {
  sameSupplier: PurchasePriceSuggestionItem[];
  otherSupplier: PurchasePriceSuggestionItem[];
  general: PurchasePriceSuggestionItem[];
}

/**
 * 386b / 393b — Fórmula estándar del API para precio sugerido por margen configurado
 * (redondeado hacia arriba: a media córdoba si < 5, o a córdoba entero si >= 5).
 */
export function calculatePriceFromMarkup(cost: number, markupPct: number): number {
  return roundUpSuggestedPrice(cost * (1 + markupPct / 100));
}

export interface PriceSuggestionCandidate {
  productId: string;
  name: string;
  sku: string | null;
  newCost: number;
  currentPrice: number;
  effectiveMarkup: number | null;
  presentations?: PresentationPriceSuggestionItem[];
  hasNewSellablePresentations?: boolean;
}

/**
 * 386e / 390c — Lógica pura compartida por buildPurchasePriceSuggestions (#386b)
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
    const hasNewSellable = Boolean(cand.hasNewSellablePresentations);
    const hasPresentations = Boolean(cand.presentations && cand.presentations.length > 0);
    const suggestedPrice =
      cand.effectiveMarkup != null && Number.isFinite(cand.effectiveMarkup)
        ? calculatePriceFromMarkup(cand.newCost, cand.effectiveMarkup)
        : cand.currentPrice;

    const presField = hasPresentations ? { presentations: cand.presentations } : {};

    if (hasSupplier) {
      if (sameSupplierCostByProduct.has(cand.productId)) {
        const previousCost = sameSupplierCostByProduct.get(cand.productId)!;
        const costChanged = Math.abs(cand.newCost - previousCost) >= 0.005;
        if (!costChanged && !hasNewSellable) {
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
          comparisonLabel: costChanged
            ? `Antes con ${supplierName}: ${currencySymbol}${previousCost.toFixed(2)}`
            : `Nuevas presentaciones con ${supplierName}`,
          ...presField,
        });
      } else {
        const previousCost = oldCostByProduct.get(cand.productId) ?? null;
        const costChanged =
          previousCost != null && Math.abs(cand.newCost - previousCost) >= 0.005;
        if (!costChanged && !hasNewSellable) {
          continue;
        }
        const effectivePrevCost = previousCost ?? cand.newCost;
        const costChangePercent =
          effectivePrevCost > 0
            ? Math.round(((cand.newCost - effectivePrevCost) / effectivePrevCost) * 1000) / 10
            : null;
        const prevSupplierName = lastAnySupplierByProduct.get(cand.productId) ?? null;
        const comparisonLabel = !costChanged
          ? 'Nuevas presentaciones en esta compra'
          : prevSupplierName
            ? `Costo anterior de otro proveedor: ${prevSupplierName}`
            : 'Costo anterior del catálogo';

        otherSupplier.push({
          productId: cand.productId,
          name: cand.name,
          sku: cand.sku,
          previousCost: effectivePrevCost,
          newCost: cand.newCost,
          costChangePercent,
          currentPrice: cand.currentPrice,
          suggestedPrice,
          previousSupplierName: prevSupplierName,
          comparisonLabel,
          ...presField,
        });
      }
    } else {
      const previousCost = oldCostByProduct.get(cand.productId) ?? null;
      const costChanged =
        previousCost != null && Math.abs(cand.newCost - previousCost) >= 0.005;
      if (!costChanged && !hasNewSellable) {
        continue;
      }
      const effectivePrevCost = previousCost ?? cand.newCost;
      const costChangePercent =
        effectivePrevCost > 0
          ? Math.round(((cand.newCost - effectivePrevCost) / effectivePrevCost) * 1000) / 10
          : null;
      const prevSupplierName = lastAnySupplierByProduct.get(cand.productId) ?? null;

      general.push({
        productId: cand.productId,
        name: cand.name,
        sku: cand.sku,
        previousCost: effectivePrevCost,
        newCost: cand.newCost,
        costChangePercent,
        currentPrice: cand.currentPrice,
        suggestedPrice,
        previousSupplierName: prevSupplierName,
        comparisonLabel: costChanged
          ? `Costo anterior: ${currencySymbol}${effectivePrevCost.toFixed(2)}`
          : 'Nuevas presentaciones en esta compra',
        ...presField,
      });
    }
  }

  return { sameSupplier, otherSupplier, general };
}
import { assertNotVariantParent } from '../products/variant.utils';

import { BatchesService } from '../batches/batches.service';
import { WarehousesService } from '../warehouses/warehouses.service';
import { ProductsService } from '../products/products.service';
import { ResolvedUserPermissionsContext } from '../../../common/utils/user-permissions.util';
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
    private readonly sharedCatalogService: SharedCatalogService,
    private readonly warehousesService: WarehousesService,
    private readonly productsService: ProductsService,
  ) {}

  async create(
    dto: CreatePurchaseDto,
    businessId: string,
    userId: string,
    clientInfo?: {
      deviceId?: string;
      clientPlatform?: string;
      userRole?: UserRole;
      userPermissions?: ResolvedUserPermissionsContext;
    },
  ) {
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

    // 476a: Validar que cada línea tenga productId O newProduct (no ambos, no ninguno),
    // permisos de creación en catálogo si hay productos nuevos, y duplicados entre líneas.
    const hasNewProducts = dto.items.some((it) => Boolean(it.newProduct));
    if (hasNewProducts) {
      const perms = clientInfo?.userPermissions;
      if (perms?.enabled) {
        if (perms.effective.modules.catalog !== 'EDIT') {
          throw new ForbiddenException({
            statusCode: 403,
            error: 'Forbidden',
            code: 'CATALOG_CREATE_PERMISSION_REQUIRED',
            message: 'No tenés permiso para crear productos en el catálogo.',
          });
        }
      } else if (
        clientInfo?.userRole &&
        clientInfo.userRole !== UserRole.ENCARGADO &&
        clientInfo.userRole !== UserRole.SUPERADMIN
      ) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'CATALOG_CREATE_PERMISSION_REQUIRED',
          message: 'No tenés permiso para crear productos en el catálogo.',
        });
      }
    }

    const seenNewBarcodes = new Map<string, number>();
    const seenNewSkus = new Map<string, number>();
    for (let idx = 0; idx < dto.items.length; idx++) {
      const item = dto.items[idx];
      const lineNum = idx + 1;
      const hasId = Boolean(item.productId && item.productId.trim());
      const hasNew = Boolean(item.newProduct);
      if (!hasId && !hasNew) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'PURCHASE_ITEM_PRODUCT_REQUIRED',
          lineNumber: lineNum,
          message: `Línea ${lineNum}: debés indicar un producto existente o los datos del producto nuevo.`,
        });
      }
      if (hasId && hasNew) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'PURCHASE_ITEM_PRODUCT_CONFLICT',
          lineNumber: lineNum,
          message: `Línea ${lineNum}: no podés enviar productId y newProduct al mismo tiempo.`,
        });
      }
      if (hasNew && item.newProduct) {
        const bc = item.newProduct.barcode ? String(item.newProduct.barcode).trim() : '';
        if (bc) {
          const prevLine = seenNewBarcodes.get(bc);
          if (prevLine !== undefined) {
            throw new ConflictException({
              statusCode: 409,
              error: 'Conflict',
              code: 'DUPLICATE_BARCODE_IN_PURCHASE',
              lineNumber: lineNum,
              duplicateOfLine: prevLine,
              message: `Línea ${lineNum}: el código de barras "${bc}" está repetido con la línea ${prevLine}.`,
            });
          }
          seenNewBarcodes.set(bc, lineNum);
        }
        const sku = item.newProduct.sku ? String(item.newProduct.sku).trim() : '';
        if (sku) {
          const prevLine = seenNewSkus.get(sku);
          if (prevLine !== undefined) {
            throw new ConflictException({
              statusCode: 409,
              error: 'Conflict',
              code: 'DUPLICATE_SKU_IN_PURCHASE',
              lineNumber: lineNum,
              duplicateOfLine: prevLine,
              message: `Línea ${lineNum}: el SKU "${sku}" está repetido con la línea ${prevLine}.`,
            });
          }
          seenNewSkus.set(sku, lineNum);
        }
      }
      if (Array.isArray(item.packagingLevels)) {
        for (const lvl of item.packagingLevels) {
          const lvlBc = lvl?.barcode ? String(lvl.barcode).trim() : '';
          if (lvlBc) {
            const prevLine = seenNewBarcodes.get(lvlBc);
            if (prevLine !== undefined) {
              throw new ConflictException({
                statusCode: 409,
                error: 'Conflict',
                code: 'DUPLICATE_BARCODE_IN_PURCHASE',
                lineNumber: lineNum,
                duplicateOfLine: prevLine,
                message: `Línea ${lineNum}: el código de barras "${lvlBc}" está repetido con la línea ${prevLine}.`,
              });
            }
            seenNewBarcodes.set(lvlBc, lineNum);
          }
        }
      }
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

    const financials = resolvePurchaseFinancials(dto, dto.items);
    const calculatedTotalDec = financials.totalDec;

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

    const txOutput = await this.prisma.$transaction(async (tx) => {
      let openShift: any = null;
      if (isCredit && deductFromShift && downPaymentDec.gt(0) && downPaymentMethod === PosPaymentMethod.EFECTIVO) {
        const isWeb = isWebClientPlatform(clientInfo?.clientPlatform);
        const cleanDeviceId = clientInfo?.deviceId?.trim() || null;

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
            code: isWeb ? 'NO_OPEN_SHIFT' : 'NO_OPEN_CASH_SHIFT',
            message: 'No hay un turno de caja abierto para registrar la salida de efectivo del anticipo.',
          });
        }
      }

      // 468b: Resolver bodega destino opcional (vacío o bodega principal -> null)
      const resolvedWarehouse = await this.warehousesService.resolveWarehouseForOperation(
        tx,
        businessId,
        dto.warehouseId,
      );
      const isSecondaryWarehouse = Boolean(resolvedWarehouse && !resolvedWarehouse.isMain);
      const purchaseWarehouseId = isSecondaryWarehouse ? resolvedWarehouse!.id : null;

      const purchase = await tx.purchase.create({
        data: {
          businessId,
          warehouseId: purchaseWarehouseId,
          supplierId: dto.supplierId || null,
          invoiceNumber: trimmedInvoice,
          purchaseDate: parsedPurchaseDate ?? new Date(),
          notes: dto.notes ? dto.notes.trim() : null,
          status: PurchaseStatus.RECEIVED,
          total: calculatedTotalDec,
          ...(!financials.isLegacy
            ? {
                subtotal: financials.subtotalDec,
                discountAmount: financials.discountAmountDec,
                discountPct: financials.discountPctDec,
                taxAmount: financials.taxAmountDec,
                taxRate: financials.taxRateDec,
                costIncludesTax: financials.costIncludesTax,
              }
            : {}),
          createdById: userId,
        },
      });

      const business = await tx.business.findUnique({
        where: { id: businessId },
        select: { id: true, tracksBatches: true, autoUpdatePriceOnPurchase: true, defaultMarkupPct: true },
      });

      // 476a: Crear los productos nuevos (con stock = 0) dentro de la misma transacción
      const resolvedProductIds: string[] = new Array(dto.items.length);
      const createdProductsInTx: Array<{
        lineIndex: number;
        id: string;
        name: string;
        sku: string | null;
        barcode: string | null;
        unit: string;
      }> = [];

      for (let itemIdx = 0; itemIdx < dto.items.length; itemIdx++) {
        const item = dto.items[itemIdx];
        if (item.newProduct) {
          const createdProd = await this.productsService.createFromPurchaseInTx(
            tx,
            item.newProduct,
            businessId,
            {
              lineNumber: itemIdx + 1,
              defaultSupplierId: dto.supplierId || null,
              defaultCost: Number(financials.items[itemIdx].effectiveUnitCostDec),
            },
          );
          resolvedProductIds[itemIdx] = createdProd.id;
          createdProductsInTx.push({
            lineIndex: itemIdx,
            id: createdProd.id,
            name: createdProd.name,
            sku: createdProd.sku ?? null,
            barcode: createdProd.barcode ?? null,
            unit: createdProd.unit || 'UND',
          });
        } else {
          resolvedProductIds[itemIdx] = item.productId!.trim();
        }
      }

      // 468b: Bloquear todos los productos en orden ascendente antes de saldos de bodega
      const orderedPurchaseProdIds = Array.from(
        new Set(resolvedProductIds.filter(Boolean)),
      ).sort();
      if (orderedPurchaseProdIds.length > 0) {
        await tx.$executeRaw`
          SELECT "id" FROM "pos_products"
          WHERE "businessId" = ${businessId}
            AND "id" = ANY(${orderedPurchaseProdIds}::text[])
          ORDER BY "id" ASC
          FOR UPDATE;
        `;
      }
      const lockedWhStocks = isSecondaryWarehouse
        ? await this.warehousesService.ensureAndLockWarehouseStocksInTx(
            tx,
            businessId,
            [purchaseWarehouseId!],
            orderedPurchaseProdIds,
          )
        : null;
      const runningWhStockByProd = new Map<string, number>();
      if (lockedWhStocks && purchaseWarehouseId) {
        for (const pid of orderedPurchaseProdIds) {
          const row = lockedWhStocks.get(`${purchaseWarehouseId}:${pid}`);
          runningWhStockByProd.set(pid, row ? row.quantity : 0);
        }
      }

      const assignedBatchesByProduct = new Map<string, Set<string>>();
      const savedPresentations: Array<{
        productId: string;
        presentationId: string;
        name: string;
        factor: number;
        sellEnabled: boolean;
        cost: number;
        price: number;
        action: 'CREATED' | 'UPDATED';
      }> = [];
      const oldPresentationCostById = new Map<string, number | null>();
      const resolvedItemMemory: Array<{
        productId: string;
        supplierCode: string | null;
        presentationId: string | null;
        packagingName: string | null;
        conversionFactor: Prisma.Decimal;
        packagingLevels: StoredPackagingLevel[] | null;
        unitCostDec: Prisma.Decimal;
        baseUnitCostDec: Prisma.Decimal;
      }> = [];

      for (let itemIdx = 0; itemIdx < dto.items.length; itemIdx++) {
        const item = dto.items[itemIdx];
        const targetProductId = resolvedProductIds[itemIdx];
        const product = await tx.product.findFirst({
          where: { id: targetProductId, businessId },
        });

        if (!product) {
          throw new NotFoundException({
            statusCode: 404,
            error: 'Not Found',
            code: 'PRODUCT_NOT_FOUND',
            message: {
              code: 'PRODUCT_NOT_FOUND',
              message: `Producto con ID "${targetProductId}" no encontrado.`,
            },
          });
        }
        assertNotVariantParent(product);

        const isTracked = this.batchesService.isTracked(business, product);

        if (isSecondaryWarehouse) {
          this.warehousesService.assertProductEligibleForSecondaryWarehouse(product);
          if (isTracked) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'BATCH_PRODUCT_WAREHOUSE_NOT_SUPPORTED',
              message: `El producto "${product.name}" usa control de lotes y vencimientos. En esta versión solo puede comprarse en la bodega principal.`,
            });
          }
        }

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
        let storedLevels: StoredPackagingLevel[] | null = null;
        let validQty: number;
        const finItem = financials.items[itemIdx];
        const unitCostDec = finItem.effectiveUnitCostDec;

        // Capturar costos previos de presentaciones existentes antes de mutarlas (para 386b/390c)
        const existingProductPresentations = await tx.productPresentation.findMany({
          where: { businessId, productId: product.id },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        });
        for (const ep of existingProductPresentations) {
          if (!oldPresentationCostById.has(ep.id)) {
            oldPresentationCostById.set(
              ep.id,
              ep.cost != null ? Number(ep.cost) : null,
            );
          }
        }

        const saveMode = item.packagingSaveMode || 'PURCHASE_ONLY';
        const inputLevels = Array.isArray(item.packagingLevels) && item.packagingLevels.length > 0
          ? item.packagingLevels.slice(0, 2)
          : null;

        if (saveMode === 'SAVE_TO_PRODUCT') {
          if (product.isVariantParent || product.parentProductId) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'PRODUCT_HAS_VARIANTS',
              message:
                'Un producto con variantes no puede guardar formas de venta en el catálogo. Usá "Solo para esta compra".',
            });
          }

          const levelsToSave: PackagingLevelInputDto[] =
            inputLevels && inputLevels.length > 0
              ? inputLevels
              : item.conversionFactor != null && Number(item.conversionFactor) > 1
                ? [
                    {
                      name: (item.presentationName || 'Caja').trim() || 'Caja',
                      containsNext: round3(Number(item.conversionFactor)),
                      presentationId: item.presentationId ?? null,
                      sellEnabled: true,
                    },
                  ]
                : [];

          if (levelsToSave.length > 0) {
            const upserted = await this.upsertPresentationsFromPurchaseLevels({
              tx,
              businessId,
              userId,
              product,
              existingPresentations: existingProductPresentations,
              levelsInput: levelsToSave,
              outerUnitCostDec: unitCostDec,
              effectiveMarkupPct:
                product.markupPct != null
                  ? Number(product.markupPct)
                  : business?.defaultMarkupPct != null
                    ? Number(business.defaultMarkupPct)
                    : null,
              invoiceLabel: trimmedInvoice || 'S/N',
            });

            presentationId = upserted.outerPresentationId;
            presentationName = upserted.outerPresentationName;
            conversionFactor = upserted.outerFactor;
            storedLevels = upserted.storedLevels;
            savedPresentations.push(...upserted.savedEntries);

            validQty = validateProductQuantity(
              presentationName,
              item.quantity,
              product.name,
              false,
              false,
            );
          } else if (item.presentationId) {
            const presentation = existingProductPresentations.find(
              (p) => p.id === item.presentationId,
            );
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
            await tx.productPresentation.update({
              where: { id: presentation.id },
              data: { cost: unitCostDec },
            });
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
        } else if (item.presentationId) {
          const presentation = existingProductPresentations.find(
            (p) => p.id === item.presentationId,
          );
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
          storedLevels = inputLevels ? normalizeStoredPackagingLevels(inputLevels) : null;
          // Mantener actualizado el costo de la presentación usada al comprar
          await tx.productPresentation.update({
            where: { id: presentation.id },
            data: { cost: unitCostDec },
          });
        } else if (
          (inputLevels && inputLevels.length > 0) ||
          (item.conversionFactor != null && Number(item.conversionFactor) !== 1)
        ) {
          // 390c: "Solo para esta compra" (sin crear ni tocar presentaciones del catálogo)
          storedLevels = inputLevels ? normalizeStoredPackagingLevels(inputLevels) : null;
          conversionFactor =
            storedLevels && storedLevels.length > 0
              ? computeFactorFromLevels(storedLevels)
              : round3(Number(item.conversionFactor));
          if (!Number.isFinite(conversionFactor) || conversionFactor <= 0) {
            throw new BadRequestException('El factor de conversión debe ser mayor que 0.');
          }
          presentationName =
            item.presentationName?.trim() ||
            storedLevels?.[0]?.name ||
            (conversionFactor > 1 ? 'Empaque' : null);
          if (conversionFactor > 1) {
            validQty = validateProductQuantity(
              presentationName || 'Empaque',
              item.quantity,
              product.name,
              false,
              false,
            );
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
        const baseUnitCostDec =
          conversionFactor !== 1
            ? unitCostDec.dividedBy(factorDec).toDecimalPlaces(4)
            : unitCostDec;
        const itemSubtotal = financials.isLegacy
          ? new Prisma.Decimal(validQty).times(unitCostDec)
          : finItem.subtotalDec;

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
            ...(storedLevels ? { packagingLevels: storedLevels as any } : {}),
            ...(!financials.isLegacy
              ? {
                  grossUnitCost: finItem.grossUnitCostDec,
                  lineDiscountPct: finItem.lineDiscountPctDec,
                  lineDiscountAmount: finItem.lineDiscountAmountDec,
                  taxExempt: finItem.taxExempt,
                  taxAmount: finItem.taxAmountDec,
                }
              : {}),
          },
        });

        resolvedItemMemory.push({
          productId: product.id,
          supplierCode: normalizeSupplierCode(item.supplierCode),
          presentationId,
          packagingName: presentationName,
          conversionFactor: factorDec,
          packagingLevels: storedLevels,
          unitCostDec,
          baseUnitCostDec,
        });

        const stockBefore = isSecondaryWarehouse
          ? (runningWhStockByProd.get(product.id) ?? 0)
          : Number(product.stock);
        const stockAfter = round3(stockBefore + baseQty);
        if (isSecondaryWarehouse) {
          runningWhStockByProd.set(product.id, stockAfter);
        }
        const oldCostDec = product.cost != null ? new Prisma.Decimal(product.cost.toString()) : null;
        const newCostNum = Number(baseUnitCostDec);

        let createdBatchId: string | null = null;
        if (product.trackStock) {
          if (isSecondaryWarehouse && purchaseWarehouseId && lockedWhStocks) {
            const effectiveMarkup = product.markupPct != null ? product.markupPct : business?.defaultMarkupPct;
            const shouldUpdatePrice = Boolean(item.updatePrice) || (Boolean(business?.autoUpdatePriceOnPurchase) && effectiveMarkup != null);

            let newCalculatedPrice: number | null = null;
            if (shouldUpdatePrice) {
              if (item.newPrice != null && Number(item.newPrice) >= 0) {
                newCalculatedPrice = Number(item.newPrice);
              } else if (effectiveMarkup != null) {
                newCalculatedPrice = calculatePriceFromMarkup(newCostNum, effectiveMarkup);
              }
            }

            const whStockRow = lockedWhStocks.get(`${purchaseWarehouseId}:${product.id}`)!;
            await tx.posWarehouseStock.update({
              where: { id: whStockRow.id },
              data: { quantity: { increment: baseQty } },
            });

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
          } else if (isTracked) {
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
                newCalculatedPrice = calculatePriceFromMarkup(newCostNum, effectiveMarkup);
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
                newCalculatedPrice = calculatePriceFromMarkup(newCostNum, effectiveMarkup);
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
              warehouseId: purchaseWarehouseId,
              type: StockMovementType.COMPRA,
              quantity: baseQty,
              stockBefore,
              stockAfter,
              cost: baseUnitCostDec,
              concept: presentationName
                ? `Compra factura ${trimmedInvoice || 'S/N'} (${validQty} × ${presentationName})${isSecondaryWarehouse ? ` [${resolvedWarehouse!.name}]` : ''}`
                : `Compra factura ${trimmedInvoice || 'S/N'}${isSecondaryWarehouse ? ` [${resolvedWarehouse!.name}]` : ''}`,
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
              newCalculatedPrice = calculatePriceFromMarkup(newCostNum, effectiveMarkup);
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
        new Set(resolvedProductIds.filter((pid): pid is string => Boolean(pid))),
      );
      if (touchedProductIds.length > 0) {
        await recalculateDependentParentsForComponents(tx, businessId, touchedProductIds);
      }

      // 391a: Guardar memoria de IVA incluido por proveedor cuando la compra viene de factura
      // y la detección fue INCLUDED o EXCLUDED (o se envió invoicePricesIncludeTax explícito).
      if (dto.supplierId) {
        const resolvedSupplierTaxMemory =
          typeof dto.invoicePricesIncludeTax === 'boolean'
            ? dto.invoicePricesIncludeTax
            : dto.taxLinePrices === 'INCLUDED'
              ? true
              : dto.taxLinePrices === 'EXCLUDED'
                ? false
                : null;
        if (resolvedSupplierTaxMemory !== null) {
          await tx.supplier.update({
            where: { id: dto.supplierId },
            data: { invoicePricesIncludeTax: resolvedSupplierTaxMemory },
          });
        }
      }

      // 382a + 390c: Aprender códigos de proveedor y memoria de presentación proveedor+producto en la misma transacción
      if (dto.supplierId && resolvedItemMemory.length > 0) {
        const now = new Date();
        const codesToLearn = new Map<
          string,
          {
            productId: string;
            presentationId: string | null;
            packagingName: string | null;
            conversionFactor: Prisma.Decimal;
            packagingLevels: StoredPackagingLevel[] | null;
          }
        >();
        const packagingsToLearn = new Map<
          string,
          {
            presentationId: string | null;
            packagingName: string | null;
            conversionFactor: Prisma.Decimal;
            packagingLevels: StoredPackagingLevel[] | null;
            lastUnitCost: Prisma.Decimal;
            lastBaseUnitCost: Prisma.Decimal;
          }
        >();

        for (const mem of resolvedItemMemory) {
          packagingsToLearn.set(mem.productId, {
            presentationId: mem.presentationId,
            packagingName: mem.packagingName,
            conversionFactor: mem.conversionFactor,
            packagingLevels: mem.packagingLevels,
            lastUnitCost: mem.unitCostDec,
            lastBaseUnitCost: mem.baseUnitCostDec,
          });
          if (mem.supplierCode) {
            codesToLearn.set(mem.supplierCode, {
              productId: mem.productId,
              presentationId: mem.presentationId,
              packagingName: mem.packagingName,
              conversionFactor: mem.conversionFactor,
              packagingLevels: mem.packagingLevels,
            });
          }
        }

        for (const [productId, pkg] of packagingsToLearn.entries()) {
          await tx.supplierProductPackaging.upsert({
            where: {
              businessId_supplierId_productId: {
                businessId,
                supplierId: dto.supplierId,
                productId,
              },
            },
            create: {
              businessId,
              supplierId: dto.supplierId,
              productId,
              presentationId: pkg.presentationId,
              packagingName: pkg.packagingName,
              conversionFactor: pkg.conversionFactor,
              packagingLevels: pkg.packagingLevels ? (pkg.packagingLevels as any) : Prisma.JsonNull,
              lastUnitCost: pkg.lastUnitCost,
              lastBaseUnitCost: pkg.lastBaseUnitCost,
              lastUsedAt: now,
            },
            update: {
              presentationId: pkg.presentationId,
              packagingName: pkg.packagingName,
              conversionFactor: pkg.conversionFactor,
              packagingLevels: pkg.packagingLevels ? (pkg.packagingLevels as any) : Prisma.JsonNull,
              lastUnitCost: pkg.lastUnitCost,
              lastBaseUnitCost: pkg.lastBaseUnitCost,
              lastUsedAt: now,
            },
          });
        }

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
              packagingName: mapping.packagingName,
              conversionFactor: mapping.conversionFactor,
              packagingLevels: mapping.packagingLevels
                ? (mapping.packagingLevels as any)
                : Prisma.JsonNull,
              lastUsedAt: now,
            },
            update: {
              productId: mapping.productId,
              presentationId: mapping.presentationId,
              packagingName: mapping.packagingName,
              conversionFactor: mapping.conversionFactor,
              packagingLevels: mapping.packagingLevels
                ? (mapping.packagingLevels as any)
                : Prisma.JsonNull,
              lastUsedAt: now,
            },
          });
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

      const savedPurchase = await tx.purchase.findUniqueOrThrow({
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

      return {
        savedPurchase,
        savedPresentations,
        oldPresentationCostById,
        createdProductsInTx,
        resolvedProductIds,
      };
    });

    const result = txOutput.savedPurchase;
    const savedPresentations = txOutput.savedPresentations;
    const oldPresentationCostById = txOutput.oldPresentationCostById;
    const createdProducts = txOutput.createdProductsInTx;
    const resolvedProductIds = txOutput.resolvedProductIds;

    // 476a + 390c: Replicar productos nuevos y presentaciones al catálogo compartido tras el commit
    const sharedCatalogWarnings: any[] = [];
    if (createdProducts.length > 0) {
      for (const cp of createdProducts) {
        try {
          const repProd = await this.sharedCatalogService.replicateProductCreate(
            businessId,
            cp.id,
            { userId },
          );
          if (repProd.warnings.length > 0) {
            sharedCatalogWarnings.push(...repProd.warnings);
          }
        } catch (repErr: any) {
          this.logger.warn(
            `[create] No se pudo replicar producto nuevo ${cp.id} al catálogo compartido: ${repErr?.message || repErr}`,
          );
        }
      }
    }
    if (savedPresentations.length > 0) {
      for (const sp of savedPresentations) {
        try {
          const rep = await this.sharedCatalogService.replicatePresentationUpsert(
            businessId,
            sp.productId,
            sp.presentationId,
          );
          if (rep.warnings.length > 0) {
            sharedCatalogWarnings.push(...rep.warnings);
          }
        } catch (repErr: any) {
          this.logger.warn(
            `[create] No se pudo replicar presentación ${sp.presentationId} al catálogo compartido: ${repErr?.message || repErr}`,
          );
        }
      }
    }

    this.logger.log(`[create] Compra registrada: id=${result.id} factura=${trimmedInvoice} total=${calculatedTotalDec.toFixed(2)}`);

    // 386b + 390c: Calcular precios sugeridos por cambio de costo y presentaciones nuevas DESPUÉS del commit
    const dtoWithResolvedIds: CreatePurchaseDto =
      createdProducts.length > 0
        ? {
            ...dto,
            items: dto.items.map((it, idx) => ({
              ...it,
              productId: resolvedProductIds[idx],
            })),
          }
        : dto;

    let priceSuggestions: PurchasePriceSuggestions | undefined;
    try {
      priceSuggestions = await this.buildPurchasePriceSuggestions({
        purchase: result,
        dto: dtoWithResolvedIds,
        businessId,
        oldPresentationCostById,
        createdPresentationIds: new Set(
          savedPresentations
            .filter((sp) => sp.action === 'CREATED')
            .map((sp) => sp.presentationId),
        ),
      });
    } catch (err: any) {
      this.logger.warn(
        `[create] No se pudieron calcular sugerencias de precio tras registrar la compra: ${err?.message || 'error inesperado'}`,
      );
    }

    const formatted = this.formatPurchase(result);
    return {
      ...formatted,
      ...(createdProducts.length > 0 ? { createdProducts } : {}),
      ...(duplicateInvoiceWarning ? { duplicateInvoiceWarning } : {}),
      ...(priceSuggestions ? { priceSuggestions } : {}),
      ...(savedPresentations.length > 0 ? { savedPresentations } : {}),
      ...(sharedCatalogWarnings.length > 0 ? { sharedCatalogWarnings } : {}),
    };
  }

  /**
   * 390c — Upsert atómico de presentaciones multinivel (de abajo hacia arriba) desde una compra.
   * Respeta decisiones 1, 3, 4 y 8 (sellEnabled, caja de otro tamaño con/sin ventas, límites 5/8 y auditoría).
   */
  private async upsertPresentationsFromPurchaseLevels(params: {
    tx: Prisma.TransactionClient;
    businessId: string;
    userId: string;
    product: any;
    existingPresentations: any[];
    levelsInput: PackagingLevelInputDto[];
    outerUnitCostDec: Prisma.Decimal;
    effectiveMarkupPct: number | null;
    invoiceLabel: string;
  }): Promise<{
    outerPresentationId: string;
    outerPresentationName: string;
    outerFactor: number;
    storedLevels: StoredPackagingLevel[];
    savedEntries: Array<{
      productId: string;
      presentationId: string;
      name: string;
      factor: number;
      sellEnabled: boolean;
      cost: number;
      price: number;
      action: 'CREATED' | 'UPDATED';
    }>;
  }> {
    const {
      tx,
      businessId,
      userId,
      product,
      levelsInput,
      outerUnitCostDec,
      effectiveMarkupPct,
      invoiceLabel,
    } = params;

    const currentList = [...params.existingPresentations];
    const factorsToBase: number[] = new Array(levelsInput.length).fill(1);
    let accFactor = 1;
    for (let i = levelsInput.length - 1; i >= 0; i--) {
      const c = round3(Number(levelsInput[i].containsNext));
      if (!Number.isFinite(c) || c <= 0) {
        throw new BadRequestException('La cantidad contenida en cada nivel debe ser mayor que 0.');
      }
      accFactor = round3(accFactor * c);
      factorsToBase[i] = accFactor;
    }

    const outerFactor = factorsToBase[0];
    const outerFactorDec = new Prisma.Decimal(outerFactor);
    const savedEntries: Array<{
      productId: string;
      presentationId: string;
      name: string;
      factor: number;
      sellEnabled: boolean;
      cost: number;
      price: number;
      action: 'CREATED' | 'UPDATED';
    }> = [];
    const storedLevels: StoredPackagingLevel[] = new Array(levelsInput.length);

    let childPresId: string | null = null;

    for (let i = levelsInput.length - 1; i >= 0; i--) {
      const lvl = levelsInput[i];
      const levelName = (lvl.name || '').trim().slice(0, 100);
      if (!levelName) {
        throw new BadRequestException('El nombre de cada nivel de presentación es obligatorio.');
      }
      const levelFactor = factorsToBase[i];
      const containsNext = round3(Number(lvl.containsNext));
      const levelSellEnabled = lvl.sellEnabled !== undefined ? Boolean(lvl.sellEnabled) : true;
      const levelCostDec = outerUnitCostDec
        .times(new Prisma.Decimal(levelFactor))
        .dividedBy(outerFactorDec)
        .toDecimalPlaces(4);
      const levelCostNum = Number(levelCostDec);
      const levelBarcode = lvl.barcode?.trim() || null;

      // Buscar presentación existente por ID o nombre normalizado
      let existing =
        (lvl.presentationId
          ? currentList.find((p) => p.id === lvl.presentationId)
          : null) ||
        currentList.find(
          (p) => normalizePackagingName(p.name) === normalizePackagingName(levelName),
        ) ||
        null;

      let mustCreateDistinguished = false;
      let createName = levelName;

      if (existing) {
        const oldFactor = round3(Number(existing.factor));
        const factorChanged = Math.abs(oldFactor - levelFactor) >= 0.001;

        if (factorChanged) {
          const usedInSales = await tx.saleItem.count({
            where: { presentationId: existing.id },
          });
          if (usedInSales > 0) {
            // Decisión 3: ya tiene ventas -> crear nueva presentación con nombre distinguible ("Caja ×40")
            mustCreateDistinguished = true;
            const factorLabel = Number.isInteger(levelFactor)
              ? String(levelFactor)
              : String(levelFactor);
            const candidateBase = `${levelName} ×${factorLabel}`.slice(0, 100);
            const alreadyDistinguished = currentList.find(
              (p) => normalizePackagingName(p.name) === normalizePackagingName(candidateBase),
            );
            if (
              alreadyDistinguished &&
              Math.abs(round3(Number(alreadyDistinguished.factor)) - levelFactor) < 0.001
            ) {
              existing = alreadyDistinguished;
              mustCreateDistinguished = false;
            } else {
              let uniqueName = candidateBase;
              let suffix = 2;
              while (
                currentList.some(
                  (p) => normalizePackagingName(p.name) === normalizePackagingName(uniqueName),
                )
              ) {
                uniqueName = `${candidateBase} (${suffix})`.slice(0, 100);
                suffix++;
              }
              createName = uniqueName;
            }
          } else if (!lvl.confirmFactorChange) {
            throw new ConflictException({
              statusCode: 409,
              error: 'Conflict',
              code: 'PRESENTATION_FACTOR_CHANGE_REQUIRES_CONFIRMATION',
              message: `La presentación "${existing.name}" de "${product.name}" contiene ${oldFactor} unidades y estás enviando ${levelFactor}. Enviá confirmFactorChange: true para actualizarla o usá "Solo para esta compra".`,
              presentationId: existing.id,
              currentFactor: oldFactor,
              requestedFactor: levelFactor,
            });
          }
        }
      }

      if (existing && !mustCreateDistinguished) {
        const oldFactor = round3(Number(existing.factor));
        const factorChanged = Math.abs(oldFactor - levelFactor) >= 0.001;
        const nextPrice =
          lvl.price != null && Number(lvl.price) >= 0
            ? Number(lvl.price)
            : Number(existing.price ?? 0);

        const becomingActive = !existing.isActive;
        const becomingActiveSellable =
          levelSellEnabled && (!existing.isActive || existing.sellEnabled === false);

        if (becomingActive) {
          const activeTotal = currentList.filter((p) => p.isActive).length;
          if (activeTotal >= MAX_TOTAL_PRESENTATIONS_PER_PRODUCT) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'PRESENTATION_LIMIT_EXCEEDED',
              message: `Solo podés tener hasta ${MAX_TOTAL_PRESENTATIONS_PER_PRODUCT} presentaciones activas en total por producto.`,
            });
          }
        }
        if (becomingActiveSellable) {
          const activeSellable = currentList.filter(
            (p) => p.isActive && p.sellEnabled !== false,
          ).length;
          if (activeSellable >= MAX_SELLABLE_PRESENTATIONS_PER_PRODUCT) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'PRESENTATION_SELLABLE_LIMIT_EXCEEDED',
              message: `Solo podés tener hasta ${MAX_SELLABLE_PRESENTATIONS_PER_PRODUCT} formas de venta activas por producto.`,
            });
          }
        }

        if (levelBarcode && levelBarcode !== existing.barcode) {
          await this.assertPresentationBarcodeAvailable(tx, businessId, levelBarcode, existing.id);
        }

        const updatedPres = await tx.productPresentation.update({
          where: { id: existing.id },
          data: {
            factor: new Prisma.Decimal(levelFactor),
            cost: levelCostDec,
            price: new Prisma.Decimal(nextPrice),
            sellEnabled: levelSellEnabled,
            isActive: true,
            ...(childPresId ? { childPresentationId: childPresId } : {}),
            unitsPerParent: new Prisma.Decimal(containsNext),
            ...(levelBarcode ? { barcode: levelBarcode } : {}),
          },
        });

        // Actualizar copia en memoria
        const idxInList = currentList.findIndex((p) => p.id === existing!.id);
        if (idxInList >= 0) currentList[idxInList] = updatedPres;

        if (factorChanged || existing.sellEnabled !== levelSellEnabled || nextPrice !== Number(existing.price)) {
          await this.auditService.record(
            {
              businessId,
              userId,
              userRole: UserRole.ENCARGADO,
              action: 'PRESENTATION_UPDATED_FROM_PURCHASE',
              entityType: 'ProductPresentation',
              entityId: updatedPres.id,
              before: {
                name: existing.name,
                factor: oldFactor,
                cost: existing.cost != null ? Number(existing.cost) : null,
                price: Number(existing.price ?? 0),
                sellEnabled: existing.sellEnabled !== false,
              },
              after: {
                name: updatedPres.name,
                factor: levelFactor,
                cost: levelCostNum,
                price: nextPrice,
                sellEnabled: levelSellEnabled,
              },
              reason: `Actualización desde compra factura ${invoiceLabel}`,
            },
            tx as any,
          );
        }

        savedEntries.push({
          productId: product.id,
          presentationId: updatedPres.id,
          name: updatedPres.name,
          factor: levelFactor,
          sellEnabled: levelSellEnabled,
          cost: levelCostNum,
          price: nextPrice,
          action: 'UPDATED',
        });
        storedLevels[i] = {
          name: updatedPres.name,
          containsNext,
          factorToBase: levelFactor,
          presentationId: updatedPres.id,
        };
        childPresId = updatedPres.id;
      } else {
        // Crear nueva presentación validando límites 5 vendibles / 8 totales
        const activeTotal = currentList.filter((p) => p.isActive).length;
        if (activeTotal >= MAX_TOTAL_PRESENTATIONS_PER_PRODUCT) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'PRESENTATION_LIMIT_EXCEEDED',
            message: `Solo podés tener hasta ${MAX_TOTAL_PRESENTATIONS_PER_PRODUCT} presentaciones activas en total por producto.`,
          });
        }
        if (levelSellEnabled) {
          const activeSellable = currentList.filter(
            (p) => p.isActive && p.sellEnabled !== false,
          ).length;
          if (activeSellable >= MAX_SELLABLE_PRESENTATIONS_PER_PRODUCT) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'PRESENTATION_SELLABLE_LIMIT_EXCEEDED',
              message: `Solo podés tener hasta ${MAX_SELLABLE_PRESENTATIONS_PER_PRODUCT} formas de venta activas por producto.`,
            });
          }
        }

        if (levelBarcode) {
          await this.assertPresentationBarcodeAvailable(tx, businessId, levelBarcode);
        }

        const suggestedPrice = levelSellEnabled
          ? computePresentationSuggestedPrice({
              newCost: levelCostNum,
              previousCost: null,
              currentPrice: null,
              productEffectiveMarkupPct: effectiveMarkupPct,
            })
          : 0;
        const initialPrice =
          lvl.price != null && Number(lvl.price) >= 0
            ? Number(lvl.price)
            : suggestedPrice ?? 0;

        const maxSort = currentList.reduce(
          (acc, p) => Math.max(acc, Number(p.sortOrder ?? 0)),
          -1,
        );

        const createdPres = await tx.productPresentation.create({
          data: {
            businessId,
            productId: product.id,
            name: createName,
            factor: new Prisma.Decimal(levelFactor),
            cost: levelCostDec,
            price: new Prisma.Decimal(initialPrice),
            barcode: levelBarcode,
            sellEnabled: levelSellEnabled,
            childPresentationId: childPresId,
            unitsPerParent: new Prisma.Decimal(containsNext),
            isDefaultPurchase: i === 0,
            sortOrder: maxSort + 1,
            isActive: true,
          },
        });

        currentList.push(createdPres);

        await this.auditService.record(
          {
            businessId,
            userId,
            userRole: UserRole.ENCARGADO,
            action: 'PRESENTATION_CREATED_FROM_PURCHASE',
            entityType: 'ProductPresentation',
            entityId: createdPres.id,
            after: {
              name: createdPres.name,
              factor: levelFactor,
              cost: levelCostNum,
              price: initialPrice,
              sellEnabled: levelSellEnabled,
              childPresentationId: childPresId,
              unitsPerParent: containsNext,
            },
            reason: `Creación desde compra factura ${invoiceLabel}`,
          },
          tx as any,
        );

        savedEntries.push({
          productId: product.id,
          presentationId: createdPres.id,
          name: createdPres.name,
          factor: levelFactor,
          sellEnabled: levelSellEnabled,
          cost: levelCostNum,
          price: initialPrice,
          action: 'CREATED',
        });
        storedLevels[i] = {
          name: createdPres.name,
          containsNext,
          factorToBase: levelFactor,
          presentationId: createdPres.id,
        };
        childPresId = createdPres.id;
      }
    }

    const outerLevel = storedLevels[0];
    return {
      outerPresentationId: outerLevel.presentationId!,
      outerPresentationName: outerLevel.name,
      outerFactor,
      storedLevels,
      savedEntries,
    };
  }

  private async assertPresentationBarcodeAvailable(
    tx: Prisma.TransactionClient,
    businessId: string,
    barcode: string,
    excludePresentationId?: string,
  ): Promise<void> {
    const existingProduct = await tx.product.findFirst({
      where: { businessId, barcode },
      select: { id: true },
    });
    if (existingProduct) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'BARCODE_TAKEN',
        message: `El código de barras "${barcode}" ya está en uso en este negocio.`,
      });
    }
    const existingPres = await tx.productPresentation.findFirst({
      where: {
        businessId,
        barcode,
        ...(excludePresentationId ? { NOT: { id: excludePresentationId } } : {}),
      },
      select: { id: true },
    });
    if (existingPres) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'BARCODE_TAKEN',
        message: `El código de barras "${barcode}" ya está en uso en este negocio.`,
      });
    }
  }

  /**
   * 390c (#7) — Propuesta de presentación multinivel y semáforo en lote para compras manuales
   * o al cambiar el producto de una línea en la revisión de factura.
   */
  async suggestPackaging(
    dto: PackagingSuggestionDto,
    businessId: string,
  ): Promise<{
    items: Array<{
      index: number;
      productId: string;
      packagingProposal: PackagingProposal;
      packagingAlert: PackagingAlert;
    }>;
  }> {
    const rawItems = Array.isArray(dto?.items) ? dto.items : [];
    if (rawItems.length === 0) {
      return { items: [] };
    }

    const uniqueProductIds = Array.from(
      new Set(
        rawItems
          .map((it) => (typeof it.productId === 'string' ? it.productId.trim() : ''))
          .filter(Boolean),
      ),
    );
    const rawSupplierId =
      typeof dto.supplierId === 'string' && dto.supplierId.trim().length > 0
        ? dto.supplierId.trim()
        : null;
    const normalizedCodes = Array.from(
      new Set(
        rawItems
          .map((it) => normalizeSupplierCode(it.supplierCode))
          .filter((c): c is string => Boolean(c)),
      ),
    );

    const [business, supplier, products] = await Promise.all([
      this.prisma.business.findUnique({
        where: { id: businessId },
        select: { currency: true, defaultMarkupPct: true },
      }),
      rawSupplierId
        ? this.prisma.supplier.findFirst({
            where: { id: rawSupplierId, businessId },
            select: { id: true, name: true },
          })
        : Promise.resolve(null),
      uniqueProductIds.length > 0
        ? this.prisma.product.findMany({
            where: { businessId, id: { in: uniqueProductIds } },
            select: {
              id: true,
              name: true,
              unit: true,
              baseUnitName: true,
              cost: true,
              price: true,
              markupPct: true,
              presentations: {
                where: { isActive: true },
                orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
                select: {
                  id: true,
                  name: true,
                  factor: true,
                  price: true,
                  cost: true,
                  isDefaultPurchase: true,
                  isActive: true,
                  sellEnabled: true,
                  childPresentationId: true,
                  unitsPerParent: true,
                },
              },
            },
          })
        : Promise.resolve([]),
    ]);

    const validSupplierId = supplier?.id ?? null;

    const [supplierPackagingsRaw, learnedCodesRaw, supplierMaps] = await Promise.all([
      validSupplierId && uniqueProductIds.length > 0
        ? this.prisma.supplierProductPackaging.findMany({
            where: {
              businessId,
              supplierId: validSupplierId,
              productId: { in: uniqueProductIds },
            },
            select: {
              productId: true,
              presentationId: true,
              packagingName: true,
              conversionFactor: true,
              packagingLevels: true,
              lastBaseUnitCost: true,
            },
          })
        : Promise.resolve([]),
      validSupplierId && normalizedCodes.length > 0
        ? this.prisma.supplierProductCode.findMany({
            where: {
              businessId,
              supplierId: validSupplierId,
              supplierCode: { in: normalizedCodes },
            },
            select: {
              supplierCode: true,
              productId: true,
              presentationId: true,
              packagingName: true,
              conversionFactor: true,
              packagingLevels: true,
            },
          })
        : Promise.resolve([]),
      uniqueProductIds.length > 0
        ? this.fetchSupplierComparisonMaps({
            businessId,
            candidateProductIds: uniqueProductIds,
            supplierId: validSupplierId,
            excludePurchaseId: null,
          })
        : Promise.resolve({
            sameSupplierCostByProduct: new Map<string, number>(),
            lastAnySupplierByProduct: new Map<string, string | null>(),
          }),
    ]);

    const productById = new Map(
      products.map((p) => [
        p.id,
        {
          id: p.id,
          name: p.name,
          unit: p.unit,
          baseUnitName: p.baseUnitName ?? null,
          cost: p.cost != null ? Number(p.cost) : null,
          price: p.price != null ? Number(p.price) : null,
          markupPct: p.markupPct != null ? Number(p.markupPct) : null,
          presentations: p.presentations.map((pr) => ({
            id: pr.id,
            name: pr.name,
            factor: Number(pr.factor),
            price: pr.price != null ? Number(pr.price) : null,
            cost: pr.cost != null ? Number(pr.cost) : null,
            isDefaultPurchase: Boolean(pr.isDefaultPurchase),
            isActive: pr.isActive,
            sellEnabled: pr.sellEnabled !== false,
            childPresentationId: pr.childPresentationId ?? null,
            unitsPerParent: pr.unitsPerParent != null ? Number(pr.unitsPerParent) : null,
          })),
        },
      ]),
    );

    const supplierPkgByProduct = new Map<string, PackagingMemoryEntry>();
    for (const sp of supplierPackagingsRaw) {
      supplierPkgByProduct.set(sp.productId, {
        presentationId: sp.presentationId ?? null,
        packagingName: sp.packagingName ?? null,
        conversionFactor: sp.conversionFactor != null ? Number(sp.conversionFactor) : 1,
        packagingLevels: normalizeStoredPackagingLevels(sp.packagingLevels),
        lastBaseUnitCost: sp.lastBaseUnitCost != null ? Number(sp.lastBaseUnitCost) : null,
      });
    }

    const learnedCodeMap = new Map<string, PackagingMemoryEntry>();
    for (const lc of learnedCodesRaw) {
      const key = `${normalizeSupplierCode(lc.supplierCode)}::${lc.productId}`;
      learnedCodeMap.set(key, {
        presentationId: lc.presentationId ?? null,
        packagingName: lc.packagingName ?? null,
        conversionFactor: lc.conversionFactor != null ? Number(lc.conversionFactor) : null,
        packagingLevels: normalizeStoredPackagingLevels(lc.packagingLevels),
      });
    }

    const currencySymbol =
      (business?.currency || 'NIO').toUpperCase() === 'USD' ? 'US$' : 'C$';
    const businessDefaultMarkupPct =
      business?.defaultMarkupPct != null ? Number(business.defaultMarkupPct) : null;

    const results = rawItems.map((it, index) => {
      const pid = typeof it.productId === 'string' ? it.productId.trim() : '';
      const prod = productById.get(pid) ?? null;
      const normCode = normalizeSupplierCode(it.supplierCode);
      const learnedEntry = normCode ? learnedCodeMap.get(`${normCode}::${pid}`) ?? null : null;
      const supPkg = supplierPkgByProduct.get(pid) ?? null;
      const sameSupLastCost = supplierMaps.sameSupplierCostByProduct.get(pid) ?? null;

      const { packagingProposal, packagingAlert } = resolvePackagingProposalAndAlert({
        quantity: Number(it.quantity),
        unitCost: Number(it.unitCost),
        unitText: it.unitText ?? null,
        description: it.description ?? prod?.name ?? null,
        product: prod,
        businessDefaultMarkupPct,
        currencySymbol,
        learnedCodePackaging: learnedEntry,
        supplierProductPackaging: supPkg,
        sameSupplierLastBaseCost: sameSupLastCost,
      });

      return {
        index,
        productId: pid,
        packagingProposal,
        packagingAlert,
      };
    });

    return { items: results };
  }

  /**
   * 386b / 390c — Calcula sugerencias de precio por cambio de costo y presentaciones nuevas DESPUÉS del commit,
   * comparando contra el mismo proveedor cuando existe historial de compras RECEIVED para ese proveedor.
   * Todas las consultas van en lote (sin N+1).
   */
  async buildPurchasePriceSuggestions(params: {
    purchase: any;
    dto: CreatePurchaseDto;
    businessId: string;
    oldPresentationCostById?: Map<string, number | null>;
    createdPresentationIds?: Set<string>;
  }): Promise<PurchasePriceSuggestions> {
    const empty: PurchasePriceSuggestions = {
      sameSupplier: [],
      otherSupplier: [],
      general: [],
    };

    const {
      purchase,
      dto,
      businessId,
      oldPresentationCostById,
      createdPresentationIds,
    } = params;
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

    const hasAnyCreatedPres = Boolean(createdPresentationIds && createdPresentationIds.size > 0);
    // Si autoUpdatePriceOnPurchase está activo, los productos con margen ya actualizaron su precio en create()
    if (business?.autoUpdatePriceOnPurchase && !hasAnyCreatedPres) {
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

    // Consolidar la última línea por producto
    const rawCandidateByProduct = new Map<
      string,
      {
        productId: string;
        name: string;
        sku: string | null;
        newCost: number;
        currentPrice: number;
        effectiveMarkup: number | null;
      }
    >();

    for (const item of purchaseItems) {
      const prod = item.product;
      if (!prod || !item.productId) continue;
      if (explicitlyUpdatedProductIds.has(item.productId) && !hasAnyCreatedPres) continue;

      const effectiveMarkup =
        prod.markupPct != null ? Number(prod.markupPct) : defaultMarkupPct;

      const factor =
        item.conversionFactor != null && Number(item.conversionFactor) > 0
          ? Number(item.conversionFactor)
          : 1;
      const newCost = Number(
        new Prisma.Decimal(item.unitCost.toString()).div(factor).toDecimalPlaces(4),
      );

      rawCandidateByProduct.set(item.productId, {
        productId: item.productId,
        name: prod.name,
        sku: prod.sku ?? null,
        newCost,
        currentPrice: Number(prod.price ?? 0),
        effectiveMarkup:
          effectiveMarkup != null && Number.isFinite(effectiveMarkup)
            ? effectiveMarkup
            : null,
      });
    }

    const allProductIds = Array.from(rawCandidateByProduct.keys());
    if (allProductIds.length === 0) {
      return empty;
    }

    const supplierId: string | null = purchase.supplierId || null;
    const supplierName: string | null = purchase.supplier?.name?.trim() || null;
    const hasSupplier = Boolean(supplierId && supplierName);

    // Consultas en lote (sin N+1)
    const [costHistories, supplierMaps, activeSellablePresentations] = await Promise.all([
      this.prisma.productCostHistory.findMany({
        where: {
          businessId,
          purchaseId: purchase.id,
          productId: { in: allProductIds },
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
        candidateProductIds: allProductIds,
        supplierId: hasSupplier ? supplierId : null,
        excludePurchaseId: purchase.id,
      }),
      this.prisma.productPresentation.findMany({
        where: {
          businessId,
          productId: { in: allProductIds },
          isActive: true,
          sellEnabled: true,
        },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: {
          id: true,
          productId: true,
          name: true,
          factor: true,
          price: true,
          cost: true,
          sellEnabled: true,
        },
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

    const presByProduct = new Map<string, typeof activeSellablePresentations>();
    for (const pr of activeSellablePresentations) {
      const list = presByProduct.get(pr.productId) || [];
      list.push(pr);
      presByProduct.set(pr.productId, list);
    }

    const finalCandidates: PriceSuggestionCandidate[] = [];
    for (const cand of rawCandidateByProduct.values()) {
      const prevBaseCost =
        supplierMaps.sameSupplierCostByProduct.get(cand.productId) ??
        oldCostByProduct.get(cand.productId) ??
        null;
      const prodPresentations = presByProduct.get(cand.productId) || [];
      const presSuggestions: PresentationPriceSuggestionItem[] = [];
      let hasNewSellablePresentations = false;

      for (const pr of prodPresentations) {
        const factor = Number(pr.factor);
        if (!Number.isFinite(factor) || factor <= 0) continue;
        const isNew = Boolean(createdPresentationIds?.has(pr.id));
        if (isNew && pr.sellEnabled !== false) {
          hasNewSellablePresentations = true;
        }
        const newPresCost = Number(
          new Prisma.Decimal(cand.newCost).times(factor).toDecimalPlaces(4),
        );
        const capturedOldCost =
          !isNew && oldPresentationCostById?.has(pr.id)
            ? oldPresentationCostById.get(pr.id)!
            : null;
        const previousPresCost = isNew
          ? null
          : capturedOldCost != null && capturedOldCost > 0
            ? capturedOldCost
            : prevBaseCost != null && prevBaseCost > 0
              ? Number(new Prisma.Decimal(prevBaseCost).times(factor).toDecimalPlaces(4))
              : null;
        const currentPresPrice = isNew
          ? null
          : pr.price != null
            ? Number(pr.price)
            : null;
        const suggestedPresPrice = computePresentationSuggestedPrice({
          newCost: newPresCost,
          previousCost: previousPresCost,
          currentPrice: currentPresPrice,
          productEffectiveMarkupPct: cand.effectiveMarkup,
        });

        presSuggestions.push({
          presentationId: pr.id,
          name: pr.name,
          factor,
          isNew,
          sellEnabled: pr.sellEnabled !== false,
          previousCost: previousPresCost,
          newCost: newPresCost,
          currentPrice: currentPresPrice,
          suggestedPrice: suggestedPresPrice,
        });
      }

      if (explicitlyUpdatedProductIds.has(cand.productId) && !hasNewSellablePresentations) {
        continue;
      }

      const hasAnySuggestedPresPrice = presSuggestions.some((p) => p.suggestedPrice != null);
      if (cand.effectiveMarkup == null && !hasAnySuggestedPresPrice && !hasNewSellablePresentations) {
        continue;
      }

      finalCandidates.push({
        ...cand,
        ...(presSuggestions.length > 0 ? { presentations: presSuggestions } : {}),
        hasNewSellablePresentations,
      });
    }

    if (finalCandidates.length === 0) {
      return empty;
    }

    return computePurchasePriceSuggestions({
      candidates: finalCandidates,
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

    // Lote 1: negocio, productos del negocio, proveedor (si viene) y TODAS las presentaciones activas de esos productos
    const [business, products, supplier, allProductPresentations] = await Promise.all([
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
      this.prisma.productPresentation.findMany({
        where: {
          businessId,
          productId: { in: uniqueProductIds },
          isActive: true,
        },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        select: {
          id: true,
          productId: true,
          name: true,
          factor: true,
          price: true,
          cost: true,
          isActive: true,
          sellEnabled: true,
        },
      }),
    ]);

    if (rawSupplierId && !supplier) {
      this.logger.warn(
        '[previewPriceSuggestions] El proveedor indicado no pertenece al negocio o no existe; se calcula sin proveedor.',
      );
    }

    const hasAnyIncomingNewLevels = rawItems.some(
      (it) =>
        it.packagingSaveMode === 'SAVE_TO_PRODUCT' &&
        Array.isArray(it.packagingLevels) &&
        it.packagingLevels.length > 0,
    );

    // Si autoUpdatePriceOnPurchase está activo, al guardar el precio se actualiza solo
    if (business?.autoUpdatePriceOnPurchase && !hasAnyIncomingNewLevels) {
      return empty;
    }

    const defaultMarkupPct =
      business?.defaultMarkupPct != null ? Number(business.defaultMarkupPct) : null;
    const currencySymbol =
      (business?.currency || 'NIO').toUpperCase() === 'USD' ? 'US$' : 'C$';

    const productById = new Map(products.map((p) => [p.id, p]));
    const presentationById = new Map(allProductPresentations.map((pr) => [pr.id, pr]));
    const presentationsByProduct = new Map<string, typeof allProductPresentations>();
    for (const pr of allProductPresentations) {
      const list = presentationsByProduct.get(pr.productId) || [];
      list.push(pr);
      presentationsByProduct.set(pr.productId, list);
    }

    const explicitlyUpdatedProductIds = new Set<string>();
    for (const reqItem of rawItems) {
      if (reqItem.updatePrice && reqItem.productId) {
        explicitlyUpdatedProductIds.add(reqItem.productId.trim());
      }
    }

    const rawCandidateByProduct = new Map<
      string,
      {
        productId: string;
        name: string;
        sku: string | null;
        newCost: number;
        currentPrice: number;
        effectiveMarkup: number | null;
        incomingLevels: PackagingLevelInputDto[] | null;
        saveToProduct: boolean;
      }
    >();
    const oldCostByProduct = new Map<string, number | null>();

    for (const item of rawItems) {
      const pid = typeof item.productId === 'string' ? item.productId.trim() : '';
      if (!pid) continue;

      const prod = productById.get(pid);
      if (!prod) continue; // Ignorar productos que no pertenecen al negocio

      const effectiveMarkup =
        prod.markupPct != null ? Number(prod.markupPct) : defaultMarkupPct;

      const itemLevels =
        Array.isArray(item.packagingLevels) && item.packagingLevels.length > 0
          ? item.packagingLevels.slice(0, 2)
          : null;

      let factor = 1;
      if (itemLevels && itemLevels.length > 0) {
        factor = computeFactorFromLevels(itemLevels);
      } else if (item.conversionFactor != null && Number(item.conversionFactor) > 0) {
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

      rawCandidateByProduct.set(prod.id, {
        productId: prod.id,
        name: prod.name,
        sku: prod.sku ?? null,
        newCost,
        currentPrice: Number(prod.price ?? 0),
        effectiveMarkup:
          effectiveMarkup != null && Number.isFinite(effectiveMarkup)
            ? effectiveMarkup
            : null,
        incomingLevels: itemLevels,
        saveToProduct: item.packagingSaveMode === 'SAVE_TO_PRODUCT',
      });

      if (!oldCostByProduct.has(prod.id)) {
        oldCostByProduct.set(
          prod.id,
          prod.cost != null ? Number(prod.cost) : null,
        );
      }
    }

    const allProductIds = Array.from(rawCandidateByProduct.keys());
    if (allProductIds.length === 0) {
      return empty;
    }

    const supplierId = supplier?.id ?? null;
    const supplierName = supplier?.name?.trim() || null;
    const hasSupplier = Boolean(supplierId && supplierName);

    // Lote 2: historial por proveedor en consultas en bloque (máximo 2 queries)
    const supplierMaps = await this.fetchSupplierComparisonMaps({
      businessId,
      candidateProductIds: allProductIds,
      supplierId: hasSupplier ? supplierId : null,
      excludePurchaseId: null,
    });

    const finalCandidates: PriceSuggestionCandidate[] = [];
    for (const cand of rawCandidateByProduct.values()) {
      const prevBaseCost =
        supplierMaps.sameSupplierCostByProduct.get(cand.productId) ??
        oldCostByProduct.get(cand.productId) ??
        null;
      const existingPresList = presentationsByProduct.get(cand.productId) || [];
      const presSuggestions: PresentationPriceSuggestionItem[] = [];
      const coveredExistingIds = new Set<string>();
      let hasNewSellablePresentations = false;

      // 1) Si viene SAVE_TO_PRODUCT con packagingLevels, incluir niveles nuevos o editados
      if (cand.saveToProduct && cand.incomingLevels && cand.incomingLevels.length > 0) {
        const factors: number[] = new Array(cand.incomingLevels.length).fill(1);
        let acc = 1;
        for (let i = cand.incomingLevels.length - 1; i >= 0; i--) {
          acc = round3(acc * Number(cand.incomingLevels[i].containsNext));
          factors[i] = acc;
        }
        for (let i = 0; i < cand.incomingLevels.length; i++) {
          const lvl = cand.incomingLevels[i];
          const lvlFactor = factors[i];
          const lvlSellEnabled = lvl.sellEnabled !== undefined ? Boolean(lvl.sellEnabled) : true;
          if (!lvlSellEnabled) continue;

          const matched =
            (lvl.presentationId
              ? existingPresList.find((p) => p.id === lvl.presentationId)
              : null) ||
            existingPresList.find(
              (p) =>
                normalizePackagingName(p.name) === normalizePackagingName(lvl.name) &&
                Math.abs(Number(p.factor) - lvlFactor) < 0.001,
            ) ||
            null;

          const isNew = !matched;
          if (isNew) hasNewSellablePresentations = true;
          if (matched) coveredExistingIds.add(matched.id);

          const newPresCost = Number(
            new Prisma.Decimal(cand.newCost).times(lvlFactor).toDecimalPlaces(4),
          );
          const previousPresCost = matched
            ? matched.cost != null && Number(matched.cost) > 0
              ? Number(matched.cost)
              : prevBaseCost != null && prevBaseCost > 0
                ? Number(new Prisma.Decimal(prevBaseCost).times(lvlFactor).toDecimalPlaces(4))
                : null
            : null;
          const currentPresPrice = matched && matched.price != null ? Number(matched.price) : null;
          const suggestedPresPrice = computePresentationSuggestedPrice({
            newCost: newPresCost,
            previousCost: previousPresCost,
            currentPrice: currentPresPrice,
            productEffectiveMarkupPct: cand.effectiveMarkup,
          });

          presSuggestions.push({
            presentationId: matched?.id ?? null,
            name: matched?.name ?? lvl.name.trim(),
            factor: lvlFactor,
            isNew,
            sellEnabled: true,
            previousCost: previousPresCost,
            newCost: newPresCost,
            currentPrice: currentPresPrice,
            suggestedPrice: suggestedPresPrice,
          });
        }
      }

      // 2) Presentaciones vendibles existentes del producto no cubiertas aún
      for (const pr of existingPresList) {
        if (pr.sellEnabled === false || coveredExistingIds.has(pr.id)) continue;
        const factor = Number(pr.factor);
        if (!Number.isFinite(factor) || factor <= 0) continue;
        const newPresCost = Number(
          new Prisma.Decimal(cand.newCost).times(factor).toDecimalPlaces(4),
        );
        const previousPresCost =
          pr.cost != null && Number(pr.cost) > 0
            ? Number(pr.cost)
            : prevBaseCost != null && prevBaseCost > 0
              ? Number(new Prisma.Decimal(prevBaseCost).times(factor).toDecimalPlaces(4))
              : null;
        const currentPresPrice = pr.price != null ? Number(pr.price) : null;
        const suggestedPresPrice = computePresentationSuggestedPrice({
          newCost: newPresCost,
          previousCost: previousPresCost,
          currentPrice: currentPresPrice,
          productEffectiveMarkupPct: cand.effectiveMarkup,
        });

        presSuggestions.push({
          presentationId: pr.id,
          name: pr.name,
          factor,
          isNew: false,
          sellEnabled: true,
          previousCost: previousPresCost,
          newCost: newPresCost,
          currentPrice: currentPresPrice,
          suggestedPrice: suggestedPresPrice,
        });
      }

      if (explicitlyUpdatedProductIds.has(cand.productId) && !hasNewSellablePresentations) {
        continue;
      }

      const hasAnySuggestedPresPrice = presSuggestions.some((p) => p.suggestedPrice != null);
      if (cand.effectiveMarkup == null && !hasAnySuggestedPresPrice && !hasNewSellablePresentations) {
        continue;
      }

      finalCandidates.push({
        productId: cand.productId,
        name: cand.name,
        sku: cand.sku,
        newCost: cand.newCost,
        currentPrice: cand.currentPrice,
        effectiveMarkup: cand.effectiveMarkup,
        ...(presSuggestions.length > 0 ? { presentations: presSuggestions } : {}),
        hasNewSellablePresentations,
      });
    }

    if (finalCandidates.length === 0) {
      return empty;
    }

    return computePurchasePriceSuggestions({
      candidates: finalCandidates,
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

        // 452a (Decisión 10): Si la compra original tenía IVA o descuento y el cliente viejo
        // no manda campos financieros, rechazar con mensaje claro para nunca achicar la deuda en silencio.
        const existingHasFinancialBreakdown =
          (purchase.taxAmount != null && Number(purchase.taxAmount) > 0) ||
          (purchase.discountAmount != null && Number(purchase.discountAmount) > 0) ||
          purchase.costIncludesTax !== null;
        const incomingHasFinancialFields = hasAnyPurchaseFinancialFields(dto, dto.items);
        if (existingHasFinancialBreakdown && !incomingHasFinancialFields) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'PURCHASE_FINANCIALS_REQUIRED_FOR_CORRECTION',
            message:
              'Esta compra tiene desglose de IVA o descuento. Actualizá la aplicación para poder corregirla sin alterar el total ni la cuenta por pagar.',
          });
        }

        // 443a: Bloquear corrección si la compra tiene devoluciones a proveedor o créditos aplicados activos
        const activeReturnsCount = await tx.supplierReturn.count({
          where: { purchaseId: id, businessId, status: 'ACTIVE' },
        });
        if (activeReturnsCount > 0) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: 'PURCHASE_HAS_ACTIVE_RETURNS',
            message:
              'No podés corregir esta compra porque tiene devoluciones al proveedor activas. Anulá las devoluciones primero.',
          });
        }
        if (purchase.payableAccount) {
          const activeCreditAppsCount = await tx.supplierCreditApplication.count({
            where: {
              payableAccountId: purchase.payableAccount.id,
              businessId,
              status: 'ACTIVE',
            },
          });
          if (activeCreditAppsCount > 0) {
            throw new UnprocessableEntityException({
              statusCode: 422,
              error: 'Unprocessable Entity',
              code: 'PURCHASE_HAS_ACTIVE_CREDIT_APPLICATIONS',
              message:
                'No podés corregir esta compra porque su cuenta por pagar tiene saldos a favor aplicados. Anulá esas aplicaciones primero.',
            });
          }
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

        // 468b: Si la compra entró a una bodega secundaria, bloquear sus saldos después de pos_products
        const purchaseWhId = purchase.warehouseId || null;
        const purchaseWhRecord = purchaseWhId
          ? await tx.posWarehouse.findFirst({
              where: { id: purchaseWhId, businessId },
              select: { id: true, name: true, isMain: true, isActive: true },
            })
          : null;
        const isSecondaryPurchaseWh = Boolean(purchaseWhRecord && !purchaseWhRecord.isMain);
        const lockedCorrectionWhStocks = isSecondaryPurchaseWh
          ? await this.warehousesService.ensureAndLockWarehouseStocksInTx(
              tx,
              businessId,
              [purchaseWhRecord!.id],
              allProductIds,
            )
          : null;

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
          packagingLevels: StoredPackagingLevel[] | null;
          quantity: number;
          baseQty: number;
          unitCostDec: Prisma.Decimal;
          unitCostEdited: boolean;
          baseUnitCostDec: Prisma.Decimal;
          subtotalDec: Prisma.Decimal;
          grossUnitCostDec: Prisma.Decimal | null;
          lineDiscountPctDec: Prisma.Decimal | null;
          lineDiscountAmountDec: Prisma.Decimal | null;
          taxExempt: boolean | null;
          taxAmountDec: Prisma.Decimal | null;
          rawLineTotal: number | null;
          rawGrossUnitCost: number | null;
          rawLineDiscountPct: number | null;
          rawLineDiscountAmount: number | null;
          rawTaxExempt: boolean | null;
          rawTaxAmount: number | null;
          lotNumber: string | null;
          expiryDate: Date | null;
          updatePrice: boolean;
          newPrice?: number;
        };

        const oldItemById = new Map(purchase.items.map((o) => [o.id, o]));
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
          let packagingLevels: StoredPackagingLevel[] | null = null;
          let validQty: number;

          const inputLevels =
            Array.isArray(item.packagingLevels) && item.packagingLevels.length > 0
              ? normalizeStoredPackagingLevels(item.packagingLevels)
              : null;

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
            packagingLevels = inputLevels;
          } else {
            // 390c (#9): En una corrección, si la línea no trae presentationId, respetar packagingLevels/conversionFactor
            // enviados, o conservar el factor/empaque previo de esa línea si no se enviaron cambios (nunca resetear a 1).
            const explicitFactorProvided =
              item.conversionFactor !== undefined && item.conversionFactor !== null;
            const explicitLevelsProvided =
              item.packagingLevels !== undefined && item.packagingLevels !== null;
            const matchedOldForPreserve =
              item.id && oldItemById.has(item.id.trim())
                ? oldItemById.get(item.id.trim())!
                : (() => {
                    const sameProdOld = purchase.items.filter(
                      (o) => o.productId === product.id && !o.presentationId,
                    );
                    return sameProdOld.length === 1 ? sameProdOld[0] : null;
                  })();

            if (inputLevels && inputLevels.length > 0) {
              packagingLevels = inputLevels;
              conversionFactor = computeFactorFromLevels(inputLevels);
              presentationName =
                item.presentationName !== undefined
                  ? item.presentationName?.trim() || inputLevels[0].name
                  : inputLevels[0].name;
            } else if (explicitFactorProvided) {
              conversionFactor = round3(Number(item.conversionFactor));
              if (!Number.isFinite(conversionFactor) || conversionFactor <= 0) {
                throw new BadRequestException('El factor de conversión debe ser mayor que 0.');
              }
              presentationName =
                item.presentationName !== undefined
                  ? item.presentationName?.trim() || null
                  : matchedOldForPreserve?.presentationName ?? (conversionFactor > 1 ? 'Empaque' : null);
              packagingLevels =
                item.packagingLevels === null
                  ? null
                  : normalizeStoredPackagingLevels(matchedOldForPreserve?.packagingLevels);
            } else if (
              !explicitLevelsProvided &&
              item.presentationId === undefined &&
              matchedOldForPreserve &&
              !matchedOldForPreserve.presentationId
            ) {
              conversionFactor = round3(Number(matchedOldForPreserve.conversionFactor ?? 1));
              presentationName =
                item.presentationName !== undefined
                  ? item.presentationName?.trim() || null
                  : matchedOldForPreserve.presentationName || null;
              packagingLevels = normalizeStoredPackagingLevels(
                matchedOldForPreserve.packagingLevels,
              );
            } else {
              conversionFactor = 1;
              presentationName = item.presentationName?.trim() || null;
              packagingLevels = null;
            }

            if (conversionFactor > 1) {
              validQty = validateProductQuantity(
                presentationName || 'Empaque',
                item.quantity,
                product.name,
                false,
                false,
              );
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
          }

          const baseQty = round3(validQty * conversionFactor);
          const factorDec = new Prisma.Decimal(conversionFactor);
          const unitCostDec = new Prisma.Decimal(item.unitCost).toDecimalPlaces(4);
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
            packagingLevels,
            quantity: validQty,
            baseQty,
            unitCostDec,
            unitCostEdited: Boolean(item.unitCostEdited),
            baseUnitCostDec,
            subtotalDec,
            grossUnitCostDec: null,
            lineDiscountPctDec: null,
            lineDiscountAmountDec: null,
            taxExempt: item.taxExempt ?? null,
            taxAmountDec: null,
            rawLineTotal: item.lineTotal ?? null,
            rawGrossUnitCost: item.grossUnitCost ?? null,
            rawLineDiscountPct: item.lineDiscountPct ?? null,
            rawLineDiscountAmount: item.lineDiscountAmount ?? null,
            rawTaxExempt: item.taxExempt ?? null,
            rawTaxAmount: item.taxAmount ?? null,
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

        // 6b (419a): Proteger líneas emparejadas cuando un cliente instalado reenvía el costo
        // redondeado a 2 decimales sin haberlo editado. Con unitCostEdited=true se respeta siempre.
        for (const { oldItem, newLine } of matchedPairs) {
          const oldCost4 = new Prisma.Decimal(oldItem.unitCost.toString()).toDecimalPlaces(4);
          const oldCost2 = oldCost4.toDecimalPlaces(2);
          const incomingCost4 = newLine.unitCostDec.toDecimalPlaces(4);

          if (
            !newLine.unitCostEdited &&
            !oldCost4.equals(oldCost2) &&
            incomingCost4.equals(oldCost2)
          ) {
            newLine.unitCostDec = oldCost4;
          } else {
            newLine.unitCostDec = incomingCost4;
          }

          const factorDec = new Prisma.Decimal(newLine.conversionFactor);
          newLine.baseUnitCostDec =
            newLine.conversionFactor !== 1
              ? newLine.unitCostDec.dividedBy(factorDec).toDecimalPlaces(4)
              : newLine.unitCostDec;

          const qtyUnchanged = Math.abs(newLine.quantity - Number(oldItem.quantity)) <= 0.0005;
          const costUnchanged = newLine.unitCostDec.equals(oldCost4);
          newLine.subtotalDec =
            qtyUnchanged && costUnchanged
              ? new Prisma.Decimal(oldItem.subtotal.toString()).toDecimalPlaces(2)
              : new Prisma.Decimal(newLine.quantity)
                  .times(newLine.unitCostDec)
                  .toDecimalPlaces(2);
        }

        // Recalcular total final sobre los costos/subtotales efectivos reconciliados (y 452a si hay desglose financiero)
        let resolvedCorrectionFinancials: ResolvedPurchaseFinancials | null = null;
        if (incomingHasFinancialFields) {
          resolvedCorrectionFinancials = resolvePurchaseFinancials(
            dto,
            incomingLines.map((l) => ({
              quantity: l.quantity,
              unitCost: Number(l.unitCostDec),
              lineTotal: l.rawLineTotal,
              grossUnitCost: l.rawGrossUnitCost,
              lineDiscountPct: l.rawLineDiscountPct,
              lineDiscountAmount: l.rawLineDiscountAmount,
              taxExempt: l.rawTaxExempt,
              taxAmount: l.rawTaxAmount,
            })),
          );
          for (let i = 0; i < incomingLines.length; i++) {
            const l = incomingLines[i];
            const fi = resolvedCorrectionFinancials.items[i];
            l.unitCostDec = fi.effectiveUnitCostDec;
            const factorDec = new Prisma.Decimal(l.conversionFactor);
            l.baseUnitCostDec =
              l.conversionFactor !== 1
                ? l.unitCostDec.dividedBy(factorDec).toDecimalPlaces(4)
                : l.unitCostDec;
            l.subtotalDec = fi.subtotalDec;
            l.grossUnitCostDec = fi.grossUnitCostDec;
            l.lineDiscountPctDec = fi.lineDiscountPctDec;
            l.lineDiscountAmountDec = fi.lineDiscountAmountDec;
            l.taxExempt = fi.taxExempt;
            l.taxAmountDec = fi.taxAmountDec;
          }
          newTotalDec = resolvedCorrectionFinancials.totalDec.toDecimalPlaces(2);
        } else {
          newTotalDec = new Prisma.Decimal(0);
          for (const { newLine } of matchedPairs) {
            newTotalDec = newTotalDec.plus(newLine.subtotalDec);
          }
          for (const added of addedLines) {
            newTotalDec = newTotalDec.plus(added.subtotalDec);
          }
          newTotalDec = newTotalDec.toDecimalPlaces(2);
        }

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
        if (resolvedCorrectionFinancials && !resolvedCorrectionFinancials.isLegacy) {
          const prevSub = purchase.subtotal != null ? Number(purchase.subtotal) : null;
          const nextSub = resolvedCorrectionFinancials.subtotalDec != null ? Number(resolvedCorrectionFinancials.subtotalDec) : null;
          if (prevSub !== nextSub) headerChanges.subtotal = { before: prevSub, after: nextSub };
          const prevDisc = purchase.discountAmount != null ? Number(purchase.discountAmount) : null;
          const nextDisc = resolvedCorrectionFinancials.discountAmountDec != null ? Number(resolvedCorrectionFinancials.discountAmountDec) : null;
          if (prevDisc !== nextDisc) headerChanges.discountAmount = { before: prevDisc, after: nextDisc };
          const prevTax = purchase.taxAmount != null ? Number(purchase.taxAmount) : null;
          const nextTax = resolvedCorrectionFinancials.taxAmountDec != null ? Number(resolvedCorrectionFinancials.taxAmountDec) : null;
          if (prevTax !== nextTax) headerChanges.taxAmount = { before: prevTax, after: nextTax };
          if ((purchase.costIncludesTax ?? null) !== resolvedCorrectionFinancials.costIncludesTax) {
            headerChanges.costIncludesTax = {
              before: purchase.costIncludesTax ?? null,
              after: resolvedCorrectionFinancials.costIncludesTax,
            };
          }
          const prevTot = Number(new Prisma.Decimal(purchase.total.toString()).toDecimalPlaces(2));
          const nextTot = Number(newTotalDec);
          if (Math.abs(prevTot - nextTot) > 0.005) {
            headerChanges.total = { before: prevTot, after: nextTot };
          }
        }

        const modifiedItemsSummary: any[] = [];
        for (const { oldItem, newLine } of matchedPairs) {
          const oldQty = Number(oldItem.quantity);
          const oldUnitCost = Number(oldItem.unitCost);
          const oldPresId = oldItem.presentationId || null;
          const oldPresName = oldItem.presentationName || null;
          const oldFactor = Number(oldItem.conversionFactor ?? 1);
          const oldLevels = oldItem.packagingLevels ?? null;
          const oldLot = oldItem.lotNumber || null;
          const oldExp = toYmd(oldItem.expiryDate);
          const newExp = toYmd(newLine.expiryDate);
          const effectiveNewLot = newLine.lotNumber ?? (newLine.isTracked ? oldLot : null);

          const changed =
            Math.abs(newLine.quantity - oldQty) > 0.0005 ||
            Math.abs(Number(newLine.unitCostDec) - oldUnitCost) > 0.00005 ||
            oldPresId !== newLine.presentationId ||
            oldPresName !== newLine.presentationName ||
            Math.abs(newLine.conversionFactor - oldFactor) > 0.0005 ||
            JSON.stringify(oldLevels) !== JSON.stringify(newLine.packagingLevels ?? null) ||
            oldLot !== effectiveNewLot ||
            oldExp !== newExp ||
            newLine.updatePrice;

          if (changed) {
            modifiedItemsSummary.push({
              productId: newLine.productId,
              productName: newLine.product.name,
              before: {
                quantity: oldQty,
                unitCost: Number(new Prisma.Decimal(oldItem.unitCost.toString()).toDecimalPlaces(4)),
                subtotal: Number(new Prisma.Decimal(oldItem.subtotal.toString()).toDecimalPlaces(2)),
                presentationId: oldPresId,
                presentationName: oldPresName,
                conversionFactor: oldFactor,
                packagingLevels: oldLevels,
                lotNumber: oldLot,
                expiryDate: oldExp,
              },
              after: {
                quantity: newLine.quantity,
                unitCost: Number(newLine.unitCostDec.toDecimalPlaces(4)),
                subtotal: Number(newLine.subtotalDec),
                presentationId: newLine.presentationId,
                presentationName: newLine.presentationName,
                conversionFactor: newLine.conversionFactor,
                packagingLevels: newLine.packagingLevels ?? null,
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
            if (isSecondaryPurchaseWh && lockedCorrectionWhStocks && purchaseWhRecord) {
              const whRow = lockedCorrectionWhStocks.get(`${purchaseWhRecord.id}:${pid}`);
              const currentStock = whRow ? whRow.quantity : 0;
              const resultingStock = round3(currentStock + netDelta);
              if (resultingStock < 0) {
                negativeStockViolations.push({
                  productId: prod.id,
                  productName: prod.name,
                  stockActual: currentStock,
                  cantidadQueSeQuitaria: round3(Math.abs(netDelta)),
                  warehouseName: purchaseWhRecord.name,
                } as any);
              }
            } else {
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
        }

        if (isSecondaryPurchaseWh) {
          // 468c: Si la corrección devolvería/agregaría existencia a una bodega desactivada, rechazar
          if (purchaseWhRecord && !purchaseWhRecord.isActive) {
            const wouldAddToInactiveWh = Array.from(nonBatchDeltaByProduct.values()).some(
              (delta) => delta > 0,
            );
            if (wouldAddToInactiveWh) {
              throw new UnprocessableEntityException({
                statusCode: 422,
                error: 'Unprocessable Entity',
                code: 'WAREHOUSE_INACTIVE',
                message: `Activá primero la bodega ${purchaseWhRecord.name}.`,
              });
            }
          }

          for (const line of incomingLines) {
            this.warehousesService.assertProductEligibleForSecondaryWarehouse(line.product);
            if (line.isTracked) {
              throw new BadRequestException({
                statusCode: 400,
                error: 'Bad Request',
                code: 'BATCH_PRODUCT_WAREHOUSE_NOT_SUPPORTED',
                message: `El producto "${line.product.name}" usa control de lotes y no puede agregarse a una compra de "${purchaseWhRecord!.name}".`,
              });
            }
          }
        }

        if (negativeStockViolations.length > 0) {
          const whHint = isSecondaryPurchaseWh && purchaseWhRecord
            ? ` En "${purchaseWhRecord.name}": ${negativeStockViolations
                .map((v: any) => `"${v.productName}" tiene ${v.stockActual} y se quitarían ${v.cantidadQueSeQuitaria}`)
                .join('; ')}.`
            : '';
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: 'PURCHASE_CORRECTION_NEGATIVE_STOCK',
            message: `La corrección dejaría existencia negativa en uno o más productos.${whHint}`,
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
            packagingLevels: i.packagingLevels ?? null,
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
            conversionFactor: l.conversionFactor,
            packagingLevels: l.packagingLevels ?? null,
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
            conversionFactor: Number(i.conversionFactor ?? 1),
            packagingLevels: i.packagingLevels ?? null,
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
              packagingLevels: newLine.packagingLevels
                ? (newLine.packagingLevels as any)
                : Prisma.JsonNull,
              ...(resolvedCorrectionFinancials && !resolvedCorrectionFinancials.isLegacy
                ? {
                    grossUnitCost: newLine.grossUnitCostDec,
                    lineDiscountPct: newLine.lineDiscountPctDec,
                    lineDiscountAmount: newLine.lineDiscountAmountDec,
                    taxExempt: newLine.taxExempt,
                    taxAmount: newLine.taxAmountDec,
                  }
                : {}),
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
              ...(line.packagingLevels ? { packagingLevels: line.packagingLevels as any } : {}),
              ...(resolvedCorrectionFinancials && !resolvedCorrectionFinancials.isLegacy
                ? {
                    grossUnitCost: line.grossUnitCostDec,
                    lineDiscountPct: line.lineDiscountPctDec,
                    lineDiscountAmount: line.lineDiscountAmountDec,
                    taxExempt: line.taxExempt,
                    taxAmount: line.taxAmountDec,
                  }
                : {}),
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
          const movCost =
            latestBaseCostByProduct.get(pid) ??
            (freshProd.cost != null ? new Prisma.Decimal(freshProd.cost.toString()) : null);

          if (isSecondaryPurchaseWh && lockedCorrectionWhStocks && purchaseWhRecord) {
            const whRow = lockedCorrectionWhStocks.get(`${purchaseWhRecord.id}:${pid}`)!;
            const stockBefore = whRow.quantity;
            const stockAfter = round3(stockBefore + netDelta);
            await tx.posWarehouseStock.update({
              where: { id: whRow.id },
              data: { quantity: { increment: netDelta } },
            });
            await tx.stockMovement.create({
              data: {
                businessId,
                productId: pid,
                userId,
                warehouseId: purchaseWhRecord.id,
                type: StockMovementType.CORRECCION_COMPRA,
                quantity: netDelta,
                stockBefore,
                stockAfter,
                cost: movCost,
                concept: `${revConceptPrefix} [${purchaseWhRecord.name}]`,
                reference: purchase.id,
                batchId: null,
              },
            });
          } else {
            const stockBefore = round3(Number(freshProd.stock));
            const stockAfter = round3(stockBefore + netDelta);

            await tx.product.update({
              where: { id: pid },
              data: { stock: { increment: netDelta } },
            });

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
                newCalculatedPrice = calculatePriceFromMarkup(
                  newBaseCostNum,
                  effectiveMarkup,
                );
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
            ...(resolvedCorrectionFinancials && !resolvedCorrectionFinancials.isLegacy
              ? {
                  subtotal: resolvedCorrectionFinancials.subtotalDec,
                  discountAmount: resolvedCorrectionFinancials.discountAmountDec,
                  discountPct: resolvedCorrectionFinancials.discountPctDec,
                  taxAmount: resolvedCorrectionFinancials.taxAmountDec,
                  taxRate: resolvedCorrectionFinancials.taxRateDec,
                  costIncludesTax: resolvedCorrectionFinancials.costIncludesTax,
                }
              : {}),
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

      // 443a: Bloquear anulación si la compra tiene devoluciones a proveedor activas
      const activeReturnsCount = await tx.supplierReturn.count({
        where: { purchaseId: id, businessId, status: 'ACTIVE' },
      });
      if (activeReturnsCount > 0) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'PURCHASE_HAS_ACTIVE_RETURNS',
          message:
            'No podés anular esta compra porque tiene devoluciones al proveedor activas. Anulá las devoluciones primero.',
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

        const activeCreditAppsCount = await tx.supplierCreditApplication.count({
          where: { payableAccountId: payable.id, businessId, status: 'ACTIVE' },
        });
        if (activeCreditAppsCount > 0) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: 'PURCHASE_HAS_ACTIVE_CREDIT_APPLICATIONS',
            message:
              'No podés anular esta compra porque su cuenta por pagar tiene saldos a favor aplicados. Anulá esas aplicaciones primero.',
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
      // 468b: Bloquear pos_products en orden ascendente y luego saldos de bodega si la compra entró a otra bodega
      const voidOrderedProdIds = Array.from(
        new Set(purchase.items.map((it) => it.productId)),
      ).sort();
      if (voidOrderedProdIds.length > 0) {
        await tx.$executeRaw`
          SELECT "id" FROM "pos_products"
          WHERE "businessId" = ${businessId}
            AND "id" = ANY(${voidOrderedProdIds}::text[])
          ORDER BY "id" ASC
          FOR UPDATE;
        `;
      }

      const voidWhId = purchase.warehouseId || null;
      const voidWhRecord = voidWhId
        ? await tx.posWarehouse.findFirst({
            where: { id: voidWhId, businessId },
            select: { id: true, name: true, isMain: true },
          })
        : null;
      const isSecondaryVoidWh = Boolean(voidWhRecord && !voidWhRecord.isMain);
      const lockedVoidWhStocks = isSecondaryVoidWh
        ? await this.warehousesService.ensureAndLockWarehouseStocksInTx(
            tx,
            businessId,
            [voidWhRecord!.id],
            voidOrderedProdIds,
          )
        : null;

      const voidRevertByProduct = new Map<string, { product: any; totalRevertBaseQty: number }>();
      for (const item of purchase.items) {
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
        if (isSecondaryVoidWh && lockedVoidWhStocks && voidWhRecord) {
          const whRow = lockedVoidWhStocks.get(`${voidWhRecord.id}:${product.id}`);
          const currentStock = whRow ? whRow.quantity : 0;
          const resultingStock = round3(currentStock - totalRevertBaseQty);
          if (resultingStock < 0) {
            throw new UnprocessableEntityException({
              statusCode: 422,
              error: 'Unprocessable Entity',
              code: 'PURCHASE_VOID_INSUFFICIENT_STOCK',
              message: {
                code: 'PURCHASE_VOID_INSUFFICIENT_STOCK',
                message: `No se puede anular la compra: en "${voidWhRecord.name}" solo hay ${currentStock} de "${product.name}" y se necesitan ${totalRevertBaseQty} para revertir.`,
                productId: product.id,
                productName: product.name,
                warehouseId: voidWhRecord.id,
                warehouseName: voidWhRecord.name,
                currentStock,
                revertQuantity: totalRevertBaseQty,
                resultingStock,
              },
            });
          }
        } else {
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
      }

      const business = await tx.business.findUnique({
        where: { id: purchase.businessId },
        select: { id: true, tracksBatches: true },
      });

      const runningVoidWhStock = new Map<string, number>();
      if (isSecondaryVoidWh && lockedVoidWhStocks && voidWhRecord) {
        for (const pid of voidOrderedProdIds) {
          const r = lockedVoidWhStocks.get(`${voidWhRecord.id}:${pid}`);
          runningVoidWhStock.set(pid, r ? r.quantity : 0);
        }
      }

      // Revert stock and handle cost history (cantidad base)
      for (const item of purchase.items) {
        const product = await tx.product.findUniqueOrThrow({ where: { id: item.productId } });
        const factor = (item as any).conversionFactor != null ? Number((item as any).conversionFactor) : 1;
        const qty = round3(Number(item.quantity) * factor);
        const stockBefore = isSecondaryVoidWh
          ? (runningVoidWhStock.get(product.id) ?? 0)
          : Number(product.stock);
        const stockAfter = round3(stockBefore - qty);
        if (isSecondaryVoidWh) {
          runningVoidWhStock.set(product.id, stockAfter);
        }
        const isTracked = this.batchesService.isTracked(business, product);

        let batchIdForMovement: string | null = null;

        if (product.trackStock) {
          if (isSecondaryVoidWh && lockedVoidWhStocks && voidWhRecord) {
            const whRow = lockedVoidWhStocks.get(`${voidWhRecord.id}:${product.id}`)!;
            await tx.posWarehouseStock.update({
              where: { id: whRow.id },
              data: { quantity: { decrement: qty } },
            });
          } else if (isTracked) {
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
              warehouseId: isSecondaryVoidWh ? voidWhRecord!.id : null,
              type: StockMovementType.AJUSTE,
              quantity: -qty,
              stockBefore,
              stockAfter,
              cost: product.cost != null ? new Prisma.Decimal(product.cost.toString()) : null,
              concept: (item as any).presentationName
                ? `Anulación compra ${purchase.invoiceNumber || purchase.id} (${item.quantity} × ${(item as any).presentationName})${isSecondaryVoidWh ? ` [${voidWhRecord!.name}]` : ''}: ${dto.reason.trim()}`
                : `Anulación compra ${purchase.invoiceNumber || purchase.id}${isSecondaryVoidWh ? ` [${voidWhRecord!.name}]` : ''}: ${dto.reason.trim()}`,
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
      subtotal:
        purchase.subtotal != null
          ? Number(new Prisma.Decimal(purchase.subtotal.toString()).toDecimalPlaces(2))
          : null,
      discountAmount:
        purchase.discountAmount != null
          ? Number(new Prisma.Decimal(purchase.discountAmount.toString()).toDecimalPlaces(2))
          : null,
      discountPct:
        purchase.discountPct != null
          ? Number(new Prisma.Decimal(purchase.discountPct.toString()).toDecimalPlaces(4))
          : null,
      taxAmount:
        purchase.taxAmount != null
          ? Number(new Prisma.Decimal(purchase.taxAmount.toString()).toDecimalPlaces(2))
          : null,
      taxRate:
        purchase.taxRate != null
          ? Number(new Prisma.Decimal(purchase.taxRate.toString()).toDecimalPlaces(4))
          : null,
      costIncludesTax: purchase.costIncludesTax ?? null,
      items: (purchase.items || []).map((i: any) => {
        const qty = Number(i.quantity);
        const factor = i.conversionFactor != null ? Number(i.conversionFactor) : 1;
        return {
          ...i,
          quantity: qty,
          unitCost: Number(new Prisma.Decimal(i.unitCost != null ? i.unitCost.toString() : 0).toDecimalPlaces(2)),
          unitCostExact: Number(new Prisma.Decimal(i.unitCost != null ? i.unitCost.toString() : 0).toDecimalPlaces(4)),
          subtotal: Number(new Prisma.Decimal(i.subtotal != null ? i.subtotal.toString() : 0).toDecimalPlaces(2)),
          grossUnitCost:
            i.grossUnitCost != null
              ? Number(new Prisma.Decimal(i.grossUnitCost.toString()).toDecimalPlaces(4))
              : null,
          lineDiscountPct:
            i.lineDiscountPct != null
              ? Number(new Prisma.Decimal(i.lineDiscountPct.toString()).toDecimalPlaces(4))
              : null,
          lineDiscountAmount:
            i.lineDiscountAmount != null
              ? Number(new Prisma.Decimal(i.lineDiscountAmount.toString()).toDecimalPlaces(2))
              : null,
          taxExempt: i.taxExempt ?? null,
          taxAmount:
            i.taxAmount != null
              ? Number(new Prisma.Decimal(i.taxAmount.toString()).toDecimalPlaces(2))
              : null,
          batchNumber: i.lotNumber ?? null,
          presentationId: i.presentationId ?? null,
          presentationName: i.presentationName ?? null,
          conversionFactor: factor,
          baseQty: round3(qty * factor),
          packagingLevels: i.packagingLevels ?? null,
        };
      }),
      payableAccount: purchase.payableAccount
        ? (() => {
            const orig = Number(
              new Prisma.Decimal(
                purchase.payableAccount.originalAmount != null
                  ? purchase.payableAccount.originalAmount.toString()
                  : 0,
              ).toDecimalPlaces(2),
            );
            const ret = Number(
              new Prisma.Decimal(
                purchase.payableAccount.returnedAmount != null
                  ? purchase.payableAccount.returnedAmount.toString()
                  : 0,
              ).toDecimalPlaces(2),
            );
            return {
              ...purchase.payableAccount,
              originalAmount: orig,
              returnedAmount: ret,
              grossOriginalAmount: Math.round((orig + ret) * 100) / 100,
              balance: Number(
                new Prisma.Decimal(
                  purchase.payableAccount.balance != null
                    ? purchase.payableAccount.balance.toString()
                    : 0,
                ).toDecimalPlaces(2),
              ),
              payments: (purchase.payableAccount.payments || []).map((p: any) => ({
                ...p,
                amount: Number(
                  new Prisma.Decimal(p.amount != null ? p.amount.toString() : 0).toDecimalPlaces(2),
                ),
                paidBy: p.paidByUser,
              })),
            };
          })()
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
    const updatedPresentations: Array<{
      productId: string;
      presentationId: string;
      name: string;
      oldPrice: number;
      newPrice: number;
      oldSellEnabled: boolean;
      sellEnabled: boolean;
    }> = [];

    await this.prisma.$transaction(async (tx) => {
      const processedProductIds = new Set<string>();
      for (const item of purchase.items) {
        if (!item.product) continue;
        const requested = dto.items?.find((i) => i.productId === item.productId);
        if (dto.items && dto.items.length > 0 && !requested) {
          continue;
        }
        if (processedProductIds.has(item.productId)) {
          continue;
        }
        processedProductIds.add(item.productId);

        const product = item.product;
        const hasPresentationUpdatesOnly =
          Boolean(requested?.presentationUpdates && requested.presentationUpdates.length > 0) &&
          requested?.newPrice === undefined &&
          requested?.markupPct === undefined;

        const effectiveMarkup = requested?.markupPct ?? product.markupPct ?? business?.defaultMarkupPct ?? null;
        let newPrice: number | null = null;

        if (!hasPresentationUpdatesOnly) {
          if (requested?.newPrice != null && requested.newPrice >= 0) {
            newPrice = Number(requested.newPrice);
          } else if (effectiveMarkup != null) {
            const factor = (item as any).conversionFactor != null ? Number((item as any).conversionFactor) : 1;
            const cost = Number(item.unitCost) / (factor || 1);
            newPrice = calculatePriceFromMarkup(cost, effectiveMarkup);
          }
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

        // 390c (#10): Actualizar precio y/o sellEnabled de presentaciones en la misma transacción
        if (requested?.presentationUpdates && requested.presentationUpdates.length > 0) {
          for (const pu of requested.presentationUpdates) {
            const pres = await tx.productPresentation.findFirst({
              where: {
                id: pu.presentationId,
                businessId,
                productId: product.id,
              },
            });
            if (!pres) {
              throw new NotFoundException(
                `Presentación "${pu.presentationId}" no encontrada para "${product.name}".`,
              );
            }

            const oldPresPrice = Number(pres.price ?? 0);
            const nextPresPrice =
              pu.newPrice != null && Number(pu.newPrice) >= 0
                ? Number(pu.newPrice)
                : oldPresPrice;
            const oldSellEnabled = pres.sellEnabled !== false;
            const nextSellEnabled =
              pu.sellEnabled !== undefined ? Boolean(pu.sellEnabled) : oldSellEnabled;

            if (
              (pu.sellEnabled === true || (nextSellEnabled && pu.newPrice !== undefined)) &&
              nextPresPrice <= 0
            ) {
              throw new BadRequestException({
                statusCode: 400,
                error: 'Bad Request',
                code: 'PRESENTATION_SELL_PRICE_REQUIRED',
                message:
                  'Poné un precio de venta antes de habilitar la venta de esta presentación.',
              });
            }

            if (pres.isActive && !oldSellEnabled && nextSellEnabled) {
              const activeSellableCount = await tx.productPresentation.count({
                where: {
                  businessId,
                  productId: product.id,
                  isActive: true,
                  sellEnabled: true,
                },
              });
              if (activeSellableCount >= MAX_SELLABLE_PRESENTATIONS_PER_PRODUCT) {
                throw new BadRequestException({
                  statusCode: 400,
                  error: 'Bad Request',
                  code: 'PRESENTATION_SELLABLE_LIMIT_EXCEEDED',
                  message: `Solo podés tener hasta ${MAX_SELLABLE_PRESENTATIONS_PER_PRODUCT} formas de venta activas por producto.`,
                });
              }
            }

            if (nextPresPrice !== oldPresPrice || nextSellEnabled !== oldSellEnabled) {
              await tx.productPresentation.update({
                where: { id: pres.id },
                data: {
                  price: new Prisma.Decimal(nextPresPrice),
                  sellEnabled: nextSellEnabled,
                },
              });

              await this.auditService.record(
                {
                  businessId,
                  userId,
                  userRole,
                  action: 'PRESENTATION_PRICE_UPDATED',
                  entityType: 'ProductPresentation',
                  entityId: pres.id,
                  before: { price: oldPresPrice, sellEnabled: oldSellEnabled },
                  after: { price: nextPresPrice, sellEnabled: nextSellEnabled },
                  reason: `Actualización de precio de presentación posterior a compra factura ${purchase.invoiceNumber || purchase.id}`,
                },
                tx,
              );

              updatedPresentations.push({
                productId: product.id,
                presentationId: pres.id,
                name: pres.name,
                oldPrice: oldPresPrice,
                newPrice: nextPresPrice,
                oldSellEnabled,
                sellEnabled: nextSellEnabled,
              });
            }
          }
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

    if (updatedPresentations.length > 0) {
      for (const up of updatedPresentations) {
        try {
          await this.sharedCatalogService.replicatePresentationUpsert(
            businessId,
            up.productId,
            up.presentationId,
          );
        } catch (err: any) {
          this.logger.warn(
            `[applyPriceUpdates] No se pudo replicar presentación ${up.presentationId}: ${err?.message || err}`,
          );
        }
      }
    }

    return {
      updatedCount: results.length,
      updatedProducts: results,
      updatedPresentations,
    };
  }
}

