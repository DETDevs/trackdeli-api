import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import { AuditService } from '../pos/audit/audit.service';
import { ExchangeRateService } from '../pos/exchange-rate/exchange-rate.service';
import { CobrosUnitsService } from './cobros-units.service';
import { CobrosDisbursementCatalogsService } from './cobros-disbursement-catalogs.service';
import {
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
  parseLocalDateToUtc,
} from '../../common/utils/date.util';
import { fromCents, toCents } from './cobros-late-fee.util';
import {
  resolveCobrosReportDateRange,
  validateCobrosYmd,
} from './cobros-csv.util';
import { amountToSpanishWords } from './cobros-amount-words.util';
import {
  COBROS_DISBURSEMENT_DOC_TYPES,
  CobrosDisbursementDocType,
} from '../../common/utils/cobros.util';
import {
  CreateCobrosDisbursementDto,
  CreateCobrosWithholdingRemittanceDto,
  ListCobrosDisbursementsQueryDto,
  ListCobrosWithholdingRemittancesQueryDto,
  ListPendingWithholdingsQueryDto,
  PayCobrosDisbursementDto,
  ReceiveFundsCobrosDisbursementDto,
  UpdateCobrosDisbursementDto,
  VoidCobrosDisbursementDto,
} from './dto/cobros-disbursements.dto';

function toDec2(cents: number): Prisma.Decimal {
  return new Prisma.Decimal(fromCents(cents).toFixed(2));
}

function formatWithholdingRow(w: any) {
  return {
    id: w.id,
    disbursementId: w.disbursementId,
    withholdingTypeId: w.withholdingTypeId,
    name: w.nameSnapshot,
    entityName: w.entityNameSnapshot,
    ratePct: Number(new Prisma.Decimal(w.ratePctSnapshot.toString()).toDecimalPlaces(4)),
    minAmount: w.minAmountSnapshot != null ? fromCents(toCents(w.minAmountSnapshot)) : null,
    baseAmount: fromCents(toCents(w.baseAmount)),
    amount: fromCents(toCents(w.amount)),
    amountNio: fromCents(toCents(w.amountNio)),
    certificateNumber: w.certificateNumber ?? null,
    status: w.status,
    remittanceId: w.remittanceId ?? null,
    ...(w.disbursement
      ? {
          disbursement: {
            id: w.disbursement.id,
            voucherNumber: w.disbursement.voucherNumber ?? null,
            date: formatDateInTimezone(w.disbursement.date, DEFAULT_BUSINESS_TIMEZONE),
            beneficiaryName: w.disbursement.beneficiaryName,
            beneficiaryTaxId: w.disbursement.beneficiaryTaxId ?? null,
            concept: w.disbursement.concept,
            currency: w.disbursement.currency,
            unitId: w.disbursement.unitId ?? null,
            unitName: w.disbursement.unit?.name ?? 'General',
          },
        }
      : {}),
    createdAt: w.createdAt,
  };
}

export function formatDisbursement(d: any, replay = false) {
  return {
    id: d.id,
    businessId: d.businessId,
    unitId: d.unitId ?? null,
    unitName: d.unit?.name ?? 'General',
    status: d.status,
    authorizationNumber: d.authorizationNumber ?? null,
    voucherNumber: d.voucherNumber ?? null,
    beneficiaryId: d.beneficiaryId ?? null,
    beneficiaryName: d.beneficiaryName,
    beneficiaryTaxId: d.beneficiaryTaxId ?? null,
    categoryId: d.categoryId,
    category: d.category
      ? { id: d.category.id, name: d.category.name }
      : undefined,
    concept: d.concept,
    date: formatDateInTimezone(d.date, DEFAULT_BUSINESS_TIMEZONE),
    dateIso: d.date,
    currency: d.currency,
    exchangeRate: Number(new Prisma.Decimal(d.exchangeRate.toString()).toDecimalPlaces(4)),
    grossAmount: fromCents(toCents(d.grossAmount)),
    grossAmountNio: fromCents(toCents(d.grossAmountNio)),
    withholdingBase: fromCents(toCents(d.withholdingBase)),
    totalWithholdings: fromCents(toCents(d.totalWithholdings)),
    totalWithholdingsNio: fromCents(toCents(d.totalWithholdingsNio)),
    netAmount: fromCents(toCents(d.netAmount)),
    netAmountNio: fromCents(toCents(d.netAmountNio)),
    method: d.method,
    reference: d.reference ?? null,
    fromCashRegister: Boolean(d.fromCashRegister),
    registerId: d.registerId ?? null,
    expenseId: d.expenseId ?? null,
    notes: d.notes ?? null,
    isHistorical: Boolean(d.isHistorical),
    recurringId: d.recurringId ?? null,
    recurringPeriodKey: d.recurringPeriodKey ?? null,
    requestedById: d.requestedById,
    requestedByName: d.requestedByName ?? null,
    requestedAt: d.requestedAt,
    authorizedById: d.authorizedById ?? null,
    authorizedByName: d.authorizedByName ?? null,
    authorizedAt: d.authorizedAt ?? null,
    fundsReceivedById: d.fundsReceivedById ?? null,
    fundsReceivedByName: d.fundsReceivedByName ?? null,
    fundsReceivedAt: d.fundsReceivedAt ?? null,
    fundsReceivedNote: d.fundsReceivedNote ?? null,
    paidById: d.paidById ?? null,
    paidByName: d.paidByName ?? null,
    paidAt: d.paidAt ?? null,
    voidedById: d.voidedById ?? null,
    voidedByName: d.voidedByName ?? null,
    voidedAt: d.voidedAt ?? null,
    voidReason: d.voidReason ?? null,
    withholdings: Array.isArray(d.withholdings)
      ? d.withholdings.map(formatWithholdingRow)
      : [],
    ...(replay ? { idempotentReplay: true } : {}),
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

function formatRemittance(r: any) {
  return {
    id: r.id,
    businessId: r.businessId,
    unitId: r.unitId ?? null,
    unitName: r.unit?.name ?? 'General',
    entityName: r.entityName,
    date: formatDateInTimezone(r.date, DEFAULT_BUSINESS_TIMEZONE),
    dateIso: r.date,
    currency: r.currency,
    exchangeRate: Number(new Prisma.Decimal(r.exchangeRate.toString()).toDecimalPlaces(4)),
    totalAmount: fromCents(toCents(r.totalAmount)),
    totalAmountNio: fromCents(toCents(r.totalAmountNio)),
    method: r.method,
    reference: r.reference ?? null,
    fromCashRegister: Boolean(r.fromCashRegister),
    registerId: r.registerId ?? null,
    notes: r.notes ?? null,
    status: r.status,
    createdById: r.createdById,
    createdByName: r.createdByName ?? null,
    voidedById: r.voidedById ?? null,
    voidedByName: r.voidedByName ?? null,
    voidedAt: r.voidedAt ?? null,
    voidReason: r.voidReason ?? null,
    withholdings: Array.isArray(r.withholdings)
      ? r.withholdings.map(formatWithholdingRow)
      : [],
    withholdingsCount: Array.isArray(r.withholdings)
      ? r.withholdings.length
      : (r._count?.withholdings ?? 0),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

interface ComputedWithholdingLine {
  withholdingTypeId: string;
  nameSnapshot: string;
  entityNameSnapshot: string;
  ratePctSnapshot: Prisma.Decimal;
  minAmountSnapshot: Prisma.Decimal | null;
  baseAmountCents: number;
  amountCents: number;
  amountNioCents: number;
}

@Injectable()
export class CobrosDisbursementsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly exchangeRateService: ExchangeRateService,
    private readonly unitsService: CobrosUnitsService,
    private readonly catalogsService: CobrosDisbursementCatalogsService,
  ) {}

  private readonly disbursementInclude = {
    unit: { select: { id: true, name: true, code: true } },
    category: { select: { id: true, name: true, isActive: true } },
    withholdings: { orderBy: { createdAt: 'asc' as const } },
  };

  private async resolveActorName(actor: JwtPayload): Promise<string | null> {
    if (actor?.name) return actor.name;
    if (!actor?.sub) return null;
    const u = await this.prisma.user.findUnique({
      where: { id: actor.sub },
      select: { name: true },
    });
    return u?.name ?? null;
  }

  private async resolveUnitScope(
    businessId: string,
    unitId?: string | null,
    general?: boolean,
  ): Promise<string | null> {
    const multiUnitState = await this.unitsService.getBusinessMultiUnitState(businessId);
    if (multiUnitState.enabled) {
      if (unitId && general) {
        throw new BadRequestException(
          'Indicá una unidad específica o marcá el egreso como General, no ambos a la vez.',
        );
      }
      if (!unitId && !general) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'COBROS_UNIT_REQUIRED',
          message:
            'En un negocio con varias unidades debés indicar a qué unidad pertenece el egreso o marcarlo como General.',
        });
      }
      if (unitId) {
        const u = await this.unitsService.validateUnitBelongsToBusiness(
          businessId,
          unitId,
          this.prisma,
          { requireActive: true },
        );
        return u.id;
      }
      return null;
    }

    if (unitId) {
      const u = await this.unitsService.validateUnitBelongsToBusiness(businessId, unitId);
      return u.id;
    }
    return null;
  }

  /**
   * Calcula retenciones y montos netos en el servidor (en centavos, redondeo normal al centavo).
   * - Si una retención tiene minAmount y la base no llega a ese mínimo, NO se aplica.
   * - El neto no puede ser negativo.
   */
  async computeAmounts(
    db: Prisma.TransactionClient | PrismaService,
    businessId: string,
    params: {
      grossAmount: number;
      withholdingBase?: number;
      currency: 'NIO' | 'USD';
      exchangeRate: number;
      withholdingTypeIds: string[];
    },
  ): Promise<{
    grossCents: number;
    grossNioCents: number;
    baseCents: number;
    totalWithholdingsCents: number;
    totalWithholdingsNioCents: number;
    netCents: number;
    netNioCents: number;
    lines: ComputedWithholdingLine[];
  }> {
    const grossCents = toCents(params.grossAmount);
    if (grossCents <= 0) {
      throw new BadRequestException('El monto bruto debe ser mayor a cero.');
    }

    const baseCents =
      params.withholdingBase !== undefined && params.withholdingBase !== null
        ? toCents(params.withholdingBase)
        : grossCents;
    if (baseCents < 0) {
      throw new BadRequestException('La base de retención no puede ser negativa.');
    }

    const uniqueIds = Array.from(
      new Set((params.withholdingTypeIds || []).map((x) => x.trim()).filter(Boolean)),
    );

    const lines: ComputedWithholdingLine[] = [];
    if (uniqueIds.length > 0) {
      const types = await db.cobrosWithholdingType.findMany({
        where: { businessId, id: { in: uniqueIds } },
      });
      const typeMap = new Map(types.map((t) => [t.id, t]));

      for (const wid of uniqueIds) {
        const wt = typeMap.get(wid);
        if (!wt) {
          throw new NotFoundException(
            'Uno de los tipos de retención indicados no existe en este negocio.',
          );
        }
        if (!wt.isActive) {
          throw new BadRequestException(
            `La retención "${wt.name}" está desactivada y no se puede aplicar.`,
          );
        }

        const minCents = wt.minAmount != null ? toCents(wt.minAmount) : null;
        if (minCents !== null && baseCents < minCents) {
          // No llega al mínimo configurado: no se aplica
          continue;
        }

        const rateNum = Number(wt.ratePct);
        const amtCents = Math.round((baseCents * rateNum) / 100);
        if (amtCents <= 0) continue;

        const amtNioCents =
          params.currency === 'USD'
            ? Math.round(amtCents * params.exchangeRate)
            : amtCents;

        lines.push({
          withholdingTypeId: wt.id,
          nameSnapshot: wt.name,
          entityNameSnapshot: wt.entityName,
          ratePctSnapshot: new Prisma.Decimal(rateNum.toFixed(4)),
          minAmountSnapshot: wt.minAmount != null ? toDec2(minCents!) : null,
          baseAmountCents: baseCents,
          amountCents: amtCents,
          amountNioCents: amtNioCents,
        });
      }
    }

    const totalWithholdingsCents = lines.reduce((acc, l) => acc + l.amountCents, 0);
    const netCents = grossCents - totalWithholdingsCents;
    if (netCents < 0) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        error: 'Unprocessable Entity',
        code: 'NET_AMOUNT_NEGATIVE',
        message:
          'Las retenciones superan el monto bruto. El neto a pagar no puede ser negativo.',
      });
    }

    const grossNioCents =
      params.currency === 'USD'
        ? Math.round(grossCents * params.exchangeRate)
        : grossCents;
    const totalWithholdingsNioCents = lines.reduce(
      (acc, l) => acc + l.amountNioCents,
      0,
    );
    const netNioCents = grossNioCents - totalWithholdingsNioCents;

    return {
      grossCents,
      grossNioCents,
      baseCents,
      totalWithholdingsCents,
      totalWithholdingsNioCents,
      netCents,
      netNioCents,
      lines,
    };
  }

  // ─── Crear borrador ───

  async createDraft(
    businessId: string,
    dto: CreateCobrosDisbursementDto,
    actor: JwtPayload,
  ) {
    await this.catalogsService.assertDisbursementsEnabled(businessId);

    const concept = dto.concept.trim();
    if (!concept) throw new BadRequestException('El concepto del egreso es obligatorio.');

    const method = dto.method ?? 'CASH';
    const fromCashRegister = Boolean(dto.fromCashRegister);
    if (fromCashRegister && method !== 'CASH') {
      throw new BadRequestException(
        'Solo los egresos en efectivo (method: CASH) pueden salir de caja.',
      );
    }

    const resolvedUnitId = await this.resolveUnitScope(
      businessId,
      dto.unitId,
      dto.general,
    );

    let beneficiary: any = null;
    if (dto.beneficiaryId && dto.beneficiaryId.trim()) {
      beneficiary = await this.prisma.cobrosBeneficiary.findFirst({
        where: { id: dto.beneficiaryId.trim(), businessId },
      });
      if (!beneficiary) {
        throw new NotFoundException('El beneficiario indicado no existe en este negocio.');
      }
      if (!beneficiary.isActive) {
        throw new BadRequestException(`El beneficiario "${beneficiary.name}" está inactivo.`);
      }
    }

    const beneficiaryName = (dto.beneficiaryName?.trim() || beneficiary?.name || '').trim();
    if (!beneficiaryName) {
      throw new BadRequestException(
        'Indicá un beneficiario o escribí el nombre del beneficiario.',
      );
    }
    const beneficiaryTaxId =
      dto.beneficiaryTaxId !== undefined
        ? dto.beneficiaryTaxId?.trim() || null
        : (beneficiary?.taxId ?? null);

    const categoryId = dto.categoryId?.trim() || beneficiary?.defaultCategoryId || null;
    if (!categoryId) {
      throw new BadRequestException('Elegí un rubro (categoría de gasto) para el egreso.');
    }
    const category = await this.prisma.cobrosExpenseCategory.findFirst({
      where: { id: categoryId, businessId },
    });
    if (!category) {
      throw new NotFoundException('El rubro indicado no existe en este negocio.');
    }
    if (!category.isActive) {
      throw new BadRequestException(`El rubro "${category.name}" está inactivo.`);
    }

    const withholdingTypeIds =
      dto.withholdingTypeIds !== undefined
        ? dto.withholdingTypeIds
        : Array.isArray(beneficiary?.defaultWithholdingTypeIds)
          ? beneficiary.defaultWithholdingTypeIds
          : [];

    const currency = dto.currency ?? 'NIO';
    const dateYmd = dto.date
      ? validateCobrosYmd(dto.date, 'La fecha del egreso')
      : formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    const dateUtc = parseLocalDateToUtc(dateYmd, '12:00:00.000');

    const [rateInfo, actorName] = await Promise.all([
      this.exchangeRateService.getCurrentRate(businessId),
      this.resolveActorName(actor),
    ]);
    const rateNum = currency === 'USD' ? Number(rateInfo.rate) : 1;

    const calc = await this.computeAmounts(this.prisma, businessId, {
      grossAmount: dto.grossAmount,
      withholdingBase: dto.withholdingBase,
      currency,
      exchangeRate: rateNum,
      withholdingTypeIds,
    });

    const created = await this.prisma.$transaction(async (tx) => {
      const row = await tx.cobrosDisbursement.create({
        data: {
          businessId,
          unitId: resolvedUnitId,
          status: 'DRAFT',
          beneficiaryId: beneficiary?.id ?? null,
          beneficiaryName,
          beneficiaryTaxId,
          categoryId: category.id,
          concept,
          date: dateUtc,
          currency,
          exchangeRate: new Prisma.Decimal(rateNum.toFixed(4)),
          grossAmount: toDec2(calc.grossCents),
          grossAmountNio: toDec2(calc.grossNioCents),
          withholdingBase: toDec2(calc.baseCents),
          totalWithholdings: toDec2(calc.totalWithholdingsCents),
          totalWithholdingsNio: toDec2(calc.totalWithholdingsNioCents),
          netAmount: toDec2(calc.netCents),
          netAmountNio: toDec2(calc.netNioCents),
          method,
          reference: dto.reference?.trim() || null,
          fromCashRegister,
          notes: dto.notes?.trim() || null,
          requestedById: actor.sub,
          requestedByName: actorName,
          requestedAt: new Date(),
          withholdings: {
            create: calc.lines.map((l) => ({
              businessId,
              withholdingTypeId: l.withholdingTypeId,
              nameSnapshot: l.nameSnapshot,
              entityNameSnapshot: l.entityNameSnapshot,
              ratePctSnapshot: l.ratePctSnapshot,
              minAmountSnapshot: l.minAmountSnapshot,
              baseAmount: toDec2(l.baseAmountCents),
              amount: toDec2(l.amountCents),
              amountNio: toDec2(l.amountNioCents),
              status: 'DRAFT',
            })),
          },
        },
        include: this.disbursementInclude,
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'COBROS_DISBURSEMENT_CREATED',
          entityType: 'CobrosDisbursement',
          entityId: row.id,
          after: {
            status: 'DRAFT',
            unitId: resolvedUnitId,
            beneficiaryName,
            categoryName: category.name,
            concept,
            grossAmount: fromCents(calc.grossCents),
            totalWithholdings: fromCents(calc.totalWithholdingsCents),
            netAmount: fromCents(calc.netCents),
            currency,
          },
          reason: `Borrador de egreso creado: ${concept}`,
        },
        tx,
      );

      return row;
    });

    return formatDisbursement(created);
  }

  // ─── Editar borrador ───

  async updateDraft(
    businessId: string,
    id: string,
    dto: UpdateCobrosDisbursementDto,
    actor: JwtPayload,
  ) {
    await this.catalogsService.assertDisbursementsEnabled(businessId);

    const existing = await this.prisma.cobrosDisbursement.findFirst({
      where: { id, businessId },
      include: this.disbursementInclude,
    });
    if (!existing) {
      throw new NotFoundException('El egreso indicado no existe en este negocio.');
    }
    if (existing.status !== 'DRAFT') {
      throw new UnprocessableEntityException({
        statusCode: 422,
        error: 'Unprocessable Entity',
        code: 'DISBURSEMENT_NOT_EDITABLE',
        message: 'Solo podés editar egresos que estén en borrador.',
      });
    }

    const nextUnitId =
      dto.unitId !== undefined || dto.general !== undefined
        ? await this.resolveUnitScope(businessId, dto.unitId, dto.general)
        : existing.unitId;

    let beneficiary: any = null;
    if (dto.beneficiaryId !== undefined) {
      if (dto.beneficiaryId) {
        beneficiary = await this.prisma.cobrosBeneficiary.findFirst({
          where: { id: dto.beneficiaryId.trim(), businessId },
        });
        if (!beneficiary) {
          throw new NotFoundException('El beneficiario indicado no existe en este negocio.');
        }
      }
    }

    const nextBeneficiaryId =
      dto.beneficiaryId !== undefined
        ? (beneficiary?.id ?? null)
        : existing.beneficiaryId;
    const nextBeneficiaryName =
      dto.beneficiaryName !== undefined
        ? dto.beneficiaryName.trim()
        : beneficiary?.name || existing.beneficiaryName;
    if (!nextBeneficiaryName) {
      throw new BadRequestException('El nombre del beneficiario es obligatorio.');
    }
    const nextBeneficiaryTaxId =
      dto.beneficiaryTaxId !== undefined
        ? dto.beneficiaryTaxId?.trim() || null
        : beneficiary
          ? (beneficiary.taxId ?? null)
          : existing.beneficiaryTaxId;

    const nextCategoryId = dto.categoryId?.trim() || existing.categoryId;
    const category = await this.prisma.cobrosExpenseCategory.findFirst({
      where: { id: nextCategoryId, businessId },
    });
    if (!category || !category.isActive) {
      throw new BadRequestException('El rubro indicado no existe o está inactivo.');
    }

    const nextConcept =
      dto.concept !== undefined ? dto.concept.trim() : existing.concept;
    if (!nextConcept) {
      throw new BadRequestException('El concepto no puede estar vacío.');
    }

    const nextMethod = dto.method ?? (existing.method as any);
    const nextFromCash =
      dto.fromCashRegister !== undefined
        ? Boolean(dto.fromCashRegister)
        : existing.fromCashRegister;
    if (nextFromCash && nextMethod !== 'CASH') {
      throw new BadRequestException(
        'Solo los egresos en efectivo (method: CASH) pueden salir de caja.',
      );
    }

    const nextCurrency = (dto.currency ?? existing.currency) as 'NIO' | 'USD';
    const nextDateUtc = dto.date
      ? parseLocalDateToUtc(
          validateCobrosYmd(dto.date, 'La fecha del egreso'),
          '12:00:00.000',
        )
      : existing.date;

    const rateInfo = await this.exchangeRateService.getCurrentRate(businessId);
    const rateNum = nextCurrency === 'USD' ? Number(rateInfo.rate) : 1;

    const nextGross =
      dto.grossAmount !== undefined ? dto.grossAmount : fromCents(toCents(existing.grossAmount));
    const nextBase =
      dto.withholdingBase !== undefined
        ? dto.withholdingBase
        : dto.grossAmount !== undefined
          ? dto.grossAmount
          : fromCents(toCents(existing.withholdingBase));
    const nextWhIds =
      dto.withholdingTypeIds !== undefined
        ? dto.withholdingTypeIds
        : existing.withholdings.map((w) => w.withholdingTypeId);

    const calc = await this.computeAmounts(this.prisma, businessId, {
      grossAmount: nextGross,
      withholdingBase: nextBase,
      currency: nextCurrency,
      exchangeRate: rateNum,
      withholdingTypeIds: nextWhIds,
    });

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.cobrosDisbursementWithholding.deleteMany({
        where: { disbursementId: existing.id },
      });

      const row = await tx.cobrosDisbursement.update({
        where: { id: existing.id },
        data: {
          unitId: nextUnitId,
          beneficiaryId: nextBeneficiaryId,
          beneficiaryName: nextBeneficiaryName,
          beneficiaryTaxId: nextBeneficiaryTaxId,
          categoryId: category.id,
          concept: nextConcept,
          date: nextDateUtc,
          currency: nextCurrency,
          exchangeRate: new Prisma.Decimal(rateNum.toFixed(4)),
          grossAmount: toDec2(calc.grossCents),
          grossAmountNio: toDec2(calc.grossNioCents),
          withholdingBase: toDec2(calc.baseCents),
          totalWithholdings: toDec2(calc.totalWithholdingsCents),
          totalWithholdingsNio: toDec2(calc.totalWithholdingsNioCents),
          netAmount: toDec2(calc.netCents),
          netAmountNio: toDec2(calc.netNioCents),
          method: nextMethod,
          reference:
            dto.reference !== undefined ? dto.reference?.trim() || null : existing.reference,
          fromCashRegister: nextFromCash,
          notes: dto.notes !== undefined ? dto.notes?.trim() || null : existing.notes,
          withholdings: {
            create: calc.lines.map((l) => ({
              businessId,
              withholdingTypeId: l.withholdingTypeId,
              nameSnapshot: l.nameSnapshot,
              entityNameSnapshot: l.entityNameSnapshot,
              ratePctSnapshot: l.ratePctSnapshot,
              minAmountSnapshot: l.minAmountSnapshot,
              baseAmount: toDec2(l.baseAmountCents),
              amount: toDec2(l.amountCents),
              amountNio: toDec2(l.amountNioCents),
              status: 'DRAFT',
            })),
          },
        },
        include: this.disbursementInclude,
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'COBROS_DISBURSEMENT_UPDATED',
          entityType: 'CobrosDisbursement',
          entityId: row.id,
          before: {
            grossAmount: fromCents(toCents(existing.grossAmount)),
            netAmount: fromCents(toCents(existing.netAmount)),
            concept: existing.concept,
          },
          after: {
            grossAmount: fromCents(calc.grossCents),
            netAmount: fromCents(calc.netCents),
            concept: nextConcept,
          },
          reason: `Edición de borrador de egreso: ${nextConcept}`,
        },
        tx,
      );

      return row;
    });

    return formatDisbursement(updated);
  }

  // ─── Autorizar (DRAFT -> AUTHORIZED) ───

  async authorize(businessId: string, id: string, actor: JwtPayload) {
    await this.catalogsService.assertDisbursementsEnabled(businessId);
    const actorName = await this.resolveActorName(actor);

    const updated = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT id FROM "cobros_disbursements"
        WHERE id = ${id} AND "businessId" = ${businessId}
        FOR UPDATE
      `);
      if (locked.length === 0) {
        throw new NotFoundException('El egreso indicado no existe en este negocio.');
      }

      const existing = await tx.cobrosDisbursement.findUniqueOrThrow({
        where: { id },
        include: this.disbursementInclude,
      });

      if (existing.status !== 'DRAFT') {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'INVALID_DISBURSEMENT_TRANSITION',
          message: `No podés autorizar un egreso en estado ${existing.status}.`,
        });
      }

      const cfg = await this.catalogsService.getConfigInTx(tx, businessId);
      if (!cfg.allowSelfAuthorize && existing.requestedById === actor.sub) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'SELF_AUTHORIZATION_NOT_ALLOWED',
          message: 'Quien solicitó este egreso no puede autorizarlo según la configuración actual.',
        });
      }

      const authSeq = await this.catalogsService.allocateDocumentNumberInTx(
        tx,
        businessId,
        existing.unitId,
        'AUTHORIZATION',
      );

      const row = await tx.cobrosDisbursement.update({
        where: { id: existing.id },
        data: {
          status: 'AUTHORIZED',
          authorizationNumber: authSeq.formatted,
          authorizedById: actor.sub,
          authorizedByName: actorName,
          authorizedAt: new Date(),
        },
        include: this.disbursementInclude,
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'COBROS_DISBURSEMENT_AUTHORIZED',
          entityType: 'CobrosDisbursement',
          entityId: row.id,
          before: { status: 'DRAFT' },
          after: {
            status: 'AUTHORIZED',
            authorizationNumber: authSeq.formatted,
          },
          reason: `Autorización de egreso ${authSeq.formatted}`,
        },
        tx,
      );

      return row;
    });

    return formatDisbursement(updated);
  }

  // ─── Fondos recibidos (solo dato de control: NO es ingreso ni entra a caja) ───

  async markFundsReceived(
    businessId: string,
    id: string,
    dto: ReceiveFundsCobrosDisbursementDto,
    actor: JwtPayload,
  ) {
    await this.catalogsService.assertDisbursementsEnabled(businessId);
    const actorName = await this.resolveActorName(actor);

    const updated = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT id FROM "cobros_disbursements"
        WHERE id = ${id} AND "businessId" = ${businessId}
        FOR UPDATE
      `);
      if (locked.length === 0) {
        throw new NotFoundException('El egreso indicado no existe en este negocio.');
      }

      const existing = await tx.cobrosDisbursement.findUniqueOrThrow({
        where: { id },
        include: this.disbursementInclude,
      });

      const cfg = await this.catalogsService.getConfigInTx(tx, businessId);
      const allowedFrom = cfg.requireAuthorization
        ? ['AUTHORIZED']
        : ['DRAFT', 'AUTHORIZED'];

      if (!allowedFrom.includes(existing.status)) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'INVALID_DISBURSEMENT_TRANSITION',
          message:
            existing.status === 'DRAFT' && cfg.requireAuthorization
              ? 'Primero debés autorizar este egreso antes de marcar fondos recibidos.'
              : `No podés registrar fondos recibidos para un egreso en estado ${existing.status}.`,
        });
      }

      const row = await tx.cobrosDisbursement.update({
        where: { id: existing.id },
        data: {
          status: 'FUNDS_RECEIVED',
          fundsReceivedById: actor.sub,
          fundsReceivedByName: actorName,
          fundsReceivedAt: new Date(),
          fundsReceivedNote: dto.note?.trim() || null,
        },
        include: this.disbursementInclude,
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'COBROS_DISBURSEMENT_FUNDS_RECEIVED',
          entityType: 'CobrosDisbursement',
          entityId: row.id,
          before: { status: existing.status },
          after: {
            status: 'FUNDS_RECEIVED',
            fundsReceivedNote: row.fundsReceivedNote,
          },
          reason: 'Registro de fondos recibidos (control operativo)',
        },
        tx,
      );

      return row;
    });

    return formatDisbursement(updated);
  }

  // ─── Pagar egreso (crea gasto por bruto, baja caja por neto, congela retenciones) ───

  async pay(
    businessId: string,
    id: string,
    dto: PayCobrosDisbursementDto,
    actor: JwtPayload,
    headerIdempotencyKey?: string,
  ) {
    await this.catalogsService.assertDisbursementsEnabled(businessId);

    const clientRequestId =
      (dto.clientRequestId?.trim() || headerIdempotencyKey?.trim() || null) || null;

    if (clientRequestId) {
      const replayRow = await this.prisma.cobrosDisbursement.findUnique({
        where: {
          businessId_clientRequestId: { businessId, clientRequestId },
        },
        include: this.disbursementInclude,
      });
      if (replayRow && replayRow.status === 'PAID') {
        return formatDisbursement(replayRow, true);
      }
    }

    const [rateInfo, actorName] = await Promise.all([
      this.exchangeRateService.getCurrentRate(businessId),
      this.resolveActorName(actor),
    ]);

    const { row, replay } = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT id FROM "cobros_disbursements"
        WHERE id = ${id} AND "businessId" = ${businessId}
        FOR UPDATE
      `);
      if (locked.length === 0) {
        throw new NotFoundException('El egreso indicado no existe en este negocio.');
      }

      const existing = await tx.cobrosDisbursement.findUniqueOrThrow({
        where: { id },
        include: this.disbursementInclude,
      });

      // Replay idempotente dentro de la transacción
      if (
        existing.status === 'PAID' &&
        clientRequestId &&
        existing.clientRequestId === clientRequestId
      ) {
        return { row: existing, replay: true };
      }

      if (existing.status === 'PAID') {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'DISBURSEMENT_ALREADY_PAID',
          message: 'Este egreso ya fue pagado.',
        });
      }

      if (existing.status === 'VOIDED') {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'DISBURSEMENT_VOIDED',
          message: 'No podés pagar un egreso anulado.',
        });
      }

      const cfg = await this.catalogsService.getConfigInTx(tx, businessId);
      if (cfg.requireAuthorization && existing.status === 'DRAFT') {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'DISBURSEMENT_AUTHORIZATION_REQUIRED',
          message: 'Este egreso requiere autorización antes de pagarse.',
        });
      }
      if (cfg.requireFundsReceived && existing.status !== 'FUNDS_RECEIVED') {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'DISBURSEMENT_FUNDS_REQUIRED',
          message: 'Registrá los fondos recibidos antes de pagar este egreso.',
        });
      }

      const method = dto.method ?? existing.method;
      const fromCashRegister =
        dto.fromCashRegister !== undefined
          ? Boolean(dto.fromCashRegister)
          : existing.fromCashRegister;
      if (fromCashRegister && method !== 'CASH') {
        throw new BadRequestException(
          'Solo los egresos en efectivo (method: CASH) pueden salir de caja.',
        );
      }

      const reference =
        dto.reference !== undefined ? dto.reference?.trim() || null : existing.reference;
      const payDateUtc = dto.date
        ? parseLocalDateToUtc(
            validateCobrosYmd(dto.date, 'La fecha de pago'),
            '12:00:00.000',
          )
        : existing.date;

      // Congelar tasa de cambio vigente al momento del pago (si es USD)
      const frozenRateNum = existing.currency === 'USD' ? Number(rateInfo.rate) : 1;
      const grossCents = toCents(existing.grossAmount);
      const baseCents = toCents(existing.withholdingBase);

      // Congelar retenciones con valores vigentes de los tipos seleccionados (sin alterar si ya están en borrador con tipos activos)
      // Nota: si un tipo se desactivó entre borrador y pago, conservamos el snapshot del borrador para no romper un borrador ya autorizado
      const existingWhs = existing.withholdings;
      const typeIds = existingWhs.map((w) => w.withholdingTypeId);
      const freshTypes =
        typeIds.length > 0
          ? await tx.cobrosWithholdingType.findMany({
              where: { businessId, id: { in: typeIds } },
            })
          : [];
      const freshTypeMap = new Map(freshTypes.map((t) => [t.id, t]));

      const frozenWhPayloads: Array<{
        id: string;
        nameSnapshot: string;
        entityNameSnapshot: string;
        ratePctSnapshot: Prisma.Decimal;
        minAmountSnapshot: Prisma.Decimal | null;
        baseAmountCents: number;
        amountCents: number;
        amountNioCents: number;
        certificateNumber: string;
      }> = [];

      for (const w of existingWhs) {
        const ft = freshTypeMap.get(w.withholdingTypeId);
        // Usar snapshot del borrador si ya estaba autorizado, o valor vigente si es borrador
        const useRate =
          existing.status === 'DRAFT' && ft && ft.isActive
            ? Number(ft.ratePct)
            : Number(w.ratePctSnapshot);
        const useName =
          existing.status === 'DRAFT' && ft && ft.isActive ? ft.name : w.nameSnapshot;
        const useEntity =
          existing.status === 'DRAFT' && ft && ft.isActive
            ? ft.entityName
            : w.entityNameSnapshot;
        const useMinCents =
          existing.status === 'DRAFT' && ft && ft.isActive
            ? ft.minAmount != null
              ? toCents(ft.minAmount)
              : null
            : w.minAmountSnapshot != null
              ? toCents(w.minAmountSnapshot)
              : null;

        if (useMinCents !== null && baseCents < useMinCents) {
          continue;
        }
        const amtCents = Math.round((baseCents * useRate) / 100);
        if (amtCents <= 0) continue;

        const amtNioCents =
          existing.currency === 'USD'
            ? Math.round(amtCents * frozenRateNum)
            : amtCents;

        const certSeq = await this.catalogsService.allocateDocumentNumberInTx(
          tx,
          businessId,
          existing.unitId,
          'WITHHOLDING_CERTIFICATE',
        );

        frozenWhPayloads.push({
          id: w.id,
          nameSnapshot: useName,
          entityNameSnapshot: useEntity,
          ratePctSnapshot: new Prisma.Decimal(useRate.toFixed(4)),
          minAmountSnapshot: useMinCents !== null ? toDec2(useMinCents) : null,
          baseAmountCents: baseCents,
          amountCents: amtCents,
          amountNioCents: amtNioCents,
          certificateNumber: certSeq.formatted,
        });
      }

      const totalWhCents = frozenWhPayloads.reduce((acc, l) => acc + l.amountCents, 0);
      const netCents = grossCents - totalWhCents;
      if (netCents < 0) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'NET_AMOUNT_NEGATIVE',
          message:
            'Las retenciones superan el monto bruto. El neto a pagar no puede ser negativo.',
        });
      }

      const grossNioCents =
        existing.currency === 'USD'
          ? Math.round(grossCents * frozenRateNum)
          : grossCents;
      const totalWhNioCents = frozenWhPayloads.reduce(
        (acc, l) => acc + l.amountNioCents,
        0,
      );
      const netNioCents = grossNioCents - totalWhNioCents;

      // Validar caja abierta si sale de caja
      let registerId: string | null = null;
      if (fromCashRegister) {
        const openRegRows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          SELECT id FROM "cobros_cash_registers"
          WHERE "businessId" = ${businessId} AND "status" = 'OPEN'
          FOR UPDATE
        `);
        if (openRegRows.length === 0) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'COBROS_CASH_NOT_OPEN',
            message: 'Abrí la caja antes de pagar un egreso en efectivo desde caja.',
          });
        }
        registerId = openRegRows[0].id;
      }

      // Asignar comprobante de egreso
      const voucherSeq = await this.catalogsService.allocateDocumentNumberInTx(
        tx,
        businessId,
        existing.unitId,
        'VOUCHER',
      );

      // 1) Crear el gasto en cobros_expenses por el BRUTO
      const expense = await tx.cobrosExpense.create({
        data: {
          businessId,
          unitId: existing.unitId ?? null,
          date: payDateUtc,
          categoryId: existing.categoryId,
          description: `${voucherSeq.formatted} · ${existing.beneficiaryName} — ${existing.concept}`.slice(
            0,
            300,
          ),
          amount: toDec2(grossCents),
          currency: existing.currency,
          exchangeRate: new Prisma.Decimal(frozenRateNum.toFixed(4)),
          amountNio: toDec2(grossNioCents),
          method,
          reference,
          fromCashRegister,
          registerId,
          disbursementId: existing.id,
          createdById: actor.sub,
          createdByName: actorName,
          status: 'ACTIVE',
        },
      });

      // 2) Si sale de caja, bajar de la caja SOLO EL NETO
      if (fromCashRegister && registerId && netCents > 0) {
        await tx.cobrosCashMovement.create({
          data: {
            businessId,
            unitId: existing.unitId ?? null,
            registerId,
            type: 'OUT',
            currency: existing.currency,
            amount: toDec2(netCents),
            reason: `Egreso ${voucherSeq.formatted} (${existing.beneficiaryName}): ${existing.concept}`,
            createdById: actor.sub,
            createdByName: actorName,
            expenseId: expense.id,
          },
        });
      }

      // 3) Actualizar retenciones congeladas como PENDING (eliminar las que ya no alcanzaron mínimo)
      const keptIds = new Set(frozenWhPayloads.map((f) => f.id));
      const droppedIds = existingWhs
        .map((w) => w.id)
        .filter((wid) => !keptIds.has(wid));
      if (droppedIds.length > 0) {
        await tx.cobrosDisbursementWithholding.deleteMany({
          where: { id: { in: droppedIds } },
        });
      }
      for (const f of frozenWhPayloads) {
        await tx.cobrosDisbursementWithholding.update({
          where: { id: f.id },
          data: {
            nameSnapshot: f.nameSnapshot,
            entityNameSnapshot: f.entityNameSnapshot,
            ratePctSnapshot: f.ratePctSnapshot,
            minAmountSnapshot: f.minAmountSnapshot,
            baseAmount: toDec2(f.baseAmountCents),
            amount: toDec2(f.amountCents),
            amountNio: toDec2(f.amountNioCents),
            certificateNumber: f.certificateNumber,
            status: 'PENDING',
          },
        });
      }

      // 4) Actualizar egreso a PAID
      const paid = await tx.cobrosDisbursement.update({
        where: { id: existing.id },
        data: {
          status: 'PAID',
          voucherNumber: voucherSeq.formatted,
          date: payDateUtc,
          exchangeRate: new Prisma.Decimal(frozenRateNum.toFixed(4)),
          grossAmountNio: toDec2(grossNioCents),
          totalWithholdings: toDec2(totalWhCents),
          totalWithholdingsNio: toDec2(totalWhNioCents),
          netAmount: toDec2(netCents),
          netAmountNio: toDec2(netNioCents),
          method,
          reference,
          fromCashRegister,
          registerId,
          expenseId: expense.id,
          clientRequestId,
          paidById: actor.sub,
          paidByName: actorName,
          paidAt: new Date(),
        },
        include: this.disbursementInclude,
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'COBROS_DISBURSEMENT_PAID',
          entityType: 'CobrosDisbursement',
          entityId: paid.id,
          before: { status: existing.status },
          after: {
            status: 'PAID',
            voucherNumber: voucherSeq.formatted,
            expenseId: expense.id,
            grossAmount: fromCents(grossCents),
            totalWithholdings: fromCents(totalWhCents),
            netAmount: fromCents(netCents),
            fromCashRegister,
            registerId,
            withholdingsCount: frozenWhPayloads.length,
          },
          reason: `Pago de egreso ${voucherSeq.formatted}: ${existing.concept}`,
        },
        tx,
      );

      return { row: paid, replay: false };
    });

    return formatDisbursement(row, replay);
  }

  // ─── Anular egreso ───

  async voidDisbursement(
    businessId: string,
    id: string,
    dto: VoidCobrosDisbursementDto,
    actor: JwtPayload,
  ) {
    await this.catalogsService.assertDisbursementsEnabled(businessId);
    const reason = dto.reason.trim();
    if (!reason) {
      throw new BadRequestException('El motivo de anulación es obligatorio.');
    }
    const actorName = await this.resolveActorName(actor);

    const { row, cashReversalCreated } = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT id FROM "cobros_disbursements"
        WHERE id = ${id} AND "businessId" = ${businessId}
        FOR UPDATE
      `);
      if (locked.length === 0) {
        throw new NotFoundException('El egreso indicado no existe en este negocio.');
      }

      const existing = await tx.cobrosDisbursement.findUniqueOrThrow({
        where: { id },
        include: {
          ...this.disbursementInclude,
          register: { select: { id: true, status: true } },
        },
      });

      if (existing.status === 'VOIDED') {
        throw new BadRequestException('Este egreso ya se encuentra anulado.');
      }

      let reversalCreated = false;

      if (existing.status === 'PAID') {
        const remitted = existing.withholdings.filter((w) => w.status === 'REMITTED');
        if (remitted.length > 0) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'DISBURSEMENT_HAS_REMITTED_WITHHOLDINGS',
            message:
              'No podés anular este egreso porque tiene retenciones ya entregadas. Anulá primero esa entrega de retenciones.',
          });
        }

        // Anular el gasto vinculado
        if (existing.expenseId) {
          await tx.cobrosExpense.updateMany({
            where: {
              id: existing.expenseId,
              businessId,
              status: 'ACTIVE',
            },
            data: {
              status: 'VOIDED',
              voidReason: `Anulación de egreso ${existing.voucherNumber || existing.id}: ${reason}`,
              voidedById: actor.sub,
              voidedAt: new Date(),
            },
          });
        }

        // Revertir caja por el NETO si la caja original sigue abierta (misma regla que CobrosExpensesService)
        const netCents = toCents(existing.netAmount);
        if (
          existing.fromCashRegister &&
          existing.registerId &&
          existing.register?.status === 'OPEN' &&
          netCents > 0
        ) {
          await tx.cobrosCashMovement.create({
            data: {
              businessId,
              unitId: existing.unitId ?? null,
              registerId: existing.registerId,
              type: 'IN',
              currency: existing.currency,
              amount: toDec2(netCents),
              reason: `Anulación de egreso ${existing.voucherNumber || existing.id}: ${reason}`,
              createdById: actor.sub,
              createdByName: actorName,
              expenseId: existing.expenseId ?? null,
            },
          });
          reversalCreated = true;
        }
      }

      await tx.cobrosDisbursementWithholding.updateMany({
        where: { disbursementId: existing.id },
        data: { status: 'VOIDED' },
      });

      const voided = await tx.cobrosDisbursement.update({
        where: { id: existing.id },
        data: {
          status: 'VOIDED',
          voidReason: reason,
          voidedById: actor.sub,
          voidedByName: actorName,
          voidedAt: new Date(),
        },
        include: this.disbursementInclude,
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'COBROS_DISBURSEMENT_VOIDED',
          entityType: 'CobrosDisbursement',
          entityId: voided.id,
          before: {
            status: existing.status,
            voucherNumber: existing.voucherNumber,
            grossAmount: fromCents(toCents(existing.grossAmount)),
            netAmount: fromCents(toCents(existing.netAmount)),
          },
          after: {
            status: 'VOIDED',
            voidReason: reason,
            cashReversalCreated: reversalCreated,
          },
          reason,
        },
        tx,
      );

      return { row: voided, cashReversalCreated: reversalCreated };
    });

    return {
      ...formatDisbursement(row),
      cashReversalCreated,
    };
  }

  // ─── Consulta con filtros combinables y totales del filtro completo ───

  async listDisbursements(
    businessId: string,
    query: ListCobrosDisbursementsQueryDto,
  ) {
    await this.catalogsService.assertDisbursementsEnabled(businessId);

    const page = Math.max(1, Number(query.page ?? 1));
    const limit = Math.min(100, Math.max(1, Number(query.limit ?? 25)));
    const skip = (page - 1) * limit;

    const where: Prisma.CobrosDisbursementWhereInput = { businessId };

    if (query.unitId) {
      if (query.unitId.trim().toUpperCase() === 'GENERAL') {
        where.unitId = null;
      } else {
        await this.unitsService.validateUnitBelongsToBusiness(businessId, query.unitId);
        where.unitId = query.unitId;
      }
    }
    if (query.categoryId) where.categoryId = query.categoryId;
    if (query.beneficiaryId) where.beneficiaryId = query.beneficiaryId;
    if (query.status) where.status = query.status;
    if (query.method) where.method = query.method;

    if (query.from || query.to) {
      const range = resolveCobrosReportDateRange(query.from, query.to);
      where.date = { gte: range.startUtc, lte: range.endUtc };
    }

    if (query.search && query.search.trim()) {
      const s = query.search.trim();
      where.OR = [
        { concept: { contains: s, mode: 'insensitive' } },
        { beneficiaryName: { contains: s, mode: 'insensitive' } },
        { reference: { contains: s, mode: 'insensitive' } },
        { voucherNumber: { contains: s, mode: 'insensitive' } },
        { authorizationNumber: { contains: s, mode: 'insensitive' } },
      ];
    }

    const [total, rows, agg] = await Promise.all([
      this.prisma.cobrosDisbursement.count({ where }),
      this.prisma.cobrosDisbursement.findMany({
        where,
        include: this.disbursementInclude,
        orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
        skip,
        take: limit,
      }),
      this.prisma.cobrosDisbursement.aggregate({
        where,
        _sum: {
          grossAmountNio: true,
          totalWithholdingsNio: true,
          netAmountNio: true,
        },
        _count: { id: true },
      }),
    ]);

    return {
      data: rows.map((r) => formatDisbursement(r)),
      totals: {
        count: agg._count.id,
        grossAmountNio: fromCents(toCents(agg._sum.grossAmountNio ?? 0)),
        totalWithholdingsNio: fromCents(toCents(agg._sum.totalWithholdingsNio ?? 0)),
        netAmountNio: fromCents(toCents(agg._sum.netAmountNio ?? 0)),
      },
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async getDisbursementById(businessId: string, id: string) {
    await this.catalogsService.assertDisbursementsEnabled(businessId);
    const row = await this.prisma.cobrosDisbursement.findFirst({
      where: { id, businessId },
      include: this.disbursementInclude,
    });
    if (!row) {
      throw new NotFoundException('El egreso indicado no existe en este negocio.');
    }
    return formatDisbursement(row);
  }

  // ─── Documentos para imprimir (autorización, comprobante, constancia) ───

  async getPrintableDocument(
    businessId: string,
    id: string,
    docTypeRaw: string,
  ) {
    await this.catalogsService.assertDisbursementsEnabled(businessId);

    const docType = String(docTypeRaw || '').trim().toUpperCase() as CobrosDisbursementDocType;
    if (!(COBROS_DISBURSEMENT_DOC_TYPES as readonly string[]).includes(docType)) {
      throw new BadRequestException(
        'Tipo de documento inválido. Usá AUTHORIZATION, VOUCHER o WITHHOLDING_CERTIFICATE.',
      );
    }

    const [disbursement, business, config] = await Promise.all([
      this.prisma.cobrosDisbursement.findFirst({
        where: { id, businessId },
        include: {
          unit: true,
          category: { select: { id: true, name: true } },
          beneficiary: { select: { id: true, name: true, taxId: true, phone: true } },
          withholdings: { orderBy: { createdAt: 'asc' } },
        },
      }),
      this.prisma.business.findUnique({
        where: { id: businessId },
        select: {
          id: true,
          name: true,
          posAddress: true,
          posPhone: true,
          contactTaxId: true,
          logoUrl: true,
        },
      }),
      this.catalogsService.getConfig(businessId),
    ]);

    if (!disbursement) {
      throw new NotFoundException('El egreso indicado no existe en este negocio.');
    }

    if (docType === 'AUTHORIZATION' && !disbursement.authorizationNumber) {
      throw new UnprocessableEntityException(
        'Este egreso todavía no tiene una autorización emitida.',
      );
    }
    if (docType === 'VOUCHER' && disbursement.status !== 'PAID' && disbursement.status !== 'VOIDED') {
      throw new UnprocessableEntityException(
        'El comprobante de egreso está disponible una vez pagado.',
      );
    }
    if (docType === 'WITHHOLDING_CERTIFICATE') {
      if (disbursement.status !== 'PAID' && disbursement.status !== 'VOIDED') {
        throw new UnprocessableEntityException(
          'La constancia de retención está disponible una vez pagado el egreso.',
        );
      }
      if (disbursement.withholdings.length === 0) {
        throw new UnprocessableEntityException(
          'Este egreso no tiene retenciones aplicadas.',
        );
      }
    }

    const gross = fromCents(toCents(disbursement.grossAmount));
    const totalWh = fromCents(toCents(disbursement.totalWithholdings));
    const net = fromCents(toCents(disbursement.netAmount));
    const base = fromCents(toCents(disbursement.withholdingBase));
    const cur = disbursement.currency;

    const unit = disbursement.unit;
    const header = {
      title: unit?.receiptTitle || unit?.name || business?.name || 'NEXOL Cobros',
      businessName: business?.name || '',
      unitName: unit?.name ?? 'General',
      address: unit?.receiptAddress || business?.posAddress || null,
      phone: unit?.receiptPhone || business?.posPhone || null,
      taxId: unit?.receiptTaxId || business?.contactTaxId || null,
      logoUrl: business?.logoUrl || null,
    };

    const documentNumber =
      docType === 'AUTHORIZATION'
        ? disbursement.authorizationNumber
        : docType === 'VOUCHER'
          ? disbursement.voucherNumber
          : disbursement.withholdings[0]?.certificateNumber ?? null;

    return {
      docType,
      documentNumber,
      header,
      disbursement: {
        id: disbursement.id,
        status: disbursement.status,
        authorizationNumber: disbursement.authorizationNumber ?? null,
        voucherNumber: disbursement.voucherNumber ?? null,
        date: formatDateInTimezone(disbursement.date, DEFAULT_BUSINESS_TIMEZONE),
        concept: disbursement.concept,
        categoryName: disbursement.category?.name ?? '',
        method: disbursement.method,
        reference: disbursement.reference ?? null,
        currency: cur,
        exchangeRate: Number(
          new Prisma.Decimal(disbursement.exchangeRate.toString()).toDecimalPlaces(4),
        ),
        grossAmount: gross,
        grossAmountInWords: amountToSpanishWords(gross, cur),
        withholdingBase: base,
        totalWithholdings: totalWh,
        totalWithholdingsInWords: amountToSpanishWords(totalWh, cur),
        netAmount: net,
        netAmountInWords: amountToSpanishWords(net, cur),
        notes: disbursement.notes ?? null,
        requestedByName: disbursement.requestedByName ?? null,
        requestedAt: disbursement.requestedAt,
        authorizedByName: disbursement.authorizedByName ?? null,
        authorizedAt: disbursement.authorizedAt,
        paidByName: disbursement.paidByName ?? null,
        paidAt: disbursement.paidAt,
      },
      beneficiary: {
        id: disbursement.beneficiaryId ?? null,
        name: disbursement.beneficiaryName,
        taxId: disbursement.beneficiaryTaxId ?? disbursement.beneficiary?.taxId ?? null,
        phone: disbursement.beneficiary?.phone ?? null,
      },
      withholdings: disbursement.withholdings.map((w) => {
        const wAmt = fromCents(toCents(w.amount));
        return {
          ...formatWithholdingRow(w),
          amountInWords: amountToSpanishWords(wAmt, cur),
        };
      }),
      signatures: config.signatures,
    };
  }

  // ─── Retenciones pendientes y entrega de retenciones ───

  async listWithholdings(
    businessId: string,
    query: ListPendingWithholdingsQueryDto,
  ) {
    await this.catalogsService.assertDisbursementsEnabled(businessId);

    const statusFilter = query.status?.trim().toUpperCase() || 'PENDING';
    const where: Prisma.CobrosDisbursementWithholdingWhereInput = {
      businessId,
      ...(statusFilter !== 'ALL' ? { status: statusFilter } : {}),
    };

    if (query.entityName && query.entityName.trim()) {
      where.entityNameSnapshot = {
        equals: query.entityName.trim(),
        mode: 'insensitive',
      };
    }

    const disbFilter: Prisma.CobrosDisbursementWhereInput = {};
    if (query.from || query.to) {
      const range = resolveCobrosReportDateRange(query.from, query.to);
      disbFilter.date = { gte: range.startUtc, lte: range.endUtc };
    }
    if (query.unitId) {
      if (query.unitId.trim().toUpperCase() === 'GENERAL') {
        disbFilter.unitId = null;
      } else {
        await this.unitsService.validateUnitBelongsToBusiness(businessId, query.unitId);
        disbFilter.unitId = query.unitId;
      }
    }
    if (Object.keys(disbFilter).length > 0) {
      where.disbursement = disbFilter;
    }

    const rows = await this.prisma.cobrosDisbursementWithholding.findMany({
      where,
      include: {
        disbursement: {
          include: { unit: { select: { id: true, name: true } } },
        },
      },
      orderBy: [{ createdAt: 'desc' }],
    });

    const totalNioCents = rows.reduce((acc, r) => acc + toCents(r.amountNio), 0);

    return {
      data: rows.map(formatWithholdingRow),
      total: rows.length,
      totalAmountNio: fromCents(totalNioCents),
    };
  }

  async createRemittance(
    businessId: string,
    dto: CreateCobrosWithholdingRemittanceDto,
    actor: JwtPayload,
  ) {
    await this.catalogsService.assertDisbursementsEnabled(businessId);

    const uniqueIds = Array.from(
      new Set(dto.withholdingIds.map((x) => x.trim()).filter(Boolean)),
    );
    if (uniqueIds.length === 0) {
      throw new BadRequestException('Elegí al menos una retención pendiente para entregar.');
    }

    const fromCashRegister = Boolean(dto.fromCashRegister);
    if (fromCashRegister && dto.method !== 'CASH') {
      throw new BadRequestException(
        'Solo las entregas en efectivo (method: CASH) pueden salir de caja.',
      );
    }

    const dateYmd = dto.date
      ? validateCobrosYmd(dto.date, 'La fecha de entrega')
      : formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    const dateUtc = parseLocalDateToUtc(dateYmd, '12:00:00.000');

    const [rateInfo, actorName] = await Promise.all([
      this.exchangeRateService.getCurrentRate(businessId),
      this.resolveActorName(actor),
    ]);

    const created = await this.prisma.$transaction(async (tx) => {
      const sortedIds = [...uniqueIds].sort();
      const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT id FROM "cobros_disbursement_withholdings"
        WHERE "businessId" = ${businessId}
          AND id = ANY(${sortedIds}::text[])
        ORDER BY id ASC
        FOR UPDATE
      `);
      if (locked.length !== sortedIds.length) {
        throw new NotFoundException(
          'Una o más retenciones indicadas no existen en este negocio.',
        );
      }

      const whRows = await tx.cobrosDisbursementWithholding.findMany({
        where: { businessId, id: { in: sortedIds } },
        include: {
          disbursement: {
            select: { id: true, currency: true, unitId: true, voucherNumber: true },
          },
        },
      });

      for (const w of whRows) {
        if (w.status !== 'PENDING') {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'WITHHOLDING_NOT_PENDING',
            message: `La retención "${w.nameSnapshot}" (${w.certificateNumber || w.id}) no está pendiente de entrega (estado actual: ${w.status}).`,
          });
        }
      }

      const entities = new Set(
        whRows.map((w) => w.entityNameSnapshot.trim().toLowerCase()),
      );
      if (entities.size > 1) {
        throw new BadRequestException(
          'Todas las retenciones de una misma entrega deben pertenecer a la misma entidad.',
        );
      }
      const entityName = whRows[0].entityNameSnapshot;

      const currencies = new Set(whRows.map((w) => w.disbursement.currency));
      if (currencies.size > 1) {
        throw new BadRequestException(
          'No podés mezclar retenciones en córdobas y dólares en una misma entrega.',
        );
      }
      const currency = whRows[0].disbursement.currency as 'NIO' | 'USD';
      const rateNum = currency === 'USD' ? Number(rateInfo.rate) : 1;

      const totalAmountCents = whRows.reduce((acc, w) => acc + toCents(w.amount), 0);
      const totalAmountNioCents =
        currency === 'USD'
          ? Math.round(totalAmountCents * rateNum)
          : totalAmountCents;

      // Resolver unidad (si el cliente mandó unitId se valida; si todas pertenecen a la misma unidad se usa esa; si mezclan, General)
      let resolvedUnitId: string | null = null;
      if (dto.unitId && dto.unitId.trim()) {
        const u = await this.unitsService.validateUnitBelongsToBusiness(
          businessId,
          dto.unitId.trim(),
          tx,
        );
        resolvedUnitId = u.id;
      } else {
        const unitSet = new Set(whRows.map((w) => w.disbursement.unitId || 'GENERAL'));
        if (unitSet.size === 1) {
          const only = Array.from(unitSet)[0];
          resolvedUnitId = only === 'GENERAL' ? null : only;
        }
      }

      let registerId: string | null = null;
      if (fromCashRegister) {
        const openRegRows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          SELECT id FROM "cobros_cash_registers"
          WHERE "businessId" = ${businessId} AND "status" = 'OPEN'
          FOR UPDATE
        `);
        if (openRegRows.length === 0) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'COBROS_CASH_NOT_OPEN',
            message: 'Abrí la caja antes de entregar retenciones en efectivo desde caja.',
          });
        }
        registerId = openRegRows[0].id;
      }

      const remittance = await tx.cobrosWithholdingRemittance.create({
        data: {
          businessId,
          unitId: resolvedUnitId,
          entityName,
          date: dateUtc,
          currency,
          exchangeRate: new Prisma.Decimal(rateNum.toFixed(4)),
          totalAmount: toDec2(totalAmountCents),
          totalAmountNio: toDec2(totalAmountNioCents),
          method: dto.method,
          reference: dto.reference?.trim() || null,
          fromCashRegister,
          registerId,
          notes: dto.notes?.trim() || null,
          status: 'ACTIVE',
          createdById: actor.sub,
          createdByName: actorName,
        },
      });

      await tx.cobrosDisbursementWithholding.updateMany({
        where: { id: { in: sortedIds } },
        data: {
          status: 'REMITTED',
          remittanceId: remittance.id,
        },
      });

      // Salida de caja SIN crear ningún CobrosExpense nuevo
      if (fromCashRegister && registerId && totalAmountCents > 0) {
        await tx.cobrosCashMovement.create({
          data: {
            businessId,
            unitId: resolvedUnitId,
            registerId,
            type: 'OUT',
            currency,
            amount: toDec2(totalAmountCents),
            reason: `Entrega de retenciones a ${entityName} (${sortedIds.length})${dto.reference ? ` · Ref. ${dto.reference.trim()}` : ''}`,
            createdById: actor.sub,
            createdByName: actorName,
            expenseId: null,
            withholdingRemittanceId: remittance.id,
          },
        });
      }

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'COBROS_WITHHOLDING_REMITTANCE_CREATED',
          entityType: 'CobrosWithholdingRemittance',
          entityId: remittance.id,
          after: {
            entityName,
            date: dateYmd,
            totalAmount: fromCents(totalAmountCents),
            currency,
            method: dto.method,
            fromCashRegister,
            registerId,
            withholdingIds: sortedIds,
          },
          reason: `Entrega de retenciones a ${entityName}`,
        },
        tx,
      );

      return tx.cobrosWithholdingRemittance.findUniqueOrThrow({
        where: { id: remittance.id },
        include: {
          unit: { select: { id: true, name: true } },
          withholdings: {
            include: {
              disbursement: { include: { unit: { select: { id: true, name: true } } } },
            },
          },
        },
      });
    });

    return formatRemittance(created);
  }

  async listRemittances(
    businessId: string,
    query: ListCobrosWithholdingRemittancesQueryDto,
  ) {
    await this.catalogsService.assertDisbursementsEnabled(businessId);

    const where: Prisma.CobrosWithholdingRemittanceWhereInput = { businessId };
    if (query.entityName && query.entityName.trim()) {
      where.entityName = { equals: query.entityName.trim(), mode: 'insensitive' };
    }
    if (query.status) where.status = query.status;
    if (query.from || query.to) {
      const range = resolveCobrosReportDateRange(query.from, query.to);
      where.date = { gte: range.startUtc, lte: range.endUtc };
    }

    const rows = await this.prisma.cobrosWithholdingRemittance.findMany({
      where,
      include: {
        unit: { select: { id: true, name: true } },
        _count: { select: { withholdings: true } },
      },
      orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
    });

    return {
      data: rows.map(formatRemittance),
      total: rows.length,
    };
  }

  async voidRemittance(
    businessId: string,
    id: string,
    dto: VoidCobrosDisbursementDto,
    actor: JwtPayload,
  ) {
    await this.catalogsService.assertDisbursementsEnabled(businessId);
    const reason = dto.reason.trim();
    if (!reason) {
      throw new BadRequestException('El motivo de anulación es obligatorio.');
    }
    const actorName = await this.resolveActorName(actor);

    const { row, cashReversalCreated } = await this.prisma.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT id FROM "cobros_withholding_remittances"
        WHERE id = ${id} AND "businessId" = ${businessId}
        FOR UPDATE
      `);
      if (locked.length === 0) {
        throw new NotFoundException('La entrega de retenciones no existe en este negocio.');
      }

      const existing = await tx.cobrosWithholdingRemittance.findUniqueOrThrow({
        where: { id },
        include: {
          register: { select: { id: true, status: true } },
          withholdings: true,
        },
      });

      if (existing.status === 'VOIDED') {
        throw new BadRequestException('Esta entrega de retenciones ya está anulada.');
      }

      // Revertir retenciones vinculadas a PENDING
      await tx.cobrosDisbursementWithholding.updateMany({
        where: { remittanceId: existing.id },
        data: { status: 'PENDING', remittanceId: null },
      });

      let reversalCreated = false;
      const totalCents = toCents(existing.totalAmount);
      if (
        existing.fromCashRegister &&
        existing.registerId &&
        existing.register?.status === 'OPEN' &&
        totalCents > 0
      ) {
        await tx.cobrosCashMovement.create({
          data: {
            businessId,
            unitId: existing.unitId ?? null,
            registerId: existing.registerId,
            type: 'IN',
            currency: existing.currency,
            amount: toDec2(totalCents),
            reason: `Anulación entrega de retenciones (${existing.entityName}): ${reason}`,
            createdById: actor.sub,
            createdByName: actorName,
            expenseId: null,
            withholdingRemittanceId: existing.id,
          },
        });
        reversalCreated = true;
      }

      const voided = await tx.cobrosWithholdingRemittance.update({
        where: { id: existing.id },
        data: {
          status: 'VOIDED',
          voidReason: reason,
          voidedById: actor.sub,
          voidedByName: actorName,
          voidedAt: new Date(),
        },
        include: {
          unit: { select: { id: true, name: true } },
          withholdings: true,
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'COBROS_WITHHOLDING_REMITTANCE_VOIDED',
          entityType: 'CobrosWithholdingRemittance',
          entityId: voided.id,
          before: {
            status: 'ACTIVE',
            entityName: existing.entityName,
            totalAmount: fromCents(totalCents),
          },
          after: {
            status: 'VOIDED',
            voidReason: reason,
            cashReversalCreated: reversalCreated,
          },
          reason,
        },
        tx,
      );

      return { row: voided, cashReversalCreated: reversalCreated };
    });

    return {
      ...formatRemittance(row),
      cashReversalCreated,
    };
  }
}
