import { BadRequestException } from '@nestjs/common';
import {
  registerDecorator,
  ValidationArguments,
  ValidationOptions,
} from 'class-validator';

/**
 * 354a / 354a2 — Constante única para el rango permitido de años en fechas de vencimiento,
 * compra y cuentas por pagar.
 */
export const EXPIRY_DATE_YEAR_RANGE = {
  MIN: 2000,
  MAX: 2100,
} as const;

export type ExpiryDateErrorReason = 'INVALID_FORMAT' | 'YEAR_OUT_OF_RANGE';

export interface ExpiryDateValidationResult {
  valid: boolean;
  date?: Date;
  exactDate?: Date;
  ymd?: string;
  reason?: ExpiryDateErrorReason;
  year?: number;
}

export interface ExpiryDateErrorContext {
  fieldLabel?: string;
  itemIndex?: number;
  productName?: string | null;
}

export function isEmptyExpiryDate(raw: unknown): boolean {
  if (raw === undefined || raw === null) return true;
  if (typeof raw === 'string' && raw.trim() === '') return true;
  return false;
}

export function formatExpiryDateError(
  reason: ExpiryDateErrorReason,
  context?: ExpiryDateErrorContext,
): string {
  const cleanName = context?.productName ? String(context.productName).trim() : '';
  const baseLabel = context?.fieldLabel ? context.fieldLabel.trim() : 'La fecha de vencimiento';
  let subject = baseLabel;
  if (context?.itemIndex !== undefined && cleanName) {
    subject = `${baseLabel} del ítem ${context.itemIndex} (${cleanName})`;
  } else if (context?.itemIndex !== undefined) {
    subject = `${baseLabel} del ítem ${context.itemIndex}`;
  } else if (cleanName) {
    subject = `${baseLabel} de "${cleanName}"`;
  }

  if (reason === 'YEAR_OUT_OF_RANGE') {
    return `${subject} no es válida (año fuera de rango; debe estar entre ${EXPIRY_DATE_YEAR_RANGE.MIN} y ${EXPIRY_DATE_YEAR_RANGE.MAX}).`;
  }
  return `${subject} no es válida.`;
}

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/**
 * Valida que una fecha de vencimiento (YYYY-MM-DD, ISO-8601 o Date) represente
 * una fecha real del calendario con año dentro de EXPIRY_DATE_YEAR_RANGE (2000–2100).
 * Devuelve la fecha normalizada a medianoche UTC (YYYY-MM-DD) sin desfase horario.
 */
export function validateExpiryDate(raw: Date | string): ExpiryDateValidationResult {
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) {
      return { valid: false, reason: 'INVALID_FORMAT' };
    }
    const y = raw.getUTCFullYear();
    if (y < EXPIRY_DATE_YEAR_RANGE.MIN || y > EXPIRY_DATE_YEAR_RANGE.MAX) {
      return { valid: false, reason: 'YEAR_OUT_OF_RANGE', year: y };
    }
    const m = raw.getUTCMonth() + 1;
    const d = raw.getUTCDate();
    return {
      valid: true,
      date: new Date(Date.UTC(y, m - 1, d)),
      exactDate: new Date(raw.getTime()),
      ymd: `${y}-${pad2(m)}-${pad2(d)}`,
    };
  }

  if (typeof raw !== 'string') {
    return { valid: false, reason: 'INVALID_FORMAT' };
  }

  const str = raw.trim();
  if (!str) {
    return { valid: false, reason: 'INVALID_FORMAT' };
  }

  // Detectar años extendidos ISO (+052029-..., -000500-..., 052029-...) antes de Date.parse
  const extendedYearMatch = /^([+-]?\d{5,})-(\d{2})-(\d{2})(?:$|T)/.exec(str);
  if (extendedYearMatch) {
    return {
      valid: false,
      reason: 'YEAR_OUT_OF_RANGE',
      year: Number(extendedYearMatch[1]),
    };
  }

  // Formato estándar YYYY-MM-DD o ISO YYYY-MM-DDT...
  const ymdMatch = /^(\d{4})-(\d{2})-(\d{2})(?:$|T(.+))$/.exec(str);
  if (ymdMatch) {
    const y = Number(ymdMatch[1]);
    const m = Number(ymdMatch[2]);
    const d = Number(ymdMatch[3]);
    const timePart = ymdMatch[4];

    if (m < 1 || m > 12 || d < 1 || d > 31) {
      return { valid: false, reason: 'INVALID_FORMAT' };
    }

    const dt = new Date(Date.UTC(y, m - 1, d));
    if (
      Number.isNaN(dt.getTime()) ||
      dt.getUTCFullYear() !== y ||
      dt.getUTCMonth() !== m - 1 ||
      dt.getUTCDate() !== d
    ) {
      return { valid: false, reason: 'INVALID_FORMAT' };
    }

    let exactDate = dt;
    if (timePart !== undefined) {
      const fullParsed = new Date(str);
      if (Number.isNaN(fullParsed.getTime())) {
        return { valid: false, reason: 'INVALID_FORMAT' };
      }
      const fullYear = fullParsed.getUTCFullYear();
      if (fullYear < EXPIRY_DATE_YEAR_RANGE.MIN || fullYear > EXPIRY_DATE_YEAR_RANGE.MAX) {
        return { valid: false, reason: 'YEAR_OUT_OF_RANGE', year: fullYear };
      }
      exactDate = fullParsed;
    }

    if (y < EXPIRY_DATE_YEAR_RANGE.MIN || y > EXPIRY_DATE_YEAR_RANGE.MAX) {
      return { valid: false, reason: 'YEAR_OUT_OF_RANGE', year: y };
    }

    return {
      valid: true,
      date: dt,
      exactDate,
      ymd: `${y}-${pad2(m)}-${pad2(d)}`,
    };
  }

  // Otros formatos parseables por JS Date (p. ej. fechas con texto de Excel)
  const parsed = new Date(str);
  if (Number.isNaN(parsed.getTime())) {
    return { valid: false, reason: 'INVALID_FORMAT' };
  }

  const y = parsed.getUTCFullYear();
  if (y < EXPIRY_DATE_YEAR_RANGE.MIN || y > EXPIRY_DATE_YEAR_RANGE.MAX) {
    return { valid: false, reason: 'YEAR_OUT_OF_RANGE', year: y };
  }

  const m = parsed.getUTCMonth() + 1;
  const d = parsed.getUTCDate();
  return {
    valid: true,
    date: new Date(Date.UTC(y, m - 1, d)),
    exactDate: parsed,
    ymd: `${y}-${pad2(m)}-${pad2(d)}`,
  };
}

export interface ParseDateInRangeOptions extends ExpiryDateErrorContext {
  preserveTime?: boolean;
  code?: string;
}

/**
 * Parsea y valida una fecha opcional dentro de EXPIRY_DATE_YEAR_RANGE (2000–2100).
 * - undefined / null / '' -> devuelve null sin error.
 * - Fecha inválida o fuera de 2000–2100 -> lanza BadRequestException (HTTP 400).
 */
export function parseAndValidateDateInRange(
  raw: Date | string | null | undefined,
  options?: ParseDateInRangeOptions,
): Date | null {
  if (isEmptyExpiryDate(raw)) {
    return null;
  }
  const res = validateExpiryDate(raw as Date | string);
  if (!res.valid || !res.date) {
    const message = formatExpiryDateError(res.reason || 'INVALID_FORMAT', options);
    if (options?.code) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: options.code,
        message,
      });
    }
    throw new BadRequestException(message);
  }
  return options?.preserveTime && res.exactDate ? res.exactDate : res.date;
}

/**
 * Parsea y valida una fecha de vencimiento opcional.
 * - undefined / null / '' -> devuelve null sin error.
 * - Fecha inválida o fuera de 2000–2100 -> lanza BadRequestException (HTTP 400).
 */
export function parseAndValidateExpiryDate(
  raw: Date | string | null | undefined,
  context?: ExpiryDateErrorContext,
): Date | null {
  return parseAndValidateDateInRange(raw, context);
}

/**
 * Decorador class-validator para campos individuales de fecha con rango 2000–2100.
 * Ignora undefined, null y cadena vacía (para preservar campos opcionales).
 */
export function IsValidDateInRange(
  fieldLabel = 'La fecha de vencimiento',
  validationOptions?: ValidationOptions,
) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'isValidDateInRange',
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(value: unknown) {
          if (isEmptyExpiryDate(value)) return true;
          if (typeof value !== 'string' && !(value instanceof Date)) return false;
          return validateExpiryDate(value).valid;
        },
        defaultMessage(args: ValidationArguments) {
          const val = args.value;
          if (typeof val === 'string' || val instanceof Date) {
            const res = validateExpiryDate(val);
            if (!res.valid) {
              return formatExpiryDateError(res.reason || 'INVALID_FORMAT', { fieldLabel });
            }
          }
          return formatExpiryDateError('INVALID_FORMAT', { fieldLabel });
        },
      },
    });
  };
}

/**
 * Decorador class-validator para campos individuales de fecha de vencimiento.
 * Ignora undefined, null y cadena vacía (para preservar campos opcionales).
 */
export function IsValidExpiryDate(validationOptions?: ValidationOptions) {
  return IsValidDateInRange('La fecha de vencimiento', validationOptions);
}

/**
 * Decorador class-validator para validar `expiryDate` en cada elemento de `items[]`
 * de una compra, devolviendo el número de ítem (base 1) en el mensaje de error HTTP 400.
 */
export function ValidatePurchaseItemsExpiry(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      name: 'validatePurchaseItemsExpiry',
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: {
        validate(items: unknown) {
          if (!Array.isArray(items)) return true;
          for (const item of items) {
            if (!item || typeof item !== 'object') continue;
            const expiry = (item as any).expiryDate;
            if (isEmptyExpiryDate(expiry)) continue;
            if (typeof expiry !== 'string' && !(expiry instanceof Date)) return false;
            if (!validateExpiryDate(expiry).valid) return false;
          }
          return true;
        },
        defaultMessage(args: ValidationArguments) {
          const items = args.value;
          if (Array.isArray(items)) {
            for (let i = 0; i < items.length; i++) {
              const item = items[i];
              if (!item || typeof item !== 'object') continue;
              const expiry = (item as any).expiryDate;
              if (isEmptyExpiryDate(expiry)) continue;
              if (typeof expiry !== 'string' && !(expiry instanceof Date)) {
                return formatExpiryDateError('INVALID_FORMAT', { itemIndex: i + 1 });
              }
              const res = validateExpiryDate(expiry);
              if (!res.valid) {
                return formatExpiryDateError(res.reason || 'INVALID_FORMAT', { itemIndex: i + 1 });
              }
            }
          }
          return formatExpiryDateError('INVALID_FORMAT');
        },
      },
    });
  };
}
