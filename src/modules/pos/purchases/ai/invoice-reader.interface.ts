/**
 * 382a / 382i — Interfaz intercambiable de lectores de facturas con IA,
 * tipos normalizados, precios estimados configurables y saneamiento de errores.
 */

export interface InvoiceFileInput {
  buffer: Buffer;
  mimeType: string;
  detectedPages: number;
}

export interface RawAiInvoiceLine {
  supplierCode: string | null;
  barcode: string | null;
  description: string;
  quantity: number;
  unit: string | null;
  unitCost: number | null;
  discountPct: number | null;
  lineTotal: number | null;
  lotNumber: string | null;
  expiryDate: string | null;
  confidence: 'high' | 'medium' | 'low';
}

export interface RawAiInvoiceResult {
  supplierName: string | null;
  supplierTaxId: string | null;
  invoiceNumber: string | null;
  invoiceDate: string | null;
  currency: 'NIO' | 'USD' | null;
  subtotal: number | null;
  tax: number | null;
  taxRate: number | null;
  linesIncludeTax: boolean;
  total: number | null;
  lines: RawAiInvoiceLine[];
  warnings: string[];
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
}

export interface InvoiceReader {
  readonly providerName: string;
  read(file: InvoiceFileInput): Promise<InvoiceReaderOutput>;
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
  providerMessage?: string | null;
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
  readonly providerMessage: string | null;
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
    this.providerMessage = opts.providerMessage ?? null;
    this.shouldLogScan = opts.shouldLogScan ?? true;
  }
}

export const DEFAULT_INVOICE_AI_PROVIDER = 'gemini';
export const DEFAULT_GEMINI_INVOICE_MODEL = 'gemini-2.5-flash';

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
    // Respuesta no JSON (ej. gateway HTML o texto plano)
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
