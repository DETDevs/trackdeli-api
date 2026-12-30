import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import * as crypto from 'node:crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { touchOrganizationCatalogVersion } from '../../../common/utils/catalog-version.util';
import { AuditService } from '../audit/audit.service';

export interface SharedCatalogConflict {
  code: string;
  matchKeyType?: 'barcode' | 'sku';
  matchKey?: string;
  reason: string;
  products: Array<{
    businessId: string;
    businessName: string;
    productId: string;
    name: string;
    barcode: string | null;
    sku: string | null;
    price: number;
  }>;
}

export interface ReplicationWarning {
  businessId: string;
  businessName: string;
  code: string;
  message: string;
  details?: Record<string, any>;
}

export interface SharedCatalogActor {
  userId?: string;
  userRole?: string;
}

export function normalizeSharedNameKey(value?: string | null): string {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

function cleanCode(value?: string | null): string | null {
  const trimmed = typeof value === 'string' ? value.trim() : '';
  return trimmed.length > 0 ? trimmed : null;
}

function pricesDiffer(a: any, b: any): boolean {
  const pa = Math.round(Number(a.price ?? 0) * 100);
  const pb = Math.round(Number(b.price ?? 0) * 100);
  if (pa !== pb) return true;
  const wa = a.wholesalePrice != null ? Math.round(Number(a.wholesalePrice) * 100) : null;
  const wb = b.wholesalePrice != null ? Math.round(Number(b.wholesalePrice) * 100) : null;
  if (wa !== wb) return true;
  return false;
}

@Injectable()
export class SharedCatalogService {
  private readonly logger = new Logger(SharedCatalogService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  async getContext(businessId: string): Promise<{
    enabled: boolean;
    organizationId: string | null;
    organizationName: string | null;
    peerBusinesses: Array<{ id: string; name: string }>;
  }> {
    const biz = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        id: true,
        organizationId: true,
        organization: {
          select: {
            id: true,
            name: true,
            sharedCatalogEnabled: true,
          },
        },
      },
    });

    if (!biz?.organizationId || !biz.organization?.sharedCatalogEnabled) {
      return {
        enabled: false,
        organizationId: biz?.organizationId ?? null,
        organizationName: biz?.organization?.name ?? null,
        peerBusinesses: [],
      };
    }

    const peerBusinesses = await this.prisma.business.findMany({
      where: {
        organizationId: biz.organizationId,
        isActive: true,
        id: { not: businessId },
      },
      select: { id: true, name: true },
      orderBy: { createdAt: 'asc' },
    });

    return {
      enabled: true,
      organizationId: biz.organization.id,
      organizationName: biz.organization.name,
      peerBusinesses,
    };
  }

  /**
   * 342a punto 6: Con catálogo compartido activo, un CAJERO nunca puede crear ni editar productos/categorías.
   */
  async assertCanMutateCatalog(businessId: string, userRole?: string): Promise<void> {
    if (userRole !== UserRole.CAJERO) {
      return;
    }
    const ctx = await this.getContext(businessId);
    if (ctx.enabled) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'SHARED_CATALOG_FORBIDDEN_ROLE',
        message: 'Con el catálogo compartido activo, solo un dueño o encargado puede crear o editar productos.',
      });
    }
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 1. ACTIVACIÓN Y VISTA PREVIA (POST /superadmin/organizations/:id/shared-catalog)
  // ═══════════════════════════════════════════════════════════════════════════

  async activateSharedCatalog(
    organizationId: string,
    dryRun: boolean,
    actor?: SharedCatalogActor,
  ) {
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      include: {
        businesses: {
          where: { isActive: true },
          select: { id: true, name: true, createdAt: true },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!org) {
      throw new NotFoundException('Grupo no encontrado.');
    }

    const branches = org.businesses;
    const branchIds = branches.map((b) => b.id);
    const branchNameMap = new Map(branches.map((b) => [b.id, b.name]));

    if (branchIds.length === 0) {
      if (!dryRun) {
        await this.prisma.organization.update({
          where: { id: organizationId },
          data: { sharedCatalogEnabled: true },
        });
        await touchOrganizationCatalogVersion(this.prisma, organizationId).catch(() => {});
      }
      return {
        dryRun,
        organizationId,
        sharedCatalogEnabled: dryRun ? org.sharedCatalogEnabled : true,
        summary: {
          matchedProducts: 0,
          productsToCopy: 0,
          productsCopied: 0,
          matchedCategories: 0,
          categoriesToCopy: 0,
          categoriesCopied: 0,
          conflictsCount: 0,
        },
        matched: [],
        toCopy: [],
        conflicts: [],
      };
    }

    const [allCategories, allProducts] = await Promise.all([
      this.prisma.category.findMany({
        where: { businessId: { in: branchIds }, isActive: true },
        orderBy: [{ createdAt: 'asc' }],
      }),
      this.prisma.product.findMany({
        where: { businessId: { in: branchIds }, isActive: true },
        include: {
          presentations: { where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] },
          recipeComponents: true,
        },
        orderBy: [{ isVariantParent: 'desc' }, { createdAt: 'asc' }],
      }),
    ]);

    // ── A) Emparejar categorías por nombre normalizado (sin mayúsculas ni tildes) ──
    const categoriesByKey = new Map<string, typeof allCategories>();
    for (const cat of allCategories) {
      const key = normalizeSharedNameKey(cat.name);
      if (!key) continue;
      if (!categoriesByKey.has(key)) categoriesByKey.set(key, []);
      categoriesByKey.get(key)!.push(cat);
    }

    const catSharedIdByCatId = new Map<string, string>();
    const catCopiesPlanned: Array<{
      sharedCategoryId: string;
      source: (typeof allCategories)[number];
      targetBusinessId: string;
    }> = [];
    let matchedCategories = 0;

    for (const [, group] of categoriesByKey.entries()) {
      const existingShared = group.find((c) => c.sharedCategoryId)?.sharedCategoryId;
      const sharedCatId = existingShared || crypto.randomUUID();
      const branchesWithCat = new Set<string>();
      for (const cat of group) {
        catSharedIdByCatId.set(cat.id, sharedCatId);
        branchesWithCat.add(cat.businessId);
      }
      if (branchesWithCat.size > 1) {
        matchedCategories += 1;
      }
      const sourceCat = group[0];
      for (const bId of branchIds) {
        if (!branchesWithCat.has(bId)) {
          catCopiesPlanned.push({
            sharedCategoryId: sharedCatId,
            source: sourceCat,
            targetBusinessId: bId,
          });
        }
      }
    }

    // ── B) Emparejar productos por barcode y, si no tiene, por SKU ──
    // Índices de códigos existentes por sucursal para detectar colisiones cruzadas
    const barcodeIndexByBiz = new Map<string, Map<string, (typeof allProducts)[number]>>();
    const skuIndexByBiz = new Map<string, Map<string, (typeof allProducts)[number]>>();
    for (const bId of branchIds) {
      barcodeIndexByBiz.set(bId, new Map());
      skuIndexByBiz.set(bId, new Map());
    }
    for (const p of allProducts) {
      const bc = cleanCode(p.barcode);
      const sk = cleanCode(p.sku);
      if (bc) barcodeIndexByBiz.get(p.businessId)!.set(bc, p);
      if (sk) skuIndexByBiz.get(p.businessId)!.set(sk, p);
    }

    const matchBuckets = new Map<
      string,
      { keyType: 'barcode' | 'sku'; keyVal: string; items: (typeof allProducts)[number][] }
    >();
    const unkeyedProducts: (typeof allProducts)[number][] = [];

    for (const p of allProducts) {
      const bc = cleanCode(p.barcode);
      const sk = cleanCode(p.sku);
      if (bc) {
        const k = `bc:${bc}`;
        if (!matchBuckets.has(k)) matchBuckets.set(k, { keyType: 'barcode', keyVal: bc, items: [] });
        matchBuckets.get(k)!.items.push(p);
      } else if (sk) {
        const k = `sku:${sk}`;
        if (!matchBuckets.has(k)) matchBuckets.set(k, { keyType: 'sku', keyVal: sk, items: [] });
        matchBuckets.get(k)!.items.push(p);
      } else {
        unkeyedProducts.push(p);
      }
    }

    const conflicts: SharedCatalogConflict[] = [];
    const conflictedProductIds = new Set<string>();
    const matchedGroups: Array<{
      sharedProductId: string;
      keyType: 'barcode' | 'sku';
      keyVal: string;
      products: (typeof allProducts)[number][];
      pricesDiffer: boolean;
    }> = [];
    const uniqueSources: (typeof allProducts)[number][] = [];

    const toConflictProductInfo = (p: (typeof allProducts)[number]) => ({
      businessId: p.businessId,
      businessName: branchNameMap.get(p.businessId) || p.businessId,
      productId: p.id,
      name: p.name,
      barcode: cleanCode(p.barcode),
      sku: cleanCode(p.sku),
      price: Number(p.price),
    });

    for (const bucket of matchBuckets.values()) {
      if (bucket.items.length === 1) {
        uniqueSources.push(bucket.items[0]);
        continue;
      }

      // Verificar si todos tienen el mismo nombre normalizado
      const distinctNames = new Set(bucket.items.map((p) => normalizeSharedNameKey(p.name)));
      if (distinctNames.size > 1) {
        for (const p of bucket.items) conflictedProductIds.add(p.id);
        conflicts.push({
          code: 'SAME_CODE_DIFFERENT_NAME',
          matchKeyType: bucket.keyType,
          matchKey: bucket.keyVal,
          reason: `El ${bucket.keyType === 'barcode' ? 'código de barras' : 'SKU'} "${bucket.keyVal}" corresponde a productos con distinto nombre entre sucursales.`,
          products: bucket.items.map(toConflictProductInfo),
        });
        continue;
      }

      // Verificar colisión cruzada de SKU o barcode con otro producto distinto en alguna sucursal del grupo
      const bucketIds = new Set(bucket.items.map((p) => p.id));
      let crossConflictOther: (typeof allProducts)[number] | null = null;
      for (const p of bucket.items) {
        const bc = cleanCode(p.barcode);
        const sk = cleanCode(p.sku);
        for (const otherItem of bucket.items) {
          if (otherItem.businessId === p.businessId) continue;
          if (bc) {
            const clash = barcodeIndexByBiz.get(otherItem.businessId)?.get(bc);
            if (clash && !bucketIds.has(clash.id)) {
              crossConflictOther = clash;
              break;
            }
          }
          if (sk) {
            const clash = skuIndexByBiz.get(otherItem.businessId)?.get(sk);
            if (clash && !bucketIds.has(clash.id)) {
              crossConflictOther = clash;
              break;
            }
          }
        }
        if (crossConflictOther) break;
      }

      if (crossConflictOther) {
        for (const p of bucket.items) conflictedProductIds.add(p.id);
        conflictedProductIds.add(crossConflictOther.id);
        conflicts.push({
          code: 'CROSS_CODE_CONFLICT',
          matchKeyType: bucket.keyType,
          matchKey: bucket.keyVal,
          reason: `El producto "${bucket.items[0].name}" tiene un código que choca con otro producto distinto ("${crossConflictOther.name}") en otra sucursal.`,
          products: [...bucket.items, crossConflictOther].map(toConflictProductInfo),
        });
        continue;
      }

      const existingShared = bucket.items.find((p) => p.sharedProductId)?.sharedProductId;
      const sharedProductId = existingShared || crypto.randomUUID();
      const first = bucket.items[0];
      const anyPriceDiff = bucket.items.some((p) => pricesDiffer(first, p));

      matchedGroups.push({
        sharedProductId,
        keyType: bucket.keyType,
        keyVal: bucket.keyVal,
        products: bucket.items,
        pricesDiffer: anyPriceDiff,
      });
    }

    // Productos sin código de barras ni SKU: intentar emparejar si ya tenían sharedProductId, si no se tratan como únicos
    const unkeyedByShared = new Map<string, (typeof allProducts)[number][]>();
    for (const p of unkeyedProducts) {
      if (p.sharedProductId) {
        if (!unkeyedByShared.has(p.sharedProductId)) unkeyedByShared.set(p.sharedProductId, []);
        unkeyedByShared.get(p.sharedProductId)!.push(p);
      } else {
        uniqueSources.push(p);
      }
    }
    for (const [sharedId, items] of unkeyedByShared.entries()) {
      if (items.length > 1) {
        const first = items[0];
        matchedGroups.push({
          sharedProductId: sharedId,
          keyType: 'sku',
          keyVal: sharedId,
          products: items,
          pricesDiffer: items.some((p) => pricesDiffer(first, p)),
        });
      } else {
        uniqueSources.push(items[0]);
      }
    }

    // Planificar copias para:
    // 1) grupos emparejados que falten en alguna 3ra sucursal
    // 2) productos únicos (que existen en una sola sucursal) hacia las demás sucursales
    const copiesPlanned: Array<{
      sharedProductId: string;
      source: (typeof allProducts)[number];
      targetBusinessId: string;
    }> = [];

    const uniqueSharedIdByProdId = new Map<string, string>();
    const planCopyToTarget = (
      source: (typeof allProducts)[number],
      sharedProductId: string,
      targetBusinessId: string,
    ) => {
      if (conflictedProductIds.has(source.id)) return;
      const bc = cleanCode(source.barcode);
      const sk = cleanCode(source.sku);
      const clashBc = bc ? barcodeIndexByBiz.get(targetBusinessId)?.get(bc) : undefined;
      const clashSk = sk ? skuIndexByBiz.get(targetBusinessId)?.get(sk) : undefined;
      const clash = clashBc || clashSk;
      if (clash) {
        conflictedProductIds.add(source.id);
        conflicts.push({
          code: clashBc ? 'BARCODE_CONFLICT_IN_TARGET' : 'SKU_CONFLICT_IN_TARGET',
          matchKeyType: clashBc ? 'barcode' : 'sku',
          matchKey: (clashBc ? bc : sk)!,
          reason: `No se pudo copiar "${source.name}" a ${branchNameMap.get(targetBusinessId) || targetBusinessId} porque el ${clashBc ? 'código de barras' : 'SKU'} ya está usado por "${clash.name}".`,
          products: [toConflictProductInfo(source), toConflictProductInfo(clash)],
        });
        return;
      }
      copiesPlanned.push({ sharedProductId, source, targetBusinessId });
    };

    for (const mg of matchedGroups) {
      const presentBizIds = new Set(mg.products.map((p) => p.businessId));
      const source = mg.products[0];
      for (const bId of branchIds) {
        if (!presentBizIds.has(bId)) {
          planCopyToTarget(source, mg.sharedProductId, bId);
        }
      }
    }

    for (const source of uniqueSources) {
      if (conflictedProductIds.has(source.id)) continue;
      // Primero verificar si alguna sucursal destino tiene colisión de código/SKU
      const candidateTargets = branchIds.filter((bId) => bId !== source.businessId);
      const sharedProductId = source.sharedProductId || crypto.randomUUID();
      uniqueSharedIdByProdId.set(source.id, sharedProductId);
      for (const targetBId of candidateTargets) {
        planCopyToTarget(source, sharedProductId, targetBId);
      }
    }

    // Ordenar copias: padres/normales antes que variantes
    copiesPlanned.sort((a, b) => {
      const aChild = a.source.parentProductId ? 1 : 0;
      const bChild = b.source.parentProductId ? 1 : 0;
      return aChild - bChild;
    });

    if (dryRun) {
      return {
        dryRun: true,
        organizationId,
        sharedCatalogEnabled: org.sharedCatalogEnabled,
        summary: {
          matchedProducts: matchedGroups.length,
          productsToCopy: copiesPlanned.length,
          productsCopied: 0,
          matchedCategories,
          categoriesToCopy: catCopiesPlanned.length,
          categoriesCopied: 0,
          conflictsCount: conflicts.length,
        },
        matched: matchedGroups.map((g) => ({
          sharedProductId: g.sharedProductId,
          matchKeyType: g.keyType,
          matchKey: g.keyVal,
          name: g.products[0].name,
          pricesDiffer: g.pricesDiffer,
          branches: g.products.map((p) => ({
            businessId: p.businessId,
            businessName: branchNameMap.get(p.businessId) || p.businessId,
            productId: p.id,
            price: Number(p.price),
          })),
        })),
        toCopy: copiesPlanned.map((c) => ({
          sharedProductId: c.sharedProductId,
          productId: c.source.id,
          name: c.source.name,
          barcode: cleanCode(c.source.barcode),
          sku: cleanCode(c.source.sku),
          fromBusinessId: c.source.businessId,
          fromBusinessName: branchNameMap.get(c.source.businessId) || c.source.businessId,
          toBusinessId: c.targetBusinessId,
          toBusinessName: branchNameMap.get(c.targetBusinessId) || c.targetBusinessId,
        })),
        conflicts,
      };
    }

    // ── Ejecución real en transacciones cortas ──
    let categoriesCopied = 0;
    let productsCopied = 0;

    // 1) Vincular y copiar categorías
    await this.prisma.$transaction(
      async (tx) => {
        for (const [catId, sharedCatId] of catSharedIdByCatId.entries()) {
          await tx.category.update({
            where: { id: catId },
            data: { sharedCategoryId: sharedCatId },
          });
        }
        for (const item of catCopiesPlanned) {
          const exists = await tx.category.findFirst({
            where: {
              businessId: item.targetBusinessId,
              OR: [
                { sharedCategoryId: item.sharedCategoryId },
                { name: item.source.name },
              ],
            },
            select: { id: true },
          });
          if (!exists) {
            await tx.category.create({
              data: {
                businessId: item.targetBusinessId,
                name: item.source.name,
                description: item.source.description,
                color: item.source.color,
                icon: item.source.icon,
                sortOrder: item.source.sortOrder,
                warrantyEnabled: item.source.warrantyEnabled,
                warrantyDuration: item.source.warrantyDuration,
                warrantyUnit: item.source.warrantyUnit,
                warrantyTerms: item.source.warrantyTerms,
                warrantyRequiresSerial: item.source.warrantyRequiresSerial,
                isMedicineCategory: item.source.isMedicineCategory,
                isActive: true,
                sharedCategoryId: item.sharedCategoryId,
              },
            });
            categoriesCopied += 1;
          }
        }
      },
      { timeout: 20000 },
    );

    // Recargar mapa de categorías (businessId + sharedCategoryId -> categoryId)
    const updatedCats = await this.prisma.category.findMany({
      where: { businessId: { in: branchIds }, sharedCategoryId: { not: null } },
      select: { id: true, businessId: true, sharedCategoryId: true },
    });
    const peerCatLookup = new Map<string, string>();
    for (const c of updatedCats) {
      if (c.sharedCategoryId) {
        peerCatLookup.set(`${c.businessId}:${c.sharedCategoryId}`, c.id);
      }
    }

    // 2) Vincular productos emparejados y asignar sharedProductId a productos únicos no conflictuados
    const sourceProdSharedMap = new Map<string, string>();
    await this.prisma.$transaction(
      async (tx) => {
        for (const mg of matchedGroups) {
          for (const p of mg.products) {
            sourceProdSharedMap.set(p.id, mg.sharedProductId);
            await tx.product.update({
              where: { id: p.id },
              data: {
                sharedProductId: mg.sharedProductId,
                ...(mg.pricesDiffer ? { priceOverridden: true } : {}),
              },
            });
          }

          // Emparejar presentaciones de los productos emparejados por nombre normalizado
          const presByKey = new Map<string, Array<{ prod: (typeof allProducts)[number]; pres: any }>>();
          for (const p of mg.products) {
            for (const pr of p.presentations || []) {
              const pk = normalizeSharedNameKey(pr.name);
              if (!presByKey.has(pk)) presByKey.set(pk, []);
              presByKey.get(pk)!.push({ prod: p, pres: pr });
            }
          }
          for (const [, pGroup] of presByKey.entries()) {
            const sharedPresId =
              pGroup.find((x) => x.pres.sharedPresentationId)?.pres.sharedPresentationId ||
              crypto.randomUUID();
            const firstPres = pGroup[0].pres;
            const presDiff = pGroup.some((x) => pricesDiffer(firstPres, x.pres));
            for (const entry of pGroup) {
              await tx.productPresentation.update({
                where: { id: entry.pres.id },
                data: {
                  sharedPresentationId: sharedPresId,
                  ...(presDiff ? { priceOverridden: true } : {}),
                },
              });
            }
          }
        }

        for (const [prodId, sharedId] of uniqueSharedIdByProdId.entries()) {
          if (conflictedProductIds.has(prodId)) continue;
          sourceProdSharedMap.set(prodId, sharedId);
          await tx.product.update({
            where: { id: prodId },
            data: { sharedProductId: sharedId },
          });
          const src = uniqueSources.find((p) => p.id === prodId);
          for (const pr of src?.presentations || []) {
            if (!pr.sharedPresentationId) {
              const spId = crypto.randomUUID();
              pr.sharedPresentationId = spId;
              await tx.productPresentation.update({
                where: { id: pr.id },
                data: { sharedPresentationId: spId },
              });
            }
          }
        }
      },
      { timeout: 20000 },
    );

    // 3) Copiar productos faltantes por sucursal (transacciones cortas por producto)
    for (const copy of copiesPlanned) {
      if (conflictedProductIds.has(copy.source.id)) continue;
      try {
        await this.prisma.$transaction(async (tx) => {
          const already = await tx.product.findFirst({
            where: {
              businessId: copy.targetBusinessId,
              sharedProductId: copy.sharedProductId,
            },
            select: { id: true },
          });
          if (already) return;

          const srcSharedCatId = copy.source.categoryId
            ? catSharedIdByCatId.get(copy.source.categoryId) || null
            : null;
          const targetCategoryId = srcSharedCatId
            ? peerCatLookup.get(`${copy.targetBusinessId}:${srcSharedCatId}`) || null
            : null;

          let targetParentId: string | null = null;
          if (copy.source.parentProductId) {
            const parentSharedId = sourceProdSharedMap.get(copy.source.parentProductId);
            if (parentSharedId) {
              const peerParent = await tx.product.findFirst({
                where: {
                  businessId: copy.targetBusinessId,
                  sharedProductId: parentSharedId,
                },
                select: { id: true },
              });
              targetParentId = peerParent?.id || null;
            }
          }

          const created = await tx.product.create({
            data: {
              businessId: copy.targetBusinessId,
              categoryId: targetCategoryId,
              name: copy.source.name,
              description: copy.source.description,
              barcode: cleanCode(copy.source.barcode),
              sku: cleanCode(copy.source.sku),
              imageUrl: copy.source.imageUrl,
              price: copy.source.price,
              cost: copy.source.cost, // solo valor inicial al crear la réplica
              wholesalePrice: copy.source.wholesalePrice,
              wholesaleMinQty: copy.source.wholesaleMinQty,
              taxIncluded: copy.source.taxIncluded,
              listPrice: copy.source.listPrice,
              markupPct: copy.source.markupPct,
              taxable: copy.source.taxable,
              allowDiscount: copy.source.allowDiscount,
              promoDiscountPct: copy.source.promoDiscountPct,
              unit: copy.source.unit,
              baseUnitName: copy.source.baseUnitName,
              isRecipe: false, // se sincroniza aparte solo si todos los componentes existen
              type: copy.source.type,
              sendToKitchen: copy.source.sendToKitchen,
              trackStock: copy.source.trackStock,
              stock: new Prisma.Decimal(0),
              reservedStock: new Prisma.Decimal(0),
              minStock: copy.source.minStock,
              maxStock: copy.source.maxStock,
              tracksBatches: copy.source.tracksBatches,
              warrantyEnabled: copy.source.warrantyEnabled,
              warrantyDuration: copy.source.warrantyDuration,
              warrantyUnit: copy.source.warrantyUnit,
              warrantyTerms: copy.source.warrantyTerms,
              warrantyRequiresSerial: copy.source.warrantyRequiresSerial,
              pharmacyItemType: copy.source.pharmacyItemType,
              serviceKind: (copy.source as any).serviceKind ?? null,
              componentsPricing: (copy.source as any).componentsPricing ?? null,
              comboPricingMode: (copy.source as any).comboPricingMode ?? null,
              laborPrice: (copy.source as any).laborPrice ?? null,
              isActive: true,
              attributes: (copy.source.attributes ?? {}) as any,
              parentProductId: targetParentId,
              isVariantParent: copy.source.isVariantParent,
              variantAxes: copy.source.variantAxes ?? Prisma.JsonNull,
              variantValues: copy.source.variantValues ?? Prisma.JsonNull,
              sharedProductId: copy.sharedProductId,
              priceOverridden: false,
            },
          });

          // Copiar presentaciones activas del producto fuente
          for (const pr of copy.source.presentations || []) {
            const spId = pr.sharedPresentationId || crypto.randomUUID();
            const presBarcode = cleanCode(pr.barcode);
            let safeBarcode = presBarcode;
            if (presBarcode) {
              const taken = await tx.productPresentation.findFirst({
                where: { businessId: copy.targetBusinessId, barcode: presBarcode },
                select: { id: true },
              });
              if (taken) safeBarcode = null;
            }
            await tx.productPresentation.create({
              data: {
                businessId: copy.targetBusinessId,
                productId: created.id,
                name: pr.name,
                factor: pr.factor,
                price: pr.price,
                listPrice: pr.listPrice,
                wholesalePrice: pr.wholesalePrice,
                wholesaleMinQty: pr.wholesaleMinQty,
                barcode: safeBarcode,
                sku: cleanCode(pr.sku),
                cost: pr.cost,
                isDefaultPurchase: pr.isDefaultPurchase,
                sortOrder: pr.sortOrder,
                isActive: true,
                sellEnabled: pr.sellEnabled !== false,
                unitsPerParent: pr.unitsPerParent ?? null,
                sharedPresentationId: spId,
                priceOverridden: false,
              },
            });
          }

          productsCopied += 1;
        });
      } catch (err: any) {
        this.logger.warn(
          `[activateSharedCatalog] Conflicto copiando producto ${copy.source.id} a ${copy.targetBusinessId}: ${err.message}`,
        );
        conflicts.push({
          code: 'COPY_FAILED',
          reason: `No se pudo copiar "${copy.source.name}" a ${branchNameMap.get(copy.targetBusinessId) || copy.targetBusinessId}.`,
          products: [toConflictProductInfo(copy.source)],
        });
      }
    }

    // 4) Marcar shared_catalog_enabled = true en la organización
    await this.prisma.organization.update({
      where: { id: organizationId },
      data: { sharedCatalogEnabled: true },
    });
    await touchOrganizationCatalogVersion(this.prisma, organizationId).catch(() => {});

    await this.auditService.record({
      businessId: branchIds[0] || organizationId,
      userId: actor?.userId || 'system-superadmin',
      userRole: actor?.userRole || UserRole.SUPERADMIN,
      action: 'SHARED_CATALOG_ACTIVATED',
      entityType: 'Organization',
      entityId: organizationId,
      after: {
        organizationId,
        matchedProducts: matchedGroups.length,
        productsCopied,
        matchedCategories,
        categoriesCopied,
        conflictsCount: conflicts.length,
      },
      reason: 'Catálogo compartido activado para el grupo',
    });

    return {
      dryRun: false,
      organizationId,
      sharedCatalogEnabled: true,
      summary: {
        matchedProducts: matchedGroups.length,
        productsToCopy: copiesPlanned.length,
        productsCopied,
        matchedCategories,
        categoriesToCopy: catCopiesPlanned.length,
        categoriesCopied,
        conflictsCount: conflicts.length,
      },
      conflicts,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 2. REPLICACIÓN DE CATEGORÍAS
  // ═══════════════════════════════════════════════════════════════════════════

  async replicateCategoryUpsert(
    businessId: string,
    categoryId: string,
    actor?: SharedCatalogActor,
  ): Promise<{ replicated: boolean; warnings: ReplicationWarning[] }> {
    const ctx = await this.getContext(businessId);
    if (!ctx.enabled || ctx.peerBusinesses.length === 0) {
      return { replicated: false, warnings: [] };
    }

    let source = await this.prisma.category.findFirst({
      where: { id: categoryId, businessId },
    });
    if (!source) return { replicated: false, warnings: [] };

    if (!source.sharedCategoryId) {
      const newSharedId = crypto.randomUUID();
      source = await this.prisma.category.update({
        where: { id: source.id },
        data: { sharedCategoryId: newSharedId },
      });
    }

    const warnings: ReplicationWarning[] = [];
    for (const peer of ctx.peerBusinesses) {
      try {
        await this.prisma.$transaction(async (tx) => {
          const existing = await tx.category.findFirst({
            where: {
              businessId: peer.id,
              sharedCategoryId: source!.sharedCategoryId!,
            },
          });

          if (existing) {
            await tx.category.update({
              where: { id: existing.id },
              data: {
                name: source!.name,
                description: source!.description,
                color: source!.color,
                icon: source!.icon,
                sortOrder: source!.sortOrder,
                warrantyEnabled: source!.warrantyEnabled,
                warrantyDuration: source!.warrantyDuration,
                warrantyUnit: source!.warrantyUnit,
                warrantyTerms: source!.warrantyTerms,
                warrantyRequiresSerial: source!.warrantyRequiresSerial,
                isMedicineCategory: source!.isMedicineCategory,
              },
            });
            return;
          }

          // Buscar por nombre normalizado antes de crear
          const peerCats = await tx.category.findMany({
            where: { businessId: peer.id },
            select: { id: true, name: true, sharedCategoryId: true },
          });
          const normSrc = normalizeSharedNameKey(source!.name);
          const byName = peerCats.find((c) => normalizeSharedNameKey(c.name) === normSrc);
          if (byName) {
            if (!byName.sharedCategoryId) {
              await tx.category.update({
                where: { id: byName.id },
                data: {
                  sharedCategoryId: source!.sharedCategoryId!,
                  description: source!.description,
                  color: source!.color,
                  icon: source!.icon,
                  sortOrder: source!.sortOrder,
                  warrantyEnabled: source!.warrantyEnabled,
                  warrantyDuration: source!.warrantyDuration,
                  warrantyUnit: source!.warrantyUnit,
                  warrantyTerms: source!.warrantyTerms,
                  warrantyRequiresSerial: source!.warrantyRequiresSerial,
                  isMedicineCategory: source!.isMedicineCategory,
                },
              });
            }
            return;
          }

          await tx.category.create({
            data: {
              businessId: peer.id,
              name: source!.name,
              description: source!.description,
              color: source!.color,
              icon: source!.icon,
              sortOrder: source!.sortOrder,
              warrantyEnabled: source!.warrantyEnabled,
              warrantyDuration: source!.warrantyDuration,
              warrantyUnit: source!.warrantyUnit,
              warrantyTerms: source!.warrantyTerms,
              warrantyRequiresSerial: source!.warrantyRequiresSerial,
              isMedicineCategory: source!.isMedicineCategory,
              isActive: true,
              sharedCategoryId: source!.sharedCategoryId!,
            },
          });
        });
      } catch (err: any) {
        warnings.push({
          businessId: peer.id,
          businessName: peer.name,
          code: 'CATEGORY_REPLICATION_CONFLICT',
          message: `No se pudo replicar la categoría "${source.name}" a ${peer.name}.`,
        });
        await this.auditService.record({
          businessId: peer.id,
          userId: actor?.userId || 'system',
          userRole: actor?.userRole || UserRole.ENCARGADO,
          action: 'SHARED_CATALOG_REPLICATION_CONFLICT',
          entityType: 'Category',
          entityId: source.id,
          after: { sourceBusinessId: businessId, targetBusinessId: peer.id, error: err.message },
          reason: `Conflicto al replicar categoría "${source.name}"`,
        });
      }
    }

    return { replicated: true, warnings };
  }

  private async ensurePeerCategoryId(
    tx: Prisma.TransactionClient,
    peerBusinessId: string,
    sourceCategory: {
      id: string;
      name: string;
      description: string | null;
      color: string | null;
      icon: string | null;
      sortOrder: number;
      sharedCategoryId: string | null;
      warrantyEnabled?: boolean;
      warrantyDuration?: number | null;
      warrantyUnit?: string | null;
      warrantyTerms?: string | null;
      warrantyRequiresSerial?: boolean;
      isMedicineCategory?: boolean;
    } | null,
  ): Promise<string | null> {
    if (!sourceCategory) return null;
    let sharedCatId = sourceCategory.sharedCategoryId;
    if (!sharedCatId) {
      sharedCatId = crypto.randomUUID();
      await this.prisma.category.update({
        where: { id: sourceCategory.id },
        data: { sharedCategoryId: sharedCatId },
      });
    }

    const existing = await tx.category.findFirst({
      where: { businessId: peerBusinessId, sharedCategoryId: sharedCatId },
      select: { id: true },
    });
    if (existing) return existing.id;

    const peerCats = await tx.category.findMany({
      where: { businessId: peerBusinessId },
      select: { id: true, name: true, sharedCategoryId: true },
    });
    const norm = normalizeSharedNameKey(sourceCategory.name);
    const byName = peerCats.find((c) => normalizeSharedNameKey(c.name) === norm);
    if (byName) {
      if (!byName.sharedCategoryId) {
        await tx.category.update({
          where: { id: byName.id },
          data: { sharedCategoryId: sharedCatId },
        });
      }
      return byName.id;
    }

    const created = await tx.category.create({
      data: {
        businessId: peerBusinessId,
        name: sourceCategory.name,
        description: sourceCategory.description,
        color: sourceCategory.color,
        icon: sourceCategory.icon,
        sortOrder: sourceCategory.sortOrder,
        warrantyEnabled: sourceCategory.warrantyEnabled ?? false,
        warrantyDuration: sourceCategory.warrantyDuration ?? null,
        warrantyUnit: sourceCategory.warrantyUnit ?? null,
        warrantyTerms: sourceCategory.warrantyTerms ?? null,
        warrantyRequiresSerial: sourceCategory.warrantyRequiresSerial ?? false,
        isMedicineCategory: sourceCategory.isMedicineCategory ?? true,
        isActive: true,
        sharedCategoryId: sharedCatId,
      },
      select: { id: true },
    });
    return created.id;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 3. REPLICACIÓN DE PRODUCTOS (CREAR Y EDITAR)
  // ═══════════════════════════════════════════════════════════════════════════

  async replicateProductCreate(
    businessId: string,
    productId: string,
    actor?: SharedCatalogActor,
  ): Promise<{ replicated: boolean; sharedProductId: string | null; warnings: ReplicationWarning[] }> {
    const ctx = await this.getContext(businessId);
    if (!ctx.enabled) {
      return { replicated: false, sharedProductId: null, warnings: [] };
    }

    let source = await this.prisma.product.findFirst({
      where: { id: productId, businessId },
      include: {
        category: true,
        presentations: { where: { isActive: true }, orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] },
        parentProduct: { select: { id: true, sharedProductId: true } },
        recipeComponents: {
          include: {
            componentProduct: { select: { id: true, name: true, sharedProductId: true } },
          },
        },
      },
    });
    if (!source) return { replicated: false, sharedProductId: null, warnings: [] };

    // Garantizar sharedProductId en origen
    if (!source.sharedProductId) {
      const newSharedId = crypto.randomUUID();
      await this.prisma.product.update({
        where: { id: source.id },
        data: { sharedProductId: newSharedId },
      });
      source.sharedProductId = newSharedId;
    }

    // Garantizar sharedPresentationId en presentaciones de origen
    for (const pr of source.presentations) {
      if (!pr.sharedPresentationId) {
        const spId = crypto.randomUUID();
        await this.prisma.productPresentation.update({
          where: { id: pr.id },
          data: { sharedPresentationId: spId },
        });
        pr.sharedPresentationId = spId;
      }
    }

    // Si es variante, asegurar que el padre esté replicado primero
    if (source.parentProductId) {
      await this.replicateProductCreate(businessId, source.parentProductId, actor);
      const refreshedParent = await this.prisma.product.findUnique({
        where: { id: source.parentProductId },
        select: { id: true, sharedProductId: true },
      });
      source.parentProduct = refreshedParent;
    }

    if (ctx.peerBusinesses.length === 0) {
      return { replicated: true, sharedProductId: source.sharedProductId, warnings: [] };
    }

    const warnings: ReplicationWarning[] = [];
    const srcBarcode = cleanCode(source.barcode);
    const srcSku = cleanCode(source.sku);

    for (const peer of ctx.peerBusinesses) {
      try {
        await this.prisma.$transaction(async (tx) => {
          const existingReplica = await tx.product.findFirst({
            where: { businessId: peer.id, sharedProductId: source!.sharedProductId! },
            select: { id: true },
          });
          if (existingReplica) return;

          // Verificar conflicto de barcode o SKU con producto no vinculado en destino
          if (srcBarcode) {
            const clash = await tx.product.findFirst({
              where: { businessId: peer.id, barcode: srcBarcode },
              select: { id: true, name: true },
            });
            if (clash) {
              const w: ReplicationWarning = {
                businessId: peer.id,
                businessName: peer.name,
                code: 'BARCODE_CONFLICT_IN_TARGET',
                message: `No se replicó "${source!.name}" a ${peer.name}: el código de barras "${srcBarcode}" ya lo usa "${clash.name}".`,
                details: { barcode: srcBarcode, existingProductId: clash.id, existingProductName: clash.name },
              };
              warnings.push(w);
              await this.auditService.record(
                {
                  businessId: peer.id,
                  userId: actor?.userId || 'system',
                  userRole: actor?.userRole || UserRole.ENCARGADO,
                  action: 'SHARED_CATALOG_REPLICATION_CONFLICT',
                  entityType: 'Product',
                  entityId: source!.id,
                  after: {
                    sourceBusinessId: businessId,
                    targetBusinessId: peer.id,
                    conflictCode: w.code,
                    barcode: srcBarcode,
                    sourceProductName: source!.name,
                    existingProductId: clash.id,
                    existingProductName: clash.name,
                  },
                  reason: w.message,
                },
                tx as any,
              );
              return;
            }
          }

          if (srcSku) {
            const clash = await tx.product.findFirst({
              where: { businessId: peer.id, sku: srcSku },
              select: { id: true, name: true },
            });
            if (clash) {
              const w: ReplicationWarning = {
                businessId: peer.id,
                businessName: peer.name,
                code: 'SKU_CONFLICT_IN_TARGET',
                message: `No se replicó "${source!.name}" a ${peer.name}: el SKU "${srcSku}" ya lo usa "${clash.name}".`,
                details: { sku: srcSku, existingProductId: clash.id, existingProductName: clash.name },
              };
              warnings.push(w);
              await this.auditService.record(
                {
                  businessId: peer.id,
                  userId: actor?.userId || 'system',
                  userRole: actor?.userRole || UserRole.ENCARGADO,
                  action: 'SHARED_CATALOG_REPLICATION_CONFLICT',
                  entityType: 'Product',
                  entityId: source!.id,
                  after: {
                    sourceBusinessId: businessId,
                    targetBusinessId: peer.id,
                    conflictCode: w.code,
                    sku: srcSku,
                    sourceProductName: source!.name,
                    existingProductId: clash.id,
                    existingProductName: clash.name,
                  },
                  reason: w.message,
                },
                tx as any,
              );
              return;
            }
          }

          const targetCategoryId = await this.ensurePeerCategoryId(tx, peer.id, source!.category);

          let targetParentId: string | null = null;
          if (source!.parentProduct?.sharedProductId) {
            const peerParent = await tx.product.findFirst({
              where: {
                businessId: peer.id,
                sharedProductId: source!.parentProduct.sharedProductId,
              },
              select: { id: true },
            });
            targetParentId = peerParent?.id || null;
          }

          // Verificar si la receta se puede replicar (todos los componentes deben tener réplica en destino)
          let replicateRecipe = false;
          const peerRecipeRows: Array<{ componentProductId: string; quantity: Prisma.Decimal }> = [];
          if (source!.isRecipe && source!.recipeComponents.length > 0) {
            let allFound = true;
            for (const comp of source!.recipeComponents) {
              const compSharedId = comp.componentProduct?.sharedProductId;
              if (!compSharedId) {
                allFound = false;
                break;
              }
              const peerComp = await tx.product.findFirst({
                where: { businessId: peer.id, sharedProductId: compSharedId },
                select: { id: true },
              });
              if (!peerComp) {
                allFound = false;
                break;
              }
              peerRecipeRows.push({
                componentProductId: peerComp.id,
                quantity: comp.quantity,
              });
            }
            if (allFound) {
              replicateRecipe = true;
            } else {
              warnings.push({
                businessId: peer.id,
                businessName: peer.name,
                code: 'RECIPE_COMPONENTS_MISSING_IN_TARGET',
                message: `El producto "${source!.name}" se creó en ${peer.name} sin receta porque faltan componentes replicados en esa sucursal.`,
              });
            }
          }

          const createdPeer = await tx.product.create({
            data: {
              businessId: peer.id,
              categoryId: targetCategoryId,
              name: source!.name,
              description: source!.description,
              barcode: srcBarcode,
              sku: srcSku,
              imageUrl: source!.imageUrl,
              price: source!.price,
              cost: source!.cost, // valor inicial al crear la réplica
              wholesalePrice: source!.wholesalePrice,
              wholesaleMinQty: source!.wholesaleMinQty,
              taxIncluded: source!.taxIncluded,
              listPrice: source!.listPrice,
              markupPct: source!.markupPct,
              taxable: source!.taxable,
              allowDiscount: source!.allowDiscount,
              promoDiscountPct: source!.promoDiscountPct,
              unit: source!.unit,
              baseUnitName: source!.baseUnitName,
              isRecipe: replicateRecipe,
              type: source!.type,
              sendToKitchen: source!.sendToKitchen,
              trackStock: source!.trackStock,
              stock: new Prisma.Decimal(0),
              reservedStock: new Prisma.Decimal(0),
              minStock: source!.minStock,
              maxStock: source!.maxStock,
              tracksBatches: source!.tracksBatches,
              warrantyEnabled: source!.warrantyEnabled,
              warrantyDuration: source!.warrantyDuration,
              warrantyUnit: source!.warrantyUnit,
              warrantyTerms: source!.warrantyTerms,
              warrantyRequiresSerial: source!.warrantyRequiresSerial,
              pharmacyItemType: source!.pharmacyItemType,
              serviceKind: (source as any).serviceKind ?? null,
              componentsPricing: (source as any).componentsPricing ?? null,
              comboPricingMode: (source as any).comboPricingMode ?? null,
              laborPrice: (source as any).laborPrice ?? null,
              isActive: true,
              attributes: (source!.attributes ?? {}) as any,
              parentProductId: targetParentId,
              isVariantParent: source!.isVariantParent,
              variantAxes: source!.variantAxes ?? Prisma.JsonNull,
              variantValues: source!.variantValues ?? Prisma.JsonNull,
              sharedProductId: source!.sharedProductId!,
              priceOverridden: false,
            },
          });

          if (replicateRecipe && peerRecipeRows.length > 0) {
            await tx.productComponent.createMany({
              data: peerRecipeRows.map((r) => ({
                businessId: peer.id,
                parentProductId: createdPeer.id,
                componentProductId: r.componentProductId,
                quantity: r.quantity,
              })),
            });
          }

          for (const pr of source!.presentations) {
            const pBarcode = cleanCode(pr.barcode);
            let safePresBarcode = pBarcode;
            if (pBarcode) {
              const taken = await tx.productPresentation.findFirst({
                where: { businessId: peer.id, barcode: pBarcode },
                select: { id: true },
              });
              if (taken) {
                safePresBarcode = null;
                warnings.push({
                  businessId: peer.id,
                  businessName: peer.name,
                  code: 'PRESENTATION_BARCODE_CONFLICT',
                  message: `La presentación "${pr.name}" se replicó en ${peer.name} sin código de barras porque "${pBarcode}" ya estaba en uso.`,
                });
              }
            }
            await tx.productPresentation.create({
              data: {
                businessId: peer.id,
                productId: createdPeer.id,
                name: pr.name,
                factor: pr.factor,
                price: pr.price,
                listPrice: pr.listPrice,
                wholesalePrice: pr.wholesalePrice,
                wholesaleMinQty: pr.wholesaleMinQty,
                barcode: safePresBarcode,
                sku: cleanCode(pr.sku),
                cost: pr.cost,
                isDefaultPurchase: pr.isDefaultPurchase,
                sortOrder: pr.sortOrder,
                isActive: true,
                sellEnabled: pr.sellEnabled !== false,
                unitsPerParent: pr.unitsPerParent ?? null,
                sharedPresentationId: pr.sharedPresentationId!,
                priceOverridden: false,
              },
            });
          }
        });
      } catch (err: any) {
        this.logger.warn(
          `[replicateProductCreate] Error replicando producto ${source.id} a ${peer.id}: ${err.message}`,
        );
        warnings.push({
          businessId: peer.id,
          businessName: peer.name,
          code: 'PRODUCT_REPLICATION_ERROR',
          message: `No se pudo replicar "${source.name}" a ${peer.name}.`,
        });
      }
    }

    return { replicated: true, sharedProductId: source.sharedProductId, warnings };
  }

  async replicateProductUpdate(
    businessId: string,
    productId: string,
    actor?: SharedCatalogActor,
  ): Promise<{ replicated: boolean; warnings: ReplicationWarning[] }> {
    const ctx = await this.getContext(businessId);
    if (!ctx.enabled || ctx.peerBusinesses.length === 0) {
      return { replicated: false, warnings: [] };
    }

    const source = await this.prisma.product.findFirst({
      where: { id: productId, businessId },
      include: { category: true },
    });
    // Si el producto no está vinculado (ej. conflicto previo), no tocar otras sucursales
    if (!source || !source.sharedProductId) {
      return { replicated: false, warnings: [] };
    }

    const warnings: ReplicationWarning[] = [];
    const srcBarcode = cleanCode(source.barcode);
    const srcSku = cleanCode(source.sku);
    // Solo replicar precio si la sucursal que edita NO tiene precio propio marcado
    const canPropagatePrice = !source.priceOverridden;

    for (const peer of ctx.peerBusinesses) {
      try {
        await this.prisma.$transaction(async (tx) => {
          const peerProd = await tx.product.findFirst({
            where: { businessId: peer.id, sharedProductId: source.sharedProductId! },
          });
          if (!peerProd) return;

          // Verificar conflicto de barcode o SKU contra OTRO producto en destino
          let nextBarcode: string | null | undefined = srcBarcode;
          if (srcBarcode && srcBarcode !== peerProd.barcode) {
            const clash = await tx.product.findFirst({
              where: { businessId: peer.id, barcode: srcBarcode, id: { not: peerProd.id } },
              select: { id: true, name: true },
            });
            if (clash) {
              const w: ReplicationWarning = {
                businessId: peer.id,
                businessName: peer.name,
                code: 'BARCODE_CONFLICT_IN_TARGET',
                message: `No se actualizó el código de barras de "${source.name}" en ${peer.name} porque "${srcBarcode}" ya lo usa "${clash.name}".`,
                details: { barcode: srcBarcode, existingProductId: clash.id, existingProductName: clash.name },
              };
              warnings.push(w);
              await this.auditService.record(
                {
                  businessId: peer.id,
                  userId: actor?.userId || 'system',
                  userRole: actor?.userRole || UserRole.ENCARGADO,
                  action: 'SHARED_CATALOG_REPLICATION_CONFLICT',
                  entityType: 'Product',
                  entityId: source.id,
                  after: {
                    sourceBusinessId: businessId,
                    targetBusinessId: peer.id,
                    conflictCode: w.code,
                    barcode: srcBarcode,
                    existingProductId: clash.id,
                  },
                  reason: w.message,
                },
                tx as any,
              );
              nextBarcode = undefined;
            }
          }

          let nextSku: string | null | undefined = srcSku;
          if (srcSku && srcSku !== peerProd.sku) {
            const clash = await tx.product.findFirst({
              where: { businessId: peer.id, sku: srcSku, id: { not: peerProd.id } },
              select: { id: true, name: true },
            });
            if (clash) {
              const w: ReplicationWarning = {
                businessId: peer.id,
                businessName: peer.name,
                code: 'SKU_CONFLICT_IN_TARGET',
                message: `No se actualizó el SKU de "${source.name}" en ${peer.name} porque "${srcSku}" ya lo usa "${clash.name}".`,
                details: { sku: srcSku, existingProductId: clash.id, existingProductName: clash.name },
              };
              warnings.push(w);
              await this.auditService.record(
                {
                  businessId: peer.id,
                  userId: actor?.userId || 'system',
                  userRole: actor?.userRole || UserRole.ENCARGADO,
                  action: 'SHARED_CATALOG_REPLICATION_CONFLICT',
                  entityType: 'Product',
                  entityId: source.id,
                  after: {
                    sourceBusinessId: businessId,
                    targetBusinessId: peer.id,
                    conflictCode: w.code,
                    sku: srcSku,
                    existingProductId: clash.id,
                  },
                  reason: w.message,
                },
                tx as any,
              );
              nextSku = undefined;
            }
          }

          // 468c: No cambiar a SERVICE en una sucursal si la réplica tiene existencia en bodegas secundarias
          let effectivePeerType = source.type;
          if (source.type === 'SERVICE' && peerProd.type !== 'SERVICE') {
            const peerWhStock = await tx.posWarehouseStock.findFirst({
              where: {
                businessId: peer.id,
                productId: peerProd.id,
                quantity: { gt: 0 },
                warehouse: { isMain: false },
              },
              include: { warehouse: { select: { name: true } } },
            });
            if (peerWhStock) {
              effectivePeerType = peerProd.type;
              warnings.push({
                businessId: peer.id,
                businessName: peer.name,
                code: 'PRODUCT_HAS_WAREHOUSE_STOCK',
                message: `No se cambió "${source.name}" a servicio en ${peer.name} porque tiene existencia en "${peerWhStock.warehouse.name}".`,
              });
            }
          }

          const targetCategoryId = await this.ensurePeerCategoryId(tx, peer.id, source.category);
          const updateData: Prisma.ProductUncheckedUpdateInput = {
            name: source.name,
            description: source.description,
            categoryId: targetCategoryId,
            ...(nextBarcode !== undefined ? { barcode: nextBarcode } : {}),
            ...(nextSku !== undefined ? { sku: nextSku } : {}),
            imageUrl: source.imageUrl,
            unit: source.unit,
            baseUnitName: source.baseUnitName,
            type: effectivePeerType,
            sendToKitchen: source.sendToKitchen,
            taxIncluded: source.taxIncluded,
            taxable: source.taxable,
            allowDiscount: source.allowDiscount,
            promoDiscountPct: source.promoDiscountPct,
            warrantyEnabled: source.warrantyEnabled,
            warrantyDuration: source.warrantyDuration,
            warrantyUnit: source.warrantyUnit,
            warrantyTerms: source.warrantyTerms,
            warrantyRequiresSerial: source.warrantyRequiresSerial,
            pharmacyItemType: source.pharmacyItemType,
            serviceKind: (source as any).serviceKind ?? null,
            componentsPricing: (source as any).componentsPricing ?? null,
            comboPricingMode: (source as any).comboPricingMode ?? null,
            laborPrice: (source as any).laborPrice ?? null,
            attributes: (source.attributes ?? {}) as any,
            variantAxes: source.variantAxes ?? Prisma.JsonNull,
            variantValues: source.variantValues ?? Prisma.JsonNull,
          };

          // Precio: solo si el origen no es precio propio Y el destino no tiene price_overridden = true
          if (canPropagatePrice && !peerProd.priceOverridden) {
            updateData.price = source.price;
            updateData.wholesalePrice = source.wholesalePrice;
            updateData.wholesaleMinQty = source.wholesaleMinQty;
            updateData.listPrice = source.listPrice;
            updateData.markupPct = source.markupPct;
          }

          // Nunca replicar stock, reservedStock, cost ni desactivación (isActive)
          await tx.product.update({
            where: { id: peerProd.id },
            data: updateData,
          });
        });
      } catch (err: any) {
        this.logger.warn(
          `[replicateProductUpdate] Error replicando edición de ${source.id} a ${peer.id}: ${err.message}`,
        );
        warnings.push({
          businessId: peer.id,
          businessName: peer.name,
          code: 'PRODUCT_REPLICATION_ERROR',
          message: `No se pudo replicar la edición de "${source.name}" a ${peer.name}.`,
        });
      }
    }

    return { replicated: true, warnings };
  }

  /**
   * 342a punto 4: Al quitar price_overridden en un producto, vuelve a tomar el precio
   * de la última edición compartida (par más reciente con price_overridden = false).
   */
  async syncProductPriceFromShared(businessId: string, productId: string): Promise<boolean> {
    const ctx = await this.getContext(businessId);
    if (!ctx.enabled || ctx.peerBusinesses.length === 0) return false;

    const current = await this.prisma.product.findFirst({
      where: { id: productId, businessId },
      select: { id: true, sharedProductId: true },
    });
    if (!current?.sharedProductId) return false;

    const peerIds = ctx.peerBusinesses.map((p) => p.id);
    const refPeer =
      (await this.prisma.product.findFirst({
        where: {
          businessId: { in: peerIds },
          sharedProductId: current.sharedProductId,
          priceOverridden: false,
        },
        orderBy: { updatedAt: 'desc' },
      })) ||
      (await this.prisma.product.findFirst({
        where: {
          businessId: { in: peerIds },
          sharedProductId: current.sharedProductId,
        },
        orderBy: { updatedAt: 'desc' },
      }));

    if (!refPeer) return false;

    await this.prisma.product.update({
      where: { id: current.id },
      data: {
        price: refPeer.price,
        wholesalePrice: refPeer.wholesalePrice,
        wholesaleMinQty: refPeer.wholesaleMinQty,
        listPrice: refPeer.listPrice,
        markupPct: refPeer.markupPct,
        priceOverridden: false,
      },
    });
    return true;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 4. REPLICACIÓN DE PRESENTACIONES (FORMAS DE VENTA)
  // ═══════════════════════════════════════════════════════════════════════════

  async replicatePresentationUpsert(
    businessId: string,
    productId: string,
    presentationId: string,
    actor?: SharedCatalogActor,
  ): Promise<{ replicated: boolean; warnings: ReplicationWarning[] }> {
    const ctx = await this.getContext(businessId);
    if (!ctx.enabled || ctx.peerBusinesses.length === 0) {
      return { replicated: false, warnings: [] };
    }

    const sourceProd = await this.prisma.product.findFirst({
      where: { id: productId, businessId },
      select: { id: true, name: true, sharedProductId: true },
    });
    if (!sourceProd?.sharedProductId) return { replicated: false, warnings: [] };

    let sourcePres = await this.prisma.productPresentation.findFirst({
      where: { id: presentationId, productId, businessId },
    });
    if (!sourcePres) return { replicated: false, warnings: [] };

    if (!sourcePres.sharedPresentationId) {
      const spId = crypto.randomUUID();
      sourcePres = await this.prisma.productPresentation.update({
        where: { id: sourcePres.id },
        data: { sharedPresentationId: spId },
      });
    }

    const warnings: ReplicationWarning[] = [];
    const presBarcode = cleanCode(sourcePres.barcode);
    const canPropagatePrice = !sourcePres.priceOverridden;

    for (const peer of ctx.peerBusinesses) {
      try {
        await this.prisma.$transaction(async (tx) => {
          const peerProd = await tx.product.findFirst({
            where: { businessId: peer.id, sharedProductId: sourceProd.sharedProductId! },
            select: { id: true },
          });
          if (!peerProd) return;

          const existingPeerPres = await tx.productPresentation.findFirst({
            where: {
              productId: peerProd.id,
              sharedPresentationId: sourcePres!.sharedPresentationId!,
            },
          });

          let safeBarcode: string | null | undefined = presBarcode;
          if (presBarcode && presBarcode !== existingPeerPres?.barcode) {
            const taken = await tx.productPresentation.findFirst({
              where: {
                businessId: peer.id,
                barcode: presBarcode,
                ...(existingPeerPres ? { id: { not: existingPeerPres.id } } : {}),
              },
              select: { id: true },
            });
            if (taken) {
              safeBarcode = existingPeerPres ? undefined : null;
              warnings.push({
                businessId: peer.id,
                businessName: peer.name,
                code: 'PRESENTATION_BARCODE_CONFLICT',
                message: `El código de barras "${presBarcode}" de la presentación "${sourcePres!.name}" ya está usado en ${peer.name}.`,
              });
            }
          }

          if (existingPeerPres) {
            const updateData: Prisma.ProductPresentationUncheckedUpdateInput = {
              name: sourcePres!.name,
              factor: sourcePres!.factor,
              ...(safeBarcode !== undefined ? { barcode: safeBarcode } : {}),
              sku: cleanCode(sourcePres!.sku),
              isDefaultPurchase: sourcePres!.isDefaultPurchase,
              sortOrder: sourcePres!.sortOrder,
              sellEnabled: sourcePres!.sellEnabled !== false,
              unitsPerParent: sourcePres!.unitsPerParent ?? null,
            };
            if (canPropagatePrice && !existingPeerPres.priceOverridden) {
              updateData.price = sourcePres!.price;
              updateData.listPrice = sourcePres!.listPrice;
              updateData.wholesalePrice = sourcePres!.wholesalePrice;
              updateData.wholesaleMinQty = sourcePres!.wholesaleMinQty;
            }
            await tx.productPresentation.update({
              where: { id: existingPeerPres.id },
              data: updateData,
            });
          } else {
            await tx.productPresentation.create({
              data: {
                businessId: peer.id,
                productId: peerProd.id,
                name: sourcePres!.name,
                factor: sourcePres!.factor,
                price: sourcePres!.price,
                listPrice: sourcePres!.listPrice,
                wholesalePrice: sourcePres!.wholesalePrice,
                wholesaleMinQty: sourcePres!.wholesaleMinQty,
                barcode: safeBarcode ?? null,
                sku: cleanCode(sourcePres!.sku),
                cost: sourcePres!.cost, // valor inicial al crear la réplica
                isDefaultPurchase: sourcePres!.isDefaultPurchase,
                sortOrder: sourcePres!.sortOrder,
                sellEnabled: sourcePres!.sellEnabled !== false,
                unitsPerParent: sourcePres!.unitsPerParent ?? null,
                isActive: true,
                sharedPresentationId: sourcePres!.sharedPresentationId!,
                priceOverridden: false,
              },
            });
          }
        });
      } catch (err: any) {
        warnings.push({
          businessId: peer.id,
          businessName: peer.name,
          code: 'PRESENTATION_REPLICATION_ERROR',
          message: `No se pudo replicar la presentación "${sourcePres.name}" a ${peer.name}.`,
        });
        await this.auditService.record({
          businessId: peer.id,
          userId: actor?.userId || 'system',
          userRole: actor?.userRole || UserRole.ENCARGADO,
          action: 'SHARED_CATALOG_REPLICATION_CONFLICT',
          entityType: 'ProductPresentation',
          entityId: sourcePres.id,
          after: { sourceBusinessId: businessId, targetBusinessId: peer.id, error: err.message },
          reason: `Conflicto al replicar presentación "${sourcePres.name}"`,
        });
      }
    }

    return { replicated: true, warnings };
  }

  async syncPresentationPriceFromShared(
    businessId: string,
    productId: string,
    presentationId: string,
  ): Promise<boolean> {
    const ctx = await this.getContext(businessId);
    if (!ctx.enabled || ctx.peerBusinesses.length === 0) return false;

    const current = await this.prisma.productPresentation.findFirst({
      where: { id: presentationId, productId, businessId },
      select: { id: true, sharedPresentationId: true },
    });
    if (!current?.sharedPresentationId) return false;

    const peerIds = ctx.peerBusinesses.map((p) => p.id);
    const refPeer =
      (await this.prisma.productPresentation.findFirst({
        where: {
          businessId: { in: peerIds },
          sharedPresentationId: current.sharedPresentationId,
          priceOverridden: false,
        },
        orderBy: { updatedAt: 'desc' },
      })) ||
      (await this.prisma.productPresentation.findFirst({
        where: {
          businessId: { in: peerIds },
          sharedPresentationId: current.sharedPresentationId,
        },
        orderBy: { updatedAt: 'desc' },
      }));

    if (!refPeer) return false;

    await this.prisma.productPresentation.update({
      where: { id: current.id },
      data: {
        price: refPeer.price,
        listPrice: refPeer.listPrice,
        wholesalePrice: refPeer.wholesalePrice,
        wholesaleMinQty: refPeer.wholesaleMinQty,
        priceOverridden: false,
      },
    });
    return true;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 5. REPLICACIÓN DE RECETAS (SOLO SI TODOS LOS COMPONENTES EXISTEN EN DESTINO)
  // ═══════════════════════════════════════════════════════════════════════════

  async replicateRecipeComponents(
    businessId: string,
    productId: string,
  ): Promise<{ replicated: boolean; warnings: ReplicationWarning[] }> {
    const ctx = await this.getContext(businessId);
    if (!ctx.enabled || ctx.peerBusinesses.length === 0) {
      return { replicated: false, warnings: [] };
    }

    const source = await this.prisma.product.findFirst({
      where: { id: productId, businessId },
      include: {
        recipeComponents: {
          include: {
            componentProduct: { select: { id: true, name: true, sharedProductId: true } },
          },
        },
      },
    });
    if (!source?.sharedProductId) return { replicated: false, warnings: [] };

    const warnings: ReplicationWarning[] = [];
    for (const peer of ctx.peerBusinesses) {
      try {
        await this.prisma.$transaction(async (tx) => {
          const peerProd = await tx.product.findFirst({
            where: { businessId: peer.id, sharedProductId: source.sharedProductId! },
            select: { id: true },
          });
          if (!peerProd) return;

          const peerRows: Array<{ componentProductId: string; quantity: Prisma.Decimal }> = [];
          for (const comp of source.recipeComponents) {
            const cSharedId = comp.componentProduct?.sharedProductId;
            if (!cSharedId) {
              warnings.push({
                businessId: peer.id,
                businessName: peer.name,
                code: 'RECIPE_COMPONENTS_MISSING_IN_TARGET',
                message: `No se replicó la receta de "${source.name}" en ${peer.name} porque el ingrediente "${comp.componentProduct?.name || ''}" no tiene réplica.`,
              });
              return;
            }
            const peerComp = await tx.product.findFirst({
              where: { businessId: peer.id, sharedProductId: cSharedId },
              select: { id: true },
            });
            if (!peerComp) {
              warnings.push({
                businessId: peer.id,
                businessName: peer.name,
                code: 'RECIPE_COMPONENTS_MISSING_IN_TARGET',
                message: `No se replicó la receta de "${source.name}" en ${peer.name} porque falta el ingrediente "${comp.componentProduct?.name || ''}" en esa sucursal.`,
              });
              return;
            }
            peerRows.push({
              componentProductId: peerComp.id,
              quantity: comp.quantity,
            });
          }

          if (peerRows.length > 0) {
            // 468c: No convertir en receta si la réplica tiene existencia en bodegas secundarias
            const peerWhStock = await tx.posWarehouseStock.findFirst({
              where: {
                businessId: peer.id,
                productId: peerProd.id,
                quantity: { gt: 0 },
                warehouse: { isMain: false },
              },
              include: { warehouse: { select: { name: true } } },
            });
            if (peerWhStock) {
              warnings.push({
                businessId: peer.id,
                businessName: peer.name,
                code: 'PRODUCT_HAS_WAREHOUSE_STOCK',
                message: `No se replicó la receta de "${source.name}" en ${peer.name} porque tiene existencia en "${peerWhStock.warehouse.name}".`,
              });
              return;
            }
          }

          await tx.productComponent.deleteMany({
            where: { parentProductId: peerProd.id, businessId: peer.id },
          });
          if (peerRows.length > 0) {
            await tx.productComponent.createMany({
              data: peerRows.map((r) => ({
                businessId: peer.id,
                parentProductId: peerProd.id,
                componentProductId: r.componentProductId,
                quantity: r.quantity,
              })),
            });
          }
          await tx.product.update({
            where: { id: peerProd.id },
            data: { isRecipe: peerRows.length > 0 },
          });
        });
      } catch (err: any) {
        warnings.push({
          businessId: peer.id,
          businessName: peer.name,
          code: 'RECIPE_REPLICATION_ERROR',
          message: `No se pudo replicar la receta de "${source.name}" en ${peer.name}.`,
        });
      }
    }

    return { replicated: true, warnings };
  }

  /**
   * 343a — Garantiza dentro de una transacción activa que exista la réplica de un producto
   * en una sucursal destino del mismo grupo (con catálogo compartido activo), siguiendo las
   * reglas de 342a: stock = 0, priceOverridden = false, categoría asegurada y presentaciones copiadas.
   */
  async ensureProductReplicaInBranchTx(
    tx: Prisma.TransactionClient,
    fromBusinessId: string,
    fromProductId: string,
    toBusinessId: string,
    actor?: SharedCatalogActor,
  ): Promise<{ productId: string; sharedProductId: string; created: boolean }> {
    const source = await tx.product.findFirst({
      where: { id: fromProductId, businessId: fromBusinessId },
      include: {
        category: true,
        presentations: {
          where: { isActive: true },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        },
        parentProduct: { select: { id: true, sharedProductId: true } },
      },
    });
    if (!source) {
      throw new NotFoundException('Producto origen no encontrado para replicar en destino.');
    }

    let sharedProductId = source.sharedProductId;
    if (!sharedProductId) {
      sharedProductId = crypto.randomUUID();
      await tx.product.update({
        where: { id: source.id },
        data: { sharedProductId },
      });
    }

    const existingReplica = await tx.product.findFirst({
      where: { businessId: toBusinessId, sharedProductId },
      select: { id: true },
    });
    if (existingReplica) {
      return { productId: existingReplica.id, sharedProductId, created: false };
    }

    // Garantizar sharedPresentationId en presentaciones activas de origen
    for (const pr of source.presentations) {
      if (!pr.sharedPresentationId) {
        const spId = crypto.randomUUID();
        await tx.productPresentation.update({
          where: { id: pr.id },
          data: { sharedPresentationId: spId },
        });
        pr.sharedPresentationId = spId;
      }
    }

    // Si es variante, asegurar primero la réplica del padre en destino
    let targetParentId: string | null = null;
    if (source.parentProductId) {
      const parentRes = await this.ensureProductReplicaInBranchTx(
        tx,
        fromBusinessId,
        source.parentProductId,
        toBusinessId,
        actor,
      );
      targetParentId = parentRes.productId;
    }

    const srcBarcode = cleanCode(source.barcode);
    const srcSku = cleanCode(source.sku);
    let safeBarcode = srcBarcode;
    let safeSku = srcSku;

    if (srcBarcode) {
      const clash = await tx.product.findFirst({
        where: { businessId: toBusinessId, barcode: srcBarcode },
        select: { id: true },
      });
      if (clash) safeBarcode = null;
    }

    if (srcSku) {
      const clash = await tx.product.findFirst({
        where: { businessId: toBusinessId, sku: srcSku },
        select: { id: true },
      });
      if (clash) safeSku = null;
    }

    const targetCategoryId = await this.ensurePeerCategoryId(tx, toBusinessId, source.category);

    const createdPeer = await tx.product.create({
      data: {
        businessId: toBusinessId,
        categoryId: targetCategoryId,
        supplierId: null,
        name: source.name,
        description: source.description,
        barcode: safeBarcode,
        sku: safeSku,
        imageUrl: source.imageUrl,
        price: source.price,
        cost: source.cost,
        wholesalePrice: source.wholesalePrice,
        wholesaleMinQty: source.wholesaleMinQty,
        taxIncluded: source.taxIncluded,
        listPrice: source.listPrice,
        markupPct: source.markupPct,
        taxable: source.taxable,
        allowDiscount: source.allowDiscount,
        promoDiscountPct: source.promoDiscountPct,
        unit: source.unit,
        baseUnitName: source.baseUnitName,
        isRecipe: false,
        type: source.type,
        sendToKitchen: source.sendToKitchen,
        trackStock: source.trackStock,
        stock: new Prisma.Decimal(0),
        reservedStock: new Prisma.Decimal(0),
        minStock: source.minStock,
        maxStock: source.maxStock,
        tracksBatches: source.tracksBatches,
        warrantyEnabled: source.warrantyEnabled,
        warrantyDuration: source.warrantyDuration,
        warrantyUnit: source.warrantyUnit,
        warrantyTerms: source.warrantyTerms,
        warrantyRequiresSerial: source.warrantyRequiresSerial,
        pharmacyItemType: source.pharmacyItemType,
        isActive: true,
        attributes: (source.attributes ?? {}) as any,
        parentProductId: targetParentId,
        isVariantParent: source.isVariantParent,
        variantAxes: source.variantAxes ?? Prisma.JsonNull,
        variantValues: source.variantValues ?? Prisma.JsonNull,
        sharedProductId,
        priceOverridden: false,
      },
      select: { id: true },
    });

    for (const pr of source.presentations) {
      const pBarcode = cleanCode(pr.barcode);
      let safePresBarcode = pBarcode;
      if (pBarcode) {
        const taken = await tx.productPresentation.findFirst({
          where: { businessId: toBusinessId, barcode: pBarcode },
          select: { id: true },
        });
        if (taken) safePresBarcode = null;
      }
      await tx.productPresentation.create({
        data: {
          businessId: toBusinessId,
          productId: createdPeer.id,
          name: pr.name,
          factor: pr.factor,
          price: pr.price,
          listPrice: pr.listPrice,
          wholesalePrice: pr.wholesalePrice,
          wholesaleMinQty: pr.wholesaleMinQty,
          barcode: safePresBarcode,
          sku: cleanCode(pr.sku),
          cost: pr.cost,
          isDefaultPurchase: pr.isDefaultPurchase,
          sortOrder: pr.sortOrder,
          isActive: true,
          sharedPresentationId: pr.sharedPresentationId!,
          priceOverridden: false,
        },
      });
    }

    if (actor?.userId && actor.userId !== 'system') {
      await this.auditService.record(
        {
          businessId: toBusinessId,
          userId: actor.userId,
          userRole: actor.userRole || UserRole.ENCARGADO,
          action: 'SHARED_CATALOG_REPLICA_CREATED_BY_TRANSFER',
          entityType: 'Product',
          entityId: createdPeer.id,
          after: {
            sourceBusinessId: fromBusinessId,
            sourceProductId: source.id,
            sharedProductId,
            name: source.name,
          },
          reason: `Réplica creada automáticamente en destino al recibir traslado de "${source.name}"`,
        },
        tx as any,
      );
    }

    return { productId: createdPeer.id, sharedProductId, created: true };
  }

  /**
   * 345a — Copia única (COPY_ONCE) de categorías, productos y presentaciones desde una
   * sucursal origen a una sucursal destino recién creada, dentro de la misma transacción.
   * Stock inicial 0 y SIN vínculo compartido (sharedCategoryId / sharedProductId / sharedPresentationId = null).
   */
  async cloneCatalogOnceTx(
    tx: Prisma.TransactionClient,
    sourceBusinessId: string,
    targetBusinessId: string,
  ): Promise<{
    categoriesCopied: number;
    productsCopied: number;
    presentationsCopied: number;
  }> {
    const [sourceCategories, sourceProducts] = await Promise.all([
      tx.category.findMany({
        where: { businessId: sourceBusinessId, isActive: true },
        orderBy: { createdAt: 'asc' },
      }),
      tx.product.findMany({
        where: { businessId: sourceBusinessId, isActive: true },
        include: {
          presentations: {
            where: { isActive: true },
            orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          },
          recipeComponents: true,
        },
        orderBy: [{ isVariantParent: 'desc' }, { createdAt: 'asc' }],
      }),
    ]);

    const categoryMap = new Map<string, string>();
    let categoriesCopied = 0;
    for (const cat of sourceCategories) {
      const createdCat = await tx.category.create({
        data: {
          businessId: targetBusinessId,
          name: cat.name,
          description: cat.description,
          color: cat.color,
          icon: cat.icon,
          warrantyEnabled: cat.warrantyEnabled,
          warrantyDuration: cat.warrantyDuration,
          warrantyUnit: cat.warrantyUnit,
          warrantyTerms: cat.warrantyTerms,
          warrantyRequiresSerial: cat.warrantyRequiresSerial,
          isMedicineCategory: cat.isMedicineCategory,
          isActive: true,
          sharedCategoryId: null,
        },
        select: { id: true },
      });
      categoryMap.set(cat.id, createdCat.id);
      categoriesCopied++;
    }

    const productMap = new Map<string, string>();
    let productsCopied = 0;
    let presentationsCopied = 0;

    for (const src of sourceProducts) {
      const createdProd = await tx.product.create({
        data: {
          businessId: targetBusinessId,
          categoryId: src.categoryId ? (categoryMap.get(src.categoryId) ?? null) : null,
          supplierId: null,
          name: src.name,
          description: src.description,
          barcode: cleanCode(src.barcode),
          sku: cleanCode(src.sku),
          imageUrl: src.imageUrl,
          price: src.price,
          cost: src.cost,
          wholesalePrice: src.wholesalePrice,
          wholesaleMinQty: src.wholesaleMinQty,
          taxIncluded: src.taxIncluded,
          listPrice: src.listPrice,
          markupPct: src.markupPct,
          taxable: src.taxable,
          allowDiscount: src.allowDiscount,
          promoDiscountPct: src.promoDiscountPct,
          unit: src.unit,
          baseUnitName: src.baseUnitName,
          isRecipe: false,
          type: src.type,
          sendToKitchen: src.sendToKitchen,
          trackStock: src.trackStock,
          stock: new Prisma.Decimal(0),
          reservedStock: new Prisma.Decimal(0),
          minStock: src.minStock,
          maxStock: src.maxStock,
          tracksBatches: src.tracksBatches,
          warrantyEnabled: src.warrantyEnabled,
          warrantyDuration: src.warrantyDuration,
          warrantyUnit: src.warrantyUnit,
          warrantyTerms: src.warrantyTerms,
          warrantyRequiresSerial: src.warrantyRequiresSerial,
          pharmacyItemType: src.pharmacyItemType,
          isActive: true,
          attributes: (src.attributes ?? {}) as any,
          parentProductId: src.parentProductId
            ? (productMap.get(src.parentProductId) ?? null)
            : null,
          isVariantParent: src.isVariantParent,
          variantAxes: src.variantAxes ?? Prisma.JsonNull,
          variantValues: src.variantValues ?? Prisma.JsonNull,
          sharedProductId: null,
          priceOverridden: false,
        },
        select: { id: true },
      });
      productMap.set(src.id, createdProd.id);
      productsCopied++;

      for (const pr of src.presentations) {
        await tx.productPresentation.create({
          data: {
            businessId: targetBusinessId,
            productId: createdProd.id,
            name: pr.name,
            factor: pr.factor,
            price: pr.price,
            listPrice: pr.listPrice,
            wholesalePrice: pr.wholesalePrice,
            wholesaleMinQty: pr.wholesaleMinQty,
            barcode: cleanCode(pr.barcode),
            sku: cleanCode(pr.sku),
            cost: pr.cost,
            isDefaultPurchase: pr.isDefaultPurchase,
            sortOrder: pr.sortOrder,
            isActive: true,
            sharedPresentationId: null,
            priceOverridden: false,
          },
        });
        presentationsCopied++;
      }
    }

    // Copiar recetas cuyos ingredientes existen en la copia
    for (const src of sourceProducts) {
      if (!src.isRecipe || !src.recipeComponents.length) continue;
      const targetParentId = productMap.get(src.id);
      if (!targetParentId) continue;
      const compRows: Array<{ businessId: string; parentProductId: string; componentProductId: string; quantity: Prisma.Decimal }> = [];
      let allMapped = true;
      for (const rc of src.recipeComponents) {
        const mappedCompId = productMap.get(rc.componentProductId);
        if (!mappedCompId) {
          allMapped = false;
          break;
        }
        compRows.push({
          businessId: targetBusinessId,
          parentProductId: targetParentId,
          componentProductId: mappedCompId,
          quantity: rc.quantity,
        });
      }
      if (allMapped && compRows.length > 0) {
        await tx.productComponent.createMany({ data: compRows });
        await tx.product.update({ where: { id: targetParentId }, data: { isRecipe: true } });
      }
    }

    return { categoriesCopied, productsCopied, presentationsCopied };
  }

  /**
   * 345a — Sincroniza (SHARED) el catálogo compartido desde una sucursal origen a una sucursal
   * destino recién creada dentro de la misma transacción.
   * - Si el grupo no tiene el catálogo activo y enableIfDisabled !== true: NO lo activa en silencio
   *   y devuelve advertencia clara.
   * - Si está activo o enableIfDisabled === true: vincula/asegura sharedIds en origen y crea réplicas
   *   en destino con stock = 0 y priceOverridden = false.
   */
  async syncBranchCatalogInTx(
    tx: Prisma.TransactionClient,
    organizationId: string,
    sourceBusinessId: string,
    targetBusinessId: string,
    enableIfDisabled: boolean,
    actor?: SharedCatalogActor,
  ): Promise<{
    sharedCatalogEnabled: boolean;
    synced: boolean;
    categoriesCopied: number;
    productsCopied: number;
    presentationsCopied: number;
    warning: string | null;
  }> {
    const org = await tx.organization.findUnique({
      where: { id: organizationId },
      select: { id: true, sharedCatalogEnabled: true },
    });
    if (!org) {
      throw new NotFoundException('Grupo no encontrado.');
    }

    if (!org.sharedCatalogEnabled && !enableIfDisabled) {
      return {
        sharedCatalogEnabled: false,
        synced: false,
        categoriesCopied: 0,
        productsCopied: 0,
        presentationsCopied: 0,
        warning:
          'El grupo no tiene el catálogo compartido activo. No se copiaron productos; activá el catálogo compartido o enviá enableSharedCatalog: true.',
      };
    }

    if (!org.sharedCatalogEnabled && enableIfDisabled) {
      await tx.organization.update({
        where: { id: organizationId },
        data: { sharedCatalogEnabled: true },
      });
      await touchOrganizationCatalogVersion(tx, organizationId);
    }

    const [sourceCategories, sourceProducts] = await Promise.all([
      tx.category.findMany({
        where: { businessId: sourceBusinessId, isActive: true },
        orderBy: { createdAt: 'asc' },
      }),
      tx.product.findMany({
        where: { businessId: sourceBusinessId, isActive: true },
        include: {
          presentations: {
            where: { isActive: true },
            orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          },
          recipeComponents: true,
        },
        orderBy: [{ isVariantParent: 'desc' }, { createdAt: 'asc' }],
      }),
    ]);

    const categoryMap = new Map<string, string>();
    let categoriesCopied = 0;

    for (const cat of sourceCategories) {
      let sharedCategoryId = cat.sharedCategoryId;
      if (!sharedCategoryId) {
        sharedCategoryId = crypto.randomUUID();
        await tx.category.update({
          where: { id: cat.id },
          data: { sharedCategoryId },
        });
      }
      const createdCat = await tx.category.create({
        data: {
          businessId: targetBusinessId,
          name: cat.name,
          description: cat.description,
          color: cat.color,
          icon: cat.icon,
          warrantyEnabled: cat.warrantyEnabled,
          warrantyDuration: cat.warrantyDuration,
          warrantyUnit: cat.warrantyUnit,
          warrantyTerms: cat.warrantyTerms,
          warrantyRequiresSerial: cat.warrantyRequiresSerial,
          isMedicineCategory: cat.isMedicineCategory,
          isActive: true,
          sharedCategoryId,
        },
        select: { id: true },
      });
      categoryMap.set(cat.id, createdCat.id);
      categoriesCopied++;
    }

    const productMap = new Map<string, string>();
    let productsCopied = 0;
    let presentationsCopied = 0;

    for (const src of sourceProducts) {
      let sharedProductId = src.sharedProductId;
      if (!sharedProductId) {
        sharedProductId = crypto.randomUUID();
        await tx.product.update({
          where: { id: src.id },
          data: { sharedProductId },
        });
      }

      const createdProd = await tx.product.create({
        data: {
          businessId: targetBusinessId,
          categoryId: src.categoryId ? (categoryMap.get(src.categoryId) ?? null) : null,
          supplierId: null,
          name: src.name,
          description: src.description,
          barcode: cleanCode(src.barcode),
          sku: cleanCode(src.sku),
          imageUrl: src.imageUrl,
          price: src.price,
          cost: src.cost,
          wholesalePrice: src.wholesalePrice,
          wholesaleMinQty: src.wholesaleMinQty,
          taxIncluded: src.taxIncluded,
          listPrice: src.listPrice,
          markupPct: src.markupPct,
          taxable: src.taxable,
          allowDiscount: src.allowDiscount,
          promoDiscountPct: src.promoDiscountPct,
          unit: src.unit,
          baseUnitName: src.baseUnitName,
          isRecipe: false,
          type: src.type,
          sendToKitchen: src.sendToKitchen,
          trackStock: src.trackStock,
          stock: new Prisma.Decimal(0),
          reservedStock: new Prisma.Decimal(0),
          minStock: src.minStock,
          maxStock: src.maxStock,
          tracksBatches: src.tracksBatches,
          warrantyEnabled: src.warrantyEnabled,
          warrantyDuration: src.warrantyDuration,
          warrantyUnit: src.warrantyUnit,
          warrantyTerms: src.warrantyTerms,
          warrantyRequiresSerial: src.warrantyRequiresSerial,
          pharmacyItemType: src.pharmacyItemType,
          isActive: true,
          attributes: (src.attributes ?? {}) as any,
          parentProductId: src.parentProductId
            ? (productMap.get(src.parentProductId) ?? null)
            : null,
          isVariantParent: src.isVariantParent,
          variantAxes: src.variantAxes ?? Prisma.JsonNull,
          variantValues: src.variantValues ?? Prisma.JsonNull,
          sharedProductId,
          priceOverridden: false,
        },
        select: { id: true },
      });
      productMap.set(src.id, createdProd.id);
      productsCopied++;

      for (const pr of src.presentations) {
        let sharedPresentationId = pr.sharedPresentationId;
        if (!sharedPresentationId) {
          sharedPresentationId = crypto.randomUUID();
          await tx.productPresentation.update({
            where: { id: pr.id },
            data: { sharedPresentationId },
          });
        }

        await tx.productPresentation.create({
          data: {
            businessId: targetBusinessId,
            productId: createdProd.id,
            name: pr.name,
            factor: pr.factor,
            price: pr.price,
            listPrice: pr.listPrice,
            wholesalePrice: pr.wholesalePrice,
            wholesaleMinQty: pr.wholesaleMinQty,
            barcode: cleanCode(pr.barcode),
            sku: cleanCode(pr.sku),
            cost: pr.cost,
            isDefaultPurchase: pr.isDefaultPurchase,
            sortOrder: pr.sortOrder,
            isActive: true,
            sharedPresentationId,
            priceOverridden: false,
          },
        });
        presentationsCopied++;
      }
    }

    for (const src of sourceProducts) {
      if (!src.isRecipe || !src.recipeComponents.length) continue;
      const targetParentId = productMap.get(src.id);
      if (!targetParentId) continue;
      const compRows: Array<{ businessId: string; parentProductId: string; componentProductId: string; quantity: Prisma.Decimal }> = [];
      let allMapped = true;
      for (const rc of src.recipeComponents) {
        const mappedCompId = productMap.get(rc.componentProductId);
        if (!mappedCompId) {
          allMapped = false;
          break;
        }
        compRows.push({
          businessId: targetBusinessId,
          parentProductId: targetParentId,
          componentProductId: mappedCompId,
          quantity: rc.quantity,
        });
      }
      if (allMapped && compRows.length > 0) {
        await tx.productComponent.createMany({ data: compRows });
        await tx.product.update({ where: { id: targetParentId }, data: { isRecipe: true } });
      }
    }

    if (actor?.userId) {
      await this.auditService.record(
        {
          businessId: targetBusinessId,
          userId: actor.userId,
          userRole: actor.userRole || UserRole.SUPERADMIN,
          action: 'SHARED_CATALOG_BRANCH_SYNCED',
          entityType: 'Organization',
          entityId: organizationId,
          after: {
            sourceBusinessId,
            targetBusinessId,
            categoriesCopied,
            productsCopied,
            presentationsCopied,
          },
          reason: `Catálogo compartido replicado en alta de nueva sucursal (${productsCopied} productos)`,
        },
        tx as any,
      );
    }

    return {
      sharedCatalogEnabled: true,
      synced: true,
      categoriesCopied,
      productsCopied,
      presentationsCopied,
      warning: null,
    };
  }
}
