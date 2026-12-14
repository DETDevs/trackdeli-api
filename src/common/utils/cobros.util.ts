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
