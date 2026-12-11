import { BadRequestException } from '@nestjs/common';

export const WARRANTY_PREFIX = 'GAR';
export const WARRANTY_UNITS = ['DAYS', 'MONTHS'] as const;
export type WarrantyUnit = (typeof WARRANTY_UNITS)[number];

export const WARRANTY_REPLACEMENT_POLICIES = ['CONTINUE_ORIGINAL', 'RESTART'] as const;
export type WarrantyReplacementPolicy = (typeof WARRANTY_REPLACEMENT_POLICIES)[number];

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
  terms: string | null;
  requiresSerial: boolean;
  inherited: boolean;
}

export function normalizeWarrantyUnit(raw: unknown): WarrantyUnit | null {
  if (raw === undefined || raw === null) return null;
  const s = String(raw).trim().toUpperCase();
  if (s === 'DAYS' || s === 'MONTHS') return s;
  return null;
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

  return {
    enabled: Boolean(enabled && duration !== null && unit !== null),
    duration,
    unit,
    terms,
    requiresSerial,
    inherited,
  };
}

/**
 * Valida la consistencia de los campos de garantía al guardar una categoría o un producto.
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
  if (resolved.unit !== null && !normalizeWarrantyUnit(resolved.unit)) {
    throw new BadRequestException(
      `${contextLabel} debe usar unidad DAYS (días) o MONTHS (meses).`,
    );
  }
  if (resolved.enabled) {
    if (resolved.duration === null || resolved.duration <= 0) {
      throw new BadRequestException(
        `${contextLabel} está activa, así que debés indicar una duración mayor a 0.`,
      );
    }
    if (!normalizeWarrantyUnit(resolved.unit)) {
      throw new BadRequestException(
        `${contextLabel} está activa, así que debés indicar la unidad (DAYS o MONTHS).`,
      );
    }
  }
}

/**
 * Calcula la fecha de vencimiento de una garantía a partir de `startsAt` + duración/unidad.
 * Para meses conserva el día del calendario (ajustando fin de mes si el mes destino tiene menos días).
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
  const targetYear = start.getUTCFullYear();
  const targetMonth = start.getUTCMonth() + duration;
  const origDay = start.getUTCDate();
  const firstOfTargetMonth = new Date(
    Date.UTC(
      targetYear,
      targetMonth,
      1,
      start.getUTCHours(),
      start.getUTCMinutes(),
      start.getUTCSeconds(),
      start.getUTCMilliseconds(),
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
  return firstOfTargetMonth;
}

export function formatWarrantyNumber(num: number): string {
  return `${WARRANTY_PREFIX}-${String(num).padStart(4, '0')}`;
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
