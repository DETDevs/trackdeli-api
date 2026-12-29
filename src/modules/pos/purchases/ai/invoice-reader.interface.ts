/**
 * 382a / 382i / 382k — Interfaz intercambiable de lectores de facturas con IA,
 * tipos normalizados, precios estimados configurables y saneamiento de errores.
 */

export interface InvoiceFileInput {
  buffer: Buffer;
  mimeType: string;
  detectedPages?: number;
}

export interface RawDetectedPackagingLevel {
  label: string;
  qty: number;
}

export interface RawDetectedPackaging {
  outerUnit: string | null;
  levels: RawDetectedPackagingLevel[];
  totalBaseUnits: number | null;
  pricingBasis: 'PACK' | 'BASE_UNIT' | 'UNKNOWN';
}

export interface RawAiInvoiceLine {
  supplierCode: string | null;
  barcode: string | null;
  description: string;
  quantity: number;
  unit: string | null;
  unitCost: number | null;
  discountPct: number | null;
  /** 452a: Descuento de línea en monto fijo si la factura lo imprime en monto */
  discountAmount?: number | null;
  /** 452a: true si la línea indica explícitamente exento de IVA (E / EXENTO / 0 %) */
  taxExempt?: boolean | null;
  lineTotal: number | null;
  lotNumber: string | null;
  expiryDate: string | null;
  confidence: 'high' | 'medium' | 'low';
  detectedPackaging?: RawDetectedPackaging | null;
}

export interface RawAiInvoiceResult {
  supplierName: string | null;
  supplierTaxId: string | null;
  invoiceNumber: string | null;
  invoiceDate: string | null;
  currency: 'NIO' | 'USD' | null;
  subtotal: number | null;
  /** 452a: Descuento general al pie de la factura en monto (nunca incluye pronto pago) */
  discountAmount?: number | null;
  /** 452a: Porcentaje de descuento general al pie (nunca incluye pronto pago) */
  discountPct?: number | null;
  /** 452a: Aviso de pronto pago (ej. "5 % por pronto pago"), solo informativo */
  promptPaymentNotice?: string | null;
  tax: number | null;
  taxRate: number | null;
  linesIncludeTax: boolean;
  total: number | null;
  lines: RawAiInvoiceLine[];
  warnings: string[];
}

export interface InvoiceAiAttemptDetail {
  model: string;
  status: number | 'TIMEOUT' | 'NETWORK_ERROR';
  durationMs: number;
}

export interface InvoiceReaderOutput {
  provider: string;
  model: string;
  data: RawAiInvoiceResult;
  inputTokens: number | null;
  outputTokens: number | null;
  thoughtsTokens: number | null;
  totalTokens: number | null;
  estimatedCostUsd: number | null;
  durationMs: number;
  attempts: number;
  providerStatus: number | null;
  attemptsDetail: InvoiceAiAttemptDetail[];
}

export interface InvoiceReader {
  readonly providerName: string;
  read(files: InvoiceFileInput[]): Promise<InvoiceReaderOutput>;
}

export const RETRYABLE_INVOICE_AI_ERROR_CODES = new Set([
  'INVOICE_AI_UNAVAILABLE',
  'INVOICE_AI_TIMEOUT',
  'INVOICE_AI_RATE_LIMITED',
  'INVOICE_AI_EMPTY_RESPONSE',
]);

export function isRetryableInvoiceAiErrorCode(code: string): boolean {
  return RETRYABLE_INVOICE_AI_ERROR_CODES.has(code);
}

export interface InvoiceReaderErrorOptions {
  httpStatus: number;
  code: string;
  publicMessage: string;
  provider: string;
  model: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  thoughtsTokens?: number | null;
  totalTokens?: number | null;
  estimatedCostUsd?: number | null;
  durationMs?: number;
  attempts?: number;
  providerStatus?: number | null;
  providerReason?: string | null;
  providerMessage?: string | null;
  retryable?: boolean;
  attemptsDetail?: InvoiceAiAttemptDetail[];
  shouldLogScan?: boolean;
}

export class InvoiceReaderError extends Error {
  readonly httpStatus: number;
  readonly code: string;
  readonly publicMessage: string;
  readonly provider: string;
  readonly model: string;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly thoughtsTokens: number | null;
  readonly totalTokens: number | null;
  readonly estimatedCostUsd: number | null;
  readonly durationMs: number;
  readonly attempts: number;
  readonly providerStatus: number | null;
  readonly providerReason: string | null;
  readonly providerMessage: string | null;
  readonly retryable: boolean;
  readonly attemptsDetail: InvoiceAiAttemptDetail[];
  readonly shouldLogScan: boolean;

  constructor(opts: InvoiceReaderErrorOptions) {
    super(opts.publicMessage);
    this.name = 'InvoiceReaderError';
    this.httpStatus = opts.httpStatus;
    this.code = opts.code;
    this.publicMessage = opts.publicMessage;
    this.provider = opts.provider;
    this.model = opts.model;
    this.inputTokens = opts.inputTokens ?? null;
    this.outputTokens = opts.outputTokens ?? null;
    this.thoughtsTokens = opts.thoughtsTokens ?? null;
    this.totalTokens = opts.totalTokens ?? null;
    this.estimatedCostUsd = opts.estimatedCostUsd ?? null;
    this.durationMs = opts.durationMs ?? 0;
    this.attempts = opts.attempts ?? 1;
    this.providerStatus = opts.providerStatus ?? null;
    this.providerReason = opts.providerReason ?? null;
    this.providerMessage = opts.providerMessage ?? null;
    this.retryable =
      opts.retryable !== undefined
        ? opts.retryable
        : isRetryableInvoiceAiErrorCode(opts.code);
    this.attemptsDetail = opts.attemptsDetail ?? [];
    this.shouldLogScan = opts.shouldLogScan ?? true;
  }
}

export const DEFAULT_INVOICE_AI_PROVIDER = 'gemini';
export const DEFAULT_GEMINI_INVOICE_MODEL = 'gemini-2.5-flash';
export const DEFAULT_GEMINI_API_BASE_URL =
  'https://generativelanguage.googleapis.com';
export const DEFAULT_INVOICE_AI_RETRY_DELAYS_MS = [2000, 5000];
export const DEFAULT_INVOICE_AI_TOTAL_BUDGET_MS = 90_000;

// Verificar contra la página de precios de Google antes de confiar en la estimación
export const DEFAULT_INVOICE_AI_PRICE_INPUT_PER_M = 0.3;
export const DEFAULT_INVOICE_AI_PRICE_OUTPUT_PER_M = 2.5;

/**
 * Precios de referencia (US$ por 1,000,000 de tokens) para calcular `estimatedCostUsd`.
 * Verificar contra la página de precios de Google antes de confiar en la estimación.
 * Fuente oficial: https://ai.google.dev/gemini-api/docs/pricing (consultados el 2026-12-16).
 * Pueden sobreescribirse por entorno con INVOICE_AI_PRICE_INPUT_PER_M y INVOICE_AI_PRICE_OUTPUT_PER_M.
 */
export interface ModelPricingPerMillionUsd {
  inputPer1M: number;
  outputPer1M: number;
}

export const GEMINI_PRICING_PER_1M_USD: Record<string, ModelPricingPerMillionUsd> = {
  'gemini-2.5-flash': {
    inputPer1M: DEFAULT_INVOICE_AI_PRICE_INPUT_PER_M,
    outputPer1M: DEFAULT_INVOICE_AI_PRICE_OUTPUT_PER_M,
  },
  'gemini-2.5-flash-lite': { inputPer1M: 0.1, outputPer1M: 0.4 },
  'gemini-3.5-flash-lite': { inputPer1M: 0.1, outputPer1M: 0.4 },
  'gemini-3.8-flash': { inputPer1M: 0.75, outputPer1M: 3.75 },
  'gemini-3.1-pro-preview': { inputPer1M: 2.0, outputPer1M: 12.0 },
};

function parsePositiveEnvNumber(raw: string | undefined): number | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

export function resolveInvoiceAiPricing(model: string): ModelPricingPerMillionUsd {
  const key = (model || '').replace(/^models\//, '').trim();
  const modelDefault = GEMINI_PRICING_PER_1M_USD[key] ?? {
    inputPer1M: DEFAULT_INVOICE_AI_PRICE_INPUT_PER_M,
    outputPer1M: DEFAULT_INVOICE_AI_PRICE_OUTPUT_PER_M,
  };

  const envInput = parsePositiveEnvNumber(process.env.INVOICE_AI_PRICE_INPUT_PER_M);
  const envOutput = parsePositiveEnvNumber(process.env.INVOICE_AI_PRICE_OUTPUT_PER_M);

  return {
    inputPer1M: envInput ?? modelDefault.inputPer1M,
    outputPer1M: envOutput ?? modelDefault.outputPer1M,
  };
}

/**
 * 382i — Fórmula de costo estimado en USD:
 * (inputTokens × precioEntrada + (outputTokens + thoughtsTokens) × precioSalida) / 1,000,000
 * Si faltan tokens de entrada o salida, devuelve null.
 */
export function estimateGeminiCostUsd(
  model: string,
  inputTokens: number | null | undefined,
  outputTokens: number | null | undefined,
  thoughtsTokens: number | null | undefined = 0,
): number | null {
  if (
    inputTokens === null ||
    inputTokens === undefined ||
    outputTokens === null ||
    outputTokens === undefined
  ) {
    return null;
  }
  const pricing = resolveInvoiceAiPricing(model);
  const inTok = Math.max(0, Number(inputTokens));
  const outTok = Math.max(0, Number(outputTokens));
  const thTok = Math.max(0, Number(thoughtsTokens ?? 0));

  const raw =
    (inTok * pricing.inputPer1M + (outTok + thTok) * pricing.outputPer1M) /
    1_000_000;
  return Math.round(raw * 1_000_000) / 1_000_000;
}

/**
 * 382k (#4) — Extrae la palabra de estado de Google (ej. UNAVAILABLE, NOT_FOUND, RESOURCE_EXHAUSTED).
 * Solo mayúsculas y guion bajo, máximo 40 caracteres, o null.
 */
export function extractProviderReason(
  rawBody: string | null | undefined,
): string | null {
  if (!rawBody) return null;
  try {
    const parsed = JSON.parse(rawBody);
    const errObj = parsed?.error ?? parsed;
    if (typeof errObj?.status === 'string') {
      const candidate = errObj.status.trim().toUpperCase();
      if (/^[A-Z_]{1,40}$/.test(candidate)) {
        return candidate;
      }
    }
  } catch {}
  return null;
}

/**
 * 382k (#7) — Resuelve la URL base de Gemini.
 * Solo acepta INVOICE_AI_GEMINI_BASE_URL si empieza con http://127.0.0.1 o http://localhost;
 * cualquier otro valor se ignora y se usa la URL oficial de Google.
 */
export function resolveGeminiBaseUrl(rawOverride?: string): string {
  const raw = (
    rawOverride !== undefined
      ? rawOverride
      : process.env.INVOICE_AI_GEMINI_BASE_URL || ''
  ).trim();

  if (
    raw &&
    /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/.*)?$/i.test(raw)
  ) {
    return raw.replace(/\/+$/, '');
  }
  return DEFAULT_GEMINI_API_BASE_URL;
}

/**
 * 382i (#7) — Extrae error.status y los primeros 200 caracteres de error.message
 * de la respuesta de error de Google, saneando URLs y posibles claves/tokens.
 * Nunca excede 300 caracteres ni incluye contenido de la factura.
 */
export function sanitizeProviderErrorMessage(
  rawBody: string | null | undefined,
): string | null {
  if (!rawBody) return null;

  let statusPart: string | null = null;
  let messagePart: string | null = null;

  try {
    const parsed = JSON.parse(rawBody);
    const errObj = parsed?.error ?? parsed;
    if (typeof errObj?.status === 'string' && errObj.status.trim()) {
      statusPart = errObj.status.trim();
    }
    if (typeof errObj?.message === 'string' && errObj.message.trim()) {
      messagePart = errObj.message.trim();
    }
  } catch {
    messagePart = rawBody.replace(/<[^>]+>/g, ' ').trim();
  }

  const cleanText = (s: string): string =>
    s
      .replace(/https?:\/\/[^\s"'<>]+/gi, '[url]')
      .replace(/([?&]key=)[^&\s"'<>]+/gi, '$1[redacted]')
      .replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, '[redacted]')
      .replace(/\bsk-[0-9A-Za-z_-]{10,}\b/g, '[redacted]')
      .replace(/[\r\n\t]+/g, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();

  const safeStatus = statusPart ? cleanText(statusPart).slice(0, 60) : null;
  const safeMsg = messagePart ? cleanText(messagePart).slice(0, 200) : null;

  if (!safeStatus && !safeMsg) return null;
  const combined =
    safeStatus && safeMsg
      ? `${safeStatus}: ${safeMsg}`
      : (safeStatus || safeMsg)!;
  return combined.slice(0, 300);
}
