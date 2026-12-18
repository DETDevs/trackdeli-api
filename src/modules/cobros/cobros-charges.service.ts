import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import { AuditService } from '../pos/audit/audit.service';
import {
  CobrosUnitsService,
  EffectiveCobrosSettings,
} from './cobros-units.service';
import {
  addDaysToDateStr,
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
  formatYearMonthDay,
  getDaysInMonth,
  parseLocalDateToUtc,
} from '../../common/utils/date.util';
import {
  COBROS_MONTH_NAMES_ES,
  CobrosAccountStatus,
} from '../../common/utils/cobros.util';
import {
  computeChargeAmounts,
  computeTuitionDiscounts,
  fromCents,
  resolveLateFeeApplies,
  resolveStudentFreezeDate,
  summarizeStudentAccountStatus,
  toCents,
  toManaguaYmd,
} from './cobros-late-fee.util';
import {
  CreateExtraChargeDto,
  ListCobrosChargesQueryDto,
  VoidChargeDto,
  WaiveLateFeeDto,
} from './dto/cobros-charges.dto';

function toMoneyDecimal(val: number): Prisma.Decimal {
  const cents = Math.round(Number(val) * 100);
  return new Prisma.Decimal((cents / 100).toFixed(2));
}

function validateYmdCalendarDate(raw: string, fieldLabel: string): string {
  const trimmed = String(raw || '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) {
    throw new BadRequestException(`${fieldLabel} debe tener formato YYYY-MM-DD.`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12) {
    throw new BadRequestException(`${fieldLabel} no es una fecha válida.`);
  }
  const maxDay = getDaysInMonth(year, month);
  if (day < 1 || day > maxDay) {
    throw new BadRequestException(
      `${fieldLabel} no corresponde a un día real del calendario.`,
    );
  }
  return trimmed;
}

function parsePeriod(period: string): { year: number; month: number; periodKey: string } {
  const clean = String(period || '').trim();
  const match = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(clean);
  if (!match) {
    throw new BadRequestException(
      'El período debe tener formato YYYY-MM (por ejemplo, 2026-03).',
    );
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (year < 2000 || year > 2100) {
    throw new BadRequestException('El año del período debe estar entre 2000 y 2100.');
  }
  return { year, month, periodKey: clean };
}

function buildMonthlyConcept(plan: { name: string; category: string }, year: number, month: number): string {
  const monthName = COBROS_MONTH_NAMES_ES[month] || String(month);
  if (plan.category === 'TUITION') {
    return `Mensualidad ${monthName} ${year}`;
  }
  return `${plan.name} (${monthName} ${year})`.slice(0, 200);
}

function buildEnrollmentConcept(plan: { name: string }, academicYear: number): string {
  if (/matr[íi]cula/i.test(plan.name)) {
    return `Matrícula ${academicYear}`;
  }
  return `Matrícula ${academicYear} — ${plan.name}`.slice(0, 200);
}

function formatChargeRow(
  ch: any,
  asOfYmd: string,
  freezeDate?: Date | string | null,
) {
  const calc = computeChargeAmounts(ch, asOfYmd, freezeDate);
  return {
    id: ch.id,
    businessId: ch.businessId,
    ...(ch.unitId ? { unitId: ch.unitId } : {}),
    studentId: ch.studentId,
    planId: ch.planId ?? null,
    kind: ch.kind,
    category: ch.category,
    periodKey: ch.periodKey,
    concept: ch.concept,
    principalAmount: calc.principalAmount,
    discountAmount: calc.discountAmount,
    discountNote: ch.discountNote ?? null,
    netPrincipal: calc.netPrincipal,
    dueDate: calc.dueDateYmd,
    graceEndsAt: calc.graceEndsAtYmd,
    // Regla congelada del cargo
    lateFeeRule: {
      lateFeeEnabled: Boolean(ch.lateFeeEnabled),
      lateFeeApplies: Boolean(ch.lateFeeApplies),
      graceDays: Number(ch.graceDays ?? 0),
      lateFeeType: ch.lateFeeType,
      lateFeeValue: fromCents(toCents(ch.lateFeeValue)),
      lateFeeMode: ch.lateFeeMode,
      lateFeeMaxAmount:
        ch.lateFeeMaxAmount !== null && ch.lateFeeMaxAmount !== undefined
          ? fromCents(toCents(ch.lateFeeMaxAmount))
          : null,
      lateFeeAppliesTo: ch.lateFeeAppliesTo,
    },
    paidPrincipal: calc.paidPrincipal,
    remainingPrincipal: calc.remainingPrincipal,
    generatedLateFee: calc.generatedLateFee,
    paidLateFee: calc.paidLateFee,
    waivedLateFee: calc.waivedLateFee,
    pendingLateFee: calc.pendingLateFee,
    balance: calc.balance,
    totalBalance: calc.balance,
    isOverdue: calc.isOverdue,
    isInGrace: calc.isInGrace,
    principalPaidAt: ch.principalPaidAt ?? null,
    status: ch.status,
    notes: ch.notes ?? null,
    voidReason: ch.voidReason ?? null,
    voidedById: ch.voidedById ?? null,
    createdById: ch.createdById ?? null,
    ...(ch.student
      ? {
          student: {
            id: ch.student.id,
            code: ch.student.code,
            fullName: ch.student.fullName,
            status: ch.student.status,
            groupId: ch.student.groupId,
            groupName: ch.student.group?.name ?? null,
            section: ch.student.section ?? null,
          },
        }
      : {}),
    createdAt: ch.createdAt,
    updatedAt: ch.updatedAt,
  };
}

@Injectable()
export class CobrosChargesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly unitsService: CobrosUnitsService,
  ) {}

  private async resolveSettingsByUnit(
    businessId: string,
    unitIds: Array<string | null | undefined>,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<(unitId?: string | null) => EffectiveCobrosSettings> {
    const distinctKeys = Array.from(
      new Set<string | null>([null, ...unitIds.map((u) => u ?? null)]),
    );
    const map = new Map<string, EffectiveCobrosSettings>();
    for (const uId of distinctKeys) {
      const eff = await this.unitsService.resolveEffectiveSettings(businessId, uId, db);
      map.set(uId ?? '__DEFAULT__', eff);
    }
    return (unitId?: string | null) =>
      map.get(unitId ?? '__DEFAULT__') ?? map.get('__DEFAULT__')!;
  }

  /**
   * Calcula `siblingOrder` (1, 2, 3…) para alumnos `ACTIVE` de los `familyIds` indicados.
   */
  async computeSiblingOrderMap(
    businessId: string,
    familyIds: string[],
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<Map<string, number>> {
    const uniqueFamilyIds = Array.from(new Set(familyIds.filter(Boolean)));
    const result = new Map<string, number>();
    if (uniqueFamilyIds.length === 0) return result;

    const activeRows = await db.cobrosStudent.findMany({
      where: {
        businessId,
        familyId: { in: uniqueFamilyIds },
        status: 'ACTIVE',
      },
      select: { id: true, familyId: true },
      orderBy: [{ enrolledAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });

    const counterByFamily = new Map<string, number>();
    for (const row of activeRows) {
      const next = (counterByFamily.get(row.familyId) ?? 0) + 1;
      counterByFamily.set(row.familyId, next);
      result.set(row.id, next);
    }
    return result;
  }

  /**
   * Calcula en bloque (1 consulta, cero N+1) `accountStatus` y `overdueAmount`
   * para un conjunto de alumnos a la fecha `asOfYmd` en Managua.
   */
  async computeAccountStatusMapForStudents(
    businessId: string,
    students: Array<{
      id: string;
      status: string;
      withdrawnAt?: Date | null;
      updatedAt?: Date | null;
    }>,
    asOfYmd?: string,
  ): Promise<Map<string, { accountStatus: CobrosAccountStatus; overdueAmount: number }>> {
    const result = new Map<
      string,
      { accountStatus: CobrosAccountStatus; overdueAmount: number }
    >();
    if (students.length === 0) return result;

    const effectiveAsOf =
      asOfYmd || formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    const studentIds = students.map((s) => s.id);

    const openCharges = await this.prisma.cobrosCharge.findMany({
      where: {
        businessId,
        studentId: { in: studentIds },
        status: { in: ['PENDING', 'PARTIAL'] },
      },
      select: {
        studentId: true,
        principalAmount: true,
        discountAmount: true,
        dueDate: true,
        graceEndsAt: true,
        lateFeeEnabled: true,
        lateFeeApplies: true,
        lateFeeType: true,
        lateFeeValue: true,
        lateFeeMode: true,
        lateFeeMaxAmount: true,
        paidPrincipal: true,
        paidLateFee: true,
        waivedLateFee: true,
        principalPaidAt: true,
        status: true,
      },
    });

    const chargesByStudent = new Map<string, typeof openCharges>();
    for (const ch of openCharges) {
      const list = chargesByStudent.get(ch.studentId);
      if (list) list.push(ch);
      else chargesByStudent.set(ch.studentId, [ch]);
    }

    for (const st of students) {
      const stCharges = chargesByStudent.get(st.id) || [];
      const freezeDate = resolveStudentFreezeDate(st);
      result.set(
        st.id,
        summarizeStudentAccountStatus(stCharges, effectiveAsOf, freezeDate),
      );
    }

    return result;
  }

  /**
   * Inserta un cargo derivado de plan de forma idempotente usando el índice único parcial:
   * `ON CONFLICT ("studentId", "planId", "periodKey") WHERE "planId" IS NOT NULL AND "status" <> 'VOIDED' DO NOTHING`.
   * Retorna `true` si se creó, `false` si ya existía.
   */
  private async insertPlanChargeIdempotent(
    db: Prisma.TransactionClient | PrismaService,
    params: {
      businessId: string;
      unitId?: string | null;
      studentId: string;
      planId: string;
      category: string;
      periodKey: string;
      concept: string;
      principalAmount: number;
      discountAmount: number;
      discountNote: string | null;
      dueDateYmd: string;
      graceDays: number;
      settings: {
        lateFeeEnabled: boolean;
        graceDays: number;
        lateFeeType: string;
        lateFeeValue: any;
        lateFeeMode: string;
        lateFeeMaxAmount: any;
        lateFeeAppliesTo: string;
      };
      notes: string | null;
      createdById: string | null;
    },
  ): Promise<boolean> {
    const id = randomUUID();
    const dueDateUtc = parseLocalDateToUtc(params.dueDateYmd, '12:00:00.000');
    const graceEndsAtYmd = addDaysToDateStr(params.dueDateYmd, params.graceDays);
    const graceEndsAtUtc = parseLocalDateToUtc(graceEndsAtYmd, '12:00:00.000');

    const lateFeeApplies = resolveLateFeeApplies(params.settings, params.category);
    const netPrincipalCents = Math.max(
      0,
      toCents(params.principalAmount) - toCents(params.discountAmount),
    );
    const initialStatus = netPrincipalCents === 0 ? 'PAID' : 'PENDING';
    const principalPaidAt = netPrincipalCents === 0 ? new Date() : null;

    const principalStr = fromCents(toCents(params.principalAmount)).toFixed(2);
    const discountStr = fromCents(toCents(params.discountAmount)).toFixed(2);
    const lateFeeValStr = fromCents(toCents(params.settings.lateFeeValue)).toFixed(2);
    const lateFeeMaxStr =
      params.settings.lateFeeMaxAmount !== null &&
      params.settings.lateFeeMaxAmount !== undefined
        ? fromCents(toCents(params.settings.lateFeeMaxAmount)).toFixed(2)
        : null;

    const rows = await db.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      INSERT INTO "cobros_charges" (
        "id", "businessId", "unitId", "studentId", "planId", "kind", "category",
        "periodKey", "concept",
        "principalAmount", "discountAmount", "discountNote",
        "dueDate", "graceEndsAt",
        "lateFeeEnabled", "graceDays", "lateFeeType", "lateFeeValue",
        "lateFeeMode", "lateFeeMaxAmount", "lateFeeAppliesTo", "lateFeeApplies",
        "paidPrincipal", "paidLateFee", "waivedLateFee", "principalPaidAt",
        "status", "notes", "createdById", "createdAt", "updatedAt"
      )
      VALUES (
        ${id}, ${params.businessId}, ${params.unitId ?? null}, ${params.studentId}, ${params.planId}, 'PLAN', ${params.category},
        ${params.periodKey}, ${params.concept},
        CAST(${principalStr} AS DECIMAL(12, 2)),
        CAST(${discountStr} AS DECIMAL(12, 2)),
        ${params.discountNote},
        ${dueDateUtc}, ${graceEndsAtUtc},
        ${Boolean(params.settings.lateFeeEnabled)},
        ${Number(params.graceDays)},
        ${params.settings.lateFeeType},
        CAST(${lateFeeValStr} AS DECIMAL(12, 2)),
        ${params.settings.lateFeeMode},
        CAST(${lateFeeMaxStr} AS DECIMAL(12, 2)),
        ${params.settings.lateFeeAppliesTo},
        ${lateFeeApplies},
        0, 0, 0, ${principalPaidAt},
        ${initialStatus}, ${params.notes}, ${params.createdById}, NOW(), NOW()
      )
      ON CONFLICT ("studentId", "planId", "periodKey")
      WHERE "planId" IS NOT NULL AND "status" <> 'VOIDED'
      DO NOTHING
      RETURNING "id"
    `);

    return rows.length > 0;
  }

  /**
   * 362a (Definición 4) / 365a: Genera automáticamente los cargos iniciales del año/mes actual
   * en Managua (matrícula + mensualidad del mes en curso) para un lote de alumnos ACTIVE,
   * ajustando `dueDate = hoy` con nota si la fecha calculada ya pasó.
   * Reutilizado tanto por el alta individual (`POST /cobros/students`) como por la importación masiva.
   */
  async generateInitialChargesForStudentsBatch(
    tx: Prisma.TransactionClient,
    businessId: string,
    students: Array<{
      id: string;
      unitId?: string | null;
      groupId: string;
      familyId: string;
      status: string;
      scholarshipType: string | null;
      scholarshipValue: any;
      scholarshipNote: string | null;
    }>,
    actorId: string | null,
    referenceDate: Date = new Date(),
  ): Promise<{ created: number }> {
    const activeStudents = students.filter((s) => s.status === 'ACTIVE');
    if (activeStudents.length === 0) {
      return { created: 0 };
    }

    const todayYmd = formatDateInTimezone(referenceDate, DEFAULT_BUSINESS_TIMEZONE);
    const currentYear = Number(todayYmd.slice(0, 4));
    const currentMonth = Number(todayYmd.slice(5, 7));

    const [getSettingsForUnit, plans, siblingOrderMap] = await Promise.all([
      this.resolveSettingsByUnit(
        businessId,
        activeStudents.map((s) => s.unitId),
        tx,
      ),
      tx.cobrosPlan.findMany({
        where: {
          businessId,
          academicYear: currentYear,
          isActive: true,
        },
        orderBy: [{ category: 'asc' }, { name: 'asc' }],
      }),
      this.computeSiblingOrderMap(
        businessId,
        activeStudents.map((s) => s.familyId),
        tx,
      ),
    ]);

    if (plans.length === 0) {
      return { created: 0 };
    }

    const enrollmentPlans = plans.filter((p) => p.category === 'ENROLLMENT');
    const monthlyPlans = plans.filter(
      (p) => p.frequency === 'MONTHLY' && p.activeMonths.includes(currentMonth),
    );
    const monthlyPeriodKey = `${currentYear}-${String(currentMonth).padStart(2, '0')}`;
    const maxDay = getDaysInMonth(currentYear, currentMonth);

    let created = 0;

    for (const student of activeStudents) {
      const studentUnitId = student.unitId ?? null;
      const settings = getSettingsForUnit(studentUnitId);
      const siblingOrder = siblingOrderMap.get(student.id) ?? null;

      // 1. Planes ENROLLMENT del año actual de la misma unidad
      for (const plan of enrollmentPlans) {
        if ((plan.unitId ?? null) !== studentUnitId) {
          continue;
        }
        if (plan.groupIds.length > 0 && !plan.groupIds.includes(student.groupId)) {
          continue;
        }
        const periodKey = `${currentYear}-MAT`;
        let dueDateYmd = plan.dueDate ? toManaguaYmd(plan.dueDate) : todayYmd;
        let notes: string | null = null;

        if (dueDateYmd < todayYmd) {
          dueDateYmd = todayYmd;
          notes = 'Vencimiento ajustado al día de matrícula por inscripción tardía.';
        }

        const inserted = await this.insertPlanChargeIdempotent(tx, {
          businessId,
          unitId: studentUnitId,
          studentId: student.id,
          planId: plan.id,
          category: plan.category,
          periodKey,
          concept: buildEnrollmentConcept(plan, currentYear),
          principalAmount: Number(plan.amount),
          discountAmount: 0,
          discountNote: null,
          dueDateYmd,
          graceDays: Number(settings.graceDays),
          settings,
          notes,
          createdById: actorId,
        });
        if (inserted) created++;
      }

      // 2. Planes MONTHLY del año actual que incluyan el mes en curso de la misma unidad
      for (const plan of monthlyPlans) {
        if ((plan.unitId ?? null) !== studentUnitId) {
          continue;
        }
        if (plan.groupIds.length > 0 && !plan.groupIds.includes(student.groupId)) {
          continue;
        }
        const day = Math.min(Math.max(1, Number(plan.dueDay ?? 1)), maxDay);
        let dueDateYmd = formatYearMonthDay(currentYear, currentMonth, day);
        let notes: string | null = null;

        if (dueDateYmd < todayYmd) {
          dueDateYmd = todayYmd;
          notes = 'Vencimiento ajustado al día de matrícula por inscripción tardía.';
        }

        const { discountAmount, discountNote } = computeTuitionDiscounts({
          category: plan.category,
          principalAmount: Number(plan.amount),
          settings,
          student,
          siblingOrder,
        });

        const inserted = await this.insertPlanChargeIdempotent(tx, {
          businessId,
          unitId: studentUnitId,
          studentId: student.id,
          planId: plan.id,
          category: plan.category,
          periodKey: monthlyPeriodKey,
          concept: buildMonthlyConcept(plan, currentYear, currentMonth),
          principalAmount: Number(plan.amount),
          discountAmount,
          discountNote,
          dueDateYmd,
          graceDays: Number(settings.graceDays),
          settings,
          notes,
          createdById: actorId,
        });
        if (inserted) created++;
      }
    }

    return { created };
  }

  /**
   * 362a (Definición 4): Al crear un alumno ACTIVE, delega al generador compartido.
   */
  async generateInitialChargesForNewStudent(
    tx: Prisma.TransactionClient,
    businessId: string,
    student: {
      id: string;
      unitId?: string | null;
      groupId: string;
      familyId: string;
      status: string;
      scholarshipType: string | null;
      scholarshipValue: any;
      scholarshipNote: string | null;
    },
    actorId: string | null,
    referenceDate: Date = new Date(),
  ): Promise<{ created: number }> {
    return this.generateInitialChargesForStudentsBatch(
      tx,
      businessId,
      [student],
      actorId,
      referenceDate,
    );
  }

  /**
   * Genera cargos MONTHLY del período `YYYY-MM` para todos los alumnos ACTIVE del negocio (o de la unidad).
   * Idempotente gracias al índice único parcial (`ON CONFLICT ... DO NOTHING`).
   * Resuelve políticas efectivas por unidad (`resolveEffectiveSettings`).
   */
  async generateMonthlyCharges(
    businessId: string,
    period: string,
    actorId: string | null,
    unitId?: string | null,
  ) {
    const { year, month, periodKey } = parsePeriod(period);
    if (unitId) {
      await this.unitsService.validateUnitBelongsToBusiness(businessId, unitId);
    }

    const [plans, activeStudents] = await Promise.all([
      this.prisma.cobrosPlan.findMany({
        where: {
          businessId,
          academicYear: year,
          frequency: 'MONTHLY',
          isActive: true,
          activeMonths: { has: month },
          ...(unitId ? { unitId } : {}),
        },
        orderBy: [{ category: 'asc' }, { name: 'asc' }],
      }),
      this.prisma.cobrosStudent.findMany({
        where: {
          businessId,
          status: 'ACTIVE',
          ...(unitId ? { unitId } : {}),
        },
        select: {
          id: true,
          unitId: true,
          groupId: true,
          familyId: true,
          scholarshipType: true,
          scholarshipValue: true,
          scholarshipNote: true,
        },
      }),
    ]);

    if (plans.length === 0 || activeStudents.length === 0) {
      return {
        period: periodKey,
        academicYear: year,
        month,
        created: 0,
        skipped: 0,
      };
    }

    const [getSettingsForUnit, siblingOrderMap] = await Promise.all([
      this.resolveSettingsByUnit(
        businessId,
        [...plans.map((p) => p.unitId), ...activeStudents.map((s) => s.unitId)],
      ),
      this.computeSiblingOrderMap(
        businessId,
        activeStudents.map((s) => s.familyId),
      ),
    ]);

    const maxDay = getDaysInMonth(year, month);
    let created = 0;
    let skipped = 0;

    for (const plan of plans) {
      const planUnitId = plan.unitId ?? null;
      const settings = getSettingsForUnit(planUnitId);
      const dueDay = Math.min(Math.max(1, Number(plan.dueDay ?? 1)), maxDay);
      const dueDateYmd = formatYearMonthDay(year, month, dueDay);
      const concept = buildMonthlyConcept(plan, year, month);
      const unitStudents = activeStudents.filter(
        (st) => (st.unitId ?? null) === planUnitId,
      );
      const targetStudents =
        plan.groupIds.length === 0
          ? unitStudents
          : unitStudents.filter((st) => plan.groupIds.includes(st.groupId));

      for (const student of targetStudents) {
        const siblingOrder = siblingOrderMap.get(student.id) ?? null;
        const { discountAmount, discountNote } = computeTuitionDiscounts({
          category: plan.category,
          principalAmount: Number(plan.amount),
          settings,
          student,
          siblingOrder,
        });

        const inserted = await this.insertPlanChargeIdempotent(this.prisma, {
          businessId,
          unitId: planUnitId,
          studentId: student.id,
          planId: plan.id,
          category: plan.category,
          periodKey,
          concept,
          principalAmount: Number(plan.amount),
          discountAmount,
          discountNote,
          dueDateYmd,
          graceDays: Number(settings.graceDays),
          settings,
          notes: null,
          createdById: actorId,
        });

        if (inserted) created++;
        else skipped++;
      }
    }

    return {
      period: periodKey,
      academicYear: year,
      month,
      created,
      skipped,
    };
  }

  /**
   * Genera cargos ENROLLMENT del año lectivo `academicYear` para todos los alumnos ACTIVE.
   */
  async generateEnrollmentCharges(
    businessId: string,
    academicYear: number,
    actorId: string | null,
    unitId?: string | null,
  ) {
    if (!Number.isInteger(academicYear) || academicYear < 2000 || academicYear > 2100) {
      throw new BadRequestException('El año lectivo debe estar entre 2000 y 2100.');
    }
    if (unitId) {
      await this.unitsService.validateUnitBelongsToBusiness(businessId, unitId);
    }

    const periodKey = `${academicYear}-MAT`;

    const [plans, activeStudents] = await Promise.all([
      this.prisma.cobrosPlan.findMany({
        where: {
          businessId,
          academicYear,
          category: 'ENROLLMENT',
          isActive: true,
          ...(unitId ? { unitId } : {}),
        },
        orderBy: [{ name: 'asc' }],
      }),
      this.prisma.cobrosStudent.findMany({
        where: {
          businessId,
          status: 'ACTIVE',
          ...(unitId ? { unitId } : {}),
        },
        select: {
          id: true,
          unitId: true,
          groupId: true,
        },
      }),
    ]);

    if (plans.length === 0 || activeStudents.length === 0) {
      return {
        academicYear,
        periodKey,
        created: 0,
        skipped: 0,
      };
    }

    const getSettingsForUnit = await this.resolveSettingsByUnit(
      businessId,
      [...plans.map((p) => p.unitId), ...activeStudents.map((s) => s.unitId)],
    );

    let created = 0;
    let skipped = 0;

    for (const plan of plans) {
      const planUnitId = plan.unitId ?? null;
      const settings = getSettingsForUnit(planUnitId);
      const dueDateYmd = plan.dueDate
        ? toManaguaYmd(plan.dueDate)
        : formatYearMonthDay(academicYear, 1, 31);
      const concept = buildEnrollmentConcept(plan, academicYear);
      const unitStudents = activeStudents.filter(
        (st) => (st.unitId ?? null) === planUnitId,
      );
      const targetStudents =
        plan.groupIds.length === 0
          ? unitStudents
          : unitStudents.filter((st) => plan.groupIds.includes(st.groupId));

      for (const student of targetStudents) {
        const inserted = await this.insertPlanChargeIdempotent(this.prisma, {
          businessId,
          unitId: planUnitId,
          studentId: student.id,
          planId: plan.id,
          category: 'ENROLLMENT',
          periodKey,
          concept,
          principalAmount: Number(plan.amount),
          discountAmount: 0,
          discountNote: null,
          dueDateYmd,
          graceDays: Number(settings.graceDays),
          settings,
          notes: null,
          createdById: actorId,
        });

        if (inserted) created++;
        else skipped++;
      }
    }

    return {
      academicYear,
      periodKey,
      created,
      skipped,
    };
  }

  /**
   * Crea cargos EXTRA para alumnos específicos (`studentIds`) o todos los alumnos ACTIVE de `groupIds`.
   */
  async createExtraCharges(
    businessId: string,
    dto: CreateExtraChargeDto,
    actor: JwtPayload,
  ) {
    const concept = dto.concept.trim();
    if (!concept) {
      throw new BadRequestException('El concepto del cargo es obligatorio.');
    }

    const dueDateYmd = validateYmdCalendarDate(
      dto.dueDate,
      'La fecha de vencimiento',
    );

    const uniqueStudentIds = Array.from(
      new Set((dto.studentIds || []).filter(Boolean)),
    );
    const uniqueGroupIds = Array.from(
      new Set((dto.groupIds || []).filter(Boolean)),
    );

    if (uniqueStudentIds.length === 0 && uniqueGroupIds.length === 0) {
      throw new BadRequestException(
        'Debés indicar al menos un alumno (studentIds) o un grado (groupIds).',
      );
    }

    // Validar aislamiento de groupIds
    if (uniqueGroupIds.length > 0) {
      const foundGroups = await this.prisma.cobrosGroup.findMany({
        where: { businessId, id: { in: uniqueGroupIds } },
        select: { id: true },
      });
      if (foundGroups.length !== uniqueGroupIds.length) {
        throw new NotFoundException(
          'Uno o más grados indicados no existen en este negocio.',
        );
      }
    }

    // Validar aislamiento y estado de studentIds explícitos
    const targetStudentUnitMap = new Map<string, string | null>();
    if (uniqueStudentIds.length > 0) {
      const foundStudents = await this.prisma.cobrosStudent.findMany({
        where: { businessId, id: { in: uniqueStudentIds } },
        select: { id: true, status: true, fullName: true, unitId: true },
      });
      if (foundStudents.length !== uniqueStudentIds.length) {
        throw new NotFoundException(
          'Uno o más alumnos indicados no existen en este negocio.',
        );
      }
      const inactive = foundStudents.find((s) => s.status !== 'ACTIVE');
      if (inactive) {
        throw new BadRequestException(
          `El alumno "${inactive.fullName}" no está activo y no puede recibir cargos nuevos.`,
        );
      }
      for (const s of foundStudents) targetStudentUnitMap.set(s.id, s.unitId ?? null);
    }

    // Agregar alumnos ACTIVE de los grados seleccionados
    if (uniqueGroupIds.length > 0) {
      const groupStudents = await this.prisma.cobrosStudent.findMany({
        where: {
          businessId,
          groupId: { in: uniqueGroupIds },
          status: 'ACTIVE',
        },
        select: { id: true, unitId: true },
      });
      for (const s of groupStudents) targetStudentUnitMap.set(s.id, s.unitId ?? null);
    }

    const targetEntries = Array.from(targetStudentUnitMap.entries());
    if (targetEntries.length === 0) {
      throw new BadRequestException(
        'No se encontraron alumnos activos para asignar el cargo extra.',
      );
    }

    const getSettingsForUnit = await this.resolveSettingsByUnit(
      businessId,
      targetEntries.map(([, uId]) => uId),
    );

    const dueDateUtc = parseLocalDateToUtc(dueDateYmd, '12:00:00.000');
    const amountDec = toMoneyDecimal(Number(dto.amount));
    const todayYmd = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);

    const createdRows = await this.prisma.$transaction(async (tx) => {
      const rows: any[] = [];
      for (const [studentId, studentUnitId] of targetEntries) {
        const settings = getSettingsForUnit(studentUnitId);
        const graceEndsAtYmd = addDaysToDateStr(dueDateYmd, Number(settings.graceDays));
        const graceEndsAtUtc = parseLocalDateToUtc(graceEndsAtYmd, '12:00:00.000');
        const lateFeeApplies = Boolean(settings.lateFeeEnabled && dto.appliesLateFee);

        const created = await tx.cobrosCharge.create({
          data: {
            businessId,
            unitId: studentUnitId,
            studentId,
            planId: null,
            kind: 'EXTRA',
            category: 'OTHER',
            periodKey: `EXTRA-${randomUUID()}`,
            concept,
            principalAmount: amountDec,
            discountAmount: new Prisma.Decimal('0.00'),
            discountNote: null,
            dueDate: dueDateUtc,
            graceEndsAt: graceEndsAtUtc,
            lateFeeEnabled: Boolean(settings.lateFeeEnabled),
            graceDays: Number(settings.graceDays),
            lateFeeType: settings.lateFeeType,
            lateFeeValue: new Prisma.Decimal(fromCents(toCents(settings.lateFeeValue)).toFixed(2)),
            lateFeeMode: settings.lateFeeMode,
            lateFeeMaxAmount:
              settings.lateFeeMaxAmount !== null && settings.lateFeeMaxAmount !== undefined
                ? new Prisma.Decimal(fromCents(toCents(settings.lateFeeMaxAmount)).toFixed(2))
                : null,
            lateFeeAppliesTo: settings.lateFeeAppliesTo,
            lateFeeApplies,
            status: 'PENDING',
            createdById: actor.sub ?? null,
          },
          include: {
            student: {
              select: {
                id: true,
                code: true,
                fullName: true,
                status: true,
                groupId: true,
                section: true,
                withdrawnAt: true,
                updatedAt: true,
                group: { select: { id: true, name: true } },
              },
            },
          },
        });
        rows.push(created);
      }

      if (actor?.sub) {
        await this.auditService.record(
          {
            businessId,
            userId: actor.sub,
            userRole: actor.role || UserRole.ENCARGADO,
            action: 'COBROS_EXTRA_CHARGES_CREATED',
            entityType: 'CobrosCharge',
            entityId: rows[0]?.id,
            after: {
              concept,
              amount: Number(dto.amount),
              dueDate: dueDateYmd,
              appliesLateFee: dto.appliesLateFee,
              chargesCount: rows.length,
            },
            reason: `Cargo extra "${concept}" creado para ${rows.length} alumno(s)`,
          },
          tx,
        );
      }

      return rows;
    });

    return {
      created: createdRows.length,
      data: createdRows.map((ch) =>
        formatChargeRow(ch, todayYmd, resolveStudentFreezeDate(ch.student)),
      ),
    };
  }

  /**
   * Lista paginada de cargos con mora pendiente calculada a `asOf` (default hoy Managua).
   */
  async findAll(businessId: string, query: ListCobrosChargesQueryDto) {
    const page = Math.max(1, Number(query.page ?? 1));
    const limit = Math.min(100, Math.max(1, Number(query.limit ?? 25)));
    const skip = (page - 1) * limit;

    const asOfYmd = query.asOf
      ? validateYmdCalendarDate(query.asOf, 'La fecha asOf')
      : formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);

    if (query.unitId) {
      await this.unitsService.validateUnitBelongsToBusiness(businessId, query.unitId);
    }

    if (query.studentId) {
      const studentExists = await this.prisma.cobrosStudent.findFirst({
        where: { id: query.studentId, businessId },
        select: { id: true },
      });
      if (!studentExists) {
        throw new NotFoundException('El alumno indicado no existe en este negocio.');
      }
    }

    if (query.groupId) {
      const groupExists = await this.prisma.cobrosGroup.findFirst({
        where: { id: query.groupId, businessId },
        select: { id: true },
      });
      if (!groupExists) {
        throw new NotFoundException('El grado indicado no existe en este negocio.');
      }
    }

    const where: Prisma.CobrosChargeWhereInput = { businessId };

    if (query.unitId) where.unitId = query.unitId;
    if (query.studentId) where.studentId = query.studentId;
    if (query.period && query.period.trim()) where.periodKey = query.period.trim();
    if (query.category) where.category = query.category;
    if (query.status) where.status = query.status;

    const studentFilter: Prisma.CobrosStudentWhereInput = {};
    if (query.groupId) studentFilter.groupId = query.groupId;
    if (query.section && query.section.trim()) {
      studentFilter.section = {
        equals: query.section.trim(),
        mode: 'insensitive',
      };
    }
    if (Object.keys(studentFilter).length > 0) {
      where.student = studentFilter;
    }

    const startOfAsOfUtc = parseLocalDateToUtc(asOfYmd, '00:00:00.000');
    if (query.overdue === 'true') {
      where.status = query.status
        ? query.status
        : { in: ['PENDING', 'PARTIAL'] };
      where.graceEndsAt = { lt: startOfAsOfUtc };
    } else if (query.overdue === 'false') {
      where.OR = [
        { status: { in: ['PAID', 'VOIDED'] } },
        { graceEndsAt: { gte: startOfAsOfUtc } },
      ];
    }

    const [total, rows] = await Promise.all([
      this.prisma.cobrosCharge.count({ where }),
      this.prisma.cobrosCharge.findMany({
        where,
        include: {
          student: {
            select: {
              id: true,
              code: true,
              fullName: true,
              status: true,
              groupId: true,
              section: true,
              withdrawnAt: true,
              updatedAt: true,
              group: { select: { id: true, name: true } },
            },
          },
        },
        orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }],
        skip,
        take: limit,
      }),
    ]);

    return {
      data: rows.map((ch) =>
        formatChargeRow(ch, asOfYmd, resolveStudentFreezeDate(ch.student)),
      ),
      asOf: asOfYmd,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Exonera parcial o totalmente la mora pendiente de un cargo.
   * Solo ENCARGADO o SUPERADMIN, solo si `cobros_settings.allowLateFeeWaiver` está activo.
   */
  async waiveLateFee(
    businessId: string,
    chargeId: string,
    dto: WaiveLateFeeDto,
    actor: JwtPayload,
  ) {
    const reason = dto.reason.trim();
    if (!reason) {
      throw new BadRequestException('El motivo de exoneración es obligatorio.');
    }

    const existing = await this.prisma.cobrosCharge.findFirst({
      where: { id: chargeId, businessId },
      include: {
        student: {
          select: {
            id: true,
            code: true,
            fullName: true,
            status: true,
            groupId: true,
            section: true,
            withdrawnAt: true,
            updatedAt: true,
            group: { select: { id: true, name: true } },
          },
        },
      },
    });
    if (!existing) {
      throw new NotFoundException('El cargo indicado no existe en este negocio.');
    }

    const settings = await this.unitsService.resolveEffectiveSettings(
      businessId,
      existing.unitId,
    );
    if (!settings.allowLateFeeWaiver) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'COBROS_LATE_FEE_WAIVER_DISABLED',
        message:
          'La exoneración de mora está desactivada en las Políticas de NEXOL Cobros.',
      });
    }
    if (existing.status === 'VOIDED') {
      throw new BadRequestException('No podés exonerar mora en un cargo anulado.');
    }

    const todayYmd = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    const freezeDate = resolveStudentFreezeDate(existing.student);
    const beforeCalc = computeChargeAmounts(existing, todayYmd, freezeDate);

    const pendingLateFeeCents = toCents(beforeCalc.pendingLateFee);
    if (pendingLateFeeCents <= 0) {
      throw new BadRequestException(
        'Este cargo no tiene mora pendiente por exonerar.',
      );
    }

    const waiveCents =
      dto.amount !== undefined ? toCents(dto.amount) : pendingLateFeeCents;

    if (waiveCents <= 0) {
      throw new BadRequestException('El monto a exonerar debe ser mayor a 0.');
    }
    if (waiveCents > pendingLateFeeCents) {
      throw new BadRequestException(
        `El monto a exonerar (C$${fromCents(waiveCents).toFixed(2)}) supera la mora pendiente (C$${fromCents(pendingLateFeeCents).toFixed(2)}).`,
      );
    }

    const nextWaivedCents = toCents(existing.waivedLateFee) + waiveCents;
    const remainingPendingLateFeeCents = pendingLateFeeCents - waiveCents;
    const nextStatus =
      toCents(beforeCalc.remainingPrincipal) === 0 &&
      remainingPendingLateFeeCents === 0
        ? 'PAID'
        : existing.status;

    const updated = await this.prisma.$transaction(async (tx) => {
      const ch = await tx.cobrosCharge.update({
        where: { id: existing.id },
        data: {
          waivedLateFee: new Prisma.Decimal(fromCents(nextWaivedCents).toFixed(2)),
          status: nextStatus,
        },
        include: {
          student: {
            select: {
              id: true,
              code: true,
              fullName: true,
              status: true,
              groupId: true,
              section: true,
              withdrawnAt: true,
              updatedAt: true,
              group: { select: { id: true, name: true } },
            },
          },
        },
      });

      if (actor?.sub) {
        await this.auditService.record(
          {
            businessId,
            userId: actor.sub,
            userRole: actor.role || UserRole.ENCARGADO,
            action: 'COBROS_CHARGE_LATE_FEE_WAIVED',
            entityType: 'CobrosCharge',
            entityId: ch.id,
            before: {
              waivedLateFee: beforeCalc.waivedLateFee,
              pendingLateFee: beforeCalc.pendingLateFee,
              status: existing.status,
            },
            after: {
              waivedAmountNow: fromCents(waiveCents),
              waivedLateFee: fromCents(nextWaivedCents),
              pendingLateFee: fromCents(remainingPendingLateFeeCents),
              status: ch.status,
            },
            reason,
          },
          tx,
        );
      }

      return ch;
    });

    return formatChargeRow(updated, todayYmd, freezeDate);
  }

  /**
   * Anula un cargo sin pagos registrados. Solo ENCARGADO o SUPERADMIN.
   */
  async voidCharge(
    businessId: string,
    chargeId: string,
    dto: VoidChargeDto,
    actor: JwtPayload,
  ) {
    const reason = dto.reason.trim();
    if (!reason) {
      throw new BadRequestException('El motivo de anulación es obligatorio.');
    }

    const existing = await this.prisma.cobrosCharge.findFirst({
      where: { id: chargeId, businessId },
      include: {
        student: {
          select: {
            id: true,
            code: true,
            fullName: true,
            status: true,
            groupId: true,
            section: true,
            withdrawnAt: true,
            updatedAt: true,
            group: { select: { id: true, name: true } },
          },
        },
      },
    });
    if (!existing) {
      throw new NotFoundException('El cargo indicado no existe en este negocio.');
    }
    if (existing.status === 'VOIDED') {
      throw new BadRequestException('Este cargo ya se encuentra anulado.');
    }

    if (toCents(existing.paidPrincipal) > 0 || toCents(existing.paidLateFee) > 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'COBROS_CHARGE_HAS_PAYMENTS',
        message: 'No podés anular un cargo que ya tiene pagos registrados.',
      });
    }

    const todayYmd = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);

    const updated = await this.prisma.$transaction(async (tx) => {
      const ch = await tx.cobrosCharge.update({
        where: { id: existing.id },
        data: {
          status: 'VOIDED',
          voidReason: reason,
          voidedById: actor.sub ?? null,
        },
        include: {
          student: {
            select: {
              id: true,
              code: true,
              fullName: true,
              status: true,
              groupId: true,
              section: true,
              withdrawnAt: true,
              updatedAt: true,
              group: { select: { id: true, name: true } },
            },
          },
        },
      });

      if (actor?.sub) {
        await this.auditService.record(
          {
            businessId,
            userId: actor.sub,
            userRole: actor.role || UserRole.ENCARGADO,
            action: 'COBROS_CHARGE_VOIDED',
            entityType: 'CobrosCharge',
            entityId: ch.id,
            before: {
              status: existing.status,
              concept: existing.concept,
              periodKey: existing.periodKey,
              principalAmount: fromCents(toCents(existing.principalAmount)),
            },
            after: {
              status: 'VOIDED',
              voidReason: reason,
            },
            reason,
          },
          tx,
        );
      }

      return ch;
    });

    return formatChargeRow(
      updated,
      todayYmd,
      resolveStudentFreezeDate(updated.student),
    );
  }

  /**
   * Estado de cuenta completo del alumno a la fecha `asOf` (YYYY-MM-DD en Managua).
   * Incluye `payments: []` listo para 363a.
   */
  async getStudentStatement(
    businessId: string,
    studentId: string,
    asOf?: string,
  ) {
    const asOfYmd = asOf
      ? validateYmdCalendarDate(asOf, 'La fecha asOf')
      : formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);

    const student = await this.prisma.cobrosStudent.findFirst({
      where: { id: studentId, businessId },
      include: {
        group: { select: { id: true, name: true, level: true, isActive: true } },
        family: {
          select: {
            id: true,
            tutorName: true,
            tutorPhone: true,
            tutorIdNumber: true,
          },
        },
      },
    });
    if (!student) {
      throw new NotFoundException('El alumno indicado no existe en este negocio.');
    }

    const [charges, siblingOrderMap, studentPayments] = await Promise.all([
      this.prisma.cobrosCharge.findMany({
        where: {
          businessId,
          studentId: student.id,
          status: { not: 'VOIDED' },
        },
        orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }],
      }),
      this.computeSiblingOrderMap(businessId, [student.familyId]),
      this.prisma.cobrosPayment.findMany({
        where: {
          businessId,
          studentId: student.id,
        },
        include: {
          tenders: true,
          allocations: {
            include: {
              charge: { select: { id: true, concept: true, periodKey: true, category: true } },
            },
          },
        },
        orderBy: [{ collectedAt: 'desc' }],
      }),
    ]);

    const freezeDate = resolveStudentFreezeDate(student);
    const formattedCharges = charges.map((ch) =>
      formatChargeRow(ch, asOfYmd, freezeDate),
    );

    let totalPrincipalCents = 0;
    let totalDiscountCents = 0;
    let totalNetPrincipalCents = 0;
    let totalPaidPrincipalCents = 0;
    let pendingPrincipalCents = 0;
    let totalGeneratedLateFeeCents = 0;
    let totalPaidLateFeeCents = 0;
    let totalWaivedLateFeeCents = 0;
    let pendingLateFeeCents = 0;
    let totalBalanceCents = 0;
    let overdueBalanceCents = 0;

    for (const fc of formattedCharges) {
      totalPrincipalCents += toCents(fc.principalAmount);
      totalDiscountCents += toCents(fc.discountAmount);
      totalNetPrincipalCents += toCents(fc.netPrincipal);
      totalPaidPrincipalCents += toCents(fc.paidPrincipal);
      pendingPrincipalCents += toCents(fc.remainingPrincipal);
      totalGeneratedLateFeeCents += toCents(fc.generatedLateFee);
      totalPaidLateFeeCents += toCents(fc.paidLateFee);
      totalWaivedLateFeeCents += toCents(fc.waivedLateFee);
      pendingLateFeeCents += toCents(fc.pendingLateFee);
      totalBalanceCents += toCents(fc.balance);
      if (fc.isOverdue) {
        overdueBalanceCents += toCents(fc.balance);
      }
    }

    const accountSummary = summarizeStudentAccountStatus(
      charges,
      asOfYmd,
      freezeDate,
    );
    const creditBalance = fromCents(toCents(student.creditBalance));

    return {
      asOf: asOfYmd,
      student: {
        id: student.id,
        code: student.code,
        fullName: student.fullName,
        status: student.status,
        section: student.section ?? null,
        group: student.group,
        family: student.family,
        siblingOrder: siblingOrderMap.get(student.id) ?? null,
        scholarshipType: student.scholarshipType ?? null,
        scholarshipValue:
          student.scholarshipValue !== null && student.scholarshipValue !== undefined
            ? fromCents(toCents(student.scholarshipValue))
            : null,
        scholarshipNote: student.scholarshipNote ?? null,
        creditBalance,
        accountStatus: accountSummary.accountStatus,
        overdueAmount: accountSummary.overdueAmount,
      },
      charges: formattedCharges,
      totals: {
        totalPrincipal: fromCents(totalPrincipalCents),
        totalDiscount: fromCents(totalDiscountCents),
        totalNetPrincipal: fromCents(totalNetPrincipalCents),
        totalPaidPrincipal: fromCents(totalPaidPrincipalCents),
        pendingPrincipal: fromCents(pendingPrincipalCents),
        totalGeneratedLateFee: fromCents(totalGeneratedLateFeeCents),
        totalPaidLateFee: fromCents(totalPaidLateFeeCents),
        totalWaivedLateFee: fromCents(totalWaivedLateFeeCents),
        pendingLateFee: fromCents(pendingLateFeeCents),
        totalBalance: fromCents(totalBalanceCents),
        overdueBalance: fromCents(overdueBalanceCents),
      },
      creditBalance,
      payments: studentPayments.map((p) => ({
        id: p.id,
        receiptNumber: p.receiptNumber,
        collectedAt: p.collectedAt,
        collectedDate: formatDateInTimezone(p.collectedAt, DEFAULT_BUSINESS_TIMEZONE),
        status: p.status,
        receivedById: p.receivedById,
        receivedByName: p.receivedByName ?? null,
        exchangeRate: Number(p.exchangeRate),
        totalAppliedNio: fromCents(toCents(p.totalAppliedNio)),
        creditBalanceUsedNio: fromCents(toCents(p.creditBalanceUsedNio)),
        changeNio: fromCents(toCents(p.changeNio)),
        toCreditBalanceNio: fromCents(toCents(p.toCreditBalanceNio)),
        notes: p.notes ?? null,
        voidReason: p.voidReason ?? null,
        tenders: p.tenders.map((t) => ({
          id: t.id,
          method: t.method,
          amount: fromCents(toCents(t.amount)),
          amountNio: fromCents(toCents(t.amountNio)),
          reference: t.reference ?? null,
        })),
        allocations: p.allocations.map((a) => ({
          chargeId: a.chargeId,
          concept: a.charge?.concept ?? null,
          periodKey: a.charge?.periodKey ?? null,
          category: a.charge?.category ?? null,
          principalApplied: fromCents(toCents(a.principalApplied)),
          lateFeeApplied: fromCents(toCents(a.lateFeeApplied)),
          lateFeeQuoted: fromCents(toCents(a.lateFeeQuoted)),
        })),
      })),
    };
  }
}
