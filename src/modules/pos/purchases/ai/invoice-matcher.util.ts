import { RawAiInvoiceLine, RawAiInvoiceResult } from './invoice-reader.interface';

export const INVOICE_MATCH_MAX_PRODUCTS = 10_000;

export interface CatalogPresentationItem {
  id: string;
  productId: string;
  name: string;
  factor: number;
  barcode: string | null;
  sku: string | null;
  isActive: boolean;
}

export interface CatalogProductItem {
  id: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  unit: string;
  tracksBatches: boolean;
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
}

export type InvoiceLineMatchStatus = 'MATCHED' | 'SUGGESTED' | 'UNMATCHED';
export type InvoiceLineMatchSource = 'LEARNED_CODE' | 'BARCODE' | 'SKU' | null;

export interface InvoiceLineCandidate {
  productId: string;
  name: string;
  sku: string | null;
  barcode: string | null;
  score: number;
}

export interface MatchedInvoiceLine {
  lineNumber: number;
  supplierCode: string | null;
  barcode: string | null;
  description: string;
  quantity: number;
  unit: string | null;
  rawUnitCost: number | null;
  discountPct: number | null;
  unitCost: number | null;
  unitCostWithTax: number | null;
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
 * y normaliza texto para comparación en memoria.
 */
export function normalizeTextForMatch(raw: string): string {
  const withoutTariff = raw.replace(/\s*---\s*\d{4}(?:\.\d{2})+\s*$/g, ' ');
  return stripDiacritics(withoutTariff)
    .toLowerCase()
    .replace(/[^a-z0-9/]+/g, ' ')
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
    .filter((t) => t.length >= 2 || /^\d+$/.test(t));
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
  blister: ['blister', 'blisters', 'bli'],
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
  sumMatchesTotal: boolean;
  difference: number | null;
  extraWarnings: string[];
  lineCosts: Array<{
    rawUnitCost: number | null;
    discountPct: number | null;
    unitCost: number | null;
    unitCostWithTax: number | null;
    lineTotal: number | null;
  }>;
}

/**
 * Aplica la regla exacta de costo del 382a (#3, #4, #7):
 * - unitCost SIEMPRE es costo neto de descuento y SIN IVA, redondeado a 4 decimales.
 * - unitCostWithTax es nullable (cuando hay tasa de IVA).
 * - sumMatchesTotal compara suma de líneas contra total impreso con tolerancia max(0.05, total × 0.0005).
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

  let effectiveLinesIncludeTax = Boolean(raw.linesIncludeTax);
  const totalTol = calcInvoiceTolerance(raw.total);

  // Autoprotección ante booleano invertido si tax y total están presentes
  if (raw.total != null && raw.tax != null && raw.tax > 0) {
    const diffDirect = Math.abs(linesSum - raw.total);
    const diffPlusTax = Math.abs(round2(linesSum + raw.tax) - raw.total);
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
    const lineTotal =
      line.lineTotal != null && Number.isFinite(line.lineTotal)
        ? round2(line.lineTotal)
        : null;

    const lineTol = calcInvoiceTolerance(
      lineTotal ?? (rawUnitCost != null ? qty * rawUnitCost : 0),
    );

    let unitCost: number | null = null;

    if (discountPct != null && rawUnitCost != null) {
      // Rama 1: descuento explícito en la línea
      unitCost = round4(rawUnitCost * (1 - discountPct / 100));
      usedDiscountDerivation = true;
    } else if (
      lineTotal != null &&
      (rawUnitCost == null || Math.abs(qty * rawUnitCost - lineTotal) > lineTol)
    ) {
      // Rama 2: qty × rawUnitCost no cuadra con lineTotal -> derivar desde lineTotal
      let derived = lineTotal / qty;
      if (effectiveLinesIncludeTax && effectiveTaxRate != null && effectiveTaxRate > 0) {
        derived = derived / (1 + effectiveTaxRate);
      }
      unitCost = round4(derived);
      usedLineTotalDerivation = true;
    } else if (rawUnitCost != null) {
      // Rama 3: qty × rawUnitCost cuadra con lineTotal (o no hay lineTotal)
      unitCost = round4(rawUnitCost);
    }

    const unitCostWithTax =
      unitCost != null && effectiveTaxRate != null && effectiveTaxRate > 0
        ? round4(unitCost * (1 + effectiveTaxRate))
        : null;

    return {
      rawUnitCost,
      discountPct,
      unitCost,
      unitCostWithTax,
      lineTotal,
    };
  });

  if (usedDiscountDerivation) {
    extraWarnings.push(
      'Se calculó el costo unitario neto sin IVA aplicando el descuento indicado en la factura.',
    );
  }
  if (usedLineTotalDerivation) {
    extraWarnings.push(
      'Se derivó el costo unitario neto sin IVA a partir del total de línea en una o más filas.',
    );
  }

  let sumMatchesTotal = false;
  let difference: number | null = null;

  if (raw.total != null && Number.isFinite(raw.total)) {
    const expectedTotal = effectiveLinesIncludeTax
      ? linesSum
      : raw.tax != null && Number.isFinite(raw.tax)
        ? round2(linesSum + raw.tax)
        : linesSum;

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
    sumMatchesTotal,
    difference,
    extraWarnings,
    lineCosts,
  };
}

interface IndexedProduct {
  product: CatalogProductItem;
  normName: string;
  tokens: Set<string>;
  numTokens: Set<string>;
  bigrams: Map<string, number>;
  bigramSize: number;
}

/**
 * Empareja cada línea de la factura contra el catálogo ACTIVO del negocio en orden estricto:
 * 1. Código aprendido del proveedor (ignorando si apunta a producto inactivo)
 * 2. Código de barras (presentación o producto)
 * 3. Código interno / SKU (presentación o producto)
 * 4. Nombre parecido en memoria (top 3 con puntaje, nunca autoasigna)
 */
export function matchInvoiceLinesWithCatalog(params: {
  rawLines: RawAiInvoiceLine[];
  lineCosts: CostAndCheckResolution['lineCosts'];
  activeProducts: CatalogProductItem[];
  learnedCodes: LearnedCodeEntry[];
  businessTracksBatches: boolean;
}): MatchedInvoiceLine[] {
  const { rawLines, lineCosts, activeProducts, learnedCodes, businessTracksBatches } = params;

  const productById = new Map<string, CatalogProductItem>();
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
    const numTokens = new Set(tokList.filter((t) => /\d/.test(t)));
    const bigrams = buildBigrams(normName);
    const bigramSize = Array.from(bigrams.values()).reduce((a, b) => a + b, 0);

    indexedProducts.push({
      product: prod,
      normName,
      tokens,
      numTokens,
      bigrams,
      bigramSize,
    });
  }

  // Solo incluir códigos aprendidos que apunten a un producto ACTIVO (382a #9)
  const learnedMap = new Map<string, LearnedCodeEntry>();
  for (const entry of learnedCodes) {
    const normCode = normalizeSupplierCode(entry.supplierCode);
    if (!normCode) continue;
    if (!productById.has(entry.productId)) continue; // Producto inactivo -> ignorar y seguir
    learnedMap.set(normCode, entry);
  }

  return rawLines.map((line, index): MatchedInvoiceLine => {
    const cost = lineCosts[index];
    const normSupplierCode = normalizeSupplierCode(line.supplierCode);
    const normBarcode = line.barcode?.trim().toUpperCase() || null;

    let matchStatus: InvoiceLineMatchStatus = 'UNMATCHED';
    let matchSource: InvoiceLineMatchSource = null;
    let matchedProduct: CatalogProductItem | null = null;
    let matchedPres: CatalogPresentationItem | null = null;
    let candidates: InvoiceLineCandidate[] = [];

    // 1. Código aprendido del proveedor
    if (normSupplierCode) {
      const learned = learnedMap.get(normSupplierCode);
      if (learned) {
        const prod = productById.get(learned.productId) || null;
        if (prod) {
          matchedProduct = prod;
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

    // 2. Código de barras (presentación o producto)
    if (!matchedProduct) {
      const barcodeCandidates = [normBarcode, normSupplierCode].filter(
        (v): v is string => Boolean(v),
      );
      for (const bc of barcodeCandidates) {
        const hitPres = barcodeToPres.get(bc);
        if (hitPres) {
          matchedProduct = hitPres.product;
          matchedPres = hitPres.pres;
          matchStatus = 'MATCHED';
          matchSource = 'BARCODE';
          break;
        }
        const hitProd = barcodeToProd.get(bc);
        if (hitProd) {
          matchedProduct = hitProd;
          matchedPres = matchPresentationByUnit(hitProd.presentations, line.unit);
          matchStatus = 'MATCHED';
          matchSource = 'BARCODE';
          break;
        }
      }
    }

    // 3. Código interno o SKU (presentación o producto)
    if (!matchedProduct) {
      const skuCandidates = [normSupplierCode, normBarcode].filter(
        (v): v is string => Boolean(v),
      );
      for (const sk of skuCandidates) {
        const hitPres = skuToPres.get(sk);
        if (hitPres) {
          matchedProduct = hitPres.product;
          matchedPres = hitPres.pres;
          matchStatus = 'MATCHED';
          matchSource = 'SKU';
          break;
        }
        const hitProd = skuToProd.get(sk);
        if (hitProd) {
          matchedProduct = hitProd;
          matchedPres = matchPresentationByUnit(hitProd.presentations, line.unit);
          matchStatus = 'MATCHED';
          matchSource = 'SKU';
          break;
        }
      }
    }

    // 4. Nombre parecido (solo sugerencias, top 3 con puntaje, nunca autoasigna)
    if (!matchedProduct && indexedProducts.length > 0) {
      const normDesc = normalizeTextForMatch(line.description || '');
      if (normDesc.length >= 2) {
        const descTokensList = tokenize(normDesc);
        const descTokens = new Set(descTokensList);
        const descNumTokens = new Set(descTokensList.filter((t) => /\d/.test(t)));
        const descBigrams = buildBigrams(normDesc);
        const descBgSize = Array.from(descBigrams.values()).reduce((a, b) => a + b, 0);

        const scored: InvoiceLineCandidate[] = [];

        for (const item of indexedProducts) {
          if (!item.normName) continue;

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

          let score = jaccard * 0.45 + containment * 0.25 + dice * 0.3;

          // Pequeño bono o penalización por coincidencia de medidas numéricas (ej. 1/2, 100, 280ml)
          if (descNumTokens.size > 0 && item.numTokens.size > 0) {
            let numMatch = 0;
            for (const nt of descNumTokens) {
              if (item.numTokens.has(nt)) numMatch++;
            }
            if (numMatch > 0) {
              score = Math.min(1, score + 0.08);
            } else {
              score = Math.max(0, score - 0.08);
            }
          }

          if (score >= 0.42) {
            scored.push({
              productId: item.product.id,
              name: item.product.name,
              sku: item.product.sku,
              barcode: item.product.barcode,
              score: round2(score),
            });
          }
        }

        scored.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
        candidates = scored.slice(0, 3);
        if (candidates.length > 0) {
          matchStatus = 'SUGGESTED';
        }
      }
    }

    const allowBatchFields = Boolean(
      businessTracksBatches && matchedProduct?.tracksBatches,
    );

    return {
      lineNumber: index + 1,
      supplierCode: line.supplierCode,
      barcode: line.barcode,
      description: line.description,
      quantity: line.quantity,
      unit: line.unit,
      rawUnitCost: cost.rawUnitCost,
      discountPct: cost.discountPct,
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
      presentationId: matchedPres ? matchedPres.id : null,
      presentationName: matchedPres ? matchedPres.name : null,
      conversionFactor: matchedPres ? matchedPres.factor : 1,
      candidates,
    };
  });
}
