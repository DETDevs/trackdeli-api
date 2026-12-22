/**
 * 392a — Revisión pura por línea de factura para identificar qué producto causa un descuadre:
 * - LINE_TOTAL_MISMATCH: |quantity × unitCost − lineTotal| > máx(0.10, 0.5 % de |lineTotal|)
 * - COST_OUTLIER: costo base > 3× o < 1/3 del último costo base conocido del producto
 * - UNKNOWN: sin lineTotal impreso (y sin outlier de costo) — cero falsos positivos
 * - OK: línea coherente
 */

export type InvoiceLineCheckStatus =
  | 'OK'
  | 'LINE_TOTAL_MISMATCH'
  | 'COST_OUTLIER'
  | 'UNKNOWN';

export interface InvoiceLineCheck {
  status: InvoiceLineCheckStatus;
  expected: number | null;
  computed: number | null;
  lastBaseUnitCost: number | null;
  message: string | null;
}

export interface InvoiceSuspectLine {
  lineNumber: number;
  description: string;
  status: 'LINE_TOTAL_MISMATCH' | 'COST_OUTLIER';
  contribution: number;
}

export type InvoiceSuspectHint = 'MISSING_LINE_OR_DISCOUNT';

export interface CheckInvoiceLineInput {
  quantity: number;
  unitCost: number | null;
  unitCostWithoutTax?: number | null;
  lineTotal: number | null;
  conversionFactor?: number | null;
  lastBaseUnitCost?: number | null;
  currencySymbol?: string;
}

export const LINE_TOTAL_MIN_TOLERANCE = 0.1;
export const LINE_TOTAL_REL_TOLERANCE = 0.005; // 0.5 %
export const COST_OUTLIER_MAX_RATIO = 3;
export const COST_OUTLIER_MIN_RATIO = 1 / 3;

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function formatMoneyEs(n: number): string {
  return n.toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

export function calcLineTotalTolerance(expectedLineTotal: number): number {
  return Math.max(
    LINE_TOTAL_MIN_TOLERANCE,
    Math.abs(expectedLineTotal) * LINE_TOTAL_REL_TOLERANCE,
  );
}

export function checkInvoiceLine(
  input: CheckInvoiceLineInput,
): InvoiceLineCheck {
  const currencySymbol = input.currencySymbol || 'C$';
  const qty = Number(input.quantity);
  const rawCost =
    input.unitCost != null && Number.isFinite(Number(input.unitCost))
      ? Number(input.unitCost)
      : null;

  const computed =
    rawCost != null && Number.isFinite(qty) && qty > 0
      ? round2(qty * rawCost)
      : null;
  const expected =
    input.lineTotal != null && Number.isFinite(Number(input.lineTotal))
      ? round2(Number(input.lineTotal))
      : null;
  const lastBaseUnitCost =
    input.lastBaseUnitCost != null &&
    Number.isFinite(Number(input.lastBaseUnitCost)) &&
    Number(input.lastBaseUnitCost) > 0
      ? round4(Number(input.lastBaseUnitCost))
      : null;

  // 1. Revisión de importe impreso vs quantity × unitCost
  if (expected != null && computed != null) {
    const tol = calcLineTotalTolerance(expected);
    if (Math.abs(computed - expected) > tol) {
      return {
        status: 'LINE_TOTAL_MISMATCH',
        expected,
        computed,
        lastBaseUnitCost,
        message: `El total de esta línea no coincide con la factura: dice ${currencySymbol}${formatMoneyEs(expected)}, calculado ${currencySymbol}${formatMoneyEs(computed)}.`,
      };
    }
  }

  // 2. Revisión contra último costo base del producto (> 3× o < 1/3)
  if (lastBaseUnitCost != null && rawCost != null && rawCost > 0) {
    const factor =
      input.conversionFactor != null &&
      Number.isFinite(Number(input.conversionFactor)) &&
      Number(input.conversionFactor) > 0
        ? Number(input.conversionFactor)
        : 1;
    const costForBase =
      input.unitCostWithoutTax != null &&
      Number.isFinite(Number(input.unitCostWithoutTax)) &&
      Number(input.unitCostWithoutTax) > 0
        ? Number(input.unitCostWithoutTax)
        : rawCost;
    const baseCost = round4(costForBase / factor);
    const ratio = baseCost / lastBaseUnitCost;

    if (ratio > COST_OUTLIER_MAX_RATIO) {
      return {
        status: 'COST_OUTLIER',
        expected,
        computed,
        lastBaseUnitCost,
        message: `El costo base (${currencySymbol}${formatMoneyEs(baseCost)}) es ${ratio.toFixed(1)}× mayor al último costo registrado (${currencySymbol}${formatMoneyEs(lastBaseUnitCost)}). Revisá este precio.`,
      };
    }
    if (ratio < COST_OUTLIER_MIN_RATIO) {
      return {
        status: 'COST_OUTLIER',
        expected,
        computed,
        lastBaseUnitCost,
        message: `El costo base (${currencySymbol}${formatMoneyEs(baseCost)}) es menos de un tercio del último costo registrado (${currencySymbol}${formatMoneyEs(lastBaseUnitCost)}). Revisá este precio.`,
      };
    }
  }

  // 3. Sin importe impreso (y sin outlier de costo) -> UNKNOWN sin falsos positivos
  if (expected == null || computed == null) {
    return {
      status: 'UNKNOWN',
      expected,
      computed,
      lastBaseUnitCost,
      message: null,
    };
  }

  // 4. Coherente
  return {
    status: 'OK',
    expected,
    computed,
    lastBaseUnitCost,
    message: null,
  };
}

/**
 * 392a (#3) — Construye suspectLines (ordenadas por cuánto aportan a la diferencia)
 * o suspectHint: 'MISSING_LINE_OR_DISCOUNT' cuando taxDetection.linePrices === 'MISMATCH'.
 */
export function buildSuspectLinesForMismatch(
  lines: Array<{
    lineNumber: number;
    description: string;
    quantity: number;
    conversionFactor?: number | null;
    lineCheck: InvoiceLineCheck;
  }>,
): {
  suspectLines: InvoiceSuspectLine[];
  suspectHint?: InvoiceSuspectHint;
} {
  const suspects: InvoiceSuspectLine[] = [];

  for (const line of lines) {
    const lc = line.lineCheck;
    if (lc.status === 'LINE_TOTAL_MISMATCH') {
      const contribution =
        lc.computed != null && lc.expected != null
          ? round2(lc.computed - lc.expected)
          : 0;
      suspects.push({
        lineNumber: line.lineNumber,
        description: line.description,
        status: 'LINE_TOTAL_MISMATCH',
        contribution,
      });
    } else if (lc.status === 'COST_OUTLIER') {
      const factor =
        line.conversionFactor != null && Number(line.conversionFactor) > 0
          ? Number(line.conversionFactor)
          : 1;
      const expectedFromHist =
        lc.lastBaseUnitCost != null
          ? round2(line.quantity * lc.lastBaseUnitCost * factor)
          : null;
      const contribution =
        lc.computed != null && expectedFromHist != null
          ? round2(lc.computed - expectedFromHist)
          : lc.computed ?? 0;
      suspects.push({
        lineNumber: line.lineNumber,
        description: line.description,
        status: 'COST_OUTLIER',
        contribution,
      });
    }
  }

  suspects.sort(
    (a, b) =>
      Math.abs(b.contribution) - Math.abs(a.contribution) ||
      (a.status === 'LINE_TOTAL_MISMATCH' ? 0 : 1) -
        (b.status === 'LINE_TOTAL_MISMATCH' ? 0 : 1) ||
      a.lineNumber - b.lineNumber,
  );

  if (suspects.length === 0) {
    return {
      suspectLines: [],
      suspectHint: 'MISSING_LINE_OR_DISCOUNT',
    };
  }

  return { suspectLines: suspects };
}
