import { BadRequestException } from '@nestjs/common';

export const WARRANTY_PREFIX = 'GAR';
export const WARRANTY_UNITS = ['DAYS', 'MONTHS', 'YEARS'] as const;
export type WarrantyUnit = (typeof WARRANTY_UNITS)[number];

export const WARRANTY_DURATION_LIMITS: Record<
  WarrantyUnit,
  { min: number; max: number; maxFormatted: string; pluralLabel: string }
> = {
  DAYS: { min: 1, max: 3650, maxFormatted: '3,650', pluralLabel: 'días' },
  MONTHS: { min: 1, max: 120, maxFormatted: '120', pluralLabel: 'meses' },
  YEARS: { min: 1, max: 10, maxFormatted: '10', pluralLabel: 'años' },
};

const MANAGUA_UTC_OFFSET_MS = 6 * 60 * 60 * 1000; // America/Managua (UTC-6 fijo)

export const WARRANTY_REPLACEMENT_POLICIES = [
  'CONTINUE_ORIGINAL',
  'RESTART',
  'NONE',
] as const;
export type WarrantyReplacementPolicy = (typeof WARRANTY_REPLACEMENT_POLICIES)[number];

export const WARRANTY_LIMIT_ACTIONS = ['BLOCK', 'REQUIRE_AUTHORIZATION'] as const;
export type WarrantyLimitAction = (typeof WARRANTY_LIMIT_ACTIONS)[number];

export const WARRANTY_MAX_REPLACEMENTS_MIN = 1;
export const WARRANTY_MAX_REPLACEMENTS_MAX = 10;

export const WARRANTY_STATUSES = ['ACTIVE', 'VOID', 'REPLACED'] as const;
export type WarrantyStatus = (typeof WARRANTY_STATUSES)[number];

export interface WarrantyConfigFields {
  warrantyEnabled?: boolean | null;
  warrantyDuration?: number | null;
  warrantyUnit?: string | null;
  warrantyTerms?: string | null;
  warrantyRequiresSerial?: boolean | null;
}

export interface EffectiveWarranty {
  enabled: boolean;
  duration: number | null;
  unit: WarrantyUnit | null;
  durationLabel: string | null;
  terms: string | null;
  requiresSerial: boolean;
  inherited: boolean;
}

export function normalizeWarrantyUnit(raw: unknown): WarrantyUnit | null {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim().toUpperCase();
  if (s === 'DAYS' || s === 'MONTHS' || s === 'YEARS') return s;
  return null;
}

/**
 * Formatea el plazo de garantía en español (singular y plural):
 * "1 día" / "30 días", "1 mes" / "6 meses", "1 año" / "2 años".
 */
export function formatWarrantyDurationLabel(
  duration: number | null | undefined,
  unit: string | null | undefined,
): string | null {
  if (duration === undefined || duration === null) return null;
  const n = Math.trunc(Number(duration));
  if (!Number.isFinite(n) || n <= 0) return null;
  const normUnit = normalizeWarrantyUnit(unit);
  if (!normUnit) return null;

  if (normUnit === 'DAYS') {
    return n === 1 ? '1 día' : `${n} días`;
  }
  if (normUnit === 'MONTHS') {
    return n === 1 ? '1 mes' : `${n} meses`;
  }
  return n === 1 ? '1 año' : `${n} años`;
}

export function normalizeWarrantyTerms(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  return s.length > 0 ? s : null;
}

export function normalizeSerialNumber(raw: unknown): string | null {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim();
  return s.length > 0 ? s.slice(0, 100) : null;
}

/**
 * Resuelve la garantía efectiva de un producto considerando herencia desde su categoría.
 * Cualquier campo `null` o `undefined` en el producto hereda el valor de la categoría.
 */
export function resolveEffectiveWarranty(
  product: WarrantyConfigFields | null | undefined,
  category?: WarrantyConfigFields | null,
): EffectiveWarranty {
  const hasProdEnabled =
    product?.warrantyEnabled !== undefined && product?.warrantyEnabled !== null;
  const hasProdDuration =
    product?.warrantyDuration !== undefined && product?.warrantyDuration !== null;
  const hasProdUnit =
    product?.warrantyUnit !== undefined && product?.warrantyUnit !== null;
  const hasProdTerms =
    product?.warrantyTerms !== undefined && product?.warrantyTerms !== null;
  const hasProdRequiresSerial =
    product?.warrantyRequiresSerial !== undefined &&
    product?.warrantyRequiresSerial !== null;

  const inherited =
    !hasProdEnabled &&
    !hasProdDuration &&
    !hasProdUnit &&
    !hasProdTerms &&
    !hasProdRequiresSerial;

  const enabled = hasProdEnabled
    ? Boolean(product!.warrantyEnabled)
    : Boolean(category?.warrantyEnabled);

  if (!enabled) {
    return {
      enabled: false,
      duration: null,
      unit: null,
      durationLabel: null,
      terms: null,
      requiresSerial: false,
      inherited,
    };
  }

  const rawDuration = hasProdDuration
    ? Number(product!.warrantyDuration)
    : category?.warrantyDuration !== undefined && category?.warrantyDuration !== null
      ? Number(category.warrantyDuration)
      : null;

  const duration =
    rawDuration !== null && Number.isFinite(rawDuration) && rawDuration > 0
      ? Math.trunc(rawDuration)
      : null;

  const unit = hasProdUnit
    ? normalizeWarrantyUnit(product!.warrantyUnit)
    : normalizeWarrantyUnit(category?.warrantyUnit);

  const terms = hasProdTerms
    ? normalizeWarrantyTerms(product!.warrantyTerms)
    : normalizeWarrantyTerms(category?.warrantyTerms);

  const requiresSerial = hasProdRequiresSerial
    ? Boolean(product!.warrantyRequiresSerial)
    : Boolean(category?.warrantyRequiresSerial);

  const isEffectivelyEnabled = Boolean(enabled && duration !== null && unit !== null);
  return {
    enabled: isEffectivelyEnabled,
    duration,
    unit,
    durationLabel: isEffectivelyEnabled ? formatWarrantyDurationLabel(duration, unit) : null,
    terms,
    requiresSerial,
    inherited,
  };
}

/**
 * Valida la consistencia de los campos de garantía al guardar una categoría o un producto.
 * Límites por unidad: DAYS 1..3,650 · MONTHS 1..120 · YEARS 1..10.
 */
export function validateWarrantyConfig(
  resolved: {
    enabled: boolean;
    duration: number | null;
    unit: string | null;
  },
  contextLabel = 'La garantía',
): void {
  if (resolved.duration !== null) {
    if (!Number.isInteger(resolved.duration) || resolved.duration <= 0) {
      throw new BadRequestException(
        `${contextLabel} debe tener una duración entera mayor a 0.`,
      );
    }
  }
  const normUnit = resolved.unit !== null ? normalizeWarrantyUnit(resolved.unit) : null;
  if (resolved.unit !== null && !normUnit) {
    throw new BadRequestException(
      `${contextLabel} debe usar unidad DAYS (días), MONTHS (meses) o YEARS (años).`,
    );
  }
  if (resolved.enabled) {
    if (resolved.duration === null || resolved.duration <= 0) {
      throw new BadRequestException(
        `${contextLabel} está activa, así que debés indicar una duración mayor a 0.`,
      );
    }
    if (!normUnit) {
      throw new BadRequestException(
        `${contextLabel} está activa, así que debés indicar la unidad (DAYS, MONTHS o YEARS).`,
      );
    }
  }
  if (resolved.duration !== null) {
    if (normUnit) {
      const limit = WARRANTY_DURATION_LIMITS[normUnit];
      if (resolved.duration < limit.min || resolved.duration > limit.max) {
        throw new BadRequestException(
          `${contextLabel} en ${limit.pluralLabel} debe estar entre ${limit.min} y ${limit.maxFormatted} ${limit.pluralLabel}.`,
        );
      }
    } else if (resolved.duration > WARRANTY_DURATION_LIMITS.DAYS.max) {
      throw new BadRequestException(
        `${contextLabel} no puede superar ${WARRANTY_DURATION_LIMITS.DAYS.maxFormatted} días.`,
      );
    }
  }
}

/**
 * Calcula la fecha de vencimiento de una garantía a partir de `startsAt` + duración/unidad.
 * - DAYS: suma exacta de `duration * 86_400_000` ms.
 * - MONTHS / YEARS: suma `duration` (o `duration * 12`) meses sobre el calendario de America/Managua (UTC-6),
 *   conservando la hora local y ajustando fin de mes con `Math.min(origDay, lastDayOfTargetMonth)`
 *   (ej.: 29/02/2028 + 1 año → 28/02/2029).
 */
export function computeWarrantyEndsAt(
  startsAt: Date,
  duration: number,
  unit: WarrantyUnit,
): Date {
  const start = new Date(startsAt.getTime());
  if (unit === 'DAYS') {
    return new Date(start.getTime() + duration * 86_400_000);
  }
  const monthsToAdd = unit === 'YEARS' ? duration * 12 : duration;
  const managuaWall = new Date(start.getTime() - MANAGUA_UTC_OFFSET_MS);
  const origYear = managuaWall.getUTCFullYear();
  const origMonth = managuaWall.getUTCMonth();
  const origDay = managuaWall.getUTCDate();
  const firstOfTargetMonth = new Date(
    Date.UTC(
      origYear,
      origMonth + monthsToAdd,
      1,
      managuaWall.getUTCHours(),
      managuaWall.getUTCMinutes(),
      managuaWall.getUTCSeconds(),
      managuaWall.getUTCMilliseconds(),
    ),
  );
  const lastDayOfTargetMonth = new Date(
    Date.UTC(
      firstOfTargetMonth.getUTCFullYear(),
      firstOfTargetMonth.getUTCMonth() + 1,
      0,
    ),
  ).getUTCDate();
  firstOfTargetMonth.setUTCDate(Math.min(origDay, lastDayOfTargetMonth));
  return new Date(firstOfTargetMonth.getTime() + MANAGUA_UTC_OFFSET_MS);
}

export function formatWarrantyNumber(num: number): string {
  return `${WARRANTY_PREFIX}-${String(num).padStart(4, '0')}`;
}

export function formatDateDdMmYyyyManagua(dateInput: Date | string | null | undefined): string | null {
  if (!dateInput) return null;
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return null;
  const wall = new Date(d.getTime() - MANAGUA_UTC_OFFSET_MS);
  const dd = String(wall.getUTCDate()).padStart(2, '0');
  const mm = String(wall.getUTCMonth() + 1).padStart(2, '0');
  const yyyy = wall.getUTCFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

/**
 * Construye el texto claro para certificados y actas de reemplazo según la política aplicada:
 * - CONTINUE_ORIGINAL: "Reemplazo de GAR-0012. Garantía hasta 14/08/2027."
 * - RESTART:           "Reemplazo de GAR-0012. Garantía completa de 2 años, hasta 14/12/2028."
 * - NONE:              "Reemplazo de GAR-0012 sin garantía."
 */
export function formatReplacementSummaryText(params: {
  originalWarrantyNumber?: string | null;
  policy?: string | null;
  endsAt?: Date | string | null;
  duration?: number | null;
  unit?: string | null;
}): string | null {
  const orig = (params.originalWarrantyNumber || '').trim();
  if (!orig) return null;
  const policy = (params.policy || 'CONTINUE_ORIGINAL').trim().toUpperCase();
  if (policy === 'NONE') {
    return `Reemplazo de ${orig} sin garantía.`;
  }
  const endStr = formatDateDdMmYyyyManagua(params.endsAt);
  if (policy === 'RESTART') {
    const durationLabel = formatWarrantyDurationLabel(params.duration, params.unit);
    if (durationLabel && endStr) {
      return `Reemplazo de ${orig}. Garantía completa de ${durationLabel}, hasta ${endStr}.`;
    }
    if (endStr) {
      return `Reemplazo de ${orig}. Garantía completa hasta ${endStr}.`;
    }
  }
  if (endStr) {
    return `Reemplazo de ${orig}. Garantía hasta ${endStr}.`;
  }
  return `Reemplazo de ${orig}.`;
}

export function formatReplacementLimitMessage(
  replacementsOnThisUnit: number,
  maxReplacementsPerUnit: number,
): string {
  const doneText =
    replacementsOnThisUnit === 1
      ? '1 reemplazo'
      : `${replacementsOnThisUnit} reemplazos`;
  return `Esta unidad ya tuvo ${doneText}. La política del negocio permite ${maxReplacementsPerUnit}.`;
}

export const WARRANTY_CLAIM_PREFIX = 'REC';
export const WARRANTY_CLAIM_DECISIONS = ['PENDING', 'APPROVED', 'REJECTED'] as const;
export type WarrantyClaimDecision = (typeof WARRANTY_CLAIM_DECISIONS)[number];

export const WARRANTY_DAMAGED_UNIT_STATUSES = [
  'PENDING_SUPPLIER',
  'SENT_TO_SUPPLIER',
  'RESOLVED_REPLACED',
  'RESOLVED_CREDIT',
  'RESOLVED_REJECTED',
] as const;
export type WarrantyDamagedUnitStatus = (typeof WARRANTY_DAMAGED_UNIT_STATUSES)[number];

export const WARRANTY_DAMAGED_UNIT_RESOLUTIONS = [
  'RESOLVED_REPLACED',
  'RESOLVED_CREDIT',
  'RESOLVED_REJECTED',
] as const;
export type WarrantyDamagedUnitResolution = (typeof WARRANTY_DAMAGED_UNIT_RESOLUTIONS)[number];

export function formatClaimNumber(num: number): string {
  return `${WARRANTY_CLAIM_PREFIX}-${String(num).padStart(4, '0')}`;
}

/**
 * Extrae el snapshot de marca de los atributos del producto (`attributes.marca` o `attributes.brand`).
 */
export function extractProductBrand(attributes: unknown): string | null {
  if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) {
    return null;
  }
  const obj = attributes as Record<string, unknown>;
  const raw = obj.marca ?? obj.Marca ?? obj.brand ?? obj.Brand;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed.slice(0, 120) : null;
}
