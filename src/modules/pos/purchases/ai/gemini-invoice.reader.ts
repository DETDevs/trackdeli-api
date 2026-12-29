import { Injectable, Logger } from '@nestjs/common';
import {
  DEFAULT_GEMINI_INVOICE_MODEL,
  DEFAULT_INVOICE_AI_RETRY_DELAYS_MS,
  DEFAULT_INVOICE_AI_TOTAL_BUDGET_MS,
  estimateGeminiCostUsd,
  extractProviderReason,
  InvoiceAiAttemptDetail,
  InvoiceFileInput,
  InvoiceReader,
  InvoiceReaderError,
  InvoiceReaderOutput,
  RawAiInvoiceLine,
  RawAiInvoiceResult,
  RawDetectedPackaging,
  RawDetectedPackagingLevel,
  resolveGeminiBaseUrl,
  sanitizeProviderErrorMessage,
} from './invoice-reader.interface';

const GEMINI_MAX_ATTEMPT_TIMEOUT_MS = 60_000;
const GEMINI_MIN_REMAINING_BUDGET_MS = 8_000;
const GEMINI_MAX_OUTPUT_TOKENS = 65_536;
const GEMINI_MAX_PRIMARY_ATTEMPTS = 3;
const GEMINI_MAX_FALLBACK_ATTEMPTS = 2;
const GEMINI_FALLBACK_RETRY_DELAY_MS = 3_000;
const GEMINI_MAX_TOTAL_ATTEMPTS = 5;
const GEMINI_MAX_RETRY_AFTER_SEC = 10;

const RETRYABLE_HTTP_STATUSES = new Set([429, 500, 502, 503, 504]);
const NON_RETRYABLE_CONFIG_STATUSES = new Set([400, 401, 402, 403]);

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
  '   - discountPct (por línea): el porcentaje numérico de descuento de esa línea si existe columna de descuento (ejemplo: 45 para 45%, 10 para 10%); null si no tiene descuento.',
  '   - discountAmount (por línea): el monto de descuento de esa línea si figura en monto fijo; null si no figura.',
  '   - taxExempt (por línea): true SOLO si la línea indica explícitamente que está exenta de IVA (por ejemplo "E", "EXENTO", "0%", "NO GRAVADO"); false o null en caso contrario.',
  '   - lineTotal: el total impreso de esa línea.',
  '   - discountAmount y discountPct (en cabecera): el descuento general al pie de la factura (en monto y/o porcentaje) que efectivamente se resta del subtotal. NUNCA pongas aquí condiciones de pronto pago (por ejemplo "5% por pronto pago a 15 días").',
  '   - promptPaymentNotice (en cabecera): si la factura menciona un descuento o condición por pronto pago, transcribí brevemente esa frase (ejemplo: "5 % por pronto pago a 15 días"); si no existe, null.',
  '   - taxRate: la tasa de impuesto en formato decimal si aparece o es evidente (ejemplo: 0.15 para IVA 15%); null si está exento o no figura.',
  '   - linesIncludeTax: true si la columna lineTotal de cada línea YA incluye el IVA (por ejemplo, la suma de lineTotal coincide con total y el IVA está incluido dentro de cada línea); false si lineTotal es antes de IVA y el IVA se suma al subtotal al pie de la factura.',
  '9. Unidades y cantidades: respetá exactamente la cantidad numérica impresa y la unidad impresa (por ejemplo "Cien", "C/u", "Caja", "Doc", "Gal"). NO multipliqués la cantidad por 100 cuando la unidad sea "Cien".',
  '9b. Empaque detectado (detectedPackaging, opcional): SOLO cuando la descripción o la unidad indiquen explícitamente un empaque comercial con contenido o niveles (por ejemplo "TAB X100", "4X10", "4 BLIS X 10", "20 SOBRES X 4", "CJA X 24"), informalo en detectedPackaging (máximo 2 niveles: envase externo y, si existe, envase intermedio; totalBaseUnits = unidades base por envase; pricingBasis = "PACK" si el precio impreso parece ser por empaque, "BASE_UNIT" si es por unidad base, o "UNKNOWN"). NUNCA tomés como empaque medidas ni especificaciones del producto (mm, cm, m, pulgadas/plg/", roscas M3/M10, rangos como 3-16MM, fracciones como 1/2, mg, ml, g, kg, oz, V, W, A, HP, códigos de modelo) ni la cantidad de piezas de un juego/set/kit (ej. "JUEGO DE MACHUELOS M3-M10 6 PCS" o "SET 12 PIEZAS" es 1 juego, NO un empaque de 6 o 12; devolvé null). NUNCA cambiés quantity ni unitCost impresos por esto. Si no hay señal clara de empaque, devolvé null.',
  '10. Código de proveedor y código de barras: poné el código del artículo en supplierCode. Si además ese código es un código de barras estándar (8 a 14 dígitos numéricos), ponelo también en barcode.',
  '11. Fechas (invoiceDate, expiryDate): formato "YYYY-MM-DD" o null.',
  '12. Lote y vencimiento (lotNumber, expiryDate): devolvelos solo si están impresos para esa línea; si no, null.',
].join('\n');

const MULTI_PAGE_EXTRACTION_ADDENDUM = [
  '13. Las páginas adjuntas son partes consecutivas de UNA sola factura, en orden.',
  '14. Los datos del proveedor, el número de factura, la fecha y el total pueden estar en páginas distintas; consolidalos en una sola cabecera.',
  '15. Mantené los renglones que realmente aparezcan repetidos dentro de la factura (regla 4), pero si un mismo renglón aparece solapado o repetido en el borde entre dos fotos consecutivas, o partido entre dos páginas, devolvelo una sola vez completo.',
  '16. Algunas fotos pueden estar giradas o inclinadas; leelas igual.',
  '17. No inventes renglones ni datos que no se vean claramente.',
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
    discountAmount: { type: 'NUMBER', nullable: true },
    discountPct: { type: 'NUMBER', nullable: true },
    promptPaymentNotice: { type: 'STRING', nullable: true },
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
          discountAmount: { type: 'NUMBER', nullable: true },
          taxExempt: { type: 'BOOLEAN', nullable: true },
          lineTotal: { type: 'NUMBER', nullable: true },
          lotNumber: { type: 'STRING', nullable: true },
          expiryDate: { type: 'STRING', nullable: true },
          confidence: { type: 'STRING', enum: ['high', 'medium', 'low'] },
          detectedPackaging: {
            type: 'OBJECT',
            nullable: true,
            properties: {
              outerUnit: { type: 'STRING', nullable: true },
              levels: {
                type: 'ARRAY',
                items: {
                  type: 'OBJECT',
                  properties: {
                    label: { type: 'STRING' },
                    qty: { type: 'NUMBER' },
                  },
                  required: ['label', 'qty'],
                },
              },
              totalBaseUnits: { type: 'NUMBER', nullable: true },
              pricingBasis: {
                type: 'STRING',
                enum: ['PACK', 'BASE_UNIT', 'UNKNOWN'],
              },
            },
          },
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

  async read(files: InvoiceFileInput[]): Promise<InvoiceReaderOutput> {
    const primaryModel =
      (process.env.INVOICE_AI_MODEL_GEMINI || '').trim() ||
      DEFAULT_GEMINI_INVOICE_MODEL;
    const rawFallback = (process.env.INVOICE_AI_MODEL_GEMINI_FALLBACK || '').trim();
    const fallbackModel =
      rawFallback && rawFallback !== primaryModel ? rawFallback : null;
    const apiKey = (process.env.GEMINI_API_KEY || '').trim();

    if (!Array.isArray(files) || files.length === 0) {
      throw new InvoiceReaderError({
        httpStatus: 503,
        code: 'INVOICE_AI_UNAVAILABLE',
        publicMessage:
          'No se pudo leer la factura en este momento. Podés registrar la compra a mano.',
        provider: this.providerName,
        model: primaryModel,
        attempts: 0,
        providerStatus: null,
        providerReason: null,
        providerMessage: 'EMPTY_FILES_INPUT',
        retryable: false,
        attemptsDetail: [],
        shouldLogScan: false,
      });
    }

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
        model: primaryModel,
        attempts: 0,
        providerStatus: null,
        providerReason: null,
        providerMessage: null,
        retryable: false,
        attemptsDetail: [],
        shouldLogScan: true,
      });
    }

    const baseUrl = resolveGeminiBaseUrl();
    const retryDelaysMs = this.parseRetryDelaysMs(
      process.env.INVOICE_AI_RETRY_DELAYS_MS,
    );
    const totalBudgetMs = this.parseTotalBudgetMs(
      process.env.INVOICE_AI_TOTAL_BUDGET_MS,
    );

    const isMultiFile = files.length > 1;
    const promptText = isMultiFile
      ? `${INVOICE_EXTRACTION_PROMPT}\n${MULTI_PAGE_EXTRACTION_ADDENDUM}`
      : INVOICE_EXTRACTION_PROMPT;

    const parts: Array<
      { text: string } | { inlineData: { mimeType: string; data: string } }
    > = [{ text: promptText }];

    if (!isMultiFile) {
      parts.push({
        inlineData: {
          mimeType: files[0].mimeType,
          data: files[0].buffer.toString('base64'),
        },
      });
    } else {
      const totalFiles = files.length;
      for (let idx = 0; idx < totalFiles; idx++) {
        parts.push({ text: `Página ${idx + 1} de ${totalFiles}` });
        parts.push({
          inlineData: {
            mimeType: files[idx].mimeType,
            data: files[idx].buffer.toString('base64'),
          },
        });
      }
    }

    const payloadBody = JSON.stringify({
      contents: [
        {
          role: 'user',
          parts,
        },
      ],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS,
        responseMimeType: 'application/json',
        responseSchema: GEMINI_RESPONSE_SCHEMA,
      },
    });

    const startedAt = Date.now();
    const attemptsDetail: InvoiceAiAttemptDetail[] = [];
    let totalAttempts = 0;
    let lastError: InvoiceReaderError | null = null;
    let lastModelTried = primaryModel;

    let accInputTokens = 0;
    let accOutputTokens = 0;
    let accThoughtsTokens = 0;
    let hasTokenUsage = false;

    const buildTokenFields = (modelForCost: string) => {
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
        modelForCost,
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

    const getRemainingBudgetMs = () => totalBudgetMs - (Date.now() - startedAt);

    // Plan de modelos: hasta 3 intentos en principal y, si se agota o da 404 y existe respaldo,
    // hasta 2 intentos en el modelo de respaldo (máx. 5 intentos totales).
    const modelStages: Array<{
      model: string;
      maxAttempts: number;
      isFallback: boolean;
    }> = [
      {
        model: primaryModel,
        maxAttempts: GEMINI_MAX_PRIMARY_ATTEMPTS,
        isFallback: false,
      },
    ];
    if (fallbackModel) {
      modelStages.push({
        model: fallbackModel,
        maxAttempts: GEMINI_MAX_FALLBACK_ATTEMPTS,
        isFallback: true,
      });
    }

    for (let stageIdx = 0; stageIdx < modelStages.length; stageIdx++) {
      const stage = modelStages[stageIdx];
      const hasNextStage = stageIdx < modelStages.length - 1;
      const model = stage.model;
      const endpoint = `${baseUrl}/v1beta/models/${encodeURIComponent(
        model,
      )}:generateContent?key=${encodeURIComponent(apiKey)}`;

      for (let stageAttempt = 1; stageAttempt <= stage.maxAttempts; stageAttempt++) {
        if (totalAttempts >= GEMINI_MAX_TOTAL_ATTEMPTS) {
          break;
        }

        const remainingBeforeAttempt = getRemainingBudgetMs();
        if (
          totalAttempts > 0 &&
          remainingBeforeAttempt < GEMINI_MIN_REMAINING_BUDGET_MS
        ) {
          this.logger.warn(
            `[GeminiInvoiceReader] Presupuesto insuficiente (${remainingBeforeAttempt}ms < ${GEMINI_MIN_REMAINING_BUDGET_MS}ms); se detienen reintentos (model=${model}).`,
          );
          stageIdx = modelStages.length; // detener también respaldo
          break;
        }

        const attemptTimeoutMs = Math.max(
          1_000,
          Math.min(GEMINI_MAX_ATTEMPT_TIMEOUT_MS, remainingBeforeAttempt),
        );

        totalAttempts += 1;
        lastModelTried = model;
        const attemptStartedAt = Date.now();
        const controller = new AbortController();
        const timeoutHandle = setTimeout(() => controller.abort(), attemptTimeoutMs);

        try {
          const res = await fetch(endpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: payloadBody,
            signal: controller.signal,
          });
          clearTimeout(timeoutHandle);

          const attemptDurationMs = Date.now() - attemptStartedAt;
          const durationMs = Date.now() - startedAt;
          attemptsDetail.push({
            model,
            status: res.status,
            durationMs: attemptDurationMs,
          });

          if (!res.ok) {
            const errBodyText = await res.text().catch(() => '');
            const providerMessage = sanitizeProviderErrorMessage(errBodyText);
            const providerReason = extractProviderReason(errBodyText);

            // Acumular tokens solo si el error trajera usageMetadata
            try {
              const parsedErr = JSON.parse(errBodyText);
              const u = parsedErr?.usageMetadata;
              if (u && (u.promptTokenCount != null || u.candidatesTokenCount != null)) {
                hasTokenUsage = true;
                accInputTokens += Number(u.promptTokenCount || 0);
                accOutputTokens += Number(u.candidatesTokenCount || 0);
                accThoughtsTokens += Number(u.thoughtsTokenCount || 0);
              }
            } catch {}

            // 1. 404 / modelo retirado: no reintentar el mismo modelo; pasar directo al respaldo si existe
            if (this.isModelUnavailableError(res.status, errBodyText)) {
              this.logger.warn(
                `[GeminiInvoiceReader] Modelo no disponible o retirado (HTTP ${res.status}, intento ${totalAttempts}, ${attemptDurationMs}ms, model=${model})${providerMessage ? ` | ${providerMessage}` : ''}`,
              );
              lastError = new InvoiceReaderError({
                httpStatus: 503,
                code: 'INVOICE_AI_MODEL_UNAVAILABLE',
                publicMessage:
                  'El modelo configurado para leer facturas no está disponible en este momento. Podés registrar la compra a mano.',
                provider: this.providerName,
                model,
                ...buildTokenFields(model),
                durationMs,
                attempts: totalAttempts,
                providerStatus: res.status,
                providerReason: providerReason || 'NOT_FOUND',
                providerMessage,
                retryable: false,
                attemptsDetail: [...attemptsDetail],
                shouldLogScan: true,
              });

              if (hasNextStage) {
                break; // pasar directo al modelo de respaldo sin reintentar el principal
              }
              throw lastError;
            }

            // 2. 400, 401, 402, 403: fallo de configuración/saldo -> 1 intento, sin reintentos ni respaldo
            if (NON_RETRYABLE_CONFIG_STATUSES.has(res.status)) {
              this.logger.warn(
                `[GeminiInvoiceReader] Error de configuración/saldo HTTP ${res.status} en intento ${totalAttempts} (${attemptDurationMs}ms, model=${model})${providerMessage ? ` | ${providerMessage}` : ''}`,
              );
              throw new InvoiceReaderError({
                httpStatus: 503,
                code: 'INVOICE_AI_NOT_CONFIGURED',
                publicMessage:
                  'El servicio de lectura de facturas con IA no está disponible por un problema de configuración. Podés registrar la compra a mano.',
                provider: this.providerName,
                model,
                ...buildTokenFields(model),
                durationMs,
                attempts: totalAttempts,
                providerStatus: res.status,
                providerReason,
                providerMessage,
                retryable: false,
                attemptsDetail: [...attemptsDetail],
                shouldLogScan: true,
              });
            }

            // 3. 429, 500, 502, 503, 504 -> reintentables
            const isRetryableStatus = RETRYABLE_HTTP_STATUSES.has(res.status);
            this.logger.warn(
              `[GeminiInvoiceReader] Respuesta HTTP ${res.status} en intento ${totalAttempts} (${attemptDurationMs}ms, model=${model})${providerMessage ? ` | ${providerMessage}` : ''}`,
            );

            const mappedCode =
              res.status === 429
                ? 'INVOICE_AI_RATE_LIMITED'
                : 'INVOICE_AI_UNAVAILABLE';

            lastError = new InvoiceReaderError({
              httpStatus: 503,
              code: mappedCode,
              publicMessage:
                'No se pudo leer la factura en este momento. Podés registrar la compra a mano.',
              provider: this.providerName,
              model,
              ...buildTokenFields(model),
              durationMs,
              attempts: totalAttempts,
              providerStatus: res.status,
              providerReason,
              providerMessage,
              retryable: true,
              attemptsDetail: [...attemptsDetail],
              shouldLogScan: true,
            });

            if (!isRetryableStatus) {
              throw lastError;
            }

            // En 429 respetar Retry-After <= 10s; si es > 10s no esperar y fallar con RATE_LIMITED
            let customWaitMs: number | null = null;
            if (res.status === 429) {
              const retryAfterSec = this.parseRetryAfterSeconds(
                res.headers?.get?.('retry-after'),
              );
              if (retryAfterSec !== null) {
                if (retryAfterSec > GEMINI_MAX_RETRY_AFTER_SEC) {
                  this.logger.warn(
                    `[GeminiInvoiceReader] 429 con Retry-After=${retryAfterSec}s (> ${GEMINI_MAX_RETRY_AFTER_SEC}s); falla inmediato sin esperar.`,
                  );
                  throw lastError;
                }
                customWaitMs = Math.max(0, Math.round(retryAfterSec * 1000));
              }
            }

            const hasMoreInStage =
              stageAttempt < stage.maxAttempts &&
              totalAttempts < GEMINI_MAX_TOTAL_ATTEMPTS;

            if (hasMoreInStage) {
              const waitMs =
                customWaitMs !== null
                  ? customWaitMs
                  : stage.isFallback
                    ? GEMINI_FALLBACK_RETRY_DELAY_MS
                    : this.applyJitter(
                        retryDelaysMs[
                          Math.min(stageAttempt - 1, retryDelaysMs.length - 1)
                        ],
                      );

              if (getRemainingBudgetMs() - waitMs < GEMINI_MIN_REMAINING_BUDGET_MS) {
                this.logger.warn(
                  `[GeminiInvoiceReader] Presupuesto insuficiente tras espera (${waitMs}ms); se abortan más intentos.`,
                );
                stageIdx = modelStages.length;
                break;
              }
              await this.delay(waitMs);
              continue;
            }

            // Sin más intentos en esta etapa: pasar al respaldo si hay (y cabe en el presupuesto)
            break;
          }

          // Respuesta HTTP 200 OK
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

          const tokenFields = buildTokenFields(model);
          const candidate = json?.candidates?.[0];
          const finishReason = String(candidate?.finishReason || '');

          if (finishReason === 'MAX_TOKENS') {
            this.logger.warn(
              `[GeminiInvoiceReader] Respuesta cortada por MAX_TOKENS en intento ${totalAttempts} (${attemptDurationMs}ms, model=${model}, totalTokens=${tokenFields.totalTokens ?? 'null'}).`,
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
              attempts: totalAttempts,
              providerStatus: res.status,
              providerReason: 'MAX_TOKENS',
              providerMessage:
                'MAX_TOKENS: Respuesta cortada por límite de tokens de salida.',
              retryable: false,
              attemptsDetail: [...attemptsDetail],
              shouldLogScan: true,
            });
          }

          const textPart = (candidate?.content?.parts || [])
            .map((p: any) => (typeof p?.text === 'string' ? p.text : ''))
            .join('')
            .trim();

          if (!textPart) {
            this.logger.warn(
              `[GeminiInvoiceReader] Respuesta vacía del modelo en intento ${totalAttempts} (${attemptDurationMs}ms, model=${model}, finishReason=${finishReason || 'none'}).`,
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
              attempts: totalAttempts,
              providerStatus: res.status,
              providerReason: null,
              providerMessage: finishReason
                ? `EMPTY_RESPONSE: finishReason=${finishReason}`
                : 'EMPTY_RESPONSE: Sin texto en la respuesta del modelo.',
              retryable: true,
              attemptsDetail: [...attemptsDetail],
              shouldLogScan: true,
            });
          }

          let parsed: any;
          try {
            parsed = JSON.parse(textPart);
          } catch {
            this.logger.warn(
              `[GeminiInvoiceReader] JSON incompleto o inválido recibido en intento ${totalAttempts} (${attemptDurationMs}ms, model=${model}, finishReason=${finishReason}).`,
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
              attempts: totalAttempts,
              providerStatus: res.status,
              providerReason: null,
              providerMessage: `INVALID_JSON: finishReason=${finishReason || 'unknown'}`,
              retryable: false,
              attemptsDetail: [...attemptsDetail],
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
            attempts: totalAttempts,
            providerStatus: res.status,
            attemptsDetail: [...attemptsDetail],
          };
        } catch (err: any) {
          clearTimeout(timeoutHandle);

          if (err instanceof InvoiceReaderError) {
            throw err;
          }

          const attemptDurationMs = Date.now() - attemptStartedAt;
          const durationMs = Date.now() - startedAt;
          const isAbort = err?.name === 'AbortError';
          attemptsDetail.push({
            model,
            status: isAbort ? 'TIMEOUT' : 'NETWORK_ERROR',
            durationMs: attemptDurationMs,
          });

          const errDetail = sanitizeProviderErrorMessage(
            isAbort
              ? `TIMEOUT: Tiempo límite excedido (${attemptTimeoutMs}ms)`
              : `NETWORK_ERROR: ${err?.message || 'Error de conexión'}`,
          );

          this.logger.warn(
            `[GeminiInvoiceReader] Error de red/timeout en intento ${totalAttempts} (${attemptDurationMs}ms, ${isAbort ? 'TIMEOUT' : 'NETWORK'}, model=${model})${errDetail ? ` | ${errDetail}` : ''}`,
          );

          lastError = new InvoiceReaderError({
            httpStatus: 503,
            code: isAbort ? 'INVOICE_AI_TIMEOUT' : 'INVOICE_AI_UNAVAILABLE',
            publicMessage:
              'No se pudo leer la factura en este momento. Podés registrar la compra a mano.',
            provider: this.providerName,
            model,
            ...buildTokenFields(model),
            durationMs,
            attempts: totalAttempts,
            providerStatus: null,
            providerReason: null,
            providerMessage: errDetail,
            retryable: true,
            attemptsDetail: [...attemptsDetail],
            shouldLogScan: true,
          });

          const hasMoreInStage =
            stageAttempt < stage.maxAttempts &&
            totalAttempts < GEMINI_MAX_TOTAL_ATTEMPTS;

          if (hasMoreInStage) {
            const waitMs = stage.isFallback
              ? GEMINI_FALLBACK_RETRY_DELAY_MS
              : this.applyJitter(
                  retryDelaysMs[
                    Math.min(stageAttempt - 1, retryDelaysMs.length - 1)
                  ],
                );
            if (getRemainingBudgetMs() - waitMs < GEMINI_MIN_REMAINING_BUDGET_MS) {
              stageIdx = modelStages.length;
              break;
            }
            await this.delay(waitMs);
            continue;
          }

          break;
        }
      }
    }

    if (lastError) {
      throw new InvoiceReaderError({
        httpStatus: lastError.httpStatus,
        code: lastError.code,
        publicMessage: lastError.publicMessage,
        provider: this.providerName,
        model: lastModelTried,
        ...buildTokenFields(lastModelTried),
        durationMs: Date.now() - startedAt,
        attempts: totalAttempts,
        providerStatus: lastError.providerStatus,
        providerReason: lastError.providerReason,
        providerMessage: lastError.providerMessage,
        retryable: lastError.retryable,
        attemptsDetail: [...attemptsDetail],
        shouldLogScan: true,
      });
    }

    throw new InvoiceReaderError({
      httpStatus: 503,
      code: 'INVOICE_AI_UNAVAILABLE',
      publicMessage:
        'No se pudo leer la factura en este momento. Podés registrar la compra a mano.',
      provider: this.providerName,
      model: lastModelTried,
      ...buildTokenFields(lastModelTried),
      durationMs: Date.now() - startedAt,
      attempts: totalAttempts,
      providerStatus: null,
      providerReason: null,
      providerMessage: null,
      retryable: true,
      attemptsDetail: [...attemptsDetail],
      shouldLogScan: true,
    });
  }

  private parseRetryDelaysMs(raw: string | undefined): number[] {
    if (!raw || !raw.trim()) return [...DEFAULT_INVOICE_AI_RETRY_DELAYS_MS];
    const parsed = raw
      .split(',')
      .map((part) => parseInt(part.trim(), 10))
      .filter((n) => Number.isFinite(n) && n >= 0);
    return parsed.length > 0 ? parsed : [...DEFAULT_INVOICE_AI_RETRY_DELAYS_MS];
  }

  private parseTotalBudgetMs(raw: string | undefined): number {
    if (!raw || !raw.trim()) return DEFAULT_INVOICE_AI_TOTAL_BUDGET_MS;
    const n = parseInt(raw.trim(), 10);
    return Number.isFinite(n) && n >= 1_000 ? n : DEFAULT_INVOICE_AI_TOTAL_BUDGET_MS;
  }

  private applyJitter(baseMs: number): number {
    if (baseMs <= 0) return 0;
    const factor = 0.8 + Math.random() * 0.4; // ±20%
    return Math.round(baseMs * factor);
  }

  private parseRetryAfterSeconds(raw: string | null | undefined): number | null {
    if (!raw) return null;
    const trimmed = String(raw).trim();
    if (!trimmed) return null;
    const asNumber = Number(trimmed);
    if (Number.isFinite(asNumber) && asNumber >= 0) {
      return asNumber;
    }
    const asDate = Date.parse(trimmed);
    if (Number.isFinite(asDate)) {
      return Math.max(0, (asDate - Date.now()) / 1000);
    }
    return null;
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

    const cleanDetectedPackaging = (v: any): RawDetectedPackaging | null => {
      if (!v || typeof v !== 'object') return null;
      const outerUnit = cleanStr(v.outerUnit);
      const rawLevels = Array.isArray(v.levels) ? v.levels.slice(0, 2) : [];
      const levels: RawDetectedPackagingLevel[] = [];
      for (const lvl of rawLevels) {
        const label = cleanStr(lvl?.label);
        const qty = cleanNum(lvl?.qty);
        if (label && qty != null && qty > 0 && qty <= 10_000) {
          levels.push({ label: label.slice(0, 60), qty });
        }
      }
      const totalBaseUnitsRaw = cleanNum(v.totalBaseUnits);
      const totalBaseUnits =
        totalBaseUnitsRaw != null && totalBaseUnitsRaw > 0 && totalBaseUnitsRaw <= 100_000
          ? totalBaseUnitsRaw
          : null;
      const basisRaw = cleanStr(v.pricingBasis)?.toUpperCase();
      const pricingBasis: 'PACK' | 'BASE_UNIT' | 'UNKNOWN' =
        basisRaw === 'PACK' || basisRaw === 'BASE_UNIT' ? basisRaw : 'UNKNOWN';

      if (!outerUnit && levels.length === 0 && totalBaseUnits == null) {
        return null;
      }
      return {
        outerUnit: outerUnit ? outerUnit.slice(0, 60) : null,
        levels,
        totalBaseUnits,
        pricingBasis,
      };
    };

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
        discountAmount: cleanNum(item?.discountAmount),
        taxExempt:
          item?.taxExempt === true ? true : item?.taxExempt === false ? false : null,
        lineTotal: cleanNum(item?.lineTotal),
        lotNumber: cleanStr(item?.lotNumber),
        expiryDate: cleanDate(item?.expiryDate),
        confidence,
        detectedPackaging: cleanDetectedPackaging(item?.detectedPackaging),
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
      discountAmount: cleanNum(raw?.discountAmount),
      discountPct: cleanNum(raw?.discountPct),
      promptPaymentNotice: cleanStr(raw?.promptPaymentNotice),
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
