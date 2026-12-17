import { Injectable, Logger } from '@nestjs/common';
import {
  DEFAULT_GEMINI_INVOICE_MODEL,
  estimateGeminiCostUsd,
  InvoiceFileInput,
  InvoiceReader,
  InvoiceReaderError,
  InvoiceReaderOutput,
  RawAiInvoiceLine,
  RawAiInvoiceResult,
  sanitizeProviderErrorMessage,
} from './invoice-reader.interface';

const GEMINI_TIMEOUT_MS = 60_000;
const GEMINI_MAX_OUTPUT_TOKENS = 65_536;
const GEMINI_RETRY_DELAY_MS = 1_500;

const INVOICE_EXTRACTION_PROMPT = [
  'Sos un asistente experto en lectura de facturas y proformas de compra de proveedores.',
  'Extraé los datos de la factura adjunta en el esquema JSON solicitado, siguiendo estrictamente estas reglas:',
  '1. NO INVENTES datos. Si un campo no aparece o no es legible, devolvé null.',
  '2. Si el archivo PDF tiene más de 5 páginas, leé únicamente las primeras 5 páginas.',
  '3. Si una línea es difícil de leer, devolvela con confidence: "low" y agregá una advertencia breve en warnings.',
  '4. NO deduplicés ni fusionés líneas repetidas: si un mismo código o producto aparece dos veces en la factura, devolvé ambas filas por separado en el orden en que aparecen.',
  '5. Si la descripción de un mismo producto ocupa dos o más renglones, unila en una sola línea de salida.',
  '6. Número de factura (invoiceNumber): solo tomalo si aparece junto a una etiqueta explícita como "Factura", "Factura No.", "N°", "No.", "#" o "Invoice". NUNCA lo derivés de código de cliente, P.O., orden de compra, RUC ni "Código". Si no hay número de factura explícito, devolvé null.',
  '7. Moneda (currency): "NIO" si indica C$, Córdobas o NIO; "USD" si indica US$, $, USD o Dólares; null si no se especifica explícitamente.',
  '8. Costos, descuentos e IVA:',
  '   - unitCost: el precio unitario impreso en la columna de precio unitario (antes del descuento de línea si existe columna de descuento).',
  '   - discountPct: el porcentaje numérico de descuento de esa línea si existe columna de descuento (ejemplo: 45 para 45%, 10 para 10%); null si no tiene descuento.',
  '   - lineTotal: el total impreso de esa línea.',
  '   - taxRate: la tasa de impuesto en formato decimal si aparece o es evidente (ejemplo: 0.15 para IVA 15%); null si está exento o no figura.',
  '   - linesIncludeTax: true si la columna lineTotal de cada línea YA incluye el IVA (por ejemplo, la suma de lineTotal coincide con total y el IVA está incluido dentro de cada línea); false si lineTotal es antes de IVA y el IVA se suma al subtotal al pie de la factura.',
  '9. Unidades y cantidades: respetá exactamente la cantidad numérica impresa y la unidad impresa (por ejemplo "Cien", "C/u", "Caja", "Doc", "Gal"). NO multipliqués la cantidad por 100 cuando la unidad sea "Cien".',
  '10. Código de proveedor y código de barras: poné el código del artículo en supplierCode. Si además ese código es un código de barras estándar (8 a 14 dígitos numéricos), ponelo también en barcode.',
  '11. Fechas (invoiceDate, expiryDate): formato "YYYY-MM-DD" o null.',
  '12. Lote y vencimiento (lotNumber, expiryDate): devolvelos solo si están impresos para esa línea; si no, null.',
].join('\n');

const GEMINI_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    supplierName: { type: 'STRING', nullable: true },
    supplierTaxId: { type: 'STRING', nullable: true },
    invoiceNumber: { type: 'STRING', nullable: true },
    invoiceDate: { type: 'STRING', nullable: true },
    currency: { type: 'STRING', enum: ['NIO', 'USD'], nullable: true },
    subtotal: { type: 'NUMBER', nullable: true },
    tax: { type: 'NUMBER', nullable: true },
    taxRate: { type: 'NUMBER', nullable: true },
    linesIncludeTax: { type: 'BOOLEAN' },
    total: { type: 'NUMBER', nullable: true },
    lines: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          supplierCode: { type: 'STRING', nullable: true },
          barcode: { type: 'STRING', nullable: true },
          description: { type: 'STRING' },
          quantity: { type: 'NUMBER' },
          unit: { type: 'STRING', nullable: true },
          unitCost: { type: 'NUMBER', nullable: true },
          discountPct: { type: 'NUMBER', nullable: true },
          lineTotal: { type: 'NUMBER', nullable: true },
          lotNumber: { type: 'STRING', nullable: true },
          expiryDate: { type: 'STRING', nullable: true },
          confidence: { type: 'STRING', enum: ['high', 'medium', 'low'] },
        },
        required: ['description', 'quantity', 'confidence'],
      },
    },
    warnings: {
      type: 'ARRAY',
      items: { type: 'STRING' },
    },
  },
  required: ['linesIncludeTax', 'lines', 'warnings'],
};

@Injectable()
export class GeminiInvoiceReader implements InvoiceReader {
  readonly providerName = 'gemini';
  private readonly logger = new Logger(GeminiInvoiceReader.name);

  async read(file: InvoiceFileInput): Promise<InvoiceReaderOutput> {
    const model =
      (process.env.INVOICE_AI_MODEL_GEMINI || '').trim() ||
      DEFAULT_GEMINI_INVOICE_MODEL;
    const apiKey = (process.env.GEMINI_API_KEY || '').trim();

    if (!apiKey) {
      this.logger.warn(
        '[GeminiInvoiceReader] Falta la clave de API configurada para el proveedor Gemini.',
      );
      throw new InvoiceReaderError({
        httpStatus: 503,
        code: 'INVOICE_AI_NOT_CONFIGURED',
        publicMessage:
          'El servicio de lectura de facturas con IA no está configurado en este momento. Podés registrar la compra a mano.',
        provider: this.providerName,
        model,
        attempts: 0,
        providerStatus: null,
        providerMessage: null,
        shouldLogScan: true,
      });
    }

    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      model,
    )}:generateContent?key=${encodeURIComponent(apiKey)}`;

    const payload = {
      contents: [
        {
          role: 'user',
          parts: [
            { text: INVOICE_EXTRACTION_PROMPT },
            {
              inlineData: {
                mimeType: file.mimeType,
                data: file.buffer.toString('base64'),
              },
            },
          ],
        },
      ],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS,
        responseMimeType: 'application/json',
        responseSchema: GEMINI_RESPONSE_SCHEMA,
      },
    };

    const startedAt = Date.now();
    let lastError: InvoiceReaderError | null = null;
    let accInputTokens = 0;
    let accOutputTokens = 0;
    let accThoughtsTokens = 0;
    let hasTokenUsage = false;

    const buildTokenFields = () => {
      if (!hasTokenUsage) {
        return {
          inputTokens: null as number | null,
          outputTokens: null as number | null,
          thoughtsTokens: null as number | null,
          totalTokens: null as number | null,
          estimatedCostUsd: null as number | null,
        };
      }
      const totalTokens = accInputTokens + accOutputTokens + accThoughtsTokens;
      const estimatedCostUsd = estimateGeminiCostUsd(
        model,
        accInputTokens,
        accOutputTokens,
        accThoughtsTokens,
      );
      return {
        inputTokens: accInputTokens,
        outputTokens: accOutputTokens,
        thoughtsTokens: accThoughtsTokens,
        totalTokens,
        estimatedCostUsd,
      };
    };

    // 1 intento inicial + 1 solo reintento ante 429 o 5xx (o timeout de red)
    for (let attempt = 1; attempt <= 2; attempt++) {
      const attemptStartedAt = Date.now();
      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);

      try {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });
        clearTimeout(timeoutHandle);

        const attemptDurationMs = Date.now() - attemptStartedAt;
        const durationMs = Date.now() - startedAt;

        if (!res.ok) {
          const errBodyText = await res.text().catch(() => '');
          const providerMessage = sanitizeProviderErrorMessage(errBodyText);
          const isModelNotFound = this.isModelUnavailableError(res.status, errBodyText);

          // Acumular tokens solo si por algún motivo la respuesta de error trajera usageMetadata
          try {
            const parsedErr = JSON.parse(errBodyText);
            if (parsedErr?.usageMetadata) {
              const u = parsedErr.usageMetadata;
              if (u.promptTokenCount != null || u.candidatesTokenCount != null) {
                hasTokenUsage = true;
                accInputTokens += Number(u.promptTokenCount || 0);
                accOutputTokens += Number(u.candidatesTokenCount || 0);
                accThoughtsTokens += Number(u.thoughtsTokenCount || 0);
              }
            }
          } catch {}

          if (isModelNotFound) {
            this.logger.warn(
              `[GeminiInvoiceReader] Modelo no disponible o retirado (HTTP ${res.status}, intento ${attempt}, ${attemptDurationMs}ms, model=${model})${providerMessage ? ` | ${providerMessage}` : ''}`,
            );
            throw new InvoiceReaderError({
              httpStatus: 503,
              code: 'INVOICE_AI_MODEL_UNAVAILABLE',
              publicMessage:
                'El modelo configurado para leer facturas no está disponible en este momento. Podés registrar la compra a mano.',
              provider: this.providerName,
              model,
              ...buildTokenFields(),
              durationMs,
              attempts: attempt,
              providerStatus: res.status,
              providerMessage,
              shouldLogScan: true,
            });
          }

          const retryable = res.status === 429 || (res.status >= 500 && res.status < 600);
          this.logger.warn(
            `[GeminiInvoiceReader] Respuesta HTTP ${res.status} en intento ${attempt} (${attemptDurationMs}ms, model=${model})${providerMessage ? ` | ${providerMessage}` : ''}`,
          );

          if (retryable && attempt === 1) {
            await this.delay(GEMINI_RETRY_DELAY_MS);
            continue;
          }

          throw new InvoiceReaderError({
            httpStatus: 503,
            code: res.status === 429 ? 'INVOICE_AI_RATE_LIMITED' : 'INVOICE_AI_UNAVAILABLE',
            publicMessage:
              'No se pudo leer la factura en este momento. Podés registrar la compra a mano.',
            provider: this.providerName,
            model,
            ...buildTokenFields(),
            durationMs,
            attempts: attempt,
            providerStatus: res.status,
            providerMessage,
            shouldLogScan: true,
          });
        }

        const json: any = await res.json();
        const usage = json?.usageMetadata;
        if (
          usage &&
          (usage.promptTokenCount != null ||
            usage.candidatesTokenCount != null ||
            usage.thoughtsTokenCount != null)
        ) {
          hasTokenUsage = true;
          accInputTokens += Number(usage.promptTokenCount || 0);
          accOutputTokens += Number(usage.candidatesTokenCount || 0);
          accThoughtsTokens += Number(usage.thoughtsTokenCount || 0);
        }

        const tokenFields = buildTokenFields();
        const candidate = json?.candidates?.[0];
        const finishReason = String(candidate?.finishReason || '');

        if (finishReason === 'MAX_TOKENS') {
          this.logger.warn(
            `[GeminiInvoiceReader] Respuesta cortada por MAX_TOKENS en intento ${attempt} (${attemptDurationMs}ms, model=${model}, totalTokens=${tokenFields.totalTokens ?? 'null'}).`,
          );
          throw new InvoiceReaderError({
            httpStatus: 422,
            code: 'INVOICE_AI_TOO_LONG',
            publicMessage:
              'La factura es muy larga. Probá subir solo algunas páginas.',
            provider: this.providerName,
            model,
            ...tokenFields,
            durationMs,
            attempts: attempt,
            providerStatus: res.status,
            providerMessage: 'MAX_TOKENS: Respuesta cortada por límite de tokens de salida.',
            shouldLogScan: true,
          });
        }

        const textPart = (candidate?.content?.parts || [])
          .map((p: any) => (typeof p?.text === 'string' ? p.text : ''))
          .join('')
          .trim();

        if (!textPart) {
          this.logger.warn(
            `[GeminiInvoiceReader] Respuesta vacía del modelo en intento ${attempt} (${attemptDurationMs}ms, model=${model}, finishReason=${finishReason || 'none'}).`,
          );
          throw new InvoiceReaderError({
            httpStatus: 503,
            code: 'INVOICE_AI_EMPTY_RESPONSE',
            publicMessage:
              'No se pudo leer la factura en este momento. Podés registrar la compra a mano.',
            provider: this.providerName,
            model,
            ...tokenFields,
            durationMs,
            attempts: attempt,
            providerStatus: res.status,
            providerMessage: finishReason
              ? `EMPTY_RESPONSE: finishReason=${finishReason}`
              : 'EMPTY_RESPONSE: Sin texto en la respuesta del modelo.',
            shouldLogScan: true,
          });
        }

        let parsed: any;
        try {
          parsed = JSON.parse(textPart);
        } catch {
          this.logger.warn(
            `[GeminiInvoiceReader] JSON incompleto o inválido recibido en intento ${attempt} (${attemptDurationMs}ms, model=${model}, finishReason=${finishReason}).`,
          );
          throw new InvoiceReaderError({
            httpStatus: 422,
            code: 'INVOICE_AI_TOO_LONG',
            publicMessage:
              'La factura es muy larga. Probá subir solo algunas páginas.',
            provider: this.providerName,
            model,
            ...tokenFields,
            durationMs,
            attempts: attempt,
            providerStatus: res.status,
            providerMessage: `INVALID_JSON: finishReason=${finishReason || 'unknown'}`,
            shouldLogScan: true,
          });
        }

        const normalized = this.normalizeRawResult(parsed);
        return {
          provider: this.providerName,
          model,
          data: normalized,
          ...tokenFields,
          durationMs,
          attempts: attempt,
          providerStatus: res.status,
        };
      } catch (err: any) {
        clearTimeout(timeoutHandle);

        if (err instanceof InvoiceReaderError) {
          throw err;
        }

        const attemptDurationMs = Date.now() - attemptStartedAt;
        const durationMs = Date.now() - startedAt;
        const isAbort = err?.name === 'AbortError';
        const errDetail = sanitizeProviderErrorMessage(
          isAbort
            ? `TIMEOUT: Tiempo límite excedido (${GEMINI_TIMEOUT_MS}ms)`
            : `NETWORK_ERROR: ${err?.message || 'Error de conexión'}`,
        );

        this.logger.warn(
          `[GeminiInvoiceReader] Error de red/timeout en intento ${attempt} (${attemptDurationMs}ms, ${isAbort ? 'TIMEOUT' : 'NETWORK'}, model=${model})${errDetail ? ` | ${errDetail}` : ''}`,
        );

        lastError = new InvoiceReaderError({
          httpStatus: 503,
          code: isAbort ? 'INVOICE_AI_TIMEOUT' : 'INVOICE_AI_UNAVAILABLE',
          publicMessage:
            'No se pudo leer la factura en este momento. Podés registrar la compra a mano.',
          provider: this.providerName,
          model,
          ...buildTokenFields(),
          durationMs,
          attempts: attempt,
          providerStatus: null,
          providerMessage: errDetail,
          shouldLogScan: true,
        });

        if (attempt === 1) {
          await this.delay(GEMINI_RETRY_DELAY_MS);
          continue;
        }
      }
    }

    throw (
      lastError ||
      new InvoiceReaderError({
        httpStatus: 503,
        code: 'INVOICE_AI_UNAVAILABLE',
        publicMessage:
          'No se pudo leer la factura en este momento. Podés registrar la compra a mano.',
        provider: this.providerName,
        model,
        ...buildTokenFields(),
        durationMs: Date.now() - startedAt,
        attempts: 2,
        providerStatus: null,
        providerMessage: null,
        shouldLogScan: true,
      })
    );
  }

  private isModelUnavailableError(status: number, bodyText: string): boolean {
    if (status === 404) return true;
    const lower = (bodyText || '').toLowerCase();
    return (
      lower.includes('no longer available') ||
      lower.includes('not found for api version') ||
      lower.includes('is not supported for generatecontent') ||
      lower.includes('model has been deprecated') ||
      lower.includes('model has been retired')
    );
  }

  private normalizeRawResult(raw: any): RawAiInvoiceResult {
    const cleanStr = (v: any): string | null => {
      if (typeof v !== 'string') return null;
      const t = v.trim();
      return t.length > 0 ? t : null;
    };

    const cleanNum = (v: any): number | null => {
      if (v === null || v === undefined || v === '') return null;
      const n = Number(v);
      return Number.isFinite(n) ? n : null;
    };

    const cleanDate = (v: any): string | null => {
      const s = cleanStr(v);
      if (!s) return null;
      return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : null;
    };

    const rawCurrency = cleanStr(raw?.currency)?.toUpperCase() || null;
    const currency: 'NIO' | 'USD' | null =
      rawCurrency === 'NIO' || rawCurrency === 'USD' ? rawCurrency : null;

    const rawLines = Array.isArray(raw?.lines) ? raw.lines : [];
    const lines: RawAiInvoiceLine[] = rawLines.map((item: any) => {
      const conf = cleanStr(item?.confidence)?.toLowerCase();
      const confidence: 'high' | 'medium' | 'low' =
        conf === 'high' || conf === 'medium' || conf === 'low' ? conf : 'medium';
      const qty = cleanNum(item?.quantity);
      return {
        supplierCode: cleanStr(item?.supplierCode),
        barcode: cleanStr(item?.barcode),
        description: cleanStr(item?.description) || 'Ítem sin descripción',
        quantity: qty != null && qty > 0 ? qty : 1,
        unit: cleanStr(item?.unit),
        unitCost: cleanNum(item?.unitCost),
        discountPct: cleanNum(item?.discountPct),
        lineTotal: cleanNum(item?.lineTotal),
        lotNumber: cleanStr(item?.lotNumber),
        expiryDate: cleanDate(item?.expiryDate),
        confidence,
      };
    });

    const warnings: string[] = Array.isArray(raw?.warnings)
      ? raw.warnings
          .filter((w: any) => typeof w === 'string' && w.trim().length > 0)
          .map((w: string) => w.trim())
      : [];

    return {
      supplierName: cleanStr(raw?.supplierName),
      supplierTaxId: cleanStr(raw?.supplierTaxId),
      invoiceNumber: cleanStr(raw?.invoiceNumber),
      invoiceDate: cleanDate(raw?.invoiceDate),
      currency,
      subtotal: cleanNum(raw?.subtotal),
      tax: cleanNum(raw?.tax),
      taxRate: cleanNum(raw?.taxRate),
      linesIncludeTax: Boolean(raw?.linesIncludeTax),
      total: cleanNum(raw?.total),
      lines,
      warnings,
    };
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
