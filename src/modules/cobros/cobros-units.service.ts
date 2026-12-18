import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import {
  BusinessProductType,
  CobrosSettings,
  CobrosUnit,
  Prisma,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import { AuditService } from '../pos/audit/audit.service';
import {
  COBROS_VERTICALS,
  formatCobrosReceiptNumber,
  formatUnitStudentCode,
  normalizeCobrosVertical,
} from '../../common/utils/cobros.util';
import {
  CobrosUnitPolicyOverridesDto,
  CreateCobrosUnitDto,
  ListCobrosUnitsQueryDto,
  UpdateCobrosUnitDto,
} from './dto/cobros-units.dto';

export const COBROS_GENERIC_DEFAULT_GROUP_NAME = 'Capillas';
export const COBROS_GENERIC_DEFAULT_GROUP_LEVEL = 'General';

export type EffectiveCobrosSettings = {
  id: string;
  businessId: string;
  unitId: string | null;
  lateFeeEnabled: boolean;
  graceDays: number;
  lateFeeType: string;
  lateFeeValue: number;
  lateFeeMode: string;
  lateFeeMaxAmount: number | null;
  lateFeeAppliesTo: string;
  allowLateFeeWaiver: boolean;
  allowPartialPayments: boolean;
  partialPaymentOrder: string;
  chargeSelection: string;
  // Métodos de pago siempre a nivel negocio (gaveta física compartida)
  acceptCashNio: boolean;
  acceptCashUsd: boolean;
  acceptTransfer: boolean;
  allowMixedCurrency: boolean;
  discountsEnabled: boolean;
  siblingDiscountEnabled: boolean;
  siblingDiscountType: string;
  siblingDiscountValue: number;
  siblingDiscountAppliesFrom: number;
  receiptPrefix: string;
  receiptFooter: string | null;
};

function toNum(v: any, fallback = 0): number {
  if (v === null || v === undefined) return fallback;
  return Math.round(Number(v) * 100) / 100;
}

function slugifyUnitCode(name: string): string {
  const clean = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 28);
  return clean || 'UNIDAD';
}

export function formatCobrosUnit(u: any) {
  if (!u) return null;
  return {
    id: u.id,
    businessId: u.businessId,
    code: u.code,
    name: u.name,
    verticalType: u.verticalType,
    receiptTitle: u.receiptTitle ?? null,
    receiptAddress: u.receiptAddress ?? null,
    receiptPhone: u.receiptPhone ?? null,
    receiptTaxId: u.receiptTaxId ?? null,
    receiptPrefix: u.receiptPrefix,
    receiptFooter: u.receiptFooter ?? null,
    lastReceiptNumber: Number(u.lastReceiptNumber ?? 0),
    lastStudentNumber: Number(u.lastStudentNumber ?? 0),
    studentPrefix: u.studentPrefix || 'A',
    policyOverrides: u.policyOverrides ?? null,
    isDefault: Boolean(u.isDefault),
    sortOrder: Number(u.sortOrder ?? 0),
    isActive: Boolean(u.isActive),
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
  };
}

export function formatCobrosUnitSummary(u: any) {
  return {
    id: u.id,
    code: u.code,
    name: u.name,
    verticalType: u.verticalType,
    receiptPrefix: u.receiptPrefix,
    studentPrefix: u.studentPrefix || 'A',
    isDefault: Boolean(u.isDefault),
    sortOrder: Number(u.sortOrder ?? 0),
  };
}

export function mergeEffectiveCobrosSettings(
  base: CobrosSettings,
  unit?: Pick<CobrosUnit, 'id' | 'receiptPrefix' | 'receiptFooter' | 'policyOverrides'> | null,
): EffectiveCobrosSettings {
  const ov =
    unit?.policyOverrides && typeof unit.policyOverrides === 'object'
      ? (unit.policyOverrides as Record<string, any>)
      : {};

  return {
    id: base.id,
    businessId: base.businessId,
    unitId: unit?.id ?? null,
    lateFeeEnabled:
      ov.lateFeeEnabled !== undefined ? Boolean(ov.lateFeeEnabled) : Boolean(base.lateFeeEnabled),
    graceDays: ov.graceDays !== undefined ? Number(ov.graceDays) : Number(base.graceDays),
    lateFeeType: ov.lateFeeType !== undefined ? String(ov.lateFeeType) : base.lateFeeType,
    lateFeeValue:
      ov.lateFeeValue !== undefined ? toNum(ov.lateFeeValue, 50) : toNum(base.lateFeeValue, 50),
    lateFeeMode: ov.lateFeeMode !== undefined ? String(ov.lateFeeMode) : base.lateFeeMode,
    lateFeeMaxAmount:
      ov.lateFeeMaxAmount !== undefined
        ? ov.lateFeeMaxAmount === null
          ? null
          : toNum(ov.lateFeeMaxAmount)
        : base.lateFeeMaxAmount != null
          ? toNum(base.lateFeeMaxAmount)
          : null,
    lateFeeAppliesTo:
      ov.lateFeeAppliesTo !== undefined ? String(ov.lateFeeAppliesTo) : base.lateFeeAppliesTo,
    allowLateFeeWaiver:
      ov.allowLateFeeWaiver !== undefined
        ? Boolean(ov.allowLateFeeWaiver)
        : Boolean(base.allowLateFeeWaiver),
    allowPartialPayments:
      ov.allowPartialPayments !== undefined
        ? Boolean(ov.allowPartialPayments)
        : Boolean(base.allowPartialPayments),
    partialPaymentOrder:
      ov.partialPaymentOrder !== undefined
        ? String(ov.partialPaymentOrder)
        : base.partialPaymentOrder,
    chargeSelection:
      ov.chargeSelection !== undefined ? String(ov.chargeSelection) : base.chargeSelection,
    // Métodos de pago siempre desde cobros_settings (caja compartida)
    acceptCashNio: Boolean(base.acceptCashNio),
    acceptCashUsd: Boolean(base.acceptCashUsd),
    acceptTransfer: Boolean(base.acceptTransfer),
    allowMixedCurrency: Boolean(base.allowMixedCurrency),
    discountsEnabled:
      ov.discountsEnabled !== undefined
        ? Boolean(ov.discountsEnabled)
        : Boolean(base.discountsEnabled),
    siblingDiscountEnabled:
      ov.siblingDiscountEnabled !== undefined
        ? Boolean(ov.siblingDiscountEnabled)
        : Boolean(base.siblingDiscountEnabled),
    siblingDiscountType:
      ov.siblingDiscountType !== undefined
        ? String(ov.siblingDiscountType)
        : base.siblingDiscountType,
    siblingDiscountValue:
      ov.siblingDiscountValue !== undefined
        ? toNum(ov.siblingDiscountValue, 0)
        : toNum(base.siblingDiscountValue, 0),
    siblingDiscountAppliesFrom:
      ov.siblingDiscountAppliesFrom !== undefined
        ? Number(ov.siblingDiscountAppliesFrom)
        : Number(base.siblingDiscountAppliesFrom),
    receiptPrefix: unit?.receiptPrefix || base.receiptPrefix || 'REC',
    receiptFooter:
      unit && unit.receiptFooter !== undefined && unit.receiptFooter !== null
        ? unit.receiptFooter
        : (base.receiptFooter ?? null),
  };
}

const ALLOWED_POLICY_OVERRIDE_KEYS = new Set([
  'lateFeeEnabled',
  'graceDays',
  'lateFeeType',
  'lateFeeValue',
  'lateFeeMode',
  'lateFeeMaxAmount',
  'lateFeeAppliesTo',
  'allowLateFeeWaiver',
  'allowPartialPayments',
  'partialPaymentOrder',
  'chargeSelection',
  'discountsEnabled',
  'siblingDiscountEnabled',
  'siblingDiscountType',
  'siblingDiscountValue',
  'siblingDiscountAppliesFrom',
]);

@Injectable()
export class CobrosUnitsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  private sanitizeAndValidatePolicyOverrides(
    raw?: CobrosUnitPolicyOverridesDto | null,
  ): Record<string, any> | null {
    if (raw === null || raw === undefined) return null;
    const clean: Record<string, any> = {};
    for (const [k, v] of Object.entries(raw)) {
      if (!ALLOWED_POLICY_OVERRIDE_KEYS.has(k) || v === undefined) continue;
      clean[k] = v;
    }

    if (clean.lateFeeValue !== undefined) {
      const val = Number(clean.lateFeeValue);
      if (!Number.isFinite(val) || val <= 0) {
        throw new BadRequestException('El valor de mora en la unidad debe ser mayor a 0.');
      }
      if (clean.lateFeeType === 'PERCENT' && val > 100) {
        throw new BadRequestException(
          'Cuando la mora es porcentual, el valor debe estar entre 0.01 y 100.',
        );
      }
      clean.lateFeeValue = toNum(val);
    }

    if (clean.lateFeeMaxAmount !== undefined && clean.lateFeeMaxAmount !== null) {
      const val = Number(clean.lateFeeMaxAmount);
      if (!Number.isFinite(val) || val <= 0) {
        throw new BadRequestException('El tope de mora en la unidad debe ser mayor a 0.');
      }
      clean.lateFeeMaxAmount = toNum(val);
    }

    if (clean.siblingDiscountValue !== undefined) {
      const val = Number(clean.siblingDiscountValue);
      if (!Number.isFinite(val) || val < 0) {
        throw new BadRequestException('El descuento por hermanos no puede ser negativo.');
      }
      if (clean.siblingDiscountType === 'PERCENT' && val > 100) {
        throw new BadRequestException(
          'Cuando el descuento por hermanos es porcentual, el valor no puede superar 100.',
        );
      }
      clean.siblingDiscountValue = toNum(val);
    }

    return Object.keys(clean).length > 0 ? clean : null;
  }

  async getBusinessMultiUnitState(
    businessId: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    const [biz, units] = await Promise.all([
      db.business.findUnique({
        where: { id: businessId },
        select: { cobrosMultiUnitEnabled: true },
      }),
      db.cobrosUnit.findMany({
        where: { businessId, isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      }),
    ]);
    const enabled = Boolean(biz?.cobrosMultiUnitEnabled);
    const defaultUnit = units.find((u) => u.isDefault) ?? units[0] ?? null;
    return { enabled, units, defaultUnit };
  }

  async validateUnitBelongsToBusiness(
    businessId: string,
    unitId: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
    options?: { requireActive?: boolean },
  ): Promise<CobrosUnit> {
    const cleanId = String(unitId || '').trim();
    if (!cleanId) {
      throw new BadRequestException('El identificador de unidad es inválido.');
    }
    const unit = await db.cobrosUnit.findFirst({
      where: { id: cleanId, businessId },
    });
    if (!unit) {
      throw new NotFoundException('La unidad de cobro indicada no existe en este negocio.');
    }
    if (options?.requireActive && !unit.isActive) {
      throw new BadRequestException(
        `La unidad "${unit.name}" está desactivada. Elegí una unidad activa.`,
      );
    }
    return unit;
  }

  /**
   * Resuelve el unitId objetivo para una operación de escritura:
   * - Si `requestedUnitId` viene explícito, valida pertenencia (y estado activo si se indica).
   * - Si no viene y el negocio tiene multi-unidad activo, usa la unidad por defecto.
   * - Si el negocio NO es multi-unidad, devuelve `null` (100 % compatible con negocios actuales).
   */
  async resolveTargetUnit(
    businessId: string,
    requestedUnitId?: string | null,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
    options?: { requireActive?: boolean },
  ): Promise<CobrosUnit | null> {
    if (requestedUnitId && requestedUnitId.trim()) {
      return this.validateUnitBelongsToBusiness(businessId, requestedUnitId, db, options);
    }
    const state = await this.getBusinessMultiUnitState(businessId, db);
    if (!state.enabled) {
      return null;
    }
    return state.defaultUnit;
  }

  /**
   * 388d — Helper único para resolver las Políticas efectivas de una unidad
   * (`cobros_settings` del negocio + `policyOverrides` / prefijo / pie de la unidad).
   */
  async resolveEffectiveSettings(
    businessId: string,
    unitId?: string | null,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<EffectiveCobrosSettings> {
    const [base, unit] = await Promise.all([
      db.cobrosSettings.upsert({
        where: { businessId },
        create: { businessId },
        update: {},
      }),
      unitId
        ? db.cobrosUnit.findFirst({
            where: { id: unitId, businessId },
            select: {
              id: true,
              receiptPrefix: true,
              receiptFooter: true,
              policyOverrides: true,
            },
          })
        : Promise.resolve(null),
    ]);
    return mergeEffectiveCobrosSettings(base, unit);
  }

  /**
   * Genera atómicamente el siguiente número de recibo usando el contador de la unidad.
   */
  async allocateUnitReceiptNumber(
    tx: Prisma.TransactionClient,
    unitId: string,
    prefix: string,
  ): Promise<string> {
    const rows = await tx.$queryRaw<Array<{ lastReceiptNumber: number }>>(Prisma.sql`
      UPDATE "cobros_units"
      SET "lastReceiptNumber" = "lastReceiptNumber" + 1,
          "updatedAt" = NOW()
      WHERE "id" = ${unitId}
      RETURNING "lastReceiptNumber"
    `);
    const nextNum = Number(rows[0]?.lastReceiptNumber ?? 1);
    return formatCobrosReceiptNumber(prefix, nextNum);
  }

  /**
   * Genera atómicamente el siguiente código de alumno/cliente usando prefijo y contador de la unidad,
   * saltando cualquier código ya ocupado manualmente en el negocio.
   */
  async allocateUnitStudentCode(
    tx: Prisma.TransactionClient,
    businessId: string,
    unitId: string,
  ): Promise<string> {
    for (let attempt = 0; attempt < 2000; attempt++) {
      const rows = await tx.$queryRaw<
        Array<{ lastStudentNumber: number; studentPrefix: string }>
      >(Prisma.sql`
        UPDATE "cobros_units"
        SET "lastStudentNumber" = "lastStudentNumber" + 1,
            "updatedAt" = NOW()
        WHERE "id" = ${unitId} AND "businessId" = ${businessId}
        RETURNING "lastStudentNumber", "studentPrefix"
      `);
      if (rows.length === 0) {
        throw new NotFoundException('La unidad de cobro indicada no existe en este negocio.');
      }
      const nextNum = Number(rows[0].lastStudentNumber ?? 1);
      const prefix = rows[0].studentPrefix || 'A';
      const candidate = formatUnitStudentCode(prefix, nextNum);

      const collision = await tx.cobrosStudent.findFirst({
        where: { businessId, code: candidate },
        select: { id: true },
      });
      if (!collision) {
        return candidate;
      }
    }
    throw new ConflictException({
      statusCode: 409,
      error: 'Conflict',
      code: 'COBROS_STUDENT_CODE_EXHAUSTED',
      message: 'No se pudo asignar un código libre para la unidad. Ingresalo manualmente.',
    });
  }

  /**
   * Para unidades no escolares (ej. Parroquia / GENERICO):
   * busca o crea el grupo genérico "Capillas" dentro de la unidad.
   */
  async ensureGenericUnitGroup(
    tx: Prisma.TransactionClient,
    businessId: string,
    unitId: string,
  ): Promise<{ id: string; name: string; level: string; unitId: string | null }> {
    const existingInUnit = await tx.cobrosGroup.findFirst({
      where: {
        businessId,
        unitId,
        name: { equals: COBROS_GENERIC_DEFAULT_GROUP_NAME, mode: 'insensitive' },
      },
      select: { id: true, name: true, level: true, unitId: true },
    });
    if (existingInUnit) return existingInUnit;

    const existingSameName = await tx.cobrosGroup.findFirst({
      where: {
        businessId,
        name: { equals: COBROS_GENERIC_DEFAULT_GROUP_NAME, mode: 'insensitive' },
      },
      select: { id: true, name: true, level: true, unitId: true },
    });
    if (existingSameName) {
      if (!existingSameName.unitId) {
        return tx.cobrosGroup.update({
          where: { id: existingSameName.id },
          data: { unitId },
          select: { id: true, name: true, level: true, unitId: true },
        });
      }
      // Si otra unidad ya usó exactamente "Capillas", usar un nombre único por unidad
      const unit = await tx.cobrosUnit.findUnique({
        where: { id: unitId },
        select: { name: true },
      });
      const fallbackName = `${COBROS_GENERIC_DEFAULT_GROUP_NAME} (${unit?.name || 'General'})`.slice(
        0,
        100,
      );
      const existingFallback = await tx.cobrosGroup.findFirst({
        where: { businessId, name: { equals: fallbackName, mode: 'insensitive' } },
        select: { id: true, name: true, level: true, unitId: true },
      });
      if (existingFallback) return existingFallback;
      return tx.cobrosGroup.create({
        data: {
          businessId,
          unitId,
          name: fallbackName,
          level: COBROS_GENERIC_DEFAULT_GROUP_LEVEL,
          sortOrder: 0,
          isActive: true,
        },
        select: { id: true, name: true, level: true, unitId: true },
      });
    }

    return tx.cobrosGroup.create({
      data: {
        businessId,
        unitId,
        name: COBROS_GENERIC_DEFAULT_GROUP_NAME,
        level: COBROS_GENERIC_DEFAULT_GROUP_LEVEL,
        sortOrder: 0,
        isActive: true,
      },
      select: { id: true, name: true, level: true, unitId: true },
    });
  }

  // ── CRUD de unidades (/cobros/units) ──────────────────────────────────────

  async findAll(businessId: string, query?: ListCobrosUnitsQueryDto) {
    const includeInactive = query?.includeInactive === 'true';
    const [biz, rows] = await Promise.all([
      this.prisma.business.findUnique({
        where: { id: businessId },
        select: { cobrosMultiUnitEnabled: true },
      }),
      this.prisma.cobrosUnit.findMany({
        where: {
          businessId,
          ...(includeInactive ? {} : { isActive: true }),
        },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
      }),
    ]);

    return {
      cobrosMultiUnitEnabled: Boolean(biz?.cobrosMultiUnitEnabled),
      data: rows.map((u) => formatCobrosUnit(u)),
      total: rows.length,
    };
  }

  async create(
    businessId: string,
    dto: CreateCobrosUnitDto,
    actor: JwtPayload,
  ) {
    const name = dto.name.trim();
    if (!name) {
      throw new BadRequestException('El nombre de la unidad de cobro es obligatorio.');
    }

    const verticalType = normalizeCobrosVertical(dto.verticalType);
    if (!verticalType || !(COBROS_VERTICALS as readonly string[]).includes(verticalType)) {
      throw new BadRequestException(
        'La vertical de la unidad debe ser COLEGIO, AGUA o GENERICO.',
      );
    }

    const receiptPrefix = dto.receiptPrefix.trim().toUpperCase();
    if (!receiptPrefix || !/^[A-Z0-9-]{1,10}$/.test(receiptPrefix)) {
      throw new BadRequestException(
        'El prefijo de recibo debe tener entre 1 y 10 caracteres alfanuméricos o guion.',
      );
    }

    const studentPrefix = (
      dto.studentPrefix?.trim() || (verticalType === 'COLEGIO' ? 'A' : 'C')
    ).toUpperCase();
    if (!/^[A-Z0-9-]{1,10}$/.test(studentPrefix)) {
      throw new BadRequestException(
        'El prefijo de código debe tener entre 1 y 10 caracteres alfanuméricos o guion.',
      );
    }

    const policyOverrides = this.sanitizeAndValidatePolicyOverrides(dto.policyOverrides);

    // Verificar prefijo de recibo único entre unidades activas
    const dupPrefix = await this.prisma.cobrosUnit.findFirst({
      where: {
        businessId,
        isActive: true,
        receiptPrefix: { equals: receiptPrefix, mode: 'insensitive' },
      },
      select: { id: true, name: true },
    });
    if (dupPrefix) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'COBROS_UNIT_PREFIX_DUPLICATE',
        message: `El prefijo de recibo "${receiptPrefix}" ya está en uso por la unidad "${dupPrefix.name}".`,
      });
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const existingUnits = await tx.cobrosUnit.findMany({
        where: { businessId },
        select: { id: true, code: true, isActive: true, sortOrder: true },
      });

      let code = dto.code ? dto.code.trim().toUpperCase() : slugifyUnitCode(name);
      const existingCodes = new Set(existingUnits.map((u) => u.code.toUpperCase()));
      if (dto.code && existingCodes.has(code)) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'COBROS_UNIT_CODE_DUPLICATE',
          message: `Ya existe una unidad con el código "${code}" en este negocio.`,
        });
      }
      if (!dto.code && existingCodes.has(code)) {
        let suffix = 2;
        while (existingCodes.has(`${code.slice(0, 26)}_${suffix}`)) {
          suffix++;
        }
        code = `${code.slice(0, 26)}_${suffix}`;
      }

      const hasAnyActive = existingUnits.some((u) => u.isActive);
      const makeDefault = dto.isDefault === true || !hasAnyActive;

      if (makeDefault) {
        await tx.cobrosUnit.updateMany({
          where: { businessId, isDefault: true },
          data: { isDefault: false },
        });
      }

      const maxSort = existingUnits.reduce((m, u) => Math.max(m, u.sortOrder), -1);
      const sortOrder = dto.sortOrder !== undefined ? dto.sortOrder : maxSort + 1;

      const unit = await tx.cobrosUnit.create({
        data: {
          businessId,
          code,
          name,
          verticalType,
          receiptTitle:
            dto.receiptTitle !== undefined
              ? dto.receiptTitle === null
                ? null
                : dto.receiptTitle.trim() || null
              : name,
          receiptAddress:
            dto.receiptAddress === undefined || dto.receiptAddress === null
              ? null
              : dto.receiptAddress.trim() || null,
          receiptPhone:
            dto.receiptPhone === undefined || dto.receiptPhone === null
              ? null
              : dto.receiptPhone.trim() || null,
          receiptTaxId:
            dto.receiptTaxId === undefined || dto.receiptTaxId === null
              ? null
              : dto.receiptTaxId.trim() || null,
          receiptPrefix,
          receiptFooter:
            dto.receiptFooter === undefined || dto.receiptFooter === null
              ? null
              : dto.receiptFooter.trim() || null,
          studentPrefix,
          policyOverrides: policyOverrides === null ? Prisma.DbNull : policyOverrides,
          isDefault: makeDefault,
          sortOrder,
          isActive: true,
        },
      });

      if (actor?.sub) {
        await this.auditService.record(
          {
            businessId,
            userId: actor.sub,
            userRole: actor.role || UserRole.ENCARGADO,
            action: 'COBROS_UNIT_CREATED',
            entityType: 'CobrosUnit',
            entityId: unit.id,
            after: formatCobrosUnit(unit),
            reason: `Creación de unidad de cobro "${unit.name}"`,
          },
          tx,
        );
      }

      return unit;
    });

    return formatCobrosUnit(created);
  }

  async update(
    businessId: string,
    id: string,
    dto: UpdateCobrosUnitDto,
    actor: JwtPayload,
  ) {
    const existing = await this.prisma.cobrosUnit.findFirst({
      where: { id, businessId },
    });
    if (!existing) {
      throw new NotFoundException('La unidad de cobro indicada no existe en este negocio.');
    }

    const nextIsActive = dto.isActive !== undefined ? dto.isActive : existing.isActive;
    const nextPrefix =
      dto.receiptPrefix !== undefined
        ? dto.receiptPrefix.trim().toUpperCase()
        : existing.receiptPrefix;

    if (dto.receiptPrefix !== undefined && (!nextPrefix || !/^[A-Z0-9-]{1,10}$/.test(nextPrefix))) {
      throw new BadRequestException(
        'El prefijo de recibo debe tener entre 1 y 10 caracteres alfanuméricos o guion.',
      );
    }

    let nextStudentPrefix: string | undefined;
    if (dto.studentPrefix !== undefined) {
      nextStudentPrefix = dto.studentPrefix.trim().toUpperCase();
      if (!nextStudentPrefix || !/^[A-Z0-9-]{1,10}$/.test(nextStudentPrefix)) {
        throw new BadRequestException(
          'El prefijo de código debe tener entre 1 y 10 caracteres alfanuméricos o guion.',
        );
      }
    }

    let nextOverrides: Record<string, any> | null | undefined = undefined;
    if (dto.policyOverrides !== undefined) {
      nextOverrides = this.sanitizeAndValidatePolicyOverrides(dto.policyOverrides);
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      // No se permite dejar el negocio sin ninguna unidad activa
      if (existing.isActive && nextIsActive === false) {
        const otherActive = await tx.cobrosUnit.findMany({
          where: { businessId, isActive: true, id: { not: existing.id } },
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
          select: { id: true },
        });
        if (otherActive.length === 0) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'COBROS_UNIT_LAST_ACTIVE',
            message: 'Debe quedar al menos una unidad de cobro activa.',
          });
        }
        if (existing.isDefault) {
          await tx.cobrosUnit.update({
            where: { id: otherActive[0].id },
            data: { isDefault: true },
          });
        }
      }

      if (nextIsActive) {
        const dupPrefix = await tx.cobrosUnit.findFirst({
          where: {
            businessId,
            isActive: true,
            id: { not: existing.id },
            receiptPrefix: { equals: nextPrefix, mode: 'insensitive' },
          },
          select: { id: true, name: true },
        });
        if (dupPrefix) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'COBROS_UNIT_PREFIX_DUPLICATE',
            message: `El prefijo de recibo "${nextPrefix}" ya está en uso por la unidad "${dupPrefix.name}".`,
          });
        }
      }

      const data: Prisma.CobrosUnitUncheckedUpdateInput = {};

      if (dto.name !== undefined) {
        const cleanName = dto.name.trim();
        if (!cleanName) {
          throw new BadRequestException('El nombre de la unidad no puede estar vacío.');
        }
        data.name = cleanName;
      }

      if (dto.verticalType !== undefined) {
        const verticalType = normalizeCobrosVertical(dto.verticalType);
        if (!verticalType) {
          throw new BadRequestException(
            'La vertical de la unidad debe ser COLEGIO, AGUA o GENERICO.',
          );
        }
        data.verticalType = verticalType;
      }

      if (dto.receiptTitle !== undefined) {
        data.receiptTitle = dto.receiptTitle === null ? null : dto.receiptTitle.trim() || null;
      }
      if (dto.receiptAddress !== undefined) {
        data.receiptAddress =
          dto.receiptAddress === null ? null : dto.receiptAddress.trim() || null;
      }
      if (dto.receiptPhone !== undefined) {
        data.receiptPhone = dto.receiptPhone === null ? null : dto.receiptPhone.trim() || null;
      }
      if (dto.receiptTaxId !== undefined) {
        data.receiptTaxId = dto.receiptTaxId === null ? null : dto.receiptTaxId.trim() || null;
      }
      if (dto.receiptPrefix !== undefined) {
        data.receiptPrefix = nextPrefix;
      }
      if (dto.receiptFooter !== undefined) {
        data.receiptFooter = dto.receiptFooter === null ? null : dto.receiptFooter.trim() || null;
      }
      if (nextStudentPrefix !== undefined) {
        data.studentPrefix = nextStudentPrefix;
      }
      if (nextOverrides !== undefined) {
        data.policyOverrides = nextOverrides === null ? Prisma.DbNull : nextOverrides;
      }
      if (dto.sortOrder !== undefined) {
        data.sortOrder = dto.sortOrder;
      }
      if (dto.isActive !== undefined) {
        data.isActive = dto.isActive;
        if (!dto.isActive) {
          data.isDefault = false;
        }
      }
      if (dto.isDefault === true) {
        if (!nextIsActive) {
          throw new BadRequestException(
            'No podés marcar como predeterminada una unidad inactiva.',
          );
        }
        await tx.cobrosUnit.updateMany({
          where: { businessId, isDefault: true, id: { not: existing.id } },
          data: { isDefault: false },
        });
        data.isDefault = true;
      } else if (dto.isDefault === false && existing.isDefault) {
        // Solo permitir quitar isDefault si hay otra unidad activa que tome el rol
        const otherActive = await tx.cobrosUnit.findFirst({
          where: { businessId, isActive: true, id: { not: existing.id } },
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
          select: { id: true },
        });
        if (otherActive) {
          await tx.cobrosUnit.update({
            where: { id: otherActive.id },
            data: { isDefault: true },
          });
          data.isDefault = false;
        }
      }

      const row = await tx.cobrosUnit.update({
        where: { id: existing.id },
        data,
      });

      if (actor?.sub) {
        await this.auditService.record(
          {
            businessId,
            userId: actor.sub,
            userRole: actor.role || UserRole.ENCARGADO,
            action: 'COBROS_UNIT_UPDATED',
            entityType: 'CobrosUnit',
            entityId: row.id,
            before: formatCobrosUnit(existing),
            after: formatCobrosUnit(row),
            reason: `Actualización de unidad de cobro "${row.name}"`,
          },
          tx,
        );
      }

      return row;
    });

    return formatCobrosUnit(updated);
  }

  // ── Activación / desactivación desde Superadmin ───────────────────────────

  /**
   * 388d — Al activar `cobrosMultiUnitEnabled` en un negocio desde Superadmin:
   * dentro de la misma transacción crea la unidad por defecto (si no existe ninguna)
   * y asigna su `unitId` a todos los registros previos con `unitId IS NULL`.
   */
  async activateMultiUnitInTx(
    tx: Prisma.TransactionClient,
    businessId: string,
  ): Promise<CobrosUnit> {
    const existingUnits = await tx.cobrosUnit.findMany({
      where: { businessId },
      orderBy: [{ isDefault: 'desc' }, { sortOrder: 'asc' }, { createdAt: 'asc' }],
    });

    let defaultUnit = existingUnits.find((u) => u.isDefault) ?? existingUnits[0] ?? null;

    if (!defaultUnit) {
      const [biz, settings, paymentCounter, studentCounter, cobrosSub] = await Promise.all([
        tx.business.findUnique({
          where: { id: businessId },
          select: { name: true, posAddress: true, posPhone: true, taxId: true },
        }),
        tx.cobrosSettings.findUnique({
          where: { businessId },
          select: { receiptPrefix: true, receiptFooter: true },
        }),
        tx.cobrosPaymentCounter.findUnique({
          where: { businessId },
          select: { lastNumber: true },
        }),
        tx.cobrosStudentCounter.findUnique({
          where: { businessId },
          select: { lastNumber: true },
        }),
        tx.businessProductSubscription.findUnique({
          where: {
            businessId_productType: {
              businessId,
              productType: BusinessProductType.COBROS,
            },
          },
          select: { cobrosVertical: true },
        }),
      ]);

      const vertical = normalizeCobrosVertical(cobrosSub?.cobrosVertical) ?? 'COLEGIO';
      const defaultName =
        vertical === 'COLEGIO'
          ? 'Colegio'
          : (biz?.name?.trim() || 'Principal').slice(0, 120);
      const receiptPrefix = (settings?.receiptPrefix || 'REC').trim().toUpperCase().slice(0, 10);

      defaultUnit = await tx.cobrosUnit.create({
        data: {
          businessId,
          code: 'PRINCIPAL',
          name: defaultName,
          verticalType: vertical,
          receiptTitle: biz?.name?.trim() || defaultName,
          receiptAddress: biz?.posAddress?.trim() || null,
          receiptPhone: biz?.posPhone?.trim() || null,
          receiptTaxId: biz?.taxId?.trim() || null,
          receiptPrefix,
          receiptFooter: settings?.receiptFooter ?? null,
          lastReceiptNumber: Number(paymentCounter?.lastNumber ?? 0),
          lastStudentNumber: Number(studentCounter?.lastNumber ?? 0),
          studentPrefix: vertical === 'COLEGIO' ? 'A' : 'C',
          policyOverrides: Prisma.DbNull,
          isDefault: true,
          sortOrder: 0,
          isActive: true,
        },
      });
    } else if (!defaultUnit.isActive) {
      defaultUnit = await tx.cobrosUnit.update({
        where: { id: defaultUnit.id },
        data: { isActive: true, isDefault: true },
      });
    }

    // Backfill atómico de todos los registros previos con unitId IS NULL en las 10 tablas
    const unitId = defaultUnit.id;
    await tx.cobrosGroup.updateMany({ where: { businessId, unitId: null }, data: { unitId } });
    await tx.cobrosPlan.updateMany({ where: { businessId, unitId: null }, data: { unitId } });
    await tx.cobrosFamily.updateMany({ where: { businessId, unitId: null }, data: { unitId } });
    await tx.cobrosStudent.updateMany({ where: { businessId, unitId: null }, data: { unitId } });
    await tx.cobrosCharge.updateMany({ where: { businessId, unitId: null }, data: { unitId } });
    await tx.cobrosPayment.updateMany({ where: { businessId, unitId: null }, data: { unitId } });
    await tx.cobrosCashMovement.updateMany({
      where: { businessId, unitId: null },
      data: { unitId },
    });
    await tx.cobrosExpense.updateMany({ where: { businessId, unitId: null }, data: { unitId } });
    await tx.cobrosSolvencyCertificate.updateMany({
      where: { businessId, unitId: null },
      data: { unitId },
    });
    await tx.cobrosSchoolYearRollover.updateMany({
      where: { businessId, unitId: null },
      data: { unitId },
    });

    return defaultUnit;
  }

  /**
   * 388d — Impide desactivar `cobrosMultiUnitEnabled` si ya existen registros en más de una unidad.
   */
  async assertCanDeactivateMultiUnitInTx(
    tx: Prisma.TransactionClient,
    businessId: string,
  ): Promise<void> {
    const rows = await tx.$queryRaw<Array<{ unitId: string }>>(Prisma.sql`
      SELECT DISTINCT "unitId" FROM (
        SELECT "unitId" FROM "cobros_groups" WHERE "businessId" = ${businessId} AND "unitId" IS NOT NULL
        UNION
        SELECT "unitId" FROM "cobros_plans" WHERE "businessId" = ${businessId} AND "unitId" IS NOT NULL
        UNION
        SELECT "unitId" FROM "cobros_families" WHERE "businessId" = ${businessId} AND "unitId" IS NOT NULL
        UNION
        SELECT "unitId" FROM "cobros_students" WHERE "businessId" = ${businessId} AND "unitId" IS NOT NULL
        UNION
        SELECT "unitId" FROM "cobros_charges" WHERE "businessId" = ${businessId} AND "unitId" IS NOT NULL
        UNION
        SELECT "unitId" FROM "cobros_payments" WHERE "businessId" = ${businessId} AND "unitId" IS NOT NULL
        UNION
        SELECT "unitId" FROM "cobros_cash_movements" WHERE "businessId" = ${businessId} AND "unitId" IS NOT NULL
        UNION
        SELECT "unitId" FROM "cobros_expenses" WHERE "businessId" = ${businessId} AND "unitId" IS NOT NULL
        UNION
        SELECT "unitId" FROM "cobros_solvency_certificates" WHERE "businessId" = ${businessId} AND "unitId" IS NOT NULL
        UNION
        SELECT "unitId" FROM "cobros_school_year_rollovers" WHERE "businessId" = ${businessId} AND "unitId" IS NOT NULL
      ) AS used_units
    `);

    if (rows.length > 1) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'COBROS_MULTI_UNIT_HAS_DATA',
        message:
          'No podés desactivar múltiples unidades de cobro porque ya existen datos registrados en más de una unidad.',
      });
    }
  }
}
