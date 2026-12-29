/**
 * 391a — Función pura para detectar si los precios de línea de una factura
 * ya incluyen IVA (INCLUDED), no incluyen IVA (EXCLUDED), presentan descuadre real (MISMATCH)
 * o no tienen totales suficientes (UNKNOWN, con respaldo en memoria del proveedor).
 */

import {
  InvoiceSuspectHint,
  InvoiceSuspectLine,
} from './invoice-line-check.util';

export type InvoiceTaxLinePrices = 'INCLUDED' | 'EXCLUDED' | 'MISMATCH' | 'UNKNOWN';
export type InvoiceTaxDetectionSource = 'TOTALS' | 'SUPPLIER_HISTORY';

export interface InvoiceTaxDetection {
  linePrices: InvoiceTaxLinePrices;
  taxRate: number | null;
  sumLines: number;
  subtotal: number | null;
  tax: number | null;
  total: number | null;
  difference: number | null;
  source: InvoiceTaxDetectionSource;
  message: string | null;
  /** 452a: true si el descuento general parece aplicado después del IVA en vez de antes */
  discountOrderWarning?: boolean;
  /** 392a: Solo presente cuando linePrices === 'MISMATCH' */
  suspectLines?: InvoiceSuspectLine[];
  /** 392a: Presente cuando linePrices === 'MISMATCH' y no hay líneas anómalas */
  suspectHint?: InvoiceSuspectHint;
}

export interface DetectInvoiceTaxInput {
  lines: Array<{
    quantity: number;
    unitCost: number | null;
    lineTotal?: number | null;
    taxExempt?: boolean | null;
  }>;
  subtotal: number | null;
  discountAmount?: number | null;
  discountPct?: number | null;
  tax: number | null;
  total: number | null;
  headerTaxRate?: number | null;
  /** Memoria guardada en pos_suppliers.invoicePricesIncludeTax (null si aún no hay historial) */
  supplierInvoicePricesIncludeTax?: boolean | null;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

function toFiniteOrNull(v: number | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function normalizeHeaderTaxRate(v: number | null | undefined): number | null {
  const n = toFiniteOrNull(v);
  if (n == null || n <= 0) return null;
  if (n > 1 && n <= 100) return round2(n / 100);
  if (n <= 1) return round2(n);
  return null;
}

export function computeUnitCostWithoutTax(
  unitCost: number | null | undefined,
  taxRate: number | null | undefined,
): number | null {
  if (
    unitCost == null ||
    !Number.isFinite(Number(unitCost)) ||
    taxRate == null ||
    !Number.isFinite(Number(taxRate)) ||
    Number(taxRate) <= 0
  ) {
    return null;
  }
  return round4(Number(unitCost) / (1 + Number(taxRate)));
}

/**
 * 391a — Regla exacta de detección:
 * - sumLines = Σ quantity × unitCost de las líneas leídas.
 * - Si hay total y subtotal (o tax):
 *     tol = máx(1, 0.1 % del total).
 *     |sumLines − total| ≤ tol y |sumLines − subtotal| > tol -> INCLUDED.
 *     |sumLines − subtotal| ≤ tol -> EXCLUDED.
 *     Ninguna de las dos -> MISMATCH.
 * - Sin datos suficientes -> si hay memoria del proveedor, INCLUDED/EXCLUDED con source = SUPPLIER_HISTORY;
 *   si no, UNKNOWN.
 * - taxRate = round2(tax / subtotal); si no hay tax, round2((total / subtotal) - 1); si no se puede, null.
 */
export function detectInvoiceTaxInclusion(
  input: DetectInvoiceTaxInput,
): InvoiceTaxDetection {
  const lines = Array.isArray(input.lines) ? input.lines : [];
  const sumLines = round2(
    lines.reduce((acc, l) => {
      if (l.lineTotal != null && Number.isFinite(Number(l.lineTotal))) {
        return acc + Number(l.lineTotal);
      }
      const qty = Number(l.quantity);
      const uc = l.unitCost != null ? Number(l.unitCost) : NaN;
      if (!Number.isFinite(qty) || !Number.isFinite(uc)) return acc;
      return acc + qty * uc;
    }, 0),
  );

  const subtotal = toFiniteOrNull(input.subtotal);
  const rawDiscAmt = toFiniteOrNull(input.discountAmount);
  const rawDiscPct = toFiniteOrNull(input.discountPct);
  const tax = toFiniteOrNull(input.tax);
  const total = toFiniteOrNull(input.total);

  const generalDiscount =
    rawDiscAmt != null && rawDiscAmt > 0
      ? round2(rawDiscAmt)
      : rawDiscPct != null && rawDiscPct > 0 && subtotal != null && subtotal > 0
        ? round2(subtotal * (rawDiscPct / 100))
        : 0;

  // Referencia efectiva de subtotal (antes del descuento general si se conoce)
  const effectiveSubtotal =
    subtotal != null && subtotal > 0
      ? subtotal
      : total != null && tax != null && tax >= 0 && total > tax
        ? round2(total - tax + generalDiscount)
        : null;

  const effectiveNetSubtotal =
    effectiveSubtotal != null
      ? round2(Math.max(0, effectiveSubtotal - generalDiscount))
      : null;

  // Referencia efectiva de total cuando falta total explícito pero vienen subtotal y tax
  const effectiveTotal =
    total != null && total > 0
      ? total
      : effectiveNetSubtotal != null && tax != null && tax >= 0
        ? round2(effectiveNetSubtotal + tax)
        : null;

  // 452a (HACER A.6): Si hay líneas marcadas como exentas, calcular tasa sobre la base gravada
  const hasExemptLines = lines.some((l) => l.taxExempt === true);
  const headerRateNorm = normalizeHeaderTaxRate(input.headerTaxRate);

  let taxRate: number | null = null;
  if (hasExemptLines && headerRateNorm != null) {
    taxRate = headerRateNorm;
  } else if (
    tax != null &&
    tax > 0 &&
    effectiveNetSubtotal != null &&
    effectiveNetSubtotal > 0
  ) {
    const derived = round2(tax / effectiveNetSubtotal);
    taxRate = hasExemptLines && derived < 0.14 ? headerRateNorm ?? derived : derived;
  } else if (
    effectiveTotal != null &&
    effectiveNetSubtotal != null &&
    effectiveNetSubtotal > 0 &&
    effectiveTotal > effectiveNetSubtotal
  ) {
    taxRate = round2(effectiveTotal / effectiveNetSubtotal - 1);
  } else {
    taxRate = headerRateNorm;
  }

  // 452a (HACER B.3): Detectar si el descuento general parece aplicado DESPUÉS del IVA
  if (generalDiscount > 0 && tax != null && tax > 0 && effectiveSubtotal != null) {
    const rateToCheck = headerRateNorm ?? (taxRate != null && taxRate <= 0.3 ? taxRate : null);
    const exceedsMaxAfterDisc =
      rateToCheck != null &&
      effectiveNetSubtotal != null &&
      tax > round2(effectiveNetSubtotal * rateToCheck) + 1.0;
    const pctComputedAfterTax =
      rawDiscPct != null &&
      rawDiscPct > 0 &&
      rawDiscAmt != null &&
      Math.abs(rawDiscAmt - round2((effectiveSubtotal + tax) * (rawDiscPct / 100))) <= 1.0 &&
      Math.abs(rawDiscAmt - round2(effectiveSubtotal * (rawDiscPct / 100))) > 1.0;

    if (exceedsMaxAfterDisc || pctComputedAfterTax) {
      return {
        linePrices: 'MISMATCH',
        taxRate: rateToCheck,
        sumLines,
        subtotal: subtotal ?? effectiveSubtotal,
        tax,
        total: total ?? effectiveTotal,
        difference:
          effectiveTotal != null && effectiveNetSubtotal != null
            ? round2(effectiveNetSubtotal + tax - effectiveTotal)
            : null,
        source: 'TOTALS',
        discountOrderWarning: true,
        message:
          'El descuento general parece aplicado después del IVA en lugar de antes del IVA. Revisá los montos manualmente antes de registrar.',
      };
    }
  }

  const hasEnoughTotals =
    lines.length > 0 &&
    sumLines > 0 &&
    effectiveTotal != null &&
    effectiveSubtotal != null;

  if (hasEnoughTotals) {
    const tol = Math.max(1, Math.abs(effectiveTotal!) * 0.001);
    const diffTotal = round2(sumLines - effectiveTotal!);
    const diffSubtotal = round2(sumLines - effectiveSubtotal!);
    const diffNetSubtotal =
      effectiveNetSubtotal != null ? round2(sumLines - effectiveNetSubtotal) : diffSubtotal;
    const matchesTotal = Math.abs(diffTotal) <= tol;
    const matchesSubtotal =
      Math.abs(diffSubtotal) <= tol ||
      (generalDiscount > 0 && Math.abs(diffNetSubtotal) <= tol);
    // Si la factura trae precios con IVA incluido y descuento general antes de IVA,
    // sumLines puede coincidir con total + descuentoConIva
    const discWithTax =
      generalDiscount > 0 && taxRate != null && taxRate > 0
        ? round2(generalDiscount * (1 + taxRate))
        : generalDiscount;
    const diffTotalBeforeGeneralDisc =
      generalDiscount > 0 ? round2(sumLines - (effectiveTotal! + discWithTax)) : diffTotal;
    const matchesIncludedBeforeGeneralDisc =
      generalDiscount > 0 && Math.abs(diffTotalBeforeGeneralDisc) <= tol;

    if ((matchesTotal || matchesIncludedBeforeGeneralDisc) && !matchesSubtotal) {
      const pctLabel =
        taxRate != null && taxRate > 0 ? ` (${Math.round(taxRate * 100)} %)` : '';
      return {
        linePrices: 'INCLUDED',
        taxRate,
        sumLines,
        subtotal: subtotal ?? effectiveSubtotal,
        tax,
        total: total ?? effectiveTotal,
        difference: matchesTotal ? diffTotal : diffTotalBeforeGeneralDisc,
        source: 'TOTALS',
        message: `Los precios de esta factura ya incluyen IVA${pctLabel}.`,
      };
    }

    if (matchesSubtotal) {
      const pctLabel =
        taxRate != null && taxRate > 0 ? ` (${Math.round(taxRate * 100)} % aparte)` : '';
      const bestDiff =
        Math.abs(diffSubtotal) <= Math.abs(diffNetSubtotal) ? diffSubtotal : diffNetSubtotal;
      return {
        linePrices: 'EXCLUDED',
        taxRate,
        sumLines,
        subtotal: subtotal ?? effectiveSubtotal,
        tax,
        total: total ?? effectiveTotal,
        difference: bestDiff,
        source: 'TOTALS',
        message: `Los precios de esta factura no incluyen IVA${pctLabel}.`,
      };
    }

    // MISMATCH: descuadre real (no coincide ni con total ni con subtotal)
    const closerDiff =
      Math.abs(diffTotal) <= Math.abs(diffSubtotal) ? diffTotal : diffSubtotal;
    return {
      linePrices: 'MISMATCH',
      taxRate,
      sumLines,
      subtotal: subtotal ?? effectiveSubtotal,
      tax,
      total: total ?? effectiveTotal,
      difference: closerDiff,
      source: 'TOTALS',
      message:
        'La suma de las líneas no coincide ni con el subtotal ni con el total de la factura. Revisá cantidades o líneas faltantes.',
    };
  }

  // Sin totales suficientes -> consultar memoria por proveedor
  if (input.supplierInvoicePricesIncludeTax === true) {
    const pctLabel =
      taxRate != null && taxRate > 0 ? ` (${Math.round(taxRate * 100)} %)` : '';
    return {
      linePrices: 'INCLUDED',
      taxRate,
      sumLines,
      subtotal,
      tax,
      total,
      difference: null,
      source: 'SUPPLIER_HISTORY',
      message: `Según compras anteriores a este proveedor, los precios ya incluyen IVA${pctLabel}.`,
    };
  }

  if (input.supplierInvoicePricesIncludeTax === false) {
    return {
      linePrices: 'EXCLUDED',
      taxRate,
      sumLines,
      subtotal,
      tax,
      total,
      difference: null,
      source: 'SUPPLIER_HISTORY',
      message:
        'Según compras anteriores a este proveedor, los precios no incluyen IVA.',
    };
  }

  return {
    linePrices: 'UNKNOWN',
    taxRate,
    sumLines,
    subtotal,
    tax,
    total,
    difference: null,
    source: 'TOTALS',
    message: null,
  };
}
