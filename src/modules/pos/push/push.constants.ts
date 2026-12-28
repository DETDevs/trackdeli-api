import { UserRole } from '@prisma/client';

export enum PushCategory {
  STOCK_BAJO = 'STOCK_BAJO',
  POR_VENCER = 'POR_VENCER',
  CAJA_DESCUADRE = 'CAJA_DESCUADRE',
  VENTA_ANULADA = 'VENTA_ANULADA',
  RESUMEN_DIA = 'RESUMEN_DIA',
  CREDITO_POR_VENCER = 'CREDITO_POR_VENCER',
  CREDITO_VENCIDO = 'CREDITO_VENCIDO',
  ABONO_RECIBIDO = 'ABONO_RECIBIDO',
  PAGO_PROVEEDOR_POR_VENCER = 'PAGO_PROVEEDOR_POR_VENCER',
  CUENTA_DISPOSITIVO = 'CUENTA_DISPOSITIVO',
  AVISO_NEXOL = 'AVISO_NEXOL',
  PEDIDO_PREVENTA_NUEVO = 'PEDIDO_PREVENTA_NUEVO',
  VENTA_GRANDE = 'VENTA_GRANDE',
  CAJA_SIN_CERRAR = 'CAJA_SIN_CERRAR',
}

export const ALL_PUSH_CATEGORIES: PushCategory[] = Object.values(PushCategory);

export const REMINDER_FREQUENCIES = [
  'EVERY_3_DAYS',
  'WEEKLY_MONDAY',
  'NONE',
] as const;

export type ReminderFrequency = (typeof REMINDER_FREQUENCIES)[number];

export const DEFAULT_REMINDER_FREQUENCY: ReminderFrequency = 'EVERY_3_DAYS';

/**
 * 430a - Frecuencias configurables por cada aviso programado.
 */
export const SCHEDULED_ALERT_FREQUENCIES = [
  'DAILY',
  'EVERY_3_DAYS',
  'WEEKLY',
  'NONE',
] as const;

export type ScheduledAlertFrequency = (typeof SCHEDULED_ALERT_FREQUENCIES)[number];

/**
 * 430a - Claves de cada aviso programado configurable por usuario.
 */
export const SCHEDULED_ALERT_KEYS = [
  'OUT_OF_STOCK',
  'LOW_STOCK',
  'EXPIRED_BATCH',
  'EXPIRING_BATCH',
  'OVERDUE_CREDIT',
  'CREDIT_DUE_TOMORROW',
  'PAYABLE_DUE_SOON',
  'DAILY_SUMMARY',
  'STALE_CASH_REGISTER',
] as const;

export type ScheduledAlertKey = (typeof SCHEDULED_ALERT_KEYS)[number];

/**
 * 430a (#5) - Los 7 avisos matutinos que hoy dependen de `reminderFrequency`.
 * `DAILY_SUMMARY` (20:00) no depende de `reminderFrequency` y nunca se pisa al migrarla.
 */
export const MORNING_REMINDER_SCHEDULE_KEYS: ReadonlyArray<ScheduledAlertKey> = [
  'OUT_OF_STOCK',
  'LOW_STOCK',
  'EXPIRED_BATCH',
  'EXPIRING_BATCH',
  'OVERDUE_CREDIT',
  'CREDIT_DUE_TOMORROW',
  'PAYABLE_DUE_SOON',
];

export const ALL_DAYS_OF_WEEK: ReadonlyArray<number> = [1, 2, 3, 4, 5, 6, 7];

export interface ScheduledAlertDefaultConfig {
  key: ScheduledAlertKey;
  category: PushCategory;
  frequency: ScheduledAlertFrequency;
  daysOfWeek: number[];
  timeOfDay: string;
  usesMilestones: boolean;
}

export const DEFAULT_SCHEDULED_ALERTS: ReadonlyArray<ScheduledAlertDefaultConfig> = [
  {
    key: 'OUT_OF_STOCK',
    category: PushCategory.STOCK_BAJO,
    frequency: 'EVERY_3_DAYS',
    daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
    timeOfDay: '08:00',
    usesMilestones: false,
  },
  {
    key: 'LOW_STOCK',
    category: PushCategory.STOCK_BAJO,
    frequency: 'EVERY_3_DAYS',
    daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
    timeOfDay: '08:00',
    usesMilestones: false,
  },
  {
    key: 'EXPIRED_BATCH',
    category: PushCategory.POR_VENCER,
    frequency: 'EVERY_3_DAYS',
    daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
    timeOfDay: '08:00',
    usesMilestones: false,
  },
  {
    key: 'EXPIRING_BATCH',
    category: PushCategory.POR_VENCER,
    frequency: 'DAILY',
    daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
    timeOfDay: '08:00',
    usesMilestones: true,
  },
  {
    key: 'OVERDUE_CREDIT',
    category: PushCategory.CREDITO_VENCIDO,
    frequency: 'WEEKLY',
    daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
    timeOfDay: '08:00',
    usesMilestones: false,
  },
  {
    key: 'CREDIT_DUE_TOMORROW',
    category: PushCategory.CREDITO_POR_VENCER,
    frequency: 'DAILY',
    daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
    timeOfDay: '08:00',
    usesMilestones: false,
  },
  {
    key: 'PAYABLE_DUE_SOON',
    category: PushCategory.PAGO_PROVEEDOR_POR_VENCER,
    frequency: 'DAILY',
    daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
    timeOfDay: '08:00',
    usesMilestones: false,
  },
  {
    key: 'DAILY_SUMMARY',
    category: PushCategory.RESUMEN_DIA,
    frequency: 'DAILY',
    daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
    timeOfDay: '20:00',
    usesMilestones: false,
  },
  {
    key: 'STALE_CASH_REGISTER',
    category: PushCategory.CAJA_SIN_CERRAR,
    frequency: 'DAILY',
    daysOfWeek: [1, 2, 3, 4, 5, 6, 7],
    timeOfDay: '10:00',
    usesMilestones: false,
  },
];

export const DEFAULT_SCHEDULED_ALERT_MAP: ReadonlyMap<
  ScheduledAlertKey,
  ScheduledAlertDefaultConfig
> = new Map(DEFAULT_SCHEDULED_ALERTS.map((cfg) => [cfg.key, cfg]));

/**
 * Versión de canales Android con sonido propio y soporte multi-sucursal (424a).
 * Teléfonos sin channelVersion o < 2 mantienen los canales v1 y solo reciben su sucursal vinculada.
 */
export const PUSH_CHANNEL_VERSION_V2 = 2;

export function resolveAndroidChannelId(
  category: PushCategory,
  channelVersion?: number | null,
): string {
  const base = category.toLowerCase();
  if (channelVersion != null && channelVersion >= PUSH_CHANNEL_VERSION_V2) {
    return `${base}_v2`;
  }
  return base;
}

/**
 * Categorías obligatorias de cuenta que no se pueden apagar.
 */
export const MANDATORY_PUSH_CATEGORIES: ReadonlySet<PushCategory> = new Set([
  PushCategory.CUENTA_DISPOSITIVO,
  PushCategory.AVISO_NEXOL,
]);

/**
 * Categorías apagadas por defecto (el resto vienen encendidas).
 */
export const DEFAULT_DISABLED_CATEGORIES: ReadonlySet<PushCategory> = new Set([
  PushCategory.RESUMEN_DIA,
  PushCategory.VENTA_GRANDE,
]);

/**
 * Categorías con prioridad alta en Android (el resto prioridad normal).
 */
export const HIGH_PRIORITY_CATEGORIES: ReadonlySet<PushCategory> = new Set([
  PushCategory.CUENTA_DISPOSITIVO,
  PushCategory.CAJA_DESCUADRE,
  PushCategory.VENTA_ANULADA,
  PushCategory.VENTA_GRANDE,
]);

/**
 * Roles habilitados para ver y configurar categorías de gestión.
 * El resto de roles solo ven CUENTA_DISPOSITIVO.
 */
export const PUSH_MANAGEMENT_ROLES: ReadonlySet<UserRole> = new Set([
  UserRole.ENCARGADO,
  UserRole.SUPERADMIN,
]);

/**
 * Códigos de error FCM que indican un token inválido o no registrado
 * y deben desactivar el token automáticamente.
 */
export const INVALID_FCM_TOKEN_ERRORS: ReadonlySet<string> = new Set([
  'UNREGISTERED',
  'INVALID_ARGUMENT',
  'messaging/registration-token-not-registered',
  'messaging/invalid-registration-token',
  'messaging/invalid-argument',
]);

export const PUSH_FIREBASE_APP_NAME = 'nexol-pos-push';
export const PUSH_LOG_RETENTION_DAYS = 30;
export const PUSH_INBOX_RETENTION_DAYS = 60;
export const PUSH_INBOX_DEFAULT_TAKE = 30;
export const PUSH_INBOX_MAX_TAKE = 50;
export const DEFAULT_DEDUPE_WINDOW_MINUTES = 60;
export const FCM_MULTICAST_BATCH_SIZE = 500;
export const PUSH_TEST_COOLDOWN_MS = 60 * 1000;
export const PUSH_BROADCAST_COOLDOWN_MS = 5 * 60 * 1000;
export const PUSH_DEDUPE_LOCK_NAMESPACE = 3000200;
export const PUSH_MORNING_CRON_LOCK_ID = 3000301;
export const PUSH_EVENING_CRON_LOCK_ID = 3000302;
export const PUSH_SCHEDULED_TICK_LOCK_ID = 3000303;
export const PUSH_BATCH_BUSINESSES_SIZE = 50;
