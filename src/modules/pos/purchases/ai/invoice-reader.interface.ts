/**
 * 382a — Interfaz intercambiable de lectores de facturas con IA,
 * tipos normalizados y tabla de precios estimados de referencia.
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
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
  durationMs: number;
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
  inputTokens?: number;
  outputTokens?: number;
  estimatedCostUsd?: number;
  durationMs?: number;
  shouldLogScan?: boolean;
}

export class InvoiceReaderError extends Error {
  readonly httpStatus: number;
  readonly code: string;
  readonly publicMessage: string;
  readonly provider: string;
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly estimatedCostUsd: number;
  readonly durationMs: number;
  readonly shouldLogScan: boolean;

  constructor(opts: InvoiceReaderErrorOptions) {
    super(opts.publicMessage);
    this.name = 'InvoiceReaderError';
    this.httpStatus = opts.httpStatus;
    this.code = opts.code;
    this.publicMessage = opts.publicMessage;
    this.provider = opts.provider;
    this.model = opts.model;
    this.inputTokens = opts.inputTokens ?? 0;
    this.outputTokens = opts.outputTokens ?? 0;
    this.estimatedCostUsd = opts.estimatedCostUsd ?? 0;
    this.durationMs = opts.durationMs ?? 0;
    this.shouldLogScan = opts.shouldLogScan ?? true;
  }
}

export const DEFAULT_INVOICE_AI_PROVIDER = 'gemini';
export const DEFAULT_GEMINI_INVOICE_MODEL = 'gemini-2.5-flash';

/**
 * Precios de referencia (US$ por 1,000,000 de tokens) para calcular `estimatedCostUsd`.
 * Fuente oficial: https://ai.google.dev/gemini-api/docs/pricing
 * Consultados el: 2026-12-16
 * Nota: Es una estimación de monitoreo interno, no una factura oficial de Google.
 * Los tokens de salida en Gemini incluyen tokens de razonamiento (thoughtsTokenCount).
 */
export interface ModelPricingPerMillionUsd {
  inputPer1M: number;
  outputPer1M: number;
}

export const GEMINI_PRICING_PER_1M_USD: Record<string, ModelPricingPerMillionUsd> = {
  // Gemini 2.5 Flash — Standard tier (https://ai.google.dev/gemini-api/docs/pricing, 2026-12-16)
  'gemini-2.5-flash': { inputPer1M: 0.3, outputPer1M: 2.5 },
  // Gemini 2.5 Flash-Lite — Standard tier (https://ai.google.dev/gemini-api/docs/pricing, 2026-12-16)
  'gemini-2.5-flash-lite': { inputPer1M: 0.1, outputPer1M: 0.4 },
  // Gemini 3.8 Flash — Tarifa introductoria vigente hasta 2026-12-31 (estándar: 1.50 / 7.50)
  'gemini-3.8-flash': { inputPer1M: 0.75, outputPer1M: 3.75 },
  // Gemini 3.1 Pro Preview — <= 200k tokens (https://ai.google.dev/gemini-api/docs/pricing, 2026-12-16)
  'gemini-3.1-pro-preview': { inputPer1M: 2.0, outputPer1M: 12.0 },
};

export function estimateGeminiCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number,
): number {
  const key = model.replace(/^models\//, '').trim();
  const pricing =
    GEMINI_PRICING_PER_1M_USD[key] ??
    GEMINI_PRICING_PER_1M_USD[DEFAULT_GEMINI_INVOICE_MODEL];
  const raw =
    (Math.max(0, inputTokens) / 1_000_000) * pricing.inputPer1M +
    (Math.max(0, outputTokens) / 1_000_000) * pricing.outputPer1M;
  return Math.round(raw * 1_000_000) / 1_000_000;
}
