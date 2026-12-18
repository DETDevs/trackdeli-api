import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CobrosUnitsService } from './cobros-units.service';
import {
  formatDateInTimezone,
  formatYearMonthDay,
  getDaysInMonth,
  parseLocalDateToUtc,
} from '../../common/utils/date.util';
import {
  CopyCobrosPlansYearDto,
  CreateCobrosPlanDto,
  ListCobrosPlansQueryDto,
  UpdateCobrosPlanDto,
} from './dto/cobros-plans.dto';

function toMoneyNumber(v: any): number {
  return Math.round(Number(v || 0) * 100) / 100;
}

function toMoneyDecimal(v: number): Prisma.Decimal {
  const cents = Math.round(Number(v) * 100);
  return new Prisma.Decimal((cents / 100).toFixed(2));
}

function parseYmdDate(raw: string, fieldLabel: string): Date {
  const clean = String(raw || '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean);
  if (!match) {
    throw new BadRequestException(
      `${fieldLabel} debe tener formato YYYY-MM-DD.`,
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12) {
    throw new BadRequestException(`${fieldLabel} no es una fecha válida.`);
  }
  const maxDay = getDaysInMonth(year, month);
  if (day < 1 || day > maxDay) {
    throw new BadRequestException(`${fieldLabel} no corresponde a un día real del calendario.`);
  }
  // Mediodía en America/Managua para evitar desplazamientos de día al formatear en TZ local
  return parseLocalDateToUtc(clean, '12:00:00.000');
}

export function formatCobrosPlan(
  plan: any,
  groupLookup?: Map<string, { id: string; name: string; level: string }>,
) {
  if (!plan) return plan;
  const gIds: string[] = Array.isArray(plan.groupIds) ? plan.groupIds : [];
  return {
    id: plan.id,
    businessId: plan.businessId,
    ...(plan.unitId ? { unitId: plan.unitId } : {}),
    name: plan.name,
    academicYear: Number(plan.academicYear),
    category: plan.category,
    amount: toMoneyNumber(plan.amount),
    frequency: plan.frequency,
    dueDay: plan.dueDay ?? null,
    activeMonths: Array.isArray(plan.activeMonths) ? plan.activeMonths : [],
    dueDate: plan.dueDate ? formatDateInTimezone(new Date(plan.dueDate)) : null,
    groupIds: gIds,
    groups: groupLookup
      ? gIds
          .map((gid) => groupLookup.get(gid))
          .filter((g): g is { id: string; name: string; level: string } => Boolean(g))
      : undefined,
    isActive: Boolean(plan.isActive),
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  };
}

@Injectable()
export class CobrosPlansService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly unitsService: CobrosUnitsService,
  ) {}

  private async validateGroupIdsBelongToBusiness(
    businessId: string,
    groupIds: string[],
  ): Promise<string[]> {
    const uniqueIds = Array.from(
      new Set(groupIds.map((id) => String(id || '').trim()).filter(Boolean)),
    );
    if (uniqueIds.length === 0) return [];

    const found = await this.prisma.cobrosGroup.findMany({
      where: { businessId, id: { in: uniqueIds } },
      select: { id: true },
    });
    if (found.length !== uniqueIds.length) {
      throw new NotFoundException(
        'Uno o más grados indicados no existen en este negocio.',
      );
    }
    return uniqueIds;
  }

  private validatePlanSchedule(params: {
    frequency: string;
    amount: number;
    dueDay?: number | null;
    activeMonths?: number[];
    dueDate?: Date | null;
  }) {
    if (!Number.isFinite(params.amount) || params.amount <= 0) {
      throw new BadRequestException('El monto del plan debe ser mayor a 0.');
    }

    if (params.frequency === 'MONTHLY') {
      if (
        params.dueDay === undefined ||
        params.dueDay === null ||
        !Number.isInteger(params.dueDay) ||
        params.dueDay < 1 ||
        params.dueDay > 31
      ) {
        throw new BadRequestException(
          'Para un plan mensual, el día de vencimiento (dueDay) debe estar entre 1 y 31.',
        );
      }
      const cleanMonths = Array.from(new Set(params.activeMonths || [])).sort(
        (a, b) => a - b,
      );
      if (cleanMonths.length === 0) {
        throw new BadRequestException(
          'Un plan mensual debe tener al menos un mes activo en activeMonths (1 a 12).',
        );
      }
      for (const m of cleanMonths) {
        if (!Number.isInteger(m) || m < 1 || m > 12) {
          throw new BadRequestException(
            'Los meses activos (activeMonths) deben ser enteros entre 1 y 12.',
          );
        }
      }
      return {
        dueDay: params.dueDay,
        activeMonths: cleanMonths,
        dueDate: null as Date | null,
      };
    }

    // ONCE
    if (!params.dueDate) {
      throw new BadRequestException(
        'Para un plan de cobro único (ONCE), debés indicar una fecha de vencimiento (dueDate).',
      );
    }
    return {
      dueDay: null as number | null,
      activeMonths: [] as number[],
      dueDate: params.dueDate,
    };
  }

  async findAll(businessId: string, query: ListCobrosPlansQueryDto) {
    const where: Prisma.CobrosPlanWhereInput = { businessId };
    if (query.unitId) {
      await this.unitsService.validateUnitBelongsToBusiness(businessId, query.unitId);
      where.unitId = query.unitId;
    }
    if (query.academicYear !== undefined) {
      where.academicYear = Number(query.academicYear);
    }
    if (query.category) where.category = query.category;
    if (query.frequency) where.frequency = query.frequency;
    if (query.isActive === 'true') where.isActive = true;
    else if (query.isActive === 'false') where.isActive = false;

    if (query.groupId && query.groupId.trim()) {
      const targetGroupId = query.groupId.trim();
      const groupExists = await this.prisma.cobrosGroup.findFirst({
        where: { id: targetGroupId, businessId },
        select: { id: true },
      });
      if (!groupExists) {
        throw new NotFoundException('El grado indicado no existe en este negocio.');
      }
      where.OR = [
        { groupIds: { isEmpty: true } },
        { groupIds: { has: targetGroupId } },
      ];
    }

    const [plans, groups] = await Promise.all([
      this.prisma.cobrosPlan.findMany({
        where,
        orderBy: [{ academicYear: 'desc' }, { category: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.cobrosGroup.findMany({
        where: { businessId },
        select: { id: true, name: true, level: true },
      }),
    ]);

    const groupLookup = new Map(groups.map((g) => [g.id, g]));
    return {
      data: plans.map((p) => formatCobrosPlan(p, groupLookup)),
      total: plans.length,
    };
  }

  async create(businessId: string, dto: CreateCobrosPlanDto) {
    const name = dto.name.trim();
    if (!name) throw new BadRequestException('El nombre del plan es obligatorio.');

    const parsedDueDate = dto.dueDate
      ? parseYmdDate(dto.dueDate, 'La fecha de vencimiento')
      : null;

    const schedule = this.validatePlanSchedule({
      frequency: dto.frequency,
      amount: Number(dto.amount),
      dueDay: dto.dueDay,
      activeMonths: dto.activeMonths,
      dueDate: parsedDueDate,
    });

    const targetUnit = await this.unitsService.resolveTargetUnit(
      businessId,
      dto.unitId,
      this.prisma,
      { requireActive: true },
    );

    const cleanGroupIds = await this.validateGroupIdsBelongToBusiness(
      businessId,
      dto.groupIds || [],
    );

    const created = await this.prisma.cobrosPlan.create({
      data: {
        businessId,
        unitId: targetUnit?.id ?? null,
        name,
        academicYear: dto.academicYear,
        category: dto.category,
        amount: toMoneyDecimal(dto.amount),
        frequency: dto.frequency,
        dueDay: schedule.dueDay,
        activeMonths: schedule.activeMonths,
        dueDate: schedule.dueDate,
        groupIds: cleanGroupIds,
        isActive: true,
      },
    });

    const groups = cleanGroupIds.length
      ? await this.prisma.cobrosGroup.findMany({
          where: { businessId, id: { in: cleanGroupIds } },
          select: { id: true, name: true, level: true },
        })
      : [];
    const groupLookup = new Map(groups.map((g) => [g.id, g]));

    return formatCobrosPlan(created, groupLookup);
  }

  async update(businessId: string, id: string, dto: UpdateCobrosPlanDto) {
    const existing = await this.prisma.cobrosPlan.findFirst({
      where: { id, businessId },
    });
    if (!existing) {
      throw new NotFoundException('El plan de cobro indicado no existe en este negocio.');
    }

    const nextName = dto.name !== undefined ? dto.name.trim() : existing.name;
    if (!nextName) {
      throw new BadRequestException('El nombre del plan no puede estar vacío.');
    }

    const nextFrequency = dto.frequency ?? existing.frequency;
    const nextAmount =
      dto.amount !== undefined ? Number(dto.amount) : Number(existing.amount);
    const nextDueDay =
      dto.dueDay !== undefined ? dto.dueDay : existing.dueDay;
    const nextActiveMonths =
      dto.activeMonths !== undefined ? dto.activeMonths : existing.activeMonths;
    const nextDueDate =
      dto.dueDate !== undefined
        ? dto.dueDate === null
          ? null
          : parseYmdDate(dto.dueDate, 'La fecha de vencimiento')
        : existing.dueDate;

    const schedule = this.validatePlanSchedule({
      frequency: nextFrequency,
      amount: nextAmount,
      dueDay: nextDueDay,
      activeMonths: nextActiveMonths,
      dueDate: nextDueDate,
    });

    const nextGroupIds =
      dto.groupIds !== undefined
        ? await this.validateGroupIdsBelongToBusiness(businessId, dto.groupIds)
        : existing.groupIds;

    // Desactivación lógica únicamente: nunca borra ni altera alumnos/cargos previos
    const updated = await this.prisma.cobrosPlan.update({
      where: { id: existing.id },
      data: {
        name: nextName,
        academicYear: dto.academicYear ?? existing.academicYear,
        category: dto.category ?? existing.category,
        amount: toMoneyDecimal(nextAmount),
        frequency: nextFrequency,
        dueDay: schedule.dueDay,
        activeMonths: schedule.activeMonths,
        dueDate: schedule.dueDate,
        groupIds: nextGroupIds,
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
      },
    });

    const groups = nextGroupIds.length
      ? await this.prisma.cobrosGroup.findMany({
          where: { businessId, id: { in: nextGroupIds } },
          select: { id: true, name: true, level: true },
        })
      : [];
    const groupLookup = new Map(groups.map((g) => [g.id, g]));

    return formatCobrosPlan(updated, groupLookup);
  }

  /**
   * Copia todos los planes activos de `fromYear` a `toYear` sin duplicar por nombre+año destino.
   * Si viene `adjustPercent`, aplica el ajuste en centavos y redondea hacia arriba al córdoba entero (Math.ceil).
   */
  async copyYear(businessId: string, dto: CopyCobrosPlansYearDto) {
    if (dto.fromYear === dto.toYear) {
      throw new BadRequestException(
        'El año de origen (fromYear) y el año destino (toYear) deben ser distintos.',
      );
    }

    const adjustPercent = dto.adjustPercent !== undefined ? Number(dto.adjustPercent) : 0;
    const factorBps = 10000 + Math.round(adjustPercent * 100);
    if (factorBps <= 0) {
      throw new BadRequestException('El porcentaje de ajuste genera un monto inválido.');
    }

    if (dto.unitId) {
      await this.unitsService.validateUnitBelongsToBusiness(businessId, dto.unitId);
    }

    const [sourcePlans, existingTargetPlans, groups] = await Promise.all([
      this.prisma.cobrosPlan.findMany({
        where: {
          businessId,
          academicYear: dto.fromYear,
          isActive: true,
          ...(dto.unitId ? { unitId: dto.unitId } : {}),
        },
        orderBy: [{ category: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.cobrosPlan.findMany({
        where: {
          businessId,
          academicYear: dto.toYear,
          ...(dto.unitId ? { unitId: dto.unitId } : {}),
        },
        select: { id: true, name: true, unitId: true },
      }),
      this.prisma.cobrosGroup.findMany({
        where: { businessId },
        select: { id: true, name: true, level: true },
      }),
    ]);

    if (sourcePlans.length === 0) {
      throw new NotFoundException(
        `No hay planes activos configurados para el año ${dto.fromYear}.`,
      );
    }

    const existingTargetNames = new Set(
      existingTargetPlans.map((p) => p.name.trim().toLowerCase()),
    );
    const groupLookup = new Map(groups.map((g) => [g.id, g]));

    const created: any[] = [];
    const skipped: Array<{ sourcePlanId: string; name: string; reason: string }> = [];

    await this.prisma.$transaction(async (tx) => {
      for (const plan of sourcePlans) {
        const replacedName = plan.name
          .replace(new RegExp(String(dto.fromYear), 'g'), String(dto.toYear))
          .trim()
          .slice(0, 150);

        const normKey = replacedName.toLowerCase();
        if (existingTargetNames.has(normKey)) {
          skipped.push({
            sourcePlanId: plan.id,
            name: replacedName,
            reason: `Ya existe un plan llamado "${replacedName}" para el año ${dto.toYear}.`,
          });
          continue;
        }

        // Cálculo exacto en centavos para evitar imprecisión flotante antes de Math.ceil al córdoba
        let nextAmountDec: Prisma.Decimal;
        if (adjustPercent !== 0) {
          const amountCents = Math.round(Number(plan.amount) * 100);
          const adjustedCordobas = Math.ceil((amountCents * factorBps) / 1_000_000);
          nextAmountDec = toMoneyDecimal(Math.max(1, adjustedCordobas));
        } else {
          nextAmountDec = toMoneyDecimal(Number(plan.amount));
        }

        let nextDueDate: Date | null = null;
        if (plan.frequency === 'ONCE' && plan.dueDate) {
          const ymd = formatDateInTimezone(new Date(plan.dueDate));
          const [, mStr, dStr] = ymd.split('-');
          const month = Number(mStr);
          const day = Number(dStr);
          const clampedDay = Math.min(day, getDaysInMonth(dto.toYear, month));
          nextDueDate = parseLocalDateToUtc(
            formatYearMonthDay(dto.toYear, month, clampedDay),
            '12:00:00.000',
          );
        }

        const newPlan = await tx.cobrosPlan.create({
          data: {
            businessId,
            unitId: plan.unitId ?? null,
            name: replacedName,
            academicYear: dto.toYear,
            category: plan.category,
            amount: nextAmountDec,
            frequency: plan.frequency,
            dueDay: plan.dueDay,
            activeMonths: plan.activeMonths,
            dueDate: nextDueDate,
            groupIds: plan.groupIds,
            isActive: true,
          },
        });

        existingTargetNames.add(normKey);
        created.push(formatCobrosPlan(newPlan, groupLookup));
      }
    });

    return { created, skipped };
  }
}
