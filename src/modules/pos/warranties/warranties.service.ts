import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  computeWarrantyEndsAt,
  formatReplacementSummaryText,
  formatWarrantyDurationLabel,
  formatWarrantyNumber,
  normalizeSerialNumber,
  resolveEffectiveWarranty,
} from '../../../common/utils/warranty.util';
import { parseLocalDateToUtc } from '../../../common/utils/date.util';
import { ListWarrantiesQueryDto } from './dto/list-warranties-query.dto';

export interface WarrantySaleItemInput {
  saleItemId: string;
  productId: string | null;
  product: any;
  productNameSnapshot: string;
  productCodeSnapshot: string | null;
  unitPriceSnapshot: number;
  baseQty: number;
  serialNumbers?: string[];
}

export interface CreateWarrantiesForSaleParams {
  businessId: string;
  warrantiesEnabled: boolean;
  saleId: string;
  startsAt: Date;
  customerId?: string | null;
  customerName?: string | null;
  customerIdNumber?: string | null;
  customerPhone?: string | null;
  sellerId?: string | null;
  sellerName?: string | null;
  items: WarrantySaleItemInput[];
  isOffline?: boolean;
}

export interface WarrantyReviewIssue {
  code: 'WARRANTY_DATA_INCOMPLETE' | 'WARRANTY_SERIAL_CONFLICT';
  message: string;
  productId?: string | null;
  serialNumber?: string | null;
}

export function formatWarrantySummary(w: any) {
  if (!w) return w;
  const now = new Date();
  const endsAtDate = w.endsAt ? new Date(w.endsAt) : null;
  const isExpired = endsAtDate ? now > endsAtDate : false;
  return {
    id: w.id,
    businessId: w.businessId,
    number: w.number,
    warrantyNumber: w.warrantyNumber,
    saleId: w.saleId,
    saleItemId: w.saleItemId,
    invoiceNumber: w.sale?.invoiceNumber ?? null,
    invoiceDate: w.sale?.invoiceDate ?? null,
    productId: w.productId ?? null,
    productNameSnapshot: w.productNameSnapshot,
    productCodeSnapshot: w.productCodeSnapshot ?? null,
    unitPriceSnapshot: w.unitPriceSnapshot != null ? Number(w.unitPriceSnapshot) : 0,
    warrantyDuration: w.warrantyDuration,
    warrantyUnit: w.warrantyUnit,
    warrantyDurationLabel: formatWarrantyDurationLabel(w.warrantyDuration, w.warrantyUnit),
    warrantyTermsSnapshot: w.warrantyTermsSnapshot ?? null,
    serialNumber: w.serialNumber ?? null,
    customerId: w.customerId ?? null,
    customerName: w.customerName,
    customerIdNumber: w.customerIdNumber ?? null,
    customerPhone: w.customerPhone ?? null,
    sellerId: w.sellerId ?? null,
    sellerName: w.sellerName ?? null,
    startsAt: w.startsAt,
    endsAt: w.endsAt,
    status: w.status,
    isExpired,
    isValid: w.status === 'ACTIVE' && !isExpired,
    voidedAt: w.voidedAt ?? null,
    voidReason: w.voidReason ?? null,
    parentWarrantyId: w.parentWarrantyId ?? null,
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
  };
}

@Injectable()
export class WarrantiesService {
  constructor(private readonly prisma: PrismaService) {}

  async assertModuleEnabled(businessId: string): Promise<void> {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { warrantiesEnabled: true },
    });
    if (!business?.warrantiesEnabled) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'WARRANTIES_DISABLED',
        message: 'El módulo de garantías no está habilitado para este negocio.',
      });
    }
  }

  /**
   * Reserva atómicamente un bloque de correlativos GAR-NNNN por negocio dentro de la transacción.
   * Devuelve el primer número reservado (inclusive).
   */
  async allocateWarrantyNumbers(
    tx: Prisma.TransactionClient,
    businessId: string,
    count: number,
  ): Promise<number> {
    if (count <= 0) return 0;
    const rows = await tx.$queryRaw<Array<{ lastNumber: number }>>`
      INSERT INTO "pos_warranty_counters" ("businessId", "lastNumber")
      VALUES (${businessId}, ${count})
      ON CONFLICT ("businessId")
      DO UPDATE SET
        "lastNumber" = "pos_warranty_counters"."lastNumber" + ${count}
      RETURNING "lastNumber"
    `;
    const lastNumber = Number(rows[0]?.lastNumber || count);
    return lastNumber - count + 1;
  }

  /**
   * Crea las garantías (una por unidad física `baseQty`) dentro de la transacción de la venta.
   * - Si `warrantiesEnabled === false`: no valida ni crea nada.
   * - Online (`!isOffline`): exige nombre y teléfono del cliente, serie por unidad cuando aplica,
   *   cantidad entera y unicidad de serie entre garantías ACTIVE (409).
   * - Offline (`isOffline === true`): nunca rechaza la venta; crea las garantías y devuelve
   *   `reviewIssues` para marcar la venta con `needsReview = true`.
   */
  async createWarrantiesForSale(
    tx: Prisma.TransactionClient,
    params: CreateWarrantiesForSaleParams,
  ): Promise<{ created: any[]; reviewIssues: WarrantyReviewIssue[] }> {
    if (!params.warrantiesEnabled) {
      return { created: [], reviewIssues: [] };
    }

    const isOffline = Boolean(params.isOffline);
    const reviewIssues: WarrantyReviewIssue[] = [];

    const warrantedEntries: Array<{
      item: WarrantySaleItemInput;
      effective: ReturnType<typeof resolveEffectiveWarranty>;
      unitCount: number;
      serials: Array<string | null>;
    }> = [];

    for (const item of params.items) {
      if (!item.product) continue;
      const effective = resolveEffectiveWarranty(item.product, item.product.category);
      if (!effective.enabled) continue;

      if (!effective.duration || !effective.unit) {
        if (!isOffline) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'WARRANTY_CONFIG_INCOMPLETE',
            message: `La configuración de garantía del producto "${item.productNameSnapshot}" está incompleta.`,
          });
        }
        reviewIssues.push({
          code: 'WARRANTY_DATA_INCOMPLETE',
          message: `El producto "${item.productNameSnapshot}" tiene garantía activa pero sin duración configurada.`,
          productId: item.productId,
        });
        continue;
      }

      const roundedQty = Math.round(Number(item.baseQty));
      const isIntegerQty =
        Number.isFinite(item.baseQty) &&
        item.baseQty >= 1 &&
        Math.abs(item.baseQty - roundedQty) < 1e-6;

      if (!isIntegerQty) {
        if (!isOffline) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'WARRANTY_INVALID_QUANTITY',
            message: `El producto con garantía "${item.productNameSnapshot}" debe venderse en cantidades enteras (unidades físicas).`,
          });
        }
        reviewIssues.push({
          code: 'WARRANTY_DATA_INCOMPLETE',
          message: `Cantidad no entera (${item.baseQty}) para producto con garantía "${item.productNameSnapshot}".`,
          productId: item.productId,
        });
      }
      const unitCount = Math.max(1, roundedQty);

      const rawSerials = Array.isArray(item.serialNumbers) ? item.serialNumbers : [];
      const cleanedSerials = rawSerials.map((s) => normalizeSerialNumber(s));
      const serialsForUnits: Array<string | null> = [];

      if (effective.requiresSerial) {
        const validCount = cleanedSerials.filter((s) => s !== null).length;
        if (cleanedSerials.length !== unitCount || validCount !== unitCount) {
          if (!isOffline) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'WARRANTY_SERIAL_REQUIRED',
              message: `El producto "${item.productNameSnapshot}" exige ${unitCount} número(s) de serie (uno por cada unidad).`,
            });
          }
          reviewIssues.push({
            code: 'WARRANTY_DATA_INCOMPLETE',
            message: `Faltan números de serie para "${item.productNameSnapshot}" (esperados: ${unitCount}, recibidos: ${validCount}).`,
            productId: item.productId,
          });
        }
        for (let i = 0; i < unitCount; i++) {
          serialsForUnits.push(cleanedSerials[i] ?? null);
        }
      } else {
        if (!isOffline && cleanedSerials.length > unitCount) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'WARRANTY_SERIAL_COUNT_MISMATCH',
            message: `Se enviaron más números de serie (${cleanedSerials.length}) que unidades (${unitCount}) para "${item.productNameSnapshot}".`,
          });
        }
        for (let i = 0; i < unitCount; i++) {
          serialsForUnits.push(cleanedSerials[i] ?? null);
        }
      }

      warrantedEntries.push({
        item,
        effective,
        unitCount,
        serials: serialsForUnits,
      });
    }

    if (warrantedEntries.length === 0) {
      return { created: [], reviewIssues: [] };
    }

    // Validar datos de cliente obligatorios (nombre y teléfono; cédula opcional)
    const cleanCustomerName = (params.customerName || '').trim();
    const cleanCustomerPhone = (params.customerPhone || '').trim();
    const cleanCustomerIdNumber = (params.customerIdNumber || '').trim() || null;

    if (!cleanCustomerName || !cleanCustomerPhone) {
      if (!isOffline) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'WARRANTY_CUSTOMER_REQUIRED',
          message:
            'Para vender productos con garantía debés indicar el nombre y el teléfono del cliente.',
        });
      }
      reviewIssues.push({
        code: 'WARRANTY_DATA_INCOMPLETE',
        message: 'Venta offline con garantía sin nombre o teléfono completo del cliente.',
      });
    }

    // Validar series duplicadas dentro de la misma venta
    const seenInSale = new Set<string>();
    const nonEmptySerials: string[] = [];
    for (const entry of warrantedEntries) {
      for (const s of entry.serials) {
        if (!s) continue;
        const key = s.toUpperCase();
        if (seenInSale.has(key)) {
          if (!isOffline) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'WARRANTY_SERIAL_DUPLICATE_IN_SALE',
              message: `El número de serie "${s}" está repetido en el mismo comprobante.`,
            });
          }
          reviewIssues.push({
            code: 'WARRANTY_SERIAL_CONFLICT',
            message: `El número de serie "${s}" está repetido en el mismo comprobante offline.`,
            productId: entry.item.productId,
            serialNumber: s,
          });
        } else {
          seenInSale.add(key);
          nonEmptySerials.push(s);
        }
      }
    }

    // Validar unicidad de serie contra garantías ACTIVE del mismo negocio
    if (nonEmptySerials.length > 0) {
      const existingActive = await tx.posWarranty.findMany({
        where: {
          businessId: params.businessId,
          status: 'ACTIVE',
          OR: nonEmptySerials.map((s) => ({
            serialNumber: { equals: s, mode: 'insensitive' as const },
          })),
        },
        select: {
          id: true,
          warrantyNumber: true,
          serialNumber: true,
        },
      });

      if (existingActive.length > 0) {
        const conflict = existingActive[0];
        if (!isOffline) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'WARRANTY_SERIAL_ALREADY_ACTIVE',
            message: `El número de serie "${conflict.serialNumber}" ya tiene una garantía activa (${conflict.warrantyNumber}).`,
          });
        }
        for (const c of existingActive) {
          reviewIssues.push({
            code: 'WARRANTY_SERIAL_CONFLICT',
            message: `El número de serie "${c.serialNumber}" ya tiene una garantía activa (${c.warrantyNumber}).`,
            serialNumber: c.serialNumber,
          });
        }
      }
    }

    // Reservar correlativos GAR-NNNN en bloque
    const totalUnits = warrantedEntries.reduce((acc, e) => acc + e.unitCount, 0);
    let nextNumber = await this.allocateWarrantyNumbers(tx, params.businessId, totalUnits);

    const created: any[] = [];
    const startsAt = params.startsAt instanceof Date ? params.startsAt : new Date(params.startsAt);

    for (const entry of warrantedEntries) {
      const endsAt = computeWarrantyEndsAt(
        startsAt,
        entry.effective.duration!,
        entry.effective.unit!,
      );
      for (let idx = 0; idx < entry.unitCount; idx++) {
        const num = nextNumber++;
        const warrantyNumber = formatWarrantyNumber(num);
        const w = await tx.posWarranty.create({
          data: {
            businessId: params.businessId,
            number: num,
            warrantyNumber,
            saleId: params.saleId,
            saleItemId: entry.item.saleItemId,
            productId: entry.item.productId,
            productNameSnapshot: entry.item.productNameSnapshot,
            productCodeSnapshot: entry.item.productCodeSnapshot,
            unitPriceSnapshot: Math.round(Number(entry.item.unitPriceSnapshot || 0) * 100) / 100,
            warrantyDuration: entry.effective.duration!,
            warrantyUnit: entry.effective.unit!,
            warrantyTermsSnapshot: entry.effective.terms,
            serialNumber: entry.serials[idx] ?? null,
            customerId: params.customerId ?? null,
            customerName: cleanCustomerName || 'Consumidor Final',
            customerIdNumber: cleanCustomerIdNumber,
            customerPhone: cleanCustomerPhone || null,
            sellerId: params.sellerId ?? null,
            sellerName: params.sellerName ?? null,
            startsAt,
            endsAt,
            status: 'ACTIVE',
          },
        });
        created.push(w);
      }
    }

    return { created, reviewIssues };
  }

  /**
   * Anula todas las garantías ACTIVE de un comprobante al anular o cancelar la venta.
   */
  async voidWarrantiesForSale(
    tx: Prisma.TransactionClient,
    businessId: string,
    saleId: string,
    reason: string,
  ): Promise<number> {
    const result = await tx.posWarranty.updateMany({
      where: {
        businessId,
        saleId,
        status: 'ACTIVE',
      },
      data: {
        status: 'VOID',
        voidedAt: new Date(),
        voidReason: reason,
      },
    });
    return result.count;
  }

  /**
   * Anula N garantías ACTIVE asociadas a una línea de venta al registrar una devolución.
   * Si el cliente indica warrantyIds o serialNumbers específicos, prioriza esos; si no,
   * anula las más recientes de esa línea hasta cubrir las unidades devueltas.
   */
  async voidWarrantiesForReturnItem(
    tx: Prisma.TransactionClient,
    businessId: string,
    saleItemId: string,
    unitsReturned: number,
    reason: string,
    options?: { warrantyIds?: string[]; serialNumbers?: string[] },
  ): Promise<number> {
    const countToVoid = Math.floor(Number(unitsReturned) + 1e-6);
    if (countToVoid <= 0) return 0;

    const activeList = await tx.posWarranty.findMany({
      where: {
        businessId,
        saleItemId,
        status: 'ACTIVE',
      },
      orderBy: { number: 'desc' },
      select: { id: true, serialNumber: true },
    });

    if (activeList.length === 0) return 0;

    const preferredIds = new Set(options?.warrantyIds || []);
    const preferredSerials = new Set(
      (options?.serialNumbers || [])
        .map((s) => normalizeSerialNumber(s))
        .filter((s): s is string => Boolean(s))
        .map((s) => s.toUpperCase()),
    );

    const prioritized: string[] = [];
    const fallback: string[] = [];

    for (const w of activeList) {
      const matchId = preferredIds.has(w.id);
      const matchSerial =
        w.serialNumber != null && preferredSerials.has(w.serialNumber.toUpperCase());
      if (matchId || matchSerial) {
        prioritized.push(w.id);
      } else {
        fallback.push(w.id);
      }
    }

    const idsToVoid = [...prioritized, ...fallback].slice(0, countToVoid);
    if (idsToVoid.length === 0) return 0;

    const result = await tx.posWarranty.updateMany({
      where: {
        businessId,
        id: { in: idsToVoid },
        status: 'ACTIVE',
      },
      data: {
        status: 'VOID',
        voidedAt: new Date(),
        voidReason: reason,
      },
    });
    return result.count;
  }

  async findAll(businessId: string, query: ListWarrantiesQueryDto) {
    await this.assertModuleEnabled(businessId);

    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const skip = (page - 1) * limit;

    const where: Prisma.PosWarrantyWhereInput = { businessId };
    const andConditions: Prisma.PosWarrantyWhereInput[] = [];

    if (query.status) {
      where.status = query.status;
    }

    if (query.validity === 'VALID') {
      andConditions.push({ endsAt: { gte: new Date() } });
    } else if (query.validity === 'EXPIRED') {
      andConditions.push({ endsAt: { lt: new Date() } });
    }

    if (query.search && query.search.trim()) {
      const q = query.search.trim();
      andConditions.push({
        OR: [
          { warrantyNumber: { contains: q, mode: 'insensitive' } },
          { serialNumber: { contains: q, mode: 'insensitive' } },
          { productNameSnapshot: { contains: q, mode: 'insensitive' } },
          { productCodeSnapshot: { contains: q, mode: 'insensitive' } },
          { customerName: { contains: q, mode: 'insensitive' } },
          { customerPhone: { contains: q, mode: 'insensitive' } },
          { customerIdNumber: { contains: q, mode: 'insensitive' } },
          { sale: { invoiceNumber: { contains: q, mode: 'insensitive' } } },
        ],
      });
    }

    if (query.customer && query.customer.trim()) {
      const c = query.customer.trim();
      andConditions.push({
        OR: [
          { customerName: { contains: c, mode: 'insensitive' } },
          { customerPhone: { contains: c, mode: 'insensitive' } },
          { customerIdNumber: { contains: c, mode: 'insensitive' } },
        ],
      });
    }

    if (query.serial && query.serial.trim()) {
      andConditions.push({
        serialNumber: { contains: query.serial.trim(), mode: 'insensitive' },
      });
    }

    if (query.invoiceNumber && query.invoiceNumber.trim()) {
      andConditions.push({
        sale: { invoiceNumber: { contains: query.invoiceNumber.trim(), mode: 'insensitive' } },
      });
    }

    if (query.from && query.from.trim()) {
      const fromStr = query.from.trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(fromStr)) {
        throw new BadRequestException('El parámetro "from" debe tener formato YYYY-MM-DD.');
      }
      andConditions.push({
        startsAt: { gte: parseLocalDateToUtc(fromStr, '00:00:00.000') },
      });
    }

    if (query.to && query.to.trim()) {
      const toStr = query.to.trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(toStr)) {
        throw new BadRequestException('El parámetro "to" debe tener formato YYYY-MM-DD.');
      }
      andConditions.push({
        startsAt: { lte: parseLocalDateToUtc(toStr, '23:59:59.999') },
      });
    }

    if (andConditions.length > 0) {
      where.AND = andConditions;
    }

    const [items, total] = await Promise.all([
      this.prisma.posWarranty.findMany({
        where,
        include: {
          sale: {
            select: { id: true, invoiceNumber: true, invoiceDate: true, status: true },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { number: 'desc' }],
        skip,
        take: limit,
      }),
      this.prisma.posWarranty.count({ where }),
    ]);

    return {
      data: items.map((w) => formatWarrantySummary(w)),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async findOne(businessId: string, id: string) {
    await this.assertModuleEnabled(businessId);

    const warranty = await this.prisma.posWarranty.findFirst({
      where: { id, businessId },
      include: {
        business: {
          select: {
            id: true,
            name: true,
            taxId: true,
            posPhone: true,
            whatsappNumber: true,
            posAddress: true,
            posFooter: true,
            logoUrl: true,
            currency: true,
            warrantyReplacementPolicy: true,
            warrantyMaxReplacementsPerUnit: true,
            warrantyLimitAction: true,
          },
        },
        sale: {
          select: {
            id: true,
            invoiceNumber: true,
            invoiceDate: true,
            total: true,
            status: true,
            paymentMethod: true,
            customerName: true,
            customerPhone: true,
            customerRuc: true,
          },
        },
        product: {
          select: {
            id: true,
            name: true,
            sku: true,
            barcode: true,
          },
        },
        parentWarranty: {
          select: {
            id: true,
            warrantyNumber: true,
            serialNumber: true,
            startsAt: true,
            endsAt: true,
            status: true,
          },
        },
        replacementWarranties: {
          select: {
            id: true,
            warrantyNumber: true,
            serialNumber: true,
            startsAt: true,
            endsAt: true,
            status: true,
          },
          orderBy: { createdAt: 'asc' },
        },
        claims: {
          select: {
            id: true,
            claimNumber: true,
            reportedIssue: true,
            diagnosis: true,
            isOutOfWarranty: true,
            decision: true,
            rejectionReason: true,
            registeredByName: true,
            decidedByName: true,
            decidedAt: true,
            replacementWarrantyId: true,
            createdAt: true,
          },
          orderBy: { createdAt: 'desc' },
        },
      },
    });

    if (!warranty) {
      throw new NotFoundException('Garantía no encontrada.');
    }

    const base = formatWarrantySummary(warranty);
    let replacementSummaryText: string | null = null;
    if (warranty.parentWarranty) {
      const originClaim = await this.prisma.posWarrantyClaim.findFirst({
        where: { businessId, replacementWarrantyId: warranty.id, decision: 'APPROVED' },
        select: { replacementPolicyApplied: true },
      });
      const sameEndsAt =
        warranty.parentWarranty.endsAt &&
        warranty.endsAt &&
        Math.abs(
          new Date(warranty.parentWarranty.endsAt).getTime() -
            new Date(warranty.endsAt).getTime(),
        ) < 60_000;
      const appliedPolicy =
        (originClaim as any)?.replacementPolicyApplied ||
        (sameEndsAt ? 'CONTINUE_ORIGINAL' : 'RESTART');
      replacementSummaryText = formatReplacementSummaryText({
        originalWarrantyNumber: warranty.parentWarranty.warrantyNumber,
        policy: appliedPolicy,
        endsAt: warranty.endsAt,
        duration: warranty.warrantyDuration,
        unit: warranty.warrantyUnit,
      });
    }

    return {
      ...base,
      replacementSummaryText,
      business: warranty.business
        ? {
            id: warranty.business.id,
            name: warranty.business.name,
            taxId: warranty.business.taxId ?? null,
            phone: warranty.business.posPhone || warranty.business.whatsappNumber || null,
            address: warranty.business.posAddress ?? null,
            footer: warranty.business.posFooter ?? null,
            logoUrl: warranty.business.logoUrl ?? null,
            currency: warranty.business.currency,
            warrantyReplacementPolicy: warranty.business.warrantyReplacementPolicy,
            warrantyMaxReplacementsPerUnit:
              (warranty.business as any).warrantyMaxReplacementsPerUnit ?? null,
            warrantyLimitAction:
              (warranty.business as any).warrantyLimitAction || 'REQUIRE_AUTHORIZATION',
          }
        : null,
      sale: warranty.sale
        ? {
            ...warranty.sale,
            total: Number(warranty.sale.total),
          }
        : null,
      product: warranty.product ?? null,
      parentWarranty: warranty.parentWarranty ?? null,
      replacementWarranties: warranty.replacementWarranties || [],
      claims: (warranty as any).claims || [],
    };
  }
}
