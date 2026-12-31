/**
 * 477a — Validación pura del dígito de control GS1 (EAN-8, UPC-A de 12 y EAN-13).
 * No corrige ni adivina dígitos: solo informa si el código leído es válido o queda por revisar.
 */

export type InvoiceBarcodeCheckStatus =
  | 'VALID'
  | 'INVALID_CHECK_DIGIT'
  | 'UNCHECKED'
  | 'NONE';

export type InvoiceBarcodeFormat = 'EAN-8' | 'UPC-A' | 'EAN-13' | null;

export interface InvoiceBarcodeCheck {
  status: InvoiceBarcodeCheckStatus;
  format: InvoiceBarcodeFormat;
  valid: boolean | null;
  needsReview: boolean;
  message: string | null;
}

const GS1_FORMAT_BY_LENGTH: Record<number, 'EAN-8' | 'UPC-A' | 'EAN-13'> = {
  8: 'EAN-8',
  12: 'UPC-A',
  13: 'EAN-13',
};

/**
 * Calcula el dígito de control estándar GS1 Mod-10 para códigos de 8, 12 o 13 dígitos.
 * Contando desde la derecha sobre los dígitos sin el verificador, las posiciones pares
 * (la más cercana al verificador = índice 0 desde la derecha) ponderan ×3 y las impares ×1.
 */
export function computeGs1CheckDigit(digitsWithoutCheck: string): number {
  let sum = 0;
  const len = digitsWithoutCheck.length;
  for (let i = 0; i < len; i++) {
    const digit = digitsWithoutCheck.charCodeAt(i) - 48;
    const posFromRight = len - 1 - i;
    const weight = posFromRight % 2 === 0 ? 3 : 1;
    sum += digit * weight;
  }
  return (10 - (sum % 10)) % 10;
}

export function validateInvoiceBarcode(
  rawBarcode: string | null | undefined,
): InvoiceBarcodeCheck {
  if (!rawBarcode) {
    return {
      status: 'NONE',
      format: null,
      valid: null,
      needsReview: false,
      message: null,
    };
  }

  const trimmed = String(rawBarcode).trim();
  if (!trimmed) {
    return {
      status: 'NONE',
      format: null,
      valid: null,
      needsReview: false,
      message: null,
    };
  }

  // Solo validar dígito de control en códigos puramente numéricos de 8, 12 o 13 dígitos
  if (!/^\d+$/.test(trimmed)) {
    return {
      status: 'UNCHECKED',
      format: null,
      valid: null,
      needsReview: false,
      message: null,
    };
  }

  const format = GS1_FORMAT_BY_LENGTH[trimmed.length] ?? null;
  if (!format) {
    return {
      status: 'UNCHECKED',
      format: null,
      valid: null,
      needsReview: false,
      message: null,
    };
  }

  const payload = trimmed.slice(0, -1);
  const actualCheckDigit = trimmed.charCodeAt(trimmed.length - 1) - 48;
  const expectedCheckDigit = computeGs1CheckDigit(payload);

  if (actualCheckDigit === expectedCheckDigit) {
    return {
      status: 'VALID',
      format,
      valid: true,
      needsReview: false,
      message: null,
    };
  }

  return {
    status: 'INVALID_CHECK_DIGIT',
    format,
    valid: false,
    needsReview: true,
    message: 'Código por revisar: el dígito de control no coincide.',
  };
}
