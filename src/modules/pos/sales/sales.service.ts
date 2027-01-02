import {
  Injectable, NotFoundException, BadRequestException, ConflictException, ForbiddenException, UnprocessableEntityException, Logger,
} from "@nestjs/common";
import { BusinessProductType, CreditAccountStatus, CreditInstallmentStatus, PosPaymentMethod, Prisma, UserRole } from "@prisma/client";
import { PrismaService } from "../../../prisma/prisma.service";
import { BusinessProductsService } from "../../business-products/business-products.service";
import { CreateSaleDto } from "./dto/create-sale.dto";
import { CancelSaleDto } from "./dto/cancel-sale.dto";
import { VoidSaleDto } from "./dto/void-sale.dto";
import { CreateReturnDto } from "./dto/create-return.dto";

import { PoliciesService } from '../policies/policies.service';
import { ExchangeRateService } from '../exchange-rate/exchange-rate.service';
import { AuditService } from '../audit/audit.service';
import { ApprovalsService } from '../approvals/approvals.service';
import { PosAction } from '../permissions/permissions.service';
import { validateProductQuantity, round3 } from '../products/product-unit.util';
import { assertNotVariantParent } from '../products/variant.utils';
import { resolveLineUnitPrice, resolveChannelUnitPrice } from './utils/pricing.util';

import { BatchesService } from '../batches/batches.service';
import {
  isWebClientPlatform,
  NON_WEB_REGISTER_SOURCE_WHERE,
} from '../cash-register/cash-register-platform.util';
import { buildBusinessDateRange } from '../../../common/utils/date.util';
import {
  calculateSaleTotals,
  calculateTipFromTotal,
  isLineBlockedFromManualDiscount,
  RawSaleItemCalculationInput,
} from './utils/sale-calculation.util';
import { PreviewSaleDto } from './dto/preview-sale.dto';
import {
  evaluateLinePromotion,
  isPromotionActiveAt,
  PromotionRule,
} from '../promotions/promotions-engine.util';
import { PushService } from '../push/push.service';
import {
  canUserViewCosts,
  ResolvedUserPermissionsContext,
} from '../../../common/utils/user-permissions.util';
import { PushCategory } from '../push/push.constants';
import { buildRecipeBreakdown, RecipeBreakdownEntry } from '../../../common/utils/recipe.util';
import { formatWarrantySummary, WarrantiesService, WarrantySaleItemInput } from '../warranties/warranties.service';
import { resolveBranchAccess } from '../../../common/utils/branch-access.util';
import { UpdateSaleSellerDto } from './dto/update-sale-seller.dto';

@Injectable()
export class SalesService {
  private readonly logger = new Logger(SalesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly businessProductsService: BusinessProductsService,
    private readonly policiesService: PoliciesService,
    private readonly exchangeRateService: ExchangeRateService,
    private readonly auditService: AuditService,
    private readonly approvalsService: ApprovalsService,
    private readonly batchesService: BatchesService,
    private readonly pushService: PushService,
    private readonly warrantiesService: WarrantiesService,
  ) { }

  private formatSale(
    sale: any,
    userRole?: string,
    userPermissions?: ResolvedUserPermissionsContext,
  ) {
    if (!sale) return null;
    const hideCost = !canUserViewCosts(userPermissions, userRole);
    const totalDec =
      sale.total != null
        ? new Prisma.Decimal(sale.total.toString()).toDecimalPlaces(2)
        : new Prisma.Decimal(0);
    const totalNum = Number(totalDec);
    const formattedReturns = (sale.returns || []).map((r: any) => ({
      ...r,
      refundAmount: r.refundAmount != null ? Number(new Prisma.Decimal(r.refundAmount.toString()).toDecimalPlaces(2)) : 0,
      taxRefunded: r.taxRefunded != null ? Number(new Prisma.Decimal(r.taxRefunded.toString()).toDecimalPlaces(2)) : 0,
    }));
    const returnedDec = formattedReturns
      .reduce(
        (acc: Prisma.Decimal, r: any) =>
          acc.plus(new Prisma.Decimal((r.refundAmount ?? 0).toString()).toDecimalPlaces(2)),
        new Prisma.Decimal(0),
      )
      .toDecimalPlaces(2);
    const refundTotal = Number(returnedDec);
    const returnedTotal = refundTotal;
    const netTotal = Number(
      Prisma.Decimal.max(0, totalDec.minus(returnedDec)).toDecimalPlaces(2),
    );
    const returnStatus: 'none' | 'partial' | 'full' =
      sale.status === 'RETURNED' || sale.status === 'REFUNDED'
        ? 'full'
        : sale.status === 'PARTIALLY_RETURNED'
          ? 'partial'
          : returnedDec.gt(0)
            ? returnedDec.gte(totalDec)
              ? 'full'
              : 'partial'
            : 'none';
    const formattedItems = (sale.items || []).map((i: any) => {
      const returnedQtyNum =
        i.returnedQty != null
          ? Number(new Prisma.Decimal(i.returnedQty.toString()).toDecimalPlaces(3))
          : 0;
      const promoDiscountNum =
        i.promoDiscount != null
          ? Number(new Prisma.Decimal(i.promoDiscount.toString()).toDecimalPlaces(2))
          : 0;
      const conversionFactorNum = i.conversionFactor != null ? Number(i.conversionFactor) : 1;
      const itemCopy = {
        ...i,
        unit: i.unit || i.product?.unit || 'UND',
        presentationId: i.presentationId ?? null,
        presentationName: i.presentationName ?? null,
        conversionFactor: conversionFactorNum,
        baseQty: round3(Number(i.quantity || 0) * conversionFactorNum),
        promotionId: i.promotionId ?? null,
        promotionName: i.promotionName ?? null,
        promoDiscount: promoDiscountNum,
        priceTier: i.priceTier || 'RETAIL',
        price_tier: i.priceTier || 'RETAIL',
        returnedQty: returnedQtyNum,
        returnableQty: round3(Math.max(0, (i.quantity || 0) - returnedQtyNum)),
        batches: (i.batchAllocations || []).map((ba: any) => ({
          batchNumber: ba.batch?.batchNumber,
          expiryDate: ba.batch?.expiryDate,
          quantity: Number(ba.quantity),
        })),
        recipeBreakdown: Array.isArray(i.recipeBreakdown) ? i.recipeBreakdown : null,
        isBonus: Boolean(i.isBonus),
      };
      if (itemCopy.product) {
        if (hideCost) {
          delete itemCopy.product.cost;
          delete itemCopy.product.costAtTime;
          delete itemCopy.product.markupPct;
        }
      }
      if (hideCost) {
        delete itemCopy.cost;
        delete itemCopy.costAtTime;
        delete itemCopy.unitCost;
        delete itemCopy.costSource;
      }
      return itemCopy;
    });
    const promoDiscountTotal = Number(
      formattedItems
        .reduce(
          (acc: Prisma.Decimal, it: any) =>
            acc.plus(new Prisma.Decimal((it.promoDiscount ?? 0).toString()).toDecimalPlaces(2)),
          new Prisma.Decimal(0),
        )
        .toDecimalPlaces(2),
    );
    const itemsCount = round3(
      formattedItems.reduce((acc: number, it: any) => acc + Number(it.quantity || 0), 0),
    );
    const hasPromotion =
      promoDiscountTotal > 0 ||
      formattedItems.some(
        (it: any) => Boolean(it.promotionId) || Number(it.promoDiscount || 0) > 0,
      );
    return {
      ...sale,
      sellerId: sale.sellerId || null,
      sellerName: sale.sellerName || sale.seller?.name || null,
      sellerChangedAt: sale.sellerChangedAt ?? null,
      cashierName: sale.cashier?.name || null,
      refundTotal,
      returnedTotal,
      returnStatus,
      netTotal,
      itemsCount,
      hasPromotion,
      promoDiscountTotal,
      subtotal: sale.subtotal != null ? Number(new Prisma.Decimal(sale.subtotal.toString()).toDecimalPlaces(2)) : 0,
      total: totalNum,
      discountAmount: sale.discountAmount != null ? Number(new Prisma.Decimal(sale.discountAmount.toString()).toDecimalPlaces(2)) : 0,
      taxAmount: sale.taxAmount != null ? Number(new Prisma.Decimal(sale.taxAmount.toString()).toDecimalPlaces(2)) : 0,
      amountPaid: sale.amountPaid != null ? Number(new Prisma.Decimal(sale.amountPaid.toString()).toDecimalPlaces(2)) : 0,
      change: sale.change != null ? Number(new Prisma.Decimal(sale.change.toString()).toDecimalPlaces(2)) : 0,
      tip: sale.tip
        ? {
            id: sale.tip.id,
            saleId: sale.tip.saleId,
            cashRegisterId: sale.tip.cashRegisterId || null,
            waiterId: sale.tip.waiterId || null,
            waiterName: sale.tip.waiterName || null,
            amount: Number(new Prisma.Decimal(sale.tip.amount.toString()).toDecimalPlaces(2)),
            currency: sale.tip.currency,
            exchangeRate: sale.tip.exchangeRate != null ? Number(sale.tip.exchangeRate.toString()) : null,
            amountBase: Number(new Prisma.Decimal(sale.tip.amountBase.toString()).toDecimalPlaces(2)),
            paymentMethod: sale.tip.paymentMethod,
            bankId: sale.tip.bankId || null,
            bankName: sale.tip.bankName || null,
            reference: sale.tip.reference || null,
            status: sale.tip.status,
            createdAt: sale.tip.createdAt,
          }
        : null,
      items: formattedItems,
      returns: formattedReturns,
      ...(Array.isArray(sale.warranties)
        ? {
            warranties: sale.warranties.map((w: any) =>
              formatWarrantySummary({
                ...w,
                sale: w.sale || {
                  invoiceNumber: sale.invoiceNumber ?? null,
                  invoiceDate: sale.invoiceDate ?? null,
                },
              }),
            ),
          }
        : {}),
      payments: (sale.payments || []).map((p: any) => ({
        ...p,
        bankId: p.bankId || null,
        bankName: p.bankName || null,
        amount: p.amount != null ? Number(new Prisma.Decimal(p.amount.toString()).toDecimalPlaces(2)) : 0,
        amountTendered: p.amountTendered != null ? Number(new Prisma.Decimal(p.amountTendered.toString()).toDecimalPlaces(2)) : null,
        change: p.change != null ? Number(new Prisma.Decimal(p.change.toString()).toDecimalPlaces(2)) : 0,
        exchangeRate: p.exchangeRate != null ? Number(new Prisma.Decimal(p.exchangeRate.toString()).toDecimalPlaces(4)) : 1,
        amountBase: p.amountBase != null ? Number(new Prisma.Decimal(p.amountBase.toString()).toDecimalPlaces(2)) : 0,
      })),
      creditAccount: sale.creditAccount
        ? {
          ...sale.creditAccount,
          originalAmount: Number(sale.creditAccount.originalAmount),
          balance: Number(sale.creditAccount.balance),
          principalAmount: sale.creditAccount.principalAmount != null ? Number(sale.creditAccount.principalAmount) : null,
          downPaymentAmount: sale.creditAccount.downPaymentAmount != null ? Number(sale.creditAccount.downPaymentAmount) : 0,
          interestAmount: sale.creditAccount.interestAmount != null ? Number(sale.creditAccount.interestAmount) : 0,
          interestRate: sale.creditAccount.interestRate != null ? Number(sale.creditAccount.interestRate) : null,
          installments: (sale.creditAccount.installments && sale.creditAccount.installments.length > 0)
            ? sale.creditAccount.installments.map((inst: any) => ({
              ...inst,
              amount: Number(inst.amount),
              paidAmount: Number(inst.paidAmount),
            }))
            : [
              {
                id: `virtual-${sale.creditAccount.id}`,
                creditAccountId: sale.creditAccount.id,
                installmentNumber: 1,
                dueDate: sale.creditAccount.dueDate,
                amount: Number(sale.creditAccount.originalAmount),
                paidAmount: Math.max(0, Math.round((Number(sale.creditAccount.originalAmount) - Number(sale.creditAccount.balance)) * 100) / 100),
                status: sale.creditAccount.status,
                paidAt: sale.creditAccount.status === 'PAID' ? sale.creditAccount.updatedAt : null,
              },
            ],
          desglose: {
            totalProductos: sale.total != null ? Number(sale.total) : (sale.creditAccount.principalAmount != null ? Number(sale.creditAccount.principalAmount) + Number(sale.creditAccount.downPaymentAmount || 0) : Number(sale.creditAccount.originalAmount)),
            prima: sale.creditAccount.downPaymentAmount != null ? Number(sale.creditAccount.downPaymentAmount) : 0,
            fiado: sale.creditAccount.principalAmount != null ? Number(sale.creditAccount.principalAmount) : Number(sale.creditAccount.originalAmount),
            interestType: sale.creditAccount.interestType || null,
            interestRate: sale.creditAccount.interestRate != null ? Number(sale.creditAccount.interestRate) : 0,
            interestAmount: sale.creditAccount.interestAmount != null ? Number(sale.creditAccount.interestAmount) : 0,
            totalAPagar: Number(sale.creditAccount.originalAmount),
            balance: Number(sale.creditAccount.balance),
          },
        }
        : null,
    };
  }

  private async resolveAndCalculateCart(
    db: Prisma.TransactionClient | PrismaService,
    params: {
      businessId: string;
      business: {
        wholesaleEnabled?: boolean | null;
        useListPrice?: boolean | null;
        taxEnabled?: boolean | null;
        taxIncluded?: boolean | null;
        taxRate?: number | null;
        pedidosYaChannelEnabled?: boolean | null;
        pedidosYaCommissionPct?: number | null;
        pedidosYaTaxPct?: number | null;
        pedidosYaPriceMode?: string | null;
        pedidosYaRounding?: string | null;
        pedidosYaCapAtListPrice?: boolean | null;
      };
      policies: { priceOverrideEnabled?: boolean | null };
      dto: {
        items: Array<{
          productId?: string;
          presentationId?: string;
          productName?: string;
          barcode?: string;
          unitPrice?: number;
          quantity: number;
          discount?: number;
          subtotal?: number;
          listPrice?: number;
          taxable?: boolean;
          origin?: string;
        }>;
        discountAmount?: number;
        isSplitSale?: boolean;
        presaleTicketId?: string;
        applyPromotions?: boolean;
        isOfflineSync?: boolean;
      };
      saleChannel: string;
      effectiveDeliveryFee: number;
      isQuoteExpired?: boolean;
      lockedQuote?: any;
      quotedItems?: Array<{ productId: string | null; unitPrice: number }>;
      validatePriceMismatch: boolean;
      validateManualDiscountBlocked: boolean;
      includeRecipeComponents: boolean;
      now?: Date;
    },
  ) {
    const {
      businessId,
      business,
      policies,
      dto,
      saleChannel,
      effectiveDeliveryFee,
      isQuoteExpired = false,
      lockedQuote = null,
      quotedItems = [],
      validatePriceMismatch,
      validateManualDiscountBlocked,
      includeRecipeComponents,
    } = params;

    const now = params.now ?? new Date();
    const shouldApplyPromotions = Boolean(dto.applyPromotions);

    const [businessUnits, allActivePromotions] = await Promise.all([
      db.posUnit.findMany({
        where: { businessId },
        select: { code: true, allowsDecimals: true },
      }),
      shouldApplyPromotions
        ? db.posPromotion.findMany({
            where: { businessId, isActive: true },
          })
        : Promise.resolve([]),
    ]);

    const unitDecimalsMap = new Map<string, boolean>(
      businessUnits.map((u) => [u.code.toUpperCase(), u.allowsDecimals]),
    );
    const activePromotions: PromotionRule[] = shouldApplyPromotions
      ? allActivePromotions.filter((p) => isPromotionActiveAt(p, now, saleChannel))
      : [];

    const resolvedLines: Array<{
      itemIdx: number;
      item: any;
      product: any;
      presentation: any;
      unitCode: string;
      requestedQty: number;
      conversionFactor: number;
      baseQty: number;
      priceTier: string;
      effectiveUnitPrice: number;
      listPrice: number | null;
      taxable: boolean | null | undefined;
      itemAllowDiscount: boolean;
      itemDiscountClamped: number;
      promotionId: string | null;
      promotionName: string | null;
      promoDiscount: number;
    }> = [];

    const totalBaseDemandByProduct = new Map<string, { product: any; totalBaseQty: number }>();
    const totalRecipeCompDemand = new Map<string, { compProd: any; parentName: string; totalQty: number }>();
    const rawItemsForCalc: RawSaleItemCalculationInput[] = [];

    for (let itemIdx = 0; itemIdx < dto.items.length; itemIdx++) {
      const item = dto.items[itemIdx];
      let priceTier = 'RETAIL';
      let effectiveUnitPrice = item.unitPrice ?? 0;
      let product: any = null;
      let presentation: any = null;
      let unitCode = 'UND';
      let requestedQty = round3(item.quantity);
      let conversionFactor = 1;
      let baseQty = requestedQty;
      let promotionId: string | null = null;
      let promotionName: string | null = null;
      let promoDiscount = 0;

      if (item.productId) {
        product = await db.product.findFirst({
          where: { id: item.productId, businessId },
          include: {
            category: true,
            ...(includeRecipeComponents
              ? {
                  recipeComponents: {
                    include: {
                      componentProduct: true,
                    },
                  },
                }
              : {}),
          },
        });
        if (!product) throw new NotFoundException(`Producto ${item.productId} no encontrado`);
        assertNotVariantParent(product);

        const prodUnitCode = (product.unit || 'UND').trim().toUpperCase();
        unitCode = prodUnitCode;
        const unitAllowsDecimals =
          unitDecimalsMap.get(prodUnitCode) !== undefined
            ? Boolean(unitDecimalsMap.get(prodUnitCode))
            : prodUnitCode !== 'UND';

        if (item.presentationId) {
          presentation = await db.productPresentation.findFirst({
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
          if (presentation.sellEnabled === false) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'PRESENTATION_NOT_SELLABLE',
              message: `La presentación "${presentation.name}" de "${product.name}" es solo para compras y no está habilitada para venta.`,
            });
          }

          // Las presentaciones siempre se venden en cantidades enteras (salvo split sale)
          requestedQty = validateProductQuantity(
            presentation.name,
            item.quantity,
            product.name,
            Boolean(dto.isSplitSale),
            false,
          );
          conversionFactor = Number(presentation.factor);
          baseQty = round3(requestedQty * conversionFactor);

          // 294b / 294d: Ni promoDiscountPct fijo ni promociones dinámicas aplican a presentaciones
          const resolved = resolveChannelUnitPrice(
            {
              price: Number(presentation.price),
              wholesalePrice: presentation.wholesalePrice,
              wholesaleMinQty: presentation.wholesaleMinQty,
              listPrice: presentation.listPrice,
              promoDiscountPct: null,
            },
            requestedQty,
            business,
            saleChannel,
          );
          priceTier = resolved.priceTier;
          const expectedPrice = resolved.unitPrice;

          if (item.unitPrice !== undefined && item.unitPrice !== null) {
            const diff = Math.abs(item.unitPrice - expectedPrice);
            const isPresaleSellerLine = Boolean(dto.presaleTicketId && (item as any).origin === 'SELLER');
            const isQuotedPriceMatch =
              Boolean(lockedQuote && !isQuoteExpired) &&
              quotedItems.some(
                (qi) =>
                  qi.productId === item.productId &&
                  Math.abs(Number(qi.unitPrice) - Number(item.unitPrice)) <= 0.01,
              );
            if (
              validatePriceMismatch &&
              diff > 0.01 &&
              !policies.priceOverrideEnabled &&
              !dto.isSplitSale &&
              !isPresaleSellerLine &&
              !isQuotedPriceMatch
            ) {
              throw new BadRequestException({
                statusCode: 400,
                error: 'Bad Request',
                code: 'PRICE_MISMATCH',
                message: `El precio unitario enviado (${item.unitPrice}) no coincide con el precio correspondiente (${expectedPrice}) para "${product.name} (${presentation.name})"`,
              });
            }
            effectiveUnitPrice = item.unitPrice;
          } else {
            effectiveUnitPrice = expectedPrice;
          }
        } else {
          requestedQty = validateProductQuantity(
            prodUnitCode,
            item.quantity,
            product.name,
            Boolean(dto.isSplitSale),
            unitDecimalsMap.get(prodUnitCode),
          );
          conversionFactor = 1;
          baseQty = requestedQty;

          const defaultResolved = resolveChannelUnitPrice(product, requestedQty, business, saleChannel);
          const isPresaleSellerLine = Boolean(dto.presaleTicketId && (item as any).origin === 'SELLER');
          const isQuotedPriceMatch =
            Boolean(lockedQuote && !isQuoteExpired) &&
            quotedItems.some(
              (qi) =>
                qi.productId === item.productId &&
                Math.abs(Number(qi.unitPrice) - Number(item.unitPrice)) <= 0.01,
            );

          let promoApplied = false;
          if (shouldApplyPromotions && activePromotions.length > 0 && !dto.isSplitSale) {
            const retailResolved = resolveChannelUnitPrice(
              {
                price: Number(product.price),
                wholesalePrice: null,
                wholesaleMinQty: null,
                promoDiscountPct: null,
                listPrice: product.listPrice,
              },
              requestedQty,
              business,
              saleChannel,
            );
            const wholesaleUnitPrice =
              defaultResolved.priceTier === 'WHOLESALE' ? defaultResolved.unitPrice : null;

            let promoDecision = evaluateLinePromotion(
              {
                productId: product.id,
                parentProductId: product.parentProductId ?? null,
                categoryId: product.categoryId ?? null,
                presentationId: null,
                quantity: requestedQty,
                retailUnitPrice: retailResolved.unitPrice,
                unitAllowsDecimals,
                wholesaleUnitPrice,
              },
              activePromotions,
            );

            if (promoDecision.applied) {
              promoApplied = true;
              const expectedPrice = retailResolved.unitPrice;
              if (item.unitPrice !== undefined && item.unitPrice !== null) {
                const diff = Math.abs(item.unitPrice - expectedPrice);
                if (
                  validatePriceMismatch &&
                  diff > 0.01 &&
                  !policies.priceOverrideEnabled &&
                  !isPresaleSellerLine &&
                  !isQuotedPriceMatch
                ) {
                  throw new BadRequestException({
                    statusCode: 400,
                    error: 'Bad Request',
                    code: 'PRICE_MISMATCH',
                    message: `El precio unitario enviado (${item.unitPrice}) no coincide con el precio correspondiente (${expectedPrice}) para "${product.name}"`,
                  });
                }
                effectiveUnitPrice = item.unitPrice;
                if (diff > 0.01) {
                  promoDecision = evaluateLinePromotion(
                    {
                      productId: product.id,
                      parentProductId: product.parentProductId ?? null,
                      categoryId: product.categoryId ?? null,
                      presentationId: null,
                      quantity: requestedQty,
                      retailUnitPrice: effectiveUnitPrice,
                      unitAllowsDecimals,
                      wholesaleUnitPrice: null,
                    },
                    activePromotions,
                  );
                }
              } else {
                effectiveUnitPrice = expectedPrice;
              }

              if (promoDecision.applied) {
                priceTier = 'PROMO';
                promotionId = promoDecision.promotionId;
                promotionName = promoDecision.promotionName;
                promoDiscount = promoDecision.promoDiscount;
              } else {
                promoApplied = false;
              }
            }
          }

          if (!promoApplied) {
            priceTier = defaultResolved.priceTier;
            const expectedPrice = defaultResolved.unitPrice;

            if (item.unitPrice !== undefined && item.unitPrice !== null) {
              const diff = Math.abs(item.unitPrice - expectedPrice);
              if (
                validatePriceMismatch &&
                diff > 0.01 &&
                !policies.priceOverrideEnabled &&
                !dto.isSplitSale &&
                !isPresaleSellerLine &&
                !isQuotedPriceMatch
              ) {
                throw new BadRequestException({
                  statusCode: 400,
                  error: 'Bad Request',
                  code: 'PRICE_MISMATCH',
                  message: `El precio unitario enviado (${item.unitPrice}) no coincide con el precio correspondiente (${expectedPrice}) para "${product.name}"`,
                });
              }
              effectiveUnitPrice = item.unitPrice;
            } else {
              effectiveUnitPrice = expectedPrice;
            }
          }
        }

        if (product.isRecipe && product.recipeComponents && product.recipeComponents.length > 0) {
          for (const comp of product.recipeComponents) {
            const compProd = comp.componentProduct;
            if (compProd && compProd.trackStock === true) {
              const compRequestedQty = round3(baseQty * Number(comp.quantity));
              const entry = totalRecipeCompDemand.get(compProd.id);
              if (entry) {
                entry.totalQty = round3(entry.totalQty + compRequestedQty);
              } else {
                totalRecipeCompDemand.set(compProd.id, {
                  compProd,
                  parentName: product.name,
                  totalQty: compRequestedQty,
                });
              }
            }
          }
        } else if (product.trackStock === true) {
          const entry = totalBaseDemandByProduct.get(product.id);
          if (entry) {
            entry.totalBaseQty = round3(entry.totalBaseQty + baseQty);
          } else {
            totalBaseDemandByProduct.set(product.id, { product, totalBaseQty: baseQty });
          }
        }
      } else {
        if (item.unitPrice === undefined || item.unitPrice === null) {
          throw new BadRequestException({
            statusCode: 400,
            code: 'UNIT_PRICE_REQUIRED',
            message: `Debés indicar el precio unitario para "${item.productName || 'producto libre'}".`,
          });
        }
        effectiveUnitPrice = Number(item.unitPrice);
      }

      let listPrice: number | null = null;
      if (item.listPrice !== undefined && item.listPrice !== null) {
        listPrice = Number(item.listPrice);
      } else if (business.useListPrice && presentation?.listPrice != null) {
        listPrice = Number(presentation.listPrice);
      } else if (!presentation && business.useListPrice && product?.listPrice != null) {
        listPrice = Number(product.listPrice);
      }

      let taxable: boolean | null | undefined = undefined;
      if (item.taxable !== undefined && item.taxable !== null) {
        taxable = Boolean(item.taxable);
      }

      const itemAllowDiscount = product ? (product as any).allowDiscount !== false : true;
      const itemDiscountRaw = Number(item.discount || 0);
      if (!Number.isFinite(itemDiscountRaw) || itemDiscountRaw < 0) {
        throw new BadRequestException({
          statusCode: 400,
          code: 'INVALID_DISCOUNT',
          message: `El descuento aplicado a "${item.productName || product?.name || 'producto'}" no es válido.`,
        });
      }
      const grossLineAmount = Math.round(effectiveUnitPrice * requestedQty * 100) / 100;
      const maxManualLineAmount = Math.max(0, Math.round((grossLineAmount - promoDiscount) * 100) / 100);
      if (itemDiscountRaw > grossLineAmount + 0.01) {
        throw new BadRequestException({
          statusCode: 400,
          code: 'INVALID_DISCOUNT',
          message: `El descuento aplicado a "${item.productName || product?.name || 'producto'}" supera su monto (${grossLineAmount.toFixed(2)}).`,
        });
      }
      const itemDiscountClamped = Math.min(Math.round(itemDiscountRaw * 100) / 100, maxManualLineAmount);

      if (
        validateManualDiscountBlocked &&
        itemDiscountRaw > 0 &&
        !dto.isOfflineSync &&
        isLineBlockedFromManualDiscount(
          {
            allowDiscount: itemAllowDiscount,
            priceTier,
            listPrice,
            unitPrice: effectiveUnitPrice,
            promotionId,
            promoDiscount,
          },
          Boolean(business.useListPrice),
        )
      ) {
        throw new BadRequestException({
          statusCode: 400,
          code: 'DISCOUNT_NOT_ALLOWED_ON_ITEM',
          message: `El producto "${item.productName || product?.name || 'seleccionado'}" ya tiene un descuento o promoción aplicada y no admite descuento manual.`,
        });
      }

      resolvedLines.push({
        itemIdx,
        item,
        product,
        presentation,
        unitCode,
        requestedQty,
        conversionFactor,
        baseQty,
        priceTier,
        effectiveUnitPrice,
        listPrice,
        taxable,
        itemAllowDiscount,
        itemDiscountClamped,
        promotionId,
        promotionName,
        promoDiscount,
      });

      rawItemsForCalc.push({
        productId: item.productId || null,
        productName: item.productName || product?.name || 'Producto',
        barcode: item.barcode || presentation?.barcode || product?.barcode || null,
        unitPrice: effectiveUnitPrice,
        priceTier,
        quantity: requestedQty,
        discount: itemDiscountClamped,
        promoDiscount,
        promotionId,
        promotionName,
        subtotal: dto.isSplitSale && item.subtotal !== undefined ? item.subtotal : undefined,
        listPrice,
        taxable,
        allowDiscount: itemAllowDiscount,
      });
    }

    const shouldAppendDeliveryLine =
      saleChannel === 'DOMICILIO' &&
      effectiveDeliveryFee > 0 &&
      !dto.items.some(
        (it) =>
          !it.productId &&
          ((it.productName || '').toLowerCase().includes('envío') ||
            (it.productName || '').toLowerCase().includes('envio') ||
            (it.productName || '').toLowerCase().includes('domicilio')),
      );
    const deliveryFeeAmount = shouldAppendDeliveryLine
      ? Math.round(effectiveDeliveryFee * 100) / 100
      : 0;

    const calcResult = calculateSaleTotals(
      rawItemsForCalc,
      dto.discountAmount || 0,
      business,
      Boolean(dto.isSplitSale),
    );

    const subtotal = Math.round((calcResult.subtotal + deliveryFeeAmount) * 100) / 100;
    const discountAmount = calcResult.discountAmount;
    const taxAmount = calcResult.taxAmount;
    const total = Math.round((calcResult.total + deliveryFeeAmount) * 100) / 100;
    const listPriceTotal =
      calcResult.taxModel === 'PER_LINE'
        ? Math.round((calcResult.listPriceTotal + deliveryFeeAmount) * 100) / 100
        : calcResult.listPriceTotal;
    const listDiscountTotal = calcResult.listDiscountTotal;

    return {
      resolvedLines,
      totalBaseDemandByProduct,
      totalRecipeCompDemand,
      shouldAppendDeliveryLine,
      deliveryFeeAmount,
      calcResult,
      subtotal,
      discountAmount,
      taxAmount,
      total,
      listPriceTotal,
      listDiscountTotal,
    };
  }

  async preview(dto: PreviewSaleDto, businessId: string) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        taxRate: true,
        taxEnabled: true,
        taxIncluded: true,
        wholesaleEnabled: true,
        useListPrice: true,
        deliveryChannelEnabled: true,
        pedidosYaChannelEnabled: true,
        deliveryDefaultFee: true,
        pedidosYaCommissionPct: true,
        pedidosYaTaxPct: true,
        pedidosYaPriceMode: true,
        pedidosYaRounding: true,
        pedidosYaCapAtListPrice: true,
      },
    });
    if (!business) throw new NotFoundException('Negocio no encontrado');

    const rawChannel = (dto.channel || 'MOSTRADOR').toUpperCase().trim();
    if (!['MOSTRADOR', 'DOMICILIO', 'PEDIDOSYA'].includes(rawChannel)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: 'Canal de venta inválido. Los canales permitidos son MOSTRADOR, DOMICILIO o PEDIDOSYA',
      });
    }
    if (rawChannel === 'DOMICILIO' && !business.deliveryChannelEnabled) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: 'El canal de venta "A domicilio" no está activo para este negocio',
      });
    }
    if (rawChannel === 'PEDIDOSYA' && !business.pedidosYaChannelEnabled) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: 'El canal de venta "PedidosYa" no está activo para este negocio',
      });
    }

    const policies = await this.policiesService.get(businessId);
    const effectiveDeliveryFee =
      rawChannel === 'DOMICILIO'
        ? dto.deliveryFee !== undefined && dto.deliveryFee !== null
          ? Math.max(0, Number(dto.deliveryFee))
          : (business.deliveryDefaultFee ?? 0)
        : 0;

    const previewResult = await this.resolveAndCalculateCart(this.prisma, {
      businessId,
      business,
      policies,
      dto,
      saleChannel: rawChannel,
      effectiveDeliveryFee,
      validatePriceMismatch: false,
      validateManualDiscountBlocked: false,
      includeRecipeComponents: false,
    });

    const { calcResult, resolvedLines, subtotal, discountAmount, taxAmount, total, listPriceTotal, listDiscountTotal, deliveryFeeAmount } = previewResult;
    const useListPrice = Boolean(business.useListPrice);

    return {
      channel: rawChannel,
      applyPromotions: Boolean(dto.applyPromotions),
      taxModel: calcResult.taxModel,
      subtotal,
      promoDiscountTotal: calcResult.promoDiscountTotal,
      lineDiscountTotal: calcResult.lineDiscountTotal,
      discountAmount,
      totalDiscount:
        Math.round((calcResult.promoDiscountTotal + calcResult.lineDiscountTotal + discountAmount) * 100) /
        100,
      eligibleForGlobalDiscountSubtotal: calcResult.eligibleForGlobalDiscountSubtotal,
      subtotalBeforeTax: calcResult.subtotalBeforeTax,
      deliveryFee: deliveryFeeAmount,
      listPriceTotal,
      listDiscountTotal,
      taxEnabled: calcResult.taxEnabled,
      taxIncluded: calcResult.taxIncluded,
      taxRate: calcResult.taxRate,
      taxAmount,
      total,
      items: calcResult.lines.map((l, idx) => {
        const meta = resolvedLines[idx];
        return {
          ...l,
          unit: meta?.unitCode || 'UND',
          presentationId: meta?.presentation?.id ?? null,
          presentationName: meta?.presentation?.name ?? null,
          conversionFactor: meta?.conversionFactor ?? 1,
          baseQty: meta?.baseQty ?? round3(Number(l.quantity || 0) * (meta?.conversionFactor ?? 1)),
          allowManualDiscount: !isLineBlockedFromManualDiscount(
            {
              allowDiscount: meta?.itemAllowDiscount ?? true,
              priceTier: l.priceTier,
              listPrice: l.listPrice,
              unitPrice: l.unitPrice,
              promotionId: l.promotionId,
              promoDiscount: l.promoDiscount,
            },
            useListPrice,
          ),
        };
      }),
    };
  }

  async create(
    dto: CreateSaleDto,
    businessId: string,
    cashierId: string,
    userRole?: string,
    clientInfo?: {
      channel?: string;
      deviceId?: string;
      platform?: string;
      userPermissions?: ResolvedUserPermissionsContext;
    },
    externalTx?: Prisma.TransactionClient,
    internalOptions?: {
      allowFixedPrices?: boolean;
      skipOpenShiftCheck?: boolean;
      presaleReservationReleased?: boolean;
      postCommitHooks?: Array<() => void>;
    },
  ) {
    const stockChanges = new Map<string, { before: number; after: number; minStock: number }>();
    let salePushMeta: { saleId: string; invoiceNumber: string; total: number } | null = null;
    const trackStockChange = (productId: string, before: number, after: number, minStock: number) => {
      const existing = stockChanges.get(productId);
      if (!existing) {
        stockChanges.set(productId, { before, after, minStock });
      } else {
        existing.after = after;
      }
    };

    const runInTx = async (tx: Prisma.TransactionClient) => {
      const policies = await this.policiesService.get(businessId, tx);
      const requireOpenShift = internalOptions?.skipOpenShiftCheck
        ? false
        : policies.requireOpenShiftToSell !== false;
      let cashRegisterId: string | null = null;
      let soldWithoutOpenShift = false;
      const cleanDeviceId = clientInfo?.deviceId?.trim() || null;
      const isWeb =
        clientInfo?.channel?.toUpperCase() === 'WEB' ||
        Boolean(clientInfo?.platform && clientInfo.platform.trim().toLowerCase().startsWith('web'));

      if (dto.cashRegisterId) {
        const explicitRegister = await tx.cashRegister.findFirst({
          where: { id: dto.cashRegisterId, businessId, status: "OPEN" },
          select: {
            id: true,
            deviceId: true,
            cashierId: true,
            registerSource: true,
            cashier: { select: { name: true } },
          },
        });
        if (!explicitRegister && requireOpenShift) {
          throw new ConflictException({
            statusCode: 409,
            code: 'NO_OPEN_SHIFT',
            message: 'La caja especificada no está abierta. Debes abrir un turno para registrar ventas.',
            error: 'Conflict',
          });
        }
        if (isWeb && explicitRegister) {
          // 405a: En la web solo se permite vender contra la caja WEB del propio usuario (nunca la del desktop ni la de otro usuario)
          if (explicitRegister.cashierId !== cashierId || explicitRegister.registerSource !== 'WEB') {
            throw new ConflictException({
              statusCode: 409,
              code: 'NO_OPEN_SHIFT',
              message: 'La caja especificada no corresponde a tu caja web abierta.',
              error: 'Conflict',
            });
          }
        } else if (explicitRegister) {
          if (explicitRegister.registerSource === 'WEB') {
            throw new ConflictException({
              statusCode: 409,
              code: 'NO_OPEN_SHIFT',
              message: 'La caja especificada corresponde a una caja web y no a esta computadora.',
              error: 'Conflict',
            });
          }
          if (cleanDeviceId && explicitRegister.deviceId && explicitRegister.deviceId !== cleanDeviceId) {
            throw new ConflictException({
              statusCode: 409,
              code: 'NO_OPEN_SHIFT',
              message: 'La caja especificada no pertenece a esta computadora.',
              error: 'Conflict',
            });
          }
        }
        cashRegisterId = explicitRegister?.id || null;
        soldWithoutOpenShift = !explicitRegister;
      } else {
        let activeRegister: { id: string; deviceId?: string | null; cashier?: { name: string } | null } | null = null;
        if (isWeb) {
          activeRegister = await tx.cashRegister.findFirst({
            where: {
              businessId,
              cashierId,
              status: "OPEN",
              registerSource: "WEB",
            },
            select: {
              id: true,
              deviceId: true,
              cashier: { select: { name: true } },
            },
            orderBy: { openedAt: "desc" },
          });
        } else if (cleanDeviceId) {
          activeRegister = await tx.cashRegister.findFirst({
            where: {
              businessId,
              deviceId: cleanDeviceId,
              status: "OPEN",
              ...NON_WEB_REGISTER_SOURCE_WHERE,
            },
            select: { id: true },
            orderBy: { openedAt: "desc" },
          });

          // Adopción de turno viejo sin deviceId para este usuario (no web, incluye NULL)
          if (!activeRegister && cashierId) {
            const legacyShift = await tx.cashRegister.findFirst({
              where: {
                businessId,
                cashierId,
                deviceId: null,
                status: "OPEN",
                ...NON_WEB_REGISTER_SOURCE_WHERE,
              },
              select: { id: true },
              orderBy: { openedAt: "desc" },
            });
            if (legacyShift) {
              await tx.cashRegister.update({
                where: { id: legacyShift.id },
                data: { deviceId: cleanDeviceId },
              });
              activeRegister = legacyShift;
            }
          }
        } else {
          // Sin X-Device-Id (desktop viejo): busca por usuario excluyendo cajas WEB (incluye NULL)
          activeRegister = await tx.cashRegister.findFirst({
            where: {
              businessId,
              cashierId,
              status: "OPEN",
              ...NON_WEB_REGISTER_SOURCE_WHERE,
            },
            select: { id: true },
            orderBy: { openedAt: "desc" },
          });
        }

        if (!activeRegister && requireOpenShift) {
          throw new ConflictException({
            statusCode: 409,
            code: 'NO_OPEN_SHIFT',
            message: 'La caja está cerrada. Debes abrir un turno para registrar ventas.',
            error: 'Conflict',
          });
        }
        cashRegisterId = activeRegister?.id || null;
        soldWithoutOpenShift = !activeRegister;
      }

      // 266a: Validación y bloqueo de proforma si la venta proviene de conversión
      let lockedQuote: any = null;
      let isQuoteExpired = false;
      let quotedItems: Array<{ productId: string | null; unitPrice: number }> = [];

      if (dto.quoteId) {
        const quoteRows: any[] = await tx.$queryRaw`
          SELECT * FROM "pos_quotes"
          WHERE "id" = ${dto.quoteId} AND "businessId" = ${businessId}
          FOR UPDATE;
        `;
        lockedQuote = quoteRows[0] || null;
        if (!lockedQuote) {
          throw new NotFoundException({
            statusCode: 404,
            error: 'Not Found',
            code: 'QUOTE_NOT_FOUND',
            message: 'Proforma no encontrada',
          });
        }
        if (lockedQuote.status === 'CONVERTED') {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'QUOTE_ALREADY_CONVERTED',
            message: 'Esta proforma ya fue convertida en una venta',
          });
        }
        if (lockedQuote.status === 'CANCELLED') {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'QUOTE_CANCELLED',
            message: 'No se puede convertir una proforma cancelada',
          });
        }
        if (lockedQuote.status === 'DRAFT') {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'QUOTE_NOT_SENT',
            message: 'La proforma debe emitirse antes de convertirse en venta',
          });
        }

        const now = new Date();
        isQuoteExpired =
          lockedQuote.status === 'EXPIRED' ||
          new Date(lockedQuote.expiresAt).getTime() < now.getTime();

        if (isQuoteExpired) {
          const isPrivileged =
            userRole === UserRole.ENCARGADO || userRole === UserRole.SUPERADMIN;
          if (!isPrivileged) {
            throw new ForbiddenException({
              statusCode: 403,
              error: 'Forbidden',
              code: 'QUOTE_EXPIRED',
              message:
                'La proforma está vencida. Solo un encargado puede convertir una proforma vencida.',
            });
          }
        } else {
          quotedItems = await tx.posQuoteItem.findMany({
            where: { quoteId: lockedQuote.id, productId: { not: null } },
            select: { productId: true, unitPrice: true },
          });
        }
      }

      const business = await tx.business.findUnique({
        where: { id: businessId },
        select: {
          invoicePrefix: true,
          invoiceCounter: true,
          taxRate: true,
          taxEnabled: true,
          taxIncluded: true,
          currency: true,
          name: true,
          posAddress: true,
          posPhone: true,
          whatsappNumber: true,
          logoUrl: true,
          wholesaleEnabled: true,
          tracksBatches: true,
          useListPrice: true,
          defaultMarkupPct: true,
          autoUpdatePriceOnPurchase: true,
          twoStepSaleEnabled: true,
          deliveryChannelEnabled: true,
          pedidosYaChannelEnabled: true,
          deliveryDefaultFee: true,
          deliveryTaxable: true,
          deliveryRequireDriver: true,
          pedidosYaCommissionPct: true,
          pedidosYaTaxPct: true,
          pedidosYaPriceMode: true,
          pedidosYaRounding: true,
          pedidosYaCapAtListPrice: true,
          pedidosYaRequireOrderNumber: true,
          warrantiesEnabled: true,
        },
      });
      if (!business) throw new NotFoundException("Negocio no encontrado");

      // 471d: Bloquear todos los productos de la venta (incluidos los de cotización
      // y componentes de combos/recetas) en una sola consulta ORDER BY id ASC FOR UPDATE
      // ANTES de bloquear businesses (invoiceCounter) y ANTES de leer stock/reservedStock.
      // Orden global: cotización/pedido/ticket -> pos_products -> businesses -> clientes/crédito.
      const seedProductIds = Array.from(
        new Set<string>([
          ...(dto.items || [])
            .map((i) => i.productId)
            .filter((id): id is string => Boolean(id)),
          ...quotedItems
            .map((qi) => qi.productId)
            .filter((id): id is string => Boolean(id)),
        ]),
      );
      if (seedProductIds.length > 0) {
        const recipeCompLinks = await tx.productComponent.findMany({
          where: {
            businessId,
            parentProductId: { in: seedProductIds },
          },
          select: { componentProductId: true },
        });
        const allSaleLockIds = Array.from(
          new Set<string>([
            ...seedProductIds,
            ...recipeCompLinks
              .map((r) => r.componentProductId)
              .filter(Boolean),
          ]),
        ).sort();
        if (allSaleLockIds.length > 0) {
          await tx.$executeRaw`
            SELECT id FROM "pos_products"
            WHERE "businessId" = ${businessId}
              AND "id" = ANY(${allSaleLockIds}::text[])
            ORDER BY "id" ASC
            FOR UPDATE;
          `;
        }
      }

      const invoiceRows = await tx.$queryRaw<
        Array<{ invoicePrefix: string; invoiceCounter: number }>
      >`
        UPDATE "businesses"
        SET "invoiceCounter" = "invoiceCounter" + 1
        WHERE "id" = ${businessId}
        RETURNING "invoicePrefix", "invoiceCounter"
      `;
      if (!invoiceRows.length) throw new NotFoundException("Negocio no encontrado");

      const assignedInvoiceCounter = Number(invoiceRows[0].invoiceCounter) - 1;
      const invoiceNumber = `${invoiceRows[0].invoicePrefix}-${String(assignedInvoiceCounter).padStart(4, "0")}`;

      // policies ya fue resuelto arriba al inicio de runInTx

      // 221a: Validación y resolución del canal de venta
      const rawChannel = (dto.channel || 'MOSTRADOR').toUpperCase().trim();
      if (dto.tip && ['PEDIDOSYA', 'DOMICILIO', 'WHATSAPP'].includes(rawChannel)) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'TIP_NOT_ALLOWED_FOR_CHANNEL',
          message: 'No se permite propina en ventas de PedidosYa, Domicilio o WhatsApp',
        });
      }
      if (dto.tip && !policies.tipEnabled) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'TIP_DISABLED',
          message: 'La propina opcional no está habilitada en las políticas de este negocio',
        });
      }
      if (!['MOSTRADOR', 'DOMICILIO', 'PEDIDOSYA'].includes(rawChannel)) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          message: 'Canal de venta inválido. Los canales permitidos son MOSTRADOR, DOMICILIO o PEDIDOSYA',
        });
      }
      if (rawChannel === 'DOMICILIO' && !business.deliveryChannelEnabled) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          message: 'El canal de venta "A domicilio" no está activo para este negocio',
        });
      }
      if (rawChannel === 'PEDIDOSYA' && !business.pedidosYaChannelEnabled) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          message: 'El canal de venta "PedidosYa" no está activo para este negocio',
        });
      }
      const saleChannel = rawChannel;

      // 221a: Datos de entrega para A Domicilio y datos cliente
      const hasSaleCustomerInput = Boolean(
        dto.customerId || dto.customerName || dto.customerPhone,
      );
      let customerId: string | null =
        dto.customerId || (!hasSaleCustomerInput ? lockedQuote?.customerId || null : null);
      let customerName: string | null =
        dto.customerName || (!hasSaleCustomerInput ? lockedQuote?.customerName || null : null);
      let customerPhone: string | null =
        dto.customerPhone || (!hasSaleCustomerInput ? lockedQuote?.customerPhone || null : null);
      const effectiveCustomerRuc: string | null =
        dto.customerRuc || (!hasSaleCustomerInput ? lockedQuote?.customerRuc || null : null);
      const effectiveVehicleInfo: string | null =
        dto.vehicleInfo || lockedQuote?.vehicleInfo || null;
      let deliveryAddress: string | null = null;
      let deliveryPhone: string | null = null;
      let deliveryReference: string | null = null;
      let deliveryDriverId: string | null = null;
      let deliveryDriverName: string | null = null;
      let effectiveDeliveryFee = 0;

      if (saleChannel === 'DOMICILIO') {
        let domCustomer: any = null;
        if (customerId) {
          domCustomer = await tx.customer.findFirst({
            where: { id: customerId, businessId },
          });
          if (!domCustomer) {
            throw new BadRequestException('Cliente no encontrado o no pertenece a este negocio');
          }
        } else if (customerPhone || dto.deliveryPhone) {
          const cleanP = (dto.deliveryPhone || customerPhone || '').trim();
          if (cleanP) {
            domCustomer = await tx.customer.findUnique({
              where: { businessId_phone: { businessId, phone: cleanP } },
            });
          }
        }

        const resolvedName = (dto.customerName || customerName || domCustomer?.name || '').trim();
        if (!resolvedName) {
          throw new BadRequestException({
            statusCode: 400,
            message: 'Falta el nombre del cliente',
          });
        }

        const resolvedPhone = (dto.deliveryPhone || dto.customerPhone || customerPhone || domCustomer?.phone || '').trim();
        if (!resolvedPhone) {
          throw new BadRequestException({
            statusCode: 400,
            message: 'Falta el teléfono del cliente',
          });
        }

        const resolvedAddr = (
          dto.deliveryAddress ||
          (!hasSaleCustomerInput ? lockedQuote?.customerAddress : null) ||
          domCustomer?.lastAddressText ||
          ''
        ).trim();
        if (!resolvedAddr) {
          throw new BadRequestException({
            statusCode: 400,
            message: 'Falta la dirección del cliente',
          });
        }

        deliveryAddress = resolvedAddr;
        deliveryPhone = resolvedPhone;
        deliveryReference =
          dto.deliveryReference !== undefined
            ? dto.deliveryReference?.trim() || null
            : domCustomer?.deliveryReference?.trim() || null;
        customerName = resolvedName;
        customerPhone = resolvedPhone;
        customerId = domCustomer?.id || customerId;

        if (dto.deliveryDriverId) {
          const driverUser = await tx.user.findFirst({
            where: { id: dto.deliveryDriverId, businessId },
          });
          if (driverUser) {
            deliveryDriverId = driverUser.id;
            deliveryDriverName = driverUser.name;
          }
        } else if (dto.deliveryDriverName) {
          deliveryDriverName = dto.deliveryDriverName.trim();
        }

        if (business.deliveryRequireDriver && !deliveryDriverId && !deliveryDriverName) {
          throw new BadRequestException({
            statusCode: 400,
            message: 'Se requiere asignar un repartidor para la entrega a domicilio',
          });
        }

        effectiveDeliveryFee = dto.deliveryFee !== undefined && dto.deliveryFee !== null
          ? Math.max(0, Number(dto.deliveryFee))
          : (business.deliveryDefaultFee ?? 0);
      }

      // 221a: Validaciones para PedidosYa
      let pedidosYaOrderNumber: string | null = null;
      let pedidosYaPaymentMode: string = 'APP';

      if (saleChannel === 'PEDIDOSYA') {
        pedidosYaOrderNumber = dto.pedidosYaOrderNumber ? dto.pedidosYaOrderNumber.trim() : null;
        if (business.pedidosYaRequireOrderNumber && !pedidosYaOrderNumber) {
          throw new BadRequestException({
            statusCode: 400,
            message: 'El número de pedido de PedidosYa es obligatorio',
          });
        }

        if (pedidosYaOrderNumber) {
          const existingSale = await tx.sale.findFirst({
            where: {
              businessId,
              pedidosYaOrderNumber,
              status: { notIn: ['CANCELLED', 'VOIDED', 'RETURNED'] },
            },
            select: { invoiceNumber: true },
          });
          if (existingSale) {
            throw new ConflictException({
              statusCode: 409,
              message: `Ese pedido de PedidosYa ya se registró (${existingSale.invoiceNumber})`,
            });
          }
        }

        const rawPayMode = (dto.pedidosYaPaymentMode || 'APP').toUpperCase().trim();
        pedidosYaPaymentMode = rawPayMode === 'EFECTIVO' ? 'EFECTIVO' : 'APP';
      }

      let hasNegativeStock = false;
      const lineCostData: Array<{
        unitCost: number | null;
        costSource: string;
        unit: string;
        presentationId: string | null;
        presentationName: string | null;
        conversionFactor: number;
        baseQty: number;
        requestedQty: number;
        recipeBreakdown: RecipeBreakdownEntry[] | null;
      }> = [];
      const batchAllocationsByIndex = new Map<
        number,
        { allocations: any[]; stockBefore: number; stockAfter: number }
      >();

      const {
        resolvedLines,
        totalBaseDemandByProduct,
        totalRecipeCompDemand,
        shouldAppendDeliveryLine,
        deliveryFeeAmount,
        calcResult,
        subtotal,
        discountAmount,
        taxAmount,
        total,
        listPriceTotal,
        listDiscountTotal,
      } = await this.resolveAndCalculateCart(tx, {
        businessId,
        business,
        policies,
        dto,
        saleChannel,
        effectiveDeliveryFee,
        isQuoteExpired,
        lockedQuote,
        quotedItems,
        validatePriceMismatch: internalOptions?.allowFixedPrices ? false : true,
        validateManualDiscountBlocked: true,
        includeRecipeComponents: true,
      });

      // 322a / 471a: Verificar si PREVENTA está activo para respetar reservedStock aunque twoStepSaleEnabled sea false.
      // Nunca se ignoran las reservas ajenas: PresaleTicketsService.charge() y PreventaOrdersService.deliverOrder()
      // liberan su propia reserva en la misma transacción antes de llamar a SalesService.create.
      // Si un llamador directo enviara dto.presaleTicketId sin haber liberado aún, solo se descuenta la reserva de ese ticket.
      const isPreventaActive = await this.businessProductsService
        .isActive(businessId, BusinessProductType.PREVENTA, new Date(), tx)
        .catch(() => false);
      const shouldSubtractReserved =
        Boolean(business.twoStepSaleEnabled) || isPreventaActive;

      const ownPresaleReservedByProduct = new Map<string, number>();
      if (
        shouldSubtractReserved &&
        dto.presaleTicketId &&
        !internalOptions?.presaleReservationReleased
      ) {
        const ticketItems = await tx.presaleTicketItem.findMany({
          where: {
            ticketId: dto.presaleTicketId,
            removedAt: null,
            ticket: { businessId, status: 'PENDING' },
          },
          select: { productId: true, reservedQty: true, reservedComponents: true },
        });
        for (const ti of ticketItems) {
          const ownQty = round3(Number(ti.reservedQty || 0));
          if (ti.productId && ownQty > 0) {
            ownPresaleReservedByProduct.set(
              ti.productId,
              round3((ownPresaleReservedByProduct.get(ti.productId) || 0) + ownQty),
            );
          }
          const comps = Array.isArray(ti.reservedComponents)
            ? (ti.reservedComponents as any[])
            : [];
          for (const rc of comps) {
            const cQty = round3(Number(rc?.reservedQty || 0));
            if (rc?.productId && cQty > 0) {
              ownPresaleReservedByProduct.set(
                String(rc.productId),
                round3((ownPresaleReservedByProduct.get(String(rc.productId)) || 0) + cQty),
              );
            }
          }
        }
      }

      // 356a: Chequeo unificado de stock en unidad base por producto:
      // suma la demanda directa (suelta / presentaciones) + la demanda como componente de combos/recetas.
      const combinedProductIds = Array.from(
        new Set<string>([
          ...totalBaseDemandByProduct.keys(),
          ...totalRecipeCompDemand.keys(),
        ]),
      );

      for (const productId of combinedProductIds) {
        const directEntry = totalBaseDemandByProduct.get(productId);
        const recipeEntry = totalRecipeCompDemand.get(productId);
        const product = directEntry?.product ?? recipeEntry?.compProd;
        if (!product) continue;

        const directQty = directEntry ? round3(directEntry.totalBaseQty) : 0;
        const recipeQty = recipeEntry ? round3(recipeEntry.totalQty) : 0;
        const totalCombinedQty = round3(directQty + recipeQty);

        const currentStock = Number(product.stock);
        const ownTicketReserved = ownPresaleReservedByProduct.get(productId) || 0;
        const reservedStock = Math.max(
          0,
          round3(Number(product.reservedStock || 0) - ownTicketReserved),
        );
        const availableStock = shouldSubtractReserved
          ? round3(currentStock - reservedStock)
          : round3(currentStock);

        if (availableStock < totalCombinedQty) {
          if (!policies.allowNegativeStock && !dto.isOfflineSync) {
            const baseUnitLabel = (product as any).baseUnitName?.trim() || product.unit || 'UND';
            let insufficientMsg: string;
            let presDetails: Record<string, any> = {};

            if (directQty > 0 && recipeQty > 0) {
              insufficientMsg = `Existencia insuficiente para "${product.name}" (${directQty} directo + ${recipeQty} en "${recipeEntry!.parentName}"). Disponible: ${availableStock} ${baseUnitLabel}, solicitado: ${totalCombinedQty} ${baseUnitLabel}.`;
              presDetails = {
                recipeProductName: recipeEntry!.parentName,
                directRequested: directQty,
                recipeRequested: recipeQty,
              };
            } else if (recipeQty > 0 && directQty === 0) {
              insufficientMsg = `Existencia insuficiente para "${product.name}" (insumo de "${recipeEntry!.parentName}"). Disponible: ${availableStock}, solicitado: ${totalCombinedQty}.`;
              presDetails = {
                recipeProductName: recipeEntry!.parentName,
              };
            } else {
              const productPresLine = resolvedLines.find(
                (rl) => rl.product?.id === product.id && rl.presentation,
              );
              insufficientMsg = `Existencia insuficiente para "${product.name}". Disponible: ${availableStock} ${baseUnitLabel}, solicitado: ${totalCombinedQty} ${baseUnitLabel}.`;
              if (productPresLine?.presentation) {
                const presFactor = Number(
                  productPresLine.conversionFactor || productPresLine.presentation.factor || 1,
                );
                const maxForms =
                  presFactor > 0 ? Math.floor(Math.max(0, availableStock) / presFactor) : 0;
                const presName = productPresLine.presentation.name;
                insufficientMsg = `Existencia insuficiente para "${product.name}". Solo alcanzan ${maxForms} ${presName} (disponible: ${availableStock} ${baseUnitLabel}, solicitado: ${totalCombinedQty} ${baseUnitLabel}).`;
                presDetails = {
                  presentationId: productPresLine.presentation.id,
                  presentationName: presName,
                  conversionFactor: presFactor,
                  availableUnits: maxForms,
                };
              }
            }

            // 322a (#14): si falló específicamente por reservas activas de preventa, dar mensaje claro
            if (shouldSubtractReserved && reservedStock > 0 && currentStock >= totalCombinedQty) {
              const preorderReservedAgg = await tx.posPreorderItem.aggregate({
                where: {
                  productId: product.id,
                  preorder: {
                    businessId,
                    status: { in: ['RAISED', 'PREPARING', 'READY'] },
                  },
                },
                _sum: { reservedBaseQty: true },
              });
              const preorderReservedQty = Number(preorderReservedAgg._sum.reservedBaseQty || 0);
              if (preorderReservedQty > 0) {
                const safeAvailable = Math.max(0, Math.round(availableStock * 1000) / 1000);
                insufficientMsg = `Solo hay ${safeAvailable} disponibles. El resto está reservado para pedidos de preventa.`;
              }
            }

            throw new UnprocessableEntityException({
              statusCode: 422,
              error: 'Unprocessable Entity',
              code: 'INSUFFICIENT_STOCK',
              message: {
                code: 'INSUFFICIENT_STOCK',
                message: insufficientMsg,
                details: {
                  productId: product.id,
                  productName: product.name,
                  available: availableStock,
                  requested: totalCombinedQty,
                  ...presDetails,
                },
              },
              details: {
                productId: product.id,
                productName: product.name,
                available: currentStock,
                requested: totalCombinedQty,
                ...presDetails,
              },
            });
          }
          hasNegativeStock = true;
        }
      }

      // Pasada 2: Asignación FEFO en unidad base y cálculo de unitCost
      for (const line of resolvedLines) {
        const {
          itemIdx,
          item,
          product,
          presentation,
          requestedQty,
          conversionFactor,
          baseQty,
        } = line;

        let itemUnitCost: number | null = null;
        let itemCostSource = 'NONE';

        if (product) {
          const hasRecipeComponents =
            Boolean(product.isRecipe) &&
            Array.isArray(product.recipeComponents) &&
            product.recipeComponents.length > 0;

          if (hasRecipeComponents) {
            let recipeCostSum = 0;
            let hasCompCost = false;
            for (const comp of product.recipeComponents) {
              const compProd = comp.componentProduct;
              if (compProd && compProd.cost != null) {
                hasCompCost = true;
                recipeCostSum += Number(comp.quantity) * Number(compProd.cost);
              }
            }
            if (hasCompCost) {
              itemUnitCost = Math.round(recipeCostSum * conversionFactor * 10000) / 10000;
              itemCostSource = 'RECIPE';
            } else if (product.cost != null && Number(product.cost) > 0) {
              itemUnitCost = Math.round(Number(product.cost) * conversionFactor * 10000) / 10000;
              itemCostSource = 'PRODUCT';
            } else {
              itemUnitCost = null;
              itemCostSource = 'NONE';
            }
          } else if (product.type === 'SERVICE') {
            if (product.cost != null && Number(product.cost) > 0) {
              itemUnitCost = Math.round(Number(product.cost) * conversionFactor * 10000) / 10000;
              itemCostSource = 'PRODUCT';
            } else {
              itemUnitCost = 0;
              itemCostSource = 'LABOR';
            }
          } else {
            const isTracked = this.batchesService.isTracked(business, product);
            if (isTracked) {
              const lockedProdRows = await tx.$queryRaw<Array<{ stock: Prisma.Decimal }>>`
                SELECT "stock"
                FROM "pos_products"
                WHERE "id" = ${product.id} AND "businessId" = ${businessId}
                FOR UPDATE
              `;
              const stockBefore = lockedProdRows.length
                ? round3(Number(lockedProdRows[0].stock))
                : round3(Number(product.stock));
              const allocations = await this.batchesService.allocateFefo(tx, {
                businessId,
                productId: item.productId!,
                qty: baseQty,
              });
              const postAllocProd = await tx.product.findUnique({
                where: { id: product.id },
                select: { stock: true },
              });
              const stockAfter = postAllocProd
                ? round3(Number(postAllocProd.stock))
                : round3(stockBefore - baseQty);
              batchAllocationsByIndex.set(itemIdx, { allocations, stockBefore, stockAfter });

              let allocQtySum = 0;
              let allocCostSum = 0;
              let hasAnyCost = false;
              for (const a of allocations) {
                allocQtySum += a.quantity;
                if (a.cost != null) {
                  hasAnyCost = true;
                  allocCostSum += (a.quantity * Number(a.cost));
                } else if (product.cost != null) {
                  hasAnyCost = true;
                  allocCostSum += (a.quantity * Number(product.cost));
                }
              }

              if (hasAnyCost && allocQtySum > 0) {
                const baseBatchCost = allocCostSum / allocQtySum;
                itemUnitCost = Math.round(baseBatchCost * conversionFactor * 10000) / 10000;
                itemCostSource = 'BATCH';
              } else if (product.cost != null) {
                itemUnitCost = Math.round(Number(product.cost) * conversionFactor * 10000) / 10000;
                itemCostSource = 'PRODUCT';
              } else {
                itemUnitCost = null;
                itemCostSource = 'NONE';
              }
            } else if (product.cost != null) {
              itemUnitCost = Math.round(Number(product.cost) * conversionFactor * 10000) / 10000;
              itemCostSource = 'PRODUCT';
            } else {
              itemUnitCost = null;
              itemCostSource = 'NONE';
            }
          }
        }

        lineCostData.push({
          unitCost: itemUnitCost,
          costSource: itemCostSource,
          unit: product?.unit ? String(product.unit).trim().toUpperCase() : 'UND',
          presentationId: presentation?.id ?? null,
          presentationName: presentation?.name ?? null,
          conversionFactor,
          baseQty,
          requestedQty,
          recipeBreakdown: buildRecipeBreakdown(product, baseQty),
        });
      }

      const requestedGlobalDiscount = Number(dto.discountAmount || 0);
      if (requestedGlobalDiscount > 0 && calcResult.eligibleForGlobalDiscountSubtotal <= 0 && !dto.isOfflineSync) {
        throw new BadRequestException({
          statusCode: 400,
          code: 'DISCOUNT_NOT_ALLOWED',
          message: 'Ningún producto de la venta admite descuento general adicional.',
        });
      }

      // Validación de descuento según políticas (descuento por línea + descuento general)
      const totalManualDiscount =
        Math.round((calcResult.lineDiscountTotal + calcResult.discountAmount) * 100) / 100;
      if (totalManualDiscount > 0) {
        if (!policies.discountsEnabled) {
          throw new ForbiddenException({
            statusCode: 403,
            code: 'DISCOUNTS_DISABLED',
            message: 'Los descuentos están deshabilitados en este negocio',
          });
        }
        const discountOverride = clientInfo?.userPermissions?.enabled
          ? clientInfo.userPermissions.overrides.flags.applyDiscounts
          : undefined;
        if (discountOverride === false) {
          const discountToken = dto.discountApprovalToken || dto.approvalToken;
          if (discountToken) {
            await this.approvalsService.consumeToken(
              businessId,
              PosAction.APLICAR_DESCUENTO,
              discountToken,
              tx,
            );
          } else {
            throw new ForbiddenException({
              statusCode: 403,
              code: 'MODULE_PERMISSION_DENIED',
              message: 'No tenés permiso para hacer esto.',
            });
          }
        } else if (discountOverride === true) {
          // Excepción explícita applyDiscounts=true: puede aplicar descuentos sin tope de rol.
        } else if (userRole === UserRole.CAJERO) {
          const grossBase = calcResult.lines.reduce(
            (sum, l) => sum + Number(l.unitPrice || 0) * Number(l.quantity || 0),
            0,
          );
          const maxAllowedPercent = policies.cashierMaxDiscountPercent ?? 10;
          const overallPercent = grossBase > 0 ? (totalManualDiscount / grossBase) * 100 : 0;
          let maxLinePercent = 0;
          for (const l of calcResult.lines) {
            const lineGross = Number(l.unitPrice || 0) * Number(l.quantity || 0);
            if (lineGross > 0 && Number(l.discount || 0) > 0) {
              const linePct = (Number(l.discount) / lineGross) * 100;
              if (linePct > maxLinePercent) maxLinePercent = linePct;
            }
          }
          const discountPercent = Math.max(overallPercent, maxLinePercent);
          if (discountPercent > maxAllowedPercent + 0.01) {
            const discountToken = dto.discountApprovalToken || dto.approvalToken;
            if (discountToken) {
              await this.approvalsService.consumeToken(
                businessId,
                PosAction.APLICAR_DESCUENTO,
                discountToken,
                tx,
              );
            } else {
              throw new ForbiddenException({
                statusCode: 403,
                code: 'DISCOUNT_LIMIT_EXCEEDED',
                message: `El descuento aplicado (${discountPercent.toFixed(1)}%) supera el tope permitido para cajeros (${maxAllowedPercent}%). Requiere autorización de encargado.`,
                maxAllowedPercent,
                requestedPercent: discountPercent,
              });
            }
          }
        }
      }
      const appliedTaxEnabled = calcResult.taxEnabled;
      const appliedTaxIncluded = calcResult.taxIncluded;
      const appliedTaxRate = calcResult.taxRate;
      const taxModel = calcResult.taxModel;

      let hasAuditDiscrepancy = false;
      let auditNote = "";

      const hasClientSnapshot = dto.clientTotal !== undefined;

      if (hasClientSnapshot) {
        const diff = Math.abs(dto.clientTotal! - total);
        if (diff > 0.01) {
          if (!dto.isOfflineSync) {
            throw new BadRequestException(
              `El cliente envió un total manipulado o desactualizado. Total enviado: ${dto.clientTotal}, Total calculado en servidor: C$ ${total}.`,
            );
          } else {
            hasAuditDiscrepancy = true;
            auditNote = `Diferencia en total offline. Cliente exigía: C$ ${dto.clientTotal}. Servidor guardó: C$ ${total}.`;
          }
        }
      }

      const finalNotes = hasAuditDiscrepancy ? `${dto.notes ? dto.notes + '. ' : ''}[AUDIT: ${auditNote.trim()}]` : dto.notes;

      const processedItems = calcResult.lines.map((l, idx) => ({
        productId: l.productId,
        productName: l.productName,
        barcode: l.barcode,
        unit: lineCostData[idx]?.unit || 'UND',
        presentationId: lineCostData[idx]?.presentationId ?? null,
        presentationName: lineCostData[idx]?.presentationName ?? null,
        conversionFactor: new Prisma.Decimal(lineCostData[idx]?.conversionFactor ?? 1),
        promotionId: l.promotionId ?? null,
        promotionName: l.promotionName ?? null,
        promoDiscount: new Prisma.Decimal(l.promoDiscount || 0),
        unitPrice: l.unitPrice,
        priceTier: l.priceTier,
        quantity: l.quantity,
        discount: l.discount,
        subtotal: l.subtotal,
        listPrice: l.listPrice,
        listPriceDiscount: l.listPriceDiscount,
        manualDiscountShare: l.manualDiscountShare,
        taxable: l.taxable,
        taxRate: l.taxRate,
        taxAmount: l.taxAmount,
        origin: (dto.items[idx] as any)?.origin || 'CASHIER',
        unitCost: lineCostData[idx]?.unitCost ?? null,
        costSource: lineCostData[idx]?.costSource ?? 'NONE',
        isBonus: Boolean(
          internalOptions?.allowFixedPrices &&
            (dto.items[idx] as any)?.isBonus &&
            Number(l.unitPrice || 0) === 0,
        ),
        ...(lineCostData[idx]?.recipeBreakdown
          ? { recipeBreakdown: lineCostData[idx].recipeBreakdown as any }
          : {}),
      }));

      if (shouldAppendDeliveryLine && deliveryFeeAmount > 0) {
        processedItems.push({
          productId: null,
          productName: 'Envío a domicilio',
          barcode: null,
          unit: 'UND',
          presentationId: null,
          presentationName: null,
          conversionFactor: new Prisma.Decimal(1),
          promotionId: null,
          promotionName: null,
          promoDiscount: new Prisma.Decimal(0),
          unitPrice: deliveryFeeAmount,
          priceTier: 'RETAIL',
          quantity: 1,
          discount: 0,
          subtotal: deliveryFeeAmount,
          listPrice: null,
          listPriceDiscount: 0,
          manualDiscountShare: 0,
          taxable: false,
          taxRate: 0,
          taxAmount: 0,
          origin: 'CASHIER',
          unitCost: null,
          costSource: 'NONE',
          isBonus: false,
        });
      }

      // 1. Detectar porción de crédito y prima
      const hasDirectCredit = (dto.paymentMethod as any) === PosPaymentMethod.CREDITO || (dto as any).paymentType === PosPaymentMethod.CREDITO;
      const creditRowInPayments = dto.payments && dto.payments.find((p: any) => p.method === PosPaymentMethod.CREDITO);
      const isCreditRequested = hasDirectCredit || Boolean(creditRowInPayments);

      let fiado = 0;
      let prima = 0;

      if (isCreditRequested) {
        if (creditRowInPayments) {
          fiado = Number(creditRowInPayments.amount ?? creditRowInPayments.amountTendered ?? 0);
          if (fiado <= 0 && hasDirectCredit) fiado = total;
        } else {
          fiado = total;
        }
        fiado = Math.round(fiado * 100) / 100;
        prima = Math.max(0, Math.round((total - fiado) * 100) / 100);
      }

      const isCredit = isCreditRequested && fiado > 0;
      const paymentMethod = isCredit && (!dto.payments || dto.payments.length <= 1)
        ? PosPaymentMethod.CREDITO
        : (dto.payments && dto.payments.length > 1 ? PosPaymentMethod.MIXTO : dto.paymentMethod);

      if (!customerId && dto.customerId) customerId = dto.customerId;
      if (!customerName && dto.customerName) customerName = dto.customerName;
      if (!customerPhone && dto.customerPhone) customerPhone = dto.customerPhone;
      let dueDate: Date | null = null;
      let creditPlanResult: {
        totalAPagar: number;
        fiado: number;
        prima: number;
        interestAmount: number;
        interestRate: number;
        interestType: string | null;
        installmentsCount: number;
        frequency: string | null;
        firstDueDate: Date;
        finalDueDate: Date;
        cuotas: Array<{
          installmentNumber: number;
          dueDate: Date;
          amount: Prisma.Decimal;
        }>;
      } | null = null;

      if (isCredit) {
        const isCarteraActive = await this.businessProductsService.isActive(
          businessId,
          BusinessProductType.CARTERA_COBRO,
          undefined,
          tx,
        );
        if (!isCarteraActive) {
          throw new ForbiddenException('Este negocio no tiene Finanzas contratada');
        }

        let customer: any = null;

        if (customerId) {
          customer = await tx.customer.findFirst({
            where: { id: customerId, businessId },
          });
          if (!customer) {
            throw new BadRequestException("Cliente no encontrado o no pertenece a este negocio");
          }
        } else if (dto.customerPhone || customerPhone) {
          const cleanPhone = (dto.customerPhone || customerPhone || '').trim();
          customer = await tx.customer.findUnique({
            where: {
              businessId_phone: {
                businessId,
                phone: cleanPhone,
              },
            },
          });
          if (!customer) {
            customer = await tx.customer.create({
              data: {
                businessId,
                phone: cleanPhone,
                name: (customerName || dto.customerName || 'Cliente Crédito').trim(),
                ruc: effectiveCustomerRuc?.trim() || null,
              },
            });
          } else if (customerName && customerName.trim() !== customer.name) {
            customer = await tx.customer.update({
              where: { id: customer.id },
              data: { name: customerName.trim() },
            });
          }
        } else {
          throw new BadRequestException("El cliente o su número de teléfono es obligatorio para ventas al crédito");
        }

        customerId = customer.id;
        if (!customerName) customerName = customer.name;
        if (!customerPhone) customerPhone = customer.phone;

        // Candado de fila en cliente y empresa (convenio) para Cartera de Cobro
        await tx.$queryRaw`SELECT id FROM customers WHERE id = ${customer.id} FOR UPDATE`;
        if (customer.groupId) {
          await tx.$queryRaw`SELECT id FROM pos_credit_groups WHERE id = ${customer.groupId} FOR UPDATE`;
        }

        // Tasa e intereses
        const defaultRate = policies.creditInterestEnabled ? Number(policies.creditInterestRate || 0) : 0;
        const configuredInterestType = policies.creditInterestType || 'FLAT';
        let effectiveRate = defaultRate;
        const interestType = configuredInterestType;

        if (dto.creditPlan) {
          if (dto.creditPlan.interestRate !== undefined && dto.creditPlan.interestRate !== null) {
            const requestedRate = Number(dto.creditPlan.interestRate);
            if (requestedRate !== defaultRate) {
              if (userRole === UserRole.CAJERO) {
                if (dto.creditPlan.approvalToken) {
                  await this.approvalsService.consumeToken(
                    businessId,
                    PosAction.CREDIT_RATE_OVERRIDE,
                    dto.creditPlan.approvalToken,
                    tx,
                  );
                } else {
                  throw new UnprocessableEntityException({
                    statusCode: 422,
                    error: 'Unprocessable Entity',
                    code: 'RATE_OVERRIDE_REQUIRES_APPROVAL',
                    message: {
                      code: 'RATE_OVERRIDE_REQUIRES_APPROVAL',
                      message: 'El cambio de tasa de interés de crédito requiere aprobación del encargado',
                    },
                  });
                }
              } else if (dto.creditPlan.approvalToken) {
                await this.approvalsService.consumeToken(
                  businessId,
                  PosAction.CREDIT_RATE_OVERRIDE,
                  dto.creditPlan.approvalToken,
                  tx,
                );
              }
              effectiveRate = requestedRate;
            }
          }
        } else {
          // Sin creditPlan (desktop viejo): 0% interés para no romper versiones viejas
          effectiveRate = 0;
        }

        // Fecha de primera cuota / vencimiento
        let firstDueDate: Date;
        if (dto.creditPlan?.firstDueDate) {
          const parsed = new Date(dto.creditPlan.firstDueDate);
          if (isNaN(parsed.getTime())) throw new BadRequestException('Fecha de primera cuota inválida');
          firstDueDate = parsed;
        } else if (dto.creditPlan?.dueDate) {
          const parsed = new Date(dto.creditPlan.dueDate);
          if (isNaN(parsed.getTime())) throw new BadRequestException('Fecha de vencimiento inválida');
          firstDueDate = parsed;
        } else if (dto.creditDueDate) {
          const parsed = new Date(dto.creditDueDate);
          if (isNaN(parsed.getTime())) throw new BadRequestException('Fecha de vencimiento de crédito inválida');
          firstDueDate = parsed;
        } else {
          firstDueDate = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
        }

        const isInstallments = dto.creditPlan?.mode === 'INSTALLMENTS';
        const numCuotas = isInstallments ? Math.max(1, Number(dto.creditPlan?.installmentsCount || 1)) : 1;
        const frequency = isInstallments ? (dto.creditPlan?.frequency || 'MENSUAL').toUpperCase() : null;

        if (isInstallments) {
          const maxInst = policies.creditMaxInstallments || 12;
          if (numCuotas < 2 || numCuotas > maxInst) {
            throw new BadRequestException(`El número de cuotas debe estar entre 2 y ${maxInst}`);
          }
          const allowedFreqs = (policies.creditAllowedFrequencies || 'SEMANAL,QUINCENAL,MENSUAL')
            .split(',')
            .map((f) => f.trim().toUpperCase());
          if (frequency && !allowedFreqs.includes(frequency)) {
            throw new BadRequestException(`La frecuencia ${frequency} no está permitida en este negocio`);
          }
        }

        // Cálculo de interés
        let calculatedInterest = 0;
        if (effectiveRate > 0) {
          if (interestType === 'FLAT') {
            calculatedInterest = Math.round(fiado * (effectiveRate / 100) * 100) / 100;
          } else if (interestType === 'MONTHLY') {
            let meses = 1;
            if (!isInstallments) {
              const diffMs = firstDueDate.getTime() - Date.now();
              const diffDays = Math.max(1, Math.round(diffMs / (1000 * 60 * 60 * 24)));
              meses = Math.max(1, Math.round(diffDays / 30));
            } else {
              if (frequency === 'SEMANAL') meses = (numCuotas * 7) / 30;
              else if (frequency === 'QUINCENAL') meses = (numCuotas * 15) / 30;
              else meses = numCuotas;
            }
            calculatedInterest = Math.round(fiado * (effectiveRate / 100) * meses * 100) / 100;
          }
        }

        const totalAPagar = Math.round((fiado + calculatedInterest) * 100) / 100;

        // Distribución de cuotas
        const cuotaBase = Math.floor((totalAPagar / numCuotas) * 100) / 100;
        const cuotasList: Array<{ installmentNumber: number; dueDate: Date; amount: Prisma.Decimal }> = [];

        const calculateInstallmentDate = (base: Date, idx: number, freq: string | null): Date => {
          if (idx === 0) return new Date(base.getTime());
          const d = new Date(base.getTime());
          if (freq === 'SEMANAL') {
            d.setDate(d.getDate() + idx * 7);
            return d;
          }
          if (freq === 'QUINCENAL') {
            d.setDate(d.getDate() + idx * 15);
            return d;
          }
          // MENSUAL con ajuste de fin de mes
          const year = base.getFullYear();
          const month = base.getMonth();
          const day = base.getDate();
          const lastDayOfBase = new Date(year, month + 1, 0).getDate();
          const isEndOfMonth = day === lastDayOfBase;

          const targetMonthFirst = new Date(year, month + idx, 1);
          const targetLastDay = new Date(targetMonthFirst.getFullYear(), targetMonthFirst.getMonth() + 1, 0).getDate();
          const targetDay = isEndOfMonth ? targetLastDay : Math.min(day, targetLastDay);

          return new Date(
            targetMonthFirst.getFullYear(),
            targetMonthFirst.getMonth(),
            targetDay,
            base.getHours(),
            base.getMinutes(),
            base.getSeconds(),
            base.getMilliseconds(),
          );
        };

        for (let i = 1; i <= numCuotas; i++) {
          const isLast = i === numCuotas;
          const instAmount = isLast
            ? Math.round((totalAPagar - (cuotaBase * (numCuotas - 1))) * 100) / 100
            : cuotaBase;
          const instDueDate = calculateInstallmentDate(firstDueDate, i - 1, frequency);

          cuotasList.push({
            installmentNumber: i,
            dueDate: instDueDate,
            amount: new Prisma.Decimal(instAmount.toFixed(2)),
          });
        }

        const finalDueDate = cuotasList[cuotasList.length - 1].dueDate;
        dueDate = cuotasList[0].dueDate;

        creditPlanResult = {
          totalAPagar,
          fiado,
          prima,
          interestAmount: calculatedInterest,
          interestRate: effectiveRate,
          interestType: effectiveRate > 0 ? interestType : null,
          installmentsCount: numCuotas,
          frequency: isInstallments ? frequency : null,
          firstDueDate: dueDate,
          finalDueDate,
          cuotas: cuotasList,
        };

        const totalDebtToCharge = new Prisma.Decimal(totalAPagar);

        // 1. Deuda activa del cliente
        const customerDebtAgg = await tx.creditAccount.aggregate({
          where: {
            customerId: customer.id,
            status: { in: [CreditAccountStatus.PENDING, CreditAccountStatus.PARTIALLY_PAID, CreditAccountStatus.OVERDUE] },
          },
          _sum: { balance: true },
        });
        const customerDebt = customerDebtAgg._sum.balance ? Math.round(Number(customerDebtAgg._sum.balance) * 100) / 100 : 0;
        const customerDebtDecimal = new Prisma.Decimal(customerDebt);

        let isLimitExceeded = false;
        let exceededLimit = 0;
        let exceededBalance = 0;
        let isGroupExceeded = false;

        if (customer.creditLimit !== null && customer.creditLimit !== undefined) {
          const customerLimitDecimal = new Prisma.Decimal(customer.creditLimit);
          if (customerDebtDecimal.add(totalDebtToCharge).greaterThan(customerLimitDecimal)) {
            isLimitExceeded = true;
            exceededLimit = Number(customer.creditLimit);
            exceededBalance = customerDebt;
            isGroupExceeded = false;
          }
        }

        // 2. Deuda activa de la empresa (si el cliente pertenece a una con límite)
        if (!isLimitExceeded && customer.groupId) {
          const group = await tx.creditGroup.findFirst({
            where: { id: customer.groupId, businessId },
          });
          if (group && group.creditLimit !== null && group.creditLimit !== undefined) {
            const groupDebtAgg = await tx.creditAccount.aggregate({
              where: {
                customer: { groupId: customer.groupId },
                businessId,
                status: { in: [CreditAccountStatus.PENDING, CreditAccountStatus.PARTIALLY_PAID, CreditAccountStatus.OVERDUE] },
              },
              _sum: { balance: true },
            });
            const groupDebt = groupDebtAgg._sum.balance ? Math.round(Number(groupDebtAgg._sum.balance) * 100) / 100 : 0;
            const groupDebtDecimal = new Prisma.Decimal(groupDebt);
            const groupLimitDecimal = new Prisma.Decimal(group.creditLimit);

            if (groupDebtDecimal.add(totalDebtToCharge).greaterThan(groupLimitDecimal)) {
              isLimitExceeded = true;
              exceededLimit = Number(group.creditLimit);
              exceededBalance = groupDebt;
              isGroupExceeded = true;
            }
          }
        }

        if (isLimitExceeded) {
          const requiresApproval = policies.creditLimitOverrideRequiresApproval ?? true;
          let overrideApprovedById: string | null = null;

          if (requiresApproval) {
            if (userRole === UserRole.CAJERO || !dto.approvalToken) {
              if (dto.approvalToken) {
                overrideApprovedById = await this.approvalsService.consumeToken(
                  businessId,
                  PosAction.CREDIT_LIMIT_OVERRIDE,
                  dto.approvalToken,
                  tx,
                );
              } else {
                throw new UnprocessableEntityException({
                  statusCode: 422,
                  error: 'Unprocessable Entity',
                  code: 'CREDIT_LIMIT_EXCEEDED',
                  message: {
                    code: 'CREDIT_LIMIT_EXCEEDED',
                    message: `Límite de crédito excedido (${isGroupExceeded ? 'empresa' : 'cliente'}). Límite: ${exceededLimit.toFixed(2)}, Deuda actual: ${exceededBalance.toFixed(2)}, Intentando cargar: ${totalAPagar.toFixed(2)}`,
                    details: {
                      limit: exceededLimit,
                      balance: exceededBalance,
                      requested: totalAPagar,
                      entity: isGroupExceeded ? 'GROUP' : 'CUSTOMER',
                      entityId: isGroupExceeded ? customer.groupId : customer.id,
                    },
                  },
                  limit: exceededLimit,
                  balance: exceededBalance,
                  requested: totalAPagar,
                });
              }
            } else {
              overrideApprovedById = dto.approvalToken
                ? await this.approvalsService.consumeToken(
                  businessId,
                  PosAction.CREDIT_LIMIT_OVERRIDE,
                  dto.approvalToken,
                  tx,
                )
                : cashierId;
            }
          } else {
            overrideApprovedById = cashierId;
          }

          await this.auditService.record(
            {
              businessId,
              userId: overrideApprovedById || cashierId,
              userRole,
              action: PosAction.CREDIT_LIMIT_OVERRIDE,
              entityType: isGroupExceeded ? 'CreditGroup' : 'Customer',
              entityId: isGroupExceeded ? customer.groupId : customer.id,
              reason: `Venta a crédito autorizada sobrepasando límite de ${isGroupExceeded ? 'empresa' : 'cliente'} (${exceededLimit.toFixed(2)}). Solicitado: ${totalAPagar.toFixed(2)}, Deuda previa: ${exceededBalance.toFixed(2)}`,
            },
            tx,
          );
        }
      } else if (customerId) {
        const customer = await tx.customer.findFirst({
          where: { id: customerId, businessId },
        });
        if (!customer) {
          throw new BadRequestException("Cliente no encontrado o no pertenece a este negocio");
        }
        customerId = customer.id;
        if (!customerName) customerName = customer.name;
        if (!customerPhone) customerPhone = customer.phone;
      } else if (dto.customerPhone || customerPhone) {
        const cleanPhone = (dto.customerPhone || customerPhone || '').trim();
        let customer = await tx.customer.findUnique({
          where: { businessId_phone: { businessId, phone: cleanPhone } },
        });
        if (!customer && (customerName || dto.customerName)) {
          customer = await tx.customer.create({
            data: {
              businessId,
              phone: cleanPhone,
              name: (customerName || dto.customerName)!.trim(),
              ruc: effectiveCustomerRuc?.trim() || null,
            },
          });
        }
        if (customer) {
          customerId = customer.id;
          if (!customerName) customerName = customer.name;
        }
      }

      const enabledMethods = policies.paymentMethodsEnabled.split(',');

      let paymentsPayload = dto.payments;
      if (!paymentsPayload || paymentsPayload.length === 0) {
        let defaultMethod = paymentMethod || PosPaymentMethod.EFECTIVO;
        if (saleChannel === 'PEDIDOSYA') {
          defaultMethod = pedidosYaPaymentMode === 'APP' ? PosPaymentMethod.PEDIDOSYA_APP : PosPaymentMethod.EFECTIVO;
        }
        const tendered = dto.amountPaid != null ? dto.amountPaid : total;
        paymentsPayload = [{
          method: defaultMethod,
          amount: total,
          amountTendered: tendered,
          reference: dto.reference || pedidosYaOrderNumber || undefined,
          bankId: dto.bankId,
          bankName: dto.bankName,
        }];
      }

      let totalBaseTenderedDec = new Prisma.Decimal(0);
      let mainMethod = paymentsPayload.length === 1 ? paymentsPayload[0].method : PosPaymentMethod.MIXTO;

      const processedPayments = [];
      for (const p of paymentsPayload) {
        const currency = (p.currency || business.currency || 'NIO').toUpperCase();

        if (currency !== 'NIO') {
          if (!policies.multiCurrencyEnabled) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'CURRENCY_NOT_ALLOWED',
              message: {
                code: 'CURRENCY_NOT_ALLOWED',
                message: 'El cobro multimoneda no está habilitado en este negocio',
              },
            });
          }
          const acceptedList = (policies.acceptedCurrencies || 'NIO')
            .split(',')
            .map((c) => c.trim().toUpperCase());
          if (!acceptedList.includes(currency)) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'CURRENCY_NOT_ACCEPTED',
              message: {
                code: 'CURRENCY_NOT_ACCEPTED',
                message: `La moneda ${currency} no está aceptada por el negocio`,
              },
            });
          }
          if (
            p.method === PosPaymentMethod.TARJETA ||
            p.method === PosPaymentMethod.TRANSFERENCIA ||
            p.method === PosPaymentMethod.CREDITO
          ) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'CURRENCY_NOT_ALLOWED_FOR_METHOD',
              message: {
                code: 'CURRENCY_NOT_ALLOWED_FOR_METHOD',
                message: `El método de pago ${p.method} solo se acepta en NIO`,
              },
            });
          }
        }

        if (
          !enabledMethods.includes(p.method) &&
          p.method !== PosPaymentMethod.CREDITO &&
          p.method !== PosPaymentMethod.PEDIDOSYA_APP
        ) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'PAYMENT_METHOD_DISABLED',
            message: {
              code: 'PAYMENT_METHOD_DISABLED',
              message: `El método de pago ${p.method} no está habilitado`,
            },
          });
        }

        let appliedRate = new Prisma.Decimal(1);
        if (currency === 'USD') {
          const activeRateData = await this.exchangeRateService.getCurrentRate(businessId, tx);
          appliedRate = new Prisma.Decimal(activeRateData.rate.toString());

          if (p.exchangeRate) {
            if (dto.isOfflineSync) {
              const isValidOffline = await this.exchangeRateService.validateOfflineRate(
                businessId,
                Number(p.exchangeRate),
                dto.occurredAt ? new Date(dto.occurredAt) : new Date(),
                tx,
              );
              if (isValidOffline) {
                appliedRate = new Prisma.Decimal(p.exchangeRate.toString());
              } else {
                hasAuditDiscrepancy = true;
                auditNote += ` [Tasa offline ${p.exchangeRate} recalculada con vigente ${appliedRate.toFixed(4)}]`;
              }
            } else {
              if (!new Prisma.Decimal(p.exchangeRate.toString()).equals(appliedRate)) {
                hasAuditDiscrepancy = true;
                auditNote += ` [Tasa online snapshot ignorada. Vigente: ${appliedRate.toFixed(4)}]`;
              }
            }
          }
        }

        let pTenderedDec: Prisma.Decimal;
        let pAmtDec: Prisma.Decimal;

        if (p.amountTendered !== undefined && p.amountTendered !== null) {
          pTenderedDec = new Prisma.Decimal(p.amountTendered.toString());
          pAmtDec = (p.amount !== undefined && p.amount !== null)
            ? new Prisma.Decimal(p.amount.toString())
            : pTenderedDec;
        } else if (p.amount !== undefined && p.amount !== null) {
          pAmtDec = new Prisma.Decimal(p.amount.toString());
          pTenderedDec = pAmtDec;
        } else {
          pTenderedDec = new Prisma.Decimal(0);
          pAmtDec = new Prisma.Decimal(0);
        }

        if (p.method !== PosPaymentMethod.EFECTIVO) {
          pTenderedDec = pAmtDec;
        }

        if (currency === 'USD' && pAmtDec.greaterThan(pTenderedDec)) {
          pAmtDec = pTenderedDec;
        }

        const amountBaseDec = pTenderedDec.times(appliedRate).toDecimalPlaces(2);

        if (p.method === PosPaymentMethod.TARJETA && policies.requireReferenceCard && !p.reference) {
          throw new BadRequestException({ statusCode: 400, error: 'Bad Request', code: 'PAYMENT_REFERENCE_REQUIRED', message: { code: 'PAYMENT_REFERENCE_REQUIRED', message: 'Referencia requerida para pago con tarjeta' } });
        }
        if (p.method === PosPaymentMethod.TRANSFERENCIA && policies.requireReferenceTransfer && !p.reference) {
          throw new BadRequestException({ statusCode: 400, error: 'Bad Request', code: 'PAYMENT_REFERENCE_REQUIRED', message: { code: 'PAYMENT_REFERENCE_REQUIRED', message: 'Referencia requerida para pago con transferencia' } });
        }

        let resolvedBankId: string | null = null;
        let resolvedBankName: string | null = null;

        const isCardOrTransfer =
          p.method === PosPaymentMethod.TARJETA || p.method === PosPaymentMethod.TRANSFERENCIA;

        if (isCardOrTransfer) {
          const rawBankId = p.bankId ? p.bankId.toString().trim() : null;

          if (policies.requireBankCardTransfer && !rawBankId) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'BANK_REQUIRED',
              message:
                p.method === PosPaymentMethod.TARJETA
                  ? 'Debe especificar el banco para el pago con tarjeta'
                  : 'Debe especificar el banco para el pago con transferencia',
            });
          }

          if (rawBankId) {
            const bank = await tx.posBank.findFirst({
              where: { id: rawBankId, businessId },
              select: { id: true, name: true },
            });
            if (!bank) {
              throw new NotFoundException('Banco no encontrado');
            }
            resolvedBankId = bank.id;
            resolvedBankName = bank.name;
          }
        }

        const safeReference = p.reference ? p.reference.toString().substring(0, 50).trim() : null;

        totalBaseTenderedDec = totalBaseTenderedDec.plus(amountBaseDec);

        processedPayments.push({
          method: p.method,
          amount: pAmtDec,
          amountTendered: pTenderedDec,
          change: new Prisma.Decimal(0),
          reference: safeReference,
          bankId: resolvedBankId,
          bankName: resolvedBankName,
          currency,
          exchangeRate: appliedRate,
          amountBase: amountBaseDec,
          shiftId: cashRegisterId,
          createdById: cashierId,
        });
      }

      const expectedTotalDec = new Prisma.Decimal(total.toString());
      if (totalBaseTenderedDec.lessThan(expectedTotalDec)) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'PAYMENT_TOTAL_MISMATCH',
          message: {
            code: 'PAYMENT_TOTAL_MISMATCH',
            message: `La suma de los pagos (${totalBaseTenderedDec.toFixed(2)}) no coincide con el total de la venta (${expectedTotalDec.toFixed(2)})`,
          },
        });
      }

      const totalChangeDec = totalBaseTenderedDec.minus(expectedTotalDec);

      if (totalChangeDec.greaterThan(0)) {
        const cashPayments = processedPayments.filter((p) => p.method === PosPaymentMethod.EFECTIVO);
        if (cashPayments.length === 0) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'PAYMENT_TOTAL_MISMATCH',
            message: {
              code: 'PAYMENT_TOTAL_MISMATCH',
              message: 'El vuelto solo se permite si hay pagos en efectivo',
            },
          });
        }

        let remainingChange = new Prisma.Decimal(totalChangeDec.toString());
        for (let i = cashPayments.length - 1; i >= 0 && remainingChange.greaterThan(0); i--) {
          const cp = cashPayments[i];
          const cpTenderedBase = cp.amountTendered.times(cp.exchangeRate).toDecimalPlaces(2);
          const changeForThis = Prisma.Decimal.min(remainingChange, cpTenderedBase);

          cp.change = changeForThis;
          const appliedBase = cpTenderedBase.minus(changeForThis);
          cp.amountBase = appliedBase;
          cp.amount = appliedBase.dividedBy(cp.exchangeRate).toDecimalPlaces(2);

          remainingChange = remainingChange.minus(changeForThis);
        }
      } else {
        for (const p of processedPayments) {
          p.amountBase = p.amount.times(p.exchangeRate).toDecimalPlaces(2);
        }
      }

      let sellerId: string | null = null;
      let sellerName: string | null = null;
      if (dto.sellerId) {
        const sellerUser = await tx.user.findFirst({
          where: {
            id: dto.sellerId,
            businessId,
            role: {
              in: [
                UserRole.VENDEDOR,
                UserRole.PREVENTISTA,
                UserRole.CAJERO,
                UserRole.ENCARGADO,
                UserRole.SUPERADMIN,
              ],
            },
            ...(internalOptions?.allowFixedPrices ? {} : { isActive: true }),
          },
          select: { id: true, name: true },
        });
        if (!sellerUser) {
          throw new BadRequestException({
            statusCode: 400,
            message: 'El vendedor o colaborador seleccionado no existe o no está activo en este negocio',
          });
        }
        sellerId = sellerUser.id;
        sellerName = sellerUser.name;
      } else if (dto.sellerName?.trim()) {
        sellerName = dto.sellerName.trim();
      }

      // 221a: Cálculos financieros de PedidosYa
      let pedidosYaCommissionPct: number | null = null;
      let pedidosYaTaxPct: number | null = null;
      let pedidosYaCommissionAmount: number | null = null;
      let pedidosYaTaxAmount: number | null = null;
      let pedidosYaNetPayout: number | null = null;
      let pedidosYaSettlementStatus: string | null = null;

      if (saleChannel === 'PEDIDOSYA') {
        pedidosYaCommissionPct = business.pedidosYaCommissionPct ?? 27;
        pedidosYaTaxPct = business.pedidosYaTaxPct ?? 7;
        pedidosYaCommissionAmount = Math.round(total * (pedidosYaCommissionPct / 100) * 100) / 100;
        pedidosYaTaxAmount = Math.round(total * (pedidosYaTaxPct / 100) * 100) / 100;

        if (pedidosYaPaymentMode === 'APP') {
          pedidosYaNetPayout = Math.round((total - pedidosYaCommissionAmount - pedidosYaTaxAmount) * 100) / 100;
        } else {
          pedidosYaNetPayout = Math.round(-(pedidosYaCommissionAmount + pedidosYaTaxAmount) * 100) / 100;
        }
        pedidosYaSettlementStatus = 'PENDIENTE';
      }

      // 263a / 319a: Resolver mesero y propina opcional (sin alterar subtotal/taxAmount/total/payments[])
      // Regla 319a: si la venta tiene mesero (mesa o dto.waiterId), la propina queda bloqueada para ese mesero.
      let resolvedWaiterId: string | null = null;
      let resolvedWaiterName: string | null = dto.waiterName ? dto.waiterName.trim().substring(0, 100) : null;
      const saleWaiterId = dto.waiterId?.trim() || null;
      const tipWaiterId = dto.tip?.waiterId?.trim() || null;

      if (saleWaiterId) {
        if (tipWaiterId && tipWaiterId !== saleWaiterId) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'TIP_WAITER_LOCKED',
            message: 'La propina queda para el mesero que atendió la mesa.',
          });
        }
        const waiter = await tx.waiter.findFirst({
          where: { id: saleWaiterId, businessId },
          select: { id: true, name: true },
        });
        if (!waiter) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVALID_WAITER',
            message: 'El mesero seleccionado no existe o no pertenece a este negocio.',
          });
        }
        resolvedWaiterId = waiter.id;
        if (!resolvedWaiterName) {
          resolvedWaiterName = waiter.name;
        }
      } else if (tipWaiterId) {
        const waiter = await tx.waiter.findFirst({
          where: { id: tipWaiterId, businessId, active: true },
          select: { id: true, name: true },
        });
        if (!waiter) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVALID_TIP_WAITER',
            message: 'El mesero seleccionado no existe o no está activo en este negocio.',
          });
        }
        resolvedWaiterId = waiter.id;
        resolvedWaiterName = waiter.name;
      } else {
        resolvedWaiterId = null;
        resolvedWaiterName = null;
      }

      let tipCreateData: any = undefined;
      if (dto.tip) {
        const tipMode = (dto.tip.mode || '').toUpperCase().trim();
        if (!['PERCENT', 'CUSTOM'].includes(tipMode)) {
          throw new BadRequestException('Modo de propina inválido (use PERCENT o CUSTOM)');
        }
        const tipMethod = (dto.tip.paymentMethod || '').toUpperCase().trim();
        if (!['EFECTIVO', 'TARJETA', 'TRANSFERENCIA'].includes(tipMethod)) {
          throw new BadRequestException('Método de pago de propina inválido (use EFECTIVO, TARJETA o TRANSFERENCIA)');
        }
        const tipCurrency = (dto.tip.currency || 'NIO').toUpperCase().trim();
        if (!['NIO', 'USD'].includes(tipCurrency)) {
          throw new BadRequestException('Moneda de propina inválida (use NIO o USD)');
        }
        if (tipCurrency === 'USD' && tipMethod !== 'EFECTIVO') {
          throw new BadRequestException('La propina con tarjeta o transferencia solo se admite en moneda base (NIO)');
        }

        let tipAmountDec: Prisma.Decimal;
        let tipExchangeRateDec: Prisma.Decimal | null = null;
        let tipAmountBaseDec: Prisma.Decimal;

        if (tipMode === 'PERCENT') {
          if (tipCurrency !== 'NIO') {
            throw new BadRequestException('La propina porcentual siempre se calcula en moneda base (NIO)');
          }
          const tipPercent = dto.tip.percent !== undefined ? Number(dto.tip.percent) : Number((policies as any).tipDefaultPercent ?? 10);
          if (!Number.isFinite(tipPercent) || tipPercent <= 0 || tipPercent > 100) {
            throw new BadRequestException('Porcentaje de propina inválido');
          }
          const calcAmount = calculateTipFromTotal(total, tipPercent);
          if (calcAmount <= 0) {
            throw new BadRequestException('El monto de la propina debe ser mayor a cero');
          }
          tipAmountDec = new Prisma.Decimal(calcAmount.toString()).toDecimalPlaces(2);
          tipAmountBaseDec = tipAmountDec;
        } else {
          const rawTipAmt = Number(dto.tip.amount);
          if (!Number.isFinite(rawTipAmt) || rawTipAmt <= 0) {
            throw new BadRequestException('El monto de la propina debe ser mayor a cero');
          }
          tipAmountDec = new Prisma.Decimal(rawTipAmt.toString()).toDecimalPlaces(2);
          if (tipAmountDec.lte(0)) {
            throw new BadRequestException('El monto de la propina debe ser mayor a cero');
          }
          if (tipCurrency === 'USD') {
            const rateObj = await this.exchangeRateService.getCurrentRate(businessId, tx);
            tipExchangeRateDec = new Prisma.Decimal(rateObj.rate.toString());
            tipAmountBaseDec = tipAmountDec.mul(tipExchangeRateDec).toDecimalPlaces(2);
          } else {
            tipAmountBaseDec = tipAmountDec;
          }
        }

        let tipBankId: string | null = null;
        let tipBankName: string | null = null;
        if (dto.tip.bankId) {
          const tipBank = await tx.posBank.findFirst({
            where: { id: dto.tip.bankId, businessId },
            select: { id: true, name: true },
          });
          if (!tipBank) {
            throw new BadRequestException('Banco de propina inválido o no pertenece a este negocio');
          }
          tipBankId = tipBank.id;
          tipBankName = tipBank.name;
        }

        tipCreateData = {
          businessId,
          cashRegisterId,
          waiterId: resolvedWaiterId,
          waiterName: resolvedWaiterName,
          amount: tipAmountDec,
          currency: tipCurrency,
          exchangeRate: tipExchangeRateDec,
          amountBase: tipAmountBaseDec,
          paymentMethod: tipMethod,
          bankId: tipBankId,
          bankName: tipBankName,
          reference: dto.tip.reference ? dto.tip.reference.toString().substring(0, 100).trim() : null,
          status: 'ACTIVE',
          createdById: cashierId,
        };
      }

      const sale = await tx.sale.create({
        data: {
          businessId,
          cashRegisterId,
          soldWithoutOpenShift,
          cashierId,
          invoiceNumber,
          channel: saleChannel,
          deliveryFee: effectiveDeliveryFee,
          deliveryAddress,
          deliveryPhone,
          deliveryReference,
          deliveryDriverId,
          deliveryDriverName,
          pedidosYaOrderNumber,
          pedidosYaPaymentMode: saleChannel === 'PEDIDOSYA' ? pedidosYaPaymentMode : null,
          pedidosYaCommissionPct,
          pedidosYaTaxPct,
          pedidosYaCommissionAmount,
          pedidosYaTaxAmount,
          pedidosYaNetPayout,
          pedidosYaSettlementStatus,
          deviceId: clientInfo?.deviceId || null,
          customerId,
          customerName,
          customerPhone,
          customerRuc: effectiveCustomerRuc || null,
          tableNumber: dto.tableNumber || null,
          zoneName: dto.zoneName || null,
          waiterId: resolvedWaiterId,
          waiterName: resolvedWaiterName,
          ...(tipCreateData ? { tip: { create: tipCreateData } } : {}),
          vehicleInfo: effectiveVehicleInfo || null,
          workshopVehicleId: dto.workshopVehicleId || null,
          sellerId,
          sellerName,
          presaleTicketId: dto.presaleTicketId || null,
          quoteId: lockedQuote?.id || null,
          items: { create: processedItems },
          payments: { create: processedPayments },
          subtotal,
          discountAmount,
          taxRate: appliedTaxRate,
          taxEnabled: appliedTaxEnabled,
          taxIncluded: appliedTaxIncluded,
          taxAmount,
          total,
          taxModel,
          listPriceTotal,
          listDiscountTotal,
          paymentMethod: mainMethod,
          amountPaid: Number(totalBaseTenderedDec.toDecimalPlaces(2)),
          change: totalChangeDec,
          reference: dto.reference || null,
          notes: finalNotes || null,
          hasNegativeStock,
          status: "COMPLETED",
          occurredAt: dto.occurredAt ? new Date(dto.occurredAt) : new Date(),
        },
        include: { items: true, payments: true, tip: true, cashier: { select: { name: true } }, seller: { select: { id: true, name: true } }, customer: true },
      });

      if (hasNegativeStock) {
        await tx.posAuditLog.create({
          data: {
            businessId,
            userId: cashierId,
            userRole: 'CAJERO',
            action: 'VENTA_STOCK_NEGATIVO',
            entityType: 'Sale',
            entityId: sale.id,
            reason: 'Venta realizada con stock negativo permitido por política',
            after: { invoiceNumber, total, items: processedItems },
          },
        });
      }

      let createdCreditAccount: any = null;
      if (isCredit && customerId && dueDate) {
        createdCreditAccount = await tx.creditAccount.create({
          data: {
            saleId: sale.id,
            customerId,
            businessId,
            originalAmount: creditPlanResult ? creditPlanResult.totalAPagar : total,
            balance: creditPlanResult ? creditPlanResult.totalAPagar : total,
            principalAmount: creditPlanResult ? new Prisma.Decimal(creditPlanResult.fiado.toFixed(2)) : new Prisma.Decimal(total.toFixed(2)),
            downPaymentAmount: creditPlanResult ? new Prisma.Decimal(creditPlanResult.prima.toFixed(2)) : new Prisma.Decimal(0),
            interestAmount: creditPlanResult ? new Prisma.Decimal(creditPlanResult.interestAmount.toFixed(2)) : new Prisma.Decimal(0),
            interestRate: creditPlanResult && creditPlanResult.interestRate != null ? new Prisma.Decimal(creditPlanResult.interestRate.toFixed(2)) : null,
            interestType: (creditPlanResult?.interestType as any) || null,
            installmentsCount: creditPlanResult?.installmentsCount || 1,
            frequency: (creditPlanResult?.frequency as any) || null,
            finalDueDate: creditPlanResult?.finalDueDate || dueDate,
            dueDate,
            status: CreditAccountStatus.PENDING,
          },
        });

        if (creditPlanResult && creditPlanResult.cuotas && creditPlanResult.cuotas.length > 0) {
          await tx.creditInstallment.createMany({
            data: creditPlanResult.cuotas.map((c) => ({
              creditAccountId: createdCreditAccount.id,
              installmentNumber: c.installmentNumber,
              dueDate: c.dueDate,
              amount: c.amount,
              paidAmount: 0,
              status: CreditInstallmentStatus.PENDING,
            })),
          });

          const createdInstallments = await tx.creditInstallment.findMany({
            where: { creditAccountId: createdCreditAccount.id },
            orderBy: { installmentNumber: 'asc' },
          });
          createdCreditAccount.installments = createdInstallments;
        } else {
          createdCreditAccount.installments = [];
        }

        (sale as any).creditAccount = createdCreditAccount;
      }

      const consumedSaleItemIds = new Set<string>();
      const warrantyInputs: WarrantySaleItemInput[] = [];
      for (let itemIdx = 0; itemIdx < dto.items.length; itemIdx++) {
        const item = dto.items[itemIdx];
        const lineMeta = lineCostData[itemIdx];
        if (item.productId) {
          const product = await tx.product.findUnique({
            where: { id: item.productId },
            include: {
              category: true,
              recipeComponents: {
                include: {
                  componentProduct: true,
                },
              },
            },
          });
          const lineSaleItem = sale.items.find(
            (si) =>
              !consumedSaleItemIds.has(si.id) &&
              si.productId === item.productId &&
              (si.presentationId ?? null) === (lineMeta?.presentationId ?? null) &&
              Math.abs(Number(si.quantity) - Number(lineMeta?.requestedQty ?? item.quantity)) <= 0.001,
          );
          if (lineSaleItem) {
            consumedSaleItemIds.add(lineSaleItem.id);
          }

          const baseQty = lineMeta?.baseQty ?? round3(item.quantity);
          if (business.warrantiesEnabled && lineSaleItem && product) {
            const unitPriceSnapshot =
              baseQty > 0
                ? Math.round((Number(lineSaleItem.subtotal) / baseQty) * 100) / 100
                : Number(lineSaleItem.unitPrice);
            warrantyInputs.push({
              saleItemId: lineSaleItem.id,
              productId: product.id,
              product,
              productNameSnapshot: lineSaleItem.productName || product.name,
              productCodeSnapshot: product.sku || product.barcode || null,
              unitPriceSnapshot,
              baseQty,
              serialNumbers: item.serialNumbers,
            });
          }
          const baseUnitLabel = (product as any)?.baseUnitName?.trim() || 'Unidad';
          const presSuffix = lineMeta?.presentationName
            ? ` (${lineMeta.requestedQty} ${lineMeta.presentationName} x${lineMeta.conversionFactor} = ${baseQty} ${baseUnitLabel})`
            : '';

          if (product?.isRecipe && product.recipeComponents && product.recipeComponents.length > 0) {
            for (const comp of product.recipeComponents) {
              const compProd = comp.componentProduct;
              if (compProd?.trackStock) {
                const deductQty = round3(baseQty * Number(comp.quantity));
                const lockedCompRows = await tx.$queryRaw<Array<{ stock: Prisma.Decimal }>>`
                  SELECT "stock"
                  FROM "pos_products"
                  WHERE "id" = ${compProd.id} AND "businessId" = ${businessId}
                  FOR UPDATE
                `;
                const stockBefore = lockedCompRows.length
                  ? round3(Number(lockedCompRows[0].stock))
                  : 0;
                let stockAfter = round3(stockBefore - deductQty);
                const isCompTracked = this.batchesService.isTracked(business, compProd);

                if (isCompTracked) {
                  const allocations = await this.batchesService.allocateFefo(tx, {
                    businessId,
                    productId: compProd.id,
                    qty: deductQty,
                  });
                  const postComp = await tx.product.findUnique({
                    where: { id: compProd.id },
                    select: { stock: true },
                  });
                  if (postComp) {
                    stockAfter = round3(Number(postComp.stock));
                  }

                  if (lineSaleItem && allocations.length > 0) {
                    await tx.saleItemBatch.createMany({
                      data: allocations.map((a) => ({
                        saleItemId: lineSaleItem.id,
                        batchId: a.batchId,
                        quantity: a.quantity,
                      })),
                    });
                  }

                  for (const a of allocations) {
                    const batchRange =
                      a.batchStockBefore !== undefined && a.batchStockAfter !== undefined
                        ? `, lote ${a.batchStockBefore} → ${a.batchStockAfter}`
                        : '';
                    await tx.stockMovement.create({
                      data: {
                        businessId,
                        productId: compProd.id,
                        userId: cashierId,
                        type: 'VENTA',
                        quantity: -a.quantity,
                        stockBefore,
                        stockAfter,
                        concept: `Consumo receta: ${product.name}${presSuffix} (Lote: ${a.batchNumber}${batchRange})`,
                        reference: sale.id,
                        batchId: a.batchId,
                      },
                    });
                  }
                } else {
                  const updatedComp = await tx.product.update({
                    where: { id: compProd.id },
                    data: { stock: { decrement: deductQty } },
                    select: { stock: true },
                  });
                  stockAfter = round3(Number(updatedComp.stock));

                  await tx.stockMovement.create({
                    data: {
                      businessId,
                      productId: compProd.id,
                      userId: cashierId,
                      type: 'VENTA',
                      quantity: -deductQty,
                      stockBefore,
                      stockAfter,
                      concept: `Consumo receta: ${product.name}${presSuffix}`,
                      reference: sale.id,
                    },
                  });
                }
                trackStockChange(
                  compProd.id,
                  stockBefore,
                  stockAfter,
                  Number((compProd as any).minStock || 0),
                );
              }
            }
          } else if (product?.trackStock) {
            const isTracked = this.batchesService.isTracked(business, product);

            if (isTracked) {
              const batchEntry = batchAllocationsByIndex.get(itemIdx);
              const allocations = batchEntry?.allocations || [];
              const effectiveStockBefore = batchEntry?.stockBefore ?? round3(Number(product.stock));
              const trackedStockAfter =
                batchEntry?.stockAfter ?? round3(effectiveStockBefore - baseQty);

              if (lineSaleItem && allocations.length > 0) {
                await tx.saleItemBatch.createMany({
                  data: allocations.map((a) => ({
                    saleItemId: lineSaleItem.id,
                    batchId: a.batchId,
                    quantity: a.quantity,
                  })),
                });
              }

              for (const a of allocations) {
                const batchRange =
                  a.batchStockBefore !== undefined && a.batchStockAfter !== undefined
                    ? `, lote ${a.batchStockBefore} → ${a.batchStockAfter}`
                    : '';
                await tx.stockMovement.create({
                  data: {
                    businessId,
                    productId: item.productId,
                    userId: cashierId,
                    type: 'VENTA',
                    quantity: -a.quantity,
                    stockBefore: effectiveStockBefore,
                    stockAfter: trackedStockAfter,
                    concept: `Venta ${invoiceNumber}${presSuffix} (Lote: ${a.batchNumber}${batchRange})`,
                    reference: sale.id,
                    batchId: a.batchId,
                  },
                });
              }
              trackStockChange(
                item.productId,
                effectiveStockBefore,
                trackedStockAfter,
                Number((product as any).minStock || 0),
              );
            } else {
              const lockedProdRows = await tx.$queryRaw<Array<{ stock: Prisma.Decimal }>>`
                SELECT "stock"
                FROM "pos_products"
                WHERE "id" = ${item.productId} AND "businessId" = ${businessId}
                FOR UPDATE
              `;
              const stockBefore = lockedProdRows.length
                ? round3(Number(lockedProdRows[0].stock))
                : round3(Number(product.stock));
              const updatedProd = await tx.product.update({
                where: { id: item.productId },
                data: { stock: { decrement: baseQty } },
                select: { stock: true },
              });
              const stockAfter = round3(Number(updatedProd.stock));

              await tx.stockMovement.create({
                data: {
                  businessId,
                  productId: item.productId,
                  userId: cashierId,
                  type: 'VENTA',
                  quantity: -baseQty,
                  stockBefore,
                  stockAfter,
                  concept: stockAfter < 0
                    ? `Venta ${invoiceNumber}${presSuffix} (Stock Negativo)`
                    : `Venta ${invoiceNumber}${presSuffix}`,
                  reference: sale.id,
                },
              });
              trackStockChange(
                item.productId,
                stockBefore,
                stockAfter,
                Number((product as any).minStock || 0),
              );
            }
          }
        }
      }

      // 358a: Crear garantías dentro de la misma transacción si el módulo está activo
      let createdWarranties: any[] = [];
      if (business.warrantiesEnabled) {
        const effectiveCustomerIdNumber =
          dto.customerIdNumber?.trim() ||
          effectiveCustomerRuc?.trim() ||
          (sale.customer as any)?.ruc ||
          null;
        const warrantyRes = await this.warrantiesService.createWarrantiesForSale(tx, {
          businessId,
          warrantiesEnabled: true,
          saleId: sale.id,
          startsAt: sale.invoiceDate || sale.occurredAt || new Date(),
          customerId: sale.customerId,
          customerName: sale.customerName,
          customerIdNumber: effectiveCustomerIdNumber,
          customerPhone: sale.customerPhone,
          sellerId: sellerId || cashierId,
          sellerName: sellerName || sale.seller?.name || sale.cashier?.name || null,
          items: warrantyInputs,
          isOffline: Boolean(dto.isOfflineSync),
        });
        createdWarranties = warrantyRes.created;
      }
      (sale as any).warranties = createdWarranties;

      if (lockedQuote) {
        await tx.posQuote.update({
          where: { id: lockedQuote.id },
          data: {
            status: 'CONVERTED',
            convertedAt: new Date(),
            convertedById: cashierId,
            convertedSaleId: sale.id,
            ...(isQuoteExpired && !lockedQuote.expiredAt ? { expiredAt: new Date() } : {}),
          },
        });
      }

      this.logger.log(`[create] Venta: ${invoiceNumber} total=${total.toFixed(2)} metodo=${mainMethod} negocio=${businessId}`);
      salePushMeta = {
        saleId: sale.id,
        invoiceNumber,
        total: Number(Number(total || 0).toFixed(2)),
      };
      return {
        ...this.formatSale(sale, userRole),
        business: {
          name: business.name,
          phone: business.posPhone || business.whatsappNumber || null,
          address: business.posAddress || null,
          taxId: (business as any).taxId || null,
          logoUrl: business.logoUrl || null,
        },
      };
    };

    const dispatchLowStockPush = () => {
      // 300b (#1 STOCK_BAJO) + 424a (Etapa 1 #3/#5 + Etapa 2 #2 VENTA_GRANDE):
      // efecto secundario después del commit, sin bloquear la venta.
      // Productos sin mínimo (minStock <= 0) no avisan en el momento; entran al recordatorio de las 8:00.
      try {
        const crossedIds: string[] = [];
        for (const [prodId, info] of stockChanges.entries()) {
          if (info.minStock > 0 && info.before > info.minStock && info.after <= info.minStock) {
            crossedIds.push(prodId);
          }
        }
        if (crossedIds.length > 0) {
          void Promise.resolve(
            this.pushService.notifyLowStockCrossed(businessId, crossedIds),
          ).catch(() => {});
        }
        if (salePushMeta && salePushMeta.total > 0) {
          void Promise.resolve(
            this.pushService.notifyLargeSale({
              businessId,
              saleId: salePushMeta.saleId,
              invoiceNumber: salePushMeta.invoiceNumber,
              total: salePushMeta.total,
              actorId: cashierId,
            }),
          ).catch(() => {});
        }
      } catch {}
    };

    if (externalTx) {
      const txResult = await runInTx(externalTx);
      if (internalOptions?.postCommitHooks) {
        internalOptions.postCommitHooks.push(dispatchLowStockPush);
      }
      return txResult;
    }

    const result = await this.prisma.$transaction((tx) => runInTx(tx));

    dispatchLowStockPush();

    return result;
  }

  async findAll(
    businessId: string,
    filters?: {
      from?: string;
      to?: string;
      status?: string;
      paymentMethod?: string;
      cashRegisterId?: string;
      bankId?: string;
      channel?: string;
      sellerId?: string;
      staffId?: string;
      page?: number;
      limit?: number;
      pedidosYaPaymentMode?: string;
      pedidosYaSettlementStatus?: string;
      sortBy?: string;
      sortDir?: string;
      minTotal?: string | number;
      maxTotal?: string | number;
      hasPromotion?: string | boolean;
      includeSummary?: string | boolean;
    },
    userRole?: string,
    userPermissions?: ResolvedUserPermissionsContext,
  ) {
    const conditions: Prisma.Sql[] = [Prisma.sql`s."businessId" = ${businessId}`];

    // 478a: Filtro de estado (acepta alias en minúscula y valores enum previos)
    if (filters?.status && String(filters.status).trim()) {
      const rawStatus = String(filters.status).trim();
      const lowerStatus = rawStatus.toLowerCase();
      if (lowerStatus === 'completed') {
        conditions.push(
          Prisma.sql`s."status" = 'COMPLETED'::"SaleStatus" AND NOT EXISTS (SELECT 1 FROM "pos_sale_returns" sr WHERE sr."saleId" = s."id")`,
        );
      } else if (lowerStatus === 'returned') {
        conditions.push(
          Prisma.sql`(s."status" IN ('PARTIALLY_RETURNED'::"SaleStatus", 'RETURNED'::"SaleStatus", 'REFUNDED'::"SaleStatus") OR EXISTS (SELECT 1 FROM "pos_sale_returns" sr WHERE sr."saleId" = s."id"))`,
        );
      } else if (rawStatus === 'PARTIALLY_RETURNED') {
        conditions.push(Prisma.sql`s."status" = 'PARTIALLY_RETURNED'::"SaleStatus"`);
      } else if (rawStatus === 'REFUNDED') {
        conditions.push(Prisma.sql`s."status" = 'REFUNDED'::"SaleStatus"`);
      } else if (lowerStatus === 'voided' || lowerStatus === 'cancelled') {
        conditions.push(
          Prisma.sql`s."status" IN ('VOIDED'::"SaleStatus", 'CANCELLED'::"SaleStatus")`,
        );
      } else {
        throw new BadRequestException(
          'Estado de venta inválido. Usá completed, returned o voided.',
        );
      }
    }

    if (filters?.paymentMethod && String(filters.paymentMethod).trim()) {
      const pm = String(filters.paymentMethod).trim().toUpperCase();
      const validMethods = Object.values(PosPaymentMethod) as string[];
      if (!validMethods.includes(pm)) {
        throw new BadRequestException(
          `Método de pago inválido: ${filters.paymentMethod}.`,
        );
      }
      conditions.push(Prisma.sql`s."paymentMethod" = ${pm}::"PosPaymentMethod"`);
    }

    if (filters?.cashRegisterId && String(filters.cashRegisterId).trim()) {
      conditions.push(Prisma.sql`s."cashRegisterId" = ${String(filters.cashRegisterId).trim()}`);
    }

    if (filters?.bankId && String(filters.bankId).trim()) {
      const bankId = String(filters.bankId).trim();
      conditions.push(
        Prisma.sql`EXISTS (SELECT 1 FROM "pos_payments" pp WHERE pp."saleId" = s."id" AND pp."bankId" = ${bankId})`,
      );
    }

    if (filters?.channel && String(filters.channel).trim()) {
      conditions.push(Prisma.sql`s."channel" = ${String(filters.channel).trim().toUpperCase()}`);
    }

    if (filters?.sellerId && String(filters.sellerId).trim()) {
      const trimmedSeller = String(filters.sellerId).trim();
      if (trimmedSeller.toLowerCase() === 'none') {
        conditions.push(Prisma.sql`s."sellerId" IS NULL`);
      } else {
        conditions.push(Prisma.sql`s."sellerId" = ${trimmedSeller}`);
      }
    }

    if (filters?.staffId && String(filters.staffId).trim()) {
      const staffId = String(filters.staffId).trim();
      conditions.push(
        Prisma.sql`(s."sellerId" = ${staffId} OR (s."sellerId" IS NULL AND s."cashierId" = ${staffId}))`,
      );
    }

    if (filters?.pedidosYaPaymentMode && String(filters.pedidosYaPaymentMode).trim()) {
      conditions.push(
        Prisma.sql`s."pedidosYaPaymentMode" = ${String(filters.pedidosYaPaymentMode).trim().toUpperCase()}`,
      );
    }

    if (filters?.pedidosYaSettlementStatus && String(filters.pedidosYaSettlementStatus).trim()) {
      conditions.push(
        Prisma.sql`s."pedidosYaSettlementStatus" = ${String(filters.pedidosYaSettlementStatus).trim().toUpperCase()}`,
      );
    }

    if (filters?.from || filters?.to) {
      const dateRange = buildBusinessDateRange(filters.from, filters.to);
      if (dateRange.gte) {
        conditions.push(Prisma.sql`s."createdAt" >= ${dateRange.gte}`);
      }
      if (dateRange.lte) {
        conditions.push(Prisma.sql`s."createdAt" <= ${dateRange.lte}`);
      }
    }

    // 478a: Rango de monto (minTotal / maxTotal) en Decimal(12,2)
    let minTotalDec: Prisma.Decimal | null = null;
    if (filters?.minTotal !== undefined && filters.minTotal !== null && String(filters.minTotal).trim() !== '') {
      const rawMin = String(filters.minTotal).trim();
      const parsedMin = Number(rawMin);
      if (!Number.isFinite(parsedMin) || parsedMin < 0) {
        throw new BadRequestException('minTotal debe ser un número mayor o igual a 0.');
      }
      minTotalDec = new Prisma.Decimal(rawMin).toDecimalPlaces(2);
      conditions.push(Prisma.sql`ROUND(s."total"::numeric, 2) >= ${minTotalDec.toFixed(2)}::numeric`);
    }

    let maxTotalDec: Prisma.Decimal | null = null;
    if (filters?.maxTotal !== undefined && filters.maxTotal !== null && String(filters.maxTotal).trim() !== '') {
      const rawMax = String(filters.maxTotal).trim();
      const parsedMax = Number(rawMax);
      if (!Number.isFinite(parsedMax) || parsedMax < 0) {
        throw new BadRequestException('maxTotal debe ser un número mayor o igual a 0.');
      }
      maxTotalDec = new Prisma.Decimal(rawMax).toDecimalPlaces(2);
      conditions.push(Prisma.sql`ROUND(s."total"::numeric, 2) <= ${maxTotalDec.toFixed(2)}::numeric`);
    }

    if (minTotalDec && maxTotalDec && minTotalDec.gt(maxTotalDec)) {
      throw new BadRequestException('minTotal no puede ser mayor que maxTotal.');
    }

    // 478a: Filtro por promoción aplicada
    if (filters?.hasPromotion !== undefined && filters.hasPromotion !== null && String(filters.hasPromotion).trim() !== '') {
      const hpRaw = String(filters.hasPromotion).trim().toLowerCase();
      if (hpRaw === 'true' || hpRaw === '1') {
        conditions.push(
          Prisma.sql`EXISTS (SELECT 1 FROM "pos_sale_items" si WHERE si."saleId" = s."id" AND (si."promotionId" IS NOT NULL OR COALESCE(si."promoDiscount", 0) > 0))`,
        );
      } else if (hpRaw === 'false' || hpRaw === '0') {
        conditions.push(
          Prisma.sql`NOT EXISTS (SELECT 1 FROM "pos_sale_items" si WHERE si."saleId" = s."id" AND (si."promotionId" IS NOT NULL OR COALESCE(si."promoDiscount", 0) > 0))`,
        );
      } else {
        throw new BadRequestException('hasPromotion debe ser true o false.');
      }
    }

    // 478a: Ordenamiento determinista con desempate por fecha e id
    const sortBy = (filters?.sortBy ? String(filters.sortBy).trim().toLowerCase() : 'date') as
      | 'date'
      | 'total'
      | 'items';
    if (!['date', 'total', 'items'].includes(sortBy)) {
      throw new BadRequestException('sortBy inválido. Usá date, total o items.');
    }

    const sortDir = (filters?.sortDir ? String(filters.sortDir).trim().toLowerCase() : 'desc') as
      | 'asc'
      | 'desc';
    if (!['asc', 'desc'].includes(sortDir)) {
      throw new BadRequestException('sortDir inválido. Usá asc o desc.');
    }

    const includeSummaryRaw =
      filters?.includeSummary !== undefined && filters.includeSummary !== null
        ? String(filters.includeSummary).trim().toLowerCase()
        : '';
    const includeSummary = includeSummaryRaw === 'true' || includeSummaryRaw === '1';

    const take =
      filters?.limit && Number.isFinite(filters.limit) && filters.limit > 0
        ? Math.min(Math.floor(filters.limit), 200)
        : 200;
    const pageNum =
      filters?.page && Number.isFinite(filters.page) && filters.page > 0
        ? Math.floor(filters.page)
        : 1;
    const offset = (pageNum - 1) * take;

    const whereSql = Prisma.join(conditions, ' AND ');

    let orderBySql: Prisma.Sql;
    if (sortBy === 'date') {
      orderBySql =
        sortDir === 'asc'
          ? Prisma.sql`s."createdAt" ASC, s."id" ASC`
          : Prisma.sql`s."createdAt" DESC, s."id" DESC`;
    } else if (sortBy === 'total') {
      orderBySql =
        sortDir === 'asc'
          ? Prisma.sql`ROUND(s."total"::numeric, 2) ASC, s."createdAt" DESC, s."id" DESC`
          : Prisma.sql`ROUND(s."total"::numeric, 2) DESC, s."createdAt" DESC, s."id" DESC`;
    } else {
      orderBySql =
        sortDir === 'asc'
          ? Prisma.sql`COALESCE(ic.items_count, 0) ASC, s."createdAt" DESC, s."id" DESC`
          : Prisma.sql`COALESCE(ic.items_count, 0) DESC, s."createdAt" DESC, s."id" DESC`;
    }

    const idsQuery =
      sortBy === 'items'
        ? this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            SELECT s."id"
            FROM "pos_sales" s
            LEFT JOIN LATERAL (
              SELECT COALESCE(SUM(si."quantity"), 0)::numeric AS items_count
              FROM "pos_sale_items" si
              WHERE si."saleId" = s."id"
            ) ic ON TRUE
            WHERE ${whereSql}
            ORDER BY ${orderBySql}
            LIMIT ${take} OFFSET ${offset}
          `)
        : this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
            SELECT s."id"
            FROM "pos_sales" s
            WHERE ${whereSql}
            ORDER BY ${orderBySql}
            LIMIT ${take} OFFSET ${offset}
          `);

    const summaryQuery = includeSummary
      ? this.prisma.$queryRaw<
          Array<{
            total_count: number;
            completed_count: number;
            returned_count: number;
            full_returned_count: number;
            voided_count: number;
            gross_total: Prisma.Decimal | string | number;
            returned_total: Prisma.Decimal | string | number;
            voided_total: Prisma.Decimal | string | number;
          }>
        >(Prisma.sql`
          SELECT
            COUNT(*)::int AS total_count,
            COUNT(*) FILTER (
              WHERE s."status" = 'COMPLETED'::"SaleStatus"
                AND COALESCE(ret.returned_total, 0) = 0
            )::int AS completed_count,
            COUNT(*) FILTER (
              WHERE s."status" NOT IN ('VOIDED'::"SaleStatus", 'CANCELLED'::"SaleStatus")
                AND (
                  s."status" IN ('PARTIALLY_RETURNED'::"SaleStatus", 'RETURNED'::"SaleStatus", 'REFUNDED'::"SaleStatus")
                  OR COALESCE(ret.returned_total, 0) > 0
                )
            )::int AS returned_count,
            COUNT(*) FILTER (
              WHERE s."status" NOT IN ('VOIDED'::"SaleStatus", 'CANCELLED'::"SaleStatus")
                AND (
                  s."status" IN ('RETURNED'::"SaleStatus", 'REFUNDED'::"SaleStatus")
                  OR (COALESCE(ret.returned_total, 0) > 0 AND COALESCE(ret.returned_total, 0) >= ROUND(s."total"::numeric, 2))
                )
            )::int AS full_returned_count,
            COUNT(*) FILTER (
              WHERE s."status" IN ('VOIDED'::"SaleStatus", 'CANCELLED'::"SaleStatus")
            )::int AS voided_count,
            COALESCE(SUM(
              CASE
                WHEN s."status" NOT IN ('VOIDED'::"SaleStatus", 'CANCELLED'::"SaleStatus")
                THEN ROUND(s."total"::numeric, 2)
                ELSE 0
              END
            ), 0)::numeric(14, 2) AS gross_total,
            COALESCE(SUM(
              CASE
                WHEN s."status" NOT IN ('VOIDED'::"SaleStatus", 'CANCELLED'::"SaleStatus")
                THEN LEAST(ROUND(COALESCE(ret.returned_total, 0)::numeric, 2), ROUND(s."total"::numeric, 2))
                ELSE 0
              END
            ), 0)::numeric(14, 2) AS returned_total,
            COALESCE(SUM(
              CASE
                WHEN s."status" IN ('VOIDED'::"SaleStatus", 'CANCELLED'::"SaleStatus")
                THEN ROUND(s."total"::numeric, 2)
                ELSE 0
              END
            ), 0)::numeric(14, 2) AS voided_total
          FROM "pos_sales" s
          LEFT JOIN LATERAL (
            SELECT COALESCE(SUM(ROUND(sr."refundAmount"::numeric, 2)), 0)::numeric AS returned_total
            FROM "pos_sale_returns" sr
            WHERE sr."saleId" = s."id"
          ) ret ON TRUE
          WHERE ${whereSql}
        `)
      : Promise.resolve(null);

    const [idRows, summaryRows] = await Promise.all([idsQuery, summaryQuery]);
    const orderedIds = idRows.map((r) => r.id);

    let formattedSales: any[] = [];
    if (orderedIds.length > 0) {
      const sales = await this.prisma.sale.findMany({
        where: { id: { in: orderedIds }, businessId },
        include: {
          items: {
            include: {
              product: {
                select: {
                  id: true,
                  unit: true,
                },
              },
            },
          },
          cashier: { select: { id: true, name: true } },
          seller: { select: { id: true, name: true, email: true } },
          cashRegister: { select: { id: true, openedAt: true } },
          payments: true,
          tip: true,
          creditAccount: {
            include: {
              installments: { orderBy: { installmentNumber: 'asc' } },
            },
          },
          returns: {
            include: { items: true },
            orderBy: { createdAt: 'desc' },
          },
        },
      });

      const byId = new Map(sales.map((s) => [s.id, s]));
      formattedSales = orderedIds
        .map((id) => byId.get(id))
        .filter((s): s is NonNullable<typeof s> => Boolean(s))
        .map((s) => {
          const formatted = this.formatSale(s, userRole, userPermissions);
          return {
            ...formatted,
            linesCount: s.items ? s.items.length : 0,
          };
        });
    }

    if (!includeSummary) {
      return formattedSales;
    }

    const agg = summaryRows?.[0];
    const totalCount = Number(agg?.total_count ?? 0);
    const completedCount = Number(agg?.completed_count ?? 0);
    const returnedCount = Number(agg?.returned_count ?? 0);
    const fullReturnedCount = Number(agg?.full_returned_count ?? 0);
    const partialReturnedCount = Math.max(0, returnedCount - fullReturnedCount);
    const voidedCount = Number(agg?.voided_count ?? 0);

    const grossDec = new Prisma.Decimal((agg?.gross_total ?? 0).toString()).toDecimalPlaces(2);
    const returnedDec = new Prisma.Decimal((agg?.returned_total ?? 0).toString()).toDecimalPlaces(2);
    const netDec = Prisma.Decimal.max(0, grossDec.minus(returnedDec)).toDecimalPlaces(2);
    const voidedDec = new Prisma.Decimal((agg?.voided_total ?? 0).toString()).toDecimalPlaces(2);

    const totalPages = totalCount > 0 ? Math.ceil(totalCount / take) : 0;

    return {
      items: formattedSales,
      pagination: {
        page: pageNum,
        limit: take,
        total: totalCount,
        totalPages,
        hasMore: pageNum * take < totalCount,
      },
      summary: {
        grossTotal: Number(grossDec),
        returnedTotal: Number(returnedDec),
        netTotal: Number(netDec),
        voidedTotal: Number(voidedDec),
        totalCount,
        completedCount,
        returnedCount,
        partialReturnedCount,
        fullReturnedCount,
        voidedCount,
      },
    };
  }

  async findOne(
    id: string,
    businessId: string,
    userRole?: string,
    userPermissions?: ResolvedUserPermissionsContext,
  ) {
    const sale = await this.prisma.sale.findFirst({
      where: { id, businessId },
      include: {
        items: {
          include: {
            product: {
              select: {
                id: true,
                name: true,
                price: true,
                barcode: true,
                unit: true,
              },
            },
            batchAllocations: {
              select: {
                quantity: true,
                batch: {
                  select: {
                    batchNumber: true,
                    expiryDate: true,
                  },
                },
              },
            },
          },
        },
        cashier: { select: { id: true, name: true } },
        seller: { select: { id: true, name: true, email: true } },
        cashRegister: { select: { id: true, openedAt: true } },
        payments: true,
        tip: true,
        creditAccount: {
          include: {
            installments: { orderBy: { installmentNumber: 'asc' } },
            payments: { orderBy: { createdAt: 'desc' } },
          },
        },
        returns: {
          include: {
            items: true,
          },
          orderBy: { createdAt: 'desc' },
        },
        warranties: {
          orderBy: { number: 'asc' },
        },
      },
    });
    if (!sale) throw new NotFoundException("Venta no encontrada");
    return this.formatSale(sale, userRole, userPermissions);
  }

  private async findOpenShiftForRefund(
    tx: any,
    businessId: string,
    executorUserId: string,
    approvedById?: string | null,
    deviceId?: string | null,
    clientPlatform?: string | null,
  ) {
    const isWeb = isWebClientPlatform(clientPlatform);
    if (isWeb) {
      // 405a: Desde la web, los reembolsos en efectivo salen exclusivamente de una caja WEB (nunca de una caja desktop)
      let openWebShift = await tx.cashRegister.findFirst({
        where: {
          businessId,
          cashierId: executorUserId,
          status: 'OPEN',
          registerSource: 'WEB',
        },
        select: { id: true },
        orderBy: { openedAt: 'desc' },
      });
      if (!openWebShift && approvedById) {
        openWebShift = await tx.cashRegister.findFirst({
          where: {
            businessId,
            cashierId: approvedById,
            status: 'OPEN',
            registerSource: 'WEB',
          },
          select: { id: true },
          orderBy: { openedAt: 'desc' },
        });
      }
      return openWebShift;
    }

    const cleanDeviceId = deviceId?.trim() || null;
    if (cleanDeviceId) {
      const shift = await tx.cashRegister.findFirst({
        where: {
          businessId,
          deviceId: cleanDeviceId,
          status: 'OPEN',
          ...NON_WEB_REGISTER_SOURCE_WHERE,
        },
        select: { id: true },
        orderBy: { openedAt: 'desc' },
      });
      if (shift) return shift;
    }
    // 1. Turno abierto del usuario que ejecuta (excluyendo cajas WEB, incluyendo NULL)
    let openShift = await tx.cashRegister.findFirst({
      where: {
        businessId,
        cashierId: executorUserId,
        status: 'OPEN',
        ...NON_WEB_REGISTER_SOURCE_WHERE,
      },
      select: { id: true },
      orderBy: { openedAt: 'desc' },
    });
    // 2. Si no tiene, el del encargado que aprobó (si existe y tiene uno abierto no-web)
    if (!openShift && approvedById) {
      openShift = await tx.cashRegister.findFirst({
        where: {
          businessId,
          cashierId: approvedById,
          status: 'OPEN',
          ...NON_WEB_REGISTER_SOURCE_WHERE,
        },
        select: { id: true },
        orderBy: { openedAt: 'desc' },
      });
    }
    return openShift;
  }

  /**
   * 319a - Edición o anulación de propina por el encargado mientras el turno de la venta siga abierto
   * y la propina no se haya entregado al mesero. El mesero nunca se cambia aquí.
   */
  async updateSaleTip(
    saleId: string,
    businessId: string,
    userId: string,
    userRole: string,
    dto: {
      amount: number;
      paymentMethod?: string;
      currency?: string;
      bankId?: string | null;
      reference?: string | null;
      reason: string;
    },
  ) {
    if (userRole !== UserRole.ENCARGADO && userRole !== UserRole.SUPERADMIN) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'TIP_EDIT_FORBIDDEN',
        message: 'Solo el encargado puede modificar la propina.',
      });
    }

    const cleanReason = (dto.reason || '').trim();
    if (!cleanReason) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'REASON_REQUIRED',
        message: 'El motivo es obligatorio para modificar la propina.',
      });
    }

    const rawAmount = Number(dto.amount);
    if (!Number.isFinite(rawAmount) || rawAmount < 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_TIP_AMOUNT',
        message: 'El monto de la propina debe ser mayor o igual a cero.',
      });
    }

    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM pos_sales WHERE id = ${saleId} AND "businessId" = ${businessId} FOR UPDATE`;

      const sale = await tx.sale.findFirst({
        where: { id: saleId, businessId },
        include: {
          tip: true,
          cashRegister: { select: { id: true, status: true } },
        },
      });

      if (!sale) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'SALE_NOT_FOUND',
          message: 'Venta no encontrada.',
        });
      }

      if (sale.status === 'VOIDED' || sale.status === 'CANCELLED') {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'SALE_VOIDED',
          message: 'No se puede modificar la propina de una venta anulada.',
        });
      }

      if (!sale.cashRegister || sale.cashRegister.status !== 'OPEN') {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'TIP_SHIFT_CLOSED',
          message: 'El turno de esta venta ya se cerró. La propina no se puede cambiar.',
        });
      }

      const existingTip = sale.tip;
      if (existingTip && (existingTip.paidAt || existingTip.payoutId)) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'TIP_ALREADY_PAID',
          message: 'Esta propina ya se entregó al mesero.',
        });
      }

      if (!existingTip && rawAmount === 0) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'TIP_NOT_FOUND',
          message: 'Esta venta no tiene propina registrada.',
        });
      }

      const now = new Date();
      const beforeSnapshot = existingTip
        ? {
            id: existingTip.id,
            amount: Number(existingTip.amount),
            currency: existingTip.currency,
            amountBase: Number(existingTip.amountBase),
            paymentMethod: existingTip.paymentMethod,
            bankId: existingTip.bankId,
            bankName: existingTip.bankName,
            reference: existingTip.reference,
            status: existingTip.status,
            waiterId: existingTip.waiterId,
            waiterName: existingTip.waiterName,
          }
        : null;

      let updatedTip: any;

      if (rawAmount === 0 && existingTip) {
        updatedTip = await tx.saleTip.update({
          where: { id: existingTip.id },
          data: {
            amount: new Prisma.Decimal(0),
            amountBase: new Prisma.Decimal(0),
            status: 'VOIDED',
            updatedAt: now,
            updatedById: userId,
          },
        });
      } else {
        const nextMethod = (
          dto.paymentMethod ||
          existingTip?.paymentMethod ||
          'EFECTIVO'
        )
          .toUpperCase()
          .trim();
        if (!['EFECTIVO', 'TARJETA', 'TRANSFERENCIA'].includes(nextMethod)) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVALID_TIP_PAYMENT_METHOD',
            message: 'Método de pago de propina inválido (usa EFECTIVO, TARJETA o TRANSFERENCIA).',
          });
        }

        let nextCurrency = (
          dto.currency ||
          (nextMethod !== 'EFECTIVO' ? 'NIO' : existingTip?.currency || 'NIO')
        )
          .toUpperCase()
          .trim();
        if (!['NIO', 'USD'].includes(nextCurrency)) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVALID_TIP_CURRENCY',
            message: 'Moneda de propina inválida (usa NIO o USD).',
          });
        }
        if (nextCurrency === 'USD' && nextMethod !== 'EFECTIVO') {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVALID_TIP_CURRENCY',
            message: 'La propina con tarjeta o transferencia solo se admite en moneda base (NIO).',
          });
        }

        const amountDec = new Prisma.Decimal(rawAmount.toString()).toDecimalPlaces(2);
        let exchangeRateDec: Prisma.Decimal | null = null;
        let amountBaseDec = amountDec;
        if (nextCurrency === 'USD') {
          if (existingTip?.currency === 'USD' && existingTip.exchangeRate) {
            exchangeRateDec = new Prisma.Decimal(existingTip.exchangeRate.toString());
          } else {
            const rateObj = await this.exchangeRateService.getCurrentRate(businessId, tx);
            exchangeRateDec = new Prisma.Decimal(rateObj.rate.toString());
          }
          amountBaseDec = amountDec.mul(exchangeRateDec).toDecimalPlaces(2);
        }

        let bankId = existingTip?.bankId ?? null;
        let bankName = existingTip?.bankName ?? null;
        if (nextMethod === 'EFECTIVO') {
          bankId = null;
          bankName = null;
        } else if (dto.bankId !== undefined) {
          if (dto.bankId) {
            const tipBank = await tx.posBank.findFirst({
              where: { id: dto.bankId, businessId },
              select: { id: true, name: true },
            });
            if (!tipBank) {
              throw new BadRequestException({
                statusCode: 400,
                error: 'Bad Request',
                code: 'INVALID_TIP_BANK',
                message: 'El banco seleccionado no existe o no pertenece a este negocio.',
              });
            }
            bankId = tipBank.id;
            bankName = tipBank.name;
          } else {
            bankId = null;
            bankName = null;
          }
        }

        const reference =
          dto.reference !== undefined
            ? dto.reference
              ? dto.reference.toString().substring(0, 100).trim()
              : null
            : existingTip?.reference ?? null;

        if (existingTip) {
          updatedTip = await tx.saleTip.update({
            where: { id: existingTip.id },
            data: {
              amount: amountDec,
              currency: nextCurrency,
              exchangeRate: exchangeRateDec,
              amountBase: amountBaseDec,
              paymentMethod: nextMethod,
              bankId,
              bankName,
              reference,
              status: 'ACTIVE',
              updatedAt: now,
              updatedById: userId,
            },
          });
        } else {
          updatedTip = await tx.saleTip.create({
            data: {
              businessId,
              saleId: sale.id,
              cashRegisterId: sale.cashRegisterId,
              waiterId: sale.waiterId || null,
              waiterName: sale.waiterName || null,
              amount: amountDec,
              currency: nextCurrency,
              exchangeRate: exchangeRateDec,
              amountBase: amountBaseDec,
              paymentMethod: nextMethod,
              bankId,
              bankName,
              reference,
              status: 'ACTIVE',
              createdById: userId,
              updatedAt: now,
              updatedById: userId,
            },
          });
        }
      }

      const afterSnapshot = {
        id: updatedTip.id,
        amount: Number(updatedTip.amount),
        currency: updatedTip.currency,
        amountBase: Number(updatedTip.amountBase),
        paymentMethod: updatedTip.paymentMethod,
        bankId: updatedTip.bankId,
        bankName: updatedTip.bankName,
        reference: updatedTip.reference,
        status: updatedTip.status,
        waiterId: updatedTip.waiterId,
        waiterName: updatedTip.waiterName,
      };

      await this.auditService.record(
        {
          businessId,
          userId,
          userRole,
          action: 'TIP_UPDATED',
          entityType: 'SaleTip',
          entityId: updatedTip.id,
          before: beforeSnapshot,
          after: afterSnapshot,
          reason: cleanReason,
        },
        tx,
      );

      return {
        saleId: sale.id,
        invoiceNumber: sale.invoiceNumber,
        tip: {
          ...updatedTip,
          amount: Number(updatedTip.amount),
          amountBase: Number(updatedTip.amountBase),
          exchangeRate: updatedTip.exchangeRate != null ? Number(updatedTip.exchangeRate) : null,
        },
      };
    });
  }

  async voidSale(
    id: string,
    businessId: string,
    userId: string,
    userRole: string,
    dto: { reason: string; approvalToken?: string },
    deviceId?: string,
    userPermissions?: ResolvedUserPermissionsContext,
    clientPlatform?: string,
  ) {
    if (!dto.reason || !dto.reason.trim()) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'VOID_REASON_REQUIRED',
        message: { code: 'VOID_REASON_REQUIRED', message: 'El motivo de anulación es obligatorio' },
      });
    }

    const policies = await this.policiesService.get(businessId);
    const requireOpenShift = policies.requireOpenShiftToSell !== false;
    if (policies.voidsCompletedEnabled === false) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'VOIDS_DISABLED',
        message: { code: 'VOIDS_DISABLED', message: 'La anulación de ventas está deshabilitada en este negocio.' },
      });
    }

    let voidPushInfo: {
      invoiceNumber: string;
      total: number;
      saleId: string;
      approvedById: string | null;
      actorName: string;
      reason: string;
    } | null = null;

    const result = await this.prisma.$transaction(async (tx) => {
      // 1. Lock sale row
      await tx.$queryRaw`SELECT id FROM pos_sales WHERE id = ${id} FOR UPDATE`;

      let approvedById: string | null = null;
      const voidOverride = userPermissions?.enabled
        ? userPermissions.overrides.flags.voidOrReturn
        : undefined;
      if (voidOverride === false) {
        if (!dto.approvalToken) {
          throw new ForbiddenException({
            statusCode: 403,
            code: 'MODULE_PERMISSION_DENIED',
            message: 'No tenés permiso para hacer esto.',
          });
        }
        approvedById = await this.approvalsService.consumeToken(
          businessId,
          PosAction.ANULAR_VENTA_COBRADA,
          dto.approvalToken,
          tx,
        );
      } else if (voidOverride === true) {
        approvedById = dto.approvalToken
          ? await this.approvalsService.consumeToken(
              businessId,
              PosAction.ANULAR_VENTA_COBRADA,
              dto.approvalToken,
              tx,
            )
          : userId;
      } else if (policies.voidsRequireApproval) {
        if (userRole === UserRole.CAJERO) {
          approvedById = await this.approvalsService.consumeToken(
            businessId,
            PosAction.ANULAR_VENTA_COBRADA,
            dto.approvalToken,
            tx,
          );
        } else {
          approvedById = dto.approvalToken
            ? await this.approvalsService.consumeToken(
              businessId,
              PosAction.ANULAR_VENTA_COBRADA,
              dto.approvalToken,
              tx,
            )
            : userId;
        }
      } else {
        approvedById = userId;
      }

      const sale = await tx.sale.findFirst({
        where: { id, businessId },
        include: {
          items: {
            include: {
              product: {
                select: {
                  id: true,
                  name: true,
                  price: true,
                  barcode: true,
                  trackStock: true,
                  isRecipe: true,
                  tracksBatches: true,
                  recipeComponents: {
                    include: {
                      componentProduct: {
                        select: {
                          id: true,
                          name: true,
                          stock: true,
                          trackStock: true,
                          tracksBatches: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          payments: true,
          returns: true,
          creditAccount: true,
          tip: true,
        },
      });

      if (!sale) throw new NotFoundException('Venta no encontrada');

      // Bloqueo si la venta pertenece a un corte congelado o liquidado
      const statementItem = await tx.creditStatementItem.findFirst({
        where: { saleId: id },
        include: { statement: true },
      });
      if (
        statementItem &&
        ['OPEN', 'PARTIALLY_SETTLED', 'SETTLED'].includes(statementItem.statement.status)
      ) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'STATEMENT_CLOSED',
          message: {
            code: 'STATEMENT_CLOSED',
            message: `La venta pertenece al corte "${statementItem.statement.statementNumber || statementItem.statement.id}" (${statementItem.statement.status}) y no puede anularse sin reabrir el corte`,
          },
        });
      }

      if (sale.status === 'VOIDED' || sale.status === 'CANCELLED') {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'SALE_ALREADY_VOIDED',
          message: { code: 'SALE_ALREADY_VOIDED', message: 'La venta ya ha sido anulada previamente.' },
        });
      }

      if (sale.returns && sale.returns.length > 0) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'SALE_HAS_RETURNS',
          message: { code: 'SALE_HAS_RETURNS', message: 'La venta tiene devoluciones previas; debe devolverse el resto en lugar de anular.' },
        });
      }

      if (sale.status !== 'COMPLETED') {
        throw new BadRequestException('Solo se pueden anular ventas completadas');
      }

      const business = await tx.business.findUnique({
        where: { id: businessId },
        select: { id: true, tracksBatches: true },
      });

      // 2. Stock replenishment (en unidad base según conversionFactor)
      for (const item of sale.items) {
        const factor = item.conversionFactor != null ? Number(item.conversionFactor) : 1;
        const baseQty = round3(Number(item.quantity) * factor);
        if (item.productId && item.product?.isRecipe && item.product.recipeComponents && item.product.recipeComponents.length > 0) {
          for (const comp of item.product.recipeComponents) {
            const compProd = comp.componentProduct;
            if (compProd?.trackStock) {
              const returnQty = round3(baseQty * Number(comp.quantity));
              const currentComp = await tx.product.findUnique({ where: { id: compProd.id } });
              const stockBefore = currentComp ? Number(currentComp.stock) : 0;
              const stockAfter = round3(stockBefore + returnQty);
              const isCompTracked = this.batchesService.isTracked(business, compProd);

              if (isCompTracked) {
                const returnedBatches = await this.batchesService.returnToBatches(
                  tx,
                  item.id,
                  returnQty,
                  {
                    businessId,
                    productId: compProd.id,
                    cost: currentComp?.cost != null ? Number(currentComp.cost) : null,
                  },
                );
                const postComp = await tx.product.findUnique({
                  where: { id: compProd.id },
                  select: { stock: true },
                });
                const realStockAfter = postComp ? round3(Number(postComp.stock)) : stockAfter;
                for (const r of returnedBatches) {
                  await tx.stockMovement.create({
                    data: {
                      businessId,
                      productId: compProd.id,
                      userId,
                      type: 'DEVOLUCION',
                      quantity: r.quantity,
                      stockBefore,
                      stockAfter: realStockAfter,
                      concept: `Reposición receta: ${item.productName || item.product.name} (Lote: ${r.batchNumber}, lote ${r.batchStockBefore} → ${r.batchStockAfter})`,
                      reference: sale.id,
                      batchId: r.batchId,
                    },
                  });
                }
              } else {
                await tx.product.update({
                  where: { id: compProd.id },
                  data: { stock: { increment: returnQty } },
                });

                await tx.stockMovement.create({
                  data: {
                    businessId,
                    productId: compProd.id,
                    userId,
                    type: 'DEVOLUCION',
                    quantity: returnQty,
                    stockBefore,
                    stockAfter,
                    concept: `Reposición receta: ${item.productName || item.product.name}`,
                    reference: sale.id,
                  },
                });
              }
            }
          }
        } else if (item.productId && item.product?.trackStock) {
          const currentProd = await tx.product.findUnique({ where: { id: item.productId } });
          const stockBefore = currentProd ? round3(Number(currentProd.stock)) : 0;
          const stockAfter = round3(stockBefore + baseQty);
          const baseConcept = item.presentationName
            ? `Anulación venta ${sale.invoiceNumber} (${item.quantity} × ${item.presentationName})`
            : `Anulación venta ${sale.invoiceNumber}`;
          const isTracked = this.batchesService.isTracked(business, item.product);

          if (isTracked) {
            const returnedBatches = await this.batchesService.returnToBatches(
              tx,
              item.id,
              baseQty,
              {
                businessId,
                productId: item.productId,
                cost: currentProd?.cost != null ? Number(currentProd.cost) : null,
              },
            );
            const postProd = await tx.product.findUnique({
              where: { id: item.productId },
              select: { stock: true },
            });
            const realStockAfter = postProd ? round3(Number(postProd.stock)) : stockAfter;
            for (const r of returnedBatches) {
              await tx.stockMovement.create({
                data: {
                  businessId,
                  productId: item.productId,
                  userId,
                  type: 'DEVOLUCION',
                  quantity: r.quantity,
                  stockBefore,
                  stockAfter: realStockAfter,
                  concept: `${baseConcept} (Lote: ${r.batchNumber}, lote ${r.batchStockBefore} → ${r.batchStockAfter})`,
                  reference: sale.id,
                  batchId: r.batchId,
                },
              });
            }
          } else {
            await tx.product.update({
              where: { id: item.productId },
              data: { stock: { increment: baseQty } },
            });

            await tx.stockMovement.create({
              data: {
                businessId,
                productId: item.productId,
                userId,
                type: 'DEVOLUCION',
                quantity: baseQty,
                stockBefore,
                stockAfter,
                concept: baseConcept,
                reference: sale.id,
              },
            });
          }
        }
      }

      // 3. Cash / Payments reversal
      let netCashPaidDec = new Prisma.Decimal(0);
      if (sale.payments && sale.payments.length > 0) {
        for (const p of sale.payments) {
          if (p.method === PosPaymentMethod.EFECTIVO) {
            const tendered = new Prisma.Decimal(p.amountTendered != null ? p.amountTendered.toString() : p.amount.toString());
            const change = new Prisma.Decimal(p.change != null ? p.change.toString() : 0);
            const isUsd = (p.currency || '').toUpperCase() === 'USD';
            if (isUsd) {
              const rate = new Prisma.Decimal(p.exchangeRate != null ? p.exchangeRate.toString() : 1);
              const baseTendered = p.amountBase != null
                ? new Prisma.Decimal(p.amountBase.toString())
                : tendered.times(rate).toDecimalPlaces(2);
              netCashPaidDec = netCashPaidDec.plus(baseTendered.minus(change));
            } else {
              netCashPaidDec = netCashPaidDec.plus(tendered.minus(change));
            }
          }
        }
      } else if (sale.paymentMethod === PosPaymentMethod.EFECTIVO) {
        netCashPaidDec = new Prisma.Decimal(sale.total != null ? sale.total.toString() : 0);
      }

      // 3.5 Anulación de propina (263a / 319a): siempre VOIDED; si ya se entregó al mesero
      // NO se genera salida automática de efectivo (queda registrada en reporte para resolución del encargado).
      let tipUsdCashToRefundDec = new Prisma.Decimal(0);
      let tipUsdRateDec = new Prisma.Decimal(1);
      let tipUsdAmountBaseDec = new Prisma.Decimal(0);
      if ((sale as any).tip && (sale as any).tip.status === 'ACTIVE') {
        const saleTip = (sale as any).tip;
        const alreadyPaidOut = Boolean(saleTip.paidAt || saleTip.payoutId);
        await tx.saleTip.update({
          where: { id: saleTip.id },
          data: {
            status: 'VOIDED',
            updatedAt: new Date(),
            updatedById: userId,
          },
        });
        if (!alreadyPaidOut && saleTip.paymentMethod === 'EFECTIVO') {
          const tipAmtDec = new Prisma.Decimal(saleTip.amount.toString()).toDecimalPlaces(2);
          if ((saleTip.currency || 'NIO').toUpperCase() === 'USD') {
            tipUsdCashToRefundDec = tipAmtDec;
            tipUsdRateDec = new Prisma.Decimal(saleTip.exchangeRate != null ? saleTip.exchangeRate.toString() : 1);
            tipUsdAmountBaseDec = new Prisma.Decimal(saleTip.amountBase != null ? saleTip.amountBase.toString() : 0);
          } else {
            netCashPaidDec = netCashPaidDec.plus(tipAmtDec);
          }
        }
      }

      let cashRefundMovement: any = null;
      if (netCashPaidDec.greaterThan(0) || tipUsdCashToRefundDec.greaterThan(0)) {
        const openShift = await this.findOpenShiftForRefund(tx, businessId, userId, approvedById, deviceId, clientPlatform);
        if (!openShift) {
          if (requireOpenShift) {
            throw new UnprocessableEntityException({
              statusCode: 422,
              error: 'Unprocessable Entity',
              code: 'NO_OPEN_SHIFT',
              message: {
                code: 'NO_OPEN_SHIFT',
                message: 'No hay turno abierto del cajero ni del aprobador para registrar la salida de efectivo de la anulación.',
              },
            });
          }
        } else {
          if (netCashPaidDec.greaterThan(0)) {
            cashRefundMovement = await tx.cashMovement.create({
              data: {
                businessId,
                cashRegisterId: openShift.id,
                userId,
                type: 'SALIDA',
                amount: netCashPaidDec,
                concept: `Anulación venta ${sale.invoiceNumber}`,
                currency: 'NIO',
                exchangeRate: new Prisma.Decimal(1),
                amountBase: netCashPaidDec,
              },
            });
          }
          if (tipUsdCashToRefundDec.greaterThan(0)) {
            const usdMovement = await tx.cashMovement.create({
              data: {
                businessId,
                cashRegisterId: openShift.id,
                userId,
                type: 'SALIDA',
                amount: tipUsdCashToRefundDec,
                concept: `Anulación propina venta ${sale.invoiceNumber}`,
                currency: 'USD',
                exchangeRate: tipUsdRateDec,
                amountBase: tipUsdAmountBaseDec,
              },
            });
            if (!cashRefundMovement) {
              cashRefundMovement = usdMovement;
            }
          }
        }
      }

      // 4. Credit account reversal
      let creditRefundMovement: any = null;
      if (sale.creditAccount) {
        const creditPayments = await tx.creditPayment.findMany({
          where: { creditAccountId: sale.creditAccount.id },
        });
        const totalAbonosPaidDec = creditPayments.reduce(
          (sum: Prisma.Decimal, cp: any) => sum.plus(new Prisma.Decimal(cp.amount != null ? cp.amount.toString() : 0)),
          new Prisma.Decimal(0),
        );

        // Si el cliente ya hizo abonos, se le deben reembolsar en efectivo en el turno abierto actual
        if (totalAbonosPaidDec.greaterThan(0)) {
          const openShift = await this.findOpenShiftForRefund(tx, businessId, userId, approvedById, deviceId, clientPlatform);
          if (!openShift) {
            if (requireOpenShift) {
              throw new UnprocessableEntityException({
                statusCode: 422,
                error: 'Unprocessable Entity',
                code: 'NO_OPEN_SHIFT',
                message: {
                  code: 'NO_OPEN_SHIFT',
                  message: 'No hay turno abierto del cajero ni del aprobador para registrar el reembolso en efectivo de los abonos ya pagados del crédito.',
                },
              });
            }
          } else {
            creditRefundMovement = await tx.cashMovement.create({
              data: {
                businessId,
                cashRegisterId: openShift.id,
                userId,
                type: 'SALIDA',
                amount: totalAbonosPaidDec,
                concept: `Reembolso abonos cliente por anulación crédito venta ${sale.invoiceNumber}`,
                currency: 'NIO',
                exchangeRate: new Prisma.Decimal(1),
                amountBase: totalAbonosPaidDec,
              },
            });
          }
        }

        await tx.creditAccount.update({
          where: { id: sale.creditAccount.id },
          data: {
            balance: 0,
            status: CreditAccountStatus.CANCELLED,
          },
        });

        await tx.creditInstallment.updateMany({
          where: { creditAccountId: sale.creditAccount.id },
          data: {
            status: CreditInstallmentStatus.CANCELLED,
          },
        });
      }

      // 5. Update Sale status
      const updatedSale = await tx.sale.update({
        where: { id: sale.id },
        data: {
          status: 'CANCELLED',
          voidedAt: new Date(),
          voidedById: userId,
          voidReason: dto.reason.trim(),
          voidApprovedById: approvedById,
          notes: dto.reason.trim() ? `${sale.notes ? sale.notes + '. ' : ''}[ANULADA: ${dto.reason.trim()}]` : sale.notes,
        },
        include: {
          items: {
            include: {
              product: {
                select: {
                  id: true,
                  name: true,
                  price: true,
                  barcode: true,
                  unit: true,
                },
              },
            },
          },
          payments: true,
          tip: true,
          returns: { include: { items: true } },
          cashier: { select: { id: true, name: true } },
          cashRegister: { select: { id: true, openedAt: true } },
        },
      });

      // 5.5 358a: Anular garantías activas asociadas al comprobante anulado
      await this.warrantiesService.voidWarrantiesForSale(
        tx,
        businessId,
        sale.id,
        `Anulación de comprobante ${sale.invoiceNumber}: ${dto.reason.trim()}`,
      );

      // 6. Audit Log
      await this.auditService.record(
        {
          businessId,
          userId,
          userRole,
          action: 'SALE_VOIDED',
          entityType: 'Sale',
          entityId: sale.id,
          before: { status: sale.status },
          after: { status: 'CANCELLED', reason: dto.reason.trim() },
          reason: dto.reason.trim(),
          approvedById: approvedById || undefined,
        },
        tx as any,
      );

      this.logger.log(`[voidSale] Venta anulada: ${sale.invoiceNumber} businessId=${businessId}`);
      const formatted = this.formatSale(updatedSale, userRole);
      if (cashRefundMovement) {
        (formatted as any).cashRefundMovement = {
          id: cashRefundMovement.id,
          cashRegisterId: cashRefundMovement.cashRegisterId,
          type: cashRefundMovement.type,
          amount: Number(cashRefundMovement.amount),
          currency: cashRefundMovement.currency,
          amountBase: Number(cashRefundMovement.amountBase),
          concept: cashRefundMovement.concept,
        };
      } else if (creditRefundMovement) {
        (formatted as any).cashRefundMovement = {
          id: creditRefundMovement.id,
          cashRegisterId: creditRefundMovement.cashRegisterId,
          type: creditRefundMovement.type,
          amount: Number(creditRefundMovement.amount),
          currency: creditRefundMovement.currency,
          amountBase: Number(creditRefundMovement.amountBase),
          concept: creditRefundMovement.concept,
        };
      }
      let voidActorName = 'Un usuario';
      if (userId && userId !== 'system') {
        const actorUser = await tx.user.findUnique({
          where: { id: userId },
          select: { name: true },
        });
        if (actorUser?.name?.trim()) {
          voidActorName = actorUser.name.trim();
        }
      }
      voidPushInfo = {
        invoiceNumber: sale.invoiceNumber,
        total: Number(sale.total || 0),
        saleId: sale.id,
        approvedById,
        actorName: voidActorName,
        reason: (dto.reason || '').trim(),
      };
      return formatted;
    });

    // 300b (#4 VENTA_ANULADA) + 424a (Etapa 1 #1-#2 + Etapa 2 #1): después del commit,
    // nunca avisar ni a quien la hizo ni a quien la autorizó con su PIN.
    if (voidPushInfo) {
      try {
        const info: {
          invoiceNumber: string;
          total: number;
          saleId: string;
          approvedById: string | null;
          actorName: string;
          reason: string;
        } = voidPushInfo;
        const excludeUserIds = Array.from(
          new Set(
            [userId, info.approvedById].filter(
              (uid): uid is string => Boolean(uid && uid !== 'system'),
            ),
          ),
        );
        const amtFormatted = info.total.toLocaleString('en-US', {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        });
        const cleanReason = info.reason.replace(/\.+$/, '').slice(0, 80);
        const body = cleanReason
          ? `${info.invoiceNumber} por C$ ${amtFormatted}. Motivo: ${cleanReason}.`
          : `${info.invoiceNumber} por C$ ${amtFormatted}.`;
        void Promise.resolve(
          this.pushService.sendFireAndForget({
            businessId,
            roles: [UserRole.ENCARGADO, UserRole.SUPERADMIN],
            excludeUserIds: excludeUserIds.length > 0 ? excludeUserIds : undefined,
            category: PushCategory.VENTA_ANULADA,
            title: `${info.actorName} anuló un comprobante`,
            body,
            data: {
              category: PushCategory.VENTA_ANULADA,
              screen: 'sales_detail',
              id: info.saleId,
            },
            dedupeKey: `venta_anulada:${info.saleId}`,
          }),
        ).catch(() => {});
      } catch {}
    }

    return result;
  }

  async cancel(id: string, businessId: string, dto: CancelSaleDto) {
    return this.voidSale(id, businessId, 'system', UserRole.ENCARGADO, {
      reason: dto.reason || 'Cancelación de venta',
      approvalToken: dto.approvalToken,
    });
  }

  async createReturn(
    id: string,
    businessId: string,
    userId: string,
    userRole: string,
    dto: CreateReturnDto,
    deviceId?: string,
    userPermissions?: ResolvedUserPermissionsContext,
    clientPlatform?: string,
  ) {
    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'RETURN_ITEMS_REQUIRED',
        message: { code: 'RETURN_ITEMS_REQUIRED', message: 'Debe especificar al menos un ítem a devolver.' },
      });
    }

    const policies = await this.policiesService.get(businessId);
    const requireOpenShift = policies.requireOpenShiftToSell !== false;
    if (policies.returnsEnabled === false) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'RETURNS_DISABLED',
        message: { code: 'RETURNS_DISABLED', message: 'Las devoluciones están deshabilitadas en este negocio.' },
      });
    }

    let returnPushInfo: {
      invoiceNumber: string;
      refundAmount: number;
      returnId: string;
      saleId: string;
      approvedById: string | null;
      actorName: string;
      reason: string;
    } | null = null;

    const result = await this.prisma.$transaction(async (tx) => {
      // 1. Lock sale row and items
      await tx.$queryRaw`SELECT id FROM pos_sales WHERE id = ${id} FOR UPDATE`;
      await tx.$queryRaw`SELECT id, "returnedQty" FROM pos_sale_items WHERE "saleId" = ${id} FOR UPDATE`;

      const sale = await tx.sale.findFirst({
        where: { id, businessId },
        include: {
          items: {
            include: {
              product: {
                select: {
                  id: true,
                  name: true,
                  price: true,
                  barcode: true,
                  trackStock: true,
                  isRecipe: true,
                  tracksBatches: true,
                  recipeComponents: {
                    include: {
                      componentProduct: {
                        select: {
                          id: true,
                          name: true,
                          stock: true,
                          trackStock: true,
                          tracksBatches: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          },
          payments: true,
          tip: true,
          returns: { include: { items: true } },
          creditAccount: true,
        },
      });

      if (!sale) throw new NotFoundException('Venta no encontrada');

      // Bloqueo si la venta pertenece a un corte congelado o liquidado
      const statementItem = await tx.creditStatementItem.findFirst({
        where: { saleId: id },
        include: { statement: true },
      });
      if (
        statementItem &&
        ['OPEN', 'PARTIALLY_SETTLED', 'SETTLED'].includes(statementItem.statement.status)
      ) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'STATEMENT_CLOSED',
          message: {
            code: 'STATEMENT_CLOSED',
            message: `La venta pertenece al corte "${statementItem.statement.statementNumber || statementItem.statement.id}" (${statementItem.statement.status}) y no puede devolverse sin reabrir el corte`,
          },
        });
      }

      if (sale.status === 'VOIDED' || sale.status === 'CANCELLED') {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'SALE_ALREADY_VOIDED',
          message: { code: 'SALE_ALREADY_VOIDED', message: 'No se puede devolver una venta anulada.' },
        });
      }

      if (sale.status === 'RETURNED' || sale.status === 'REFUNDED') {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'RETURN_QTY_EXCEEDED',
          message: { code: 'RETURN_QTY_EXCEEDED', message: 'La venta ya fue devuelta en su totalidad.' },
        });
      }

      // Check return window
      const saleAgeDays = (Date.now() - sale.createdAt.getTime()) / (1000 * 60 * 60 * 24);
      const isExpiredWindow = policies.returnsMaxDays > 0 && saleAgeDays > policies.returnsMaxDays;
      if (isExpiredWindow && !dto.approvalToken) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'RETURN_WINDOW_EXPIRED',
          message: {
            code: 'RETURN_WINDOW_EXPIRED',
            message: `El plazo máximo para devoluciones (${policies.returnsMaxDays} días) ha expirado. Requiere aprobación de encargado.`,
          },
        });
      }

      // Approval validation
      let approvedById: string | null = null;
      const returnOverride = userPermissions?.enabled
        ? userPermissions.overrides.flags.voidOrReturn
        : undefined;
      if (returnOverride === false) {
        if (!dto.approvalToken) {
          throw new ForbiddenException({
            statusCode: 403,
            code: 'MODULE_PERMISSION_DENIED',
            message: 'No tenés permiso para hacer esto.',
          });
        }
        approvedById = await this.approvalsService.consumeToken(
          businessId,
          PosAction.DEVOLUCION,
          dto.approvalToken,
          tx,
        );
      } else if (returnOverride === true && !isExpiredWindow) {
        approvedById = dto.approvalToken
          ? await this.approvalsService.consumeToken(
              businessId,
              PosAction.DEVOLUCION,
              dto.approvalToken,
              tx,
            )
          : userId;
      } else if (policies.returnsRequireApproval || isExpiredWindow) {
        if (userRole === UserRole.CAJERO || isExpiredWindow) {
          approvedById = await this.approvalsService.consumeToken(
            businessId,
            PosAction.DEVOLUCION,
            dto.approvalToken,
            tx,
          );
        } else {
          approvedById = dto.approvalToken
            ? await this.approvalsService.consumeToken(
              businessId,
              PosAction.DEVOLUCION,
              dto.approvalToken,
              tx,
            )
            : userId;
        }
      } else {
        approvedById = userId;
      }

      const saleItemsMap = new Map<string, any>(sale.items.map((i: any) => [i.id, i]));
      const returnLinesData: any[] = [];
      let totalReturnRefundDec = new Prisma.Decimal(0);
      let totalReturnTaxDec = new Prisma.Decimal(0);

      const previousRefundsTotalDec = (sale.returns || []).reduce(
        (sum: Prisma.Decimal, r: any) => sum.plus(new Prisma.Decimal(r.refundAmount != null ? r.refundAmount.toString() : 0)),
        new Prisma.Decimal(0),
      );
      const remainingSaleRefundableDec = new Prisma.Decimal(sale.total.toString()).minus(previousRefundsTotalDec);

      for (const itemInput of dto.items) {
        const saleItem = saleItemsMap.get(itemInput.saleItemId);
        if (!saleItem) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'ITEM_NOT_FOUND',
            message: { code: 'ITEM_NOT_FOUND', message: `Ítem de venta no encontrado: ${itemInput.saleItemId}` },
          });
        }

        const currentlyReturned = saleItem.returnedQty || 0;
        const availableQty = saleItem.quantity - currentlyReturned;
        if (itemInput.qty > availableQty || itemInput.qty <= 0) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: 'RETURN_QTY_EXCEEDED',
            message: {
              code: 'RETURN_QTY_EXCEEDED',
              message: `Cantidad a devolver (${itemInput.qty}) excede lo disponible (${availableQty}) para ${saleItem.productName}.`,
            },
          });
        }
        if (saleItem.presentationId && !Number.isInteger(Number(itemInput.qty))) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'QUANTITY_MUST_BE_INTEGER',
            message: `La cantidad a devolver de la presentación "${saleItem.presentationName || saleItem.productName}" debe ser un número entero.`,
          });
        }

        // Calculation of line refund with proration over net charged subtotal (including promos/discounts) and tax snapshot
        const returningQtyDec = new Prisma.Decimal(itemInput.qty.toString());
        const qtyRatio = returningQtyDec.dividedBy(new Prisma.Decimal(saleItem.quantity.toString()));
        const lineChargedSubtotalDec = new Prisma.Decimal(saleItem.subtotal.toString()).times(qtyRatio);

        let lineTaxDec = new Prisma.Decimal(0);
        let lineRefundDec = new Prisma.Decimal(0);
        let proratedDiscountDec = new Prisma.Decimal(0);

        if (sale.taxModel === 'PER_LINE') {
          // 206a / 294d: Devolución parcial en nuevo modelo por línea prorrateando sobre lo cobrado en el renglón
          proratedDiscountDec = new Prisma.Decimal(saleItem.manualDiscountShare || 0).times(qtyRatio).toDecimalPlaces(2);
          const netBaseDec = lineChargedSubtotalDec.minus(proratedDiscountDec);

          if (saleItem.taxable && (saleItem.taxAmount || 0) > 0) {
            lineTaxDec = new Prisma.Decimal(saleItem.taxAmount.toString()).times(qtyRatio).toDecimalPlaces(2);
          } else {
            lineTaxDec = new Prisma.Decimal(0);
          }
          lineRefundDec = sale.taxIncluded
            ? netBaseDec.toDecimalPlaces(2)
            : netBaseDec.plus(lineTaxDec).toDecimalPlaces(2);
        } else {
          // Ventas LEGACY prorratean sobre el neto cobrado del renglón
          const saleSubtotalDec = new Prisma.Decimal(sale.subtotal.toString());
          const saleDiscountDec = new Prisma.Decimal(sale.discountAmount.toString());
          if (saleSubtotalDec.greaterThan(0) && saleDiscountDec.greaterThan(0)) {
            proratedDiscountDec = lineChargedSubtotalDec.dividedBy(saleSubtotalDec).times(saleDiscountDec).toDecimalPlaces(2);
          }
          const netBaseDec = lineChargedSubtotalDec.minus(proratedDiscountDec);

          if (sale.taxEnabled && sale.taxRate > 0) {
            const rateDec = new Prisma.Decimal(sale.taxRate.toString()).dividedBy(100);
            if (sale.taxIncluded) {
              lineTaxDec = netBaseDec.minus(netBaseDec.dividedBy(new Prisma.Decimal(1).plus(rateDec))).toDecimalPlaces(2);
              lineRefundDec = netBaseDec.toDecimalPlaces(2);
            } else {
              lineTaxDec = netBaseDec.times(rateDec).toDecimalPlaces(2);
              lineRefundDec = netBaseDec.plus(lineTaxDec).toDecimalPlaces(2);
            }
          } else {
            lineRefundDec = netBaseDec.toDecimalPlaces(2);
          }
        }

        totalReturnRefundDec = totalReturnRefundDec.plus(lineRefundDec);
        totalReturnTaxDec = totalReturnTaxDec.plus(lineTaxDec);

        returnLinesData.push({
          saleItem,
          qty: itemInput.qty,
          restock: itemInput.restock !== false,
          warrantyIds: itemInput.warrantyIds,
          serialNumbers: itemInput.serialNumbers,
          discountProrated: Number(proratedDiscountDec),
          taxRate: sale.taxModel === 'PER_LINE' ? (saleItem.taxable ? saleItem.taxRate : 0) : sale.taxRate,
          taxIncluded: sale.taxModel === 'PER_LINE' ? false : sale.taxIncluded,
          taxAmount: Number(lineTaxDec),
          refundAmount: Number(lineRefundDec),
        });
      }

      // Check if after this return, all items are 100% returned
      let allItemsFullyReturned = true;
      for (const item of sale.items) {
        const thisReturnItem = dto.items.find((i: any) => i.saleItemId === item.id);
        const addedQty = thisReturnItem ? thisReturnItem.qty : 0;
        const totalAfter = (item.returnedQty || 0) + addedQty;
        if (totalAfter < item.quantity) {
          allItemsFullyReturned = false;
          break;
        }
      }

      // Absorption of rounding cents on the final return of the sale
      if (allItemsFullyReturned) {
        if (!totalReturnRefundDec.equals(remainingSaleRefundableDec)) {
          totalReturnRefundDec = remainingSaleRefundableDec;
          if (returnLinesData.length > 0) {
            const othersSum = returnLinesData.slice(0, -1).reduce((s, l) => s.plus(new Prisma.Decimal(l.refundAmount)), new Prisma.Decimal(0));
            returnLinesData[returnLinesData.length - 1].refundAmount = Number(remainingSaleRefundableDec.minus(othersSum));
          }
        }
      } else {
        if (totalReturnRefundDec.greaterThan(remainingSaleRefundableDec)) {
          totalReturnRefundDec = remainingSaleRefundableDec;
        }
      }

      // Refund method compatibility check
      const refundMethod = (dto.refundMethod || '').toUpperCase() as PosPaymentMethod;
      let totalPaidInMethodDec = new Prisma.Decimal(0);

      if (refundMethod === PosPaymentMethod.EFECTIVO) {
        for (const p of sale.payments) {
          if (p.method === PosPaymentMethod.EFECTIVO) {
            const isUsd = (p.currency || '').toUpperCase() === 'USD';
            const tendered = new Prisma.Decimal(p.amountTendered != null ? p.amountTendered.toString() : p.amount.toString());
            const change = new Prisma.Decimal(p.change != null ? p.change.toString() : 0);
            if (isUsd) {
              const rate = new Prisma.Decimal(p.exchangeRate != null ? p.exchangeRate.toString() : 1);
              totalPaidInMethodDec = totalPaidInMethodDec.plus(tendered.times(rate).toDecimalPlaces(2).minus(change));
            } else {
              totalPaidInMethodDec = totalPaidInMethodDec.plus(tendered.minus(change));
            }
          }
        }
      } else if (refundMethod === PosPaymentMethod.CREDITO) {
        if (sale.creditAccount) {
          totalPaidInMethodDec = new Prisma.Decimal(sale.creditAccount.originalAmount.toString());
        }
      } else {
        for (const p of sale.payments) {
          if (p.method === refundMethod) {
            totalPaidInMethodDec = totalPaidInMethodDec.plus(new Prisma.Decimal(p.amountBase != null ? p.amountBase.toString() : p.amount.toString()));
          }
        }
      }

      const previouslyRefundedMethodDec = (sale.returns || [])
        .filter((r: any) => r.refundMethod === refundMethod)
        .reduce((s: Prisma.Decimal, r: any) => s.plus(new Prisma.Decimal(r.refundAmount.toString())), new Prisma.Decimal(0));

      const availableForMethodDec = totalPaidInMethodDec.minus(previouslyRefundedMethodDec);
      if (totalReturnRefundDec.greaterThan(availableForMethodDec)) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'REFUND_METHOD_NOT_ALLOWED',
          message: {
            code: 'REFUND_METHOD_NOT_ALLOWED',
            message: `El monto a reembolsar (${totalReturnRefundDec.toFixed(2)}) supera el saldo disponible pagado con ${refundMethod} (${availableForMethodDec.toFixed(2)}).`,
          },
        });
      }

      // Handle Cash Movement in current open shift if refundMethod === EFECTIVO
      let openShiftId: string | null = null;
      let returnCashMovement: any = null;
      let excessCashMovement: any = null;
      const shouldAffectCashRegister = dto.affectCashRegister !== false;

      if (
        refundMethod === PosPaymentMethod.EFECTIVO &&
        totalReturnRefundDec.greaterThan(0) &&
        shouldAffectCashRegister
      ) {
        const openShift = await this.findOpenShiftForRefund(tx, businessId, userId, approvedById, deviceId, clientPlatform);
        if (!openShift) {
          if (requireOpenShift) {
            throw new UnprocessableEntityException({
              statusCode: 422,
              error: 'Unprocessable Entity',
              code: 'NO_OPEN_SHIFT',
              message: {
                code: 'NO_OPEN_SHIFT',
                message: 'No hay turno abierto del cajero ni del aprobador para registrar la salida de efectivo de la devolución.',
              },
            });
          }
        } else {
          openShiftId = openShift.id;
          returnCashMovement = await tx.cashMovement.create({
            data: {
              businessId,
              cashRegisterId: openShift.id,
              userId,
              type: 'SALIDA',
              amount: totalReturnRefundDec,
              concept: `Reembolso devolución venta ${sale.invoiceNumber}`,
              currency: 'NIO',
              exchangeRate: new Prisma.Decimal(1),
              amountBase: totalReturnRefundDec,
            },
          });
        }
      }

      // Handle Credit Account if refundMethod === CREDITO (462a: solo si hay monto real > 0, no si se devuelve solo regalía)
      if (
        refundMethod === PosPaymentMethod.CREDITO &&
        sale.creditAccount &&
        totalReturnRefundDec.greaterThan(0)
      ) {
        const currentBalDec = new Prisma.Decimal(sale.creditAccount.balance.toString());
        if (totalReturnRefundDec.greaterThan(currentBalDec)) {
          // El refund supera el saldo pendiente (el cliente ya pagó parte).
          // El excedente se reembolsa al cliente en efectivo en el turno abierto actual.
          const excessRefundDec = totalReturnRefundDec.minus(currentBalDec);

          const openShift = await this.findOpenShiftForRefund(tx, businessId, userId, approvedById, deviceId, clientPlatform);
          if (!openShift) {
            if (requireOpenShift) {
              throw new UnprocessableEntityException({
                statusCode: 422,
                error: 'Unprocessable Entity',
                code: 'NO_OPEN_SHIFT',
                message: {
                  code: 'NO_OPEN_SHIFT',
                  message: 'No hay turno abierto del cajero ni del aprobador para registrar el reembolso en efectivo del excedente sobre el crédito.',
                },
              });
            }
          } else {
            if (!openShiftId) openShiftId = openShift.id;

            excessCashMovement = await tx.cashMovement.create({
              data: {
                businessId,
                cashRegisterId: openShift.id,
                userId,
                type: 'SALIDA',
                amount: excessRefundDec,
                concept: `Reembolso excedente crédito en efectivo venta ${sale.invoiceNumber}`,
                currency: 'NIO',
                exchangeRate: new Prisma.Decimal(1),
                amountBase: excessRefundDec,
              },
            });
          }

          await tx.creditAccount.update({
            where: { id: sale.creditAccount.id },
            data: {
              balance: 0,
              status: CreditAccountStatus.CANCELLED,
            },
          });

          await tx.creditInstallment.updateMany({
            where: { creditAccountId: sale.creditAccount.id },
            data: {
              status: CreditInstallmentStatus.CANCELLED,
            },
          });
        } else {
          // El refund es menor o igual al saldo pendiente
          const newBalDec = currentBalDec.minus(totalReturnRefundDec);
          await tx.creditAccount.update({
            where: { id: sale.creditAccount.id },
            data: {
              balance: Number(newBalDec),
              status: newBalDec.equals(0) ? CreditAccountStatus.PAID : CreditAccountStatus.PARTIALLY_PAID,
            },
          });

          // Descontar de las últimas cuotas pendientes hacia atrás (LIFO)
          const pendingInstallments = await tx.creditInstallment.findMany({
            where: {
              creditAccountId: sale.creditAccount.id,
              status: { in: [CreditInstallmentStatus.PENDING, CreditInstallmentStatus.PARTIALLY_PAID, CreditInstallmentStatus.OVERDUE] },
            },
            orderBy: { installmentNumber: 'desc' },
          });

          let remainingToDeduct = new Prisma.Decimal(totalReturnRefundDec.toString());
          for (const inst of pendingInstallments) {
            if (remainingToDeduct.isZero() || remainingToDeduct.isNegative()) break;
            const instAmountDec = new Prisma.Decimal(inst.amount.toString());
            const instPaidDec = new Prisma.Decimal(inst.paidAmount.toString());
            const instPendingDec = instAmountDec.minus(instPaidDec);

            if (instPendingDec.greaterThan(0)) {
              if (remainingToDeduct.greaterThanOrEqualTo(instPendingDec)) {
                // Esta cuota se reduce a lo ya pagado (o se cancela si pagado es 0)
                remainingToDeduct = remainingToDeduct.minus(instPendingDec);
                await tx.creditInstallment.update({
                  where: { id: inst.id },
                  data: {
                    amount: instPaidDec,
                    status: instPaidDec.isZero() ? CreditInstallmentStatus.CANCELLED : CreditInstallmentStatus.PAID,
                  },
                });
              } else {
                // Se reduce parcialmente el monto de la cuota
                const newInstAmount = instAmountDec.minus(remainingToDeduct);
                remainingToDeduct = new Prisma.Decimal(0);
                await tx.creditInstallment.update({
                  where: { id: inst.id },
                  data: {
                    amount: newInstAmount,
                  },
                });
              }
            }
          }

          // Recalcular dueDate a la próxima cuota pendiente
          const nextPending = await tx.creditInstallment.findFirst({
            where: {
              creditAccountId: sale.creditAccount.id,
              status: { in: [CreditInstallmentStatus.PENDING, CreditInstallmentStatus.PARTIALLY_PAID, CreditInstallmentStatus.OVERDUE] },
            },
            orderBy: { installmentNumber: 'asc' },
          });
          if (nextPending) {
            await tx.creditAccount.update({
              where: { id: sale.creditAccount.id },
              data: { dueDate: nextPending.dueDate },
            });
          }
        }
      }

      const business = await tx.business.findUnique({
        where: { id: businessId },
        select: { id: true, tracksBatches: true },
      });

      // Restock and Stock Movements (reposición en unidad base según conversionFactor)
      for (const line of returnLinesData) {
        const saleItem = line.saleItem;
        const factor = saleItem.conversionFactor != null ? Number(saleItem.conversionFactor) : 1;
        const baseRestockQty = round3(line.qty * factor);

        await tx.saleItem.update({
          where: { id: saleItem.id },
          data: { returnedQty: { increment: line.qty } },
        });

        // 358a: Anular las garantías correspondientes a las unidades devueltas
        await this.warrantiesService.voidWarrantiesForReturnItem(
          tx,
          businessId,
          saleItem.id,
          baseRestockQty,
          `Devolución en comprobante ${sale.invoiceNumber}: ${dto.reason}`,
          {
            warrantyIds: (line as any).warrantyIds,
            serialNumbers: (line as any).serialNumbers,
          },
        );

        if (saleItem.productId && saleItem.product?.isRecipe && saleItem.product.recipeComponents && saleItem.product.recipeComponents.length > 0) {
          for (const comp of saleItem.product.recipeComponents) {
            const compProd = comp.componentProduct;
            if (compProd?.trackStock) {
              const compQty = round3(baseRestockQty * Number(comp.quantity));
              const currentProd = await tx.product.findUnique({ where: { id: compProd.id } });
              const stockBefore = currentProd ? Number(currentProd.stock) : 0;

              if (line.restock) {
                const stockAfter = round3(stockBefore + compQty);
                const isCompTracked = this.batchesService.isTracked(business, compProd);

                if (isCompTracked) {
                  const returnedBatches = await this.batchesService.returnToBatches(
                    tx,
                    saleItem.id,
                    compQty,
                    {
                      businessId,
                      productId: compProd.id,
                      cost: currentProd?.cost != null ? Number(currentProd.cost) : null,
                    },
                  );
                  const postComp = await tx.product.findUnique({
                    where: { id: compProd.id },
                    select: { stock: true },
                  });
                  const realStockAfter = postComp ? round3(Number(postComp.stock)) : stockAfter;
                  for (const r of returnedBatches) {
                    await tx.stockMovement.create({
                      data: {
                        businessId,
                        productId: compProd.id,
                        userId,
                        type: 'DEVOLUCION',
                        quantity: r.quantity,
                        stockBefore,
                        stockAfter: realStockAfter,
                        concept: `Devolución receta: ${saleItem.productName || saleItem.product.name} (Lote: ${r.batchNumber}, lote ${r.batchStockBefore} → ${r.batchStockAfter})`,
                        reference: sale.id,
                        batchId: r.batchId,
                      },
                    });
                  }
                } else {
                  await tx.product.update({
                    where: { id: compProd.id },
                    data: { stock: { increment: compQty } },
                  });

                  await tx.stockMovement.create({
                    data: {
                      businessId,
                      productId: compProd.id,
                      userId,
                      type: 'DEVOLUCION',
                      quantity: compQty,
                      stockBefore,
                      stockAfter,
                      concept: `Devolución receta: ${saleItem.productName || saleItem.product.name}`,
                      reference: sale.id,
                    },
                  });
                }
              } else {
                await tx.stockMovement.create({
                  data: {
                    businessId,
                    productId: compProd.id,
                    userId,
                    type: 'AJUSTE',
                    quantity: 0,
                    stockBefore,
                    stockAfter: stockBefore,
                    concept: `Merma/daño devolución receta: ${saleItem.productName || saleItem.product.name}`,
                    reference: sale.id,
                  },
                });
              }
            }
          }
        } else if (saleItem.productId && saleItem.product?.trackStock) {
          const currentProd = await tx.product.findUnique({ where: { id: saleItem.productId } });
          const stockBefore = currentProd ? round3(Number(currentProd.stock)) : 0;

          if (line.restock) {
            const stockAfter = round3(stockBefore + baseRestockQty);
            const baseConcept = saleItem.presentationName
              ? `Devolución venta ${sale.invoiceNumber} (${line.qty} × ${saleItem.presentationName})`
              : `Devolución venta ${sale.invoiceNumber}`;
            const isTracked = this.batchesService.isTracked(business, saleItem.product);

            if (isTracked) {
              const returnedBatches = await this.batchesService.returnToBatches(
                tx,
                saleItem.id,
                baseRestockQty,
                {
                  businessId,
                  productId: saleItem.productId,
                  cost: currentProd?.cost != null ? Number(currentProd.cost) : null,
                },
              );
              const postProd = await tx.product.findUnique({
                where: { id: saleItem.productId },
                select: { stock: true },
              });
              const realStockAfter = postProd ? round3(Number(postProd.stock)) : stockAfter;
              for (const r of returnedBatches) {
                await tx.stockMovement.create({
                  data: {
                    businessId,
                    productId: saleItem.productId,
                    userId,
                    type: 'DEVOLUCION',
                    quantity: r.quantity,
                    stockBefore,
                    stockAfter: realStockAfter,
                    concept: `${baseConcept} (Lote: ${r.batchNumber}, lote ${r.batchStockBefore} → ${r.batchStockAfter})`,
                    reference: sale.id,
                    batchId: r.batchId,
                  },
                });
              }
            } else {
              await tx.product.update({
                where: { id: saleItem.productId },
                data: { stock: { increment: baseRestockQty } },
              });

              await tx.stockMovement.create({
                data: {
                  businessId,
                  productId: saleItem.productId,
                  userId,
                  type: 'DEVOLUCION',
                  quantity: baseRestockQty,
                  stockBefore,
                  stockAfter,
                  concept: baseConcept,
                  reference: sale.id,
                },
              });
            }
          } else {
            await tx.stockMovement.create({
              data: {
                businessId,
                productId: saleItem.productId,
                userId,
                type: 'AJUSTE',
                quantity: 0,
                stockBefore,
                stockAfter: stockBefore,
                concept: `Merma/daño devolución venta ${sale.invoiceNumber}`,
                reference: sale.id,
              },
            });
          }
        }
      }

      const returnCount = await tx.saleReturn.count({ where: { businessId } });
      const returnNumber = `DEV-${String(returnCount + 1).padStart(4, '0')}`;

      const returnRecord = await tx.saleReturn.create({
        data: {
          saleId: sale.id,
          businessId,
          returnNumber,
          reason: dto.reason,
          notes: dto.notes || null,
          refundMethod,
          refundAmount: Number(totalReturnRefundDec),
          taxRefunded: Number(totalReturnTaxDec),
          createdById: userId,
          approvedById,
          shiftId: openShiftId,
          items: {
            create: returnLinesData.map((l: any) => ({
              saleItemId: l.saleItem.id,
              productId: l.saleItem.productId,
              productName: l.saleItem.productName,
              quantity: l.qty,
              unitPrice: l.saleItem.unitPrice,
              discountProrated: l.discountProrated,
              taxRate: l.taxRate,
              taxIncluded: l.taxIncluded,
              taxAmount: l.taxAmount,
              refundAmount: l.refundAmount,
              restock: l.restock,
            })),
          },
        },
        include: { items: true },
      });

      const nextSaleStatus = allItemsFullyReturned ? 'RETURNED' : 'PARTIALLY_RETURNED';
      await tx.sale.update({
        where: { id: sale.id },
        data: { status: nextSaleStatus },
      });

      await this.auditService.record(
        {
          businessId,
          userId,
          userRole,
          action: 'SALE_RETURNED',
          entityType: 'SaleReturn',
          entityId: returnRecord.id,
          reason: dto.reason,
          before: { status: sale.status },
          after: {
            status: nextSaleStatus,
            returnNumber,
            refundAmount: Number(totalReturnRefundDec),
            refundMethod,
            affectCashRegister: shouldAffectCashRegister,
          },
          approvedById: approvedById || undefined,
        },
        tx as any,
      );

      this.logger.log(`[createReturn] Devolución ${returnNumber} registrada para venta ${sale.invoiceNumber} (monto: ${totalReturnRefundDec.toFixed(2)})`);
      let returnActorName = 'Un usuario';
      if (userId && userId !== 'system') {
        const actorUser = await tx.user.findUnique({
          where: { id: userId },
          select: { name: true },
        });
        if (actorUser?.name?.trim()) {
          returnActorName = actorUser.name.trim();
        }
      }
      returnPushInfo = {
        invoiceNumber: sale.invoiceNumber,
        refundAmount: Number(totalReturnRefundDec),
        returnId: returnRecord.id,
        saleId: sale.id,
        approvedById,
        actorName: returnActorName,
        reason: (dto.reason || '').trim(),
      };
      return {
        ...returnRecord,
        ...(returnCashMovement ? {
          cashMovement: {
            id: returnCashMovement.id,
            cashRegisterId: returnCashMovement.cashRegisterId,
            type: returnCashMovement.type,
            amount: Number(returnCashMovement.amount),
            currency: returnCashMovement.currency,
            concept: returnCashMovement.concept,
          },
        } : {}),
        ...(excessCashMovement ? {
          cashMovement: {
            id: excessCashMovement.id,
            cashRegisterId: excessCashMovement.cashRegisterId,
            type: excessCashMovement.type,
            amount: Number(excessCashMovement.amount),
            currency: excessCashMovement.currency,
            concept: excessCashMovement.concept,
          },
        } : {}),
      };
    });

    // 300b (#4 VENTA_ANULADA) + 424a (Etapa 1 #1-#2 + Etapa 2 #1): después del commit,
    // nunca avisar ni a quien la hizo ni a quien la autorizó con su PIN.
    if (returnPushInfo) {
      try {
        const info: {
          invoiceNumber: string;
          refundAmount: number;
          returnId: string;
          saleId: string;
          approvedById: string | null;
          actorName: string;
          reason: string;
        } = returnPushInfo;
        const excludeUserIds = Array.from(
          new Set(
            [userId, info.approvedById].filter(
              (uid): uid is string => Boolean(uid && uid !== 'system'),
            ),
          ),
        );
        const amtFormatted = info.refundAmount.toLocaleString('en-US', {
          minimumFractionDigits: 2,
          maximumFractionDigits: 2,
        });
        const cleanReason = info.reason.replace(/\.+$/, '').slice(0, 80);
        const body = cleanReason
          ? `C$ ${amtFormatted} del comprobante ${info.invoiceNumber}. Motivo: ${cleanReason}.`
          : `C$ ${amtFormatted} del comprobante ${info.invoiceNumber}.`;
        void Promise.resolve(
          this.pushService.sendFireAndForget({
            businessId,
            roles: [UserRole.ENCARGADO, UserRole.SUPERADMIN],
            excludeUserIds: excludeUserIds.length > 0 ? excludeUserIds : undefined,
            category: PushCategory.VENTA_ANULADA,
            title: `${info.actorName} hizo una devolución`,
            body,
            data: {
              category: PushCategory.VENTA_ANULADA,
              screen: 'sales_detail',
              id: info.saleId,
            },
            dedupeKey: `venta_devolucion:${info.returnId}`,
          }),
        ).catch(() => {});
      } catch {}
    }

    return result;
  }

  async findReturns(
    businessId: string,
    filters?: { from?: string; to?: string; userId?: string; reason?: string; saleId?: string },
  ) {
    const where: any = { businessId };
    if (filters?.userId) where.createdById = filters.userId;
    if (filters?.reason) where.reason = filters.reason;
    if (filters?.saleId) where.saleId = filters.saleId;
    if (filters?.from || filters?.to) {
      where.createdAt = buildBusinessDateRange(filters.from, filters.to);
    }

    return this.prisma.saleReturn.findMany({
      where,
      include: {
        items: true,
        sale: { select: { id: true, invoiceNumber: true, status: true, total: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 200,
    });
  }

  async getReceiptData(id: string, businessId: string) {
    const sale = await this.prisma.sale.findFirst({
      where: { id, businessId },
      include: {
        items: true,
        cashier: { select: { name: true } },
        seller: { select: { name: true } },
        warranties: {
          orderBy: { number: 'asc' },
        },
        business: {
          select: { name: true, posAddress: true, posPhone: true, posFooter: true, currency: true, taxRate: true },
        },
      },
    });
    if (!sale) throw new NotFoundException("Venta no encontrada");

    await this.prisma.sale.update({ where: { id }, data: { printCount: { increment: 1 } } });

    return {
      businessName: sale.business.name,
      businessAddress: sale.business.posAddress,
      businessPhone: sale.business.posPhone,
      footer: sale.business.posFooter || "¡Gracias por su compra!",
      invoiceNumber: sale.invoiceNumber,
      date: sale.invoiceDate,
      cashierName: sale.cashier.name,
      sellerId: sale.sellerId || null,
      sellerName: sale.sellerName || (sale as any).seller?.name || null,
      customerName: sale.customerName,
      customerRuc: sale.customerRuc,
      items: sale.items.map((item) => ({
        name: item.productName,
        quantity: item.quantity,
        unitPrice: item.unitPrice,
        discount: item.discount,
        subtotal: item.subtotal,
        isBonus: Boolean((item as any).isBonus),
        recipeBreakdown: Array.isArray((item as any).recipeBreakdown)
          ? (item as any).recipeBreakdown
          : null,
      })),
      subtotal: sale.subtotal,
      discountAmount: sale.discountAmount,
      taxAmount: sale.taxAmount,
      taxRate: sale.business.taxRate,
      total: sale.total,
      amountPaid: sale.amountPaid,
      change: sale.change,
      paymentMethod: sale.paymentMethod,
      currency: sale.business.currency,
      channel: sale.channel || 'MOSTRADOR',
      deliveryFee: sale.deliveryFee ?? 0,
      deliveryAddress: sale.deliveryAddress || null,
      deliveryPhone: sale.deliveryPhone || null,
      deliveryReference: sale.deliveryReference || null,
      deliveryDriverName: sale.deliveryDriverName || null,
      pedidosYaOrderNumber: sale.pedidosYaOrderNumber || null,
      pedidosYaPaymentMode: sale.pedidosYaPaymentMode || null,
      warranties: Array.isArray((sale as any).warranties)
        ? (sale as any).warranties.map((w: any) =>
            formatWarrantySummary({
              ...w,
              sale: {
                invoiceNumber: sale.invoiceNumber ?? null,
                invoiceDate: sale.invoiceDate ?? null,
              },
            }),
          )
        : [],
    };
  }

  /**
   * 371a — Asigna o remueve el vendedor de una venta completada (sin alterar montos, caja, inventario ni recibo).
   * Rechaza ventas anuladas (400 SALE_VOIDED), ventas originadas en una preventa/ruta (400 SALE_SELLER_FROM_PRESALE)
   * y vendedores inexistentes o de otro negocio (404 SELLER_NOT_FOUND).
   */
  async updateSaleSeller(
    saleId: string,
    businessId: string,
    actorId: string,
    actorRole: UserRole,
    dto: UpdateSaleSellerDto,
  ) {
    const ALLOWED_SELLER_ROLES: UserRole[] = [
      UserRole.VENDEDOR,
      UserRole.PREVENTISTA,
      UserRole.CAJERO,
      UserRole.ENCARGADO,
      UserRole.SUPERADMIN,
    ];

    return this.prisma.$transaction(async (tx) => {
      const sale = await tx.sale.findFirst({
        where: { id: saleId, businessId },
        include: {
          seller: { select: { id: true, name: true, email: true } },
        },
      });

      if (!sale) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'SALE_NOT_FOUND',
          message: 'La venta indicada no existe en este negocio.',
        });
      }

      if (
        sale.status === 'CANCELLED' ||
        sale.status === 'VOIDED' ||
        sale.status === 'REFUNDED'
      ) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'SALE_VOIDED',
          message: 'No podés cambiar el vendedor de una venta anulada.',
        });
      }

      // Verificar si la venta proviene de una preventa/ruta (pos_preorders.saleId)
      const linkedPreorder = await tx.posPreorder.findFirst({
        where: { businessId, saleId: sale.id },
        select: { id: true, orderNumber: true },
      });
      if (linkedPreorder) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'SALE_SELLER_FROM_PRESALE',
          message: 'Esta venta viene de una preventa; el vendedor es el de la ruta.',
        });
      }

      const previousSellerId = sale.sellerId ?? null;
      const previousSellerName = sale.sellerName || sale.seller?.name || null;

      let newSellerId: string | null = null;
      let newSellerName: string | null = null;

      if (dto.sellerId !== null) {
        const candidate = await tx.user.findUnique({
          where: { id: dto.sellerId },
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            businessId: true,
            isActive: true,
          },
        });

        if (!candidate) {
          throw new NotFoundException({
            statusCode: 404,
            error: 'Not Found',
            code: 'SELLER_NOT_FOUND',
            message: 'El vendedor seleccionado no existe o no pertenece a este negocio.',
          });
        }

        const access = await resolveBranchAccess(tx, candidate, businessId, {
          ignoreInactiveUser: true,
        });
        if (!access.allowed) {
          throw new NotFoundException({
            statusCode: 404,
            error: 'Not Found',
            code: 'SELLER_NOT_FOUND',
            message: 'El vendedor seleccionado no existe o no pertenece a este negocio.',
          });
        }

        if (!candidate.isActive || !ALLOWED_SELLER_ROLES.includes(access.effectiveRole)) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVALID_SELLER',
            message:
              'El usuario seleccionado no está activo o no tiene un rol válido para ser vendedor.',
          });
        }

        newSellerId = candidate.id;
        newSellerName = candidate.name || candidate.email;
      }

      const changedAt = new Date();
      const updated = await tx.sale.update({
        where: { id: sale.id },
        data: {
          sellerId: newSellerId,
          sellerName: newSellerName,
          sellerChangedAt: changedAt,
        },
        select: {
          id: true,
          invoiceNumber: true,
          status: true,
          sellerId: true,
          sellerName: true,
          sellerChangedAt: true,
        },
      });

      const cleanReason =
        dto.reason?.trim() ||
        (newSellerId
          ? `Asignación de vendedor (${newSellerName})`
          : 'Remoción de vendedor asignado');

      await this.auditService.record(
        {
          businessId,
          userId: actorId,
          userRole: actorRole,
          action: 'SALE_SELLER_UPDATED',
          entityType: 'Sale',
          entityId: sale.id,
          before: {
            sellerId: previousSellerId,
            sellerName: previousSellerName,
          },
          after: {
            sellerId: newSellerId,
            sellerName: newSellerName,
            invoiceNumber: sale.invoiceNumber,
            sellerChangedAt: changedAt.toISOString(),
          },
          reason: cleanReason,
        },
        tx,
      );

      return {
        id: updated.id,
        invoiceNumber: updated.invoiceNumber,
        status: updated.status,
        sellerId: updated.sellerId ?? null,
        sellerName: updated.sellerName ?? null,
        sellerChangedAt: updated.sellerChangedAt ?? null,
        previousSellerId,
        previousSellerName,
      };
    });
  }
}
