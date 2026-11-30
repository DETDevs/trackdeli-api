import { BadRequestException, Injectable } from '@nestjs/common';
import { BusinessProductType, UserRole } from '@prisma/client';
import * as ExcelJS from 'exceljs';
import { PrismaService } from '../../../prisma/prisma.service';
import { BusinessProductsService } from '../../business-products/business-products.service';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { PreventaCustomersService } from './preventa-customers.service';
import { NO_ORDER_REASONS } from './dto/preventa-visit.dto';
import { formatBaseQtyEquivalent } from './preventa-unit.util';

const MANAGUA_TZ = 'America/Managua';
const MS_PER_DAY = 24 * 60 * 60 * 1000;
const MAX_RANGE_DAYS = 366;

const STATUS_LABELS: Record<string, string> = {
  RAISED: 'Levantado',
  PREPARING: 'En preparación',
  READY: 'Listo',
  DELIVERED: 'Entregado',
  PARTIALLY_DELIVERED: 'Entrega parcial',
  NOT_DELIVERED: 'No entregado',
  CANCELLED: 'Cancelado',
};

const NO_ORDER_REASON_KEYS = NO_ORDER_REASONS;

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function round3(n: number): number {
  return Math.round((Number(n) || 0) * 1000) / 1000;
}

function round4(n: number): number {
  return Math.round((Number(n) || 0) * 10000) / 10000;
}

function toManaguaYmd(dt: Date): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: MANAGUA_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(dt);
}

function parseYmdParts(
  ymd: string,
): { year: number; month: number; day: number; dayOfWeek: number; utcDayNum: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec((ymd || '').trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return {
    year,
    month,
    day,
    dayOfWeek: dt.getUTCDay(),
    utcDayNum: Math.floor(dt.getTime() / MS_PER_DAY),
  };
}

function utcDayNumToYmd(utcDayNum: number): string {
  const dt = new Date(utcDayNum * MS_PER_DAY);
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const d = String(dt.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function routeAppliesToDate(
  route: { visitDays: number[]; visitFrequency: string; biweeklyAnchorDate: string | null },
  target: { dayOfWeek: number; utcDayNum: number },
): boolean {
  if (!Array.isArray(route.visitDays) || !route.visitDays.includes(target.dayOfWeek)) {
    return false;
  }
  if ((route.visitFrequency || 'WEEKLY').toUpperCase() !== 'BIWEEKLY') {
    return true;
  }
  if (!route.biweeklyAnchorDate) {
    return false;
  }
  const anchor = parseYmdParts(route.biweeklyAnchorDate);
  if (!anchor) return false;

  const targetWeekStart = target.utcDayNum - target.dayOfWeek;
  const anchorWeekStart = anchor.utcDayNum - anchor.dayOfWeek;
  const weeksDiff = Math.round((targetWeekStart - anchorWeekStart) / 7);
  return Math.abs(weeksDiff) % 2 === 0;
}

export interface ReportDateRange {
  from: string;
  to: string;
  fromStartUtc: Date;
  toEndUtc: Date;
  days: Array<{ ymd: string; dayOfWeek: number; utcDayNum: number }>;
}

export interface ReportFilters {
  from?: string;
  to?: string;
  sellerId?: string;
  routeId?: string;
  detail?: string;
  limit?: number;
  format?: string;
}

interface ExcelColumnDef {
  header: string;
  key: string;
  width?: number;
  numFmt?: string;
}

@Injectable()
export class PreventaReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly businessProductsService: BusinessProductsService,
    private readonly customersService: PreventaCustomersService,
  ) {}

  parseFormat(raw?: string): 'json' | 'xlsx' {
    const clean = (raw || 'json').trim().toLowerCase();
    if (clean === 'json' || clean === 'xlsx') return clean;
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      code: 'INVALID_FORMAT',
      message: 'El formato debe ser json o xlsx.',
    });
  }

  private parseDateRange(fromRaw?: string, toRaw?: string): ReportDateRange {
    const from = (fromRaw || '').trim();
    const to = (toRaw || '').trim();
    const fromParts = parseYmdParts(from);
    const toParts = parseYmdParts(to);

    if (!fromParts || !toParts) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_DATE_RANGE',
        message: 'Indicá un rango de fechas válido (from y to en formato YYYY-MM-DD).',
      });
    }

    if (fromParts.utcDayNum > toParts.utcDayNum) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_DATE_RANGE',
        message: 'La fecha inicial no puede ser mayor a la fecha final.',
      });
    }

    const inclusiveDays = toParts.utcDayNum - fromParts.utcDayNum + 1;
    if (inclusiveDays > MAX_RANGE_DAYS) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'RANGE_TOO_LONG',
        message: 'Elegí un rango de hasta un año.',
      });
    }

    // America/Managua es UTC-6 todo el año (sin horario de verano)
    const fromStartUtc = new Date(`${from}T00:00:00.000-06:00`);
    const toEndUtc = new Date(`${to}T23:59:59.999-06:00`);

    const days: Array<{ ymd: string; dayOfWeek: number; utcDayNum: number }> = [];
    for (let dayNum = fromParts.utcDayNum; dayNum <= toParts.utcDayNum; dayNum++) {
      const ymd = utcDayNumToYmd(dayNum);
      const parts = parseYmdParts(ymd)!;
      days.push({ ymd, dayOfWeek: parts.dayOfWeek, utcDayNum: dayNum });
    }

    return { from, to, fromStartUtc, toEndUtc, days };
  }

  private resolveSellerScope(user: JwtPayload, requestedSellerId?: string): string | undefined {
    if (user.role === UserRole.PREVENTISTA) {
      return user.sub;
    }
    const clean = requestedSellerId?.trim();
    return clean || undefined;
  }

  private async loadPreordersWithSales(
    businessId: string,
    range: ReportDateRange,
    sellerId?: string,
    routeId?: string,
  ) {
    const orders = await this.prisma.posPreorder.findMany({
      where: {
        businessId,
        createdAt: {
          gte: range.fromStartUtc,
          lte: range.toEndUtc,
        },
        ...(sellerId ? { sellerId } : {}),
        ...(routeId ? { routeId } : {}),
      },
      include: {
        customer: {
          select: { id: true, name: true, phone: true, routeId: true },
        },
        route: {
          select: { id: true, name: true, sellerId: true },
        },
        items: {
          include: {
            product: {
              select: {
                id: true,
                name: true,
                barcode: true,
                sku: true,
                unit: true,
                baseUnitName: true,
              },
            },
          },
        },
      },
      orderBy: [{ createdAt: 'desc' }],
    });

    const saleIds = Array.from(
      new Set(orders.map((o) => o.saleId).filter((id): id is string => Boolean(id))),
    );

    const salesMap = new Map<
      string,
      {
        id: string;
        invoiceNumber: string;
        status: string;
        total: number;
        voidedAt: Date | null;
        voidReason: string | null;
        items: Array<{
          id: string;
          productId: string | null;
          presentationId: string | null;
          quantity: number;
          conversionFactor: any;
          subtotal: number;
        }>;
        returns: Array<{
          id: string;
          refundAmount: number;
          items: Array<{
            saleItemId: string;
            quantity: number;
            refundAmount: number;
          }>;
        }>;
      }
    >();

    if (saleIds.length > 0) {
      const sales = await this.prisma.sale.findMany({
        where: { businessId, id: { in: saleIds } },
        select: {
          id: true,
          invoiceNumber: true,
          status: true,
          total: true,
          voidedAt: true,
          voidReason: true,
          items: {
            select: {
              id: true,
              productId: true,
              presentationId: true,
              quantity: true,
              conversionFactor: true,
              subtotal: true,
            },
          },
          returns: {
            select: {
              id: true,
              refundAmount: true,
              items: {
                select: {
                  saleItemId: true,
                  quantity: true,
                  refundAmount: true,
                },
              },
            },
          },
        },
      });
      for (const s of sales) {
        salesMap.set(s.id, s);
      }
    }

    return { orders, salesMap };
  }

  private computeOrderFinancials(order: any, sale: any | undefined) {
    // Levantado = cantidad pedida x precio fijo del pedido (antes de faltantes)
    const raisedAmount = round2(
      (order.items || []).reduce(
        (acc: number, it: any) => acc + round2(Number(it.orderedQty) * Number(it.unitPrice)),
        0,
      ),
    );

    const isDelivered =
      order.status === 'DELIVERED' || order.status === 'PARTIALLY_DELIVERED';
    const deliveredGrossAmount = isDelivered
      ? round2(sale ? Number(sale.total) : Number(order.deliveredTotal || 0))
      : 0;

    const isVoided = Boolean(
      sale &&
        (sale.status === 'VOIDED' ||
          sale.status === 'CANCELLED' ||
          sale.status === 'REFUNDED' ||
          sale.voidedAt != null),
    );
    const returnedAmount = sale
      ? round2((sale.returns || []).reduce((sum: number, r: any) => sum + Number(r.refundAmount || 0), 0))
      : 0;
    const hasReturn = Boolean(
      sale &&
        !isVoided &&
        (returnedAmount > 0 ||
          sale.status === 'RETURNED' ||
          sale.status === 'PARTIALLY_RETURNED'),
    );

    let deliveredNetAmount = 0;
    let saleAdjustmentFlag: 'VOIDED' | 'RETURNED' | 'PARTIALLY_RETURNED' | null = null;
    let saleAdjustmentLabel: string | null = null;

    if (isDelivered) {
      if (isVoided) {
        deliveredNetAmount = 0;
        saleAdjustmentFlag = 'VOIDED';
        saleAdjustmentLabel = 'Venta anulada';
      } else if (hasReturn) {
        deliveredNetAmount = Math.max(0, round2(deliveredGrossAmount - returnedAmount));
        saleAdjustmentFlag =
          sale.status === 'RETURNED' || deliveredNetAmount === 0
            ? 'RETURNED'
            : 'PARTIALLY_RETURNED';
        saleAdjustmentLabel =
          saleAdjustmentFlag === 'RETURNED' ? 'Venta devuelta' : 'Devolución parcial';
      } else {
        deliveredNetAmount = deliveredGrossAmount;
      }
    }

    const voidedOrReturnedAmount = isDelivered
      ? Math.max(0, round2(deliveredGrossAmount - deliveredNetAmount))
      : 0;

    return {
      raisedAmount,
      deliveredGrossAmount,
      deliveredNetAmount,
      voidedOrReturnedAmount,
      isVoided,
      hasReturn,
      saleAdjustmentFlag,
      saleAdjustmentLabel,
      invoiceNumber: sale?.invoiceNumber ?? null,
      saleStatus: sale?.status ?? null,
    };
  }

  private addStyledSheet(
    workbook: ExcelJS.Workbook,
    sheetName: string,
    columns: ExcelColumnDef[],
    rows: Record<string, any>[],
    totalsRow?: Record<string, any>,
  ) {
    const safeName = sheetName.slice(0, 31);
    const sheet = workbook.addWorksheet(safeName, {
      views: [{ state: 'frozen', ySplit: 1 }],
    });

    sheet.columns = columns.map((c) => ({
      header: c.header,
      key: c.key,
      width: c.width || Math.max(14, c.header.length + 4),
    }));

    const headerRow = sheet.getRow(1);
    headerRow.font = { bold: true, color: { argb: 'FF102A43' } };
    headerRow.fill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FFD9E2EC' },
    };
    headerRow.alignment = { vertical: 'middle', horizontal: 'left' };
    headerRow.height = 22;

    for (const r of rows) {
      sheet.addRow(r);
    }

    if (totalsRow) {
      const tRow = sheet.addRow(totalsRow);
      tRow.font = { bold: true };
      tRow.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: 'FFF0F4F8' },
      };
    }

    columns.forEach((c, idx) => {
      if (c.numFmt) {
        const col = sheet.getColumn(idx + 1);
        col.eachCell({ includeEmpty: false }, (cell, rowNumber) => {
          if (rowNumber > 1 && typeof cell.value === 'number') {
            cell.numFmt = c.numFmt!;
          }
        });
      }
    });

    if (columns.length > 0) {
      sheet.autoFilter = {
        from: { row: 1, column: 1 },
        to: { row: 1, column: columns.length },
      };
    }

    return sheet;
  }

  private async workbookToBuffer(wb: ExcelJS.Workbook): Promise<Buffer> {
    const raw = await wb.xlsx.writeBuffer();
    return Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
  }

  // ─── 1. Reporte por vendedor ───

  async getBySellerReport(
    businessId: string,
    user: JwtPayload,
    filters: ReportFilters,
  ): Promise<{ json: any; xlsxBuffer?: Buffer; filename?: string }> {
    const range = this.parseDateRange(filters.from, filters.to);
    const format = this.parseFormat(filters.format);
    const effectiveSellerId = this.resolveSellerScope(user, filters.sellerId);
    const routeId = filters.routeId?.trim() || undefined;
    const includeDetail =
      format === 'xlsx' || filters.detail === 'true' || filters.detail === '1';

    const { orders, salesMap } = await this.loadPreordersWithSales(
      businessId,
      range,
      effectiveSellerId,
      routeId,
    );

    const sellerAgg = new Map<
      string,
      {
        sellerId: string;
        sellerName: string;
        ordersRaised: number;
        raisedAmount: number;
        ordersDeliveredComplete: number;
        ordersDeliveredPartial: number;
        ordersDelivered: number;
        deliveredGrossAmount: number;
        voidedOrReturnedAmount: number;
        deliveredNetAmount: number;
        voidedSalesCount: number;
        returnedSalesCount: number;
        ordersNotDelivered: number;
        ordersCancelled: number;
        ordersPending: number;
        customerIds: Set<string>;
        orders: any[];
      }
    >();

    for (const order of orders) {
      const sale = order.saleId ? salesMap.get(order.saleId) : undefined;
      const fin = this.computeOrderFinancials(order, sale);

      let bucket = sellerAgg.get(order.sellerId);
      if (!bucket) {
        bucket = {
          sellerId: order.sellerId,
          sellerName: order.sellerNameSnapshot || 'Vendedor',
          ordersRaised: 0,
          raisedAmount: 0,
          ordersDeliveredComplete: 0,
          ordersDeliveredPartial: 0,
          ordersDelivered: 0,
          deliveredGrossAmount: 0,
          voidedOrReturnedAmount: 0,
          deliveredNetAmount: 0,
          voidedSalesCount: 0,
          returnedSalesCount: 0,
          ordersNotDelivered: 0,
          ordersCancelled: 0,
          ordersPending: 0,
          customerIds: new Set<string>(),
          orders: [],
        };
        sellerAgg.set(order.sellerId, bucket);
      }

      bucket.ordersRaised += 1;
      bucket.raisedAmount = round2(bucket.raisedAmount + fin.raisedAmount);
      bucket.customerIds.add(order.customerId);

      if (order.status === 'DELIVERED') {
        bucket.ordersDeliveredComplete += 1;
        bucket.ordersDelivered += 1;
      } else if (order.status === 'PARTIALLY_DELIVERED') {
        bucket.ordersDeliveredPartial += 1;
        bucket.ordersDelivered += 1;
      } else if (order.status === 'NOT_DELIVERED') {
        bucket.ordersNotDelivered += 1;
      } else if (order.status === 'CANCELLED') {
        bucket.ordersCancelled += 1;
      } else {
        bucket.ordersPending += 1;
      }

      bucket.deliveredGrossAmount = round2(bucket.deliveredGrossAmount + fin.deliveredGrossAmount);
      bucket.voidedOrReturnedAmount = round2(
        bucket.voidedOrReturnedAmount + fin.voidedOrReturnedAmount,
      );
      bucket.deliveredNetAmount = round2(bucket.deliveredNetAmount + fin.deliveredNetAmount);
      if (fin.isVoided) bucket.voidedSalesCount += 1;
      if (fin.hasReturn) bucket.returnedSalesCount += 1;

      if (includeDetail) {
        bucket.orders.push({
          orderId: order.id,
          orderNumber: order.orderNumber,
          date: toManaguaYmd(order.createdAt),
          deliveryDate: order.deliveryDate,
          customerId: order.customerId,
          customerName: order.customer?.name || 'Cliente',
          routeId: order.routeId ?? null,
          routeName: order.route?.name ?? null,
          status: order.status,
          statusLabel: STATUS_LABELS[order.status] || order.status,
          paymentCondition: order.paymentCondition,
          raisedAmount: fin.raisedAmount,
          deliveredGrossAmount: fin.deliveredGrossAmount,
          deliveredNetAmount: fin.deliveredNetAmount,
          voidedOrReturnedAmount: fin.voidedOrReturnedAmount,
          invoiceNumber: fin.invoiceNumber,
          saleStatus: fin.saleStatus,
          saleAdjustmentFlag: fin.saleAdjustmentFlag,
          saleAdjustmentLabel: fin.saleAdjustmentLabel,
        });
      }
    }

    // Si se filtró por un vendedor específico (o es PREVENTISTA) y no tuvo pedidos, devolver su fila en 0
    if (effectiveSellerId && !sellerAgg.has(effectiveSellerId)) {
      const sellerUser = await this.prisma.user.findFirst({
        where: { id: effectiveSellerId, businessId },
        select: { id: true, name: true },
      });
      if (sellerUser) {
        sellerAgg.set(sellerUser.id, {
          sellerId: sellerUser.id,
          sellerName: sellerUser.name,
          ordersRaised: 0,
          raisedAmount: 0,
          ordersDeliveredComplete: 0,
          ordersDeliveredPartial: 0,
          ordersDelivered: 0,
          deliveredGrossAmount: 0,
          voidedOrReturnedAmount: 0,
          deliveredNetAmount: 0,
          voidedSalesCount: 0,
          returnedSalesCount: 0,
          ordersNotDelivered: 0,
          ordersCancelled: 0,
          ordersPending: 0,
          customerIds: new Set<string>(),
          orders: [],
        });
      }
    }

    const sellers = Array.from(sellerAgg.values())
      .sort((a, b) => b.deliveredNetAmount - a.deliveredNetAmount || b.raisedAmount - a.raisedAmount)
      .map((s) => {
        const effectiveness =
          s.raisedAmount > 0 ? round4(s.deliveredNetAmount / s.raisedAmount) : 0;
        return {
          sellerId: s.sellerId,
          sellerName: s.sellerName,
          ordersRaised: s.ordersRaised,
          raisedAmount: s.raisedAmount,
          ordersDelivered: s.ordersDelivered,
          ordersDeliveredComplete: s.ordersDeliveredComplete,
          ordersDeliveredPartial: s.ordersDeliveredPartial,
          deliveredGrossAmount: s.deliveredGrossAmount,
          voidedOrReturnedAmount: s.voidedOrReturnedAmount,
          deliveredNetAmount: s.deliveredNetAmount,
          voidedSalesCount: s.voidedSalesCount,
          returnedSalesCount: s.returnedSalesCount,
          ordersNotDelivered: s.ordersNotDelivered,
          ordersCancelled: s.ordersCancelled,
          ordersPending: s.ordersPending,
          effectiveness,
          effectivenessPct: round2(effectiveness * 100),
          customersServed: s.customerIds.size,
          ...(includeDetail ? { orders: s.orders } : {}),
        };
      });

    const totalCustomers = new Set<string>();
    for (const o of orders) totalCustomers.add(o.customerId);

    const totalsRaised = round2(sellers.reduce((acc, s) => acc + s.raisedAmount, 0));
    const totalsDeliveredGross = round2(
      sellers.reduce((acc, s) => acc + s.deliveredGrossAmount, 0),
    );
    const totalsVoidedOrReturned = round2(
      sellers.reduce((acc, s) => acc + s.voidedOrReturnedAmount, 0),
    );
    const totalsDeliveredNet = round2(sellers.reduce((acc, s) => acc + s.deliveredNetAmount, 0));
    const totalEffectiveness =
      totalsRaised > 0 ? round4(totalsDeliveredNet / totalsRaised) : 0;

    const totals = {
      ordersRaised: sellers.reduce((acc, s) => acc + s.ordersRaised, 0),
      raisedAmount: totalsRaised,
      ordersDelivered: sellers.reduce((acc, s) => acc + s.ordersDelivered, 0),
      ordersDeliveredComplete: sellers.reduce((acc, s) => acc + s.ordersDeliveredComplete, 0),
      ordersDeliveredPartial: sellers.reduce((acc, s) => acc + s.ordersDeliveredPartial, 0),
      deliveredGrossAmount: totalsDeliveredGross,
      voidedOrReturnedAmount: totalsVoidedOrReturned,
      deliveredNetAmount: totalsDeliveredNet,
      voidedSalesCount: sellers.reduce((acc, s) => acc + s.voidedSalesCount, 0),
      returnedSalesCount: sellers.reduce((acc, s) => acc + s.returnedSalesCount, 0),
      ordersNotDelivered: sellers.reduce((acc, s) => acc + s.ordersNotDelivered, 0),
      ordersCancelled: sellers.reduce((acc, s) => acc + s.ordersCancelled, 0),
      ordersPending: sellers.reduce((acc, s) => acc + s.ordersPending, 0),
      effectiveness: totalEffectiveness,
      effectivenessPct: round2(totalEffectiveness * 100),
      customersServed: totalCustomers.size,
    };

    const json = {
      period: { from: range.from, to: range.to },
      filters: {
        sellerId: effectiveSellerId ?? null,
        routeId: routeId ?? null,
        detail: filters.detail === 'true' || filters.detail === '1',
      },
      totals,
      sellers:
        filters.detail === 'true' || filters.detail === '1'
          ? sellers
          : sellers.map(({ orders: _o, ...rest }) => rest),
    };

    if (format === 'xlsx') {
      const wb = new ExcelJS.Workbook();
      this.addStyledSheet(
        wb,
        'Resumen',
        [
          { header: 'Vendedor', key: 'sellerName', width: 26 },
          { header: 'Pedidos levantados', key: 'ordersRaised', width: 18, numFmt: '#,##0' },
          { header: 'Monto levantado', key: 'raisedAmount', width: 18, numFmt: '"C$"#,##0.00' },
          { header: 'Entregados completos', key: 'ordersDeliveredComplete', width: 20, numFmt: '#,##0' },
          { header: 'Entregados parciales', key: 'ordersDeliveredPartial', width: 20, numFmt: '#,##0' },
          { header: 'Entregado neto', key: 'deliveredNetAmount', width: 18, numFmt: '"C$"#,##0.00' },
          { header: 'Anulado / devuelto', key: 'voidedOrReturnedAmount', width: 18, numFmt: '"C$"#,##0.00' },
          { header: 'No entregados', key: 'ordersNotDelivered', width: 15, numFmt: '#,##0' },
          { header: 'Cancelados', key: 'ordersCancelled', width: 14, numFmt: '#,##0' },
          { header: 'Efectividad', key: 'effectiveness', width: 14, numFmt: '0.0%' },
          { header: 'Clientes atendidos', key: 'customersServed', width: 18, numFmt: '#,##0' },
        ],
        sellers.map((s) => ({
          sellerName: s.sellerName,
          ordersRaised: s.ordersRaised,
          raisedAmount: s.raisedAmount,
          ordersDeliveredComplete: s.ordersDeliveredComplete,
          ordersDeliveredPartial: s.ordersDeliveredPartial,
          deliveredNetAmount: s.deliveredNetAmount,
          voidedOrReturnedAmount: s.voidedOrReturnedAmount,
          ordersNotDelivered: s.ordersNotDelivered,
          ordersCancelled: s.ordersCancelled,
          effectiveness: s.effectiveness,
          customersServed: s.customersServed,
        })),
        {
          sellerName: 'TOTAL',
          ordersRaised: totals.ordersRaised,
          raisedAmount: totals.raisedAmount,
          ordersDeliveredComplete: totals.ordersDeliveredComplete,
          ordersDeliveredPartial: totals.ordersDeliveredPartial,
          deliveredNetAmount: totals.deliveredNetAmount,
          voidedOrReturnedAmount: totals.voidedOrReturnedAmount,
          ordersNotDelivered: totals.ordersNotDelivered,
          ordersCancelled: totals.ordersCancelled,
          effectiveness: totals.effectiveness,
          customersServed: totals.customersServed,
        },
      );

      const detailRows: Record<string, any>[] = [];
      for (const s of sellers) {
        for (const o of s.orders || []) {
          detailRows.push({
            sellerName: s.sellerName,
            orderNumber: o.orderNumber,
            date: o.date,
            customerName: o.customerName,
            statusLabel: o.statusLabel,
            raisedAmount: o.raisedAmount,
            deliveredNetAmount: o.deliveredNetAmount,
            invoiceNumber: o.invoiceNumber || '',
            saleAdjustmentLabel: o.saleAdjustmentLabel || '',
          });
        }
      }

      this.addStyledSheet(
        wb,
        'Detalle',
        [
          { header: 'Vendedor', key: 'sellerName', width: 24 },
          { header: 'Número PV', key: 'orderNumber', width: 14 },
          { header: 'Fecha', key: 'date', width: 14 },
          { header: 'Cliente', key: 'customerName', width: 28 },
          { header: 'Estado', key: 'statusLabel', width: 18 },
          { header: 'Levantado', key: 'raisedAmount', width: 16, numFmt: '"C$"#,##0.00' },
          { header: 'Entregado neto', key: 'deliveredNetAmount', width: 16, numFmt: '"C$"#,##0.00' },
          { header: 'Comprobante', key: 'invoiceNumber', width: 16 },
          { header: 'Ajuste de venta', key: 'saleAdjustmentLabel', width: 20 },
        ],
        detailRows,
      );

      return {
        json,
        xlsxBuffer: await this.workbookToBuffer(wb),
        filename: `preventa-vendedores-${range.from}-al-${range.to}.xlsx`,
      };
    }

    return { json };
  }

  // ─── 2. Reporte de visitas ───

  async getVisitsReport(
    businessId: string,
    user: JwtPayload,
    filters: ReportFilters,
  ): Promise<{ json: any; xlsxBuffer?: Buffer; filename?: string }> {
    const range = this.parseDateRange(filters.from, filters.to);
    const format = this.parseFormat(filters.format);
    const effectiveSellerId = this.resolveSellerScope(user, filters.sellerId);
    const routeId = filters.routeId?.trim() || undefined;

    const [routes, visits] = await Promise.all([
      this.prisma.posRoute.findMany({
        where: {
          businessId,
          isActive: true,
          ...(effectiveSellerId ? { sellerId: effectiveSellerId } : {}),
          ...(routeId ? { id: routeId } : {}),
        },
        include: {
          seller: { select: { id: true, name: true } },
          customers: {
            where: { isActive: true },
            select: { id: true, name: true, phone: true, visitOrder: true },
            orderBy: [{ visitOrder: 'asc' }, { name: 'asc' }],
          },
        },
      }),
      this.prisma.posRouteVisit.findMany({
        where: {
          businessId,
          visitDate: {
            gte: range.from,
            lte: range.to,
          },
          ...(effectiveSellerId ? { sellerId: effectiveSellerId } : {}),
          ...(routeId ? { routeId } : {}),
        },
        include: {
          customer: { select: { id: true, name: true } },
          seller: { select: { id: true, name: true } },
        },
      }),
    ]);

    const sellerNameMap = new Map<string, string>();
    const routesBySeller = new Map<string, typeof routes>();
    for (const r of routes) {
      sellerNameMap.set(r.sellerId, r.seller?.name || 'Vendedor');
      const arr = routesBySeller.get(r.sellerId) || [];
      arr.push(r);
      routesBySeller.set(r.sellerId, arr);
    }

    // Indexar visitas por (sellerId, visitDate)
    const visitsBySellerDate = new Map<string, typeof visits>();
    for (const v of visits) {
      sellerNameMap.set(v.sellerId, v.seller?.name || sellerNameMap.get(v.sellerId) || 'Vendedor');
      const key = `${v.sellerId}::${v.visitDate}`;
      const arr = visitsBySellerDate.get(key) || [];
      arr.push(v);
      visitsBySellerDate.set(key, arr);
    }

    if (effectiveSellerId && !sellerNameMap.has(effectiveSellerId)) {
      const sellerUser = await this.prisma.user.findFirst({
        where: { id: effectiveSellerId, businessId },
        select: { id: true, name: true },
      });
      if (sellerUser) sellerNameMap.set(sellerUser.id, sellerUser.name);
    }

    const sellerIds = Array.from(sellerNameMap.keys()).sort((a, b) =>
      (sellerNameMap.get(a) || '').localeCompare(sellerNameMap.get(b) || '', 'es'),
    );

    const makeEmptyReasons = (): Record<string, number> => ({
      CLOSED: 0,
      HAS_STOCK: 0,
      NO_MONEY: 0,
      OWNER_ABSENT: 0,
      OTHER: 0,
    });

    const bySeller: any[] = [];
    const grandTotals = {
      scheduled: 0,
      visitedWithOrder: 0,
      visitedNoOrder: 0,
      noOrderByReason: makeEmptyReasons(),
      notVisited: 0,
      compliancePct: 0,
    };

    for (const sid of sellerIds) {
      const sellerRoutes = routesBySeller.get(sid) || [];
      const sellerTotals = {
        scheduled: 0,
        visitedWithOrder: 0,
        visitedNoOrder: 0,
        noOrderByReason: makeEmptyReasons(),
        notVisited: 0,
        compliancePct: 0,
      };
      const daysOutput: any[] = [];

      for (const day of range.days) {
        const scheduledCustomers = new Map<
          string,
          { customerId: string; customerName: string; routeId: string; routeName: string }
        >();
        for (const rt of sellerRoutes) {
          if (routeAppliesToDate(rt, day)) {
            for (const c of rt.customers) {
              if (!scheduledCustomers.has(c.id)) {
                scheduledCustomers.set(c.id, {
                  customerId: c.id,
                  customerName: c.name,
                  routeId: rt.id,
                  routeName: rt.name,
                });
              }
            }
          }
        }

        const dayVisits = visitsBySellerDate.get(`${sid}::${day.ymd}`) || [];
        const withOrderCustomers = new Set<string>();
        const noOrderCustomerReason = new Map<string, string>();

        for (const v of dayVisits) {
          if (v.outcome === 'WITH_ORDER') {
            withOrderCustomers.add(v.customerId);
          } else {
            const reasonKey = (v.noOrderReason || 'OTHER').toUpperCase();
            noOrderCustomerReason.set(
              v.customerId,
              (NO_ORDER_REASON_KEYS as readonly string[]).includes(reasonKey)
                ? reasonKey
                : 'OTHER',
            );
          }
        }

        // Si un cliente tuvo visita sin pedido y luego levantó pedido el mismo día, prevalece WITH_ORDER
        for (const cid of withOrderCustomers) {
          noOrderCustomerReason.delete(cid);
        }

        const dayReasons = makeEmptyReasons();
        for (const reason of noOrderCustomerReason.values()) {
          dayReasons[reason] = (dayReasons[reason] || 0) + 1;
        }

        const notVisitedCustomers: Array<{
          customerId: string;
          customerName: string;
          routeId: string;
          routeName: string;
        }> = [];
        for (const [cid, info] of scheduledCustomers.entries()) {
          if (!withOrderCustomers.has(cid) && !noOrderCustomerReason.has(cid)) {
            notVisitedCustomers.push(info);
          }
        }

        const scheduledCount = scheduledCustomers.size;
        const visitedWithOrderCount = withOrderCustomers.size;
        const visitedNoOrderCount = noOrderCustomerReason.size;
        const notVisitedCount = notVisitedCustomers.length;

        if (scheduledCount === 0 && visitedWithOrderCount === 0 && visitedNoOrderCount === 0) {
          continue;
        }

        sellerTotals.scheduled += scheduledCount;
        sellerTotals.visitedWithOrder += visitedWithOrderCount;
        sellerTotals.visitedNoOrder += visitedNoOrderCount;
        sellerTotals.notVisited += notVisitedCount;
        for (const k of NO_ORDER_REASON_KEYS) {
          sellerTotals.noOrderByReason[k] += dayReasons[k];
        }

        daysOutput.push({
          date: day.ymd,
          scheduled: scheduledCount,
          visitedWithOrder: visitedWithOrderCount,
          visitedNoOrder: visitedNoOrderCount,
          noOrderByReason: dayReasons,
          notVisited: notVisitedCount,
          notVisitedCustomers,
        });
      }

      const visitedTotal = sellerTotals.visitedWithOrder + sellerTotals.visitedNoOrder;
      sellerTotals.compliancePct =
        sellerTotals.scheduled > 0
          ? round2((Math.min(visitedTotal, sellerTotals.scheduled) / sellerTotals.scheduled) * 100)
          : 0;

      grandTotals.scheduled += sellerTotals.scheduled;
      grandTotals.visitedWithOrder += sellerTotals.visitedWithOrder;
      grandTotals.visitedNoOrder += sellerTotals.visitedNoOrder;
      grandTotals.notVisited += sellerTotals.notVisited;
      for (const k of NO_ORDER_REASON_KEYS) {
        grandTotals.noOrderByReason[k] += sellerTotals.noOrderByReason[k];
      }

      bySeller.push({
        sellerId: sid,
        sellerName: sellerNameMap.get(sid) || 'Vendedor',
        totals: sellerTotals,
        days: daysOutput,
      });
    }

    const grandVisited = grandTotals.visitedWithOrder + grandTotals.visitedNoOrder;
    grandTotals.compliancePct =
      grandTotals.scheduled > 0
        ? round2((Math.min(grandVisited, grandTotals.scheduled) / grandTotals.scheduled) * 100)
        : 0;

    const json = {
      period: { from: range.from, to: range.to },
      filters: {
        sellerId: effectiveSellerId ?? null,
        routeId: routeId ?? null,
      },
      totals: grandTotals,
      sellers: bySeller,
    };

    if (format === 'xlsx') {
      const wb = new ExcelJS.Workbook();
      this.addStyledSheet(
        wb,
        'Resumen',
        [
          { header: 'Vendedor', key: 'sellerName', width: 26 },
          { header: 'Programados', key: 'scheduled', width: 15, numFmt: '#,##0' },
          { header: 'Con pedido', key: 'visitedWithOrder', width: 14, numFmt: '#,##0' },
          { header: 'Sin pedido', key: 'visitedNoOrder', width: 14, numFmt: '#,##0' },
          { header: 'No visitados', key: 'notVisited', width: 15, numFmt: '#,##0' },
          { header: 'Cerrado', key: 'CLOSED', width: 12, numFmt: '#,##0' },
          { header: 'Con stock', key: 'HAS_STOCK', width: 12, numFmt: '#,##0' },
          { header: 'Sin dinero', key: 'NO_MONEY', width: 12, numFmt: '#,##0' },
          { header: 'Dueño ausente', key: 'OWNER_ABSENT', width: 15, numFmt: '#,##0' },
          { header: 'Otro motivo', key: 'OTHER', width: 14, numFmt: '#,##0' },
          { header: 'Cumplimiento', key: 'complianceRatio', width: 15, numFmt: '0.0%' },
        ],
        bySeller.map((s) => ({
          sellerName: s.sellerName,
          scheduled: s.totals.scheduled,
          visitedWithOrder: s.totals.visitedWithOrder,
          visitedNoOrder: s.totals.visitedNoOrder,
          notVisited: s.totals.notVisited,
          ...s.totals.noOrderByReason,
          complianceRatio: s.totals.compliancePct / 100,
        })),
        {
          sellerName: 'TOTAL',
          scheduled: grandTotals.scheduled,
          visitedWithOrder: grandTotals.visitedWithOrder,
          visitedNoOrder: grandTotals.visitedNoOrder,
          notVisited: grandTotals.notVisited,
          ...grandTotals.noOrderByReason,
          complianceRatio: grandTotals.compliancePct / 100,
        },
      );

      const dailyRows: Record<string, any>[] = [];
      for (const s of bySeller) {
        for (const d of s.days) {
          dailyRows.push({
            date: d.date,
            sellerName: s.sellerName,
            scheduled: d.scheduled,
            visitedWithOrder: d.visitedWithOrder,
            visitedNoOrder: d.visitedNoOrder,
            notVisited: d.notVisited,
            notVisitedNames: d.notVisitedCustomers
              .map((c: any) => `${c.customerName} (${c.routeName})`)
              .join(', '),
          });
        }
      }

      this.addStyledSheet(
        wb,
        'Detalle diario',
        [
          { header: 'Fecha', key: 'date', width: 14 },
          { header: 'Vendedor', key: 'sellerName', width: 24 },
          { header: 'Programados', key: 'scheduled', width: 14, numFmt: '#,##0' },
          { header: 'Con pedido', key: 'visitedWithOrder', width: 14, numFmt: '#,##0' },
          { header: 'Sin pedido', key: 'visitedNoOrder', width: 14, numFmt: '#,##0' },
          { header: 'No visitados', key: 'notVisited', width: 14, numFmt: '#,##0' },
          { header: 'Clientes no visitados', key: 'notVisitedNames', width: 48 },
        ],
        dailyRows,
      );

      return {
        json,
        xlsxBuffer: await this.workbookToBuffer(wb),
        filename: `preventa-visitas-${range.from}-al-${range.to}.xlsx`,
      };
    }

    return { json };
  }

  // ─── 3. Reporte por cliente y ruta ───

  async getByCustomerRouteReport(
    businessId: string,
    user: JwtPayload,
    filters: ReportFilters,
  ): Promise<{ json: any; xlsxBuffer?: Buffer; filename?: string }> {
    const range = this.parseDateRange(filters.from, filters.to);
    const format = this.parseFormat(filters.format);
    const effectiveSellerId = this.resolveSellerScope(user, filters.sellerId);
    const routeId = filters.routeId?.trim() || undefined;

    const [{ orders, salesMap }, hasCartera] = await Promise.all([
      this.loadPreordersWithSales(businessId, range, effectiveSellerId, routeId),
      this.businessProductsService.isActive(businessId, BusinessProductType.CARTERA_COBRO),
    ]);

    // Cargar clientes relevantes (de rutas/vendedor filtrados + cualquiera con pedido en el período)
    const orderCustomerIds = Array.from(new Set(orders.map((o) => o.customerId)));
    const customerWhere: any = {
      businessId,
      OR: [
        {
          isActive: true,
          ...(routeId ? { routeId } : {}),
          ...(effectiveSellerId
            ? {
                OR: [
                  { route: { sellerId: effectiveSellerId } },
                  { routeId: null, assignedSellerId: effectiveSellerId },
                ],
              }
            : {}),
        },
        ...(orderCustomerIds.length > 0 ? [{ id: { in: orderCustomerIds } }] : []),
      ],
    };

    const customers = await this.prisma.customer.findMany({
      where: customerWhere,
      select: {
        id: true,
        name: true,
        phone: true,
        creditLimit: true,
        routeId: true,
        route: {
          select: {
            id: true,
            name: true,
            sellerId: true,
            seller: { select: { id: true, name: true } },
          },
        },
      },
      orderBy: { name: 'asc' },
    });

    const customerIds = customers.map((c) => c.id);

    const [lastVisits, lastOrders, creditInfo] = await Promise.all([
      customerIds.length > 0
        ? this.prisma.posRouteVisit.groupBy({
            by: ['customerId'],
            where: { businessId, customerId: { in: customerIds } },
            _max: { visitDate: true },
          })
        : Promise.resolve([]),
      customerIds.length > 0
        ? this.prisma.posPreorder.groupBy({
            by: ['customerId'],
            where: { businessId, customerId: { in: customerIds } },
            _max: { createdAt: true },
          })
        : Promise.resolve([]),
      hasCartera && customers.length > 0
        ? this.customersService.buildCreditSummaryMap(businessId, customers)
        : Promise.resolve({ hasCartera: false, map: new Map() }),
    ]);

    const lastVisitMap = new Map(lastVisits.map((lv) => [lv.customerId, lv._max.visitDate || null]));
    const lastOrderMap = new Map(
      lastOrders.map((lo) => [
        lo.customerId,
        lo._max.createdAt ? toManaguaYmd(lo._max.createdAt) : null,
      ]),
    );

    const orderStatsByCustomer = new Map<
      string,
      { ordersCount: number; raisedAmount: number; deliveredNetAmount: number }
    >();
    for (const o of orders) {
      const sale = o.saleId ? salesMap.get(o.saleId) : undefined;
      const fin = this.computeOrderFinancials(o, sale);
      const curr = orderStatsByCustomer.get(o.customerId) || {
        ordersCount: 0,
        raisedAmount: 0,
        deliveredNetAmount: 0,
      };
      curr.ordersCount += 1;
      curr.raisedAmount = round2(curr.raisedAmount + fin.raisedAmount);
      curr.deliveredNetAmount = round2(curr.deliveredNetAmount + fin.deliveredNetAmount);
      orderStatsByCustomer.set(o.customerId, curr);
    }

    const routeGroups = new Map<
      string,
      {
        routeId: string | null;
        routeName: string;
        sellerId: string | null;
        sellerName: string | null;
        ordersCount: number;
        raisedAmount: number;
        deliveredNetAmount: number;
        currentBalance: number | null;
        customers: any[];
      }
    >();

    for (const c of customers) {
      const rKey = c.route?.id || '__NO_ROUTE__';
      let grp = routeGroups.get(rKey);
      if (!grp) {
        grp = {
          routeId: c.route?.id ?? null,
          routeName: c.route?.name || 'Sin ruta asignada',
          sellerId: c.route?.seller?.id ?? c.route?.sellerId ?? null,
          sellerName: c.route?.seller?.name ?? null,
          ordersCount: 0,
          raisedAmount: 0,
          deliveredNetAmount: 0,
          currentBalance: hasCartera ? 0 : null,
          customers: [],
        };
        routeGroups.set(rKey, grp);
      }

      const st = orderStatsByCustomer.get(c.id) || {
        ordersCount: 0,
        raisedAmount: 0,
        deliveredNetAmount: 0,
      };
      const bal = hasCartera ? round2(creditInfo.map.get(c.id)?.balance ?? 0) : null;

      grp.ordersCount += st.ordersCount;
      grp.raisedAmount = round2(grp.raisedAmount + st.raisedAmount);
      grp.deliveredNetAmount = round2(grp.deliveredNetAmount + st.deliveredNetAmount);
      if (hasCartera && bal != null) {
        grp.currentBalance = round2((grp.currentBalance || 0) + bal);
      }

      grp.customers.push({
        customerId: c.id,
        customerName: c.name,
        phone: c.phone ?? null,
        ordersCount: st.ordersCount,
        raisedAmount: st.raisedAmount,
        deliveredNetAmount: st.deliveredNetAmount,
        lastVisitDate: lastVisitMap.get(c.id) ?? null,
        lastOrderDate: lastOrderMap.get(c.id) ?? null,
        currentBalance: bal,
      });
    }

    const routesOut = Array.from(routeGroups.values())
      .sort((a, b) => b.deliveredNetAmount - a.deliveredNetAmount || a.routeName.localeCompare(b.routeName, 'es'))
      .map((g) => ({
        ...g,
        customersCount: g.customers.length,
        customers: g.customers.sort(
          (a, b) => b.deliveredNetAmount - a.deliveredNetAmount || a.customerName.localeCompare(b.customerName, 'es'),
        ),
      }));

    const totals = {
      routesCount: routesOut.length,
      customersCount: customers.length,
      ordersCount: routesOut.reduce((s, r) => s + r.ordersCount, 0),
      raisedAmount: round2(routesOut.reduce((s, r) => s + r.raisedAmount, 0)),
      deliveredNetAmount: round2(routesOut.reduce((s, r) => s + r.deliveredNetAmount, 0)),
      currentBalance: hasCartera
        ? round2(routesOut.reduce((s, r) => s + (r.currentBalance || 0), 0))
        : null,
    };

    const json = {
      period: { from: range.from, to: range.to },
      filters: {
        sellerId: effectiveSellerId ?? null,
        routeId: routeId ?? null,
      },
      hasCartera,
      totals,
      routes: routesOut,
    };

    if (format === 'xlsx') {
      const wb = new ExcelJS.Workbook();
      const routeCols: ExcelColumnDef[] = [
        { header: 'Ruta', key: 'routeName', width: 26 },
        { header: 'Vendedor', key: 'sellerName', width: 22 },
        { header: 'Clientes', key: 'customersCount', width: 12, numFmt: '#,##0' },
        { header: 'Pedidos', key: 'ordersCount', width: 12, numFmt: '#,##0' },
        { header: 'Levantado', key: 'raisedAmount', width: 18, numFmt: '"C$"#,##0.00' },
        { header: 'Entregado neto', key: 'deliveredNetAmount', width: 18, numFmt: '"C$"#,##0.00' },
      ];
      if (hasCartera) {
        routeCols.push({
          header: 'Saldo actual',
          key: 'currentBalance',
          width: 18,
          numFmt: '"C$"#,##0.00',
        });
      }

      this.addStyledSheet(
        wb,
        'Por ruta',
        routeCols,
        routesOut.map((r) => ({
          routeName: r.routeName,
          sellerName: r.sellerName || '',
          customersCount: r.customersCount,
          ordersCount: r.ordersCount,
          raisedAmount: r.raisedAmount,
          deliveredNetAmount: r.deliveredNetAmount,
          ...(hasCartera ? { currentBalance: r.currentBalance ?? 0 } : {}),
        })),
        {
          routeName: 'TOTAL',
          sellerName: '',
          customersCount: totals.customersCount,
          ordersCount: totals.ordersCount,
          raisedAmount: totals.raisedAmount,
          deliveredNetAmount: totals.deliveredNetAmount,
          ...(hasCartera ? { currentBalance: totals.currentBalance ?? 0 } : {}),
        },
      );

      const custCols: ExcelColumnDef[] = [
        { header: 'Ruta', key: 'routeName', width: 24 },
        { header: 'Cliente', key: 'customerName', width: 28 },
        { header: 'Teléfono', key: 'phone', width: 16 },
        { header: 'Pedidos', key: 'ordersCount', width: 12, numFmt: '#,##0' },
        { header: 'Levantado', key: 'raisedAmount', width: 16, numFmt: '"C$"#,##0.00' },
        { header: 'Entregado neto', key: 'deliveredNetAmount', width: 16, numFmt: '"C$"#,##0.00' },
        { header: 'Última visita', key: 'lastVisitDate', width: 14 },
        { header: 'Último pedido', key: 'lastOrderDate', width: 14 },
      ];
      if (hasCartera) {
        custCols.push({
          header: 'Saldo actual',
          key: 'currentBalance',
          width: 16,
          numFmt: '"C$"#,##0.00',
        });
      }

      const customerRows: Record<string, any>[] = [];
      for (const r of routesOut) {
        for (const c of r.customers) {
          customerRows.push({
            routeName: r.routeName,
            customerName: c.customerName,
            phone: c.phone || '',
            ordersCount: c.ordersCount,
            raisedAmount: c.raisedAmount,
            deliveredNetAmount: c.deliveredNetAmount,
            lastVisitDate: c.lastVisitDate || '',
            lastOrderDate: c.lastOrderDate || '',
            ...(hasCartera ? { currentBalance: c.currentBalance ?? 0 } : {}),
          });
        }
      }
      this.addStyledSheet(wb, 'Por cliente', custCols, customerRows);

      return {
        json,
        xlsxBuffer: await this.workbookToBuffer(wb),
        filename: `preventa-clientes-rutas-${range.from}-al-${range.to}.xlsx`,
      };
    }

    return { json };
  }

  // ─── 4. Reporte de productos más vendidos ───

  async getTopProductsReport(
    businessId: string,
    user: JwtPayload,
    filters: ReportFilters,
  ): Promise<{ json: any; xlsxBuffer?: Buffer; filename?: string }> {
    const range = this.parseDateRange(filters.from, filters.to);
    const format = this.parseFormat(filters.format);
    const effectiveSellerId = this.resolveSellerScope(user, filters.sellerId);
    const routeId = filters.routeId?.trim() || undefined;
    const limit = Math.min(500, Math.max(1, Number(filters.limit) || 50));

    const { orders, salesMap } = await this.loadPreordersWithSales(
      businessId,
      range,
      effectiveSellerId,
      routeId,
    );

    const prodMap = new Map<
      string,
      {
        productId: string;
        productName: string;
        barcode: string | null;
        sku: string | null;
        baseUnit: string;
        orderedBaseQty: number;
        deliveredBaseQty: number;
        deliveredAmount: number;
        customerIds: Set<string>;
        presentationUsage: Map<
          string,
          { unitName: string; unitsPerPresentation: number; linesCount: number; baseQty: number }
        >;
      }
    >();

    for (const order of orders) {
      const sale = order.saleId ? salesMap.get(order.saleId) : undefined;
      const fin = this.computeOrderFinancials(order, sale);
      const isDeliveredNet =
        (order.status === 'DELIVERED' || order.status === 'PARTIALLY_DELIVERED') &&
        !fin.isVoided;

      // Calcular devoluciones por producto en esta venta (si hubo devolución parcial)
      const returnedBaseByProd = new Map<string, number>();
      const returnedAmountByProd = new Map<string, number>();
      if (isDeliveredNet && sale && sale.returns?.length > 0) {
        const saleItemById = new Map(sale.items.map((si) => [si.id, si]));
        for (const ret of sale.returns) {
          for (const ri of ret.items || []) {
            const si = saleItemById.get(ri.saleItemId);
            if (!si?.productId) continue;
            const conv = Number(si.conversionFactor || 1);
            const retBase = round3(Number(ri.quantity || 0) * conv);
            returnedBaseByProd.set(
              si.productId,
              round3((returnedBaseByProd.get(si.productId) || 0) + retBase),
            );
            returnedAmountByProd.set(
              si.productId,
              round2((returnedAmountByProd.get(si.productId) || 0) + Number(ri.refundAmount || 0)),
            );
          }
        }
      }

      const appliedReturnForProd = new Set<string>();

      for (const item of order.items) {
        const factor = round3(Number(item.unitsPerPresentation || 1));
        const orderedBase = round3(Number(item.orderedQty || 0) * factor);
        const baseUnit = item.product?.baseUnitName?.trim() || item.product?.unit || 'UND';

        let agg = prodMap.get(item.productId);
        if (!agg) {
          agg = {
            productId: item.productId,
            productName: item.product?.name || item.productNameSnapshot,
            barcode: item.product?.barcode ?? null,
            sku: item.product?.sku ?? null,
            baseUnit,
            orderedBaseQty: 0,
            deliveredBaseQty: 0,
            deliveredAmount: 0,
            customerIds: new Set<string>(),
            presentationUsage: new Map(),
          };
          prodMap.set(item.productId, agg);
        }

        agg.orderedBaseQty = round3(agg.orderedBaseQty + orderedBase);
        agg.customerIds.add(order.customerId);

        if (factor > 1) {
          const pKey = `${item.presentationId || item.unitNameSnapshot}::${factor}`;
          const prev = agg.presentationUsage.get(pKey) || {
            unitName: item.unitNameSnapshot,
            unitsPerPresentation: factor,
            linesCount: 0,
            baseQty: 0,
          };
          prev.linesCount += 1;
          prev.baseQty = round3(prev.baseQty + orderedBase);
          agg.presentationUsage.set(pKey, prev);
        }

        if (isDeliveredNet) {
          const delQty = Number(item.deliveredQty ?? 0);
          let delBase = round3(delQty * factor);
          let delAmt = round2(delQty * Number(item.unitPrice || 0));

          if (!appliedReturnForProd.has(item.productId)) {
            appliedReturnForProd.add(item.productId);
            const retBase = returnedBaseByProd.get(item.productId) || 0;
            const retAmt = returnedAmountByProd.get(item.productId) || 0;
            if (retBase > 0) delBase = Math.max(0, round3(delBase - retBase));
            if (retAmt > 0) delAmt = Math.max(0, round2(delAmt - retAmt));
          }

          agg.deliveredBaseQty = round3(agg.deliveredBaseQty + delBase);
          agg.deliveredAmount = round2(agg.deliveredAmount + delAmt);
        }
      }
    }

    const allProducts = Array.from(prodMap.values())
      .sort(
        (a, b) =>
          b.deliveredAmount - a.deliveredAmount ||
          b.orderedBaseQty - a.orderedBaseQty ||
          a.productName.localeCompare(b.productName, 'es'),
      )
      .slice(0, limit)
      .map((p) => {
        const topPres =
          Array.from(p.presentationUsage.values()).sort(
            (a, b) => b.baseQty - a.baseQty || b.linesCount - a.linesCount,
          )[0] || null;

        return {
          productId: p.productId,
          productName: p.productName,
          barcode: p.barcode,
          sku: p.sku,
          baseUnit: p.baseUnit,
          orderedBaseQty: p.orderedBaseQty,
          orderedEquivalent: formatBaseQtyEquivalent(p.orderedBaseQty, p.baseUnit, topPres),
          deliveredBaseQty: p.deliveredBaseQty,
          deliveredEquivalent: formatBaseQtyEquivalent(p.deliveredBaseQty, p.baseUnit, topPres),
          deliveredAmount: p.deliveredAmount,
          customersCount: p.customerIds.size,
          mostUsedPresentation: topPres
            ? {
                unitName: topPres.unitName,
                unitsPerPresentation: topPres.unitsPerPresentation,
              }
            : null,
        };
      });

    const totals = {
      productsCount: allProducts.length,
      orderedBaseQty: round3(allProducts.reduce((s, p) => s + p.orderedBaseQty, 0)),
      deliveredBaseQty: round3(allProducts.reduce((s, p) => s + p.deliveredBaseQty, 0)),
      deliveredAmount: round2(allProducts.reduce((s, p) => s + p.deliveredAmount, 0)),
    };

    const json = {
      period: { from: range.from, to: range.to },
      filters: {
        sellerId: effectiveSellerId ?? null,
        routeId: routeId ?? null,
        limit,
      },
      totals,
      products: allProducts,
    };

    if (format === 'xlsx') {
      const wb = new ExcelJS.Workbook();
      this.addStyledSheet(
        wb,
        'Productos',
        [
          { header: 'Producto', key: 'productName', width: 30 },
          { header: 'Código', key: 'barcode', width: 16 },
          { header: 'Unidad base', key: 'baseUnit', width: 14 },
          { header: 'Pedido (base)', key: 'orderedBaseQty', width: 15, numFmt: '#,##0.###' },
          { header: 'Equivalente pedido', key: 'orderedEquivalent', width: 26 },
          { header: 'Entregado (base)', key: 'deliveredBaseQty', width: 16, numFmt: '#,##0.###' },
          { header: 'Equivalente entregado', key: 'deliveredEquivalent', width: 26 },
          { header: 'Monto entregado', key: 'deliveredAmount', width: 18, numFmt: '"C$"#,##0.00' },
          { header: 'Clientes', key: 'customersCount', width: 12, numFmt: '#,##0' },
        ],
        allProducts.map((p) => ({
          productName: p.productName,
          barcode: p.barcode || p.sku || '',
          baseUnit: p.baseUnit,
          orderedBaseQty: p.orderedBaseQty,
          orderedEquivalent: p.orderedEquivalent,
          deliveredBaseQty: p.deliveredBaseQty,
          deliveredEquivalent: p.deliveredEquivalent,
          deliveredAmount: p.deliveredAmount,
          customersCount: p.customersCount,
        })),
        {
          productName: 'TOTAL',
          barcode: '',
          baseUnit: '',
          orderedBaseQty: totals.orderedBaseQty,
          orderedEquivalent: '',
          deliveredBaseQty: totals.deliveredBaseQty,
          deliveredEquivalent: '',
          deliveredAmount: totals.deliveredAmount,
          customersCount: '',
        },
      );

      return {
        json,
        xlsxBuffer: await this.workbookToBuffer(wb),
        filename: `preventa-productos-${range.from}-al-${range.to}.xlsx`,
      };
    }

    return { json };
  }

  // ─── 5. Reporte de faltantes y rechazos en entrega ───

  async getShortagesReport(
    businessId: string,
    user: JwtPayload,
    filters: ReportFilters,
  ): Promise<{ json: any; xlsxBuffer?: Buffer; filename?: string }> {
    const range = this.parseDateRange(filters.from, filters.to);
    const format = this.parseFormat(filters.format);
    const effectiveSellerId = this.resolveSellerScope(user, filters.sellerId);
    const routeId = filters.routeId?.trim() || undefined;
    const includeDetail =
      format === 'xlsx' || filters.detail === 'true' || filters.detail === '1';

    const orders = await this.prisma.posPreorder.findMany({
      where: {
        businessId,
        status: { not: 'CANCELLED' },
        createdAt: {
          gte: range.fromStartUtc,
          lte: range.toEndUtc,
        },
        ...(effectiveSellerId ? { sellerId: effectiveSellerId } : {}),
        ...(routeId ? { routeId } : {}),
      },
      include: {
        customer: { select: { id: true, name: true } },
        items: {
          include: {
            product: {
              select: {
                id: true,
                name: true,
                barcode: true,
                sku: true,
                unit: true,
                baseUnitName: true,
              },
            },
          },
        },
      },
      orderBy: [{ createdAt: 'desc' }],
    });

    const prodAgg = new Map<
      string,
      {
        productId: string;
        productName: string;
        barcode: string | null;
        sku: string | null;
        baseUnit: string;
        orderedBaseQty: number;
        preparedBaseQty: number;
        deliveredBaseQty: number;
        warehouseShortageBaseQty: number;
        deliveryRejectionBaseQty: number;
        affectedOrderIds: Set<string>;
        orders: any[];
      }
    >();

    for (const order of orders) {
      const isClosedDelivery =
        order.status === 'DELIVERED' ||
        order.status === 'PARTIALLY_DELIVERED' ||
        order.status === 'NOT_DELIVERED';

      for (const item of order.items) {
        const factor = round3(Number(item.unitsPerPresentation || 1));
        const orderedBase = round3(Number(item.orderedQty || 0) * factor);
        const preparedBase = round3(Number(item.preparedQty || 0) * factor);
        const deliveredBase = isClosedDelivery
          ? order.status === 'NOT_DELIVERED'
            ? 0
            : round3(Number(item.deliveredQty ?? 0) * factor)
          : 0;

        const warehouseShortage = Math.max(0, round3(orderedBase - preparedBase));
        const deliveryRejection = isClosedDelivery
          ? Math.max(0, round3(preparedBase - deliveredBase))
          : 0;

        if (warehouseShortage <= 0 && deliveryRejection <= 0) {
          continue;
        }

        const baseUnit = item.product?.baseUnitName?.trim() || item.product?.unit || 'UND';
        let entry = prodAgg.get(item.productId);
        if (!entry) {
          entry = {
            productId: item.productId,
            productName: item.product?.name || item.productNameSnapshot,
            barcode: item.product?.barcode ?? null,
            sku: item.product?.sku ?? null,
            baseUnit,
            orderedBaseQty: 0,
            preparedBaseQty: 0,
            deliveredBaseQty: 0,
            warehouseShortageBaseQty: 0,
            deliveryRejectionBaseQty: 0,
            affectedOrderIds: new Set<string>(),
            orders: [],
          };
          prodAgg.set(item.productId, entry);
        }

        entry.orderedBaseQty = round3(entry.orderedBaseQty + orderedBase);
        entry.preparedBaseQty = round3(entry.preparedBaseQty + preparedBase);
        entry.deliveredBaseQty = round3(entry.deliveredBaseQty + deliveredBase);
        entry.warehouseShortageBaseQty = round3(
          entry.warehouseShortageBaseQty + warehouseShortage,
        );
        entry.deliveryRejectionBaseQty = round3(
          entry.deliveryRejectionBaseQty + deliveryRejection,
        );
        entry.affectedOrderIds.add(order.id);

        if (includeDetail) {
          const reasonParts: string[] = [];
          if (warehouseShortage > 0) {
            reasonParts.push(`Bodega: ${item.shortageReason || 'Sin stock'}`);
          }
          if (deliveryRejection > 0) {
            reasonParts.push(
              order.status === 'NOT_DELIVERED'
                ? `No entregado: ${order.notDeliveredReason || 'Sin detalle'}`
                : 'Entrega parcial',
            );
          }
          entry.orders.push({
            orderId: order.id,
            orderNumber: order.orderNumber,
            date: toManaguaYmd(order.createdAt),
            customerId: order.customerId,
            customerName: order.customer?.name || 'Cliente',
            sellerId: order.sellerId,
            sellerName: order.sellerNameSnapshot,
            status: order.status,
            statusLabel: STATUS_LABELS[order.status] || order.status,
            orderedBaseQty: orderedBase,
            preparedBaseQty: preparedBase,
            deliveredBaseQty: deliveredBase,
            warehouseShortageBaseQty: warehouseShortage,
            deliveryRejectionBaseQty: deliveryRejection,
            reason: reasonParts.join(' · '),
          });
        }
      }
    }

    const products = Array.from(prodAgg.values())
      .sort(
        (a, b) =>
          b.warehouseShortageBaseQty +
            b.deliveryRejectionBaseQty -
            (a.warehouseShortageBaseQty + a.deliveryRejectionBaseQty) ||
          a.productName.localeCompare(b.productName, 'es'),
      )
      .map((p) => ({
        productId: p.productId,
        productName: p.productName,
        barcode: p.barcode,
        sku: p.sku,
        baseUnit: p.baseUnit,
        orderedBaseQty: p.orderedBaseQty,
        preparedBaseQty: p.preparedBaseQty,
        deliveredBaseQty: p.deliveredBaseQty,
        warehouseShortageBaseQty: p.warehouseShortageBaseQty,
        deliveryRejectionBaseQty: p.deliveryRejectionBaseQty,
        totalLostBaseQty: round3(p.warehouseShortageBaseQty + p.deliveryRejectionBaseQty),
        affectedOrdersCount: p.affectedOrderIds.size,
        ...(includeDetail ? { orders: p.orders } : {}),
      }));

    const allAffectedOrders = new Set<string>();
    for (const p of prodAgg.values()) {
      for (const oid of p.affectedOrderIds) allAffectedOrders.add(oid);
    }

    const totals = {
      productsCount: products.length,
      affectedOrdersCount: allAffectedOrders.size,
      orderedBaseQty: round3(products.reduce((s, p) => s + p.orderedBaseQty, 0)),
      preparedBaseQty: round3(products.reduce((s, p) => s + p.preparedBaseQty, 0)),
      deliveredBaseQty: round3(products.reduce((s, p) => s + p.deliveredBaseQty, 0)),
      warehouseShortageBaseQty: round3(
        products.reduce((s, p) => s + p.warehouseShortageBaseQty, 0),
      ),
      deliveryRejectionBaseQty: round3(
        products.reduce((s, p) => s + p.deliveryRejectionBaseQty, 0),
      ),
    };

    const json = {
      period: { from: range.from, to: range.to },
      filters: {
        sellerId: effectiveSellerId ?? null,
        routeId: routeId ?? null,
        detail: filters.detail === 'true' || filters.detail === '1',
      },
      totals,
      products:
        filters.detail === 'true' || filters.detail === '1'
          ? products
          : products.map(({ orders: _o, ...rest }) => rest),
    };

    if (format === 'xlsx') {
      const wb = new ExcelJS.Workbook();
      this.addStyledSheet(
        wb,
        'Resumen',
        [
          { header: 'Producto', key: 'productName', width: 30 },
          { header: 'Unidad base', key: 'baseUnit', width: 14 },
          { header: 'Pedido', key: 'orderedBaseQty', width: 14, numFmt: '#,##0.###' },
          { header: 'Preparado', key: 'preparedBaseQty', width: 14, numFmt: '#,##0.###' },
          { header: 'Entregado', key: 'deliveredBaseQty', width: 14, numFmt: '#,##0.###' },
          { header: 'Faltante bodega', key: 'warehouseShortageBaseQty', width: 16, numFmt: '#,##0.###' },
          { header: 'Rechazo entrega', key: 'deliveryRejectionBaseQty', width: 16, numFmt: '#,##0.###' },
          { header: 'Pedidos afectados', key: 'affectedOrdersCount', width: 18, numFmt: '#,##0' },
        ],
        products.map((p) => ({
          productName: p.productName,
          baseUnit: p.baseUnit,
          orderedBaseQty: p.orderedBaseQty,
          preparedBaseQty: p.preparedBaseQty,
          deliveredBaseQty: p.deliveredBaseQty,
          warehouseShortageBaseQty: p.warehouseShortageBaseQty,
          deliveryRejectionBaseQty: p.deliveryRejectionBaseQty,
          affectedOrdersCount: p.affectedOrdersCount,
        })),
        {
          productName: 'TOTAL',
          baseUnit: '',
          orderedBaseQty: totals.orderedBaseQty,
          preparedBaseQty: totals.preparedBaseQty,
          deliveredBaseQty: totals.deliveredBaseQty,
          warehouseShortageBaseQty: totals.warehouseShortageBaseQty,
          deliveryRejectionBaseQty: totals.deliveryRejectionBaseQty,
          affectedOrdersCount: totals.affectedOrdersCount,
        },
      );

      const detailRows: Record<string, any>[] = [];
      for (const p of products) {
        for (const o of p.orders || []) {
          detailRows.push({
            productName: p.productName,
            orderNumber: o.orderNumber,
            date: o.date,
            customerName: o.customerName,
            sellerName: o.sellerName,
            orderedBaseQty: o.orderedBaseQty,
            preparedBaseQty: o.preparedBaseQty,
            deliveredBaseQty: o.deliveredBaseQty,
            warehouseShortageBaseQty: o.warehouseShortageBaseQty,
            deliveryRejectionBaseQty: o.deliveryRejectionBaseQty,
            reason: o.reason,
          });
        }
      }

      this.addStyledSheet(
        wb,
        'Detalle',
        [
          { header: 'Producto', key: 'productName', width: 26 },
          { header: 'Número PV', key: 'orderNumber', width: 14 },
          { header: 'Fecha', key: 'date', width: 14 },
          { header: 'Cliente', key: 'customerName', width: 26 },
          { header: 'Vendedor', key: 'sellerName', width: 22 },
          { header: 'Pedido', key: 'orderedBaseQty', width: 12, numFmt: '#,##0.###' },
          { header: 'Preparado', key: 'preparedBaseQty', width: 12, numFmt: '#,##0.###' },
          { header: 'Entregado', key: 'deliveredBaseQty', width: 12, numFmt: '#,##0.###' },
          { header: 'Faltante bodega', key: 'warehouseShortageBaseQty', width: 15, numFmt: '#,##0.###' },
          { header: 'Rechazo entrega', key: 'deliveryRejectionBaseQty', width: 15, numFmt: '#,##0.###' },
          { header: 'Motivo', key: 'reason', width: 32 },
        ],
        detailRows,
      );

      return {
        json,
        xlsxBuffer: await this.workbookToBuffer(wb),
        filename: `preventa-faltantes-${range.from}-al-${range.to}.xlsx`,
      };
    }

    return { json };
  }

  // ─── 6. Mi resumen (solo PREVENTISTA) ───

  async getMySummaryReport(
    businessId: string,
    user: JwtPayload,
    filters: ReportFilters,
  ): Promise<{ json: any; xlsxBuffer?: Buffer; filename?: string }> {
    const range = this.parseDateRange(filters.from, filters.to);
    const format = this.parseFormat(filters.format);

    const [sellerRes, visitsRes] = await Promise.all([
      this.getBySellerReport(businessId, user, {
        from: range.from,
        to: range.to,
        routeId: filters.routeId,
        format: 'json',
      }),
      this.getVisitsReport(businessId, user, {
        from: range.from,
        to: range.to,
        routeId: filters.routeId,
        format: 'json',
      }),
    ]);

    const sellerRow = sellerRes.json.sellers[0] || {
      sellerId: user.sub,
      sellerName: user.name || 'Vendedor',
      ordersRaised: 0,
      raisedAmount: 0,
      ordersDelivered: 0,
      ordersDeliveredComplete: 0,
      ordersDeliveredPartial: 0,
      deliveredGrossAmount: 0,
      voidedOrReturnedAmount: 0,
      deliveredNetAmount: 0,
      ordersNotDelivered: 0,
      ordersCancelled: 0,
      ordersPending: 0,
      effectiveness: 0,
      effectivenessPct: 0,
      customersServed: 0,
    };

    const sellerVisits = visitsRes.json.sellers[0];
    const notVisitedList: Array<{
      date: string;
      customerId: string;
      customerName: string;
      routeId: string;
      routeName: string;
    }> = [];
    if (sellerVisits) {
      for (const d of sellerVisits.days) {
        for (const nv of d.notVisitedCustomers) {
          notVisitedList.push({ date: d.date, ...nv });
        }
      }
    }

    const json = {
      period: { from: range.from, to: range.to },
      sellerId: sellerRow.sellerId,
      sellerName: sellerRow.sellerName,
      ordersRaised: sellerRow.ordersRaised,
      raisedAmount: sellerRow.raisedAmount,
      ordersDelivered: sellerRow.ordersDelivered,
      ordersDeliveredComplete: sellerRow.ordersDeliveredComplete,
      ordersDeliveredPartial: sellerRow.ordersDeliveredPartial,
      deliveredNetAmount: sellerRow.deliveredNetAmount,
      voidedOrReturnedAmount: sellerRow.voidedOrReturnedAmount,
      ordersNotDelivered: sellerRow.ordersNotDelivered,
      ordersCancelled: sellerRow.ordersCancelled,
      ordersPending: sellerRow.ordersPending,
      effectiveness: sellerRow.effectiveness,
      effectivenessPct: sellerRow.effectivenessPct,
      customersServed: sellerRow.customersServed,
      visits: {
        scheduled: visitsRes.json.totals.scheduled,
        visitedWithOrder: visitsRes.json.totals.visitedWithOrder,
        visitedNoOrder: visitsRes.json.totals.visitedNoOrder,
        noOrderByReason: visitsRes.json.totals.noOrderByReason,
        notVisited: visitsRes.json.totals.notVisited,
        compliancePct: visitsRes.json.totals.compliancePct,
        notVisitedCustomers: notVisitedList,
      },
    };

    if (format === 'xlsx') {
      const wb = new ExcelJS.Workbook();
      this.addStyledSheet(
        wb,
        'Mi resumen',
        [
          { header: 'Indicador', key: 'label', width: 32 },
          { header: 'Valor', key: 'value', width: 22 },
        ],
        [
          { label: 'Vendedor', value: json.sellerName },
          { label: 'Período', value: `${range.from} al ${range.to}` },
          { label: 'Pedidos levantados', value: json.ordersRaised },
          { label: 'Monto levantado (C$)', value: json.raisedAmount },
          { label: 'Pedidos entregados', value: json.ordersDelivered },
          { label: 'Monto entregado neto (C$)', value: json.deliveredNetAmount },
          { label: 'Efectividad (%)', value: `${json.effectivenessPct}%` },
          { label: 'Clientes atendidos', value: json.customersServed },
          { label: 'Visitas programadas', value: json.visits.scheduled },
          { label: 'Visitas con pedido', value: json.visits.visitedWithOrder },
          { label: 'Visitas sin pedido', value: json.visits.visitedNoOrder },
          { label: 'Clientes no visitados', value: json.visits.notVisited },
        ],
      );

      return {
        json,
        xlsxBuffer: await this.workbookToBuffer(wb),
        filename: `preventa-mi-resumen-${range.from}-al-${range.to}.xlsx`,
      };
    }

    return { json };
  }
}
