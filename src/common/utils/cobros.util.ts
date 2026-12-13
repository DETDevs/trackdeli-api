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
