export const COBROS_VERTICALS = ['COLEGIO', 'AGUA', 'GENERICO'] as const;
export type CobrosVertical = (typeof COBROS_VERTICALS)[number];

export const COBROS_LATE_FEE_TYPES = ['FIXED', 'PERCENT'] as const;
export type CobrosLateFeeType = (typeof COBROS_LATE_FEE_TYPES)[number];

export const COBROS_LATE_FEE_MODES = [
  'ONCE_PER_CHARGE',
  'MONTHLY_ACCUMULATIVE',
] as const;
export type CobrosLateFeeMode = (typeof COBROS_LATE_FEE_MODES)[number];

export const COBROS_LATE_FEE_APPLIES_TO = [
  'TUITION_ONLY',
  'TUITION_AND_ENROLLMENT',
  'ALL',
] as const;
export type CobrosLateFeeAppliesTo = (typeof COBROS_LATE_FEE_APPLIES_TO)[number];

export const COBROS_PARTIAL_PAYMENT_ORDERS = [
  'LATE_FEE_FIRST',
  'PRINCIPAL_FIRST',
] as const;
export type CobrosPartialPaymentOrder = (typeof COBROS_PARTIAL_PAYMENT_ORDERS)[number];

export const COBROS_CHARGE_SELECTIONS = ['OLDEST_FIRST', 'FREE'] as const;
export type CobrosChargeSelection = (typeof COBROS_CHARGE_SELECTIONS)[number];

export const COBROS_SIBLING_DISCOUNT_TYPES = ['PERCENT', 'FIXED'] as const;
export type CobrosSiblingDiscountType = (typeof COBROS_SIBLING_DISCOUNT_TYPES)[number];

export function normalizeCobrosVertical(raw?: string | null): CobrosVertical | null {
  if (raw === undefined || raw === null) return null;
  const upper = String(raw).trim().toUpperCase();
  if ((COBROS_VERTICALS as readonly string[]).includes(upper)) {
    return upper as CobrosVertical;
  }
  return null;
}

export const COBROS_PLAN_CATEGORIES = ['ENROLLMENT', 'TUITION', 'OTHER'] as const;
export type CobrosPlanCategory = (typeof COBROS_PLAN_CATEGORIES)[number];

export const COBROS_PLAN_FREQUENCIES = ['MONTHLY', 'ONCE'] as const;
export type CobrosPlanFrequency = (typeof COBROS_PLAN_FREQUENCIES)[number];

export const COBROS_STUDENT_STATUSES = [
  'ACTIVE',
  'WITHDRAWN',
  'GRADUATED',
  'SUSPENDED',
] as const;
export type CobrosStudentStatus = (typeof COBROS_STUDENT_STATUSES)[number];

export const COBROS_SCHOLARSHIP_TYPES = ['PERCENT', 'FIXED'] as const;
export type CobrosScholarshipType = (typeof COBROS_SCHOLARSHIP_TYPES)[number];

export const COBROS_STUDENT_CODE_PREFIX = 'A';

export function formatStudentCode(num: number): string {
  return `${COBROS_STUDENT_CODE_PREFIX}-${String(num).padStart(4, '0')}`;
}

export function formatUnitStudentCode(prefix: string, num: number): string {
  const cleanPrefix = (prefix || COBROS_STUDENT_CODE_PREFIX).trim().toUpperCase();
  return `${cleanPrefix}-${String(num).padStart(4, '0')}`;
}

/**
 * Escapa comodines de LIKE (`\`, `%`, `_`) para búsquedas seguras parametrizadas con `ESCAPE '\'`.
 */
export function escapeLikePattern(raw: string): string {
  return raw.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

export const PG_ACCENT_SRC = 'áéíóúüñÁÉÍÓÚÜÑàèìòùÀÈÌÒÙâêîôûÂÊÎÔÛäëïöÄËÏÖ';
export const PG_ACCENT_DST = 'aeiouunaeiouunaeiouaeiouaeiouaeiouaeioaeio';

export const COBROS_CHARGE_KINDS = ['PLAN', 'EXTRA'] as const;
export type CobrosChargeKind = (typeof COBROS_CHARGE_KINDS)[number];

export const COBROS_CHARGE_STATUSES = [
  'PENDING',
  'PARTIAL',
  'PAID',
  'VOIDED',
] as const;
export type CobrosChargeStatus = (typeof COBROS_CHARGE_STATUSES)[number];

export const COBROS_ACCOUNT_STATUSES = [
  'AL_DIA',
  'EN_GRACIA',
  'EN_MORA',
] as const;
export type CobrosAccountStatus = (typeof COBROS_ACCOUNT_STATUSES)[number];

export const COBROS_MONTH_NAMES_ES = [
  '',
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
] as const;

export const COBROS_DAILY_CHARGES_CRON_LOCK_ID = 340018;

export const COBROS_CASH_MOVEMENT_TYPES = ['IN', 'OUT'] as const;
export type CobrosCashMovementType = (typeof COBROS_CASH_MOVEMENT_TYPES)[number];

export const COBROS_CURRENCIES = ['NIO', 'USD'] as const;
export type CobrosCurrency = (typeof COBROS_CURRENCIES)[number];

export const COBROS_PAYMENT_METHODS = ['CASH_NIO', 'CASH_USD', 'TRANSFER'] as const;
export type CobrosPaymentMethod = (typeof COBROS_PAYMENT_METHODS)[number];

export const COBROS_PAYMENT_STATUSES = ['COMPLETED', 'VOIDED'] as const;
export type CobrosPaymentStatus = (typeof COBROS_PAYMENT_STATUSES)[number];

export const COBROS_EXCESS_TARGETS = ['CHANGE', 'CREDIT'] as const;
export type CobrosExcessTarget = (typeof COBROS_EXCESS_TARGETS)[number];

export function formatCobrosReceiptNumber(prefix: string, num: number): string {
  const cleanPrefix = (prefix || 'REC').trim().toUpperCase();
  return `${cleanPrefix}-${String(num).padStart(6, '0')}`;
}

export function formatSolvencyNumber(num: number): string {
  return `SOL-${String(num).padStart(4, '0')}`;
}

export const COBROS_NOTICE_TYPES = [
  'UPCOMING_DUE_3D',
  'NEW_ARREARS_7D',
  'CASH_OPEN_PREVIOUS_DAY',
  'MISSING_MONTH_CHARGES',
  'EXCHANGE_RATE_STALE_7D',
  'VOIDED_PAYMENTS_TODAY',
  'DISBURSEMENTS_PENDING_AUTH',
  'DISBURSEMENTS_PENDING_PAY',
  'WITHHOLDINGS_UNREMITTED_PREV_MONTH',
] as const;
export type CobrosNoticeType = (typeof COBROS_NOTICE_TYPES)[number];

export const COBROS_DISBURSEMENT_DOC_TYPES = [
  'AUTHORIZATION',
  'VOUCHER',
  'WITHHOLDING_CERTIFICATE',
] as const;
export type CobrosDisbursementDocType = (typeof COBROS_DISBURSEMENT_DOC_TYPES)[number];

export const COBROS_DISBURSEMENT_STATUSES = [
  'DRAFT',
  'AUTHORIZED',
  'FUNDS_RECEIVED',
  'PAID',
  'VOIDED',
] as const;
export type CobrosDisbursementStatus = (typeof COBROS_DISBURSEMENT_STATUSES)[number];

export const COBROS_DISBURSEMENT_DEFAULT_PREFIXES: Record<CobrosDisbursementDocType, string> = {
  AUTHORIZATION: 'AUT',
  VOUCHER: 'EGR',
  WITHHOLDING_CERTIFICATE: 'RET',
};

export const COBROS_RECURRING_DISBURSEMENTS_CRON_LOCK_ID = 340048;

export const COBROS_EXPENSE_METHODS = ['CASH', 'TRANSFER', 'OTHER'] as const;
export type CobrosExpenseMethod = (typeof COBROS_EXPENSE_METHODS)[number];

export const COBROS_EXPENSE_STATUSES = ['ACTIVE', 'VOIDED'] as const;
export type CobrosExpenseStatus = (typeof COBROS_EXPENSE_STATUSES)[number];

export const COBROS_DEFAULT_EXPENSE_CATEGORIES = [
  'Salarios',
  'Servicios básicos',
  'Mantenimiento',
  'Materiales y útiles',
  'Otros',
] as const;

export const COBROS_MAX_REPORT_DAYS = 400;

export const COBROS_IMPORT_MAX_ROWS = 1000;

export const COBROS_STUDENTS_TEMPLATE_HEADERS = [
  'Código',
  'Nombre completo',
  'Grado',
  'Sección',
  'Nombre del tutor',
  'Teléfono del tutor',
  'Cédula del tutor',
  'Fecha de ingreso',
  'Notas',
] as const;

export const COBROS_STUDENTS_EXPORT_HEADERS = [
  ...COBROS_STUDENTS_TEMPLATE_HEADERS,
  'Estado',
  'Estado de cuenta',
  'Saldo vencido (C$)',
] as const;

/**
 * Normaliza texto para comparación sin tildes, sin distinción de mayúsculas
 * y colapsando espacios repetidos.
 */
export function normalizeCobrosText(raw?: string | null): string {
  if (raw === null || raw === undefined) return '';
  return String(raw)
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ');
}

/**
 * Normaliza teléfono de tutor: conserva solo dígitos y, si queda con 11 dígitos
 * empezando por 505, quita el prefijo 505 ("+505 8822-3301" === "8822-3301" === "88223301").
 */
export function normalizeCobrosPhone(raw?: string | null): string {
  const digits = String(raw || '').replace(/\D/g, '');
  if (digits.length === 11 && digits.startsWith('505')) {
    return digits.slice(3);
  }
  return digits;
}
