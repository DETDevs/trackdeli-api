import * as crypto from 'crypto';
import { Injectable, Logger } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import {
  BusinessProductStatus,
  BusinessProductType,
  CreditAccountStatus,
  CreditInstallmentStatus,
  PayableAccountStatus,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { BatchesService } from '../batches/batches.service';
import { ReportsService } from '../reports/reports.service';
import { resolveBusinessCoverage } from '../../superadmin/utils/membership-billing.util';
import {
  addDaysToDateStr,
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
  getEndOfDayInTimezone,
  getStartOfDayInTimezone,
  parseLocalDateToUtc,
} from '../../../common/utils/date.util';
import {
  sanitizeStoredOverrides,
  UserPermissionModuleKey,
} from '../../../common/utils/user-permissions.util';
import {
  DEFAULT_DISABLED_CATEGORIES,
  DEFAULT_REMINDER_FREQUENCY,
  MANDATORY_PUSH_CATEGORIES,
  PUSH_BATCH_BUSINESSES_SIZE,
  PUSH_CHANNEL_VERSION_V2,
  PUSH_EVENING_CRON_LOCK_ID,
  PUSH_MORNING_CRON_LOCK_ID,
  PushCategory,
  REMINDER_FREQUENCIES,
  ReminderFrequency,
} from './push.constants';
import { withDedicatedTryAdvisoryLock } from '../../../common/utils/advisory-lock.util';
import { PushService } from './push.service';

export interface SchedulerRunSummary {
  skipped?: string;
  dateManagua?: string;
  businessesProcessed: number;
  usersNotified?: number;
  reconcileDurationMs?: number;
  byCategory: Record<string, { sent: number; failed: number; skipped: number }>;
  errors: number;
}

type ReminderItemType =
  | 'OUT_OF_STOCK'
  | 'LOW_STOCK'
  | 'EXPIRED_BATCH'
  | 'EXPIRING_BATCH'
  | 'OVERDUE_CREDIT';

interface ReconciledProductItem {
  id: string;
  name: string;
  stock: number;
  minStock: number;
  itemType: 'OUT_OF_STOCK' | 'LOW_STOCK';
  dueEvery3Days: boolean;
}

interface ReconciledBatchItem {
  id: string;
  productId: string;
  productName: string;
  batchNumber: string;
  expiryDateStr: string;
  quantity: number;
  daysRemaining: number;
  itemType: 'EXPIRED_BATCH' | 'EXPIRING_BATCH';
  dueEvery3Days: boolean;
}

interface ReconciledOverdueCredit {
  id: string;
  dueEvery3Days: boolean;
}

interface DeferredOfflineEventRow {
  id: string;
  businessId: string;
  eventType: 'OFFLINE_VOID' | 'OFFLINE_RETURN' | 'OFFLINE_SHIFT_DISCREPANCY';
  entityId: string;
  occurredAt: Date;
  actorId: string | null;
  approvedById: string | null;
}

interface BusinessMorningSnapshot {
  businessId: string;
  businessName: string;
  organizationId: string | null;
  userPermissionsEnabled: boolean;
  outOfStock: ReconciledProductItem[];
  lowStock: ReconciledProductItem[];
  expiredBatches: ReconciledBatchItem[];
  expiringBatches: ReconciledBatchItem[];
  overdueCredits: ReconciledOverdueCredit[];
  creditsDueTomorrowCount: number;
  creditsDueTomorrowTotal: number;
  payablesDueSoonCount: number;
  payablesMinDays: number | null;
  deferredOfflineEvents: DeferredOfflineEventRow[];
}

const SPANISH_MONTHS = [
  'enero',
  'febrero',
  'marzo',
  'abril',
  'mayo',
  'junio',
  'julio',
  'agosto',
  'septiembre',
  'octubre',
  'noviembre',
  'diciembre',
];

const SPANISH_WEEKDAYS = [
  'domingo',
  'lunes',
  'martes',
  'miércoles',
  'jueves',
  'viernes',
  'sábado',
];

const STATE_UPSERT_CHUNK_SIZE = 1000;

/**
 * 300b + 424a (Etapa 2) - Tareas programadas de avisos push en zona horaria America/Managua.
 * - Reconciliación por lotes sin consultas por producto (escala a 5,000+ productos y 5,000+ lotes).
 * - Un solo aviso consolidado a las 8:00 AM por persona (no por sucursal), respetando
 *   frecuencia por persona, permisos por módulo, preferencias, channelVersion >= 2 y eventos offline >24 h.
 */
@Injectable()
export class PushSchedulerService {
  private readonly logger = new Logger(PushSchedulerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pushService: PushService,
    private readonly batchesService: BatchesService,
    private readonly reportsService: ReportsService,
  ) {}

  private formatMoney(amount: number): string {
    return Number(amount || 0).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  }

  private formatQty(val: number): string {
    const n = Number(val || 0);
    if (Number.isInteger(n)) return String(n);
    return Number(n.toFixed(3)).toString();
  }

  private formatProductList(names: string[]): string {
    const clean = names.map((n) => (n || '').trim()).filter(Boolean);
    if (clean.length === 0) return 'Revisá tu inventario.';
    if (clean.length === 1) return `${clean[0]}.`;
    if (clean.length === 2) return `${clean[0]} y ${clean[1]}.`;
    return `${clean[0]}, ${clean[1]} y ${clean.length - 2} más.`;
  }

  private formatBranchNames(names: string[]): string {
    const unique = Array.from(new Set(names.map((n) => (n || '').trim()).filter(Boolean)));
    if (unique.length === 0) return '';
    if (unique.length === 1) return unique[0];
    if (unique.length === 2) return `${unique[0]} y ${unique[1]}`;
    return `${unique[0]}, ${unique[1]} y ${unique.length - 2} más`;
  }

  private diffCalendarDays(fromDateStr: string, toDateStr: string): number {
    const [fy, fm, fd] = fromDateStr.split('-').map(Number);
    const [ty, tm, td] = toDateStr.split('-').map(Number);
    const fromMs = Date.UTC(fy, (fm || 1) - 1, fd || 1);
    const toMs = Date.UTC(ty, (tm || 1) - 1, td || 1);
    return Math.round((toMs - fromMs) / (1000 * 60 * 60 * 24));
  }

  private getDayOfWeekFromDateStr(dateStr: string): number {
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(Date.UTC(y, (m || 1) - 1, d || 1)).getUTCDay(); // 0=domingo, 1=lunes
  }

  private formatSpanishDayMonth(dateStr: string): string {
    const [, m, d] = dateStr.split('-').map(Number);
    const monthName = SPANISH_MONTHS[(m || 1) - 1] || '';
    return `${d} de ${monthName}`;
  }

  private formatDeferredEventWhen(occurredAt: Date, todayManagua: string): string {
    const evDateStr = formatDateInTimezone(occurredAt, DEFAULT_BUSINESS_TIMEZONE);
    const diff = this.diffCalendarDays(evDateStr, todayManagua);
    if (diff >= 1 && diff <= 7) {
      const dow = this.getDayOfWeekFromDateStr(evDateStr);
      return `del ${SPANISH_WEEKDAYS[dow]}`;
    }
    return `del ${this.formatSpanishDayMonth(evDateStr)}`;
  }

  private trackResult(
    summary: SchedulerRunSummary,
    category: PushCategory,
    res: { sent: number; failed: number; skipped: number | string },
  ): void {
    if (!summary.byCategory[category]) {
      summary.byCategory[category] = { sent: 0, failed: 0, skipped: 0 };
    }
    summary.byCategory[category].sent += res.sent || 0;
    summary.byCategory[category].failed += res.failed || 0;
    summary.byCategory[category].skipped +=
      typeof res.skipped === 'number' ? res.skipped : res.skipped ? 1 : 0;
  }

  /**
   * Itera negocios activos con POS en lotes de máximo 50.
   * Si se pasa targetBusinessIds (pruebas), procesa solo esos negocios.
   */
  private async iterateActivePosBusinesses(
    handler: (businessId: string) => Promise<void>,
    summary: SchedulerRunSummary,
    targetBusinessIds?: string[],
  ): Promise<void> {
    if (targetBusinessIds && targetBusinessIds.length > 0) {
      for (const businessId of targetBusinessIds) {
        try {
          await handler(businessId);
          summary.businessesProcessed++;
        } catch (err: any) {
          summary.errors++;
          this.logger.warn(
            `[PushSchedulerService] Error procesando negocio ${businessId}: ${err?.message || 'desconocido'}`,
          );
        }
      }
      return;
    }

    let cursorId: string | undefined = undefined;
    while (true) {
      const subs = await this.prisma.businessProductSubscription.findMany({
        where: {
          productType: BusinessProductType.POS,
          status: BusinessProductStatus.ACTIVE,
          business: { isActive: true },
        },
        select: { id: true, businessId: true },
        orderBy: { id: 'asc' },
        take: PUSH_BATCH_BUSINESSES_SIZE,
        ...(cursorId ? { skip: 1, cursor: { id: cursorId } } : {}),
      });

      if (subs.length === 0) break;

      for (const sub of subs) {
        try {
          await handler(sub.businessId);
          summary.businessesProcessed++;
        } catch (err: any) {
          summary.errors++;
          this.logger.warn(
            `[PushSchedulerService] Error procesando negocio ${sub.businessId}: ${err?.message || 'desconocido'}`,
          );
        }
      }

      if (subs.length < PUSH_BATCH_BUSINESSES_SIZE) break;
      cursorId = subs[subs.length - 1].id;
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // TAREA DIARIA 8:00 AM MANAGUA — CONSOLIDADO POR PERSONA (424a)
  // ═══════════════════════════════════════════════════════════════

  @Cron('0 8 * * *', { timeZone: DEFAULT_BUSINESS_TIMEZONE })
  async handleMorningCron(): Promise<void> {
    await this.runMorningAlerts(new Date());
  }

  async runMorningAlerts(
    referenceDate: Date = new Date(),
    targetBusinessIds?: string[],
  ): Promise<SchedulerRunSummary> {
    const summary: SchedulerRunSummary = {
      businessesProcessed: 0,
      usersNotified: 0,
      byCategory: {},
      errors: 0,
    };

    const lockRun = await withDedicatedTryAdvisoryLock(
      {
        lockId: PUSH_MORNING_CRON_LOCK_ID,
        jobName: 'PushSchedulerService.runMorningAlerts',
        logger: this.logger,
      },
      async () => {
        // 300f: retención de 60 días del historial de avisos bajo el mismo candado de las 8:00 AM
        await this.pushService.cleanupOldUserNotifications();

        const todayManagua = formatDateInTimezone(referenceDate, DEFAULT_BUSINESS_TIMEZONE);
        summary.dateManagua = todayManagua;

        const snapshotsByBusiness = new Map<string, BusinessMorningSnapshot>();
        const processedDeferredIds: string[] = [];
        const reconcileStartMs = Date.now();

        await this.iterateActivePosBusinesses(
          async (businessId) => {
            const snap = await this.reconcileBusinessReminders(
              businessId,
              referenceDate,
              todayManagua,
            );
            if (snap) {
              snapshotsByBusiness.set(businessId, snap);
              for (const ev of snap.deferredOfflineEvents) {
                processedDeferredIds.push(ev.id);
              }
            }
            // Aviso obligatorio de suscripción a 3 días (CUENTA_DISPOSITIVO) sigue independiente
            await this.checkSubscriptionDueIn3Days(businessId, referenceDate, summary);
          },
          summary,
          targetBusinessIds,
        );

        summary.reconcileDurationMs = Date.now() - reconcileStartMs;

        // 424a (Ajustes #10, #11, #13): un solo aviso consolidado por persona a través de todas sus sucursales
        if (snapshotsByBusiness.size > 0) {
          const usersNotified = await this.dispatchConsolidatedMorningDigests(
            snapshotsByBusiness,
            referenceDate,
            todayManagua,
            summary,
          );
          summary.usersNotified = usersNotified;
        }

        // Marcar eventos offline >24 h ya incluidos en el aviso de hoy para que NO se repitan cada 3 días
        if (processedDeferredIds.length > 0) {
          for (let i = 0; i < processedDeferredIds.length; i += STATE_UPSERT_CHUNK_SIZE) {
            const chunk = processedDeferredIds.slice(i, i + STATE_UPSERT_CHUNK_SIZE);
            await this.prisma.$executeRaw`
              UPDATE "pos_push_deferred_offline_events"
              SET "includedInDigestDate" = ${todayManagua}
              WHERE "id" = ANY(${chunk}::text[])
                AND "includedInDigestDate" IS NULL
            `;
          }
        }

        this.logger.log(
          `[PushSchedulerService] Tarea 8:00 AM (${todayManagua}) completada: negocios=${summary.businessesProcessed}, personas=${summary.usersNotified}, reconciliación=${summary.reconcileDurationMs}ms, errores=${summary.errors}`,
        );
        return summary;
      },
    );

    if (!lockRun.acquired) {
      summary.skipped = 'LOCK_HELD_BY_ANOTHER_INSTANCE';
      return summary;
    }

    return lockRun.result;
  }

  /**
   * 424a (Ajuste #12): Reconciliación por lotes en SQL para un negocio, sin consultas por producto ni por lote.
   */
  async reconcileBusinessReminders(
    businessId: string,
    referenceDate: Date,
    todayManagua: string,
  ): Promise<BusinessMorningSnapshot | null> {
    const biz = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        id: true,
        name: true,
        organizationId: true,
        isActive: true,
        userPermissionsEnabled: true,
      },
    });
    if (!biz || !biz.isActive) return null;

    const sixtyDaysAgo = new Date(referenceDate.getTime() - 60 * 24 * 60 * 60 * 1000);
    const plus30Str = addDaysToDateStr(todayManagua, 30);
    const todayStart = getStartOfDayInTimezone(todayManagua, DEFAULT_BUSINESS_TIMEZONE);
    const tomorrowStr = addDaysToDateStr(todayManagua, 1);
    const tomorrowStart = getStartOfDayInTimezone(tomorrowStr, DEFAULT_BUSINESS_TIMEZONE);
    const tomorrowEnd = getEndOfDayInTimezone(tomorrowStr, DEFAULT_BUSINESS_TIMEZONE);
    const next3DaysStr = addDaysToDateStr(todayManagua, 3);
    const next3DaysEndUtc = parseLocalDateToUtc(
      next3DaysStr,
      '23:59:59.999',
      DEFAULT_BUSINESS_TIMEZONE,
    );
    const todayStartUtc = parseLocalDateToUtc(
      todayManagua,
      '00:00:00.000',
      DEFAULT_BUSINESS_TIMEZONE,
    );

    type RawProductRow = {
      id: string;
      name: string;
      stock: number;
      minStock: number;
      itemType: 'OUT_OF_STOCK' | 'LOW_STOCK';
    };

    type RawBatchRow = {
      id: string;
      productId: string;
      productName: string;
      batchNumber: string;
      expiryDate: Date;
      quantity: number;
    };

    // Consultas en lote (5 queries totales por negocio, independientemente de si tiene 10 o 5,000 productos/lotes)
    const [productRows, batchRows, creditAccounts, payableAccounts, deferredRows] =
      await Promise.all([
        this.prisma.$queryRaw<RawProductRow[]>`
          WITH recent_sold AS (
            SELECT DISTINCT si."productId"
            FROM "pos_sale_items" si
            INNER JOIN "pos_sales" s ON s."id" = si."saleId"
            WHERE s."businessId" = ${businessId}
              AND s."status" NOT IN ('VOIDED', 'CANCELLED')
              AND s."createdAt" >= ${sixtyDaysAgo}
          )
          SELECT p."id", p."name", p."stock"::float8 AS "stock", p."minStock"::float8 AS "minStock",
                 CASE WHEN p."stock" <= 0 THEN 'OUT_OF_STOCK' ELSE 'LOW_STOCK' END AS "itemType"
          FROM "pos_products" p
          LEFT JOIN recent_sold rs ON rs."productId" = p."id"
          WHERE p."businessId" = ${businessId}
            AND p."isActive" = true
            AND p."trackStock" = true
            AND COALESCE(p."type", 'PRODUCT') = 'PRODUCT'
            AND (
              (p."stock" <= 0 AND (p."minStock" > 0 OR rs."productId" IS NOT NULL))
              OR (p."stock" > 0 AND p."minStock" > 0 AND p."stock" <= p."minStock")
            )
          ORDER BY p."stock" ASC, p."name" ASC
        `,
        this.prisma.$queryRaw<RawBatchRow[]>`
          SELECT b."id", b."productId", p."name" AS "productName", b."batchNumber",
                 b."expiryDate", b."quantity"::float8 AS "quantity"
          FROM "pos_product_batches" b
          INNER JOIN "pos_products" p
            ON p."id" = b."productId"
           AND p."isActive" = true
           AND p."trackStock" = true
          WHERE b."businessId" = ${businessId}
            AND b."quantity" > 0
            AND b."expiryDate" IS NOT NULL
            AND b."expiryDate" <= ${plus30Str}::date
          ORDER BY b."expiryDate" ASC, p."name" ASC
        `,
        this.prisma.creditAccount.findMany({
          where: {
            businessId,
            status: { notIn: [CreditAccountStatus.PAID, CreditAccountStatus.CANCELLED] },
            balance: { gt: 0 },
            OR: [
              { dueDate: { lte: tomorrowEnd } },
              {
                installments: {
                  some: {
                    status: {
                      in: [
                        CreditInstallmentStatus.PENDING,
                        CreditInstallmentStatus.PARTIALLY_PAID,
                        CreditInstallmentStatus.OVERDUE,
                      ],
                    },
                    dueDate: { lte: tomorrowEnd },
                  },
                },
              },
            ],
          },
          select: {
            id: true,
            balance: true,
            dueDate: true,
            installments: {
              where: {
                status: {
                  in: [
                    CreditInstallmentStatus.PENDING,
                    CreditInstallmentStatus.PARTIALLY_PAID,
                    CreditInstallmentStatus.OVERDUE,
                  ],
                },
                dueDate: { lte: tomorrowEnd },
              },
              select: { amount: true, paidAmount: true, dueDate: true },
            },
          },
        }),
        this.prisma.payableAccount.findMany({
          where: {
            businessId,
            status: { in: [PayableAccountStatus.PENDING, PayableAccountStatus.PARTIALLY_PAID] },
            balance: { gt: 0 },
          },
          select: { id: true, dueDate: true, balance: true },
        }),
        this.prisma.$queryRaw<DeferredOfflineEventRow[]>`
          SELECT "id", "businessId", "eventType", "entityId", "occurredAt", "actorId", "approvedById"
          FROM "pos_push_deferred_offline_events"
          WHERE "businessId" = ${businessId}
            AND "includedInDigestDate" IS NULL
          ORDER BY "occurredAt" ASC
        `,
      ]);

    // Clasificar lotes
    const parsedBatches = batchRows.map((b) => {
      const expiryDateStr = b.expiryDate.toISOString().slice(0, 10);
      const daysRemaining = this.diffCalendarDays(todayManagua, expiryDateStr);
      const itemType: 'EXPIRED_BATCH' | 'EXPIRING_BATCH' =
        daysRemaining < 0 ? 'EXPIRED_BATCH' : 'EXPIRING_BATCH';
      return {
        id: b.id,
        productId: b.productId,
        productName: b.productName,
        batchNumber: b.batchNumber,
        expiryDateStr,
        quantity: Number(b.quantity || 0),
        daysRemaining,
        itemType,
      };
    });

    // Clasificar créditos vencidos y por vencer mañana
    const overdueCreditMap = new Map<string, { id: string; daysOverdue: number }>();
    let creditsDueTomorrowCount = 0;
    let creditsDueTomorrowTotal = 0;

    for (const acc of creditAccounts) {
      let isOverdue = false;
      let earliestOverdueDateStr: string | null = null;
      let dueTomorrowAmt = 0;

      if (acc.installments.length > 0) {
        for (const inst of acc.installments) {
          const remaining = Math.max(0, Number(inst.amount) - Number(inst.paidAmount));
          if (remaining <= 0) continue;
          if (inst.dueDate < todayStart) {
            isOverdue = true;
            const dStr = formatDateInTimezone(inst.dueDate, DEFAULT_BUSINESS_TIMEZONE);
            if (!earliestOverdueDateStr || dStr < earliestOverdueDateStr) {
              earliestOverdueDateStr = dStr;
            }
          } else if (inst.dueDate >= tomorrowStart && inst.dueDate <= tomorrowEnd) {
            dueTomorrowAmt += remaining;
          }
        }
      } else {
        if (acc.dueDate < todayStart) {
          isOverdue = true;
          earliestOverdueDateStr = formatDateInTimezone(acc.dueDate, DEFAULT_BUSINESS_TIMEZONE);
        } else if (acc.dueDate >= tomorrowStart && acc.dueDate <= tomorrowEnd) {
          dueTomorrowAmt += Number(acc.balance);
        }
      }

      if (isOverdue && earliestOverdueDateStr) {
        const daysOverdue = Math.max(1, this.diffCalendarDays(earliestOverdueDateStr, todayManagua));
        overdueCreditMap.set(acc.id, { id: acc.id, daysOverdue });
      }
      if (dueTomorrowAmt > 0) {
        creditsDueTomorrowCount++;
        creditsDueTomorrowTotal += dueTomorrowAmt;
      }
    }

    // Clasificar pagos a proveedores próximos (0..3 días)
    let payablesDueSoonCount = 0;
    let payablesMinDays: number | null = null;
    for (const acc of payableAccounts) {
      if (Number(acc.balance) <= 0) continue;
      const dueStr = formatDateInTimezone(acc.dueDate, DEFAULT_BUSINESS_TIMEZONE);
      const dueStartUtc = parseLocalDateToUtc(dueStr, '00:00:00.000', DEFAULT_BUSINESS_TIMEZONE);
      if (dueStartUtc >= todayStartUtc && dueStartUtc <= next3DaysEndUtc) {
        const daysToDue = Math.round(
          (dueStartUtc.getTime() - todayStartUtc.getTime()) / (1000 * 60 * 60 * 24),
        );
        payablesDueSoonCount++;
        if (payablesMinDays === null || daysToDue < payablesMinDays) {
          payablesMinDays = daysToDue;
        }
      }
    }

    // Reconciliación masiva en pos_push_reminder_state (1 UPDATE para resueltos + chunks UNNEST para activos)
    const activeKeys: Array<{ itemType: ReminderItemType; entityId: string }> = [];
    for (const p of productRows) {
      activeKeys.push({ itemType: p.itemType, entityId: p.id });
    }
    for (const b of parsedBatches) {
      activeKeys.push({ itemType: b.itemType, entityId: b.id });
    }
    for (const c of overdueCreditMap.values()) {
      activeKeys.push({ itemType: 'OVERDUE_CREDIT', entityId: c.id });
    }

    if (activeKeys.length === 0) {
      await this.prisma.$executeRaw`
        UPDATE "pos_push_reminder_state"
        SET "resolvedAt" = ${referenceDate}, "updatedAt" = ${referenceDate}
        WHERE "businessId" = ${businessId}
          AND "resolvedAt" IS NULL
      `;
    } else {
      const allTypes = activeKeys.map((k) => k.itemType);
      const allEntities = activeKeys.map((k) => k.entityId);

      // 1) Marcar resueltos los que ya no están en el conjunto activo
      await this.prisma.$executeRaw`
        WITH active_keys("itemType", "entityId") AS (
          SELECT * FROM UNNEST(${allTypes}::text[], ${allEntities}::text[])
        )
        UPDATE "pos_push_reminder_state" s
        SET "resolvedAt" = ${referenceDate}, "updatedAt" = ${referenceDate}
        WHERE s."businessId" = ${businessId}
          AND s."resolvedAt" IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM active_keys a
            WHERE a."itemType" = s."itemType" AND a."entityId" = s."entityId"
          )
      `;

      // 2) Upsert en bloques de 1,000 filas (preserva firstDetectedAt si seguía abierto; resetea si se había resuelto)
      for (let i = 0; i < activeKeys.length; i += STATE_UPSERT_CHUNK_SIZE) {
        const chunk = activeKeys.slice(i, i + STATE_UPSERT_CHUNK_SIZE);
        const ids = chunk.map(() => crypto.randomUUID());
        const types = chunk.map((k) => k.itemType);
        const entities = chunk.map((k) => k.entityId);
        await this.prisma.$executeRaw`
          INSERT INTO "pos_push_reminder_state" (
            "id", "businessId", "itemType", "entityId", "firstDetectedAt", "lastMilestone", "resolvedAt", "updatedAt"
          )
          SELECT t.id, ${businessId}, t.item_type, t.entity_id, ${referenceDate}, NULL, NULL, ${referenceDate}
          FROM UNNEST(${ids}::text[], ${types}::text[], ${entities}::text[]) AS t(id, item_type, entity_id)
          ON CONFLICT ("businessId", "itemType", "entityId") DO UPDATE SET
            "firstDetectedAt" = CASE
              WHEN "pos_push_reminder_state"."resolvedAt" IS NOT NULL THEN EXCLUDED."firstDetectedAt"
              ELSE "pos_push_reminder_state"."firstDetectedAt"
            END,
            "lastMilestone" = CASE
              WHEN "pos_push_reminder_state"."resolvedAt" IS NOT NULL THEN NULL
              ELSE "pos_push_reminder_state"."lastMilestone"
            END,
            "resolvedAt" = NULL,
            "updatedAt" = ${referenceDate}
        `;
      }
    }

    // 3) Leer firstDetectedAt / lastMilestone en 1 sola consulta
    type StateRow = {
      itemType: string;
      entityId: string;
      firstDetectedAt: Date;
      lastMilestone: number | null;
    };
    const stateRows =
      activeKeys.length > 0
        ? await this.prisma.$queryRaw<StateRow[]>`
            SELECT "itemType", "entityId", "firstDetectedAt", "lastMilestone"
            FROM "pos_push_reminder_state"
            WHERE "businessId" = ${businessId}
              AND "resolvedAt" IS NULL
          `
        : [];
    const stateMap = new Map<string, StateRow>();
    for (const s of stateRows) {
      stateMap.set(`${s.itemType}:${s.entityId}`, s);
    }

    // Evaluar qué toca recordar hoy para frecuencia EVERY_3_DAYS usando firstDetectedAt (Ajuste #11)
    const outOfStock: ReconciledProductItem[] = [];
    const lowStock: ReconciledProductItem[] = [];

    for (const p of productRows) {
      const st = stateMap.get(`${p.itemType}:${p.id}`);
      const firstDateStr = st
        ? formatDateInTimezone(st.firstDetectedAt, DEFAULT_BUSINESS_TIMEZONE)
        : todayManagua;
      const daysSince = Math.max(0, this.diffCalendarDays(firstDateStr, todayManagua));
      const hadRealtimeDay0 = st?.lastMilestone !== null && st?.lastMilestone !== undefined;

      let dueEvery3Days = false;
      if (p.itemType === 'OUT_OF_STOCK') {
        if (hadRealtimeDay0) {
          // Ya salió aviso al momento en Día 0 → recordar al día siguiente (1) y luego cada 3 días (4, 7...)
          dueEvery3Days = daysSince >= 1 && (daysSince - 1) % 3 === 0;
        } else {
          // Preexistente o detectado por primera vez a las 8:00 AM → Día 0, 3, 6...
          dueEvery3Days = daysSince % 3 === 0;
        }
        outOfStock.push({ ...p, dueEvery3Days });
      } else {
        // LOW_STOCK: si ya salió aviso del momento (Día 0), recordar en Día 3, 6, 9...
        // Si era preexistente (lastMilestone = NULL), sale la primera vez (Día 0) y luego Día 3, 6, 9...
        if (hadRealtimeDay0) {
          dueEvery3Days = daysSince >= 3 && daysSince % 3 === 0;
        } else {
          dueEvery3Days = daysSince % 3 === 0;
        }
        lowStock.push({ ...p, dueEvery3Days });
      }
    }

    const expiredBatches: ReconciledBatchItem[] = [];
    const expiringBatches: ReconciledBatchItem[] = [];

    for (const b of parsedBatches) {
      const st = stateMap.get(`${b.itemType}:${b.id}`);
      const firstDateStr = st
        ? formatDateInTimezone(st.firstDetectedAt, DEFAULT_BUSINESS_TIMEZONE)
        : todayManagua;
      const daysSince = Math.max(0, this.diffCalendarDays(firstDateStr, todayManagua));
      const hadRealtimeDay0 = st?.lastMilestone !== null && st?.lastMilestone !== undefined;

      if (b.itemType === 'EXPIRED_BATCH') {
        const dueEvery3Days = hadRealtimeDay0
          ? daysSince >= 1 && (daysSince - 1) % 3 === 0
          : daysSince % 3 === 0;
        expiredBatches.push({ ...b, dueEvery3Days });
      } else {
        // Lote por vencer: 30, 15, 7 días y el día que vence (0); si es preexistente, también en Día 0 inicial
        const isMilestoneDay =
          b.daysRemaining === 30 ||
          b.daysRemaining === 15 ||
          b.daysRemaining === 7 ||
          b.daysRemaining === 0;
        const isInitialPreexisting = !hadRealtimeDay0 && daysSince === 0;
        expiringBatches.push({
          ...b,
          dueEvery3Days: isMilestoneDay || isInitialPreexisting,
        });
      }
    }

    const overdueCredits: ReconciledOverdueCredit[] = [];
    for (const c of overdueCreditMap.values()) {
      const st = stateMap.get(`OVERDUE_CREDIT:${c.id}`);
      const firstDateStr = st
        ? formatDateInTimezone(st.firstDetectedAt, DEFAULT_BUSINESS_TIMEZONE)
        : todayManagua;
      const daysSince = Math.max(0, this.diffCalendarDays(firstDateStr, todayManagua));
      const hadRealtimeDay0 = st?.lastMilestone !== null && st?.lastMilestone !== undefined;
      // Crédito vencido: a los 3 días y luego cada 7 días (3, 10, 17...), más Día 0 si ya llevaba >= 3 días vencido
      const dueEvery3Days =
        (daysSince >= 3 && (daysSince - 3) % 7 === 0) ||
        (!hadRealtimeDay0 && daysSince === 0 && c.daysOverdue >= 3);
      overdueCredits.push({ id: c.id, dueEvery3Days });
    }

    return {
      businessId: biz.id,
      businessName: (biz.name || '').trim(),
      organizationId: biz.organizationId || null,
      userPermissionsEnabled: Boolean(biz.userPermissionsEnabled),
      outOfStock,
      lowStock,
      expiredBatches,
      expiringBatches,
      overdueCredits,
      creditsDueTomorrowCount,
      creditsDueTomorrowTotal,
      payablesDueSoonCount,
      payablesMinDays,
      deferredOfflineEvents: deferredRows,
    };
  }

  /**
   * 424a (Ajustes #8, #10, #11, #13): construye y envía UN solo aviso matutino por persona
   * consolidando todas sus sucursales autorizadas y respetando frecuencia, permisos, preferencias y channelVersion.
   */
  private async dispatchConsolidatedMorningDigests(
    snapshotsByBusiness: Map<string, BusinessMorningSnapshot>,
    referenceDate: Date,
    todayManagua: string,
    summary: SchedulerRunSummary,
  ): Promise<number> {
    const businessIds = Array.from(snapshotsByBusiness.keys());
    const orgIds = Array.from(
      new Set(
        Array.from(snapshotsByBusiness.values())
          .map((s) => s.organizationId)
          .filter((id): id is string => Boolean(id)),
      ),
    );

    const managementRoles = [UserRole.ENCARGADO, UserRole.SUPERADMIN];

    // 1) Resolver todos los destinatarios de gestión para todos los negocios procesados en 3 consultas
    const [localUsers, assignedUsers, ownerUsers] = await Promise.all([
      this.prisma.$queryRaw<{ userId: string; businessId: string }[]>`
        SELECT "id" AS "userId", "businessId"
        FROM "users"
        WHERE "businessId" = ANY(${businessIds}::text[])
          AND "isActive" = true
          AND "role"::text = ANY(${managementRoles}::text[])
      `,
      this.prisma.$queryRaw<{ userId: string; businessId: string }[]>`
        SELECT u."id" AS "userId", uba."business_id" AS "businessId"
        FROM "user_business_access" uba
        INNER JOIN "users" u ON u."id" = uba."user_id" AND u."isActive" = true
        WHERE uba."business_id" = ANY(${businessIds}::text[])
          AND COALESCE(uba."role", u."role")::text = ANY(${managementRoles}::text[])
      `,
      orgIds.length > 0
        ? this.prisma.$queryRaw<{ userId: string; organizationId: string }[]>`
            SELECT u."id" AS "userId", oo."organization_id" AS "organizationId"
            FROM "organization_owners" oo
            INNER JOIN "users" u ON u."id" = oo."user_id" AND u."isActive" = true
            WHERE oo."organization_id" = ANY(${orgIds}::text[])
          `
        : Promise.resolve([] as { userId: string; organizationId: string }[]),
    ]);

    // Mapear userId -> { branches: Set<businessId>, ownerBranches: Set<businessId> }
    const userBranchesMap = new Map<
      string,
      { branches: Set<string>; ownerBranches: Set<string> }
    >();
    const ensureUserEntry = (uid: string) => {
      let entry = userBranchesMap.get(uid);
      if (!entry) {
        entry = { branches: new Set(), ownerBranches: new Set() };
        userBranchesMap.set(uid, entry);
      }
      return entry;
    };

    for (const r of localUsers) {
      if (snapshotsByBusiness.has(r.businessId)) {
        ensureUserEntry(r.userId).branches.add(r.businessId);
      }
    }
    for (const r of assignedUsers) {
      if (snapshotsByBusiness.has(r.businessId)) {
        ensureUserEntry(r.userId).branches.add(r.businessId);
      }
    }
    for (const r of ownerUsers) {
      for (const snap of snapshotsByBusiness.values()) {
        if (snap.organizationId === r.organizationId) {
          const entry = ensureUserEntry(r.userId);
          entry.branches.add(snap.businessId);
          entry.ownerBranches.add(snap.businessId);
        }
      }
    }

    const allUserIds = Array.from(userBranchesMap.keys());
    if (allUserIds.length === 0) return 0;

    // 2) Cargar en lote: entregas previas de hoy, configuración de frecuencia, preferencias, overrides de módulos y tokens móviles
    const [deliveredRows, settingsRows, prefRows, modulePermRows, tokenRows] =
      await Promise.all([
        this.prisma.$queryRaw<{ userId: string }[]>`
          SELECT "userId"
          FROM "pos_push_reminder_deliveries"
          WHERE "dateManagua" = ${todayManagua}
            AND "userId" = ANY(${allUserIds}::text[])
        `,
        this.prisma.$queryRaw<{ userId: string; reminderFrequency: string }[]>`
          SELECT "userId", "reminderFrequency"
          FROM "pos_push_user_settings"
          WHERE "userId" = ANY(${allUserIds}::text[])
        `,
        this.prisma.$queryRaw<{ userId: string; category: string; enabled: boolean }[]>`
          SELECT "userId", "category", "enabled"
          FROM "pos_push_preferences"
          WHERE "userId" = ANY(${allUserIds}::text[])
        `,
        this.prisma.userModulePermission.findMany({
          where: {
            businessId: { in: businessIds },
            userId: { in: allUserIds },
          },
          select: { userId: true, businessId: true, moduleOverrides: true },
        }),
        this.prisma.$queryRaw<
          { userId: string; businessId: string; channelVersion: number | null }[]
        >`
          SELECT t."userId", t."businessId", t."channelVersion"
          FROM "pos_push_tokens" t
          INNER JOIN "pos_devices" d
            ON d."businessId" = t."businessId"
           AND d."deviceId" = t."deviceId"
           AND d."category" = 'MOBILE'
           AND d."status" = 'ACTIVE'
          WHERE t."userId" = ANY(${allUserIds}::text[])
            AND t."isActive" = true
        `,
      ]);

    const alreadyDeliveredSet = new Set(deliveredRows.map((r) => r.userId));
    const freqMap = new Map<string, ReminderFrequency>();
    for (const s of settingsRows) {
      if ((REMINDER_FREQUENCIES as readonly string[]).includes(s.reminderFrequency)) {
        freqMap.set(s.userId, s.reminderFrequency as ReminderFrequency);
      }
    }

    const prefMap = new Map<string, boolean>();
    for (const p of prefRows) {
      prefMap.set(`${p.userId}:${p.category}`, Boolean(p.enabled));
    }

    const deniedModulesMap = new Map<string, Set<UserPermissionModuleKey>>();
    for (const mp of modulePermRows) {
      const overrides = sanitizeStoredOverrides(mp.moduleOverrides, null);
      const denied = new Set<UserPermissionModuleKey>();
      for (const [mod, lvl] of Object.entries(overrides.modules)) {
        if (lvl === 'NONE') denied.add(mod as UserPermissionModuleKey);
      }
      if (denied.size > 0) {
        deniedModulesMap.set(`${mp.userId}:${mp.businessId}`, denied);
      }
    }

    const userTokensMap = new Map<
      string,
      Array<{ businessId: string; channelVersion: number | null }>
    >();
    for (const t of tokenRows) {
      const arr = userTokensMap.get(t.userId);
      if (arr) arr.push(t);
      else userTokensMap.set(t.userId, [t]);
    }

    const isCategoryEnabledForUser = (userId: string, cat: PushCategory): boolean => {
      if (MANDATORY_PUSH_CATEGORIES.has(cat)) return true;
      const key = `${userId}:${cat}`;
      if (prefMap.has(key)) return prefMap.get(key) === true;
      return !DEFAULT_DISABLED_CATEGORIES.has(cat);
    };

    const isModuleAllowed = (
      userId: string,
      snap: BusinessMorningSnapshot,
      isOwnerOfBranch: boolean,
      mod: UserPermissionModuleKey,
    ): boolean => {
      if (isOwnerOfBranch || !snap.userPermissionsEnabled) return true;
      const denied = deniedModulesMap.get(`${userId}:${snap.businessId}`);
      return !denied?.has(mod);
    };

    const isMondayManagua = this.getDayOfWeekFromDateStr(todayManagua) === 1;
    let usersNotified = 0;

    for (const [userId, access] of userBranchesMap.entries()) {
      if (alreadyDeliveredSet.has(userId)) continue;

      const frequency = freqMap.get(userId) || DEFAULT_REMINDER_FREQUENCY;
      const userTokens = userTokensMap.get(userId) || [];
      const hasV2Token = userTokens.some(
        (t) => (t.channelVersion ?? 1) >= PUSH_CHANNEL_VERSION_V2,
      );
      const v1PairedBranches = new Set(
        userTokens
          .filter((t) => (t.channelVersion ?? 1) < PUSH_CHANNEL_VERSION_V2)
          .map((t) => t.businessId),
      );

      // Ajuste #8: si el usuario tiene SOLO teléfono v1 (app vieja), restringir a su sucursal vinculada
      const candidateBranchIds =
        !hasV2Token && v1PairedBranches.size > 0
          ? Array.from(access.branches).filter((bid) => v1PairedBranches.has(bid))
          : Array.from(access.branches);

      if (candidateBranchIds.length === 0) continue;

      const includeRepeatingToday =
        frequency === 'EVERY_3_DAYS' ||
        (frequency === 'WEEKLY_MONDAY' && isMondayManagua);
      const includeAllUnresolved = frequency === 'WEEKLY_MONDAY' && isMondayManagua;

      const aggOutOfStock: Array<ReconciledProductItem & { branchName: string; businessId: string }> = [];
      const aggLowStock: Array<ReconciledProductItem & { branchName: string; businessId: string }> = [];
      const aggExpiredBatches: Array<ReconciledBatchItem & { branchName: string; businessId: string }> = [];
      const aggExpiringBatches: Array<ReconciledBatchItem & { branchName: string; businessId: string }> = [];
      let aggOverdueCreditsCount = 0;
      let aggCreditsDueTomorrowCount = 0;
      let aggCreditsDueTomorrowTotal = 0;
      let aggPayablesDueSoonCount = 0;
      let aggPayablesMinDays: number | null = null;
      const aggDeferred: Array<DeferredOfflineEventRow & { branchName: string }> = [];
      const involvedBranchIds = new Set<string>();
      const involvedBranchNames: string[] = [];

      const markBranchInvolved = (snap: BusinessMorningSnapshot) => {
        if (!involvedBranchIds.has(snap.businessId)) {
          involvedBranchIds.add(snap.businessId);
          if (snap.businessName) involvedBranchNames.push(snap.businessName);
        }
      };

      const wantStock = isCategoryEnabledForUser(userId, PushCategory.STOCK_BAJO);
      const wantExpiring = isCategoryEnabledForUser(userId, PushCategory.POR_VENCER);
      const wantCreditOverdue = isCategoryEnabledForUser(userId, PushCategory.CREDITO_VENCIDO);
      const wantCreditSoon = isCategoryEnabledForUser(userId, PushCategory.CREDITO_POR_VENCER);
      const wantPayables = isCategoryEnabledForUser(userId, PushCategory.PAGO_PROVEEDOR_POR_VENCER);
      const wantCajaDescuadre = isCategoryEnabledForUser(userId, PushCategory.CAJA_DESCUADRE);
      const wantVentaAnulada = isCategoryEnabledForUser(userId, PushCategory.VENTA_ANULADA);

      for (const bid of candidateBranchIds) {
        const snap = snapshotsByBusiness.get(bid);
        if (!snap) continue;
        const isOwnerOfBranch = access.ownerBranches.has(bid);

        if (includeRepeatingToday) {
          if (wantStock && isModuleAllowed(userId, snap, isOwnerOfBranch, 'inventory')) {
            for (const p of snap.outOfStock) {
              if (includeAllUnresolved || p.dueEvery3Days) {
                aggOutOfStock.push({ ...p, branchName: snap.businessName, businessId: bid });
                markBranchInvolved(snap);
              }
            }
            for (const p of snap.lowStock) {
              if (includeAllUnresolved || p.dueEvery3Days) {
                aggLowStock.push({ ...p, branchName: snap.businessName, businessId: bid });
                markBranchInvolved(snap);
              }
            }
          }

          if (wantExpiring && isModuleAllowed(userId, snap, isOwnerOfBranch, 'inventory')) {
            for (const b of snap.expiredBatches) {
              if (includeAllUnresolved || b.dueEvery3Days) {
                aggExpiredBatches.push({ ...b, branchName: snap.businessName, businessId: bid });
                markBranchInvolved(snap);
              }
            }
            for (const b of snap.expiringBatches) {
              if (includeAllUnresolved || b.dueEvery3Days) {
                aggExpiringBatches.push({ ...b, branchName: snap.businessName, businessId: bid });
                markBranchInvolved(snap);
              }
            }
          }

          if (isModuleAllowed(userId, snap, isOwnerOfBranch, 'customers_credit')) {
            if (wantCreditOverdue) {
              const dueCreds = snap.overdueCredits.filter(
                (c) => includeAllUnresolved || c.dueEvery3Days,
              );
              if (dueCreds.length > 0) {
                aggOverdueCreditsCount += dueCreds.length;
                markBranchInvolved(snap);
              }
            }
            if (wantCreditSoon && snap.creditsDueTomorrowCount > 0) {
              aggCreditsDueTomorrowCount += snap.creditsDueTomorrowCount;
              aggCreditsDueTomorrowTotal += snap.creditsDueTomorrowTotal;
              markBranchInvolved(snap);
            }
          }

          if (
            wantPayables &&
            snap.payablesDueSoonCount > 0 &&
            isModuleAllowed(userId, snap, isOwnerOfBranch, 'purchases')
          ) {
            aggPayablesDueSoonCount += snap.payablesDueSoonCount;
            if (
              snap.payablesMinDays !== null &&
              (aggPayablesMinDays === null || snap.payablesMinDays < aggPayablesMinDays)
            ) {
              aggPayablesMinDays = snap.payablesMinDays;
            }
            markBranchInvolved(snap);
          }
        }

        // Ajuste #13: eventos offline >24 h salen UNA sola vez al día siguiente (incluso si frecuencia = NONE o WEEKLY_MONDAY)
        for (const ev of snap.deferredOfflineEvents) {
          if (ev.eventType === 'OFFLINE_SHIFT_DISCREPANCY') {
            if (
              wantCajaDescuadre &&
              isModuleAllowed(userId, snap, isOwnerOfBranch, 'cash_register')
            ) {
              aggDeferred.push({ ...ev, branchName: snap.businessName });
              markBranchInvolved(snap);
            }
          } else {
            if (
              wantVentaAnulada &&
              isModuleAllowed(userId, snap, isOwnerOfBranch, 'pos') &&
              ev.actorId !== userId &&
              ev.approvedById !== userId
            ) {
              aggDeferred.push({ ...ev, branchName: snap.businessName });
              markBranchInvolved(snap);
            }
          }
        }
      }

      // Si no hay nada que recordar hoy para esta persona, no sale nada
      const hasAnyRepeating =
        aggOutOfStock.length > 0 ||
        aggLowStock.length > 0 ||
        aggExpiredBatches.length > 0 ||
        aggExpiringBatches.length > 0 ||
        aggOverdueCreditsCount > 0 ||
        aggCreditsDueTomorrowCount > 0 ||
        aggPayablesDueSoonCount > 0;
      const hasAnyDeferred = aggDeferred.length > 0;
      if (!hasAnyRepeating && !hasAnyDeferred) continue;

      // Construir título y detalle único consolidado ordenado por urgencia (HACER #1, #4 + Ajustes #10 y #13)
      const built = this.buildConsolidatedMorningMessage({
        outOfStock: aggOutOfStock,
        lowStock: aggLowStock,
        expiredBatches: aggExpiredBatches,
        expiringBatches: aggExpiringBatches,
        overdueCreditsCount: aggOverdueCreditsCount,
        creditsDueTomorrowCount: aggCreditsDueTomorrowCount,
        creditsDueTomorrowTotal: aggCreditsDueTomorrowTotal,
        payablesDueSoonCount: aggPayablesDueSoonCount,
        payablesMinDays: aggPayablesMinDays,
        deferredOfflineEvents: aggDeferred,
        involvedBranchNames,
        todayManagua,
      });

      const primaryBusinessId =
        built.primaryBusinessId || Array.from(involvedBranchIds)[0] || candidateBranchIds[0];
      const isMultiBranchDigest = involvedBranchIds.size > 1;

      // Registrar entrega por persona ANTES/AL enviar para garantizar idempotencia si la tarea corre 2 veces
      const inserted = await this.prisma.$executeRaw`
        INSERT INTO "pos_push_reminder_deliveries" (
          "id", "userId", "dateManagua", "sentAt", "summaryJson"
        ) VALUES (
          ${crypto.randomUUID()}, ${userId}, ${todayManagua}, ${referenceDate},
          ${JSON.stringify({
            outOfStock: aggOutOfStock.length,
            lowStock: aggLowStock.length,
            expiredBatches: aggExpiredBatches.length,
            expiringBatches: aggExpiringBatches.length,
            overdueCredits: aggOverdueCreditsCount,
            creditsDueTomorrow: aggCreditsDueTomorrowCount,
            payablesDueSoon: aggPayablesDueSoonCount,
            deferredOffline: aggDeferred.length,
            branches: Array.from(involvedBranchIds),
          })}::jsonb
        )
        ON CONFLICT ("userId", "dateManagua") DO NOTHING
      `;
      if (Number(inserted) === 0) continue;

      const res = await this.pushService.send({
        businessId: primaryBusinessId,
        userIds: [userId],
        category: built.primaryCategory,
        title: built.title,
        body: built.body,
        data: {
          category: built.primaryCategory,
          screen: built.primaryScreen,
          id: todayManagua,
          scope: isMultiBranchDigest ? 'all' : 'branch',
        },
        dedupeKey: `morning_digest:${userId}:${todayManagua}`,
        dedupeWindowMinutes: 1440,
        skipBranchTitlePrefix: true,
        skipCategoryPreferenceCheck: true,
        ...(isMultiBranchDigest && hasV2Token
          ? { minChannelVersion: PUSH_CHANNEL_VERSION_V2 }
          : {}),
      });
      this.trackResult(summary, built.primaryCategory, res);
      usersNotified++;
    }

    return usersNotified;
  }

  private buildDeferredOfflineClause(
    events: Array<DeferredOfflineEventRow & { branchName: string }>,
    todayManagua: string,
    asStandalone: boolean,
  ): string {
    if (events.length === 0) return '';
    const shifts = events.filter((e) => e.eventType === 'OFFLINE_SHIFT_DISCREPANCY');
    const voids = events.filter((e) => e.eventType === 'OFFLINE_VOID');
    const returns = events.filter((e) => e.eventType === 'OFFLINE_RETURN');

    const parts: string[] = [];
    if (shifts.length > 0) {
      const when = this.formatDeferredEventWhen(shifts[0].occurredAt, todayManagua);
      parts.push(
        shifts.length === 1
          ? `1 cierre con descuadre ${when}`
          : `${shifts.length} cierres con descuadre (${when})`,
      );
    }
    if (voids.length > 0) {
      const when = this.formatDeferredEventWhen(voids[0].occurredAt, todayManagua);
      parts.push(
        voids.length === 1
          ? `1 anulación ${when}`
          : `${voids.length} anulaciones (${when})`,
      );
    }
    if (returns.length > 0) {
      const when = this.formatDeferredEventWhen(returns[0].occurredAt, todayManagua);
      parts.push(
        returns.length === 1
          ? `1 devolución ${when}`
          : `${returns.length} devoluciones (${when})`,
      );
    }

    const totalCount = events.length;
    const verb = totalCount === 1 ? 'se sincronizó' : 'se sincronizaron';
    const joined =
      parts.length === 1
        ? parts[0]
        : `${parts.slice(0, -1).join(', ')} y ${parts[parts.length - 1]}`;
    if (asStandalone) {
      return `${verb.charAt(0).toUpperCase()}${verb.slice(1)} ${joined}.`;
    }
    return `También ${verb} ${joined}.`;
  }

  private buildConsolidatedMorningMessage(params: {
    outOfStock: Array<ReconciledProductItem & { branchName: string; businessId: string }>;
    lowStock: Array<ReconciledProductItem & { branchName: string; businessId: string }>;
    expiredBatches: Array<ReconciledBatchItem & { branchName: string; businessId: string }>;
    expiringBatches: Array<ReconciledBatchItem & { branchName: string; businessId: string }>;
    overdueCreditsCount: number;
    creditsDueTomorrowCount: number;
    creditsDueTomorrowTotal: number;
    payablesDueSoonCount: number;
    payablesMinDays: number | null;
    deferredOfflineEvents: Array<DeferredOfflineEventRow & { branchName: string }>;
    involvedBranchNames: string[];
    todayManagua: string;
  }): {
    title: string;
    body: string;
    primaryCategory: PushCategory;
    primaryScreen: string;
    primaryBusinessId: string | null;
  } {
    const {
      outOfStock,
      lowStock,
      expiredBatches,
      expiringBatches,
      overdueCreditsCount,
      creditsDueTomorrowCount,
      creditsDueTomorrowTotal,
      payablesDueSoonCount,
      payablesMinDays,
      deferredOfflineEvents,
      involvedBranchNames,
      todayManagua,
    } = params;

    const multiBranchSuffix =
      involvedBranchNames.length > 1
        ? ` Sucursales: ${this.formatBranchNames(involvedBranchNames)}.`
        : '';

    type Section = {
      key: string;
      category: PushCategory;
      screen: string;
      businessId: string | null;
      singleTitle: string;
      singleBody: string;
      shortPhrase: string;
    };

    const sections: Section[] = [];

    if (outOfStock.length > 0) {
      const n = outOfStock.length;
      sections.push({
        key: 'out_of_stock',
        category: PushCategory.STOCK_BAJO,
        screen: 'inventory_alerts',
        businessId: outOfStock[0].businessId,
        singleTitle:
          n === 1 ? `Se acabó ${outOfStock[0].name}` : `Tenés ${n} productos agotados`,
        singleBody:
          n === 1
            ? 'Sin existencia. Revisá tu inventario.'
            : this.formatProductList(outOfStock.map((p) => p.name)),
        shortPhrase: n === 1 ? '1 producto agotado' : `${n} productos agotados`,
      });
    }

    if (expiredBatches.length > 0) {
      const n = expiredBatches.length;
      const first = expiredBatches[0];
      sections.push({
        key: 'expired_batches',
        category: PushCategory.POR_VENCER,
        screen: 'batches_expiring',
        businessId: first.businessId,
        singleTitle: n === 1 ? 'Tenés 1 lote vencido' : `Tenés ${n} lotes vencidos`,
        singleBody:
          n === 1
            ? `${first.productName}. Sacalo de la venta.`
            : `${first.productName} y ${n - 1} más. Sacalos de la venta.`,
        shortPhrase: n === 1 ? '1 lote vencido' : `${n} lotes vencidos`,
      });
    }

    if (lowStock.length > 0) {
      const n = lowStock.length;
      const first = lowStock[0];
      sections.push({
        key: 'low_stock',
        category: PushCategory.STOCK_BAJO,
        screen: 'inventory_alerts',
        businessId: first.businessId,
        singleTitle:
          n === 1 ? `Se está acabando ${first.name}` : `${n} productos por acabarse`,
        singleBody:
          n === 1
            ? `Quedan ${this.formatQty(first.stock)}. Tu mínimo es ${this.formatQty(first.minStock)}.`
            : this.formatProductList(lowStock.map((p) => p.name)),
        shortPhrase: n === 1 ? '1 por acabarse' : `${n} por acabarse`,
      });
    }

    if (expiringBatches.length > 0) {
      const n = expiringBatches.length;
      const sorted = [...expiringBatches].sort((a, b) => a.daysRemaining - b.daysRemaining);
      const first = sorted[0];
      const withinWeek = sorted.filter((b) => b.daysRemaining <= 7).length;
      const title =
        withinWeek > 0
          ? withinWeek === 1
            ? '1 lote vence esta semana'
            : `${withinWeek} lotes vencen esta semana`
          : n === 1
            ? '1 lote por vencer'
            : `${n} lotes por vencer`;
      sections.push({
        key: 'expiring_batches',
        category: PushCategory.POR_VENCER,
        screen: 'batches_expiring',
        businessId: first.businessId,
        singleTitle: title,
        singleBody: `El primero: ${first.productName}, el ${this.formatSpanishDayMonth(first.expiryDateStr)}.`,
        shortPhrase: n === 1 ? '1 lote por vencer' : `${n} lotes por vencer`,
      });
    }

    if (overdueCreditsCount > 0) {
      const n = overdueCreditsCount;
      sections.push({
        key: 'overdue_credits',
        category: PushCategory.CREDITO_VENCIDO,
        screen: 'credit_overdue',
        businessId: null,
        singleTitle: n === 1 ? 'Tenés 1 crédito vencido' : `Tenés ${n} créditos vencidos`,
        singleBody: 'Revisá tus cuentas por cobrar.',
        shortPhrase: n === 1 ? '1 crédito vencido' : `${n} créditos vencidos`,
      });
    }

    if (creditsDueTomorrowCount > 0) {
      const n = creditsDueTomorrowCount;
      sections.push({
        key: 'credits_due_tomorrow',
        category: PushCategory.CREDITO_POR_VENCER,
        screen: 'credit_accounts',
        businessId: null,
        singleTitle:
          n === 1
            ? '1 cuenta por cobrar vence mañana'
            : `${n} cuentas por cobrar vencen mañana`,
        singleBody: `Total por cobrar mañana: C$ ${this.formatMoney(creditsDueTomorrowTotal)}.`,
        shortPhrase: n === 1 ? '1 crédito vence mañana' : `${n} créditos vencen mañana`,
      });
    }

    if (payablesDueSoonCount > 0) {
      const n = payablesDueSoonCount;
      const whenText =
        payablesMinDays === 0
          ? 'hoy'
          : payablesMinDays === 1
            ? 'mañana'
            : `en ${payablesMinDays ?? 3} días`;
      sections.push({
        key: 'payables_due_soon',
        category: PushCategory.PAGO_PROVEEDOR_POR_VENCER,
        screen: 'payables',
        businessId: null,
        singleTitle:
          n === 1
            ? `1 pago a proveedor vence ${whenText}`
            : `${n} pagos a proveedores vencen ${whenText}`,
        singleBody: 'Revisá tus cuentas por pagar.',
        shortPhrase:
          n === 1
            ? `1 pago a proveedor (${whenText})`
            : `${n} pagos a proveedores (${whenText})`,
      });
    }

    // Caso 1: solo eventos offline >24 h diferidos (Ajuste #13)
    if (sections.length === 0 && deferredOfflineEvents.length > 0) {
      const firstEv = deferredOfflineEvents[0];
      const isShift = deferredOfflineEvents.some(
        (e) => e.eventType === 'OFFLINE_SHIFT_DISCREPANCY',
      );
      const body = `${this.buildDeferredOfflineClause(deferredOfflineEvents, todayManagua, true)}${multiBranchSuffix}`.trim();
      return {
        title: isShift ? 'Descuadre sincronizado' : 'Avisos sincronizados',
        body,
        primaryCategory: isShift ? PushCategory.CAJA_DESCUADRE : PushCategory.VENTA_ANULADA,
        primaryScreen: isShift ? 'cash_register_detail' : 'sales_detail',
        primaryBusinessId: firstEv.businessId,
      };
    }

    const primary = sections[0];
    const rest = sections.slice(1);
    const deferredClause = this.buildDeferredOfflineClause(
      deferredOfflineEvents,
      todayManagua,
      false,
    );

    // Caso 2: una sola sección y sin eventos diferidos → textos exactos de la tabla HACER #1
    if (rest.length === 0 && !deferredClause) {
      return {
        title: primary.singleTitle,
        body: `${primary.singleBody}${multiBranchSuffix}`.trim(),
        primaryCategory: primary.category,
        primaryScreen: primary.screen,
        primaryBusinessId: primary.businessId,
      };
    }

    // Caso 3: varias categorías juntas → consolidado HACER #4 ("Tenés 2 productos agotados. También 4 por acabarse y 1 lote vencido.")
    const bodyParts: string[] = [];
    if (rest.length > 0) {
      const phrases = rest.map((r) => r.shortPhrase);
      const joinedRest =
        phrases.length === 1
          ? phrases[0]
          : `${phrases.slice(0, -1).join(', ')} y ${phrases[phrases.length - 1]}`;
      bodyParts.push(`También ${joinedRest}.`);
    } else {
      bodyParts.push(primary.singleBody);
    }
    if (deferredClause) {
      bodyParts.push(deferredClause);
    }
    if (multiBranchSuffix) {
      bodyParts.push(multiBranchSuffix.trim());
    }

    return {
      title: primary.singleTitle,
      body: bodyParts.join(' '),
      primaryCategory: primary.category,
      primaryScreen: primary.screen,
      primaryBusinessId: primary.businessId,
    };
  }

  /**
   * #11 CUENTA_DISPOSITIVO (3 días antes del vencimiento de suscripción/módulo).
   */
  private async checkSubscriptionDueIn3Days(
    businessId: string,
    referenceDate: Date,
    summary: SchedulerRunSummary,
  ): Promise<void> {
    const coverage = await resolveBusinessCoverage(this.prisma, businessId, referenceDate);
    if (coverage.exemptFromBilling) {
      return;
    }
    if (coverage.daysUntilDue === 3 && coverage.coveredUntilStr) {
      const res = await this.pushService.send({
        businessId,
        roles: [UserRole.ENCARGADO, UserRole.SUPERADMIN],
        category: PushCategory.CUENTA_DISPOSITIVO,
        title: 'Tu suscripción vence pronto',
        body: 'Tu suscripción de NEXOL vence en 3 días. Contactá a NEXOL para renovarla.',
        data: {
          category: PushCategory.CUENTA_DISPOSITIVO,
          screen: 'subscription',
          id: coverage.coveredUntilStr,
        },
        dedupeKey: `module_due_3d:${businessId}:${coverage.coveredUntilStr}`,
        dedupeWindowMinutes: 60 * 24 * 7,
      });
      this.trackResult(summary, PushCategory.CUENTA_DISPOSITIVO, res);
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // TAREA DIARIA 20:00 (8:00 PM) MANAGUA — RESUMEN_DIA
  // ═══════════════════════════════════════════════════════════════

  @Cron('0 20 * * *', { timeZone: DEFAULT_BUSINESS_TIMEZONE })
  async handleEveningCron(): Promise<void> {
    await this.runEveningSummary(new Date());
  }

  async runEveningSummary(
    referenceDate: Date = new Date(),
    targetBusinessIds?: string[],
  ): Promise<SchedulerRunSummary> {
    const summary: SchedulerRunSummary = {
      businessesProcessed: 0,
      byCategory: {},
      errors: 0,
    };

    if (!this.pushService.isEnabled()) {
      summary.skipped = 'PUSH_DISABLED';
      return summary;
    }

    const lockRun = await withDedicatedTryAdvisoryLock(
      {
        lockId: PUSH_EVENING_CRON_LOCK_ID,
        jobName: 'PushSchedulerService.runEveningSummary',
        logger: this.logger,
      },
      async () => {
        const todayManagua = formatDateInTimezone(referenceDate, DEFAULT_BUSINESS_TIMEZONE);
        summary.dateManagua = todayManagua;

        await this.iterateActivePosBusinesses(
          async (businessId) => {
            // Reutiliza los mismos números del reporte oficial del API (ReportsService.getSalesSummary)
            const report = await this.reportsService.getSalesSummary(
              businessId,
              undefined,
              todayManagua,
              todayManagua,
            );
            const totalSales = Number(report?.totalSales || 0);
            const totalRevenue = Number(report?.totalRevenue || 0);

            const salesLabel = totalSales === 1 ? 'venta' : 'ventas';
            const body = `Hoy: C$ ${this.formatMoney(totalRevenue)} en ${totalSales} ${salesLabel}`;

            const res = await this.pushService.send({
              businessId,
              roles: [UserRole.ENCARGADO, UserRole.SUPERADMIN],
              category: PushCategory.RESUMEN_DIA,
              title: 'Resumen del día',
              body,
              data: {
                category: PushCategory.RESUMEN_DIA,
                screen: 'reports_daily',
                id: todayManagua,
              },
              dedupeKey: `resumen_dia:${businessId}:${todayManagua}`,
              dedupeWindowMinutes: 1440,
            });
            this.trackResult(summary, PushCategory.RESUMEN_DIA, res);
          },
          summary,
          targetBusinessIds,
        );

        this.logger.log(
          `[PushSchedulerService] Resumen diario 20:00 (${todayManagua}) completado: negocios=${summary.businessesProcessed}, errores=${summary.errors}`,
        );
        return summary;
      },
    );

    if (!lockRun.acquired) {
      summary.skipped = 'LOCK_HELD_BY_ANOTHER_INSTANCE';
      return summary;
    }

    return lockRun.result;
  }
}
