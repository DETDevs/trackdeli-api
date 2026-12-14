import {
  addDaysToDateStr,
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
  formatYearMonthDay,
  getDaysInMonth,
} from '../../common/utils/date.util';
import { CobrosAccountStatus } from '../../common/utils/cobros.util';

export function toCents(v: any): number {
  if (v === null || v === undefined) return 0;
  return Math.round(Number(v) * 100);
}

export function fromCents(cents: number): number {
  return Math.round(cents) / 100;
}

export function toManaguaYmd(input: Date | string): string {
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      return trimmed;
    }
    return formatDateInTimezone(new Date(trimmed), DEFAULT_BUSINESS_TIMEZONE);
  }
  return formatDateInTimezone(input, DEFAULT_BUSINESS_TIMEZONE);
}

/**
 * Suma `months` meses calendario a una fecha `YYYY-MM-DD` siempre partiendo de `baseYmd`
 * (nunca iterando mes a mes para que el día no se corra en meses cortos).
 * Clampeado al último día del mes destino con `getDaysInMonth`.
 */
export function addMonthsToDateStr(baseYmd: string, months: number): string {
  const [y, m, d] = baseYmd.split('-').map(Number);
  const totalMonths = y * 12 + (m - 1) + months;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12 + 1;
  const clampedDay = Math.min(d, getDaysInMonth(targetYear, targetMonth));
  return formatYearMonthDay(targetYear, targetMonth, clampedDay);
}

/**
 * Resuelve si la mora aplica a un cargo según la política vigente y la categoría del cargo.
 */
export function resolveLateFeeApplies(
  settings: { lateFeeEnabled: boolean; lateFeeAppliesTo: string },
  category: string,
): boolean {
  if (!settings.lateFeeEnabled) return false;
  switch (settings.lateFeeAppliesTo) {
    case 'ALL':
      return true;
    case 'TUITION_AND_ENROLLMENT':
      return category === 'TUITION' || category === 'ENROLLMENT';
    case 'TUITION_ONLY':
    default:
      return category === 'TUITION';
  }
}

export interface LateFeeChargeInput {
  principalAmount: any;
  discountAmount?: any;
  dueDate: Date | string;
  graceEndsAt: Date | string;
  lateFeeEnabled: boolean;
  lateFeeApplies: boolean;
  lateFeeType: string; // FIXED | PERCENT
  lateFeeValue: any;
  lateFeeMode: string; // ONCE_PER_CHARGE | MONTHLY_ACCUMULATIVE
  lateFeeMaxAmount?: any;
  paidPrincipal?: any;
  paidLateFee?: any;
  waivedLateFee?: any;
  principalPaidAt?: Date | string | null;
  status?: string;
}

/**
 * Función pura de cálculo de mora a una fecha `asOfDate` (en America/Managua).
 * - Nunca persiste nada; se calcula bajo demanda.
 * - Devuelve 0 si `lateFeeApplies` o `lateFeeEnabled` es falso, si el cargo está `VOIDED`
 *   o si `effectiveAsOfYmd <= graceEndsAtYmd`.
 * - La mora deja de crecer al llegar a `principalPaidAt` (o a `freezeDate` para alumnos no activos).
 * - `ONCE_PER_CHARGE`: 1 sola vez al vencer la gracia.
 * - `MONTHLY_ACCUMULATIVE`: 1 vez al día siguiente de `graceEndsAt` + 1 por cada mes calendario completo
 *   calculado desde `firstLateFeeDate = addDaysToDateStr(graceEndsAtYmd, 1)` con `addMonthsToDateStr`.
 * - `PERCENT`: sobre el capital original neto del cargo (`principalAmount - discountAmount`), redondeado al centavo.
 * - Respeta tope `lateFeeMaxAmount` si existe.
 */
export function computeLateFee(
  charge: LateFeeChargeInput,
  asOfDate: Date | string,
  freezeDate?: Date | string | null,
): number {
  if (!charge.lateFeeApplies || !charge.lateFeeEnabled) return 0;
  if (charge.status === 'VOIDED') return 0;

  const netPrincipalCents = Math.max(
    0,
    toCents(charge.principalAmount) - toCents(charge.discountAmount ?? 0),
  );
  if (netPrincipalCents <= 0) return 0;

  let effectiveAsOfYmd = toManaguaYmd(asOfDate);
  if (!effectiveAsOfYmd) return 0;

  if (charge.principalPaidAt) {
    const paidYmd = toManaguaYmd(charge.principalPaidAt);
    if (paidYmd && paidYmd < effectiveAsOfYmd) {
      effectiveAsOfYmd = paidYmd;
    }
  }

  if (freezeDate) {
    const freezeYmd = toManaguaYmd(freezeDate);
    if (freezeYmd && freezeYmd < effectiveAsOfYmd) {
      effectiveAsOfYmd = freezeYmd;
    }
  }

  const graceEndsAtYmd = toManaguaYmd(charge.graceEndsAt);
  if (!graceEndsAtYmd || effectiveAsOfYmd <= graceEndsAtYmd) {
    return 0;
  }

  let periods = 1;
  if (charge.lateFeeMode === 'MONTHLY_ACCUMULATIVE') {
    const firstLateFeeDate = addDaysToDateStr(graceEndsAtYmd, 1);
    let k = 0;
    // Límite defensivo de 100 años (1200 meses)
    while (k < 1200 && addMonthsToDateStr(firstLateFeeDate, k + 1) <= effectiveAsOfYmd) {
      k++;
    }
    periods = k + 1;
  }

  let perPeriodCents: number;
  if (charge.lateFeeType === 'PERCENT') {
    const rateBps = Math.round(Number(charge.lateFeeValue || 0) * 100);
    perPeriodCents = Math.round((netPrincipalCents * rateBps) / 10000);
  } else {
    perPeriodCents = toCents(charge.lateFeeValue);
  }

  if (perPeriodCents <= 0) return 0;

  let totalCents = perPeriodCents * periods;

  if (charge.lateFeeMaxAmount !== null && charge.lateFeeMaxAmount !== undefined) {
    const maxCents = toCents(charge.lateFeeMaxAmount);
    if (maxCents > 0 && totalCents > maxCents) {
      totalCents = maxCents;
    }
  }

  return fromCents(Math.max(0, totalCents));
}

export interface ComputedChargeAmounts {
  principalAmount: number;
  discountAmount: number;
  netPrincipal: number;
  paidPrincipal: number;
  remainingPrincipal: number;
  generatedLateFee: number;
  paidLateFee: number;
  waivedLateFee: number;
  pendingLateFee: number;
  balance: number;
  dueDateYmd: string;
  graceEndsAtYmd: string;
  isOverdue: boolean;
  isInGrace: boolean;
}

export function computeChargeAmounts(
  charge: LateFeeChargeInput,
  asOfDate: Date | string,
  freezeDate?: Date | string | null,
): ComputedChargeAmounts {
  const principalCents = toCents(charge.principalAmount);
  const discountCents = toCents(charge.discountAmount ?? 0);
  const netPrincipalCents = Math.max(0, principalCents - discountCents);
  const paidPrincipalCents = toCents(charge.paidPrincipal ?? 0);
  const remainingPrincipalCents = Math.max(0, netPrincipalCents - paidPrincipalCents);

  const generatedLateFee = computeLateFee(charge, asOfDate, freezeDate);
  const generatedLateFeeCents = toCents(generatedLateFee);
  const paidLateFeeCents = toCents(charge.paidLateFee ?? 0);
  const waivedLateFeeCents = toCents(charge.waivedLateFee ?? 0);
  const pendingLateFeeCents = Math.max(
    0,
    generatedLateFeeCents - paidLateFeeCents - waivedLateFeeCents,
  );

  const balanceCents =
    charge.status === 'VOIDED' ? 0 : remainingPrincipalCents + pendingLateFeeCents;

  const asOfYmd = toManaguaYmd(asOfDate);
  const dueDateYmd = toManaguaYmd(charge.dueDate);
  const graceEndsAtYmd = toManaguaYmd(charge.graceEndsAt);

  const hasOpenBalance = charge.status !== 'VOIDED' && balanceCents > 0;
  const isOverdue = hasOpenBalance && graceEndsAtYmd < asOfYmd;
  const isInGrace =
    hasOpenBalance && !isOverdue && dueDateYmd < asOfYmd && asOfYmd <= graceEndsAtYmd;

  return {
    principalAmount: fromCents(principalCents),
    discountAmount: fromCents(discountCents),
    netPrincipal: fromCents(netPrincipalCents),
    paidPrincipal: fromCents(paidPrincipalCents),
    remainingPrincipal: fromCents(remainingPrincipalCents),
    generatedLateFee: fromCents(generatedLateFeeCents),
    paidLateFee: fromCents(paidLateFeeCents),
    waivedLateFee: fromCents(waivedLateFeeCents),
    pendingLateFee: fromCents(pendingLateFeeCents),
    balance: fromCents(balanceCents),
    dueDateYmd,
    graceEndsAtYmd,
    isOverdue,
    isInGrace,
  };
}

/**
 * Resuelve la fecha de congelación de mora de un alumno según su estado.
 * Alumnos ACTIVE no congelan mora; alumnos WITHDRAWN / GRADUATED / SUSPENDED congelan
 * en `withdrawnAt ?? updatedAt` para no generar nueva mora conservando la ya acumulada.
 */
export function resolveStudentFreezeDate(student?: {
  status?: string | null;
  withdrawnAt?: Date | string | null;
  updatedAt?: Date | string | null;
} | null): Date | string | null {
  if (!student || student.status === 'ACTIVE') return null;
  return student.withdrawnAt ?? student.updatedAt ?? null;
}

/**
 * Calcula estado de cuenta (`AL_DIA` | `EN_GRACIA` | `EN_MORA`) y monto vencido (`overdueAmount`)
 * a partir de los cargos no anulados de un alumno a una fecha en Managua.
 * Un cargo que vence hoy (`dueDateYmd === asOfYmd`) es `AL_DIA`.
 */
export function summarizeStudentAccountStatus(
  charges: LateFeeChargeInput[],
  asOfDate: Date | string,
  freezeDate?: Date | string | null,
): { accountStatus: CobrosAccountStatus; overdueAmount: number } {
  let hasOverdue = false;
  let hasInGrace = false;
  let overdueCents = 0;

  for (const ch of charges) {
    if (ch.status === 'VOIDED' || ch.status === 'PAID') continue;
    const calc = computeChargeAmounts(ch, asOfDate, freezeDate);
    if (calc.balance <= 0) continue;

    if (calc.isOverdue) {
      hasOverdue = true;
      overdueCents += toCents(calc.balance);
    } else if (calc.isInGrace) {
      hasInGrace = true;
    }
  }

  if (hasOverdue) {
    return { accountStatus: 'EN_MORA', overdueAmount: fromCents(overdueCents) };
  }
  if (hasInGrace) {
    return { accountStatus: 'EN_GRACIA', overdueAmount: 0 };
  }
  return { accountStatus: 'AL_DIA', overdueAmount: 0 };
}

/**
 * Calcula los descuentos aplicables al generar un cargo `TUITION`:
 * - Beca del alumno (si `discountsEnabled` está activo).
 * - Descuento por hermanos (si `siblingDiscountEnabled` está activo y `siblingOrder >= siblingDiscountAppliesFrom`).
 * Si aplican ambos se suman sin exceder `principalAmount`.
 */
export function computeTuitionDiscounts(params: {
  category: string;
  principalAmount: any;
  settings: {
    discountsEnabled: boolean;
    siblingDiscountEnabled: boolean;
    siblingDiscountType: string;
    siblingDiscountValue: any;
    siblingDiscountAppliesFrom: number;
  };
  student: {
    scholarshipType?: string | null;
    scholarshipValue?: any;
    scholarshipNote?: string | null;
  };
  siblingOrder: number | null;
}): { discountAmount: number; discountNote: string | null } {
  if (params.category !== 'TUITION') {
    return { discountAmount: 0, discountNote: null };
  }

  const principalCents = toCents(params.principalAmount);
  if (principalCents <= 0) {
    return { discountAmount: 0, discountNote: null };
  }

  let totalDiscountCents = 0;
  const notes: string[] = [];

  // 1. Beca del alumno
  if (
    params.settings.discountsEnabled &&
    params.student.scholarshipType &&
    params.student.scholarshipValue != null
  ) {
    const val = Number(params.student.scholarshipValue);
    let schCents = 0;
    if (params.student.scholarshipType === 'PERCENT' && val > 0) {
      const bps = Math.round(val * 100);
      schCents = Math.round((principalCents * bps) / 10000);
      const pctLabel = Number.isInteger(val) ? `${val}%` : `${val.toFixed(2)}%`;
      notes.push(
        params.student.scholarshipNote
          ? `Beca ${pctLabel} (${params.student.scholarshipNote})`
          : `Beca ${pctLabel}`,
      );
    } else if (params.student.scholarshipType === 'FIXED' && val > 0) {
      schCents = toCents(val);
      notes.push(
        params.student.scholarshipNote
          ? `Beca C$${fromCents(schCents).toFixed(2)} (${params.student.scholarshipNote})`
          : `Beca C$${fromCents(schCents).toFixed(2)}`,
      );
    }
    totalDiscountCents += Math.max(0, schCents);
  }

  // 2. Descuento por hermanos
  if (
    params.settings.siblingDiscountEnabled &&
    params.siblingOrder !== null &&
    params.siblingOrder >= Number(params.settings.siblingDiscountAppliesFrom || 2)
  ) {
    const sibVal = Number(params.settings.siblingDiscountValue || 0);
    let sibCents = 0;
    if (params.settings.siblingDiscountType === 'PERCENT' && sibVal > 0) {
      const bps = Math.round(sibVal * 100);
      sibCents = Math.round((principalCents * bps) / 10000);
      const pctLabel = Number.isInteger(sibVal) ? `${sibVal}%` : `${sibVal.toFixed(2)}%`;
      notes.push(`Descuento por hermanos (${params.siblingOrder}.º hijo, ${pctLabel})`);
    } else if (params.settings.siblingDiscountType === 'FIXED' && sibVal > 0) {
      sibCents = toCents(sibVal);
      notes.push(
        `Descuento por hermanos (${params.siblingOrder}.º hijo, C$${fromCents(sibCents).toFixed(2)})`,
      );
    }
    totalDiscountCents += Math.max(0, sibCents);
  }

  const cappedCents = Math.min(principalCents, totalDiscountCents);
  if (cappedCents <= 0) {
    return { discountAmount: 0, discountNote: null };
  }

  return {
    discountAmount: fromCents(cappedCents),
    discountNote: notes.length > 0 ? notes.join(' + ') : null,
  };
}
