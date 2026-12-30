import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import { AuditService } from '../pos/audit/audit.service';
import { CobrosUnitsService } from './cobros-units.service';
import { fromCents, toCents } from './cobros-late-fee.util';
import {
  COBROS_DISBURSEMENT_DEFAULT_PREFIXES,
  COBROS_DISBURSEMENT_DOC_TYPES,
  CobrosDisbursementDocType,
} from '../../common/utils/cobros.util';
import {
  CreateCobrosBeneficiaryDto,
  CreateCobrosWithholdingTypeDto,
  ListCobrosBeneficiariesQueryDto,
  ListCobrosWithholdingTypesQueryDto,
  UpdateCobrosBeneficiaryDto,
  UpdateCobrosDisbursementConfigDto,
  UpdateCobrosWithholdingTypeDto,
  UpsertCobrosDisbursementSequenceDto,
} from './dto/cobros-disbursements.dto';

function toDec2(val: number): Prisma.Decimal {
  return new Prisma.Decimal(fromCents(toCents(val)).toFixed(2));
}

function formatWithholdingType(row: any) {
  return {
    id: row.id,
    businessId: row.businessId,
    name: row.name,
    ratePct: Number(new Prisma.Decimal(row.ratePct.toString()).toDecimalPlaces(4)),
    entityName: row.entityName,
    minAmount: row.minAmount != null ? fromCents(toCents(row.minAmount)) : null,
    isActive: Boolean(row.isActive),
    usageCount: row._count?.withholdings ?? undefined,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function formatSequence(row: any) {
  return {
    id: row.id,
    businessId: row.businessId,
    unitId: row.unitId ?? null,
    unitScopeKey: row.unitScopeKey,
    unitName: row.unit?.name ?? 'General',
    docType: row.docType,
    prefix: row.prefix,
    nextNumber: Number(row.nextNumber),
    previewNext: `${row.prefix}-${String(row.nextNumber).padStart(6, '0')}`,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

function formatConfig(row: any) {
  const sigs = Array.isArray(row.signatures) ? row.signatures : [];
  return {
    id: row.id,
    businessId: row.businessId,
    requireAuthorization: Boolean(row.requireAuthorization),
    requireFundsReceived: Boolean(row.requireFundsReceived),
    allowSelfAuthorize: Boolean(row.allowSelfAuthorize),
    signatures: sigs.slice(0, 4).map((s: any) => ({
      role: String(s?.role ?? ''),
      name: String(s?.name ?? ''),
    })),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

@Injectable()
export class CobrosDisbursementCatalogsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly unitsService: CobrosUnitsService,
  ) {}

  async assertDisbursementsEnabled(
    businessId: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<void> {
    const biz = await db.business.findUnique({
      where: { id: businessId },
      select: { cobrosDisbursementsEnabled: true },
    });
    if (!biz?.cobrosDisbursementsEnabled) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'COBROS_DISBURSEMENTS_NOT_ENABLED',
        message: 'El módulo de egresos y retenciones no está activado para este negocio.',
      });
    }
  }

  // ─── Configuración ───

  async getConfig(businessId: string) {
    await this.assertDisbursementsEnabled(businessId);
    const row = await this.prisma.cobrosDisbursementConfig.upsert({
      where: { businessId },
      create: { businessId },
      update: {},
    });
    return formatConfig(row);
  }

  async getConfigInTx(tx: Prisma.TransactionClient, businessId: string) {
    const row = await tx.cobrosDisbursementConfig.upsert({
      where: { businessId },
      create: { businessId },
      update: {},
    });
    return formatConfig(row);
  }

  async updateConfig(
    businessId: string,
    dto: UpdateCobrosDisbursementConfigDto,
    actor: JwtPayload,
  ) {
    await this.assertDisbursementsEnabled(businessId);

    const updated = await this.prisma.$transaction(async (tx) => {
      const current = await tx.cobrosDisbursementConfig.upsert({
        where: { businessId },
        create: { businessId },
        update: {},
      });

      const updateData: Prisma.CobrosDisbursementConfigUncheckedUpdateInput = {};
      if (dto.requireAuthorization !== undefined) {
        updateData.requireAuthorization = dto.requireAuthorization;
      }
      if (dto.requireFundsReceived !== undefined) {
        updateData.requireFundsReceived = dto.requireFundsReceived;
      }
      if (dto.allowSelfAuthorize !== undefined) {
        updateData.allowSelfAuthorize = dto.allowSelfAuthorize;
      }
      if (dto.signatures !== undefined) {
        const cleanSigs = dto.signatures.slice(0, 4).map((s) => ({
          role: s.role.trim(),
          name: s.name.trim(),
        }));
        updateData.signatures = cleanSigs as any;
      }

      const next = await tx.cobrosDisbursementConfig.update({
        where: { businessId },
        data: updateData,
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'COBROS_DISBURSEMENT_CONFIG_UPDATED',
          entityType: 'CobrosDisbursementConfig',
          entityId: next.id,
          before: formatConfig(current),
          after: formatConfig(next),
          reason: 'Actualización de configuración de Egresos y retenciones',
        },
        tx,
      );

      return next;
    });

    return formatConfig(updated);
  }

  // ─── Numeración por unidad y por documento ───

  private buildDefaultPrefix(
    docType: CobrosDisbursementDocType,
    unitCode?: string | null,
  ): string {
    const base = COBROS_DISBURSEMENT_DEFAULT_PREFIXES[docType];
    if (!unitCode) return base;
    const shortCode = unitCode.trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    return shortCode ? `${base}-${shortCode}` : base;
  }

  async listSequences(businessId: string) {
    await this.assertDisbursementsEnabled(businessId);

    const [multiUnit, existing] = await Promise.all([
      this.unitsService.getBusinessMultiUnitState(businessId),
      this.prisma.cobrosDisbursementSequence.findMany({
        where: { businessId },
        include: { unit: { select: { id: true, name: true, code: true } } },
        orderBy: [{ unitScopeKey: 'asc' }, { docType: 'asc' }],
      }),
    ]);

    // Garantizar filas visibles para General + cada unidad activa (sin sobrescribir existentes)
    const scopes: Array<{ unitId: string | null; scopeKey: string; unitCode: string | null }> = [
      { unitId: null, scopeKey: 'GENERAL', unitCode: null },
    ];
    if (multiUnit.enabled) {
      for (const u of multiUnit.units) {
        scopes.push({ unitId: u.id, scopeKey: u.id, unitCode: u.code });
      }
    }

    const existingKeys = new Set(existing.map((e) => `${e.unitScopeKey}:${e.docType}`));
    const missing: Array<{
      businessId: string;
      unitId: string | null;
      unitScopeKey: string;
      docType: CobrosDisbursementDocType;
      prefix: string;
    }> = [];

    for (const s of scopes) {
      for (const docType of COBROS_DISBURSEMENT_DOC_TYPES) {
        if (!existingKeys.has(`${s.scopeKey}:${docType}`)) {
          missing.push({
            businessId,
            unitId: s.unitId,
            unitScopeKey: s.scopeKey,
            docType,
            prefix: this.buildDefaultPrefix(docType, s.unitCode),
          });
        }
      }
    }

    if (missing.length > 0) {
      for (const m of missing) {
        await this.prisma.$executeRaw(Prisma.sql`
          INSERT INTO "cobros_disbursement_sequences"
            ("id", "businessId", "unitId", "unitScopeKey", "docType", "prefix", "nextNumber", "createdAt", "updatedAt")
          VALUES
            (${randomUUID()}, ${m.businessId}, ${m.unitId}, ${m.unitScopeKey}, ${m.docType}, ${m.prefix}, 1, NOW(), NOW())
          ON CONFLICT ("businessId", "unitScopeKey", "docType") DO NOTHING
        `);
      }
    }

    const rows = await this.prisma.cobrosDisbursementSequence.findMany({
      where: { businessId },
      include: { unit: { select: { id: true, name: true, code: true } } },
      orderBy: [{ unitScopeKey: 'asc' }, { docType: 'asc' }],
    });

    return {
      data: rows.map(formatSequence),
    };
  }

  async upsertSequence(
    businessId: string,
    dto: UpsertCobrosDisbursementSequenceDto,
    actor: JwtPayload,
  ) {
    await this.assertDisbursementsEnabled(businessId);

    let resolvedUnitId: string | null = null;
    let unitCode: string | null = null;
    if (dto.unitId && dto.unitId.trim() && dto.unitId.trim().toUpperCase() !== 'GENERAL') {
      const unit = await this.unitsService.validateUnitBelongsToBusiness(
        businessId,
        dto.unitId.trim(),
      );
      resolvedUnitId = unit.id;
      unitCode = unit.code;
    }

    const unitScopeKey = resolvedUnitId ?? 'GENERAL';
    let cleanPrefix: string | undefined;
    if (dto.prefix !== undefined) {
      cleanPrefix = dto.prefix.trim().toUpperCase();
      if (!cleanPrefix || !/^[A-Z0-9-]{1,20}$/.test(cleanPrefix)) {
        throw new BadRequestException(
          'El prefijo debe tener entre 1 y 20 caracteres alfanuméricos o guion.',
        );
      }
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.cobrosDisbursementSequence.findUnique({
        where: {
          businessId_unitScopeKey_docType: {
            businessId,
            unitScopeKey,
            docType: dto.docType,
          },
        },
        include: { unit: { select: { id: true, name: true, code: true } } },
      });

      const prefixToUse =
        cleanPrefix ??
        existing?.prefix ??
        this.buildDefaultPrefix(dto.docType, unitCode);

      const saved = await tx.cobrosDisbursementSequence.upsert({
        where: {
          businessId_unitScopeKey_docType: {
            businessId,
            unitScopeKey,
            docType: dto.docType,
          },
        },
        create: {
          businessId,
          unitId: resolvedUnitId,
          unitScopeKey,
          docType: dto.docType,
          prefix: prefixToUse,
          nextNumber: dto.nextNumber,
        },
        update: {
          prefix: prefixToUse,
          nextNumber: dto.nextNumber,
        },
        include: { unit: { select: { id: true, name: true, code: true } } },
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'COBROS_DISBURSEMENT_SEQUENCE_UPDATED',
          entityType: 'CobrosDisbursementSequence',
          entityId: saved.id,
          before: existing ? formatSequence(existing) : null,
          after: formatSequence(saved),
          reason: `Actualización de numeración ${dto.docType} (${unitScopeKey})`,
        },
        tx,
      );

      return saved;
    });

    return formatSequence(updated);
  }

  /**
   * Asigna de forma atómica y segura bajo concurrencia el siguiente número de documento
   * para `(businessId, unitId | GENERAL, docType)`.
   * Usa INSERT ON CONFLICT DO NOTHING + UPDATE ... RETURNING (bloqueo de fila en Postgres),
   * garantizando que dos usuarios simultáneos nunca repitan número.
   */
  async allocateDocumentNumberInTx(
    tx: Prisma.TransactionClient,
    businessId: string,
    unitId: string | null,
    docType: CobrosDisbursementDocType,
  ): Promise<{ number: number; formatted: string; prefix: string }> {
    const unitScopeKey = unitId || 'GENERAL';
    let defaultPrefix = this.buildDefaultPrefix(docType, null);
    if (unitId) {
      const unit = await tx.cobrosUnit.findFirst({
        where: { id: unitId, businessId },
        select: { code: true },
      });
      defaultPrefix = this.buildDefaultPrefix(docType, unit?.code);
    }

    await tx.$executeRaw(Prisma.sql`
      INSERT INTO "cobros_disbursement_sequences"
        ("id", "businessId", "unitId", "unitScopeKey", "docType", "prefix", "nextNumber", "createdAt", "updatedAt")
      VALUES
        (${randomUUID()}, ${businessId}, ${unitId}, ${unitScopeKey}, ${docType}, ${defaultPrefix}, 1, NOW(), NOW())
      ON CONFLICT ("businessId", "unitScopeKey", "docType") DO NOTHING
    `);

    const rows = await tx.$queryRaw<Array<{ allocated: number; prefix: string }>>(Prisma.sql`
      UPDATE "cobros_disbursement_sequences"
      SET "nextNumber" = "nextNumber" + 1, "updatedAt" = NOW()
      WHERE "businessId" = ${businessId}
        AND "unitScopeKey" = ${unitScopeKey}
        AND "docType" = ${docType}
      RETURNING ("nextNumber" - 1) AS allocated, "prefix"
    `);

    const allocated = Number(rows[0]?.allocated ?? 1);
    const prefix = rows[0]?.prefix ?? defaultPrefix;
    return {
      number: allocated,
      prefix,
      formatted: `${prefix}-${String(allocated).padStart(6, '0')}`,
    };
  }

  // ─── Tipos de retención ───

  async listWithholdingTypes(
    businessId: string,
    query: ListCobrosWithholdingTypesQueryDto,
  ) {
    await this.assertDisbursementsEnabled(businessId);

    const where: Prisma.CobrosWithholdingTypeWhereInput = { businessId };
    if (query.isActive === 'true') where.isActive = true;
    else if (query.isActive === 'false') where.isActive = false;

    const rows = await this.prisma.cobrosWithholdingType.findMany({
      where,
      include: {
        _count: { select: { withholdings: true } },
      },
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
    });

    return {
      data: rows.map(formatWithholdingType),
      total: rows.length,
    };
  }

  async createWithholdingType(
    businessId: string,
    dto: CreateCobrosWithholdingTypeDto,
    actor: JwtPayload,
  ) {
    await this.assertDisbursementsEnabled(businessId);
    const name = dto.name.trim();
    const entityName = dto.entityName.trim();
    if (!name) throw new BadRequestException('El nombre de la retención es obligatorio.');
    if (!entityName) {
      throw new BadRequestException('Indicá a qué entidad se entrega la retención.');
    }

    const dup = await this.prisma.cobrosWithholdingType.findFirst({
      where: { businessId, name: { equals: name, mode: 'insensitive' } },
      select: { id: true },
    });
    if (dup) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'WITHHOLDING_TYPE_DUPLICATE',
        message: `Ya existe un tipo de retención llamado "${name}" en este negocio.`,
      });
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const row = await tx.cobrosWithholdingType.create({
        data: {
          businessId,
          name,
          ratePct: new Prisma.Decimal(Number(dto.ratePct).toFixed(4)),
          entityName,
          minAmount:
            dto.minAmount !== undefined && dto.minAmount !== null
              ? toDec2(Number(dto.minAmount))
              : null,
          isActive: true,
        },
        include: { _count: { select: { withholdings: true } } },
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'COBROS_WITHHOLDING_TYPE_CREATED',
          entityType: 'CobrosWithholdingType',
          entityId: row.id,
          after: formatWithholdingType(row),
          reason: `Creación de tipo de retención: ${name}`,
        },
        tx,
      );

      return row;
    });

    return formatWithholdingType(created);
  }

  async updateWithholdingType(
    businessId: string,
    id: string,
    dto: UpdateCobrosWithholdingTypeDto,
    actor: JwtPayload,
  ) {
    await this.assertDisbursementsEnabled(businessId);

    const existing = await this.prisma.cobrosWithholdingType.findFirst({
      where: { id, businessId },
      include: { _count: { select: { withholdings: true } } },
    });
    if (!existing) {
      throw new NotFoundException('El tipo de retención indicado no existe en este negocio.');
    }

    const data: Prisma.CobrosWithholdingTypeUncheckedUpdateInput = {};
    if (dto.name !== undefined) {
      const name = dto.name.trim();
      if (!name) throw new BadRequestException('El nombre no puede estar vacío.');
      if (name.toLowerCase() !== existing.name.toLowerCase()) {
        const dup = await this.prisma.cobrosWithholdingType.findFirst({
          where: {
            businessId,
            id: { not: existing.id },
            name: { equals: name, mode: 'insensitive' },
          },
          select: { id: true },
        });
        if (dup) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'WITHHOLDING_TYPE_DUPLICATE',
            message: `Ya existe un tipo de retención llamado "${name}" en este negocio.`,
          });
        }
      }
      data.name = name;
    }
    if (dto.ratePct !== undefined) {
      data.ratePct = new Prisma.Decimal(Number(dto.ratePct).toFixed(4));
    }
    if (dto.entityName !== undefined) {
      const ent = dto.entityName.trim();
      if (!ent) throw new BadRequestException('Indicá a qué entidad se entrega la retención.');
      data.entityName = ent;
    }
    if (dto.minAmount !== undefined) {
      data.minAmount =
        dto.minAmount === null ? null : toDec2(Number(dto.minAmount));
    }
    if (dto.isActive !== undefined) {
      data.isActive = dto.isActive;
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.cobrosWithholdingType.update({
        where: { id: existing.id },
        data,
        include: { _count: { select: { withholdings: true } } },
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'COBROS_WITHHOLDING_TYPE_UPDATED',
          entityType: 'CobrosWithholdingType',
          entityId: row.id,
          before: formatWithholdingType(existing),
          after: formatWithholdingType(row),
          reason: `Actualización de tipo de retención: ${row.name}`,
        },
        tx,
      );

      return row;
    });

    return formatWithholdingType(updated);
  }

  async deleteWithholdingType(businessId: string, id: string, actor: JwtPayload) {
    await this.assertDisbursementsEnabled(businessId);

    const existing = await this.prisma.cobrosWithholdingType.findFirst({
      where: { id, businessId },
      include: { _count: { select: { withholdings: true } } },
    });
    if (!existing) {
      throw new NotFoundException('El tipo de retención indicado no existe en este negocio.');
    }

    const [usedInDisbursements, usedInBeneficiaries, usedInRecurring] = await Promise.all([
      this.prisma.cobrosDisbursementWithholding.count({
        where: { businessId, withholdingTypeId: existing.id },
      }),
      this.prisma.cobrosBeneficiary.count({
        where: { businessId, defaultWithholdingTypeIds: { has: existing.id } },
      }),
      this.prisma.cobrosRecurringDisbursement.count({
        where: { businessId, withholdingTypeIds: { has: existing.id } },
      }),
    ]);

    if (usedInDisbursements > 0 || usedInBeneficiaries > 0 || usedInRecurring > 0) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'WITHHOLDING_TYPE_IN_USE',
        message: `No podés borrar "${existing.name}" porque ya se usó. Desactivala en su lugar.`,
      });
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.cobrosWithholdingType.delete({ where: { id: existing.id } });
      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'COBROS_WITHHOLDING_TYPE_DELETED',
          entityType: 'CobrosWithholdingType',
          entityId: existing.id,
          before: formatWithholdingType(existing),
          reason: `Eliminación de tipo de retención sin uso: ${existing.name}`,
        },
        tx,
      );
    });

    return { deleted: true, id: existing.id };
  }

  // ─── Beneficiarios ───

  private async hydrateBeneficiaries(businessId: string, rows: any[]) {
    const allWhIds = Array.from(
      new Set(
        rows.flatMap((r) =>
          Array.isArray(r.defaultWithholdingTypeIds) ? r.defaultWithholdingTypeIds : [],
        ),
      ),
    );
    const whMap = new Map<string, any>();
    if (allWhIds.length > 0) {
      const types = await this.prisma.cobrosWithholdingType.findMany({
        where: { businessId, id: { in: allWhIds } },
      });
      for (const t of types) whMap.set(t.id, formatWithholdingType(t));
    }

    return rows.map((b) => ({
      id: b.id,
      businessId: b.businessId,
      name: b.name,
      taxId: b.taxId ?? null,
      phone: b.phone ?? null,
      defaultCategoryId: b.defaultCategoryId ?? null,
      defaultCategory: b.defaultCategory
        ? {
            id: b.defaultCategory.id,
            name: b.defaultCategory.name,
            isActive: Boolean(b.defaultCategory.isActive),
          }
        : null,
      defaultWithholdingTypeIds: Array.isArray(b.defaultWithholdingTypeIds)
        ? b.defaultWithholdingTypeIds
        : [],
      defaultWithholdingTypes: (Array.isArray(b.defaultWithholdingTypeIds)
        ? b.defaultWithholdingTypeIds
        : []
      )
        .map((wid: string) => whMap.get(wid))
        .filter(Boolean),
      notes: b.notes ?? null,
      isActive: Boolean(b.isActive),
      createdAt: b.createdAt,
      updatedAt: b.updatedAt,
    }));
  }

  private async validateBeneficiaryDefaults(
    businessId: string,
    defaultCategoryId?: string | null,
    defaultWithholdingTypeIds?: string[],
  ) {
    if (defaultCategoryId) {
      const cat = await this.prisma.cobrosExpenseCategory.findFirst({
        where: { id: defaultCategoryId, businessId },
        select: { id: true, isActive: true, name: true },
      });
      if (!cat) {
        throw new NotFoundException('El rubro habitual indicado no existe en este negocio.');
      }
      if (!cat.isActive) {
        throw new BadRequestException(`El rubro "${cat.name}" está inactivo.`);
      }
    }

    const cleanWhIds = Array.from(
      new Set((defaultWithholdingTypeIds || []).map((x) => x.trim()).filter(Boolean)),
    );
    if (cleanWhIds.length > 0) {
      const found = await this.prisma.cobrosWithholdingType.findMany({
        where: { businessId, id: { in: cleanWhIds } },
        select: { id: true },
      });
      if (found.length !== cleanWhIds.length) {
        throw new BadRequestException(
          'Uno o más tipos de retención habituales no existen en este negocio.',
        );
      }
    }
    return cleanWhIds;
  }

  async listBeneficiaries(businessId: string, query: ListCobrosBeneficiariesQueryDto) {
    await this.assertDisbursementsEnabled(businessId);

    const where: Prisma.CobrosBeneficiaryWhereInput = { businessId };
    if (query.isActive === 'true') where.isActive = true;
    else if (query.isActive === 'false') where.isActive = false;

    if (query.search && query.search.trim()) {
      const s = query.search.trim();
      where.OR = [
        { name: { contains: s, mode: 'insensitive' } },
        { taxId: { contains: s, mode: 'insensitive' } },
        { phone: { contains: s, mode: 'insensitive' } },
      ];
    }

    const rows = await this.prisma.cobrosBeneficiary.findMany({
      where,
      include: {
        defaultCategory: { select: { id: true, name: true, isActive: true } },
      },
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
    });

    const data = await this.hydrateBeneficiaries(businessId, rows);
    return { data, total: data.length };
  }

  async getBeneficiary(businessId: string, id: string) {
    await this.assertDisbursementsEnabled(businessId);

    const row = await this.prisma.cobrosBeneficiary.findFirst({
      where: { id, businessId },
      include: {
        defaultCategory: { select: { id: true, name: true, isActive: true } },
      },
    });
    if (!row) {
      throw new NotFoundException('El beneficiario indicado no existe en este negocio.');
    }
    const [hydrated] = await this.hydrateBeneficiaries(businessId, [row]);
    return hydrated;
  }

  async createBeneficiary(
    businessId: string,
    dto: CreateCobrosBeneficiaryDto,
    actor: JwtPayload,
  ) {
    await this.assertDisbursementsEnabled(businessId);
    const name = dto.name.trim();
    if (!name) throw new BadRequestException('El nombre del beneficiario es obligatorio.');

    const dup = await this.prisma.cobrosBeneficiary.findFirst({
      where: { businessId, name: { equals: name, mode: 'insensitive' } },
      select: { id: true },
    });
    if (dup) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'BENEFICIARY_DUPLICATE',
        message: `Ya existe un beneficiario llamado "${name}" en este negocio.`,
      });
    }

    const cleanWhIds = await this.validateBeneficiaryDefaults(
      businessId,
      dto.defaultCategoryId ?? null,
      dto.defaultWithholdingTypeIds,
    );

    const created = await this.prisma.$transaction(async (tx) => {
      const row = await tx.cobrosBeneficiary.create({
        data: {
          businessId,
          name,
          taxId: dto.taxId?.trim() || null,
          phone: dto.phone?.trim() || null,
          defaultCategoryId: dto.defaultCategoryId?.trim() || null,
          defaultWithholdingTypeIds: cleanWhIds,
          notes: dto.notes?.trim() || null,
          isActive: true,
        },
        include: {
          defaultCategory: { select: { id: true, name: true, isActive: true } },
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'COBROS_BENEFICIARY_CREATED',
          entityType: 'CobrosBeneficiary',
          entityId: row.id,
          after: {
            name: row.name,
            taxId: row.taxId,
            phone: row.phone,
            defaultCategoryId: row.defaultCategoryId,
            defaultWithholdingTypeIds: row.defaultWithholdingTypeIds,
          },
          reason: `Creación de beneficiario: ${row.name}`,
        },
        tx,
      );

      return row;
    });

    const [hydrated] = await this.hydrateBeneficiaries(businessId, [created]);
    return hydrated;
  }

  async updateBeneficiary(
    businessId: string,
    id: string,
    dto: UpdateCobrosBeneficiaryDto,
    actor: JwtPayload,
  ) {
    await this.assertDisbursementsEnabled(businessId);

    const existing = await this.prisma.cobrosBeneficiary.findFirst({
      where: { id, businessId },
    });
    if (!existing) {
      throw new NotFoundException('El beneficiario indicado no existe en este negocio.');
    }

    const data: Prisma.CobrosBeneficiaryUncheckedUpdateInput = {};
    if (dto.name !== undefined) {
      const name = dto.name.trim();
      if (!name) throw new BadRequestException('El nombre del beneficiario no puede estar vacío.');
      if (name.toLowerCase() !== existing.name.toLowerCase()) {
        const dup = await this.prisma.cobrosBeneficiary.findFirst({
          where: {
            businessId,
            id: { not: existing.id },
            name: { equals: name, mode: 'insensitive' },
          },
          select: { id: true },
        });
        if (dup) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'BENEFICIARY_DUPLICATE',
            message: `Ya existe un beneficiario llamado "${name}" en este negocio.`,
          });
        }
      }
      data.name = name;
    }
    if (dto.taxId !== undefined) data.taxId = dto.taxId ? dto.taxId.trim() || null : null;
    if (dto.phone !== undefined) data.phone = dto.phone ? dto.phone.trim() || null : null;
    if (dto.notes !== undefined) data.notes = dto.notes ? dto.notes.trim() || null : null;
    if (dto.isActive !== undefined) data.isActive = dto.isActive;

    if (dto.defaultCategoryId !== undefined || dto.defaultWithholdingTypeIds !== undefined) {
      const cleanWhIds = await this.validateBeneficiaryDefaults(
        businessId,
        dto.defaultCategoryId !== undefined ? dto.defaultCategoryId : undefined,
        dto.defaultWithholdingTypeIds,
      );
      if (dto.defaultCategoryId !== undefined) {
        data.defaultCategoryId = dto.defaultCategoryId ? dto.defaultCategoryId.trim() || null : null;
      }
      if (dto.defaultWithholdingTypeIds !== undefined) {
        data.defaultWithholdingTypeIds = cleanWhIds;
      }
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.cobrosBeneficiary.update({
        where: { id: existing.id },
        data,
        include: {
          defaultCategory: { select: { id: true, name: true, isActive: true } },
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'COBROS_BENEFICIARY_UPDATED',
          entityType: 'CobrosBeneficiary',
          entityId: row.id,
          before: {
            name: existing.name,
            taxId: existing.taxId,
            phone: existing.phone,
            defaultCategoryId: existing.defaultCategoryId,
            defaultWithholdingTypeIds: existing.defaultWithholdingTypeIds,
            isActive: existing.isActive,
          },
          after: {
            name: row.name,
            taxId: row.taxId,
            phone: row.phone,
            defaultCategoryId: row.defaultCategoryId,
            defaultWithholdingTypeIds: row.defaultWithholdingTypeIds,
            isActive: row.isActive,
          },
          reason: `Actualización de beneficiario: ${row.name}`,
        },
        tx,
      );

      return row;
    });

    const [hydrated] = await this.hydrateBeneficiaries(businessId, [updated]);
    return hydrated;
  }
}
