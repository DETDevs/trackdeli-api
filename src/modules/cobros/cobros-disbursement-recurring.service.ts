import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import {
  BusinessProductStatus,
  BusinessProductType,
  Prisma,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { BusinessProductsService } from '../business-products/business-products.service';
import { AuditService } from '../pos/audit/audit.service';
import { ExchangeRateService } from '../pos/exchange-rate/exchange-rate.service';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import {
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
  getDaysInMonth,
  parseLocalDateToUtc,
} from '../../common/utils/date.util';
import { COBROS_RECURRING_DISBURSEMENTS_CRON_LOCK_ID } from '../../common/utils/cobros.util';
import { withDedicatedTryAdvisoryLock } from '../../common/utils/advisory-lock.util';
import { fromCents, toCents } from './cobros-late-fee.util';
import { validateCobrosYmd } from './cobros-csv.util';
import { CobrosUnitsService } from './cobros-units.service';
import { CobrosDisbursementCatalogsService } from './cobros-disbursement-catalogs.service';
import { CobrosDisbursementsService } from './cobros-disbursements.service';
import {
  CreateCobrosRecurringDisbursementDto,
  UpdateCobrosRecurringDisbursementDto,
} from './dto/cobros-disbursements.dto';

function toDec2(cents: number): Prisma.Decimal {
  return new Prisma.Decimal(fromCents(cents).toFixed(2));
}

function formatRecurring(r: any) {
  return {
    id: r.id,
    businessId: r.businessId,
    unitId: r.unitId ?? null,
    unitName: r.unit?.name ?? 'General',
    beneficiaryId: r.beneficiaryId ?? null,
    beneficiaryName: r.beneficiaryName,
    categoryId: r.categoryId,
    category: r.category ? { id: r.category.id, name: r.category.name } : undefined,
    concept: r.concept,
    currency: r.currency,
    grossAmount: fromCents(toCents(r.grossAmount)),
    withholdingBase: r.withholdingBase != null ? fromCents(toCents(r.withholdingBase)) : null,
    withholdingTypeIds: Array.isArray(r.withholdingTypeIds) ? r.withholdingTypeIds : [],
    method: r.method,
    fromCashRegister: Boolean(r.fromCashRegister),
    frequency: r.frequency,
    dayOfMonth: Number(r.dayOfMonth),
    secondDayOfMonth: r.secondDayOfMonth != null ? Number(r.secondDayOfMonth) : null,
    isActive: Boolean(r.isActive),
    lastGeneratedPeriod: r.lastGeneratedPeriod ?? null,
    createdById: r.createdById,
    createdByName: r.createdByName ?? null,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

@Injectable()
export class CobrosDisbursementRecurringService {
  private readonly logger = new Logger(CobrosDisbursementRecurringService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly businessProductsService: BusinessProductsService,
    private readonly auditService: AuditService,
    private readonly exchangeRateService: ExchangeRateService,
    private readonly unitsService: CobrosUnitsService,
    private readonly catalogsService: CobrosDisbursementCatalogsService,
    private readonly disbursementsService: CobrosDisbursementsService,
  ) {}

  @Cron('25 0 * * *', { timeZone: DEFAULT_BUSINESS_TIMEZONE })
  async handleDailyRecurringCron(): Promise<void> {
    await withDedicatedTryAdvisoryLock(
      {
        lockId: COBROS_RECURRING_DISBURSEMENTS_CRON_LOCK_ID,
        jobName: 'CobrosDisbursementRecurringService.handleDailyRecurringCron',
        logger: this.logger,
      },
      async () => {
        const todayYmd = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
        const subs = await this.prisma.businessProductSubscription.findMany({
          where: {
            productType: BusinessProductType.COBROS,
            status: BusinessProductStatus.ACTIVE,
            business: { isActive: true, cobrosDisbursementsEnabled: true },
          },
          select: { businessId: true },
        });
        let totalCreated = 0;
        let totalSkipped = 0;
        for (const s of subs) {
          try {
            const active = await this.businessProductsService.isActive(
              s.businessId,
              BusinessProductType.COBROS,
            );
            if (!active) continue;
            const r = await this.generateDueDraftsForBusiness(s.businessId, todayYmd, null);
            totalCreated += r.created;
            totalSkipped += r.skipped;
          } catch (err: any) {
            this.logger.warn(
              `[CobrosDisbursementRecurringService] Error en negocio ${s.businessId}: ${err?.message || err}`,
            );
          }
        }
        this.logger.log(
          `[CobrosDisbursementRecurringService] Cron 00:25 (${todayYmd}): creados=${totalCreated}, omitidos=${totalSkipped}`,
        );
      },
    );
  }

  async listRecurring(businessId: string) {
    await this.catalogsService.assertDisbursementsEnabled(businessId);
    const rows = await this.prisma.cobrosRecurringDisbursement.findMany({
      where: { businessId },
      include: {
        unit: { select: { id: true, name: true } },
        category: { select: { id: true, name: true } },
      },
      orderBy: [{ isActive: 'desc' }, { createdAt: 'desc' }],
    });
    return { data: rows.map(formatRecurring), total: rows.length };
  }

  async createRecurring(
    businessId: string,
    dto: CreateCobrosRecurringDisbursementDto,
    actor: JwtPayload,
  ) {
    await this.catalogsService.assertDisbursementsEnabled(businessId);

    const multiUnit = await this.unitsService.getBusinessMultiUnitState(businessId);
    let resolvedUnitId: string | null = null;
    if (multiUnit.enabled) {
      if (dto.unitId && dto.general) {
        throw new BadRequestException('Indicá una unidad o General, no ambos.');
      }
      if (!dto.unitId && !dto.general) {
        throw new BadRequestException('Indicá la unidad o marcá como General.');
      }
      if (dto.unitId) {
        const u = await this.unitsService.validateUnitBelongsToBusiness(
          businessId,
          dto.unitId,
          this.prisma,
          { requireActive: true },
        );
        resolvedUnitId = u.id;
      }
    } else if (dto.unitId) {
      const u = await this.unitsService.validateUnitBelongsToBusiness(businessId, dto.unitId);
      resolvedUnitId = u.id;
    }

    let beneficiary: any = null;
    if (dto.beneficiaryId?.trim()) {
      beneficiary = await this.prisma.cobrosBeneficiary.findFirst({
        where: { id: dto.beneficiaryId.trim(), businessId },
      });
      if (!beneficiary) throw new NotFoundException('Beneficiario no encontrado.');
    }

    const beneficiaryName = (dto.beneficiaryName?.trim() || beneficiary?.name || '').trim();
    if (!beneficiaryName) {
      throw new BadRequestException('Indicá el beneficiario de la plantilla.');
    }

    const categoryId = dto.categoryId?.trim() || beneficiary?.defaultCategoryId || null;
    if (!categoryId) throw new BadRequestException('Elegí un rubro para la plantilla.');
    const cat = await this.prisma.cobrosExpenseCategory.findFirst({
      where: { id: categoryId, businessId, isActive: true },
    });
    if (!cat) throw new BadRequestException('El rubro indicado no existe o está inactivo.');

    const rawWhIds: string[] =
      dto.withholdingTypeIds !== undefined
        ? dto.withholdingTypeIds
        : Array.isArray(beneficiary?.defaultWithholdingTypeIds)
          ? beneficiary.defaultWithholdingTypeIds
          : [];
    const whIds: string[] = Array.from(
      new Set(rawWhIds.map((x) => String(x).trim()).filter(Boolean)),
    );
    if (whIds.length > 0) {
      const found = await this.prisma.cobrosWithholdingType.findMany({
        where: { businessId, id: { in: whIds }, isActive: true },
        select: { id: true },
      });
      if (found.length !== whIds.length) {
        throw new BadRequestException('Uno o más tipos de retención no existen o están inactivos.');
      }
    }

    const method = dto.method ?? 'CASH';
    const fromCashRegister = Boolean(dto.fromCashRegister);
    if (fromCashRegister && method !== 'CASH') {
      throw new BadRequestException('Solo pagos en efectivo pueden salir de caja.');
    }

    const secondDay =
      dto.frequency === 'BIWEEKLY' ? (dto.secondDayOfMonth ?? 30) : null;

    const uRow = await this.prisma.user.findUnique({
      where: { id: actor.sub },
      select: { name: true },
    });

    const created = await this.prisma.$transaction(async (tx) => {
      const row = await tx.cobrosRecurringDisbursement.create({
        data: {
          businessId,
          unitId: resolvedUnitId,
          beneficiaryId: beneficiary?.id ?? null,
          beneficiaryName,
          categoryId: cat.id,
          concept: dto.concept.trim(),
          currency: dto.currency ?? 'NIO',
          grossAmount: toDec2(toCents(dto.grossAmount)),
          withholdingBase:
            dto.withholdingBase !== undefined && dto.withholdingBase !== null
              ? toDec2(toCents(dto.withholdingBase))
              : null,
          withholdingTypeIds: whIds,
          method,
          fromCashRegister,
          frequency: dto.frequency,
          dayOfMonth: dto.dayOfMonth,
          secondDayOfMonth: secondDay,
          isActive: true,
          createdById: actor.sub,
          createdByName: actor.name || uRow?.name || null,
        },
        include: {
          unit: { select: { id: true, name: true } },
          category: { select: { id: true, name: true } },
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'COBROS_RECURRING_DISBURSEMENT_CREATED',
          entityType: 'CobrosRecurringDisbursement',
          entityId: row.id,
          after: formatRecurring(row),
          reason: `Plantilla recurrente creada: ${row.concept}`,
        },
        tx,
      );

      return row;
    });

    return formatRecurring(created);
  }

  async updateRecurring(
    businessId: string,
    id: string,
    dto: UpdateCobrosRecurringDisbursementDto,
    actor: JwtPayload,
  ) {
    await this.catalogsService.assertDisbursementsEnabled(businessId);
    const existing = await this.prisma.cobrosRecurringDisbursement.findFirst({
      where: { id, businessId },
    });
    if (!existing) throw new NotFoundException('Plantilla recurrente no encontrada.');

    const data: Prisma.CobrosRecurringDisbursementUncheckedUpdateInput = {};
    if (dto.concept !== undefined) data.concept = dto.concept.trim();
    if (dto.beneficiaryName !== undefined) data.beneficiaryName = dto.beneficiaryName.trim();
    if (dto.categoryId !== undefined) {
      const cat = await this.prisma.cobrosExpenseCategory.findFirst({
        where: { id: dto.categoryId, businessId, isActive: true },
      });
      if (!cat) throw new BadRequestException('Rubro inválido o inactivo.');
      data.categoryId = cat.id;
    }
    if (dto.currency !== undefined) data.currency = dto.currency;
    if (dto.grossAmount !== undefined) data.grossAmount = toDec2(toCents(dto.grossAmount));
    if (dto.withholdingBase !== undefined) {
      data.withholdingBase =
        dto.withholdingBase === null ? null : toDec2(toCents(dto.withholdingBase));
    }
    if (dto.withholdingTypeIds !== undefined) data.withholdingTypeIds = dto.withholdingTypeIds;
    if (dto.method !== undefined) data.method = dto.method;
    if (dto.fromCashRegister !== undefined) data.fromCashRegister = dto.fromCashRegister;
    if (dto.frequency !== undefined) data.frequency = dto.frequency;
    if (dto.dayOfMonth !== undefined) data.dayOfMonth = dto.dayOfMonth;
    if (dto.secondDayOfMonth !== undefined) data.secondDayOfMonth = dto.secondDayOfMonth;
    if (dto.isActive !== undefined) data.isActive = dto.isActive;

    const updated = await this.prisma.$transaction(async (tx) => {
      const row = await tx.cobrosRecurringDisbursement.update({
        where: { id: existing.id },
        data,
        include: {
          unit: { select: { id: true, name: true } },
          category: { select: { id: true, name: true } },
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'COBROS_RECURRING_DISBURSEMENT_UPDATED',
          entityType: 'CobrosRecurringDisbursement',
          entityId: row.id,
          after: formatRecurring(row),
          reason: `Actualización de plantilla recurrente: ${row.concept}`,
        },
        tx,
      );

      return row;
    });

    return formatRecurring(updated);
  }

  /**
   * Genera borradores pendientes para las plantillas recurrentes cuya fecha ya llegó
   * en el período correspondiente a `dateYmd` (Managua).
   * Nunca autoriza ni paga solo. Idempotente por UNIQUE(recurringId, recurringPeriodKey).
   */
  async generateDueDraftsForBusiness(
    businessId: string,
    dateStr?: string,
    actor?: JwtPayload | null,
  ) {
    await this.catalogsService.assertDisbursementsEnabled(businessId);

    const refYmd = dateStr
      ? validateCobrosYmd(dateStr, 'La fecha de generación')
      : formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);

    const year = Number(refYmd.slice(0, 4));
    const month = Number(refYmd.slice(5, 7));
    const day = Number(refYmd.slice(8, 10));
    const ym = refYmd.slice(0, 7);
    const maxDay = getDaysInMonth(year, month);

    const templates = await this.prisma.cobrosRecurringDisbursement.findMany({
      where: { businessId, isActive: true },
      include: { beneficiary: { select: { id: true, taxId: true } } },
      orderBy: { createdAt: 'asc' },
    });

    const rateInfo = await this.exchangeRateService.getCurrentRate(businessId);

    let created = 0;
    let skipped = 0;
    const createdIds: string[] = [];

    for (const tpl of templates) {
      const duePeriods: Array<{ periodKey: string; scheduledYmd: string }> = [];

      if (tpl.frequency === 'MONTHLY') {
        const effDay = Math.min(Math.max(1, tpl.dayOfMonth), maxDay);
        if (day >= effDay) {
          duePeriods.push({
            periodKey: ym,
            scheduledYmd: `${ym}-${String(effDay).padStart(2, '0')}`,
          });
        }
      } else if (tpl.frequency === 'BIWEEKLY') {
        const d1 = Math.min(Math.max(1, tpl.dayOfMonth), maxDay);
        const d2 = Math.min(Math.max(1, tpl.secondDayOfMonth ?? 30), maxDay);
        if (day >= d1) {
          duePeriods.push({
            periodKey: `${ym}-Q1`,
            scheduledYmd: `${ym}-${String(d1).padStart(2, '0')}`,
          });
        }
        if (d2 !== d1 && day >= d2) {
          duePeriods.push({
            periodKey: `${ym}-Q2`,
            scheduledYmd: `${ym}-${String(d2).padStart(2, '0')}`,
          });
        }
      }

      for (const dp of duePeriods) {
        const exists = await this.prisma.cobrosDisbursement.findUnique({
          where: {
            recurringId_recurringPeriodKey: {
              recurringId: tpl.id,
              recurringPeriodKey: dp.periodKey,
            },
          },
          select: { id: true },
        });
        if (exists) {
          skipped++;
          continue;
        }

        const currency = (tpl.currency === 'USD' ? 'USD' : 'NIO') as 'NIO' | 'USD';
        const rateNum = currency === 'USD' ? Number(rateInfo.rate) : 1;

        // Filtrar solo retenciones que sigan activas
        const activeWhTypes =
          tpl.withholdingTypeIds.length > 0
            ? (
                await this.prisma.cobrosWithholdingType.findMany({
                  where: {
                    businessId,
                    id: { in: tpl.withholdingTypeIds },
                    isActive: true,
                  },
                  select: { id: true },
                })
              ).map((x) => x.id)
            : [];

        const calc = await this.disbursementsService.computeAmounts(
          this.prisma,
          businessId,
          {
            grossAmount: fromCents(toCents(tpl.grossAmount)),
            withholdingBase:
              tpl.withholdingBase != null
                ? fromCents(toCents(tpl.withholdingBase))
                : undefined,
            currency,
            exchangeRate: rateNum,
            withholdingTypeIds: activeWhTypes,
          },
        );

        try {
          const draft = await this.prisma.$transaction(async (tx) => {
            const row = await tx.cobrosDisbursement.create({
              data: {
                businessId,
                unitId: tpl.unitId ?? null,
                status: 'DRAFT',
                beneficiaryId: tpl.beneficiaryId ?? null,
                beneficiaryName: tpl.beneficiaryName,
                beneficiaryTaxId: tpl.beneficiary?.taxId ?? null,
                categoryId: tpl.categoryId,
                concept: `${tpl.concept} (${dp.periodKey})`.slice(0, 300),
                date: parseLocalDateToUtc(dp.scheduledYmd, '12:00:00.000'),
                currency,
                exchangeRate: new Prisma.Decimal(rateNum.toFixed(4)),
                grossAmount: toDec2(calc.grossCents),
                grossAmountNio: toDec2(calc.grossNioCents),
                withholdingBase: toDec2(calc.baseCents),
                totalWithholdings: toDec2(calc.totalWithholdingsCents),
                totalWithholdingsNio: toDec2(calc.totalWithholdingsNioCents),
                netAmount: toDec2(calc.netCents),
                netAmountNio: toDec2(calc.netNioCents),
                method: tpl.method,
                fromCashRegister: tpl.fromCashRegister,
                recurringId: tpl.id,
                recurringPeriodKey: dp.periodKey,
                requestedById: actor?.sub || tpl.createdById,
                requestedByName: actor?.name || tpl.createdByName || 'Automático',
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
            });

            await tx.cobrosRecurringDisbursement.update({
              where: { id: tpl.id },
              data: { lastGeneratedPeriod: dp.periodKey },
            });

            await this.auditService.record(
              {
                businessId,
                userId: actor?.sub || 'system-recurring',
                userRole: actor?.role || UserRole.ENCARGADO,
                action: 'COBROS_DISBURSEMENT_RECURRING_GENERATED',
                entityType: 'CobrosDisbursement',
                entityId: row.id,
                after: {
                  recurringId: tpl.id,
                  periodKey: dp.periodKey,
                  status: 'DRAFT',
                  grossAmount: fromCents(calc.grossCents),
                },
                reason: `Borrador recurrente generado automáticamente (${dp.periodKey})`,
              },
              tx,
            );

            return row;
          });

          created++;
          createdIds.push(draft.id);
        } catch (err: any) {
          if (err?.code === 'P2002') {
            skipped++;
          } else {
            throw err;
          }
        }
      }
    }

    return {
      date: refYmd,
      created,
      skipped,
      createdIds,
    };
  }
}
