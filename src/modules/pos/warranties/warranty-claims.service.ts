import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { Prisma, StockMovementType, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { getBranchAuthorizedUsers } from '../../../common/utils/branch-access.util';
import {
  computeWarrantyEndsAt,
  extractProductBrand,
  formatClaimNumber,
  formatReplacementLimitMessage,
  formatReplacementSummaryText,
  formatWarrantyNumber,
  normalizeSerialNumber,
  normalizeWarrantyUnit,
  resolveEffectiveWarranty,
} from '../../../common/utils/warranty.util';
import { parseLocalDateToUtc } from '../../../common/utils/date.util';
import { round3 } from '../products/product-unit.util';
import { assertNotVariantParent } from '../products/variant.utils';
import { BatchesService } from '../batches/batches.service';
import { PoliciesService } from '../policies/policies.service';
import { AuditService } from '../audit/audit.service';
import { formatWarrantySummary, WarrantiesService } from './warranties.service';
import { WarrantyReportsService } from './warranty-reports.service';
import {
  ApproveWarrantyClaimDto,
  CreateWarrantyClaimDto,
  ListWarrantyClaimsQueryDto,
  RejectWarrantyClaimDto,
} from './dto/warranty-claims.dto';
import {
  ListDamagedUnitsQueryDto,
  ResolveDamagedUnitsDto,
  SendDamagedUnitsDto,
  WarrantyReportsQueryDto,
} from './dto/warranty-damaged-units.dto';

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

export function formatDamagedUnit(u: any, hideCost = false) {
  if (!u) return u;
  const formatted: Record<string, any> = {
    id: u.id,
    businessId: u.businessId,
    claimId: u.claimId,
    claimNumber: u.claim?.claimNumber ?? null,
    warrantyId: u.warrantyId,
    warrantyNumber: u.warranty?.warrantyNumber ?? null,
    productId: u.productId ?? null,
    productNameSnapshot: u.productNameSnapshot,
    productCodeSnapshot: u.productCodeSnapshot ?? null,
    brandSnapshot: u.brandSnapshot ?? null,
    serialNumber: u.serialNumber ?? null,
    unitCost: round2(u.unitCost ?? 0),
    supplierId: u.supplierId ?? null,
    supplierNameSnapshot: u.supplierNameSnapshot ?? u.supplier?.name ?? null,
    status: u.status,
    sentToSupplierAt: u.sentToSupplierAt ?? null,
    sentById: u.sentById ?? null,
    sentByName: u.sentByName ?? null,
    sentReference: u.sentReference ?? null,
    sentNotes: u.sentNotes ?? null,
    resolvedAt: u.resolvedAt ?? null,
    resolvedById: u.resolvedById ?? null,
    resolvedByName: u.resolvedByName ?? null,
    resolvedNotes: u.resolvedNotes ?? null,
    creditAmount: u.creditAmount != null ? round2(u.creditAmount) : null,
    creditReference: u.creditReference ?? null,
    lossAmount: round2(u.lossAmount ?? 0),
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
  };
  if (hideCost) {
    delete formatted.unitCost;
    delete formatted.lossAmount;
    delete formatted.creditAmount;
  }
  return formatted;
}

export function formatClaimSummary(c: any, hideCost = false) {
  if (!c) return c;
  let replacementSummaryText: string | null = null;
  if (c.decision === 'APPROVED' && c.warranty?.warrantyNumber) {
    let appliedPolicy: string | null = c.replacementPolicyApplied ?? null;
    if (!appliedPolicy) {
      if (!c.replacementWarranty) {
        appliedPolicy = 'NONE';
      } else {
        const sameEndsAt =
          c.warranty.endsAt &&
          c.replacementWarranty.endsAt &&
          Math.abs(
            new Date(c.warranty.endsAt).getTime() -
              new Date(c.replacementWarranty.endsAt).getTime(),
          ) < 60_000;
        appliedPolicy = sameEndsAt ? 'CONTINUE_ORIGINAL' : 'RESTART';
      }
    }
    replacementSummaryText = formatReplacementSummaryText({
      originalWarrantyNumber: c.warranty.warrantyNumber,
      policy: appliedPolicy,
      endsAt: c.replacementWarranty?.endsAt ?? null,
      duration: c.replacementWarranty?.warrantyDuration ?? null,
      unit: c.replacementWarranty?.warrantyUnit ?? null,
    });
  }

  return {
    id: c.id,
    businessId: c.businessId,
    number: c.number,
    claimNumber: c.claimNumber,
    warrantyId: c.warrantyId,
    warrantyNumber: c.warranty?.warrantyNumber ?? null,
    reportedIssue: c.reportedIssue,
    diagnosis: c.diagnosis ?? null,
    isOutOfWarranty: Boolean(c.isOutOfWarranty),
    decision: c.decision,
    rejectionReason: c.rejectionReason ?? null,
    registeredById: c.registeredById ?? null,
    registeredByName: c.registeredByName ?? null,
    decidedById: c.decidedById ?? null,
    decidedByName: c.decidedByName ?? null,
    decidedAt: c.decidedAt ?? null,
    replacementProductId: c.replacementProductId ?? null,
    replacementProductName: c.replacementProductName ?? null,
    replacementSerialNumber: c.replacementSerialNumber ?? null,
    replacementWarrantyId: c.replacementWarrantyId ?? null,
    replacementWarrantyNumber: c.replacementWarranty?.warrantyNumber ?? null,
    replacementPolicyApplied: c.replacementPolicyApplied ?? null,
    replacementSummaryText,
    limitOverride:
      c.limitOverrideAuthorizedById || c.limitOverrideReason
        ? {
            authorizedById: c.limitOverrideAuthorizedById ?? null,
            authorizedByName: c.limitOverrideAuthorizedByName ?? null,
            reason: c.limitOverrideReason ?? null,
          }
        : null,
    brandSnapshot: c.brandSnapshot ?? null,
    warranty: c.warranty ? formatWarrantySummary(c.warranty) : null,
    replacementWarranty: c.replacementWarranty
      ? formatWarrantySummary(c.replacementWarranty)
      : null,
    damagedUnit: c.damagedUnit ? formatDamagedUnit(c.damagedUnit, hideCost) : null,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

@Injectable()
export class WarrantyClaimsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly warrantiesService: WarrantiesService,
    private readonly batchesService: BatchesService,
    private readonly policiesService: PoliciesService,
    private readonly auditService: AuditService,
    private readonly warrantyReportsService: WarrantyReportsService,
  ) {}

  private async allocateClaimNumber(
    tx: Prisma.TransactionClient,
    businessId: string,
  ): Promise<number> {
    const rows = await tx.$queryRaw<Array<{ lastNumber: number }>>`
      INSERT INTO "pos_warranty_claim_counters" ("businessId", "lastNumber")
      VALUES (${businessId}, 1)
      ON CONFLICT ("businessId")
      DO UPDATE SET
        "lastNumber" = "pos_warranty_claim_counters"."lastNumber" + 1
      RETURNING "lastNumber"
    `;
    return Number(rows[0]?.lastNumber || 1);
  }

  private async resolveActorName(
    tx: Prisma.TransactionClient,
    actor: JwtPayload,
  ): Promise<string> {
    if (!actor?.sub) return 'Usuario';
    const user = await tx.user.findUnique({
      where: { id: actor.sub },
      select: { name: true, email: true },
    });
    return (user?.name || user?.email || 'Usuario').trim().slice(0, 120);
  }

  private async suggestSupplierForProduct(
    tx: Prisma.TransactionClient,
    businessId: string,
    productId: string | null,
  ): Promise<{ supplierId: string | null; supplierName: string | null }> {
    if (!productId) return { supplierId: null, supplierName: null };

    const lastPurchaseItem = await tx.purchaseItem.findFirst({
      where: {
        productId,
        purchase: {
          businessId,
          status: 'RECEIVED',
          supplierId: { not: null },
        },
      },
      orderBy: [{ purchase: { purchaseDate: 'desc' } }, { createdAt: 'desc' }],
      select: {
        purchase: {
          select: {
            supplierId: true,
            supplier: { select: { id: true, name: true } },
          },
        },
      },
    });

    if (lastPurchaseItem?.purchase?.supplier) {
      return {
        supplierId: lastPurchaseItem.purchase.supplier.id,
        supplierName: lastPurchaseItem.purchase.supplier.name,
      };
    }

    const prod = await tx.product.findFirst({
      where: { id: productId, businessId },
      select: {
        supplierId: true,
        supplier: { select: { id: true, name: true } },
      },
    });
    if (prod?.supplier) {
      return {
        supplierId: prod.supplier.id,
        supplierName: prod.supplier.name,
      };
    }

    return { supplierId: null, supplierName: null };
  }

  private readonly PIN_MAX_FAILED_ATTEMPTS = 5;
  private readonly PIN_LOCK_WINDOW_MS = 15 * 60 * 1000;

  /**
   * 375a: Cuenta cuántos reemplazos previos ya tuvo la misma unidad vendida
   * recorriendo `parentWarrantyId` hacia la garantía original (raíz = 0).
   */
  private async countReplacementsOnUnit(
    db: Prisma.TransactionClient | PrismaService,
    businessId: string,
    warrantyId: string,
  ): Promise<number> {
    let depth = 0;
    let currentId: string | null = warrantyId;
    const visited = new Set<string>();

    while (currentId && depth < 50) {
      if (visited.has(currentId)) break;
      visited.add(currentId);
      const row = await db.posWarranty.findFirst({
        where: { id: currentId, businessId },
        select: { parentWarrantyId: true },
      });
      if (!row?.parentWarrantyId) break;
      depth += 1;
      currentId = row.parentWarrantyId;
    }
    return depth;
  }

  /**
   * 375a: Cuenta reclamos anteriores del mismo cliente en los últimos 12 meses (excluyendo el reclamo actual).
   * Identificación por prioridad: customerId -> customerIdNumber -> customerPhone.
   * Devuelve `null` para Consumidor Final sin ninguno de esos tres datos.
   */
  private async countCustomerClaimsLast12Months(
    db: Prisma.TransactionClient | PrismaService,
    businessId: string,
    warranty: {
      customerId?: string | null;
      customerIdNumber?: string | null;
      customerPhone?: string | null;
    } | null | undefined,
    excludeClaimId: string,
  ): Promise<number | null> {
    if (!warranty) return null;

    let customerFilter: Prisma.PosWarrantyWhereInput | null = null;
    const cleanCustomerId = warranty.customerId?.trim() || null;
    const cleanIdNumber = warranty.customerIdNumber?.trim() || null;
    const cleanPhone = warranty.customerPhone?.trim() || null;

    if (cleanCustomerId) {
      customerFilter = { customerId: cleanCustomerId };
    } else if (cleanIdNumber) {
      customerFilter = {
        customerIdNumber: { equals: cleanIdNumber, mode: 'insensitive' },
      };
    } else if (cleanPhone) {
      customerFilter = {
        customerPhone: { equals: cleanPhone, mode: 'insensitive' },
      };
    } else {
      return null;
    }

    const since = new Date();
    since.setUTCFullYear(since.getUTCFullYear() - 1);

    return db.posWarrantyClaim.count({
      where: {
        businessId,
        id: { not: excludeClaimId },
        createdAt: { gte: since },
        warranty: customerFilter,
      },
    });
  }

  /**
   * 375a: Valida PIN de encargado (ENCARGADO / SUPERADMIN / dueño del grupo) para autorizar
   * un reemplazo por encima del límite. Usa `this.prisma` para que los intentos fallidos y el
   * bloqueo de rate-limit persistan incluso cuando la transacción principal hace rollback.
   */
  private async verifyManagerPinForLimitOverride(
    businessId: string,
    claimId: string,
    actorId: string,
    actorRole: string,
    pin: string,
    authorizerEmail?: string,
  ): Promise<{ id: string; name: string }> {
    const windowStart = new Date(Date.now() - this.PIN_LOCK_WINDOW_MS);
    const recentFailures = await this.prisma.posAuditLog.count({
      where: {
        businessId,
        action: 'WARRANTY_LIMIT_PIN_INVALIDO',
        userId: actorId,
        createdAt: { gte: windowStart },
      },
    });
    if (recentFailures >= this.PIN_MAX_FAILED_ATTEMPTS) {
      await this.auditService.record({
        businessId,
        userId: actorId,
        userRole: actorRole,
        action: 'WARRANTY_LIMIT_PIN_BLOQUEADO',
        entityType: 'PosWarrantyClaim',
        entityId: claimId,
        reason: 'Demasiados intentos fallidos con el PIN al autorizar límite de reemplazos',
      });
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: 'Too Many Requests',
          code: 'WARRANTY_LIMIT_PIN_LOCKED',
          message: 'Demasiados intentos fallidos con el PIN. Esperá unos minutos e intentá de nuevo.',
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    const authorizers = await getBranchAuthorizedUsers(this.prisma, businessId, {
      allowedEffectiveRoles: [UserRole.ENCARGADO, UserRole.SUPERADMIN],
      requirePin: true,
      email: authorizerEmail ? authorizerEmail.trim().toLowerCase() : undefined,
    });

    let matched: any = null;
    for (const auth of authorizers) {
      if (auth.pinHash && (await bcrypt.compare(pin, auth.pinHash))) {
        matched = auth;
        break;
      }
    }

    if (!matched) {
      await this.auditService.record({
        businessId,
        userId: actorId,
        userRole: actorRole,
        action: 'WARRANTY_LIMIT_PIN_INVALIDO',
        entityType: 'PosWarrantyClaim',
        entityId: claimId,
        reason: 'PIN de autorización incorrecto o usuario sin permisos de encargado al exceder límite de reemplazos',
      });
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'WARRANTY_LIMIT_AUTH_INVALID',
        message: 'PIN de autorización inválido o usuario sin permisos de encargado.',
      });
    }

    return {
      id: matched.id,
      name: matched.name || matched.email || 'Encargado',
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 1. REGISTRAR RECLAMO (CAJERO, VENDEDOR, ENCARGADO, SUPERADMIN)
  // ═══════════════════════════════════════════════════════════════════════════

  async createClaim(
    businessId: string,
    warrantyId: string,
    dto: CreateWarrantyClaimDto,
    actor: JwtPayload,
  ) {
    await this.warrantiesService.assertModuleEnabled(businessId);

    const reportedIssue = (dto.reportedIssue || '').trim();
    if (!reportedIssue) {
      throw new BadRequestException('Debés indicar el problema reportado por el cliente.');
    }
    const diagnosis = dto.diagnosis?.trim() || null;

    const created = await this.prisma.$transaction(async (tx) => {
      // Bloquear fila de garantía para garantizar unicidad de reclamo PENDING
      await tx.$queryRaw`
        SELECT "id" FROM "pos_warranties"
        WHERE "id" = ${warrantyId} AND "businessId" = ${businessId}
        FOR UPDATE
      `;

      const warranty = await tx.posWarranty.findFirst({
        where: { id: warrantyId, businessId },
        include: {
          product: { select: { id: true, name: true, attributes: true } },
          sale: { select: { id: true, invoiceNumber: true, invoiceDate: true } },
        },
      });
      if (!warranty) {
        throw new NotFoundException('Garantía no encontrada.');
      }

      if (warranty.status !== 'ACTIVE') {
        if (warranty.status === 'REPLACED') {
          const approvedWithoutWarranty = await tx.posWarrantyClaim.findFirst({
            where: {
              businessId,
              warrantyId: warranty.id,
              decision: 'APPROVED',
              OR: [
                { replacementPolicyApplied: 'NONE' },
                { replacementWarrantyId: null },
              ],
            },
            select: { id: true },
          });
          if (approvedWithoutWarranty) {
            throw new ConflictException({
              statusCode: 409,
              error: 'Conflict',
              code: 'WARRANTY_REPLACED_WITHOUT_WARRANTY',
              message: 'Este producto se entregó como reemplazo sin garantía.',
            });
          }
        }
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'WARRANTY_NOT_CLAIMABLE',
          message:
            warranty.status === 'REPLACED'
              ? 'Esta garantía ya fue reemplazada y no admite nuevos reclamos.'
              : 'Esta garantía está anulada y no admite reclamos.',
        });
      }

      const existingPending = await tx.posWarrantyClaim.findFirst({
        where: { businessId, warrantyId, decision: 'PENDING' },
        select: { id: true, claimNumber: true },
      });
      if (existingPending) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'WARRANTY_CLAIM_ALREADY_PENDING',
          message: `Esta garantía ya tiene un reclamo pendiente (${existingPending.claimNumber}).`,
        });
      }

      const num = await this.allocateClaimNumber(tx, businessId);
      const claimNumber = formatClaimNumber(num);
      const now = new Date();
      const isOutOfWarranty = now > new Date(warranty.endsAt);
      const actorName = await this.resolveActorName(tx, actor);
      const brandSnapshot = extractProductBrand(warranty.product?.attributes);

      const claim = await tx.posWarrantyClaim.create({
        data: {
          businessId,
          number: num,
          claimNumber,
          warrantyId: warranty.id,
          reportedIssue,
          diagnosis,
          isOutOfWarranty,
          decision: 'PENDING',
          registeredById: actor.sub || null,
          registeredByName: actorName,
          brandSnapshot,
        },
        include: {
          warranty: {
            include: {
              sale: { select: { id: true, invoiceNumber: true, invoiceDate: true } },
            },
          },
          replacementWarranty: true,
          damagedUnit: true,
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.CAJERO,
          action: 'WARRANTY_CLAIM_CREATED',
          entityType: 'PosWarrantyClaim',
          entityId: claim.id,
          after: {
            claimNumber,
            warrantyId: warranty.id,
            warrantyNumber: warranty.warrantyNumber,
            isOutOfWarranty,
          },
          reason: reportedIssue,
        },
        tx as any,
      );

      return claim;
    });

    return formatClaimSummary(created);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 2. LISTAR Y VER RECLAMO / ACTA IMPRIMIBLE
  // ═══════════════════════════════════════════════════════════════════════════

  async findAllClaims(
    businessId: string,
    query: ListWarrantyClaimsQueryDto,
    hideCost = false,
  ) {
    await this.warrantiesService.assertModuleEnabled(businessId);

    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const skip = (page - 1) * limit;

    const where: Prisma.PosWarrantyClaimWhereInput = { businessId };
    const andConditions: Prisma.PosWarrantyClaimWhereInput[] = [];

    if (query.decision) where.decision = query.decision;
    if (query.warrantyId) where.warrantyId = query.warrantyId;
    if (query.isOutOfWarranty === 'true') where.isOutOfWarranty = true;
    if (query.isOutOfWarranty === 'false') where.isOutOfWarranty = false;

    if (query.search && query.search.trim()) {
      const q = query.search.trim();
      andConditions.push({
        OR: [
          { claimNumber: { contains: q, mode: 'insensitive' } },
          { reportedIssue: { contains: q, mode: 'insensitive' } },
          { replacementSerialNumber: { contains: q, mode: 'insensitive' } },
          { brandSnapshot: { contains: q, mode: 'insensitive' } },
          { warranty: { warrantyNumber: { contains: q, mode: 'insensitive' } } },
          { warranty: { serialNumber: { contains: q, mode: 'insensitive' } } },
          { warranty: { customerName: { contains: q, mode: 'insensitive' } } },
          { warranty: { customerPhone: { contains: q, mode: 'insensitive' } } },
          { warranty: { productNameSnapshot: { contains: q, mode: 'insensitive' } } },
        ],
      });
    }

    if (query.from && query.from.trim()) {
      const fromStr = query.from.trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(fromStr)) {
        throw new BadRequestException('El parámetro "from" debe tener formato YYYY-MM-DD.');
      }
      andConditions.push({
        createdAt: { gte: parseLocalDateToUtc(fromStr, '00:00:00.000') },
      });
    }
    if (query.to && query.to.trim()) {
      const toStr = query.to.trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(toStr)) {
        throw new BadRequestException('El parámetro "to" debe tener formato YYYY-MM-DD.');
      }
      andConditions.push({
        createdAt: { lte: parseLocalDateToUtc(toStr, '23:59:59.999') },
      });
    }

    if (andConditions.length > 0) where.AND = andConditions;

    const [items, total] = await Promise.all([
      this.prisma.posWarrantyClaim.findMany({
        where,
        include: {
          warranty: {
            include: {
              sale: { select: { id: true, invoiceNumber: true, invoiceDate: true } },
            },
          },
          replacementWarranty: {
            include: {
              sale: { select: { id: true, invoiceNumber: true, invoiceDate: true } },
            },
          },
          damagedUnit: {
            include: {
              supplier: { select: { id: true, name: true } },
            },
          },
        },
        orderBy: [{ createdAt: 'desc' }, { number: 'desc' }],
        skip,
        take: limit,
      }),
      this.prisma.posWarrantyClaim.count({ where }),
    ]);

    return {
      data: items.map((c) => {
        const formatted = formatClaimSummary(c);
        if (hideCost && formatted.damagedUnit) {
          delete (formatted.damagedUnit as any).unitCost;
          delete (formatted.damagedUnit as any).lossAmount;
          delete (formatted.damagedUnit as any).creditAmount;
        }
        return formatted;
      }),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  /**
   * Devuelve el detalle completo del reclamo y todos los datos listos para imprimir
   * el acta de reclamo/reemplazo (negocio, cliente, comprobante original, garantía original,
   * nueva garantía de reemplazo si aplica, quién registró y quién decidió).
   */
  async findOneClaim(businessId: string, claimId: string, hideCost = false) {
    await this.warrantiesService.assertModuleEnabled(businessId);

    const claim = await this.prisma.posWarrantyClaim.findFirst({
      where: { id: claimId, businessId },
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
        warranty: {
          include: {
            sale: {
              select: {
                id: true,
                invoiceNumber: true,
                invoiceDate: true,
                total: true,
                paymentMethod: true,
              },
            },
            product: {
              select: { id: true, name: true, sku: true, barcode: true },
            },
          },
        },
        replacementProduct: {
          select: { id: true, name: true, sku: true, barcode: true, price: true },
        },
        replacementWarranty: {
          include: {
            sale: {
              select: { id: true, invoiceNumber: true, invoiceDate: true },
            },
          },
        },
        damagedUnit: {
          include: {
            supplier: { select: { id: true, name: true } },
          },
        },
      },
    });

    if (!claim) {
      throw new NotFoundException('Reclamo de garantía no encontrado.');
    }

    const base = formatClaimSummary(claim);
    if (hideCost && base.damagedUnit) {
      delete (base.damagedUnit as any).unitCost;
      delete (base.damagedUnit as any).lossAmount;
      delete (base.damagedUnit as any).creditAmount;
    }

    const [priorReplacements, customerClaimsLast12Months] = await Promise.all([
      this.countReplacementsOnUnit(this.prisma, businessId, claim.warrantyId),
      this.countCustomerClaimsLast12Months(this.prisma, businessId, claim.warranty, claim.id),
    ]);
    const replacementsOnThisUnit =
      claim.decision === 'APPROVED' ? priorReplacements + 1 : priorReplacements;
    const maxReplacementsPerUnit: number | null =
      (claim.business as any)?.warrantyMaxReplacementsPerUnit ?? null;
    const limitAction =
      (claim.business as any)?.warrantyLimitAction || 'REQUIRE_AUTHORIZATION';
    const replacementPolicy =
      claim.decision === 'APPROVED' && (claim as any).replacementPolicyApplied
        ? (claim as any).replacementPolicyApplied
        : ((claim.business as any)?.warrantyReplacementPolicy || 'CONTINUE_ORIGINAL');
    const limitReached =
      maxReplacementsPerUnit !== null && priorReplacements >= maxReplacementsPerUnit;

    return {
      ...base,
      replacementsOnThisUnit,
      maxReplacementsPerUnit,
      limitReached,
      limitAction,
      replacementPolicy,
      customerClaimsLast12Months,
      business: claim.business
        ? {
            id: claim.business.id,
            name: claim.business.name,
            taxId: claim.business.taxId ?? null,
            phone: claim.business.posPhone || claim.business.whatsappNumber || null,
            address: claim.business.posAddress ?? null,
            footer: claim.business.posFooter ?? null,
            logoUrl: claim.business.logoUrl ?? null,
            currency: claim.business.currency,
            warrantyReplacementPolicy: claim.business.warrantyReplacementPolicy,
            warrantyMaxReplacementsPerUnit: maxReplacementsPerUnit,
            warrantyLimitAction: limitAction,
          }
        : null,
      originalSale: claim.warranty?.sale
        ? {
            id: claim.warranty.sale.id,
            invoiceNumber: claim.warranty.sale.invoiceNumber,
            invoiceDate: claim.warranty.sale.invoiceDate,
            total: Number(claim.warranty.sale.total),
            paymentMethod: claim.warranty.sale.paymentMethod,
          }
        : null,
      replacementProduct: claim.replacementProduct
        ? {
            id: claim.replacementProduct.id,
            name: claim.replacementProduct.name,
            sku: claim.replacementProduct.sku ?? null,
            barcode: claim.replacementProduct.barcode ?? null,
            price: Number(claim.replacementProduct.price),
          }
        : null,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 3. APROBAR RECLAMO CON REEMPLAZO (SOLO ENCARGADO / DUEÑO / SUPERADMIN)
  // ═══════════════════════════════════════════════════════════════════════════

  async approveClaim(
    businessId: string,
    claimId: string,
    dto: ApproveWarrantyClaimDto,
    actor: JwtPayload,
    hideCost = false,
  ) {
    await this.warrantiesService.assertModuleEnabled(businessId);
    const policies = await this.policiesService.get(businessId);

    const updatedClaim = await this.prisma.$transaction(async (tx) => {
      // Bloquear reclamo
      const lockedClaimRows = await tx.$queryRaw<Array<{ id: string; warrantyId: string; decision: string }>>`
        SELECT "id", "warrantyId", "decision"
        FROM "pos_warranty_claims"
        WHERE "id" = ${claimId} AND "businessId" = ${businessId}
        FOR UPDATE
      `;
      if (!lockedClaimRows.length) {
        throw new NotFoundException('Reclamo de garantía no encontrado.');
      }
      if (lockedClaimRows[0].decision !== 'PENDING') {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'WARRANTY_CLAIM_ALREADY_DECIDED',
          message: 'Este reclamo ya fue decidido anteriormente.',
        });
      }

      // Bloquear garantía original
      await tx.$queryRaw`
        SELECT "id" FROM "pos_warranties"
        WHERE "id" = ${lockedClaimRows[0].warrantyId} AND "businessId" = ${businessId}
        FOR UPDATE
      `;

      const claim = await tx.posWarrantyClaim.findFirst({
        where: { id: claimId, businessId },
        include: {
          warranty: {
            include: {
              product: { include: { category: true } },
            },
          },
        },
      });
      if (!claim || !claim.warranty) {
        throw new NotFoundException('Reclamo o garantía no encontrados.');
      }
      if (claim.warranty.status !== 'ACTIVE') {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'WARRANTY_NOT_ACTIVE',
          message: 'La garantía original ya no está activa y no se puede aprobar un reemplazo.',
        });
      }

      const business = await tx.business.findUnique({
        where: { id: businessId },
        select: {
          id: true,
          tracksBatches: true,
          warrantyReplacementPolicy: true,
          warrantyMaxReplacementsPerUnit: true,
          warrantyLimitAction: true,
        },
      });
      if (!business) {
        throw new NotFoundException('Negocio no encontrado.');
      }

      // 375a: Verificar límite de reemplazos por unidad vendida
      const replacementsOnThisUnit = await this.countReplacementsOnUnit(
        tx,
        businessId,
        claim.warranty.id,
      );
      const maxReplacementsPerUnit: number | null =
        (business as any).warrantyMaxReplacementsPerUnit ?? null;
      const limitAction: string =
        (business as any).warrantyLimitAction || 'REQUIRE_AUTHORIZATION';
      const limitReached =
        maxReplacementsPerUnit !== null &&
        replacementsOnThisUnit >= maxReplacementsPerUnit;

      let limitOverrideAuthorizedById: string | null = null;
      let limitOverrideAuthorizedByName: string | null = null;
      let limitOverrideReason: string | null = null;

      if (limitReached && maxReplacementsPerUnit !== null) {
        const limitMessage = formatReplacementLimitMessage(
          replacementsOnThisUnit,
          maxReplacementsPerUnit,
        );
        if (limitAction === 'BLOCK') {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'WARRANTY_REPLACEMENT_LIMIT_REACHED',
            message: limitMessage,
            replacementsOnThisUnit,
            maxReplacementsPerUnit,
          });
        }

        // limitAction === 'REQUIRE_AUTHORIZATION'
        const cleanPin =
          typeof dto.authorizerPin === 'string' ? dto.authorizerPin.trim() : '';
        if (!cleanPin) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'WARRANTY_REPLACEMENT_AUTH_REQUIRED',
            message: limitMessage,
            replacementsOnThisUnit,
            maxReplacementsPerUnit,
          });
        }
        const cleanReason =
          typeof dto.limitOverrideReason === 'string'
            ? dto.limitOverrideReason.trim()
            : '';
        if (!cleanReason) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'WARRANTY_LIMIT_OVERRIDE_REASON_REQUIRED',
            message:
              'Debés indicar el motivo para autorizar un reemplazo por encima del límite.',
          });
        }

        const matchedAuth = await this.verifyManagerPinForLimitOverride(
          businessId,
          claim.id,
          actor.sub,
          actor.role || UserRole.ENCARGADO,
          cleanPin,
          dto.authorizerEmail,
        );
        limitOverrideAuthorizedById = matchedAuth.id;
        limitOverrideAuthorizedByName = matchedAuth.name;
        limitOverrideReason = cleanReason;
      }

      const policy = business.warrantyReplacementPolicy || 'CONTINUE_ORIGINAL';

      // Resolver producto de reemplazo (por defecto el mismo producto original)
      const replacementProductId =
        dto.replacementProductId?.trim() || claim.warranty.productId;
      if (!replacementProductId) {
        throw new BadRequestException(
          'Debés indicar el producto de reemplazo porque el producto original ya no existe.',
        );
      }

      const replProduct = await tx.product.findFirst({
        where: { id: replacementProductId, businessId },
        include: { category: true },
      });
      if (!replProduct || !replProduct.isActive) {
        throw new BadRequestException(
          'El producto de reemplazo no existe o está inactivo en este negocio.',
        );
      }
      assertNotVariantParent(replProduct);

      // Validar serie de reemplazo si el producto la exige y la política emitirá nueva garantía
      const replEffective = resolveEffectiveWarranty(replProduct, replProduct.category);
      const requiresSerial =
        policy !== 'NONE' &&
        (replEffective.requiresSerial ||
          (replProduct.id === claim.warranty.productId && Boolean(claim.warranty.serialNumber)));
      const cleanReplSerial = normalizeSerialNumber(dto.replacementSerialNumber);

      if (requiresSerial && !cleanReplSerial) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'WARRANTY_SERIAL_REQUIRED',
          message: `El producto de reemplazo "${replProduct.name}" exige número de serie.`,
        });
      }

      if (cleanReplSerial && policy !== 'NONE') {
        const activeConflict = await tx.posWarranty.findFirst({
          where: {
            businessId,
            status: 'ACTIVE',
            serialNumber: { equals: cleanReplSerial, mode: 'insensitive' },
          },
          select: { id: true, warrantyNumber: true, serialNumber: true },
        });
        if (activeConflict) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'WARRANTY_SERIAL_ALREADY_ACTIVE',
            message: `El número de serie "${activeConflict.serialNumber}" ya tiene una garantía activa (${activeConflict.warrantyNumber}).`,
          });
        }
      }

      // Resolver proveedor de la unidad dañada (indicado o sugerido de la última compra del producto original)
      let supplierId: string | null = null;
      let supplierName: string | null = null;
      if (dto.supplierId && dto.supplierId.trim()) {
        const sup = await tx.supplier.findFirst({
          where: { id: dto.supplierId.trim(), businessId },
          select: { id: true, name: true },
        });
        if (!sup) {
          throw new BadRequestException(
            'El proveedor indicado no existe o no pertenece a este negocio.',
          );
        }
        supplierId = sup.id;
        supplierName = sup.name;
      } else {
        const suggested = await this.suggestSupplierForProduct(
          tx,
          businessId,
          claim.warranty.productId,
        );
        supplierId = suggested.supplierId;
        supplierName = suggested.supplierName;
      }

      const actorId = actor.sub;
      const actorName = await this.resolveActorName(tx, actor);
      const now = new Date();

      // Descontar 1 unidad del producto de reemplazo (sin venta ni caja), respetando lotes/FEFO y allowNegativeStock
      let replacementUnitCost = replProduct.cost != null ? Number(replProduct.cost) : 0;

      if (replProduct.trackStock) {
        const lockedProdRows = await tx.$queryRaw<
          Array<{ stock: Prisma.Decimal; reservedStock: Prisma.Decimal; cost: Prisma.Decimal | null }>
        >`
          SELECT "stock", "reservedStock", "cost"
          FROM "pos_products"
          WHERE "id" = ${replProduct.id} AND "businessId" = ${businessId}
          FOR UPDATE
        `;
        if (!lockedProdRows.length) {
          throw new NotFoundException('Producto de reemplazo no encontrado.');
        }

        const stockBefore = round3(Number(lockedProdRows[0].stock));
        const reservedBefore = round3(Number(lockedProdRows[0].reservedStock || 0));
        const prodCost =
          lockedProdRows[0].cost != null ? Number(lockedProdRows[0].cost) : replacementUnitCost;
        replacementUnitCost = prodCost;

        const isTracked = this.batchesService.isTracked(business, replProduct);
        const baseConcept = `Reemplazo por garantía ${claim.claimNumber} (${claim.warranty.warrantyNumber})`;

        if (isTracked) {
          const allocations = await this.batchesService.allocateFefo(tx, {
            businessId,
            productId: replProduct.id,
            qty: 1,
          });
          const postProd = await tx.product.findUnique({
            where: { id: replProduct.id },
            select: { stock: true },
          });
          const stockAfter = postProd ? round3(Number(postProd.stock)) : round3(stockBefore - 1);

          let allocQtySum = 0;
          let allocCostSum = 0;
          let hasBatchCost = false;
          for (const a of allocations) {
            allocQtySum += a.quantity;
            if (a.cost != null) {
              hasBatchCost = true;
              allocCostSum += a.quantity * Number(a.cost);
            }
          }
          if (hasBatchCost && allocQtySum > 0) {
            replacementUnitCost = round2(allocCostSum / allocQtySum);
          }

          for (const a of allocations) {
            const batchRange =
              a.batchStockBefore !== undefined && a.batchStockAfter !== undefined
                ? `, lote ${a.batchStockBefore} → ${a.batchStockAfter}`
                : '';
            await tx.stockMovement.create({
              data: {
                businessId,
                productId: replProduct.id,
                userId: actorId,
                type: StockMovementType.GARANTIA,
                quantity: -a.quantity,
                stockBefore,
                stockAfter,
                cost:
                  a.cost != null
                    ? new Prisma.Decimal(Number(a.cost).toFixed(4))
                    : prodCost > 0
                      ? new Prisma.Decimal(prodCost.toFixed(4))
                      : null,
                concept: `${baseConcept} (Lote: ${a.batchNumber}${batchRange})`,
                reference: claim.claimNumber,
                batchId: a.batchId,
              },
            });
          }
        } else {
          const available = round3(stockBefore - reservedBefore);
          if (available < 1 && !policies.allowNegativeStock) {
            throw new UnprocessableEntityException({
              statusCode: 422,
              error: 'Unprocessable Entity',
              code: 'INSUFFICIENT_STOCK',
              message: `No hay existencia disponible de "${replProduct.name}" para realizar el reemplazo (disponible: ${available}).`,
            });
          }

          const updatedProd = await tx.product.update({
            where: { id: replProduct.id },
            data: { stock: { decrement: 1 } },
            select: { stock: true },
          });
          const stockAfter = round3(Number(updatedProd.stock));

          await tx.stockMovement.create({
            data: {
              businessId,
              productId: replProduct.id,
              userId: actorId,
              type: StockMovementType.GARANTIA,
              quantity: -1,
              stockBefore,
              stockAfter,
              cost: prodCost > 0 ? new Prisma.Decimal(prodCost.toFixed(4)) : null,
              concept: baseConcept,
              reference: claim.claimNumber,
            },
          });
        }
      }

      // Marcar garantía original como REPLACED
      await tx.posWarranty.update({
        where: { id: claim.warranty.id },
        data: { status: 'REPLACED' },
      });

      // Crear nueva garantía para el reemplazo según política del negocio (NONE = sin garantía nueva)
      let replacementWarranty: any = null;
      let newWarrantyNumber: string | null = null;

      if (policy !== 'NONE') {
        let newDuration = claim.warranty.warrantyDuration;
        let newUnit = claim.warranty.warrantyUnit;
        let newTerms = claim.warranty.warrantyTermsSnapshot;
        let newEndsAt = new Date(claim.warranty.endsAt);

        if (policy === 'RESTART') {
          if (replEffective.enabled && replEffective.duration && replEffective.unit) {
            newDuration = replEffective.duration;
            newUnit = replEffective.unit;
            newTerms = replEffective.terms ?? newTerms;
          }
          newEndsAt = computeWarrantyEndsAt(
            now,
            newDuration,
            normalizeWarrantyUnit(newUnit) ?? 'MONTHS',
          );
        }

        const newWarrantyNum = await this.warrantiesService.allocateWarrantyNumbers(
          tx,
          businessId,
          1,
        );
        newWarrantyNumber = formatWarrantyNumber(newWarrantyNum);

        replacementWarranty = await tx.posWarranty.create({
          data: {
            businessId,
            number: newWarrantyNum,
            warrantyNumber: newWarrantyNumber,
            saleId: claim.warranty.saleId,
            saleItemId: claim.warranty.saleItemId,
            productId: replProduct.id,
            productNameSnapshot: replProduct.name,
            productCodeSnapshot: replProduct.sku || replProduct.barcode || null,
            unitPriceSnapshot: round2(Number(replProduct.price)),
            warrantyDuration: newDuration,
            warrantyUnit: newUnit,
            warrantyTermsSnapshot: newTerms,
            serialNumber: cleanReplSerial,
            customerId: claim.warranty.customerId,
            customerName: claim.warranty.customerName,
            customerIdNumber: claim.warranty.customerIdNumber,
            customerPhone: claim.warranty.customerPhone,
            sellerId: actorId,
            sellerName: actorName,
            startsAt: now,
            endsAt: newEndsAt,
            status: 'ACTIVE',
            parentWarrantyId: claim.warranty.id,
          },
        });
      }

      // Registrar unidad dañada en PENDING_SUPPLIER
      // Decisión #1 de Alex: unitCost = costo del producto de reemplazo que salió; productId = producto dañado (original)
      const brandSnapshot =
        claim.brandSnapshot ||
        extractProductBrand(claim.warranty.product?.attributes) ||
        extractProductBrand(replProduct.attributes);

      await tx.posWarrantyDamagedUnit.create({
        data: {
          businessId,
          claimId: claim.id,
          warrantyId: claim.warranty.id,
          productId: claim.warranty.productId,
          productNameSnapshot: claim.warranty.productNameSnapshot,
          productCodeSnapshot: claim.warranty.productCodeSnapshot,
          brandSnapshot,
          serialNumber: claim.warranty.serialNumber,
          unitCost: round2(replacementUnitCost),
          supplierId,
          supplierNameSnapshot: supplierName,
          status: 'PENDING_SUPPLIER',
          lossAmount: 0,
        },
      });

      const savedClaim = await tx.posWarrantyClaim.update({
        where: { id: claim.id },
        data: {
          decision: 'APPROVED',
          ...(dto.diagnosis !== undefined ? { diagnosis: dto.diagnosis.trim() || null } : {}),
          decidedById: actorId,
          decidedByName: actorName,
          decidedAt: now,
          replacementProductId: replProduct.id,
          replacementProductName: replProduct.name,
          replacementSerialNumber: cleanReplSerial,
          replacementWarrantyId: replacementWarranty ? replacementWarranty.id : null,
          replacementPolicyApplied: policy,
          limitOverrideAuthorizedById,
          limitOverrideAuthorizedByName,
          limitOverrideReason,
          brandSnapshot,
        },
        include: {
          warranty: {
            include: {
              sale: { select: { id: true, invoiceNumber: true, invoiceDate: true } },
            },
          },
          replacementWarranty: {
            include: {
              sale: { select: { id: true, invoiceNumber: true, invoiceDate: true } },
            },
          },
          damagedUnit: {
            include: {
              supplier: { select: { id: true, name: true } },
            },
          },
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: actorId,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'WARRANTY_CLAIM_APPROVED',
          entityType: 'PosWarrantyClaim',
          entityId: claim.id,
          approvedById: limitOverrideAuthorizedById ?? undefined,
          after: {
            claimNumber: claim.claimNumber,
            originalWarrantyNumber: claim.warranty.warrantyNumber,
            replacementWarrantyNumber: newWarrantyNumber,
            replacementProductId: replProduct.id,
            replacementSerialNumber: cleanReplSerial,
            unitCost: round2(replacementUnitCost),
            policy,
            replacementsOnThisUnit: replacementsOnThisUnit + 1,
            maxReplacementsPerUnit,
            limitOverrideAuthorizedById,
            limitOverrideAuthorizedByName,
            limitOverrideReason,
          },
          reason: limitOverrideReason
            ? `Reclamo ${claim.claimNumber} aprobado con autorización por límite (${limitOverrideReason})`
            : newWarrantyNumber
              ? `Reclamo ${claim.claimNumber} aprobado con reemplazo ${newWarrantyNumber}`
              : `Reclamo ${claim.claimNumber} aprobado con reemplazo sin garantía`,
        },
        tx as any,
      );

      return {
        savedClaim,
        replacementsOnThisUnit: replacementsOnThisUnit + 1,
        maxReplacementsPerUnit,
        limitReached,
        limitAction,
        replacementPolicy: policy,
      };
    });

    return {
      ...formatClaimSummary(updatedClaim.savedClaim, hideCost),
      replacementsOnThisUnit: updatedClaim.replacementsOnThisUnit,
      maxReplacementsPerUnit: updatedClaim.maxReplacementsPerUnit,
      limitReached: updatedClaim.limitReached,
      limitAction: updatedClaim.limitAction,
      replacementPolicy: updatedClaim.replacementPolicy,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 4. RECHAZAR RECLAMO (SOLO ENCARGADO / DUEÑO / SUPERADMIN)
  // ═══════════════════════════════════════════════════════════════════════════

  async rejectClaim(
    businessId: string,
    claimId: string,
    dto: RejectWarrantyClaimDto,
    actor: JwtPayload,
    hideCost = false,
  ) {
    await this.warrantiesService.assertModuleEnabled(businessId);

    const rejectionReason = (dto.rejectionReason || '').trim();
    if (!rejectionReason) {
      throw new BadRequestException('El motivo de rechazo es obligatorio.');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<Array<{ id: string; decision: string }>>`
        SELECT "id", "decision"
        FROM "pos_warranty_claims"
        WHERE "id" = ${claimId} AND "businessId" = ${businessId}
        FOR UPDATE
      `;
      if (!lockedRows.length) {
        throw new NotFoundException('Reclamo de garantía no encontrado.');
      }
      if (lockedRows[0].decision !== 'PENDING') {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'WARRANTY_CLAIM_ALREADY_DECIDED',
          message: 'Este reclamo ya fue decidido anteriormente.',
        });
      }

      const actorName = await this.resolveActorName(tx, actor);
      const now = new Date();

      const claim = await tx.posWarrantyClaim.update({
        where: { id: claimId },
        data: {
          decision: 'REJECTED',
          rejectionReason,
          ...(dto.diagnosis !== undefined ? { diagnosis: dto.diagnosis.trim() || null } : {}),
          decidedById: actor.sub || null,
          decidedByName: actorName,
          decidedAt: now,
        },
        include: {
          warranty: {
            include: {
              sale: { select: { id: true, invoiceNumber: true, invoiceDate: true } },
            },
          },
          replacementWarranty: true,
          damagedUnit: true,
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'WARRANTY_CLAIM_REJECTED',
          entityType: 'PosWarrantyClaim',
          entityId: claim.id,
          after: {
            claimNumber: claim.claimNumber,
            decision: 'REJECTED',
            rejectionReason,
          },
          reason: rejectionReason,
        },
        tx as any,
      );

      return claim;
    });

    return formatClaimSummary(updated, hideCost);
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 5. UNIDADES DAÑADAS Y DEVOLUCIÓN AL PROVEEDOR (POR LOTE)
  // ═══════════════════════════════════════════════════════════════════════════

  async findAllDamagedUnits(
    businessId: string,
    query: ListDamagedUnitsQueryDto,
    hideCost = false,
  ) {
    await this.warrantiesService.assertModuleEnabled(businessId);

    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const skip = (page - 1) * limit;

    const where: Prisma.PosWarrantyDamagedUnitWhereInput = { businessId };
    const andConditions: Prisma.PosWarrantyDamagedUnitWhereInput[] = [];

    if (query.status) where.status = query.status;
    if (query.supplierId) where.supplierId = query.supplierId;

    if (query.search && query.search.trim()) {
      const q = query.search.trim();
      andConditions.push({
        OR: [
          { productNameSnapshot: { contains: q, mode: 'insensitive' } },
          { productCodeSnapshot: { contains: q, mode: 'insensitive' } },
          { brandSnapshot: { contains: q, mode: 'insensitive' } },
          { serialNumber: { contains: q, mode: 'insensitive' } },
          { supplierNameSnapshot: { contains: q, mode: 'insensitive' } },
          { sentReference: { contains: q, mode: 'insensitive' } },
          { creditReference: { contains: q, mode: 'insensitive' } },
          { claim: { claimNumber: { contains: q, mode: 'insensitive' } } },
          { warranty: { warrantyNumber: { contains: q, mode: 'insensitive' } } },
        ],
      });
    }

    if (query.from && query.from.trim()) {
      const fromStr = query.from.trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(fromStr)) {
        throw new BadRequestException('El parámetro "from" debe tener formato YYYY-MM-DD.');
      }
      andConditions.push({
        createdAt: { gte: parseLocalDateToUtc(fromStr, '00:00:00.000') },
      });
    }
    if (query.to && query.to.trim()) {
      const toStr = query.to.trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(toStr)) {
        throw new BadRequestException('El parámetro "to" debe tener formato YYYY-MM-DD.');
      }
      andConditions.push({
        createdAt: { lte: parseLocalDateToUtc(toStr, '23:59:59.999') },
      });
    }

    if (andConditions.length > 0) where.AND = andConditions;

    const [items, total] = await Promise.all([
      this.prisma.posWarrantyDamagedUnit.findMany({
        where,
        include: {
          claim: { select: { id: true, claimNumber: true } },
          warranty: { select: { id: true, warrantyNumber: true } },
          supplier: { select: { id: true, name: true } },
        },
        orderBy: [{ createdAt: 'desc' }],
        skip,
        take: limit,
      }),
      this.prisma.posWarrantyDamagedUnit.count({ where }),
    ]);

    return {
      data: items.map((u) => formatDamagedUnit(u, hideCost)),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async sendDamagedUnitsToSupplier(
    businessId: string,
    dto: SendDamagedUnitsDto,
    actor: JwtPayload,
    hideCost = false,
  ) {
    await this.warrantiesService.assertModuleEnabled(businessId);

    const uniqueIds = Array.from(new Set(dto.ids.map((id) => id.trim()).filter(Boolean))).sort();
    if (uniqueIds.length === 0) {
      throw new BadRequestException('Debés indicar al menos una unidad dañada.');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      let overrideSupplier: { id: string; name: string } | null = null;
      if (dto.supplierId && dto.supplierId.trim()) {
        overrideSupplier = await tx.supplier.findFirst({
          where: { id: dto.supplierId.trim(), businessId },
          select: { id: true, name: true },
        });
        if (!overrideSupplier) {
          throw new BadRequestException(
            'El proveedor indicado no existe o no pertenece a este negocio.',
          );
        }
      }

      // 457a: Bloquear filas en orden determinístico antes de leer/actualizar estado
      const lockedRows = await tx.$queryRaw<Array<{ id: string; status: string }>>`
        SELECT "id", "status"::text AS "status"
        FROM "pos_warranty_damaged_units"
        WHERE "businessId" = ${businessId}
          AND "id" = ANY(${uniqueIds}::text[])
        ORDER BY "id" ASC
        FOR UPDATE
      `;

      if (lockedRows.length !== uniqueIds.length) {
        throw new NotFoundException(
          'Una o más unidades dañadas no existen o no pertenecen a este negocio.',
        );
      }

      const units = await tx.posWarrantyDamagedUnit.findMany({
        where: { businessId, id: { in: uniqueIds } },
        include: { claim: { select: { claimNumber: true } } },
      });

      if (units.length !== uniqueIds.length) {
        throw new NotFoundException(
          'Una o más unidades dañadas no existen o no pertenecen a este negocio.',
        );
      }

      const invalid = units.find((u) => u.status !== 'PENDING_SUPPLIER');
      if (invalid) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'DAMAGED_UNIT_INVALID_STATUS',
          message: `La unidad del reclamo ${invalid.claim?.claimNumber || invalid.id} no está en estado "Pendiente con proveedor" (estado actual: ${invalid.status}).`,
        });
      }

      const now = new Date();
      const actorName = await this.resolveActorName(tx, actor);
      const sentReference = dto.sentReference?.trim() || null;
      const sentNotes = dto.sentNotes?.trim() || null;

      const updateRes = await tx.posWarrantyDamagedUnit.updateMany({
        where: { businessId, id: { in: uniqueIds }, status: 'PENDING_SUPPLIER' },
        data: {
          status: 'SENT_TO_SUPPLIER',
          sentToSupplierAt: now,
          sentById: actor?.sub || null,
          sentByName: actorName,
          sentReference,
          sentNotes,
          ...(overrideSupplier
            ? {
                supplierId: overrideSupplier.id,
                supplierNameSnapshot: overrideSupplier.name,
              }
            : {}),
        },
      });

      if (updateRes.count !== uniqueIds.length) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'DAMAGED_UNIT_INVALID_STATUS',
          message:
            'Una o más unidades dañadas ya cambiaron de estado. Actualizá la pantalla e intentá de nuevo.',
        });
      }

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'WARRANTY_DAMAGED_UNITS_SENT',
          entityType: 'PosWarrantyDamagedUnit',
          entityId: uniqueIds[0],
          after: {
            count: uniqueIds.length,
            ids: uniqueIds,
            supplierId: overrideSupplier?.id ?? null,
            sentReference,
          },
          reason: sentNotes || `Envío de ${uniqueIds.length} unidad(es) dañada(s) al proveedor`,
        },
        tx as any,
      );

      return tx.posWarrantyDamagedUnit.findMany({
        where: { businessId, id: { in: uniqueIds } },
        include: {
          claim: { select: { id: true, claimNumber: true } },
          warranty: { select: { id: true, warrantyNumber: true } },
          supplier: { select: { id: true, name: true } },
        },
      });
    });

    return {
      updatedCount: updated.length,
      units: updated.map((u) => formatDamagedUnit(u, hideCost)),
    };
  }

  async resolveDamagedUnits(
    businessId: string,
    dto: ResolveDamagedUnitsDto,
    actor: JwtPayload,
    hideCost = false,
  ) {
    await this.warrantiesService.assertModuleEnabled(businessId);

    const uniqueIds = Array.from(new Set(dto.ids.map((id) => id.trim()).filter(Boolean))).sort();
    if (uniqueIds.length === 0) {
      throw new BadRequestException('Debés indicar al menos una unidad dañada.');
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const business = await tx.business.findUnique({
        where: { id: businessId },
        select: { id: true, tracksBatches: true },
      });
      if (!business) throw new NotFoundException('Negocio no encontrado.');

      // 457a: Bloquear filas en orden determinístico para evitar doble suma de inventario por doble clic o concurrencia
      const lockedRows = await tx.$queryRaw<Array<{ id: string; status: string }>>`
        SELECT "id", "status"::text AS "status"
        FROM "pos_warranty_damaged_units"
        WHERE "businessId" = ${businessId}
          AND "id" = ANY(${uniqueIds}::text[])
        ORDER BY "id" ASC
        FOR UPDATE
      `;

      if (lockedRows.length !== uniqueIds.length) {
        throw new NotFoundException(
          'Una o más unidades dañadas no existen o no pertenecen a este negocio.',
        );
      }

      const units = await tx.posWarrantyDamagedUnit.findMany({
        where: { businessId, id: { in: uniqueIds } },
        include: {
          claim: { select: { id: true, claimNumber: true } },
          warranty: { select: { id: true, warrantyNumber: true } },
        },
        orderBy: { createdAt: 'asc' },
      });

      if (units.length !== uniqueIds.length) {
        throw new NotFoundException(
          'Una o más unidades dañadas no existen o no pertenecen a este negocio.',
        );
      }

      const alreadyResolved = units.find(
        (u) => u.status !== 'PENDING_SUPPLIER' && u.status !== 'SENT_TO_SUPPLIER',
      );
      if (alreadyResolved) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'DAMAGED_UNIT_ALREADY_RESOLVED',
          message: `La unidad del reclamo ${alreadyResolved.claim?.claimNumber || alreadyResolved.id} ya fue resuelta (${alreadyResolved.status}).`,
        });
      }

      const actorId = actor.sub;
      const actorName = await this.resolveActorName(tx, actor);
      const now = new Date();
      const resolvedNotes = dto.resolvedNotes?.trim() || null;
      const creditReference = dto.creditReference?.trim() || null;
      const todayYmd = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'America/Managua',
      }).format(now);

      // Para RESOLVED_CREDIT con monto total en lote, distribuir por unidad (o usar unitCost si no se envió)
      const perUnitCredits: number[] = [];
      if (dto.resolution === 'RESOLVED_CREDIT') {
        if (dto.creditAmount !== undefined && dto.creditAmount !== null) {
          const totalCredit = round2(dto.creditAmount);
          const baseShare = round2(totalCredit / units.length);
          let assigned = 0;
          for (let i = 0; i < units.length; i++) {
            const share =
              i === units.length - 1 ? round2(totalCredit - assigned) : baseShare;
            assigned = round2(assigned + share);
            perUnitCredits.push(Math.max(0, share));
          }
        } else {
          for (const u of units) {
            perUnitCredits.push(round2(u.unitCost));
          }
        }
      }

      const results: any[] = [];

      for (let idx = 0; idx < units.length; idx++) {
        const unit = units[idx];
        const claimRef = unit.claim?.claimNumber || unit.id;

        if (dto.resolution === 'RESOLVED_REPLACED') {
          // 457a: Exigir estado esperado en el UPDATE antes de tocar inventario
          const claimRes = await tx.posWarrantyDamagedUnit.updateMany({
            where: {
              id: unit.id,
              businessId,
              status: { in: ['PENDING_SUPPLIER', 'SENT_TO_SUPPLIER'] },
            },
            data: {
              status: 'RESOLVED_REPLACED',
              lossAmount: 0,
              creditAmount: null,
              creditReference: null,
              resolvedAt: now,
              resolvedById: actorId,
              resolvedByName: actorName,
              resolvedNotes,
            },
          });
          if (claimRes.count !== 1) {
            throw new ConflictException({
              statusCode: 409,
              error: 'Conflict',
              code: 'DAMAGED_UNIT_ALREADY_RESOLVED',
              message: `La unidad del reclamo ${claimRef} ya fue resuelta.`,
            });
          }

          // Decisión #1 de Alex: la reposición del proveedor entra al stock del producto dañado (original)
          if (unit.productId) {
            const origProduct = await tx.product.findFirst({
              where: { id: unit.productId, businessId },
            });

            if (origProduct && origProduct.trackStock) {
              const lockedProdRows = await tx.$queryRaw<
                Array<{ stock: Prisma.Decimal }>
              >`
                SELECT "stock"
                FROM "pos_products"
                WHERE "id" = ${origProduct.id} AND "businessId" = ${businessId}
                FOR UPDATE
              `;
              const stockBefore = lockedProdRows.length
                ? round3(Number(lockedProdRows[0].stock))
                : round3(Number(origProduct.stock));

              const baseConcept = `Reposición de proveedor por garantía ${claimRef} (${unit.warranty?.warrantyNumber || ''})`.trim();
              const isTracked = this.batchesService.isTracked(business, origProduct);

              if (isTracked) {
                const batchCode = dto.batchNumber?.trim() || `GAR-${todayYmd.replace(/-/g, '')}`;
                const batch = await this.batchesService.receive(tx, {
                  businessId,
                  productId: origProduct.id,
                  batchNumber: batchCode,
                  expiryDate: dto.expiryDate || null,
                  qty: 1,
                  cost: unit.unitCost > 0 ? unit.unitCost : null,
                });
                const postProd = await tx.product.findUnique({
                  where: { id: origProduct.id },
                  select: { stock: true },
                });
                const stockAfter = postProd
                  ? round3(Number(postProd.stock))
                  : round3(stockBefore + 1);

                await tx.stockMovement.create({
                  data: {
                    businessId,
                    productId: origProduct.id,
                    userId: actorId,
                    type: StockMovementType.REPOSICION_GARANTIA,
                    quantity: 1,
                    stockBefore,
                    stockAfter,
                    cost:
                      unit.unitCost > 0
                        ? new Prisma.Decimal(unit.unitCost.toFixed(4))
                        : null,
                    concept: `${baseConcept} (Lote: ${batch.batchNumber})`,
                    reference: claimRef,
                    batchId: batch.id,
                  },
                });
              } else {
                const updatedProd = await tx.product.update({
                  where: { id: origProduct.id },
                  data: { stock: { increment: 1 } },
                  select: { stock: true },
                });
                const stockAfter = round3(Number(updatedProd.stock));

                await tx.stockMovement.create({
                  data: {
                    businessId,
                    productId: origProduct.id,
                    userId: actorId,
                    type: StockMovementType.REPOSICION_GARANTIA,
                    quantity: 1,
                    stockBefore,
                    stockAfter,
                    cost:
                      unit.unitCost > 0
                        ? new Prisma.Decimal(unit.unitCost.toFixed(4))
                        : null,
                    concept: baseConcept,
                    reference: claimRef,
                  },
                });
              }
            }
          }

          const saved = await tx.posWarrantyDamagedUnit.findUniqueOrThrow({
            where: { id: unit.id },
            include: {
              claim: { select: { id: true, claimNumber: true } },
              warranty: { select: { id: true, warrantyNumber: true } },
              supplier: { select: { id: true, name: true } },
            },
          });
          results.push(saved);
        } else if (dto.resolution === 'RESOLVED_CREDIT') {
          // Decisión #3 de Alex: se guarda en la unidad dañada sin tocar cuentas por pagar
          const claimRes = await tx.posWarrantyDamagedUnit.updateMany({
            where: {
              id: unit.id,
              businessId,
              status: { in: ['PENDING_SUPPLIER', 'SENT_TO_SUPPLIER'] },
            },
            data: {
              status: 'RESOLVED_CREDIT',
              lossAmount: 0,
              creditAmount: perUnitCredits[idx],
              creditReference,
              resolvedAt: now,
              resolvedById: actorId,
              resolvedByName: actorName,
              resolvedNotes,
            },
          });
          if (claimRes.count !== 1) {
            throw new ConflictException({
              statusCode: 409,
              error: 'Conflict',
              code: 'DAMAGED_UNIT_ALREADY_RESOLVED',
              message: `La unidad del reclamo ${claimRef} ya fue resuelta.`,
            });
          }
          const saved = await tx.posWarrantyDamagedUnit.findUniqueOrThrow({
            where: { id: unit.id },
            include: {
              claim: { select: { id: true, claimNumber: true } },
              warranty: { select: { id: true, warrantyNumber: true } },
              supplier: { select: { id: true, name: true } },
            },
          });
          results.push(saved);
        } else {
          // RESOLVED_REJECTED: pérdida = costo de la unidad, nada entra al stock
          const claimRes = await tx.posWarrantyDamagedUnit.updateMany({
            where: {
              id: unit.id,
              businessId,
              status: { in: ['PENDING_SUPPLIER', 'SENT_TO_SUPPLIER'] },
            },
            data: {
              status: 'RESOLVED_REJECTED',
              lossAmount: round2(unit.unitCost),
              creditAmount: null,
              creditReference: null,
              resolvedAt: now,
              resolvedById: actorId,
              resolvedByName: actorName,
              resolvedNotes,
            },
          });
          if (claimRes.count !== 1) {
            throw new ConflictException({
              statusCode: 409,
              error: 'Conflict',
              code: 'DAMAGED_UNIT_ALREADY_RESOLVED',
              message: `La unidad del reclamo ${claimRef} ya fue resuelta.`,
            });
          }
          const saved = await tx.posWarrantyDamagedUnit.findUniqueOrThrow({
            where: { id: unit.id },
            include: {
              claim: { select: { id: true, claimNumber: true } },
              warranty: { select: { id: true, warrantyNumber: true } },
              supplier: { select: { id: true, name: true } },
            },
          });
          results.push(saved);
        }
      }

      await this.auditService.record(
        {
          businessId,
          userId: actorId,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'WARRANTY_DAMAGED_UNITS_RESOLVED',
          entityType: 'PosWarrantyDamagedUnit',
          entityId: uniqueIds[0],
          after: {
            count: results.length,
            ids: uniqueIds,
            resolution: dto.resolution,
            creditReference,
            totalLoss: round2(results.reduce((s, r) => s + Number(r.lossAmount || 0), 0)),
          },
          reason:
            resolvedNotes ||
            `Resolución de ${results.length} unidad(es) dañada(s): ${dto.resolution}`,
        },
        tx as any,
      );

      return results;
    });

    return {
      resolvedCount: updated.length,
      resolution: dto.resolution,
      units: updated.map((u) => formatDamagedUnit(u, hideCost)),
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 6. REPORTES DE GARANTÍAS
  // ═══════════════════════════════════════════════════════════════════════════

  async getReports(businessId: string, query: WarrantyReportsQueryDto) {
    await this.warrantiesService.assertModuleEnabled(businessId);

    const now = new Date();
    let fromDate: Date | undefined;
    let toDate: Date | undefined;

    if (query.from && query.from.trim()) {
      const fromStr = query.from.trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(fromStr)) {
        throw new BadRequestException('El parámetro "from" debe tener formato YYYY-MM-DD.');
      }
      fromDate = parseLocalDateToUtc(fromStr, '00:00:00.000');
    }
    if (query.to && query.to.trim()) {
      const toStr = query.to.trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(toStr)) {
        throw new BadRequestException('El parámetro "to" debe tener formato YYYY-MM-DD.');
      }
      toDate = parseLocalDateToUtc(toStr, '23:59:59.999');
    }

    const dateFilter =
      fromDate || toDate
        ? {
            ...(fromDate ? { gte: fromDate } : {}),
            ...(toDate ? { lte: toDate } : {}),
          }
        : undefined;

    const [
      warrantiesSoldInPeriod,
      activeValidCount,
      activeExpiredCount,
      replacedCount,
      voidedCount,
      claimsInPeriod,
      pendingSupplierUnits,
      damagedUnitsInPeriod,
    ] = await Promise.all([
      this.prisma.posWarranty.count({
        where: {
          businessId,
          parentWarrantyId: null,
          ...(dateFilter ? { startsAt: dateFilter } : {}),
        },
      }),
      this.prisma.posWarranty.count({
        where: { businessId, status: 'ACTIVE', endsAt: { gte: now } },
      }),
      this.prisma.posWarranty.count({
        where: { businessId, status: 'ACTIVE', endsAt: { lt: now } },
      }),
      this.prisma.posWarranty.count({
        where: {
          businessId,
          status: 'REPLACED',
          ...(dateFilter ? { updatedAt: dateFilter } : {}),
        },
      }),
      this.prisma.posWarranty.count({
        where: {
          businessId,
          status: 'VOID',
          ...(dateFilter ? { voidedAt: dateFilter } : {}),
        },
      }),
      this.prisma.posWarrantyClaim.findMany({
        where: {
          businessId,
          ...(dateFilter ? { createdAt: dateFilter } : {}),
        },
        include: {
          warranty: {
            select: {
              productId: true,
              productNameSnapshot: true,
            },
          },
          damagedUnit: {
            select: {
              status: true,
              unitCost: true,
              lossAmount: true,
              creditAmount: true,
              supplierId: true,
              supplierNameSnapshot: true,
            },
          },
        },
      }),
      this.prisma.posWarrantyDamagedUnit.findMany({
        where: {
          businessId,
          status: { in: ['PENDING_SUPPLIER', 'SENT_TO_SUPPLIER'] },
        },
        select: {
          status: true,
          unitCost: true,
          supplierId: true,
          supplierNameSnapshot: true,
        },
      }),
      this.prisma.posWarrantyDamagedUnit.findMany({
        where: {
          businessId,
          ...(dateFilter
            ? {
                OR: [{ createdAt: dateFilter }, { resolvedAt: dateFilter }],
              }
            : {}),
        },
        include: {
          supplier: { select: { id: true, name: true } },
        },
      }),
    ]);

    let pendingClaims = 0;
    let approvedClaims = 0;
    let rejectedClaims = 0;
    let outOfWarrantyClaims = 0;

    const byProductMap = new Map<
      string,
      {
        productId: string | null;
        productName: string;
        claimsCount: number;
        approvedCount: number;
        rejectedCount: number;
        pendingCount: number;
        lossAmount: number;
      }
    >();

    const byBrandMap = new Map<
      string,
      {
        brand: string;
        claimsCount: number;
        approvedCount: number;
        rejectedCount: number;
        pendingCount: number;
        lossAmount: number;
      }
    >();

    for (const c of claimsInPeriod) {
      if (c.decision === 'PENDING') pendingClaims++;
      else if (c.decision === 'APPROVED') approvedClaims++;
      else if (c.decision === 'REJECTED') rejectedClaims++;
      if (c.isOutOfWarranty) outOfWarrantyClaims++;

      const prodId = c.warranty?.productId ?? null;
      const prodName = c.warranty?.productNameSnapshot || 'Sin producto';
      const prodKey = prodId || `name:${prodName}`;
      if (!byProductMap.has(prodKey)) {
        byProductMap.set(prodKey, {
          productId: prodId,
          productName: prodName,
          claimsCount: 0,
          approvedCount: 0,
          rejectedCount: 0,
          pendingCount: 0,
          lossAmount: 0,
        });
      }
      const pRow = byProductMap.get(prodKey)!;
      pRow.claimsCount++;
      if (c.decision === 'APPROVED') pRow.approvedCount++;
      else if (c.decision === 'REJECTED') pRow.rejectedCount++;
      else pRow.pendingCount++;
      if (c.damagedUnit?.status === 'RESOLVED_REJECTED') {
        pRow.lossAmount = round2(pRow.lossAmount + Number(c.damagedUnit.lossAmount || 0));
      }

      const brandLabel = (c.brandSnapshot || '').trim() || 'Sin marca';
      if (!byBrandMap.has(brandLabel)) {
        byBrandMap.set(brandLabel, {
          brand: brandLabel,
          claimsCount: 0,
          approvedCount: 0,
          rejectedCount: 0,
          pendingCount: 0,
          lossAmount: 0,
        });
      }
      const bRow = byBrandMap.get(brandLabel)!;
      bRow.claimsCount++;
      if (c.decision === 'APPROVED') bRow.approvedCount++;
      else if (c.decision === 'REJECTED') bRow.rejectedCount++;
      else bRow.pendingCount++;
      if (c.damagedUnit?.status === 'RESOLVED_REJECTED') {
        bRow.lossAmount = round2(bRow.lossAmount + Number(c.damagedUnit.lossAmount || 0));
      }
    }

    const bySupplierMap = new Map<
      string,
      {
        supplierId: string | null;
        supplierName: string;
        totalUnits: number;
        pendingUnits: number;
        sentUnits: number;
        replacedUnits: number;
        creditUnits: number;
        rejectedUnits: number;
        creditAmount: number;
        lossAmount: number;
      }
    >();

    let replacedCostRecovered = 0;
    let creditRecoveredAmount = 0;
    let realLossAmount = 0;
    let resolvedRejectedCount = 0;

    for (const u of damagedUnitsInPeriod) {
      const supId = u.supplierId ?? null;
      const supName = u.supplierNameSnapshot || u.supplier?.name || 'Sin proveedor';
      const supKey = supId || `name:${supName}`;
      if (!bySupplierMap.has(supKey)) {
        bySupplierMap.set(supKey, {
          supplierId: supId,
          supplierName: supName,
          totalUnits: 0,
          pendingUnits: 0,
          sentUnits: 0,
          replacedUnits: 0,
          creditUnits: 0,
          rejectedUnits: 0,
          creditAmount: 0,
          lossAmount: 0,
        });
      }
      const sRow = bySupplierMap.get(supKey)!;
      sRow.totalUnits++;

      const resolvedInRange =
        !dateFilter ||
        (u.resolvedAt != null &&
          (!fromDate || u.resolvedAt >= fromDate) &&
          (!toDate || u.resolvedAt <= toDate));

      if (u.status === 'PENDING_SUPPLIER') {
        sRow.pendingUnits++;
      } else if (u.status === 'SENT_TO_SUPPLIER') {
        sRow.sentUnits++;
      } else if (u.status === 'RESOLVED_REPLACED') {
        sRow.replacedUnits++;
        if (resolvedInRange) {
          replacedCostRecovered = round2(replacedCostRecovered + Number(u.unitCost || 0));
        }
      } else if (u.status === 'RESOLVED_CREDIT') {
        sRow.creditUnits++;
        const cred = Number(u.creditAmount ?? 0);
        sRow.creditAmount = round2(sRow.creditAmount + cred);
        if (resolvedInRange) {
          creditRecoveredAmount = round2(creditRecoveredAmount + cred);
        }
      } else if (u.status === 'RESOLVED_REJECTED') {
        sRow.rejectedUnits++;
        const loss = Number(u.lossAmount || 0);
        sRow.lossAmount = round2(sRow.lossAmount + loss);
        if (resolvedInRange) {
          realLossAmount = round2(realLossAmount + loss);
          resolvedRejectedCount++;
        }
      }
    }

    let pendingCount = 0;
    let sentCount = 0;
    let totalPendingCost = 0;
    for (const p of pendingSupplierUnits) {
      if (p.status === 'PENDING_SUPPLIER') pendingCount++;
      else if (p.status === 'SENT_TO_SUPPLIER') sentCount++;
      totalPendingCost = round2(totalPendingCost + Number(p.unitCost || 0));
    }

    const additionalViews = await this.warrantyReportsService.buildAdditionalReportViews(
      businessId,
      {
        fromDate,
        toDate,
        dateFilter,
        topCustomersLimit: 50,
      },
    );

    return {
      period: {
        from: query.from?.trim() || null,
        to: query.to?.trim() || null,
      },
      warranties: {
        soldInPeriod: warrantiesSoldInPeriod,
        activeValid: activeValidCount,
        activeExpired: activeExpiredCount,
        replaced: replacedCount,
        voided: voidedCount,
      },
      claims: {
        total: claimsInPeriod.length,
        pending: pendingClaims,
        approved: approvedClaims,
        rejected: rejectedClaims,
        outOfWarranty: outOfWarrantyClaims,
      },
      byProduct: Array.from(byProductMap.values()).sort((a, b) => b.claimsCount - a.claimsCount),
      byBrand: Array.from(byBrandMap.values()).sort((a, b) => b.claimsCount - a.claimsCount),
      bySupplier: Array.from(bySupplierMap.values()).sort((a, b) => b.totalUnits - a.totalUnits),
      supplierPending: {
        pendingCount,
        sentCount,
        totalPendingWithSupplier: pendingCount + sentCount,
        totalPendingCost,
      },
      financial: {
        replacedCostRecovered,
        creditRecoveredAmount,
        realLossAmount,
        resolvedRejectedCount,
      },
      ...additionalViews,
    };
  }
}
