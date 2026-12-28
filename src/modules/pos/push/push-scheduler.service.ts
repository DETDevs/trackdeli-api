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
import {
  getManaguaDateParts,
  resolveBusinessCoverage,
} from '../../superadmin/utils/membership-billing.util';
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
  ALL_PUSH_CATEGORIES,
  DEFAULT_DISABLED_CATEGORIES,
  DEFAULT_REMINDER_FREQUENCY,
  MANDATORY_PUSH_CATEGORIES,
  MORNING_REMINDER_SCHEDULE_KEYS,
  PUSH_BATCH_BUSINESSES_SIZE,
  PUSH_CHANNEL_VERSION_V2,
  PUSH_SCHEDULED_TICK_LOCK_ID,
  PushCategory,
  REMINDER_FREQUENCIES,
  ReminderFrequency,
  ScheduledAlertFrequency,
  ScheduledAlertKey,
} from './push.constants';
import { withDedicatedTryAdvisoryLock } from '../../../common/utils/advisory-lock.util';
import { computeCashRegisterStaleInfo } from '../cash-register/cash-register-platform.util';
import { PushService } from './push.service';

export interface SchedulerRunSummary {
  skipped?: string;
  dateManagua?: string;
  slotTime?: string;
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
  firstDetectedDateStr: string;
  hadRealtimeDay0: boolean;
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
  firstDetectedDateStr: string;
  hadRealtimeDay0: boolean;
}

interface ReconciledOverdueCredit {
  id: string;
  daysOverdue: number;
  firstDetectedDateStr: string;
  hadRealtimeDay0: boolean;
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

interface DailySummaryBusinessData {
  businessId: string;
  businessName: string;
  totalSales: number;
  totalRevenue: number;
}

interface StaleCashShiftItem {
  id: string;
  businessId: string;
  businessName: string;
  openedAt: Date;
  deviceName: string | null;
  cashierName: string | null;
}

interface UserScheduleDbRow {
  userId: string;
  scheduleKey: string;
  frequency: string;
  daysOfWeek: number[];
  timeOfDay: string;
  updatedAt: Date;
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
const MORNING_SCHEDULE_KEY_SET = new Set<ScheduledAlertKey>(
  MORNING_REMINDER_SCHEDULE_KEYS,
);
const ALL_CATEGORIES_SET: ReadonlySet<PushCategory> = new Set(ALL_PUSH_CATEGORIES);

/**
 * 300b + 424a + 430a - Motor programado de avisos push cada 30 minutos (America/Managua).
 * - Cada usuario configura por aviso: frecuencia (DAILY | EVERY_3_DAYS | WEEKLY | NONE),
 *   días de la semana (1=lunes..7=domingo) y hora en intervalos de 30 minutos.
 * - Avisos que coinciden a la misma hora salen consolidados en un solo push por persona.
 * - Sin duplicados entre múltiples instancias (pg_try_advisory_lock) ni tras reinicios
 *   (pos_push_schedule_deliveries UNIQUE(userId, scheduleKey, dateManagua) + ventana de recuperación de 1 slot).
 * - Respeta pos_push_reminder_state y pos_push_reminder_deliveries existentes (sin ráfaga al publicar).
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

  /**
   * 0 = domingo .. 6 = sábado
   */
  private getDayOfWeekFromDateStr(dateStr: string): number {
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(Date.UTC(y, (m || 1) - 1, d || 1)).getUTCDay();
  }

  /**
   * Convención ISO-8601 usada en daysOfWeek: 1 = lunes .. 7 = domingo
   */
  private getIsoDayOfWeek(dateStr: string): number {
    const dow = this.getDayOfWeekFromDateStr(dateStr);
    return dow === 0 ? 7 : dow;
  }

  private nextMarkedOnOrAfter(dateStr: string, daysSet: ReadonlySet<number>): string {
    let cur = dateStr;
    for (let i = 0; i < 7; i++) {
      if (daysSet.has(this.getIsoDayOfWeek(cur))) return cur;
      cur = addDaysToDateStr(cur, 1);
    }
    return dateStr;
  }

  private prevMarkedOnOrBefore(dateStr: string, daysSet: ReadonlySet<number>): string {
    let cur = dateStr;
    for (let i = 0; i < 7; i++) {
      if (daysSet.has(this.getIsoDayOfWeek(cur))) return cur;
      cur = addDaysToDateStr(cur, -1);
    }
    return dateStr;
  }

  private resolveSlotTimes(referenceDate: Date): {
    todayManagua: string;
    currentSlot: string;
    prevSlot: string | null;
    prevSlotUtc: Date | null;
  } {
    const todayManagua = formatDateInTimezone(referenceDate, DEFAULT_BUSINESS_TIMEZONE);
    const parts = getManaguaDateParts(referenceDate);
    const slotMin = parts.minute < 30 ? 0 : 30;
    const totalMin = parts.hour * 60 + slotMin;
    const currentSlot = `${String(parts.hour).padStart(2, '0')}:${String(slotMin).padStart(2, '0')}`;

    let prevSlot: string | null = null;
    let prevSlotUtc: Date | null = null;
    if (totalMin >= 30) {
      const prevTotal = totalMin - 30;
      const pH = Math.floor(prevTotal / 60);
      const pM = prevTotal % 60;
      prevSlot = `${String(pH).padStart(2, '0')}:${String(pM).padStart(2, '0')}`;
      prevSlotUtc = parseLocalDateToUtc(
        todayManagua,
        `${prevSlot}:00.000`,
        DEFAULT_BUSINESS_TIMEZONE,
      );
    }

    return { todayManagua, currentSlot, prevSlot, prevSlotUtc };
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
   * 430a (#3, #4 y HACER #3): calcula si un elemento persistente toca hoy para un usuario,
   * respetando su firstDetectedAt individual y desplazando al siguiente día marcado cuando cae en día desmarcado.
   */
  private isPersistentItemDueToday(params: {
    itemType: 'OUT_OF_STOCK' | 'LOW_STOCK' | 'EXPIRED_BATCH' | 'OVERDUE_CREDIT';
    firstDateStr: string;
    hadRealtimeDay0: boolean;
    todayManagua: string;
    frequency: ScheduledAlertFrequency;
    daysSet: ReadonlySet<number>;
    daysOverdue?: number;
    memo?: Map<string, boolean>;
  }): boolean {
    const {
      itemType,
      firstDateStr,
      hadRealtimeDay0,
      todayManagua,
      frequency,
      daysSet,
      daysOverdue,
      memo,
    } = params;

    if (frequency === 'NONE' || daysSet.size === 0) return false;
    if (!daysSet.has(this.getIsoDayOfWeek(todayManagua))) return false;

    const daysSince = this.diffCalendarDays(firstDateStr, todayManagua);
    if (daysSince < 0) return false;

    if (frequency === 'DAILY') {
      // Si acaba de salir aviso en tiempo real hoy mismo (Día 0), no duplicar en el mismo día
      if (hadRealtimeDay0 && daysSince === 0) return false;
      return true;
    }

    const step = frequency === 'WEEKLY' ? 7 : 3;
    let firstOffset = 0;
    if (itemType === 'OUT_OF_STOCK' || itemType === 'EXPIRED_BATCH') {
      firstOffset = hadRealtimeDay0 ? 1 : 0;
    } else if (itemType === 'LOW_STOCK') {
      firstOffset = hadRealtimeDay0 ? 3 : 0;
    } else if (itemType === 'OVERDUE_CREDIT') {
      const daysOverdueAtDetection = (daysOverdue ?? 0) - daysSince;
      firstOffset = !hadRealtimeDay0 && daysOverdueAtDetection >= 3 ? 0 : 3;
    }

    if (daysSince < firstOffset) return false;

    // Caso rápido: los 7 días marcados (default) → aritmética O(1) idéntica al 424a
    if (daysSet.size === 7) {
      return (daysSince - firstOffset) % step === 0;
    }

    const memoKey = `${itemType}:${firstDateStr}:${firstOffset}:${step}`;
    if (memo?.has(memoKey)) return memo.get(memoKey)!;

    // Si un ciclo cae en un día no marcado, sale el siguiente día marcado y el siguiente ciclo corre desde ahí
    const firstNominal = addDaysToDateStr(firstDateStr, firstOffset);
    let cur = this.nextMarkedOnOrAfter(firstNominal, daysSet);
    let safety = 0;
    while (cur < todayManagua && safety < 1000) {
      cur = this.nextMarkedOnOrAfter(addDaysToDateStr(cur, step), daysSet);
      safety++;
    }
    const due = cur === todayManagua;
    memo?.set(memoKey, due);
    return due;
  }

  /**
   * 430a (HACER #5): Lotes por vencer con hitos 30, 15, 7 y 0 días.
   * - Hitos 30, 15, 7: si cae en un día no marcado, sale el siguiente día marcado (<= vencimiento).
   * - Hito 0 (día de vencimiento): NO se atrasa; sale el último día marcado anterior.
   */
  private isExpiringBatchDueToday(params: {
    expiryDateStr: string;
    firstDateStr: string;
    hadRealtimeDay0: boolean;
    todayManagua: string;
    frequency: ScheduledAlertFrequency;
    daysSet: ReadonlySet<number>;
  }): boolean {
    const {
      expiryDateStr,
      firstDateStr,
      hadRealtimeDay0,
      todayManagua,
      frequency,
      daysSet,
    } = params;

    if (frequency === 'NONE' || daysSet.size === 0) return false;
    if (!daysSet.has(this.getIsoDayOfWeek(todayManagua))) return false;
    if (todayManagua > expiryDateStr) return false;

    // Hitos 30, 15 y 7 días antes del vencimiento (si cae en no marcado → siguiente marcado)
    for (const milestone of [30, 15, 7]) {
      const target = addDaysToDateStr(expiryDateStr, -milestone);
      const effective = this.nextMarkedOnOrAfter(target, daysSet);
      if (effective <= expiryDateStr && effective === todayManagua) {
        return true;
      }
    }

    // Hito 0 (día del vencimiento): si cae en no marcado → último día marcado ANTES
    const expiryEffective = this.prevMarkedOnOrBefore(expiryDateStr, daysSet);
    if (expiryEffective === todayManagua) {
      return true;
    }

    // Lote preexistente detectado por primera vez
    if (!hadRealtimeDay0) {
      const initialEffective = this.nextMarkedOnOrAfter(firstDateStr, daysSet);
      if (initialEffective <= expiryDateStr && initialEffective === todayManagua) {
        return true;
      }
    }

    return false;
  }

  private isNonPersistentKeyDueToday(
    todayManagua: string,
    frequency: ScheduledAlertFrequency,
    daysSet: ReadonlySet<number>,
    lastSentDateStr?: string | null,
  ): boolean {
    if (frequency === 'NONE' || daysSet.size === 0) return false;
    if (!daysSet.has(this.getIsoDayOfWeek(todayManagua))) return false;
    if (frequency === 'DAILY') return true;
    const step = frequency === 'WEEKLY' ? 7 : 3;
    if (!lastSentDateStr) return true;
    return this.diffCalendarDays(lastSentDateStr, todayManagua) >= step;
  }

  /**
   * Itera negocios activos con POS en lotes de máximo 50.
   * Si se pasa targetBusinessIds, procesa solo esos negocios.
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
  // CRON UNIFICADO CADA 30 MINUTOS (America/Managua) — 430a
  // ═══════════════════════════════════════════════════════════════

  @Cron('0,30 * * * *', { timeZone: DEFAULT_BUSINESS_TIMEZONE })
  async handleScheduledTickCron(): Promise<void> {
    await this.runScheduledAlerts(new Date());
  }

  /**
   * Wrapper retrocompatible: corre el slot de las 08:00 Managua de la fecha dada.
   */
  async runMorningAlerts(
    referenceDate: Date = new Date(),
    targetBusinessIds?: string[],
  ): Promise<SchedulerRunSummary> {
    const dateStr = formatDateInTimezone(referenceDate, DEFAULT_BUSINESS_TIMEZONE);
    const eightAmUtc = parseLocalDateToUtc(
      dateStr,
      '08:00:00.000',
      DEFAULT_BUSINESS_TIMEZONE,
    );
    return this.runScheduledAlerts(eightAmUtc, targetBusinessIds);
  }

  /**
   * Wrapper retrocompatible: corre el slot de las 20:00 Managua de la fecha dada.
   */
  async runEveningSummary(
    referenceDate: Date = new Date(),
    targetBusinessIds?: string[],
  ): Promise<SchedulerRunSummary> {
    const dateStr = formatDateInTimezone(referenceDate, DEFAULT_BUSINESS_TIMEZONE);
    const eightPmUtc = parseLocalDateToUtc(
      dateStr,
      '20:00:00.000',
      DEFAULT_BUSINESS_TIMEZONE,
    );
    return this.runScheduledAlerts(eightPmUtc, targetBusinessIds);
  }

  /**
   * 430a: Ejecuta un tick de 30 minutos para la fecha/hora indicada en America/Managua.
   * Seguro con múltiples instancias (pg_try_advisory_lock) y tras reinicios (pos_push_schedule_deliveries).
   */
  async runScheduledAlerts(
    referenceDate: Date = new Date(),
    targetBusinessIds?: string[],
  ): Promise<SchedulerRunSummary> {
    const { todayManagua, currentSlot, prevSlot, prevSlotUtc } =
      this.resolveSlotTimes(referenceDate);

    const summary: SchedulerRunSummary = {
      dateManagua: todayManagua,
      slotTime: currentSlot,
      businessesProcessed: 0,
      usersNotified: 0,
      byCategory: {},
      errors: 0,
    };

    const lockRun = await withDedicatedTryAdvisoryLock(
      {
        lockId: PUSH_SCHEDULED_TICK_LOCK_ID,
        jobName: 'PushSchedulerService.runScheduledAlerts',
        logger: this.logger,
      },
      async () => {
        const activeSlots = prevSlot ? [currentSlot, prevSlot] : [currentSlot];
        const includesDefaultMorning = activeSlots.includes('08:00');
        const includesDefaultStaleCash = activeSlots.includes('10:00');
        const includesDefaultEvening = activeSlots.includes('20:00');

        // 1) Consulta liviana: detectar si hay horarios personalizados en este slot (o el anterior por recuperación)
        const matchingCustomRows = await this.prisma.$queryRaw<
          { userId: string; scheduleKey: string; timeOfDay: string; updatedAt: Date }[]
        >`
          SELECT "userId", "scheduleKey", "timeOfDay", "updatedAt"
          FROM "pos_push_user_schedules"
          WHERE "frequency" <> 'NONE'
            AND "timeOfDay" = ANY(${activeSlots}::text[])
        `;

        const eligibleCustomRows = matchingCustomRows.filter((r) => {
          if (r.timeOfDay === currentSlot) return true;
          if (prevSlot && r.timeOfDay === prevSlot && prevSlotUtc) {
            return r.updatedAt.getTime() <= prevSlotUtc.getTime();
          }
          return false;
        });

        const hasCustomMorningTypeInSlot = eligibleCustomRows.some((r) =>
          MORNING_SCHEDULE_KEY_SET.has(r.scheduleKey as ScheduledAlertKey),
        );
        const hasCustomStaleCashInSlot = eligibleCustomRows.some(
          (r) => r.scheduleKey === 'STALE_CASH_REGISTER',
        );
        const hasAnyWork =
          includesDefaultMorning ||
          includesDefaultStaleCash ||
          includesDefaultEvening ||
          eligibleCustomRows.length > 0;

        if (!hasAnyWork) {
          return summary;
        }

        // 2) Mantenimiento diario una sola vez al día en el slot 08:00 (o recuperación 08:30)
        let ranDailyMaintenanceNow = false;
        if (includesDefaultMorning) {
          const claimedMaint = await this.prisma.$executeRaw`
            INSERT INTO "pos_push_schedule_deliveries" (
              "id", "userId", "scheduleKey", "dateManagua", "slotTime", "sentAt"
            ) VALUES (
              ${crypto.randomUUID()}, '__SYSTEM__', 'DAILY_MAINTENANCE',
              ${todayManagua}, ${currentSlot}, ${referenceDate}
            )
            ON CONFLICT ("userId", "scheduleKey", "dateManagua") DO NOTHING
          `;
          if (Number(claimedMaint) > 0) {
            ranDailyMaintenanceNow = true;
            await this.pushService.cleanupOldUserNotifications();
          }
        }

        // 3) Determinar qué negocios hay que procesar en este slot (eficiencia)
        let scopedBusinessIds: string[] | undefined = targetBusinessIds;
        if (
          !scopedBusinessIds &&
          !includesDefaultMorning &&
          !includesDefaultStaleCash &&
          !includesDefaultEvening
        ) {
          const customUserIds = Array.from(
            new Set(eligibleCustomRows.map((r) => r.userId)),
          );
          if (customUserIds.length === 0) return summary;
          scopedBusinessIds = await this.resolveActivePosBusinessIdsForUsers(customUserIds);
          if (scopedBusinessIds.length === 0) return summary;
        }

        const needFullReconciliation =
          includesDefaultMorning || hasCustomMorningTypeInSlot;
        const needStaleCashCheck =
          includesDefaultStaleCash || hasCustomStaleCashInSlot;

        const snapshotsByBusiness = new Map<string, BusinessMorningSnapshot>();
        const staleShiftsByBusiness = new Map<string, StaleCashShiftItem[]>();
        const businessMetaById = new Map<
          string,
          {
            businessId: string;
            businessName: string;
            organizationId: string | null;
            userPermissionsEnabled: boolean;
          }
        >();

        const reconcileStartMs = Date.now();
        await this.iterateActivePosBusinesses(
          async (businessId) => {
            if (needFullReconciliation) {
              const snap = await this.reconcileBusinessReminders(
                businessId,
                referenceDate,
                todayManagua,
              );
              if (snap) {
                snapshotsByBusiness.set(businessId, snap);
                businessMetaById.set(businessId, {
                  businessId: snap.businessId,
                  businessName: snap.businessName,
                  organizationId: snap.organizationId,
                  userPermissionsEnabled: snap.userPermissionsEnabled,
                });
              }
            } else {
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
              if (biz?.isActive) {
                businessMetaById.set(biz.id, {
                  businessId: biz.id,
                  businessName: (biz.name || '').trim(),
                  organizationId: biz.organizationId || null,
                  userPermissionsEnabled: Boolean(biz.userPermissionsEnabled),
                });
              }
            }

            if (needStaleCashCheck && businessMetaById.has(businessId)) {
              const meta = businessMetaById.get(businessId)!;
              const staleShifts = await this.findStaleOpenShiftsForBusiness(
                businessId,
                meta.businessName,
                referenceDate,
              );
              if (staleShifts.length > 0) {
                staleShiftsByBusiness.set(businessId, staleShifts);
              }
            }

            // Aviso obligatorio de suscripción a 3 días (CUENTA_DISPOSITIVO) una vez en la mañana
            if (ranDailyMaintenanceNow) {
              await this.checkSubscriptionDueIn3Days(businessId, referenceDate, summary);
            }
          },
          summary,
          scopedBusinessIds,
        );
        summary.reconcileDurationMs = Date.now() - reconcileStartMs;

        if (businessMetaById.size === 0) {
          return summary;
        }

        // 4) Evaluar por persona y despachar avisos programados en este slot
        const { usersNotified, consumedDeferredIds } =
          await this.dispatchScheduledDigestsForSlot({
            businessMetaById,
            snapshotsByBusiness,
            staleShiftsByBusiness,
            referenceDate,
            todayManagua,
            currentSlot,
            prevSlot,
            prevSlotUtc,
            summary,
          });
        summary.usersNotified = usersNotified;

        // 5) Marcar eventos offline >24 h ya incluidos en el slot de las 08:00 para que no se repitan
        if (consumedDeferredIds.length > 0) {
          const uniqueDeferred = Array.from(new Set(consumedDeferredIds));
          for (let i = 0; i < uniqueDeferred.length; i += STATE_UPSERT_CHUNK_SIZE) {
            const chunk = uniqueDeferred.slice(i, i + STATE_UPSERT_CHUNK_SIZE);
            await this.prisma.$executeRaw`
              UPDATE "pos_push_deferred_offline_events"
              SET "includedInDigestDate" = ${todayManagua}
              WHERE "id" = ANY(${chunk}::text[])
                AND "includedInDigestDate" IS NULL
            `;
          }
        }

        if (
          summary.usersNotified > 0 ||
          includesDefaultMorning ||
          includesDefaultStaleCash ||
          includesDefaultEvening
        ) {
          this.logger.log(
            `[PushSchedulerService] Tick ${todayManagua} ${currentSlot} completado: negocios=${summary.businessesProcessed}, personas=${summary.usersNotified}, reconciliación=${summary.reconcileDurationMs}ms, errores=${summary.errors}`,
          );
        }
        return summary;
      },
    );

    if (!lockRun.acquired) {
      summary.skipped = 'LOCK_HELD_BY_ANOTHER_INSTANCE';
      return summary;
    }

    return lockRun.result;
  }

  private async resolveActivePosBusinessIdsForUsers(
    userIds: string[],
  ): Promise<string[]> {
    if (userIds.length === 0) return [];
    const [directRows, accessRows, ownerRows] = await Promise.all([
      this.prisma.$queryRaw<{ businessId: string }[]>`
        SELECT DISTINCT u."businessId"
        FROM "users" u
        INNER JOIN "business_product_subscriptions" s
          ON s."businessId" = u."businessId"
         AND s."productType" = 'POS'
         AND s."status" = 'ACTIVE'
        INNER JOIN "businesses" b ON b."id" = u."businessId" AND b."isActive" = true
        WHERE u."id" = ANY(${userIds}::text[])
          AND u."isActive" = true
          AND u."businessId" IS NOT NULL
      `,
      this.prisma.$queryRaw<{ businessId: string }[]>`
        SELECT DISTINCT uba."business_id" AS "businessId"
        FROM "user_business_access" uba
        INNER JOIN "business_product_subscriptions" s
          ON s."businessId" = uba."business_id"
         AND s."productType" = 'POS'
         AND s."status" = 'ACTIVE'
        INNER JOIN "businesses" b ON b."id" = uba."business_id" AND b."isActive" = true
        WHERE uba."user_id" = ANY(${userIds}::text[])
      `,
      this.prisma.$queryRaw<{ businessId: string }[]>`
        SELECT DISTINCT b."id" AS "businessId"
        FROM "organization_owners" oo
        INNER JOIN "businesses" b
          ON b."organization_id" = oo."organization_id"
         AND b."isActive" = true
        INNER JOIN "business_product_subscriptions" s
          ON s."businessId" = b."id"
         AND s."productType" = 'POS'
         AND s."status" = 'ACTIVE'
        WHERE oo."user_id" = ANY(${userIds}::text[])
      `,
    ]);

    const ids = new Set<string>();
    for (const r of directRows) if (r.businessId) ids.add(r.businessId);
    for (const r of accessRows) if (r.businessId) ids.add(r.businessId);
    for (const r of ownerRows) if (r.businessId) ids.add(r.businessId);
    return Array.from(ids);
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
        const daysOverdue = Math.max(
          1,
          this.diffCalendarDays(earliestOverdueDateStr, todayManagua),
        );
        overdueCreditMap.set(acc.id, { id: acc.id, daysOverdue });
      }
      if (dueTomorrowAmt > 0) {
        creditsDueTomorrowCount++;
        creditsDueTomorrowTotal += dueTomorrowAmt;
      }
    }

    let payablesDueSoonCount = 0;
    let payablesMinDays: number | null = null;
    for (const acc of payableAccounts) {
      if (Number(acc.balance) <= 0) continue;
      const dueStr = formatDateInTimezone(acc.dueDate, DEFAULT_BUSINESS_TIMEZONE);
      const dueStartUtc = parseLocalDateToUtc(
        dueStr,
        '00:00:00.000',
        DEFAULT_BUSINESS_TIMEZONE,
      );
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

    // Reconciliación masiva en pos_push_reminder_state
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

    const outOfStock: ReconciledProductItem[] = [];
    const lowStock: ReconciledProductItem[] = [];

    for (const p of productRows) {
      const st = stateMap.get(`${p.itemType}:${p.id}`);
      const firstDetectedDateStr = st
        ? formatDateInTimezone(st.firstDetectedAt, DEFAULT_BUSINESS_TIMEZONE)
        : todayManagua;
      const hadRealtimeDay0 =
        st?.lastMilestone !== null && st?.lastMilestone !== undefined;
      const item: ReconciledProductItem = {
        ...p,
        firstDetectedDateStr,
        hadRealtimeDay0,
      };
      if (p.itemType === 'OUT_OF_STOCK') outOfStock.push(item);
      else lowStock.push(item);
    }

    const expiredBatches: ReconciledBatchItem[] = [];
    const expiringBatches: ReconciledBatchItem[] = [];

    for (const b of parsedBatches) {
      const st = stateMap.get(`${b.itemType}:${b.id}`);
      const firstDetectedDateStr = st
        ? formatDateInTimezone(st.firstDetectedAt, DEFAULT_BUSINESS_TIMEZONE)
        : todayManagua;
      const hadRealtimeDay0 =
        st?.lastMilestone !== null && st?.lastMilestone !== undefined;
      const item: ReconciledBatchItem = {
        ...b,
        firstDetectedDateStr,
        hadRealtimeDay0,
      };
      if (b.itemType === 'EXPIRED_BATCH') expiredBatches.push(item);
      else expiringBatches.push(item);
    }

    const overdueCredits: ReconciledOverdueCredit[] = [];
    for (const c of overdueCreditMap.values()) {
      const st = stateMap.get(`OVERDUE_CREDIT:${c.id}`);
      const firstDetectedDateStr = st
        ? formatDateInTimezone(st.firstDetectedAt, DEFAULT_BUSINESS_TIMEZONE)
        : todayManagua;
      const hadRealtimeDay0 =
        st?.lastMilestone !== null && st?.lastMilestone !== undefined;
      overdueCredits.push({
        id: c.id,
        daysOverdue: c.daysOverdue,
        firstDetectedDateStr,
        hadRealtimeDay0,
      });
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
   * 449a: Busca turnos OPEN de un negocio que superan las 24 h (misma función que isStale).
   * Excluye negocios suspendidos o bloqueados por cobro/membresía vencida.
   */
  private async findStaleOpenShiftsForBusiness(
    businessId: string,
    businessName: string,
    referenceDate: Date,
  ): Promise<StaleCashShiftItem[]> {
    const openShifts = await this.prisma.cashRegister.findMany({
      where: {
        businessId,
        status: 'OPEN',
      },
      select: {
        id: true,
        openedAt: true,
        deviceName: true,
        cashier: { select: { name: true } },
      },
      orderBy: { openedAt: 'asc' },
    });

    const stale = openShifts.filter(
      (s) =>
        computeCashRegisterStaleInfo(s.openedAt, {
          status: 'OPEN',
          now: referenceDate,
        }).isStale,
    );
    if (stale.length === 0) {
      return [];
    }

    const coverage = await resolveBusinessCoverage(
      this.prisma,
      businessId,
      referenceDate,
    );
    if (coverage.isCommercialBlocked || !coverage.isCovered) {
      return [];
    }

    return stale.map((s) => ({
      id: s.id,
      businessId,
      businessName,
      openedAt: s.openedAt,
      deviceName: s.deviceName ?? null,
      cashierName: s.cashier?.name ?? null,
    }));
  }

  private formatManaguaDayMonth(date: Date): string {
    const ymd = formatDateInTimezone(date, DEFAULT_BUSINESS_TIMEZONE);
    const [, mmStr, ddStr] = ymd.split('-');
    const day = Number(ddStr);
    const monthName = SPANISH_MONTHS[Number(mmStr) - 1] || '';
    return `${day} de ${monthName}`;
  }

  /**
   * 430a: Evalúa todos los avisos programados que coinciden con el slot actual (o el anterior en recuperación),
   * agrupa en un solo aviso por persona si varios coinciden en la misma hora, y respeta horario silencioso (#2)
   * y entregas previas (#3) sin duplicar ni generar ráfagas al publicar.
   */
  private async dispatchScheduledDigestsForSlot(params: {
    businessMetaById: Map<
      string,
      {
        businessId: string;
        businessName: string;
        organizationId: string | null;
        userPermissionsEnabled: boolean;
      }
    >;
    snapshotsByBusiness: Map<string, BusinessMorningSnapshot>;
    staleShiftsByBusiness: Map<string, StaleCashShiftItem[]>;
    referenceDate: Date;
    todayManagua: string;
    currentSlot: string;
    prevSlot: string | null;
    prevSlotUtc: Date | null;
    summary: SchedulerRunSummary;
  }): Promise<{ usersNotified: number; consumedDeferredIds: string[] }> {
    const {
      businessMetaById,
      snapshotsByBusiness,
      staleShiftsByBusiness,
      referenceDate,
      todayManagua,
      currentSlot,
      prevSlot,
      prevSlotUtc,
      summary,
    } = params;

    const businessIds = Array.from(businessMetaById.keys());
    const orgIds = Array.from(
      new Set(
        Array.from(businessMetaById.values())
          .map((s) => s.organizationId)
          .filter((id): id is string => Boolean(id)),
      ),
    );
    const managementRoles = [UserRole.ENCARGADO, UserRole.SUPERADMIN];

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
      if (businessMetaById.has(r.businessId)) {
        ensureUserEntry(r.userId).branches.add(r.businessId);
      }
    }
    for (const r of assignedUsers) {
      if (businessMetaById.has(r.businessId)) {
        ensureUserEntry(r.userId).branches.add(r.businessId);
      }
    }
    for (const r of ownerUsers) {
      for (const meta of businessMetaById.values()) {
        if (meta.organizationId === r.organizationId) {
          const entry = ensureUserEntry(r.userId);
          entry.branches.add(meta.businessId);
          entry.ownerBranches.add(meta.businessId);
        }
      }
    }

    const allUserIds = Array.from(userBranchesMap.keys());
    if (allUserIds.length === 0) {
      return { usersNotified: 0, consumedDeferredIds: [] };
    }

    const todayStartUtc = getStartOfDayInTimezone(todayManagua, DEFAULT_BUSINESS_TIMEZONE);

    // Cargar en lote todo el estado por usuario (0 consultas N+1)
    const [
      legacyMorningDeliveredRows,
      todayScheduleDeliveries,
      lastPriorDeliveries,
      legacyEveningSentRows,
      settingsRows,
      customScheduleRows,
      prefRows,
      modulePermRows,
      tokenRows,
    ] = await Promise.all([
      // 430a (#3): respetar entregas previas de 424a en pos_push_reminder_deliveries
      this.prisma.$queryRaw<{ userId: string }[]>`
        SELECT "userId"
        FROM "pos_push_reminder_deliveries"
        WHERE "dateManagua" = ${todayManagua}
          AND "userId" = ANY(${allUserIds}::text[])
      `,
      this.prisma.$queryRaw<{ userId: string; scheduleKey: string }[]>`
        SELECT "userId", "scheduleKey"
        FROM "pos_push_schedule_deliveries"
        WHERE "dateManagua" = ${todayManagua}
          AND "userId" = ANY(${allUserIds}::text[])
      `,
      this.prisma.$queryRaw<{ userId: string; scheduleKey: string; lastDate: string }[]>`
        SELECT "userId", "scheduleKey", MAX("dateManagua") AS "lastDate"
        FROM "pos_push_schedule_deliveries"
        WHERE "userId" = ANY(${allUserIds}::text[])
          AND "dateManagua" < ${todayManagua}
        GROUP BY "userId", "scheduleKey"
      `,
      this.prisma.$queryRaw<{ userId: string }[]>`
        SELECT DISTINCT "userId"
        FROM "pos_push_log"
        WHERE "category" = ${PushCategory.RESUMEN_DIA}
          AND "status" = 'SENT'
          AND "userId" = ANY(${allUserIds}::text[])
          AND "createdAt" >= ${todayStartUtc}
      `,
      this.prisma.$queryRaw<{ userId: string; reminderFrequency: string }[]>`
        SELECT "userId", "reminderFrequency"
        FROM "pos_push_user_settings"
        WHERE "userId" = ANY(${allUserIds}::text[])
      `,
      this.prisma.$queryRaw<UserScheduleDbRow[]>`
        SELECT "userId", "scheduleKey", "frequency", "daysOfWeek", "timeOfDay", "updatedAt"
        FROM "pos_push_user_schedules"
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

    const legacyMorningSentSet = new Set(legacyMorningDeliveredRows.map((r) => r.userId));
    const legacyEveningSentSet = new Set(legacyEveningSentRows.map((r) => r.userId));
    const deliveredTodayKeySet = new Set(
      todayScheduleDeliveries.map((r) => `${r.userId}:${r.scheduleKey}`),
    );
    const lastPriorDateMap = new Map<string, string>();
    for (const r of lastPriorDeliveries) {
      lastPriorDateMap.set(`${r.userId}:${r.scheduleKey}`, r.lastDate);
    }

    const freqMap = new Map<string, ReminderFrequency>();
    for (const s of settingsRows) {
      if ((REMINDER_FREQUENCIES as readonly string[]).includes(s.reminderFrequency)) {
        freqMap.set(s.userId, s.reminderFrequency as ReminderFrequency);
      }
    }

    const customSchedulesByUser = new Map<string, UserScheduleDbRow[]>();
    const customUpdatedAtMap = new Map<string, Date>();
    for (const r of customScheduleRows) {
      const arr = customSchedulesByUser.get(r.userId);
      if (arr) arr.push(r);
      else customSchedulesByUser.set(r.userId, [r]);
      customUpdatedAtMap.set(`${r.userId}:${r.scheduleKey}`, r.updatedAt);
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
      businessId: string,
      userPermissionsEnabled: boolean,
      isOwnerOfBranch: boolean,
      mod: UserPermissionModuleKey,
    ): boolean => {
      if (isOwnerOfBranch || !userPermissionsEnabled) return true;
      const denied = deniedModulesMap.get(`${userId}:${businessId}`);
      return !denied?.has(mod);
    };

    // Caché perezoso de resumen diario por negocio (solo se consulta si alguien tiene DAILY_SUMMARY en este slot)
    const dailySummaryCache = new Map<string, DailySummaryBusinessData>();
    const getDailySummaryForBusiness = async (
      businessId: string,
      businessName: string,
    ): Promise<DailySummaryBusinessData> => {
      const cached = dailySummaryCache.get(businessId);
      if (cached) return cached;
      const report = await this.reportsService.getSalesSummary(
        businessId,
        undefined,
        todayManagua,
        todayManagua,
      );
      const data: DailySummaryBusinessData = {
        businessId,
        businessName,
        totalSales: Number(report?.totalSales || 0),
        totalRevenue: Number(report?.totalRevenue || 0),
      };
      dailySummaryCache.set(businessId, data);
      return data;
    };

    const isMorningDeferredSlot =
      currentSlot === '08:00' || prevSlot === '08:00';
    let usersNotified = 0;
    const consumedDeferredIds: string[] = [];

    for (const [userId, access] of userBranchesMap.entries()) {
      const legacyFreq = freqMap.get(userId) || DEFAULT_REMINDER_FREQUENCY;
      const resolvedSchedules = this.pushService.resolveScheduledAlertsForUserFromRows(
        ALL_CATEGORIES_SET,
        legacyFreq,
        customSchedulesByUser.get(userId) || [],
      );
      const scheduleMap = new Map(resolvedSchedules.map((s) => [s.key, s]));

      const isScheduleActiveInThisSlot = (key: ScheduledAlertKey): boolean => {
        const cfg = scheduleMap.get(key);
        if (!cfg || cfg.frequency === 'NONE') return false;
        // Ya entregado hoy en la tabla nueva
        if (deliveredTodayKeySet.has(`${userId}:${key}`)) return false;
        // 430a (#3): respetar entregas previas de 424a el mismo día para horarios no personalizados
        if (
          !cfg.isCustom &&
          MORNING_SCHEDULE_KEY_SET.has(key) &&
          legacyMorningSentSet.has(userId)
        ) {
          return false;
        }
        if (
          !cfg.isCustom &&
          key === 'DAILY_SUMMARY' &&
          legacyEveningSentSet.has(userId)
        ) {
          return false;
        }
        // Coincidencia con el slot actual o recuperación de 1 slot tras reinicio
        if (cfg.timeOfDay === currentSlot) return true;
        if (prevSlot && cfg.timeOfDay === prevSlot && prevSlotUtc) {
          const updatedAt = customUpdatedAtMap.get(`${userId}:${key}`);
          if (!updatedAt || updatedAt.getTime() <= prevSlotUtc.getTime()) {
            return true;
          }
        }
        return false;
      };

      const activeKeysInSlot: ScheduledAlertKey[] = [];
      for (const s of resolvedSchedules) {
        if (isScheduleActiveInThisSlot(s.key)) {
          activeKeysInSlot.push(s.key);
        }
      }

      const canIncludeDeferredOffline =
        isMorningDeferredSlot &&
        !deliveredTodayKeySet.has(`${userId}:DEFERRED_OFFLINE`) &&
        !legacyMorningSentSet.has(userId);

      if (activeKeysInSlot.length === 0 && !canIncludeDeferredOffline) {
        continue;
      }

      const activeKeySet = new Set<ScheduledAlertKey>(activeKeysInSlot);
      const userTokens = userTokensMap.get(userId) || [];
      const hasV2Token = userTokens.some(
        (t) => (t.channelVersion ?? 1) >= PUSH_CHANNEL_VERSION_V2,
      );
      const v1PairedBranches = new Set(
        userTokens
          .filter((t) => (t.channelVersion ?? 1) < PUSH_CHANNEL_VERSION_V2)
          .map((t) => t.businessId),
      );

      // Ajuste #8 de 424a: si el usuario tiene SOLO teléfono v1, restringir a su sucursal vinculada
      const candidateBranchIds =
        !hasV2Token && v1PairedBranches.size > 0
          ? Array.from(access.branches).filter((bid) => v1PairedBranches.has(bid))
          : Array.from(access.branches);

      if (candidateBranchIds.length === 0) continue;

      const aggOutOfStock: Array<
        ReconciledProductItem & { branchName: string; businessId: string }
      > = [];
      const aggLowStock: Array<
        ReconciledProductItem & { branchName: string; businessId: string }
      > = [];
      const aggExpiredBatches: Array<
        ReconciledBatchItem & { branchName: string; businessId: string }
      > = [];
      const aggExpiringBatches: Array<
        ReconciledBatchItem & { branchName: string; businessId: string }
      > = [];
      let aggOverdueCreditsCount = 0;
      let aggCreditsDueTomorrowCount = 0;
      let aggCreditsDueTomorrowTotal = 0;
      let aggPayablesDueSoonCount = 0;
      let aggPayablesMinDays: number | null = null;
      const aggDeferred: Array<DeferredOfflineEventRow & { branchName: string }> = [];
      const aggDailySummaries: DailySummaryBusinessData[] = [];

      const involvedBranchIds = new Set<string>();
      const involvedBranchNames: string[] = [];
      const markBranchInvolved = (businessId: string, businessName: string) => {
        if (!involvedBranchIds.has(businessId)) {
          involvedBranchIds.add(businessId);
          if (businessName) involvedBranchNames.push(businessName);
        }
      };

      const wantStock = isCategoryEnabledForUser(userId, PushCategory.STOCK_BAJO);
      const wantExpiring = isCategoryEnabledForUser(userId, PushCategory.POR_VENCER);
      const wantCreditOverdue = isCategoryEnabledForUser(
        userId,
        PushCategory.CREDITO_VENCIDO,
      );
      const wantCreditSoon = isCategoryEnabledForUser(
        userId,
        PushCategory.CREDITO_POR_VENCER,
      );
      const wantPayables = isCategoryEnabledForUser(
        userId,
        PushCategory.PAGO_PROVEEDOR_POR_VENCER,
      );
      const wantCajaDescuadre = isCategoryEnabledForUser(
        userId,
        PushCategory.CAJA_DESCUADRE,
      );
      const wantVentaAnulada = isCategoryEnabledForUser(
        userId,
        PushCategory.VENTA_ANULADA,
      );
      const wantDailySummary = isCategoryEnabledForUser(
        userId,
        PushCategory.RESUMEN_DIA,
      );
      const wantStaleCash = isCategoryEnabledForUser(
        userId,
        PushCategory.CAJA_SIN_CERRAR,
      );

      const memo = new Map<string, boolean>();
      const triggeredScheduleKeys = new Set<ScheduledAlertKey>();
      let includedDeferredForUser = false;
      let userWasNotified = false;

      const schedOutOfStock = scheduleMap.get('OUT_OF_STOCK');
      const schedLowStock = scheduleMap.get('LOW_STOCK');
      const schedExpiredBatch = scheduleMap.get('EXPIRED_BATCH');
      const schedExpiringBatch = scheduleMap.get('EXPIRING_BATCH');
      const schedOverdueCredit = scheduleMap.get('OVERDUE_CREDIT');
      const schedCreditTomorrow = scheduleMap.get('CREDIT_DUE_TOMORROW');
      const schedPayableSoon = scheduleMap.get('PAYABLE_DUE_SOON');
      const schedDailySummary = scheduleMap.get('DAILY_SUMMARY');
      const schedStaleCash = scheduleMap.get('STALE_CASH_REGISTER');

      const outOfStockDays = new Set(schedOutOfStock?.daysOfWeek || []);
      const lowStockDays = new Set(schedLowStock?.daysOfWeek || []);
      const expiredBatchDays = new Set(schedExpiredBatch?.daysOfWeek || []);
      const expiringBatchDays = new Set(schedExpiringBatch?.daysOfWeek || []);
      const overdueCreditDays = new Set(schedOverdueCredit?.daysOfWeek || []);
      const creditTomorrowDays = new Set(schedCreditTomorrow?.daysOfWeek || []);
      const payableSoonDays = new Set(schedPayableSoon?.daysOfWeek || []);
      const dailySummaryDays = new Set(schedDailySummary?.daysOfWeek || []);
      const staleCashDays = new Set(schedStaleCash?.daysOfWeek || []);

      // 449a: Aviso independiente de caja sin cerrar (> 24 h), máximo 1 por persona al día,
      // separado del resumen de stock/créditos. Solo cuenta negocios donde la persona tiene permiso de caja.
      const staleCashDue =
        activeKeySet.has('STALE_CASH_REGISTER') &&
        wantStaleCash &&
        schedStaleCash != null &&
        this.isNonPersistentKeyDueToday(
          todayManagua,
          schedStaleCash.frequency,
          staleCashDays,
          lastPriorDateMap.get(`${userId}:STALE_CASH_REGISTER`),
        );

      if (staleCashDue) {
        const userStaleShifts: StaleCashShiftItem[] = [];
        const staleBranchIds = new Set<string>();
        for (const bid of candidateBranchIds) {
          const meta = businessMetaById.get(bid);
          if (!meta) continue;
          const isOwnerOfBranch = access.ownerBranches.has(bid);
          if (
            !isModuleAllowed(
              userId,
              bid,
              meta.userPermissionsEnabled,
              isOwnerOfBranch,
              'cash_register',
            )
          ) {
            continue;
          }
          const branchStale = staleShiftsByBusiness.get(bid);
          if (branchStale && branchStale.length > 0) {
            staleBranchIds.add(bid);
            userStaleShifts.push(...branchStale);
          }
        }

        if (userStaleShifts.length > 0) {
          userStaleShifts.sort(
            (a, b) => a.openedAt.getTime() - b.openedAt.getTime(),
          );
          const claimedStale = await this.prisma.$executeRaw`
            INSERT INTO "pos_push_schedule_deliveries" (
              "id", "userId", "scheduleKey", "dateManagua", "slotTime", "sentAt"
            ) VALUES (
              ${crypto.randomUUID()}, ${userId}, 'STALE_CASH_REGISTER',
              ${todayManagua}, ${currentSlot}, ${referenceDate}
            )
            ON CONFLICT ("userId", "scheduleKey", "dateManagua") DO NOTHING
          `;

          if (Number(claimedStale) > 0) {
            const oldest = userStaleShifts[0];
            const oldestDateStr = this.formatManaguaDayMonth(oldest.openedAt);
            const totalShifts = userStaleShifts.length;
            const branchesCount = staleBranchIds.size;

            let title: string;
            let body: string;
            if (totalShifts === 1) {
              const label =
                oldest.deviceName?.trim() ||
                oldest.cashierName?.trim() ||
                'Una caja';
              title = 'Caja sin cerrar';
              body = `Caja sin cerrar: ${label} está abierta desde el ${oldestDateStr}.`;
            } else if (branchesCount === 1) {
              title = 'Cajas sin cerrar';
              body = `Tenés ${totalShifts} cajas sin cerrar. La más antigua es del ${oldestDateStr}.`;
            } else {
              title = 'Cajas sin cerrar';
              body = `Tenés ${totalShifts} cajas sin cerrar en ${branchesCount} sucursales. La más antigua es del ${oldestDateStr}.`;
            }

            const isMultiBranchStale = branchesCount > 1;
            const staleRes = await this.pushService.send({
              businessId: oldest.businessId,
              userIds: [userId],
              category: PushCategory.CAJA_SIN_CERRAR,
              title,
              body,
              data: {
                category: PushCategory.CAJA_SIN_CERRAR,
                screen: 'cash',
                id: todayManagua,
                scope: isMultiBranchStale ? 'all' : 'branch',
              },
              dedupeKey: `stale_cash:${userId}:${todayManagua}`,
              dedupeWindowMinutes: 1440,
              skipBranchTitlePrefix: isMultiBranchStale,
              skipCategoryPreferenceCheck: true,
              ignoreQuietHours: schedStaleCash.isCustom === true,
              referenceDate,
              ...(isMultiBranchStale && hasV2Token
                ? { minChannelVersion: PUSH_CHANNEL_VERSION_V2 }
                : {}),
            });
            this.trackResult(summary, PushCategory.CAJA_SIN_CERRAR, staleRes);
            userWasNotified = true;
          }
        }
      }

      const creditTomorrowDue =
        activeKeySet.has('CREDIT_DUE_TOMORROW') &&
        wantCreditSoon &&
        schedCreditTomorrow != null &&
        this.isNonPersistentKeyDueToday(
          todayManagua,
          schedCreditTomorrow.frequency,
          creditTomorrowDays,
          lastPriorDateMap.get(`${userId}:CREDIT_DUE_TOMORROW`),
        );

      const payableSoonDue =
        activeKeySet.has('PAYABLE_DUE_SOON') &&
        wantPayables &&
        schedPayableSoon != null &&
        this.isNonPersistentKeyDueToday(
          todayManagua,
          schedPayableSoon.frequency,
          payableSoonDays,
          lastPriorDateMap.get(`${userId}:PAYABLE_DUE_SOON`),
        );

      const dailySummaryDue =
        activeKeySet.has('DAILY_SUMMARY') &&
        wantDailySummary &&
        schedDailySummary != null &&
        this.isNonPersistentKeyDueToday(
          todayManagua,
          schedDailySummary.frequency,
          dailySummaryDays,
          lastPriorDateMap.get(`${userId}:DAILY_SUMMARY`),
        );

      for (const bid of candidateBranchIds) {
        const meta = businessMetaById.get(bid);
        if (!meta) continue;
        const isOwnerOfBranch = access.ownerBranches.has(bid);
        const snap = snapshotsByBusiness.get(bid);

        if (snap) {
          if (
            wantStock &&
            isModuleAllowed(
              userId,
              bid,
              meta.userPermissionsEnabled,
              isOwnerOfBranch,
              'inventory',
            )
          ) {
            if (activeKeySet.has('OUT_OF_STOCK') && schedOutOfStock) {
              for (const p of snap.outOfStock) {
                if (
                  this.isPersistentItemDueToday({
                    itemType: 'OUT_OF_STOCK',
                    firstDateStr: p.firstDetectedDateStr,
                    hadRealtimeDay0: p.hadRealtimeDay0,
                    todayManagua,
                    frequency: schedOutOfStock.frequency,
                    daysSet: outOfStockDays,
                    memo,
                  })
                ) {
                  aggOutOfStock.push({
                    ...p,
                    branchName: snap.businessName,
                    businessId: bid,
                  });
                  triggeredScheduleKeys.add('OUT_OF_STOCK');
                  markBranchInvolved(bid, snap.businessName);
                }
              }
            }

            if (activeKeySet.has('LOW_STOCK') && schedLowStock) {
              for (const p of snap.lowStock) {
                if (
                  this.isPersistentItemDueToday({
                    itemType: 'LOW_STOCK',
                    firstDateStr: p.firstDetectedDateStr,
                    hadRealtimeDay0: p.hadRealtimeDay0,
                    todayManagua,
                    frequency: schedLowStock.frequency,
                    daysSet: lowStockDays,
                    memo,
                  })
                ) {
                  aggLowStock.push({
                    ...p,
                    branchName: snap.businessName,
                    businessId: bid,
                  });
                  triggeredScheduleKeys.add('LOW_STOCK');
                  markBranchInvolved(bid, snap.businessName);
                }
              }
            }
          }

          if (
            wantExpiring &&
            isModuleAllowed(
              userId,
              bid,
              meta.userPermissionsEnabled,
              isOwnerOfBranch,
              'inventory',
            )
          ) {
            if (activeKeySet.has('EXPIRED_BATCH') && schedExpiredBatch) {
              for (const b of snap.expiredBatches) {
                if (
                  this.isPersistentItemDueToday({
                    itemType: 'EXPIRED_BATCH',
                    firstDateStr: b.firstDetectedDateStr,
                    hadRealtimeDay0: b.hadRealtimeDay0,
                    todayManagua,
                    frequency: schedExpiredBatch.frequency,
                    daysSet: expiredBatchDays,
                    memo,
                  })
                ) {
                  aggExpiredBatches.push({
                    ...b,
                    branchName: snap.businessName,
                    businessId: bid,
                  });
                  triggeredScheduleKeys.add('EXPIRED_BATCH');
                  markBranchInvolved(bid, snap.businessName);
                }
              }
            }

            if (activeKeySet.has('EXPIRING_BATCH') && schedExpiringBatch) {
              for (const b of snap.expiringBatches) {
                if (
                  this.isExpiringBatchDueToday({
                    expiryDateStr: b.expiryDateStr,
                    firstDateStr: b.firstDetectedDateStr,
                    hadRealtimeDay0: b.hadRealtimeDay0,
                    todayManagua,
                    frequency: schedExpiringBatch.frequency,
                    daysSet: expiringBatchDays,
                  })
                ) {
                  aggExpiringBatches.push({
                    ...b,
                    branchName: snap.businessName,
                    businessId: bid,
                  });
                  triggeredScheduleKeys.add('EXPIRING_BATCH');
                  markBranchInvolved(bid, snap.businessName);
                }
              }
            }
          }

          if (
            isModuleAllowed(
              userId,
              bid,
              meta.userPermissionsEnabled,
              isOwnerOfBranch,
              'customers_credit',
            )
          ) {
            if (
              activeKeySet.has('OVERDUE_CREDIT') &&
              wantCreditOverdue &&
              schedOverdueCredit
            ) {
              let branchOverdueDue = 0;
              for (const c of snap.overdueCredits) {
                if (
                  this.isPersistentItemDueToday({
                    itemType: 'OVERDUE_CREDIT',
                    firstDateStr: c.firstDetectedDateStr,
                    hadRealtimeDay0: c.hadRealtimeDay0,
                    todayManagua,
                    frequency: schedOverdueCredit.frequency,
                    daysSet: overdueCreditDays,
                    daysOverdue: c.daysOverdue,
                    memo,
                  })
                ) {
                  branchOverdueDue++;
                }
              }
              if (branchOverdueDue > 0) {
                aggOverdueCreditsCount += branchOverdueDue;
                triggeredScheduleKeys.add('OVERDUE_CREDIT');
                markBranchInvolved(bid, snap.businessName);
              }
            }

            if (creditTomorrowDue && snap.creditsDueTomorrowCount > 0) {
              aggCreditsDueTomorrowCount += snap.creditsDueTomorrowCount;
              aggCreditsDueTomorrowTotal += snap.creditsDueTomorrowTotal;
              triggeredScheduleKeys.add('CREDIT_DUE_TOMORROW');
              markBranchInvolved(bid, snap.businessName);
            }
          }

          if (
            payableSoonDue &&
            snap.payablesDueSoonCount > 0 &&
            isModuleAllowed(
              userId,
              bid,
              meta.userPermissionsEnabled,
              isOwnerOfBranch,
              'purchases',
            )
          ) {
            aggPayablesDueSoonCount += snap.payablesDueSoonCount;
            if (
              snap.payablesMinDays !== null &&
              (aggPayablesMinDays === null || snap.payablesMinDays < aggPayablesMinDays)
            ) {
              aggPayablesMinDays = snap.payablesMinDays;
            }
            triggeredScheduleKeys.add('PAYABLE_DUE_SOON');
            markBranchInvolved(bid, snap.businessName);
          }

          // Eventos offline >24 h (424a #13): salen una sola vez en el slot de las 08:00
          if (canIncludeDeferredOffline && snap.deferredOfflineEvents.length > 0) {
            for (const ev of snap.deferredOfflineEvents) {
              consumedDeferredIds.push(ev.id);
              if (ev.eventType === 'OFFLINE_SHIFT_DISCREPANCY') {
                if (
                  wantCajaDescuadre &&
                  isModuleAllowed(
                    userId,
                    bid,
                    meta.userPermissionsEnabled,
                    isOwnerOfBranch,
                    'cash_register',
                  )
                ) {
                  aggDeferred.push({ ...ev, branchName: snap.businessName });
                  includedDeferredForUser = true;
                  markBranchInvolved(bid, snap.businessName);
                }
              } else {
                if (
                  wantVentaAnulada &&
                  isModuleAllowed(
                    userId,
                    bid,
                    meta.userPermissionsEnabled,
                    isOwnerOfBranch,
                    'pos',
                  ) &&
                  ev.actorId !== userId &&
                  ev.approvedById !== userId
                ) {
                  aggDeferred.push({ ...ev, branchName: snap.businessName });
                  includedDeferredForUser = true;
                  markBranchInvolved(bid, snap.businessName);
                }
              }
            }
          }
        }

        // Resumen del día (DAILY_SUMMARY)
        if (
          dailySummaryDue &&
          isModuleAllowed(
            userId,
            bid,
            meta.userPermissionsEnabled,
            isOwnerOfBranch,
            'reports',
          )
        ) {
          const ds = await getDailySummaryForBusiness(bid, meta.businessName);
          aggDailySummaries.push(ds);
          triggeredScheduleKeys.add('DAILY_SUMMARY');
          markBranchInvolved(bid, meta.businessName);
        }
      }

      if (triggeredScheduleKeys.size === 0 && !includedDeferredForUser) {
        if (userWasNotified) usersNotified++;
        continue;
      }

      // 430a (#2) Regla exacta de horario silencioso:
      // - Si el usuario guardó un horario propio para alguno de los avisos disparados → suena aunque caiga en silencioso.
      // - Si no guardó nada:
      //     * solo DAILY_SUMMARY (20:00 por defecto) → respeta horario silencioso (ignoreQuietHours = false).
      //     * avisos matutinos por defecto (08:00) → ignora horario silencioso (ignoreQuietHours = true).
      const triggeredList = Array.from(triggeredScheduleKeys);
      const anyTriggeredIsCustom = triggeredList.some(
        (k) => scheduleMap.get(k)?.isCustom === true,
      );
      const isOnlyDefaultDailySummary =
        !anyTriggeredIsCustom &&
        !includedDeferredForUser &&
        triggeredList.length === 1 &&
        triggeredList[0] === 'DAILY_SUMMARY';
      const ignoreQuietHours = anyTriggeredIsCustom || !isOnlyDefaultDailySummary;

      // Reclamar atómicamente las entregas en pos_push_schedule_deliveries para evitar duplicados tras reinicios o concurrencia
      const keysToClaim: string[] = [...triggeredList];
      if (includedDeferredForUser) keysToClaim.push('DEFERRED_OFFLINE');

      let newlyClaimedCount = 0;
      for (const claimKey of keysToClaim) {
        const inserted = await this.prisma.$executeRaw`
          INSERT INTO "pos_push_schedule_deliveries" (
            "id", "userId", "scheduleKey", "dateManagua", "slotTime", "sentAt"
          ) VALUES (
            ${crypto.randomUUID()}, ${userId}, ${claimKey},
            ${todayManagua}, ${currentSlot}, ${referenceDate}
          )
          ON CONFLICT ("userId", "scheduleKey", "dateManagua") DO NOTHING
        `;
        newlyClaimedCount += Number(inserted) || 0;
      }
      if (newlyClaimedCount === 0) {
        if (userWasNotified) usersNotified++;
        continue;
      }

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
        dailySummaries: aggDailySummaries,
        involvedBranchNames,
        todayManagua,
      });

      const primaryBusinessId =
        built.primaryBusinessId ||
        Array.from(involvedBranchIds)[0] ||
        candidateBranchIds[0];
      const isMultiBranchDigest = involvedBranchIds.size > 1;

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
        dedupeKey: `scheduled_digest:${userId}:${todayManagua}:${currentSlot}`,
        dedupeWindowMinutes: 1440,
        skipBranchTitlePrefix: true,
        skipCategoryPreferenceCheck: true,
        ignoreQuietHours,
        referenceDate,
        ...(isMultiBranchDigest && hasV2Token
          ? { minChannelVersion: PUSH_CHANNEL_VERSION_V2 }
          : {}),
      });
      this.trackResult(summary, built.primaryCategory, res);
      usersNotified++;
    }

    return { usersNotified, consumedDeferredIds };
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
    dailySummaries?: DailySummaryBusinessData[];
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
      dailySummaries = [],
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

    if (dailySummaries.length > 0) {
      const totalSales = dailySummaries.reduce((s, d) => s + d.totalSales, 0);
      const totalRevenue = dailySummaries.reduce((s, d) => s + d.totalRevenue, 0);
      const salesLabel = totalSales === 1 ? 'venta' : 'ventas';
      sections.push({
        key: 'daily_summary',
        category: PushCategory.RESUMEN_DIA,
        screen: 'reports_daily',
        businessId: dailySummaries[0].businessId,
        singleTitle: 'Resumen del día',
        singleBody: `Hoy: C$ ${this.formatMoney(totalRevenue)} en ${totalSales} ${salesLabel}`,
        shortPhrase: `resumen de hoy (C$ ${this.formatMoney(totalRevenue)} en ${totalSales} ${salesLabel})`,
      });
    }

    // Caso 1: solo eventos offline >24 h diferidos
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

    // Caso 2: una sola sección y sin eventos diferidos
    if (rest.length === 0 && !deferredClause) {
      return {
        title: primary.singleTitle,
        body: `${primary.singleBody}${multiBranchSuffix}`.trim(),
        primaryCategory: primary.category,
        primaryScreen: primary.screen,
        primaryBusinessId: primary.businessId,
      };
    }

    // Caso 3: varias categorías juntas en la misma hora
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
}
