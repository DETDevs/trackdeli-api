import { BadRequestException } from '@nestjs/common';
import { Prisma } from '@prisma/client';

/**
 * 452a — Helper puro para validar y calcular el desglose financiero real de una compra:
 * - subtotal y discountAmount se guardan SIEMPRE sin IVA.
 * - total de la compra es SIEMPRE el total real de la factura (con IVA y descuentos).
 * - El costo unitario del producto en inventario sigue costIncludesTax (true = con IVA, false = sin IVA)
 *   y siempre queda neto de descuento de línea y descuento general (repartido por mayor resto sin perder centavos).
 * - Si el cliente no envía ningún campo financiero nuevo (cliente legacy), mantiene el cálculo clásico exacto.
 */

export interface PurchaseFinancialItemInput {
  quantity: number;
  unitCost: number;
  lineTotal?: number | null;
  grossUnitCost?: number | null;
  lineDiscountPct?: number | null;
  lineDiscountAmount?: number | null;
  taxExempt?: boolean | null;
  taxAmount?: number | null;
}

export interface PurchaseFinancialHeaderInput {
  subtotal?: number | null;
  discountAmount?: number | null;
  discountPct?: number | null;
  taxAmount?: number | null;
  taxRate?: number | null;
  invoiceTotal?: number | null;
  costIncludesTax?: boolean | null;
  applyGeneralDiscountToItems?: boolean;
}

export interface ResolvedPurchaseFinancialItem {
  effectiveUnitCostDec: Prisma.Decimal;
  subtotalDec: Prisma.Decimal;
  grossUnitCostDec: Prisma.Decimal | null;
  lineDiscountPctDec: Prisma.Decimal | null;
  lineDiscountAmountDec: Prisma.Decimal | null;
  taxExempt: boolean | null;
  taxAmountDec: Prisma.Decimal | null;
  generalDiscountShare: number;
}

export interface ResolvedPurchaseFinancials {
  isLegacy: boolean;
  totalDec: Prisma.Decimal;
  subtotalDec: Prisma.Decimal | null;
  discountAmountDec: Prisma.Decimal | null;
  discountPctDec: Prisma.Decimal | null;
  taxAmountDec: Prisma.Decimal | null;
  taxRateDec: Prisma.Decimal | null;
  costIncludesTax: boolean | null;
  items: ResolvedPurchaseFinancialItem[];
}

export const HEADER_RECONCILIATION_TOLERANCE = 1.0;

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

/**
 * Reparte un monto en centavos (totalAmount) proporcionalmente según `weights`
 * usando el método de mayor resto (Largest Remainder / Hamilton), garantizando que
 * la suma de los montos redondeados a 2 decimales sea EXACTAMENTE `round2(totalAmount)`.
 */
export function distributeAmountLargestRemainder(
  totalAmount: number,
  weights: number[],
): number[] {
  const n = weights.length;
  if (n === 0) return [];
  const totalCents = Math.round(round2(totalAmount) * 100);
  if (totalCents === 0) return new Array(n).fill(0);

  const safeWeights = weights.map((w) => (Number.isFinite(w) && w > 0 ? w : 0));
  const sumW = safeWeights.reduce((a, b) => a + b, 0);
  if (sumW <= 0) {
    // Fallback uniforme si todos los pesos son 0
    const even = new Array(n).fill(1);
    return distributeAmountLargestRemainder(totalAmount, even);
  }

  const sign = totalCents < 0 ? -1 : 1;
  const absCents = Math.abs(totalCents);

  const entries = safeWeights.map((w, idx) => {
    const exact = (absCents * w) / sumW;
    const floorVal = Math.floor(exact);
    return {
      idx,
      floorVal,
      remainder: exact - floorVal,
      weight: w,
    };
  });

  let assigned = entries.reduce((a, e) => a + e.floorVal, 0);
  let remaining = absCents - assigned;

  // Desempate determinista: mayor resto, luego mayor peso, luego menor índice
  const sorted = [...entries].sort(
    (a, b) =>
      b.remainder - a.remainder ||
      b.weight - a.weight ||
      a.idx - b.idx,
  );

  for (let i = 0; i < remaining && i < sorted.length; i++) {
    sorted[i].floorVal += 1;
    assigned += 1;
  }

  const out = new Array<number>(n).fill(0);
  for (const e of entries) {
    out[e.idx] = (sign * e.floorVal) / 100;
  }
  return out;
}

/**
 * Tolerancia de líneas contra subtotal (452a):
 * max(0.50, suma de cantidad × 0.005), con tope de 0.5 % del subtotal.
 */
export function computeLinesSubtotalTolerance(
  totalQuantity: number,
  referenceSubtotal: number,
): number {
  const qtyTol = Math.max(0, totalQuantity) * 0.005;
  const pctCap = Math.abs(referenceSubtotal) * 0.005;
  const bounded = Math.min(qtyTol, pctCap);
  return round2(Math.max(0.5, bounded));
}

export function hasAnyPurchaseFinancialFields(
  header: PurchaseFinancialHeaderInput,
  items: PurchaseFinancialItemInput[],
): boolean {
  if (
    header.invoiceTotal !== undefined ||
    header.subtotal !== undefined ||
    header.discountAmount !== undefined ||
    header.discountPct !== undefined ||
    header.taxAmount !== undefined ||
    header.taxRate !== undefined ||
    header.costIncludesTax !== undefined ||
    header.applyGeneralDiscountToItems === true
  ) {
    return true;
  }
  return items.some(
    (it) =>
      it.lineTotal !== undefined ||
      it.grossUnitCost !== undefined ||
      it.lineDiscountPct !== undefined ||
      it.lineDiscountAmount !== undefined ||
      it.taxExempt !== undefined ||
      it.taxAmount !== undefined,
  );
}

export function resolvePurchaseFinancials(
  header: PurchaseFinancialHeaderInput,
  rawItems: PurchaseFinancialItemInput[],
): ResolvedPurchaseFinancials {
  if (!hasAnyPurchaseFinancialFields(header, rawItems)) {
    let legacyTotalDec = new Prisma.Decimal(0);
    const legacyItems: ResolvedPurchaseFinancialItem[] = rawItems.map((it) => {
      const unitCostDec = new Prisma.Decimal(it.unitCost);
      const subDec = new Prisma.Decimal(it.quantity).times(unitCostDec);
      legacyTotalDec = legacyTotalDec.plus(subDec);
      return {
        effectiveUnitCostDec: unitCostDec,
        subtotalDec: subDec,
        grossUnitCostDec: null,
        lineDiscountPctDec: null,
        lineDiscountAmountDec: null,
        taxExempt: null,
        taxAmountDec: null,
        generalDiscountShare: 0,
      };
    });
    return {
      isLegacy: true,
      totalDec: legacyTotalDec,
      subtotalDec: null,
      discountAmountDec: null,
      discountPctDec: null,
      taxAmountDec: null,
      taxRateDec: null,
      costIncludesTax: null,
      items: legacyItems,
    };
  }

  // 1. Normalizar líneas (evitar doble descuento por línea)
  const normalizedLines = rawItems.map((it, idx) => {
    const qty = Number(it.quantity);
    let unitCost = Number(it.unitCost);
    const lineTotal = toFiniteOrNull(it.lineTotal);
    let grossUnitCost = toFiniteOrNull(it.grossUnitCost);
    const lineDiscountPct = toFiniteOrNull(it.lineDiscountPct);
    let lineDiscountAmount = toFiniteOrNull(it.lineDiscountAmount);
    const taxExempt = Boolean(it.taxExempt);
    const explicitTaxAmount = toFiniteOrNull(it.taxAmount);

    if (explicitTaxAmount != null && explicitTaxAmount < 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_LINE_TAX_AMOUNT',
        message: `El IVA de la línea ${idx + 1} no puede ser negativo.`,
      });
    }
    if (taxExempt && explicitTaxAmount != null && explicitTaxAmount > 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'EXEMPT_ITEM_CANNOT_HAVE_TAX',
        message: `La línea ${idx + 1} está marcada como exenta de IVA y no puede tener monto de IVA mayor que 0.`,
      });
    }

    // Protección contra doble descuento por línea:
    // - Si ya viene grossUnitCost, asumimos que unitCost ya es neto de descuento de línea.
    // - Si NO viene grossUnitCost pero sí lineDiscountPct/lineDiscountAmount y lineTotal:
    //   comprobamos contra lineTotal si unitCost ya era neto o bruto.
    if (
      grossUnitCost == null &&
      lineTotal != null &&
      qty > 0 &&
      ((lineDiscountPct != null && lineDiscountPct > 0) ||
        (lineDiscountAmount != null && lineDiscountAmount > 0))
    ) {
      const tolLine = Math.max(0.05, Math.abs(lineTotal) * 0.002);
      const rawAmount = round2(qty * unitCost);
      if (Math.abs(rawAmount - lineTotal) <= tolLine) {
        // unitCost ya venía neto; no volver a descontar
        if (lineDiscountPct != null && lineDiscountPct > 0 && lineDiscountPct < 100) {
          grossUnitCost = round4(unitCost / (1 - lineDiscountPct / 100));
        } else if (lineDiscountAmount != null && lineDiscountAmount > 0) {
          grossUnitCost = round4((lineTotal + lineDiscountAmount) / qty);
        }
      } else if (
        lineDiscountPct != null &&
        lineDiscountPct > 0 &&
        lineDiscountPct < 100 &&
        Math.abs(round2(rawAmount * (1 - lineDiscountPct / 100)) - lineTotal) <= tolLine
      ) {
        // unitCost venía bruto; aplicar el descuento UNA sola vez
        grossUnitCost = round4(unitCost);
        unitCost = round4(unitCost * (1 - lineDiscountPct / 100));
      } else if (
        lineDiscountAmount != null &&
        lineDiscountAmount > 0 &&
        Math.abs(round2(rawAmount - lineDiscountAmount) - lineTotal) <= tolLine
      ) {
        grossUnitCost = round4(unitCost);
        unitCost = round4(Math.max(0, (rawAmount - lineDiscountAmount) / qty));
      }
    }

    if (grossUnitCost != null && lineDiscountAmount == null && qty > 0) {
      const diffAmt = round2(qty * (grossUnitCost - unitCost));
      if (diffAmt > 0) {
        lineDiscountAmount = diffAmt;
      }
    }

    // Decisión 3: si la línea trae su total impreso, usar ese para el cuadre contra el subtotal
    const lineBasisAmount =
      lineTotal != null ? round2(lineTotal) : round2(qty * unitCost);

    return {
      qty,
      unitCost: round4(unitCost),
      lineTotal,
      lineBasisAmount,
      grossUnitCost: grossUnitCost != null ? round4(grossUnitCost) : null,
      lineDiscountPct: lineDiscountPct != null ? round4(lineDiscountPct) : null,
      lineDiscountAmount: lineDiscountAmount != null ? round2(lineDiscountAmount) : null,
      taxExempt,
      explicitTaxAmount: explicitTaxAmount != null ? round2(explicitTaxAmount) : null,
    };
  });

  const rawLinesSum = round2(
    normalizedLines.reduce((acc, l) => acc + l.lineBasisAmount, 0),
  );
  const totalQtySum = normalizedLines.reduce((acc, l) => acc + l.qty, 0);

  const rawTaxAmount = toFiniteOrNull(header.taxAmount);
  const rawTaxRate = toFiniteOrNull(header.taxRate);
  const rawSubtotal = toFiniteOrNull(header.subtotal);
  const rawDiscountAmount = toFiniteOrNull(header.discountAmount);
  const rawDiscountPct = toFiniteOrNull(header.discountPct);
  const rawInvoiceTotal = toFiniteOrNull(header.invoiceTotal);
  const applyGeneralDiscount = Boolean(header.applyGeneralDiscountToItems);

  const normalizedTaxRate =
    rawTaxRate != null && rawTaxRate > 0
      ? rawTaxRate > 1 && rawTaxRate <= 100
        ? round4(rawTaxRate / 100)
        : round4(rawTaxRate)
      : null;

  const allItemsHaveExplicitTax = normalizedLines.every(
    (l) => l.explicitTaxAmount != null || l.taxExempt,
  );
  const explicitLinesTaxSum = round2(
    normalizedLines.reduce((acc, l) => acc + (l.explicitTaxAmount ?? 0), 0),
  );

  const taxAmount =
    rawTaxAmount != null
      ? round2(rawTaxAmount)
      : allItemsHaveExplicitTax && explicitLinesTaxSum > 0
        ? explicitLinesTaxSum
        : 0;

  if (taxAmount < 0) {
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      code: 'INVALID_PURCHASE_TAX',
      message: 'El monto de IVA de la factura no puede ser negativo.',
    });
  }

  // Resolver costIncludesTax si el cliente no lo envió explícitamente
  let costIncludesTax: boolean;
  if (header.costIncludesTax !== undefined && header.costIncludesTax !== null) {
    costIncludesTax = Boolean(header.costIncludesTax);
  } else if (taxAmount > 0 && rawInvoiceTotal != null) {
    const expectedNetSub = round2(rawInvoiceTotal - taxAmount);
    const diffToTotal = Math.abs(rawLinesSum - rawInvoiceTotal);
    const diffToNetSub = Math.abs(rawLinesSum - expectedNetSub);
    costIncludesTax = diffToTotal < diffToNetSub;
  } else {
    costIncludesTax = false;
  }

  // Tasa efectiva para convertir líneas con IVA incluido a base sin IVA cuando aplica
  let effectiveTaxRateForConversion = normalizedTaxRate;
  if (effectiveTaxRateForConversion == null && taxAmount > 0) {
    const approxBase =
      rawSubtotal != null && rawSubtotal > 0
        ? Math.max(0.01, rawSubtotal - (rawDiscountAmount ?? 0))
        : rawInvoiceTotal != null && rawInvoiceTotal > taxAmount
          ? rawInvoiceTotal - taxAmount
          : null;
    if (approxBase != null && approxBase > 0) {
      effectiveTaxRateForConversion = round4(taxAmount / approxBase);
    }
  }

  // Calcular monto sin IVA de cada línea (para validar contra subtotal y repartir descuento general)
  const lineExTaxBasis = normalizedLines.map((l) => {
    if (!costIncludesTax || taxAmount === 0 || l.taxExempt) {
      return l.lineBasisAmount;
    }
    if (l.explicitTaxAmount != null) {
      return round2(Math.max(0, l.lineBasisAmount - l.explicitTaxAmount));
    }
    if (effectiveTaxRateForConversion != null && effectiveTaxRateForConversion > 0) {
      return round2(l.lineBasisAmount / (1 + effectiveTaxRateForConversion));
    }
    return l.lineBasisAmount;
  });

  // Resolver subtotal (siempre sin IVA, antes del descuento general — Decisión 5)
  let subtotal: number;
  if (rawSubtotal != null) {
    subtotal = round2(rawSubtotal);
  } else if (rawInvoiceTotal != null) {
    const netFromTotal = round2(rawInvoiceTotal - taxAmount);
    if (rawDiscountAmount != null) {
      subtotal = round2(netFromTotal + rawDiscountAmount);
    } else if (rawDiscountPct != null && rawDiscountPct > 0 && rawDiscountPct < 100) {
      subtotal = round2(netFromTotal / (1 - rawDiscountPct / 100));
    } else {
      subtotal = netFromTotal;
    }
  } else {
    const sumExTax = costIncludesTax && !applyGeneralDiscount
      ? round2(rawLinesSum - taxAmount)
      : round2(lineExTaxBasis.reduce((a, b) => a + b, 0));
    if (applyGeneralDiscount) {
      subtotal = sumExTax;
    } else if (rawDiscountAmount != null) {
      subtotal = round2(sumExTax + rawDiscountAmount);
    } else if (rawDiscountPct != null && rawDiscountPct > 0 && rawDiscountPct < 100) {
      subtotal = round2(sumExTax / (1 - rawDiscountPct / 100));
    } else {
      subtotal = sumExTax;
    }
  }

  if (subtotal < 0) {
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      code: 'INVALID_PURCHASE_SUBTOTAL',
      message: 'El subtotal de la factura no puede ser negativo.',
    });
  }

  // Resolver descuento general (siempre sin IVA — Decisión 5) y validar orden descuento-antes-IVA (HACER B.3)
  let discountAmount = 0;
  let discountPct: number | null = null;

  if (rawDiscountAmount != null) {
    discountAmount = round2(rawDiscountAmount);
    if (rawDiscountPct != null && rawDiscountPct > 0) {
      discountPct = round4(rawDiscountPct);
      const expectedDiscBeforeTax = round2(subtotal * (rawDiscountPct / 100));
      const wrongDiscAfterTax = round2((subtotal + taxAmount) * (rawDiscountPct / 100));
      if (Math.abs(discountAmount - expectedDiscBeforeTax) > HEADER_RECONCILIATION_TOLERANCE) {
        if (
          taxAmount > 0 &&
          Math.abs(discountAmount - wrongDiscAfterTax) <= HEADER_RECONCILIATION_TOLERANCE
        ) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVOICE_DISCOUNT_ORDER_MISMATCH',
            message: `El descuento general (${discountAmount.toFixed(2)}) parece calculado después del IVA en lugar de antes del IVA (${expectedDiscBeforeTax.toFixed(2)}). Revisá los totales de la factura.`,
            details: {
              subtotal,
              discountPct: rawDiscountPct,
              discountAmount,
              expectedDiscountBeforeTax: expectedDiscBeforeTax,
              taxAmount,
            },
          });
        }
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVOICE_DISCOUNT_MISMATCH',
          message: `El monto de descuento general (${discountAmount.toFixed(2)}) no coincide con el ${rawDiscountPct} % del subtotal (${expectedDiscBeforeTax.toFixed(2)}).`,
          details: {
            subtotal,
            discountPct: rawDiscountPct,
            discountAmount,
            expectedDiscountAmount: expectedDiscBeforeTax,
          },
        });
      }
    } else if (discountAmount > 0 && subtotal > 0) {
      discountPct = round4((discountAmount / subtotal) * 100);
    }
  } else if (rawDiscountPct != null && rawDiscountPct > 0) {
    if (rawDiscountPct > 100) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_PURCHASE_DISCOUNT',
        message: 'El porcentaje de descuento general no puede superar 100 %.',
      });
    }
    discountPct = round4(rawDiscountPct);
    discountAmount = round2(subtotal * (rawDiscountPct / 100));
  }

  if (discountAmount < 0 || discountAmount > subtotal + 0.01) {
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      code: 'INVALID_PURCHASE_DISCOUNT',
      message: `El descuento general (${discountAmount.toFixed(2)}) no puede ser negativo ni mayor al subtotal (${subtotal.toFixed(2)}).`,
    });
  }

  const netSubtotal = round2(Math.max(0, subtotal - discountAmount));

  // HACER B.3: Validar que el IVA no fue calculado antes de restar el descuento general
  if (discountAmount > 0 && taxAmount > 0 && normalizedTaxRate != null && normalizedTaxRate > 0) {
    const maxTaxAfterDiscount = round2(netSubtotal * normalizedTaxRate);
    if (taxAmount > maxTaxAfterDiscount + HEADER_RECONCILIATION_TOLERANCE) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVOICE_DISCOUNT_ORDER_MISMATCH',
        message: `El IVA (${taxAmount.toFixed(2)}) supera el máximo esperado sobre el subtotal con descuento (${netSubtotal.toFixed(2)} × ${round2(normalizedTaxRate * 100)} % = ${maxTaxAfterDiscount.toFixed(2)}). Parece que la factura aplicó el descuento después del IVA; revisá los montos.`,
        details: {
          subtotal,
          discountAmount,
          netSubtotal,
          taxRate: normalizedTaxRate,
          taxAmount,
          maxExpectedTaxAfterDiscount: maxTaxAfterDiscount,
        },
      });
    }
  }

  // Resolver invoiceTotal
  const expectedInvoiceTotal = round2(netSubtotal + taxAmount);
  const invoiceTotal = rawInvoiceTotal != null ? round2(rawInvoiceTotal) : expectedInvoiceTotal;

  if (invoiceTotal < 0) {
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      code: 'INVALID_INVOICE_TOTAL',
      message: 'El total de la factura no puede ser negativo.',
    });
  }

  // Control 1 (Decisión 3): subtotal - descuento + IVA contra total de la factura (tolerancia C$1.00)
  const headerDiff = round2(invoiceTotal - expectedInvoiceTotal);
  if (Math.abs(headerDiff) > HEADER_RECONCILIATION_TOLERANCE) {
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      code: 'INVOICE_TOTAL_MISMATCH',
      message: `Los totales de la factura no cuadran: subtotal (${subtotal.toFixed(2)}) − descuento (${discountAmount.toFixed(2)}) + IVA (${taxAmount.toFixed(2)}) = ${expectedInvoiceTotal.toFixed(2)}, pero el total indicado es ${invoiceTotal.toFixed(2)} (diferencia ${headerDiff >= 0 ? '+' : ''}${headerDiff.toFixed(2)}, tolerancia ${HEADER_RECONCILIATION_TOLERANCE.toFixed(2)}).`,
      details: {
        subtotal,
        discountAmount,
        taxAmount,
        expectedTotal: expectedInvoiceTotal,
        invoiceTotal,
        difference: headerDiff,
        tolerance: HEADER_RECONCILIATION_TOLERANCE,
      },
    });
  }

  // Control 2 (Decisión 3): suma de líneas contra subtotal (tolerancia max(0.50, suma cantidad × 0.005), tope 0.5 % del subtotal)
  let linesSumForCheck: number;
  let targetSubtotalForCheck: number;

  if (applyGeneralDiscount) {
    targetSubtotalForCheck = subtotal;
    linesSumForCheck = costIncludesTax
      ? round2(lineExTaxBasis.reduce((a, b) => a + b, 0))
      : rawLinesSum;
  } else {
    targetSubtotalForCheck = netSubtotal;
    linesSumForCheck = costIncludesTax
      ? round2(rawLinesSum - taxAmount)
      : rawLinesSum;
  }

  const lineTol = computeLinesSubtotalTolerance(totalQtySum, targetSubtotalForCheck);
  const linesDiff = round2(linesSumForCheck - targetSubtotalForCheck);
  if (Math.abs(linesDiff) > lineTol) {
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      code: 'INVOICE_LINES_SUBTOTAL_MISMATCH',
      message: `La suma de las líneas (${linesSumForCheck.toFixed(2)}) no coincide con el subtotal ${applyGeneralDiscount ? 'antes de descuento' : 'neto'} (${targetSubtotalForCheck.toFixed(2)}): diferencia ${linesDiff >= 0 ? '+' : ''}${linesDiff.toFixed(2)} (tolerancia ${lineTol.toFixed(2)}).`,
      details: {
        linesSum: linesSumForCheck,
        expectedSubtotal: targetSubtotalForCheck,
        difference: linesDiff,
        tolerance: lineTol,
        costIncludesTax,
        applyGeneralDiscountToItems: applyGeneralDiscount,
      },
    });
  }

  // Validar ítems exentos vs IVA total (HACER A.6)
  const taxableIndices: number[] = [];
  for (let i = 0; i < normalizedLines.length; i++) {
    if (!normalizedLines[i].taxExempt) taxableIndices.push(i);
  }
  if (taxAmount > 0 && taxableIndices.length === 0) {
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      code: 'INVOICE_TAX_ALL_ITEMS_EXEMPT',
      message: `La factura indica IVA (${taxAmount.toFixed(2)}), pero todas las líneas están marcadas como exentas.`,
    });
  }

  // Reparto del descuento general si applyGeneralDiscountToItems = true (método de mayor resto, sin perder centavos)
  const generalDiscountShares =
    applyGeneralDiscount && discountAmount > 0
      ? distributeAmountLargestRemainder(discountAmount, lineExTaxBasis)
      : new Array<number>(normalizedLines.length).fill(0);

  // Base sin IVA neta por línea tras descuento general
  const lineNetExTax = normalizedLines.map((_, i) =>
    round2(Math.max(0, lineExTaxBasis[i] - generalDiscountShares[i])),
  );

  // Asignación exacta de IVA por línea (respetando exentos y sin perder centavos)
  let perLineTax: number[];
  const anyExplicitLineTax = normalizedLines.some((l) => l.explicitTaxAmount != null);
  if (taxAmount === 0) {
    perLineTax = new Array<number>(normalizedLines.length).fill(0);
  } else if (anyExplicitLineTax && allItemsHaveExplicitTax) {
    if (Math.abs(explicitLinesTaxSum - taxAmount) > HEADER_RECONCILIATION_TOLERANCE) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVOICE_LINE_TAX_MISMATCH',
        message: `La suma del IVA por línea (${explicitLinesTaxSum.toFixed(2)}) no coincide con el IVA de la factura (${taxAmount.toFixed(2)}).`,
        details: {
          linesTaxSum: explicitLinesTaxSum,
          taxAmount,
        },
      });
    }
    perLineTax = normalizedLines.map((l) => (l.taxExempt ? 0 : l.explicitTaxAmount ?? 0));
  } else {
    // Prorratear taxAmount solo entre las líneas NO exentas según su monto neto sin IVA
    const taxableWeights = lineNetExTax.map((amt, i) =>
      normalizedLines[i].taxExempt ? 0 : amt,
    );
    perLineTax = distributeAmountLargestRemainder(taxAmount, taxableWeights);
  }

  // Calcular unitCost final y subtotal de inventario por línea
  const resolvedItems: ResolvedPurchaseFinancialItem[] = normalizedLines.map((l, i) => {
    const share = generalDiscountShares[i];
    const lineTax = perLineTax[i];

    let finalUnitCost: number;
    let finalSubtotal: number;
    let grossUnitCostOut = l.grossUnitCost;

    if (applyGeneralDiscount && discountAmount > 0) {
      grossUnitCostOut = l.grossUnitCost ?? l.unitCost;
      if (costIncludesTax) {
        finalSubtotal = round2(lineNetExTax[i] + lineTax);
      } else {
        finalSubtotal = lineNetExTax[i];
      }
      finalUnitCost = l.qty > 0 ? round4(finalSubtotal / l.qty) : 0;
    } else {
      finalUnitCost = l.unitCost;
      finalSubtotal = l.lineBasisAmount;
    }

    return {
      effectiveUnitCostDec: new Prisma.Decimal(finalUnitCost.toFixed(4)),
      subtotalDec: new Prisma.Decimal(finalSubtotal.toFixed(2)),
      grossUnitCostDec:
        grossUnitCostOut != null
          ? new Prisma.Decimal(grossUnitCostOut.toFixed(4))
          : null,
      lineDiscountPctDec:
        l.lineDiscountPct != null
          ? new Prisma.Decimal(l.lineDiscountPct.toFixed(4))
          : null,
      lineDiscountAmountDec:
        l.lineDiscountAmount != null
          ? new Prisma.Decimal(l.lineDiscountAmount.toFixed(2))
          : null,
      taxExempt: l.taxExempt,
      taxAmountDec: new Prisma.Decimal(lineTax.toFixed(2)),
      generalDiscountShare: share,
    };
  });

  // Guardar taxRate solo si vino explícita o puede inferirse de líneas gravadas
  let storedTaxRate: number | null = normalizedTaxRate;
  if (storedTaxRate == null && taxAmount > 0) {
    const taxableNetBase = round2(
      lineNetExTax.reduce((acc, amt, i) => (normalizedLines[i].taxExempt ? acc : acc + amt), 0),
    );
    if (taxableNetBase > 0) {
      storedTaxRate = round4(taxAmount / taxableNetBase);
    }
  }

  return {
    isLegacy: false,
    totalDec: new Prisma.Decimal(invoiceTotal.toFixed(2)),
    subtotalDec: new Prisma.Decimal(subtotal.toFixed(2)),
    discountAmountDec: new Prisma.Decimal(discountAmount.toFixed(2)),
    discountPctDec:
      discountPct != null ? new Prisma.Decimal(discountPct.toFixed(4)) : null,
    taxAmountDec: new Prisma.Decimal(taxAmount.toFixed(2)),
    taxRateDec:
      storedTaxRate != null ? new Prisma.Decimal(storedTaxRate.toFixed(4)) : null,
    costIncludesTax,
    items: resolvedItems,
  };
}
