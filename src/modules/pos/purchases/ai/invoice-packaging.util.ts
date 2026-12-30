/**
 * 390c — Parser puro de presentaciones multinivel (caja → blíster/paquete → unidad),
 * motor de propuesta por prioridad (código proveedor → memoria proveedor+producto →
 * presentación del producto → texto + costo → unidad base) y semáforo packagingAlert.
 */

import { RawDetectedPackaging } from './invoice-reader.interface';
import { roundUpSuggestedPrice } from '../../../../common/utils/suggested-price.util';

export type PackagingProposalSource =
  | 'SUPPLIER_CODE'
  | 'SUPPLIER_HISTORY'
  | 'PRODUCT_PRESENTATION'
  | 'TEXT_AND_COST'
  | 'TEXT_ONLY'
  | 'COST_RATIO'
  | 'BASE_UNIT';

export type PackagingAlertSeverity = 'NONE' | 'YELLOW' | 'RED';

export type PackagingAlertCode =
  | 'PACKAGING_TEXT_MISMATCH'
  | 'PACKAGING_UNKNOWN_UNIT'
  | 'COST_JUMP_MODERATE'
  | 'COST_JUMP_EXTREME'
  | 'QTY_PACK_CONFUSION';

export interface StoredPackagingLevel {
  name: string;
  containsNext: number;
  factorToBase?: number;
  presentationId?: string | null;
}

export interface PackagingProposalLevel {
  name: string;
  containsNext: number;
  factorToBase: number;
  presentationId: string | null;
  sellEnabled: boolean;
  currentPrice: number | null;
  suggestedPrice: number | null;
}

export interface SuggestedPackagingData {
  packagingName: string;
  conversionFactor: number;
  levels: PackagingProposalLevel[];
  estimatedBaseUnitCost: number | null;
}

export interface PackagingProposal {
  source: PackagingProposalSource;
  confidence: 'high' | 'medium' | 'low';
  /**
   * 401a: true cuando la presentación está confirmada (SUPPLIER_CODE, SUPPLIER_HISTORY,
   * PRODUCT_PRESENTATION o BASE_UNIT). false cuando proviene de texto/IA/ratio de costo
   * (TEXT_AND_COST, TEXT_ONLY, COST_RATIO): en ese caso el factor efectivo es 1 hasta
   * que el usuario acepte la sugerencia.
   */
  autoApply: boolean;
  presentationId: string | null;
  packagingName: string | null;
  conversionFactor: number;
  levels: PackagingProposalLevel[];
  baseUnitLabel: string | null;
  estimatedBaseUnitCost: number | null;
  lastBaseUnitCost: number | null;
  lastBaseCostSource: 'SAME_SUPPLIER' | 'CATALOG' | null;
  ratioVsLastCost: number | null;
  /**
   * 401a: Sugerencia de empaque sin aplicar cuando autoApply === false (null en otro caso).
   * Los clientes ya instalados aplican conversionFactor=1 y levels=[]; los actualizados
   * pueden ofrecer esta sugerencia para aplicarla explícitamente.
   */
  suggestedPackaging: SuggestedPackagingData | null;
}

export interface PackagingAlert {
  severity: PackagingAlertSeverity;
  code: PackagingAlertCode | null;
  message: string | null;
  suggestedQuantity: number | null;
}

export interface ParsedPackagingResult {
  outerName: string | null;
  levels: Array<{ name: string; containsNext: number; factorToBase: number }>;
  totalFactor: number | null;
  hasOuterUnitCue: boolean;
  sourceKind: 'MULTILEVEL' | 'SINGLE_FACTOR' | 'FIXED_UNIT' | 'OUTER_ONLY' | 'NONE';
}

export interface PackagingCatalogPresentation {
  id: string;
  name: string;
  factor: number;
  price?: number | null;
  cost?: number | null;
  isDefaultPurchase?: boolean;
  isActive: boolean;
  sellEnabled?: boolean;
  childPresentationId?: string | null;
  unitsPerParent?: number | null;
}

export interface PackagingCatalogProduct {
  id: string;
  name: string;
  unit: string;
  baseUnitName?: string | null;
  cost?: number | null;
  price?: number | null;
  markupPct?: number | null;
  presentations: PackagingCatalogPresentation[];
}

export interface PackagingMemoryEntry {
  presentationId: string | null;
  packagingName: string | null;
  conversionFactor: number | null;
  packagingLevels: StoredPackagingLevel[] | null;
  lastBaseUnitCost?: number | null;
}

export interface ResolvePackagingInput {
  quantity: number;
  unitCost: number | null;
  lineTotal?: number | null;
  unitText?: string | null;
  description?: string | null;
  aiDetectedPackaging?: RawDetectedPackaging | null;
  product?: PackagingCatalogProduct | null;
  businessDefaultMarkupPct?: number | null;
  currencySymbol?: string;
  learnedCodePackaging?: PackagingMemoryEntry | null;
  supplierProductPackaging?: PackagingMemoryEntry | null;
  sameSupplierLastBaseCost?: number | null;
}

export function stripPackagingDiacritics(raw: string): string {
  return String(raw || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function normalizePackagingName(raw: string | null | undefined): string {
  return stripPackagingDiacritics(raw || '')
    .toLowerCase()
    .replace(/\./g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

export const PACKAGING_GENERIC_BASE_UNITS = new Set([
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
  'jgo',
  'juego',
  'juegos',
  'set',
  'sets',
  'kit',
  'kits',
]);

export function isGenericBaseUnitText(unitText: string | null | undefined): boolean {
  if (!unitText) return true;
  const rawLower = stripPackagingDiacritics(unitText).toLowerCase().trim();
  if (!rawLower) return true;
  if (PACKAGING_GENERIC_BASE_UNITS.has(rawLower)) return true;
  const noDot = rawLower.replace(/\./g, '').trim();
  return !noDot || PACKAGING_GENERIC_BASE_UNITS.has(noDot);
}

const CONTAINER_DISPLAY_MAP: Record<string, string> = {
  caja: 'Caja',
  cajas: 'Caja',
  caj: 'Caja',
  cj: 'Caja',
  cja: 'Caja',
  box: 'Caja',
  display: 'Display',
  disp: 'Display',
  blister: 'Blíster',
  blisters: 'Blíster',
  blis: 'Blíster',
  bli: 'Blíster',
  blt: 'Blíster',
  tira: 'Tira',
  tiras: 'Tira',
  sobre: 'Sobre',
  sobres: 'Sobre',
  sbr: 'Sobre',
  paquete: 'Paquete',
  paquetes: 'Paquete',
  paq: 'Paquete',
  pqt: 'Paquete',
  pkt: 'Paquete',
  pack: 'Paquete',
  bolsa: 'Bolsa',
  bolsas: 'Bolsa',
  bol: 'Bolsa',
  bls: 'Bolsa',
  fardo: 'Fardo',
  fardos: 'Fardo',
  fdo: 'Fardo',
  saco: 'Saco',
  sacos: 'Saco',
  sac: 'Saco',
  cajilla: 'Cajilla',
  cajillas: 'Cajilla',
  rollo: 'Rollo',
  rollos: 'Rollo',
  rll: 'Rollo',
  cubeta: 'Cubeta',
  cubetas: 'Cubeta',
  cub: 'Cubeta',
  galon: 'Galón',
  galones: 'Galón',
  gal: 'Galón',
  gl: 'Galón',
  gln: 'Galón',
  docena: 'Docena',
  docenas: 'Docena',
  doc: 'Docena',
  dz: 'Docena',
  doz: 'Docena',
  ciento: 'Ciento',
  cientos: 'Ciento',
  cien: 'Ciento',
  cto: 'Ciento',
  millar: 'Millar',
  millares: 'Millar',
  mil: 'Millar',
  quintal: 'Quintal',
  quintales: 'Quintal',
  qq: 'Quintal',
  arroba: 'Arroba',
  arrobas: 'Arroba',
  frasco: 'Frasco',
  frascos: 'Frasco',
  fco: 'Frasco',
  fra: 'Frasco',
};

const FIXED_UNIT_FACTORS: Record<string, { name: string; factor: number }> = {
  docena: { name: 'Docena', factor: 12 },
  docenas: { name: 'Docena', factor: 12 },
  doc: { name: 'Docena', factor: 12 },
  dz: { name: 'Docena', factor: 12 },
  doz: { name: 'Docena', factor: 12 },
  ciento: { name: 'Ciento', factor: 100 },
  cientos: { name: 'Ciento', factor: 100 },
  cien: { name: 'Ciento', factor: 100 },
  cto: { name: 'Ciento', factor: 100 },
  millar: { name: 'Millar', factor: 1000 },
  millares: { name: 'Millar', factor: 1000 },
  mil: { name: 'Millar', factor: 1000 },
  quintal: { name: 'Quintal', factor: 100 },
  quintales: { name: 'Quintal', factor: 100 },
  qq: { name: 'Quintal', factor: 100 },
  arroba: { name: 'Arroba', factor: 25 },
  arrobas: { name: 'Arroba', factor: 25 },
};

const HARDWARE_DIMENSION_CONTEXT_RE =
  /\b(pvc|cpvc|tubo|codo|adaptador|tee|lamina|tabla|regla|perfil|malla|lija|ceramica|azulejo|porcelanato|bisagra|cerradura|ventana|puerta|caja\s+octogonal|caja\s+rectangular|caja\s+electrica|caja\s+de\s+registro)\b/;

const PHARMA_CONTEXT_RE =
  /\b(mg|mcg|tab|tabs|tableta|tabletas|cap|caps|capsula|capsulas|comp|comprimido|comprimidos|gragea|grageas|pastilla|pastillas|blis|blister|blisters|blt|sobre|sobres|ampolla|ampollas|jarabe|susp|suspension|gotas|crema|unguento|pomada|solucion|iny|vial)\b/;

// 401a — Indicadores de juego/set/kit donde "N PCS / PZS / PIEZAS" describe el contenido del juego (no una caja)
const SET_KIT_CUE_RE = /\b(juegos?|jgo|sets?|kits?)\b/i;

const EXPLICIT_OUTER_CONTAINER_RE =
  /\b(cajas?|cja|cj|caj|box|display|disp|fardos?|fdo|sacos?|sac|cajillas?|paquetes?|paq|pqt|bolsas?|bol|blisters?|blis|blt)\b/i;

const VALID_PACKAGING_ALNUM_TOKEN_RE = new RegExp(
  '^(?:' +
    '[x×]\\d{1,5}(?:tabs?|tabletas?|caps?|capsulas?|comp|pastillas?|grageas?|ampollas?|sobres?|unds?|unids?|unidades?|pcs|pzas?|piezas?)?' +
    '|\\d{1,3}[x×]\\d{1,4}(?:tabs?|tabletas?|caps?|capsulas?|comp|pastillas?|grageas?|ampollas?|sobres?|unds?|unids?|unidades?|pcs|pzas?|piezas?)?' +
    '|\\d{1,5}(?:tabs?|tabletas?|caps?|capsulas?|comp(?:rimidos?)?|pastillas?|grageas?|ampollas?|sobres?|pcs|pzas?|piezas?|unds?|unids?|unidades?|blisters?|blis|bli|blt|paquetes?|paq|pqt|pkt|bolsas?|bol|bls|tiras?|cajitas?|cajas?|cja|cj|caj|fardos?|fdo|sacos?|sac|lbs?|libras?)' +
    ')$',
  'i',
);

const PACKAGING_CUE_FOR_AI_RE =
  /\b(cajas?|cja|cj|caj|box|display|disp|fardos?|fdo|sacos?|sac|cajillas?|paquetes?|paq|pqt|pkt|bolsas?|bol|blisters?|blis|bli|blt|tiras?|sobres?|tabs?|tabletas?|caps?|capsulas?|comp(?:rimidos?)?|pastillas?|grageas?|ampollas?|botellas?|latas?|rollos?|docenas?|doc|cientos?|cto|millares?|quintales?|qq|arrobas?|pcs|pzas?|piezas?|unds?|unids?|unidades?|empaque|pack)\b|(?:^|[^a-z0-9])[x×]\s*\d|\d\s*[x×]\s*\d/i;

/**
 * 401a — Elimina medidas físicas, roscas, rangos, fracciones, unidades de peso/volumen/eléctricas,
 * códigos de modelo y el conteo de piezas de "JUEGO / SET / KIT ... N PCS" antes de extraer
 * empaques desde texto o validar lo devuelto por la IA.
 */
export function sanitizeDescriptionForPackaging(
  descClean: string,
  unitClean: string,
): {
  sanitized: string;
  hasSetKitCue: boolean;
  hasExplicitOuter: boolean;
} {
  const hasSetKitCue =
    SET_KIT_CUE_RE.test(descClean) || /^(?:juegos?|jgo|sets?|kits?)$/.test(unitClean);
  const hasExplicitOuter =
    EXPLICIT_OUTER_CONTAINER_RE.test(descClean) ||
    (Boolean(unitClean) &&
      !isGenericBaseUnitText(unitClean) &&
      Boolean(CONTAINER_DISPLAY_MAP[unitClean]));

  let s = descClean;

  // 1. Especificaciones y códigos etiquetados (SCH 40, MOD 250, REF 120, CAL 14, GRADO 8, #12)
  s = s.replace(
    /\b(?:sch|schedule|mod(?:elo)?|ref|cod(?:igo)?|art|serie|grado|cal(?:ibre)?|no\.?|n°)\s*[-]?\s*[a-z0-9-]+/gi,
    ' ',
  );
  s = s.replace(/#\s*\d+(?:[./-]\d+)?/g, ' ');

  // 2. Roscas métricas y rangos de roscas (M3, M10, M3-M10, M8X1.25)
  s = s.replace(
    /(?<![a-z0-9])m\d+(?:\.\d+)?(?:\s*(?:[-–x×])\s*m?\d+(?:\.\d+)?)?(?![a-z0-9])/gi,
    ' ',
  );

  // 3. Dimensiones A X B (o A X B X C) acompañadas de unidad de medida (20 X 30 CM, 2" X 4", 1/2 X 3/4 PLG)
  s = s.replace(
    /(?<![a-z0-9/])\d+(?:[.,/]\d+)?\s*(?:"|plg|pulg(?:adas?)?|in|mm|cm|m|ft|pies?)?\s*[x×]\s*\d+(?:[.,/]\d+)?(?:\s*[x×]\s*\d+(?:[.,/]\d+)?)?\s*(?:"|plg|pulg(?:adas?)?|in|inch|mm|cm|mts?|metros?|m|ft|pies?)(?![a-z0-9])/gi,
    ' ',
  );
  s = s.replace(/(?<![a-z0-9/])\d+(?:[.,/]\d+)?\s*"\s*[x×]\s*\d+(?:[.,/]\d+)?\s*"?/gi, ' ');

  // 4. Rangos numéricos (3-16MM, 3-16 MM, 110-220V, 1/2-3/4, 10-20)
  s = s.replace(
    /(?<![a-z0-9/])\d+(?:[.,/]\d+)?\s*[-–]\s*\d+(?:[.,/]\d+)?\s*(?:mm2|mm|cm|mts?|metros?|m|plg|pulg(?:adas?)?|in|inch|mg|mcg|ug|ml|lts?|litros?|l|grs?|gramos?|g|kgs?|kilos?|kg|lbs?|libras?|onzas?|oz|voltios?|volts?|v|watts?|w|amperios?|amps?|a|hp|kw|kva|hz|mah|ah|psi|bar|rpm|awg|cal|ga|")?(?![a-z0-9/])/gi,
    ' ',
  );

  // 5. Fracciones mixtas y simples (2 1/2", 1/2, 3/4 PLG, 3/8")
  s = s.replace(
    /(?<![a-z0-9])\d+\s+\d+\s*\/\s*\d+(?:\s*(?:"|plg|pulg(?:adas?)?|in|inch|mm|cm))?(?![a-z0-9])/gi,
    ' ',
  );
  s = s.replace(
    /(?<![a-z0-9])\d+\s*\/\s*\d+(?:\s*(?:"|plg|pulg(?:adas?)?|in|inch|mm|cm))?(?![a-z0-9])/gi,
    ' ',
  );

  // 6. Medidas con comillas de pulgada (2", 16")
  s = s.replace(/(?<![a-z0-9])\d+(?:[.,]\d+)?\s*"/g, ' ');

  // 7. Números con unidades de medida multi-carácter (35 MM, 26 MM, 50MG, 120ML, 5 KG, 16 OZ, 1.5 HP, X16MM)
  s = s.replace(
    /(?<![0-9.,])\d+(?:[.,]\d+)?\s*(?:mm2|mm|cm|mts?|metros?|plg|pulgadas?|pulg|inch|mg|mcg|ug|ml|lts?|litros?|grs?|gramos?|kgs?|kilos?|kg|onzas?|oz|voltios?|volts?|watts?|amperios?|amps?|hp|kw|kva|hz|mah|ah|psi|bar|rpm|awg|cal|ga|ft|pies?)(?![a-z0-9])/gi,
    ' ',
  );

  // 8. Números con unidades de medida de 1-2 letras (6M, 10 M, 30G, 12W, 110V, 20A, 2L, 4 IN)
  s = s.replace(
    /(?<![a-z0-9])\d+(?:[.,]\d+)?\s*(?:m|g|l|v|w|a|in)(?![a-z0-9])/gi,
    ' ',
  );

  // 8b. 477a: Separar medidas pegadas al conteo de piezas/unidades (ej. "112GR30PZ", "500ML24PZ", "12OZ36PZS")
  s = s.replace(
    /(?<![a-z0-9])\d+(?:[.,]\d+)?\s*(?:mg|mcg|grs?|gr|g|kgs?|kg|lbs?|lb|oz|onzas?|ml|cc|lts?|lt|litros?|l|gal|mm|cm)(?=\d+\s*(?:pzs?|pzas?|piezas?|pcs|unds?|unids?|unidades?)(?![a-z0-9]))/gi,
    ' ',
  );

  // 9. Códigos de modelo alfanuméricos (KY715R, E27, T8, IP65, CR2032, WD40, 10W30, 6203-2RS)
  //    conservando tokens legítimos de empaque (x100, 4x10, 100tab, 30caps, 100und, 6pcs)
  s = s
    .split(/\s+/)
    .map((tok) => {
      if (!tok) return '';
      const stripped = tok.replace(/^[([{]+|[)\]},.;:]+$/g, '');
      if (!stripped) return '';
      const hasLetter = /[a-z]/i.test(stripped);
      const hasDigit = /\d/.test(stripped);
      if (hasLetter && hasDigit) {
        if (VALID_PACKAGING_ALNUM_TOKEN_RE.test(stripped)) {
          return tok;
        }
        return ' ';
      }
      return tok;
    })
    .join(' ');

  // 10. "JUEGO / SET / KIT ... N PCS (PZS, PIEZAS, UNDS)": describe lo que trae el juego, no un empaque
  if (hasSetKitCue && !hasExplicitOuter) {
    s = s.replace(
      /(?:^|[^a-z0-9/])(?:(?:de|con|x|×)\s+)?\d{1,5}\s*(?:pcs|pc|pzas?|piezas?|unds?|unids?|unidades?)(?![a-z0-9/])/gi,
      ' ',
    );
    s = s.replace(/(?:^|[^a-z0-9/])[x×]\s*\d{1,5}(?![a-z0-9/])/gi, ' ');
  }

  s = s.replace(/\s+/g, ' ').trim();
  return { sanitized: s, hasSetKitCue, hasExplicitOuter };
}

function extractNumbersFromText(text: string): number[] {
  const out: number[] = [];
  const re = /\d+(?:\.\d+)?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const n = Number(m[0]);
    if (Number.isFinite(n) && n > 0) out.push(round3(n));
  }
  return out;
}

function hasCloseNumber(list: number[], target: number): boolean {
  return list.some((n) => Math.abs(n - target) < 0.001);
}

export function canonicalContainerDisplayName(raw: string | null | undefined, fallback = 'Caja'): string {
  const norm = normalizePackagingName(raw);
  if (!norm) return fallback;
  if (CONTAINER_DISPLAY_MAP[norm]) return CONTAINER_DISPLAY_MAP[norm];
  const firstWord = norm.split(' ')[0];
  if (CONTAINER_DISPLAY_MAP[firstWord]) return CONTAINER_DISPLAY_MAP[firstWord];
  const trimmed = String(raw || '').trim();
  if (!trimmed) return fallback;
  return trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
}

export function normalizeStoredPackagingLevels(
  raw: any,
): StoredPackagingLevel[] | null {
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const cleaned: StoredPackagingLevel[] = [];
  for (const item of raw.slice(0, 2)) {
    const name = typeof item?.name === 'string' ? item.name.trim() : '';
    const containsNext = Number(item?.containsNext);
    if (!name || !Number.isFinite(containsNext) || containsNext <= 0) {
      return null;
    }
    cleaned.push({
      name: name.slice(0, 100),
      containsNext: round3(containsNext),
      ...(item?.factorToBase != null && Number(item.factorToBase) > 0
        ? { factorToBase: round3(Number(item.factorToBase)) }
        : {}),
      ...(typeof item?.presentationId === 'string' && item.presentationId.trim()
        ? { presentationId: item.presentationId.trim() }
        : {}),
    });
  }
  if (cleaned.length === 0) return null;

  // Calcular factorToBase de abajo hacia arriba (último nivel hacia primero)
  let acc = 1;
  for (let i = cleaned.length - 1; i >= 0; i--) {
    acc = round3(acc * cleaned[i].containsNext);
    cleaned[i].factorToBase = acc;
  }
  return cleaned;
}

export function computeFactorFromLevels(
  levels: Array<{ containsNext: number }>,
): number {
  let factor = 1;
  for (const lvl of levels) {
    const c = Number(lvl.containsNext);
    if (!Number.isFinite(c) || c <= 0) return 1;
    factor = round3(factor * c);
  }
  return factor;
}

/**
 * 390c (#4) — Parser puro de presentaciones en 2 y 3 niveles a partir de descripción y unidad.
 * Ejemplos soportados:
 * - "LOSARTAN 50MG TAB X100" -> Caja × 100 (factor 100)
 * - "AMOXICILINA 500MG CAPS 4X10" -> Caja = 4 Blísteres × 10 (factor 40)
 * - "CJA 4X10 TAB" -> Caja = 4 Blísteres × 10 (factor 40)
 * - "4 BLIS X 10" -> Caja = 4 Blísteres × 10 (factor 40)
 * - "20 SOBRES X 4" -> Caja = 20 Sobres × 4 (factor 80)
 * - "10 PAQ X 100" -> Caja = 10 Paquetes × 100 (factor 1000)
 * - "CLAVO 2 PULG CAJA 50 LB" -> Caja × 50 (factor 50)
 * - unit="DOC" / "CTO" / "MIL" -> Docena × 12 / Ciento × 100 / Millar × 1000
 */
export function parsePackagingFromText(
  description?: string | null,
  unitText?: string | null,
  baseUnitLabel?: string | null,
): ParsedPackagingResult {
  const descClean = stripPackagingDiacritics(description || '')
    .toLowerCase()
    .replace(/[“”″]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
  const unitClean = normalizePackagingName(unitText);

  const unitFixed = unitClean ? FIXED_UNIT_FACTORS[unitClean] : undefined;
  const unitContainer =
    unitClean && !isGenericBaseUnitText(unitClean) && CONTAINER_DISPLAY_MAP[unitClean]
      ? CONTAINER_DISPLAY_MAP[unitClean]
      : null;

  // Detectar si el texto menciona explícitamente un envase externo (Caja, Display, Fardo, Saco, etc.)
  const explicitOuterMatch = descClean.match(
    /\b(cajas?|cja|cj|caj|box|display|disp|fardos?|fdo|sacos?|sac|cajillas?|paquetes?|paq|pqt|bolsas?|bol|blisters?|blis|blt)\b/,
  );
  const inferredOuterFromDesc = explicitOuterMatch
    ? canonicalContainerDisplayName(explicitOuterMatch[1], 'Caja')
    : null;
  const defaultOuterName = unitContainer || inferredOuterFromDesc || 'Caja';

  const isPharmaCtx = PHARMA_CONTEXT_RE.test(descClean);
  const isHardwareDimCtx = HARDWARE_DIMENSION_CONTEXT_RE.test(descClean);

  // 401a: Limpiar medidas físicas, roscas, rangos, fracciones, códigos de modelo y conteos de JUEGO/SET/KIT
  const { sanitized: descForPack } = sanitizeDescriptionForPackaging(descClean, unitClean);

  // 1. Patrón explícito de 3 niveles con nombre de envase intermedio:
  //    "4 BLIS X 10", "20 SOBRES X 4", "10 PAQ X 100", "4 TIRAS X 10 TAB"
  const explicit3LevelRe =
    /(?:^|[^a-z0-9/])(\d{1,4})\s*(blisters?|blis|bli|blt|sobres?|sbr|paquetes?|paq|pqt|pkt|bolsas?|bol|bls|tiras?|cajitas?)\s*[x×]\s*(\d{1,4})(?:\s*(tabs?|tabletas?|caps?|capsulas?|comp(?:rimidos?)?|pastillas?|grageas?|ampollas?|unds?|unids?|unidades?|pzas?|piezas?|pcs|clavos?|tornillos?|sobres?|uds?))?(?![a-z0-9/"])/i;
  const m3Explicit = descForPack.match(explicit3LevelRe);
  if (m3Explicit) {
    const qtyOuter = Number(m3Explicit[1]);
    const innerRaw = m3Explicit[2];
    const qtyInner = Number(m3Explicit[3]);
    if (qtyOuter >= 2 && qtyOuter <= 500 && qtyInner >= 2 && qtyInner <= 5000) {
      const innerName = canonicalContainerDisplayName(innerRaw, 'Paquete');
      const outerName =
        normalizePackagingName(defaultOuterName) === normalizePackagingName(innerName)
          ? 'Caja'
          : defaultOuterName;
      const totalFactor = round3(qtyOuter * qtyInner);
      return {
        outerName,
        levels: [
          { name: outerName, containsNext: qtyOuter, factorToBase: totalFactor },
          { name: innerName, containsNext: qtyInner, factorToBase: qtyInner },
        ],
        totalFactor,
        hasOuterUnitCue: true,
        sourceKind: 'MULTILEVEL',
      };
    }
  }

  // 2. Patrón compacto de 3 niveles "4X10", "CJA 4X10 TAB", "CAJA 10X100":
  //    Evitar dimensiones de ferretería ("CAJA 2 X 4 PVC", "1/2 X 3/4", '2" X 4"')
  const compact3LevelRe =
    /(?:^|[^a-z0-9/."])(\d{1,3})\s*[x×]\s*(\d{1,4})(?:\s*(tabs?|tabletas?|caps?|capsulas?|comp(?:rimidos?)?|pastillas?|grageas?|ampollas?|unds?|unids?|unidades?|pzas?|piezas?|pcs|sobres?))?(?![a-z0-9/."])/gi;
  let mCompact: RegExpExecArray | null;
  while ((mCompact = compact3LevelRe.exec(descForPack)) !== null) {
    const qtyOuter = Number(mCompact[1]);
    const qtyInner = Number(mCompact[2]);
    const trailingUnit = mCompact[3] || '';
    const hasPackCue =
      Boolean(trailingUnit) ||
      Boolean(unitContainer) ||
      Boolean(inferredOuterFromDesc) ||
      isPharmaCtx;
    if (isHardwareDimCtx && !trailingUnit && !isPharmaCtx) {
      continue;
    }
    if (hasPackCue && qtyOuter >= 2 && qtyOuter <= 200 && qtyInner >= 2 && qtyInner <= 1000) {
      const innerName = isPharmaCtx ? 'Blíster' : 'Paquete';
      const outerName =
        normalizePackagingName(defaultOuterName) === normalizePackagingName(innerName)
          ? 'Caja'
          : defaultOuterName;
      const totalFactor = round3(qtyOuter * qtyInner);
      return {
        outerName,
        levels: [
          { name: outerName, containsNext: qtyOuter, factorToBase: totalFactor },
          { name: innerName, containsNext: qtyInner, factorToBase: qtyInner },
        ],
        totalFactor,
        hasOuterUnitCue: true,
        sourceKind: 'MULTILEVEL',
      };
    }
  }

  // 3. Patrón de 2 niveles con X: "TAB X100", "X100", "CJA X 30", "BLIS X 10", "PAQ X 50"
  //    (descartando ángulos de codo como "(1/2")X90" o "CODO ... X90")
  const isAngleCtx = /\b(codo|tee|yee|angulo)\b/.test(descClean);
  const singleXRe =
    /(?:^|[^a-z0-9/"])(?:(cajas?|cja|cj|caj|box|blisters?|blis|bli|blt|paquetes?|paq|pqt|sobres?|bolsas?|bol|fardos?|fdo|sacos?|sac|tabs?|tabletas?|caps?|capsulas?|comp(?:rimidos?)?|pastillas?|ampollas?|frascos?|fco)\s+)?[x×]\s*(\d{1,5})(?:\s*(tabs?|tabletas?|caps?|capsulas?|comp(?:rimidos?)?|pastillas?|grageas?|ampollas?|unds?|unids?|unidades?|pzas?|piezas?|pcs|sobres?|clavos?|tornillos?|lbs?|libras?))?(?![a-z0-9/°"])/i;
  const mSingleX = descForPack.match(singleXRe);
  if (mSingleX) {
    const prefixWord = mSingleX[1] || '';
    const qty = Number(mSingleX[2]);
    const suffixWord = mSingleX[3] || '';
    const isLikelyAngle =
      isAngleCtx &&
      !prefixWord &&
      !suffixWord &&
      (qty === 45 || qty === 90 || qty === 30 || qty === 60 || qty === 180);
    if (!isLikelyAngle && qty >= 2 && qty <= 10_000) {
      let outerName = defaultOuterName;
      if (prefixWord && CONTAINER_DISPLAY_MAP[normalizePackagingName(prefixWord)]) {
        outerName = canonicalContainerDisplayName(prefixWord, defaultOuterName);
      } else if (unitContainer) {
        outerName = unitContainer;
      }
      return {
        outerName,
        levels: [{ name: outerName, containsNext: qty, factorToBase: qty }],
        totalFactor: qty,
        hasOuterUnitCue: true,
        sourceKind: 'SINGLE_FACTOR',
      };
    }
  }

  // 4. Patrón de 2 niveles por peso en libras dentro de envase o cuando la unidad base es libra: "CAJA 50 LB", "SACO 100 LB"
  //    (kg/g/mg/ml/oz ya fueron filtrados como medidas en sanitizeDescriptionForPackaging)
  const normBase = normalizePackagingName(baseUnitLabel);
  const baseIsWeight =
    normBase === 'lb' || normBase === 'libra' || normBase === 'libras';
  const weightPackRe =
    /(?:^|[^a-z0-9/])(\d+(?:\.\d+)?)\s*(lbs?|libras?)(?![a-z0-9/])/i;
  const mWeight = descForPack.match(weightPackRe);
  if (mWeight) {
    const qty = round3(Number(mWeight[1]));
    const hasContainerOrWeightBase =
      Boolean(unitContainer) || Boolean(inferredOuterFromDesc) || baseIsWeight;
    if (hasContainerOrWeightBase && qty >= 2 && qty <= 10_000) {
      const outerName = unitContainer || inferredOuterFromDesc || 'Caja';
      return {
        outerName,
        levels: [{ name: outerName, containsNext: qty, factorToBase: qty }],
        totalFactor: qty,
        hasOuterUnitCue: true,
        sourceKind: 'SINGLE_FACTOR',
      };
    }
  }

  // 5. Patrón de 2 niveles por conteo explícito con sustantivo de unidad: "100 TAB", "30 CAPS", "(100UND)", "50 PCS", "24PZ", "36 PZ"
  //    (los conteos "JUEGO/SET/KIT ... N PCS/PZS/PIEZAS" ya fueron eliminados en descForPack)
  const countUnitRe =
    /(?:^|[^a-z0-9/])(\d{1,5})\s*(tabs?|tabletas?|caps?|capsulas?|comp(?:rimidos?)?|pastillas?|grageas?|ampollas?|sobres?|pcs|pzs?|pzas?|piezas?|unds?|unids?|unidades?)(?![a-z0-9/])/i;
  const mCount = descForPack.match(countUnitRe);
  if (mCount) {
    const qty = Number(mCount[1]);
    if (qty >= 2 && qty <= 10_000) {
      const outerName = unitContainer || inferredOuterFromDesc || 'Caja';
      return {
        outerName,
        levels: [{ name: outerName, containsNext: qty, factorToBase: qty }],
        totalFactor: qty,
        hasOuterUnitCue: true,
        sourceKind: 'SINGLE_FACTOR',
      };
    }
  }

  // 6. Unidad fija en columna unit o en texto: DOC (12), CTO/CIEN (100), MIL/MILLAR (1000), QUINTAL (100), ARROBA (25)
  if (unitFixed) {
    return {
      outerName: unitFixed.name,
      levels: [
        {
          name: unitFixed.name,
          containsNext: unitFixed.factor,
          factorToBase: unitFixed.factor,
        },
      ],
      totalFactor: unitFixed.factor,
      hasOuterUnitCue: true,
      sourceKind: 'FIXED_UNIT',
    };
  }
  const fixedInDescRe = /\b(docenas?|doc|cientos?|cto|millares?|quintales?|qq|arrobas?)\b/i;
  const mFixedDesc = descForPack.match(fixedInDescRe);
  if (mFixedDesc) {
    const fixed = FIXED_UNIT_FACTORS[normalizePackagingName(mFixedDesc[1])];
    if (fixed) {
      return {
        outerName: fixed.name,
        levels: [{ name: fixed.name, containsNext: fixed.factor, factorToBase: fixed.factor }],
        totalFactor: fixed.factor,
        hasOuterUnitCue: true,
        sourceKind: 'FIXED_UNIT',
      };
    }
  }

  // 7. Solo pista de envase externo sin factor (ej. unit = "CJA" o "BLIS")
  if (unitContainer) {
    return {
      outerName: unitContainer,
      levels: [],
      totalFactor: null,
      hasOuterUnitCue: true,
      sourceKind: 'OUTER_ONLY',
    };
  }

  return {
    outerName: null,
    levels: [],
    totalFactor: null,
    hasOuterUnitCue: false,
    sourceKind: 'NONE',
  };
}

/**
 * 477a — Detecta unidades por caja sugeridas a partir del nombre del producto
 * (ej. "24PZ", "36 PZ", "112GR30PZ", "CAJA X 24") sin alterar cantidad ni costo.
 * No confunde con gramos, onzas, litros, fracciones ("1/2 LT"), promos ("2X1") ni sets/juegos.
 */
export function extractUnitsPerBoxSuggested(
  description?: string | null,
  unitText?: string | null,
): number | null {
  if (!description) return null;

  const raw = stripPackagingDiacritics(description)
    .toLowerCase()
    .replace(/[“”″]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return null;

  const hasSetKit = SET_KIT_CUE_RE.test(raw);
  const hasExplicitBox =
    EXPLICIT_OUTER_CONTAINER_RE.test(raw) ||
    (unitText ? EXPLICIT_OUTER_CONTAINER_RE.test(stripPackagingDiacritics(unitText)) : false);

  // Si es JUEGO/SET/KIT sin mención explícita de caja/display, "6 PCS" es el contenido del juego, no una caja
  if (hasSetKit && !hasExplicitBox) {
    return null;
  }

  // 1. Quitar promociones tipo "2X1", "3X2", "4X3"
  let cleaned = raw.replace(/\b([2-9])\s*[x×]\s*([1-8])\b/gi, (m, a, b) =>
    Number(b) < Number(a) ? ' ' : m,
  );

  // 2. Quitar fracciones (ej. "1/2 LT", "3/4") y rangos (ej. "3-16MM", "M3-M10")
  cleaned = cleaned
    .replace(/\b\d+\s*\/\s*\d+\b/g, ' ')
    .replace(/\b[a-z]?\d+(?:[.,]\d+)?\s*-\s*[a-z]?\d+(?:[.,]\d+)?(?:\s*[a-z]{1,4})?\b/gi, ' ');

  // 3. Quitar medidas de peso/volumen/longitud/electricidad, incluso si vienen pegadas al conteo
  //    (ej. "112GR30PZ" -> " 30PZ", "500ML24PZ" -> " 24PZ", "12 OZ" -> " ", "1/2 LT" -> " ")
  cleaned = cleaned.replace(
    /(?<![a-z0-9])\d+(?:[.,]\d+)?\s*(?:mcg|mg|grs?|gr|kgs?|kg|kilos?|lbs?|lb|libras?|onzas?|oz|ml|cc|litros?|lts?|lt|galones?|gal|mm|cm|metros?|mts?|mt|pulgadas?|pulg|plg|watts?|volts?|amps?)(?![a-z])/gi,
    ' ',
  );
  // Unidades de 1 letra (g, l, m, w, v, a) cuando NO van pegadas a otra letra
  cleaned = cleaned.replace(
    /(?<![a-z0-9])\d+(?:[.,]\d+)?\s*(?:g|l|m|w|v|a)(?![a-z])/gi,
    ' ',
  );

  cleaned = cleaned.replace(/\s+/g, ' ').trim();
  if (!cleaned) return null;

  // 4. Conteo explícito de piezas: "24PZ", "36 PZ", "30PZS", "24 PZA", "12 PZAS", "24 PIEZAS", "24 PCS"
  const pzMatch = cleaned.match(
    /(?<![a-z0-9/])(\d{1,4})\s*(?:pzs?|pzas?|piezas?|pcs)(?![a-z0-9/])/i,
  );
  if (pzMatch) {
    const qty = Number(pzMatch[1]);
    if (Number.isInteger(qty) && qty >= 2 && qty <= 1000) {
      return qty;
    }
  }

  // 5. Envase explícito + cantidad: "CAJA X 24", "CJA 30", "CAJA DE 24", "BOX 12", "X24 UND"
  const boxMatch = cleaned.match(
    /(?:\b(?:cajas?|cja|cj|caj|box|display|disp|fardos?|fdo|paquetes?|paq|pqt)\s*(?:x|×|de|con)?\s*(\d{1,4})(?:\s*(?:unds?|unids?|unidades?|pzs?|pzas?|piezas?|pcs))?|\b[x×]\s*(\d{1,4})\s*(?:unds?|unids?|unidades?|pzs?|pzas?|piezas?|pcs))(?![a-z0-9/])/i,
  );
  if (boxMatch) {
    const qty = Number(boxMatch[1] || boxMatch[2]);
    if (Number.isInteger(qty) && qty >= 2 && qty <= 1000) {
      return qty;
    }
  }

  return null;
}

/**
 * 401a — Convierte y valida el `detectedPackaging` opcional de Gemini contra la descripción
 * y la unidad impresas. Nunca confía a ciegas en la IA: descarta factores que provengan de
 * medidas físicas (mm, cm, plg, M3-M10, 3-16MM, mg, ml, kg, W, V, etc.), códigos de modelo
 * o del conteo de piezas de un JUEGO/SET/KIT.
 */
function normalizeAiDetectedPackaging(
  aiPkg: RawDetectedPackaging | null | undefined,
  description?: string | null,
  unitText?: string | null,
): ParsedPackagingResult | null {
  if (!aiPkg) return null;

  const descClean = stripPackagingDiacritics(description || '')
    .toLowerCase()
    .replace(/[“”″]/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
  const unitClean = normalizePackagingName(unitText);
  const { sanitized: descForPack, hasSetKitCue, hasExplicitOuter } =
    sanitizeDescriptionForPackaging(descClean, unitClean);

  // Si es JUEGO/SET/KIT sin envase externo explícito, rechazar cualquier empaque inventado por IA
  if (hasSetKitCue && !hasExplicitOuter) {
    return null;
  }

  // Si la IA marcó outerUnit como juego/set/kit/unidad genérica sin envase externo real, descartar
  if (
    aiPkg.outerUnit &&
    /^(?:juegos?|jgo|sets?|kits?)$/i.test(normalizePackagingName(aiPkg.outerUnit)) &&
    !hasExplicitOuter
  ) {
    return null;
  }

  const levelsRaw = Array.isArray(aiPkg.levels) ? aiPkg.levels.slice(0, 2) : [];
  const validLevels: Array<{ name: string; containsNext: number; factorToBase: number }> = [];

  for (const l of levelsRaw) {
    const label = typeof l?.label === 'string' ? l.label.trim() : '';
    const qty = Number(l?.qty);
    if (label && Number.isFinite(qty) && qty >= 1 && qty <= 10_000) {
      validLevels.push({
        name: canonicalContainerDisplayName(label, label),
        containsNext: round3(qty),
        factorToBase: round3(qty),
      });
    }
  }

  let candidate: ParsedPackagingResult | null = null;

  if (validLevels.length > 0) {
    let acc = 1;
    for (let i = validLevels.length - 1; i >= 0; i--) {
      acc = round3(acc * validLevels[i].containsNext);
      validLevels[i].factorToBase = acc;
    }
    if (acc > 1) {
      candidate = {
        outerName: validLevels[0].name,
        levels: validLevels,
        totalFactor: acc,
        hasOuterUnitCue: true,
        sourceKind: validLevels.length >= 2 ? 'MULTILEVEL' : 'SINGLE_FACTOR',
      };
    }
  }

  if (!candidate) {
    const totalBase = Number(aiPkg.totalBaseUnits);
    if (Number.isFinite(totalBase) && totalBase > 1 && totalBase <= 10_000) {
      const outerName = canonicalContainerDisplayName(aiPkg.outerUnit, 'Caja');
      candidate = {
        outerName,
        levels: [
          {
            name: outerName,
            containsNext: round3(totalBase),
            factorToBase: round3(totalBase),
          },
        ],
        totalFactor: round3(totalBase),
        hasOuterUnitCue: true,
        sourceKind: 'SINGLE_FACTOR',
      };
    }
  }

  if (!candidate) {
    if (aiPkg.outerUnit && !isGenericBaseUnitText(aiPkg.outerUnit) && hasExplicitOuter) {
      return {
        outerName: canonicalContainerDisplayName(aiPkg.outerUnit, 'Caja'),
        levels: [],
        totalFactor: null,
        hasOuterUnitCue: true,
        sourceKind: 'OUTER_ONLY',
      };
    }
    return null;
  }

  // Validar contra el texto limpio (sin medidas, roscas, rangos, fracciones ni códigos de modelo)
  const allowedNumbers = extractNumbersFromText(descForPack);
  const unitFixed = unitClean ? FIXED_UNIT_FACTORS[unitClean] : undefined;
  if (unitFixed) {
    allowedNumbers.push(unitFixed.factor);
  }
  const fixedDescMatch = descForPack.match(
    /\b(docenas?|doc|cientos?|cto|millares?|quintales?|qq|arrobas?)\b/i,
  );
  if (fixedDescMatch) {
    const fDesc = FIXED_UNIT_FACTORS[normalizePackagingName(fixedDescMatch[1])];
    if (fDesc) allowedNumbers.push(fDesc.factor);
  }

  if (candidate.totalFactor != null && candidate.totalFactor > 1) {
    if (allowedNumbers.length === 0) {
      return null;
    }

    const hasTextPackCue =
      hasExplicitOuter ||
      Boolean(unitFixed) ||
      Boolean(fixedDescMatch) ||
      PACKAGING_CUE_FOR_AI_RE.test(descForPack);

    if (!hasTextPackCue) {
      return null;
    }

    if (candidate.levels.length >= 2) {
      const allLevelsSupported = candidate.levels.every(
        (lv) => lv.containsNext <= 1 || hasCloseNumber(allowedNumbers, lv.containsNext),
      );
      const totalSupported = hasCloseNumber(allowedNumbers, candidate.totalFactor);
      if (!allLevelsSupported && !totalSupported) {
        return null;
      }
    } else if (!hasCloseNumber(allowedNumbers, candidate.totalFactor)) {
      return null;
    }
  }

  return candidate;
}

/**
 * 390c (Decisión 5) — Precio sugerido por presentación:
 * - Si ya tenía precio (> 0) y costo previo (> 0): conservar su propio margen (currentPrice / previousCost).
 * - Si es nueva o no tenía costo previo: usar margen efectivo del producto (product.markupPct ?? business.defaultMarkupPct).
 * - Sin margen disponible: null.
 */
export function computePresentationSuggestedPrice(params: {
  newCost: number;
  previousCost: number | null;
  currentPrice: number | null;
  productEffectiveMarkupPct: number | null;
}): number | null {
  const { newCost, previousCost, currentPrice, productEffectiveMarkupPct } = params;
  if (!Number.isFinite(newCost) || newCost <= 0) return null;

  if (
    currentPrice != null &&
    Number.isFinite(currentPrice) &&
    currentPrice > 0 &&
    previousCost != null &&
    Number.isFinite(previousCost) &&
    previousCost > 0
  ) {
    const ownMultiplier = currentPrice / previousCost;
    return roundUpSuggestedPrice(newCost * ownMultiplier);
  }

  if (productEffectiveMarkupPct != null && Number.isFinite(productEffectiveMarkupPct)) {
    return roundUpSuggestedPrice(newCost * (1 + productEffectiveMarkupPct / 100));
  }

  return null;
}

function buildLevelsFromPresentation(
  pres: PackagingCatalogPresentation,
  allPresentations: PackagingCatalogPresentation[],
): StoredPackagingLevel[] {
  const factor = Number(pres.factor);
  if (!Number.isFinite(factor) || factor <= 1) return [];

  if (pres.childPresentationId) {
    const child = allPresentations.find(
      (p) => p.id === pres.childPresentationId && p.isActive,
    );
    if (child && Number(child.factor) > 1) {
      const childFactor = round3(Number(child.factor));
      const parentContains =
        pres.unitsPerParent != null && Number(pres.unitsPerParent) > 0
          ? round3(Number(pres.unitsPerParent))
          : round3(factor / childFactor);
      if (parentContains > 0) {
        return [
          {
            name: pres.name,
            containsNext: parentContains,
            factorToBase: round3(factor),
            presentationId: pres.id,
          },
          {
            name: child.name,
            containsNext: childFactor,
            factorToBase: childFactor,
            presentationId: child.id,
          },
        ];
      }
    }
  }

  return [
    {
      name: pres.name,
      containsNext: round3(factor),
      factorToBase: round3(factor),
      presentationId: pres.id,
    },
  ];
}

function findMatchingPresentationForLevel(
  level: { name: string; factorToBase: number; presentationId?: string | null },
  presentations: PackagingCatalogPresentation[],
): PackagingCatalogPresentation | null {
  if (level.presentationId) {
    const byId = presentations.find((p) => p.id === level.presentationId && p.isActive);
    if (byId) return byId;
  }
  const targetNorm = normalizePackagingName(level.name);
  const byNameAndFactor = presentations.find(
    (p) =>
      p.isActive &&
      normalizePackagingName(p.name) === targetNorm &&
      Math.abs(Number(p.factor) - level.factorToBase) < 0.001,
  );
  if (byNameAndFactor) return byNameAndFactor;

  const byFactor = presentations.filter(
    (p) => p.isActive && Math.abs(Number(p.factor) - level.factorToBase) < 0.001,
  );
  if (byFactor.length === 1) return byFactor[0];

  const byName = presentations.find(
    (p) => p.isActive && normalizePackagingName(p.name) === targetNorm,
  );
  return byName || null;
}

function matchProductPresentationByHints(
  presentations: PackagingCatalogPresentation[],
  unitText: string | null | undefined,
  parsed: ParsedPackagingResult,
): PackagingCatalogPresentation | null {
  const active = presentations.filter((p) => p.isActive && Number(p.factor) > 0);
  if (active.length === 0) return null;

  // 1. Si el texto dio un factor exacto (> 1), buscar presentación con ese factor
  if (parsed.totalFactor != null && parsed.totalFactor > 1) {
    const sameFactor = active.filter(
      (p) => Math.abs(Number(p.factor) - parsed.totalFactor!) < 0.001,
    );
    if (sameFactor.length === 1) return sameFactor[0];
    if (sameFactor.length > 1 && parsed.outerName) {
      const targetNorm = normalizePackagingName(parsed.outerName);
      const exact = sameFactor.find((p) => normalizePackagingName(p.name) === targetNorm);
      if (exact) return exact;
    }
  }

  // 2. Coincidencia única por unidad impresa / outerName (cuando no es genérica base)
  const hintUnit = !isGenericBaseUnitText(unitText)
    ? canonicalContainerDisplayName(unitText, '')
    : parsed.outerName || '';
  if (hintUnit) {
    const targetNorm = normalizePackagingName(hintUnit);
    const byName = active.filter((p) => {
      const pNorm = normalizePackagingName(p.name);
      const pFirst = pNorm.split(' ')[0] || '';
      const pFirstCanon = normalizePackagingName(canonicalContainerDisplayName(pFirst, pFirst));
      return pNorm === targetNorm || pFirst === targetNorm || pFirstCanon === targetNorm;
    });
    if (byName.length === 1) return byName[0];
  }

  return null;
}

/**
 * 390c (#6 y #7) — Resuelve `packagingProposal` y `packagingAlert` para una línea de compra.
 * Prioridad:
 *   1. Código del proveedor (SUPPLIER_CODE)
 *   2. Memoria proveedor + producto (SUPPLIER_HISTORY)
 *   3. Presentación del producto (PRODUCT_PRESENTATION: coincidencia por texto/unidad o isDefaultPurchase)
 *   4. Texto + costo (TEXT_AND_COST / TEXT_ONLY / COST_RATIO)
 *   5. Unidad base (BASE_UNIT)
 */
export function resolvePackagingProposalAndAlert(
  input: ResolvePackagingInput,
): { packagingProposal: PackagingProposal; packagingAlert: PackagingAlert } {
  const qty = Number.isFinite(Number(input.quantity)) && Number(input.quantity) > 0
    ? Number(input.quantity)
    : 1;
  const unitCost =
    input.unitCost != null && Number.isFinite(Number(input.unitCost)) && Number(input.unitCost) >= 0
      ? Number(input.unitCost)
      : null;

  const product = input.product ?? null;
  const activePresentations = (product?.presentations || []).filter((p) => p.isActive);
  const baseUnitLabel = product
    ? (product.baseUnitName?.trim() || product.unit || 'UND')
    : null;
  const currencySymbol = input.currencySymbol || 'C$';

  // Último costo base conocido (prioridad: mismo proveedor > catálogo del producto)
  let lastBaseUnitCost: number | null = null;
  let lastBaseCostSource: 'SAME_SUPPLIER' | 'CATALOG' | null = null;
  if (
    input.sameSupplierLastBaseCost != null &&
    Number.isFinite(Number(input.sameSupplierLastBaseCost)) &&
    Number(input.sameSupplierLastBaseCost) > 0
  ) {
    lastBaseUnitCost = round4(Number(input.sameSupplierLastBaseCost));
    lastBaseCostSource = 'SAME_SUPPLIER';
  } else if (
    input.supplierProductPackaging?.lastBaseUnitCost != null &&
    Number(input.supplierProductPackaging.lastBaseUnitCost) > 0
  ) {
    lastBaseUnitCost = round4(Number(input.supplierProductPackaging.lastBaseUnitCost));
    lastBaseCostSource = 'SAME_SUPPLIER';
  } else if (
    product?.cost != null &&
    Number.isFinite(Number(product.cost)) &&
    Number(product.cost) > 0
  ) {
    lastBaseUnitCost = round4(Number(product.cost));
    lastBaseCostSource = 'CATALOG';
  }

  const effectiveMarkup =
    product?.markupPct != null && Number.isFinite(Number(product.markupPct))
      ? Number(product.markupPct)
      : input.businessDefaultMarkupPct != null &&
          Number.isFinite(Number(input.businessDefaultMarkupPct))
        ? Number(input.businessDefaultMarkupPct)
        : null;

  // Combinar parser determinista + detectedPackaging de IA (sin llamadas extra)
  const parsedFromText = parsePackagingFromText(
    input.description,
    input.unitText,
    baseUnitLabel,
  );
  const parsedFromAi = normalizeAiDetectedPackaging(
    input.aiDetectedPackaging,
    input.description,
    input.unitText,
  );
  const effectiveParsed: ParsedPackagingResult =
    parsedFromText.totalFactor != null && parsedFromText.totalFactor > 1
      ? parsedFromText
      : parsedFromAi && parsedFromAi.totalFactor != null && parsedFromAi.totalFactor > 1
        ? parsedFromAi
        : parsedFromText.hasOuterUnitCue
          ? parsedFromText
          : parsedFromAi || parsedFromText;

  const rawCostRatio =
    lastBaseUnitCost != null && lastBaseUnitCost > 0 && unitCost != null && unitCost > 0
      ? unitCost / lastBaseUnitCost
      : null;

  let source: PackagingProposalSource = 'BASE_UNIT';
  let confidence: 'high' | 'medium' | 'low' = 'high';
  let resolvedPres: PackagingCatalogPresentation | null = null;
  let resolvedFactor = 1;
  let resolvedName: string | null = null;
  let rawLevels: StoredPackagingLevel[] = [];

  // ── Prioridad 1: Código del proveedor ──────────────────────────────────────
  if (input.learnedCodePackaging) {
    const mem = input.learnedCodePackaging;
    const memPres = mem.presentationId
      ? activePresentations.find((p) => p.id === mem.presentationId) || null
      : null;
    const memLevels = normalizeStoredPackagingLevels(mem.packagingLevels);
    const memFactor =
      memPres && Number(memPres.factor) > 0
        ? round3(Number(memPres.factor))
        : mem.conversionFactor != null && Number(mem.conversionFactor) > 0
          ? round3(Number(mem.conversionFactor))
          : memLevels
            ? computeFactorFromLevels(memLevels)
            : null;

    if (memPres || (memFactor != null && memFactor > 1) || memLevels) {
      source = 'SUPPLIER_CODE';
      confidence = 'high';
      resolvedPres = memPres;
      resolvedFactor = memFactor ?? 1;
      resolvedName = memPres?.name ?? mem.packagingName ?? memLevels?.[0]?.name ?? null;
      rawLevels =
        memLevels ||
        (memPres ? buildLevelsFromPresentation(memPres, activePresentations) : []) ||
        [];
      if (rawLevels.length === 0 && resolvedFactor > 1) {
        rawLevels = [
          {
            name: resolvedName || 'Caja',
            containsNext: resolvedFactor,
            factorToBase: resolvedFactor,
            presentationId: memPres?.id ?? null,
          },
        ];
      }
    }
  }

  // ── Prioridad 2: Memoria proveedor + producto ─────────────────────────────
  if (source === 'BASE_UNIT' && input.supplierProductPackaging) {
    const mem = input.supplierProductPackaging;
    const memPres = mem.presentationId
      ? activePresentations.find((p) => p.id === mem.presentationId) || null
      : null;
    const memLevels = normalizeStoredPackagingLevels(mem.packagingLevels);
    const memFactor =
      memPres && Number(memPres.factor) > 0
        ? round3(Number(memPres.factor))
        : mem.conversionFactor != null && Number(mem.conversionFactor) > 0
          ? round3(Number(mem.conversionFactor))
          : memLevels
            ? computeFactorFromLevels(memLevels)
            : 1;

    // Respetar memoria del proveedor incluso si es factor 1 (unidad base)
    source = 'SUPPLIER_HISTORY';
    confidence = 'high';
    resolvedPres = memPres;
    resolvedFactor = memFactor;
    resolvedName = memPres?.name ?? mem.packagingName ?? memLevels?.[0]?.name ?? null;
    rawLevels =
      memLevels ||
      (memPres ? buildLevelsFromPresentation(memPres, activePresentations) : []);
    if (rawLevels.length === 0 && resolvedFactor > 1) {
      rawLevels = [
        {
          name: resolvedName || 'Caja',
          containsNext: resolvedFactor,
          factorToBase: resolvedFactor,
          presentationId: memPres?.id ?? null,
        },
      ];
    }
  }

  // ── Prioridad 3: Presentación del producto (texto/unidad o isDefaultPurchase) ──
  if (source === 'BASE_UNIT' && activePresentations.length > 0) {
    const byHint = matchProductPresentationByHints(
      activePresentations,
      input.unitText,
      effectiveParsed,
    );
    const defaultPurchasePres =
      activePresentations.find((p) => p.isDefaultPurchase) || null;

    let chosenPres: PackagingCatalogPresentation | null = byHint;

    // Si no hubo match por pista, verificar si el ratio de costo apunta a una presentación existente
    if (!chosenPres && rawCostRatio != null && rawCostRatio > 1.35) {
      const costMatched = activePresentations
        .filter((p) => Number(p.factor) > 1)
        .map((p) => ({
          pres: p,
          relErr: Math.abs(rawCostRatio / Number(p.factor) - 1),
        }))
        .filter((x) => x.relErr <= 0.35)
        .sort((a, b) => a.relErr - b.relErr);
      if (costMatched.length > 0) {
        chosenPres = costMatched[0].pres;
      }
    }

    // Si todavía no hay elegida, usar isDefaultPurchase salvo que el costo indique claramente unidad base (ratio ≈ 1)
    if (!chosenPres && defaultPurchasePres) {
      const defFactor = Number(defaultPurchasePres.factor);
      const clearlyBaseByCost =
        rawCostRatio != null &&
        defFactor > 1 &&
        rawCostRatio >= 0.65 &&
        rawCostRatio <= 1.35 &&
        isGenericBaseUnitText(input.unitText) &&
        !(effectiveParsed.totalFactor && effectiveParsed.totalFactor > 1);
      if (!clearlyBaseByCost) {
        chosenPres = defaultPurchasePres;
      }
    }

    if (chosenPres) {
      source = 'PRODUCT_PRESENTATION';
      resolvedPres = chosenPres;
      resolvedFactor = round3(Number(chosenPres.factor));
      resolvedName = chosenPres.name;
      rawLevels = buildLevelsFromPresentation(chosenPres, activePresentations);
      // Si el texto trajo niveles más detallados que suman exactamente el mismo factor, usarlos
      if (
        effectiveParsed.levels.length >= 2 &&
        effectiveParsed.totalFactor != null &&
        Math.abs(effectiveParsed.totalFactor - resolvedFactor) < 0.001 &&
        rawLevels.length < 2
      ) {
        rawLevels = effectiveParsed.levels.map((l, idx) => ({
          name: l.name,
          containsNext: l.containsNext,
          factorToBase: l.factorToBase,
          presentationId: idx === 0 ? chosenPres!.id : null,
        }));
      }
      const ratioMatchesPres =
        rawCostRatio != null &&
        resolvedFactor > 0 &&
        Math.abs(rawCostRatio / resolvedFactor - 1) <= 0.35;
      confidence = ratioMatchesPres || Boolean(byHint) ? 'high' : 'medium';
    }
  }

  // ── Prioridad 4: Texto y/o costo ───────────────────────────────────────────
  if (source === 'BASE_UNIT') {
    if (effectiveParsed.totalFactor != null && effectiveParsed.totalFactor > 1) {
      const parsedF = effectiveParsed.totalFactor;
      const costConfirmsParsed =
        rawCostRatio != null && Math.abs(rawCostRatio / parsedF - 1) <= 0.35;
      const costContradictsToBase =
        rawCostRatio != null &&
        rawCostRatio >= 0.65 &&
        rawCostRatio <= 1.35 &&
        isGenericBaseUnitText(input.unitText);

      // Si el costo coincide con la unidad base (ratio ~1) y la unidad dice UNI, NO forzar factor de paquete
      if (!costContradictsToBase) {
        source = costConfirmsParsed ? 'TEXT_AND_COST' : 'TEXT_ONLY';
        confidence = costConfirmsParsed ? 'high' : 'medium';
        resolvedFactor = parsedF;
        resolvedName = effectiveParsed.outerName || effectiveParsed.levels[0]?.name || 'Caja';
        rawLevels = effectiveParsed.levels.map((l) => ({
          name: l.name,
          containsNext: l.containsNext,
          factorToBase: l.factorToBase,
          presentationId: null,
        }));
      }
    } else if (rawCostRatio != null && rawCostRatio >= 2.5) {
      // Sin texto explícito pero el costo es múltiplo muy cercano a un empaque estándar (o a qty)
      const standardFactors = [6, 10, 12, 20, 24, 30, 40, 50, 60, 100];
      const nearest = standardFactors
        .map((f) => ({ f, relErr: Math.abs(rawCostRatio / f - 1) }))
        .filter((x) => x.relErr <= 0.18)
        .sort((a, b) => a.relErr - b.relErr)[0];

      if (nearest && (effectiveParsed.hasOuterUnitCue || !isGenericBaseUnitText(input.unitText))) {
        source = 'COST_RATIO';
        confidence = 'low';
        resolvedFactor = nearest.f;
        resolvedName = effectiveParsed.outerName || 'Caja';
        rawLevels = [
          {
            name: resolvedName,
            containsNext: nearest.f,
            factorToBase: nearest.f,
            presentationId: null,
          },
        ];
      }
    }
  }

  // ── 401a: Separar presentaciones confirmadas (autoApply=true) de sugerencias inferidas (autoApply=false) ──
  const isConfirmedSource =
    source === 'SUPPLIER_CODE' ||
    source === 'SUPPLIER_HISTORY' ||
    source === 'PRODUCT_PRESENTATION' ||
    source === 'BASE_UNIT';
  const hasUnconfirmedSuggestion = !isConfirmedSource && resolvedFactor > 1;
  const autoApply = !hasUnconfirmedSuggestion;

  const buildEnrichedLevels = (
    levelsInput: StoredPackagingLevel[],
    baseCostForLevels: number | null,
  ): PackagingProposalLevel[] =>
    levelsInput.map((lvl) => {
      const fBase =
        lvl.factorToBase != null && lvl.factorToBase > 0
          ? round3(lvl.factorToBase)
          : round3(lvl.containsNext);
      const matched = findMatchingPresentationForLevel(
        { name: lvl.name, factorToBase: fBase, presentationId: lvl.presentationId },
        activePresentations,
      );
      const levelNewCost =
        baseCostForLevels != null ? round4(baseCostForLevels * fBase) : null;
      const prevPresCost =
        matched?.cost != null && Number(matched.cost) > 0
          ? Number(matched.cost)
          : lastBaseUnitCost != null
            ? round4(lastBaseUnitCost * fBase)
            : null;
      const currentPrice =
        matched?.price != null && Number.isFinite(Number(matched.price))
          ? Number(matched.price)
          : null;
      const suggestedPrice =
        levelNewCost != null && levelNewCost > 0
          ? computePresentationSuggestedPrice({
              newCost: levelNewCost,
              previousCost: prevPresCost,
              currentPrice,
              productEffectiveMarkupPct: effectiveMarkup,
            })
          : null;

      return {
        name: lvl.name,
        containsNext: round3(lvl.containsNext),
        factorToBase: fBase,
        presentationId: matched?.id ?? null,
        sellEnabled: matched ? matched.sellEnabled !== false : true,
        currentPrice,
        suggestedPrice,
      };
    });

  // Factor efectivo: 1 cuando es solo sugerencia sin confirmar (compatible con desktops/web ya instalados)
  const effectiveFactor = autoApply ? resolvedFactor : 1;
  const estimatedBaseUnitCost =
    unitCost != null && effectiveFactor > 0
      ? round4(unitCost / effectiveFactor)
      : null;

  let proposalLevels: PackagingProposalLevel[] = [];
  let suggestedPackaging: SuggestedPackagingData | null = null;

  if (autoApply) {
    proposalLevels = buildEnrichedLevels(rawLevels, estimatedBaseUnitCost);
  } else {
    const suggestedBaseUnitCost =
      unitCost != null && resolvedFactor > 0
        ? round4(unitCost / resolvedFactor)
        : null;
    const suggestedLevels = buildEnrichedLevels(rawLevels, suggestedBaseUnitCost);
    suggestedPackaging = {
      packagingName: resolvedName || suggestedLevels[0]?.name || 'Caja',
      conversionFactor: resolvedFactor,
      levels: suggestedLevels,
      estimatedBaseUnitCost: suggestedBaseUnitCost,
    };
  }

  const ratioVsLastCost =
    lastBaseUnitCost != null &&
    lastBaseUnitCost > 0 &&
    estimatedBaseUnitCost != null &&
    estimatedBaseUnitCost > 0
      ? round4(estimatedBaseUnitCost / lastBaseUnitCost)
      : null;

  const packagingProposal: PackagingProposal = {
    source,
    confidence,
    autoApply,
    presentationId: autoApply
      ? (resolvedPres?.id ?? proposalLevels[0]?.presentationId ?? null)
      : null,
    packagingName: autoApply ? resolvedName : null,
    conversionFactor: effectiveFactor,
    levels: proposalLevels,
    baseUnitLabel,
    estimatedBaseUnitCost,
    lastBaseUnitCost,
    lastBaseCostSource,
    ratioVsLastCost,
    suggestedPackaging,
  };

  // ── Semáforo packagingAlert (390c Decisión 6: sin historial NUNCA es RED) ──
  const packagingAlert = computePackagingAlert({
    quantity: qty,
    unitCost,
    unitText: input.unitText ?? null,
    parsed: effectiveParsed,
    proposal: packagingProposal,
    rawCostRatio,
    lastBaseUnitCost,
    currencySymbol,
  });

  return { packagingProposal, packagingAlert };
}

function computePackagingAlert(params: {
  quantity: number;
  unitCost: number | null;
  unitText: string | null;
  parsed: ParsedPackagingResult;
  proposal: PackagingProposal;
  rawCostRatio: number | null;
  lastBaseUnitCost: number | null;
  currencySymbol: string;
}): PackagingAlert {
  const {
    quantity,
    unitCost,
    unitText,
    parsed,
    proposal,
    rawCostRatio,
    lastBaseUnitCost,
    currencySymbol,
  } = params;

  const hasHistory = lastBaseUnitCost != null && lastBaseUnitCost > 0;

  // 1. Confusión cantidad vs factor de paquete (RED — solo con historial)
  //    Ej. Losartan X100 con qty=100, unitCost=251.39 y lastBaseCost=2.51 (rawCostRatio ≈ 100.15)
  if (hasHistory && rawCostRatio != null && unitCost != null && unitCost > 0) {
    const candidatePackFactor =
      proposal.conversionFactor > 1
        ? proposal.conversionFactor
        : proposal.suggestedPackaging?.conversionFactor &&
            proposal.suggestedPackaging.conversionFactor > 1
          ? proposal.suggestedPackaging.conversionFactor
          : parsed.totalFactor != null && parsed.totalFactor > 1
            ? parsed.totalFactor
            : null;

    if (
      candidatePackFactor != null &&
      candidatePackFactor > 1 &&
      quantity >= candidatePackFactor &&
      Math.abs(quantity % candidatePackFactor) < 0.001 &&
      rawCostRatio >= candidatePackFactor * 0.55 &&
      rawCostRatio <= candidatePackFactor * 1.8
    ) {
      const suggestedQuantity = Math.max(1, Math.round(quantity / candidatePackFactor));
      const packLabel =
        proposal.packagingName ||
        proposal.suggestedPackaging?.packagingName ||
        parsed.outerName ||
        'caja';
      return {
        severity: 'RED',
        code: 'QTY_PACK_CONFUSION',
        suggestedQuantity,
        message: `Revisá la cantidad: se cargan ${quantity} a ${currencySymbol}${unitCost.toFixed(2)} c/u, pero ese costo coincide con 1 ${packLabel.toLowerCase()} de ${candidatePackFactor} unidades (último costo base: ${currencySymbol}${lastBaseUnitCost!.toFixed(2)}). ¿Quisiste cargar ${suggestedQuantity}?`,
      };
    }

    // Caso sin texto de paquete pero qty >= 4 y unitCost ≈ lastBaseCost * qty (ej. 100 × 251.39 con base 2.51)
    if (
      quantity >= 4 &&
      proposal.conversionFactor === 1 &&
      rawCostRatio >= 2.5 &&
      Math.abs(rawCostRatio / quantity - 1) <= 0.35
    ) {
      return {
        severity: 'RED',
        code: 'QTY_PACK_CONFUSION',
        suggestedQuantity: 1,
        message: `Revisá la cantidad y la presentación: ${quantity} × ${currencySymbol}${unitCost.toFixed(2)} dispara el total contra el último costo base (${currencySymbol}${lastBaseUnitCost!.toFixed(2)}). Verificá si corresponde a 1 empaque de ${quantity} unidades.`,
      };
    }

    // 2. Salto extremo de costo base (> 2.5× o < 0.4×) -> RED
    if (proposal.ratioVsLastCost != null) {
      if (proposal.ratioVsLastCost > 2.5) {
        return {
          severity: 'RED',
          code: 'COST_JUMP_EXTREME',
          suggestedQuantity: null,
          message: `El costo base estimado (${currencySymbol}${proposal.estimatedBaseUnitCost!.toFixed(2)}) es ${proposal.ratioVsLastCost.toFixed(1)}× mayor al último costo (${currencySymbol}${lastBaseUnitCost!.toFixed(2)}). Revisá la presentación.`,
        };
      }
      if (proposal.ratioVsLastCost < 0.4) {
        return {
          severity: 'RED',
          code: 'COST_JUMP_EXTREME',
          suggestedQuantity: null,
          message: `El costo base estimado (${currencySymbol}${proposal.estimatedBaseUnitCost!.toFixed(2)}) está muy por debajo del último costo (${currencySymbol}${lastBaseUnitCost!.toFixed(2)}). Revisá el factor de conversión.`,
        };
      }
    }

    // 3. Variación moderada de costo base (> ±35% hasta 2.5× / 0.4×) -> YELLOW
    if (
      proposal.ratioVsLastCost != null &&
      (proposal.ratioVsLastCost > 1.35 || proposal.ratioVsLastCost < 0.65)
    ) {
      const pct = Math.round((proposal.ratioVsLastCost - 1) * 100);
      const sign = pct > 0 ? '+' : '';
      return {
        severity: 'YELLOW',
        code: 'COST_JUMP_MODERATE',
        suggestedQuantity: null,
        message: `El costo base (${currencySymbol}${proposal.estimatedBaseUnitCost!.toFixed(2)}) varía ${sign}${pct}% respecto al último costo (${currencySymbol}${lastBaseUnitCost!.toFixed(2)}). Confirmá la presentación.`,
      };
    }
  }

  // 4. Sugerencia inferida de texto/IA/ratio sin confirmar (401a: factor efectivo = 1) -> YELLOW
  if (!proposal.autoApply && proposal.suggestedPackaging) {
    const sug = proposal.suggestedPackaging;
    const summary =
      sug.levels.length >= 2
        ? `${sug.levels[0].name} (${sug.levels[0].containsNext} ${sug.levels[1].name} × ${sug.levels[1].containsNext} = ${sug.conversionFactor})`
        : `${sug.packagingName || 'Empaque'} × ${sug.conversionFactor}`;
    return {
      severity: 'YELLOW',
      code: 'PACKAGING_TEXT_MISMATCH',
      suggestedQuantity: null,
      message: `Sugerencia detectada: ${summary}. Se aplica factor 1 hasta que la confirmés.`,
    };
  }

  // 5. Unidad no genérica (ej. "CJA", "FDO", "BLIS") sin factor resuelto -> YELLOW
  if (
    unitText &&
    !isGenericBaseUnitText(unitText) &&
    proposal.conversionFactor === 1 &&
    !proposal.presentationId
  ) {
    return {
      severity: 'YELLOW',
      code: 'PACKAGING_UNKNOWN_UNIT',
      suggestedQuantity: null,
      message: `La factura indica "${unitText.trim()}". Indicá cuántas unidades base contiene este empaque.`,
    };
  }

  if (
    parsed.totalFactor != null &&
    parsed.totalFactor > 1 &&
    Math.abs(parsed.totalFactor - proposal.conversionFactor) > 0.001 &&
    proposal.confidence !== 'high'
  ) {
    return {
      severity: 'YELLOW',
      code: 'PACKAGING_TEXT_MISMATCH',
      suggestedQuantity: null,
      message: `La descripción sugiere ${parsed.totalFactor} unidades por empaque, pero está seleccionado factor ${proposal.conversionFactor}. Revisalo.`,
    };
  }

  // 6. Línea coherente -> NONE
  return {
    severity: 'NONE',
    code: null,
    message: null,
    suggestedQuantity: null,
  };
}
