import {
  RawAiInvoiceLine,
  RawAiInvoiceResult,
  RawDetectedPackaging,
} from './invoice-reader.interface';
import {
  extractUnitsPerBoxSuggested,
  normalizeStoredPackagingLevels,
  PackagingAlert,
  PackagingMemoryEntry,
  PackagingProposal,
  resolvePackagingProposalAndAlert,
  StoredPackagingLevel,
} from './invoice-packaging.util';
import {
  InvoiceBarcodeCheck,
  validateInvoiceBarcode,
} from './invoice-barcode.util';
import { InvoiceLineCheck } from './invoice-line-check.util';
import { distributeAmountLargestRemainder } from '../purchase-financials.util';

export const INVOICE_MATCH_MAX_PRODUCTS = 10_000;

export interface CatalogPresentationItem {
  id: string;
  productId: string;
  name: string;
  factor: number;
  barcode: string | null;
  sku: string | null;
  isActive: boolean;
  price?: number | null;
  cost?: number | null;
  isDefaultPurchase?: boolean;
  sellEnabled?: boolean;
  childPresentationId?: string | null;
  unitsPerParent?: number | null;
}

export interface CatalogProductItem {
  id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  unit: string;
  baseUnitName?: string | null;
  cost?: number | null;
  price?: number | null;
  markupPct?: number | null;
  tracksBatches: boolean;
  brand?: string | null;
  /** 452a: Proveedor en ficha del producto y último proveedor/costo de compras RECEIVED */
  supplierId?: string | null;
  supplierName?: string | null;
  lastPurchaseSupplierId?: string | null;
  lastPurchaseSupplierName?: string | null;
  lastPurchaseBaseCost?: number | null;
  lastPurchaseCostIncludesTax?: boolean | null;
  lastPurchaseTaxRate?: number | null;
  presentations: CatalogPresentationItem[];
}

export interface CatalogSupplierItem {
  id: string;
  name: string;
  taxId: string | null;
}

export interface LearnedCodeEntry {
  supplierCode: string;
  productId: string;
  presentationId: string | null;
  packagingName?: string | null;
  conversionFactor?: number | null;
  packagingLevels?: StoredPackagingLevel[] | null;
}

export interface SupplierPackagingHistoryEntry {
  productId: string;
  presentationId: string | null;
  packagingName: string | null;
  conversionFactor: number;
  packagingLevels: StoredPackagingLevel[] | null;
  lastBaseUnitCost: number | null;
}

export type InvoiceLineMatchStatus = 'MATCHED' | 'SUGGESTED' | 'UNMATCHED';
export type InvoiceLineMatchSource = 'LEARNED_CODE' | 'BARCODE' | 'SKU' | null;
export type InvoiceCandidateMeasureCheck = 'OK' | 'UNKNOWN';

export type InvoiceCandidateSupplierSignal = 'CODE' | 'HISTORY' | null;

export type InvoiceCandidateSupplierRelation =
  | 'LEARNED_CODE'
  | 'PRODUCT_SUPPLIER'
  | 'PURCHASE_HISTORY'
  | 'NO_SUPPLIER'
  | 'OTHER_SUPPLIER';

export type InvoiceLineReviewAlertCode =
  | 'OTHER_SUPPLIER_PRODUCT'
  | 'MEASURE_MISMATCH'
  | 'UNIT_MISMATCH'
  | 'NAME_VERY_DIFFERENT'
  | 'COST_CHANGE_HIGH'
  | 'BARCODE_CHECK_DIGIT_INVALID'
  | 'LINE_TOTAL_MISMATCH';

export interface InvoiceLineReviewAlert {
  code: InvoiceLineReviewAlertCode;
  severity: 'WARNING' | 'INFO';
  message: string;
  details?: Record<string, any>;
}

export interface SupplierLastCostInfo {
  baseCost: number;
  costIncludesTax: boolean | null;
  taxRate: number | null;
}

export interface InvoiceLineCandidate {
  productId: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  score: number;
  measureCheck: InvoiceCandidateMeasureCheck;
  note: string | null;
  /** 386a: false cuando hay palabras distintivas en conflicto o measureCheck es UNKNOWN */
  quickConfirmAllowed?: boolean;
  /** 386a: señal del proveedor cuando la compra/factura tiene proveedor conocido */
  supplierSignal?: InvoiceCandidateSupplierSignal;
  /** 386a: palabras distintivas presentes solo en factura vs solo en candidato */
  differingWords?: { invoice: string[]; candidate: string[] } | null;
  /** 452a: Proveedor del candidato y motivo legible de la sugerencia */
  supplierId?: string | null;
  supplierName?: string | null;
  supplierRelation?: InvoiceCandidateSupplierRelation;
  matchReason?: string;
}

export interface MatchedInvoiceLine {
  lineNumber: number;
  supplierCode: string | null;
  barcode: string | null;
  description: string;
  quantity: number;
  unit: string | null;
  rawUnitCost: number | null;
  /** 452a: Costo bruto antes de descuento de línea (si hubo descuento) */
  grossUnitCost?: number | null;
  discountPct: number | null;
  /** 452a: Descuento de línea en monto */
  lineDiscountAmount?: number | null;
  /** 452a: true si rawUnitCost ya incluía el descuento de línea (evita doble descuento) */
  unitCostAlreadyNet?: boolean;
  /** 452a: Parte proporcional del descuento general asignada a esta línea (sin IVA) */
  generalDiscountShare?: number;
  /** 452a: true si la línea es exenta de IVA */
  taxExempt?: boolean;
  /** 452a: IVA asignado a esta línea */
  lineTaxAmount?: number | null;
  unitCost: number | null;
  unitCostWithTax: number | null;
  /** 391a: Solo presente cuando taxDetection.linePrices === 'INCLUDED' y taxRate > 0 */
  unitCostWithoutTax?: number;
  /** 452a: Costo unitario neto tras descuento de línea Y descuento general (sin IVA / con IVA) */
  netUnitCostWithoutTax?: number | null;
  netUnitCostWithTax?: number | null;
  lineTotal: number | null;
  lotNumber: string | null;
  expiryDate: string | null;
  confidence: 'high' | 'medium' | 'low';
  matchStatus: InvoiceLineMatchStatus;
  matchSource: InvoiceLineMatchSource;
  productId: string | null;
  productName: string | null;
  presentationId: string | null;
  presentationName: string | null;
  conversionFactor: number;
  candidates: InvoiceLineCandidate[];
  /** 452a: Con supplierScoped=true, conteo y parecidos fuera del proveedor (sin proveedor primero) */
  noSupplierCount?: number;
  otherSupplierCount?: number;
  otherSuppliersCount?: number;
  noSupplierCandidates?: InvoiceLineCandidate[];
  otherSupplierCandidates?: InvoiceLineCandidate[];
  otherSuppliersCandidates?: InvoiceLineCandidate[];
  /** 452a: Alertas de revisión antes de registrar la compra */
  reviewAlerts?: InvoiceLineReviewAlert[];
  sharedCandidateWith: number[];
  /** 390c: Empaque detectado por IA (opcional, informativo) */
  detectedPackaging?: RawDetectedPackaging | null;
  /** 390c: Propuesta de presentación multinivel calculada por el API */
  packagingProposal: PackagingProposal;
  /** 390c: Semáforo calculado solo en el API (NONE / YELLOW / RED) */
  packagingAlert: PackagingAlert;
  /** 392a: Revisión por línea (importe impreso vs calculado y outlier contra último costo base) */
  lineCheck?: InvoiceLineCheck;
  /** 477a: Validación GS1 del código de barras leído (EAN-8, UPC-A 12, EAN-13) */
  barcodeCheck?: InvoiceBarcodeCheck;
  /** 477a: true cuando el dígito de control del código de barras no coincide ("código por revisar") */
  barcodeNeedsReview?: boolean;
  /** 477a: Unidades por caja sugeridas detectadas en el nombre (sin alterar cantidad ni costo) */
  unitsPerBoxSuggested?: number | null;
}

export interface MatchInvoiceLinesResult {
  lines: MatchedInvoiceLine[];
  warnings: string[];
}

export function normalizeSupplierCode(code: string | null | undefined): string | null {
  if (!code) return null;
  const normalized = code.trim().toUpperCase();
  if (!normalized) return null;
  return normalized.slice(0, 100);
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/**
 * Tolerancia de cuadre (382a #4): max(0.05, total × 0.0005).
 */
export function calcInvoiceTolerance(referenceTotal: number | null | undefined): number {
  const absTotal = Math.abs(Number(referenceTotal || 0));
  return Math.max(0.05, absTotal * 0.0005);
}

function stripDiacritics(str: string): string {
  return str.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
}

/**
 * Limpia sufijos arancelarios típicos en facturas (ej. "--- 7318.14.00.00.00")
 * y normaliza texto para comparación en memoria (382d #6):
 * - Sin tildes, minúsculas, guiones y puntos como espacio (conservando decimales 2.5)
 * - Unifica espacio entre número y unidad ("500 MG" = "500MG" = "500 mg")
 */
export function normalizeTextForMatch(raw: string): string {
  const withoutTariff = raw.replace(/\s*---\s*\d{4}(?:\.\d{2})+\s*$/g, ' ');
  return stripDiacritics(withoutTariff)
    .toLowerCase()
    .replace(/(\d)\.(\d)/g, '$1__DEC__$2')
    .replace(/[^a-z0-9/_]+/g, ' ')
    .replace(/__DEC__/g, '.')
    .replace(
      /\b(\d+(?:\.\d+)?)\s+(mg|mcg|grs?|gr|g|kgs?|kilos?|lbs?|libras?|oz|onzas?|ml|cc|lts?|litros?|l|gal|mm|cm|mts?|metros?|m|w|watts?|v|volts?|a|amps?|pcs|pzas?|piezas?|unds?|unids?|tabs?|caps?)\b/g,
      '$1$2',
    )
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeTaxId(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[^a-zA-Z0-9]/g, '').toUpperCase();
  return cleaned.length >= 5 ? cleaned : null;
}

function normalizeSupplierName(raw: string): string {
  return stripDiacritics(raw)
    .toLowerCase()
    .replace(/\b(s\.?a\.?|s\.?r\.?l\.?|ltda\.?|cia\.?|inc\.?|llc\.?|de\s+nicaragua|nicaragua)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function tokenize(norm: string): string[] {
  return norm
    .split(' ')
    .filter((t) => t.length >= 2 || /^\d+$/.test(t))
    .map((t) => (/^[a-z]+$/.test(t) ? singularizeEs(t) : t));
}

function buildBigrams(str: string): Map<string, number> {
  const s = str.replace(/\s+/g, '');
  const map = new Map<string, number>();
  if (s.length < 2) return map;
  for (let i = 0; i < s.length - 1; i++) {
    const bg = s.slice(i, i + 2);
    map.set(bg, (map.get(bg) || 0) + 1);
  }
  return map;
}

function diceSimilarity(
  aMap: Map<string, number>,
  aSize: number,
  bMap: Map<string, number>,
  bSize: number,
): number {
  if (aSize === 0 || bSize === 0) return 0;
  let overlap = 0;
  for (const [bg, countA] of aMap.entries()) {
    const countB = bMap.get(bg);
    if (countB) {
      overlap += Math.min(countA, countB);
    }
  }
  return (2 * overlap) / (aSize + bSize);
}

export function matchSupplierFromCatalog(
  supplierName: string | null,
  supplierTaxId: string | null,
  suppliers: CatalogSupplierItem[],
): { id: string; name: string } | null {
  if (suppliers.length === 0) return null;

  // 1. Coincidencia exacta por RUC / taxId normalizado
  const targetTaxId = normalizeTaxId(supplierTaxId);
  if (targetTaxId) {
    for (const s of suppliers) {
      const sTax = normalizeTaxId(s.taxId);
      if (sTax && sTax === targetTaxId) {
        return { id: s.id, name: s.name };
      }
    }
  }

  if (!supplierName) return null;
  const targetNorm = normalizeSupplierName(supplierName);
  if (!targetNorm) return null;

  // 2. Coincidencia exacta por nombre normalizado
  for (const s of suppliers) {
    if (normalizeSupplierName(s.name) === targetNorm) {
      return { id: s.id, name: s.name };
    }
  }

  // 3. Coincidencia por tokens / inclusión fuerte
  const targetTokens = new Set(tokenize(targetNorm));
  const targetBigrams = buildBigrams(targetNorm);
  const targetBgSize = Array.from(targetBigrams.values()).reduce((a, b) => a + b, 0);

  let best: { id: string; name: string; score: number } | null = null;
  for (const s of suppliers) {
    const sNorm = normalizeSupplierName(s.name);
    if (!sNorm) continue;

    let score = 0;
    if (
      (sNorm.length >= 4 && targetNorm.includes(sNorm)) ||
      (targetNorm.length >= 4 && sNorm.includes(targetNorm))
    ) {
      score = 0.85;
    } else {
      const sTokens = tokenize(sNorm);
      let common = 0;
      for (const tok of sTokens) {
        if (targetTokens.has(tok)) common++;
      }
      const tokenScore =
        sTokens.length > 0 && targetTokens.size > 0
          ? common / Math.min(sTokens.length, targetTokens.size)
          : 0;
      const sBigrams = buildBigrams(sNorm);
      const sBgSize = Array.from(sBigrams.values()).reduce((a, b) => a + b, 0);
      const dice = diceSimilarity(targetBigrams, targetBgSize, sBigrams, sBgSize);
      score = tokenScore * 0.65 + dice * 0.35;
    }

    if (score >= 0.72 && (!best || score > best.score)) {
      best = { id: s.id, name: s.name, score };
    }
  }

  return best ? { id: best.id, name: best.name } : null;
}

const GENERIC_BASE_UNITS = new Set([
  'c/u',
  'cu',
  'und',
  'un',
  'uni',
  'uni.',
  'unid',
  'unidad',
  'unidades',
  'pza',
  'pieza',
  'piezas',
  'ea',
  'pcs',
  'u',
]);

const UNIT_ALIASES: Record<string, string[]> = {
  caja: ['caja', 'cajas', 'caj', 'cj', 'cja', 'box'],
  docena: ['docena', 'docenas', 'doc', 'dz', 'doz'],
  galon: ['galon', 'galones', 'gal', 'gl', 'gln'],
  paquete: ['paquete', 'paquetes', 'paq', 'pqt', 'pkt', 'pack'],
  bolsa: ['bolsa', 'bolsas', 'bol', 'bls'],
  blister: ['blister', 'blisters', 'bli', 'blis', 'blt'],
  frasco: ['frasco', 'frascos', 'fra', 'fco'],
  barril: ['barril', 'barriles', 'bar', 'brl'],
  ciento: ['ciento', 'cientos', 'cien', 'cto'],
  millar: ['millar', 'millares', 'mil'],
  par: ['par', 'pares'],
  rollo: ['rollo', 'rollos', 'rll'],
  saco: ['saco', 'sacos', 'sac'],
  fardo: ['fardo', 'fardos', 'fdo'],
  litro: ['litro', 'litros', 'lt', 'lts', 'l'],
  cubeta: ['cubeta', 'cubetas', 'cub'],
};

function canonicalizeUnit(unit: string): string {
  const norm = stripDiacritics(unit).toLowerCase().replace(/\./g, '').trim();
  for (const [canon, aliases] of Object.entries(UNIT_ALIASES)) {
    if (aliases.includes(norm)) return canon;
  }
  return norm;
}

function matchPresentationByUnit(
  presentations: CatalogPresentationItem[],
  unit: string | null,
): CatalogPresentationItem | null {
  if (!unit || presentations.length === 0) return null;
  const rawNorm = stripDiacritics(unit).toLowerCase().replace(/\./g, '').trim();
  if (!rawNorm || GENERIC_BASE_UNITS.has(rawNorm)) return null;

  const targetCanon = canonicalizeUnit(rawNorm);
  const matches: CatalogPresentationItem[] = [];

  for (const pres of presentations) {
    if (!pres.isActive) continue;
    const presNorm = stripDiacritics(pres.name).toLowerCase().replace(/\./g, '').trim();
    const presFirstWord = presNorm.split(/\s+/)[0] || '';
    const presCanon = canonicalizeUnit(presNorm);
    const presFirstCanon = canonicalizeUnit(presFirstWord);

    if (
      presNorm === rawNorm ||
      presCanon === targetCanon ||
      presFirstCanon === targetCanon
    ) {
      matches.push(pres);
    }
  }

  return matches.length === 1 ? matches[0] : null;
}

export function deriveEffectiveTaxRate(raw: RawAiInvoiceResult): number | null {
  if (raw.taxRate != null && Number.isFinite(raw.taxRate) && raw.taxRate > 0) {
    if (raw.taxRate > 1 && raw.taxRate <= 100) {
      return raw.taxRate / 100;
    }
    if (raw.taxRate <= 1) {
      return raw.taxRate;
    }
  }
  if (
    raw.tax != null &&
    raw.tax > 0 &&
    raw.total != null &&
    raw.total > raw.tax
  ) {
    return raw.tax / (raw.total - raw.tax);
  }
  if (
    raw.tax != null &&
    raw.tax > 0 &&
    raw.subtotal != null &&
    raw.subtotal > 0
  ) {
    return raw.tax / raw.subtotal;
  }
  return null;
}

export interface CostAndCheckResolution {
  effectiveLinesIncludeTax: boolean;
  effectiveTaxRate: number | null;
  headerDiscountAmount: number | null;
  headerDiscountPct: number | null;
  sumMatchesTotal: boolean;
  difference: number | null;
  extraWarnings: string[];
  lineCosts: Array<{
    rawUnitCost: number | null;
    grossUnitCost: number | null;
    discountPct: number | null;
    lineDiscountAmount: number | null;
    unitCostAlreadyNet: boolean;
    generalDiscountShare: number;
    taxExempt: boolean;
    unitCost: number | null;
    unitCostWithTax: number | null;
    lineTotal: number | null;
  }>;
}

/**
 * Aplica la regla exacta de costo del 382a + 452a:
 * - unitCost es neto de descuento de línea (evitando descontar dos veces cuando rawUnitCost ya viene neto).
 * - Si hay descuento general al pie, calcula su reparto proporcional (sin perder centavos) en generalDiscountShare.
 * - Soporta líneas exentas de IVA (taxExempt).
 */
export function resolveInvoiceCostsAndChecks(
  raw: RawAiInvoiceResult,
): CostAndCheckResolution {
  const extraWarnings: string[] = [];

  const linesSum = round2(
    raw.lines.reduce((acc, l) => {
      if (l.lineTotal != null && Number.isFinite(l.lineTotal)) {
        return acc + l.lineTotal;
      }
      if (l.unitCost != null && Number.isFinite(l.unitCost)) {
        return acc + l.quantity * l.unitCost;
      }
      return acc;
    }, 0),
  );

  const rawHeaderDiscAmt =
    raw.discountAmount != null && Number.isFinite(raw.discountAmount) && raw.discountAmount > 0
      ? round2(raw.discountAmount)
      : null;
  const rawHeaderDiscPct =
    raw.discountPct != null &&
    Number.isFinite(raw.discountPct) &&
    raw.discountPct > 0 &&
    raw.discountPct < 100
      ? round4(raw.discountPct)
      : null;

  const headerDiscountAmount =
    rawHeaderDiscAmt != null
      ? rawHeaderDiscAmt
      : rawHeaderDiscPct != null && (raw.subtotal ?? linesSum) > 0
        ? round2((raw.subtotal ?? linesSum) * (rawHeaderDiscPct / 100))
        : null;
  const headerDiscountPct =
    rawHeaderDiscPct != null
      ? rawHeaderDiscPct
      : headerDiscountAmount != null && (raw.subtotal ?? linesSum) > 0
        ? round4((headerDiscountAmount / (raw.subtotal ?? linesSum)) * 100)
        : null;

  let effectiveLinesIncludeTax = Boolean(raw.linesIncludeTax);
  const totalTol = calcInvoiceTolerance(raw.total);
  const effectiveGeneralDisc = headerDiscountAmount ?? 0;

  // Autoprotección ante booleano invertido si tax y total están presentes
  if (raw.total != null && raw.tax != null && raw.tax > 0) {
    const diffDirect = Math.abs(linesSum - raw.total);
    const diffPlusTax = Math.abs(
      round2(linesSum - effectiveGeneralDisc + raw.tax) - raw.total,
    );
    if (diffDirect <= totalTol && diffPlusTax > totalTol) {
      effectiveLinesIncludeTax = true;
    } else if (diffPlusTax <= totalTol && diffDirect > totalTol) {
      effectiveLinesIncludeTax = false;
    }
  }

  const effectiveTaxRate = deriveEffectiveTaxRate(raw);
  let usedDiscountDerivation = false;
  let usedLineTotalDerivation = false;

  const lineCosts = raw.lines.map((line: RawAiInvoiceLine) => {
    const qty = line.quantity > 0 ? line.quantity : 1;
    const rawUnitCost =
      line.unitCost != null && Number.isFinite(line.unitCost)
        ? round4(line.unitCost)
        : null;
    const discountPct =
      line.discountPct != null &&
      Number.isFinite(line.discountPct) &&
      line.discountPct > 0 &&
      line.discountPct < 100
        ? round4(line.discountPct)
        : null;
    const rawLineDiscountAmt =
      line.discountAmount != null &&
      Number.isFinite(line.discountAmount) &&
      line.discountAmount > 0
        ? round2(line.discountAmount)
        : null;
    const lineTotal =
      line.lineTotal != null && Number.isFinite(line.lineTotal)
        ? round2(line.lineTotal)
        : null;
    const taxExempt = line.taxExempt === true;

    const lineTol = calcInvoiceTolerance(
      lineTotal ?? (rawUnitCost != null ? qty * rawUnitCost : 0),
    );

    let unitCost: number | null = null;
    let grossUnitCost: number | null = null;
    let lineDiscountAmount: number | null = rawLineDiscountAmt;
    let unitCostAlreadyNet = false;
    let lineDerivedWithoutTax = false;

    const computedRawLineTotal = rawUnitCost != null ? qty * rawUnitCost : null;
    const isPlausibleImplicitDiscount =
      computedRawLineTotal != null &&
      computedRawLineTotal > 0 &&
      lineTotal != null &&
      lineTotal > 0 &&
      lineTotal < computedRawLineTotal &&
      lineTotal / computedRawLineTotal >= 0.2;

    if ((discountPct != null || rawLineDiscountAmt != null) && rawUnitCost != null) {
      // 452a (HACER B.1): Comprobar si rawUnitCost ya viene neto comparando contra lineTotal
      if (
        lineTotal != null &&
        Math.abs(round2(qty * rawUnitCost) - lineTotal) <= Math.max(lineTol, 0.05)
      ) {
        unitCost = round4(rawUnitCost);
        unitCostAlreadyNet = true;
        if (discountPct != null) {
          grossUnitCost = round4(rawUnitCost / (1 - discountPct / 100));
        } else if (rawLineDiscountAmt != null) {
          grossUnitCost = round4((lineTotal + rawLineDiscountAmt) / qty);
        }
      } else if (discountPct != null) {
        grossUnitCost = round4(rawUnitCost);
        unitCost = round4(rawUnitCost * (1 - discountPct / 100));
        if (lineDiscountAmount == null) {
          lineDiscountAmount = round2(qty * (grossUnitCost - unitCost));
        }
        usedDiscountDerivation = true;
      } else if (rawLineDiscountAmt != null) {
        grossUnitCost = round4(rawUnitCost);
        unitCost = round4(Math.max(0, (qty * rawUnitCost - rawLineDiscountAmt) / qty));
        usedDiscountDerivation = true;
      }
    } else if (
      lineTotal != null &&
      (rawUnitCost == null ||
        (Math.abs(qty * rawUnitCost - lineTotal) > lineTol &&
          isPlausibleImplicitDiscount))
    ) {
      // Rama 2: falta rawUnitCost o descuento implícito plausible -> derivar desde lineTotal
      let derived = lineTotal / qty;
      if (
        effectiveLinesIncludeTax &&
        !taxExempt &&
        effectiveTaxRate != null &&
        effectiveTaxRate > 0
      ) {
        derived = derived / (1 + effectiveTaxRate);
        lineDerivedWithoutTax = true;
      }
      if (rawUnitCost != null && derived < rawUnitCost) {
        grossUnitCost = round4(rawUnitCost);
        lineDiscountAmount = round2(Math.max(0, qty * (rawUnitCost - derived)));
      }
      unitCost = round4(derived);
      usedLineTotalDerivation = true;
    } else if (rawUnitCost != null) {
      // Rama 3: respetar el costo leído tal cual
      unitCost = round4(rawUnitCost);
    }

    const unitCostWithTax =
      unitCost != null && effectiveTaxRate != null && effectiveTaxRate > 0
        ? taxExempt
          ? round4(unitCost)
          : effectiveLinesIncludeTax && !lineDerivedWithoutTax
            ? round4(unitCost)
            : round4(unitCost * (1 + effectiveTaxRate))
        : null;

    return {
      rawUnitCost,
      grossUnitCost,
      discountPct,
      lineDiscountAmount,
      unitCostAlreadyNet,
      generalDiscountShare: 0,
      taxExempt,
      unitCost,
      unitCostWithTax,
      lineTotal,
    };
  });

  // 452a (HACER B.2): Repartir descuento general en proporción al monto de cada línea sin perder centavos
  if (headerDiscountAmount != null && headerDiscountAmount > 0 && lineCosts.length > 0) {
    const weights = lineCosts.map((c, idx) => {
      const q = raw.lines[idx]?.quantity > 0 ? raw.lines[idx].quantity : 1;
      if (c.lineTotal != null && c.lineTotal > 0) return c.lineTotal;
      if (c.unitCost != null && c.unitCost > 0) return round2(q * c.unitCost);
      return 0;
    });
    const shares = distributeAmountLargestRemainder(headerDiscountAmount, weights);
    for (let i = 0; i < lineCosts.length; i++) {
      lineCosts[i].generalDiscountShare = shares[i];
    }
  }

  if (usedDiscountDerivation) {
    extraWarnings.push(
      'Se calculó el costo unitario neto aplicando el descuento de línea indicado en la factura.',
    );
  }
  if (usedLineTotalDerivation) {
    extraWarnings.push(
      'Se derivó el costo unitario neto a partir del total de línea en una o más filas.',
    );
  }
  if (raw.promptPaymentNotice) {
    extraWarnings.push(
      `Nota de pronto pago detectada (solo informativa, no se descuenta): "${raw.promptPaymentNotice}".`,
    );
  }

  let sumMatchesTotal = false;
  let difference: number | null = null;

  if (raw.total != null && Number.isFinite(raw.total)) {
    const expectedTotal = effectiveLinesIncludeTax
      ? linesSum
      : raw.tax != null && Number.isFinite(raw.tax)
        ? round2(linesSum - effectiveGeneralDisc + raw.tax)
        : round2(linesSum - effectiveGeneralDisc);

    difference = round2(expectedTotal - raw.total);
    sumMatchesTotal = Math.abs(difference) <= totalTol;

    // 382a #7: Si las líneas cuadran con el total pero el subtotal o el IVA de cabecera no, solo warning
    if (sumMatchesTotal) {
      if (
        !effectiveLinesIncludeTax &&
        raw.subtotal != null &&
        Math.abs(linesSum - raw.subtotal) > totalTol
      ) {
        extraWarnings.push(
          'Revisá el subtotal de la cabecera: no coincide exactamente con la suma de las líneas.',
        );
      } else if (
        effectiveLinesIncludeTax &&
        raw.subtotal != null &&
        raw.tax != null &&
        Math.abs(round2(raw.subtotal + raw.tax) - raw.total) > totalTol
      ) {
        extraWarnings.push(
          'Revisá el subtotal o el IVA de la cabecera: no cuadran exactamente con el total impreso.',
        );
      }
    }
  }

  return {
    effectiveLinesIncludeTax,
    effectiveTaxRate,
    headerDiscountAmount,
    headerDiscountPct,
    sumMatchesTotal,
    difference,
    extraWarnings,
    lineCosts,
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// 382d — Emparejamiento estricto por nombre: medidas por clase, tipo de producto,
// variantes excluyentes, números sueltos y candidatos compartidos entre líneas.
// ═══════════════════════════════════════════════════════════════════════════════

export const INVOICE_MATCH_MIN_SCORE_OK = 0.42;
export const INVOICE_MATCH_MIN_BASE_SCORE_UNKNOWN = 0.55;
export const INVOICE_MATCH_MAX_SCORE_UNKNOWN = 0.69;
export const INVOICE_MATCH_MIN_COMMON_TOKENS_UNKNOWN = 2;
export const INVOICE_MATCH_SUPPLIER_HISTORY_BONUS = 0.12;
export const INVOICE_MATCH_WORD_DIFF_PENALTY = 0.28;
export const INVOICE_MATCH_WORD_DIFF_MAX_SCORE = 0.55;

type MeasureClass =
  | 'dims'
  | 'angle'
  | 'power_w'
  | 'voltage_v'
  | 'current_a'
  | 'concentration_pct'
  | 'size'
  | 'metric_len'
  | 'metric_mass'
  | 'imperial_mass'
  | 'metric_vol'
  | 'imperial_vol'
  | 'pack'
  | 'inch';

export interface ExtractedMeasures {
  classes: Record<MeasureClass, Map<string, string>>; // key -> label
  looseNums: Set<string>;
  /** 386a: texto remanente tras extraer medidas y números */
  residualText: string;
}

const ALL_MEASURE_CLASSES: MeasureClass[] = [
  'dims',
  'inch',
  'metric_len',
  'metric_mass',
  'imperial_mass',
  'metric_vol',
  'imperial_vol',
  'concentration_pct',
  'size',
  'angle',
  'pack',
  'power_w',
  'voltage_v',
  'current_a',
];

const SPANISH_STOPWORDS = new Set([
  'de',
  'del',
  'la',
  'el',
  'los',
  'las',
  'para',
  'con',
  'sin',
  'por',
  'en',
  'al',
  'un',
  'una',
  'unos',
  'unas',
  'y',
  'o',
  'p',
]);

// Palabras de envase / empaque / genéricas omitidas al identificar el tipo de producto (382d #3)
const GENERIC_PACKAGING_WORDS = new Set([
  'caja',
  'bolsa',
  'paquete',
  'paq',
  'pqt',
  'und',
  'unid',
  'unidad',
  'pcs',
  'pza',
  'pieza',
  'kit',
  'set',
  'juego',
  'jgo',
  'pack',
  'blister',
  'frasco',
  'botella',
  'lata',
  'bote',
  'sobre',
  'talla',
  'talle',
  'size',
]);

/**
 * 382d — Constante ampliable de materiales y características genéricas excluidas
 * al determinar el tipo de producto (palabra principal obligatoria).
 */
export const GENERIC_MATERIAL_AND_FEATURE_WORDS = new Set([
  'pvc',
  'cpvc',
  'acero',
  'inox',
  'inoxidable',
  'hierro',
  'galvanizado',
  'galvanizada',
  'cobre',
  'bronce',
  'laton',
  'aluminio',
  'plastico',
  'plastica',
  'metal',
  'metalico',
  'metalica',
  'madera',
  'vidrio',
  'goma',
  'caucho',
  'nylon',
  'led',
  'digital',
  'electrico',
  'electrica',
  'manual',
  'industrial',
  'profesional',
  'economico',
  'economica',
]);

export interface ExclusiveVariantGroupConfig {
  /** Diccionario término normalizado -> valor canónico dentro del grupo */
  terms: Record<string, string>;
  /**
   * Valor implícito cuando un texto no menciona ningún término del grupo.
   * Ej.: en dietVariant ("light"/"zero"/"diet" vs "regular"), un producto sin etiqueta
   * se considera "regular" para que "COCA COLA ZERO 600ML" no sugiera "Coca-Cola 600 ml".
   */
  defaultWhenMissing?: string;
}

/**
 * 382d #4 — Constante central y fácil de ampliar con grupos de variantes excluyentes
 * multi-rubro (ferretería, farmacia, pulpería, ropa, repuestos, restaurante).
 */
export const EXCLUSIVE_VARIANT_GROUPS: Record<string, ExclusiveVariantGroupConfig> = {
  connectorGender: {
    terms: {
      hembra: 'hembra',
      hembras: 'hembra',
      macho: 'macho',
      machos: 'macho',
    },
  },
  poleCount: {
    terms: {
      doble: 'doble',
      dobles: 'doble',
      sencillo: 'sencillo',
      sencilla: 'sencillo',
      sencillos: 'sencillo',
      sencillas: 'sencillo',
      simple: 'sencillo',
      simples: 'sencillo',
      triple: 'triple',
      triples: 'triple',
    },
  },
  side: {
    terms: {
      izq: 'izq',
      izquierdo: 'izq',
      izquierda: 'izq',
      der: 'der',
      derecho: 'der',
      derecha: 'der',
    },
  },
  color: {
    terms: {
      blanco: 'blanco',
      blanca: 'blanco',
      blancos: 'blanco',
      blancas: 'blanco',
      bl: 'blanco',
      negro: 'negro',
      negra: 'negro',
      negros: 'negro',
      negras: 'negro',
      gris: 'gris',
      grises: 'gris',
      rojo: 'rojo',
      roja: 'rojo',
      rojos: 'rojo',
      rojas: 'rojo',
      azul: 'azul',
      azules: 'azul',
      verde: 'verde',
      verdes: 'verde',
      amarillo: 'amarillo',
      amarilla: 'amarillo',
      amarillos: 'amarillo',
      amarillas: 'amarillo',
      naranja: 'naranja',
      rosado: 'rosado',
      rosada: 'rosado',
      rosa: 'rosado',
      morado: 'morado',
      morada: 'morado',
      celeste: 'celeste',
      beige: 'beige',
      cafe: 'cafe',
      marron: 'cafe',
      plateado: 'plata',
      plateada: 'plata',
      plata: 'plata',
      dorado: 'dorado',
      dorada: 'dorado',
      transparente: 'transparente',
      cristal: 'transparente',
    },
  },
  ageGroup: {
    terms: {
      adulto: 'adulto',
      adultos: 'adulto',
      nino: 'nino',
      ninos: 'nino',
      infantil: 'nino',
      infantiles: 'nino',
      pediatrico: 'nino',
      pediatrica: 'nino',
      junior: 'nino',
      bebe: 'bebe',
      bebes: 'bebe',
    },
  },
  dietVariant: {
    defaultWhenMissing: 'regular',
    terms: {
      light: 'light',
      zero: 'zero',
      cero: 'zero',
      diet: 'diet',
      dietetico: 'diet',
      dietetica: 'diet',
      sin_azucar: 'sin_azucar',
      regular: 'regular',
      normal: 'regular',
      clasico: 'regular',
      clasica: 'regular',
      original: 'regular',
    },
  },
  flavor: {
    terms: {
      fresa: 'fresa',
      frutilla: 'fresa',
      vainilla: 'vainilla',
      chocolate: 'chocolate',
      choco: 'chocolate',
      limon: 'limon',
      lima: 'lima',
      naranja: 'naranja',
      uva: 'uva',
      manzana: 'manzana',
      pina: 'pina',
      mango: 'mango',
      sandia: 'sandia',
      coco: 'coco',
      menta: 'menta',
      canela: 'canela',
      caramelo: 'caramelo',
      mora: 'mora',
      cereza: 'cereza',
      durazno: 'durazno',
      melocoton: 'durazno',
      pera: 'pera',
      banano: 'banano',
      platano: 'banano',
      maracuya: 'maracuya',
      tamarindo: 'tamarindo',
      jamaica: 'jamaica',
      horchata: 'horchata',
      cafe: 'cafe',
      natural: 'natural',
      queso: 'queso',
      pollo: 'pollo',
      res: 'res',
      cerdo: 'cerdo',
      picante: 'picante',
    },
  },
};

function singularizeEs(word: string): string {
  if (word.length > 4 && /(?:r|l|n|d|z|j)es$/.test(word)) {
    return word.slice(0, -2);
  }
  if (
    word.length > 3 &&
    word.endsWith('s') &&
    !word.endsWith('ss') &&
    !word.endsWith('is') &&
    !word.endsWith('us') &&
    !word.endsWith('es')
  ) {
    return word.slice(0, -1);
  }
  if (word.length > 4 && word.endsWith('es') && /[aeiou]es$/.test(word) === false) {
    // Ej.: llaves -> llave, cables -> cable, bases -> base
    if (/(?:v|l|b|c|g|t|p|m)es$/.test(word)) {
      return word.slice(0, -1);
    }
  }
  return word;
}

function parseNumberOrFraction(raw: string): number | null {
  const s = raw.trim();
  const mixed = s.match(/^(\d+)\s+(\d+)\s*\/\s*(\d+)$/);
  if (mixed) {
    const whole = Number(mixed[1]);
    const num = Number(mixed[2]);
    const den = Number(mixed[3]);
    if (den > 0) return whole + num / den;
    return null;
  }
  const frac = s.match(/^(\d+)\s*\/\s*(\d+)$/);
  if (frac) {
    const num = Number(frac[1]);
    const den = Number(frac[2]);
    if (den > 0) return num / den;
    return null;
  }
  const dec = Number(s);
  return Number.isFinite(dec) ? dec : null;
}

function canonicalNumKey(n: number): string {
  return String(Math.round(n * 10000) / 10000);
}

function createEmptyMeasures(): ExtractedMeasures {
  const classes = {} as Record<MeasureClass, Map<string, string>>;
  for (const cls of ALL_MEASURE_CLASSES) {
    classes[cls] = new Map<string, string>();
  }
  return { classes, looseNums: new Set<string>(), residualText: '' };
}

function consumeMatches(
  text: string,
  regex: RegExp,
  onMatch: (match: RegExpExecArray) => void,
): string {
  let out = '';
  let lastIndex = 0;
  let m: RegExpExecArray | null;
  regex.lastIndex = 0;
  while ((m = regex.exec(text)) !== null) {
    if (m[0].length === 0) {
      regex.lastIndex++;
      continue;
    }
    onMatch(m);
    out += text.slice(lastIndex, m.index) + ' ';
    lastIndex = m.index + m[0].length;
  }
  out += text.slice(lastIndex);
  return out;
}

/**
 * Extrae y normaliza medidas por clase desde el texto crudo (conservando " y ° antes de limpiar).
 * Orden estricto:
 * 1. Ángulos (90°, x 90°, (1/2")X90, CODO ... X90) — antes de dims para no confundir X90 con A X B.
 * 2. Dimensiones A X B (2 X 4, 4X4, 1/2 X 3/4).
 * 3. Eléctricas (W, V, A).
 * 4. Métricas e imperiales con unidad (mm/cm/m, mg/g/kg, lb/oz, ml/l, gal).
 * 5. Tamaño de paquete (10 PCS, 1 pieza, (100UND), X100).
 * 6. Pulgadas y fracciones (2 1/2", 2 1/2, 1/2", 3/4, 18").
 * 7. Números sueltos o códigos con dígitos restantes (600, 1200, KY715R).
 */
export function extractMeasures(rawText: string): ExtractedMeasures {
  const result = createEmptyMeasures();
  if (!rawText) return result;

  const withoutTariff = rawText.replace(/\s*---\s*\d{4}(?:\.\d{2})+\s*$/g, ' ');
  let work = stripDiacritics(withoutTariff)
    .toLowerCase()
    .replace(/[“”″]/g, '"')
    .replace(/[º]/g, '°');

  // 1a. Ángulos explícitos con ° o "grados" (opcionalmente precedidos de x)
  work = consumeMatches(
    work,
    /(?:[x×]\s*)?(\d+(?:\.\d+)?)\s*(?:°|grados?)(?![a-z0-9])/g,
    (m) => {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val > 0) {
        result.classes.angle.set(canonicalNumKey(val), `${m[1]}°`);
      }
    },
  );

  // 1b. Ángulos pegados a X después de paréntesis (ej. (1/2")X90) o sin número a la izquierda (ej. CODO X90)
  work = consumeMatches(
    work,
    /(?<=\))\s*[x×]\s*(\d+(?:\.\d+)?)(?![a-z0-9/])/g,
    (m) => {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val > 0) {
        result.classes.angle.set(canonicalNumKey(val), `${m[1]}°`);
      }
    },
  );
  work = consumeMatches(
    work,
    /(?:(?<=^)|(?<=[^0-9"\s]\s+)|(?<=[^0-9"\s]))[x×](45|90|22\.5|30|60|180)(?![a-z0-9/])/g,
    (m) => {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val > 0) {
        result.classes.angle.set(canonicalNumKey(val), `${m[1]}°`);
      }
    },
  );

  // 2. Dimensiones A X B (2 X 4, 4X4, 1/2 X 3/4)
  work = consumeMatches(
    work,
    /(?<![a-z0-9/])(\d+(?:\s+\d+\/\d+|\/\d+|\.\d+)?)\s*(?:"|pulg\.?)?\s*[x×]\s*(\d+(?:\s+\d+\/\d+|\/\d+|\.\d+)?)\s*(?:"|pulg\.?)?(?![a-z0-9/°])/g,
    (m) => {
      const a = parseNumberOrFraction(m[1]);
      const b = parseNumberOrFraction(m[2]);
      if (a != null && b != null && a > 0 && b > 0) {
        const pair = [a, b].sort((x, y) => x - y);
        const key = `${canonicalNumKey(pair[0])}x${canonicalNumKey(pair[1])}`;
        result.classes.dims.set(key, `${m[1].trim()} × ${m[2].trim()}`);
      }
    },
  );

  // 3. Clases eléctricas: W, V, A y concentración (%)
  work = consumeMatches(
    work,
    /(?<![a-z0-9/])(\d+(?:\.\d+)?)\s*(?:watts?|w)(?![a-z0-9/])/g,
    (m) => {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val > 0) {
        result.classes.power_w.set(canonicalNumKey(val), `${m[1]}W`);
      }
    },
  );
  work = consumeMatches(
    work,
    /(?<![a-z0-9/])(\d+(?:\.\d+)?)\s*(?:volts?|voltios?|vac|vdc|v)(?![a-z0-9/])/g,
    (m) => {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val > 0) {
        result.classes.voltage_v.set(canonicalNumKey(val), `${m[1]}V`);
      }
    },
  );
  work = consumeMatches(
    work,
    /(?<![a-z0-9/])(\d+(?:\.\d+)?)(?:a(?![a-z0-9/])|\s+(?:amps?|amperios?)(?![a-z0-9/]))/g,
    (m) => {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val > 0) {
        result.classes.current_a.set(canonicalNumKey(val), `${m[1]}A`);
      }
    },
  );
  work = consumeMatches(
    work,
    /(?<![a-z0-9/])(\d+(?:\.\d+)?)\s*%/g,
    (m) => {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val > 0) {
        result.classes.concentration_pct.set(canonicalNumKey(val), `${m[1]}%`);
      }
    },
  );

  // 4. Peso, volumen y longitud (métrico e imperial, sin convertir entre sistemas)
  // Primero fl oz para que no se confunda con oz de peso
  work = consumeMatches(
    work,
    /(?<![a-z0-9/])(\d+(?:\.\d+)?)\s*(?:fl\.?\s*oz|onzas?\s+fluidas?)(?![a-z0-9/])/g,
    (m) => {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val > 0) {
        result.classes.imperial_vol.set(canonicalNumKey(val), `${m[1]} fl oz`);
      }
    },
  );
  work = consumeMatches(
    work,
    /(?<![a-z0-9/])(\d+(?:\s+\d+\/\d+|\/\d+|\.\d+)?)\s*(gal(?:ones?|on)?|gln?|gl)(?![a-z0-9/])/g,
    (m) => {
      const val = parseNumberOrFraction(m[1]);
      if (val != null && val > 0) {
        // 1 gal = 128 fl oz dentro de volumen imperial
        result.classes.imperial_vol.set(
          canonicalNumKey(val * 128),
          `${m[1].trim()} gal`,
        );
      }
    },
  );
  work = consumeMatches(
    work,
    /(?<![a-z0-9/])(\d+(?:\.\d+)?)\s*(mm|cm|mts?|metros?|m)(?![a-z0-9/])/g,
    (m) => {
      const val = Number(m[1]);
      const u = m[2];
      if (!Number.isFinite(val) || val <= 0) return;
      const mult = u === 'mm' ? 1 : u === 'cm' ? 10 : 1000;
      result.classes.metric_len.set(canonicalNumKey(val * mult), `${m[1]} ${u}`);
    },
  );
  work = consumeMatches(
    work,
    /(?<![a-z0-9/])(\d+(?:\.\d+)?)\s*(mcg|mg|gramos?|grs?|gr|g|kgs?|kilos?)(?![a-z0-9/])/g,
    (m) => {
      const val = Number(m[1]);
      const u = m[2];
      if (!Number.isFinite(val) || val <= 0) return;
      const mult =
        u === 'mcg'
          ? 0.001
          : u === 'mg'
            ? 1
            : u.startsWith('k')
              ? 1_000_000
              : 1000;
      result.classes.metric_mass.set(canonicalNumKey(val * mult), `${m[1]} ${u}`);
    },
  );
  work = consumeMatches(
    work,
    /(?<![a-z0-9/])(\d+(?:\.\d+)?)\s*(lbs?|libras?|oz|onzas?)(?![a-z0-9/])/g,
    (m) => {
      const val = Number(m[1]);
      const u = m[2];
      if (!Number.isFinite(val) || val <= 0) return;
      const mult = u.startsWith('l') ? 16 : 1; // normalizado a oz
      result.classes.imperial_mass.set(canonicalNumKey(val * mult), `${m[1]} ${u}`);
    },
  );
  work = consumeMatches(
    work,
    /(?<![a-z0-9/])(\d+(?:\.\d+)?)\s*(ml|cc|lts?|litros?|l)(?![a-z0-9/])/g,
    (m) => {
      const val = Number(m[1]);
      const u = m[2];
      if (!Number.isFinite(val) || val <= 0) return;
      const mult = u === 'ml' || u === 'cc' ? 1 : 1000;
      result.classes.metric_vol.set(canonicalNumKey(val * mult), `${m[1]} ${u}`);
    },
  );

  // 5. Tamaño de paquete y conteo de farmacia: 10 PCS, (100UND), 1 pieza, 30 TAB, 60 CAPS, X30, X100
  work = consumeMatches(
    work,
    /(?<![a-z0-9/])(\d+)\s*(pcs|pzas?|piezas?|unds?|unids?|unidades?|tabs?|tabletas?|caps?|capsulas?|comp(?:rimidos?)?|sobres?|ampollas?)(?![a-z0-9/])/g,
    (m) => {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val > 0) {
        result.classes.pack.set(canonicalNumKey(val), `${val} ${m[2]}`);
      }
    },
  );
  work = consumeMatches(
    work,
    /(?<![a-z0-9"])[x×]\s*(\d+)(?![a-z0-9/])/g,
    (m) => {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val > 0) {
        result.classes.pack.set(canonicalNumKey(val), `x${val}`);
      }
    },
  );

  // 5b. Tallas de ropa y calzado (después de métricas para no confundir "2 L" ni "6 M")
  work = consumeMatches(
    work,
    /(?<![a-z0-9/])(?:talla|talle|size|calzado)\s*(?:no\.?|n°|#)?\s*(xxxs|xxs|xs|s|m|l|xl|xxl|xxxl|2xl|3xl|\d{1,2}(?:\.5)?)(?![a-z0-9/])/g,
    (m) => {
      const rawSize = m[1].toLowerCase();
      const canon = rawSize === '2xl' ? 'xxl' : rawSize === '3xl' ? 'xxxl' : rawSize;
      result.classes.size.set(canon, `Talla ${canon.toUpperCase()}`);
    },
  );
  work = consumeMatches(
    work,
    /(?<![a-z0-9/.-])(xxs|xs|s|m|l|xl|xxl|xxxl|2xl|3xl)(?![a-z0-9/.-])/g,
    (m) => {
      const rawSize = m[1].toLowerCase();
      const canon = rawSize === '2xl' ? 'xxl' : rawSize === '3xl' ? 'xxxl' : rawSize;
      result.classes.size.set(canon, `Talla ${canon.toUpperCase()}`);
    },
  );

  // 6a. Mixtos en pulgadas/fracciones (2 1/2", 2 1/2) — antes que fracciones simples y enteros
  work = consumeMatches(
    work,
    /(?<![a-z0-9/])(\d+)\s+(\d+)\s*\/\s*(\d+)\s*(?:"|pulg(?:adas?)?\.?)?(?![a-z0-9/])/g,
    (m) => {
      const whole = Number(m[1]);
      const num = Number(m[2]);
      const den = Number(m[3]);
      if (den > 0) {
        const val = whole + num / den;
        result.classes.inch.set(canonicalNumKey(val), `${whole} ${num}/${den}"`);
      }
    },
  );

  // 6b. Fracciones simples (1/2, 3/4", 1/4, 1/8)
  work = consumeMatches(
    work,
    /(?<![a-z0-9/])(\d+)\s*\/\s*(\d+)\s*(?:"|pulg(?:adas?)?\.?)?(?![a-z0-9/])/g,
    (m) => {
      const num = Number(m[1]);
      const den = Number(m[2]);
      if (den > 0) {
        const val = num / den;
        const hasQuote = m[0].includes('"') || m[0].includes('pulg');
        result.classes.inch.set(
          canonicalNumKey(val),
          hasQuote ? `${num}/${den}"` : `${num}/${den}`,
        );
      }
    },
  );

  // 6c. Números sueltos con comilla o pulg (2", 9", 18", 22")
  work = consumeMatches(
    work,
    /(?<![a-z0-9/])(\d+(?:\.\d+)?)\s*(?:"|pulg(?:adas?)?\.?(?![a-z0-9/]))/g,
    (m) => {
      const val = Number(m[1]);
      if (Number.isFinite(val) && val > 0) {
        result.classes.inch.set(canonicalNumKey(val), `${m[1]}"`);
      }
    },
  );

  // 7. Números sueltos o códigos alfanuméricos con dígitos restantes (600, 1200, KY715R)
  const remainingTokens = work
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0 && /\d/.test(t));

  for (const tok of remainingTokens) {
    result.looseNums.add(tok);
  }

  result.residualText = work;
  return result;
}

/**
 * 386a — Extrae tokens alfabéticos distintivos del texto residual (sin medidas ni dígitos),
 * excluyendo stopwords, empaques genéricos y tokens de marca si el producto la declara.
 */
function extractDistinctiveTokens(
  residualText: string,
  brandText?: string | null,
): string[] {
  if (!residualText) return [];

  const brandTokens = new Set<string>();
  if (brandText) {
    const cleanBrand = stripDiacritics(brandText)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
    for (const bt of cleanBrand.split(/\s+/)) {
      if (bt.length >= 3 && !/\d/.test(bt)) {
        brandTokens.add(singularizeEs(bt));
        brandTokens.add(bt);
      }
    }
  }

  const rawWords = residualText
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/);

  const seen = new Set<string>();
  const out: string[] = [];

  for (const raw of rawWords) {
    if (!raw || raw.length < 3) continue;
    if (/\d/.test(raw)) continue; // Ignorar códigos y modelos con dígitos
    if (SPANISH_STOPWORDS.has(raw) || GENERIC_PACKAGING_WORDS.has(raw)) continue;
    const sing = singularizeEs(raw);
    if (sing.length < 3) continue;
    if (SPANISH_STOPWORDS.has(sing) || GENERIC_PACKAGING_WORDS.has(sing)) continue;
    if (brandTokens.has(raw) || brandTokens.has(sing)) continue;
    if (!seen.has(sing)) {
      seen.add(sing);
      out.push(sing);
    }
  }

  return out;
}

/**
 * 386a — Verifica si dos palabras difieren en exactamente 1 carácter
 * (sustitución, inserción o borrado) para tolerar errores de lectura OCR.
 */
function isEditDistanceAtMostOne(a: string, b: string): boolean {
  const lenA = a.length;
  const lenB = b.length;
  if (Math.abs(lenA - lenB) > 1) return false;

  if (lenA === lenB) {
    let diffs = 0;
    for (let i = 0; i < lenA; i++) {
      if (a[i] !== b[i]) {
        diffs++;
        if (diffs > 1) return false;
      }
    }
    return diffs <= 1;
  }

  const shorter = lenA < lenB ? a : b;
  const longer = lenA < lenB ? b : a;
  let i = 0;
  let j = 0;
  let diffs = 0;
  while (i < shorter.length && j < longer.length) {
    if (shorter[i] === longer[j]) {
      i++;
      j++;
    } else {
      diffs++;
      if (diffs > 1) return false;
      j++;
    }
  }
  return true;
}

/**
 * 386a — Dos tokens se consideran equivalentes si son iguales, si uno es prefijo del otro
 * (mínimo 3 caracteres, ej. inod/inodoro, flex/flexible) o si difieren en 1 carácter (en palabras de 4+ letras).
 */
export function areDistinctiveTokensEquivalent(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length >= 3 && b.length >= 3 && (a.startsWith(b) || b.startsWith(a))) {
    return true;
  }
  if (Math.min(a.length, b.length) >= 4 && isEditDistanceAtMostOne(a, b)) {
    return true;
  }
  return false;
}

/**
 * 386a — Detecta diferencias bilaterales de palabras distintivas (sin lista fija de antónimos):
 * retorna los tokens que solo están en la factura y los que solo están en el candidato
 * únicamente cuando ambos lados tienen al menos una palabra sin equivalente en el otro.
 */
export function findDistinctiveWordDiff(
  lineTokens: string[],
  candTokens: string[],
): { invoice: string[]; candidate: string[] } | null {
  if (lineTokens.length === 0 || candTokens.length === 0) return null;

  const onlyInLine = lineTokens.filter(
    (lt) => !candTokens.some((ct) => areDistinctiveTokensEquivalent(lt, ct)),
  );
  const onlyInCand = candTokens.filter(
    (ct) => !lineTokens.some((lt) => areDistinctiveTokensEquivalent(lt, ct)),
  );

  if (onlyInLine.length > 0 && onlyInCand.length > 0) {
    return { invoice: onlyInLine, candidate: onlyInCand };
  }
  return null;
}

interface MeasureComparison {
  status: 'OK' | 'UNKNOWN' | 'CONFLICT';
  matchedLabels: string[];
}

function setsEqual(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false;
  for (const k of a) {
    if (!b.has(k)) return false;
  }
  return true;
}

function compareMeasures(
  lineM: ExtractedMeasures,
  prodM: ExtractedMeasures,
): MeasureComparison {
  const matchedLabels: string[] = [];

  for (const cls of ALL_MEASURE_CLASSES) {
    const aMap = lineM.classes[cls];
    const bMap = prodM.classes[cls];
    if (aMap.size > 0 && bMap.size > 0) {
      const aKeys = new Set(aMap.keys());
      const bKeys = new Set(bMap.keys());
      if (!setsEqual(aKeys, bKeys)) {
        return { status: 'CONFLICT', matchedLabels: [] };
      }
      for (const label of aMap.values()) {
        matchedLabels.push(label);
      }
    }
  }

  // Conflicto de números sueltos / códigos con dígitos (382d #3):
  // si ambos lados traen números restantes y NO coincide ninguno, es conflicto.
  if (lineM.looseNums.size > 0 && prodM.looseNums.size > 0) {
    let anyMatch = false;
    for (const num of lineM.looseNums) {
      if (prodM.looseNums.has(num)) {
        anyMatch = true;
        break;
      }
    }
    if (!anyMatch) {
      return { status: 'CONFLICT', matchedLabels: [] };
    }
  }

  if (matchedLabels.length > 0) {
    return { status: 'OK', matchedLabels };
  }
  return { status: 'UNKNOWN', matchedLabels: [] };
}

/**
 * 382d — Tipo de producto obligatorio multi-rubro:
 * Toma el primer token alfabético significativo excluyendo stopwords, envases genéricos
 * (salvo "caja" cuando es el producto mismo, ej. "CAJA 2 X 4 PVC", y no "CAJA DE..."/"CAJA X100")
 * y materiales/características genéricas (GENERIC_MATERIAL_AND_FEATURE_WORDS).
 */
function extractPrimaryWord(normText: string): string | null {
  const words = normText
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  let fallback: string | null = null;

  for (let i = 0; i < words.length; i++) {
    const rawW = words[i];
    if (!/^[a-z]+$/.test(rawW)) continue;
    if (SPANISH_STOPWORDS.has(rawW)) continue;
    if (rawW.length < 3) continue;
    const sing = singularizeEs(rawW);

    if (
      GENERIC_MATERIAL_AND_FEATURE_WORDS.has(rawW) ||
      GENERIC_MATERIAL_AND_FEATURE_WORDS.has(sing)
    ) {
      if (!fallback) fallback = sing;
      continue;
    }

    const isPackaging =
      GENERIC_PACKAGING_WORDS.has(rawW) || GENERIC_PACKAGING_WORDS.has(sing);
    if (isPackaging) {
      const nextTok = words[i + 1] || '';
      const isCajaAsProduct =
        i === 0 &&
        sing === 'caja' &&
        nextTok !== 'de' &&
        nextTok !== 'del' &&
        nextTok !== 'con' &&
        !/^x\d+$/.test(nextTok);
      if (!isCajaAsProduct) {
        if (!fallback) fallback = sing;
        continue;
      }
    }

    return sing;
  }

  return fallback;
}

function extractSignificantTokens(normText: string): Set<string> {
  const set = new Set<string>();
  const rawTokens = normText
    .replace(/[^a-z0-9/]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  for (const tok of rawTokens) {
    if (tok.length < 2 && !/^\d+$/.test(tok)) continue;
    if (SPANISH_STOPWORDS.has(tok)) continue;
    if (/^[a-z]+$/.test(tok)) {
      set.add(singularizeEs(tok));
    } else {
      set.add(tok);
    }
  }
  return set;
}

function extractVariantValues(normText: string): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  const phraseNorm = normText.replace(/\bsin\s+azucar\b/g, 'sin_azucar');
  const words = phraseNorm
    .replace(/[^a-z0-9_]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  for (const [groupName, cfg] of Object.entries(EXCLUSIVE_VARIANT_GROUPS)) {
    for (const w of words) {
      const canon = cfg.terms[w];
      if (canon) {
        let s = result.get(groupName);
        if (!s) {
          s = new Set<string>();
          result.set(groupName, s);
        }
        s.add(canon);
      }
    }
  }
  return result;
}

function hasVariantConflict(
  varsA: Map<string, Set<string>>,
  varsB: Map<string, Set<string>>,
): boolean {
  for (const [groupName, cfg] of Object.entries(EXCLUSIVE_VARIANT_GROUPS)) {
    const rawA = varsA.get(groupName);
    const rawB = varsB.get(groupName);

    const setA =
      rawA && rawA.size > 0
        ? rawA
        : cfg.defaultWhenMissing && rawB && rawB.size > 0
          ? new Set([cfg.defaultWhenMissing])
          : null;
    const setB =
      rawB && rawB.size > 0
        ? rawB
        : cfg.defaultWhenMissing && rawA && rawA.size > 0
          ? new Set([cfg.defaultWhenMissing])
          : null;

    if (!setA || !setB) continue;

    let overlap = false;
    for (const v of setA) {
      if (setB.has(v)) {
        overlap = true;
        break;
      }
    }
    if (!overlap) return true;
  }
  return false;
}

function formatLineNumberListEs(nums: number[]): string {
  const sorted = [...nums].sort((a, b) => a - b);
  if (sorted.length <= 1) return sorted.join('');
  if (sorted.length === 2) return `${sorted[0]} y ${sorted[1]}`;
  return `${sorted.slice(0, -1).join(', ')} y ${sorted[sorted.length - 1]}`;
}

interface IndexedProduct {
  product: CatalogProductItem;
  normName: string;
  tokens: Set<string>;
  significantTokens: Set<string>;
  measures: ExtractedMeasures;
  variants: Map<string, Set<string>>;
  bigrams: Map<string, number>;
  bigramSize: number;
  distinctiveTokens: string[];
  brandTokens: Set<string>;
}

const UNIT_ALIAS_MAP: Record<string, string> = {
  UND: 'UND',
  UN: 'UND',
  U: 'UND',
  UNI: 'UND',
  UNID: 'UND',
  UNIDAD: 'UND',
  UNIDADES: 'UND',
  'C/U': 'UND',
  CU: 'UND',
  PZA: 'UND',
  PZ: 'UND',
  PIEZA: 'UND',
  PIEZAS: 'UND',
  EA: 'UND',
  EACH: 'UND',
  PC: 'UND',
  PCS: 'UND',
  CAJA: 'CAJA',
  CAJAS: 'CAJA',
  CJA: 'CAJA',
  CJ: 'CAJA',
  BOX: 'CAJA',
  DOC: 'DOCENA',
  DOCENA: 'DOCENA',
  DOCENAS: 'DOCENA',
  DOZ: 'DOCENA',
  PAQ: 'PAQUETE',
  PAQUETE: 'PAQUETE',
  PAQUETES: 'PAQUETE',
  PKT: 'PAQUETE',
  PACK: 'PAQUETE',
  BLIS: 'BLISTER',
  BLISTER: 'BLISTER',
  BLISTERS: 'BLISTER',
  SOBRE: 'SOBRE',
  SOBRES: 'SOBRE',
  BOLSA: 'BOLSA',
  BOLSAS: 'BOLSA',
  BOL: 'BOLSA',
  SACO: 'SACO',
  SACOS: 'SACO',
  SAC: 'SACO',
  ROLLO: 'ROLLO',
  ROLLOS: 'ROLLO',
  RLL: 'ROLLO',
  CIEN: 'CIEN',
  CIENTO: 'CIEN',
  CTO: 'CIEN',
  KG: 'KG',
  KILO: 'KG',
  KILOS: 'KG',
  KILOGRAMO: 'KG',
  G: 'G',
  GR: 'G',
  GRAMO: 'G',
  GRAMOS: 'G',
  LB: 'LB',
  LBS: 'LB',
  LIBRA: 'LB',
  LIBRAS: 'LB',
  OZ: 'OZ',
  ONZA: 'OZ',
  ONZAS: 'OZ',
  L: 'LT',
  LT: 'LT',
  LTS: 'LT',
  LITRO: 'LT',
  LITROS: 'LT',
  ML: 'ML',
  GAL: 'GAL',
  GALON: 'GAL',
  GALONES: 'GAL',
  M: 'M',
  MT: 'M',
  MTS: 'M',
  METRO: 'M',
  METROS: 'M',
  YDA: 'YDA',
  YARDA: 'YDA',
  PAR: 'PAR',
  PARES: 'PAR',
  JGO: 'JUEGO',
  JUEGO: 'JUEGO',
  SET: 'JUEGO',
  KIT: 'JUEGO',
  FRASCO: 'FRASCO',
  FCO: 'FRASCO',
  BOTELLA: 'BOTELLA',
  BOT: 'BOTELLA',
  LATA: 'LATA',
  TUBO: 'TUBO',
  BOTE: 'BOTE',
  CUBETA: 'CUBETA',
};

function normalizeUnitCanonical(unit: string | null | undefined): string | null {
  if (!unit) return null;
  const cleaned = stripDiacritics(unit)
    .toUpperCase()
    .replace(/\./g, '')
    .trim();
  if (!cleaned) return null;
  return UNIT_ALIAS_MAP[cleaned] || cleaned;
}

export function classifyProductForSupplier(params: {
  product: CatalogProductItem;
  supplierId: string | null;
  supplierName: string | null;
  supplierPurchasedSet: Set<string>;
  learnedProductIdsForSupplier: Set<string>;
  supplierPackagingProductIds: Set<string>;
}): {
  belongsToTargetSupplier: boolean;
  relation: InvoiceCandidateSupplierRelation;
  displaySupplierId: string | null;
  displaySupplierName: string | null;
} {
  const {
    product,
    supplierId,
    supplierName,
    supplierPurchasedSet,
    learnedProductIdsForSupplier,
    supplierPackagingProductIds,
  } = params;

  if (supplierId) {
    if (learnedProductIdsForSupplier.has(product.id)) {
      return {
        belongsToTargetSupplier: true,
        relation: 'LEARNED_CODE',
        displaySupplierId: supplierId,
        displaySupplierName: supplierName,
      };
    }
    if (product.supplierId === supplierId) {
      return {
        belongsToTargetSupplier: true,
        relation: 'PRODUCT_SUPPLIER',
        displaySupplierId: supplierId,
        displaySupplierName: supplierName ?? product.supplierName ?? null,
      };
    }
    if (
      supplierPurchasedSet.has(product.id) ||
      supplierPackagingProductIds.has(product.id)
    ) {
      return {
        belongsToTargetSupplier: true,
        relation: 'PURCHASE_HISTORY',
        displaySupplierId: supplierId,
        displaySupplierName: supplierName,
      };
    }
  }

  if (product.supplierId) {
    return {
      belongsToTargetSupplier: false,
      relation: 'OTHER_SUPPLIER',
      displaySupplierId: product.supplierId,
      displaySupplierName: product.supplierName ?? null,
    };
  }
  if (product.lastPurchaseSupplierId) {
    return {
      belongsToTargetSupplier: false,
      relation: 'OTHER_SUPPLIER',
      displaySupplierId: product.lastPurchaseSupplierId,
      displaySupplierName: product.lastPurchaseSupplierName ?? null,
    };
  }
  return {
    belongsToTargetSupplier: false,
    relation: 'NO_SUPPLIER',
    displaySupplierId: null,
    displaySupplierName: null,
  };
}

/**
 * 452a (HACER D + Decisión 4): Calcula alertas de revisión previas al registro para una línea
 * frente a un producto concreto (emparejado, sugerido o elegido manualmente).
 */
export function buildLineReviewAlerts(params: {
  description: string;
  invoiceUnit: string | null;
  conversionFactor: number;
  presentationName: string | null;
  currentUnitCostForComparison: number | null;
  currentCostIncludesTax: boolean | null;
  effectiveTaxRate: number | null;
  taxExempt: boolean;
  targetProduct: CatalogProductItem | null;
  targetSupplierId: string | null;
  targetSupplierName: string | null;
  supplierPurchasedSet: Set<string>;
  learnedProductIdsForSupplier: Set<string>;
  supplierPackagingProductIds: Set<string>;
  sameSupplierLastCostInfoByProduct?: Map<string, SupplierLastCostInfo>;
  blockedAutoMatch?: {
    source: InvoiceLineMatchSource;
    productName: string;
    detail: string;
  } | null;
  currencySymbol?: string;
}): InvoiceLineReviewAlert[] {
  const alerts: InvoiceLineReviewAlert[] = [];
  const {
    description,
    invoiceUnit,
    conversionFactor,
    presentationName,
    currentUnitCostForComparison,
    currentCostIncludesTax,
    effectiveTaxRate,
    taxExempt,
    targetProduct,
    targetSupplierId,
    targetSupplierName,
    supplierPurchasedSet,
    learnedProductIdsForSupplier,
    supplierPackagingProductIds,
    sameSupplierLastCostInfoByProduct,
    blockedAutoMatch,
    currencySymbol = 'C$',
  } = params;

  if (blockedAutoMatch) {
    alerts.push({
      code: 'MEASURE_MISMATCH',
      severity: 'WARNING',
      message: `No se emparejó automáticamente con "${blockedAutoMatch.productName}" porque la medida no coincide (${blockedAutoMatch.detail}).`,
      details: {
        blockedSource: blockedAutoMatch.source,
        blockedProductName: blockedAutoMatch.productName,
        conflict: blockedAutoMatch.detail,
      },
    });
  }

  if (!targetProduct) {
    return alerts;
  }

  // 1. Producto de otro proveedor
  if (targetSupplierId) {
    const cls = classifyProductForSupplier({
      product: targetProduct,
      supplierId: targetSupplierId,
      supplierName: targetSupplierName,
      supplierPurchasedSet,
      learnedProductIdsForSupplier,
      supplierPackagingProductIds,
    });
    if (!cls.belongsToTargetSupplier && cls.relation === 'OTHER_SUPPLIER') {
      const otherLabel = cls.displaySupplierName || 'otro proveedor';
      alerts.push({
        code: 'OTHER_SUPPLIER_PRODUCT',
        severity: 'WARNING',
        message: `Este producto está asociado a ${otherLabel}. Confirmá si realmente corresponde a esta compra.`,
        details: {
          productSupplierId: cls.displaySupplierId,
          productSupplierName: cls.displaySupplierName,
        },
      });
    }
  }

  // 2. Medida distinta
  const descMeasures = extractMeasures(description || '');
  const prodMeasures = extractMeasures(targetProduct.name || '');
  const measureComp = compareMeasures(descMeasures, prodMeasures);
  if (
    measureComp.status === 'CONFLICT' &&
    !alerts.some((a) => a.code === 'MEASURE_MISMATCH')
  ) {
    alerts.push({
      code: 'MEASURE_MISMATCH',
      severity: 'WARNING',
      message: `La medida de la factura no coincide con "${targetProduct.name}". Revisá que no sea otra talla o tamaño.`,
      details: {
        invoiceDescription: description,
        productName: targetProduct.name,
      },
    });
  }

  // 3. Unidad distinta (solo si no está explicada por presentación/factor > 1)
  const normInvUnit = normalizeUnitCanonical(invoiceUnit);
  const normProdUnit = normalizeUnitCanonical(targetProduct.unit);
  const normBaseUnit = normalizeUnitCanonical(targetProduct.baseUnitName);
  const normPresName = normalizeUnitCanonical(presentationName);
  const effectiveFactor = conversionFactor > 0 ? conversionFactor : 1;
  if (normInvUnit && normProdUnit) {
    const matchesProductUnit =
      normInvUnit === normProdUnit ||
      (normBaseUnit != null && normInvUnit === normBaseUnit) ||
      (normPresName != null && normInvUnit === normPresName);
    const explainedByPack =
      effectiveFactor > 1 ||
      targetProduct.presentations.some(
        (p) => p.isActive && normalizeUnitCanonical(p.name) === normInvUnit,
      );
    if (!matchesProductUnit && !explainedByPack) {
      alerts.push({
        code: 'UNIT_MISMATCH',
        severity: 'WARNING',
        message: `La factura indica unidad "${invoiceUnit}" pero el producto se maneja en "${targetProduct.unit}". Revisá el empaque o factor.`,
        details: {
          invoiceUnit,
          productUnit: targetProduct.unit,
        },
      });
    }
  }

  // 4. Nombre muy diferente
  const normDesc = normalizeTextForMatch(description || '');
  const normProdName = normalizeTextForMatch(targetProduct.name || '');
  if (normDesc.length >= 4 && normProdName.length >= 4) {
    const dTokens = new Set(tokenize(normDesc));
    const pTokens = new Set(tokenize(normProdName));
    const dSig = extractSignificantTokens(normDesc);
    const pSig = extractSignificantTokens(normProdName);
    let commonTok = 0;
    for (const t of dTokens) if (pTokens.has(t)) commonTok++;
    let commonSig = 0;
    for (const t of dSig) if (pSig.has(t)) commonSig++;
    const unionSz = dTokens.size + pTokens.size - commonTok;
    const jaccard = unionSz > 0 ? commonTok / unionSz : 0;
    const dBi = buildBigrams(normDesc);
    const pBi = buildBigrams(normProdName);
    const dBiSz = Array.from(dBi.values()).reduce((a, b) => a + b, 0);
    const pBiSz = Array.from(pBi.values()).reduce((a, b) => a + b, 0);
    const dice = diceSimilarity(dBi, dBiSz, pBi, pBiSz);
    const nameSim = jaccard * 0.5 + dice * 0.5;
    if (nameSim < 0.35 && commonSig === 0) {
      alerts.push({
        code: 'NAME_VERY_DIFFERENT',
        severity: 'WARNING',
        message: `El nombre en la factura difiere mucho de "${targetProduct.name}". Verificá que sea el producto correcto.`,
        details: {
          similarity: round2(nameSim),
        },
      });
    }
  }

  // 5. Cambio de costo >= 25 % en la misma unidad base y mismo criterio de IVA (Decisión 4)
  if (
    currentUnitCostForComparison != null &&
    Number.isFinite(currentUnitCostForComparison) &&
    currentUnitCostForComparison > 0
  ) {
    const newBaseCost = round4(currentUnitCostForComparison / effectiveFactor);
    const sameSupInfo = sameSupplierLastCostInfoByProduct?.get(targetProduct.id) ?? null;
    let prevInfo: SupplierLastCostInfo | null = null;
    if (sameSupInfo && sameSupInfo.baseCost > 0) {
      prevInfo = sameSupInfo;
    } else if (
      targetProduct.lastPurchaseBaseCost != null &&
      targetProduct.lastPurchaseBaseCost > 0
    ) {
      prevInfo = {
        baseCost: targetProduct.lastPurchaseBaseCost,
        costIncludesTax: targetProduct.lastPurchaseCostIncludesTax ?? null,
        taxRate: targetProduct.lastPurchaseTaxRate ?? null,
      };
    } else if (targetProduct.cost != null && targetProduct.cost > 0) {
      prevInfo = {
        baseCost: targetProduct.cost,
        costIncludesTax: null,
        taxRate: null,
      };
    }

    if (prevInfo && prevInfo.baseCost > 0) {
      const rate = taxExempt
        ? 0
        : effectiveTaxRate != null && effectiveTaxRate > 0
          ? effectiveTaxRate
          : prevInfo.taxRate != null && prevInfo.taxRate > 0
            ? prevInfo.taxRate
            : 0.15;

      let comparablePrev = prevInfo.baseCost;
      let shouldAlert = false;
      let pctDiff = 0;

      if (prevInfo.costIncludesTax !== null && currentCostIncludesTax !== null) {
        if (prevInfo.costIncludesTax !== currentCostIncludesTax && rate > 0) {
          comparablePrev = currentCostIncludesTax
            ? round4(prevInfo.baseCost * (1 + rate))
            : round4(prevInfo.baseCost / (1 + rate));
        }
        pctDiff = (newBaseCost - comparablePrev) / comparablePrev;
        shouldAlert = Math.abs(pctDiff) >= 0.25;
      } else {
        // Decisión 4: Si no se sabe si el costo anterior llevaba IVA, no alertar por diferencias que el IVA explique
        const rawDiff = (newBaseCost - prevInfo.baseCost) / prevInfo.baseCost;
        const absRaw = Math.abs(rawDiff);
        if (absRaw >= 0.25) {
          if (rate > 0) {
            const altPrevWithTax = prevInfo.baseCost * (1 + rate);
            const altPrevWithoutTax = prevInfo.baseCost / (1 + rate);
            const absVsWith = Math.abs(newBaseCost - altPrevWithTax) / altPrevWithTax;
            const absVsWithout = Math.abs(newBaseCost - altPrevWithoutTax) / altPrevWithoutTax;
            if (Math.min(absRaw, absVsWith, absVsWithout) >= 0.25) {
              shouldAlert = true;
              pctDiff = rawDiff;
            }
          } else {
            shouldAlert = true;
            pctDiff = rawDiff;
          }
        }
      }

      if (shouldAlert) {
        const pctLabel = Math.round(Math.abs(pctDiff) * 100);
        const dir = pctDiff >= 0 ? 'subió' : 'bajó';
        alerts.push({
          code: 'COST_CHANGE_HIGH',
          severity: 'WARNING',
          message: `El costo base ${dir} ${pctLabel} % (${currencySymbol}${comparablePrev.toFixed(2)} → ${currencySymbol}${newBaseCost.toFixed(2)}). Verificá precio o empaque.`,
          details: {
            previousBaseCost: round4(comparablePrev),
            newBaseCost,
            changePct: round2(pctDiff * 100),
          },
        });
      }
    }
  }

  return alerts;
}

/**
 * Empareja cada línea de la factura contra el catálogo ACTIVO del negocio en orden estricto:
 * 1. Código aprendido del proveedor (ignorando si apunta a producto inactivo o medida en conflicto)
 * 2. Código de barras (presentación o producto, bloqueando si la medida no coincide)
 * 3. Código interno / SKU (presentación o producto, respetando proveedor si supplierScoped y bloqueando medida en conflicto)
 * 4. Nombre parecido en memoria (reglas estrictas 382d + 386a + 452a filtro por proveedor con supplierScoped)
 */
export function matchInvoiceLinesWithCatalog(params: {
  rawLines: RawAiInvoiceLine[];
  lineCosts: CostAndCheckResolution['lineCosts'];
  activeProducts: CatalogProductItem[];
  learnedCodes: LearnedCodeEntry[];
  businessTracksBatches: boolean;
  /** 452a: ID del proveedor efectivo (explícito o detectado) */
  supplierId?: string | null;
  /** 386a: nombre del proveedor efectivo (explícito o detectado en cabecera) */
  supplierName?: string | null;
  /** 452a (Decisión 6): true activa filtro estricto por proveedor; false mantiene comportamiento legacy */
  supplierScoped?: boolean;
  /** 386a: IDs de productos ya comprados antes a este proveedor (compras RECEIVED) */
  supplierPurchasedProductIds?: Set<string> | string[];
  /** 390c: memoria proveedor+producto desde pos_supplier_product_packagings */
  supplierPackagings?: SupplierPackagingHistoryEntry[];
  /** 390c: último costo base por producto con este proveedor (compras RECEIVED) */
  sameSupplierLastBaseCostByProduct?: Map<string, number>;
  /** 452a (Decisión 4): último costo base + criterio IVA por producto con este proveedor */
  sameSupplierLastCostInfoByProduct?: Map<string, SupplierLastCostInfo>;
  /** 452a: criterio de IVA y tasa efectiva para alertas de cambio de costo */
  costIncludesTax?: boolean | null;
  effectiveTaxRate?: number | null;
  /** 452a: selección manual de producto por índice de línea (para rematch-invoice) */
  selectedProductsByLineIndex?: Map<number, { productId: string; conversionFactor?: number | null }>;
  /** 390c: margen por defecto del negocio y símbolo de moneda */
  businessDefaultMarkupPct?: number | null;
  currencySymbol?: string;
}): MatchInvoiceLinesResult {
  const {
    rawLines,
    lineCosts,
    activeProducts,
    learnedCodes,
    businessTracksBatches,
    supplierId = null,
    supplierName,
    supplierScoped = false,
    supplierPurchasedProductIds,
    supplierPackagings,
    sameSupplierLastBaseCostByProduct,
    sameSupplierLastCostInfoByProduct,
    costIncludesTax = null,
    effectiveTaxRate = null,
    selectedProductsByLineIndex,
    businessDefaultMarkupPct,
    currencySymbol,
  } = params;

  const supplierPackagingByProduct = new Map<string, PackagingMemoryEntry>();
  const supplierPackagingProductIds = new Set<string>();
  for (const sp of supplierPackagings || []) {
    if (!sp?.productId) continue;
    supplierPackagingProductIds.add(sp.productId);
    supplierPackagingByProduct.set(sp.productId, {
      presentationId: sp.presentationId ?? null,
      packagingName: sp.packagingName ?? null,
      conversionFactor: sp.conversionFactor,
      packagingLevels: normalizeStoredPackagingLevels(sp.packagingLevels),
      lastBaseUnitCost: sp.lastBaseUnitCost ?? null,
    });
  }

  const effectiveSupplierId = supplierId?.trim() || null;
  const effectiveSupplierName = supplierName?.trim() || null;
  const supplierPurchasedSet: Set<string> =
    supplierPurchasedProductIds instanceof Set
      ? supplierPurchasedProductIds
      : new Set(supplierPurchasedProductIds || []);

  const productById = new Map<string, CatalogProductItem>();
  const indexedById = new Map<string, IndexedProduct>();
  const barcodeToPres = new Map<string, { product: CatalogProductItem; pres: CatalogPresentationItem }>();
  const barcodeToProd = new Map<string, CatalogProductItem>();
  const skuToPres = new Map<string, { product: CatalogProductItem; pres: CatalogPresentationItem }>();
  const skuToProd = new Map<string, CatalogProductItem>();

  const indexedProducts: IndexedProduct[] = [];

  for (const prod of activeProducts) {
    productById.set(prod.id, prod);

    if (prod.barcode?.trim()) {
      barcodeToProd.set(prod.barcode.trim().toUpperCase(), prod);
    }
    if (prod.sku?.trim()) {
      skuToProd.set(prod.sku.trim().toUpperCase(), prod);
    }

    for (const pres of prod.presentations) {
      if (!pres.isActive) continue;
      if (pres.barcode?.trim()) {
        barcodeToPres.set(pres.barcode.trim().toUpperCase(), { product: prod, pres });
      }
      if (pres.sku?.trim()) {
        skuToPres.set(pres.sku.trim().toUpperCase(), { product: prod, pres });
      }
    }

    const normName = normalizeTextForMatch(prod.name);
    const tokList = tokenize(normName);
    const tokens = new Set(tokList);
    const significantTokens = extractSignificantTokens(normName);
    const measures = extractMeasures(prod.name);
    const variants = extractVariantValues(normName);
    const bigrams = buildBigrams(normName);
    const bigramSize = Array.from(bigrams.values()).reduce((a, b) => a + b, 0);
    const brandTokens = new Set<string>();
    if (prod.brand) {
      const cleanBrand = stripDiacritics(prod.brand)
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
      for (const bt of cleanBrand.split(/\s+/)) {
        if (bt.length >= 3 && !/\d/.test(bt)) {
          brandTokens.add(bt);
          brandTokens.add(singularizeEs(bt));
        }
      }
    }
    const distinctiveTokens = extractDistinctiveTokens(measures.residualText, prod.brand);

    const indexedEntry: IndexedProduct = {
      product: prod,
      normName,
      tokens,
      significantTokens,
      measures,
      variants,
      bigrams,
      bigramSize,
      distinctiveTokens,
      brandTokens,
    };
    indexedProducts.push(indexedEntry);
    indexedById.set(prod.id, indexedEntry);
  }

  // Solo incluir códigos aprendidos que apunten a un producto ACTIVO (382a #9)
  const learnedMap = new Map<string, LearnedCodeEntry>();
  const learnedProductIdsForSupplier = new Set<string>();
  for (const entry of learnedCodes) {
    const normCode = normalizeSupplierCode(entry.supplierCode);
    if (!normCode) continue;
    if (!productById.has(entry.productId)) continue; // Producto inactivo -> ignorar y seguir
    learnedMap.set(normCode, entry);
    learnedProductIdsForSupplier.add(entry.productId);
  }

  const matchedLines = rawLines.map((line, index): MatchedInvoiceLine => {
    const cost = lineCosts[index];
    const normSupplierCode = normalizeSupplierCode(line.supplierCode);
    const normBarcode = line.barcode?.trim().toUpperCase() || null;
    const barcodeCheck = validateInvoiceBarcode(line.barcode);
    const barcodeNeedsReview = barcodeCheck.needsReview;
    const supplierCodeBarcodeCheck = validateInvoiceBarcode(line.supplierCode);
    const unitsPerBoxSuggested = extractUnitsPerBoxSuggested(line.description, line.unit);
    const rawDesc = line.description || '';
    const descMeasures = extractMeasures(rawDesc);

    const checkMeasureConflictForAutoMatch = (
      prod: CatalogProductItem,
    ): string | null => {
      const idxItem = indexedById.get(prod.id);
      if (!idxItem) return null;
      const mc = compareMeasures(descMeasures, idxItem.measures);
      if (mc.status === 'CONFLICT') {
        return `${rawDesc} vs ${prod.name}`;
      }
      return null;
    };

    let matchStatus: InvoiceLineMatchStatus = 'UNMATCHED';
    let matchSource: InvoiceLineMatchSource = null;
    let matchedProduct: CatalogProductItem | null = null;
    let matchedPres: CatalogPresentationItem | null = null;
    let matchedLearnedEntry: LearnedCodeEntry | null = null;
    let blockedAutoMatch: {
      source: InvoiceLineMatchSource;
      productName: string;
      detail: string;
    } | null = null;
    let candidates: InvoiceLineCandidate[] = [];
    let noSupplierCandidates: InvoiceLineCandidate[] = [];
    let otherSupplierCandidates: InvoiceLineCandidate[] = [];
    let noSupplierCount = 0;
    let otherSupplierCount = 0;

    // 1. Código aprendido del proveedor (HACER C.3 + C.4: nunca auto-emparejar si la medida no coincide)
    if (normSupplierCode) {
      const learned = learnedMap.get(normSupplierCode);
      if (learned) {
        const prod = productById.get(learned.productId) || null;
        if (prod) {
          const conflictDetail = checkMeasureConflictForAutoMatch(prod);
          if (conflictDetail) {
            blockedAutoMatch = {
              source: 'LEARNED_CODE',
              productName: prod.name,
              detail: conflictDetail,
            };
          } else {
            matchedProduct = prod;
            matchedLearnedEntry = learned;
            matchStatus = 'MATCHED';
            matchSource = 'LEARNED_CODE';
            if (learned.presentationId) {
              matchedPres =
                prod.presentations.find(
                  (p) => p.id === learned.presentationId && p.isActive,
                ) || null;
            }
            if (!matchedPres) {
              matchedPres = matchPresentationByUnit(prod.presentations, line.unit);
            }
          }
        }
      }
    }

    // 2. Código de barras válido e idéntico (477a: si el dígito de control falla, NO emparejar por ese código)
    if (!matchedProduct) {
      const barcodeCandidates = [
        !barcodeNeedsReview ? normBarcode : null,
        !supplierCodeBarcodeCheck.needsReview ? normSupplierCode : null,
      ].filter((v): v is string => Boolean(v));
      for (const bc of barcodeCandidates) {
        const hitPres = barcodeToPres.get(bc);
        if (hitPres) {
          const conflictDetail = checkMeasureConflictForAutoMatch(hitPres.product);
          if (conflictDetail) {
            blockedAutoMatch = blockedAutoMatch ?? {
              source: 'BARCODE',
              productName: hitPres.product.name,
              detail: conflictDetail,
            };
            continue;
          }
          matchedProduct = hitPres.product;
          matchedPres = hitPres.pres;
          matchStatus = 'MATCHED';
          matchSource = 'BARCODE';
          break;
        }
        const hitProd = barcodeToProd.get(bc);
        if (hitProd) {
          const conflictDetail = checkMeasureConflictForAutoMatch(hitProd);
          if (conflictDetail) {
            blockedAutoMatch = blockedAutoMatch ?? {
              source: 'BARCODE',
              productName: hitProd.name,
              detail: conflictDetail,
            };
            continue;
          }
          matchedProduct = hitProd;
          matchedPres = matchPresentationByUnit(hitProd.presentations, line.unit);
          matchStatus = 'MATCHED';
          matchSource = 'BARCODE';
          break;
        }
      }
    }

    // 3. Código interno o SKU (presentación o producto)
    //    477a: si el código de barras no cuadra pero el código del proveedor coincide con un SKU,
    //    proponer el producto existente (SUGGESTED) para confirmación en pantalla.
    let proposedBySkuWithInvalidBarcode = false;
    if (!matchedProduct && barcodeNeedsReview && normSupplierCode) {
      const skuHitPres = skuToPres.get(normSupplierCode);
      const skuHitProd = skuHitPres ? skuHitPres.product : skuToProd.get(normSupplierCode) || null;
      if (skuHitProd) {
        const conflictDetail = checkMeasureConflictForAutoMatch(skuHitProd);
        if (!conflictDetail) {
          matchStatus = 'SUGGESTED';
          matchSource = 'SKU';
          proposedBySkuWithInvalidBarcode = true;
          candidates = [
            {
              productId: skuHitProd.id,
              name: skuHitProd.name,
              sku: skuHitProd.sku,
              barcode: skuHitProd.barcode,
              score: 0.99,
              measureCheck: 'OK',
              note: 'Coincide el SKU; revisá el código de barras leído',
              quickConfirmAllowed: true,
              matchReason: 'Coincide el SKU del producto (código de barras por revisar)',
            },
          ];
        }
      }
    }

    const allowSkuAutoMatch = !supplierScoped || Boolean(effectiveSupplierId);
    if (!matchedProduct && !proposedBySkuWithInvalidBarcode && allowSkuAutoMatch) {
      const skuCandidates = [
        normSupplierCode,
        !barcodeNeedsReview ? normBarcode : null,
      ].filter((v): v is string => Boolean(v));
      for (const sk of skuCandidates) {
        const hitPres = skuToPres.get(sk);
        if (hitPres) {
          if (supplierScoped && effectiveSupplierId) {
            const cls = classifyProductForSupplier({
              product: hitPres.product,
              supplierId: effectiveSupplierId,
              supplierName: effectiveSupplierName,
              supplierPurchasedSet,
              learnedProductIdsForSupplier,
              supplierPackagingProductIds,
            });
            if (!cls.belongsToTargetSupplier) continue;
          }
          const conflictDetail = checkMeasureConflictForAutoMatch(hitPres.product);
          if (conflictDetail) {
            blockedAutoMatch = blockedAutoMatch ?? {
              source: 'SKU',
              productName: hitPres.product.name,
              detail: conflictDetail,
            };
            continue;
          }
          matchedProduct = hitPres.product;
          matchedPres = hitPres.pres;
          matchStatus = 'MATCHED';
          matchSource = 'SKU';
          break;
        }
        const hitProd = skuToProd.get(sk);
        if (hitProd) {
          if (supplierScoped && effectiveSupplierId) {
            const cls = classifyProductForSupplier({
              product: hitProd,
              supplierId: effectiveSupplierId,
              supplierName: effectiveSupplierName,
              supplierPurchasedSet,
              learnedProductIdsForSupplier,
              supplierPackagingProductIds,
            });
            if (!cls.belongsToTargetSupplier) continue;
          }
          const conflictDetail = checkMeasureConflictForAutoMatch(hitProd);
          if (conflictDetail) {
            blockedAutoMatch = blockedAutoMatch ?? {
              source: 'SKU',
              productName: hitProd.name,
              detail: conflictDetail,
            };
            continue;
          }
          matchedProduct = hitProd;
          matchedPres = matchPresentationByUnit(hitProd.presentations, line.unit);
          matchStatus = 'MATCHED';
          matchSource = 'SKU';
          break;
        }
      }
    }

    // 4. Nombre parecido estricto
    // Decisión 7: con supplierScoped=true y sin proveedor elegido, NO sugerir por nombre.
    const shouldRunNameSuggestions =
      !matchedProduct &&
      !proposedBySkuWithInvalidBarcode &&
      indexedProducts.length > 0 &&
      (!supplierScoped || Boolean(effectiveSupplierId));

    if (shouldRunNameSuggestions) {
      const normDesc = normalizeTextForMatch(rawDesc);
      if (normDesc.length >= 2) {
        const descPrimaryWord = extractPrimaryWord(normDesc);
        const descTokensList = tokenize(normDesc);
        const descTokens = new Set(descTokensList);
        const descSignificantTokens = extractSignificantTokens(normDesc);
        const descDistinctiveTokens = extractDistinctiveTokens(descMeasures.residualText);
        const descVariants = extractVariantValues(normDesc);
        const descBigrams = buildBigrams(normDesc);
        const descBgSize = Array.from(descBigrams.values()).reduce((a, b) => a + b, 0);

        const scoredAll: InvoiceLineCandidate[] = [];
        const scoredSameSupplier: InvoiceLineCandidate[] = [];
        const scoredNoSupplier: InvoiceLineCandidate[] = [];
        const scoredOtherSupplier: InvoiceLineCandidate[] = [];

        for (const item of indexedProducts) {
          if (!item.normName) continue;

          // 4a. Tipo de producto obligatorio (382d)
          if (descPrimaryWord && !item.significantTokens.has(descPrimaryWord)) {
            continue;
          }

          // 4b. Variantes/colores/sabores/diet/edad mutuamente excluyentes -> descartar
          if (hasVariantConflict(descVariants, item.variants)) {
            continue;
          }

          // 4c. Comparar medidas solo dentro de la misma clase + conflicto de números sueltos
          const measureComp = compareMeasures(descMeasures, item.measures);
          if (measureComp.status === 'CONFLICT') {
            continue;
          }

          // 4d. Puntaje base de similitud
          let commonTokens = 0;
          for (const tok of descTokens) {
            if (item.tokens.has(tok)) commonTokens++;
          }

          const unionSize = descTokens.size + item.tokens.size - commonTokens;
          const jaccard = unionSize > 0 ? commonTokens / unionSize : 0;
          const containment =
            Math.min(descTokens.size, item.tokens.size) > 0
              ? commonTokens / Math.min(descTokens.size, item.tokens.size)
              : 0;
          const dice = diceSimilarity(
            descBigrams,
            descBgSize,
            item.bigrams,
            item.bigramSize,
          );

          const baseScore = jaccard * 0.45 + containment * 0.25 + dice * 0.3;

          let passesBaseThreshold = false;
          let measureCheck: InvoiceCandidateMeasureCheck = 'UNKNOWN';
          let scoreBeforeSignals = 0;
          let baseNote = 'No se pudo comparar la medida';

          if (measureComp.status === 'OK') {
            const rawOkScore = Math.min(1, baseScore + 0.08);
            if (rawOkScore >= INVOICE_MATCH_MIN_SCORE_OK) {
              passesBaseThreshold = true;
              measureCheck = 'OK';
              scoreBeforeSignals = rawOkScore;
              baseNote = `Misma medida: ${measureComp.matchedLabels.join(', ')}`;
            }
          } else {
            let commonSignificant = 0;
            for (const tok of descSignificantTokens) {
              if (item.significantTokens.has(tok)) commonSignificant++;
            }
            const isShortDesc = descSignificantTokens.size <= 2;
            const passesTokenCount =
              isShortDesc ||
              commonSignificant >= INVOICE_MATCH_MIN_COMMON_TOKENS_UNKNOWN;

            if (
              passesTokenCount &&
              baseScore >= INVOICE_MATCH_MIN_BASE_SCORE_UNKNOWN
            ) {
              passesBaseThreshold = true;
              measureCheck = 'UNKNOWN';
              scoreBeforeSignals = Math.min(INVOICE_MATCH_MAX_SCORE_UNKNOWN, baseScore);
              baseNote = 'No se pudo comparar la medida';
            }
          }

          if (!passesBaseThreshold) continue;

          // 4e. Palabras distintivas bilaterales (386a)
          const lineTokensForItem =
            item.brandTokens.size > 0
              ? descDistinctiveTokens.filter((t) => !item.brandTokens.has(t))
              : descDistinctiveTokens;
          const wordDiff = findDistinctiveWordDiff(
            lineTokensForItem,
            item.distinctiveTokens,
          );

          // 4f. Clasificación de proveedor (386a + 452a)
          const supCls = classifyProductForSupplier({
            product: item.product,
            supplierId: effectiveSupplierId,
            supplierName: effectiveSupplierName,
            supplierPurchasedSet,
            learnedProductIdsForSupplier,
            supplierPackagingProductIds,
          });
          const hasSupplierHistory =
            Boolean(effectiveSupplierName) &&
            (supplierPurchasedSet.has(item.product.id) ||
              learnedProductIdsForSupplier.has(item.product.id) ||
              (effectiveSupplierId != null && item.product.supplierId === effectiveSupplierId));
          const supplierSignal: InvoiceCandidateSupplierSignal = hasSupplierHistory
            ? 'HISTORY'
            : null;

          let finalScore = scoreBeforeSignals;
          let finalNote = baseNote;
          let quickConfirmAllowed = measureCheck === 'OK';

          if (wordDiff) {
            finalScore = Math.max(
              0.05,
              Math.min(
                INVOICE_MATCH_WORD_DIFF_MAX_SCORE,
                scoreBeforeSignals - INVOICE_MATCH_WORD_DIFF_PENALTY,
              ),
            );
            finalNote = `Difiere: ${wordDiff.invoice.slice(0, 2).join(', ')} / ${wordDiff.candidate.slice(0, 2).join(', ')}`;
            quickConfirmAllowed = false;
          } else if (supplierSignal === 'HISTORY' && effectiveSupplierName) {
            const cap =
              measureCheck === 'OK' ? 1 : INVOICE_MATCH_MAX_SCORE_UNKNOWN;
            finalScore = Math.min(
              cap,
              scoreBeforeSignals + INVOICE_MATCH_SUPPLIER_HISTORY_BONUS,
            );
            finalNote = `Mismo proveedor: ya lo compraste a ${effectiveSupplierName} · ${baseNote}`;
          }

          let matchReason: string;
          if (supCls.relation === 'LEARNED_CODE') {
            matchReason = `Código previo de ${effectiveSupplierName || 'este proveedor'} · ${baseNote}`;
          } else if (supCls.relation === 'PRODUCT_SUPPLIER') {
            matchReason = `Asignado a ${supCls.displaySupplierName || 'este proveedor'} · ${baseNote}`;
          } else if (supCls.relation === 'PURCHASE_HISTORY') {
            matchReason = `Comprado antes a ${effectiveSupplierName || 'este proveedor'} · ${baseNote}`;
          } else if (supCls.relation === 'NO_SUPPLIER') {
            matchReason = `Sin proveedor asignado · ${baseNote}`;
          } else {
            matchReason = `De ${supCls.displaySupplierName || 'otro proveedor'} · ${baseNote}`;
          }

          const candidateObj: InvoiceLineCandidate = {
            productId: item.product.id,
            name: item.product.name,
            sku: item.product.sku,
            barcode: item.product.barcode,
            score: round2(finalScore),
            measureCheck,
            note: finalNote,
            quickConfirmAllowed,
            supplierSignal,
            differingWords: wordDiff,
            supplierId: supCls.displaySupplierId,
            supplierName: supCls.displaySupplierName,
            supplierRelation: supCls.relation,
            matchReason,
          };

          if (supplierScoped && effectiveSupplierId) {
            if (supCls.belongsToTargetSupplier) {
              scoredSameSupplier.push(candidateObj);
            } else if (supCls.relation === 'NO_SUPPLIER') {
              scoredNoSupplier.push({ ...candidateObj, quickConfirmAllowed: false });
            } else {
              scoredOtherSupplier.push({ ...candidateObj, quickConfirmAllowed: false });
            }
          } else {
            scoredAll.push(candidateObj);
          }
        }

        const sortCandidates = (arr: InvoiceLineCandidate[]) =>
          arr.sort(
            (a, b) =>
              Number(Boolean(a.differingWords)) - Number(Boolean(b.differingWords)) ||
              b.score - a.score ||
              a.name.localeCompare(b.name),
          );

        if (supplierScoped && effectiveSupplierId) {
          sortCandidates(scoredSameSupplier);
          sortCandidates(scoredNoSupplier);
          sortCandidates(scoredOtherSupplier);

          candidates = scoredSameSupplier.slice(0, 3);
          noSupplierCount = scoredNoSupplier.length;
          otherSupplierCount = scoredOtherSupplier.length;
          noSupplierCandidates = scoredNoSupplier.slice(0, 3);
          otherSupplierCandidates = scoredOtherSupplier.slice(0, 3);

          if (candidates.length > 0) {
            matchStatus = 'SUGGESTED';
          }
        } else {
          sortCandidates(scoredAll);
          candidates = scoredAll.slice(0, 3);
          if (candidates.length > 0) {
            matchStatus = 'SUGGESTED';
          }
        }
      }
    }

    const allowBatchFields = Boolean(
      businessTracksBatches && matchedProduct?.tracksBatches,
    );

    const learnedCodePackaging: PackagingMemoryEntry | null = matchedLearnedEntry
      ? {
          presentationId: matchedLearnedEntry.presentationId ?? null,
          packagingName: matchedLearnedEntry.packagingName ?? null,
          conversionFactor: matchedLearnedEntry.conversionFactor ?? null,
          packagingLevels: normalizeStoredPackagingLevels(
            matchedLearnedEntry.packagingLevels,
          ),
        }
      : matchedPres && (matchSource === 'BARCODE' || matchSource === 'SKU')
        ? {
            presentationId: matchedPres.id,
            packagingName: matchedPres.name,
            conversionFactor: matchedPres.factor,
            packagingLevels: null,
          }
        : null;

    const supplierProductPackaging = matchedProduct
      ? supplierPackagingByProduct.get(matchedProduct.id) ?? null
      : null;

    const sameSupplierLastBaseCost = matchedProduct
      ? sameSupplierLastBaseCostByProduct?.get(matchedProduct.id) ?? null
      : null;

    const { packagingProposal, packagingAlert } = resolvePackagingProposalAndAlert({
      quantity: line.quantity,
      unitCost: cost.unitCost,
      lineTotal: cost.lineTotal,
      unitText: line.unit,
      description: line.description,
      aiDetectedPackaging: line.detectedPackaging ?? null,
      product: matchedProduct,
      businessDefaultMarkupPct: businessDefaultMarkupPct ?? null,
      currencySymbol: currencySymbol ?? 'C$',
      learnedCodePackaging,
      supplierProductPackaging,
      sameSupplierLastBaseCost,
    });

    const realPres =
      matchedPres ??
      (matchedProduct && packagingProposal.autoApply && packagingProposal.presentationId
        ? matchedProduct.presentations.find(
            (p) => p.id === packagingProposal.presentationId && p.isActive,
          ) || null
        : null);

    const effectivePresId = realPres ? realPres.id : null;
    const effectivePresName = realPres ? realPres.name : null;
    const effectiveConversionFactor = realPres ? realPres.factor : 1;

    // 452a (HACER D): Alertas de revisión antes de registrar
    const manualSelection = selectedProductsByLineIndex?.get(index) ?? null;
    const productForAlerts =
      (manualSelection ? productById.get(manualSelection.productId) ?? null : null) ??
      matchedProduct ??
      (candidates.length > 0 ? productById.get(candidates[0].productId) ?? null : null);
    const factorForAlerts =
      manualSelection?.conversionFactor ??
      packagingProposal?.conversionFactor ??
      effectiveConversionFactor;
    const presNameForAlerts =
      effectivePresName ?? packagingProposal?.packagingName ?? null;

    const reviewAlerts = buildLineReviewAlerts({
      description: line.description,
      invoiceUnit: line.unit,
      conversionFactor: factorForAlerts,
      presentationName: presNameForAlerts,
      currentUnitCostForComparison: cost.unitCost,
      currentCostIncludesTax: costIncludesTax,
      effectiveTaxRate,
      taxExempt: cost.taxExempt,
      targetProduct: productForAlerts,
      targetSupplierId: effectiveSupplierId,
      targetSupplierName: effectiveSupplierName,
      supplierPurchasedSet,
      learnedProductIdsForSupplier,
      supplierPackagingProductIds,
      sameSupplierLastCostInfoByProduct,
      blockedAutoMatch,
      currencySymbol: currencySymbol ?? 'C$',
    });

    if (barcodeNeedsReview) {
      reviewAlerts.unshift({
        code: 'BARCODE_CHECK_DIGIT_INVALID',
        severity: 'WARNING',
        message: barcodeCheck.message || 'Código por revisar: el dígito de control no coincide.',
        details: {
          barcode: line.barcode,
          format: barcodeCheck.format,
        },
      });
    }

    // Decisión 8: sin proveedor primero, luego otro proveedor
    const otherSuppliersCandidates = [
      ...noSupplierCandidates,
      ...otherSupplierCandidates,
    ];
    const otherSuppliersCount = noSupplierCount + otherSupplierCount;

    return {
      lineNumber: index + 1,
      supplierCode: line.supplierCode,
      barcode: line.barcode,
      barcodeCheck,
      barcodeNeedsReview,
      unitsPerBoxSuggested,
      description: line.description,
      quantity: line.quantity,
      unit: line.unit,
      rawUnitCost: cost.rawUnitCost,
      grossUnitCost: cost.grossUnitCost,
      discountPct: cost.discountPct,
      lineDiscountAmount: cost.lineDiscountAmount,
      unitCostAlreadyNet: cost.unitCostAlreadyNet,
      generalDiscountShare: cost.generalDiscountShare,
      taxExempt: cost.taxExempt,
      unitCost: cost.unitCost,
      unitCostWithTax: cost.unitCostWithTax,
      lineTotal: cost.lineTotal,
      lotNumber: allowBatchFields ? line.lotNumber : null,
      expiryDate: allowBatchFields ? line.expiryDate : null,
      confidence: line.confidence,
      matchStatus,
      matchSource,
      productId: matchedProduct ? matchedProduct.id : null,
      productName: matchedProduct ? matchedProduct.name : null,
      presentationId: effectivePresId,
      presentationName: effectivePresName,
      conversionFactor: effectiveConversionFactor,
      candidates,
      noSupplierCount,
      otherSupplierCount,
      otherSuppliersCount,
      noSupplierCandidates,
      otherSupplierCandidates,
      otherSuppliersCandidates,
      reviewAlerts,
      sharedCandidateWith: [],
      detectedPackaging: line.detectedPackaging ?? null,
      packagingProposal,
      packagingAlert,
    };
  });

  // 5. Detección de candidatos compartidos entre líneas y MATCHED por códigos distintos (382d #3)
  const warnings: string[] = [];

  const suggestedByTopProduct = new Map<string, number[]>();
  const matchedByProduct = new Map<string, { lineNumbers: number[]; distinctCodes: Set<string> }>();

  for (const line of matchedLines) {
    if (line.matchStatus === 'SUGGESTED' && line.candidates.length > 0) {
      const topPid = line.candidates[0].productId;
      const arr = suggestedByTopProduct.get(topPid) || [];
      arr.push(line.lineNumber);
      suggestedByTopProduct.set(topPid, arr);
    } else if (line.matchStatus === 'MATCHED' && line.productId) {
      const entry = matchedByProduct.get(line.productId) || {
        lineNumbers: [],
        distinctCodes: new Set<string>(),
      };
      entry.lineNumbers.push(line.lineNumber);
      const normCode = normalizeSupplierCode(line.supplierCode || line.barcode);
      if (normCode) entry.distinctCodes.add(normCode);
      matchedByProduct.set(line.productId, entry);
    }
  }

  for (const lineNums of suggestedByTopProduct.values()) {
    if (lineNums.length >= 2) {
      for (const ln of lineNums) {
        const target = matchedLines[ln - 1];
        if (target) {
          target.sharedCandidateWith = lineNums.filter((other) => other !== ln);
        }
      }
      warnings.push(
        `Las líneas ${formatLineNumberListEs(lineNums)} sugieren el mismo producto. Revisá que no sean medidas o variantes distintas.`,
      );
    }
  }

  for (const info of matchedByProduct.values()) {
    if (info.lineNumbers.length >= 2 && info.distinctCodes.size >= 2) {
      warnings.push(
        `Las líneas ${formatLineNumberListEs(info.lineNumbers)} quedaron emparejadas al mismo producto por códigos distintos. Revisá que no sean medidas o variantes distintas.`,
      );
    }
  }

  return { lines: matchedLines, warnings };
}
