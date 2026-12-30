import { toCents } from './cobros-late-fee.util';

const UNITS = [
  '',
  'un',
  'dos',
  'tres',
  'cuatro',
  'cinco',
  'seis',
  'siete',
  'ocho',
  'nueve',
];

const TEENS = [
  'diez',
  'once',
  'doce',
  'trece',
  'catorce',
  'quince',
  'dieciséis',
  'diecisiete',
  'dieciocho',
  'diecinueve',
];

const TWENTIES = [
  'veinte',
  'veintiún',
  'veintidós',
  'veintitrés',
  'veinticuatro',
  'veinticinco',
  'veintiséis',
  'veintisiete',
  'veintiocho',
  'veintinueve',
];

const TENS = [
  '',
  'diez',
  'veinte',
  'treinta',
  'cuarenta',
  'cincuenta',
  'sesenta',
  'setenta',
  'ochenta',
  'noventa',
];

const HUNDREDS = [
  '',
  'ciento',
  'doscientos',
  'trescientos',
  'cuatrocientos',
  'quinientos',
  'seiscientos',
  'setecientos',
  'ochocientos',
  'novecientos',
];

function underHundred(n: number): string {
  if (n < 10) return UNITS[n];
  if (n < 20) return TEENS[n - 10];
  if (n < 30) return TWENTIES[n - 20];
  const t = Math.floor(n / 10);
  const u = n % 10;
  return u === 0 ? TENS[t] : `${TENS[t]} y ${UNITS[u]}`;
}

function underThousand(n: number): string {
  if (n === 0) return '';
  if (n === 100) return 'cien';
  const h = Math.floor(n / 100);
  const rest = n % 100;
  const parts: string[] = [];
  if (h > 0) parts.push(HUNDREDS[h]);
  if (rest > 0) parts.push(underHundred(rest));
  return parts.join(' ');
}

function integerToSpanishWords(n: number): string {
  if (n === 0) return 'cero';
  const parts: string[] = [];

  const millions = Math.floor(n / 1_000_000);
  const remAfterMillions = n % 1_000_000;
  if (millions > 0) {
    parts.push(millions === 1 ? 'un millón' : `${underThousand(millions)} millones`);
  }

  const thousands = Math.floor(remAfterMillions / 1_000);
  const remAfterThousands = remAfterMillions % 1_000;
  if (thousands > 0) {
    parts.push(thousands === 1 ? 'mil' : `${underThousand(thousands)} mil`);
  }

  if (remAfterThousands > 0) {
    parts.push(underThousand(remAfterThousands));
  }

  return parts.join(' ').trim();
}

/**
 * 474a: Convierte un monto monetario a texto en español para documentos impresos.
 * Ej: (10000, 'NIO') -> "Diez mil córdobas con 00/100"
 */
export function amountToSpanishWords(
  amount: number,
  currency: 'NIO' | 'USD' | string = 'NIO',
): string {
  const absCents = Math.abs(toCents(amount));
  const intPart = Math.floor(absCents / 100);
  const centPart = absCents % 100;
  const words = integerToSpanishWords(intPart);
  const cur = String(currency || 'NIO').toUpperCase();

  let currencyLabel: string;
  if (cur === 'USD') {
    currencyLabel = intPart === 1 ? 'dólar' : 'dólares';
  } else {
    currencyLabel = intPart === 1 ? 'córdoba' : 'córdobas';
  }

  const centStr = String(centPart).padStart(2, '0');
  const full = `${words} ${currencyLabel} con ${centStr}/100`;
  return full.charAt(0).toUpperCase() + full.slice(1);
}
