import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { BusinessProductType, CreditAccountStatus, PosPaymentMethod, Prisma, UserRole } from "@prisma/client";
import * as ExcelJS from "exceljs";
import { PrismaService } from "../../../prisma/prisma.service";
import { BusinessProductsService } from "../../business-products/business-products.service";
import { JwtPayload } from "../../../common/types/jwt-payload.interface";
import {
  resolveBusinessDateRange,
  buildBusinessDateRange,
  getHourInTimezone,
  DEFAULT_BUSINESS_TIMEZONE,
  getStartOfDayInTimezone,
  getEndOfDayInTimezone,
  formatDateInTimezone,
  getDaysInMonth,
} from "../../../common/utils/date.util";
import { resolveBranchAccess } from "../../../common/utils/branch-access.util";
import {
  formatWarehouseTransferSuggestion,
  loadOtherWarehousesStockMap,
} from "../warehouses/warehouse-stock-alert.util";

@Injectable()
export class ReportsService {
  private readonly logger = new Logger(ReportsService.name);

  /**
   * Única resolución de costo por producto (usar con `WITH RECURSIVE`).
   * Prioridad: PRODUCT_COST (cost cargado, 0 incluido) > RECIPE > LABOR > UNKNOWN.
   * - RECIPE es recursiva (tope de profundidad 5). Un componente usa su costo directo
   *   o, si no lo tiene, su propia receta. Si CUALQUIER hoja no tiene costo, el producto
   *   completo queda UNKNOWN (sin suma parcial), aunque sea servicio.
   * - LABOR (160d): solo `type = 'SERVICE'`, SIN receta y con cost nulo -> costo 0, cubierto.
   *   Nunca se decide por trackStock, categoría ni nombre.
   * - PURCHASE: no entra (no hay fuente de costo por compras en esta resolución).
   */
  private getCostResolutionSql(businessId: string) {
    return Prisma.sql`
      recipe_tree AS (
        SELECT rc."parentProductId" AS root_id, rc."componentProductId" AS node_id,
               rc.quantity::float AS mult, 1 AS depth
        FROM pos_product_components rc
        WHERE rc."businessId" = ${businessId}
        UNION ALL
        SELECT t.root_id, rc."componentProductId", t.mult * rc.quantity::float, t.depth + 1
        FROM recipe_tree t
        JOIN pos_products np ON np.id = t.node_id AND np.cost IS NULL
        JOIN pos_product_components rc ON rc."parentProductId" = t.node_id
        WHERE t.depth < 5
      ),
      recipe_summary AS (
        SELECT
          t.root_id,
          SUM(t.mult * np.cost)::float AS recipe_cost,
          BOOL_OR(np.cost IS NULL) AS has_missing
        FROM recipe_tree t
        JOIN pos_products np ON np.id = t.node_id
        WHERE np.cost IS NOT NULL
           OR t.depth >= 5
           OR NOT EXISTS (SELECT 1 FROM pos_product_components x WHERE x."parentProductId" = t.node_id)
        GROUP BY t.root_id
      ),
      product_costs AS (
        SELECT
          p.id AS product_id,
          CASE
            WHEN rs.root_id IS NOT NULL AND rs.has_missing = false THEN 'RECIPE'
            WHEN p.cost IS NOT NULL AND (rs.root_id IS NULL OR p.cost > 0) THEN 'PRODUCT_COST'
            WHEN p."type" = 'SERVICE' AND rs.root_id IS NULL
              AND NOT EXISTS (SELECT 1 FROM pos_product_components x WHERE x."parentProductId" = p.id) THEN 'LABOR'
            ELSE 'UNKNOWN'
          END AS cost_source,
          CASE
            WHEN rs.root_id IS NOT NULL AND rs.has_missing = false THEN rs.recipe_cost
            WHEN p.cost IS NOT NULL AND (rs.root_id IS NULL OR p.cost > 0) THEN p.cost::float
            WHEN p."type" = 'SERVICE' AND rs.root_id IS NULL
              AND NOT EXISTS (SELECT 1 FROM pos_product_components x WHERE x."parentProductId" = p.id) THEN 0::float
            ELSE NULL
          END AS unit_cost
        FROM pos_products p
        LEFT JOIN recipe_summary rs ON rs.root_id = p.id
        WHERE p."businessId" = ${businessId}
      )
    `;
  }

  private getProfitItemsSql(businessId: string, fromDt: Date, toDt: Date, staffId?: string) {
    const staffFilterSql = staffId
      ? Prisma.sql`AND COALESCE(s."sellerId", s."cashierId") = ${staffId}`
      : Prisma.empty;

    return Prisma.sql`
      item_sales AS (
        SELECT
          i."productId" AS product_id,
          i."productName" AS product_name,
          GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0))::float AS net_qty,
          (
            CASE
              WHEN s."taxModel" = 'PER_LINE' THEN
                GREATEST(0, i.subtotal - COALESCE(i."manualDiscountShare", 0))
                * (CASE WHEN i.quantity > 0 THEN GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)) / i.quantity ELSE 0 END)
              ELSE
                ((CASE WHEN i.quantity > 0 THEN i.subtotal / i.quantity ELSE i."unitPrice" END) * GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)))
                * (CASE WHEN s.subtotal > 0 THEN (1 - (s."discountAmount" / s.subtotal)) ELSE 1 END)
            END
          )::float AS line_revenue,
          (
            CASE
              WHEN s."taxModel" = 'PER_LINE' THEN
                (COALESCE(i.discount, 0) + COALESCE(i."manualDiscountShare", 0))
                * (CASE WHEN i.quantity > 0 THEN GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)) / i.quantity ELSE 0 END)
              ELSE
                ((CASE WHEN i.quantity > 0 THEN i.subtotal / i.quantity ELSE i."unitPrice" END) * GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)))
                * (CASE WHEN s.subtotal > 0 THEN (s."discountAmount" / s.subtotal) ELSE 0 END)
            END
          )::float AS line_discount,
          CASE
            WHEN i."cost_source" = 'LABOR' AND COALESCE(i."unit_cost", 0) = 0 AND pc.cost_source = 'RECIPE' AND pc.unit_cost IS NOT NULL THEN pc.unit_cost
            ELSE COALESCE(i."unit_cost", pc.unit_cost)
          END::float AS unit_cost,
          CASE
            WHEN i."cost_source" = 'LABOR' AND COALESCE(i."unit_cost", 0) = 0 AND pc.cost_source = 'RECIPE' AND pc.unit_cost IS NOT NULL THEN 'RECIPE'
            WHEN i."cost_source" IS NOT NULL THEN
              CASE WHEN i."cost_source" = 'NONE' THEN 'UNKNOWN' ELSE i."cost_source" END
            ELSE COALESCE(pc.cost_source, 'UNKNOWN')
          END AS cost_source,
          (i."cost_source" IS NOT NULL) AS is_historical,
          false AS is_orphan,
          s.id AS sale_id,
          s."customerId" AS customer_id,
          COALESCE(cust.name, s."customerName", 'Cliente Mostrador') AS customer_name,
          COALESCE(s."channel", 'MOSTRADOR') AS channel,
          ((s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Managua') AS created_at_local,
          TO_CHAR((s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Managua', 'YYYY-MM-DD') AS sale_date_local,
          EXTRACT(HOUR FROM (s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Managua')::int AS sale_hour_local,
          p."categoryId" AS category_id,
          cat.name AS category_name,
          COALESCE(p.unit, 'UND') AS unit,
          s."createdAt" AS sale_created_at
        FROM pos_sale_items i
        JOIN pos_sales s ON s.id = i."saleId"
        LEFT JOIN product_costs pc ON pc.product_id = i."productId"
        LEFT JOIN pos_products p ON p.id = i."productId"
        LEFT JOIN pos_categories cat ON cat.id = p."categoryId"
        LEFT JOIN customers cust ON cust.id = s."customerId"
        WHERE s."businessId" = ${businessId}
          AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
          AND (s."createdAt" AT TIME ZONE 'UTC') >= ${fromDt} AND (s."createdAt" AT TIME ZONE 'UTC') <= ${toDt}
          ${staffFilterSql}
          AND NOT (i."productId" IS NULL AND (LOWER(i."productName") LIKE '%envío%' OR LOWER(i."productName") LIKE '%envio%' OR LOWER(i."productName") LIKE '%domicilio%'))

        UNION ALL

        SELECT
          NULL AS product_id,
          'Sin categoría' AS product_name,
          1::float AS net_qty,
          GREATEST(0, s.subtotal - s."discountAmount" - COALESCE((
            SELECT SUM("refundAmount" - COALESCE("taxRefunded", 0))
            FROM pos_sale_returns r
            WHERE r."saleId" = s.id
          ), 0))::float AS line_revenue,
          s."discountAmount"::float AS line_discount,
          NULL::float AS unit_cost,
          'UNKNOWN' AS cost_source,
          false AS is_historical,
          true AS is_orphan,
          s.id AS sale_id,
          s."customerId" AS customer_id,
          COALESCE(cust.name, s."customerName", 'Cliente Mostrador') AS customer_name,
          COALESCE(s."channel", 'MOSTRADOR') AS channel,
          ((s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Managua') AS created_at_local,
          TO_CHAR((s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Managua', 'YYYY-MM-DD') AS sale_date_local,
          EXTRACT(HOUR FROM (s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Managua')::int AS sale_hour_local,
          NULL AS category_id,
          'Sin categoría' AS category_name,
          'UND' AS unit,
          s."createdAt" AS sale_created_at
        FROM pos_sales s
        LEFT JOIN customers cust ON cust.id = s."customerId"
        WHERE s."businessId" = ${businessId}
          AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
          AND (s."createdAt" AT TIME ZONE 'UTC') >= ${fromDt} AND (s."createdAt" AT TIME ZONE 'UTC') <= ${toDt}
          ${staffFilterSql}
          AND NOT EXISTS (SELECT 1 FROM pos_sale_items i WHERE i."saleId" = s.id)
      )
    `;
  }

  private calculatePedidosYaOrderFees(sale: {
    status?: string | null;
    total?: any;
    pedidosYaCommissionPct?: any;
    pedidosYaTaxPct?: any;
    returns?: Array<{ refundAmount?: any }> | null;
  }): {
    effectiveTotal: number;
    refundSum: number;
    commPct: number;
    taxPct: number;
    commission: number;
    tax: number;
    total: number;
  } {
    const commPct =
      sale.pedidosYaCommissionPct != null ? Number(sale.pedidosYaCommissionPct) : 27;
    const taxPct = sale.pedidosYaTaxPct != null ? Number(sale.pedidosYaTaxPct) : 7;
    const refundSum = (sale.returns || []).reduce(
      (sum, r) => sum + Number(r.refundAmount || 0),
      0,
    );
    if (sale.status === 'RETURNED') {
      return { effectiveTotal: 0, refundSum, commPct, taxPct, commission: 0, tax: 0, total: 0 };
    }
    const effectiveTotal = Math.max(0, Number(sale.total || 0) - refundSum);
    const commission = Math.round(effectiveTotal * (commPct / 100) * 100) / 100;
    const tax = Math.round(effectiveTotal * (taxPct / 100) * 100) / 100;
    return {
      effectiveTotal,
      refundSum,
      commPct,
      taxPct,
      commission,
      tax,
      total: Math.round((commission + tax) * 100) / 100,
    };
  }

  private async aggregatePedidosYaFees(
    businessId: string,
    fromDt: Date,
    toDt: Date,
    staffId?: string,
  ) {
    const sales = await this.prisma.sale.findMany({
      where: {
        businessId,
        channel: 'PEDIDOSYA',
        status: { in: ['COMPLETED', 'PARTIALLY_RETURNED'] },
        createdAt: { gte: fromDt, lte: toDt },
        ...(staffId
          ? { AND: [{ OR: [{ sellerId: staffId }, { sellerId: null, cashierId: staffId }] }] }
          : {}),
      },
      select: {
        createdAt: true,
        status: true,
        total: true,
        pedidosYaCommissionPct: true,
        pedidosYaTaxPct: true,
        returns: { select: { refundAmount: true } },
      },
    });

    let commission = new Prisma.Decimal(0);
    let tax = new Prisma.Decimal(0);
    const byDay = new Map<string, Prisma.Decimal>();
    const byHour = new Map<number, Prisma.Decimal>();

    for (const s of sales) {
      const fees = this.calculatePedidosYaOrderFees(s);
      const c = new Prisma.Decimal(fees.commission);
      const t = new Prisma.Decimal(fees.tax);
      const tot = c.plus(t);
      commission = commission.plus(c);
      tax = tax.plus(t);

      const dayKey = formatDateInTimezone(s.createdAt, 'America/Managua');
      byDay.set(dayKey, (byDay.get(dayKey) || new Prisma.Decimal(0)).plus(tot));
      const hourKey = getHourInTimezone(s.createdAt, 'America/Managua');
      byHour.set(hourKey, (byHour.get(hourKey) || new Prisma.Decimal(0)).plus(tot));
    }

    return {
      hasOrders: sales.length > 0,
      commission,
      tax,
      total: commission.plus(tax),
      byDay,
      byHour,
    };
  }

  private async computeDeliveryRevenueDetails(
    businessId: string,
    fromDt: Date,
    toDt: Date,
    isDeliveryTaxable: boolean,
    staffId?: string,
  ) {
    const sales = await this.prisma.sale.findMany({
      where: {
        businessId,
        channel: 'DOMICILIO',
        status: { in: ['COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED'] },
        createdAt: { gte: fromDt, lte: toDt },
        deliveryFee: { gt: 0 },
        ...(staffId
          ? { AND: [{ OR: [{ sellerId: staffId }, { sellerId: null, cashierId: staffId }] }] }
          : {}),
      },
      select: {
        id: true,
        status: true,
        deliveryFee: true,
        subtotal: true,
        discountAmount: true,
        total: true,
        taxModel: true,
        taxIncluded: true,
        taxRate: true,
        createdAt: true,
        returns: { select: { refundAmount: true } },
        items: {
          where: {
            productId: null,
            OR: [
              { productName: { contains: 'envío', mode: 'insensitive' } },
              { productName: { contains: 'envio', mode: 'insensitive' } },
              { productName: { contains: 'domicilio', mode: 'insensitive' } },
            ],
          },
          select: { id: true, discount: true, manualDiscountShare: true },
        },
      },
    });

    let total = new Prisma.Decimal(0);
    let offlineTotal = new Prisma.Decimal(0);
    const byDay = new Map<string, Prisma.Decimal>();
    const byHour = new Map<number, Prisma.Decimal>();

    for (const s of sales) {
      if (s.status === 'RETURNED') continue;
      let baseFee = new Prisma.Decimal(s.deliveryFee || 0);
      if (baseFee.lte(0)) continue;

      const hasDeliveryItem = (s.items || []).length > 0;
      const deliveryItemDiscount = (s.items || []).reduce(
        (sum, it: any) =>
          sum
            .plus(new Prisma.Decimal(it.manualDiscountShare || 0))
            .plus(new Prisma.Decimal(it.discount || 0)),
        new Prisma.Decimal(0),
      );
      if (
        hasDeliveryItem &&
        s.taxModel === 'LEGACY' &&
        s.taxIncluded &&
        Number(s.taxRate) > 0 &&
        isDeliveryTaxable
      ) {
        const rateDiv = new Prisma.Decimal(1).plus(new Prisma.Decimal(s.taxRate).div(100));
        baseFee = baseFee.div(rateDiv);
      }

      if (hasDeliveryItem && Number(s.subtotal || 0) > 0 && Number(s.discountAmount || 0) > 0) {
        if (s.taxModel === 'PER_LINE') {
          // 271a2: En ventas nuevas PER_LINE la línea de envío se guarda con manualDiscountShare = 0 y discount = 0,
          // por lo que el ingreso por envío es el monto completo. En ventas PER_LINE anteriores al 271a2,
          // la línea de envío tiene manualDiscountShare > 0 y se respeta ese descuento histórico.
          if (deliveryItemDiscount.gt(0)) {
            baseFee = Prisma.Decimal.max(0, baseFee.minus(deliveryItemDiscount));
          }
        } else {
          const sub = new Prisma.Decimal(s.subtotal);
          const disc = new Prisma.Decimal(s.discountAmount);
          const factor = Prisma.Decimal.max(0, new Prisma.Decimal(1).minus(disc.div(sub)));
          baseFee = baseFee.mul(factor);
        }
      }

      if (s.status === 'PARTIALLY_RETURNED' && Number(s.total || 0) > 0) {
        const refundSum = (s.returns || []).reduce(
          (acc, r) => acc.plus(new Prisma.Decimal(r.refundAmount || 0)),
          new Prisma.Decimal(0),
        );
        const tot = new Prisma.Decimal(s.total);
        const factor = Prisma.Decimal.min(
          1,
          Prisma.Decimal.max(0, tot.minus(refundSum).div(tot)),
        );
        baseFee = baseFee.mul(factor);
      }

      const saleDeliv = baseFee.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      total = total.plus(saleDeliv);
      if (!hasDeliveryItem) {
        offlineTotal = offlineTotal.plus(saleDeliv);
      }

      const dayKey = formatDateInTimezone(s.createdAt, 'America/Managua');
      byDay.set(dayKey, (byDay.get(dayKey) || new Prisma.Decimal(0)).plus(saleDeliv));
      const hourKey = getHourInTimezone(s.createdAt, 'America/Managua');
      byHour.set(hourKey, (byHour.get(hourKey) || new Prisma.Decimal(0)).plus(saleDeliv));
    }

    return {
      total: total.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
      offlineTotal: offlineTotal.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP),
      byDay,
      byHour,
    };
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly businessProductsService: BusinessProductsService,
  ) {}

  private async ensureCarteraActive(businessId: string) {
    const isCarteraActive = await this.businessProductsService.isActive(
      businessId,
      BusinessProductType.CARTERA_COBRO,
    );
    if (!isCarteraActive) {
      throw new ForbiddenException('Este negocio no tiene Finanzas contratada');
    }
  }

  private buildDateRange(from?: string, to?: string) {
    return buildBusinessDateRange(from, to);
  }

  async getSalesSummary(
    businessId: string,
    period?: string,
    from?: string,
    to?: string,
    bankId?: string,
    channel?: string,
  ) {
    const range = this.resolveDateRange(period, from, to);
    const startDate = range.current.from;
    const endDate = range.current.to;

    const bankFilterSql = bankId
      ? Prisma.sql`AND s.id IN (SELECT p."saleId" FROM pos_payments p WHERE p."bankId" = ${bankId})`
      : Prisma.empty;

    const channelFilterSql = channel
      ? Prisma.sql`AND s."channel" = ${channel}`
      : Prisma.empty;

    const summaryAgg: any[] = await this.prisma.$queryRaw`
      SELECT
        COUNT(s.id)::int AS "totalSales",
        COALESCE(SUM(GREATEST(0, s.total - COALESCE(refunds.total_refund, 0))), 0)::float AS "totalRevenue",
        COALESCE(SUM(s."discountAmount" + COALESCE(lines_breakdown.line_item_discounts, 0)), 0)::float AS "totalDiscount",
        COALESCE(SUM(GREATEST(0, s."taxAmount" - COALESCE(refunds.tax_refund, 0))), 0)::float AS "totalTax",
        COALESCE(SUM(GREATEST(0, s.subtotal - s."discountAmount" - COALESCE(refunds.net_refund, 0))), 0)::float AS "netRevenue",
        COALESCE(SUM(
          CASE
            WHEN s."taxModel" = 'PER_LINE' THEN COALESCE(lines_breakdown.taxable_net, 0)
            WHEN s."taxEnabled" = true AND s."taxRate" > 0 THEN GREATEST(0, s.subtotal - s."discountAmount" - COALESCE(refunds.net_refund, 0))
            ELSE 0
          END
        ), 0)::float AS "taxableSales",
        COALESCE(SUM(
          CASE
            WHEN s."taxModel" = 'PER_LINE' THEN COALESCE(lines_breakdown.exempt_net, 0)
            WHEN s."taxEnabled" = true AND s."taxRate" > 0 THEN 0
            ELSE GREATEST(0, s.subtotal - s."discountAmount" - COALESCE(refunds.net_refund, 0))
          END
        ), 0)::float AS "exemptSales"
      FROM pos_sales s
      LEFT JOIN (
        SELECT "saleId", SUM("refundAmount") AS total_refund, SUM("taxRefunded") AS tax_refund, SUM("refundAmount" - COALESCE("taxRefunded", 0)) AS net_refund
        FROM pos_sale_returns
        WHERE "businessId" = ${businessId}
        GROUP BY "saleId"
      ) refunds ON refunds."saleId" = s.id
      LEFT JOIN (
        SELECT
          i."saleId",
          SUM(COALESCE(i.discount, 0)) AS line_item_discounts,
          SUM(CASE WHEN i.taxable = true THEN GREATEST(0, (i.subtotal - i."manualDiscountShare") - COALESCE(ri.net_refund, 0)) ELSE 0 END) AS taxable_net,
          SUM(CASE WHEN i.taxable = false THEN GREATEST(0, (i.subtotal - i."manualDiscountShare") - COALESCE(ri.net_refund, 0)) ELSE 0 END) AS exempt_net
        FROM pos_sale_items i
        LEFT JOIN (
          SELECT "saleItemId", SUM("refundAmount" - COALESCE("taxAmount", 0)) AS net_refund
          FROM pos_sale_return_items
          GROUP BY "saleItemId"
        ) ri ON ri."saleItemId" = i.id
        GROUP BY i."saleId"
      ) lines_breakdown ON lines_breakdown."saleId" = s.id
      WHERE s."businessId" = ${businessId}
        AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
        AND (s."createdAt" AT TIME ZONE 'UTC') >= ${startDate} AND (s."createdAt" AT TIME ZONE 'UTC') <= ${endDate}
        AND s.total > COALESCE(refunds.total_refund, 0)
        ${bankFilterSql}
        ${channelFilterSql};
    `;

    const byPaymentMethodRaw: any[] = await this.prisma.$queryRaw`
      SELECT
        s."paymentMethod",
        COALESCE(SUM(GREATEST(0, s.total - COALESCE(refunds.total_refund, 0))), 0)::float AS revenue
      FROM pos_sales s
      LEFT JOIN (
        SELECT "saleId", SUM("refundAmount") AS total_refund
        FROM pos_sale_returns
        WHERE "businessId" = ${businessId}
        GROUP BY "saleId"
      ) refunds ON refunds."saleId" = s.id
      WHERE s."businessId" = ${businessId}
        AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
        AND (s."createdAt" AT TIME ZONE 'UTC') >= ${startDate} AND (s."createdAt" AT TIME ZONE 'UTC') <= ${endDate}
        AND s.total > COALESCE(refunds.total_refund, 0)
        ${bankFilterSql}
        ${channelFilterSql}
      GROUP BY s."paymentMethod";
    `;

    const byDayRaw: any[] = await this.prisma.$queryRaw`
      SELECT
        TO_CHAR((s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Managua', 'YYYY-MM-DD') AS date,
        COUNT(s.id)::int AS count,
        COALESCE(SUM(GREATEST(0, s.total - COALESCE(refunds.total_refund, 0))), 0)::float AS revenue
      FROM pos_sales s
      LEFT JOIN (
        SELECT "saleId", SUM("refundAmount") AS total_refund
        FROM pos_sale_returns
        WHERE "businessId" = ${businessId}
        GROUP BY "saleId"
      ) refunds ON refunds."saleId" = s.id
      WHERE s."businessId" = ${businessId}
        AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
        AND (s."createdAt" AT TIME ZONE 'UTC') >= ${startDate} AND (s."createdAt" AT TIME ZONE 'UTC') <= ${endDate}
        AND s.total > COALESCE(refunds.total_refund, 0)
        ${bankFilterSql}
        ${channelFilterSql}
      GROUP BY TO_CHAR((s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Managua', 'YYYY-MM-DD')
      ORDER BY date ASC;
    `;

    const byBankRaw: any[] = await this.prisma.$queryRaw`
      SELECT
        p.method,
        p."bankId",
        p."bankName",
        COALESCE(SUM(COALESCE(p."amountBase", p.amount)), 0)::float AS revenue
      FROM pos_payments p
      JOIN pos_sales s ON s.id = p."saleId"
      WHERE s."businessId" = ${businessId}
        AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
        AND (s."createdAt" AT TIME ZONE 'UTC') >= ${startDate} AND (s."createdAt" AT TIME ZONE 'UTC') <= ${endDate}
        ${bankId ? Prisma.sql`AND p."bankId" = ${bankId}` : Prisma.empty}
        ${channelFilterSql}
      GROUP BY p.method, p."bankId", p."bankName";
    `;

    const byPaymentMethod: Record<string, number> = {};
    for (const r of byPaymentMethodRaw) {
      if (r.revenue > 0) {
        byPaymentMethod[r.paymentMethod] = Math.round(r.revenue * 100) / 100;
      }
    }

    const byBank: Record<string, Array<{ bankId: string | null; bankName: string; amount: number }>> = {
      TARJETA: [],
      TRANSFERENCIA: [],
    };
    for (const r of byBankRaw) {
      const m = (r.method || '').toUpperCase();
      const methodKey = m === 'CARD' ? 'TARJETA' : (m === 'TRANSFER' ? 'TRANSFERENCIA' : m);
      if (byBank[methodKey]) {
        byBank[methodKey].push({
          bankId: r.bankId || null,
          bankName: r.bankName || 'Sin banco',
          amount: Math.round(r.revenue * 100) / 100,
        });
      }
    }

    const byDay = byDayRaw.map(r => ({
      date: r.date,
      count: r.count,
      revenue: Math.round(r.revenue * 100) / 100
    }));

    const totalSales = summaryAgg[0]?.totalSales || 0;
    const totalRevenue = summaryAgg[0]?.totalRevenue || 0;
    const totalDiscount = summaryAgg[0]?.totalDiscount || 0;
    const totalTax = summaryAgg[0]?.totalTax || 0;
    const netRevenue = summaryAgg[0]?.netRevenue || 0;
    const taxableSales = summaryAgg[0]?.taxableSales || 0;
    const exemptSales = summaryAgg[0]?.exemptSales || 0;

    this.logger.log(`[getSalesSummary] businessId=${businessId} ventas=${totalSales} total=${totalRevenue.toFixed(2)}`);

    return {
      period: { from: range.current.fromIso, to: range.current.toIso },
      totalSales,
      totalRevenue: Math.round(totalRevenue * 100) / 100,
      totalDiscount: Math.round(totalDiscount * 100) / 100,
      totalTax: Math.round(totalTax * 100) / 100,
      netRevenue: Math.round(netRevenue * 100) / 100,
      taxableSales: Math.round(taxableSales * 100) / 100,
      exemptSales: Math.round(exemptSales * 100) / 100,
      averageTicket: totalSales > 0 ? Math.round((totalRevenue / totalSales) * 100) / 100 : 0,
      byPaymentMethod,
      byBank,
      byDay,
    };
  }

  async exportSalesSummaryCsv(
    businessId: string,
    period?: string,
    from?: string,
    to?: string,
    bankId?: string,
    channel?: string,
  ): Promise<{ filename: string; csvData: string }> {
    const summary = await this.getSalesSummary(businessId, period, from, to, bankId, channel);
    let bankNameFilter = 'Todos';
    if (bankId) {
      const b = await this.prisma.posBank.findFirst({ where: { id: bankId, businessId } });
      if (b) bankNameFilter = b.name;
    }

    const bom = '\uFEFF';
    const sep = ',';
    let csv = bom;

    csv += `REPORTE DE VENTAS Y PAGOS\r\n`;
    csv += `Período${sep}"${summary.period.from}" al "${summary.period.to}"\r\n`;
    csv += `Filtro Banco${sep}"${bankNameFilter}"\r\n`;
    csv += `Filtro Canal${sep}"${channel || 'Todos'}"\r\n`;
    csv += `Generado${sep}"${new Date().toISOString()}"\r\n\r\n`;

    csv += `RESUMEN GENERAL\r\n`;
    csv += `Total Ventas (Cantidad)${sep}${summary.totalSales}\r\n`;
    csv += `Ingresos Netos${sep}${summary.netRevenue.toFixed(2)}\r\n`;
    csv += `Total Comprobantes (con impuestos)${sep}${summary.totalRevenue.toFixed(2)}\r\n`;
    csv += `Ticket Promedio${sep}${summary.averageTicket.toFixed(2)}\r\n\r\n`;

    csv += `DESGLOSE POR MÉTODO DE PAGO\r\n`;
    csv += `Método${sep}Total\r\n`;
    for (const [m, amt] of Object.entries(summary.byPaymentMethod)) {
      csv += `"${m}"${sep}${Number(amt).toFixed(2)}\r\n`;
    }
    csv += `\r\n`;

    csv += `DESGLOSE POR BANCO\r\n`;
    csv += `Método${sep}Banco${sep}Monto\r\n`;
    if (summary.byBank) {
      for (const [method, banks] of Object.entries(summary.byBank)) {
        for (const b of banks as any[]) {
          csv += `"${method}"${sep}"${b.bankName}"${sep}${Number(b.amount).toFixed(2)}\r\n`;
        }
      }
    }
    csv += `\r\n`;

    const fromClean = (summary.period.from || '').split('T')[0];
    const toClean = (summary.period.to || '').split('T')[0];
    const filename = `ventas_pagos_${fromClean}_${toClean}.csv`;

    return { filename, csvData: csv };
  }

  async getTopProducts(
    businessId: string,
    period?: string,
    from?: string,
    to?: string,
    limit = 10,
    channel?: string,
    _hideCosts = false,
  ) {
    let startDate: Date;
    let endDate: Date;
    if (period || from || to) {
      const range = this.resolveDateRange(period, from, to);
      startDate = range.current.from;
      endDate = range.current.to;
    } else {
      startDate = new Date('2000-01-01');
      endDate = new Date('2100-01-01');
    }

    const channelFilterSql = channel
      ? Prisma.sql`AND s."channel" = ${channel}`
      : Prisma.empty;

    const topsRaw: any[] = await this.prisma.$queryRaw`
      WITH item_sales AS (
        SELECT
          i."productName",
          COALESCE(c.name, 'Sin categoría') AS category,
          GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0))::float AS quantity,
          ((CASE WHEN i.quantity > 0 THEN i.subtotal / i.quantity ELSE i."unitPrice" END) * GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)))::float AS revenue
        FROM pos_sale_items i
        JOIN pos_sales s ON s.id = i."saleId"
        LEFT JOIN pos_products p ON p.id = i."productId"
        LEFT JOIN pos_categories c ON c.id = p."categoryId"
        WHERE s."businessId" = ${businessId}
          AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
          AND (s."createdAt" AT TIME ZONE 'UTC') >= ${startDate} AND (s."createdAt" AT TIME ZONE 'UTC') <= ${endDate}
          AND NOT (i."productId" IS NULL AND (LOWER(i."productName") LIKE '%envío%' OR LOWER(i."productName") LIKE '%envio%' OR LOWER(i."productName") LIKE '%domicilio%'))
          ${channelFilterSql}
      )
      SELECT
        "productName" AS name,
        category,
        SUM(quantity)::float AS quantity,
        SUM(revenue)::float AS revenue,
        COUNT(*)::int AS times
      FROM item_sales
      WHERE quantity > 0 OR revenue > 0
      GROUP BY "productName", category
      ORDER BY revenue DESC
      LIMIT ${limit};
    `;

    return topsRaw.map(p => ({
      name: p.name,
      category: p.category,
      quantity: Math.round(p.quantity * 100) / 100,
      revenue: Math.round(p.revenue * 100) / 100,
      times: p.times,
    }));
  }

  async getDaily(businessId: string) {
    const range = resolveBusinessDateRange({ period: 'today' });
    const start = range.startDate;
    const end = range.endDate;

    const sales = await this.prisma.sale.findMany({
      where: {
        businessId,
        status: { in: ['COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED'] },
        createdAt: { gte: start, lte: end },
      },
      include: { returns: true },
    });

    const byHour = new Map<number, { count: number; revenue: number }>();
    for (let h = 0; h < 24; h++) byHour.set(h, { count: 0, revenue: 0 });

    for (const sale of sales) {
      const hour = getHourInTimezone(sale.createdAt, DEFAULT_BUSINESS_TIMEZONE);
      const existing = byHour.get(hour)!;
      const refundsTotal = (sale.returns || []).reduce((rSum: number, r: any) => rSum + r.refundAmount, 0);
      const netSaleTotal = Math.max(0, sale.total - refundsTotal);
      existing.count += 1;
      existing.revenue += netSaleTotal;
    }

    return Array.from(byHour.entries()).map(([hour, data]) => ({
      hour,
      count: data.count,
      revenue: Math.round(data.revenue * 100) / 100,
    }));
  }

  async getStockAlerts(businessId: string) {
    const [products, business] = await Promise.all([
      this.prisma.product.findMany({
        where: { businessId, isActive: true, trackStock: true },
        include: { category: true },
      }),
      this.prisma.business.findUnique({
        where: { id: businessId },
        select: { warehousesEnabled: true },
      }),
    ]);

    const alerted = products
      .filter((p) => Number(p.stock) <= Number(p.minStock))
      .sort((a, b) => Number(a.stock) - Number(b.stock));

    if (!business?.warehousesEnabled || alerted.length === 0) {
      return alerted;
    }

    const otherMap = await loadOtherWarehousesStockMap(
      this.prisma,
      businessId,
      alerted.map((p) => p.id),
    );

    return alerted.map((p) => {
      const otherWarehouses = otherMap.get(p.id) || [];
      const otherWarehousesStock = this.round3Val(
        otherWarehouses.reduce((acc, w) => acc + w.quantity, 0),
      );
      const transferSuggestion = formatWarehouseTransferSuggestion(otherWarehouses);
      return {
        ...p,
        otherWarehousesStock,
        otherWarehouses,
        suggestedAction: otherWarehousesStock > 0 ? ('TRANSFER' as const) : ('PURCHASE' as const),
        transferSuggestion,
      };
    });
  }

  async getCashRegisters(businessId: string, from?: string, to?: string) {
    const where: any = { businessId, status: "CLOSED" };
    const dateRange = this.buildDateRange(from, to);
    if (Object.keys(dateRange).length) where.openedAt = dateRange;

    return this.prisma.cashRegister.findMany({
      where,
      include: { cashier: { select: { id: true, name: true } } },
      orderBy: { openedAt: "desc" },
      take: 100,
    });
  }

  async getCashMovements(businessId: string, from?: string, to?: string) {
    const where: any = { businessId };
    const dateRange = this.buildDateRange(from, to);
    if (Object.keys(dateRange).length) where.createdAt = dateRange;

    return this.prisma.cashMovement.findMany({
      where,
      include: {
        user: { select: { id: true, name: true } },
        cashRegister: { select: { id: true, openedAt: true } },
      },
      orderBy: { createdAt: "desc" },
      take: 200,
    });
  }

  resolveDateRange(period?: string, from?: string, to?: string) {
    const range = resolveBusinessDateRange({ period, from, to });
    return {
      current: {
        from: range.startDate,
        to: range.endDate,
        fromIso: range.fromIso,
        toIso: range.toIso,
      },
      previous: {
        from: range.previous?.startDate ?? range.startDate,
        to: range.previous?.endDate ?? range.endDate,
        fromIso: range.previous?.fromIso ?? range.fromIso,
        toIso: range.previous?.toIso ?? range.toIso,
      },
    };
  }

  async getOverview(businessId: string, period?: string, from?: string, to?: string) {
    const range = this.resolveDateRange(period, from, to);
    const summary = await this.getSalesSummary(businessId, undefined, range.current.fromIso, range.current.toIso);
    const prevSummary = await this.getSalesSummary(businessId, undefined, range.previous.fromIso, range.previous.toIso);
    const topProducts = await this.getTopProducts(businessId, undefined, range.current.fromIso, range.current.toIso, 5);
    const lowStockProducts = await this.getStockAlerts(businessId);

    const totalCash = summary.byPaymentMethod['EFECTIVO'] || 0;
    const totalCard = summary.byPaymentMethod['TARJETA'] || 0;
    const totalTransfer = summary.byPaymentMethod['TRANSFERENCIA'] || 0;

    const calcChange = (cur: number, prev: number): number | null => {
      if (prev <= 0) return null;
      return Math.round(((cur - prev) / prev) * 10000) / 100;
    };

    return {
      totalSales: summary.totalRevenue,
      salesCount: summary.totalSales,
      averageTicket: summary.averageTicket,
      totalCash,
      totalCard,
      totalTransfer,
      taxableSales: summary.taxableSales,
      exemptSales: summary.exemptSales,
      totalTax: summary.totalTax,
      topProducts: topProducts.map(p => ({
        productId: p.name,
        productName: p.name,
        quantity: p.quantity,
        revenue: p.revenue,
      })),
      lowStockProducts,
      summary,
      comparison: {
        previousPeriod: {
          from: range.previous.fromIso,
          to: range.previous.toIso,
        },
        totalSales: {
          current: summary.totalRevenue,
          previous: prevSummary.totalRevenue,
          changePercent: calcChange(summary.totalRevenue, prevSummary.totalRevenue),
        },
        salesCount: {
          current: summary.totalSales,
          previous: prevSummary.totalSales,
          changePercent: calcChange(summary.totalSales, prevSummary.totalSales),
        },
        averageTicket: {
          current: summary.averageTicket,
          previous: prevSummary.averageTicket,
          changePercent: calcChange(summary.averageTicket, prevSummary.averageTicket),
        },
      },
    };
  }

  async getCreditOverdue(businessId: string) {
    await this.ensureCarteraActive(businessId);
    const now = new Date();
    const accounts = await this.prisma.creditAccount.findMany({
      where: {
        businessId,
        status: { notIn: [CreditAccountStatus.PAID, CreditAccountStatus.CANCELLED] },
        dueDate: { lt: now },
      },
      include: {
        customer: true,
        sale: { select: { id: true, invoiceNumber: true, total: true, createdAt: true } },
        installments: {
          orderBy: { installmentNumber: 'asc' },
        },
      },
      orderBy: { dueDate: 'asc' },
    });

    const customerMap = new Map<string, any>();
    let totalOverdue = 0;

    for (const acc of accounts) {
      totalOverdue += acc.balance;
      const daysOverdue = Math.max(
        0,
        Math.floor((now.getTime() - new Date(acc.dueDate).getTime()) / (1000 * 60 * 60 * 24)),
      );

      const formattedInstallments = (acc.installments && acc.installments.length > 0)
        ? acc.installments.map((inst: any) => ({
            ...inst,
            amount: Number(inst.amount),
            paidAmount: Number(inst.paidAmount),
          }))
        : [
            {
              id: `virtual-${acc.id}`,
              creditAccountId: acc.id,
              installmentNumber: 1,
              dueDate: acc.dueDate,
              amount: Number(acc.originalAmount),
              paidAmount: Math.max(0, Math.round((Number(acc.originalAmount) - Number(acc.balance)) * 100) / 100),
              status: acc.status,
              paidAt: acc.status === 'PAID' ? acc.updatedAt : null,
            },
          ];

      if (!customerMap.has(acc.customerId)) {
        customerMap.set(acc.customerId, {
          customer: {
            id: acc.customer.id,
            name: acc.customer.name,
            phone: acc.customer.phone,
            ruc: acc.customer.ruc,
          },
          totalOverdue: 0,
          accountsCount: 0,
          accounts: [],
        });
      }

      const custEntry = customerMap.get(acc.customerId);
      custEntry.totalOverdue = Math.round((custEntry.totalOverdue + acc.balance) * 100) / 100;
      custEntry.accountsCount++;
      custEntry.accounts.push({
        id: acc.id,
        invoiceNumber: acc.sale.invoiceNumber,
        originalAmount: Number(acc.originalAmount),
        balance: Number(acc.balance),
        dueDate: acc.dueDate,
        daysOverdue,
        status: acc.status,
        installments: formattedInstallments,
      });
    }

    return {
      totalOverdue: Math.round(totalOverdue * 100) / 100,
      overdueAccountsCount: accounts.length,
      customersCount: customerMap.size,
      customers: Array.from(customerMap.values()),
    };
  }

  async getCreditSummary(
    businessId: string,
    filters?: {
      q?: string;
      onlyOverdue?: boolean;
      status?: string;
      sortBy?: 'debt' | 'days' | 'name';
      sortOrder?: 'asc' | 'desc';
      page?: number;
      limit?: number;
    },
  ) {
    await this.ensureCarteraActive(businessId);
    const now = new Date();
    const accounts = await this.prisma.creditAccount.findMany({
      where: {
        businessId,
        status: { notIn: [CreditAccountStatus.PAID, CreditAccountStatus.CANCELLED] },
      },
      include: {
        customer: true,
        sale: { select: { id: true, invoiceNumber: true, total: true, createdAt: true } },
        installments: {
          orderBy: { installmentNumber: 'asc' },
        },
      },
      orderBy: { dueDate: 'asc' },
    });

    let totalPortfolio = 0;
    let overduePortfolio = 0;
    let currentPortfolio = 0;
    const customerMap = new Map<string, any>();

    for (const acc of accounts) {
      totalPortfolio += acc.balance;
      const isOverdue = acc.status === CreditAccountStatus.OVERDUE || acc.dueDate < now;
      if (isOverdue) {
        overduePortfolio += acc.balance;
      } else {
        currentPortfolio += acc.balance;
      }

      const formattedInstallments = (acc.installments && acc.installments.length > 0)
        ? acc.installments.map((inst: any) => ({
            ...inst,
            amount: Number(inst.amount),
            paidAmount: Number(inst.paidAmount),
          }))
        : [
            {
              id: `virtual-${acc.id}`,
              creditAccountId: acc.id,
              installmentNumber: 1,
              dueDate: acc.dueDate,
              amount: Number(acc.originalAmount),
              paidAmount: Math.max(0, Math.round((Number(acc.originalAmount) - Number(acc.balance)) * 100) / 100),
              status: acc.status,
              paidAt: acc.status === 'PAID' ? acc.updatedAt : null,
            },
          ];

      if (!customerMap.has(acc.customerId)) {
        customerMap.set(acc.customerId, {
          customer: {
            id: acc.customer.id,
            name: acc.customer.name,
            phone: acc.customer.phone,
            ruc: acc.customer.ruc,
            creditLimit: acc.customer.creditLimit,
          },
          totalDebt: 0,
          overdueDebt: 0,
          currentDebt: 0,
          accountsCount: 0,
          hasOverdue: false,
          daysOverdue: 0,
          accounts: [],
        });
      }

      const custEntry = customerMap.get(acc.customerId);
      custEntry.totalDebt = Math.round((custEntry.totalDebt + acc.balance) * 100) / 100;
      if (isOverdue) {
        custEntry.overdueDebt = Math.round((custEntry.overdueDebt + acc.balance) * 100) / 100;
        custEntry.hasOverdue = true;
        const diffDays = Math.max(
          0,
          Math.floor((now.getTime() - new Date(acc.dueDate).getTime()) / (1000 * 60 * 60 * 24)),
        );
        if (diffDays > custEntry.daysOverdue) {
          custEntry.daysOverdue = diffDays;
        }
      } else {
        custEntry.currentDebt = Math.round((custEntry.currentDebt + acc.balance) * 100) / 100;
      }
      custEntry.accountsCount++;
      custEntry.accounts.push({
        id: acc.id,
        invoiceNumber: acc.sale.invoiceNumber,
        originalAmount: Number(acc.originalAmount),
        balance: Number(acc.balance),
        dueDate: acc.dueDate,
        isOverdue,
        status: acc.status,
        installments: formattedInstallments,
      });
    }

    let customerList = Array.from(customerMap.values());

    // Filtro por búsqueda (nombre, teléfono, RUC)
    if (filters?.q && filters.q.trim()) {
      const qLower = filters.q.toLowerCase().trim();
      customerList = customerList.filter((item) => {
        const nameMatch = item.customer?.name?.toLowerCase().includes(qLower);
        const phoneMatch = item.customer?.phone?.toLowerCase().includes(qLower);
        const rucMatch =
          item.customer?.ruc?.toLowerCase().includes(qLower) ||
          item.customer?.taxId?.toLowerCase().includes(qLower);
        return Boolean(nameMatch || phoneMatch || rucMatch);
      });
    }

    // Filtro por mora / estado
    if (filters?.onlyOverdue || filters?.status === 'OVERDUE') {
      customerList = customerList.filter((item) => item.hasOverdue);
    } else if (filters?.status === 'CURRENT') {
      customerList = customerList.filter((item) => !item.hasOverdue);
    }

    // Ordenamiento
    const sortBy = filters?.sortBy || 'debt';
    const sortAsc = filters?.sortOrder === 'asc';
    customerList.sort((a, b) => {
      let comparison = 0;
      if (sortBy === 'debt') {
        comparison = a.totalDebt - b.totalDebt;
      } else if (sortBy === 'days') {
        comparison = (a.daysOverdue || 0) - (b.daysOverdue || 0);
      } else if (sortBy === 'name') {
        comparison = (a.customer?.name || '').localeCompare(b.customer?.name || '');
      }
      return sortAsc ? comparison : -comparison;
    });

    const totalMatching = customerList.length;

    let paginatedCustomers = customerList;
    let page = filters?.page;
    let limit = filters?.limit;
    let totalPages = 1;

    if (page !== undefined || limit !== undefined) {
      page = Math.max(1, Number(page) || 1);
      limit = Math.min(100, Math.max(1, Number(limit) || 10));
      totalPages = Math.max(1, Math.ceil(totalMatching / limit));
      const skip = (page - 1) * limit;
      paginatedCustomers = customerList.slice(skip, skip + limit);
    }

    return {
      totalPortfolio: Math.round(totalPortfolio * 100) / 100,
      overduePortfolio: Math.round(overduePortfolio * 100) / 100,
      currentPortfolio: Math.round(currentPortfolio * 100) / 100,
      unpaidAccountsCount: accounts.length,
      customersCount: customerMap.size,
      breakdownByCustomer: paginatedCustomers,
      total: totalMatching,
      page: page || 1,
      limit: limit || totalMatching,
      totalPages,
    };
  }

  async getCreditSalesByProduct(businessId: string, from?: string, to?: string) {
    await this.ensureCarteraActive(businessId);
    const dateRange = this.buildDateRange(from, to);
    const where: any = {
      businessId,
      paymentMethod: PosPaymentMethod.CREDITO,
      status: { in: ['COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED'] },
    };
    if (Object.keys(dateRange).length > 0) {
      where.createdAt = dateRange;
    }

    const sales = await this.prisma.sale.findMany({
      where,
      include: {
        items: true,
        customer: { select: { id: true, name: true, phone: true } },
        creditAccount: { select: { id: true, balance: true, status: true, dueDate: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    const productMap = new Map<string, { productId: string | null; productName: string; barcode: string | null; quantity: number; revenue: number; salesCount: number }>();
    let totalRevenue = 0;
    let totalQuantity = 0;

    for (const sale of sales) {
      for (const item of sale.items) {
        const netQty = Math.max(0, item.quantity - (item.returnedQty || 0));
        if (netQty <= 0) continue;

        const key = item.productId || item.productName;
        const unitEffective = item.quantity > 0 ? (item.subtotal / item.quantity) : item.unitPrice;
        const itemRevenue = unitEffective * netQty;
        totalRevenue += itemRevenue;
        totalQuantity += netQty;

        if (!productMap.has(key)) {
          productMap.set(key, {
            productId: item.productId,
            productName: item.productName,
            barcode: item.barcode,
            quantity: 0,
            revenue: 0,
            salesCount: 0,
          });
        }

        const prodEntry = productMap.get(key)!;
        prodEntry.quantity = Math.round((prodEntry.quantity + netQty) * 100) / 100;
        prodEntry.revenue = Math.round((prodEntry.revenue + itemRevenue) * 100) / 100;
        prodEntry.salesCount++;
      }
    }

    const sortedProducts = Array.from(productMap.values()).sort((a, b) => b.revenue - a.revenue);

    return {
      from: from || null,
      to: to || null,
      totalSalesCount: sales.length,
      totalRevenue: Math.round(totalRevenue * 100) / 100,
      totalQuantity: Math.round(totalQuantity * 100) / 100,
      products: sortedProducts,
    };
  }

  async getProfit(businessId: string, period?: string, from?: string, to?: string, staffId?: string) {
    const range = this.resolveDateRange(period, from, to);
    const startDate = range.current.from;
    const endDate = range.current.to;
    const staffFilterSql = staffId
      ? Prisma.sql`AND COALESCE(s."sellerId", s."cashierId") = ${staffId}`
      : Prisma.empty;

    const SOURCES = ['PRODUCT', 'PRODUCT_COST', 'RECIPE', 'PURCHASE', 'LABOR', 'BATCH', 'UNKNOWN'] as const;
    const r2 = (n: any) => Math.round((Number(n) || 0) * 100) / 100;

    const computeProfitMetrics = async (fromDt: Date, toDt: Date) => {
      const [rows, deliveryRow, pedidosYaSales] = await Promise.all([
        this.prisma.$queryRaw<any[]>`
          WITH RECURSIVE ${this.getCostResolutionSql(businessId)},
          ${this.getProfitItemsSql(businessId, fromDt, toDt, staffId)}
          SELECT
            cost_source AS source,
            COALESCE(SUM(line_revenue), 0)::float AS revenue,
            COALESCE(SUM(unit_cost * net_qty), 0)::float AS cost,
            COUNT(*) FILTER (WHERE NOT is_orphan)::int AS lines,
            COALESCE(SUM(line_revenue) FILTER (WHERE is_orphan), 0)::float AS "orphanRevenue"
          FROM item_sales
          WHERE net_qty > 0
          GROUP BY cost_source;
        `,
        this.prisma.$queryRaw<any[]>`
          SELECT
            COALESCE(SUM(
              CASE
                WHEN s."taxModel" = 'PER_LINE' THEN
                  GREATEST(0, i.subtotal - COALESCE(i."manualDiscountShare", 0))
                  * (CASE WHEN i.quantity > 0 THEN GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)) / i.quantity ELSE 0 END)
                ELSE
                  ((CASE WHEN i.quantity > 0 THEN i.subtotal / i.quantity ELSE i."unitPrice" END) * GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)))
                  * (CASE WHEN s.subtotal > 0 THEN (1 - (s."discountAmount" / s.subtotal)) ELSE 1 END)
              END
            ), 0)::float AS delivery_revenue
          FROM pos_sale_items i
          JOIN pos_sales s ON s.id = i."saleId"
          WHERE s."businessId" = ${businessId}
            AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
            AND (s."createdAt" AT TIME ZONE 'UTC') >= ${fromDt} AND (s."createdAt" AT TIME ZONE 'UTC') <= ${toDt}
            ${staffFilterSql}
            AND i."productId" IS NULL
            AND (LOWER(i."productName") LIKE '%envío%' OR LOWER(i."productName") LIKE '%envio%' OR LOWER(i."productName") LIKE '%domicilio%');
        `,
        this.prisma.sale.findMany({
          where: {
            businessId,
            channel: 'PEDIDOSYA',
            status: { in: ['COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED'] },
            createdAt: { gte: fromDt, lte: toDt },
            ...(staffId
              ? { AND: [{ OR: [{ sellerId: staffId }, { sellerId: null, cashierId: staffId }] }] }
              : {}),
          },
          select: {
            id: true,
            total: true,
            pedidosYaCommissionPct: true,
            pedidosYaTaxPct: true,
            returns: {
              select: {
                refundAmount: true,
              },
            },
          },
        }),
      ]);

      const deliveryRevenue = r2(deliveryRow[0]?.delivery_revenue || 0);

      let pedidosYaCommission = 0;
      let pedidosYaTax = 0;
      for (const s of pedidosYaSales) {
        const fees = this.calculatePedidosYaOrderFees(s);
        pedidosYaCommission += fees.commission;
        pedidosYaTax += fees.tax;
      }
      pedidosYaCommission = r2(pedidosYaCommission);
      pedidosYaTax = r2(pedidosYaTax);
      const channelFeesTotal = r2(pedidosYaCommission + pedidosYaTax);
      const channelFees = {
        pedidosYaCommission,
        pedidosYaTax,
        total: channelFeesTotal,
      };

      const bySource: Record<string, { revenue: number; cost: number; lines: number }> = {};
      for (const s of SOURCES) bySource[s] = { revenue: 0, cost: 0, lines: 0 };
      let uncategorizedRevenue = 0;
      for (const r of rows) {
        if (!bySource[r.source]) continue;
        bySource[r.source] = { revenue: r2(r.revenue), cost: r2(r.cost), lines: r.lines };
        uncategorizedRevenue += r.orphanRevenue || 0;
      }

      const covered = ['PRODUCT', 'PRODUCT_COST', 'RECIPE', 'PURCHASE', 'LABOR', 'BATCH'];
      const totalRevenue = r2(SOURCES.reduce((a, s) => a + bySource[s].revenue, 0));
      const coveredRevenue = r2(covered.reduce((a, s) => a + bySource[s].revenue, 0));
      const uncoveredRevenue = r2(bySource.UNKNOWN.revenue);
      const laborRevenue = bySource.LABOR.revenue;
      const coveragePercent = totalRevenue > 0
        ? Math.round((coveredRevenue / totalRevenue) * 10000) / 100
        : 0;

      let totalCost: number | null = null;
      let estimatedProfit: number | null = null;
      let marginPercent: number | null = null;

      if (coveredRevenue > 0) {
        totalCost = r2(covered.reduce((a, s) => a + bySource[s].cost, 0));
        estimatedProfit = r2(coveredRevenue - totalCost - channelFees.total);
        marginPercent = Math.round(((coveredRevenue - totalCost - channelFees.total) / coveredRevenue) * 10000) / 100;
      }

      return {
        totalRevenue,
        coveredRevenue,
        uncoveredRevenue,
        laborRevenue,
        coveragePercent,
        totalCost,
        estimatedProfit,
        marginPercent,
        bySource,
        uncategorizedRevenue: r2(uncategorizedRevenue),
        deliveryRevenue,
        channelFees,
      };
    };

    const currentMetrics = await computeProfitMetrics(startDate, endDate);

    const missing: any[] = await this.prisma.$queryRaw`
      WITH RECURSIVE ${this.getCostResolutionSql(businessId)},
      ${this.getProfitItemsSql(businessId, startDate, endDate, staffId)}
      SELECT
        product_id AS id,
        product_name AS name,
        SUM(net_qty)::float AS "quantitySold",
        SUM(line_revenue)::float AS "totalSold"
      FROM item_sales
      WHERE cost_source = 'UNKNOWN' AND net_qty > 0 AND NOT is_orphan
      GROUP BY product_id, product_name
      ORDER BY "totalSold" DESC;
    `;


    const prevMetrics = await computeProfitMetrics(range.previous.from, range.previous.to);

    const calcChange = (curr: number | null, prev: number | null): number | null => {
      if (curr === null || prev === null || prev === 0) return null;
      return Math.round(((curr - prev) / Math.abs(prev)) * 10000) / 100;
    };

    return {
      period: { from: range.current.fromIso, to: range.current.toIso },
      totalRevenue: currentMetrics.totalRevenue,
      coveredRevenue: currentMetrics.coveredRevenue,
      uncoveredRevenue: currentMetrics.uncoveredRevenue,
      coveragePercent: currentMetrics.coveragePercent,
      totalCost: currentMetrics.totalCost,
      estimatedProfit: currentMetrics.estimatedProfit,
      marginPercent: currentMetrics.marginPercent,
      laborRevenue: currentMetrics.laborRevenue,
      bySource: currentMetrics.bySource,
      uncategorizedRevenue: currentMetrics.uncategorizedRevenue,
      deliveryRevenue: currentMetrics.deliveryRevenue,
      channelFees: currentMetrics.channelFees,
      missingCostCount: missing.length,
      missingCostProducts: missing.slice(0, 10).map(m => ({
        id: m.id,
        name: m.name,
        quantitySold: Math.round(m.quantitySold * 100) / 100,
        totalSold: Math.round(m.totalSold * 100) / 100,
      })),
      comparison: {
        previousPeriod: { from: range.previous.fromIso, to: range.previous.toIso },
        totalRevenue: {
          current: currentMetrics.totalRevenue,
          previous: prevMetrics.totalRevenue,
          changePercent: calcChange(currentMetrics.totalRevenue, prevMetrics.totalRevenue),
        },
        coveredRevenue: {
          current: currentMetrics.coveredRevenue,
          previous: prevMetrics.coveredRevenue,
          changePercent: calcChange(currentMetrics.coveredRevenue, prevMetrics.coveredRevenue),
        },
        totalCost: {
          current: currentMetrics.totalCost,
          previous: prevMetrics.totalCost,
          changePercent: calcChange(currentMetrics.totalCost, prevMetrics.totalCost),
        },
        estimatedProfit: {
          current: currentMetrics.estimatedProfit,
          previous: prevMetrics.estimatedProfit,
          changePercent: calcChange(currentMetrics.estimatedProfit, prevMetrics.estimatedProfit),
        },
        marginPercent: {
          current: currentMetrics.marginPercent,
          previous: prevMetrics.marginPercent,
          changePercent: currentMetrics.marginPercent !== null && prevMetrics.marginPercent !== null
            ? Math.round((currentMetrics.marginPercent - prevMetrics.marginPercent) * 100) / 100
            : null,
        },
      },
    };
  }

  private async computeExpensesAgg(businessId: string, fromDt: Date, toDt: Date) {
    const expenses = await this.prisma.expense.findMany({
      where: {
        businessId,
        isVoided: false,
        expenseDate: {
          gte: fromDt,
          lte: toDt,
        },
      },
      include: {
        category: true,
      },
    });

    const catMap = new Map<string, { categoryId: string; category: string; amount: number }>();
    let total = 0;

    for (const e of expenses) {
      const amt = Number(e.amount);
      total += amt;
      const catId = e.categoryId;
      const catName = e.category?.name || 'Varios';
      const existing = catMap.get(catId);
      if (existing) {
        existing.amount += amt;
      } else {
        catMap.set(catId, { categoryId: catId, category: catName, amount: amt });
      }
    }

    const r2 = (n: any) => Math.round((Number(n) || 0) * 100) / 100;
    const totalExpenses = r2(total);
    const byCategory = Array.from(catMap.values())
      .map((c) => ({
        categoryId: c.categoryId,
        category: c.category,
        amount: r2(c.amount),
        percent: totalExpenses > 0 ? Math.round((c.amount / totalExpenses) * 10000) / 100 : 0,
      }))
      .sort((a, b) => b.amount - a.amount);

    return {
      total: totalExpenses,
      byCategory,
    };
  }

  async getProfitSummary(
    businessId: string,
    period?: string,
    from?: string,
    to?: string,
    staffId?: string,
  ) {
    const range = this.resolveDateRange(period, from, to);
    const startDate = range.current.from;
    const endDate = range.current.to;
    const r2 = (n: any) => Math.round((Number(n) || 0) * 100) / 100;
    const d = (n: any) => new Prisma.Decimal(n || 0);
    const d2 = (x: Prisma.Decimal) =>
      x.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toNumber();

    const bizConfig = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { pedidosYaChannelEnabled: true, deliveryTaxable: true, taxEnabled: true },
    });
    const pedidosYaEnabled = Boolean(bizConfig?.pedidosYaChannelEnabled);
    const isDeliveryTaxable = bizConfig?.deliveryTaxable ?? Boolean(bizConfig?.taxEnabled);

    const computePeriod = async (fromDt: Date, toDt: Date) => {
      const [channelRows, pyFees, deliv] = await Promise.all([
        this.prisma.$queryRaw<any[]>`
          WITH RECURSIVE ${this.getCostResolutionSql(businessId)},
          ${this.getProfitItemsSql(businessId, fromDt, toDt, staffId)}
          SELECT
            (channel = 'PEDIDOSYA') AS is_pedidosya,
            COUNT(DISTINCT sale_id)::int AS receipts,
            COALESCE(SUM(line_revenue), 0)::float AS sales,
            COALESCE(SUM(line_discount), 0)::float AS discounts,
            COALESCE(SUM(CASE WHEN cost_source != 'UNKNOWN' THEN line_revenue ELSE 0 END), 0)::float AS covered_sales,
            COALESCE(SUM(CASE WHEN cost_source = 'UNKNOWN' THEN line_revenue ELSE 0 END), 0)::float AS uncovered_sales,
            COALESCE(SUM(CASE WHEN cost_source != 'UNKNOWN' THEN unit_cost * net_qty ELSE 0 END), 0)::float AS cost,
            COUNT(*)::int AS total_lines,
            COALESCE(SUM(CASE WHEN is_historical THEN 1 ELSE 0 END), 0)::int AS historical_lines,
            COALESCE(SUM(CASE WHEN is_historical THEN line_revenue ELSE 0 END), 0)::float AS historical_sales
          FROM item_sales
          WHERE net_qty > 0
          GROUP BY (channel = 'PEDIDOSYA');
        `,
        this.aggregatePedidosYaFees(businessId, fromDt, toDt, staffId),
        this.computeDeliveryRevenueDetails(businessId, fromDt, toDt, isDeliveryTaxable, staffId),
      ]);

      const ownRaw = channelRows.find((row) => !row.is_pedidosya);
      const pyRaw = channelRows.find((row) => Boolean(row.is_pedidosya));

      let receipts = 0;
      let totalLines = 0;
      let historicalLines = 0;
      let discounts = new Prisma.Decimal(0);
      let uncoveredSum = new Prisma.Decimal(0);
      let historicalSalesSum = new Prisma.Decimal(0);
      for (const row of channelRows) {
        receipts += Number(row.receipts || 0);
        totalLines += Number(row.total_lines || 0);
        historicalLines += Number(row.historical_lines || 0);
        discounts = discounts.plus(d(row.discounts));
        uncoveredSum = uncoveredSum.plus(d(row.uncovered_sales));
        historicalSalesSum = historicalSalesSum.plus(d(row.historical_sales));
      }

      const ownSalesDec = d(ownRaw?.sales);
      const ownCoveredDec = d(ownRaw?.covered_sales);
      const ownCostDec = d(ownRaw?.cost);
      const ownSalesNum = d2(ownSalesDec);
      const ownCoveredNum = d2(ownCoveredDec);
      const ownCostNum = d2(ownCostDec);
      const ownUncoveredNum = Math.max(0, r2(ownSalesNum - ownCoveredNum));
      const ownZeroCoverage = ownSalesNum > 0 && ownCoveredNum === 0;
      const ownProductProfit = ownZeroCoverage
        ? null
        : ownSalesNum === 0 && ownCoveredNum === 0
          ? 0
          : d2(ownCoveredDec.minus(ownCostDec));
      const ownMarginPercent =
        ownProductProfit !== null && ownCoveredDec.gt(0)
          ? d2(d(ownProductProfit).div(ownCoveredDec).mul(100))
          : null;

      const ownCol = {
        sales: ownSalesNum,
        coveredSales: ownCoveredNum,
        uncoveredSales: ownUncoveredNum,
        cost: ownCostNum,
        channelFees: null as null | { commission: number; tax: number; total: number },
        netSales: ownSalesNum,
        productProfit: ownProductProfit,
        marginPercent: ownMarginPercent,
      };

      const pySalesDec = d(pyRaw?.sales);
      const pyCoveredDec = d(pyRaw?.covered_sales);
      const pyCostDec = d(pyRaw?.cost);
      const pySalesNum = d2(pySalesDec);
      const pyCoveredNum = d2(pyCoveredDec);
      const pyCostNum = d2(pyCostDec);
      const pyCommNum = d2(pyFees.commission);
      const pyTaxNum = d2(pyFees.tax);
      const pyFeesTotalDec = d(pyCommNum).plus(d(pyTaxNum));
      const pyFeesTotalNum = d2(pyFeesTotalDec);

      const includePedidosYa =
        pedidosYaEnabled || pySalesNum > 0 || pyFees.hasOrders || pyFeesTotalNum > 0;

      let pyCol: typeof ownCol | null = null;
      let pyCoveredNetDec = new Prisma.Decimal(0);

      if (includePedidosYa) {
        const pyUncoveredNum = Math.max(0, r2(pySalesNum - pyCoveredNum));
        const pyNetSalesNum = d2(pySalesDec.minus(pyFeesTotalDec));
        const pyFeesCoveredDec = pySalesDec.gt(0)
          ? pyFeesTotalDec.mul(pyCoveredDec).div(pySalesDec)
          : new Prisma.Decimal(0);
        pyCoveredNetDec = pyCoveredDec.minus(pyFeesCoveredDec);
        const pyZeroCoverage = pySalesNum > 0 && pyCoveredNum === 0;
        const pyProductProfit = pyZeroCoverage
          ? null
          : pySalesNum === 0 && pyCoveredNum === 0
            ? 0
            : d2(pyCoveredNetDec.minus(pyCostDec));
        const pyMarginPercent =
          pyProductProfit !== null && pyCoveredNetDec.gt(0)
            ? d2(d(pyProductProfit).div(pyCoveredNetDec).mul(100))
            : null;

        pyCol = {
          sales: pySalesNum,
          coveredSales: pyCoveredNum,
          uncoveredSales: pyUncoveredNum,
          cost: pyCostNum,
          channelFees: {
            commission: pyCommNum,
            tax: pyTaxNum,
            total: pyFeesTotalNum,
          },
          netSales: pyNetSalesNum,
          productProfit: pyProductProfit,
          marginPercent: pyMarginPercent,
        };
      }

      const totalSalesNum = pyCol ? r2(ownCol.sales + pyCol.sales) : ownCol.sales;
      const totalCoveredNum = pyCol
        ? r2(ownCol.coveredSales + pyCol.coveredSales)
        : ownCol.coveredSales;
      const totalUncoveredNum = pyCol
        ? r2(ownCol.uncoveredSales + pyCol.uncoveredSales)
        : ownCol.uncoveredSales;
      const totalCostNum = pyCol ? r2(ownCol.cost + pyCol.cost) : ownCol.cost;
      const totalNetSalesNum = pyCol ? r2(ownCol.netSales + pyCol.netSales) : ownCol.netSales;
      const totalZeroCoverage = totalSalesNum > 0 && totalCoveredNum === 0;
      const totalProductProfit = totalZeroCoverage
        ? null
        : pyCol
          ? r2((ownCol.productProfit ?? 0) + (pyCol.productProfit ?? 0))
          : ownCol.productProfit;
      const totalCoveredNetDec = pyCol
        ? (ownCol.productProfit !== null ? ownCoveredDec : new Prisma.Decimal(0)).plus(
            pyCol.productProfit !== null ? pyCoveredNetDec : new Prisma.Decimal(0),
          )
        : ownCoveredDec;
      const totalMarginPercent =
        totalProductProfit !== null && totalCoveredNetDec.gt(0)
          ? d2(d(totalProductProfit).div(totalCoveredNetDec).mul(100))
          : null;

      const totalCol = {
        sales: totalSalesNum,
        coveredSales: totalCoveredNum,
        uncoveredSales: totalUncoveredNum,
        cost: totalCostNum,
        channelFees: pyCol ? pyCol.channelFees : null,
        netSales: totalNetSalesNum,
        productProfit: totalProductProfit,
        marginPercent: totalMarginPercent,
      };

      const deliveryRevenue = d2(deliv.total);
      const totalProfit =
        totalCol.productProfit === null ? null : r2(totalCol.productProfit + deliveryRevenue);

      const sales = totalCol.sales;
      const historicalSales = d2(historicalSalesSum);

      let costBasis: 'HISTORICAL' | 'CURRENT' | 'MIXED' = 'HISTORICAL';
      let historicalSharePercent = 100;
      let costBasisNote = 'Se calcula con el costo que tenía cada producto al venderse.';

      if (totalLines === 0 || historicalLines === totalLines) {
        costBasis = 'HISTORICAL';
        historicalSharePercent = 100;
        costBasisNote = 'Se calcula con el costo que tenía cada producto al venderse.';
      } else if (historicalLines === 0) {
        costBasis = 'CURRENT';
        historicalSharePercent = 0;
        costBasisNote = 'Se calcula con el costo actual de cada producto.';
      } else {
        costBasis = 'MIXED';
        historicalSharePercent =
          sales > 0 ? Math.round((historicalSales / sales) * 10000) / 100 : 0;
        costBasisNote =
          'Parte de las ventas de este período es anterior al registro del costo y se calcula con el costo actual.';
      }

      return {
        totals: {
          sales: totalCol.sales,
          coveredSales: totalCol.coveredSales,
          cost: totalCol.cost,
          grossProfit: totalCol.productProfit,
          marginPercent: totalCol.marginPercent,
          discounts: d2(discounts),
          receipts,
          uncoveredRevenue: d2(uncoveredSum),
          deliveryRevenue,
          totalProfit,
        },
        channelSummary: {
          own: ownCol,
          pedidosYa: pyCol,
          total: totalCol,
          deliveryRevenue,
          totalProfit,
        },
        pyFees,
        deliv,
        costBasis,
        historicalSharePercent,
        costBasisNote,
      };
    };

    const [
      currentPeriod,
      prevPeriod,
      daysRaw,
      hoursRaw,
      categoriesRaw,
      customersRaw,
      productsRaw,
      hasCartera,
    ] = await Promise.all([
      computePeriod(startDate, endDate),
      computePeriod(range.previous.from, range.previous.to),
      // byDay (split OWN vs PEDIDOSYA)
      this.prisma.$queryRaw<any[]>`
        WITH RECURSIVE ${this.getCostResolutionSql(businessId)},
        ${this.getProfitItemsSql(businessId, startDate, endDate, staffId)}
        SELECT
          sale_date_local::text AS date,
          (channel = 'PEDIDOSYA') AS is_pedidosya,
          COALESCE(SUM(line_revenue), 0)::float AS sales,
          COALESCE(SUM(CASE WHEN cost_source != 'UNKNOWN' THEN unit_cost * net_qty ELSE 0 END), 0)::float AS cost,
          COALESCE(SUM(CASE WHEN cost_source != 'UNKNOWN' THEN line_revenue ELSE 0 END), 0)::float AS covered_sales
        FROM item_sales
        WHERE net_qty > 0
        GROUP BY sale_date_local, (channel = 'PEDIDOSYA')
        ORDER BY sale_date_local ASC;
      `,
      // byHour (split OWN vs PEDIDOSYA)
      this.prisma.$queryRaw<any[]>`
        WITH RECURSIVE ${this.getCostResolutionSql(businessId)},
        ${this.getProfitItemsSql(businessId, startDate, endDate, staffId)}
        SELECT
          sale_hour_local AS hour,
          (channel = 'PEDIDOSYA') AS is_pedidosya,
          COALESCE(SUM(line_revenue), 0)::float AS sales,
          COALESCE(SUM(CASE WHEN cost_source != 'UNKNOWN' THEN unit_cost * net_qty ELSE 0 END), 0)::float AS cost,
          COALESCE(SUM(CASE WHEN cost_source != 'UNKNOWN' THEN line_revenue ELSE 0 END), 0)::float AS covered_sales
        FROM item_sales
        WHERE net_qty > 0
        GROUP BY sale_hour_local, (channel = 'PEDIDOSYA')
        ORDER BY sale_hour_local ASC;
      `,
      // byCategory
      this.prisma.$queryRaw<any[]>`
        WITH RECURSIVE ${this.getCostResolutionSql(businessId)},
        ${this.getProfitItemsSql(businessId, startDate, endDate, staffId)}
        SELECT
          category_id AS "categoryId",
          COALESCE(category_name, 'Sin categoría') AS name,
          COALESCE(SUM(line_revenue), 0)::float AS sales,
          COALESCE(SUM(CASE WHEN cost_source != 'UNKNOWN' THEN unit_cost * net_qty ELSE 0 END), 0)::float AS cost,
          COALESCE(SUM(CASE WHEN cost_source != 'UNKNOWN' THEN line_revenue - (unit_cost * net_qty) ELSE 0 END), 0)::float AS profit,
          COALESCE(SUM(CASE WHEN cost_source != 'UNKNOWN' THEN line_revenue ELSE 0 END), 0)::float AS covered_sales
        FROM item_sales
        WHERE net_qty > 0
        GROUP BY category_id, COALESCE(category_name, 'Sin categoría')
        ORDER BY profit DESC, sales DESC;
      `,
      // byCustomer
      this.prisma.$queryRaw<any[]>`
        WITH RECURSIVE ${this.getCostResolutionSql(businessId)},
        ${this.getProfitItemsSql(businessId, startDate, endDate, staffId)}
        SELECT
          customer_id AS "customerId",
          customer_name AS name,
          COUNT(DISTINCT sale_id)::int AS receipts,
          COALESCE(SUM(line_revenue), 0)::float AS sales,
          COALESCE(SUM(CASE WHEN cost_source != 'UNKNOWN' THEN line_revenue - (unit_cost * net_qty) ELSE 0 END), 0)::float AS profit
        FROM item_sales
        WHERE net_qty > 0
        GROUP BY customer_id, customer_name;
      `,
      // products for alerts
      this.prisma.$queryRaw<any[]>`
        WITH RECURSIVE ${this.getCostResolutionSql(businessId)},
        ${this.getProfitItemsSql(businessId, startDate, endDate, staffId)}
        SELECT
          product_id AS "productId",
          (ARRAY_AGG(product_name ORDER BY sale_created_at DESC))[1] AS name,
          cost_source,
          COALESCE(SUM(line_revenue), 0)::float AS sales,
          COALESCE(SUM(unit_cost * net_qty), 0)::float AS cost,
          COALESCE(SUM(line_revenue - (unit_cost * net_qty)), 0)::float AS profit
        FROM item_sales
        WHERE net_qty > 0 AND NOT is_orphan
        GROUP BY product_id, cost_source;
      `,
      this.businessProductsService.isActive(businessId, BusinessProductType.CARTERA_COBRO),
    ]);

    const currentTotals = currentPeriod.totals;
    const prevTotals = prevPeriod.totals;

    const previous =
      prevTotals.receipts === 0 && prevTotals.sales === 0 && prevTotals.deliveryRevenue === 0
        ? null
        : prevTotals;

    let expenses: any = null;
    let netProfit: number | null = null;
    if (hasCartera && !staffId) {
      const expData = await this.computeExpensesAgg(businessId, startDate, endDate);
      expenses = expData;
      netProfit =
        currentTotals.totalProfit !== null
          ? r2(currentTotals.totalProfit - expData.total)
          : null;
    } else if (staffId) {
      netProfit = currentTotals.totalProfit;
    }

    const netProfitNote =
      currentTotals.uncoveredRevenue > 0
        ? 'La utilidad neta no incluye la ganancia de las ventas sin costo registrado.'
        : null;

    const fromDay = formatDateInTimezone(startDate, 'America/Managua');
    const toDay = formatDateInTimezone(endDate, 'America/Managua');
    const isSingleDay = fromDay === toDay;

    const computeBucketMetrics = (
      ownRow: any,
      pyRow: any,
      pyFeesBucket: Prisma.Decimal,
      delivBucket: Prisma.Decimal,
    ) => {
      const ownS = d(ownRow?.sales);
      const ownCov = d(ownRow?.covered_sales);
      const ownC = d(ownRow?.cost);
      const pyS = d(pyRow?.sales);
      const pyCov = d(pyRow?.covered_sales);
      const pyC = d(pyRow?.cost);

      const s = d2(ownS.plus(pyS));
      const cov = d2(ownCov.plus(pyCov));
      const c = d2(ownC.plus(pyC));

      const pyFeesCovered = pyS.gt(0)
        ? pyFeesBucket.mul(pyCov).div(pyS)
        : new Prisma.Decimal(0);
      const prodProfitDec = ownCov.minus(ownC).plus(pyCov.minus(pyC).minus(pyFeesCovered));
      const p = d2(prodProfitDec.plus(delivBucket));
      const covNet = ownCov.plus(pyCov).minus(pyFeesCovered);
      const m =
        cov > 0 && covNet.gt(0)
          ? d2(d(d2(prodProfitDec)).div(covNet).mul(100))
          : null;

      return { sales: s, coveredSales: cov, cost: c, profit: p, marginPercent: m };
    };

    const reconcileBucketProfits = <T extends { sales: number; coveredSales: number; profit: number }>(
      buckets: T[],
    ) => {
      if (currentTotals.totalProfit === null || buckets.length === 0) return;
      const sumBuckets = buckets.reduce((acc, b) => acc.plus(b.profit), new Prisma.Decimal(0));
      const diff = d(currentTotals.totalProfit)
        .minus(sumBuckets)
        .toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP);
      if (diff.isZero()) return;
      let targetIdx = 0;
      for (let i = 1; i < buckets.length; i++) {
        if (
          buckets[i].coveredSales > buckets[targetIdx].coveredSales ||
          (buckets[i].coveredSales === buckets[targetIdx].coveredSales &&
            buckets[i].sales > buckets[targetIdx].sales)
        ) {
          targetIdx = i;
        }
      }
      buckets[targetIdx].profit = d2(d(buckets[targetIdx].profit).plus(diff));
    };

    // Build byDay
    const dayOwnMap = new Map<string, any>();
    const dayPyMap = new Map<string, any>();
    for (const r of daysRaw) {
      if (r.is_pedidosya) dayPyMap.set(r.date, r);
      else dayOwnMap.set(r.date, r);
    }
    const byDay: Array<{
      date: string;
      sales: number;
      coveredSales: number;
      cost: number;
      profit: number;
      marginPercent: number | null;
    }> = [];
    let curDay = fromDay;
    while (curDay <= toDay) {
      const m = computeBucketMetrics(
        dayOwnMap.get(curDay),
        dayPyMap.get(curDay),
        currentPeriod.pyFees.byDay.get(curDay) || new Prisma.Decimal(0),
        currentPeriod.deliv.byDay.get(curDay) || new Prisma.Decimal(0),
      );
      byDay.push({ date: curDay, ...m });
      const [y, mth, dayNum] = curDay.split('-').map(Number);
      const nextDt = new Date(Date.UTC(y, mth - 1, dayNum + 1));
      curDay = nextDt.toISOString().slice(0, 10);
    }
    reconcileBucketProfits(byDay);

    // Build byHour (if single day)
    let byHour: Array<{
      hour: number;
      date: string;
      sales: number;
      coveredSales: number;
      cost: number;
      profit: number;
      marginPercent: number | null;
    }> | undefined;
    if (isSingleDay) {
      const hourOwnMap = new Map<number, any>();
      const hourPyMap = new Map<number, any>();
      for (const r of hoursRaw) {
        const h = Number(r.hour);
        if (r.is_pedidosya) hourPyMap.set(h, r);
        else hourOwnMap.set(h, r);
      }
      byHour = [];
      for (let h = 0; h < 24; h++) {
        const m = computeBucketMetrics(
          hourOwnMap.get(h),
          hourPyMap.get(h),
          currentPeriod.pyFees.byHour.get(h) || new Prisma.Decimal(0),
          currentPeriod.deliv.byHour.get(h) || new Prisma.Decimal(0),
        );
        byHour.push({
          hour: h,
          date: `${String(h).padStart(2, '0')}:00`,
          ...m,
        });
      }
      reconcileBucketProfits(byHour);
    }

    // bestDay
    let bestDay: { date: string; profit: number } | null = null;
    for (const d of byDay) {
      if (!bestDay || d.profit > bestDay.profit) {
        bestDay = { date: d.date, profit: d.profit };
      }
    }
    if (bestDay && byDay.every((d) => d.sales === 0)) {
      bestDay = null;
    }

    // byCategory
    const sumPositiveCategoryProfits = categoriesRaw
      .map((r) => r2(r.profit))
      .filter((p) => p > 0)
      .reduce((sum, p) => sum + p, 0);

    const byCategory = categoriesRaw.map((r) => {
      const s = r2(r.sales);
      const cov = r2(r.covered_sales);
      const c = r2(r.cost);
      const p = r2(r.profit);
      const m = cov > 0 ? Math.round((p / cov) * 10000) / 100 : null;

      const salesSharePercent = currentTotals.sales > 0
        ? Math.round((s / currentTotals.sales) * 10000) / 100
        : 0;

      let sharePercent: number | null = null;
      if (currentTotals.grossProfit > 0 && p > 0 && sumPositiveCategoryProfits > 0) {
        sharePercent = Math.round((p / sumPositiveCategoryProfits) * 10000) / 100;
      }

      return {
        categoryId: r.categoryId || null,
        name: r.name,
        sales: s,
        coveredSales: cov,
        cost: c,
        profit: p,
        marginPercent: m,
        salesSharePercent,
        sharePercent,
      };
    });

    // byCustomer & counterSales
    const customersWithId = customersRaw.filter((r) => r.customerId !== null);
    const counterRaw = customersRaw.filter((r) => r.customerId === null);
    customersWithId.sort((a, b) => b.profit - a.profit);
    const byCustomer = customersWithId.slice(0, 10).map((c) => ({
      customerId: c.customerId,
      name: c.name,
      receipts: c.receipts,
      sales: r2(c.sales),
      profit: r2(c.profit),
    }));

    const counterSales = {
      receipts: counterRaw.reduce((sum, c) => sum + c.receipts, 0),
      sales: r2(counterRaw.reduce((sum, c) => sum + c.sales, 0)),
      profit: r2(counterRaw.reduce((sum, c) => sum + c.profit, 0)),
    };

    // alerts
    const lossItems = productsRaw.filter((p) => p.cost_source !== 'UNKNOWN' && p.profit < -0.001);
    const lowMarginItems = productsRaw.filter(
      (p) =>
        p.cost_source !== 'UNKNOWN' &&
        p.profit >= -0.001 &&
        p.sales > 0 &&
        p.profit / p.sales < 0.10,
    );
    const missingCostItems = productsRaw.filter((p) => p.cost_source === 'UNKNOWN');
    missingCostItems.sort((a, b) => b.sales - a.sales);

    const alerts = {
      lossProducts: {
        count: lossItems.length,
        lossAmount: r2(Math.abs(lossItems.reduce((sum, i) => sum + i.profit, 0))),
      },
      lowMarginProducts: {
        count: lowMarginItems.length,
      },
      missingCost: {
        count: missingCostItems.length,
        revenue: r2(missingCostItems.reduce((sum, i) => sum + i.sales, 0)),
        products: missingCostItems.slice(0, 10).map((p) => ({
          productId: p.productId,
          name: p.name,
        })),
      },
    };

    return {
      period: { from: range.current.fromIso, to: range.current.toIso },
      previousPeriod: { from: range.previous.fromIso, to: range.previous.toIso },
      staffId: staffId || null,
      totals: currentTotals,
      channelSummary: currentPeriod.channelSummary,
      previous,
      costBasis: currentPeriod.costBasis,
      historicalSharePercent: currentPeriod.historicalSharePercent,
      costBasisNote: currentPeriod.costBasisNote,
      expenses,
      netProfit,
      netProfitNote,
      byDay,
      ...(isSingleDay && byHour ? { byHour } : {}),
      byCategory,
      byCustomer,
      counterSales,
      alerts,
      bestDay,
    };
  }

  async getProfitProducts(
    businessId: string,
    dto: {
      period?: string;
      from?: string;
      to?: string;
      staffId?: string;
      page?: number;
      pageSize?: number;
      sort?: string;
      dir?: string;
      search?: string;
      categoryId?: string;
      filter?: string;
    },
  ) {
    const range = this.resolveDateRange(dto.period, dto.from, dto.to);
    const startDate = range.current.from;
    const endDate = range.current.to;
    const r2 = (n: any) => Math.round((Number(n) || 0) * 100) / 100;

    const rawProducts: any[] = await this.prisma.$queryRaw`
      WITH RECURSIVE ${this.getCostResolutionSql(businessId)},
      ${this.getProfitItemsSql(businessId, startDate, endDate, dto.staffId)}
      SELECT
        product_id AS "productId",
        (ARRAY_AGG(product_name ORDER BY sale_created_at DESC))[1] AS name,
        (ARRAY_AGG(category_id ORDER BY sale_created_at DESC))[1] AS "categoryId",
        (ARRAY_AGG(COALESCE(category_name, 'Sin categoría') ORDER BY sale_created_at DESC))[1] AS category,
        (ARRAY_AGG(unit ORDER BY sale_created_at DESC))[1] AS unit,
        (ARRAY_AGG(cost_source ORDER BY sale_created_at DESC))[1] AS cost_source,
        SUM(net_qty)::float AS "unitsSold",
        COALESCE(SUM(line_revenue), 0)::float AS sales,
        COALESCE(SUM(CASE WHEN cost_source != 'UNKNOWN' THEN unit_cost * net_qty ELSE NULL END), 0)::float AS cost,
        COALESCE(SUM(CASE WHEN cost_source != 'UNKNOWN' THEN line_revenue - (unit_cost * net_qty) ELSE NULL END), 0)::float AS profit
      FROM item_sales
      WHERE net_qty > 0
      GROUP BY product_id;
    `;

    let items = rawProducts.map((p) => {
      const hasCost = p.cost_source !== 'UNKNOWN' && p.cost !== null;
      const unitsSold = r2(p.unitsSold);
      const sales = r2(p.sales);
      let cost: number | null = null;
      let profit: number | null = null;
      let marginPercent: number | null = null;

      if (hasCost) {
        cost = r2(p.cost);
        profit = r2(p.profit);
        marginPercent = sales > 0 ? Math.round((profit / sales) * 10000) / 100 : 0;
      }

      return {
        productId: p.productId || null,
        name: p.name || 'Sin nombre',
        category: p.category || 'Sin categoría',
        categoryId: p.categoryId || null,
        unit: p.unit || 'UND',
        unitsSold,
        sales,
        cost,
        profit,
        marginPercent,
        hasCost,
      };
    });

    // 1. Search filter
    if (dto.search && dto.search.trim()) {
      const normalize = (s: string) =>
        (s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
      const term = normalize(dto.search);
      items = items.filter((i) => normalize(i.name).includes(term));
    }

    // 2. Category filter
    if (dto.categoryId && dto.categoryId.trim()) {
      items = items.filter((i) => i.categoryId === dto.categoryId.trim());
    }

    // 3. Condition filter
    const filter = (dto.filter || 'all').toLowerCase().trim();
    if (filter === 'loss') {
      items = items.filter((i) => i.hasCost && i.profit !== null && i.profit < -0.001);
    } else if (filter === 'lowmargin') {
      items = items.filter(
        (i) =>
          i.hasCost &&
          i.profit !== null &&
          i.profit >= -0.001 &&
          i.marginPercent !== null &&
          i.marginPercent >= 0 &&
          i.marginPercent < 10,
      );
    } else if (filter === 'nocost') {
      items = items.filter((i) => !i.hasCost);
    }

    // Totals of all filtered items
    const totalSales = r2(items.reduce((sum, i) => sum + i.sales, 0));
    const totalUnits = r2(items.reduce((sum, i) => sum + i.unitsSold, 0));
    const itemsWithCost = items.filter((i) => i.hasCost && i.cost !== null && i.profit !== null);
    const totalCost = itemsWithCost.length > 0 ? r2(itemsWithCost.reduce((sum, i) => sum + (i.cost || 0), 0)) : null;
    const totalProfit = itemsWithCost.length > 0 ? r2(itemsWithCost.reduce((sum, i) => sum + (i.profit || 0), 0)) : null;
    const coveredSales = itemsWithCost.reduce((sum, i) => sum + i.sales, 0);
    const totalCoveredSales = r2(coveredSales);
    const totalMarginPercent = totalCoveredSales > 0 && totalProfit !== null
      ? Math.round((totalProfit / totalCoveredSales) * 10000) / 100
      : null;

    const totals = {
      sales: totalSales,
      coveredSales: totalCoveredSales,
      cost: totalCost,
      profit: totalProfit,
      marginPercent: totalMarginPercent,
      unitsSold: totalUnits,
    };

    // Calculate salesSharePercent and sharePercent for each item
    const sumPositiveProfits = items
      .filter((i) => i.hasCost && i.profit !== null && i.profit > 0)
      .reduce((sum, i) => sum + (i.profit || 0), 0);

    const itemsWithShares = items.map((i) => {
      const salesSharePercent = totalSales > 0
        ? Math.round((i.sales / totalSales) * 10000) / 100
        : 0;

      let sharePercent: number | null = null;
      if (totalProfit !== null && totalProfit > 0 && i.hasCost && i.profit !== null && i.profit > 0 && sumPositiveProfits > 0) {
        sharePercent = Math.round((i.profit / sumPositiveProfits) * 10000) / 100;
      }

      return {
        ...i,
        salesSharePercent,
        sharePercent,
      };
    });

    // Sort items
    const sortCol = (dto.sort || 'profit').toLowerCase().trim();
    const isNameSort = sortCol === 'name';
    const defaultDir = isNameSort ? 'asc' : 'desc';
    const dir = (dto.dir || defaultDir).toLowerCase().trim();
    const mult = dir === 'asc' ? 1 : -1;

    itemsWithShares.sort((a, b) => {
      let valA: any;
      let valB: any;
      switch (sortCol) {
        case 'name':
          return mult * a.name.localeCompare(b.name, 'es', { sensitivity: 'base' });
        case 'sales':
          valA = a.sales;
          valB = b.sales;
          break;
        case 'salesshare':
          valA = a.salesSharePercent;
          valB = b.salesSharePercent;
          break;
        case 'share':
          valA = a.sharePercent;
          valB = b.sharePercent;
          break;
        case 'cost':
          valA = a.cost;
          valB = b.cost;
          break;
        case 'margin':
          valA = a.marginPercent;
          valB = b.marginPercent;
          break;
        case 'units':
          valA = a.unitsSold;
          valB = b.unitsSold;
          break;
        case 'profit':
        default:
          valA = a.profit;
          valB = b.profit;
          break;
      }
      if (valA === null && valB === null) return 0;
      if (valA === null) return 1;
      if (valB === null) return -1;
      return mult * (valA - valB);
    });

    const page = Math.max(1, Number(dto.page) || 1);
    const pageSize = Math.min(5000, Math.max(1, Number(dto.pageSize) || 50));
    const total = itemsWithShares.length;
    const pagedItems = itemsWithShares.slice((page - 1) * pageSize, page * pageSize);

    return {
      items: pagedItems.map((i) => ({
        productId: i.productId,
        name: i.name,
        category: i.category,
        categoryId: i.categoryId,
        unit: i.unit,
        unitsSold: i.unitsSold,
        sales: i.sales,
        cost: i.cost,
        profit: i.profit,
        marginPercent: i.marginPercent,
        salesSharePercent: i.salesSharePercent,
        sharePercent: i.sharePercent,
        hasCost: i.hasCost,
      })),
      page,
      pageSize,
      total,
      totals,
    };
  }

  async getIncomeStatement(businessId: string, period?: string, from?: string, to?: string) {
    const range = this.resolveDateRange(period, from, to);
    const startDate = range.current.from;
    const endDate = range.current.to;

    const r2 = (n: any) => Math.round((Number(n) || 0) * 100) / 100;
    const d2 = (x: Prisma.Decimal) =>
      x.toDecimalPlaces(2, Prisma.Decimal.ROUND_HALF_UP).toNumber();

    const bizConfig = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { pedidosYaChannelEnabled: true, deliveryTaxable: true, taxEnabled: true },
    });
    const pedidosYaEnabled = Boolean(bizConfig?.pedidosYaChannelEnabled);
    const isDeliveryTaxable = bizConfig?.deliveryTaxable ?? Boolean(bizConfig?.taxEnabled);

    const computeSalesAgg = async (fromDt: Date, toDt: Date) => {
      const [rows, deliv] = await Promise.all([
        this.prisma.$queryRaw<any[]>`
          SELECT
            COALESCE(SUM(GREATEST(0, s.subtotal + COALESCE(line_disc.total_line_disc, 0) - COALESCE(deliv_items.deliv_subtotal, 0))), 0)::float AS "prodGrossSales",
            COALESCE(SUM(GREATEST(0, COALESCE(line_disc.total_line_disc, 0) + s."discountAmount" - (
              CASE
                WHEN s."taxModel" = 'PER_LINE' THEN COALESCE(deliv_items.deliv_discount, 0)
                WHEN COALESCE(deliv_items.deliv_discount, 0) > 0 THEN COALESCE(deliv_items.deliv_discount, 0)
                WHEN s.subtotal > 0 THEN s."discountAmount" * (COALESCE(deliv_items.deliv_subtotal, 0) / s.subtotal)
                ELSE 0
              END
            ))), 0)::float AS "prodDiscounts",
            COALESCE(SUM(refunds.net_refund), 0)::float AS "returns",
            COALESCE(SUM(GREATEST(0,
              GREATEST(0, s.subtotal - COALESCE(deliv_items.deliv_subtotal, 0))
              - GREATEST(0, s."discountAmount" - (
                  CASE
                    WHEN s."taxModel" = 'PER_LINE' THEN COALESCE(deliv_items.deliv_discount, 0)
                    WHEN COALESCE(deliv_items.deliv_discount, 0) > 0 THEN COALESCE(deliv_items.deliv_discount, 0)
                    WHEN s.subtotal > 0 THEN s."discountAmount" * (COALESCE(deliv_items.deliv_subtotal, 0) / s.subtotal)
                    ELSE 0
                  END
                ))
              - COALESCE(refunds.net_refund, 0)
            )), 0)::float AS "prodNetSales",
            COALESCE(SUM(
              CASE
                WHEN s."taxModel" = 'PER_LINE' THEN (
                  SELECT COALESCE(SUM(si."subtotal" - si."manualDiscountShare"), 0)
                  FROM pos_sale_items si
                  WHERE si."saleId" = s.id AND si.taxable = true
                )
                WHEN s."taxModel" = 'LEGACY' AND s."taxAmount" > 0 THEN GREATEST(0, s.subtotal - s."discountAmount")
                ELSE 0
              END
            ), 0)::float AS "taxableSales",
            COALESCE(SUM(
              CASE
                WHEN s."taxModel" = 'PER_LINE' THEN (
                  SELECT COALESCE(SUM(si."subtotal" - si."manualDiscountShare"), 0)
                  FROM pos_sale_items si
                  WHERE si."saleId" = s.id AND (si.taxable = false OR si.taxable IS NULL)
                )
                WHEN s."taxModel" = 'LEGACY' AND (s."taxAmount" = 0 OR s."taxAmount" IS NULL) THEN GREATEST(0, s.subtotal - s."discountAmount")
                ELSE 0
              END
            ), 0)::float AS "exemptSales",
            COALESCE(SUM(GREATEST(0, s."taxAmount" - COALESCE(refunds.tax_refund, 0))), 0)::float AS "taxAmount"
          FROM pos_sales s
          LEFT JOIN (
            SELECT "saleId",
              SUM("refundAmount" - COALESCE("taxRefunded", 0)) AS net_refund,
              SUM(COALESCE("taxRefunded", 0)) AS tax_refund
            FROM pos_sale_returns
            WHERE "businessId" = ${businessId}
            GROUP BY "saleId"
          ) refunds ON refunds."saleId" = s.id
          LEFT JOIN (
            SELECT
              si."saleId",
              COALESCE(SUM(si.subtotal), 0) AS deliv_subtotal,
              COALESCE(SUM(si."manualDiscountShare"), 0) AS deliv_discount
            FROM pos_sale_items si
            JOIN pos_sales ps ON ps.id = si."saleId"
            WHERE ps."businessId" = ${businessId}
              AND si."productId" IS NULL
              AND (
                LOWER(si."productName") LIKE '%envío%'
                OR LOWER(si."productName") LIKE '%envio%'
                OR LOWER(si."productName") LIKE '%domicilio%'
              )
            GROUP BY si."saleId"
          ) deliv_items ON deliv_items."saleId" = s.id
          LEFT JOIN (
            SELECT
              si."saleId",
              COALESCE(SUM(si.discount), 0) AS total_line_disc
            FROM pos_sale_items si
            JOIN pos_sales ps ON ps.id = si."saleId"
            WHERE ps."businessId" = ${businessId}
            GROUP BY si."saleId"
          ) line_disc ON line_disc."saleId" = s.id
          WHERE s."businessId" = ${businessId}
            AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
            AND (s."createdAt" AT TIME ZONE 'UTC') >= ${fromDt} AND (s."createdAt" AT TIME ZONE 'UTC') <= ${toDt};
        `,
        this.computeDeliveryRevenueDetails(businessId, fromDt, toDt, isDeliveryTaxable),
      ]);
      const row = rows[0] || {};
      const deliveryRevenue = d2(deliv.total);
      const offlineDeliveryRevenue = d2(deliv.offlineTotal);
      const grossSales = r2((row.prodGrossSales || 0) + deliveryRevenue);
      const discounts = r2(row.prodDiscounts || 0);
      const returns = r2(row.returns || 0);
      const netSales = r2((row.prodNetSales || 0) + deliveryRevenue);
      const taxableSales = r2(row.taxableSales || 0);
      const exemptSales = r2((row.exemptSales || 0) + offlineDeliveryRevenue);
      const taxAmount = r2(row.taxAmount || 0);
      return {
        grossSales,
        discounts,
        returns,
        netSales,
        deliveryRevenue,
        taxableSales,
        exemptSales,
        taxAmount,
      };
    };

    const computeProfitMetrics = async (fromDt: Date, toDt: Date) => {
      const rows: any[] = await this.prisma.$queryRaw`
        WITH RECURSIVE ${this.getCostResolutionSql(businessId)},
        ${this.getProfitItemsSql(businessId, fromDt, toDt)}
        SELECT
          cost_source AS source,
          COALESCE(SUM(line_revenue), 0)::float AS revenue,
          COALESCE(SUM(unit_cost * net_qty), 0)::float AS cost
        FROM item_sales
        WHERE net_qty > 0
        GROUP BY cost_source;
      `;

      let totalRevenueAcc = 0;
      let coveredRevenueAcc = 0;
      let totalCostAcc = 0;
      for (const r of rows) {
        const rev = Number(r.revenue || 0);
        const cst = Number(r.cost || 0);
        totalRevenueAcc += rev;
        if (r.source && r.source !== 'UNKNOWN') {
          coveredRevenueAcc += rev;
          totalCostAcc += cst;
        }
      }

      const totalRevenue = r2(totalRevenueAcc);
      const coveredRevenue = r2(coveredRevenueAcc);
      const coveragePercent = totalRevenue > 0
        ? Math.round((coveredRevenue / totalRevenue) * 10000) / 100
        : 100;

      const totalCost = r2(totalCostAcc);
      return {
        totalRevenue,
        coveredRevenue,
        coveragePercent,
        totalCost,
      };
    };

    const computeExpensesAgg = (fromDt: Date, toDt: Date) => this.computeExpensesAgg(businessId, fromDt, toDt);

    const computeInterestIncome = async (fromDt: Date, toDt: Date) => {
      const rows: any[] = await this.prisma.$queryRaw`
        SELECT COALESCE(SUM(cp."interestPortion"), 0)::float AS "interestIncome"
        FROM pos_credit_payments cp
        JOIN pos_credit_accounts ca ON ca.id = cp."creditAccountId"
        WHERE ca."businessId" = ${businessId}
          AND (cp."receivedAt" AT TIME ZONE 'UTC') >= ${fromDt} AND (cp."receivedAt" AT TIME ZONE 'UTC') <= ${toDt};
      `;
      return r2(rows[0]?.interestIncome || 0);
    };

    const [currentSales, currentMetrics, currentExpenses, currentInterestIncome, currentPyFees] = await Promise.all([
      computeSalesAgg(startDate, endDate),
      computeProfitMetrics(startDate, endDate),
      computeExpensesAgg(startDate, endDate),
      computeInterestIncome(startDate, endDate),
      this.aggregatePedidosYaFees(businessId, startDate, endDate),
    ]);

    const missing: any[] = await this.prisma.$queryRaw`
      WITH RECURSIVE ${this.getCostResolutionSql(businessId)},
      ${this.getProfitItemsSql(businessId, startDate, endDate)}
      SELECT
        product_id AS id,
        product_name AS name,
        SUM(net_qty)::float AS "quantitySold",
        SUM(line_revenue)::float AS "totalSold"
      FROM item_sales
      WHERE cost_source = 'UNKNOWN' AND net_qty > 0 AND NOT is_orphan
      GROUP BY product_id, product_name;
    `;

    const currComm = d2(currentPyFees.commission);
    const currTax = d2(currentPyFees.tax);
    const currFeesTotal = d2(currentPyFees.commission.plus(currentPyFees.tax));
    const includePedidosYa = pedidosYaEnabled || currentPyFees.hasOrders || currFeesTotal > 0;
    const channelFees = includePedidosYa
      ? { commission: currComm, tax: currTax, total: currFeesTotal }
      : null;

    const costOfGoodsSold = currentMetrics.totalCost;
    const grossProfit = r2(currentSales.netSales - costOfGoodsSold - currFeesTotal);
    const grossMarginPercent = currentSales.netSales > 0
      ? Math.round((grossProfit / currentSales.netSales) * 10000) / 100
      : 0;

    const operatingProfit = r2(grossProfit - currentExpenses.total);
    const operatingMarginPercent = currentSales.netSales > 0
      ? Math.round((operatingProfit / currentSales.netSales) * 10000) / 100
      : 0;

    const interestIncome = currentInterestIncome;
    const netProfit = r2(operatingProfit + interestIncome);

    // 183d / 264d: Ventas con costo cubierto vs ventas sin costo (el envío nunca entra en uncoveredRevenue)
    const productNetSales = Math.max(0, r2(currentSales.netSales - currentSales.deliveryRevenue));
    const coveredProductRevenue = missing.length === 0
      ? productNetSales
      : Math.min(productNetSales, Math.max(0, r2(currentMetrics.coveredRevenue)));
    const uncoveredRevenue = Math.max(0, r2(productNetSales - coveredProductRevenue));
    const coveredRevenue = Math.max(0, r2(currentSales.netSales - uncoveredRevenue));

    const coveragePercent = currentSales.netSales > 0
      ? Math.round((coveredRevenue / currentSales.netSales) * 10000) / 100
      : 100;

    const isPartial = coveragePercent < 100 || missing.length > 0;

    const [prevSales, prevMetrics, prevExpenses, prevInterestIncome, prevPyFees] = await Promise.all([
      computeSalesAgg(range.previous.from, range.previous.to),
      computeProfitMetrics(range.previous.from, range.previous.to),
      computeExpensesAgg(range.previous.from, range.previous.to),
      computeInterestIncome(range.previous.from, range.previous.to),
      this.aggregatePedidosYaFees(businessId, range.previous.from, range.previous.to),
    ]);

    const prevFeesTotal = d2(prevPyFees.commission.plus(prevPyFees.tax));
    const prevGrossProfit = r2(prevSales.netSales - prevMetrics.totalCost - prevFeesTotal);
    const prevOperatingProfit = r2(prevGrossProfit - prevExpenses.total);
    const prevNetProfit = r2(prevOperatingProfit + prevInterestIncome);

    const calcChange = (curr: number, prev: number): number | null => {
      if (prev === 0) return null;
      return Math.round(((curr - prev) / Math.abs(prev)) * 10000) / 100;
    };

    return {
      period: { from: range.current.fromIso, to: range.current.toIso },
      grossSales: currentSales.grossSales,
      discounts: currentSales.discounts,
      returns: currentSales.returns,
      netSales: currentSales.netSales,
      taxableSales: currentSales.taxableSales,
      exemptSales: currentSales.exemptSales,
      taxAmount: currentSales.taxAmount,
      channelFees,
      coveredRevenue,
      uncoveredRevenue,
      costOfGoodsSold,
      grossProfit,
      grossMarginPercent,
      operatingExpenses: currentExpenses,
      operatingProfit,
      operatingMarginPercent,
      interestIncome,
      netProfit,
      isPartial,
      coverage: {
        coveragePercent,
        missingCostCount: missing.length,
      },
      comparison: {
        previousPeriod: { from: range.previous.fromIso, to: range.previous.toIso },
        netSalesChange: calcChange(currentSales.netSales, prevSales.netSales),
        costOfGoodsSoldChange: calcChange(costOfGoodsSold, prevMetrics.totalCost),
        grossProfitChange: calcChange(grossProfit, prevGrossProfit),
        operatingProfitChange: calcChange(operatingProfit, prevOperatingProfit),
        interestIncomeChange: calcChange(interestIncome, prevInterestIncome),
        netProfitChange: calcChange(netProfit, prevNetProfit),
      },
    };
  }

  async getSalesByTime(businessId: string, period?: string, from?: string, to?: string, channel?: string) {
    const range = this.resolveDateRange(period, from, to);
    const startDate = range.current.from;
    const endDate = range.current.to;

    const channelFilterSql = channel
      ? Prisma.sql`AND s."channel" = ${channel}`
      : Prisma.empty;

    const hoursRaw: any[] = await this.prisma.$queryRaw`
      SELECT
        EXTRACT(HOUR FROM (s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Managua')::int AS hour,
        COUNT(s.id)::int AS count,
        COALESCE(SUM(GREATEST(0, s.subtotal - s."discountAmount" - COALESCE(refunds.net_refund, 0))), 0)::float AS revenue
      FROM pos_sales s
      LEFT JOIN (
        SELECT "saleId", SUM("refundAmount" - COALESCE("taxRefunded", 0)) AS net_refund, SUM("refundAmount") AS total_refund
        FROM pos_sale_returns
        WHERE "businessId" = ${businessId}
        GROUP BY "saleId"
      ) refunds ON refunds."saleId" = s.id
      WHERE s."businessId" = ${businessId}
        AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
        AND (s."createdAt" AT TIME ZONE 'UTC') >= ${startDate} AND (s."createdAt" AT TIME ZONE 'UTC') <= ${endDate}
        AND s.total > COALESCE(refunds.total_refund, 0)
        ${channelFilterSql}
      GROUP BY hour
      ORDER BY hour ASC;
    `;

    const hourMap = new Map<number, { count: number; revenue: number }>();
    for (const r of hoursRaw) {
      hourMap.set(r.hour, { count: r.count, revenue: Math.round(r.revenue * 100) / 100 });
    }

    const byHour: Array<{ hour: number; count: number; revenue: number }> = [];
    let peakHour: { hour: number; count: number; revenue: number } | null = null;
    for (let h = 0; h < 24; h++) {
      const data = hourMap.get(h) || { count: 0, revenue: 0 };
      const item = { hour: h, count: data.count, revenue: data.revenue };
      byHour.push(item);
      if (item.count > 0 && (!peakHour || item.revenue > peakHour.revenue)) {
        peakHour = item;
      }
    }

    const dowRaw: any[] = await this.prisma.$queryRaw`
      SELECT
        EXTRACT(DOW FROM (s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Managua')::int AS dow,
        COUNT(s.id)::int AS count,
        COALESCE(SUM(GREATEST(0, s.subtotal - s."discountAmount" - COALESCE(refunds.net_refund, 0))), 0)::float AS revenue
      FROM pos_sales s
      LEFT JOIN (
        SELECT "saleId", SUM("refundAmount" - COALESCE("taxRefunded", 0)) AS net_refund, SUM("refundAmount") AS total_refund
        FROM pos_sale_returns
        WHERE "businessId" = ${businessId}
        GROUP BY "saleId"
      ) refunds ON refunds."saleId" = s.id
      WHERE s."businessId" = ${businessId}
        AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
        AND (s."createdAt" AT TIME ZONE 'UTC') >= ${startDate} AND (s."createdAt" AT TIME ZONE 'UTC') <= ${endDate}
        AND s.total > COALESCE(refunds.total_refund, 0)
        ${channelFilterSql}
      GROUP BY dow
      ORDER BY dow ASC;
    `;

    const dayNames = ['Domingo', 'Lunes', 'Martes', 'Miércoles', 'Jueves', 'Viernes', 'Sábado'];
    const dowMap = new Map<number, { count: number; revenue: number }>();
    for (const r of dowRaw) {
      dowMap.set(r.dow, { count: r.count, revenue: Math.round(r.revenue * 100) / 100 });
    }

    const byDayOfWeek: Array<{ dayOfWeek: number; dayName: string; count: number; revenue: number }> = [];
    let peakDay: { dayOfWeek: number; dayName: string; count: number; revenue: number } | null = null;
    for (let d = 0; d < 7; d++) {
      const data = dowMap.get(d) || { count: 0, revenue: 0 };
      const item = { dayOfWeek: d, dayName: dayNames[d], count: data.count, revenue: data.revenue };
      byDayOfWeek.push(item);
      if (item.count > 0 && (!peakDay || item.revenue > peakDay.revenue)) {
        peakDay = item;
      }
    }

    return {
      period: { from: range.current.fromIso, to: range.current.toIso },
      byHour,
      peakHour,
      byDayOfWeek,
      peakDay,
    };
  }

  async getSalesByCategory(businessId: string, period?: string, from?: string, to?: string) {
    const range = this.resolveDateRange(period, from, to);
    const startDate = range.current.from;
    const endDate = range.current.to;

    const rows: any[] = await this.prisma.$queryRaw`
      WITH item_sales AS (
        SELECT
          c.id AS "categoryId",
          c.name AS "categoryName",
          GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0))::float AS quantity,
          (
            ((CASE WHEN i.quantity > 0 THEN i.subtotal / i.quantity ELSE i."unitPrice" END) * GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)))
            * (CASE WHEN s.subtotal > 0 THEN (1 - (s."discountAmount" / s.subtotal)) ELSE 1 END)
          )::float AS revenue
        FROM pos_sale_items i
        JOIN pos_sales s ON s.id = i."saleId"
        LEFT JOIN pos_products p ON p.id = i."productId"
        LEFT JOIN pos_categories c ON c.id = p."categoryId"
        WHERE s."businessId" = ${businessId}
          AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
          AND (s."createdAt" AT TIME ZONE 'UTC') >= ${startDate} AND (s."createdAt" AT TIME ZONE 'UTC') <= ${endDate}

        UNION ALL

        SELECT
          NULL AS "categoryId",
          'Sin categoría' AS "categoryName",
          1::float AS quantity,
          GREATEST(0, s.subtotal - s."discountAmount" - COALESCE((
            SELECT SUM("refundAmount" - COALESCE("taxRefunded", 0))
            FROM pos_sale_returns r
            WHERE r."saleId" = s.id
          ), 0))::float AS revenue
        FROM pos_sales s
        WHERE s."businessId" = ${businessId}
          AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
          AND (s."createdAt" AT TIME ZONE 'UTC') >= ${startDate} AND (s."createdAt" AT TIME ZONE 'UTC') <= ${endDate}
          AND NOT EXISTS (SELECT 1 FROM pos_sale_items i WHERE i."saleId" = s.id)
      )
      SELECT
        COALESCE("categoryId", 'uncategorized') AS "categoryId",
        COALESCE("categoryName", 'Sin categoría') AS "categoryName",
        SUM(quantity)::float AS quantity,
        SUM(revenue)::float AS revenue
      FROM item_sales
      WHERE quantity > 0 OR revenue > 0
      GROUP BY "categoryId", "categoryName"
      ORDER BY revenue DESC;
    `;

    const totalRevenue = rows.reduce((sum, r) => sum + r.revenue, 0);

    const categories = rows.map(r => ({
      categoryId: r.categoryId,
      categoryName: r.categoryName,
      quantity: Math.round(r.quantity * 100) / 100,
      revenue: Math.round(r.revenue * 100) / 100,
      percentage: totalRevenue > 0 ? Math.round((r.revenue / totalRevenue) * 10000) / 100 : 0,
    }));

    return {
      period: { from: range.current.fromIso, to: range.current.toIso },
      totalRevenue: Math.round(totalRevenue * 100) / 100,
      categories,
    };
  }

  async getControl(businessId: string, period?: string, from?: string, to?: string) {
    const range = this.resolveDateRange(period, from, to);
    const startDate = range.current.from;
    const endDate = range.current.to;

    // 1. Ventas anuladas
    const voidedSalesAgg: any[] = await this.prisma.$queryRaw`
      SELECT
        COUNT(id)::int AS count,
        COALESCE(SUM(total), 0)::float AS "totalAmount"
      FROM pos_sales
      WHERE "businessId" = ${businessId}
        AND status = 'VOIDED'
        AND (
          (("voidedAt" AT TIME ZONE 'UTC') >= ${startDate} AND ("voidedAt" AT TIME ZONE 'UTC') <= ${endDate})
          OR ("voidedAt" IS NULL AND ("createdAt" AT TIME ZONE 'UTC') >= ${startDate} AND ("createdAt" AT TIME ZONE 'UTC') <= ${endDate})
        );
    `;

    const voidedSalesRecent = await this.prisma.sale.findMany({
      where: {
        businessId,
        status: 'VOIDED',
        OR: [
          { voidedAt: { gte: startDate, lte: endDate } },
          { voidedAt: null, createdAt: { gte: startDate, lte: endDate } },
        ],
      },
      select: {
        id: true,
        invoiceNumber: true,
        total: true,
        voidedAt: true,
        createdAt: true,
        voidReason: true,
        voidedById: true,
        voidApprovedById: true,
        cashierId: true,
      },
      orderBy: { voidedAt: 'desc' },
      take: 10,
    });

    // 2. Devoluciones
    const returnsAgg: any[] = await this.prisma.$queryRaw`
      SELECT
        COUNT(id)::int AS count,
        COALESCE(SUM("refundAmount"), 0)::float AS "totalAmount"
      FROM pos_sale_returns
      WHERE "businessId" = ${businessId}
        AND ("createdAt" AT TIME ZONE 'UTC') >= ${startDate} AND ("createdAt" AT TIME ZONE 'UTC') <= ${endDate};
    `;

    const returnsRecent = await this.prisma.saleReturn.findMany({
      where: {
        businessId,
        createdAt: { gte: startDate, lte: endDate },
      },
      select: {
        id: true,
        returnNumber: true,
        refundAmount: true,
        refundMethod: true,
        reason: true,
        createdAt: true,
        createdById: true,
        approvedById: true,
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
    });

    // 3. Descuentos (incluye tanto descuento general de la venta como descuentos manuales por producto)
    const discountsAgg: any[] = await this.prisma.$queryRaw`
      SELECT
        COUNT(s.id)::int AS count,
        COALESCE(SUM(s."discountAmount" + COALESCE(ld.line_disc, 0)), 0)::float AS "totalAmount"
      FROM pos_sales s
      LEFT JOIN (
        SELECT "saleId", SUM(COALESCE(discount, 0)) AS line_disc
        FROM pos_sale_items
        GROUP BY "saleId"
      ) ld ON ld."saleId" = s.id
      WHERE s."businessId" = ${businessId}
        AND (s."discountAmount" > 0 OR COALESCE(ld.line_disc, 0) > 0)
        AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
        AND (s."createdAt" AT TIME ZONE 'UTC') >= ${startDate} AND (s."createdAt" AT TIME ZONE 'UTC') <= ${endDate};
    `;

    const discountsRecentRaw: any[] = await this.prisma.$queryRaw`
      SELECT
        s.id,
        s."invoiceNumber",
        (s.subtotal + COALESCE(ld.line_disc, 0))::float AS subtotal,
        (s."discountAmount" + COALESCE(ld.line_disc, 0))::float AS "discountAmount",
        s.total::float AS total,
        s."createdAt",
        s."cashierId"
      FROM pos_sales s
      LEFT JOIN (
        SELECT "saleId", SUM(COALESCE(discount, 0)) AS line_disc
        FROM pos_sale_items
        GROUP BY "saleId"
      ) ld ON ld."saleId" = s.id
      WHERE s."businessId" = ${businessId}
        AND (s."discountAmount" > 0 OR COALESCE(ld.line_disc, 0) > 0)
        AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
        AND (s."createdAt" AT TIME ZONE 'UTC') >= ${startDate} AND (s."createdAt" AT TIME ZONE 'UTC') <= ${endDate}
      ORDER BY s."createdAt" DESC
      LIMIT 10;
    `;
    const discountsRecent = discountsRecentRaw;

    const userIds = new Set<string>();
    for (const v of voidedSalesRecent) {
      if (v.cashierId) userIds.add(v.cashierId);
      if (v.voidedById) userIds.add(v.voidedById);
      if (v.voidApprovedById) userIds.add(v.voidApprovedById);
    }
    for (const r of returnsRecent) {
      if (r.createdById) userIds.add(r.createdById);
      if (r.approvedById) userIds.add(r.approvedById);
    }
    for (const d of discountsRecent) {
      if (d.cashierId) userIds.add(d.cashierId);
    }

    const users = userIds.size > 0
      ? await this.prisma.user.findMany({
          where: { id: { in: Array.from(userIds) } },
          select: { id: true, name: true, email: true },
        })
      : [];
    const userMap = new Map(users.map(u => [u.id, { id: u.id, name: u.name || u.email }]));

    // 4. Diferencias de caja
    const registersAgg: any[] = await this.prisma.$queryRaw`
      SELECT
        COUNT(id)::int AS count,
        COALESCE(SUM(difference), 0)::float AS "totalDifference",
        COUNT(CASE WHEN difference < 0 THEN 1 END)::int AS "shortageCount",
        COALESCE(SUM(CASE WHEN difference < 0 THEN difference ELSE 0 END), 0)::float AS "shortageTotal",
        COUNT(CASE WHEN difference > 0 THEN 1 END)::int AS "overageCount",
        COALESCE(SUM(CASE WHEN difference > 0 THEN difference ELSE 0 END), 0)::float AS "overageTotal"
      FROM pos_cash_registers
      WHERE "businessId" = ${businessId}
        AND status = 'CLOSED'
        AND ("closedAt" AT TIME ZONE 'UTC') >= ${startDate} AND ("closedAt" AT TIME ZONE 'UTC') <= ${endDate};
    `;

    const registersRecent = await this.prisma.cashRegister.findMany({
      where: {
        businessId,
        status: 'CLOSED',
        closedAt: { gte: startDate, lte: endDate },
      },
      include: {
        cashier: { select: { id: true, name: true, email: true } },
      },
      orderBy: { closedAt: 'desc' },
      take: 10,
    });

    return {
      period: { from: range.current.fromIso, to: range.current.toIso },
      voidedSales: {
        count: voidedSalesAgg[0]?.count || 0,
        totalAmount: Math.round((voidedSalesAgg[0]?.totalAmount || 0) * 100) / 100,
        recent: voidedSalesRecent.map(v => ({
          id: v.id,
          invoiceNumber: v.invoiceNumber,
          total: v.total,
          createdAt: v.createdAt,
          voidedAt: v.voidedAt || v.createdAt,
          reason: v.voidReason,
          voidReason: v.voidReason,
          selfApproved: v.voidedById != null && v.voidedById === v.voidApprovedById,
          cashier: v.cashierId ? userMap.get(v.cashierId) || null : null,
          voidedBy: v.voidedById ? userMap.get(v.voidedById) || { id: v.voidedById, name: 'Desconocido' } : null,
          approvedBy: v.voidApprovedById ? userMap.get(v.voidApprovedById) || { id: v.voidApprovedById, name: 'Desconocido' } : null,
        })),
      },
      returns: {
        count: returnsAgg[0]?.count || 0,
        totalAmount: Math.round((returnsAgg[0]?.totalAmount || 0) * 100) / 100,
        recent: returnsRecent.map(r => ({
          id: r.id,
          returnNumber: r.returnNumber,
          refundAmount: r.refundAmount,
          refundMethod: r.refundMethod,
          reason: r.reason,
          selfApproved: r.createdById != null && r.createdById === r.approvedById,
          createdAt: r.createdAt,
          createdBy: r.createdById ? userMap.get(r.createdById) || { id: r.createdById, name: 'Desconocido' } : null,
          approvedBy: r.approvedById ? userMap.get(r.approvedById) || { id: r.approvedById, name: 'Desconocido' } : null,
        })),
      },
      discounts: {
        count: discountsAgg[0]?.count || 0,
        totalAmount: Math.round((discountsAgg[0]?.totalAmount || 0) * 100) / 100,
        recent: discountsRecent.map(d => ({
          id: d.id,
          invoiceNumber: d.invoiceNumber,
          subtotal: d.subtotal,
          discountAmount: d.discountAmount,
          total: d.total,
          createdAt: d.createdAt,
          cashier: d.cashierId ? userMap.get(d.cashierId) || { id: d.cashierId, name: 'Desconocido' } : null,
        })),
      },
      cashDiscrepancies: {
        closedRegistersCount: registersAgg[0]?.count || 0,
        totalDifference: Math.round((registersAgg[0]?.totalDifference || 0) * 100) / 100,
        shortageCount: registersAgg[0]?.shortageCount || 0,
        shortageTotal: Math.round((registersAgg[0]?.shortageTotal || 0) * 100) / 100,
        overageCount: registersAgg[0]?.overageCount || 0,
        overageTotal: Math.round((registersAgg[0]?.overageTotal || 0) * 100) / 100,
        recent: registersRecent.map(r => ({
          id: r.id,
          openedAt: r.openedAt,
          closedAt: r.closedAt,
          cashier: { id: r.cashier.id, name: r.cashier.name || r.cashier.email },
          expectedCash: r.expectedCash ? Number(r.expectedCash) : 0,
          closingCash: r.closingCash ? Number(r.closingCash) : 0,
          difference: r.difference ? Number(r.difference) : 0,
          notes: r.notes,
        })),
      },
    };
  }

  async getSalesByCashier(businessId: string, period?: string, from?: string, to?: string, channel?: string) {
    const range = this.resolveDateRange(period, from, to);
    const startDate = range.current.from;
    const endDate = range.current.to;

    const channelFilterSql = channel
      ? Prisma.sql`AND s."channel" = ${channel}`
      : Prisma.empty;

    const rows: any[] = await this.prisma.$queryRaw`
      SELECT
        u.id AS "cashierId",
        COALESCE(u.name, u.email) AS "cashierName",
        COUNT(s.id)::int AS "salesCount",
        COALESCE(SUM(GREATEST(0, s.total - COALESCE(refunds.total_refund, 0))), 0)::float AS "totalSales",
        COALESCE(SUM(GREATEST(0, s.subtotal - s."discountAmount" - COALESCE(refunds.net_refund, 0))), 0)::float AS "netRevenue"
      FROM pos_sales s
      JOIN users u ON u.id = s."cashierId"
      LEFT JOIN (
        SELECT "saleId", SUM("refundAmount" - COALESCE("taxRefunded", 0)) AS net_refund, SUM("refundAmount") AS total_refund
        FROM pos_sale_returns
        WHERE "businessId" = ${businessId}
        GROUP BY "saleId"
      ) refunds ON refunds."saleId" = s.id
      WHERE s."businessId" = ${businessId}
        AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
        AND (s."createdAt" AT TIME ZONE 'UTC') >= ${startDate} AND (s."createdAt" AT TIME ZONE 'UTC') <= ${endDate}
        AND s.total > COALESCE(refunds.total_refund, 0)
        ${channelFilterSql}
      GROUP BY u.id, u.name, u.email
      ORDER BY "totalSales" DESC;
    `;

    const totalSales = rows.reduce((sum, r) => sum + r.totalSales, 0);

    const cashiers = rows.map(r => ({
      cashierId: r.cashierId,
      cashierName: r.cashierName,
      salesCount: r.salesCount,
      totalSales: Math.round(r.totalSales * 100) / 100,
      netRevenue: Math.round(r.netRevenue * 100) / 100,
      averageTicket: r.salesCount > 0 ? Math.round((r.totalSales / r.salesCount) * 100) / 100 : 0,
      percentage: totalSales > 0 ? Math.round((r.totalSales / totalSales) * 10000) / 100 : 0,
    }));

    return {
      period: { from: range.current.fromIso, to: range.current.toIso },
      totalSales: Math.round(totalSales * 100) / 100,
      cashiers,
    };
  }

  async getWorkshopReport(businessId: string, period?: string, from?: string, to?: string) {
    const range = this.resolveDateRange(period, from, to);
    const startDate = range.current.from;
    const endDate = range.current.to;

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { salonProfile: true },
    });

    if (business?.salonProfile !== 'TALLER') {
      return {
        isWorkshop: false,
        period: { from: range.current.fromIso, to: range.current.toIso },
        services: [],
        technicians: [],
        vehiclesAttendedCount: 0,
        vehiclesAttended: [],
      };
    }

    const servicesRaw: any[] = await this.prisma.$queryRaw`
      SELECT
        COALESCE(i."productId", 'unknown') AS "productId",
        i."productName",
        SUM(GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)))::float AS quantity,
        SUM((CASE WHEN i.quantity > 0 THEN i.subtotal / i.quantity ELSE i."unitPrice" END) * GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)))::float AS total
      FROM pos_sale_items i
      JOIN pos_sales s ON s.id = i."saleId"
      LEFT JOIN pos_products p ON p.id = i."productId"
      LEFT JOIN pos_categories c ON c.id = p."categoryId"
      WHERE s."businessId" = ${businessId}
        AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
        AND (s."createdAt" AT TIME ZONE 'UTC') >= ${startDate} AND (s."createdAt" AT TIME ZONE 'UTC') <= ${endDate}
        AND s."workshopVehicleId" IS NOT NULL
      GROUP BY i."productId", i."productName"
      HAVING SUM(GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0))) > 0
      ORDER BY total DESC
      LIMIT 10;
    `;

    const techniciansRaw: any[] = await this.prisma.$queryRaw`
      SELECT
        w.id AS "technicianId",
        COALESCE(w.name, 'Sin técnico') AS "technicianName",
        COUNT(o.id)::int AS "ordersCount",
        COALESCE(SUM(s.total), 0)::float AS "totalRevenue"
      FROM pos_table_orders o
      JOIN pos_sales s ON s.id = o."saleId"
      LEFT JOIN pos_waiters w ON w.id = o."assignedWaiterId"
      WHERE o."businessId" = ${businessId}
        AND o.status = 'CLOSED'
        AND o."workshopVehicleId" IS NOT NULL
        AND (COALESCE(o."closedAt", o."createdAt") AT TIME ZONE 'UTC') >= ${startDate}
        AND (COALESCE(o."closedAt", o."createdAt") AT TIME ZONE 'UTC') <= ${endDate}
        AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
      GROUP BY w.id, w.name
      ORDER BY "totalRevenue" DESC;
    `;

    const vehiclesRaw: any[] = await this.prisma.$queryRaw`
      SELECT
        v.id AS "vehicleId",
        v.plate,
        v.description,
        COUNT(o.id)::int AS "ordersCount",
        COALESCE(SUM(s.total), 0)::float AS "totalRevenue"
      FROM pos_table_orders o
      JOIN pos_sales s ON s.id = o."saleId"
      JOIN workshop_vehicles v ON v.id = o."workshopVehicleId"
      WHERE o."businessId" = ${businessId}
        AND o.status = 'CLOSED'
        AND (COALESCE(o."closedAt", o."createdAt") AT TIME ZONE 'UTC') >= ${startDate}
        AND (COALESCE(o."closedAt", o."createdAt") AT TIME ZONE 'UTC') <= ${endDate}
        AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
      GROUP BY v.id, v.plate, v.description
      ORDER BY "totalRevenue" DESC;
    `;

    return {
      isWorkshop: true,
      period: { from: range.current.fromIso, to: range.current.toIso },
      services: servicesRaw.map(s => ({
        productId: s.productId,
        productName: s.productName,
        quantity: Math.round(s.quantity * 100) / 100,
        total: Math.round(s.total * 100) / 100,
      })),
      technicians: techniciansRaw.map(t => ({
        technicianId: t.technicianId,
        technicianName: t.technicianName,
        ordersCount: t.ordersCount,
        totalRevenue: Math.round(t.totalRevenue * 100) / 100,
      })),
      vehiclesAttendedCount: vehiclesRaw.length,
      vehiclesAttended: vehiclesRaw.map(v => ({
        vehicleId: v.vehicleId,
        plate: v.plate,
        description: v.description,
        ordersCount: v.ordersCount,
        totalRevenue: Math.round(v.totalRevenue * 100) / 100,
      })),
    };
  }

  /**
   * 213a: Reporte por vendedor
   * Métricas: tickets enviados, cobrados, anulados, vencidos, % conversión,
   * monto bruto (solo líneas SELLER), devoluciones descontadas, neto, ticket promedio,
   * unidades y productos más vendidos.
   * Días en hora de Managua.
   */
  async getSalesBySeller(
    businessId: string,
    currentUser: JwtPayload,
    period?: string,
    from?: string,
    to?: string,
    targetSellerId?: string,
    channel?: string,
    topLimit: number = 10,
  ) {
    const { current } = this.resolveDateRange(period, from, to);
    const fromDate = current.from;
    const toDate = current.to;

    // Si el usuario es VENDEDOR, solo ve su propio reporte
    const isVendedor = currentUser.role === UserRole.VENDEDOR;
    const filterSellerId = isVendedor ? currentUser.sub : targetSellerId;

    // Obtener los vendedores del negocio
    const sellersWhere: any = {
      businessId,
      role: UserRole.VENDEDOR,
    };
    if (filterSellerId) {
      sellersWhere.id = filterSellerId;
    }

    const sellers = await this.prisma.user.findMany({
      where: sellersWhere,
      select: { id: true, name: true, email: true },
      orderBy: { name: 'asc' },
    });

    if (sellers.length === 0) {
      return {
        period: {
          from: formatDateInTimezone(fromDate, 'America/Managua'),
          to: formatDateInTimezone(toDate, 'America/Managua'),
        },
        sellers: [],
        _rawResults: [],
      };
    }

    const sellerIds = sellers.map((s) => s.id);
    const toCents = (v: any) => Math.round((Number(v) || 0) * 100);
    const fromCents = (c: number) => Math.round(c) / 100;
    const round3 = (v: any) => Math.round((Number(v) || 0) * 1000) / 1000;

    // 371d: Reusar la misma CTE de products-sold (estados válidos, neto pre-IVA descontando
    // descuento global, devoluciones por quantity - returnedQty, sin línea de envío),
    // aplicando filtro origin='SELLER' solo cuando la venta viene de un ticket de dos pasos.
    const sellerLinesFilter = {
      sellerIds,
      channel: channel?.trim() || undefined,
      respectPresaleOrigin: true,
      includeCost: false,
    };

    const [allTickets, sellerSummaries, sellerProductRows] = await Promise.all([
      this.prisma.presaleTicket.findMany({
        where: {
          businessId,
          sellerId: { in: sellerIds },
          sentAt: { gte: fromDate, lte: toDate },
        },
        select: {
          id: true,
          sellerId: true,
          status: true,
          total: true,
        },
      }),
      this.prisma.$queryRaw<
        Array<{
          sellerId: string;
          salesCount: number;
          grossRevenue: number;
          netRevenue: number;
          unitsSold: number;
        }>
      >`
        WITH ${this.getProductsSoldLinesSql(businessId, fromDate, toDate, sellerLinesFilter)}
        SELECT
          seller_id AS "sellerId",
          COUNT(DISTINCT sale_id)::int AS "salesCount",
          COALESCE(SUM(gross_line_revenue), 0)::float AS "grossRevenue",
          COALESCE(SUM(line_revenue), 0)::float AS "netRevenue",
          COALESCE(SUM(net_base_qty), 0)::float AS "unitsSold"
        FROM ps_lines
        GROUP BY seller_id;
      `,
      this.prisma.$queryRaw<
        Array<{
          sellerId: string;
          groupKey: string;
          productId: string | null;
          productName: string | null;
          units: number;
          revenue: number;
        }>
      >`
        WITH ${this.getProductsSoldLinesSql(businessId, fromDate, toDate, sellerLinesFilter)}
        SELECT
          seller_id AS "sellerId",
          group_key AS "groupKey",
          (ARRAY_AGG(product_id ORDER BY sale_created_at DESC))[1] AS "productId",
          (ARRAY_AGG(product_name ORDER BY sale_created_at DESC))[1] AS "productName",
          COALESCE(SUM(net_base_qty), 0)::float AS units,
          COALESCE(SUM(line_revenue), 0)::float AS revenue
        FROM ps_lines
        WHERE net_pres_qty > 0
        GROUP BY seller_id, group_key;
      `,
    ]);

    const ticketsBySeller = new Map<string, typeof allTickets>();
    for (const t of allTickets) {
      const list = ticketsBySeller.get(t.sellerId) || [];
      list.push(t);
      ticketsBySeller.set(t.sellerId, list);
    }

    const summaryBySeller = new Map(sellerSummaries.map((row) => [row.sellerId, row]));

    const productsBySeller = new Map<
      string,
      Array<{ productId: string; productName: string; units: number; revenue: number; _revenueCents: number }>
    >();
    for (const row of sellerProductRows) {
      const list = productsBySeller.get(row.sellerId) || [];
      const revCents = toCents(row.revenue);
      list.push({
        productId: row.productId || '',
        productName: row.productName || 'Sin nombre',
        units: round3(row.units),
        revenue: fromCents(revCents),
        _revenueCents: revCents,
      });
      productsBySeller.set(row.sellerId, list);
    }

    const results = sellers.map((seller) => {
      const tickets = ticketsBySeller.get(seller.id) || [];
      const ticketsSent = tickets.length;
      const ticketsCharged = tickets.filter((t) => t.status === 'CHARGED').length;
      const ticketsCancelled = tickets.filter((t) => t.status === 'CANCELLED').length;
      const ticketsExpired = tickets.filter((t) => t.status === 'EXPIRED').length;
      const conversionRate =
        ticketsSent > 0 ? Math.round((ticketsCharged / ticketsSent) * 10000) / 100 : 0;

      const summary = summaryBySeller.get(seller.id);
      const rawProducts = (productsBySeller.get(seller.id) || []).sort(
        (a, b) => b._revenueCents - a._revenueCents || b.units - a.units,
      );

      let netSalesCents = 0;
      let unitsSoldSum = 0;
      for (const p of rawProducts) {
        netSalesCents += p._revenueCents;
        unitsSoldSum += p.units;
      }

      const rawGrossCents = toCents(summary?.grossRevenue || 0);
      const grossSalesCents = Math.max(netSalesCents, rawGrossCents);
      const returnsCents = Math.max(0, grossSalesCents - netSalesCents);

      const salesCount = Number(summary?.salesCount || 0);
      const chargedOrSalesCount = ticketsCharged > 0 ? ticketsCharged : salesCount;
      const averageTicket =
        chargedOrSalesCount > 0
          ? fromCents(Math.round(netSalesCents / chargedOrSalesCount))
          : 0;

      const allProductsSorted = rawProducts.map(({ _revenueCents, ...p }) => p);
      const productsCount = allProductsSorted.length;
      const topProducts = allProductsSorted.slice(0, topLimit);

      return {
        sellerId: seller.id,
        sellerName: seller.name || seller.email,
        ticketsSent,
        ticketsCharged,
        ticketsCancelled,
        ticketsExpired,
        conversionRate,
        grossSales: fromCents(grossSalesCents),
        returnsDiscounted: fromCents(returnsCents),
        netSales: fromCents(netSalesCents),
        salesCount,
        averageTicket,
        unitsSold: round3(unitsSoldSum),
        productsCount,
        topProducts,
        _allProducts: allProductsSorted,
      };
    });

    return {
      period: {
        from: formatDateInTimezone(fromDate, 'America/Managua'),
        to: formatDateInTimezone(toDate, 'America/Managua'),
      },
      sellers: results.map(({ _allProducts, ...s }) => s),
      _rawResults: results,
    };
  }

  async exportSalesBySellerCsv(
    businessId: string,
    currentUser: JwtPayload,
    period?: string,
    from?: string,
    to?: string,
    targetSellerId?: string,
    channel?: string,
  ): Promise<{ filename: string; csvData: string }> {
    const report: any = await this.getSalesBySeller(
      businessId,
      currentUser,
      period,
      from,
      to,
      targetSellerId,
      channel,
      10000,
    );
    const rawSellers = report._rawResults || report.sellers;

    const bom = '\uFEFF';
    const sep = ',';
    let csv = bom;

    csv += `REPORTE DE VENTAS POR VENDEDOR\r\n`;
    csv += `Período${sep}"${report.period.from}" al "${report.period.to}"\r\n`;
    csv += `Generado${sep}"${new Date().toISOString()}"\r\n\r\n`;

    csv += `RESUMEN POR VENDEDOR\r\n`;
    csv += `Vendedor${sep}Tickets Enviados${sep}Tickets Cobrados${sep}Conversión${sep}Venta Bruta${sep}Devoluciones${sep}Venta Neta${sep}Ticket Promedio${sep}Unidades\r\n`;

    let totalSent = 0;
    let totalCharged = 0;
    let totalGross = 0;
    let totalReturns = 0;
    let totalNet = 0;
    let totalUnits = 0;

    for (const s of rawSellers) {
      totalSent += s.ticketsSent || 0;
      totalCharged += s.ticketsCharged || 0;
      totalGross += s.grossSales || 0;
      totalReturns += s.returnsDiscounted || 0;
      totalNet += s.netSales || 0;
      totalUnits += s.unitsSold || 0;

      csv += `"${s.sellerName}"${sep}${s.ticketsSent}${sep}${s.ticketsCharged}${sep}${s.conversionRate.toFixed(2)}%${sep}${s.grossSales.toFixed(2)}${sep}${s.returnsDiscounted.toFixed(2)}${sep}${s.netSales.toFixed(2)}${sep}${s.averageTicket.toFixed(2)}${sep}${s.unitsSold.toFixed(2)}\r\n`;
    }

    const totalAvgTicket = totalCharged > 0 ? (totalNet / totalCharged) : 0;
    const totalConversion = totalSent > 0 ? ((totalCharged / totalSent) * 100) : 0;
    csv += `TOTALES${sep}${totalSent}${sep}${totalCharged}${sep}${totalConversion.toFixed(2)}%${sep}${totalGross.toFixed(2)}${sep}${totalReturns.toFixed(2)}${sep}${totalNet.toFixed(2)}${sep}${totalAvgTicket.toFixed(2)}${sep}${totalUnits.toFixed(2)}\r\n\r\n`;

    csv += `PRODUCTOS VENDIDOS POR VENDEDOR\r\n`;
    csv += `Vendedor${sep}Producto${sep}Unidades${sep}Venta\r\n`;
    for (const s of rawSellers) {
      const prods = s._allProducts || s.topProducts || [];
      for (const p of prods) {
        csv += `"${s.sellerName}"${sep}"${p.productName}"${sep}${p.units.toFixed(2)}${sep}${p.revenue.toFixed(2)}\r\n`;
      }
    }
    csv += `\r\n`;

    const fromClean = (report.period.from || '').split('T')[0];
    const toClean = (report.period.to || '').split('T')[0];
    const filename = `ventas_por_vendedor_${fromClean}_${toClean}.csv`;

    return { filename, csvData: csv };
  }

  // ═══════════════════════════════════════════════
  // REPORTES DE CANALES DE VENTA (221a)
  // ═══════════════════════════════════════════════

  /**
   * GET /pos/reports/sales-by-channel
   * Resumen y desglose por canal (MOSTRADOR, DOMICILIO, PEDIDOSYA)
   */
  async getSalesByChannelReport(
    businessId: string,
    period?: string,
    from?: string,
    to?: string,
  ) {
    const range = this.resolveDateRange(period, from, to);
    const startDate = range.current.from;
    const endDate = range.current.to;

    const channelsRaw: any[] = await this.prisma.$queryRaw`
      SELECT
        COALESCE(s."channel", 'MOSTRADOR') AS channel,
        COUNT(s.id)::int AS count,
        COALESCE(SUM(s.total), 0)::float AS gross,
        COALESCE(SUM(s."taxAmount"), 0)::float AS tax,
        COALESCE(SUM(s.subtotal - s."discountAmount"), 0)::float AS net,
        COALESCE(SUM(items_sum.qty), 0)::float AS units
      FROM pos_sales s
      LEFT JOIN (
        SELECT "saleId", SUM(quantity)::float AS qty
        FROM pos_sale_items
        GROUP BY "saleId"
      ) items_sum ON items_sum."saleId" = s.id
      WHERE s."businessId" = ${businessId}
        AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
        AND (s."createdAt" AT TIME ZONE 'UTC') >= ${startDate} AND (s."createdAt" AT TIME ZONE 'UTC') <= ${endDate}
      GROUP BY COALESCE(s."channel", 'MOSTRADOR')
    `;

    const totalGrossAll = channelsRaw.reduce((sum, r) => sum + Number(r.gross || 0), 0);

    const validChannels = ['MOSTRADOR', 'DOMICILIO', 'PEDIDOSYA'];
    const summary = validChannels.map((ch) => {
      const found = channelsRaw.find((r) => r.channel === ch) || {
        count: 0,
        gross: 0,
        tax: 0,
        net: 0,
        units: 0,
      };
      const count = Number(found.count || 0);
      const gross = Math.round(Number(found.gross || 0) * 100) / 100;
      const tax = Math.round(Number(found.tax || 0) * 100) / 100;
      const net = Math.round(Number(found.net || 0) * 100) / 100;
      const units = Math.round(Number(found.units || 0) * 1000) / 1000;
      const avgTicket = count > 0 ? Math.round((gross / count) * 100) / 100 : 0;
      const pctOfTotal = totalGrossAll > 0 ? Math.round((gross / totalGrossAll) * 10000) / 100 : 0;

      return {
        channel: ch,
        count,
        gross,
        tax,
        net,
        units,
        avgTicket,
        pctOfTotal,
      };
    });

    const byDayRaw: any[] = await this.prisma.$queryRaw`
      SELECT
        TO_CHAR((s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Managua', 'YYYY-MM-DD') AS date,
        COALESCE(s."channel", 'MOSTRADOR') AS channel,
        COUNT(s.id)::int AS count,
        COALESCE(SUM(s.total), 0)::float AS gross
      FROM pos_sales s
      WHERE s."businessId" = ${businessId}
        AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
        AND (s."createdAt" AT TIME ZONE 'UTC') >= ${startDate} AND (s."createdAt" AT TIME ZONE 'UTC') <= ${endDate}
      GROUP BY TO_CHAR((s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Managua', 'YYYY-MM-DD'), COALESCE(s."channel", 'MOSTRADOR')
      ORDER BY date ASC, channel ASC;
    `;

    const byHourRaw: any[] = await this.prisma.$queryRaw`
      SELECT
        EXTRACT(HOUR FROM (s."createdAt" AT TIME ZONE 'UTC') AT TIME ZONE 'America/Managua')::int AS hour,
        COALESCE(s."channel", 'MOSTRADOR') AS channel,
        COUNT(s.id)::int AS count,
        COALESCE(SUM(s.total), 0)::float AS gross
      FROM pos_sales s
      WHERE s."businessId" = ${businessId}
        AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
        AND (s."createdAt" AT TIME ZONE 'UTC') >= ${startDate} AND (s."createdAt" AT TIME ZONE 'UTC') <= ${endDate}
      GROUP BY hour, COALESCE(s."channel", 'MOSTRADOR')
      ORDER BY hour ASC, channel ASC;
    `;

    return {
      period: { from: range.current.fromIso, to: range.current.toIso },
      totalGross: Math.round(totalGrossAll * 100) / 100,
      summary,
      byDay: byDayRaw.map((r) => ({
        date: r.date,
        channel: r.channel,
        count: r.count,
        gross: Math.round(r.gross * 100) / 100,
      })),
      byHour: byHourRaw.map((r) => ({
        hour: r.hour,
        channel: r.channel,
        count: r.count,
        gross: Math.round(r.gross * 100) / 100,
      })),
    };
  }

  async exportSalesByChannelCsv(
    businessId: string,
    period?: string,
    from?: string,
    to?: string,
  ): Promise<{ filename: string; csvData: string }> {
    const report = await this.getSalesByChannelReport(businessId, period, from, to);
    const bom = '\uFEFF';
    const sep = ',';
    let csv = bom;

    csv += `REPORTE DE VENTAS POR CANAL\r\n`;
    csv += `Período${sep}"${report.period.from}" al "${report.period.to}"\r\n`;
    csv += `Generado${sep}"${new Date().toISOString()}"\r\n\r\n`;

    csv += `RESUMEN POR CANAL\r\n`;
    csv += `Canal${sep}Ventas (Cant)${sep}Bruto${sep}Impuesto${sep}Neto${sep}Unidades${sep}Ticket Promedio${sep}% del Total\r\n`;
    for (const s of report.summary) {
      csv += `"${s.channel}"${sep}${s.count}${sep}${s.gross.toFixed(2)}${sep}${s.tax.toFixed(2)}${sep}${s.net.toFixed(2)}${sep}${s.units.toFixed(2)}${sep}${s.avgTicket.toFixed(2)}${sep}${s.pctOfTotal.toFixed(2)}%\r\n`;
    }
    csv += `\r\n`;

    csv += `VENTAS POR DÍA Y CANAL\r\n`;
    csv += `Fecha${sep}Canal${sep}Ventas (Cant)${sep}Monto Bruto\r\n`;
    for (const d of report.byDay) {
      csv += `"${d.date}"${sep}"${d.channel}"${sep}${d.count}${sep}${d.gross.toFixed(2)}\r\n`;
    }
    csv += `\r\n`;

    const fromClean = (report.period.from || '').split('T')[0];
    const toClean = (report.period.to || '').split('T')[0];
    const filename = `ventas_por_canal_${fromClean}_${toClean}.csv`;

    return { filename, csvData: csv };
  }

  /**
   * GET /pos/reports/domicilio
   * Pedidos a domicilio, tarifas cobradas y desglose por repartidor y dirección
   */
  async getDomicilioReport(
    businessId: string,
    period?: string,
    from?: string,
    to?: string,
    driverId?: string,
  ) {
    const range = this.resolveDateRange(period, from, to);
    const startDate = range.current.from;
    const endDate = range.current.to;

    const driverFilter = driverId ? { deliveryDriverId: driverId } : {};

    const sales = await this.prisma.sale.findMany({
      where: {
        businessId,
        channel: 'DOMICILIO',
        status: { in: ['COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED'] },
        createdAt: { gte: startDate, lte: endDate },
        ...driverFilter,
      },
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        invoiceNumber: true,
        createdAt: true,
        occurredAt: true,
        customerName: true,
        deliveryAddress: true,
        deliveryPhone: true,
        deliveryReference: true,
        deliveryDriverId: true,
        deliveryDriverName: true,
        deliveryFee: true,
        total: true,
        status: true,
      },
    });

    const totalOrders = sales.length;
    const totalSales = sales.reduce((sum, s) => sum + Number(s.total || 0), 0);
    const totalDeliveryFees = sales.reduce((sum, s) => sum + Number(s.deliveryFee || 0), 0);

    const driverStatsMap = new Map<string, { driverId: string | null; driverName: string; ordersCount: number; totalFees: number; totalSales: number }>();
    const addressStatsMap = new Map<string, { address: string; ordersCount: number }>();

    for (const s of sales) {
      const dKey = s.deliveryDriverId || s.deliveryDriverName || 'SIN_ASIGNAR';
      const dName = s.deliveryDriverName || (s.deliveryDriverId ? 'Repartidor' : 'Sin asignar');
      const dEntry = driverStatsMap.get(dKey) || {
        driverId: s.deliveryDriverId || null,
        driverName: dName,
        ordersCount: 0,
        totalFees: 0,
        totalSales: 0,
      };
      dEntry.ordersCount++;
      dEntry.totalFees += Number(s.deliveryFee || 0);
      dEntry.totalSales += Number(s.total || 0);
      driverStatsMap.set(dKey, dEntry);

      if (s.deliveryAddress) {
        const addrKey = s.deliveryAddress.trim().toLowerCase();
        const aEntry = addressStatsMap.get(addrKey) || { address: s.deliveryAddress.trim(), ordersCount: 0 };
        aEntry.ordersCount++;
        addressStatsMap.set(addrKey, aEntry);
      }
    }

    const byDriver = Array.from(driverStatsMap.values()).map((d) => ({
      ...d,
      totalFees: Math.round(d.totalFees * 100) / 100,
      totalSales: Math.round(d.totalSales * 100) / 100,
    })).sort((a, b) => b.ordersCount - a.ordersCount);

    const byAddress = Array.from(addressStatsMap.values())
      .sort((a, b) => b.ordersCount - a.ordersCount)
      .slice(0, 15);

    return {
      period: { from: range.current.fromIso, to: range.current.toIso },
      totalOrders,
      totalSales: Math.round(totalSales * 100) / 100,
      totalDeliveryFees: Math.round(totalDeliveryFees * 100) / 100,
      byDriver,
      byAddress,
      orders: sales.map((s) => ({
        id: s.id,
        invoiceNumber: s.invoiceNumber,
        date: s.occurredAt || s.createdAt,
        customerName: s.customerName,
        deliveryAddress: s.deliveryAddress,
        deliveryPhone: s.deliveryPhone,
        deliveryReference: s.deliveryReference,
        deliveryDriverName: s.deliveryDriverName,
        deliveryFee: s.deliveryFee != null ? Number(s.deliveryFee) : 0,
        total: Number(s.total),
        status: s.status,
      })),
    };
  }

  async exportDomicilioReportCsv(
    businessId: string,
    period?: string,
    from?: string,
    to?: string,
    driverId?: string,
  ): Promise<{ filename: string; csvData: string }> {
    const report = await this.getDomicilioReport(businessId, period, from, to, driverId);
    const bom = '\uFEFF';
    const sep = ',';
    let csv = bom;

    csv += `REPORTE DE VENTAS A DOMICILIO\r\n`;
    csv += `Período${sep}"${report.period.from}" al "${report.period.to}"\r\n`;
    csv += `Generado${sep}"${new Date().toISOString()}"\r\n\r\n`;

    csv += `RESUMEN\r\n`;
    csv += `Total Pedidos${sep}${report.totalOrders}\r\n`;
    csv += `Total Ventas${sep}${report.totalSales.toFixed(2)}\r\n`;
    csv += `Total Envíos Cobrados${sep}${report.totalDeliveryFees.toFixed(2)}\r\n\r\n`;

    csv += `POR REPARTIDOR\r\n`;
    csv += `Repartidor${sep}Pedidos${sep}Total Envíos${sep}Total Ventas\r\n`;
    for (const d of report.byDriver) {
      csv += `"${d.driverName}"${sep}${d.ordersCount}${sep}${d.totalFees.toFixed(2)}${sep}${d.totalSales.toFixed(2)}\r\n`;
    }
    csv += `\r\n`;

    csv += `DETALLE DE PEDIDOS\r\n`;
    csv += `Comprobante${sep}Fecha${sep}Cliente${sep}Dirección${sep}Teléfono${sep}Repartidor${sep}Envío${sep}Total\r\n`;
    for (const o of report.orders) {
      const dateStr = o.date ? new Date(o.date).toISOString().split('T')[0] : '';
      csv += `"${o.invoiceNumber}"${sep}"${dateStr}"${sep}"${o.customerName || ''}"${sep}"${o.deliveryAddress || ''}"${sep}"${o.deliveryPhone || ''}"${sep}"${o.deliveryDriverName || ''}"${sep}${o.deliveryFee.toFixed(2)}${sep}${o.total.toFixed(2)}\r\n`;
    }
    csv += `\r\n`;

    const fromClean = (report.period.from || '').split('T')[0];
    const toClean = (report.period.to || '').split('T')[0];
    const filename = `ventas_domicilio_${fromClean}_${toClean}.csv`;

    return { filename, csvData: csv };
  }

  /**
   * GET /pos/reports/pedidosya
   * Reporte financiero de PedidosYa (comisiones, impuestos, net payout, estatus de liquidación)
   */
  async getPedidosYaReport(
    businessId: string,
    period?: string,
    from?: string,
    to?: string,
    status?: string,
    paymentMode?: string,
  ) {
    const range = this.resolveDateRange(period, from, to);
    const startDate = range.current.from;
    const endDate = range.current.to;

    const extraWhere: any = {};
    if (status) {
      extraWhere.pedidosYaSettlementStatus = status;
    }
    if (paymentMode) {
      extraWhere.pedidosYaPaymentMode = paymentMode;
    }

    const sales = await this.prisma.sale.findMany({
      where: {
        businessId,
        channel: 'PEDIDOSYA',
        status: { in: ['COMPLETED', 'PARTIALLY_RETURNED'] },
        createdAt: { gte: startDate, lte: endDate },
        ...extraWhere,
      },
      include: {
        items: true,
        returns: {
          select: {
            refundAmount: true,
          },
        },
        pedidosYaSettlement: {
          select: {
            depositDate: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const totalOrders = sales.length;
    let grossTotal = 0;
    let totalCommission = 0;
    let totalTax = 0;
    let totalAppGross = 0;

    const byPaymentMode = {
      APP: { count: 0, total: 0, commission: 0, tax: 0, netPayout: 0 },
      EFECTIVO: { count: 0, total: 0, commission: 0, tax: 0, netPayout: 0 },
    };

    const bySettlementStatus = {
      PENDIENTE: { count: 0, total: 0, netPayout: 0 },
      LIQUIDADO: { count: 0, total: 0, netPayout: 0 },
    };

    const productMap = new Map<string, { productId: string | null; productName: string; quantity: number; gross: number }>();

    for (const s of sales) {
      const fees = this.calculatePedidosYaOrderFees(s);
      const tot = fees.effectiveTotal;
      const comm = fees.commission;
      const tx = fees.tax;
      const pMode = s.pedidosYaPaymentMode === 'EFECTIVO' ? 'EFECTIVO' : 'APP';
      const sStatus = s.pedidosYaSettlementStatus === 'LIQUIDADO' ? 'LIQUIDADO' : 'PENDIENTE';

      grossTotal += tot;
      totalCommission += comm;
      totalTax += tx;

      if (pMode === 'APP') {
        totalAppGross += tot;
        byPaymentMode.APP.count++;
        byPaymentMode.APP.total += tot;
        byPaymentMode.APP.commission += comm;
        byPaymentMode.APP.tax += tx;
      } else {
        byPaymentMode.EFECTIVO.count++;
        byPaymentMode.EFECTIVO.total += tot;
        byPaymentMode.EFECTIVO.commission += comm;
        byPaymentMode.EFECTIVO.tax += tx;
      }

      const orderNet = pMode === 'APP' ? (tot - comm - tx) : (-comm - tx);

      if (sStatus === 'LIQUIDADO') {
        bySettlementStatus.LIQUIDADO.count++;
        bySettlementStatus.LIQUIDADO.total += tot;
        bySettlementStatus.LIQUIDADO.netPayout += orderNet;
      } else {
        bySettlementStatus.PENDIENTE.count++;
        bySettlementStatus.PENDIENTE.total += tot;
        bySettlementStatus.PENDIENTE.netPayout += orderNet;
      }

      for (const item of s.items) {
        const pKey = item.productId || item.productName;
        const pEntry = productMap.get(pKey) || {
          productId: item.productId || null,
          productName: item.productName,
          quantity: 0,
          gross: 0,
        };
        pEntry.quantity += Number(item.quantity || 0);
        pEntry.gross += Number(item.subtotal || 0);
        productMap.set(pKey, pEntry);
      }
    }

    // netPayout = ventas APP - comisiones e impuestos de TODOS los pedidos
    const netPayout = totalAppGross - totalCommission - totalTax;

    byPaymentMode.APP.netPayout = Math.round((byPaymentMode.APP.total - byPaymentMode.APP.commission - byPaymentMode.APP.tax) * 100) / 100;
    byPaymentMode.APP.total = Math.round(byPaymentMode.APP.total * 100) / 100;
    byPaymentMode.APP.commission = Math.round(byPaymentMode.APP.commission * 100) / 100;
    byPaymentMode.APP.tax = Math.round(byPaymentMode.APP.tax * 100) / 100;

    byPaymentMode.EFECTIVO.total = Math.round(byPaymentMode.EFECTIVO.total * 100) / 100;
    byPaymentMode.EFECTIVO.commission = Math.round(byPaymentMode.EFECTIVO.commission * 100) / 100;
    byPaymentMode.EFECTIVO.tax = Math.round(byPaymentMode.EFECTIVO.tax * 100) / 100;
    byPaymentMode.EFECTIVO.netPayout = Math.round((-byPaymentMode.EFECTIVO.commission - byPaymentMode.EFECTIVO.tax) * 100) / 100;

    bySettlementStatus.PENDIENTE.total = Math.round(bySettlementStatus.PENDIENTE.total * 100) / 100;
    bySettlementStatus.PENDIENTE.netPayout = Math.round(bySettlementStatus.PENDIENTE.netPayout * 100) / 100;
    bySettlementStatus.LIQUIDADO.total = Math.round(bySettlementStatus.LIQUIDADO.total * 100) / 100;
    bySettlementStatus.LIQUIDADO.netPayout = Math.round(bySettlementStatus.LIQUIDADO.netPayout * 100) / 100;

    const topProducts = Array.from(productMap.values())
      .sort((a, b) => b.quantity - a.quantity)
      .slice(0, 10)
      .map((p) => ({
        ...p,
        quantity: Math.round(p.quantity * 1000) / 1000,
        gross: Math.round(p.gross * 100) / 100,
      }));

    return {
      period: { from: range.current.fromIso, to: range.current.toIso },
      summary: {
        totalOrders,
        grossTotal: Math.round(grossTotal * 100) / 100,
        totalCommission: Math.round(totalCommission * 100) / 100,
        totalTax: Math.round(totalTax * 100) / 100,
        netPayout: Math.round(netPayout * 100) / 100,
      },
      byPaymentMode,
      bySettlementStatus,
      topProducts,
      orders: sales.map((s) => {
        const fees = this.calculatePedidosYaOrderFees(s);
        const tot = fees.effectiveTotal;
        const refundSum = fees.refundSum;
        const commPct = fees.commPct;
        const taxPct = fees.taxPct;
        const comm = fees.commission;
        const tx = fees.tax;
        const pMode = s.pedidosYaPaymentMode === 'EFECTIVO' ? 'EFECTIVO' : 'APP';
        const orderNet = pMode === 'APP' ? Math.round((tot - comm - tx) * 100) / 100 : Math.round((-comm - tx) * 100) / 100;

        return {
          id: s.id,
          invoiceNumber: s.invoiceNumber,
          pedidosYaOrderNumber: s.pedidosYaOrderNumber,
          date: s.occurredAt || s.createdAt,
          total: tot,
          originalTotal: Number(s.total || 0),
          refundedAmount: refundSum,
          commissionPct: commPct,
          taxPct,
          commissionAmount: comm,
          taxAmount: tx,
          netPayout: orderNet,
          paymentMode: pMode,
          settlementStatus: s.pedidosYaSettlementStatus || 'PENDIENTE',
          settlementDate: s.pedidosYaSettlement?.depositDate || null,
        };
      }),
    };
  }

  /**
   * 263a - Reporte consolidado de propinas ACTIVE (sin mezclar con ventas ni IVA).
   */
  async getTipsReport(
    businessId: string,
    filters: {
      period?: string;
      from?: string;
      to?: string;
      waiterId?: string;
      paymentMethod?: string;
      cashRegisterId?: string;
    } = {},
  ) {
    const range = this.resolveDateRange(filters.period, filters.from, filters.to);
    const where: Prisma.SaleTipWhereInput = {
      businessId,
      status: 'ACTIVE',
      createdAt: {
        gte: range.current.from,
        lte: range.current.to,
      },
    };

    if (filters.waiterId) {
      where.waiterId = filters.waiterId;
    }
    if (filters.paymentMethod) {
      const pm = filters.paymentMethod.toUpperCase().trim();
      if (!['EFECTIVO', 'TARJETA', 'TRANSFERENCIA'].includes(pm)) {
        throw new BadRequestException('Método de pago inválido para filtro de propinas');
      }
      where.paymentMethod = pm;
    }
    if (filters.cashRegisterId) {
      where.cashRegisterId = filters.cashRegisterId;
    }

    const tips = await this.prisma.saleTip.findMany({
      where,
      orderBy: { createdAt: 'desc' },
    });

    // 319a: Propinas ya entregadas cuya venta fue anulada posteriormente
    const voidedPaidWhere: Prisma.SaleTipWhereInput = {
      ...where,
      status: 'VOIDED',
      paidAt: { not: null },
    };
    const voidedPaidTipsRaw = await this.prisma.saleTip.findMany({
      where: voidedPaidWhere,
      orderBy: { createdAt: 'desc' },
      include: {
        sale: { select: { id: true, invoiceNumber: true } },
      },
    });

    // 319a: Entregas de propinas (pos_tip_payouts) en el período
    const payoutWhere: Prisma.TipPayoutWhereInput = {
      businessId,
      createdAt: {
        gte: range.current.from,
        lte: range.current.to,
      },
    };
    if (filters.waiterId) {
      payoutWhere.waiterId = filters.waiterId;
    }
    if (filters.cashRegisterId) {
      payoutWhere.cashRegisterId = filters.cashRegisterId;
    }
    const payoutsRaw = await this.prisma.tipPayout.findMany({
      where: payoutWhere,
      orderBy: { createdAt: 'desc' },
    });

    let baseTotalDec = new Prisma.Decimal(0);
    let paidBaseTotalDec = new Prisma.Decimal(0);
    let pendingBaseTotalDec = new Prisma.Decimal(0);
    const byMethodMap = new Map<string, { paymentMethod: string; count: number; baseTotal: Prisma.Decimal }>();
    const byCurrencyMap = new Map<string, { currency: string; count: number; amount: Prisma.Decimal; baseTotal: Prisma.Decimal }>();
    const byWaiterMap = new Map<
      string,
      {
        waiterId: string | null;
        waiterName: string;
        count: number;
        baseTotal: Prisma.Decimal;
        cashNio: Prisma.Decimal;
        cashUsd: Prisma.Decimal;
        card: Prisma.Decimal;
        transfer: Prisma.Decimal;
        paidBase: Prisma.Decimal;
        pendingBase: Prisma.Decimal;
        payouts: Array<{
          id: string;
          cashRegisterId: string;
          amountNio: number;
          amountUsd: number;
          cashMovementIds: any;
          createdById: string;
          clientRequestId: string;
          createdAt: Date;
        }>;
      }
    >();

    const getOrCreateWaiterEntry = (waiterId: string | null, waiterName: string | null) => {
      const wKey = waiterId ? String(waiterId) : 'SIN_MESERO';
      let wEntry = byWaiterMap.get(wKey);
      if (!wEntry) {
        wEntry = {
          waiterId: waiterId || null,
          waiterName: waiterId ? (waiterName || 'Mesero') : 'Sin mesero',
          count: 0,
          baseTotal: new Prisma.Decimal(0),
          cashNio: new Prisma.Decimal(0),
          cashUsd: new Prisma.Decimal(0),
          card: new Prisma.Decimal(0),
          transfer: new Prisma.Decimal(0),
          paidBase: new Prisma.Decimal(0),
          pendingBase: new Prisma.Decimal(0),
          payouts: [],
        };
        byWaiterMap.set(wKey, wEntry);
      }
      return wEntry;
    };

    for (const t of tips) {
      const amtDec = new Prisma.Decimal(t.amount.toString());
      const baseDec = new Prisma.Decimal(t.amountBase.toString());
      const method = (t.paymentMethod || '').toUpperCase();
      const currency = (t.currency || 'NIO').toUpperCase();
      const isPaid = Boolean(t.paidAt || t.payoutId);

      baseTotalDec = baseTotalDec.plus(baseDec);
      if (isPaid) {
        paidBaseTotalDec = paidBaseTotalDec.plus(baseDec);
      } else {
        pendingBaseTotalDec = pendingBaseTotalDec.plus(baseDec);
      }

      let mEntry = byMethodMap.get(method);
      if (!mEntry) {
        mEntry = { paymentMethod: method, count: 0, baseTotal: new Prisma.Decimal(0) };
        byMethodMap.set(method, mEntry);
      }
      mEntry.count += 1;
      mEntry.baseTotal = mEntry.baseTotal.plus(baseDec);

      let cEntry = byCurrencyMap.get(currency);
      if (!cEntry) {
        cEntry = { currency, count: 0, amount: new Prisma.Decimal(0), baseTotal: new Prisma.Decimal(0) };
        byCurrencyMap.set(currency, cEntry);
      }
      cEntry.count += 1;
      cEntry.amount = cEntry.amount.plus(amtDec);
      cEntry.baseTotal = cEntry.baseTotal.plus(baseDec);

      const wEntry = getOrCreateWaiterEntry(t.waiterId || null, t.waiterName || null);
      wEntry.count += 1;
      wEntry.baseTotal = wEntry.baseTotal.plus(baseDec);
      if (method === 'EFECTIVO') {
        if (currency === 'USD') {
          wEntry.cashUsd = wEntry.cashUsd.plus(amtDec);
        } else {
          wEntry.cashNio = wEntry.cashNio.plus(amtDec);
        }
      } else if (method === 'TARJETA') {
        wEntry.card = wEntry.card.plus(baseDec);
      } else if (method === 'TRANSFERENCIA') {
        wEntry.transfer = wEntry.transfer.plus(baseDec);
      }
      if (isPaid) {
        wEntry.paidBase = wEntry.paidBase.plus(baseDec);
      } else {
        wEntry.pendingBase = wEntry.pendingBase.plus(baseDec);
      }
    }

    for (const p of payoutsRaw) {
      const wEntry = getOrCreateWaiterEntry(p.waiterId || null, p.waiterName || null);
      wEntry.payouts.push({
        id: p.id,
        cashRegisterId: p.cashRegisterId,
        amountNio: Number(new Prisma.Decimal(p.amountNio.toString()).toDecimalPlaces(2)),
        amountUsd: Number(new Prisma.Decimal(p.amountUsd.toString()).toDecimalPlaces(2)),
        cashMovementIds: Array.isArray(p.cashMovementIds) ? p.cashMovementIds : [],
        createdById: p.createdById,
        clientRequestId: p.clientRequestId,
        createdAt: p.createdAt,
      });
    }

    let voidedPaidBaseDec = new Prisma.Decimal(0);
    const voidedPaidTips = voidedPaidTipsRaw.map((t) => {
      const baseDec = new Prisma.Decimal(t.amountBase.toString());
      voidedPaidBaseDec = voidedPaidBaseDec.plus(baseDec);
      return {
        id: t.id,
        saleId: t.saleId,
        invoiceNumber: t.sale?.invoiceNumber || null,
        waiterId: t.waiterId || null,
        waiterName: t.waiterId ? (t.waiterName || 'Mesero') : 'Sin mesero',
        amount: Number(new Prisma.Decimal(t.amount.toString()).toDecimalPlaces(2)),
        currency: t.currency || 'NIO',
        amountBase: Number(baseDec.toDecimalPlaces(2)),
        paymentMethod: t.paymentMethod,
        status: t.status,
        statusLabel: 'Entregada de una venta anulada',
        paidAt: t.paidAt,
        payoutId: t.payoutId,
        createdAt: t.createdAt,
      };
    });

    return {
      period: {
        from: range.current.fromIso,
        to: range.current.toIso,
      },
      totals: {
        count: tips.length,
        baseTotal: Number(baseTotalDec.toDecimalPlaces(2)),
        paidBase: Number(paidBaseTotalDec.toDecimalPlaces(2)),
        pendingBase: Number(pendingBaseTotalDec.toDecimalPlaces(2)),
        voidedPaidCount: voidedPaidTips.length,
        voidedPaidBase: Number(voidedPaidBaseDec.toDecimalPlaces(2)),
        byMethod: Array.from(byMethodMap.values()).map((m) => ({
          paymentMethod: m.paymentMethod,
          count: m.count,
          baseTotal: Number(m.baseTotal.toDecimalPlaces(2)),
        })),
        byCurrency: Array.from(byCurrencyMap.values()).map((c) => ({
          currency: c.currency,
          count: c.count,
          amount: Number(c.amount.toDecimalPlaces(2)),
          baseTotal: Number(c.baseTotal.toDecimalPlaces(2)),
        })),
      },
      byWaiter: Array.from(byWaiterMap.values())
        .map((w) => ({
          waiterId: w.waiterId,
          waiterName: w.waiterName,
          count: w.count,
          baseTotal: Number(w.baseTotal.toDecimalPlaces(2)),
          cashNio: Number(w.cashNio.toDecimalPlaces(2)),
          cashUsd: Number(w.cashUsd.toDecimalPlaces(2)),
          card: Number(w.card.toDecimalPlaces(2)),
          transfer: Number(w.transfer.toDecimalPlaces(2)),
          paidBase: Number(w.paidBase.toDecimalPlaces(2)),
          pendingBase: Number(w.pendingBase.toDecimalPlaces(2)),
          payouts: w.payouts,
        }))
        .sort((a, b) => b.baseTotal - a.baseTotal),
      voidedPaidTips,
    };
  }

  async exportPedidosYaReportCsv(
    businessId: string,
    period?: string,
    from?: string,
    to?: string,
    status?: string,
    paymentMode?: string,
  ): Promise<{ filename: string; csvData: string }> {
    const report = await this.getPedidosYaReport(businessId, period, from, to, status, paymentMode);
    const bom = '\uFEFF';
    const sep = ',';
    let csv = bom;

    csv += `REPORTE DE PEDIDOSYA\r\n`;
    csv += `Período${sep}"${report.period.from}" al "${report.period.to}"\r\n`;
    csv += `Generado${sep}"${new Date().toISOString()}"\r\n\r\n`;

    csv += `RESUMEN GENERAL\r\n`;
    csv += `Total Pedidos${sep}${report.summary.totalOrders}\r\n`;
    csv += `Venta Bruta Total${sep}${report.summary.grossTotal.toFixed(2)}\r\n`;
    csv += `Comisión Total${sep}${report.summary.totalCommission.toFixed(2)}\r\n`;
    csv += `Impuesto s/Comisión${sep}${report.summary.totalTax.toFixed(2)}\r\n`;
    csv += `Neto a Cobrar / Pagar${sep}${report.summary.netPayout.toFixed(2)}\r\n\r\n`;

    csv += `DETALLE DE PEDIDOS\r\n`;
    csv += `Comprobante${sep}Nº PedidosYa${sep}Fecha${sep}Modo Pago${sep}Total${sep}Comisión${sep}Impuesto${sep}Neto${sep}Estado Liquidación\r\n`;
    for (const o of report.orders) {
      const dateStr = o.date ? new Date(o.date).toISOString().split('T')[0] : '';
      csv += `"${o.invoiceNumber}"${sep}"${o.pedidosYaOrderNumber || ''}"${sep}"${dateStr}"${sep}"${o.paymentMode || ''}"${sep}${o.total.toFixed(2)}${sep}${o.commissionAmount.toFixed(2)}${sep}${o.taxAmount.toFixed(2)}${sep}${o.netPayout.toFixed(2)}${sep}"${o.settlementStatus}"\r\n`;
    }
    csv += `\r\n`;

    const fromClean = (report.period.from || '').split('T')[0];
    const toClean = (report.period.to || '').split('T')[0];
    const filename = `pedidosya_${fromClean}_${toClean}.csv`;

    return { filename, csvData: csv };
  }

  // ───────────────────────────────────────────────────────────────────────────
  // 333a — Reporte "Valor del inventario" (JSON y Excel .xlsx, solo lectura)
  // ───────────────────────────────────────────────────────────────────────────

  private slugifyFilenamePart(raw: string): string {
    const cleaned = (raw || 'negocio')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40);
    return cleaned || 'negocio';
  }

  private round2Val(n: number): number {
    return Math.round((Number(n) || 0) * 100) / 100;
  }

  private round3Val(n: number): number {
    return Math.round((Number(n) || 0) * 1000) / 1000;
  }

  private round4Val(n: number): number {
    return Math.round((Number(n) || 0) * 10000) / 10000;
  }

  async getInventoryValueReport(
    businessId: string,
    filters?: {
      categoryId?: string;
      search?: string;
      warehouseId?: string;
    },
  ) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        id: true,
        name: true,
        slug: true,
        currency: true,
        wholesaleEnabled: true,
        warehousesEnabled: true,
      },
    });

    if (!business) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'BUSINESS_NOT_FOUND',
        message: 'Negocio no encontrado.',
      });
    }

    const warehousesEnabled = Boolean(business.warehousesEnabled);
    const warehouseFilter = filters?.warehouseId?.trim() || undefined;

    if (warehouseFilter && !warehousesEnabled) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'WAREHOUSES_NOT_ENABLED',
        message: 'El módulo de bodegas no está activado para este negocio.',
      });
    }

    const currency = (business.currency || 'NIO').trim().toUpperCase();
    const currencySymbol =
      currency === 'USD' ? 'US$' : currency === 'NIO' ? 'C$' : currency;

    const categoryFilter = filters?.categoryId?.trim() || undefined;
    const searchFilter = filters?.search?.trim() || undefined;

    const where: Prisma.ProductWhereInput = {
      businessId,
      isActive: true,
      trackStock: true,
      isVariantParent: false,
      type: { not: 'SERVICE' },
    };

    if (categoryFilter) {
      if (
        categoryFilter.toUpperCase() === 'UNCATEGORIZED' ||
        categoryFilter.toLowerCase() === 'null'
      ) {
        where.categoryId = null;
      } else {
        where.categoryId = categoryFilter;
      }
    }

    if (searchFilter) {
      where.OR = [
        { name: { contains: searchFilter, mode: 'insensitive' } },
        { sku: { contains: searchFilter, mode: 'insensitive' } },
        { barcode: { contains: searchFilter, mode: 'insensitive' } },
        { parentProduct: { name: { contains: searchFilter, mode: 'insensitive' } } },
      ];
    }

    const rawProducts = await this.prisma.product.findMany({
      where,
      select: {
        id: true,
        name: true,
        sku: true,
        barcode: true,
        categoryId: true,
        category: { select: { id: true, name: true } },
        parentProductId: true,
        parentProduct: { select: { id: true, name: true } },
        variantValues: true,
        unit: true,
        baseUnitName: true,
        stock: true,
        cost: true,
        price: true,
        wholesalePrice: true,
      },
      orderBy: [{ name: 'asc' }],
    });

    type WarehouseRecord = {
      id: string;
      name: string;
      code: string | null;
      isMain: boolean;
      isActive: boolean;
    };

    let warehousesList: WarehouseRecord[] = [];
    let selectedWarehouse: WarehouseRecord | null = null;
    // productId -> Map<warehouseId, quantity>
    const secondaryByProduct = new Map<string, Map<string, number>>();
    // productId -> sum across non-main warehouses
    const totalSecondaryByProduct = new Map<string, number>();

    if (warehousesEnabled) {
      warehousesList = await this.prisma.posWarehouse.findMany({
        where: { businessId },
        select: { id: true, name: true, code: true, isMain: true, isActive: true },
        orderBy: [{ isMain: 'desc' }, { name: 'asc' }],
      });

      const mainWh = warehousesList.find((w) => w.isMain) ?? null;

      if (warehouseFilter) {
        if (
          warehouseFilter.toUpperCase() === 'MAIN' ||
          (mainWh && warehouseFilter === mainWh.id)
        ) {
          selectedWarehouse = mainWh ?? {
            id: 'MAIN',
            name: 'Principal',
            code: 'MAIN',
            isMain: true,
            isActive: true,
          };
        } else {
          const found = warehousesList.find((w) => w.id === warehouseFilter);
          if (!found) {
            throw new NotFoundException({
              statusCode: 404,
              error: 'Not Found',
              code: 'WAREHOUSE_NOT_FOUND',
              message: 'Bodega no encontrada en este negocio.',
            });
          }
          selectedWarehouse = found;
        }
      }

      const productIds = rawProducts.map((p) => p.id);
      if (productIds.length > 0) {
        const whStockRows = await this.prisma.posWarehouseStock.findMany({
          where: {
            businessId,
            productId: { in: productIds },
            quantity: { gt: 0 },
            warehouse: { isMain: false },
          },
          select: { productId: true, warehouseId: true, quantity: true },
        });
        for (const row of whStockRows) {
          const qty = this.round3Val(Number(row.quantity || 0));
          if (qty <= 0) continue;
          let perWh = secondaryByProduct.get(row.productId);
          if (!perWh) {
            perWh = new Map<string, number>();
            secondaryByProduct.set(row.productId, perWh);
          }
          perWh.set(row.warehouseId, qty);
          totalSecondaryByProduct.set(
            row.productId,
            this.round3Val((totalSecondaryByProduct.get(row.productId) || 0) + qty),
          );
        }
      }
    }

    type InventoryValueProductRow = {
      id: string;
      name: string;
      code: string | null;
      sku: string | null;
      barcode: string | null;
      categoryId: string | null;
      categoryName: string;
      parentProductId: string | null;
      parentProductName: string | null;
      isVariant: boolean;
      stock: number;
      mainStock?: number;
      otherWarehousesStock?: number;
      unit: string;
      cost: number | null;
      hasCost: boolean;
      salePrice: number;
      wholesalePrice: number | null;
      costValue: number | null;
      saleValue: number;
      wholesaleValue: number | null;
      potentialProfit: number | null;
      marginPct: number | null;
      costAbovePrice: boolean;
    };

    type WarningProductItem = {
      id: string;
      name: string;
      code: string | null;
      categoryId: string | null;
      categoryName: string;
      stock: number;
      unit: string;
      cost: number | null;
      salePrice: number;
      saleValue: number;
    };

    const products: InventoryValueProductRow[] = [];
    const withoutCostItems: WarningProductItem[] = [];
    const negativeStockItems: WarningProductItem[] = [];
    const costAbovePriceItems: WarningProductItem[] = [];

    let totalUnits = 0;
    let totalCostValue = 0;
    let totalSaleValue = 0;
    let totalCostedSaleValue = 0;
    let totalWholesaleValue = 0;
    let costedProductCount = 0;
    let productsWithWholesaleCount = 0;

    const categoryBuckets = new Map<
      string,
      {
        categoryId: string | null;
        categoryName: string;
        productCount: number;
        costedProductCount: number;
        withoutCostCount: number;
        productsWithWholesaleCount: number;
        totalUnits: number;
        costValue: number;
        saleValue: number;
        costedSaleValue: number;
        wholesaleValue: number;
      }
    >();

    const warehouseBuckets = new Map<
      string,
      {
        warehouseId: string;
        warehouseName: string;
        code: string | null;
        isMain: boolean;
        isActive: boolean;
        productCount: number;
        costedProductCount: number;
        withoutCostCount: number;
        totalUnits: number;
        costValue: number;
        saleValue: number;
        costedSaleValue: number;
        wholesaleValue: number;
      }
    >();

    if (warehousesEnabled) {
      const mainWh = warehousesList.find((w) => w.isMain);
      if (!mainWh) {
        warehouseBuckets.set('MAIN', {
          warehouseId: 'MAIN',
          warehouseName: 'Principal',
          code: 'MAIN',
          isMain: true,
          isActive: true,
          productCount: 0,
          costedProductCount: 0,
          withoutCostCount: 0,
          totalUnits: 0,
          costValue: 0,
          saleValue: 0,
          costedSaleValue: 0,
          wholesaleValue: 0,
        });
      }
      for (const w of warehousesList) {
        warehouseBuckets.set(w.isMain ? w.id : w.id, {
          warehouseId: w.id,
          warehouseName: w.name,
          code: w.code ?? null,
          isMain: w.isMain,
          isActive: w.isActive,
          productCount: 0,
          costedProductCount: 0,
          withoutCostCount: 0,
          totalUnits: 0,
          costValue: 0,
          saleValue: 0,
          costedSaleValue: 0,
          wholesaleValue: 0,
        });
      }
    }

    const mainBucketKey = warehousesEnabled
      ? (warehousesList.find((w) => w.isMain)?.id ?? 'MAIN')
      : null;

    for (const p of rawProducts) {
      const mainStock = this.round3Val(Number(p.stock || 0));
      const otherStock = warehousesEnabled ? (totalSecondaryByProduct.get(p.id) || 0) : 0;

      const rawCost = p.cost !== null && p.cost !== undefined ? Number(p.cost) : null;
      const hasCost = rawCost !== null && !Number.isNaN(rawCost) && rawCost > 0;
      const cost = hasCost ? this.round4Val(rawCost!) : null;
      const salePrice = this.round2Val(Number(p.price || 0));
      const rawWholesale =
        p.wholesalePrice !== null && p.wholesalePrice !== undefined
          ? Number(p.wholesalePrice)
          : null;
      const hasWholesale =
        rawWholesale !== null && !Number.isNaN(rawWholesale) && rawWholesale > 0;
      const wholesalePrice = hasWholesale ? this.round2Val(rawWholesale!) : null;

      // Acumular desglose por bodega (siempre sobre todos los productos filtrados por categoría/búsqueda)
      if (warehousesEnabled) {
        if (mainStock > 0 && mainBucketKey) {
          const mb = warehouseBuckets.get(mainBucketKey);
          if (mb) {
            const mCostVal = hasCost ? this.round2Val(mainStock * rawCost!) : null;
            const mSaleVal = this.round2Val(mainStock * salePrice);
            const mWholesaleVal = hasWholesale ? this.round2Val(mainStock * rawWholesale!) : null;
            mb.productCount++;
            mb.totalUnits += mainStock;
            mb.saleValue += mSaleVal;
            if (hasCost && mCostVal !== null) {
              mb.costedProductCount++;
              mb.costValue += mCostVal;
              mb.costedSaleValue += mSaleVal;
            } else {
              mb.withoutCostCount++;
            }
            if (hasWholesale && mWholesaleVal !== null) {
              mb.wholesaleValue += mWholesaleVal;
            }
          }
        }
        const perWh = secondaryByProduct.get(p.id);
        if (perWh) {
          for (const [whId, qty] of perWh.entries()) {
            const wb = warehouseBuckets.get(whId);
            if (!wb || qty <= 0) continue;
            const wCostVal = hasCost ? this.round2Val(qty * rawCost!) : null;
            const wSaleVal = this.round2Val(qty * salePrice);
            const wWholesaleVal = hasWholesale ? this.round2Val(qty * rawWholesale!) : null;
            wb.productCount++;
            wb.totalUnits += qty;
            wb.saleValue += wSaleVal;
            if (hasCost && wCostVal !== null) {
              wb.costedProductCount++;
              wb.costValue += wCostVal;
              wb.costedSaleValue += wSaleVal;
            } else {
              wb.withoutCostCount++;
            }
            if (hasWholesale && wWholesaleVal !== null) {
              wb.wholesaleValue += wWholesaleVal;
            }
          }
        }
      }

      // Stock efectivo según modo (sin bodegas / total todas las bodegas / filtrado por una bodega)
      let stock: number;
      if (!warehousesEnabled) {
        stock = mainStock;
      } else if (selectedWarehouse) {
        if (selectedWarehouse.isMain) {
          stock = mainStock;
        } else {
          stock = secondaryByProduct.get(p.id)?.get(selectedWarehouse.id) || 0;
        }
      } else {
        stock = this.round3Val(mainStock + otherStock);
      }

      if (stock === 0) continue;

      const unit = (p.baseUnitName && p.baseUnitName.trim()) || p.unit || 'UND';
      const code = p.sku || p.barcode || null;
      const categoryId = p.category?.id ?? null;
      const categoryName = p.category?.name || 'Sin categoría';

      if (stock < 0) {
        negativeStockItems.push({
          id: p.id,
          name: p.name,
          code,
          categoryId,
          categoryName,
          stock,
          unit,
          cost,
          salePrice,
          saleValue: this.round2Val(stock * salePrice),
        });
        continue;
      }

      // stock > 0
      const costValue = hasCost ? this.round2Val(stock * rawCost!) : null;
      const saleValue = this.round2Val(stock * salePrice);
      const wholesaleValue = hasWholesale ? this.round2Val(stock * rawWholesale!) : null;
      const potentialProfit =
        hasCost && costValue !== null ? this.round2Val(saleValue - costValue) : null;
      const marginPct =
        hasCost && potentialProfit !== null && saleValue > 0
          ? this.round2Val((potentialProfit / saleValue) * 100)
          : null;
      const costAbovePrice = hasCost && rawCost! > salePrice;

      products.push({
        id: p.id,
        name: p.name,
        code,
        sku: p.sku || null,
        barcode: p.barcode || null,
        categoryId,
        categoryName,
        parentProductId: p.parentProductId || null,
        parentProductName: p.parentProduct?.name || null,
        isVariant: Boolean(p.parentProductId),
        stock,
        ...(warehousesEnabled ? { mainStock, otherWarehousesStock: otherStock } : {}),
        unit,
        cost,
        hasCost,
        salePrice,
        wholesalePrice,
        costValue,
        saleValue,
        wholesaleValue,
        potentialProfit,
        marginPct,
        costAbovePrice,
      });

      totalUnits += stock;
      totalSaleValue += saleValue;
      if (hasCost && costValue !== null) {
        costedProductCount++;
        totalCostValue += costValue;
        totalCostedSaleValue += saleValue;
      } else {
        withoutCostItems.push({
          id: p.id,
          name: p.name,
          code,
          categoryId,
          categoryName,
          stock,
          unit,
          cost: null,
          salePrice,
          saleValue,
        });
      }

      if (hasWholesale && wholesaleValue !== null) {
        productsWithWholesaleCount++;
        totalWholesaleValue += wholesaleValue;
      }

      if (costAbovePrice) {
        costAbovePriceItems.push({
          id: p.id,
          name: p.name,
          code,
          categoryId,
          categoryName,
          stock,
          unit,
          cost,
          salePrice,
          saleValue,
        });
      }

      const catKey = categoryId ?? 'UNCATEGORIZED';
      let bucket = categoryBuckets.get(catKey);
      if (!bucket) {
        bucket = {
          categoryId,
          categoryName,
          productCount: 0,
          costedProductCount: 0,
          withoutCostCount: 0,
          productsWithWholesaleCount: 0,
          totalUnits: 0,
          costValue: 0,
          saleValue: 0,
          costedSaleValue: 0,
          wholesaleValue: 0,
        };
        categoryBuckets.set(catKey, bucket);
      }
      bucket.productCount++;
      bucket.totalUnits += stock;
      bucket.saleValue += saleValue;
      if (hasCost && costValue !== null) {
        bucket.costedProductCount++;
        bucket.costValue += costValue;
        bucket.costedSaleValue += saleValue;
      } else {
        bucket.withoutCostCount++;
      }
      if (hasWholesale && wholesaleValue !== null) {
        bucket.productsWithWholesaleCount++;
        bucket.wholesaleValue += wholesaleValue;
      }
    }

    totalUnits = this.round3Val(totalUnits);
    totalCostValue = this.round2Val(totalCostValue);
    totalSaleValue = this.round2Val(totalSaleValue);
    totalCostedSaleValue = this.round2Val(totalCostedSaleValue);
    totalWholesaleValue = this.round2Val(totalWholesaleValue);
    const totalPotentialProfit = this.round2Val(totalCostedSaleValue - totalCostValue);
    const totalMarginPct =
      totalCostedSaleValue > 0
        ? this.round2Val((totalPotentialProfit / totalCostedSaleValue) * 100)
        : 0;
    const unpricedCostSaleValue = this.round2Val(totalSaleValue - totalCostedSaleValue);

    const byCategory = Array.from(categoryBuckets.values())
      .map((c) => {
        const cCost = this.round2Val(c.costValue);
        const cSale = this.round2Val(c.saleValue);
        const cCostedSale = this.round2Val(c.costedSaleValue);
        const cWholesale = this.round2Val(c.wholesaleValue);
        const cProfit = this.round2Val(cCostedSale - cCost);
        const cMargin = cCostedSale > 0 ? this.round2Val((cProfit / cCostedSale) * 100) : 0;
        return {
          categoryId: c.categoryId,
          categoryName: c.categoryName,
          productCount: c.productCount,
          costedProductCount: c.costedProductCount,
          withoutCostCount: c.withoutCostCount,
          productsWithWholesaleCount: c.productsWithWholesaleCount,
          totalUnits: this.round3Val(c.totalUnits),
          costValue: cCost,
          saleValue: cSale,
          costedSaleValue: cCostedSale,
          wholesaleValue: cWholesale,
          potentialProfit: cProfit,
          marginPct: cMargin,
        };
      })
      .sort((a, b) => b.saleValue - a.saleValue || a.categoryName.localeCompare(b.categoryName));

    // Ordenar productos por valor de venta descendente y luego nombre
    products.sort((a, b) => b.saleValue - a.saleValue || a.name.localeCompare(b.name));

    const now = new Date();
    const generatedDate = formatDateInTimezone(now, DEFAULT_BUSINESS_TIMEZONE);

    const byWarehouse = warehousesEnabled
      ? Array.from(warehouseBuckets.values())
          .filter((w) => w.isMain || w.isActive || w.totalUnits > 0)
          .map((w) => {
            const wCost = this.round2Val(w.costValue);
            const wSale = this.round2Val(w.saleValue);
            const wCostedSale = this.round2Val(w.costedSaleValue);
            const wWholesale = this.round2Val(w.wholesaleValue);
            const wProfit = this.round2Val(wCostedSale - wCost);
            const wMargin = wCostedSale > 0 ? this.round2Val((wProfit / wCostedSale) * 100) : 0;
            return {
              warehouseId: w.warehouseId,
              warehouseName: w.warehouseName,
              code: w.code,
              isMain: w.isMain,
              isActive: w.isActive,
              productCount: w.productCount,
              costedProductCount: w.costedProductCount,
              withoutCostCount: w.withoutCostCount,
              totalUnits: this.round3Val(w.totalUnits),
              costValue: wCost,
              saleValue: wSale,
              wholesaleValue: wWholesale,
              potentialProfit: wProfit,
              marginPct: wMargin,
            };
          })
      : undefined;

    return {
      generatedAt: now.toISOString(),
      generatedDate,
      business: {
        id: business.id,
        name: business.name,
        slug: business.slug,
        currency,
        currencySymbol,
        wholesaleEnabled: Boolean(business.wholesaleEnabled),
        ...(warehousesEnabled ? { warehousesEnabled: true } : {}),
      },
      currency,
      currencySymbol,
      filters: {
        categoryId: categoryFilter || null,
        search: searchFilter || null,
        ...(warehousesEnabled ? { warehouseId: selectedWarehouse?.id ?? null } : {}),
      },
      totals: {
        productCount: products.length,
        costedProductCount,
        withoutCostCount: withoutCostItems.length,
        productsWithWholesaleCount,
        totalUnits,
        costValue: totalCostValue,
        saleValue: totalSaleValue,
        costedSaleValue: totalCostedSaleValue,
        unpricedCostSaleValue,
        wholesaleValue: totalWholesaleValue,
        potentialProfit: totalPotentialProfit,
        marginPct: totalMarginPct,
      },
      byCategory,
      ...(warehousesEnabled ? { byWarehouse } : {}),
      products,
      warnings: {
        withoutCost: {
          count: withoutCostItems.length,
          saleValue: unpricedCostSaleValue,
          items: withoutCostItems,
        },
        negativeStock: {
          count: negativeStockItems.length,
          items: negativeStockItems,
        },
        costAbovePrice: {
          count: costAbovePriceItems.length,
          items: costAbovePriceItems,
        },
      },
    };
  }

  async exportInventoryValueXlsx(
    businessId: string,
    filters?: {
      categoryId?: string;
      search?: string;
      warehouseId?: string;
    },
  ): Promise<{ filename: string; buffer: Buffer }> {
    const report = await this.getInventoryValueReport(businessId, filters);
    const curFmt = `"${report.currencySymbol.replace(/"/g, '')}" #,##0.00`;
    const pctFmt = '0.00"%"';
    const qtyFmt = '#,##0.###';

    const wb = new ExcelJS.Workbook();
    wb.creator = 'TrackDeli POS';
    wb.created = new Date();

    // ─── Hoja 1: Resumen (totales + avisos + por categoría) ───
    const wsResumen = wb.addWorksheet('Resumen', {
      views: [{ state: 'frozen', ySplit: 1 }],
    });

    wsResumen.addRow(['REPORTE: VALOR DEL INVENTARIO']);
    wsResumen.getRow(1).font = { bold: true, size: 14 };
    wsResumen.addRow(['Negocio', report.business.name]);
    wsResumen.addRow(['Fecha', report.generatedDate]);
    wsResumen.addRow(['Moneda', `${report.currency} (${report.currencySymbol})`]);
    if (report.filters.categoryId || report.filters.search) {
      wsResumen.addRow([
        'Filtros',
        [
          report.filters.categoryId ? `Categoría: ${report.filters.categoryId}` : null,
          report.filters.search ? `Búsqueda: ${report.filters.search}` : null,
        ]
          .filter(Boolean)
          .join(' | '),
      ]);
    }
    wsResumen.addRow([]);

    const kpiTitleRow = wsResumen.addRow(['TOTALES GENERALES', 'VALOR']);
    kpiTitleRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    kpiTitleRow.eachCell((cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
    });

    const addKpi = (label: string, value: number, numFmt?: string) => {
      const r = wsResumen.addRow([label, value]);
      r.getCell(1).font = { bold: true };
      if (numFmt) r.getCell(2).numFmt = numFmt;
    };

    addKpi('Productos con existencia', report.totals.productCount, '#,##0');
    addKpi('Unidades totales', report.totals.totalUnits, qtyFmt);
    addKpi('Valor a costo', report.totals.costValue, curFmt);
    addKpi('Valor a precio de venta', report.totals.saleValue, curFmt);
    addKpi('Valor a precio de mayor', report.totals.wholesaleValue, curFmt);
    addKpi('Ganancia posible (productos con costo)', report.totals.potentialProfit, curFmt);
    addKpi('Margen % (productos con costo)', report.totals.marginPct, pctFmt);
    wsResumen.addRow([]);

    const warnHeader = wsResumen.addRow(['AVISOS DE INVENTARIO', 'CANTIDAD']);
    warnHeader.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    warnHeader.eachCell((cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFB45309' } };
    });
    addKpi('Productos sin costo (no entran al valor a costo)', report.warnings.withoutCost.count, '#,##0');
    addKpi('Productos con existencia negativa (excluidos de totales)', report.warnings.negativeStock.count, '#,##0');
    addKpi('Productos con costo mayor que precio de venta', report.warnings.costAbovePrice.count, '#,##0');
    wsResumen.addRow([]);

    const catTitleRow = wsResumen.addRow([
      'Categoría',
      'Productos',
      'Unidades',
      'Valor a costo',
      'Valor a venta',
      'Valor a mayor',
      'Ganancia posible',
      'Margen %',
      'Sin costo',
    ]);
    catTitleRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    catTitleRow.eachCell((cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    });

    for (const c of report.byCategory) {
      const r = wsResumen.addRow([
        c.categoryName,
        c.productCount,
        c.totalUnits,
        c.costValue,
        c.saleValue,
        c.wholesaleValue,
        c.potentialProfit,
        c.marginPct,
        c.withoutCostCount,
      ]);
      r.getCell(2).numFmt = '#,##0';
      r.getCell(3).numFmt = qtyFmt;
      r.getCell(4).numFmt = curFmt;
      r.getCell(5).numFmt = curFmt;
      r.getCell(6).numFmt = curFmt;
      r.getCell(7).numFmt = curFmt;
      r.getCell(8).numFmt = pctFmt;
      r.getCell(9).numFmt = '#,##0';
    }

    wsResumen.columns = [
      { width: 42 },
      { width: 16 },
      { width: 14 },
      { width: 18 },
      { width: 18 },
      { width: 18 },
      { width: 18 },
      { width: 12 },
      { width: 12 },
    ];

    // ─── Hoja 2: Productos (detalle completo) ───
    const wsProd = wb.addWorksheet('Productos', {
      views: [{ state: 'frozen', ySplit: 1 }],
    });

    const prodHeader = wsProd.addRow([
      'Nombre',
      'Código',
      'Categoría',
      'Existencia',
      'Unidad',
      'Costo unit.',
      'Precio venta',
      'Precio mayor',
      'Valor a costo',
      'Valor a venta',
      'Valor a mayor',
      'Ganancia posible',
      'Margen %',
      'Aviso',
    ]);
    prodHeader.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    prodHeader.eachCell((cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    });

    for (const p of report.products) {
      const avisos: string[] = [];
      if (!p.hasCost) avisos.push('Sin costo');
      if (p.costAbovePrice) avisos.push('Costo > venta');

      const r = wsProd.addRow([
        p.name,
        p.code || '',
        p.categoryName,
        p.stock,
        p.unit,
        p.cost,
        p.salePrice,
        p.wholesalePrice,
        p.costValue,
        p.saleValue,
        p.wholesaleValue,
        p.potentialProfit,
        p.marginPct,
        avisos.join(' / '),
      ]);
      r.getCell(4).numFmt = qtyFmt;
      if (p.cost !== null) r.getCell(6).numFmt = curFmt;
      r.getCell(7).numFmt = curFmt;
      if (p.wholesalePrice !== null) r.getCell(8).numFmt = curFmt;
      if (p.costValue !== null) r.getCell(9).numFmt = curFmt;
      r.getCell(10).numFmt = curFmt;
      if (p.wholesaleValue !== null) r.getCell(11).numFmt = curFmt;
      if (p.potentialProfit !== null) r.getCell(12).numFmt = curFmt;
      if (p.marginPct !== null) r.getCell(13).numFmt = pctFmt;
    }

    wsProd.columns = [
      { width: 34 },
      { width: 16 },
      { width: 22 },
      { width: 12 },
      { width: 12 },
      { width: 14 },
      { width: 14 },
      { width: 14 },
      { width: 16 },
      { width: 16 },
      { width: 16 },
      { width: 16 },
      { width: 12 },
      { width: 22 },
    ];

    if (Array.isArray((report as any).byWarehouse) && (report as any).byWarehouse.length > 0) {
      const wsWh = wb.addWorksheet('Por bodega', {
        views: [{ state: 'frozen', ySplit: 1 }],
      });
      const whHeader = wsWh.addRow([
        'Bodega',
        'Código',
        'Tipo',
        'Productos',
        'Unidades',
        'Valor a costo',
        'Valor a venta',
        'Valor a mayor',
        'Ganancia posible',
        'Margen %',
      ]);
      whHeader.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      whHeader.eachCell((cell) => {
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
      });
      for (const w of (report as any).byWarehouse) {
        const r = wsWh.addRow([
          w.warehouseName,
          w.code || '',
          w.isMain ? 'Principal' : 'Secundaria',
          w.productCount,
          w.totalUnits,
          w.costValue,
          w.saleValue,
          w.wholesaleValue,
          w.potentialProfit,
          w.marginPct,
        ]);
        r.getCell(4).numFmt = '#,##0';
        r.getCell(5).numFmt = qtyFmt;
        r.getCell(6).numFmt = curFmt;
        r.getCell(7).numFmt = curFmt;
        r.getCell(8).numFmt = curFmt;
        r.getCell(9).numFmt = curFmt;
        r.getCell(10).numFmt = pctFmt;
      }
      wsWh.columns = [
        { width: 28 },
        { width: 14 },
        { width: 14 },
        { width: 12 },
        { width: 14 },
        { width: 18 },
        { width: 18 },
        { width: 18 },
        { width: 18 },
        { width: 12 },
      ];
    }

    const arrayBuffer = await wb.xlsx.writeBuffer();
    const buffer = Buffer.from(arrayBuffer as ArrayBuffer);
    const bizSlug = this.slugifyFilenamePart(businessNameSlugSource(report.business));
    const filename = `valor-inventario-${bizSlug}-${report.generatedDate}.xlsx`;

    return { filename, buffer };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 371a — REPORTE DE PRODUCTOS VENDIDOS (GET /pos/reports/products-sold)
  // ═══════════════════════════════════════════════════════════════════════════

  private validateProductsSoldYmd(raw: string, label: string): string {
    const clean = String(raw || '').trim();
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean);
    if (!m) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_DATE',
        message: `${label} debe tener formato YYYY-MM-DD.`,
      });
    }
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (y < 2000 || y > 2100 || mo < 1 || mo > 12 || d < 1 || d > getDaysInMonth(y, mo)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_DATE',
        message: `${label} ("${clean}") no es una fecha válida.`,
      });
    }
    return clean;
  }

  private resolveProductsSoldRange(period?: string, from?: string, to?: string): {
    fromYmd: string;
    toYmd: string;
    startDate: Date;
    endDate: Date;
  } {
    let fromYmd: string;
    let toYmd: string;

    if (from?.trim() || to?.trim()) {
      fromYmd = from?.trim()
        ? this.validateProductsSoldYmd(from, 'La fecha inicial (from)')
        : this.validateProductsSoldYmd(to!, 'La fecha final (to)');
      toYmd = to?.trim()
        ? this.validateProductsSoldYmd(to, 'La fecha final (to)')
        : fromYmd;
    } else {
      const resolved = this.resolveDateRange(period || 'today');
      fromYmd = formatDateInTimezone(resolved.current.from, DEFAULT_BUSINESS_TIMEZONE);
      toYmd = formatDateInTimezone(resolved.current.to, DEFAULT_BUSINESS_TIMEZONE);
    }

    if (fromYmd > toYmd) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_DATE_RANGE',
        message: 'La fecha inicial (from) no puede ser mayor que la fecha final (to).',
      });
    }

    const [fy, fm, fd] = fromYmd.split('-').map(Number);
    const [ty, tm, td] = toYmd.split('-').map(Number);
    const spanDays =
      Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000) + 1;
    if (spanDays > 400) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'DATE_RANGE_TOO_LONG',
        message: 'El rango de fechas no puede superar los 400 días.',
      });
    }

    return {
      fromYmd,
      toYmd,
      startDate: getStartOfDayInTimezone(fromYmd, DEFAULT_BUSINESS_TIMEZONE),
      endDate: getEndOfDayInTimezone(toYmd, DEFAULT_BUSINESS_TIMEZONE),
    };
  }

  async resolveProductsSoldBusinessId(
    user: JwtPayload,
    fallbackBusinessId: string,
    branchId?: string,
  ): Promise<string> {
    const cleanBranch = branchId?.trim();
    if (!cleanBranch || cleanBranch === fallbackBusinessId) {
      return fallbackBusinessId;
    }

    if (user.role === UserRole.SUPERADMIN) {
      const exists = await this.prisma.business.findUnique({
        where: { id: cleanBranch },
        select: { id: true },
      });
      if (!exists) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'BRANCH_NOT_FOUND',
          message: 'La sucursal indicada no existe.',
        });
      }
      return cleanBranch;
    }

    const access = await resolveBranchAccess(
      this.prisma,
      {
        id: user.sub,
        role: user.role,
        businessId: user.businessId,
        isActive: true,
      },
      cleanBranch,
    );

    if (!access.allowed) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'BRANCH_ACCESS_DENIED',
        message: 'No tenés permiso para consultar reportes de esa sucursal.',
      });
    }

    return cleanBranch;
  }

  private getProductsSoldLinesSql(
    businessId: string,
    fromDt: Date,
    toDt: Date,
    filters: {
      categoryId?: string;
      sellerId?: string;
      sellerIds?: string[];
      channel?: string;
      respectPresaleOrigin?: boolean;
      includeCost?: boolean;
    },
  ) {
    const includeCost = filters.includeCost !== false;

    let sellerFilterSql = Prisma.empty;
    if (filters.sellerIds && filters.sellerIds.length > 0) {
      sellerFilterSql = Prisma.sql`AND s."sellerId" IN (${Prisma.join(filters.sellerIds)})`;
    } else if (filters.sellerId) {
      const cleanSeller = filters.sellerId.trim();
      if (cleanSeller.toLowerCase() === 'none') {
        sellerFilterSql = Prisma.sql`AND s."sellerId" IS NULL`;
      } else {
        sellerFilterSql = Prisma.sql`AND s."sellerId" = ${cleanSeller}`;
      }
    }

    const channelFilterSql = filters.channel
      ? Prisma.sql`AND s."channel" = ${filters.channel}`
      : Prisma.empty;

    const presaleOriginFilterSql = filters.respectPresaleOrigin
      ? Prisma.sql`AND (s."presaleTicketId" IS NULL OR i.origin = 'SELLER')`
      : Prisma.empty;

    let categoryFilterSql = Prisma.empty;
    if (filters.categoryId) {
      const cleanCat = filters.categoryId.trim();
      if (
        cleanCat.toLowerCase() === 'none' ||
        cleanCat.toLowerCase() === 'uncategorized' ||
        cleanCat.toLowerCase() === 'null'
      ) {
        categoryFilterSql = Prisma.sql`AND p."categoryId" IS NULL`;
      } else {
        categoryFilterSql = Prisma.sql`AND p."categoryId" = ${cleanCat}`;
      }
    }

    const costColumnsSql = includeCost
      ? Prisma.sql`,
          CASE
            WHEN i."cost_source" = 'LABOR' AND COALESCE(i."unit_cost", 0) = 0 AND pc.cost_source = 'RECIPE' AND pc.unit_cost IS NOT NULL THEN 'RECIPE'
            WHEN i."cost_source" IS NOT NULL THEN
              CASE WHEN i."cost_source" = 'NONE' THEN 'UNKNOWN' ELSE i."cost_source" END
            ELSE COALESCE(pc.cost_source, 'UNKNOWN')
          END AS resolved_cost_source,
          CASE
            WHEN i."cost_source" = 'LABOR' AND COALESCE(i."unit_cost", 0) = 0 AND pc.cost_source = 'RECIPE' AND pc.unit_cost IS NOT NULL
              THEN (pc.unit_cost::float * GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)) * COALESCE(i."conversionFactor", 1))
            WHEN i."unit_cost" IS NOT NULL AND COALESCE(i."cost_source", '') <> 'NONE'
              THEN (i."unit_cost"::float * GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)))
            WHEN pc.cost_source IS NOT NULL AND pc.cost_source <> 'UNKNOWN' AND pc.unit_cost IS NOT NULL
              THEN (pc.unit_cost::float * GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)) * COALESCE(i."conversionFactor", 1))
            ELSE NULL
          END::float AS line_cost`
      : Prisma.empty;

    const costJoinSql = includeCost
      ? Prisma.sql`LEFT JOIN product_costs pc ON pc.product_id = i."productId"`
      : Prisma.empty;

    return Prisma.sql`
      ps_lines AS (
        SELECT
          s."sellerId" AS seller_id,
          COALESCE(i."productId", 'DELETED::' || i."productName") AS group_key,
          i."productId" AS product_id,
          COALESCE(p.name, i."productName") AS product_name,
          COALESCE(NULLIF(TRIM(p.sku), ''), NULLIF(TRIM(p.barcode), ''), NULLIF(TRIM(i.barcode), '')) AS product_code,
          (p.id IS NULL) AS is_deleted,
          p."parentProductId" AS parent_product_id,
          p."variantValues" AS variant_values,
          p."categoryId" AS category_id,
          COALESCE(cat.name, 'Sin categoría') AS category_name,
          COALESCE(NULLIF(TRIM(p."base_unit_name"), ''), NULLIF(TRIM(p.unit), ''), NULLIF(TRIM(i.unit), ''), 'UND') AS base_unit,
          i."presentationId" AS presentation_id,
          i."presentationName" AS presentation_name,
          COALESCE(i."conversionFactor", 1)::float AS conversion_factor,
          GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0))::float AS net_pres_qty,
          (GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)) * COALESCE(i."conversionFactor", 1))::float AS net_base_qty,
          (
            CASE
              WHEN s."taxModel" = 'PER_LINE' THEN
                GREATEST(0, i.subtotal - COALESCE(i."manualDiscountShare", 0))
              ELSE
                ((CASE WHEN i.quantity > 0 THEN i.subtotal / i.quantity ELSE i."unitPrice" END) * GREATEST(0, i.quantity))
                * (CASE WHEN s.subtotal > 0 THEN (1 - (s."discountAmount" / s.subtotal)) ELSE 1 END)
            END
          )::float AS gross_line_revenue,
          (
            CASE
              WHEN s."taxModel" = 'PER_LINE' THEN
                GREATEST(0, i.subtotal - COALESCE(i."manualDiscountShare", 0))
                * (CASE WHEN i.quantity > 0 THEN GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)) / i.quantity ELSE 0 END)
              ELSE
                ((CASE WHEN i.quantity > 0 THEN i.subtotal / i.quantity ELSE i."unitPrice" END) * GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)))
                * (CASE WHEN s.subtotal > 0 THEN (1 - (s."discountAmount" / s.subtotal)) ELSE 1 END)
            END
          )::float AS line_revenue,
          (
            CASE
              WHEN s."taxModel" = 'PER_LINE' THEN
                COALESCE(i."taxAmount", 0)
                * (CASE WHEN i.quantity > 0 THEN GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)) / i.quantity ELSE 0 END)
              WHEN s."taxEnabled" = true AND s."taxRate" > 0 AND s.subtotal > 0 THEN
                (s."taxAmount" * (i.subtotal / s.subtotal))
                * (CASE WHEN i.quantity > 0 THEN GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)) / i.quantity ELSE 0 END)
              ELSE 0
            END
          )::float AS line_tax,
          (
            CASE
              WHEN s."taxModel" = 'PER_LINE' THEN
                (COALESCE(i.discount, 0) + COALESCE(i."promoDiscount", 0) + COALESCE(i."manualDiscountShare", 0))
                * (CASE WHEN i.quantity > 0 THEN GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)) / i.quantity ELSE 0 END)
              ELSE
                (COALESCE(i.discount, 0) + COALESCE(i."promoDiscount", 0))
                * (CASE WHEN i.quantity > 0 THEN GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)) / i.quantity ELSE 0 END)
                + ((CASE WHEN i.quantity > 0 THEN i.subtotal / i.quantity ELSE i."unitPrice" END) * GREATEST(0, i.quantity - COALESCE(i."returnedQty", 0)))
                  * (CASE WHEN s.subtotal > 0 THEN (s."discountAmount" / s.subtotal) ELSE 0 END)
            END
          )::float AS line_discount${costColumnsSql},
          s.id AS sale_id,
          s."createdAt" AS sale_created_at
        FROM pos_sale_items i
        JOIN pos_sales s ON s.id = i."saleId"
        ${costJoinSql}
        LEFT JOIN pos_products p ON p.id = i."productId"
        LEFT JOIN pos_categories cat ON cat.id = p."categoryId"
        WHERE s."businessId" = ${businessId}
          AND s.status IN ('COMPLETED', 'PARTIALLY_RETURNED', 'RETURNED')
          AND (s."createdAt" AT TIME ZONE 'UTC') >= ${fromDt}
          AND (s."createdAt" AT TIME ZONE 'UTC') <= ${toDt}
          ${sellerFilterSql}
          ${channelFilterSql}
          ${presaleOriginFilterSql}
          ${categoryFilterSql}
          AND NOT (
            i."productId" IS NULL
            AND (
              LOWER(i."productName") LIKE '%envío%'
              OR LOWER(i."productName") LIKE '%envio%'
              OR LOWER(i."productName") LIKE '%domicilio%'
            )
          )
      )
    `;
  }

  private neutralizeReportCell(value: string): string {
    if (!value) return '';
    if (/^[\t\r\n]*[=+\-@\t\r]/.test(value)) {
      return `'${value}`;
    }
    return value;
  }

  private formatCsvReportCell(value: string | number | null | undefined): string {
    if (value === null || value === undefined) return '';
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) return '';
      return String(value);
    }
    const safe = this.neutralizeReportCell(String(value));
    return `"${safe.replace(/"/g, '""')}"`;
  }

  async getProductsSoldReport(
    businessId: string,
    query: {
      period?: string;
      from?: string;
      to?: string;
      categoryId?: string;
      sellerId?: string;
      sortBy?: string;
      groupBy?: string;
      hideCosts?: boolean;
    },
  ) {
    const range = this.resolveProductsSoldRange(query.period, query.from, query.to);
    const sortByRaw = (query.sortBy || 'revenue').trim().toLowerCase();
    if (!['quantity', 'revenue', 'name'].includes(sortByRaw)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_SORT_BY',
        message: 'sortBy debe ser quantity, revenue o name.',
      });
    }
    const sortBy = sortByRaw as 'quantity' | 'revenue' | 'name';

    const groupByRaw = (query.groupBy || 'product').trim().toLowerCase();
    if (!['product', 'category'].includes(groupByRaw)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_GROUP_BY',
        message: 'groupBy debe ser product o category.',
      });
    }
    const groupBy = groupByRaw as 'product' | 'category';

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true, name: true, slug: true, currency: true },
    });
    if (!business) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'BUSINESS_NOT_FOUND',
        message: 'Negocio no encontrado.',
      });
    }

    const toCents = (v: any) => Math.round((Number(v) || 0) * 100);
    const fromCents = (c: number) => Math.round(c) / 100;
    const round3 = (v: any) => Math.round((Number(v) || 0) * 1000) / 1000;

    const filterParams = {
      categoryId: query.categoryId?.trim() || undefined,
      sellerId: query.sellerId?.trim() || undefined,
    };

    const [productRows, presRows, totalSalesAgg] = await Promise.all([
      this.prisma.$queryRaw<any[]>`
        WITH RECURSIVE ${this.getCostResolutionSql(businessId)},
        ${this.getProductsSoldLinesSql(businessId, range.startDate, range.endDate, filterParams)}
        SELECT
          group_key AS "groupKey",
          (ARRAY_AGG(product_id ORDER BY sale_created_at DESC))[1] AS "productId",
          (ARRAY_AGG(product_code ORDER BY sale_created_at DESC))[1] AS code,
          (ARRAY_AGG(product_name ORDER BY sale_created_at DESC))[1] AS name,
          BOOL_AND(is_deleted) AS "isDeleted",
          (ARRAY_AGG(parent_product_id ORDER BY sale_created_at DESC))[1] AS "parentProductId",
          (ARRAY_AGG(variant_values ORDER BY sale_created_at DESC))[1] AS "variantValues",
          (ARRAY_AGG(category_id ORDER BY sale_created_at DESC))[1] AS "categoryId",
          (ARRAY_AGG(category_name ORDER BY sale_created_at DESC))[1] AS "categoryName",
          (ARRAY_AGG(base_unit ORDER BY sale_created_at DESC))[1] AS unit,
          COALESCE(SUM(net_base_qty), 0)::float AS quantity,
          COALESCE(SUM(line_revenue), 0)::float AS revenue,
          COALESCE(SUM(line_tax), 0)::float AS tax,
          COALESCE(SUM(line_discount), 0)::float AS discounts,
          COUNT(DISTINCT sale_id)::int AS "salesCount",
          BOOL_OR(resolved_cost_source <> 'UNKNOWN' AND line_cost IS NOT NULL) AS "hasCost",
          SUM(CASE WHEN resolved_cost_source <> 'UNKNOWN' AND line_cost IS NOT NULL THEN line_cost ELSE 0 END)::float AS "costSum",
          SUM(CASE WHEN resolved_cost_source <> 'UNKNOWN' AND line_cost IS NOT NULL THEN line_revenue ELSE 0 END)::float AS "coveredRevenueSum"
        FROM ps_lines
        WHERE net_pres_qty > 0
        GROUP BY group_key;
      `,
      this.prisma.$queryRaw<any[]>`
        WITH RECURSIVE ${this.getCostResolutionSql(businessId)},
        ${this.getProductsSoldLinesSql(businessId, range.startDate, range.endDate, filterParams)}
        SELECT
          group_key AS "groupKey",
          COALESCE(NULLIF(TRIM(presentation_name), ''), 'Presentación') AS name,
          conversion_factor::float AS factor,
          COALESCE(SUM(net_pres_qty), 0)::float AS quantity,
          COALESCE(SUM(net_base_qty), 0)::float AS "baseQuantity"
        FROM ps_lines
        WHERE net_pres_qty > 0
          AND (presentation_id IS NOT NULL OR conversion_factor <> 1)
        GROUP BY group_key, COALESCE(NULLIF(TRIM(presentation_name), ''), 'Presentación'), conversion_factor
        ORDER BY "baseQuantity" DESC;
      `,
      this.prisma.$queryRaw<Array<{ distinct_sales: number }>>`
        WITH RECURSIVE ${this.getCostResolutionSql(businessId)},
        ${this.getProductsSoldLinesSql(businessId, range.startDate, range.endDate, filterParams)}
        SELECT COUNT(DISTINCT sale_id)::int AS distinct_sales
        FROM ps_lines
        WHERE net_pres_qty > 0;
      `,
    ]);

    const presByGroupKey = new Map<
      string,
      Array<{ name: string; factor: number; quantity: number; baseQuantity: number }>
    >();
    for (const pr of presRows) {
      const list = presByGroupKey.get(pr.groupKey) || [];
      list.push({
        name: pr.name,
        factor: round3(pr.factor),
        quantity: round3(pr.quantity),
        baseQuantity: round3(pr.baseQuantity),
      });
      presByGroupKey.set(pr.groupKey, list);
    }

    const items = productRows.map((p) => {
      const quantity = round3(p.quantity);
      const revenueCents = toCents(p.revenue);
      const taxCents = toCents(p.tax);
      const totalWithTaxCents = revenueCents + taxCents;
      const discountsCents = toCents(p.discounts);
      const hasCost = Boolean(p.hasCost);
      const costCents = hasCost ? toCents(p.costSum) : null;
      const coveredRevCents = hasCost ? toCents(p.coveredRevenueSum) : 0;
      const profitCents = hasCost && costCents !== null ? coveredRevCents - costCents : null;
      const marginPercent =
        hasCost && profitCents !== null && coveredRevCents > 0
          ? Math.round((profitCents / coveredRevCents) * 10000) / 100
          : hasCost && profitCents !== null
            ? 0
            : null;
      const avgUnitPrice = quantity > 0 ? fromCents(Math.round(revenueCents / quantity)) : 0;

      return {
        productId: p.productId || null,
        code: p.code || null,
        name: p.name || 'Sin nombre',
        isDeleted: Boolean(p.isDeleted),
        parentProductId: p.parentProductId || null,
        variantValues:
          p.variantValues && typeof p.variantValues === 'object' ? p.variantValues : null,
        categoryId: p.categoryId || null,
        categoryName: p.categoryName || 'Sin categoría',
        unit: p.unit || 'UND',
        quantity,
        presentations: presByGroupKey.get(p.groupKey) || [],
        revenue: fromCents(revenueCents),
        tax: fromCents(taxCents),
        totalWithTax: fromCents(totalWithTaxCents),
        discounts: fromCents(discountsCents),
        cost: costCents !== null ? fromCents(costCents) : null,
        profit: profitCents !== null ? fromCents(profitCents) : null,
        marginPercent,
        hasCost,
        avgUnitPrice,
        salesCount: Number(p.salesCount || 0),
        _revenueCents: revenueCents,
        _taxCents: taxCents,
        _discountsCents: discountsCents,
        _costCents: costCents,
        _coveredRevCents: coveredRevCents,
      };
    });

    items.sort((a, b) => {
      if (sortBy === 'quantity') {
        return b.quantity - a.quantity || b._revenueCents - a._revenueCents;
      }
      if (sortBy === 'name') {
        return a.name.localeCompare(b.name, 'es', { sensitivity: 'base' });
      }
      return b._revenueCents - a._revenueCents || b.quantity - a.quantity;
    });

    // Totales en centavos exactos
    let totalUnits = 0;
    let totalRevenueCents = 0;
    let totalTaxCents = 0;
    let totalDiscountsCents = 0;
    let totalCostCents = 0;
    let totalCoveredRevCents = 0;
    let hasAnyCost = false;

    for (const it of items) {
      totalUnits += it.quantity;
      totalRevenueCents += it._revenueCents;
      totalTaxCents += it._taxCents;
      totalDiscountsCents += it._discountsCents;
      if (it.hasCost && it._costCents !== null) {
        hasAnyCost = true;
        totalCostCents += it._costCents;
        totalCoveredRevCents += it._coveredRevCents;
      }
    }

    const totalProfitCents = hasAnyCost ? totalCoveredRevCents - totalCostCents : null;
    const totalMarginPercent =
      hasAnyCost && totalProfitCents !== null && totalCoveredRevCents > 0
        ? Math.round((totalProfitCents / totalCoveredRevCents) * 10000) / 100
        : hasAnyCost && totalProfitCents !== null
          ? 0
          : null;

    const totals = {
      distinctProducts: items.length,
      unitsSold: round3(totalUnits),
      salesCount: Number(totalSalesAgg[0]?.distinct_sales ?? 0),
      revenue: fromCents(totalRevenueCents),
      tax: fromCents(totalTaxCents),
      totalWithTax: fromCents(totalRevenueCents + totalTaxCents),
      discounts: fromCents(totalDiscountsCents),
      coveredRevenue: fromCents(totalCoveredRevCents),
      cost: hasAnyCost ? fromCents(totalCostCents) : null,
      profit: totalProfitCents !== null ? fromCents(totalProfitCents) : null,
      marginPercent: totalMarginPercent,
      hasCostData: hasAnyCost,
    };

    // Agrupación opcional por categoría (con distinct sales SQL por categoría si groupBy=category)
    let categories: Array<{
      categoryId: string | null;
      categoryName: string;
      distinctProducts: number;
      unitsSold: number;
      salesCount: number;
      revenue: number;
      tax: number;
      totalWithTax: number;
      discounts: number;
      cost: number | null;
      profit: number | null;
      marginPercent: number | null;
      hasCost: boolean;
    }> = [];

    if (groupBy === 'category') {
      const catSalesRows = await this.prisma.$queryRaw<
        Array<{ cat_key: string; sales_count: number }>
      >`
        WITH RECURSIVE ${this.getCostResolutionSql(businessId)},
        ${this.getProductsSoldLinesSql(businessId, range.startDate, range.endDate, filterParams)}
        SELECT
          COALESCE(category_id, 'UNCATEGORIZED') AS cat_key,
          COUNT(DISTINCT sale_id)::int AS sales_count
        FROM ps_lines
        WHERE net_pres_qty > 0
        GROUP BY COALESCE(category_id, 'UNCATEGORIZED');
      `;
      const catSalesMap = new Map(catSalesRows.map((r) => [r.cat_key, Number(r.sales_count || 0)]));

      const catMap = new Map<
        string,
        {
          categoryId: string | null;
          categoryName: string;
          distinctProducts: number;
          unitsSold: number;
          revenueCents: number;
          taxCents: number;
          discountsCents: number;
          costCents: number;
          coveredRevCents: number;
          hasCost: boolean;
        }
      >();

      for (const it of items) {
        const key = it.categoryId || 'UNCATEGORIZED';
        const cur = catMap.get(key) || {
          categoryId: it.categoryId,
          categoryName: it.categoryName,
          distinctProducts: 0,
          unitsSold: 0,
          revenueCents: 0,
          taxCents: 0,
          discountsCents: 0,
          costCents: 0,
          coveredRevCents: 0,
          hasCost: false,
        };
        cur.distinctProducts++;
        cur.unitsSold += it.quantity;
        cur.revenueCents += it._revenueCents;
        cur.taxCents += it._taxCents;
        cur.discountsCents += it._discountsCents;
        if (it.hasCost && it._costCents !== null) {
          cur.hasCost = true;
          cur.costCents += it._costCents;
          cur.coveredRevCents += it._coveredRevCents;
        }
        catMap.set(key, cur);
      }

      categories = Array.from(catMap.entries())
        .map(([key, c]) => {
          const profitCents = c.hasCost ? c.coveredRevCents - c.costCents : null;
          const marginPercent =
            c.hasCost && profitCents !== null && c.coveredRevCents > 0
              ? Math.round((profitCents / c.coveredRevCents) * 10000) / 100
              : c.hasCost && profitCents !== null
                ? 0
                : null;
          return {
            categoryId: c.categoryId,
            categoryName: c.categoryName,
            distinctProducts: c.distinctProducts,
            unitsSold: round3(c.unitsSold),
            salesCount: catSalesMap.get(key) ?? 0,
            revenue: fromCents(c.revenueCents),
            tax: fromCents(c.taxCents),
            totalWithTax: fromCents(c.revenueCents + c.taxCents),
            discounts: fromCents(c.discountsCents),
            cost: c.hasCost ? fromCents(c.costCents) : null,
            profit: profitCents !== null ? fromCents(profitCents) : null,
            marginPercent,
            hasCost: c.hasCost,
          };
        })
        .sort((a, b) => {
          if (sortBy === 'quantity') return b.unitsSold - a.unitsSold || b.revenue - a.revenue;
          if (sortBy === 'name') {
            return a.categoryName.localeCompare(b.categoryName, 'es', { sensitivity: 'base' });
          }
          return b.revenue - a.revenue || b.unitsSold - a.unitsSold;
        });
    }

    const currency = (business.currency || 'NIO').trim().toUpperCase();
    const currencySymbol = currency === 'USD' ? 'US$' : currency === 'NIO' ? 'C$' : currency;
    const hideCosts = Boolean(query.hideCosts);

    const cleanTotals = hideCosts
      ? {
          distinctProducts: totals.distinctProducts,
          unitsSold: totals.unitsSold,
          salesCount: totals.salesCount,
          revenue: totals.revenue,
          tax: totals.tax,
          totalWithTax: totals.totalWithTax,
          discounts: totals.discounts,
          hasCostData: false,
        }
      : totals;

    const cleanItems = items.map(
      ({ _revenueCents, _taxCents, _discountsCents, _costCents, _coveredRevCents, ...clean }) => {
        if (!hideCosts) return clean;
        const { cost: _c, profit: _p, marginPercent: _m, hasCost: _hc, ...withoutCosts } = clean;
        return withoutCosts;
      },
    );

    const cleanCategories = hideCosts
      ? categories.map(({ cost: _c, profit: _p, marginPercent: _m, hasCost: _hc, ...rest }) => rest)
      : categories;

    return {
      business: {
        id: business.id,
        name: business.name,
        slug: business.slug,
        currency,
        currencySymbol,
      },
      period: {
        from: range.fromYmd,
        to: range.toYmd,
      },
      filters: {
        categoryId: filterParams.categoryId || null,
        sellerId: filterParams.sellerId || null,
        sortBy,
        groupBy,
      },
      totals: cleanTotals,
      items: cleanItems,
      ...(groupBy === 'category' ? { categories: cleanCategories } : {}),
    };
  }

  private formatPresentationsLabel(
    presentations: Array<{ name: string; factor: number; quantity: number; baseQuantity: number }>,
    unit: string,
  ): string {
    if (!presentations || presentations.length === 0) return '';
    return presentations
      .map((p) => `${p.quantity} ${p.name} (${p.baseQuantity} ${unit})`)
      .join(' · ');
  }

  async exportProductsSoldCsv(
    businessId: string,
    query: {
      period?: string;
      from?: string;
      to?: string;
      categoryId?: string;
      sellerId?: string;
      sortBy?: string;
      groupBy?: string;
      hideCosts?: boolean;
    },
  ): Promise<{ filename: string; csvData: string }> {
    const report = await this.getProductsSoldReport(businessId, query);
    const isCat = report.filters.groupBy === 'category';
    const hideCosts = Boolean(query.hideCosts);
    const showCost = !hideCosts && report.totals.hasCostData;
    const lines: string[] = [];

    if (isCat) {
      const headers = hideCosts
        ? [
            'Categoría',
            'Productos distintos',
            'Unidades vendidas',
            'Ventas',
            'Total vendido',
            'Descuentos',
          ]
        : [
            'Categoría',
            'Productos distintos',
            'Unidades vendidas',
            'Ventas',
            'Total vendido',
            'Descuentos',
            'Costo',
            'Ganancia',
          ];
      lines.push(headers.map((h) => this.formatCsvReportCell(h)).join(','));
      for (const c of (report.categories || []) as any[]) {
        const rowCells = [
          this.formatCsvReportCell(c.categoryName),
          this.formatCsvReportCell(c.distinctProducts),
          this.formatCsvReportCell(c.unitsSold),
          this.formatCsvReportCell(c.salesCount),
          this.formatCsvReportCell(c.revenue),
          this.formatCsvReportCell(c.discounts),
        ];
        if (!hideCosts) {
          rowCells.push(
            this.formatCsvReportCell(showCost && c.hasCost ? c.cost : ''),
            this.formatCsvReportCell(showCost && c.hasCost ? c.profit : ''),
          );
        }
        lines.push(rowCells.join(','));
      }
      const totCells = [
        this.formatCsvReportCell('TOTAL'),
        this.formatCsvReportCell(report.totals.distinctProducts),
        this.formatCsvReportCell(report.totals.unitsSold),
        this.formatCsvReportCell(report.totals.salesCount),
        this.formatCsvReportCell(report.totals.revenue),
        this.formatCsvReportCell(report.totals.discounts),
      ];
      if (!hideCosts) {
        totCells.push(
          this.formatCsvReportCell(showCost ? (report.totals as any).cost : ''),
          this.formatCsvReportCell(showCost ? (report.totals as any).profit : ''),
        );
      }
      lines.push(totCells.join(','));
    } else {
      const headers = hideCosts
        ? [
            'Código',
            'Producto',
            'Categoría',
            'Unidad',
            'Cantidad vendida',
            'Presentaciones vendidas',
            'Precio promedio',
            'Total vendido',
            'Descuentos',
            'Número de ventas',
          ]
        : [
            'Código',
            'Producto',
            'Categoría',
            'Unidad',
            'Cantidad vendida',
            'Presentaciones vendidas',
            'Precio promedio',
            'Total vendido',
            'Descuentos',
            'Costo',
            'Ganancia',
            'Número de ventas',
          ];
      lines.push(headers.map((h) => this.formatCsvReportCell(h)).join(','));
      for (const it of report.items as any[]) {
        const rowCells = [
          this.formatCsvReportCell(it.code || ''),
          this.formatCsvReportCell(it.name),
          this.formatCsvReportCell(it.categoryName),
          this.formatCsvReportCell(it.unit),
          this.formatCsvReportCell(it.quantity),
          this.formatCsvReportCell(this.formatPresentationsLabel(it.presentations, it.unit)),
          this.formatCsvReportCell(it.avgUnitPrice),
          this.formatCsvReportCell(it.revenue),
          this.formatCsvReportCell(it.discounts),
        ];
        if (!hideCosts) {
          rowCells.push(
            this.formatCsvReportCell(showCost && it.hasCost ? it.cost : ''),
            this.formatCsvReportCell(showCost && it.hasCost ? it.profit : ''),
          );
        }
        rowCells.push(this.formatCsvReportCell(it.salesCount));
        lines.push(rowCells.join(','));
      }
      const totCells = [
        this.formatCsvReportCell('TOTAL'),
        this.formatCsvReportCell(`${report.totals.distinctProducts} producto(s)`),
        this.formatCsvReportCell(''),
        this.formatCsvReportCell(''),
        this.formatCsvReportCell(report.totals.unitsSold),
        this.formatCsvReportCell(''),
        this.formatCsvReportCell(''),
        this.formatCsvReportCell(report.totals.revenue),
        this.formatCsvReportCell(report.totals.discounts),
      ];
      if (!hideCosts) {
        totCells.push(
          this.formatCsvReportCell(showCost ? (report.totals as any).cost : ''),
          this.formatCsvReportCell(showCost ? (report.totals as any).profit : ''),
        );
      }
      totCells.push(this.formatCsvReportCell(report.totals.salesCount));
      lines.push(totCells.join(','));
    }

    const bizSlug = this.slugifyFilenamePart(businessNameSlugSource(report.business));
    const filename = `productos-vendidos-${bizSlug}-${report.period.from}-a-${report.period.to}.csv`;
    return {
      filename,
      csvData: `\uFEFF${lines.join('\r\n')}\r\n`,
    };
  }

  async exportProductsSoldXlsx(
    businessId: string,
    query: {
      period?: string;
      from?: string;
      to?: string;
      categoryId?: string;
      sellerId?: string;
      sortBy?: string;
      groupBy?: string;
      hideCosts?: boolean;
    },
  ): Promise<{ filename: string; buffer: Buffer }> {
    const report = await this.getProductsSoldReport(businessId, query);
    const isCat = report.filters.groupBy === 'category';
    const hideCosts = Boolean(query.hideCosts);
    const showCost = !hideCosts && report.totals.hasCostData;
    const curFmt = `"${report.business.currencySymbol}"#,##0.00`;
    const qtyFmt = '#,##0.###';

    const wb = new ExcelJS.Workbook();
    wb.creator = 'NEXOL POS';
    wb.created = new Date();

    const ws = wb.addWorksheet(isCat ? 'Por categoría' : 'Productos vendidos');

    if (isCat) {
      const header = ws.addRow(
        hideCosts
          ? [
              'Categoría',
              'Productos distintos',
              'Unidades vendidas',
              'Ventas',
              'Total vendido',
              'Descuentos',
            ]
          : [
              'Categoría',
              'Productos distintos',
              'Unidades vendidas',
              'Ventas',
              'Total vendido',
              'Descuentos',
              'Costo',
              'Ganancia',
            ],
      );
      header.font = { bold: true };

      for (const c of (report.categories || []) as any[]) {
        const values: any[] = [
          this.neutralizeReportCell(c.categoryName),
          c.distinctProducts,
          c.unitsSold,
          c.salesCount,
          c.revenue,
          c.discounts,
        ];
        if (!hideCosts) {
          values.push(showCost && c.hasCost ? c.cost : null, showCost && c.hasCost ? c.profit : null);
        }
        const row = ws.addRow(values);
        row.getCell(3).numFmt = qtyFmt;
        row.getCell(5).numFmt = curFmt;
        row.getCell(6).numFmt = curFmt;
        if (!hideCosts && showCost && c.hasCost) {
          row.getCell(7).numFmt = curFmt;
          row.getCell(8).numFmt = curFmt;
        }
      }

      const totValues: any[] = [
        'TOTAL',
        report.totals.distinctProducts,
        report.totals.unitsSold,
        report.totals.salesCount,
        report.totals.revenue,
        report.totals.discounts,
      ];
      if (!hideCosts) {
        totValues.push(
          showCost ? (report.totals as any).cost : null,
          showCost ? (report.totals as any).profit : null,
        );
      }
      const totRow = ws.addRow(totValues);
      totRow.font = { bold: true };
      totRow.getCell(3).numFmt = qtyFmt;
      totRow.getCell(5).numFmt = curFmt;
      totRow.getCell(6).numFmt = curFmt;
      if (!hideCosts && showCost) {
        totRow.getCell(7).numFmt = curFmt;
        totRow.getCell(8).numFmt = curFmt;
      }

      ws.columns = hideCosts
        ? [
            { width: 28 },
            { width: 20 },
            { width: 18 },
            { width: 12 },
            { width: 18 },
            { width: 16 },
          ]
        : [
            { width: 28 },
            { width: 20 },
            { width: 18 },
            { width: 12 },
            { width: 18 },
            { width: 16 },
            { width: 18 },
            { width: 18 },
          ];
    } else {
      const header = ws.addRow(
        hideCosts
          ? [
              'Código',
              'Producto',
              'Categoría',
              'Unidad',
              'Cantidad vendida',
              'Presentaciones vendidas',
              'Precio promedio',
              'Total vendido',
              'Descuentos',
              'Número de ventas',
            ]
          : [
              'Código',
              'Producto',
              'Categoría',
              'Unidad',
              'Cantidad vendida',
              'Presentaciones vendidas',
              'Precio promedio',
              'Total vendido',
              'Descuentos',
              'Costo',
              'Ganancia',
              'Número de ventas',
            ],
      );
      header.font = { bold: true };

      for (const it of report.items as any[]) {
        const values: any[] = [
          this.neutralizeReportCell(it.code || ''),
          this.neutralizeReportCell(it.name),
          this.neutralizeReportCell(it.categoryName),
          this.neutralizeReportCell(it.unit),
          it.quantity,
          this.neutralizeReportCell(this.formatPresentationsLabel(it.presentations, it.unit)),
          it.avgUnitPrice,
          it.revenue,
          it.discounts,
        ];
        if (!hideCosts) {
          values.push(showCost && it.hasCost ? it.cost : null, showCost && it.hasCost ? it.profit : null);
        }
        values.push(it.salesCount);
        const row = ws.addRow(values);
        row.getCell(1).numFmt = '@';
        row.getCell(5).numFmt = qtyFmt;
        row.getCell(7).numFmt = curFmt;
        row.getCell(8).numFmt = curFmt;
        row.getCell(9).numFmt = curFmt;
        if (!hideCosts && showCost && it.hasCost) {
          row.getCell(10).numFmt = curFmt;
          row.getCell(11).numFmt = curFmt;
        }
      }

      const totValues: any[] = [
        'TOTAL',
        `${report.totals.distinctProducts} producto(s)`,
        '',
        '',
        report.totals.unitsSold,
        '',
        null,
        report.totals.revenue,
        report.totals.discounts,
      ];
      if (!hideCosts) {
        totValues.push(
          showCost ? (report.totals as any).cost : null,
          showCost ? (report.totals as any).profit : null,
        );
      }
      totValues.push(report.totals.salesCount);
      const totRow = ws.addRow(totValues);
      totRow.font = { bold: true };
      totRow.getCell(5).numFmt = qtyFmt;
      totRow.getCell(8).numFmt = curFmt;
      totRow.getCell(9).numFmt = curFmt;
      if (!hideCosts && showCost) {
        totRow.getCell(10).numFmt = curFmt;
        totRow.getCell(11).numFmt = curFmt;
      }

      ws.columns = hideCosts
        ? [
            { width: 16 },
            { width: 34 },
            { width: 22 },
            { width: 12 },
            { width: 18 },
            { width: 30 },
            { width: 16 },
            { width: 18 },
            { width: 16 },
            { width: 18 },
          ]
        : [
            { width: 16 },
            { width: 34 },
            { width: 22 },
            { width: 12 },
            { width: 18 },
            { width: 30 },
            { width: 16 },
            { width: 18 },
            { width: 16 },
            { width: 18 },
            { width: 18 },
            { width: 18 },
          ];
    }

    const arrayBuffer = await wb.xlsx.writeBuffer();
    const buffer = Buffer.from(arrayBuffer as ArrayBuffer);
    const bizSlug = this.slugifyFilenamePart(businessNameSlugSource(report.business));
    const filename = `productos-vendidos-${bizSlug}-${report.period.from}-a-${report.period.to}.xlsx`;
    return { filename, buffer };
  }

  /**
   * 413c — Resumen del día de todas las sucursales activas del grupo (solo dueño en organization_owners).
   * Reutiliza `getDaily` y `getStockAlerts` para garantizar consistencia con los reportes existentes,
   * y aísla errores por sucursal para que un fallo puntual no bloquee al resto.
   */
  async getBranchesSummary(user: JwtPayload) {
    if (!user?.businessId) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'ORG_OWNER_REQUIRED',
        message: 'Solo el dueño del grupo de sucursales puede consultar este resumen.',
      });
    }

    const activeBiz = await this.prisma.business.findUnique({
      where: { id: user.businessId },
      select: {
        id: true,
        isActive: true,
        organizationId: true,
        organization: { select: { id: true, name: true } },
      },
    });

    if (!activeBiz?.isActive || !activeBiz.organizationId || !activeBiz.organization) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'ORG_OWNER_REQUIRED',
        message: 'Solo el dueño del grupo de sucursales puede consultar este resumen.',
      });
    }

    const ownerRow = await this.prisma.organizationOwner.findUnique({
      where: {
        organizationId_userId: {
          organizationId: activeBiz.organizationId,
          userId: user.sub,
        },
      },
      select: { id: true },
    });

    if (!ownerRow) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'ORG_OWNER_REQUIRED',
        message: 'Solo el dueño del grupo de sucursales puede consultar este resumen.',
      });
    }

    const branches = await this.prisma.business.findMany({
      where: {
        organizationId: activeBiz.organizationId,
        isActive: true,
      },
      select: { id: true, name: true },
      orderBy: [{ createdAt: 'asc' }, { name: 'asc' }],
    });

    const summaries = await Promise.all(
      branches.map(async (branch) => {
        try {
          const [hourly, stockAlerts, openRegistersCount] = await Promise.all([
            this.getDaily(branch.id),
            this.getStockAlerts(branch.id),
            this.prisma.cashRegister.count({
              where: { businessId: branch.id, status: 'OPEN' },
            }),
          ]);

          const salesTodayCount = hourly.reduce((sum, h) => sum + h.count, 0);
          const salesTodayCents = hourly.reduce(
            (sum, h) => sum + Math.round(h.revenue * 100),
            0,
          );

          return {
            businessId: branch.id,
            name: branch.name,
            salesTodayTotal: salesTodayCents / 100,
            salesTodayCount,
            openRegistersCount,
            lowStockCount: stockAlerts.length,
            error: null as string | null,
          };
        } catch (err: any) {
          this.logger.warn(
            `[getBranchesSummary] Error calculando resumen para businessId=${branch.id}: ${err?.message || err}`,
          );
          return {
            businessId: branch.id,
            name: branch.name,
            salesTodayTotal: null as number | null,
            salesTodayCount: null as number | null,
            openRegistersCount: null as number | null,
            lowStockCount: null as number | null,
            error: 'No se pudo cargar el resumen de esta sucursal.',
          };
        }
      }),
    );

    let totalSalesCents = 0;
    let totalSalesCount = 0;
    let totalOpenRegisters = 0;
    let totalLowStock = 0;

    for (const item of summaries) {
      if (item.error === null) {
        totalSalesCents += Math.round((item.salesTodayTotal ?? 0) * 100);
        totalSalesCount += item.salesTodayCount ?? 0;
        totalOpenRegisters += item.openRegistersCount ?? 0;
        totalLowStock += item.lowStockCount ?? 0;
      }
    }

    return {
      organizationId: activeBiz.organization.id,
      organizationName: activeBiz.organization.name,
      date: formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE),
      generatedAt: new Date().toISOString(),
      branches: summaries,
      totals: {
        salesTodayTotal: totalSalesCents / 100,
        salesTodayCount: totalSalesCount,
        openRegistersCount: totalOpenRegisters,
        lowStockCount: totalLowStock,
      },
    };
  }
}

function businessNameSlugSource(b: { slug?: string | null; name?: string | null }): string {
  return b.slug || b.name || 'negocio';
}
