/**
 * 324a (#8) — Utilidades de formateo en español (singular/plural y equivalencias)
 * para formas de venta y unidades base en Preventa (lista de carga y reportes).
 */

const INVARIANT_ABBREVIATIONS = new Set([
  'kg',
  'g',
  'gr',
  'mg',
  'lb',
  'lbs',
  'oz',
  'lt',
  'lts',
  'l',
  'ml',
  'cc',
  'cm',
  'm',
  'mts',
  'mm',
  'gl',
  'gal',
]);

const CODE_TO_SPANISH_UNIT: Record<string, { singular: string; plural: string }> = {
  und: { singular: 'unidad', plural: 'unidades' },
  uni: { singular: 'unidad', plural: 'unidades' },
  unid: { singular: 'unidad', plural: 'unidades' },
  u: { singular: 'unidad', plural: 'unidades' },
  pza: { singular: 'pieza', plural: 'piezas' },
  pz: { singular: 'pieza', plural: 'piezas' },
  bot: { singular: 'botella', plural: 'botellas' },
  cja: { singular: 'caja', plural: 'cajas' },
  paq: { singular: 'paquete', plural: 'paquetes' },
  doc: { singular: 'docena', plural: 'docenas' },
};

const LOANWORD_S_PLURAL = new Set([
  'pack',
  'sixpack',
  'multipack',
  'display',
  'tray',
  'kit',
  'set',
  'blister',
  'blíster',
]);

export function pluralizeSpanishNoun(rawWord: string, qty: number): string {
  const trimmed = (rawWord || '').trim();
  if (!trimmed) return qty === 1 ? 'unidad' : 'unidades';

  const lower = trimmed.toLowerCase();
  const mapped = CODE_TO_SPANISH_UNIT[lower];
  if (mapped) {
    return qty === 1 ? mapped.singular : mapped.plural;
  }

  if (INVARIANT_ABBREVIATIONS.has(lower)) {
    return lower;
  }

  if (qty === 1) {
    // Si ya venía en plural simple (ej. "unidades", "botellas", "cajas"), intentar singular simple
    if (lower === 'unidades') return 'unidad';
    if (lower.endsWith('ces') && lower.length > 4) return `${lower.slice(0, -3)}z`;
    if (lower.endsWith('ones') && lower.length > 5) return `${lower.slice(0, -4)}ón`;
    if (lower.endsWith('es') && /(d|l|n|r|j)es$/.test(lower) && lower.length > 4) {
      return lower.slice(0, -2);
    }
    if (lower.endsWith('s') && lower.length > 2 && !lower.endsWith('is') && !lower.endsWith('us')) {
      return lower.slice(0, -1);
    }
    return lower;
  }

  // Plural (qty !== 1)
  if (LOANWORD_S_PLURAL.has(lower)) {
    return `${lower}s`;
  }
  if (lower.endsWith('s') || lower.endsWith('x')) {
    return lower;
  }
  if (lower.endsWith('z')) {
    return `${lower.slice(0, -1)}ces`;
  }
  if (lower.endsWith('ón')) {
    return `${lower.slice(0, -2)}ones`;
  }
  if (lower.endsWith('ín')) {
    return `${lower.slice(0, -2)}ines`;
  }
  if (/[aeiouáéó]$/.test(lower)) {
    return `${lower}s`;
  }
  if (/[íú]$/.test(lower)) {
    return `${lower}es`;
  }
  return `${lower}es`;
}

function formatQtyNumber(qty: number): string {
  const rounded = Math.round(qty * 1000) / 1000;
  return Number.isInteger(rounded) ? String(rounded) : String(rounded);
}

/**
 * Formatea una parte del desglose (ej. "3 cajas de 24", "13 botellas", "1 caja de 24").
 * - Pluraliza el sustantivo inicial de la forma de venta o unidad base.
 * - No repite "de N" si el nombre de la forma ya contiene el número N.
 * - Si la forma tiene factor > 1 y su nombre no contiene el número, agrega "de N" una sola vez.
 */
export function formatBreakdownPart(
  qty: number,
  unitName: string,
  unitsPerPresentation: number,
): string {
  const cleanName = (unitName || '').trim() || 'unidad';
  const tokens = cleanName.split(/\s+/);
  const head = pluralizeSpanishNoun(tokens[0], qty);
  const rest = tokens.slice(1).join(' ');
  const pluralizedName = rest ? `${head} ${rest}` : head;

  const qtyStr = formatQtyNumber(qty);
  const factor = Math.round(Number(unitsPerPresentation || 1) * 1000) / 1000;

  if (factor > 1) {
    const factorStr = formatQtyNumber(factor);
    const escaped = factorStr.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const alreadyHasFactor = new RegExp(`(^|\\D)${escaped}(\\D|$)`).test(pluralizedName);
    if (alreadyHasFactor) {
      return `${qtyStr} ${pluralizedName}`;
    }
    return `${qtyStr} ${pluralizedName} de ${factorStr}`;
  }

  return `${qtyStr} ${pluralizedName}`;
}

export function formatBreakdownLabel(
  parts: Array<{ qty: number; unitName: string; unitsPerPresentation: number }>,
): string {
  return parts
    .filter((p) => Number(p.qty) > 0)
    .map((p) => formatBreakdownPart(Number(p.qty), p.unitName, Number(p.unitsPerPresentation || 1)))
    .join(' + ');
}

/**
 * Convierte una cantidad en unidad base a su equivalente legible usando la forma de venta más usada
 * (por ejemplo, 77 botellas con Caja de 24 -> "3 cajas de 24 + 5 botellas").
 */
export function formatBaseQtyEquivalent(
  baseQty: number,
  baseUnit: string,
  topPresentation?: { unitName: string; unitsPerPresentation: number } | null,
): string {
  const cleanBaseQty = Math.round(Number(baseQty || 0) * 1000) / 1000;
  if (cleanBaseQty <= 0) {
    return formatBreakdownPart(0, baseUnit, 1);
  }
  if (
    topPresentation &&
    Number(topPresentation.unitsPerPresentation) > 1 &&
    cleanBaseQty >= Number(topPresentation.unitsPerPresentation)
  ) {
    const factor = Number(topPresentation.unitsPerPresentation);
    const wholePacks = Math.floor(cleanBaseQty / factor);
    const remainder = Math.round((cleanBaseQty - wholePacks * factor) * 1000) / 1000;
    const parts: Array<{ qty: number; unitName: string; unitsPerPresentation: number }> = [];
    if (wholePacks > 0) {
      parts.push({
        qty: wholePacks,
        unitName: topPresentation.unitName,
        unitsPerPresentation: factor,
      });
    }
    if (remainder > 0) {
      parts.push({
        qty: remainder,
        unitName: baseUnit,
        unitsPerPresentation: 1,
      });
    }
    return formatBreakdownLabel(parts);
  }
  return formatBreakdownPart(cleanBaseQty, baseUnit, 1);
}
