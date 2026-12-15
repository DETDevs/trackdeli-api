import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ConflictException,
  UnprocessableEntityException,
  Logger,
} from "@nestjs/common";
import { BusinessProductType, InventoryAdjustmentType, PosVertical, Prisma, ProductFieldDataType, StockMovementType, UserRole } from "@prisma/client";
import { PrismaService } from "../../../prisma/prisma.service";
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
import { isCostHiddenRole } from '../../../common/utils/user-hierarchy.util';
import { parseAndValidateExpiryDate } from '../../../common/utils/expiry-date.util';
import { computeMaxMakeable } from '../../../common/utils/recipe.util';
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
  }

  private mapProductWithInventory(
    product: any,
    twoStepSaleEnabled?: boolean,
    subtractReservedForCombo?: boolean,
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

    const stock = product.stock != null ? Number(product.stock) : 0;
    const mapped: any = {
      ...rest,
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

    const mapped = {
      ...this.mapProductWithInventory(
        product,
        isTwoStepEnabled,
        subtractReservedForCombo !== undefined ? subtractReservedForCombo : isTwoStepEnabled,
      ),
      attributes: filteredAttrs,
      presentations: Array.isArray(product.presentations)
        ? product.presentations.map((pr: any) =>
            formatPresentation(pr, userRole, product.stock != null ? Number(product.stock) : 0),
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

    if (isCostHiddenRole(userRole)) {
      delete mapped.cost;
      delete mapped.markupPct;
      delete mapped.markup_pct;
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
    },
    userRole?: string,
  ) {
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
        { presentations: { some: { isActive: true, barcode: { contains: filters.search, mode: "insensitive" } } } },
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
            where: { isActive: true },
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
      );
      if (filters?.groupVariants) {
        item.variants =
          p.isVariantParent && Array.isArray((p as any).variants)
            ? (p as any).variants.map((v: any) => ({
                ...formatVariantSummary(v, userRole),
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

  async findOne(id: string, businessId: string, userRole?: string) {
    const product = await this.prisma.product.findFirst({
      where: { id, businessId },
      include: {
        category: true,
        supplier: true,
        presentations: {
          where: { isActive: true },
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

  async findByBarcode(businessId: string, barcode: string, userRole?: string) {
    this.logger.log(`[findByBarcode] barcode=${barcode} businessId=${businessId}`);
    const trimmedBarcode = (barcode || '').trim();
    const product = await this.prisma.product.findFirst({
      where: { businessId, barcode: trimmedBarcode, isActive: true, isVariantParent: false },
      include: {
        category: true,
        presentations: {
          where: { isActive: true },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        },
        recipeComponents: {
          include: {
            componentProduct: { select: { id: true, name: true, unit: true, stock: true } },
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
          product: { isActive: true, isVariantParent: false },
        },
        include: {
          product: {
            include: {
              category: true,
              presentations: {
                where: { isActive: true },
                orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
              },
              recipeComponents: {
                include: {
                  componentProduct: { select: { id: true, name: true, unit: true, stock: true } },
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
    );

    if (matchedPresentation) {
      return {
        ...formattedProduct,
        presentation: formatPresentation(
          matchedPresentation,
          userRole,
          resolvedProduct.stock != null ? Number(resolvedProduct.stock) : 0,
        ),
      };
    }

    return formattedProduct;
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
    const createType: 'PRODUCT' | 'SERVICE' = dto.type ?? 'PRODUCT';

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
        if (rawWholesalePrice >= dto.price) {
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

    const product = await this.prisma.product.create({
      data: {
        ...productData,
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
        trackStock,
        attributes: validatedAttributes,
        businessId,
      },
      include: { category: true, supplier: { select: { id: true, name: true } } },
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
      include: { category: true },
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

    const effectiveType = dto.type ?? (product as any).type ?? 'PRODUCT';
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
    }

    if (dto.tracksBatches !== undefined) {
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
      ...updateData
    } = dto as any;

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
        const effectivePrice = dto.price !== undefined ? dto.price : product.price;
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

      const saved = await tx.product.update({
        where: { id },
        data: txUpdateData,
        include: {
          category: true,
          supplier: { select: { id: true, name: true } },
          presentations: {
            where: { isActive: true },
            orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          },
        },
      });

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
              where: { isActive: true },
              orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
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
      undefined,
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
      include: { category: true },
    });
    if (!product) throw new NotFoundException("Producto no encontrado");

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
      page?: number;
      limit?: number;
    },
  ) {
    const product = await this.prisma.product.findFirst({ where: { id: productId, businessId } });
    if (!product) throw new NotFoundException("Producto no encontrado");

    const where: any = { productId, businessId };
    if (filters?.type) where.type = filters.type;
    if (filters?.from || filters?.to) {
      where.createdAt = buildBusinessDateRangeFromToNow(filters.from, filters.to);
    }

    const page = Math.max(1, Number(filters?.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(filters?.limit) || 20));
    const skip = (page - 1) * limit;

    const [total, data] = await Promise.all([
      this.prisma.stockMovement.count({ where }),
      this.prisma.stockMovement.findMany({
        where,
        include: { user: { select: { id: true, name: true, email: true } } },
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
      data,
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

        await tx.product.update({
          where: { id: productId },
          data: { isRecipe: false },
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
    if (seenIds.has(productId)) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        error: 'Unprocessable Entity',
        code: 'RECIPE_SELF_REFERENCE',
        message: 'Un producto no puede ser componente de sí mismo',
      });
    }

    // Regla: un componente no puede ser otro que a su vez sea receta (un solo nivel, sin recetas anidadas)
    // También verificar que el producto padre no sea actualmente componente de otra receta
    const usedInOtherRecipe = await this.prisma.productComponent.findFirst({
      where: { componentProductId: productId, businessId },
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

    // Consultar todos los componentes de la base de datos pertenecientes al mismo businessId
    const componentProducts = await this.prisma.product.findMany({
      where: {
        id: { in: Array.from(seenIds) },
        businessId,
      },
    });

    if (componentProducts.length !== seenIds.size) {
      throw new NotFoundException('Uno o más productos componentes no fueron encontrados o pertenecen a otro negocio');
    }

    const componentMap = new Map(componentProducts.map((p) => [p.id, p]));

    // Validar cada componente
    const validatedData: { businessId: string; parentProductId: string; componentProductId: string; quantity: number }[] = [];

    for (const comp of incoming) {
      const compProd = componentMap.get(comp.productId)!;

      // Regla: los componentes deben tener trackStock = true
      if (!compProd.trackStock) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'RECIPE_COMPONENT_NOT_STOCKED',
          message: `El componente "${compProd.name}" no controla inventario (trackStock = false)`,
        });
      }

      // Regla: sin recetas anidadas
      if (compProd.isRecipe) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'RECIPE_NESTED_NOT_ALLOWED',
          message: `El componente "${compProd.name}" es una receta. No se permiten recetas anidadas`,
        });
      }

      // Regla: cantidad > 0. Si el componente es UND, la cantidad de la receta debe ser entera.
      if (!comp.quantity || comp.quantity <= 0) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_QUANTITY',
          message: `La cantidad del componente "${compProd.name}" debe ser mayor a 0`,
        });
      }

      const compUnitDef = await this.unitsService.findByCode(businessId, compProd.unit);
      const qty = validateProductQuantity(compProd.unit, comp.quantity, compProd.name, false, compUnitDef?.allowsDecimals);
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
        parentProductId: productId,
        componentProductId: comp.productId,
        quantity: qty,
      });
    }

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
    const syncedRecipeCost = hasAllComponentCosts
      ? Math.round(computedRecipeCostSum * 10000) / 10000
      : undefined;

    const recipeRes = await this.prisma.$transaction(async (tx) => {
      // Reemplaza el conjunto completo
      await tx.productComponent.deleteMany({
        where: { parentProductId: productId, businessId },
      });

      await tx.productComponent.createMany({
        data: validatedData,
      });

      await tx.product.update({
        where: { id: productId },
        data: {
          isRecipe: true,
          ...(syncedRecipeCost !== undefined ? { cost: syncedRecipeCost } : {}),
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

