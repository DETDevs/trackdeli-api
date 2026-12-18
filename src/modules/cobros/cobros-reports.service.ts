import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import {
  addDaysToDateStr,
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
  formatYearMonthDay,
  parseLocalDateToUtc,
} from '../../common/utils/date.util';
import {
  computeChargeAmounts,
  fromCents,
  resolveStudentFreezeDate,
  toCents,
} from './cobros-late-fee.util';
import { computeRegisterLiveSummary } from './cobros-cash.service';
import { CobrosUnitsService } from './cobros-units.service';
import {
  buildUtf8BomCsv,
  calendarDaysDiff,
  resolveCobrosReportDateRange,
} from './cobros-csv.util';
import {
  CobrosArrearsReportQueryDto,
  CobrosDateRangeReportQueryDto,
} from './dto/cobros-reports.dto';

const CATEGORY_LABELS_ES: Record<string, string> = {
  ENROLLMENT: 'Matrícula',
  TUITION: 'Mensualidad',
  OTHER: 'Otros cargos',
  LATE_FEE: 'Mora',
};

const METHOD_LABELS_ES: Record<string, string> = {
  CASH_NIO: 'Efectivo C$',
  CASH_USD: 'Efectivo US$',
  TRANSFER: 'Transferencia',
};

export interface CsvExportResult {
  isCsv: true;
  filename: string;
  csvData: string;
}

@Injectable()
export class CobrosReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly unitsService: CobrosUnitsService,
  ) {}

  /**
   * Agregación SQL de cobros COMPLETED en un rango UTC (sin multiplicar changeNio por tenders).
   */
  private async aggregateCompletedCollections(
    businessId: string,
    startUtc: Date,
    endUtc: Date,
    unitId?: string,
  ) {
    const unitClause = unitId ? Prisma.sql`AND "unitId" = ${unitId}` : Prisma.empty;
    const unitClauseP = unitId ? Prisma.sql`AND p."unitId" = ${unitId}` : Prisma.empty;
    const [payAgg, tenderRows] = await Promise.all([
      this.prisma.$queryRaw<
        Array<{
          cnt: number;
          total_applied: any;
          total_change: any;
          credit_used: any;
          to_credit: any;
        }>
      >(Prisma.sql`
        SELECT
          COUNT(*)::int AS cnt,
          COALESCE(SUM("totalAppliedNio"), 0) AS total_applied,
          COALESCE(SUM("changeNio"), 0) AS total_change,
          COALESCE(SUM("creditBalanceUsedNio"), 0) AS credit_used,
          COALESCE(SUM("toCreditBalanceNio"), 0) AS to_credit
        FROM "cobros_payments"
        WHERE "businessId" = ${businessId}
          AND "status" = 'COMPLETED'
          AND "collectedAt" >= ${startUtc}
          AND "collectedAt" <= ${endUtc}
          ${unitClause}
      `),
      this.prisma.$queryRaw<
        Array<{
          method: string;
          sum_amount: any;
          sum_amount_nio: any;
          cnt: number;
        }>
      >(Prisma.sql`
        SELECT
          t."method" AS method,
          COALESCE(SUM(t."amount"), 0) AS sum_amount,
          COALESCE(SUM(t."amountNio"), 0) AS sum_amount_nio,
          COUNT(*)::int AS cnt
        FROM "cobros_payment_tenders" t
        INNER JOIN "cobros_payments" p ON p.id = t."paymentId"
        WHERE p."businessId" = ${businessId}
          AND p."status" = 'COMPLETED'
          AND p."collectedAt" >= ${startUtc}
          AND p."collectedAt" <= ${endUtc}
          ${unitClauseP}
        GROUP BY t."method"
      `),
    ]);

    const totalAppliedCents = toCents(payAgg[0]?.total_applied ?? 0);
    const totalChangeCents = toCents(payAgg[0]?.total_change ?? 0);
    const paymentsCount = Number(payAgg[0]?.cnt ?? 0);

    let cashNioGrossCents = 0;
    let cashUsdCents = 0;
    let cashUsdNioCents = 0;
    let transferNioCents = 0;

    const byMethod = tenderRows.map((r) => {
      const amtCents = toCents(r.sum_amount);
      const nioCents = toCents(r.sum_amount_nio);
      if (r.method === 'CASH_NIO') cashNioGrossCents += amtCents;
      else if (r.method === 'CASH_USD') {
        cashUsdCents += amtCents;
        cashUsdNioCents += nioCents;
      } else if (r.method === 'TRANSFER') {
        transferNioCents += nioCents;
      }
      return {
        method: r.method,
        label: METHOD_LABELS_ES[r.method] || r.method,
        currency: r.method === 'CASH_USD' ? 'USD' : 'NIO',
        amount: fromCents(amtCents),
        amountNio: fromCents(nioCents),
        count: Number(r.cnt ?? 0),
      };
    });

    return {
      totalNio: fromCents(totalAppliedCents),
      paymentsCount,
      cashNioGross: fromCents(cashNioGrossCents),
      changeNio: fromCents(totalChangeCents),
      cashNioNet: fromCents(cashNioGrossCents - totalChangeCents),
      cashUsd: fromCents(cashUsdCents),
      cashUsdNio: fromCents(cashUsdNioCents),
      transferNio: fromCents(transferNioCents),
      byMethod,
    };
  }

  /**
   * Agregación SQL de gastos ACTIVE por categoría en un rango UTC.
   */
  private async aggregateActiveExpenses(
    businessId: string,
    startUtc: Date,
    endUtc: Date,
    unitId?: string,
  ) {
    const unitClauseE = unitId ? Prisma.sql`AND e."unitId" = ${unitId}` : Prisma.empty;
    const rows = await this.prisma.$queryRaw<
      Array<{
        category_id: string;
        category_name: string;
        total_nio: any;
        cnt: number;
      }>
    >(Prisma.sql`
      SELECT
        c.id AS category_id,
        c.name AS category_name,
        COALESCE(SUM(e."amountNio"), 0) AS total_nio,
        COUNT(*)::int AS cnt
      FROM "cobros_expenses" e
      INNER JOIN "cobros_expense_categories" c ON c.id = e."categoryId"
      WHERE e."businessId" = ${businessId}
        AND e."status" = 'ACTIVE'
        AND e."date" >= ${startUtc}
        AND e."date" <= ${endUtc}
        ${unitClauseE}
      GROUP BY c.id, c.name
      ORDER BY total_nio DESC, c.name ASC
    `);

    let totalNioCents = 0;
    let totalCount = 0;
    const byCategory = rows.map((r) => {
      const nioCents = toCents(r.total_nio);
      const cnt = Number(r.cnt ?? 0);
      totalNioCents += nioCents;
      totalCount += cnt;
      return {
        categoryId: r.category_id,
        categoryName: r.category_name,
        totalNio: fromCents(nioCents),
        count: cnt,
      };
    });

    return {
      totalNio: fromCents(totalNioCents),
      count: totalCount,
      byCategory,
    };
  }

  /**
   * Fuente única de verdad para morosidad (dashboard + reports/arrears).
   * Consulta SOLO cargos abiertos vencidos (`graceEndsAt < inicio_hoy_Managua`) en 1 query
   * y aplica `computeChargeAmounts` para cuadrar al centavo con `statement`.
   */
  private async computeArrearsSnapshot(
    businessId: string,
    todayYmd: string,
    filters?: {
      unitId?: string;
      groupId?: string;
      section?: string;
      minDays?: number;
      sortBy?: 'amount' | 'days';
    },
  ) {
    const todayStartUtc = parseLocalDateToUtc(todayYmd, '00:00:00.000');

    const studentWhere: Prisma.CobrosStudentWhereInput = {};
    if (filters?.groupId) studentWhere.groupId = filters.groupId;
    if (filters?.section && filters.section.trim()) {
      studentWhere.section = {
        equals: filters.section.trim(),
        mode: 'insensitive',
      };
    }

    const overdueChargeRows = await this.prisma.cobrosCharge.findMany({
      where: {
        businessId,
        ...(filters?.unitId ? { unitId: filters.unitId } : {}),
        status: { in: ['PENDING', 'PARTIAL'] },
        graceEndsAt: { lt: todayStartUtc },
        ...(Object.keys(studentWhere).length > 0 ? { student: studentWhere } : {}),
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
            group: { select: { id: true, name: true, level: true, sortOrder: true } },
            family: { select: { id: true, tutorName: true, tutorPhone: true } },
          },
        },
      },
      orderBy: [{ dueDate: 'asc' }],
    });

    interface StudentArrearsAcc {
      studentId: string;
      code: string;
      fullName: string;
      studentStatus: string;
      groupId: string;
      groupName: string;
      groupLevel: string;
      groupSortOrder: number;
      section: string | null;
      tutorName: string;
      tutorPhone: string;
      overdueChargesCount: number;
      tuitionPeriodsSet: Set<string>;
      oldestDueDate: string;
      oldestDaysOverdue: number;
      pendingPrincipalCents: number;
      pendingLateFeeCents: number;
    }

    const byStudent = new Map<string, StudentArrearsAcc>();

    for (const ch of overdueChargeRows) {
      const freezeDate = resolveStudentFreezeDate(ch.student);
      const calc = computeChargeAmounts(ch, todayYmd, freezeDate);
      if (calc.balance <= 0 || !calc.isOverdue) continue;

      const st = ch.student;
      const daysOverdue = Math.max(0, calendarDaysDiff(calc.dueDateYmd, todayYmd));

      let acc = byStudent.get(st.id);
      if (!acc) {
        acc = {
          studentId: st.id,
          code: st.code,
          fullName: st.fullName,
          studentStatus: st.status,
          groupId: st.groupId,
          groupName: st.group?.name ?? '',
          groupLevel: st.group?.level ?? '',
          groupSortOrder: Number(st.group?.sortOrder ?? 0),
          section: st.section ?? null,
          tutorName: st.family?.tutorName ?? '',
          tutorPhone: st.family?.tutorPhone ?? '',
          overdueChargesCount: 0,
          tuitionPeriodsSet: new Set<string>(),
          oldestDueDate: calc.dueDateYmd,
          oldestDaysOverdue: daysOverdue,
          pendingPrincipalCents: 0,
          pendingLateFeeCents: 0,
        };
        byStudent.set(st.id, acc);
      }

      acc.overdueChargesCount++;
      if (ch.category === 'TUITION') {
        acc.tuitionPeriodsSet.add(ch.periodKey);
      }
      if (calc.dueDateYmd < acc.oldestDueDate) {
        acc.oldestDueDate = calc.dueDateYmd;
        acc.oldestDaysOverdue = daysOverdue;
      }
      acc.pendingPrincipalCents += toCents(calc.remainingPrincipal);
      acc.pendingLateFeeCents += toCents(calc.pendingLateFee);
    }

    const minDays = filters?.minDays ?? 0;
    const studentsList = Array.from(byStudent.values())
      .filter((s) => s.oldestDaysOverdue >= minDays)
      .map((s) => {
        const totalCents = s.pendingPrincipalCents + s.pendingLateFeeCents;
        return {
          studentId: s.studentId,
          code: s.code,
          fullName: s.fullName,
          studentStatus: s.studentStatus,
          groupId: s.groupId,
          groupName: s.groupName,
          groupLevel: s.groupLevel,
          groupSortOrder: s.groupSortOrder,
          section: s.section,
          tutorName: s.tutorName,
          tutorPhone: s.tutorPhone,
          overdueChargesCount: s.overdueChargesCount,
          monthsOverdue:
            s.tuitionPeriodsSet.size > 0
              ? s.tuitionPeriodsSet.size
              : s.overdueChargesCount,
          oldestDueDate: s.oldestDueDate,
          oldestDaysOverdue: s.oldestDaysOverdue,
          pendingPrincipal: fromCents(s.pendingPrincipalCents),
          pendingLateFee: fromCents(s.pendingLateFeeCents),
          total: fromCents(totalCents),
          _principalCents: s.pendingPrincipalCents,
          _lateFeeCents: s.pendingLateFeeCents,
          _totalCents: totalCents,
        };
      });

    if (filters?.sortBy === 'days') {
      studentsList.sort(
        (a, b) =>
          b.oldestDaysOverdue - a.oldestDaysOverdue ||
          b._totalCents - a._totalCents,
      );
    } else {
      studentsList.sort(
        (a, b) =>
          b._totalCents - a._totalCents ||
          b.oldestDaysOverdue - a.oldestDaysOverdue,
      );
    }

    let totalPrincipalCents = 0;
    let totalLateFeeCents = 0;
    const groupMap = new Map<
      string,
      {
        groupId: string;
        groupName: string;
        level: string;
        sortOrder: number;
        studentsCount: number;
        pendingPrincipalCents: number;
        pendingLateFeeCents: number;
      }
    >();

    for (const st of studentsList) {
      totalPrincipalCents += st._principalCents;
      totalLateFeeCents += st._lateFeeCents;
      let g = groupMap.get(st.groupId);
      if (!g) {
        g = {
          groupId: st.groupId,
          groupName: st.groupName,
          level: st.groupLevel,
          sortOrder: st.groupSortOrder,
          studentsCount: 0,
          pendingPrincipalCents: 0,
          pendingLateFeeCents: 0,
        };
        groupMap.set(st.groupId, g);
      }
      g.studentsCount++;
      g.pendingPrincipalCents += st._principalCents;
      g.pendingLateFeeCents += st._lateFeeCents;
    }

    const byGroup = Array.from(groupMap.values())
      .sort((a, b) => a.sortOrder - b.sortOrder || a.groupName.localeCompare(b.groupName))
      .map((g) => ({
        groupId: g.groupId,
        groupName: g.groupName,
        level: g.level,
        studentsCount: g.studentsCount,
        pendingPrincipal: fromCents(g.pendingPrincipalCents),
        pendingLateFee: fromCents(g.pendingLateFeeCents),
        total: fromCents(g.pendingPrincipalCents + g.pendingLateFeeCents),
      }));

    return {
      studentsCount: studentsList.length,
      pendingPrincipal: fromCents(totalPrincipalCents),
      pendingLateFee: fromCents(totalLateFeeCents),
      total: fromCents(totalPrincipalCents + totalLateFeeCents),
      byGroup,
      data: studentsList.map(
        ({ _principalCents, _lateFeeCents, _totalCents, groupSortOrder, ...clean }) => clean,
      ),
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 1. INICIO — GET /cobros/dashboard
  // ═══════════════════════════════════════════════════════════════════════════

  async getDashboard(businessId: string, actor: JwtPayload, unitId?: string) {
    if (unitId) {
      await this.unitsService.validateUnitBelongsToBusiness(businessId, unitId);
    }
    const todayYmd = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    const year = Number(todayYmd.slice(0, 4));
    const month = Number(todayYmd.slice(5, 7));
    const currentPeriod = todayYmd.slice(0, 7);

    const todayStartUtc = parseLocalDateToUtc(todayYmd, '00:00:00.000');
    const todayEndUtc = parseLocalDateToUtc(todayYmd, '23:59:59.999');
    const monthStartYmd = formatYearMonthDay(year, month, 1);
    const monthStartUtc = parseLocalDateToUtc(monthStartYmd, '00:00:00.000');

    const upcomingEndYmd = addDaysToDateStr(todayYmd, 15);
    const upcomingEndUtc = parseLocalDateToUtc(upcomingEndYmd, '23:59:59.999');

    const isManager =
      actor.role === UserRole.ENCARGADO || actor.role === UserRole.SUPERADMIN;

    const projUnitClause = unitId ? Prisma.sql`AND "unitId" = ${unitId}` : Prisma.empty;

    const [
      collectedToday,
      collectedMonth,
      arrears,
      upcomingRows,
      openRegister,
      projectionRows,
      expensesMonth,
      multiUnitState,
    ] = await Promise.all([
      this.aggregateCompletedCollections(businessId, todayStartUtc, todayEndUtc, unitId),
      this.aggregateCompletedCollections(businessId, monthStartUtc, todayEndUtc, unitId),
      this.computeArrearsSnapshot(businessId, todayYmd, unitId ? { unitId } : undefined),
      this.prisma.cobrosCharge.findMany({
        where: {
          businessId,
          ...(unitId ? { unitId } : {}),
          status: { in: ['PENDING', 'PARTIAL'] },
          dueDate: { gte: todayStartUtc, lte: upcomingEndUtc },
        },
        include: {
          student: {
            select: {
              id: true,
              code: true,
              fullName: true,
              status: true,
              section: true,
              withdrawnAt: true,
              updatedAt: true,
              group: { select: { id: true, name: true } },
            },
          },
        },
        orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }],
        take: 50,
      }),
      this.prisma.cobrosCashRegister.findFirst({
        where: { businessId, status: 'OPEN' },
        include: {
          movements: true,
          payments: { include: { tenders: true } },
        },
      }),
      this.prisma.$queryRaw<
        Array<{ expected_nio: any; collected_nio: any; charges_count: number }>
      >(Prisma.sql`
        SELECT
          COALESCE(SUM(GREATEST(0, "principalAmount" - "discountAmount")), 0) AS expected_nio,
          COALESCE(SUM("paidPrincipal"), 0) AS collected_nio,
          COUNT(*)::int AS charges_count
        FROM "cobros_charges"
        WHERE "businessId" = ${businessId}
          AND "periodKey" = ${currentPeriod}
          AND "status" <> 'VOIDED'
          ${projUnitClause}
      `),
      isManager
        ? this.aggregateActiveExpenses(businessId, monthStartUtc, todayEndUtc, unitId)
        : Promise.resolve(null),
      this.unitsService.getBusinessMultiUnitState(businessId),
    ]);

    const upcomingDue = upcomingRows
      .map((ch) => {
        const calc = computeChargeAmounts(
          ch,
          todayYmd,
          resolveStudentFreezeDate(ch.student),
        );
        return {
          chargeId: ch.id,
          studentId: ch.student.id,
          studentCode: ch.student.code,
          studentName: ch.student.fullName,
          groupName: ch.student.group?.name ?? '',
          section: ch.student.section ?? null,
          concept: ch.concept,
          periodKey: ch.periodKey,
          dueDate: calc.dueDateYmd,
          amount: calc.balance,
        };
      })
      .filter((item) => item.amount > 0);

    let cash: any;
    if (openRegister) {
      const live = computeRegisterLiveSummary(
        openRegister,
        openRegister.payments,
        openRegister.movements,
        multiUnitState.enabled ? multiUnitState : undefined,
      );
      cash = {
        isOpen: true,
        registerId: openRegister.id,
        openedAt: openRegister.openedAt,
        openedDate: formatDateInTimezone(
          openRegister.openedAt,
          DEFAULT_BUSINESS_TIMEZONE,
        ),
        openedByName: openRegister.openedByName ?? null,
        expectedCashNio: live.expectedCashNio,
        expectedCashUsd: live.expectedCashUsd,
        ...(live.byUnit !== undefined ? { byUnit: live.byUnit } : {}),
      };
    } else {
      cash = {
        isOpen: false,
        registerId: null,
        openedAt: null,
        openedDate: null,
        openedByName: null,
        expectedCashNio: 0,
        expectedCashUsd: 0,
      };
    }

    const projExpectedCents = toCents(projectionRows[0]?.expected_nio ?? 0);
    const projCollectedCents = toCents(projectionRows[0]?.collected_nio ?? 0);
    const projPendingCents = Math.max(0, projExpectedCents - projCollectedCents);
    const collectionRatePct =
      projExpectedCents > 0
        ? Math.round((projCollectedCents / projExpectedCents) * 10000) / 100
        : 0;

    return {
      asOf: todayYmd,
      collectedToday: {
        totalNio: collectedToday.totalNio,
        cashNio: collectedToday.cashNioNet,
        cashUsd: collectedToday.cashUsd,
        transferNio: collectedToday.transferNio,
        paymentsCount: collectedToday.paymentsCount,
      },
      collectedMonth: {
        totalNio: collectedMonth.totalNio,
        cashNio: collectedMonth.cashNioNet,
        cashUsd: collectedMonth.cashUsd,
        transferNio: collectedMonth.transferNio,
        paymentsCount: collectedMonth.paymentsCount,
      },
      studentsInArrears: arrears.studentsCount,
      arrearsPrincipal: arrears.pendingPrincipal,
      arrearsLateFee: arrears.pendingLateFee,
      arrearsAmount: arrears.total,
      arrearsByGroup: arrears.byGroup,
      upcomingDue,
      cash,
      monthProjection: {
        period: currentPeriod,
        chargesCount: Number(projectionRows[0]?.charges_count ?? 0),
        expectedAmountNio: fromCents(projExpectedCents),
        collectedAmountNio: fromCents(projCollectedCents),
        pendingAmountNio: fromCents(projPendingCents),
        collectionRatePct,
      },
      // Solo ENCARGADO y SUPERADMIN ven el bloque de gastos; CAJERO no lo recibe
      ...(isManager && expensesMonth
        ? {
            expensesMonth: {
              totalNio: expensesMonth.totalNio,
              count: expensesMonth.count,
              byCategory: expensesMonth.byCategory,
              netResultNio: fromCents(
                toCents(collectedMonth.totalNio) - toCents(expensesMonth.totalNio),
              ),
            },
          }
        : {}),
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 2a. REPORTE DE COBROS — GET /cobros/reports/collections
  // ═══════════════════════════════════════════════════════════════════════════

  async getCollectionsReport(
    businessId: string,
    query: CobrosDateRangeReportQueryDto,
  ): Promise<any | CsvExportResult> {
    if (query.unitId) {
      await this.unitsService.validateUnitBelongsToBusiness(businessId, query.unitId);
    }
    const range = resolveCobrosReportDateRange(query.from, query.to);
    const unitClauseP = query.unitId
      ? Prisma.sql`AND p."unitId" = ${query.unitId}`
      : Prisma.empty;

    const [totals, byDayRows, byCategoryRows, byCashierRows] = await Promise.all([
      this.aggregateCompletedCollections(businessId, range.startUtc, range.endUtc, query.unitId),
      this.prisma.$queryRaw<
        Array<{ day: string; cnt: number; total_nio: any }>
      >(Prisma.sql`
        SELECT
          to_char((p."collectedAt" AT TIME ZONE 'UTC' AT TIME ZONE 'America/Managua')::date, 'YYYY-MM-DD') AS day,
          COUNT(*)::int AS cnt,
          COALESCE(SUM(p."totalAppliedNio"), 0) AS total_nio
        FROM "cobros_payments" p
        WHERE p."businessId" = ${businessId}
          AND p."status" = 'COMPLETED'
          AND p."collectedAt" >= ${range.startUtc}
          AND p."collectedAt" <= ${range.endUtc}
          ${unitClauseP}
        GROUP BY day
        ORDER BY day ASC
      `),
      this.prisma.$queryRaw<
        Array<{ category: string; principal: any; late_fee: any }>
      >(Prisma.sql`
        SELECT
          c."category" AS category,
          COALESCE(SUM(a."principalApplied"), 0) AS principal,
          COALESCE(SUM(a."lateFeeApplied"), 0) AS late_fee
        FROM "cobros_payment_allocations" a
        INNER JOIN "cobros_payments" p ON p.id = a."paymentId"
        INNER JOIN "cobros_charges" c ON c.id = a."chargeId"
        WHERE p."businessId" = ${businessId}
          AND p."status" = 'COMPLETED'
          AND p."collectedAt" >= ${range.startUtc}
          AND p."collectedAt" <= ${range.endUtc}
          ${unitClauseP}
        GROUP BY c."category"
        ORDER BY c."category" ASC
      `),
      this.prisma.$queryRaw<
        Array<{ user_id: string; user_name: string | null; cnt: number; total_nio: any }>
      >(Prisma.sql`
        SELECT
          p."receivedById" AS user_id,
          COALESCE(MAX(p."receivedByName"), 'Sin nombre') AS user_name,
          COUNT(*)::int AS cnt,
          COALESCE(SUM(p."totalAppliedNio"), 0) AS total_nio
        FROM "cobros_payments" p
        WHERE p."businessId" = ${businessId}
          AND p."status" = 'COMPLETED'
          AND p."collectedAt" >= ${range.startUtc}
          AND p."collectedAt" <= ${range.endUtc}
          ${unitClauseP}
        GROUP BY p."receivedById"
        ORDER BY total_nio DESC
      `),
    ]);

    let totalLateFeeCents = 0;
    const byConcept: Array<{
      concept: string;
      label: string;
      amountNio: number;
    }> = [];

    for (const r of byCategoryRows) {
      const pCents = toCents(r.principal);
      const lfCents = toCents(r.late_fee);
      totalLateFeeCents += lfCents;
      if (pCents > 0) {
        byConcept.push({
          concept: r.category,
          label: CATEGORY_LABELS_ES[r.category] || r.category,
          amountNio: fromCents(pCents),
        });
      }
    }
    if (totalLateFeeCents > 0) {
      byConcept.push({
        concept: 'LATE_FEE',
        label: CATEGORY_LABELS_ES.LATE_FEE,
        amountNio: fromCents(totalLateFeeCents),
      });
    }

    const byDay = byDayRows.map((r) => ({
      date: r.day,
      paymentsCount: Number(r.cnt ?? 0),
      totalAppliedNio: fromCents(toCents(r.total_nio)),
    }));

    const byCashier = byCashierRows.map((r) => ({
      userId: r.user_id,
      userName: r.user_name ?? 'Sin nombre',
      paymentsCount: Number(r.cnt ?? 0),
      totalAppliedNio: fromCents(toCents(r.total_nio)),
    }));

    const result = {
      from: range.fromYmd,
      to: range.toYmd,
      summary: {
        totalAppliedNio: totals.totalNio,
        paymentsCount: totals.paymentsCount,
        cashNioNet: totals.cashNioNet,
        cashUsd: totals.cashUsd,
        transferNio: totals.transferNio,
      },
      byDay,
      byConcept,
      byMethod: totals.byMethod,
      byCashier,
    };

    if (query.format === 'csv') {
      const rows = byDay.map((d) => [d.date, d.paymentsCount, d.totalAppliedNio]);
      rows.push(['TOTAL', totals.paymentsCount, totals.totalNio]);
      return {
        isCsv: true,
        filename: `cobros-recaudacion-${range.fromYmd}-al-${range.toYmd}.csv`,
        csvData: buildUtf8BomCsv(
          ['Fecha', 'Recibos', 'Total cobrado (C$)'],
          rows,
        ),
      };
    }

    return result;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 2b. REPORTE DE MOROSOS — GET /cobros/reports/arrears
  // ═══════════════════════════════════════════════════════════════════════════

  async getArrearsReport(
    businessId: string,
    query: CobrosArrearsReportQueryDto,
  ): Promise<any | CsvExportResult> {
    if (query.unitId) {
      await this.unitsService.validateUnitBelongsToBusiness(businessId, query.unitId);
    }
    if (query.groupId) {
      const exists = await this.prisma.cobrosGroup.findFirst({
        where: { id: query.groupId, businessId },
        select: { id: true },
      });
      if (!exists) {
        throw new NotFoundException('El grado indicado no existe en este negocio.');
      }
    }

    const todayYmd = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    const snapshot = await this.computeArrearsSnapshot(businessId, todayYmd, {
      unitId: query.unitId,
      groupId: query.groupId,
      section: query.section,
      minDays: query.minDays !== undefined ? Number(query.minDays) : 0,
      sortBy: query.sortBy ?? 'amount',
    });

    if (query.format === 'csv') {
      const rows = snapshot.data.map((s) => [
        s.code,
        s.fullName,
        s.groupName,
        s.section ?? '',
        s.tutorName,
        s.tutorPhone,
        s.monthsOverdue,
        s.oldestDueDate,
        s.oldestDaysOverdue,
        s.pendingPrincipal,
        s.pendingLateFee,
        s.total,
      ]);
      rows.push([
        'TOTAL',
        `${snapshot.studentsCount} alumno(s)`,
        '',
        '',
        '',
        '',
        '',
        '',
        '',
        snapshot.pendingPrincipal,
        snapshot.pendingLateFee,
        snapshot.total,
      ]);
      return {
        isCsv: true,
        filename: `cobros-morosos-${todayYmd}.csv`,
        csvData: buildUtf8BomCsv(
          [
            'Código',
            'Alumno',
            'Grado',
            'Sección',
            'Tutor',
            'Teléfono',
            'Meses atrasados',
            'Vencimiento más antiguo',
            'Días de atraso',
            'Capital pendiente (C$)',
            'Mora pendiente (C$)',
            'Total adeudado (C$)',
          ],
          rows,
        ),
      };
    }

    return {
      asOf: todayYmd,
      summary: {
        studentsCount: snapshot.studentsCount,
        pendingPrincipal: snapshot.pendingPrincipal,
        pendingLateFee: snapshot.pendingLateFee,
        total: snapshot.total,
      },
      byGroup: snapshot.byGroup,
      data: snapshot.data,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 2c. REPORTE DE ANULACIONES Y EXONERACIONES — GET /cobros/reports/voids
  // ═══════════════════════════════════════════════════════════════════════════

  async getVoidsReport(
    businessId: string,
    query: CobrosDateRangeReportQueryDto,
  ): Promise<any | CsvExportResult> {
    if (query.unitId) {
      await this.unitsService.validateUnitBelongsToBusiness(businessId, query.unitId);
    }
    const range = resolveCobrosReportDateRange(query.from, query.to);

    const [voidedPaymentsRaw, waiverAuditRows] = await Promise.all([
      this.prisma.cobrosPayment.findMany({
        where: {
          businessId,
          ...(query.unitId ? { unitId: query.unitId } : {}),
          status: 'VOIDED',
          voidedAt: { gte: range.startUtc, lte: range.endUtc },
        },
        include: {
          student: { select: { id: true, code: true, fullName: true } },
        },
        orderBy: [{ voidedAt: 'desc' }],
      }),
      this.prisma.posAuditLog.findMany({
        where: {
          businessId,
          action: 'COBROS_CHARGE_LATE_FEE_WAIVED',
          createdAt: { gte: range.startUtc, lte: range.endUtc },
        },
        orderBy: [{ createdAt: 'desc' }],
      }),
    ]);

    // Resolver nombres de usuarios (quienes anularon o exoneraron) y cargos exonerados en bloque
    const userIds = Array.from(
      new Set([
        ...voidedPaymentsRaw.map((p) => p.voidedById).filter(Boolean),
        ...waiverAuditRows.map((a) => a.userId).filter(Boolean),
      ]),
    ) as string[];

    const chargeIds = Array.from(
      new Set(waiverAuditRows.map((a) => a.entityId).filter(Boolean)),
    ) as string[];

    const [users, charges] = await Promise.all([
      userIds.length
        ? this.prisma.user.findMany({
            where: { id: { in: userIds } },
            select: { id: true, name: true },
          })
        : Promise.resolve([]),
      chargeIds.length
        ? this.prisma.cobrosCharge.findMany({
            where: { id: { in: chargeIds }, businessId },
            include: {
              student: { select: { id: true, code: true, fullName: true } },
            },
          })
        : Promise.resolve([]),
    ]);

    const userNameMap = new Map(users.map((u) => [u.id, u.name]));
    const chargeMap = new Map(charges.map((c) => [c.id, c]));

    let voidedTotalCents = 0;
    const voidedPayments = voidedPaymentsRaw.map((p) => {
      const amtCents = toCents(p.totalAppliedNio);
      voidedTotalCents += amtCents;
      return {
        id: p.id,
        receiptNumber: p.receiptNumber,
        studentCode: p.student.code,
        studentName: p.student.fullName,
        totalAppliedNio: fromCents(amtCents),
        voidedAt: p.voidedAt,
        voidedDate: p.voidedAt
          ? formatDateInTimezone(p.voidedAt, DEFAULT_BUSINESS_TIMEZONE)
          : null,
        voidedById: p.voidedById,
        voidedByName: (p.voidedById && userNameMap.get(p.voidedById)) || null,
        reason: p.voidReason ?? '',
      };
    });

    let waivedTotalCents = 0;
    const filteredWaiverAuditRows = query.unitId
      ? waiverAuditRows.filter((a) => {
          const ch = a.entityId ? chargeMap.get(a.entityId) : undefined;
          return ch?.unitId === query.unitId;
        })
      : waiverAuditRows;
    const waivedLateFees = filteredWaiverAuditRows.map((a) => {
      const afterObj: any = a.after || {};
      const waivedAmt = Number(afterObj.waivedAmountNow ?? 0);
      waivedTotalCents += toCents(waivedAmt);
      const ch = a.entityId ? chargeMap.get(a.entityId) : undefined;
      return {
        id: a.id,
        chargeId: a.entityId ?? null,
        concept: ch?.concept ?? '',
        periodKey: ch?.periodKey ?? '',
        studentCode: ch?.student?.code ?? '',
        studentName: ch?.student?.fullName ?? '',
        waivedAmountNio: fromCents(toCents(waivedAmt)),
        waivedAt: a.createdAt,
        waivedDate: formatDateInTimezone(a.createdAt, DEFAULT_BUSINESS_TIMEZONE),
        userId: a.userId,
        userName: userNameMap.get(a.userId) ?? null,
        reason: a.reason ?? '',
      };
    });

    const result = {
      from: range.fromYmd,
      to: range.toYmd,
      summary: {
        voidedPaymentsCount: voidedPayments.length,
        voidedPaymentsTotalNio: fromCents(voidedTotalCents),
        waivedLateFeesCount: waivedLateFees.length,
        waivedLateFeesTotalNio: fromCents(waivedTotalCents),
      },
      voidedPayments,
      waivedLateFees,
    };

    if (query.format === 'csv') {
      const rows: any[][] = [];
      for (const vp of voidedPayments) {
        rows.push([
          'Pago anulado',
          vp.voidedDate ?? '',
          vp.receiptNumber,
          vp.studentCode,
          vp.studentName,
          vp.totalAppliedNio,
          vp.voidedByName ?? '',
          vp.reason,
        ]);
      }
      for (const wl of waivedLateFees) {
        rows.push([
          'Mora exonerada',
          wl.waivedDate,
          wl.concept,
          wl.studentCode,
          wl.studentName,
          wl.waivedAmountNio,
          wl.userName ?? '',
          wl.reason,
        ]);
      }
      return {
        isCsv: true,
        filename: `cobros-anulaciones-exoneraciones-${range.fromYmd}-al-${range.toYmd}.csv`,
        csvData: buildUtf8BomCsv(
          [
            'Tipo',
            'Fecha',
            'Referencia / Concepto',
            'Código alumno',
            'Alumno',
            'Monto (C$)',
            'Usuario',
            'Motivo',
          ],
          rows,
        ),
      };
    }

    return result;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 2d. REPORTE INGRESOS VS GASTOS — GET /cobros/reports/income-expenses
  // ═══════════════════════════════════════════════════════════════════════════

  async getIncomeExpensesReport(
    businessId: string,
    query: CobrosDateRangeReportQueryDto,
  ): Promise<any | CsvExportResult> {
    if (query.unitId) {
      await this.unitsService.validateUnitBelongsToBusiness(businessId, query.unitId);
    }
    const range = resolveCobrosReportDateRange(query.from, query.to);

    const [income, expenses] = await Promise.all([
      this.aggregateCompletedCollections(businessId, range.startUtc, range.endUtc, query.unitId),
      this.aggregateActiveExpenses(businessId, range.startUtc, range.endUtc, query.unitId),
    ]);

    const netResultNio = fromCents(
      toCents(income.totalNio) - toCents(expenses.totalNio),
    );

    const result = {
      from: range.fromYmd,
      to: range.toYmd,
      income: {
        totalNio: income.totalNio,
        paymentsCount: income.paymentsCount,
        cashNioNet: income.cashNioNet,
        cashUsd: income.cashUsd,
        transferNio: income.transferNio,
      },
      expenses: {
        totalNio: expenses.totalNio,
        count: expenses.count,
        byCategory: expenses.byCategory,
      },
      netResultNio,
    };

    if (query.format === 'csv') {
      const rows: any[][] = [
        ['Ingresos (cobros)', 'Total cobros', income.paymentsCount, income.totalNio],
      ];
      for (const cat of expenses.byCategory) {
        rows.push(['Gasto', cat.categoryName, cat.count, -cat.totalNio]);
      }
      rows.push(['Total gastos', '', expenses.count, -expenses.totalNio]);
      rows.push(['RESULTADO NETO', '', '', netResultNio]);
      return {
        isCsv: true,
        filename: `cobros-ingresos-gastos-${range.fromYmd}-al-${range.toYmd}.csv`,
        csvData: buildUtf8BomCsv(
          ['Tipo', 'Categoría', 'Movimientos', 'Monto (C$)'],
          rows,
        ),
      };
    }

    return result;
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 2e. REPORTE DE CIERRES DE CAJA — GET /cobros/reports/cash-closings
  // ═══════════════════════════════════════════════════════════════════════════

  async getCashClosingsReport(
    businessId: string,
    query: CobrosDateRangeReportQueryDto,
  ): Promise<any | CsvExportResult> {
    const range = resolveCobrosReportDateRange(query.from, query.to);
    const [biz, allUnits] = await Promise.all([
      this.prisma.business.findUnique({
        where: { id: businessId },
        select: { cobrosMultiUnitEnabled: true },
      }),
      this.prisma.cobrosUnit.findMany({
        where: { businessId },
        orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        select: { id: true, code: true, name: true, verticalType: true, sortOrder: true },
      }),
    ]);
    const multiUnitEnabled = Boolean(biz?.cobrosMultiUnitEnabled);

    const registers = await this.prisma.cobrosCashRegister.findMany({
      where: {
        businessId,
        status: 'CLOSED',
        closedAt: { gte: range.startUtc, lte: range.endUtc },
      },
      ...(multiUnitEnabled
        ? {
            include: {
              movements: true,
              payments: { include: { tenders: true } },
            },
          }
        : {}),
      orderBy: [{ closedAt: 'desc' }],
    });

    let sumExpectedNio = 0;
    let sumClosingNio = 0;
    let sumDiffNio = 0;
    let sumExpectedUsd = 0;
    let sumClosingUsd = 0;
    let sumDiffUsd = 0;

    const data = registers.map((r: any) => {
      const expNio = toCents(r.expectedCashNio ?? 0);
      const clsNio = toCents(r.closingCashNio ?? 0);
      const difNio = toCents(r.differenceNio ?? 0);
      const expUsd = toCents(r.expectedCashUsd ?? 0);
      const clsUsd = toCents(r.closingCashUsd ?? 0);
      const difUsd = toCents(r.differenceUsd ?? 0);

      sumExpectedNio += expNio;
      sumClosingNio += clsNio;
      sumDiffNio += difNio;
      sumExpectedUsd += expUsd;
      sumClosingUsd += clsUsd;
      sumDiffUsd += difUsd;

      const byUnit = multiUnitEnabled
        ? computeRegisterLiveSummary(r, r.payments || [], r.movements || [], {
            enabled: true,
            units: allUnits,
          }).byUnit
        : undefined;

      return {
        id: r.id,
        openedAt: r.openedAt,
        openedDate: formatDateInTimezone(r.openedAt, DEFAULT_BUSINESS_TIMEZONE),
        openedByName: r.openedByName ?? null,
        closedAt: r.closedAt,
        closedDate: r.closedAt
          ? formatDateInTimezone(r.closedAt, DEFAULT_BUSINESS_TIMEZONE)
          : null,
        closedByName: r.closedByName ?? null,
        openingCashNio: fromCents(toCents(r.openingCashNio)),
        openingCashUsd: fromCents(toCents(r.openingCashUsd)),
        expectedCashNio: fromCents(expNio),
        closingCashNio: fromCents(clsNio),
        differenceNio: fromCents(difNio),
        expectedCashUsd: fromCents(expUsd),
        closingCashUsd: fromCents(clsUsd),
        differenceUsd: fromCents(difUsd),
        closingNotes: r.closingNotes ?? null,
        ...(byUnit !== undefined ? { byUnit } : {}),
      };
    });

    const result = {
      from: range.fromYmd,
      to: range.toYmd,
      summary: {
        closingsCount: data.length,
        expectedCashNio: fromCents(sumExpectedNio),
        closingCashNio: fromCents(sumClosingNio),
        differenceNio: fromCents(sumDiffNio),
        expectedCashUsd: fromCents(sumExpectedUsd),
        closingCashUsd: fromCents(sumClosingUsd),
        differenceUsd: fromCents(sumDiffUsd),
      },
      data,
    };

    if (query.format === 'csv') {
      if (multiUnitEnabled) {
        const rows = data.map((r) => [
          r.closedDate ?? '',
          r.openedByName ?? '',
          r.closedByName ?? '',
          r.expectedCashNio,
          r.closingCashNio,
          r.differenceNio,
          r.expectedCashUsd,
          r.closingCashUsd,
          r.differenceUsd,
          (r.byUnit || [])
            .map(
              (u) =>
                `${u.name}: neto C$${u.netCashNio.toFixed(2)} / US$${u.netCashUsd.toFixed(2)} (recibos ${u.completedPaymentsCount})`,
            )
            .join(' | '),
          r.closingNotes ?? '',
        ]);
        return {
          isCsv: true,
          filename: `cobros-cierres-caja-${range.fromYmd}-al-${range.toYmd}.csv`,
          csvData: buildUtf8BomCsv(
            [
              'Fecha cierre',
              'Abrió',
              'Cerró',
              'Esperado C$',
              'Contado C$',
              'Diferencia C$',
              'Esperado US$',
              'Contado US$',
              'Diferencia US$',
              'Desglose por unidad',
              'Notas',
            ],
            rows,
          ),
        };
      }
      const rows = data.map((r) => [
        r.closedDate ?? '',
        r.openedByName ?? '',
        r.closedByName ?? '',
        r.expectedCashNio,
        r.closingCashNio,
        r.differenceNio,
        r.expectedCashUsd,
        r.closingCashUsd,
        r.differenceUsd,
        r.closingNotes ?? '',
      ]);
      return {
        isCsv: true,
        filename: `cobros-cierres-caja-${range.fromYmd}-al-${range.toYmd}.csv`,
        csvData: buildUtf8BomCsv(
          [
            'Fecha cierre',
            'Abierta por',
            'Cerrada por',
            'Esperado C$',
            'Contado C$',
            'Diferencia C$',
            'Esperado US$',
            'Contado US$',
            'Diferencia US$',
            'Notas',
          ],
          rows,
        ),
      };
    }

    return result;
  }
}
