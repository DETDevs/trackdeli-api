import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import * as ExcelJS from 'exceljs';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import {
  addDaysToDateStr,
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
  parseLocalDateToUtc,
} from '../../../common/utils/date.util';
import {
  formatReplacementSummaryText,
  formatWarrantyDurationLabel,
} from '../../../common/utils/warranty.util';
import { WarrantiesService } from './warranties.service';
import {
  WarrantyCasesDateBasis,
  WarrantyCasesReportQueryDto,
  WarrantyExportView,
  WarrantyReportViewExportQueryDto,
} from './dto/warranty-reports.dto';

export const MAX_WARRANTY_REPORT_RANGE_DAYS = 400;
export const MAX_WARRANTY_EXPORT_ROWS = 5000;

function round2(n: number): number {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function round1(n: number): number {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function formatManaguaDateTime(date: Date | string | null | undefined): string | null {
  if (!date) return null;
  const d = typeof date === 'string' ? new Date(date) : date;
  if (isNaN(d.getTime())) return null;
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: DEFAULT_BUSINESS_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const map: Record<string, string> = {};
  for (const p of parts) map[p.type] = p.value;
  const hour = map.hour === '24' ? '00' : map.hour;
  return `${map.year}-${map.month}-${map.day} ${hour}:${map.minute}`;
}

function formatManaguaDateOnly(date: Date | string | null | undefined): string | null {
  if (!date) return null;
  const s = formatDateInTimezone(date, DEFAULT_BUSINESS_TIMEZONE);
  return s || null;
}

function neutralizeSpreadsheetCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const str = String(value);
  if (!str) return '';
  const trimmedStart = str.replace(/^[\s]+/, '');
  if (/^[=+\-@\t\r]/.test(str) || /^[=+\-@]/.test(trimmedStart)) {
    return `'${str}`;
  }
  return str;
}

function formatCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const raw = typeof value === 'number' ? String(value) : neutralizeSpreadsheetCell(value);
  if (/[",\r\n]/.test(raw)) {
    return `"${raw.replace(/"/g, '""')}"`;
  }
  return raw;
}

function slugifyFilename(name: string): string {
  return (
    name
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 48) || 'negocio'
  );
}

function decisionToLabel(decision: string): string {
  if (decision === 'APPROVED') return 'Aprobado con reemplazo';
  if (decision === 'REJECTED') return 'Rechazado';
  return 'Pendiente';
}

function policyToLabel(policy: string | null | undefined): string | null {
  if (policy === 'CONTINUE_ORIGINAL') return 'Continúa la original';
  if (policy === 'RESTART') return 'Reinicia el plazo';
  if (policy === 'NONE') return 'Sin garantía';
  return null;
}

function supplierStatusToLabel(status: string | null | undefined): string | null {
  if (status === 'PENDING_SUPPLIER') return 'Pendiente de envío';
  if (status === 'SENT_TO_SUPPLIER') return 'Enviada al proveedor';
  if (status === 'RESOLVED_REPLACED') return 'Repuesta por proveedor';
  if (status === 'RESOLVED_CREDIT') return 'Nota de crédito';
  if (status === 'RESOLVED_REJECTED') return 'Rechazada por proveedor';
  return null;
}

function printDocTypeToLabel(docType: string): string {
  switch (docType) {
    case 'WARRANTY_CERTIFICATE':
      return 'certificado de garantía';
    case 'WARRANTY_CLAIM_ACT':
      return 'acta de reclamo';
    case 'WARRANTY_SHIPPING_LIST':
      return 'lista de envío al proveedor';
    case 'SALE':
      return 'recibo de venta';
    default:
      return 'documento';
  }
}

function normalizeCustomerKey(w: {
  customerId?: string | null;
  customerIdNumber?: string | null;
  customerPhone?: string | null;
  customerName?: string | null;
}): string {
  if (w.customerId) return `id:${w.customerId}`;
  const idNum = (w.customerIdNumber || '').replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  if (idNum) return `ced:${idNum}`;
  let phone = (w.customerPhone || '').replace(/\D/g, '');
  if (phone.length === 11 && phone.startsWith('505')) phone = phone.slice(3);
  if (phone) return `tel:${phone}`;
  const name = (w.customerName || 'Consumidor Final').trim().toLowerCase();
  return `name:${name || 'consumidor final'}`;
}

function inferAppliedPolicy(claim: {
  decision: string;
  replacementPolicyApplied?: string | null;
  warranty?: { endsAt?: Date | null } | null;
  replacementWarranty?: { endsAt?: Date | null } | null;
}): string | null {
  if (claim.decision !== 'APPROVED') return null;
  if (claim.replacementPolicyApplied) return claim.replacementPolicyApplied;
  if (!claim.replacementWarranty) return 'NONE';
  if (claim.warranty?.endsAt && claim.replacementWarranty.endsAt) {
    const diff = Math.abs(
      new Date(claim.warranty.endsAt).getTime() -
        new Date(claim.replacementWarranty.endsAt).getTime(),
    );
    return diff < 60_000 ? 'CONTINUE_ORIGINAL' : 'RESTART';
  }
  return 'CONTINUE_ORIGINAL';
}

export interface ParsedDateRange {
  fromStr: string | null;
  toStr: string | null;
  fromDate?: Date;
  toDate?: Date;
  dateFilter?: { gte?: Date; lte?: Date };
}

@Injectable()
export class WarrantyReportsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly warrantiesService: WarrantiesService,
  ) {}

  /**
   * Valida y parsea from/to en America/Managua con tope máximo de 400 días.
   * Usado solo en endpoints nuevos (378a), sin tocar GET /pos/warranties/reports.
   */
  parseStrictDateRange(from?: string, to?: string): ParsedDateRange {
    const cleanFrom = from?.trim() || null;
    const cleanTo = to?.trim() || null;

    let fromDate: Date | undefined;
    let toDate: Date | undefined;

    if (cleanFrom) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanFrom)) {
        throw new BadRequestException('El parámetro "from" debe tener formato YYYY-MM-DD.');
      }
      fromDate = parseLocalDateToUtc(cleanFrom, '00:00:00.000');
      if (isNaN(fromDate.getTime())) {
        throw new BadRequestException('La fecha inicial (from) no es válida.');
      }
    }

    if (cleanTo) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(cleanTo)) {
        throw new BadRequestException('El parámetro "to" debe tener formato YYYY-MM-DD.');
      }
      toDate = parseLocalDateToUtc(cleanTo, '23:59:59.999');
      if (isNaN(toDate.getTime())) {
        throw new BadRequestException('La fecha final (to) no es válida.');
      }
    }

    if (fromDate && toDate && fromDate > toDate) {
      throw new BadRequestException(
        'La fecha inicial (from) no puede ser posterior a la fecha final (to).',
      );
    }

    if (cleanFrom || cleanTo) {
      const todayStr = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
      const refStartStr = cleanFrom || cleanTo!;
      const refEndStr = cleanTo || todayStr;
      const startDay = parseLocalDateToUtc(refStartStr, '00:00:00.000');
      const endDay = parseLocalDateToUtc(refEndStr, '00:00:00.000');
      const diffDays = Math.round((endDay.getTime() - startDay.getTime()) / 86_400_000);
      if (diffDays > MAX_WARRANTY_REPORT_RANGE_DAYS) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'WARRANTY_REPORT_RANGE_TOO_LARGE',
          message: `El rango de fechas no puede superar los ${MAX_WARRANTY_REPORT_RANGE_DAYS} días.`,
        });
      }
    }

    const dateFilter =
      fromDate || toDate
        ? {
            ...(fromDate ? { gte: fromDate } : {}),
            ...(toDate ? { lte: toDate } : {}),
          }
        : undefined;

    return {
      fromStr: cleanFrom,
      toStr: cleanTo,
      fromDate,
      toDate,
      dateFilter,
    };
  }

  /**
   * Respaldo para envíos viejos sin sentById/sentByName: busca en pos_audit_logs
   * (action = 'WARRANTY_DAMAGED_UNITS_SENT') y cruza userId con users.
   * Si no existe registro, queda vacío (nunca inventa).
   */
  async resolveSentByFallback(
    businessId: string,
    unitIds: string[],
  ): Promise<Map<string, { sentById: string; sentByName: string }>> {
    const result = new Map<string, { sentById: string; sentByName: string }>();
    const uniqueIds = Array.from(new Set(unitIds.filter(Boolean)));
    if (uniqueIds.length === 0) return result;

    const logs = await this.prisma.posAuditLog.findMany({
      where: {
        businessId,
        action: 'WARRANTY_DAMAGED_UNITS_SENT',
      },
      select: {
        userId: true,
        entityId: true,
        after: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    const wanted = new Set(uniqueIds);
    const unitToUserId = new Map<string, string>();

    for (const log of logs) {
      if (wanted.size === 0) break;
      const afterObj =
        log.after && typeof log.after === 'object' && !Array.isArray(log.after)
          ? (log.after as Record<string, any>)
          : null;
      const afterIds: string[] = Array.isArray(afterObj?.ids)
        ? afterObj!.ids.filter((x: any) => typeof x === 'string')
        : [];

      const candidates = new Set<string>(afterIds);
      if (log.entityId) candidates.add(log.entityId);

      for (const cid of candidates) {
        if (wanted.has(cid)) {
          unitToUserId.set(cid, log.userId);
          wanted.delete(cid);
        }
      }
    }

    const userIds = Array.from(new Set(Array.from(unitToUserId.values()).filter(Boolean)));
    if (userIds.length === 0) return result;

    const users = await this.prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, name: true, email: true },
    });
    const userMap = new Map(users.map((u) => [u.id, (u.name || u.email || '').trim()]));

    for (const [unitId, userId] of unitToUserId.entries()) {
      const name = userMap.get(userId);
      if (name) {
        result.set(unitId, { sentById: userId, sentByName: name });
      }
    }

    return result;
  }

  /**
   * Construye las 4 vistas adicionales del reporte de garantías.
   * Reutilizado tanto en GET /pos/warranties/reports (aditivo) como en GET /pos/warranties/reports/export.
   */
  async buildAdditionalReportViews(
    businessId: string,
    opts: {
      fromDate?: Date;
      toDate?: Date;
      dateFilter?: { gte?: Date; lte?: Date };
      topCustomersLimit?: number;
    },
  ) {
    const now = new Date();
    const todayManagua = formatDateInTimezone(now, DEFAULT_BUSINESS_TIMEZONE);
    const in30DaysStr = addDaysToDateStr(todayManagua, 30);
    const in30DaysEnd = parseLocalDateToUtc(in30DaysStr, '23:59:59.999');

    const { fromDate, toDate, dateFilter, topCustomersLimit } = opts;

    const [expiringWarranties, rejectedUnits, resolvedUnitsInRange, openSupplierUnits, claimsInPeriod] =
      await Promise.all([
        // 1. Garantías vigentes por vencer en los próximos 30 días
        this.prisma.posWarranty.findMany({
          where: {
            businessId,
            status: 'ACTIVE',
            endsAt: {
              gte: now,
              lte: in30DaysEnd,
            },
          },
          select: {
            id: true,
            warrantyNumber: true,
            customerId: true,
            customerName: true,
            customerIdNumber: true,
            customerPhone: true,
            productId: true,
            productNameSnapshot: true,
            productCodeSnapshot: true,
            serialNumber: true,
            startsAt: true,
            endsAt: true,
          },
          orderBy: { endsAt: 'asc' },
        }),

        // 2. Rechazos del proveedor en el rango (por fecha de resolución, alineado con financial.realLossAmount)
        this.prisma.posWarrantyDamagedUnit.findMany({
          where: {
            businessId,
            status: 'RESOLVED_REJECTED',
            ...(dateFilter ? { resolvedAt: dateFilter } : {}),
          },
          include: {
            claim: { select: { id: true, claimNumber: true } },
            warranty: { select: { id: true, warrantyNumber: true } },
            supplier: { select: { id: true, name: true } },
          },
          orderBy: [{ resolvedAt: 'desc' }, { createdAt: 'desc' }],
        }),

        // 3a. Unidades resueltas en el rango (para tiempo de respuesta por proveedor)
        this.prisma.posWarrantyDamagedUnit.findMany({
          where: {
            businessId,
            status: { in: ['RESOLVED_REPLACED', 'RESOLVED_CREDIT', 'RESOLVED_REJECTED'] },
            ...(dateFilter ? { resolvedAt: dateFilter } : {}),
          },
          include: {
            supplier: { select: { id: true, name: true } },
          },
        }),

        // 3b. Unidades abiertas actualmente con proveedor (pendientes de envío + enviadas)
        this.prisma.posWarrantyDamagedUnit.findMany({
          where: {
            businessId,
            status: { in: ['PENDING_SUPPLIER', 'SENT_TO_SUPPLIER'] },
          },
          include: {
            supplier: { select: { id: true, name: true } },
          },
        }),

        // 4. Reclamos en el rango (por fecha del reclamo, alineado con claims/byProduct/byBrand)
        this.prisma.posWarrantyClaim.findMany({
          where: {
            businessId,
            ...(dateFilter ? { createdAt: dateFilter } : {}),
          },
          select: {
            id: true,
            decision: true,
            createdAt: true,
            warranty: {
              select: {
                customerId: true,
                customerName: true,
                customerIdNumber: true,
                customerPhone: true,
              },
            },
          },
        }),
      ]);

    // 1. expiringSoon
    const todayStart = parseLocalDateToUtc(todayManagua, '00:00:00.000');
    const expiringSoon = expiringWarranties.map((w) => {
      const endsStr = formatDateInTimezone(w.endsAt, DEFAULT_BUSINESS_TIMEZONE);
      const endsDayStart = parseLocalDateToUtc(endsStr, '00:00:00.000');
      const daysRemaining = Math.max(
        0,
        Math.round((endsDayStart.getTime() - todayStart.getTime()) / 86_400_000),
      );
      return {
        warrantyId: w.id,
        warrantyNumber: w.warrantyNumber,
        customerId: w.customerId ?? null,
        customerName: w.customerName,
        customerIdNumber: w.customerIdNumber ?? null,
        customerPhone: w.customerPhone ?? null,
        productId: w.productId ?? null,
        productName: w.productNameSnapshot,
        productCode: w.productCodeSnapshot ?? null,
        serialNumber: w.serialNumber ?? null,
        startsAt: w.startsAt,
        endsAt: w.endsAt,
        endsAtManagua: endsStr,
        daysRemaining,
      };
    });

    // 2. supplierRejections
    const supplierRejections = rejectedUnits.map((u) => ({
      damagedUnitId: u.id,
      claimId: u.claimId,
      claimNumber: u.claim?.claimNumber ?? null,
      warrantyId: u.warrantyId,
      warrantyNumber: u.warranty?.warrantyNumber ?? null,
      productId: u.productId ?? null,
      productName: u.productNameSnapshot,
      brand: u.brandSnapshot ?? null,
      serialNumber: u.serialNumber ?? null,
      supplierId: u.supplierId ?? null,
      supplierName: u.supplierNameSnapshot || u.supplier?.name || 'Sin proveedor',
      sentToSupplierAt: u.sentToSupplierAt ?? null,
      sentToSupplierAtManagua: formatManaguaDateTime(u.sentToSupplierAt),
      resolvedAt: u.resolvedAt ?? null,
      resolvedAtManagua: formatManaguaDateTime(u.resolvedAt),
      reasonLabel: 'Motivo',
      reason: u.resolvedNotes ?? null,
      unitCost: round2(u.unitCost ?? 0),
      lossAmount: round2(u.lossAmount ?? 0),
      resolvedByName: u.resolvedByName ?? null,
    }));

    // 3. supplierResponseTime
    const supRespMap = new Map<
      string,
      {
        supplierId: string | null;
        supplierName: string;
        resolvedCount: number;
        measuredResponseCount: number;
        totalResponseDays: number;
        pendingToSendCount: number;
        sentAwaitingCount: number;
        pendingCount: number;
        rejectedCount: number;
        lossAmount: number;
      }
    >();

    const ensureSup = (supplierId: string | null, supplierName: string) => {
      const key = supplierId || `name:${supplierName}`;
      if (!supRespMap.has(key)) {
        supRespMap.set(key, {
          supplierId,
          supplierName,
          resolvedCount: 0,
          measuredResponseCount: 0,
          totalResponseDays: 0,
          pendingToSendCount: 0,
          sentAwaitingCount: 0,
          pendingCount: 0,
          rejectedCount: 0,
          lossAmount: 0,
        });
      }
      return supRespMap.get(key)!;
    };

    for (const u of resolvedUnitsInRange) {
      const supId = u.supplierId ?? null;
      const supName = u.supplierNameSnapshot || u.supplier?.name || 'Sin proveedor';
      const row = ensureSup(supId, supName);
      row.resolvedCount++;
      if (u.sentToSupplierAt && u.resolvedAt) {
        const days = Math.max(
          0,
          (new Date(u.resolvedAt).getTime() - new Date(u.sentToSupplierAt).getTime()) /
            86_400_000,
        );
        row.measuredResponseCount++;
        row.totalResponseDays += days;
      }
      if (u.status === 'RESOLVED_REJECTED') {
        row.rejectedCount++;
        row.lossAmount = round2(row.lossAmount + Number(u.lossAmount || 0));
      }
    }

    for (const u of openSupplierUnits) {
      const supId = u.supplierId ?? null;
      const supName = u.supplierNameSnapshot || u.supplier?.name || 'Sin proveedor';
      const row = ensureSup(supId, supName);
      if (u.status === 'PENDING_SUPPLIER') row.pendingToSendCount++;
      else if (u.status === 'SENT_TO_SUPPLIER') row.sentAwaitingCount++;
      row.pendingCount = row.pendingToSendCount + row.sentAwaitingCount;
    }

    const supplierResponseTime = Array.from(supRespMap.values())
      .map((r) => ({
        supplierId: r.supplierId,
        supplierName: r.supplierName,
        resolvedCount: r.resolvedCount,
        measuredResponseCount: r.measuredResponseCount,
        avgResponseDays:
          r.measuredResponseCount > 0
            ? round1(r.totalResponseDays / r.measuredResponseCount)
            : null,
        pendingToSendCount: r.pendingToSendCount,
        sentAwaitingCount: r.sentAwaitingCount,
        pendingCount: r.pendingCount,
        rejectedCount: r.rejectedCount,
        lossAmount: r.lossAmount,
      }))
      .sort((a, b) => {
        if (b.pendingCount !== a.pendingCount) return b.pendingCount - a.pendingCount;
        return (b.avgResponseDays ?? -1) - (a.avgResponseDays ?? -1);
      });

    // 4. topClaimCustomers
    const custMap = new Map<
      string,
      {
        customerId: string | null;
        customerName: string;
        customerIdNumber: string | null;
        customerPhone: string | null;
        claimsCount: number;
        approvedCount: number;
        rejectedCount: number;
        pendingCount: number;
        lastClaimAt: Date;
      }
    >();

    for (const c of claimsInPeriod) {
      const w = c.warranty;
      if (!w) continue;
      const key = normalizeCustomerKey(w);
      let row = custMap.get(key);
      if (!row) {
        row = {
          customerId: w.customerId ?? null,
          customerName: w.customerName || 'Consumidor Final',
          customerIdNumber: w.customerIdNumber ?? null,
          customerPhone: w.customerPhone ?? null,
          claimsCount: 0,
          approvedCount: 0,
          rejectedCount: 0,
          pendingCount: 0,
          lastClaimAt: c.createdAt,
        };
        custMap.set(key, row);
      }
      if (!row.customerId && w.customerId) row.customerId = w.customerId;
      if (!row.customerIdNumber && w.customerIdNumber) row.customerIdNumber = w.customerIdNumber;
      if (!row.customerPhone && w.customerPhone) row.customerPhone = w.customerPhone;
      row.claimsCount++;
      if (c.decision === 'APPROVED') row.approvedCount++;
      else if (c.decision === 'REJECTED') row.rejectedCount++;
      else row.pendingCount++;
      if (c.createdAt > row.lastClaimAt) row.lastClaimAt = c.createdAt;
    }

    let topClaimCustomers = Array.from(custMap.values())
      .sort((a, b) => {
        if (b.claimsCount !== a.claimsCount) return b.claimsCount - a.claimsCount;
        return b.lastClaimAt.getTime() - a.lastClaimAt.getTime();
      })
      .map((r) => ({
        customerId: r.customerId,
        customerName: r.customerName,
        customerIdNumber: r.customerIdNumber,
        customerPhone: r.customerPhone,
        claimsCount: r.claimsCount,
        approvedCount: r.approvedCount,
        rejectedCount: r.rejectedCount,
        pendingCount: r.pendingCount,
        lastClaimAt: r.lastClaimAt,
        lastClaimAtManagua: formatManaguaDateTime(r.lastClaimAt),
      }));

    if (topCustomersLimit && topClaimCustomers.length > topCustomersLimit) {
      topClaimCustomers = topClaimCustomers.slice(0, topCustomersLimit);
    }

    // Evita warning unused si no se usaron fromDate/toDate directamente
    void fromDate;
    void toDate;

    return {
      expiringSoon,
      supplierRejections,
      supplierResponseTime,
      topClaimCustomers,
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 1. LISTADO DETALLADO DE CASOS (JSON / CSV / XLSX)
  // ═══════════════════════════════════════════════════════════════════════════

  private buildCasesWhere(
    businessId: string,
    query: WarrantyCasesReportQueryDto,
    dateBasis: WarrantyCasesDateBasis,
    dateFilter?: { gte?: Date; lte?: Date },
  ): Prisma.PosWarrantyClaimWhereInput {
    const andClauses: Prisma.PosWarrantyClaimWhereInput[] = [{ businessId }];

    if (dateBasis === 'open') {
      andClauses.push({
        damagedUnit: {
          is: {
            status: { in: ['PENDING_SUPPLIER', 'SENT_TO_SUPPLIER'] },
          },
        },
      });
    } else if (dateBasis === 'resolution') {
      if (dateFilter) {
        andClauses.push({
          damagedUnit: {
            is: {
              resolvedAt: dateFilter,
            },
          },
        });
      } else {
        andClauses.push({
          damagedUnit: {
            is: {
              resolvedAt: { not: null },
            },
          },
        });
      }
    } else if (dateFilter) {
      andClauses.push({ createdAt: dateFilter });
    }

    if (query.status) {
      andClauses.push({ decision: query.status });
    }

    if (query.supplierStatus || query.supplierId) {
      andClauses.push({
        damagedUnit: {
          is: {
            ...(query.supplierStatus ? { status: query.supplierStatus } : {}),
            ...(query.supplierId ? { supplierId: query.supplierId } : {}),
          },
        },
      });
    }

    if (query.productId) {
      andClauses.push({
        warranty: {
          is: {
            productId: query.productId,
          },
        },
      });
    }

    const customerTerm = query.customer?.trim();
    if (customerTerm) {
      andClauses.push({
        warranty: {
          is: {
            OR: [
              { customerName: { contains: customerTerm, mode: 'insensitive' } },
              { customerIdNumber: { contains: customerTerm, mode: 'insensitive' } },
              { customerPhone: { contains: customerTerm, mode: 'insensitive' } },
            ],
          },
        },
      });
    }

    const qTerm = query.q?.trim();
    if (qTerm) {
      andClauses.push({
        OR: [
          { claimNumber: { contains: qTerm, mode: 'insensitive' } },
          { replacementSerialNumber: { contains: qTerm, mode: 'insensitive' } },
          {
            warranty: {
              is: {
                OR: [
                  { warrantyNumber: { contains: qTerm, mode: 'insensitive' } },
                  { serialNumber: { contains: qTerm, mode: 'insensitive' } },
                  {
                    sale: {
                      is: {
                        invoiceNumber: { contains: qTerm, mode: 'insensitive' },
                      },
                    },
                  },
                ],
              },
            },
          },
          {
            damagedUnit: {
              is: {
                OR: [
                  { serialNumber: { contains: qTerm, mode: 'insensitive' } },
                  { sentReference: { contains: qTerm, mode: 'insensitive' } },
                ],
              },
            },
          },
        ],
      });
    }

    return { AND: andClauses };
  }

  private mapCaseRow(
    c: any,
    now: Date,
    sentByFallback: Map<string, { sentById: string; sentByName: string }>,
  ) {
    const w = c.warranty;
    const sale = w?.sale;
    const du = c.damagedUnit;
    const rw = c.replacementWarranty;

    const appliedPolicy = inferAppliedPolicy(c);
    let replacementSummaryText: string | null = null;
    if (c.decision === 'APPROVED' && w?.warrantyNumber) {
      replacementSummaryText = formatReplacementSummaryText({
        originalWarrantyNumber: w.warrantyNumber,
        policy: appliedPolicy,
        endsAt: rw?.endsAt ?? null,
        duration: rw?.warrantyDuration ?? null,
        unit: rw?.warrantyUnit ?? null,
      });
    }

    const sentFb = du && !du.sentByName && du.sentToSupplierAt ? sentByFallback.get(du.id) : null;
    const sentById = du?.sentById ?? sentFb?.sentById ?? null;
    const sentByName = du?.sentByName ?? sentFb?.sentByName ?? null;

    // Días en total: reclamo -> respuesta del proveedor (o rechazo del reclamo si no hubo proveedor), o hasta hoy si sigue abierto
    let closedAt: Date | null = null;
    if (c.decision === 'REJECTED') {
      closedAt = c.decidedAt || c.updatedAt || null;
    } else if (du?.resolvedAt) {
      closedAt = du.resolvedAt;
    }
    const endRef = closedAt || now;
    const totalDays = Math.max(
      0,
      Math.floor((new Date(endRef).getTime() - new Date(c.createdAt).getTime()) / 86_400_000),
    );

    const supplierResponseDays =
      du?.sentToSupplierAt && du?.resolvedAt
        ? round1(
            Math.max(
              0,
              (new Date(du.resolvedAt).getTime() - new Date(du.sentToSupplierAt).getTime()) /
                86_400_000,
            ),
          )
        : null;

    const isRejectedBySupplier = du?.status === 'RESOLVED_REJECTED';
    const resolutionNotesLabel = du?.resolvedAt
      ? isRejectedBySupplier
        ? 'Motivo'
        : 'Observaciones'
      : null;

    return {
      claimId: c.id,
      claimNumber: c.claimNumber,
      claimDate: c.createdAt,
      claimDateManagua: formatManaguaDateTime(c.createdAt),
      warrantyId: c.warrantyId,
      warrantyNumber: w?.warrantyNumber ?? null,
      warrantyStartsAt: w?.startsAt ?? null,
      warrantyEndsAt: w?.endsAt ?? null,
      warrantyEndsAtManagua: formatManaguaDateOnly(w?.endsAt),
      warrantyDurationLabel: w
        ? formatWarrantyDurationLabel(w.warrantyDuration, w.warrantyUnit)
        : null,
      saleId: sale?.id ?? w?.saleId ?? null,
      invoiceNumber: sale?.invoiceNumber ?? null,
      saleDate: sale?.invoiceDate ?? sale?.createdAt ?? null,
      saleDateManagua: formatManaguaDateTime(sale?.invoiceDate ?? sale?.createdAt),
      customer: {
        id: w?.customerId ?? null,
        name: w?.customerName ?? null,
        idNumber: w?.customerIdNumber ?? null,
        phone: w?.customerPhone ?? null,
      },
      product: {
        id: w?.productId ?? null,
        name: w?.productNameSnapshot ?? null,
        code: w?.productCodeSnapshot ?? null,
        brand: c.brandSnapshot ?? du?.brandSnapshot ?? null,
      },
      originalSerialNumber: w?.serialNumber ?? du?.serialNumber ?? null,
      reportedIssue: c.reportedIssue,
      diagnosis: c.diagnosis ?? null,
      isOutOfWarranty: Boolean(c.isOutOfWarranty),
      decision: c.decision,
      decisionLabel: decisionToLabel(c.decision),
      rejectionReason: c.rejectionReason ?? null,
      decidedAt: c.decidedAt ?? null,
      decidedAtManagua: formatManaguaDateTime(c.decidedAt),
      registeredBy: {
        id: c.registeredById ?? null,
        name: c.registeredByName ?? null,
      },
      decidedBy: {
        id: c.decidedById ?? null,
        name: c.decidedByName ?? null,
      },
      replacement:
        c.decision === 'APPROVED'
          ? {
              productId: c.replacementProductId ?? null,
              productName: c.replacementProductName ?? null,
              serialNumber: c.replacementSerialNumber ?? null,
              policyApplied: appliedPolicy,
              policyLabel: policyToLabel(appliedPolicy),
              warrantyId: c.replacementWarrantyId ?? null,
              warrantyNumber: rw?.warrantyNumber ?? null,
              warrantyEndsAt: rw?.endsAt ?? null,
              warrantyEndsAtManagua: formatManaguaDateOnly(rw?.endsAt),
              summaryText: replacementSummaryText,
              limitOverride:
                c.limitOverrideAuthorizedById || c.limitOverrideReason
                  ? {
                      authorizedById: c.limitOverrideAuthorizedById ?? null,
                      authorizedByName: c.limitOverrideAuthorizedByName ?? null,
                      reason: c.limitOverrideReason ?? null,
                    }
                  : null,
            }
          : null,
      supplier: du
        ? {
            damagedUnitId: du.id,
            supplierId: du.supplierId ?? null,
            supplierName: du.supplierNameSnapshot || du.supplier?.name || 'Sin proveedor',
            status: du.status,
            statusLabel: supplierStatusToLabel(du.status),
            sentToSupplierAt: du.sentToSupplierAt ?? null,
            sentToSupplierAtManagua: formatManaguaDateTime(du.sentToSupplierAt),
            sentById,
            sentByName,
            sentReference: du.sentReference ?? null,
            sentNotes: du.sentNotes ?? null,
            resolvedAt: du.resolvedAt ?? null,
            resolvedAtManagua: formatManaguaDateTime(du.resolvedAt),
            resolvedById: du.resolvedById ?? null,
            resolvedByName: du.resolvedByName ?? null,
            resolutionNotesLabel,
            resolutionNotes: du.resolvedNotes ?? null,
            supplierRejectionReason: isRejectedBySupplier ? du.resolvedNotes ?? null : null,
            creditAmount: du.creditAmount != null ? round2(du.creditAmount) : null,
            creditReference: du.creditReference ?? null,
            supplierResponseDays,
          }
        : null,
      isClosed: closedAt != null,
      totalDays,
      unitCost: du ? round2(du.unitCost ?? 0) : null,
      creditAmount: du?.creditAmount != null ? round2(du.creditAmount) : null,
      realLossAmount: isRejectedBySupplier ? round2(du.lossAmount ?? 0) : 0,
    };
  }

  private async computeCasesTotals(where: Prisma.PosWarrantyClaimWhereInput) {
    const rows = await this.prisma.posWarrantyClaim.findMany({
      where,
      select: {
        decision: true,
        isOutOfWarranty: true,
        damagedUnit: {
          select: {
            status: true,
            unitCost: true,
            creditAmount: true,
            lossAmount: true,
          },
        },
      },
    });

    let pending = 0;
    let approved = 0;
    let rejected = 0;
    let outOfWarranty = 0;
    let pendingSupplier = 0;
    let sentToSupplier = 0;
    let resolvedReplaced = 0;
    let resolvedCredit = 0;
    let resolvedRejected = 0;
    let totalUnitCost = 0;
    let replacedCostRecovered = 0;
    let creditRecoveredAmount = 0;
    let realLossAmount = 0;

    for (const r of rows) {
      if (r.decision === 'PENDING') pending++;
      else if (r.decision === 'APPROVED') approved++;
      else if (r.decision === 'REJECTED') rejected++;
      if (r.isOutOfWarranty) outOfWarranty++;

      const du = r.damagedUnit;
      if (du) {
        const cost = Number(du.unitCost || 0);
        totalUnitCost = round2(totalUnitCost + cost);
        if (du.status === 'PENDING_SUPPLIER') pendingSupplier++;
        else if (du.status === 'SENT_TO_SUPPLIER') sentToSupplier++;
        else if (du.status === 'RESOLVED_REPLACED') {
          resolvedReplaced++;
          replacedCostRecovered = round2(replacedCostRecovered + cost);
        } else if (du.status === 'RESOLVED_CREDIT') {
          resolvedCredit++;
          creditRecoveredAmount = round2(creditRecoveredAmount + Number(du.creditAmount || 0));
        } else if (du.status === 'RESOLVED_REJECTED') {
          resolvedRejected++;
          realLossAmount = round2(realLossAmount + Number(du.lossAmount || 0));
        }
      }
    }

    return {
      totalCases: rows.length,
      pending,
      approved,
      rejected,
      outOfWarranty,
      pendingSupplier,
      sentToSupplier,
      resolvedReplaced,
      resolvedCredit,
      resolvedRejected,
      totalUnitCost,
      replacedCostRecovered,
      creditRecoveredAmount,
      realLossAmount,
    };
  }

  private getCasesInclude() {
    return {
      warranty: {
        include: {
          sale: {
            select: {
              id: true,
              invoiceNumber: true,
              invoiceDate: true,
              createdAt: true,
            },
          },
        },
      },
      replacementWarranty: {
        select: {
          id: true,
          warrantyNumber: true,
          startsAt: true,
          endsAt: true,
          warrantyDuration: true,
          warrantyUnit: true,
          serialNumber: true,
        },
      },
      damagedUnit: {
        include: {
          supplier: { select: { id: true, name: true } },
        },
      },
    } as const;
  }

  private getCasesOrderBy(
    dateBasis: WarrantyCasesDateBasis,
  ): Prisma.PosWarrantyClaimOrderByWithRelationInput[] {
    if (dateBasis === 'open') {
      // Más días de espera primero = reclamo más antiguo primero
      return [{ createdAt: 'asc' }];
    }
    if (dateBasis === 'resolution') {
      return [{ damagedUnit: { resolvedAt: 'desc' } }, { createdAt: 'desc' }];
    }
    return [{ createdAt: 'desc' }];
  }

  async getCasesReport(businessId: string, query: WarrantyCasesReportQueryDto) {
    await this.warrantiesService.assertModuleEnabled(businessId);

    const dateBasis: WarrantyCasesDateBasis = query.dateBasis || 'claim';
    const parsedRange: ParsedDateRange =
      dateBasis === 'open'
        ? { fromStr: null, toStr: null }
        : this.parseStrictDateRange(query.from, query.to);
    const where = this.buildCasesWhere(businessId, query, dateBasis, parsedRange.dateFilter);

    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const skip = (page - 1) * limit;

    const [totals, claims] = await Promise.all([
      this.computeCasesTotals(where),
      this.prisma.posWarrantyClaim.findMany({
        where,
        include: this.getCasesInclude(),
        orderBy: this.getCasesOrderBy(dateBasis),
        skip,
        take: limit,
      }),
    ]);

    const unitIdsNeedingFallback = claims
      .filter((c) => c.damagedUnit?.sentToSupplierAt && !c.damagedUnit?.sentByName)
      .map((c) => c.damagedUnit!.id);
    const sentByFallback = await this.resolveSentByFallback(businessId, unitIdsNeedingFallback);

    const now = new Date();
    const data = claims.map((c) => this.mapCaseRow(c, now, sentByFallback));

    return {
      period: {
        from: parsedRange.fromStr,
        to: parsedRange.toStr,
        dateBasis,
      },
      totals,
      data,
      meta: {
        total: totals.totalCases,
        page,
        limit,
        totalPages: Math.max(1, Math.ceil(totals.totalCases / limit)),
      },
    };
  }

  private async fetchAllCasesForExport(businessId: string, query: WarrantyCasesReportQueryDto) {
    await this.warrantiesService.assertModuleEnabled(businessId);

    const dateBasis: WarrantyCasesDateBasis = query.dateBasis || 'claim';
    const parsedRange: ParsedDateRange =
      dateBasis === 'open'
        ? { fromStr: null, toStr: null }
        : this.parseStrictDateRange(query.from, query.to);
    const where = this.buildCasesWhere(businessId, query, dateBasis, parsedRange.dateFilter);

    const total = await this.prisma.posWarrantyClaim.count({ where });
    if (total > MAX_WARRANTY_EXPORT_ROWS) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'WARRANTY_EXPORT_TOO_MANY_ROWS',
        message: `El resultado tiene ${total} casos y supera el máximo de ${MAX_WARRANTY_EXPORT_ROWS} filas para exportar. Acotá el rango de fechas o aplicá más filtros y volvé a intentarlo.`,
      });
    }

    const [business, claims] = await Promise.all([
      this.prisma.business.findUnique({
        where: { id: businessId },
        select: { name: true, currency: true },
      }),
      this.prisma.posWarrantyClaim.findMany({
        where,
        include: this.getCasesInclude(),
        orderBy: this.getCasesOrderBy(dateBasis),
      }),
    ]);

    const unitIdsNeedingFallback = claims
      .filter((c) => c.damagedUnit?.sentToSupplierAt && !c.damagedUnit?.sentByName)
      .map((c) => c.damagedUnit!.id);
    const sentByFallback = await this.resolveSentByFallback(businessId, unitIdsNeedingFallback);

    const now = new Date();
    const rows = claims.map((c) => this.mapCaseRow(c, now, sentByFallback));

    return {
      businessName: business?.name || 'Negocio',
      currencySymbol: business?.currency === 'USD' ? '$' : 'C$',
      dateBasis,
      parsedRange,
      rows,
    };
  }

  private readonly casesExportHeaders = [
    'Fecha del reclamo',
    'Reclamo',
    'Garantía',
    'Recibo original',
    'Fecha de venta',
    'Cliente',
    'Cédula',
    'Teléfono',
    'Producto',
    'Marca',
    'Serie original',
    'Falla reportada',
    'Diagnóstico',
    'Fuera de garantía',
    'Resultado',
    'Motivo rechazo reclamo',
    'Serie reemplazo',
    'Política reemplazo',
    'Garantía reemplazo',
    'Vence reemplazo',
    'Excepción autorizada por',
    'Motivo excepción',
    'Registrado por',
    'Resuelto reclamo por',
    'Proveedor',
    'Estado proveedor',
    'Fecha envío proveedor',
    'Enviado por',
    'Referencia envío',
    'Fecha respuesta proveedor',
    'Resultado proveedor',
    'Motivo rechazo proveedor',
    'Observaciones proveedor',
    'Monto nota de crédito',
    'Referencia nota de crédito',
    'Resuelto proveedor por',
    'Días en total',
    'Costo unidad',
    'Pérdida real',
  ];

  private caseRowToExportValues(r: ReturnType<WarrantyReportsService['mapCaseRow']>): any[] {
    const sup = r.supplier;
    const rep = r.replacement;
    const isSupRejected = sup?.status === 'RESOLVED_REJECTED';

    return [
      r.claimDateManagua || '',
      r.claimNumber,
      r.warrantyNumber || '',
      r.invoiceNumber || '',
      r.saleDateManagua || '',
      r.customer.name || '',
      r.customer.idNumber || '',
      r.customer.phone || '',
      r.product.name || '',
      r.product.brand || '',
      r.originalSerialNumber || '',
      r.reportedIssue || '',
      r.diagnosis || '',
      r.isOutOfWarranty ? 'Sí' : 'No',
      r.decisionLabel,
      r.rejectionReason || '',
      rep?.serialNumber || '',
      rep?.policyLabel || '',
      rep?.warrantyNumber || (rep?.policyApplied === 'NONE' ? 'Sin garantía' : ''),
      rep?.warrantyEndsAtManagua || '',
      rep?.limitOverride?.authorizedByName || '',
      rep?.limitOverride?.reason || '',
      r.registeredBy.name || '',
      r.decidedBy.name || '',
      sup?.supplierName || '',
      sup?.statusLabel || '',
      sup?.sentToSupplierAtManagua || '',
      sup?.sentByName || '',
      sup?.sentReference || '',
      sup?.resolvedAtManagua || '',
      sup?.resolvedAt ? sup?.statusLabel || '' : '',
      isSupRejected ? sup?.resolutionNotes || '' : '',
      !isSupRejected ? sup?.resolutionNotes || '' : '',
      sup?.creditAmount != null ? sup.creditAmount : '',
      sup?.creditReference || '',
      sup?.resolvedByName || '',
      r.totalDays,
      r.unitCost != null ? r.unitCost : '',
      r.realLossAmount,
    ];
  }

  async exportCasesCsv(
    businessId: string,
    query: WarrantyCasesReportQueryDto,
  ): Promise<{ filename: string; csvData: string }> {
    const { businessName, dateBasis, parsedRange, rows } = await this.fetchAllCasesForExport(
      businessId,
      query,
    );
    const lines: string[] = [this.casesExportHeaders.map((h) => formatCsvCell(h)).join(',')];
    for (const r of rows) {
      lines.push(this.caseRowToExportValues(r).map((v) => formatCsvCell(v)).join(','));
    }

    const todayStr = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    const suffix =
      dateBasis === 'open'
        ? `abiertos-${todayStr}`
        : parsedRange.fromStr || parsedRange.toStr
          ? `${parsedRange.fromStr || 'inicio'}-a-${parsedRange.toStr || 'hoy'}`
          : todayStr;
    const filename = `casos-garantias-${slugifyFilename(businessName)}-${suffix}.csv`;
    return {
      filename,
      csvData: `\uFEFF${lines.join('\r\n')}\r\n`,
    };
  }

  async exportCasesXlsx(
    businessId: string,
    query: WarrantyCasesReportQueryDto,
  ): Promise<{ filename: string; buffer: Buffer }> {
    const { businessName, currencySymbol, dateBasis, parsedRange, rows } =
      await this.fetchAllCasesForExport(businessId, query);

    const wb = new ExcelJS.Workbook();
    wb.creator = 'NEXOL POS';
    wb.created = new Date();
    const ws = wb.addWorksheet('Casos de garantías');

    const headerRow = ws.addRow(this.casesExportHeaders);
    headerRow.font = { bold: true };
    ws.views = [{ state: 'frozen', ySplit: 1 }];

    const curFmt = `"${currencySymbol}"#,##0.00`;
    for (const r of rows) {
      const vals = this.caseRowToExportValues(r).map((v) =>
        typeof v === 'string' ? neutralizeSpreadsheetCell(v) : v === '' ? null : v,
      );
      const row = ws.addRow(vals);
      // Columnas monetarias: 34 (Monto nota de crédito), 38 (Costo unidad), 39 (Pérdida real)
      for (const colIdx of [34, 38, 39]) {
        const cell = row.getCell(colIdx);
        if (typeof cell.value === 'number') {
          cell.numFmt = curFmt;
        }
      }
    }

    ws.columns.forEach((col, i) => {
      const headerLen = this.casesExportHeaders[i]?.length || 14;
      col.width = Math.min(36, Math.max(14, headerLen + 3));
    });

    const todayStr = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    const suffix =
      dateBasis === 'open'
        ? `abiertos-${todayStr}`
        : parsedRange.fromStr || parsedRange.toStr
          ? `${parsedRange.fromStr || 'inicio'}-a-${parsedRange.toStr || 'hoy'}`
          : todayStr;
    const filename = `casos-garantias-${slugifyFilename(businessName)}-${suffix}.xlsx`;
    const arrayBuffer = await wb.xlsx.writeBuffer();
    return {
      filename,
      buffer: Buffer.from(arrayBuffer),
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 2. EXPORTACIÓN CSV / XLSX DE LAS 4 VISTAS NUEVAS
  // ═══════════════════════════════════════════════════════════════════════════

  private buildViewExportTable(
    view: WarrantyExportView,
    views: Awaited<ReturnType<WarrantyReportsService['buildAdditionalReportViews']>>,
  ): { sheetName: string; filePrefix: string; headers: string[]; rows: any[][]; currencyCols: number[] } {
    if (view === 'expiringSoon') {
      return {
        sheetName: 'Garantías por vencer',
        filePrefix: 'garantias-por-vencer',
        headers: [
          'Garantía',
          'Cliente',
          'Cédula',
          'Teléfono',
          'Producto',
          'Código',
          'Serie',
          'Vence',
          'Días restantes',
        ],
        rows: views.expiringSoon.map((r) => [
          r.warrantyNumber,
          r.customerName || '',
          r.customerIdNumber || '',
          r.customerPhone || '',
          r.productName || '',
          r.productCode || '',
          r.serialNumber || '',
          r.endsAtManagua || '',
          r.daysRemaining,
        ]),
        currencyCols: [],
      };
    }

    if (view === 'supplierRejections') {
      return {
        sheetName: 'Rechazos del proveedor',
        filePrefix: 'rechazos-proveedor-garantias',
        headers: [
          'Fecha respuesta',
          'Reclamo',
          'Garantía',
          'Proveedor',
          'Producto',
          'Marca',
          'Serie',
          'Motivo',
          'Costo unidad',
          'Pérdida real',
          'Resuelto por',
        ],
        rows: views.supplierRejections.map((r) => [
          r.resolvedAtManagua || '',
          r.claimNumber || '',
          r.warrantyNumber || '',
          r.supplierName,
          r.productName,
          r.brand || '',
          r.serialNumber || '',
          r.reason || '',
          r.unitCost,
          r.lossAmount,
          r.resolvedByName || '',
        ]),
        currencyCols: [9, 10],
      };
    }

    if (view === 'supplierResponseTime') {
      return {
        sheetName: 'Tiempo respuesta proveedor',
        filePrefix: 'tiempo-respuesta-proveedores',
        headers: [
          'Proveedor',
          'Casos resueltos',
          'Promedio días respuesta',
          'Pendientes de envío',
          'Enviadas en espera',
          'Total pendientes',
          'Rechazadas',
          'Pérdida real',
        ],
        rows: views.supplierResponseTime.map((r) => [
          r.supplierName,
          r.resolvedCount,
          r.avgResponseDays != null ? r.avgResponseDays : '',
          r.pendingToSendCount,
          r.sentAwaitingCount,
          r.pendingCount,
          r.rejectedCount,
          r.lossAmount,
        ]),
        currencyCols: [8],
      };
    }

    return {
      sheetName: 'Clientes con más reclamos',
      filePrefix: 'clientes-con-mas-reclamos',
      headers: [
        'Cliente',
        'Cédula',
        'Teléfono',
        'Reclamos',
        'Aprobados',
        'Rechazados',
        'Pendientes',
        'Último reclamo',
      ],
      rows: views.topClaimCustomers.map((r) => [
        r.customerName,
        r.customerIdNumber || '',
        r.customerPhone || '',
        r.claimsCount,
        r.approvedCount,
        r.rejectedCount,
        r.pendingCount,
        r.lastClaimAtManagua || '',
      ]),
      currencyCols: [],
    };
  }

  async exportReportView(
    businessId: string,
    query: WarrantyReportViewExportQueryDto,
  ): Promise<{ filename: string; format: 'csv' | 'xlsx'; csvData?: string; buffer?: Buffer }> {
    await this.warrantiesService.assertModuleEnabled(businessId);
    const parsedRange = this.parseStrictDateRange(query.from, query.to);
    const format: 'csv' | 'xlsx' = query.format || 'csv';

    const [business, views] = await Promise.all([
      this.prisma.business.findUnique({
        where: { id: businessId },
        select: { name: true, currency: true },
      }),
      this.buildAdditionalReportViews(businessId, {
        fromDate: parsedRange.fromDate,
        toDate: parsedRange.toDate,
        dateFilter: parsedRange.dateFilter,
      }),
    ]);

    const table = this.buildViewExportTable(query.view, views);
    if (table.rows.length > MAX_WARRANTY_EXPORT_ROWS) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'WARRANTY_EXPORT_TOO_MANY_ROWS',
        message: `El resultado tiene ${table.rows.length} filas y supera el máximo de ${MAX_WARRANTY_EXPORT_ROWS} filas para exportar. Acotá el rango de fechas y volvé a intentarlo.`,
      });
    }

    const suffix =
      parsedRange.fromStr || parsedRange.toStr
        ? `${parsedRange.fromStr || 'inicio'}-a-${parsedRange.toStr || 'hoy'}`
        : formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    const baseName = `${table.filePrefix}-${slugifyFilename(business?.name || 'negocio')}-${suffix}`;

    if (format === 'csv') {
      const lines: string[] = [table.headers.map((h) => formatCsvCell(h)).join(',')];
      for (const r of table.rows) {
        lines.push(r.map((v) => formatCsvCell(v)).join(','));
      }
      return {
        filename: `${baseName}.csv`,
        format: 'csv',
        csvData: `\uFEFF${lines.join('\r\n')}\r\n`,
      };
    }

    const wb = new ExcelJS.Workbook();
    wb.creator = 'NEXOL POS';
    wb.created = new Date();
    const ws = wb.addWorksheet(table.sheetName);

    const headerRow = ws.addRow(table.headers);
    headerRow.font = { bold: true };
    ws.views = [{ state: 'frozen', ySplit: 1 }];

    const curFmt = `"${business?.currency === 'USD' ? '$' : 'C$'}"#,##0.00`;
    for (const r of table.rows) {
      const vals = r.map((v) =>
        typeof v === 'string' ? neutralizeSpreadsheetCell(v) : v === '' ? null : v,
      );
      const row = ws.addRow(vals);
      for (const colIdx of table.currencyCols) {
        const cell = row.getCell(colIdx);
        if (typeof cell.value === 'number') {
          cell.numFmt = curFmt;
        }
      }
    }

    ws.columns.forEach((col, i) => {
      const headerLen = table.headers[i]?.length || 14;
      col.width = Math.min(36, Math.max(14, headerLen + 3));
    });

    const arrayBuffer = await wb.xlsx.writeBuffer();
    return {
      filename: `${baseName}.xlsx`,
      format: 'xlsx',
      buffer: Buffer.from(arrayBuffer),
    };
  }

  // ═══════════════════════════════════════════════════════════════════════════
  // 3. TIMELINE COMPLETO DE UN RECLAMO
  // ═══════════════════════════════════════════════════════════════════════════

  async getClaimTimeline(businessId: string, claimId: string, hideCosts: boolean) {
    await this.warrantiesService.assertModuleEnabled(businessId);

    const claim = await this.prisma.posWarrantyClaim.findFirst({
      where: { id: claimId, businessId },
      include: {
        warranty: {
          include: {
            sale: {
              select: {
                id: true,
                invoiceNumber: true,
                invoiceDate: true,
                createdAt: true,
                cashierId: true,
                cashier: { select: { id: true, name: true, email: true } },
                sellerId: true,
                sellerName: true,
                seller: { select: { id: true, name: true, email: true } },
              },
            },
          },
        },
        replacementWarranty: {
          select: {
            id: true,
            warrantyNumber: true,
            startsAt: true,
            endsAt: true,
            warrantyDuration: true,
            warrantyUnit: true,
            serialNumber: true,
          },
        },
        damagedUnit: {
          include: {
            supplier: { select: { id: true, name: true } },
          },
        },
      },
    });

    if (!claim) {
      throw new NotFoundException('Reclamo de garantía no encontrado.');
    }

    const w = claim.warranty;
    const sale = w?.sale;
    const rw = claim.replacementWarranty;
    const du = claim.damagedUnit;

    // Respaldo de quién envió al proveedor para envíos viejos
    let sentById = du?.sentById ?? null;
    let sentByName = du?.sentByName ?? null;
    if (du?.sentToSupplierAt && !sentByName) {
      const fb = await this.resolveSentByFallback(businessId, [du.id]);
      const match = fb.get(du.id);
      if (match) {
        sentById = match.sentById;
        sentByName = match.sentByName;
      }
    }

    // Eventos de impresión / reimpresión en pos_print_events
    const printOrClauses: Prisma.PosPrintEventWhereInput[] = [];
    const certIds = [w?.id, rw?.id].filter(Boolean) as string[];
    if (certIds.length > 0) {
      printOrClauses.push({
        documentType: 'WARRANTY_CERTIFICATE',
        documentId: { in: certIds },
      });
    }
    printOrClauses.push({
      documentType: 'WARRANTY_CLAIM_ACT',
      documentId: claim.id,
    });
    const shippingIds = [du?.id, claim.id].filter(Boolean) as string[];
    if (shippingIds.length > 0) {
      printOrClauses.push({
        documentType: 'WARRANTY_SHIPPING_LIST',
        documentId: { in: shippingIds },
      });
    }
    if (sale?.id) {
      printOrClauses.push({
        documentType: 'SALE',
        documentId: sale.id,
      });
    }

    const printEvents =
      printOrClauses.length > 0
        ? await this.prisma.posPrintEvent.findMany({
            where: {
              businessId,
              OR: printOrClauses,
            },
            orderBy: { occurredAt: 'asc' },
          })
        : [];

    const printUserIds = Array.from(
      new Set(printEvents.map((e) => e.userId).filter(Boolean)),
    );
    const printUsers =
      printUserIds.length > 0
        ? await this.prisma.user.findMany({
            where: { id: { in: printUserIds } },
            select: { id: true, name: true, email: true },
          })
        : [];
    const printUserMap = new Map(
      printUsers.map((u) => [u.id, (u.name || u.email || 'Usuario').trim()]),
    );

    type TimelineEvent = {
      type: string;
      at: Date;
      atManagua: string | null;
      title: string;
      actorId: string | null;
      actorName: string | null;
      summary: string;
      detail: Record<string, any>;
      _order: number;
    };

    const events: TimelineEvent[] = [];

    // Paso 1: Venta original
    if (sale) {
      const saleAt = sale.invoiceDate || sale.createdAt;
      const cashierName = sale.cashier?.name || sale.cashier?.email || null;
      const sellerName =
        sale.sellerName || sale.seller?.name || sale.seller?.email || w?.sellerName || null;
      const summaryParts = [
        sale.invoiceNumber ? `Recibo ${sale.invoiceNumber}` : 'Venta registrada',
      ];
      if (cashierName) summaryParts.push(`Cajero: ${cashierName}`);
      if (sellerName) summaryParts.push(`Vendedor: ${sellerName}`);

      events.push({
        type: 'SALE_CREATED',
        at: saleAt,
        atManagua: formatManaguaDateTime(saleAt),
        title: 'Venta registrada',
        actorId: sale.cashierId ?? null,
        actorName: cashierName,
        summary: summaryParts.join(' · '),
        detail: {
          saleId: sale.id,
          invoiceNumber: sale.invoiceNumber ?? null,
          cashierId: sale.cashierId ?? null,
          cashierName,
          sellerId: sale.sellerId ?? w?.sellerId ?? null,
          sellerName,
        },
        _order: 10,
      });
    }

    // Paso 2: Garantía emitida
    if (w) {
      const issuedAt = w.startsAt || w.createdAt;
      const durationLabel = formatWarrantyDurationLabel(w.warrantyDuration, w.warrantyUnit);
      const endsAtManagua = formatManaguaDateOnly(w.endsAt);
      const summaryParts = [`${w.warrantyNumber}`, `Plazo: ${durationLabel}`];
      if (endsAtManagua) summaryParts.push(`Vence: ${endsAtManagua}`);
      if (w.serialNumber) summaryParts.push(`Serie: ${w.serialNumber}`);

      events.push({
        type: 'WARRANTY_ISSUED',
        at: issuedAt,
        atManagua: formatManaguaDateTime(issuedAt),
        title: 'Garantía emitida',
        actorId: sale?.cashierId ?? w.sellerId ?? null,
        actorName:
          sale?.cashier?.name || sale?.cashier?.email || w.sellerName || null,
        summary: summaryParts.join(' · '),
        detail: {
          warrantyId: w.id,
          warrantyNumber: w.warrantyNumber,
          productName: w.productNameSnapshot,
          serialNumber: w.serialNumber ?? null,
          duration: w.warrantyDuration,
          unit: w.warrantyUnit,
          durationLabel,
          startsAt: w.startsAt,
          endsAt: w.endsAt,
          endsAtManagua,
        },
        _order: 20,
      });
    }

    // Paso 3: Reclamo registrado
    {
      const summaryParts = [`${claim.claimNumber}`, `Falla: ${claim.reportedIssue}`];
      if (claim.diagnosis) summaryParts.push(`Diagnóstico: ${claim.diagnosis}`);
      if (claim.isOutOfWarranty) summaryParts.push('Fuera de garantía');

      events.push({
        type: 'CLAIM_CREATED',
        at: claim.createdAt,
        atManagua: formatManaguaDateTime(claim.createdAt),
        title: 'Reclamo registrado',
        actorId: claim.registeredById ?? null,
        actorName: claim.registeredByName ?? null,
        summary: summaryParts.join(' · '),
        detail: {
          claimId: claim.id,
          claimNumber: claim.claimNumber,
          reportedIssue: claim.reportedIssue,
          diagnosis: claim.diagnosis ?? null,
          isOutOfWarranty: Boolean(claim.isOutOfWarranty),
        },
        _order: 30,
      });
    }

    // Paso 4: Aprobado o rechazado
    if (claim.decision !== 'PENDING') {
      const decidedAt = claim.decidedAt || claim.updatedAt;
      const isApproved = claim.decision === 'APPROVED';
      const limitOverride =
        claim.limitOverrideAuthorizedById || claim.limitOverrideReason
          ? {
              authorizedById: claim.limitOverrideAuthorizedById ?? null,
              authorizedByName: claim.limitOverrideAuthorizedByName ?? null,
              reason: claim.limitOverrideReason ?? null,
            }
          : null;

      const summaryParts: string[] = [];
      if (isApproved) {
        summaryParts.push('Aprobado con reemplazo');
        if (limitOverride) {
          summaryParts.push(
            `Excepción autorizada por ${limitOverride.authorizedByName || 'Encargado'}${limitOverride.reason ? ` (${limitOverride.reason})` : ''}`,
          );
        }
      } else {
        summaryParts.push(
          claim.rejectionReason ? `Motivo: ${claim.rejectionReason}` : 'Reclamo rechazado',
        );
      }

      events.push({
        type: 'CLAIM_DECIDED',
        at: decidedAt,
        atManagua: formatManaguaDateTime(decidedAt),
        title: isApproved ? 'Reclamo aprobado' : 'Reclamo rechazado',
        actorId: claim.decidedById ?? null,
        actorName: claim.decidedByName ?? null,
        summary: summaryParts.join(' · '),
        detail: {
          decision: claim.decision,
          decisionLabel: decisionToLabel(claim.decision),
          rejectionReason: claim.rejectionReason ?? null,
          replacementPolicyApplied: inferAppliedPolicy(claim),
          limitOverride,
        },
        _order: 40,
      });
    }

    // Paso 5: Reemplazo entregado
    if (claim.decision === 'APPROVED') {
      const repAt = rw?.startsAt || claim.decidedAt || claim.updatedAt;
      const appliedPolicy = inferAppliedPolicy(claim);
      const summaryText = w?.warrantyNumber
        ? formatReplacementSummaryText({
            originalWarrantyNumber: w.warrantyNumber,
            policy: appliedPolicy,
            endsAt: rw?.endsAt ?? null,
            duration: rw?.warrantyDuration ?? null,
            unit: rw?.warrantyUnit ?? null,
          })
        : null;

      const summaryParts: string[] = [];
      if (claim.replacementProductName) summaryParts.push(claim.replacementProductName);
      if (claim.replacementSerialNumber) summaryParts.push(`Serie nueva: ${claim.replacementSerialNumber}`);
      if (rw?.warrantyNumber) {
        summaryParts.push(
          `Garantía ${rw.warrantyNumber} (vence ${formatManaguaDateOnly(rw.endsAt)})`,
        );
      } else if (appliedPolicy === 'NONE') {
        summaryParts.push('Entregado sin garantía');
      }

      events.push({
        type: 'REPLACEMENT_DELIVERED',
        at: repAt,
        atManagua: formatManaguaDateTime(repAt),
        title: 'Reemplazo entregado',
        actorId: claim.decidedById ?? null,
        actorName: claim.decidedByName ?? null,
        summary: summaryParts.join(' · ') || 'Unidad de reemplazo entregada',
        detail: {
          replacementProductId: claim.replacementProductId ?? null,
          replacementProductName: claim.replacementProductName ?? null,
          replacementSerialNumber: claim.replacementSerialNumber ?? null,
          replacementPolicyApplied: appliedPolicy,
          replacementPolicyLabel: policyToLabel(appliedPolicy),
          replacementWarrantyId: claim.replacementWarrantyId ?? null,
          replacementWarrantyNumber: rw?.warrantyNumber ?? null,
          replacementWarrantyEndsAt: rw?.endsAt ?? null,
          replacementWarrantyEndsAtManagua: formatManaguaDateOnly(rw?.endsAt),
          replacementSummaryText: summaryText,
        },
        _order: 50,
      });
    }

    // Paso 6: Enviado al proveedor
    if (du?.sentToSupplierAt) {
      const supName = du.supplierNameSnapshot || du.supplier?.name || 'Sin proveedor';
      const summaryParts = [`Proveedor: ${supName}`];
      if (du.sentReference) summaryParts.push(`Ref.: ${du.sentReference}`);
      if (du.sentNotes) summaryParts.push(du.sentNotes);

      events.push({
        type: 'SENT_TO_SUPPLIER',
        at: du.sentToSupplierAt,
        atManagua: formatManaguaDateTime(du.sentToSupplierAt),
        title: 'Enviado al proveedor',
        actorId: sentById,
        actorName: sentByName,
        summary: summaryParts.join(' · '),
        detail: {
          damagedUnitId: du.id,
          supplierId: du.supplierId ?? null,
          supplierName: supName,
          sentReference: du.sentReference ?? null,
          sentNotes: du.sentNotes ?? null,
        },
        _order: 60,
      });
    }

    // Paso 7: Respuesta del proveedor (respetando hideCosts y rótulo Motivo vs Observaciones)
    if (du?.resolvedAt) {
      const isRejected = du.status === 'RESOLVED_REJECTED';
      const notesLabel = isRejected ? 'Motivo' : 'Observaciones';
      const statusLbl = supplierStatusToLabel(du.status) || du.status;
      const summaryParts = [statusLbl];

      if (!hideCosts) {
        if (du.status === 'RESOLVED_CREDIT' && du.creditAmount != null) {
          summaryParts.push(`Crédito: ${round2(du.creditAmount)}`);
        } else if (isRejected && du.lossAmount != null) {
          summaryParts.push(`Pérdida: ${round2(du.lossAmount)}`);
        }
      }
      if (du.creditReference) summaryParts.push(`Ref.: ${du.creditReference}`);
      if (du.resolvedNotes) summaryParts.push(`${notesLabel}: ${du.resolvedNotes}`);

      const detail: Record<string, any> = {
        damagedUnitId: du.id,
        status: du.status,
        statusLabel: statusLbl,
        notesLabel,
        notes: du.resolvedNotes ?? null,
        creditReference: du.creditReference ?? null,
      };
      if (!hideCosts) {
        detail.unitCost = round2(du.unitCost ?? 0);
        detail.creditAmount = du.creditAmount != null ? round2(du.creditAmount) : null;
        detail.lossAmount = isRejected ? round2(du.lossAmount ?? 0) : 0;
      }

      events.push({
        type: 'SUPPLIER_RESOLVED',
        at: du.resolvedAt,
        atManagua: formatManaguaDateTime(du.resolvedAt),
        title: 'Respuesta del proveedor',
        actorId: du.resolvedById ?? null,
        actorName: du.resolvedByName ?? null,
        summary: summaryParts.join(' · '),
        detail,
        _order: 70,
      });
    }

    // Paso 8: Impresiones y reimpresiones registradas en pos_print_events
    for (const ev of printEvents) {
      const docLabel = printDocTypeToLabel(ev.documentType);
      const isReprint = Boolean(ev.isReprint);
      const actionTitle = isReprint
        ? `Reimpresión de ${docLabel}`
        : `${docLabel.charAt(0).toUpperCase()}${docLabel.slice(1)} impreso`;
      const actorName = printUserMap.get(ev.userId) ?? null;

      const summaryParts = [
        ev.eventType === 'SAVE_PDF'
          ? 'Guardado en PDF'
          : ev.eventType === 'SHARE' || ev.eventType === 'SHARE_LINK'
            ? 'Compartido'
            : isReprint
              ? `Copia #${ev.sequence}`
              : 'Primera impresión',
      ];
      if (ev.reason) summaryParts.push(`Motivo: ${ev.reason}`);
      if (ev.stationName) summaryParts.push(`Equipo: ${ev.stationName}`);

      events.push({
        type: 'DOCUMENT_PRINTED',
        at: ev.occurredAt,
        atManagua: formatManaguaDateTime(ev.occurredAt),
        title: actionTitle,
        actorId: ev.userId,
        actorName,
        summary: summaryParts.join(' · '),
        detail: {
          printEventId: ev.id,
          documentType: ev.documentType,
          documentId: ev.documentId,
          eventType: ev.eventType,
          sequence: ev.sequence,
          isReprint,
          status: ev.status,
          reason: ev.reason ?? null,
          stationName: ev.stationName ?? null,
        },
        _order: 80,
      });
    }

    events.sort((a, b) => {
      const tDiff = new Date(a.at).getTime() - new Date(b.at).getTime();
      if (tDiff !== 0) return tDiff;
      return a._order - b._order;
    });

    return {
      claimId: claim.id,
      claimNumber: claim.claimNumber,
      warrantyId: claim.warrantyId,
      warrantyNumber: w?.warrantyNumber ?? null,
      decision: claim.decision,
      events: events.map(({ _order, ...rest }) => rest),
    };
  }
}
