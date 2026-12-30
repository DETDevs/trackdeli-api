import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  ForbiddenException,
  UnprocessableEntityException,
  Logger,
} from "@nestjs/common";
import { BusinessProductType, InventoryAdjustmentType, PosVertical, Prisma, ProductFieldDataType, StockMovementType, UserRole } from "@prisma/client";
import { PrismaService } from "../../../prisma/prisma.service";
import { invalidateProductFieldsCache } from "../product-fields/product-fields.service";
import { AuditService } from "../audit/audit.service";
import { JwtPayload } from "../../../common/types/jwt-payload.interface";
import { CreateProductDto } from "./dto/create-product.dto";
import { UpdateProductDto } from "./dto/update-product.dto";
import { AdjustStockDto } from "./dto/adjust-stock.dto";
import { SetRecipeComponentsDto } from "./dto/set-recipe-components.dto";
import { BulkUpdateProductsDto } from "./dto/bulk-update-products.dto";
import { validateProductQuantity, round3 } from "./product-unit.util";
import { formatPresentation } from './product-presentations.service';
import {
  assertNotVariantParent,
  buildVariantName,
  formatVariantSummary,
} from './variant.utils';

import { BatchesService } from '../batches/batches.service';
import { UnitsService } from '../units/units.service';
import { SharedCatalogService } from '../shared-catalog/shared-catalog.service';
import { buildBusinessDateRangeFromToNow, formatDateInTimezone } from '../../../common/utils/date.util';
import { normalizeOptionLabel } from '../../../common/utils/field-key.util';
import {
  canUserViewCosts,
  ResolvedUserPermissionsContext,
} from '../../../common/utils/user-permissions.util';
import { parseAndValidateExpiryDate } from '../../../common/utils/expiry-date.util';
import { computeMaxMakeable } from '../../../common/utils/recipe.util';
import { getStockMovementTypeLabel } from '../../../common/utils/stock-movement.util';
import {
  buildServiceComboResponseFields,
  ComboPricingMode,
  ComponentsPricingMode,
  computeComponentsTotals,
  computeCustomerPriceCents,
  fromCents,
  recalculateDependentParentsForComponents,
  ServiceKind,
  toCents,
} from '../../../common/utils/service-combo.util';
import { RecipeComponentItemDto } from './dto/set-recipe-components.dto';
import {
  normalizeWarrantyTerms,
  normalizeWarrantyUnit,
  resolveEffectiveWarranty,
  validateWarrantyConfig,
} from '../../../common/utils/warranty.util';
import { resolveChannelUnitPrice } from '../sales/utils/pricing.util';
import {
  applySupplyAttributesSanitization,
  isPharmacyIndustry,
  parsePharmacyItemTypeOrThrow,
  PHARMACY_CLINICAL_FIELD_KEYS,
  PharmacyItemType,
  resolvePharmacyItemTypeForCategory,
  validateProductCreationForIndustry,
  validateProductUpdateForIndustry,
  normalizePharmacyAttributes,
} from './product-industry-rules.util';

@Injectable()
export class ProductsService {
  private readonly logger = new Logger(ProductsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly batchesService: BatchesService,
    private readonly unitsService: UnitsService,
    private readonly sharedCatalogService: SharedCatalogService,
  ) { }

  public async ensurePharmacyFieldDefinitions(businessId: string): Promise<void> {
    const defaultFields = [
      { key: 'laboratorio', label: 'Laboratorio', dataType: ProductFieldDataType.LIST, allowCreateInline: true, order: 1 },
      { key: 'principio_activo', label: 'Principio activo', dataType: ProductFieldDataType.TEXT, searchable: true, order: 2 },
      { key: 'presentacion', label: 'Presentación', dataType: ProductFieldDataType.LIST, allowCreateInline: true, order: 3 },
      { key: 'requiere_receta', label: 'Requiere receta', dataType: ProductFieldDataType.BOOLEAN, showInPos: true, order: 4 },
    ];
    for (const f of defaultFields) {
      const existing = await this.prisma.productFieldDefinition.findUnique({
        where: { businessId_key: { businessId, key: f.key } },
      });
      if (!existing) {
        await this.prisma.productFieldDefinition.create({
          data: {
            businessId,
            key: f.key,
            label: f.label,
            dataType: f.dataType,
            searchable: (f as any).searchable ?? false,
            showInPos: (f as any).showInPos ?? false,
            allowCreateInline: (f as any).allowCreateInline ?? false,
            order: f.order,
            isActive: true,
          },
        });
      } else if (!existing.isActive) {
        await this.prisma.productFieldDefinition.update({
          where: { id: existing.id },
          data: { isActive: true },
        });
      }
    }
    invalidateProductFieldsCache(businessId);
  }

  private mapProductWithInventory(
    product: any,
    twoStepSaleEnabled?: boolean,
    subtractReservedForCombo?: boolean,
    hideCost?: boolean,
  ) {
    if (!product) return product;
    const {
      recipeComponents: rawComponents,
      reservedStock: _rStock,
      variants: _rawVariants,
      ...rest
    } = product;
    const isRecipe = Boolean(product.isRecipe);
    const components = rawComponents
      ? rawComponents.map((c: any) => ({
          productId: c.componentProductId || c.productId,
          quantity: Number(c.quantity),
          ...(c.componentProduct
            ? {
                productName: c.componentProduct.name,
                unit: c.componentProduct.unit || 'UND',
                currentStock: Number(c.componentProduct.stock),
                ...(c.componentProduct.price !== undefined
                  ? { price: Number(c.componentProduct.price ?? 0) }
                  : {}),
                ...(!hideCost && c.componentProduct.cost !== undefined
                  ? {
                      cost:
                        c.componentProduct.cost != null
                          ? Number(c.componentProduct.cost)
                          : null,
                    }
                  : {}),
              }
            : {}),
        }))
      : undefined;

    const maxMakeable = computeMaxMakeable(
      product,
      subtractReservedForCombo !== undefined
        ? Boolean(subtractReservedForCombo)
        : Boolean(twoStepSaleEnabled),
    );

    const serviceComboFields = buildServiceComboResponseFields(product, {
      hideCost: Boolean(hideCost),
    });

    const stock = product.stock != null ? Number(product.stock) : 0;
    const mapped: any = {
      ...rest,
      ...serviceComboFields,
      stock,
      minStock: product.minStock != null ? Number(product.minStock) : 0,
      maxStock: product.maxStock != null ? Number(product.maxStock) : null,
      unit: product.unit || 'UND',
      baseUnitName: product.baseUnitName?.trim() || 'Unidad',
      trackInventory: product.trackStock,
      isRecipe,
      maxMakeable,
      parentProductId: product.parentProductId ?? null,
      isVariantParent: Boolean(product.isVariantParent),
      variantAxes: product.variantAxes ?? null,
      variantValues: product.variantValues ?? null,
      sharedProductId: product.sharedProductId ?? null,
      priceOverridden: Boolean(product.priceOverridden),
      isShared: Boolean(product.sharedProductId),
      warrantyEnabled: product.warrantyEnabled ?? null,
      warrantyDuration: product.warrantyDuration ?? null,
      warrantyUnit: product.warrantyUnit ?? null,
      warrantyTerms: product.warrantyTerms ?? null,
      warrantyRequiresSerial: product.warrantyRequiresSerial ?? null,
      effectiveWarranty: resolveEffectiveWarranty(product, product.category),
      ...(isRecipe && components ? { components } : {}),
    };

    if (twoStepSaleEnabled) {
      const reserved = product.reservedStock != null ? Number(product.reservedStock) : 0;
      mapped.reservedStock = reserved;
      mapped.availableStock = Math.max(0, stock - reserved);
    }

    return mapped;
  }

  private filterActiveAttributes(
    product: any,
    activeKeys: Set<string>,
    userRole?: string,
    wholesaleEnabled?: boolean,
    twoStepSaleEnabled?: boolean,
    businessChannelConfig?: any,
    subtractReservedForCombo?: boolean,
    userPermissions?: ResolvedUserPermissionsContext,
  ) {
    if (!product) return product;
    const rawAttrs =
      product.attributes && typeof product.attributes === 'object' && !Array.isArray(product.attributes)
        ? product.attributes
        : {};

    const filteredAttrs: Record<string, any> = {};
    for (const key of activeKeys) {
      if (rawAttrs[key] !== undefined) {
        filteredAttrs[key] = rawAttrs[key];
      }
      if (rawAttrs[`${key}_id`] !== undefined) {
        filteredAttrs[`${key}_id`] = rawAttrs[`${key}_id`];
      }
    }

    const wholesale_price = product.wholesalePrice != null ? Number(product.wholesalePrice) : null;
    const wholesale_min_qty = product.wholesaleMinQty != null ? Number(product.wholesaleMinQty) : null;
    const isWholesaleEnabled = wholesaleEnabled !== undefined
      ? Boolean(wholesaleEnabled)
      : product.business?.wholesaleEnabled !== undefined
      ? Boolean(product.business.wholesaleEnabled)
      : false;

    const isTwoStepEnabled = twoStepSaleEnabled !== undefined
      ? Boolean(twoStepSaleEnabled)
      : product.business?.twoStepSaleEnabled !== undefined
      ? Boolean(product.business.twoStepSaleEnabled)
      : false;

    const hideCost = !canUserViewCosts(userPermissions, userRole);
    const mapped = {
      ...this.mapProductWithInventory(
        product,
        isTwoStepEnabled,
        subtractReservedForCombo !== undefined ? subtractReservedForCombo : isTwoStepEnabled,
        hideCost,
      ),
      attributes: filteredAttrs,
      presentations: Array.isArray(product.presentations)
        ? product.presentations.map((pr: any) =>
            formatPresentation(
              pr,
              userRole,
              product.stock != null ? Number(product.stock) : 0,
              userPermissions,
            ),
          )
        : [],
      wholesalePrice: wholesale_price,
      wholesaleMinQty: wholesale_min_qty,
      wholesale_price,
      wholesale_min_qty,
      wholesale_enabled: isWholesaleEnabled,
      wholesaleEnabled: isWholesaleEnabled,
      allowDiscount: product.allowDiscount !== false,
      allow_discount: product.allowDiscount !== false,
      promoDiscountPct: product.promoDiscountPct != null ? Number(product.promoDiscountPct) : null,
      promo_discount_pct: product.promoDiscountPct != null ? Number(product.promoDiscountPct) : null,
      pharmacyItemType: (product as any).pharmacyItemType ?? null,
    };

    if (businessChannelConfig?.pedidosYaChannelEnabled) {
      const { unitPrice: pedidosYaPrice } = resolveChannelUnitPrice(
        product,
        1,
        businessChannelConfig,
        'PEDIDOSYA',
      );
      mapped.pedidosYaPrice = pedidosYaPrice;
      mapped.channelPrice = pedidosYaPrice;
    } else {
      mapped.pedidosYaPrice = null;
      mapped.channelPrice = null;
    }

    if (hideCost) {
      delete mapped.cost;
      delete mapped.markupPct;
      delete mapped.markup_pct;
      delete mapped.componentsCost;
      delete mapped.estimatedProfit;
      delete mapped.belowCost;
    }

    if (userRole === UserRole.VENDEDOR) {
      delete mapped.supplierId;
      delete mapped.supplier;
      delete mapped.purchasePrice;
      delete mapped.purchaseCost;
      delete mapped.costHistories;
    }

    return mapped;
  }

  private async validateAttributes(
    businessId: string,
    incomingAttributes: Record<string, any> | undefined,
    existingAttributes?: Record<string, any>,
    exemptRequiredKeys?: Set<string>,
  ): Promise<Record<string, any>> {
    if (incomingAttributes === undefined) {
      return existingAttributes || {};
    }

    if (typeof incomingAttributes !== 'object' || incomingAttributes === null || Array.isArray(incomingAttributes)) {
      throw new UnprocessableEntityException('El campo "attributes" debe ser un objeto');
    }

    const activeFields = await this.prisma.productFieldDefinition.findMany({
      where: { businessId, isActive: true },
      include: {
        fieldOptions: true,
      },
    });
    const inactiveFields = await this.prisma.productFieldDefinition.findMany({
      where: { businessId, isActive: false },
    });

    const activeMap = new Map(activeFields.map((f) => [f.key, f]));
    const inactiveMap = new Map(inactiveFields.map((f) => [f.key, f]));

    // Para campos LIST con allowCreateInline, crear opciones nuevas si no existen
    for (const [key, val] of Object.entries(incomingAttributes)) {
      const field: any = activeMap.get(key);
      if (!field || field.dataType !== ProductFieldDataType.LIST) continue;
      if (val === null || val === undefined || val === '') continue;

      let rawStr = '';
      if (typeof val === 'string') {
        rawStr = val.trim();
      } else if (typeof val === 'object' && val !== null) {
        rawStr = String(val.label || val.id || '').trim();
      }
      if (!rawStr) continue;

      const norm = normalizeOptionLabel(rawStr);
      const options: any[] = field.fieldOptions || [];
      let matched = options.find(
        (o) => o.id === rawStr || o.normalizedLabel === norm || o.label.toLowerCase() === rawStr.toLowerCase(),
      );

      if (!matched && (field.allowCreateInline ?? true)) {
        const last = await this.prisma.productFieldOption.findFirst({
          where: { businessId, fieldDefinitionId: field.id },
          orderBy: { sortOrder: 'desc' },
          select: { sortOrder: true },
        });
        const nextOrder = (last?.sortOrder ?? -1) + 1;

        const newOpt = await this.prisma.productFieldOption.create({
          data: {
            businessId,
            fieldDefinitionId: field.id,
            label: rawStr,
            normalizedLabel: norm,
            sortOrder: nextOrder,
            isActive: true,
          },
        });
        field.fieldOptions = field.fieldOptions || [];
        field.fieldOptions.push(newOpt);
        invalidateProductFieldsCache(businessId);
      }
    }

    return this.validateAttributesSync(
      incomingAttributes,
      existingAttributes,
      activeMap,
      inactiveMap,
      exemptRequiredKeys,
    );
  }

  public validateAttributesSync(
    incomingAttributes: Record<string, any>,
    existingAttributes: Record<string, any> | undefined,
    activeMap: Map<string, any>,
    inactiveMap: Map<string, any>,
    exemptRequiredKeys?: Set<string>,
  ): Record<string, any> {
    // 1. Claves desconocidas
    for (const key of Object.keys(incomingAttributes)) {
      if (!activeMap.has(key)) {
        // Permitir claves terminadas en _id si corresponden a un campo LIST activo
        if (key.endsWith('_id')) {
          const baseKey = key.replace(/_id$/, '');
          const baseField = activeMap.get(baseKey);
          if (baseField && baseField.dataType === ProductFieldDataType.LIST) {
            continue;
          }
          throw new UnprocessableEntityException('El sufijo _id está reservado');
        }
        if (inactiveMap.has(key)) {
          const existingVal = existingAttributes ? existingAttributes[key] : undefined;
          const incomingVal = incomingAttributes[key];
          if (incomingVal !== existingVal) {
            throw new UnprocessableEntityException(
              `El campo '${inactiveMap.get(key)!.label}' (${key}) está desactivado y no puede ser modificado`,
            );
          }
        } else {
          throw new UnprocessableEntityException(
            `Clave de atributo desconocida: '${key}'. No corresponde a ningún campo dinámico activo del negocio`,
          );
        }
      }
    }

    // 2. Campos requeridos (solo para campos activos; los exentos para SUPPLY en farmacia no exigen valor)
    for (const field of activeMap.values()) {
      if (field.required && !exemptRequiredKeys?.has(field.key)) {
        const value =
          incomingAttributes[field.key] !== undefined
            ? incomingAttributes[field.key]
            : (existingAttributes ? existingAttributes[field.key] : undefined);

        if (value === undefined || value === null || value === '') {
          throw new UnprocessableEntityException(
            `El campo requerido '${field.label}' (${field.key}) es obligatorio`,
          );
        }
      }
    }

    // 3. Validar tipos de datos y opciones de SELECT y LIST
    for (const [key, val] of Object.entries(incomingAttributes)) {
      const field: any = activeMap.get(key);
      if (!field) continue;

      if (val === null || val === undefined || val === '') {
        continue;
      }

      switch (field.dataType) {
        case ProductFieldDataType.TEXT:
          if (typeof val !== 'string') {
            throw new UnprocessableEntityException(
              `El valor para el campo '${field.label}' (${key}) debe ser una cadena de texto`,
            );
          }
          break;

        case ProductFieldDataType.NUMBER: {
          const num = typeof val === 'number' ? val : Number(val);
          if (isNaN(num) || typeof val === 'boolean') {
            throw new UnprocessableEntityException(
              `El valor para el campo '${field.label}' (${key}) debe ser un número válido`,
            );
          }
          break;
        }

        case ProductFieldDataType.SELECT: {
          const options = (field.options as string[]) || [];
          if (!options.includes(String(val))) {
            throw new UnprocessableEntityException(
              `Opción inválida '${val}' para el campo '${field.label}'. Opciones permitidas: ${options.join(', ')}`,
            );
          }
          break;
        }

        case ProductFieldDataType.LIST: {
          let rawStr = '';
          if (typeof val === 'string') {
            rawStr = val.trim();
          } else if (typeof val === 'object' && val !== null) {
            rawStr = String(val.label || val.id || '').trim();
          } else {
            throw new UnprocessableEntityException(
              `El valor para el campo '${field.label}' (${key}) debe ser una cadena de texto o ID de opción`,
            );
          }

          if (!rawStr) break;

          const norm = normalizeOptionLabel(rawStr);
          const options: any[] = field.fieldOptions || [];
          const matched = options.find(
            (o) => o.id === rawStr || o.normalizedLabel === norm || o.label.toLowerCase() === rawStr.toLowerCase(),
          );

          if (matched) {
            if (!matched.isActive) {
              const existingLabel = existingAttributes ? existingAttributes[key] : undefined;
              const existingId = existingAttributes ? existingAttributes[`${key}_id`] : undefined;
              const alreadyHad = existingId === matched.id || existingLabel === matched.label;
              if (!alreadyHad) {
                throw new UnprocessableEntityException(
                  `La opción '${matched.label}' para el campo '${field.label}' está desactivada y no puede asignarse a nuevos productos`,
                );
              }
            }
            incomingAttributes[key] = matched.label;
            incomingAttributes[`${key}_id`] = matched.id;
          } else {
            if (!(field.allowCreateInline ?? true)) {
              throw new UnprocessableEntityException(
                `La opción '${rawStr}' no existe para el campo '${field.label}' y no está permitida la creación al vuelo`,
              );
            }
            incomingAttributes[key] = rawStr;
          }
          break;
        }

        case ProductFieldDataType.BOOLEAN:
          if (typeof val !== 'boolean') {
            throw new UnprocessableEntityException(
              `El valor para el campo '${field.label}' (${key}) debe ser un valor booleano (true o false)`,
            );
          }
          break;

        case ProductFieldDataType.DATE: {
          const d = new Date(val);
          if (isNaN(d.getTime())) {
            throw new UnprocessableEntityException(
              `El valor para el campo '${field.label}' (${key}) debe ser una fecha válida`,
            );
          }
          break;
        }
      }
    }

    const merged = { ...(existingAttributes || {}) };
    for (const [k, v] of Object.entries(incomingAttributes)) {
      if (activeMap.has(k) || (k.endsWith('_id') && activeMap.has(k.replace(/_id$/, '')))) {
        merged[k] = v;
      }
    }
    return merged;
  }

  async findAll(
    businessId: string,
    filters?: {
      search?: string;
      categoryId?: string;
      lowStock?: boolean;
      isActive?: boolean;
      includeInactive?: boolean;
      taxable?: boolean;
      type?: string;
      expiry?: string;
      expiryMonth?: string;
      sort?: string;
      groupVariants?: boolean;
      pharmacyItemType?: string;
      includePurchaseOnly?: boolean;
    },
    userRole?: string,
    userPermissions?: ResolvedUserPermissionsContext,
  ) {
    const canSeePurchaseOnly =
      Boolean(filters?.includePurchaseOnly) &&
      (!userRole || userRole === UserRole.ENCARGADO || userRole === UserRole.SUPERADMIN);
    const where: any = { businessId };

    if (filters?.isActive !== undefined) {
      where.isActive = filters.isActive;
    } else if (!filters?.includeInactive) {
      where.isActive = true;
    }

    if (filters?.groupVariants) {
      where.parentProductId = null;
    } else {
      where.isVariantParent = false;
    }

    if (filters?.categoryId) where.categoryId = filters.categoryId;
    if (filters?.taxable !== undefined) where.taxable = filters.taxable;
    if (filters?.type) where.type = filters.type;
    if (filters?.pharmacyItemType) {
      const parsedFilterType = parsePharmacyItemTypeOrThrow(filters.pharmacyItemType);
      if (parsedFilterType) {
        where.pharmacyItemType = parsedFilterType;
      }
    }

    const activeFields = await this.prisma.productFieldDefinition.findMany({
      where: { businessId, isActive: true },
      select: { key: true, searchable: true },
    });
    const activeKeys = new Set(activeFields.map((f) => f.key));
    const searchableKeys = activeFields.filter((f) => f.searchable).map((f) => f.key);

    if (filters?.search) {
      let matchingIds: string[] = [];
      if (searchableKeys.length > 0) {
        const safeKeys = searchableKeys.filter((k) => /^[a-z0-9_]+$/i.test(k));
        if (safeKeys.length > 0) {
          const accentSrc = 'áéíóúüñÁÉÍÓÚÜÑàèìòùÀÈÌÒÙâêîôûÂÊÎÔÛäëïöÄËÏÖ';
          const accentDst = 'aeiouunaeiouunaeiouaeiouaeiouaeiouaeioaeio';
          const orSql = safeKeys
            .map(
              (k) =>
                `translate(lower(COALESCE("attributes"->>'${k}', '')), '${accentSrc}', '${accentDst}') LIKE translate(lower($2), '${accentSrc}', '${accentDst}')`,
            )
            .join(' OR ');
          const matches: any[] = await this.prisma.$queryRawUnsafe(
            `SELECT id FROM "pos_products" WHERE "businessId" = $1 AND (${orSql})`,
            businessId,
            `%${filters.search}%`,
          );
          matchingIds = matches.map((m) => m.id);
        }
      }

      where.OR = [
        { name: { contains: filters.search, mode: "insensitive" } },
        { barcode: { contains: filters.search, mode: "insensitive" } },
        { sku: { contains: filters.search, mode: "insensitive" } },
        { presentations: { some: { isActive: true, ...(canSeePurchaseOnly ? {} : { sellEnabled: true }), barcode: { contains: filters.search, mode: "insensitive" } } } },
        ...(filters?.groupVariants
          ? [
              {
                variants: {
                  some: {
                    OR: [
                      { name: { contains: filters.search, mode: "insensitive" } },
                      { barcode: { contains: filters.search, mode: "insensitive" } },
                      { sku: { contains: filters.search, mode: "insensitive" } },
                    ],
                  },
                },
              },
            ]
          : []),
        ...(matchingIds.length > 0 ? [{ id: { in: matchingIds } }] : []),
      ];
    }

    const [products, business, soldAggs, preventaSub] = await Promise.all([
      this.prisma.product.findMany({
        where,
        include: {
          category: true,
          supplier: { select: { id: true, name: true } },
          presentations: {
            where: { isActive: true, ...(canSeePurchaseOnly ? {} : { sellEnabled: true }) },
            orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          },
          recipeComponents: {
            include: {
              componentProduct: {
                select: {
                  id: true,
                  name: true,
                  unit: true,
                  stock: true,
                  reservedStock: true,
                  trackStock: true,
                  price: true,
                  cost: true,
                },
              },
            },
          },
          ...(filters?.groupVariants
            ? {
                variants: {
                  orderBy: { name: 'asc' as const },
                },
              }
            : {}),
        },
        orderBy: { name: "asc" },
      }),
      this.prisma.business.findUnique({
        where: { id: businessId },
        select: {
          wholesaleEnabled: true,
          tracksBatches: true,
          twoStepSaleEnabled: true,
          pedidosYaChannelEnabled: true,
          useListPrice: true,
          pedidosYaCommissionPct: true,
          pedidosYaTaxPct: true,
          pedidosYaPriceMode: true,
          pedidosYaRounding: true,
          pedidosYaCapAtListPrice: true,
        },
      }),
      // 309a: Unidades vendidas últimos 30 días en una sola consulta agregada (usa índice [businessId, status, createdAt] + [saleId])
      this.prisma.$queryRaw<Array<{ productId: string; soldQty30d: number }>>`
        SELECT
          si."productId" AS "productId",
          COALESCE(
            SUM(GREATEST(0, si."quantity" - COALESCE(si."returnedQty", 0)) * COALESCE(si."conversionFactor", 1)),
            0
          )::float AS "soldQty30d"
        FROM "pos_sale_items" si
        INNER JOIN "pos_sales" s ON s."id" = si."saleId"
        WHERE s."businessId" = ${businessId}
          AND s."status" IN ('COMPLETED', 'PARTIALLY_RETURNED')
          AND s."createdAt" >= NOW() - INTERVAL '30 days'
          AND si."productId" IS NOT NULL
        GROUP BY si."productId";
      `,
      this.prisma.businessProductSubscription.findFirst({
        where: {
          businessId,
          productType: BusinessProductType.PREVENTA,
          status: 'ACTIVE',
        },
        select: { id: true },
      }),
    ]);

    const subtractReservedForCombo = Boolean(business?.twoStepSaleEnabled || preventaSub);

    const soldMap = new Map<string, number>();
    for (const row of soldAggs || []) {
      if (row.productId) {
        soldMap.set(row.productId, Math.round(Number(row.soldQty30d || 0) * 1000) / 1000);
      }
    }

    // 210a: Agregado de lotes por producto (una sola consulta, solo si el negocio tiene tracksBatches = true)
    let batchMap = new Map<string, {
      activeBatchCount: number;
      hasBatchWithoutDate: boolean;
      nextExpiryDate: string | null;
      nextExpiryBatchCode: string | null;
      expiredQty: number;
      hasExpired: boolean;
      hasDays30: boolean;
      hasDays31_60: boolean;
      hasDays61_90: boolean;
      expiryMonths: string[];
    }>();

    if (business?.tracksBatches) {
      const batchAggs: any[] = await this.prisma.$queryRaw`
        SELECT
          b."productId",
          COUNT(*)::int AS "activeBatchCount",
          BOOL_OR(b."expiryDate" IS NULL) AS "hasBatchWithoutDate",
          MIN(b."expiryDate") AS "nextExpiryDate",
          (ARRAY_AGG(b."batchNumber" ORDER BY b."expiryDate" ASC, b."createdAt" ASC) FILTER (WHERE b."expiryDate" IS NOT NULL))[1] AS "nextExpiryBatchCode",
          COALESCE(SUM(CASE WHEN b."expiryDate" < (CURRENT_TIMESTAMP AT TIME ZONE 'America/Managua')::date THEN b.quantity ELSE 0 END), 0)::float AS "expiredQty",
          BOOL_OR(b."expiryDate" < (CURRENT_TIMESTAMP AT TIME ZONE 'America/Managua')::date) AS "hasExpired",
          BOOL_OR(b."expiryDate" >= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Managua')::date AND b."expiryDate" <= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Managua')::date + 30) AS "hasDays30",
          BOOL_OR(b."expiryDate" > (CURRENT_TIMESTAMP AT TIME ZONE 'America/Managua')::date + 30 AND b."expiryDate" <= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Managua')::date + 60) AS "hasDays31_60",
          BOOL_OR(b."expiryDate" > (CURRENT_TIMESTAMP AT TIME ZONE 'America/Managua')::date + 60 AND b."expiryDate" <= (CURRENT_TIMESTAMP AT TIME ZONE 'America/Managua')::date + 90) AS "hasDays61_90",
          ARRAY_AGG(DISTINCT to_char(b."expiryDate", 'YYYY-MM')) FILTER (WHERE b."expiryDate" IS NOT NULL) AS "expiryMonths"
        FROM pos_product_batches b
        WHERE b."businessId" = ${businessId} AND b.quantity > 0
        GROUP BY b."productId";
      `;

      for (const row of batchAggs) {
        batchMap.set(row.productId, {
          activeBatchCount: Number(row.activeBatchCount || 0),
          hasBatchWithoutDate: Boolean(row.hasBatchWithoutDate),
          nextExpiryDate: row.nextExpiryDate ? new Date(row.nextExpiryDate).toISOString().split('T')[0] : null,
          nextExpiryBatchCode: row.nextExpiryBatchCode || null,
          expiredQty: Number(row.expiredQty || 0),
          hasExpired: Boolean(row.hasExpired),
          hasDays30: Boolean(row.hasDays30),
          hasDays31_60: Boolean(row.hasDays31_60),
          hasDays61_90: Boolean(row.hasDays61_90),
          expiryMonths: Array.isArray(row.expiryMonths) ? row.expiryMonths : [],
        });
      }
    }

    const todayStr = formatDateInTimezone(new Date(), 'America/Managua');
    const todayMs = new Date(todayStr + 'T00:00:00.000Z').getTime();

    const rawProductMap = new Map(products.map((pr) => [pr.id, pr]));

    let mapped = products.map((p) => {
      const item = this.filterActiveAttributes(
        p,
        activeKeys,
        userRole,
        business?.wholesaleEnabled,
        business?.twoStepSaleEnabled,
        business,
        subtractReservedForCombo,
        userPermissions,
      );
      if (filters?.groupVariants) {
        item.variants =
          p.isVariantParent && Array.isArray((p as any).variants)
            ? (p as any).variants.map((v: any) => ({
                ...formatVariantSummary(v, userRole, userPermissions),
                soldQty30d: soldMap.get(v.id) ?? 0,
              }))
            : [];
      }
      if (p.isVariantParent && Array.isArray((p as any).variants)) {
        const variantsSold = (p as any).variants.reduce(
          (acc: number, v: any) => acc + (soldMap.get(v.id) ?? 0),
          0,
        );
        item.soldQty30d =
          Math.round(((soldMap.get(p.id) ?? 0) + variantsSold) * 1000) / 1000;
      } else {
        item.soldQty30d = soldMap.get(p.id) ?? 0;
      }
      if (business?.tracksBatches) {
        const b = batchMap.get(p.id);
        item.nextExpiryDate = b?.nextExpiryDate ?? null;
        item.nearestExpiry = b?.nextExpiryDate ?? null;
        item.nextExpiryBatchCode = b?.nextExpiryBatchCode ?? null;
        item.activeBatchCount = b?.activeBatchCount ?? 0;
        item.expiredQty = b?.expiredQty ?? 0;
        item.hasBatchWithoutDate = b?.hasBatchWithoutDate ?? false;
      }
      return item;
    });

    if (filters?.lowStock) {
      mapped = mapped.filter((p) => {
        const raw = rawProductMap.get(p.id) as any;
        if (p.isVariantParent && Array.isArray(raw?.variants)) {
          return raw.variants.some(
            (v: any) => v.isActive && v.trackStock && Number(v.stock) <= Number(v.minStock),
          );
        }
        return p.trackStock && Number(p.stock) <= Number(p.minStock);
      });
    }

    // Filtros de vencimiento solo si el negocio tiene tracksBatches activo
    if (business?.tracksBatches) {
      if (filters?.expiry) {
        mapped = mapped.filter((p) => {
          const b = batchMap.get(p.id);
          const nextExp = p.nextExpiryDate;
          let daysRemaining: number | null = null;
          if (nextExp) {
            const expMs = new Date(nextExp + 'T00:00:00.000Z').getTime();
            daysRemaining = Math.ceil((expMs - todayMs) / (1000 * 60 * 60 * 24));
          }

          switch (filters.expiry) {
            case 'EXPIRED':
              return p.expiredQty > 0 || (b ? b.hasExpired : false) || (daysRemaining !== null && daysRemaining < 0);
            case 'DAYS_30':
              return (b ? b.hasDays30 : false) || (daysRemaining !== null && daysRemaining >= 0 && daysRemaining <= 30);
            case 'DAYS_31_60':
              return (b ? b.hasDays31_60 : false) || (daysRemaining !== null && daysRemaining >= 31 && daysRemaining <= 60);
            case 'DAYS_61_90':
              return (b ? b.hasDays61_90 : false) || (daysRemaining !== null && daysRemaining >= 61 && daysRemaining <= 90);
            case 'NO_DATE':
              return p.hasBatchWithoutDate === true || (p.activeBatchCount > 0 && p.nextExpiryDate === null);
            case 'NO_BATCHES':
              return p.activeBatchCount === 0;
            default:
              return true;
          }
        });
      }

      if (filters?.expiryMonth) {
        mapped = mapped.filter((p) => {
          const b = batchMap.get(p.id);
          return b ? b.expiryMonths.includes(filters.expiryMonth!) : false;
        });
      }

      if (filters?.sort === 'nextExpiry') {
        mapped.sort((a, b) => {
          const aDate = a.nextExpiryDate ? new Date(a.nextExpiryDate + 'T00:00:00.000Z').getTime() : null;
          const bDate = b.nextExpiryDate ? new Date(b.nextExpiryDate + 'T00:00:00.000Z').getTime() : null;

          if (aDate !== null && bDate !== null) {
            if (aDate !== bDate) return aDate - bDate;
            return a.name.localeCompare(b.name);
          }
          if (aDate !== null && bDate === null) return -1;
          if (aDate === null && bDate !== null) return 1;
          return a.name.localeCompare(b.name);
        });
      }
    }

    return mapped;
  }

  async findOne(
    id: string,
    businessId: string,
    userRole?: string,
    includePurchaseOnly = false,
    userPermissions?: ResolvedUserPermissionsContext,
  ) {
    const canSeePurchaseOnly =
      includePurchaseOnly &&
      (!userRole || userRole === UserRole.ENCARGADO || userRole === UserRole.SUPERADMIN);
    const product = await this.prisma.product.findFirst({
      where: { id, businessId },
      include: {
        category: true,
        supplier: true,
        presentations: {
          where: { isActive: true, ...(canSeePurchaseOnly ? {} : { sellEnabled: true }) },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        },
        recipeComponents: {
          include: {
            componentProduct: {
              select: {
                id: true,
                name: true,
                unit: true,
                stock: true,
                reservedStock: true,
                trackStock: true,
                price: true,
                cost: true,
              },
            },
          },
        },
      },
    });
    if (!product) throw new NotFoundException("Producto no encontrado");

    const activeFields = await this.prisma.productFieldDefinition.findMany({
      where: { businessId, isActive: true },
      select: { key: true },
    });
    const activeKeys = new Set(activeFields.map((f) => f.key));

    const [business, preventaSub] = await Promise.all([
      this.prisma.business.findUnique({
        where: { id: businessId },
        select: {
          wholesaleEnabled: true,
          tracksBatches: true,
          twoStepSaleEnabled: true,
          pedidosYaChannelEnabled: true,
          useListPrice: true,
          pedidosYaCommissionPct: true,
          pedidosYaTaxPct: true,
          pedidosYaPriceMode: true,
          pedidosYaRounding: true,
          pedidosYaCapAtListPrice: true,
        },
      }),
      this.prisma.businessProductSubscription.findFirst({
        where: {
          businessId,
          productType: BusinessProductType.PREVENTA,
          status: 'ACTIVE',
        },
        select: { id: true },
      }),
    ]);

    const subtractReservedForCombo = Boolean(business?.twoStepSaleEnabled || preventaSub);
    const item = this.filterActiveAttributes(
      product,
      activeKeys,
      userRole,
      business?.wholesaleEnabled,
      business?.twoStepSaleEnabled,
      business,
      subtractReservedForCombo,
      userPermissions,
    );

    if (business?.tracksBatches) {
      const batchAggs: any[] = await this.prisma.$queryRaw`
        SELECT
          COUNT(*)::int AS "activeBatchCount",
          BOOL_OR(b."expiryDate" IS NULL) AS "hasBatchWithoutDate",
          MIN(b."expiryDate") AS "nextExpiryDate",
          (ARRAY_AGG(b."batchNumber" ORDER BY b."expiryDate" ASC, b."createdAt" ASC) FILTER (WHERE b."expiryDate" IS NOT NULL))[1] AS "nextExpiryBatchCode",
          COALESCE(SUM(CASE WHEN b."expiryDate" < (CURRENT_TIMESTAMP AT TIME ZONE 'America/Managua')::date THEN b.quantity ELSE 0 END), 0)::float AS "expiredQty"
        FROM pos_product_batches b
        WHERE b."businessId" = ${businessId} AND b."productId" = ${id} AND b.quantity > 0;
      `;
      const row = batchAggs[0];
      item.nextExpiryDate = row?.nextExpiryDate ? new Date(row.nextExpiryDate).toISOString().split('T')[0] : null;
      item.nextExpiryBatchCode = row?.nextExpiryBatchCode || null;
      item.activeBatchCount = Number(row?.activeBatchCount || 0);
      item.expiredQty = Number(row?.expiredQty || 0);
      item.hasBatchWithoutDate = Boolean(row?.hasBatchWithoutDate);
    }

    return item;
  }

  async findByBarcode(
    businessId: string,
    barcode: string,
    userRole?: string,
    userPermissions?: ResolvedUserPermissionsContext,
  ) {
    this.logger.log(`[findByBarcode] barcode=${barcode} businessId=${businessId}`);
    const trimmedBarcode = (barcode || '').trim();
    const product = await this.prisma.product.findFirst({
      where: { businessId, barcode: trimmedBarcode, isActive: true, isVariantParent: false },
      include: {
        category: true,
        presentations: {
          where: { isActive: true, sellEnabled: true },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        },
        recipeComponents: {
          include: {
            componentProduct: {
              select: { id: true, name: true, unit: true, stock: true, price: true, cost: true },
            },
          },
        },
      },
    });

    let matchedPresentation: any = null;
    let resolvedProduct: any = product;

    if (!resolvedProduct) {
      matchedPresentation = await this.prisma.productPresentation.findFirst({
        where: {
          businessId,
          barcode: trimmedBarcode,
          isActive: true,
          sellEnabled: true,
          product: { isActive: true, isVariantParent: false },
        },
        include: {
          product: {
            include: {
              category: true,
              presentations: {
                where: { isActive: true, sellEnabled: true },
                orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
              },
              recipeComponents: {
                include: {
                  componentProduct: {
                    select: { id: true, name: true, unit: true, stock: true, price: true, cost: true },
                  },
                },
              },
            },
          },
        },
      });
      resolvedProduct = matchedPresentation?.product ?? null;
    }

    if (!resolvedProduct) throw new NotFoundException("Producto no encontrado");

    const activeFields = await this.prisma.productFieldDefinition.findMany({
      where: { businessId, isActive: true },
      select: { key: true },
    });
    const activeKeys = new Set(activeFields.map((f) => f.key));

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        wholesaleEnabled: true,
        twoStepSaleEnabled: true,
        pedidosYaChannelEnabled: true,
        useListPrice: true,
        pedidosYaCommissionPct: true,
        pedidosYaTaxPct: true,
        pedidosYaPriceMode: true,
        pedidosYaRounding: true,
        pedidosYaCapAtListPrice: true,
      },
    });

    const formattedProduct = this.filterActiveAttributes(
      resolvedProduct,
      activeKeys,
      userRole,
      business?.wholesaleEnabled,
      business?.twoStepSaleEnabled,
      business,
      undefined,
      userPermissions,
    );

    if (matchedPresentation) {
      return {
        ...formattedProduct,
        presentation: formatPresentation(
          matchedPresentation,
          userRole,
          resolvedProduct.stock != null ? Number(resolvedProduct.stock) : 0,
          userPermissions,
        ),
      };
    }

    return formattedProduct;
  }

  /**
   * 476a: Valida y crea un producto nuevo DENTRO de una transacción de compra ya abierta.
   * Reutiliza exactamente las mismas validaciones que `create()`, pero:
   * - Fuerza `stock = 0` (las unidades entran únicamente como movimiento de la compra).
   * - Nunca genera movimiento INITIAL ni lote inicial.
   * - Verifica código de barras y SKU usando `tx` (detectando colisiones contra catálogo
   *   y contra productos creados en líneas anteriores de la misma compra) e incluye el número de línea.
   */
  async createFromPurchaseInTx(
    tx: Prisma.TransactionClient,
    rawDto: CreateProductDto,
    businessId: string,
    options: {
      lineNumber: number;
      defaultSupplierId?: string | null;
      defaultCost?: number;
    },
  ) {
    const linePrefix = `Línea ${options.lineNumber}: `;
    // Clonar para no mutar el DTO original del request (preserva hash de idempotencia)
    const dto: CreateProductDto = {
      ...rawDto,
      ...(rawDto.attributes ? { attributes: { ...rawDto.attributes } } : {}),
    };

    // En compra nunca se usa stock inicial ni lote inicial del producto
    dto.stock = 0;
    delete (dto as any).initialLotNumber;
    delete (dto as any).initialExpiryDate;

    if (!dto.supplierId && !(dto as any).supplier_id && options.defaultSupplierId) {
      dto.supplierId = options.defaultSupplierId;
    }
    if ((dto.cost === undefined || dto.cost === null) && options.defaultCost !== undefined) {
      dto.cost = options.defaultCost;
    }

    if (dto.barcode !== undefined && dto.barcode !== null) {
      const trimmedBarcode = String(dto.barcode).trim();
      if (trimmedBarcode) {
        const [existingProd, existingPres] = await Promise.all([
          tx.product.findFirst({
            where: { businessId, barcode: trimmedBarcode },
            select: { id: true, name: true },
          }),
          tx.productPresentation.findFirst({
            where: { businessId, barcode: trimmedBarcode },
            select: { id: true },
          }),
        ]);
        if (existingProd || existingPres) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'BARCODE_TAKEN',
            lineNumber: options.lineNumber,
            message: `${linePrefix}el código de barras "${trimmedBarcode}" ya está registrado en el catálogo.`,
          });
        }
        dto.barcode = trimmedBarcode;
      } else {
        dto.barcode = undefined;
      }
    }

    if (dto.sku !== undefined && dto.sku !== null) {
      const trimmedSku = String(dto.sku).trim();
      if (trimmedSku) {
        const existingSku = await tx.product.findFirst({
          where: { businessId, sku: trimmedSku },
          select: { id: true, name: true },
        });
        if (existingSku) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'SKU_TAKEN',
            lineNumber: options.lineNumber,
            message: `${linePrefix}el SKU "${trimmedSku}" ya está registrado en el catálogo.`,
          });
        }
        dto.sku = trimmedSku;
      } else {
        dto.sku = undefined;
      }
    }

    if (!dto.categoryId) {
      throw new BadRequestException(`${linePrefix}la categoría es obligatoria.`);
    }

    const category = await tx.category.findFirst({
      where: { id: dto.categoryId, businessId, isActive: true },
    });
    if (!category) {
      throw new BadRequestException(
        `${linePrefix}la categoría especificada no existe o no pertenece a este negocio.`,
      );
    }

    const business = await tx.business.findUnique({
      where: { id: businessId },
      select: {
        wholesaleEnabled: true,
        useListPrice: true,
        posVertical: true,
        industry: { select: { code: true } },
      },
    });
    const industryCode = business?.industry?.code;
    const isPharmacy = isPharmacyIndustry(industryCode);
    const useListPrice = Boolean(business?.useListPrice);
    const incomingServiceKind: ServiceKind | null =
      dto.serviceKind === 'SERVICE' || dto.serviceKind === 'COMBO' ? dto.serviceKind : null;
    const createType: 'PRODUCT' | 'SERVICE' = incomingServiceKind ? 'SERVICE' : (dto.type ?? 'PRODUCT');

    normalizePharmacyAttributes(dto);
    if (dto.listPrice === undefined && (dto as any).list_price !== undefined) {
      dto.listPrice = (dto as any).list_price;
    }
    if (dto.minStock === undefined && (dto as any).min_stock !== undefined) {
      dto.minStock = (dto as any).min_stock;
    }
    if (dto.supplierId === undefined && (dto as any).supplier_id !== undefined) {
      dto.supplierId = (dto as any).supplier_id;
    }

    let resolvedPharmacyItemType: PharmacyItemType | null = null;
    if (isPharmacy && createType === 'PRODUCT') {
      const rawPharmacyType =
        dto.pharmacyItemType !== undefined
          ? dto.pharmacyItemType
          : (dto as any).pharmacy_item_type;
      const explicitType = parsePharmacyItemTypeOrThrow(rawPharmacyType);
      resolvedPharmacyItemType = explicitType ?? resolvePharmacyItemTypeForCategory(category as any);

      if (resolvedPharmacyItemType === 'SUPPLY') {
        dto.attributes = applySupplyAttributesSanitization(dto.attributes);
        delete (dto as any).principio_activo;
        delete (dto as any).activeIngredient;
        delete (dto as any).active_ingredient;
      }
    }

    const supplierId = dto.supplierId;
    let supplierBelongsToBiz = false;
    if (supplierId) {
      const supplier = await tx.supplier.findFirst({
        where: { id: supplierId, businessId, isActive: true },
      });
      supplierBelongsToBiz = Boolean(supplier);
      if (!supplierBelongsToBiz && !isPharmacy) {
        throw new BadRequestException(
          `${linePrefix}el proveedor especificado no existe o no pertenece a este negocio.`,
        );
      }
    }

    try {
      validateProductCreationForIndustry(industryCode, createType, dto, supplierBelongsToBiz, {
        useListPrice,
        pharmacyItemType: resolvedPharmacyItemType,
      });
    } catch (err: any) {
      if (err instanceof BadRequestException) {
        const resp = err.getResponse() as any;
        const msg = typeof resp === 'string' ? resp : resp?.message || err.message;
        throw new BadRequestException(`${linePrefix}${msg}`);
      }
      throw err;
    }

    if (isPharmacy) {
      await this.ensurePharmacyFieldDefinitions(businessId);
    }

    let trackStock = dto.trackStock ?? dto.trackInventory;
    const type: 'PRODUCT' | 'SERVICE' = createType;
    if (type === 'SERVICE') {
      trackStock = false;
    }
    if (trackStock === undefined) {
      const subscription = await tx.businessProductSubscription.findUnique({
        where: { businessId_productType: { businessId, productType: BusinessProductType.POS } },
        select: { posVertical: true },
      });
      const vertical = subscription?.posVertical || business?.posVertical || PosVertical.RETAIL;
      trackStock = vertical === PosVertical.RESTAURANTE ? false : true;
    }

    const createExemptRequiredKeys =
      isPharmacy && resolvedPharmacyItemType === 'SUPPLY'
        ? PHARMACY_CLINICAL_FIELD_KEYS
        : undefined;
    const validatedAttributes = await this.validateAttributes(
      businessId,
      dto.attributes,
      undefined,
      createExemptRequiredKeys,
    );

    const unit = ((industryCode === 'farmacia' && !dto.unit) ? 'UND' : (dto.unit || 'UND')).trim().toUpperCase();
    const unitDef = await this.unitsService.findByCode(businessId, unit);
    if (!unitDef || !unitDef.isActive) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_UNIT',
        lineNumber: options.lineNumber,
        message: `${linePrefix}la unidad de medida "${unit}" no existe o está desactivada en este negocio.`,
      });
    }

    if (dto.minStock !== undefined && dto.minStock !== null) {
      dto.minStock = validateProductQuantity(unit, dto.minStock, dto.name, false, unitDef.allowsDecimals);
    }
    if (dto.maxStock !== undefined && dto.maxStock !== null) {
      dto.maxStock = validateProductQuantity(unit, dto.maxStock, dto.name, false, unitDef.allowsDecimals);
    }

    let resolvedServiceKind: ServiceKind | null = null;
    let resolvedComponentsPricing: ComponentsPricingMode | null = null;
    let resolvedComboPricingMode: ComboPricingMode | null = null;
    let resolvedLaborPrice: number | null = null;
    let resolvedPrice: number;
    let resolvedCostOverride: number | undefined;
    let resolvedMarkupOverride: number | null | undefined;
    let validatedCreateComponents: {
      businessId: string;
      componentProductId: string;
      quantity: number;
    }[] = [];

    if (type === 'SERVICE') {
      const incomingComps = Array.isArray(dto.components) ? dto.components : [];
      resolvedServiceKind =
        incomingServiceKind ?? (incomingComps.length > 0 ? 'COMBO' : 'SERVICE');

      if (resolvedServiceKind === 'COMBO' && incomingComps.length === 0) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'COMBO_REQUIRES_COMPONENTS',
          lineNumber: options.lineNumber,
          message: `${linePrefix}un combo debe tener al menos un producto componente.`,
        });
      }

      const compValidation =
        incomingComps.length > 0
          ? await this.validateRecipeComponentsInput(businessId, incomingComps)
          : { validatedData: [], totals: computeComponentsTotals([]) };
      validatedCreateComponents = compValidation.validatedData;

      if (resolvedServiceKind === 'SERVICE') {
        resolvedComponentsPricing = dto.componentsPricing ?? 'INCLUDED';
        const rawLabor =
          dto.laborPrice !== undefined && dto.laborPrice !== null
            ? Number(dto.laborPrice)
            : dto.price !== undefined && dto.price !== null
              ? Number(dto.price)
              : null;
        if (rawLabor === null || !Number.isFinite(rawLabor) || rawLabor < 0) {
          throw new BadRequestException(
            `${linePrefix}debés indicar el precio de la mano de obra para el servicio.`,
          );
        }
        resolvedLaborPrice = fromCents(toCents(rawLabor));
        resolvedPrice = fromCents(
          computeCustomerPriceCents({
            serviceKind: 'SERVICE',
            componentsPricing: resolvedComponentsPricing,
            laborPrice: resolvedLaborPrice,
            componentsPriceSumCents: compValidation.totals.componentsPriceSumCents,
          }),
        );
      } else {
        resolvedComboPricingMode = dto.comboPricingMode ?? 'FIXED';
        if (resolvedComboPricingMode === 'FIXED') {
          if (dto.price === undefined || dto.price === null || !Number.isFinite(Number(dto.price)) || Number(dto.price) < 0) {
            throw new BadRequestException(`${linePrefix}debés indicar el precio fijo del combo.`);
          }
          resolvedPrice = fromCents(toCents(dto.price));
        } else {
          resolvedPrice = compValidation.totals.componentsPriceSum;
        }
      }
      resolvedCostOverride = compValidation.totals.componentsCost;
      resolvedMarkupOverride = null;
    } else {
      if (dto.price === undefined || dto.price === null || !Number.isFinite(Number(dto.price)) || Number(dto.price) < 0) {
        throw new BadRequestException(`${linePrefix}el precio del producto es obligatorio.`);
      }
      resolvedPrice = Number(dto.price);
    }

    const rawWholesalePrice = dto.wholesalePrice !== undefined ? dto.wholesalePrice : dto.wholesale_price;
    const rawWholesaleMinQty = dto.wholesaleMinQty !== undefined ? dto.wholesaleMinQty : dto.wholesale_min_qty;

    if (rawWholesalePrice !== undefined || rawWholesaleMinQty !== undefined) {
      if (rawWholesalePrice != null && rawWholesaleMinQty == null) {
        throw new BadRequestException(`${linePrefix}si indicás precio por mayor, la cantidad mínima es obligatoria.`);
      }
      if (rawWholesaleMinQty != null && rawWholesalePrice == null) {
        throw new BadRequestException(`${linePrefix}si indicás cantidad mínima por mayor, el precio por mayor es obligatorio.`);
      }
      if (rawWholesalePrice != null && rawWholesaleMinQty != null) {
        if (!business?.wholesaleEnabled) {
          throw new BadRequestException(`${linePrefix}la venta por mayor no está habilitada en este negocio.`);
        }
        if (rawWholesalePrice <= 0) {
          throw new BadRequestException(`${linePrefix}el precio por mayor debe ser mayor a 0.`);
        }
        if (rawWholesaleMinQty < 2) {
          throw new BadRequestException(`${linePrefix}la cantidad mínima para precio por mayor debe ser mayor o igual a 2.`);
        }
        if (rawWholesalePrice >= resolvedPrice) {
          throw new BadRequestException(`${linePrefix}el precio por mayor debe ser menor que el precio normal.`);
        }
      }
    }

    const rawAllowDiscount =
      dto.allowDiscount !== undefined ? dto.allowDiscount : dto.allow_discount;
    const rawPromoDiscountPct =
      dto.promoDiscountPct !== undefined ? dto.promoDiscountPct : dto.promo_discount_pct;
    let normalizedPromoDiscountPct: number | null = null;
    if (rawPromoDiscountPct !== undefined && rawPromoDiscountPct !== null) {
      const pctNum = Number(rawPromoDiscountPct);
      if (!Number.isFinite(pctNum) || pctNum < 0 || pctNum >= 100) {
        throw new BadRequestException(`${linePrefix}el descuento promocional debe ser mayor a 0 y menor a 100%.`);
      }
      normalizedPromoDiscountPct = pctNum > 0 ? Math.round(pctNum * 100) / 100 : null;
    }

    const {
      trackInventory: _ti,
      attributes: _ignored,
      wholesale_price: _wp,
      wholesale_min_qty: _wmq,
      allowDiscount: _ad,
      allow_discount: _adSnake,
      promoDiscountPct: _pdp,
      promo_discount_pct: _pdpSnake,
      initialLotNumber: _iln,
      initialExpiryDate: _ied,
      laboratorio: _lab,
      laboratory: _labEn,
      presentacion: _pres,
      presentation: _presEn,
      principio_activo: _pa,
      activeIngredient: _ai,
      active_ingredient: _aiSnake,
      list_price: _lp,
      min_stock: _ms,
      supplier_id: _sid,
      priceOverridden: rawPriceOverriddenCamel,
      price_overridden: rawPriceOverriddenSnake,
      pharmacyItemType: _rawPharmacyItemTypeCamel,
      pharmacy_item_type: _rawPharmacyItemTypeSnake,
      serviceKind: _rawServiceKind,
      componentsPricing: _rawComponentsPricing,
      comboPricingMode: _rawComboPricingMode,
      laborPrice: _rawLaborPrice,
      components: _rawComponents,
      ...productData
    } = dto as any;

    productData.pharmacyItemType = isPharmacy && type === 'PRODUCT' ? resolvedPharmacyItemType : null;
    if (dto.listPrice !== undefined) productData.listPrice = dto.listPrice;
    if (dto.minStock !== undefined) productData.minStock = dto.minStock;
    if (dto.supplierId !== undefined) productData.supplierId = dto.supplierId;

    if (dto.warrantyEnabled !== undefined) {
      productData.warrantyEnabled = dto.warrantyEnabled === null ? null : Boolean(dto.warrantyEnabled);
    }
    if (dto.warrantyDuration !== undefined) {
      productData.warrantyDuration = dto.warrantyDuration === null ? null : Number(dto.warrantyDuration);
    }
    if (dto.warrantyUnit !== undefined) {
      productData.warrantyUnit = normalizeWarrantyUnit(dto.warrantyUnit);
    }
    if (dto.warrantyTerms !== undefined) {
      productData.warrantyTerms = normalizeWarrantyTerms(dto.warrantyTerms);
    }
    if (dto.warrantyRequiresSerial !== undefined) {
      productData.warrantyRequiresSerial =
        dto.warrantyRequiresSerial === null ? null : Boolean(dto.warrantyRequiresSerial);
    }
    if (
      dto.warrantyEnabled !== undefined ||
      dto.warrantyDuration !== undefined ||
      dto.warrantyUnit !== undefined
    ) {
      const candidateResolved = resolveEffectiveWarranty(
        {
          warrantyEnabled: productData.warrantyEnabled ?? null,
          warrantyDuration: productData.warrantyDuration ?? null,
          warrantyUnit: productData.warrantyUnit ?? null,
          warrantyTerms: productData.warrantyTerms ?? null,
          warrantyRequiresSerial: productData.warrantyRequiresSerial ?? null,
        },
        category,
      );
      const rawWarrantyEnabled =
        productData.warrantyEnabled !== undefined && productData.warrantyEnabled !== null
          ? Boolean(productData.warrantyEnabled)
          : Boolean((category as any)?.warrantyEnabled);
      validateWarrantyConfig(
        {
          enabled: rawWarrantyEnabled,
          duration: rawWarrantyEnabled
            ? candidateResolved.duration
            : (productData.warrantyDuration ?? null),
          unit: rawWarrantyEnabled
            ? candidateResolved.unit
            : (productData.warrantyUnit ?? null),
        },
        `${linePrefix}la garantía del producto`,
      );
    }

    const requestedPriceOverridden =
      rawPriceOverriddenCamel !== undefined
        ? Boolean(rawPriceOverriddenCamel)
        : rawPriceOverriddenSnake !== undefined
          ? Boolean(rawPriceOverriddenSnake)
          : false;

    const created = await tx.product.create({
      data: {
        ...productData,
        stock: 0,
        price: resolvedPrice,
        ...(resolvedCostOverride !== undefined ? { cost: resolvedCostOverride } : {}),
        ...(resolvedMarkupOverride !== undefined ? { markupPct: resolvedMarkupOverride } : {}),
        priceOverridden: requestedPriceOverridden,
        wholesalePrice: rawWholesalePrice != null ? new Prisma.Decimal(rawWholesalePrice) : null,
        wholesaleMinQty: rawWholesaleMinQty != null ? new Prisma.Decimal(rawWholesaleMinQty) : null,
        allowDiscount: rawAllowDiscount !== undefined ? Boolean(rawAllowDiscount) : true,
        promoDiscountPct: normalizedPromoDiscountPct,
        unit,
        ...(dto.baseUnitName !== undefined && {
          baseUnitName: dto.baseUnitName ? dto.baseUnitName.trim() : null,
        }),
        type,
        serviceKind: resolvedServiceKind,
        componentsPricing: resolvedComponentsPricing,
        comboPricingMode: resolvedComboPricingMode,
        laborPrice: resolvedLaborPrice !== null ? new Prisma.Decimal(resolvedLaborPrice) : null,
        isRecipe: validatedCreateComponents.length > 0,
        trackStock,
        attributes: validatedAttributes,
        businessId,
      },
    });

    if (validatedCreateComponents.length > 0) {
      await tx.productComponent.createMany({
        data: validatedCreateComponents.map((c) => ({
          businessId,
          parentProductId: created.id,
          componentProductId: c.componentProductId,
          quantity: c.quantity,
        })),
      });
    }

    return created;
  }

  async create(dto: CreateProductDto, businessId: string, userId?: string) {
    this.logger.log(`[create] producto="${dto.name}" businessId=${businessId}`);

    if (dto.barcode) {
      const trimmedBarcode = dto.barcode.trim();
      const [existingProd, existingPres] = await Promise.all([
        this.prisma.product.findFirst({
          where: { businessId, barcode: trimmedBarcode },
          select: { id: true },
        }),
        this.prisma.productPresentation.findFirst({
          where: { businessId, barcode: trimmedBarcode },
          select: { id: true },
        }),
      ]);
      if (existingProd || existingPres) {
        this.logger.warn(`[create] barcode duplicado: ${trimmedBarcode} businessId=${businessId}`);
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'BARCODE_TAKEN',
          message: `El código de barras "${trimmedBarcode}" ya está registrado`,
        });
      }
      dto.barcode = trimmedBarcode;
    }

    if (dto.sku) {
      const existing = await this.prisma.product.findFirst({
        where: { businessId, sku: dto.sku },
      });
      if (existing) throw new ConflictException(`El SKU "${dto.sku}" ya está registrado`);
    }

    if (!dto.categoryId) {
      throw new BadRequestException("La categoría es obligatoria");
    }

    const category = await this.prisma.category.findFirst({
      where: { id: dto.categoryId, businessId, isActive: true },
    });
    if (!category) {
      throw new BadRequestException("La categoría especificada no existe o no pertenece a este negocio");
    }

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        wholesaleEnabled: true,
        useListPrice: true,
        posVertical: true,
        industry: { select: { code: true } },
      },
    });
    const industryCode = business?.industry?.code;
    const isPharmacy = isPharmacyIndustry(industryCode);
    const useListPrice = Boolean(business?.useListPrice);
    const incomingServiceKind: ServiceKind | null =
      dto.serviceKind === 'SERVICE' || dto.serviceKind === 'COMBO' ? dto.serviceKind : null;
    const createType: 'PRODUCT' | 'SERVICE' = incomingServiceKind ? 'SERVICE' : (dto.type ?? 'PRODUCT');

    // Normalizar atributos y alias en dto
    normalizePharmacyAttributes(dto);
    if (dto.listPrice === undefined && (dto as any).list_price !== undefined) {
      dto.listPrice = (dto as any).list_price;
    }
    if (dto.minStock === undefined && (dto as any).min_stock !== undefined) {
      dto.minStock = (dto as any).min_stock;
    }
    if (dto.supplierId === undefined && (dto as any).supplier_id !== undefined) {
      dto.supplierId = (dto as any).supplier_id;
    }

    // 373a: Resolver tipo de producto en farmacia (MEDICINE | SUPPLY); en otros rubros queda null
    let resolvedPharmacyItemType: PharmacyItemType | null = null;
    if (isPharmacy && createType === 'PRODUCT') {
      const rawPharmacyType =
        dto.pharmacyItemType !== undefined
          ? dto.pharmacyItemType
          : (dto as any).pharmacy_item_type;
      const explicitType = parsePharmacyItemTypeOrThrow(rawPharmacyType);
      resolvedPharmacyItemType = explicitType ?? resolvePharmacyItemTypeForCategory(category as any);

      if (resolvedPharmacyItemType === 'SUPPLY') {
        dto.attributes = applySupplyAttributesSanitization(dto.attributes);
        delete (dto as any).principio_activo;
        delete (dto as any).activeIngredient;
        delete (dto as any).active_ingredient;
      }
    }

    const supplierId = dto.supplierId;
    let supplierBelongsToBiz = false;
    if (supplierId) {
      const supplier = await this.prisma.supplier.findFirst({
        where: { id: supplierId, businessId, isActive: true },
      });
      supplierBelongsToBiz = Boolean(supplier);
      if (!supplierBelongsToBiz && !isPharmacy) {
        throw new BadRequestException("El proveedor especificado no existe o no pertenece a este negocio");
      }
    }

    validateProductCreationForIndustry(industryCode, createType, dto, supplierBelongsToBiz, {
      useListPrice,
      pharmacyItemType: resolvedPharmacyItemType,
    });

    if (isPharmacy) {
      await this.ensurePharmacyFieldDefinitions(businessId);
    }

    let trackStock = dto.trackStock ?? dto.trackInventory;
    // 160d: tipo explícito; si no viene, PRODUCT (compatibilidad con desktop viejo)
    const type: 'PRODUCT' | 'SERVICE' = createType;
    if (type === 'SERVICE') {
      trackStock = false;
    }
    if (trackStock === undefined) {
      const subscription = await this.prisma.businessProductSubscription.findUnique({
        where: { businessId_productType: { businessId, productType: BusinessProductType.POS } },
        select: { posVertical: true },
      });
      const vertical = subscription?.posVertical || business?.posVertical || PosVertical.RETAIL;
      trackStock = vertical === PosVertical.RESTAURANTE ? false : true;
    }

    const createExemptRequiredKeys =
      isPharmacy && resolvedPharmacyItemType === 'SUPPLY'
        ? PHARMACY_CLINICAL_FIELD_KEYS
        : undefined;
    const validatedAttributes = await this.validateAttributes(
      businessId,
      dto.attributes,
      undefined,
      createExemptRequiredKeys,
    );

    const unit = ((industryCode === 'farmacia' && !dto.unit) ? 'UND' : (dto.unit || 'UND')).trim().toUpperCase();
    const unitDef = await this.unitsService.findByCode(businessId, unit);
    if (!unitDef || !unitDef.isActive) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_UNIT',
        message: `La unidad de medida "${unit}" no existe o está desactivada en este negocio.`,
      });
    }

    if (dto.stock !== undefined && dto.stock !== null) {
      dto.stock = validateProductQuantity(unit, dto.stock, dto.name, false, unitDef.allowsDecimals);
    }
    if (dto.minStock !== undefined && dto.minStock !== null) {
      dto.minStock = validateProductQuantity(unit, dto.minStock, dto.name, false, unitDef.allowsDecimals);
    }
    if (dto.maxStock !== undefined && dto.maxStock !== null) {
      dto.maxStock = validateProductQuantity(unit, dto.maxStock, dto.name, false, unitDef.allowsDecimals);
    }

    // 380a: Resolver clasificación Servicio / Combo, validar componentes y calcular precio/costo en centavos
    let resolvedServiceKind: ServiceKind | null = null;
    let resolvedComponentsPricing: ComponentsPricingMode | null = null;
    let resolvedComboPricingMode: ComboPricingMode | null = null;
    let resolvedLaborPrice: number | null = null;
    let resolvedPrice: number;
    let resolvedCostOverride: number | undefined;
    let resolvedMarkupOverride: number | null | undefined;
    let validatedCreateComponents: {
      businessId: string;
      componentProductId: string;
      quantity: number;
    }[] = [];

    if (type === 'SERVICE') {
      const incomingComps = Array.isArray(dto.components) ? dto.components : [];
      resolvedServiceKind =
        incomingServiceKind ?? (incomingComps.length > 0 ? 'COMBO' : 'SERVICE');

      if (resolvedServiceKind === 'COMBO' && incomingComps.length === 0) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'COMBO_REQUIRES_COMPONENTS',
          message: 'Un combo debe tener al menos un producto componente.',
        });
      }

      const compValidation =
        incomingComps.length > 0
          ? await this.validateRecipeComponentsInput(businessId, incomingComps)
          : { validatedData: [], totals: computeComponentsTotals([]) };
      validatedCreateComponents = compValidation.validatedData;

      if (resolvedServiceKind === 'SERVICE') {
        resolvedComponentsPricing = dto.componentsPricing ?? 'INCLUDED';
        resolvedComboPricingMode = null;
        const rawLabor =
          dto.laborPrice !== undefined && dto.laborPrice !== null
            ? Number(dto.laborPrice)
            : dto.price !== undefined && dto.price !== null
              ? Number(dto.price)
              : null;
        if (rawLabor === null || !Number.isFinite(rawLabor) || rawLabor < 0) {
          throw new BadRequestException(
            'Debés indicar el precio de la mano de obra para el servicio.',
          );
        }
        resolvedLaborPrice = fromCents(toCents(rawLabor));
        resolvedPrice = fromCents(
          computeCustomerPriceCents({
            serviceKind: 'SERVICE',
            componentsPricing: resolvedComponentsPricing,
            laborPrice: resolvedLaborPrice,
            componentsPriceSumCents: compValidation.totals.componentsPriceSumCents,
          }),
        );
      } else {
        resolvedComponentsPricing = null;
        resolvedComboPricingMode = dto.comboPricingMode ?? 'FIXED';
        resolvedLaborPrice = null;
        if (resolvedComboPricingMode === 'FIXED') {
          if (dto.price === undefined || dto.price === null || !Number.isFinite(Number(dto.price)) || Number(dto.price) < 0) {
            throw new BadRequestException(
              'Debés indicar el precio fijo del combo.',
            );
          }
          resolvedPrice = fromCents(toCents(dto.price));
        } else {
          resolvedPrice = compValidation.totals.componentsPriceSum;
        }
      }

      // Costo de servicio/combo = suma del costo de componentes (0 si no tiene). Costo/margen manual no aplican.
      resolvedCostOverride = compValidation.totals.componentsCost;
      resolvedMarkupOverride = null;
    } else {
      if (dto.price === undefined || dto.price === null || !Number.isFinite(Number(dto.price)) || Number(dto.price) < 0) {
        throw new BadRequestException('El precio del producto es obligatorio.');
      }
      resolvedPrice = Number(dto.price);
    }

    const rawWholesalePrice = dto.wholesalePrice !== undefined ? dto.wholesalePrice : dto.wholesale_price;
    const rawWholesaleMinQty = dto.wholesaleMinQty !== undefined ? dto.wholesaleMinQty : dto.wholesale_min_qty;

    if (rawWholesalePrice !== undefined || rawWholesaleMinQty !== undefined) {
      if (rawWholesalePrice != null && rawWholesaleMinQty == null) {
        throw new BadRequestException('Si se especifica precio por mayor, la cantidad mínima es obligatoria');
      }
      if (rawWholesaleMinQty != null && rawWholesalePrice == null) {
        throw new BadRequestException('Si se especifica cantidad mínima por mayor, el precio por mayor es obligatorio');
      }
      if (rawWholesalePrice != null && rawWholesaleMinQty != null) {
        if (!business?.wholesaleEnabled) {
          throw new BadRequestException('La venta por mayor no está habilitada en este negocio');
        }
        if (rawWholesalePrice <= 0) {
          throw new BadRequestException('El precio por mayor debe ser mayor a 0');
        }
        if (rawWholesaleMinQty < 2) {
          throw new BadRequestException('La cantidad mínima para precio por mayor debe ser mayor o igual a 2');
        }
        if (rawWholesalePrice >= resolvedPrice) {
          throw new BadRequestException('El precio por mayor debe ser menor que el precio normal');
        }
      }
    }

    const rawAllowDiscount =
      dto.allowDiscount !== undefined ? dto.allowDiscount : dto.allow_discount;
    const rawPromoDiscountPct =
      dto.promoDiscountPct !== undefined ? dto.promoDiscountPct : dto.promo_discount_pct;
    let normalizedPromoDiscountPct: number | null = null;
    if (rawPromoDiscountPct !== undefined && rawPromoDiscountPct !== null) {
      const pctNum = Number(rawPromoDiscountPct);
      if (!Number.isFinite(pctNum) || pctNum < 0 || pctNum >= 100) {
        throw new BadRequestException('El descuento promocional debe ser mayor a 0 y menor a 100%');
      }
      normalizedPromoDiscountPct = pctNum > 0 ? Math.round(pctNum * 100) / 100 : null;
    }

    const {
      trackInventory,
      attributes: _ignored,
      wholesale_price: _wp,
      wholesale_min_qty: _wmq,
      allowDiscount: _ad,
      allow_discount: _adSnake,
      promoDiscountPct: _pdp,
      promo_discount_pct: _pdpSnake,
      initialLotNumber,
      initialExpiryDate,
      laboratorio,
      laboratory,
      presentacion,
      presentation,
      principio_activo,
      activeIngredient,
      active_ingredient,
      list_price,
      min_stock,
      supplier_id,
      priceOverridden: rawPriceOverriddenCamel,
      price_overridden: rawPriceOverriddenSnake,
      pharmacyItemType: _rawPharmacyItemTypeCamel,
      pharmacy_item_type: _rawPharmacyItemTypeSnake,
      serviceKind: _rawServiceKind,
      componentsPricing: _rawComponentsPricing,
      comboPricingMode: _rawComboPricingMode,
      laborPrice: _rawLaborPrice,
      components: _rawComponents,
      ...productData
    } = dto as any;

    if (isPharmacy && type === 'PRODUCT') {
      productData.pharmacyItemType = resolvedPharmacyItemType;
    } else {
      productData.pharmacyItemType = null;
    }

    const requestedPriceOverridden =
      rawPriceOverriddenCamel !== undefined
        ? Boolean(rawPriceOverriddenCamel)
        : rawPriceOverriddenSnake !== undefined
          ? Boolean(rawPriceOverriddenSnake)
          : false;

    if (dto.listPrice !== undefined) productData.listPrice = dto.listPrice;
    if (dto.minStock !== undefined) productData.minStock = dto.minStock;
    if (dto.supplierId !== undefined) productData.supplierId = dto.supplierId;

    // 358a: Normalizar y validar garantía a nivel de producto (null = hereda de la categoría)
    if (dto.warrantyEnabled !== undefined) {
      productData.warrantyEnabled = dto.warrantyEnabled === null ? null : Boolean(dto.warrantyEnabled);
    }
    if (dto.warrantyDuration !== undefined) {
      productData.warrantyDuration = dto.warrantyDuration === null ? null : Number(dto.warrantyDuration);
    }
    if (dto.warrantyUnit !== undefined) {
      productData.warrantyUnit = normalizeWarrantyUnit(dto.warrantyUnit);
    }
    if (dto.warrantyTerms !== undefined) {
      productData.warrantyTerms = normalizeWarrantyTerms(dto.warrantyTerms);
    }
    if (dto.warrantyRequiresSerial !== undefined) {
      productData.warrantyRequiresSerial =
        dto.warrantyRequiresSerial === null ? null : Boolean(dto.warrantyRequiresSerial);
    }
    if (
      dto.warrantyEnabled !== undefined ||
      dto.warrantyDuration !== undefined ||
      dto.warrantyUnit !== undefined
    ) {
      const candidateResolved = resolveEffectiveWarranty(
        {
          warrantyEnabled: productData.warrantyEnabled ?? null,
          warrantyDuration: productData.warrantyDuration ?? null,
          warrantyUnit: productData.warrantyUnit ?? null,
          warrantyTerms: productData.warrantyTerms ?? null,
          warrantyRequiresSerial: productData.warrantyRequiresSerial ?? null,
        },
        category,
      );
      const rawWarrantyEnabled =
        productData.warrantyEnabled !== undefined && productData.warrantyEnabled !== null
          ? Boolean(productData.warrantyEnabled)
          : Boolean((category as any)?.warrantyEnabled);
      validateWarrantyConfig(
        {
          enabled: rawWarrantyEnabled,
          duration: rawWarrantyEnabled
            ? candidateResolved.duration
            : (productData.warrantyDuration ?? null),
          unit: rawWarrantyEnabled
            ? candidateResolved.unit
            : (productData.warrantyUnit ?? null),
        },
        'La garantía del producto',
      );
    }

    const createInclude = {
      category: true,
      supplier: { select: { id: true, name: true } },
      recipeComponents: {
        include: {
          componentProduct: {
            select: {
              id: true,
              name: true,
              unit: true,
              stock: true,
              reservedStock: true,
              trackStock: true,
              price: true,
              cost: true,
            },
          },
        },
      },
    } as const;

    const createPayload = {
      ...productData,
      price: resolvedPrice,
      ...(resolvedCostOverride !== undefined ? { cost: resolvedCostOverride } : {}),
      ...(resolvedMarkupOverride !== undefined ? { markupPct: resolvedMarkupOverride } : {}),
      priceOverridden: requestedPriceOverridden,
      wholesalePrice: rawWholesalePrice != null ? new Prisma.Decimal(rawWholesalePrice) : null,
      wholesaleMinQty: rawWholesaleMinQty != null ? new Prisma.Decimal(rawWholesaleMinQty) : null,
      allowDiscount: rawAllowDiscount !== undefined ? Boolean(rawAllowDiscount) : true,
      promoDiscountPct: normalizedPromoDiscountPct,
      unit,
      ...(dto.baseUnitName !== undefined && {
        baseUnitName: dto.baseUnitName ? dto.baseUnitName.trim() : null,
      }),
      type,
      serviceKind: resolvedServiceKind,
      componentsPricing: resolvedComponentsPricing,
      comboPricingMode: resolvedComboPricingMode,
      laborPrice: resolvedLaborPrice !== null ? new Prisma.Decimal(resolvedLaborPrice) : null,
      isRecipe: validatedCreateComponents.length > 0,
      trackStock,
      attributes: validatedAttributes,
      businessId,
    };

    const product =
      validatedCreateComponents.length > 0
        ? await this.prisma.$transaction(async (tx) => {
            const created = await tx.product.create({
              data: createPayload,
            });
            await tx.productComponent.createMany({
              data: validatedCreateComponents.map((c) => ({
                businessId,
                parentProductId: created.id,
                componentProductId: c.componentProductId,
                quantity: c.quantity,
              })),
            });
            return tx.product.findUniqueOrThrow({
              where: { id: created.id },
              include: createInclude,
            });
          })
        : await this.prisma.product.create({
            data: createPayload,
            include: createInclude,
          });

    const initialStock = Number(product.stock);
    let initialBatchId: string | null = null;

    const parsedInitialExpiryDate = parseAndValidateExpiryDate(dto.initialExpiryDate, {
      productName: product.name,
    });

    if (product.trackStock && initialStock > 0) {
      if (dto.tracksBatches) {
        const customBatch =
          dto.initialLotNumber || parsedInitialExpiryDate
            ? {
                batchNumber: dto.initialLotNumber?.trim() || 'INICIAL',
                expiryDate: parsedInitialExpiryDate,
              }
            : undefined;

        const batch = await this.batchesService.ensureInitialBatch(
          this.prisma,
          businessId,
          product.id,
          initialStock,
          product.cost != null ? Number(product.cost) : null,
          customBatch,
        );
        if (batch) {
          initialBatchId = batch.id;
        }
      }

      let resolvedUserId = userId;
      if (!resolvedUserId || resolvedUserId === 'system') {
        const fallbackUser = await this.prisma.user.findFirst({
          where: { businessId },
          select: { id: true },
        });
        resolvedUserId = fallbackUser?.id;
      }

      if (resolvedUserId) {
        await this.prisma.stockMovement.create({
          data: {
            businessId,
            productId: product.id,
            userId: resolvedUserId,
            type: StockMovementType.INITIAL,
            quantity: initialStock,
            stockBefore: 0,
            stockAfter: initialStock,
            cost: product.cost != null ? new Prisma.Decimal(product.cost.toString()) : null,
            concept: 'Stock inicial',
            batchId: initialBatchId,
          },
        });
      }
    }

    const activeFields = await this.prisma.productFieldDefinition.findMany({
      where: { businessId, isActive: true },
      select: { key: true },
    });
    const activeKeys = new Set(activeFields.map((f) => f.key));

    const batchInfo = initialBatchId
      ? {
          activeBatchCount: 1,
          nextExpiryDate: parsedInitialExpiryDate
            ? parsedInitialExpiryDate.toISOString().split('T')[0]
            : null,
        }
      : dto.tracksBatches
      ? { activeBatchCount: 0, nextExpiryDate: null }
      : undefined;

    const repCreate = await this.sharedCatalogService.replicateProductCreate(
      businessId,
      product.id,
      { userId },
    );
    const productForResponse = repCreate.sharedProductId
      ? { ...product, sharedProductId: repCreate.sharedProductId }
      : product;

    const formatted = this.filterActiveAttributes(
      productForResponse,
      activeKeys,
      undefined,
      business?.wholesaleEnabled,
    );

    return {
      ...formatted,
      ...(batchInfo || {}),
      ...(repCreate.warnings.length > 0 ? { sharedCatalogWarnings: repCreate.warnings } : {}),
    };
  }

  async update(
    id: string,
    dto: UpdateProductDto,
    businessId: string,
    userId?: string,
    userRole?: string,
  ) {
    const product = await this.prisma.product.findFirst({
      where: { id, businessId },
      include: {
        category: true,
        recipeComponents: {
          include: {
            componentProduct: {
              select: {
                id: true,
                name: true,
                unit: true,
                stock: true,
                reservedStock: true,
                trackStock: true,
                price: true,
                cost: true,
              },
            },
          },
        },
      },
    });
    if (!product) throw new NotFoundException("Producto no encontrado");

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        wholesaleEnabled: true,
        useListPrice: true,
        tracksBatches: true,
        industry: { select: { code: true } },
      },
    });
    const industryCode = business?.industry?.code;
    const isPharmacy = isPharmacyIndustry(industryCode);
    const useListPrice = Boolean(business?.useListPrice);

    // Normalizar atributos y alias en dto
    normalizePharmacyAttributes(dto);
    if (dto.listPrice === undefined && (dto as any).list_price !== undefined) {
      dto.listPrice = (dto as any).list_price;
    }
    if (dto.minStock === undefined && (dto as any).min_stock !== undefined) {
      dto.minStock = (dto as any).min_stock;
    }
    if (dto.supplierId === undefined && (dto as any).supplier_id !== undefined) {
      dto.supplierId = (dto as any).supplier_id;
    }

    let targetCategory: any = product.category;
    if (dto.categoryId !== undefined) {
      if (!dto.categoryId) {
        throw new BadRequestException("La categoría no puede estar vacía");
      }
      const category = await this.prisma.category.findFirst({
        where: { id: dto.categoryId, businessId, isActive: true },
      });
      if (!category) {
        throw new BadRequestException("La categoría especificada no existe o no pertenece a este negocio");
      }
      targetCategory = category;
    }

    const supplierId = dto.supplierId;
    let supplierBelongsToBiz = false;
    if (supplierId) {
      const supplier = await this.prisma.supplier.findFirst({
        where: { id: supplierId, businessId, isActive: true },
      });
      supplierBelongsToBiz = Boolean(supplier);
      if (!supplierBelongsToBiz && !isPharmacy) {
        throw new BadRequestException("El proveedor especificado no existe o no pertenece a este negocio");
      }
    }

    const incomingUpdateServiceKind: ServiceKind | null | undefined =
      dto.serviceKind !== undefined ? (dto.serviceKind ?? null) : undefined;
    const effectiveType =
      incomingUpdateServiceKind === 'SERVICE' || incomingUpdateServiceKind === 'COMBO'
        ? 'SERVICE'
        : (dto.type ?? (product as any).type ?? 'PRODUCT');
    const existingAttrsForPharmacy =
      product.attributes && typeof product.attributes === 'object' && !Array.isArray(product.attributes)
        ? (product.attributes as Record<string, any>)
        : {};

    // 373a: Resolver tipo de producto de farmacia al editar (MEDICINE | SUPPLY)
    let nextPharmacyItemType: PharmacyItemType | null = null;
    let switchedToMedicine = false;
    let shouldSanitizeSupplyAttrs = false;
    if (isPharmacy && effectiveType === 'PRODUCT') {
      const rawPharmacyType =
        dto.pharmacyItemType !== undefined
          ? dto.pharmacyItemType
          : (dto as any).pharmacy_item_type;
      const explicitType = parsePharmacyItemTypeOrThrow(rawPharmacyType);
      const currentType = ((product as any).pharmacyItemType as PharmacyItemType | null) ?? null;
      nextPharmacyItemType =
        explicitType ?? currentType ?? resolvePharmacyItemTypeForCategory(targetCategory);
      switchedToMedicine = currentType !== 'MEDICINE' && nextPharmacyItemType === 'MEDICINE';

      if (nextPharmacyItemType === 'SUPPLY') {
        shouldSanitizeSupplyAttrs = true;
        dto.attributes = applySupplyAttributesSanitization({
          ...existingAttrsForPharmacy,
          ...(dto.attributes && typeof dto.attributes === 'object' ? dto.attributes : {}),
        });
        delete (dto as any).principio_activo;
        delete (dto as any).activeIngredient;
        delete (dto as any).active_ingredient;
      }
    }

    validateProductUpdateForIndustry(industryCode, effectiveType, dto, supplierBelongsToBiz, {
      useListPrice,
      pharmacyItemType: nextPharmacyItemType,
      existingProduct: product,
      switchedToMedicine,
    });

    if (isPharmacy) {
      await this.ensurePharmacyFieldDefinitions(businessId);
    }

    if (dto.barcode && dto.barcode.trim() !== product.barcode) {
      const trimmedBarcode = dto.barcode.trim();
      const [existingProd, existingPres] = await Promise.all([
        this.prisma.product.findFirst({
          where: { businessId, barcode: trimmedBarcode, NOT: { id } },
          select: { id: true },
        }),
        this.prisma.productPresentation.findFirst({
          where: { businessId, barcode: trimmedBarcode },
          select: { id: true },
        }),
      ]);
      if (existingProd || existingPres) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'BARCODE_TAKEN',
          message: `El código de barras "${trimmedBarcode}" ya está registrado`,
        });
      }
      dto.barcode = trimmedBarcode;
    }

    let trackStock = dto.trackStock ?? dto.trackInventory;
    // 160d: si no viene type se mantiene el actual. Un SERVICE nunca controla stock propio.
    if (effectiveType === 'SERVICE') {
      trackStock = false;
    }
    if (product.isRecipe && trackStock === true) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        error: 'Unprocessable Entity',
        code: 'RECIPE_PARENT_TRACKS_STOCK',
        message: 'Un producto con receta no puede controlar inventario (trackStock debe ser false)',
      });
    }

    if (trackStock === false) {
      const usedInRecipe = await this.prisma.productComponent.findFirst({
        where: { componentProductId: id, businessId },
        include: { parentProduct: { select: { name: true } } },
      });
      if (usedInRecipe) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'RECIPE_COMPONENT_NOT_STOCKED',
          message: `El producto es componente del servicio "${usedInRecipe.parentProduct?.name}" y debe controlar inventario (trackStock = true)`,
        });
      }

      // 468b: No quitar control de inventario si el producto tiene existencia en otra bodega
      const otherWhStock = await this.prisma.posWarehouseStock.findFirst({
        where: {
          businessId,
          productId: id,
          quantity: { gt: 0 },
          warehouse: { isMain: false },
        },
        include: { warehouse: { select: { name: true } } },
      });
      if (otherWhStock) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'PRODUCT_HAS_WAREHOUSE_STOCK',
          message: `No podés quitar el control de inventario porque el producto tiene existencia en "${otherWhStock.warehouse.name}". Traspasá primero a la bodega principal.`,
        });
      }
    }

    if (dto.isActive === false && product.isActive === true) {
      // 468c: No desactivar producto (o padre de variantes) con existencia en otra bodega
      const productIdsToCheck = product.isVariantParent
        ? [
            product.id,
            ...(
              await this.prisma.product.findMany({
                where: { businessId, parentProductId: product.id },
                select: { id: true },
              })
            ).map((v) => v.id),
          ]
        : [product.id];
      const otherWhStock = await this.prisma.posWarehouseStock.findFirst({
        where: {
          businessId,
          productId: { in: productIdsToCheck },
          quantity: { gt: 0 },
          warehouse: { isMain: false },
        },
        include: { warehouse: { select: { name: true } } },
      });
      if (otherWhStock) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'PRODUCT_HAS_WAREHOUSE_STOCK',
          message: `No podés desactivar el producto porque tiene existencia en "${otherWhStock.warehouse.name}". Traspasá primero a la bodega principal.`,
        });
      }
    }

    if (dto.tracksBatches !== undefined) {
      if (dto.tracksBatches === true && !product.tracksBatches) {
        // 468b: No activar lotes si el producto tiene existencia en otra bodega
        const otherWhStock = await this.prisma.posWarehouseStock.findFirst({
          where: {
            businessId,
            productId: product.id,
            quantity: { gt: 0 },
            warehouse: { isMain: false },
          },
          include: { warehouse: { select: { name: true } } },
        });
        if (otherWhStock) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'PRODUCT_HAS_WAREHOUSE_STOCK',
            message: `No podés activar control de lotes mientras el producto tenga existencia en "${otherWhStock.warehouse.name}". Traspasá primero a la bodega principal.`,
          });
        }
      }
      if (dto.tracksBatches === false && product.tracksBatches) {
        const activeBatchesCount = await this.prisma.productBatch.count({
          where: { businessId, productId: product.id, quantity: { gt: 0 } },
        });
        if (activeBatchesCount > 0 && dto.confirm !== true) {
          throw new BadRequestException(
            'El producto tiene lotes con stock activo. Para desactivar el control de lotes envíe confirm: true',
          );
        }
      }
    }

    const rawAllowDiscount =
      dto.allowDiscount !== undefined ? dto.allowDiscount : dto.allow_discount;
    const rawPromoDiscountPct =
      dto.promoDiscountPct !== undefined ? dto.promoDiscountPct : dto.promo_discount_pct;

    const {
      trackInventory,
      attributes: incomingAttributes,
      wholesale_price: _wp,
      wholesale_min_qty: _wmq,
      allowDiscount: _ad,
      allow_discount: _adSnake,
      promoDiscountPct: _pdp,
      promo_discount_pct: _pdpSnake,
      confirm: _confirm,
      laboratorio,
      laboratory,
      presentacion,
      presentation,
      principio_activo,
      activeIngredient,
      active_ingredient,
      list_price,
      min_stock,
      supplier_id,
      stock: _rawStock,
      stockAdjustmentReason: rawStockAdjustmentReason,
      priceOverridden: rawPriceOverriddenCamel,
      price_overridden: rawPriceOverriddenSnake,
      pharmacyItemType: _rawUpdatePharmacyTypeCamel,
      pharmacy_item_type: _rawUpdatePharmacyTypeSnake,
      serviceKind: _rawUpdateServiceKind,
      componentsPricing: _rawUpdateComponentsPricing,
      comboPricingMode: _rawUpdateComboPricingMode,
      laborPrice: _rawUpdateLaborPrice,
      components: _rawUpdateComponents,
      ...updateData
    } = dto as any;

    // 380a: Resolver clasificación Servicio / Combo, validar componentes y calcular precio/costo en centavos
    let validatedUpdateComponents: {
      businessId: string;
      componentProductId: string;
      quantity: number;
    }[] | undefined;

    if (effectiveType === 'PRODUCT') {
      if (
        dto.type === 'PRODUCT' ||
        (product as any).serviceKind !== null
      ) {
        (updateData as any).serviceKind = null;
        (updateData as any).componentsPricing = null;
        (updateData as any).comboPricingMode = null;
        (updateData as any).laborPrice = null;
      }
      if (dto.components !== undefined) {
        if (dto.components.length > 0) {
          if (trackStock !== false && (trackStock === true || product.trackStock)) {
            throw new UnprocessableEntityException({
              statusCode: 422,
              error: 'Unprocessable Entity',
              code: 'RECIPE_PARENT_TRACKS_STOCK',
              message: 'El producto padre debe tener trackStock = false (no tiene stock propio)',
            });
          }
          const compVal = await this.validateRecipeComponentsInput(businessId, dto.components, id);
          validatedUpdateComponents = compVal.validatedData;
        } else {
          validatedUpdateComponents = [];
        }
      }
    } else {
      (updateData as any).type = 'SERVICE';
      const prevKind: ServiceKind | null =
        (product as any).serviceKind === 'SERVICE' || (product as any).serviceKind === 'COMBO'
          ? (product as any).serviceKind
          : null;
      const nextKind: ServiceKind =
        incomingUpdateServiceKind ??
        prevKind ??
        ((product.recipeComponents?.length || 0) > 0 || (dto.components?.length || 0) > 0
          ? 'COMBO'
          : 'SERVICE');

      let effectiveTotals = computeComponentsTotals(product.recipeComponents);
      let effectiveCompCount = product.recipeComponents?.length || 0;

      if (dto.components !== undefined) {
        if (nextKind === 'COMBO' && dto.components.length === 0) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'COMBO_REQUIRES_COMPONENTS',
            message: 'Un combo debe tener al menos un producto componente.',
          });
        }
        if (dto.components.length > 0) {
          const compVal = await this.validateRecipeComponentsInput(businessId, dto.components, id);
          validatedUpdateComponents = compVal.validatedData;
          effectiveTotals = compVal.totals;
          effectiveCompCount = compVal.validatedData.length;
        } else {
          validatedUpdateComponents = [];
          effectiveTotals = computeComponentsTotals([]);
          effectiveCompCount = 0;
        }
      } else if (nextKind === 'COMBO' && prevKind !== 'COMBO' && effectiveCompCount === 0) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'COMBO_REQUIRES_COMPONENTS',
          message: 'Un combo debe tener al menos un producto componente.',
        });
      }

      (updateData as any).serviceKind = nextKind;
      (updateData as any).cost = effectiveTotals.componentsCost;
      (updateData as any).markupPct = null;

      if (nextKind === 'SERVICE') {
        const nextComponentsPricing: ComponentsPricingMode =
          dto.componentsPricing ??
          (prevKind === 'SERVICE' ? ((product as any).componentsPricing as ComponentsPricingMode) : null) ??
          'INCLUDED';

        const rawPrevLabor =
          (product as any).laborPrice !== null && (product as any).laborPrice !== undefined
            ? Number((product as any).laborPrice)
            : Number(product.price ?? 0);

        let nextLaborPrice = fromCents(toCents(rawPrevLabor));
        if (dto.laborPrice !== undefined && dto.laborPrice !== null) {
          nextLaborPrice = fromCents(toCents(dto.laborPrice));
        } else if (
          dto.price !== undefined &&
          dto.price !== null &&
          nextComponentsPricing === 'INCLUDED'
        ) {
          nextLaborPrice = fromCents(toCents(dto.price));
        }

        (updateData as any).componentsPricing = nextComponentsPricing;
        (updateData as any).comboPricingMode = null;
        (updateData as any).laborPrice = new Prisma.Decimal(nextLaborPrice);

        const modeOrLaborOrCompsChanged =
          dto.serviceKind !== undefined ||
          dto.componentsPricing !== undefined ||
          dto.laborPrice !== undefined ||
          dto.components !== undefined ||
          dto.price !== undefined;

        if (nextComponentsPricing === 'CHARGED') {
          (updateData as any).price = fromCents(
            toCents(nextLaborPrice) + effectiveTotals.componentsPriceSumCents,
          );
        } else if (modeOrLaborOrCompsChanged) {
          // INCLUDED: precio al cliente es la mano de obra (nunca se recalcula solo por cambio de componentes)
          (updateData as any).price = nextLaborPrice;
        }
      } else {
        const nextComboMode: ComboPricingMode =
          dto.comboPricingMode ??
          (prevKind === 'COMBO' ? ((product as any).comboPricingMode as ComboPricingMode) : null) ??
          'FIXED';

        (updateData as any).componentsPricing = null;
        (updateData as any).comboPricingMode = nextComboMode;
        (updateData as any).laborPrice = null;

        if (nextComboMode === 'SUM') {
          (updateData as any).price = effectiveTotals.componentsPriceSum;
        } else if (dto.price !== undefined && dto.price !== null) {
          (updateData as any).price = fromCents(toCents(dto.price));
        }
      }
    }

    if (isPharmacy && effectiveType === 'PRODUCT') {
      if (
        dto.pharmacyItemType !== undefined ||
        (dto as any).pharmacy_item_type !== undefined ||
        (product as any).pharmacyItemType == null
      ) {
        (updateData as any).pharmacyItemType = nextPharmacyItemType;
      }
    }

    const requestedPriceOverridden =
      rawPriceOverriddenCamel !== undefined
        ? Boolean(rawPriceOverriddenCamel)
        : rawPriceOverriddenSnake !== undefined
          ? Boolean(rawPriceOverriddenSnake)
          : undefined;
    if (requestedPriceOverridden !== undefined) {
      (updateData as any).priceOverridden = requestedPriceOverridden;
    }

    if (rawAllowDiscount !== undefined) {
      (updateData as any).allowDiscount = Boolean(rawAllowDiscount);
    }
    if (rawPromoDiscountPct !== undefined) {
      if (rawPromoDiscountPct === null) {
        (updateData as any).promoDiscountPct = null;
      } else {
        const pctNum = Number(rawPromoDiscountPct);
        if (!Number.isFinite(pctNum) || pctNum < 0 || pctNum >= 100) {
          throw new BadRequestException('El descuento promocional debe ser mayor a 0 y menor a 100%');
        }
        (updateData as any).promoDiscountPct = pctNum > 0 ? Math.round(pctNum * 100) / 100 : null;
      }
    }

    if (dto.listPrice !== undefined) (updateData as any).listPrice = dto.listPrice;
    if (dto.baseUnitName !== undefined) {
      (updateData as any).baseUnitName = dto.baseUnitName ? dto.baseUnitName.trim() : null;
    }
    if (dto.minStock !== undefined) (updateData as any).minStock = dto.minStock;
    if (dto.supplierId !== undefined) (updateData as any).supplierId = dto.supplierId;

    // 358a: Normalizar y validar garantía a nivel de producto (null = hereda de la categoría)
    if (dto.warrantyEnabled !== undefined) {
      (updateData as any).warrantyEnabled =
        dto.warrantyEnabled === null ? null : Boolean(dto.warrantyEnabled);
    }
    if (dto.warrantyDuration !== undefined) {
      (updateData as any).warrantyDuration =
        dto.warrantyDuration === null ? null : Number(dto.warrantyDuration);
    }
    if (dto.warrantyUnit !== undefined) {
      (updateData as any).warrantyUnit = normalizeWarrantyUnit(dto.warrantyUnit);
    }
    if (dto.warrantyTerms !== undefined) {
      (updateData as any).warrantyTerms = normalizeWarrantyTerms(dto.warrantyTerms);
    }
    if (dto.warrantyRequiresSerial !== undefined) {
      (updateData as any).warrantyRequiresSerial =
        dto.warrantyRequiresSerial === null ? null : Boolean(dto.warrantyRequiresSerial);
    }
    if (
      dto.warrantyEnabled !== undefined ||
      dto.warrantyDuration !== undefined ||
      dto.warrantyUnit !== undefined
    ) {
      const nextProdDuration =
        dto.warrantyDuration !== undefined
          ? (updateData as any).warrantyDuration
          : (product as any).warrantyDuration;
      const nextProdUnit =
        dto.warrantyUnit !== undefined
          ? (updateData as any).warrantyUnit
          : (product as any).warrantyUnit;
      const candidateResolved = resolveEffectiveWarranty(
        {
          warrantyEnabled:
            dto.warrantyEnabled !== undefined
              ? (updateData as any).warrantyEnabled
              : (product as any).warrantyEnabled,
          warrantyDuration: nextProdDuration,
          warrantyUnit: nextProdUnit,
          warrantyTerms:
            dto.warrantyTerms !== undefined
              ? (updateData as any).warrantyTerms
              : (product as any).warrantyTerms,
          warrantyRequiresSerial:
            dto.warrantyRequiresSerial !== undefined
              ? (updateData as any).warrantyRequiresSerial
              : (product as any).warrantyRequiresSerial,
        },
        targetCategory,
      );
      const nextProdWarrantyEnabled =
        dto.warrantyEnabled !== undefined
          ? (updateData as any).warrantyEnabled
          : (product as any).warrantyEnabled;
      const rawWarrantyEnabled =
        nextProdWarrantyEnabled !== undefined && nextProdWarrantyEnabled !== null
          ? Boolean(nextProdWarrantyEnabled)
          : Boolean((targetCategory as any)?.warrantyEnabled);
      validateWarrantyConfig(
        {
          enabled: rawWarrantyEnabled,
          duration: rawWarrantyEnabled
            ? candidateResolved.duration
            : (nextProdDuration ?? null),
          unit: rawWarrantyEnabled
            ? candidateResolved.unit
            : (nextProdUnit ?? null),
        },
        'La garantía del producto',
      );
    }

    if (trackStock !== undefined) {
      (updateData as any).trackStock = trackStock;
    }
    if (product.isVariantParent) {
      (updateData as any).trackStock = false;
    }

    const rawWholesalePrice = dto.wholesalePrice !== undefined ? dto.wholesalePrice : dto.wholesale_price;
    const rawWholesaleMinQty = dto.wholesaleMinQty !== undefined ? dto.wholesaleMinQty : dto.wholesale_min_qty;

    let targetWholesalePrice = product.wholesalePrice != null ? Number(product.wholesalePrice) : null;
    let targetWholesaleMinQty = product.wholesaleMinQty != null ? Number(product.wholesaleMinQty) : null;
    if (rawWholesalePrice !== undefined) targetWholesalePrice = rawWholesalePrice;
    if (rawWholesaleMinQty !== undefined) targetWholesaleMinQty = rawWholesaleMinQty;

    if (rawWholesalePrice !== undefined || rawWholesaleMinQty !== undefined) {
      if (targetWholesalePrice === null && targetWholesaleMinQty === null) {
        (updateData as any).wholesalePrice = null;
        (updateData as any).wholesaleMinQty = null;
      } else if (targetWholesalePrice != null && targetWholesaleMinQty == null) {
        throw new BadRequestException('Si se especifica precio por mayor, la cantidad mínima es obligatoria');
      } else if (targetWholesaleMinQty != null && targetWholesalePrice == null) {
        throw new BadRequestException('Si se especifica cantidad mínima por mayor, el precio por mayor es obligatorio');
      } else if (targetWholesalePrice != null && targetWholesaleMinQty != null) {
        if (!business?.wholesaleEnabled) {
          throw new BadRequestException('La venta por mayor no está habilitada en este negocio');
        }
        if (targetWholesalePrice <= 0) {
          throw new BadRequestException('El precio por mayor debe ser mayor a 0');
        }
        if (targetWholesaleMinQty < 2) {
          throw new BadRequestException('La cantidad mínima para precio por mayor debe ser mayor o igual a 2');
        }
        const effectivePrice =
          (updateData as any).price !== undefined ? Number((updateData as any).price) : product.price;
        if (targetWholesalePrice >= effectivePrice) {
          throw new BadRequestException('El precio por mayor debe ser menor que el precio normal');
        }
        (updateData as any).wholesalePrice = new Prisma.Decimal(targetWholesalePrice);
        (updateData as any).wholesaleMinQty = new Prisma.Decimal(targetWholesaleMinQty);
      }
    }

    const currentUnit = (product.unit || 'UND').trim().toUpperCase();
    const effectiveUnit = (dto.unit || currentUnit).trim().toUpperCase();
    const unitDef = await this.unitsService.findByCode(businessId, effectiveUnit);
    if (dto.unit !== undefined) {
      // Si se cambia de unidad (o se envía una unidad que no existe / está desactivada y no era la que ya tenía el producto), rechazar.
      if (!unitDef || (!unitDef.isActive && effectiveUnit !== currentUnit)) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_UNIT',
          message: `La unidad de medida "${effectiveUnit}" no existe o está desactivada en este negocio.`,
        });
      }
      (updateData as any).unit = effectiveUnit;
    }
    const unitAllowsDecimals = unitDef?.allowsDecimals;
    let requestedStock: number | undefined;
    if (dto.stock !== undefined && dto.stock !== null) {
      if (product.isVariantParent && Number(dto.stock) !== Number(product.stock)) {
        assertNotVariantParent(product);
      }
      requestedStock = validateProductQuantity(effectiveUnit, dto.stock, dto.name || product.name, false, unitAllowsDecimals);
      dto.stock = requestedStock;
    }
    if (dto.minStock !== undefined && dto.minStock !== null) {
      dto.minStock = validateProductQuantity(effectiveUnit, dto.minStock, dto.name || product.name, false, unitAllowsDecimals);
      (updateData as any).minStock = dto.minStock;
    }
    if (dto.maxStock !== undefined && dto.maxStock !== null) {
      dto.maxStock = validateProductQuantity(effectiveUnit, dto.maxStock, dto.name || product.name, false, unitAllowsDecimals);
      (updateData as any).maxStock = dto.maxStock;
    }

    const effectiveAttributes = dto.attributes !== undefined ? dto.attributes : incomingAttributes;
    if (effectiveAttributes !== undefined || shouldSanitizeSupplyAttrs) {
      const existingAttrs =
        product.attributes && typeof product.attributes === 'object' && !Array.isArray(product.attributes)
          ? (product.attributes as Record<string, any>)
          : {};

      const attrsToValidate = shouldSanitizeSupplyAttrs
        ? applySupplyAttributesSanitization({
            ...existingAttrs,
            ...(effectiveAttributes && typeof effectiveAttributes === 'object' ? effectiveAttributes : {}),
          })
        : effectiveAttributes;

      const updateExemptRequiredKeys =
        isPharmacy && nextPharmacyItemType === 'SUPPLY'
          ? PHARMACY_CLINICAL_FIELD_KEYS
          : undefined;

      const validatedAttributes = await this.validateAttributes(
        businessId,
        attrsToValidate,
        existingAttrs,
        updateExemptRequiredKeys,
      );
      (updateData as any).attributes = validatedAttributes;
    }

    this.logger.log(`[update] id=${id} businessId=${businessId}`);
    const effectiveTracksBatches =
      dto.tracksBatches !== undefined ? dto.tracksBatches : product.tracksBatches;
    const isCurrentlyTracked = this.batchesService.isTracked(business, product);
    const willBeTracked = this.batchesService.isTracked(business, {
      tracksBatches: effectiveTracksBatches,
    });
    const isActivatingBatches = dto.tracksBatches === true && !product.tracksBatches;

    const updated = await this.prisma.$transaction(async (tx) => {
      let lockedStockBefore: number | null = null;
      let lockedStockDiff = 0;
      let lockedTrackStock = trackStock ?? product.trackStock;
      let lockedCost: Prisma.Decimal | null =
        product.cost != null ? new Prisma.Decimal(product.cost.toString()) : null;
      const txUpdateData: any = { ...updateData };

      const needsStockLock =
        (!product.isVariantParent && requestedStock !== undefined) || isActivatingBatches;

      if (needsStockLock) {
        const lockedRows = await tx.$queryRaw<
          Array<{ stock: Prisma.Decimal; trackStock: boolean; cost: Prisma.Decimal | null }>
        >`
          SELECT "stock", "trackStock", "cost"
          FROM "pos_products"
          WHERE "id" = ${id} AND "businessId" = ${businessId}
          FOR UPDATE
        `;
        if (!lockedRows.length) {
          throw new NotFoundException("Producto no encontrado");
        }
        lockedStockBefore = round3(Number(lockedRows[0].stock));
        lockedTrackStock = trackStock ?? lockedRows[0].trackStock;
        lockedCost =
          lockedRows[0].cost != null ? new Prisma.Decimal(lockedRows[0].cost.toString()) : null;

        if (!product.isVariantParent && requestedStock !== undefined) {
          lockedStockDiff = round3(requestedStock - lockedStockBefore);

          if (lockedStockDiff !== 0) {
            if (isCurrentlyTracked || willBeTracked) {
              throw new UnprocessableEntityException({
                statusCode: 422,
                error: 'Unprocessable Entity',
                code: 'BATCH_PRODUCT_DIRECT_STOCK_EDIT_FORBIDDEN',
                message:
                  'Este producto controla lotes. Para cambiar el stock usá Compras, Ajuste de inventario o Regularizar lotes.',
              });
            }

            if (!userId || !userId.trim() || userId === 'system') {
              throw new BadRequestException(
                'Se requiere un usuario autenticado para registrar el cambio de stock.',
              );
            }

            if (lockedStockDiff > 0) {
              txUpdateData.stock = { increment: lockedStockDiff };
            } else {
              txUpdateData.stock = { decrement: round3(Math.abs(lockedStockDiff)) };
            }
          }
        }
      }

      if (validatedUpdateComponents !== undefined) {
        await tx.productComponent.deleteMany({
          where: { parentProductId: id, businessId },
        });
        if (validatedUpdateComponents.length > 0) {
          await tx.productComponent.createMany({
            data: validatedUpdateComponents.map((c) => ({
              businessId,
              parentProductId: id,
              componentProductId: c.componentProductId,
              quantity: c.quantity,
            })),
          });
        }
        txUpdateData.isRecipe = validatedUpdateComponents.length > 0;
      }

      const saved = await tx.product.update({
        where: { id },
        data: txUpdateData,
        include: {
          category: true,
          supplier: { select: { id: true, name: true } },
          presentations: {
            where: { isActive: true, sellEnabled: true },
            orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          },
          recipeComponents: {
            include: {
              componentProduct: {
                select: {
                  id: true,
                  name: true,
                  unit: true,
                  stock: true,
                  reservedStock: true,
                  trackStock: true,
                  price: true,
                  cost: true,
                },
              },
            },
          },
        },
      });

      // 380a: Si cambió el precio base o costo de este producto, recalcular padres SERVICE/CHARGED y COMBO/SUM en la MISMA transacción
      const basePriceChanged = toCents(saved.price) !== toCents(product.price);
      const baseCostChanged =
        (saved.cost == null ? null : toCents(saved.cost)) !==
        (product.cost == null ? null : toCents(product.cost));
      if (basePriceChanged || baseCostChanged) {
        await recalculateDependentParentsForComponents(tx, businessId, [saved.id]);
      }

      if (isActivatingBatches && lockedStockBefore !== null && lockedStockBefore > 0 && saved.trackStock) {
        await this.batchesService.ensureInitialBatch(
          tx,
          businessId,
          product.id,
          lockedStockBefore,
          saved.cost != null ? Number(saved.cost) : null,
          undefined,
          {
            userId: userId && userId !== 'system' ? userId : undefined,
            recordMovement: true,
            concept: 'Activación de control de lotes (lote inicial)',
          },
        );
      }

      if (
        !product.isVariantParent &&
        lockedStockBefore !== null &&
        lockedStockDiff !== 0 &&
        lockedTrackStock
      ) {
        const stockAfter = round3(lockedStockBefore + lockedStockDiff);
        const adjustmentReason =
          typeof rawStockAdjustmentReason === 'string' && rawStockAdjustmentReason.trim()
            ? rawStockAdjustmentReason.trim()
            : 'Edición manual desde ficha de producto';

        const adjustment = await tx.inventoryAdjustment.create({
          data: {
            businessId,
            productId: product.id,
            type: InventoryAdjustmentType.CORRECTION,
            qtyDelta: lockedStockDiff,
            reason: adjustmentReason,
            notes: null,
            userId: userId!,
            approvedById: null,
            costAtTime: lockedCost,
          },
        });

        await tx.stockMovement.create({
          data: {
            businessId,
            productId: product.id,
            userId: userId!,
            type: StockMovementType.AJUSTE,
            quantity: lockedStockDiff,
            stockBefore: lockedStockBefore,
            stockAfter,
            cost: lockedCost,
            concept: adjustmentReason,
            reference: adjustment.id,
          },
        });

        await tx.posAuditLog.create({
          data: {
            businessId,
            userId: userId!,
            userRole: userRole || 'ENCARGADO',
            action: 'PRODUCT_STOCK_MANUAL_EDIT',
            entityType: 'Product',
            entityId: product.id,
            before: { stock: lockedStockBefore },
            after: { stock: stockAfter, qtyDelta: lockedStockDiff },
            reason: adjustmentReason,
          },
        });
      }

      if (product.isVariantParent) {
        // Heredar al conjunto de variantes: categoría, IVA, unidad, allowDiscount, estado activo (baja lógica o reactivación desde inactivo) y foto (solo si no tiene foto propia).
        // Precio, costo, código de barras, SKU y existencia NO se copian.
        const childSharedUpdate: Prisma.ProductUncheckedUpdateManyInput = {};
        if (dto.categoryId !== undefined) childSharedUpdate.categoryId = saved.categoryId;
        if (dto.taxable !== undefined) childSharedUpdate.taxable = saved.taxable;
        if (dto.taxIncluded !== undefined) childSharedUpdate.taxIncluded = saved.taxIncluded;
        if (dto.unit !== undefined) childSharedUpdate.unit = saved.unit;
        if (rawAllowDiscount !== undefined) childSharedUpdate.allowDiscount = saved.allowDiscount;
        // 358a: Propagar configuración de garantía del padre a todas sus variantes
        if (dto.warrantyEnabled !== undefined) childSharedUpdate.warrantyEnabled = saved.warrantyEnabled;
        if (dto.warrantyDuration !== undefined) childSharedUpdate.warrantyDuration = saved.warrantyDuration;
        if (dto.warrantyUnit !== undefined) childSharedUpdate.warrantyUnit = saved.warrantyUnit;
        if (dto.warrantyTerms !== undefined) childSharedUpdate.warrantyTerms = saved.warrantyTerms;
        if (dto.warrantyRequiresSerial !== undefined) {
          childSharedUpdate.warrantyRequiresSerial = saved.warrantyRequiresSerial;
        }
        if (
          isPharmacy &&
          (dto.pharmacyItemType !== undefined || (dto as any).pharmacy_item_type !== undefined)
        ) {
          (childSharedUpdate as any).pharmacyItemType = (saved as any).pharmacyItemType ?? null;
        }
        if (dto.isActive === false) {
          childSharedUpdate.isActive = false;
        } else if (!product.isActive && dto.isActive === true) {
          childSharedUpdate.isActive = true;
        }

        if (Object.keys(childSharedUpdate).length > 0) {
          await tx.product.updateMany({
            where: { businessId, parentProductId: id },
            data: childSharedUpdate,
          });
        }

        if (dto.imageUrl !== undefined) {
          const orImageConditions: Prisma.ProductWhereInput[] = [
            { imageUrl: null },
            { imageUrl: '' },
          ];
          if (product.imageUrl) {
            orImageConditions.push({ imageUrl: product.imageUrl });
          }
          await tx.product.updateMany({
            where: {
              businessId,
              parentProductId: id,
              OR: orImageConditions,
            },
            data: { imageUrl: saved.imageUrl },
          });
        }

        if (dto.name !== undefined && saved.name !== product.name) {
          const children = await tx.product.findMany({
            where: { businessId, parentProductId: id },
            select: { id: true, variantValues: true },
          });
          const axesOrder = Array.isArray(saved.variantAxes)
            ? (saved.variantAxes as any[]).map((k) => String(k))
            : [];
          for (const child of children) {
            const nextChildName = buildVariantName(
              saved.name,
              axesOrder,
              child.variantValues as Record<string, string> | null | undefined,
            );
            await tx.product.update({
              where: { id: child.id },
              data: { name: nextChildName },
            });
          }
        }
      }

      return saved;
    });

    const activeFields = await this.prisma.productFieldDefinition.findMany({
      where: { businessId, isActive: true },
      select: { key: true },
    });
    const activeKeys = new Set(activeFields.map((f) => f.key));

    let finalProduct: any = updated;
    let repWarnings: any[] = [];

    if (
      requestedPriceOverridden === false &&
      product.priceOverridden === true &&
      dto.price === undefined
    ) {
      const synced = await this.sharedCatalogService.syncProductPriceFromShared(
        businessId,
        updated.id,
      );
      if (synced) {
        finalProduct = await this.prisma.product.findUnique({
          where: { id: updated.id },
          include: {
            category: true,
            supplier: { select: { id: true, name: true } },
            presentations: {
              where: { isActive: true, sellEnabled: true },
              orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
            },
            recipeComponents: {
              include: {
                componentProduct: {
                  select: {
                    id: true,
                    name: true,
                    unit: true,
                    stock: true,
                    reservedStock: true,
                    trackStock: true,
                    price: true,
                    cost: true,
                  },
                },
              },
            },
          },
        });
      }
    }

    if (dto.isActive !== false) {
      const rep = await this.sharedCatalogService.replicateProductUpdate(
        businessId,
        updated.id,
        { userId },
      );
      repWarnings = rep.warnings;
    }

    const formatted = this.filterActiveAttributes(
      finalProduct,
      activeKeys,
      userRole,
      business?.wholesaleEnabled,
    );
    return repWarnings.length > 0
      ? { ...formatted, sharedCatalogWarnings: repWarnings }
      : formatted;
  }

  /**
   * 342a punto 4: Marcar o quitar precio propio (priceOverridden) en un producto compartido.
   * Al quitarlo (priceOverridden: false), vuelve a tomar el precio de la última edición compartida.
   */
  async setPriceOverride(
    id: string,
    businessId: string,
    body: {
      priceOverridden: boolean;
      price?: number;
      wholesalePrice?: number | null;
      wholesaleMinQty?: number | null;
    },
    userId?: string,
  ) {
    const dto: UpdateProductDto = {
      priceOverridden: Boolean(body.priceOverridden),
      ...(body.priceOverridden && body.price !== undefined ? { price: body.price } : {}),
      ...(body.priceOverridden && body.wholesalePrice !== undefined
        ? { wholesalePrice: body.wholesalePrice }
        : {}),
      ...(body.priceOverridden && body.wholesaleMinQty !== undefined
        ? { wholesaleMinQty: body.wholesaleMinQty }
        : {}),
    };
    return this.update(id, dto, businessId, userId);
  }

  async remove(id: string, businessId: string) {
    const product = await this.prisma.product.findFirst({
      where: { id, businessId },
      include: {
        category: true,
        recipeComponents: {
          include: {
            componentProduct: {
              select: {
                id: true,
                name: true,
                unit: true,
                stock: true,
                reservedStock: true,
                trackStock: true,
                price: true,
                cost: true,
              },
            },
          },
        },
      },
    });
    if (!product) throw new NotFoundException("Producto no encontrado");

    // 468b: No permitir eliminar producto (ni padre cuyas variantes tengan stock) si hay existencia en otra bodega
    const targetProdIds = [id];
    if (product.isVariantParent) {
      const variants = await this.prisma.product.findMany({
        where: { businessId, parentProductId: id },
        select: { id: true },
      });
      for (const v of variants) targetProdIds.push(v.id);
    }
    const otherWhStock = await this.prisma.posWarehouseStock.findFirst({
      where: {
        businessId,
        productId: { in: targetProdIds },
        quantity: { gt: 0 },
        warehouse: { isMain: false },
      },
      include: { warehouse: { select: { name: true } } },
    });
    if (otherWhStock) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'PRODUCT_HAS_WAREHOUSE_STOCK',
        message: `No podés eliminar este producto porque tiene existencia en "${otherWhStock.warehouse.name}". Traspasá primero todo a la bodega principal.`,
      });
    }

    const removed = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.product.update({
        where: { id },
        data: { isActive: false },
      });
      if (product.isVariantParent) {
        await tx.product.updateMany({
          where: { businessId, parentProductId: id },
          data: { isActive: false },
        });
      }
      return updated;
    });

    return this.mapProductWithInventory(removed);
  }

  async bulkUpdate(
    businessId: string,
    dto: BulkUpdateProductsDto,
    user: JwtPayload,
  ) {
    if (
      dto.productIds !== 'ALL_FILTERED' &&
      (!Array.isArray(dto.productIds) || dto.productIds.length === 0)
    ) {
      throw new BadRequestException('productIds debe ser un arreglo no vacío de IDs o "ALL_FILTERED"');
    }

    if (
      !dto.changes ||
      (dto.changes.taxable === undefined && dto.changes.markupPct === undefined)
    ) {
      throw new BadRequestException('Debe proporcionar al menos un cambio (taxable o markupPct)');
    }

    if (Array.isArray(dto.productIds) && dto.productIds.length > 1000) {
      throw new BadRequestException('El límite máximo por llamada es de 1,000 productos');
    }

    const dataToUpdate: Prisma.ProductUpdateManyMutationInput = {
      updatedAt: new Date(),
    };

    if (dto.changes.taxable !== undefined) {
      dataToUpdate.taxable = Boolean(dto.changes.taxable);
    }

    if (dto.changes.markupPct !== undefined) {
      dataToUpdate.markupPct = dto.changes.markupPct !== null ? Number(dto.changes.markupPct) : null;
    }

    return this.prisma.$transaction(async (tx) => {
      let where: Prisma.ProductWhereInput = { businessId };

      if (Array.isArray(dto.productIds)) {
        where.id = { in: dto.productIds };
      } else {
        // "ALL_FILTERED"
        if (dto.filters?.categoryId) {
          where.categoryId = dto.filters.categoryId;
        }
        if (dto.filters?.taxable !== undefined) {
          where.taxable = dto.filters.taxable;
        }
        if (dto.filters?.isActive !== undefined) {
          where.isActive = dto.filters.isActive;
        } else {
          where.isActive = true;
        }

        if (dto.filters?.search) {
          const activeFields = await tx.productFieldDefinition.findMany({
            where: { businessId, isActive: true },
            select: { key: true, searchable: true },
          });
          const searchableKeys = activeFields.filter((f) => f.searchable).map((f) => f.key);
          let matchingIds: string[] = [];
          if (searchableKeys.length > 0) {
            const safeKeys = searchableKeys.filter((k) => /^[a-z0-9_]+$/i.test(k));
            if (safeKeys.length > 0) {
              const accentSrc = 'áéíóúüñÁÉÍÓÚÜÑàèìòùÀÈÌÒÙâêîôûÂÊÎÔÛäëïöÄËÏÖ';
              const accentDst = 'aeiouunaeiouunaeiouaeiouaeiouaeiouaeioaeio';
              const orSql = safeKeys
                .map(
                  (k) =>
                    `translate(lower(COALESCE("attributes"->>'${k}', '')), '${accentSrc}', '${accentDst}') LIKE translate(lower($2), '${accentSrc}', '${accentDst}')`,
                )
                .join(' OR ');
              const matches: any[] = await tx.$queryRawUnsafe(
                `SELECT id FROM "pos_products" WHERE "businessId" = $1 AND (${orSql})`,
                businessId,
                `%${dto.filters.search}%`,
              );
              matchingIds = matches.map((m) => m.id);
            }
          }

          where.OR = [
            { name: { contains: dto.filters.search, mode: 'insensitive' } },
            { barcode: { contains: dto.filters.search, mode: 'insensitive' } },
            { sku: { contains: dto.filters.search, mode: 'insensitive' } },
            ...(matchingIds.length > 0 ? [{ id: { in: matchingIds } }] : []),
          ];
        }
      }

      // Validar tope de 1,000 productos
      const matched = await tx.product.findMany({
        where,
        select: { id: true },
        take: 1001,
      });

      if (matched.length > 1000) {
        throw new BadRequestException(
          'La selección excede el límite máximo de 1,000 productos por llamada. Por favor refine los filtros.',
        );
      }

      const idsToUpdate = matched.map((p) => p.id);

      if (idsToUpdate.length === 0) {
        return {
          success: true,
          updatedCount: 0,
          changes: dto.changes,
          message: 'No se encontraron productos que coincidan con los criterios.',
        };
      }

      const updateRes = await tx.product.updateMany({
        where: { id: { in: idsToUpdate }, businessId },
        data: dataToUpdate,
      });

      // Registro en auditoría
      await tx.posAuditLog.create({
        data: {
          businessId,
          userId: user.sub,
          userRole: user.role,
          action: 'PRODUCTOS_CAMBIO_MASIVO',
          entityType: 'Product',
          entityId: idsToUpdate.length === 1 ? idsToUpdate[0] : 'BULK',
          reason: `Actualización masiva de ${updateRes.count} producto(s)`,
          after: {
            count: updateRes.count,
            changes: dto.changes as any,
            selectionType: Array.isArray(dto.productIds) ? 'LIST' : 'ALL_FILTERED',
            filters: (dto.filters || null) as any,
            productIdsSample: idsToUpdate.slice(0, 50),
          },
        },
      });

      this.logger.log(
        `[bulkUpdate] businessId=${businessId} userId=${user.sub} updated=${updateRes.count} changes=${JSON.stringify(dto.changes)}`,
      );

      return {
        success: true,
        updatedCount: updateRes.count,
        changes: dto.changes,
        message: `Se actualizaron ${updateRes.count} producto(s) correctamente`,
      };
    });
  }

  async adjustStock(productId: string, dto: AdjustStockDto, userId: string, businessId: string) {
    return this.prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<Array<{ id: string; stock: Prisma.Decimal }>>`
        SELECT "id", "stock"
        FROM "pos_products"
        WHERE "id" = ${productId} AND "businessId" = ${businessId}
        FOR UPDATE
      `;
      if (!lockedRows.length) throw new NotFoundException("Producto no encontrado");

      const product = await tx.product.findFirst({ where: { id: productId, businessId } });
      if (!product) throw new NotFoundException("Producto no encontrado");
      assertNotVariantParent(product);

      const unitDef = await this.unitsService.findByCode(businessId, product.unit, tx);
      const qty = validateProductQuantity(product.unit, Math.abs(dto.quantity), product.name, false, unitDef?.allowsDecimals);
      const signedQty = dto.quantity < 0 ? -qty : qty;
      const currentStock = round3(Number(lockedRows[0].stock));
      const stockAfter = round3(currentStock + signedQty);
      if (stockAfter < 0) {
        throw new BadRequestException(
          `Stock insuficiente. Disponible: ${currentStock}, solicitado: ${Math.abs(dto.quantity)}`
        );
      }

      const business = await tx.business.findUnique({
        where: { id: businessId },
        select: { id: true, tracksBatches: true },
      });
      const isTracked = this.batchesService.isTracked(business, product);

      let adjustedBatchId: string | null = null;
      if (isTracked) {
        const res = await this.batchesService.adjust(tx, {
          businessId,
          productId,
          delta: signedQty,
        });
        if (res) adjustedBatchId = res.batchId;
      } else if (signedQty !== 0) {
        await tx.product.update({
          where: { id: productId },
          data: {
            stock: signedQty > 0 ? { increment: signedQty } : { decrement: round3(Math.abs(signedQty)) },
          },
        });
      }

      const movement = await tx.stockMovement.create({
        data: {
          businessId,
          productId,
          userId,
          type: dto.type,
          quantity: signedQty,
          stockBefore: currentStock,
          stockAfter,
          cost: dto.cost != null ? new Prisma.Decimal(dto.cost.toString()) : null,
          concept: dto.concept,
          reference: dto.reference,
          batchId: adjustedBatchId,
        },
      });

      this.logger.log(
        `[adjustStock] producto=${productId} antes=${currentStock} despues=${stockAfter} tipo=${dto.type}`
      );

      return { stockBefore: currentStock, stockAfter, movement };
    });
  }

  async getStockMovements(
    productId: string,
    businessId: string,
    filters?: {
      type?: string;
      from?: string;
      to?: string;
      warehouseId?: string;
      page?: number;
      limit?: number;
    },
  ) {
    const [product, business] = await Promise.all([
      this.prisma.product.findFirst({ where: { id: productId, businessId } }),
      this.prisma.business.findUnique({
        where: { id: businessId },
        select: { warehousesEnabled: true },
      }),
    ]);
    if (!product) throw new NotFoundException("Producto no encontrado");

    const warehousesEnabled = Boolean(business?.warehousesEnabled);
    const rawWarehouseFilter = filters?.warehouseId?.trim() || undefined;

    if (rawWarehouseFilter && !warehousesEnabled) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'WAREHOUSES_NOT_ENABLED',
        message: 'El módulo de bodegas no está activado para este negocio.',
      });
    }

    const where: any = { productId, businessId };
    if (filters?.type) where.type = filters.type;
    if (filters?.from || filters?.to) {
      where.createdAt = buildBusinessDateRangeFromToNow(filters.from, filters.to);
    }

    let mainWh: { id: string; name: string } | null = null;
    let selectedWarehouse: { id: string; name: string; isMain: boolean } | null = null;

    if (warehousesEnabled) {
      const warehouses = await this.prisma.posWarehouse.findMany({
        where: { businessId },
        select: { id: true, name: true, isMain: true },
      });
      mainWh = warehouses.find((w) => w.isMain) ?? null;

      if (rawWarehouseFilter) {
        if (
          rawWarehouseFilter.toUpperCase() === 'MAIN' ||
          (mainWh && rawWarehouseFilter === mainWh.id)
        ) {
          where.warehouseId = null;
          selectedWarehouse = mainWh
            ? { id: mainWh.id, name: mainWh.name, isMain: true }
            : { id: 'MAIN', name: 'Principal', isMain: true };
        } else {
          const target = warehouses.find((w) => w.id === rawWarehouseFilter);
          if (!target) {
            throw new NotFoundException({
              statusCode: 404,
              error: 'Not Found',
              code: 'WAREHOUSE_NOT_FOUND',
              message: 'Bodega no encontrada en este negocio.',
            });
          }
          where.warehouseId = target.id;
          selectedWarehouse = { id: target.id, name: target.name, isMain: false };
        }
      }
    }

    const page = Math.max(1, Number(filters?.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(filters?.limit) || 20));
    const skip = (page - 1) * limit;

    const [total, data] = await Promise.all([
      this.prisma.stockMovement.count({ where }),
      this.prisma.stockMovement.findMany({
        where,
        include: {
          user: { select: { id: true, name: true, email: true } },
          ...(warehousesEnabled
            ? { warehouse: { select: { id: true, name: true, isMain: true } } }
            : {}),
        },
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
    ]);

    return {
      product: {
        id: product.id,
        name: product.name,
        currentStock: Number(product.stock),
        unit: product.unit || 'UND',
        trackStock: product.trackStock,
      },
      ...(warehousesEnabled ? { selectedWarehouse } : {}),
      data: data.map((m: any) => ({
        ...m,
        typeLabel: getStockMovementTypeLabel(m.type),
        ...(warehousesEnabled
          ? {
              warehouseName: m.warehouse?.name ?? mainWh?.name ?? 'Principal',
              warehouseIsMain: m.warehouse ? Boolean(m.warehouse.isMain) : true,
            }
          : {}),
      })),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async getRecipeComponents(
    productId: string,
    businessId: string,
    tx?: Prisma.TransactionClient | PrismaService,
  ) {
    const db = tx || this.prisma;
    const product = await db.product.findFirst({
      where: { id: productId, businessId },
    });
    if (!product) {
      throw new NotFoundException('Producto no encontrado');
    }

    const components = await db.productComponent.findMany({
      where: { parentProductId: productId, businessId },
      include: {
        componentProduct: {
          select: {
            id: true,
            name: true,
            unit: true,
            stock: true,
            trackStock: true,
            price: true,
            cost: true,
          },
        },
      },
      orderBy: { createdAt: 'asc' },
    });

    return components.map((c) => ({
      id: c.id,
      productId: c.componentProductId,
      name: c.componentProduct.name,
      unit: c.componentProduct.unit || 'UND',
      currentStock: Number(c.componentProduct.stock),
      quantity: Number(c.quantity),
      price: c.componentProduct.price != null ? Number(c.componentProduct.price) : 0,
      cost: c.componentProduct.cost != null ? Number(c.componentProduct.cost) : null,
    }));
  }

  private async validateRecipeComponentsInput(
    businessId: string,
    incoming: RecipeComponentItemDto[],
    parentProductId?: string,
  ) {
    // Regla: no duplicados en la lista de componentes
    const seenIds = new Set<string>();
    for (const comp of incoming) {
      if (seenIds.has(comp.productId)) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'RECIPE_DUPLICATE_COMPONENT',
          message: `El componente "${comp.productId}" está duplicado en la lista`,
        });
      }
      seenIds.add(comp.productId);
    }

    // Regla: no auto-referencia
    if (parentProductId && seenIds.has(parentProductId)) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        error: 'Unprocessable Entity',
        code: 'RECIPE_SELF_REFERENCE',
        message: 'Un producto no puede ser componente de sí mismo',
      });
    }

    // Regla: el producto padre no puede ser componente de otra receta
    if (parentProductId) {
      const usedInOtherRecipe = await this.prisma.productComponent.findFirst({
        where: { componentProductId: parentProductId, businessId },
        include: { parentProduct: { select: { name: true } } },
      });
      if (usedInOtherRecipe) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'RECIPE_NESTED_NOT_ALLOWED',
          message: `El producto ya es componente de la receta "${usedInOtherRecipe.parentProduct?.name}". No se permiten recetas anidadas`,
        });
      }
    }

    const componentProducts = await this.prisma.product.findMany({
      where: {
        id: { in: Array.from(seenIds) },
        businessId,
      },
    });

    if (componentProducts.length !== seenIds.size) {
      throw new NotFoundException(
        'Uno o más productos componentes no fueron encontrados o pertenecen a otro negocio',
      );
    }

    const componentMap = new Map(componentProducts.map((p) => [p.id, p]));
    const validatedData: {
      businessId: string;
      componentProductId: string;
      quantity: number;
    }[] = [];

    for (const comp of incoming) {
      const compProd = componentMap.get(comp.productId)!;

      // Regla: los componentes deben tener trackStock = true (esto también bloquea servicios/combos)
      if (!compProd.trackStock || compProd.type === 'SERVICE') {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'RECIPE_COMPONENT_NOT_STOCKED',
          message: `El componente "${compProd.name}" no controla inventario (trackStock = false)`,
        });
      }

      if (compProd.isRecipe) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'RECIPE_NESTED_NOT_ALLOWED',
          message: `El componente "${compProd.name}" es una receta. No se permiten recetas anidadas`,
        });
      }

      if (!comp.quantity || comp.quantity <= 0) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_QUANTITY',
          message: `La cantidad del componente "${compProd.name}" debe ser mayor a 0`,
        });
      }

      const compUnitDef = await this.unitsService.findByCode(businessId, compProd.unit);
      const qty = validateProductQuantity(
        compProd.unit,
        comp.quantity,
        compProd.name,
        false,
        compUnitDef?.allowsDecimals,
      );
      if (qty <= 0) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_QUANTITY',
          message: `La cantidad del componente "${compProd.name}" debe ser mayor a 0`,
        });
      }

      validatedData.push({
        businessId,
        componentProductId: comp.productId,
        quantity: qty,
      });
    }

    const totals = computeComponentsTotals(
      validatedData.map((c) => ({
        quantity: c.quantity,
        componentProduct: componentMap.get(c.componentProductId),
      })),
    );

    return { validatedData, componentMap, totals };
  }

  async setRecipeComponents(
    productId: string,
    dto: SetRecipeComponentsDto,
    businessId: string,
    user: JwtPayload,
  ) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, businessId },
      include: {
        recipeComponents: true,
      },
    });
    if (!product) {
      throw new NotFoundException('Producto no encontrado');
    }

    const incoming = dto.components || [];

    // 380a: Un COMBO exige al menos 1 componente al modificar sus componentes
    if (incoming.length === 0 && (product as any).serviceKind === 'COMBO') {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'COMBO_REQUIRES_COMPONENTS',
        message: 'Un combo debe tener al menos un producto componente.',
      });
    }

    // Si viene lista vacía: quita la receta y pone isRecipe = false
    if (incoming.length === 0) {
      const prevComponents = product.recipeComponents.map((c) => ({
        productId: c.componentProductId,
        quantity: Number(c.quantity),
      }));

      await this.prisma.$transaction(async (tx) => {
        await tx.productComponent.deleteMany({
          where: { parentProductId: productId, businessId },
        });

        const clearUpdateData: Record<string, any> = { isRecipe: false };
        if ((product as any).serviceKind === 'SERVICE') {
          clearUpdateData.cost = 0;
          if ((product as any).componentsPricing === 'CHARGED') {
            clearUpdateData.price = fromCents(
              toCents((product as any).laborPrice ?? product.price ?? 0),
            );
          }
        }

        await tx.product.update({
          where: { id: productId },
          data: clearUpdateData,
        });

        await this.auditService.record(
          {
            businessId,
            userId: user.sub,
            userRole: user.role,
            action: 'RECIPE_UPDATED',
            entityType: 'PRODUCT',
            entityId: productId,
            before: {
              isRecipe: product.isRecipe,
              components: prevComponents,
            },
            after: {
              isRecipe: false,
              components: [],
            },
            reason: 'Receta eliminada / convertida a producto simple',
          },
          tx,
        );
      });

      return [];
    }

    // Regla: el padre debe tener trackStock = false (el servicio no tiene stock propio)
    if (product.trackStock) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        error: 'Unprocessable Entity',
        code: 'RECIPE_PARENT_TRACKS_STOCK',
        message: 'El producto padre debe tener trackStock = false (el servicio no tiene stock propio)',
      });
    }

    const { validatedData, componentMap, totals } = await this.validateRecipeComponentsInput(
      businessId,
      incoming,
      productId,
    );

    const prevComponents = product.recipeComponents.map((c) => ({
      productId: c.componentProductId,
      quantity: Number(c.quantity),
    }));

    // Calcular costo total de los componentes (COGS de la receta/combo)
    let computedRecipeCostSum = 0;
    let hasAllComponentCosts = validatedData.length > 0;
    for (const c of validatedData) {
      const compProd = componentMap.get(c.componentProductId);
      if (compProd && compProd.cost != null) {
        computedRecipeCostSum += Number(c.quantity) * Number(compProd.cost);
      } else {
        hasAllComponentCosts = false;
      }
    }
    const isServiceOrCombo =
      (product as any).serviceKind === 'SERVICE' || (product as any).serviceKind === 'COMBO';
    const syncedRecipeCost = isServiceOrCombo
      ? totals.componentsCost
      : hasAllComponentCosts
        ? Math.round(computedRecipeCostSum * 10000) / 10000
        : undefined;

    // 380a: Recalcular price en la misma transacción solo para SERVICE/CHARGED y COMBO/SUM
    let syncedRecipePrice: number | undefined;
    if (
      (product as any).serviceKind === 'SERVICE' &&
      (product as any).componentsPricing === 'CHARGED'
    ) {
      syncedRecipePrice = fromCents(
        toCents((product as any).laborPrice ?? 0) + totals.componentsPriceSumCents,
      );
    } else if (
      (product as any).serviceKind === 'COMBO' &&
      (product as any).comboPricingMode === 'SUM'
    ) {
      syncedRecipePrice = totals.componentsPriceSum;
    }

    const recipeRes = await this.prisma.$transaction(async (tx) => {
      // Reemplaza el conjunto completo
      await tx.productComponent.deleteMany({
        where: { parentProductId: productId, businessId },
      });

      await tx.productComponent.createMany({
        data: validatedData.map((c) => ({
          businessId,
          parentProductId: productId,
          componentProductId: c.componentProductId,
          quantity: c.quantity,
        })),
      });

      await tx.product.update({
        where: { id: productId },
        data: {
          isRecipe: true,
          ...(syncedRecipeCost !== undefined ? { cost: syncedRecipeCost } : {}),
          ...(syncedRecipePrice !== undefined ? { price: syncedRecipePrice } : {}),
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: user.sub,
          userRole: user.role,
          action: 'RECIPE_UPDATED',
          entityType: 'PRODUCT',
          entityId: productId,
          before: {
            isRecipe: product.isRecipe,
            components: prevComponents,
          },
          after: {
            isRecipe: true,
            components: validatedData.map((c) => ({
              productId: c.componentProductId,
              quantity: c.quantity,
            })),
          },
          reason: 'Componentes de receta actualizados',
        },
        tx,
      );

      return this.getRecipeComponents(productId, businessId, tx);
    });

    const repRecipe = await this.sharedCatalogService.replicateRecipeComponents(
      businessId,
      productId,
    );
    if (repRecipe.warnings.length > 0 && recipeRes && typeof recipeRes === 'object' && !Array.isArray(recipeRes)) {
      return { ...(recipeRes as any), sharedCatalogWarnings: repRecipe.warnings };
    }
    return recipeRes;
  }
}

