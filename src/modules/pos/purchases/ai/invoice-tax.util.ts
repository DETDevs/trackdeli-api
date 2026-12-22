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
  /** 392a: Solo presente cuando linePrices === 'MISMATCH' */
  suspectLines?: InvoiceSuspectLine[];
  /** 392a: Presente cuando linePrices === 'MISMATCH' y no hay líneas anómalas */
  suspectHint?: InvoiceSuspectHint;
}

export interface DetectInvoiceTaxInput {
  lines: Array<{
    quantity: number;
    unitCost: number | null;
  }>;
  subtotal: number | null;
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
      const qty = Number(l.quantity);
      const uc = l.unitCost != null ? Number(l.unitCost) : NaN;
      if (!Number.isFinite(qty) || !Number.isFinite(uc)) return acc;
      return acc + qty * uc;
    }, 0),
  );

  const subtotal = toFiniteOrNull(input.subtotal);
  const tax = toFiniteOrNull(input.tax);
  const total = toFiniteOrNull(input.total);

  // Referencia efectiva de subtotal cuando falta subtotal explícito pero vienen total y tax
  const effectiveSubtotal =
    subtotal != null && subtotal > 0
      ? subtotal
      : total != null && tax != null && tax >= 0 && total > tax
        ? round2(total - tax)
        : null;

  // Referencia efectiva de total cuando falta total explícito pero vienen subtotal y tax
  const effectiveTotal =
    total != null && total > 0
      ? total
      : effectiveSubtotal != null && tax != null && tax >= 0
        ? round2(effectiveSubtotal + tax)
        : null;

  let taxRate: number | null = null;
  if (tax != null && tax > 0 && effectiveSubtotal != null && effectiveSubtotal > 0) {
    taxRate = round2(tax / effectiveSubtotal);
  } else if (
    effectiveTotal != null &&
    effectiveSubtotal != null &&
    effectiveSubtotal > 0 &&
    effectiveTotal > effectiveSubtotal
  ) {
    taxRate = round2(effectiveTotal / effectiveSubtotal - 1);
  } else {
    taxRate = normalizeHeaderTaxRate(input.headerTaxRate);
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
    const matchesTotal = Math.abs(diffTotal) <= tol;
    const matchesSubtotal = Math.abs(diffSubtotal) <= tol;

    if (matchesTotal && !matchesSubtotal) {
      const pctLabel =
        taxRate != null && taxRate > 0 ? ` (${Math.round(taxRate * 100)} %)` : '';
      return {
        linePrices: 'INCLUDED',
        taxRate,
        sumLines,
        subtotal: subtotal ?? effectiveSubtotal,
        tax,
        total: total ?? effectiveTotal,
        difference: diffTotal,
        source: 'TOTALS',
        message: `Los precios de esta factura ya incluyen IVA${pctLabel}.`,
      };
    }

    if (matchesSubtotal) {
      const pctLabel =
        taxRate != null && taxRate > 0 ? ` (${Math.round(taxRate * 100)} % aparte)` : '';
      return {
        linePrices: 'EXCLUDED',
        taxRate,
        sumLines,
        subtotal: subtotal ?? effectiveSubtotal,
        tax,
        total: total ?? effectiveTotal,
        difference: diffSubtotal,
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
