import { Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
  getDaysInMonth,
  parseLocalDateToUtc,
} from '../../common/utils/date.util';
import { fromCents, toCents } from './cobros-late-fee.util';
import { buildUtf8BomCsv, resolveCobrosReportDateRange } from './cobros-csv.util';
import { CobrosUnitsService } from './cobros-units.service';
import { CobrosDisbursementCatalogsService } from './cobros-disbursement-catalogs.service';
import { CobrosDisbursementsReportQueryDto } from './dto/cobros-disbursements.dto';

function shiftMonthYmd(ymd: string, deltaMonths: number): string {
  const y = Number(ymd.slice(0, 4));
  const m = Number(ymd.slice(5, 7));
  const d = Number(ymd.slice(8, 10));
  const totalMonths = y * 12 + (m - 1) + deltaMonths;
  const ny = Math.floor(totalMonths / 12);
  const nm = (totalMonths % 12) + 1;
  const nd = Math.min(d, getDaysInMonth(ny, nm));
  return `${ny}-${String(nm).padStart(2, '0')}-${String(nd).padStart(2, '0')}`;
}

@Injectable()
export class CobrosDisbursementReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly unitsService: CobrosUnitsService,
    private readonly catalogsService: CobrosDisbursementCatalogsService,
  ) {}

  async getSummaryReport(
    businessId: string,
    query: CobrosDisbursementsReportQueryDto,
  ) {
    await this.catalogsService.assertDisbursementsEnabled(businessId);

    const range = resolveCobrosReportDateRange(query.from, query.to);
    const prevFromYmd = shiftMonthYmd(range.fromYmd, -1);
    const prevToYmd = shiftMonthYmd(range.toYmd, -1);
    const prevStartUtc = parseLocalDateToUtc(prevFromYmd, '00:00:00.000');
    const prevEndUtc = parseLocalDateToUtc(prevToYmd, '23:59:59.999');

    let unitClause: Prisma.Sql = Prisma.empty;
    let unitFilterValue: string | null = null;
    if (query.unitId) {
      if (query.unitId.trim().toUpperCase() === 'GENERAL') {
        unitClause = Prisma.sql`AND d."unitId" IS NULL`;
        unitFilterValue = 'GENERAL';
      } else {
        await this.unitsService.validateUnitBelongsToBusiness(businessId, query.unitId);
        unitClause = Prisma.sql`AND d."unitId" = ${query.unitId}`;
        unitFilterValue = query.unitId;
      }
    }

    const [
      currentTotalsRows,
      prevTotalsRows,
      byCategoryMonthRows,
      byBeneficiaryRows,
      whByEntityMonthRows,
    ] = await Promise.all([
      this.prisma.$queryRaw<
        Array<{ cnt: number; gross: any; wh: any; net: any }>
      >(Prisma.sql`
        SELECT
          COUNT(*)::int AS cnt,
          COALESCE(SUM(d."grossAmountNio"), 0) AS gross,
          COALESCE(SUM(d."totalWithholdingsNio"), 0) AS wh,
          COALESCE(SUM(d."netAmountNio"), 0) AS net
        FROM "cobros_disbursements" d
        WHERE d."businessId" = ${businessId}
          AND d."status" = 'PAID'
          AND d."date" >= ${range.startUtc}
          AND d."date" <= ${range.endUtc}
          ${unitClause}
      `),
      this.prisma.$queryRaw<
        Array<{ cnt: number; gross: any; wh: any; net: any }>
      >(Prisma.sql`
        SELECT
          COUNT(*)::int AS cnt,
          COALESCE(SUM(d."grossAmountNio"), 0) AS gross,
          COALESCE(SUM(d."totalWithholdingsNio"), 0) AS wh,
          COALESCE(SUM(d."netAmountNio"), 0) AS net
        FROM "cobros_disbursements" d
        WHERE d."businessId" = ${businessId}
          AND d."status" = 'PAID'
          AND d."date" >= ${prevStartUtc}
          AND d."date" <= ${prevEndUtc}
          ${unitClause}
      `),
      this.prisma.$queryRaw<
        Array<{
          month: string;
          category_id: string;
          category_name: string;
          cnt: number;
          gross: any;
          wh: any;
          net: any;
        }>
      >(Prisma.sql`
        SELECT
          TO_CHAR(d."date" AT TIME ZONE 'America/Managua', 'YYYY-MM') AS month,
          c.id AS category_id,
          c.name AS category_name,
          COUNT(*)::int AS cnt,
          COALESCE(SUM(d."grossAmountNio"), 0) AS gross,
          COALESCE(SUM(d."totalWithholdingsNio"), 0) AS wh,
          COALESCE(SUM(d."netAmountNio"), 0) AS net
        FROM "cobros_disbursements" d
        INNER JOIN "cobros_expense_categories" c ON c.id = d."categoryId"
        WHERE d."businessId" = ${businessId}
          AND d."status" = 'PAID'
          AND d."date" >= ${range.startUtc}
          AND d."date" <= ${range.endUtc}
          ${unitClause}
        GROUP BY month, c.id, c.name
        ORDER BY month DESC, gross DESC, c.name ASC
      `),
      this.prisma.$queryRaw<
        Array<{
          beneficiary_id: string | null;
          beneficiary_name: string;
          cnt: number;
          gross: any;
          wh: any;
          net: any;
        }>
      >(Prisma.sql`
        SELECT
          d."beneficiaryId" AS beneficiary_id,
          d."beneficiaryName" AS beneficiary_name,
          COUNT(*)::int AS cnt,
          COALESCE(SUM(d."grossAmountNio"), 0) AS gross,
          COALESCE(SUM(d."totalWithholdingsNio"), 0) AS wh,
          COALESCE(SUM(d."netAmountNio"), 0) AS net
        FROM "cobros_disbursements" d
        WHERE d."businessId" = ${businessId}
          AND d."status" = 'PAID'
          AND d."date" >= ${range.startUtc}
          AND d."date" <= ${range.endUtc}
          ${unitClause}
        GROUP BY d."beneficiaryId", d."beneficiaryName"
        ORDER BY gross DESC, d."beneficiaryName" ASC
      `),
      this.prisma.$queryRaw<
        Array<{
          month: string;
          entity_name: string;
          total_retained: any;
          pending_amt: any;
          remitted_amt: any;
          cnt: number;
          pending_cnt: number;
          remitted_cnt: number;
        }>
      >(Prisma.sql`
        SELECT
          TO_CHAR(d."date" AT TIME ZONE 'America/Managua', 'YYYY-MM') AS month,
          w."entityNameSnapshot" AS entity_name,
          COALESCE(SUM(w."amountNio"), 0) AS total_retained,
          COALESCE(SUM(CASE WHEN w."status" = 'PENDING' THEN w."amountNio" ELSE 0 END), 0) AS pending_amt,
          COALESCE(SUM(CASE WHEN w."status" = 'REMITTED' THEN w."amountNio" ELSE 0 END), 0) AS remitted_amt,
          COUNT(*)::int AS cnt,
          COUNT(*) FILTER (WHERE w."status" = 'PENDING')::int AS pending_cnt,
          COUNT(*) FILTER (WHERE w."status" = 'REMITTED')::int AS remitted_cnt
        FROM "cobros_disbursement_withholdings" w
        INNER JOIN "cobros_disbursements" d ON d.id = w."disbursementId"
        WHERE w."businessId" = ${businessId}
          AND d."status" = 'PAID'
          AND w."status" IN ('PENDING', 'REMITTED')
          AND d."date" >= ${range.startUtc}
          AND d."date" <= ${range.endUtc}
          ${unitClause}
        GROUP BY month, w."entityNameSnapshot"
        ORDER BY month DESC, entity_name ASC
      `),
    ]);

    const curGrossCents = toCents(currentTotalsRows[0]?.gross ?? 0);
    const curWhCents = toCents(currentTotalsRows[0]?.wh ?? 0);
    const curNetCents = toCents(currentTotalsRows[0]?.net ?? 0);
    const curCount = Number(currentTotalsRows[0]?.cnt ?? 0);

    const prevGrossCents = toCents(prevTotalsRows[0]?.gross ?? 0);
    const prevWhCents = toCents(prevTotalsRows[0]?.wh ?? 0);
    const prevNetCents = toCents(prevTotalsRows[0]?.net ?? 0);
    const prevCount = Number(prevTotalsRows[0]?.cnt ?? 0);

    const grossDiffCents = curGrossCents - prevGrossCents;
    const grossDiffPct =
      prevGrossCents > 0
        ? Math.round((grossDiffCents / prevGrossCents) * 10000) / 100
        : null;

    const byCategoryAndMonth = byCategoryMonthRows.map((r) => ({
      month: r.month,
      categoryId: r.category_id,
      categoryName: r.category_name,
      count: Number(r.cnt ?? 0),
      grossAmountNio: fromCents(toCents(r.gross)),
      totalWithholdingsNio: fromCents(toCents(r.wh)),
      netAmountNio: fromCents(toCents(r.net)),
    }));

    const byBeneficiary = byBeneficiaryRows.map((r) => ({
      beneficiaryId: r.beneficiary_id ?? null,
      beneficiaryName: r.beneficiary_name,
      count: Number(r.cnt ?? 0),
      grossAmountNio: fromCents(toCents(r.gross)),
      totalWithholdingsNio: fromCents(toCents(r.wh)),
      netAmountNio: fromCents(toCents(r.net)),
    }));

    const withholdingsByEntityAndMonth = whByEntityMonthRows.map((r) => ({
      month: r.month,
      entityName: r.entity_name,
      totalRetainedNio: fromCents(toCents(r.total_retained)),
      pendingNio: fromCents(toCents(r.pending_amt)),
      remittedNio: fromCents(toCents(r.remitted_amt)),
      count: Number(r.cnt ?? 0),
      pendingCount: Number(r.pending_cnt ?? 0),
      remittedCount: Number(r.remitted_cnt ?? 0),
    }));

    const payload = {
      range: {
        from: range.fromYmd,
        to: range.toYmd,
        unitId: unitFilterValue,
      },
      totals: {
        count: curCount,
        grossAmountNio: fromCents(curGrossCents),
        totalWithholdingsNio: fromCents(curWhCents),
        netAmountNio: fromCents(curNetCents),
      },
      previousPeriod: {
        from: prevFromYmd,
        to: prevToYmd,
        count: prevCount,
        grossAmountNio: fromCents(prevGrossCents),
        totalWithholdingsNio: fromCents(prevWhCents),
        netAmountNio: fromCents(prevNetCents),
        grossDiffNio: fromCents(grossDiffCents),
        grossDiffPct,
      },
      byCategoryAndMonth,
      byBeneficiary,
      withholdingsByEntityAndMonth,
    };

    if (query.format === 'csv') {
      const csvRows: Array<Array<string | number>> = [];
      for (const r of byCategoryAndMonth) {
        csvRows.push([
          'POR_RUBRO_Y_MES',
          r.month,
          r.categoryName,
          r.count,
          r.grossAmountNio.toFixed(2),
          r.totalWithholdingsNio.toFixed(2),
          r.netAmountNio.toFixed(2),
          '',
          '',
        ]);
      }
      for (const b of byBeneficiary) {
        csvRows.push([
          'POR_BENEFICIARIO',
          `${range.fromYmd}..${range.toYmd}`,
          b.beneficiaryName,
          b.count,
          b.grossAmountNio.toFixed(2),
          b.totalWithholdingsNio.toFixed(2),
          b.netAmountNio.toFixed(2),
          '',
          '',
        ]);
      }
      for (const w of withholdingsByEntityAndMonth) {
        csvRows.push([
          'RETENCIONES_POR_ENTIDAD',
          w.month,
          w.entityName,
          w.count,
          w.totalRetainedNio.toFixed(2),
          w.pendingNio.toFixed(2),
          w.remittedNio.toFixed(2),
          w.pendingCount,
          w.remittedCount,
        ]);
      }
      const csvData = buildUtf8BomCsv(
        [
          'Sección',
          'Período',
          'Nombre / Entidad',
          'Cantidad',
          'Bruto / Retenido C$',
          'Retenciones / Pendiente C$',
          'Neto / Entregado C$',
          'Cant. Pendientes',
          'Cant. Entregadas',
        ],
        csvRows,
      );
      const today = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
      return {
        isCsv: true as const,
        filename: `egresos-retenciones-${range.fromYmd}-a-${range.toYmd}-${today}.csv`,
        csvData,
      };
    }

    return payload;
  }
}
