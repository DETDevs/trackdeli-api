import {
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../../../prisma/prisma.service';
import {
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
  getEndOfDayInTimezone,
  getStartOfDayInTimezone,
} from '../../../../common/utils/date.util';
import { PurchasesService } from '../purchases.service';
import {
  DEFAULT_INVOICE_AI_PROVIDER,
  InvoiceReader,
  InvoiceReaderError,
} from './invoice-reader.interface';
import { GeminiInvoiceReader } from './gemini-invoice.reader';
import { ClaudeInvoiceReader } from './claude-invoice.reader';
import {
  UploadedInvoiceFilesMap,
  validateInvoiceFiles,
} from './invoice-file.util';
import {
  CatalogProductItem,
  INVOICE_MATCH_MAX_PRODUCTS,
  LearnedCodeEntry,
  matchInvoiceLinesWithCatalog,
  matchSupplierFromCatalog,
  resolveInvoiceCostsAndChecks,
  round2,
  round4,
  SupplierLastCostInfo,
  SupplierPackagingHistoryEntry,
} from './invoice-matcher.util';
import { normalizeStoredPackagingLevels } from './invoice-packaging.util';
import {
  computeUnitCostWithoutTax,
  detectInvoiceTaxInclusion,
  InvoiceTaxDetection,
} from './invoice-tax.util';
import {
  buildSuspectLinesForMismatch,
  checkInvoiceLine,
} from './invoice-line-check.util';
import { RematchInvoiceDto } from '../dto/rematch-invoice.dto';
import { distributeAmountLargestRemainder } from '../purchase-financials.util';

@Injectable()
export class InvoiceScanService {
  private readonly logger = new Logger(InvoiceScanService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly purchasesService: PurchasesService,
    private readonly geminiReader: GeminiInvoiceReader,
    private readonly claudeReader: ClaudeInvoiceReader,
  ) {}

  private resolveProvider(): InvoiceReader {
    const configured = (
      process.env.INVOICE_AI_PROVIDER || DEFAULT_INVOICE_AI_PROVIDER
    )
      .trim()
      .toLowerCase();

    if (configured === 'claude') {
      return this.claudeReader;
    }
    return this.geminiReader;
  }

  async scanInvoice(
    uploadedFiles:
      | Express.Multer.File
      | Express.Multer.File[]
      | UploadedInvoiceFilesMap
      | undefined,
    businessId: string,
    userId: string,
    requestedSupplierId?: string,
    options?: { supplierScoped?: boolean },
  ) {
    // 1. Verificar estado del negocio e interruptor antes de procesar
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        id: true,
        currency: true,
        tracksBatches: true,
        defaultMarkupPct: true,
        aiInvoiceScanEnabled: true,
        aiInvoiceScanDailyLimit: true,
      },
    });

    if (!business) {
      throw new NotFoundException('Negocio no encontrado.');
    }

    if (!business.aiInvoiceScanEnabled) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'INVOICE_AI_DISABLED',
        message:
          'La lectura de facturas con IA no está activada para este negocio.',
      });
    }

    // 2. Validar 1 archivo (`file`) o hasta 6 archivos ordenados (`files`) en memoria
    // (tipo por magic bytes, <= 10 MB c/u, <= 12 MB totales, PDF <= 5 págs., <= 10 págs. totales).
    // Cualquier rechazo aquí NO consume el límite diario.
    const validatedBatch = validateInvoiceFiles(uploadedFiles);

    // 3. Verificar límite diario en zona horaria America/Managua contando SOLO lecturas con status = 'OK'
    const dailyLimit = Math.max(1, Number(business.aiInvoiceScanDailyLimit || 30));
    const todayManagua = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    const dayStartUtc = getStartOfDayInTimezone(todayManagua, DEFAULT_BUSINESS_TIMEZONE);
    const dayEndUtc = getEndOfDayInTimezone(todayManagua, DEFAULT_BUSINESS_TIMEZONE);

    const usedToday = await this.prisma.aiInvoiceScan.count({
      where: {
        businessId,
        status: 'OK',
        createdAt: {
          gte: dayStartUtc,
          lte: dayEndUtc,
        },
      },
    });

    if (usedToday >= dailyLimit) {
      throw new HttpException(
        {
          statusCode: HttpStatus.TOO_MANY_REQUESTS,
          error: 'Too Many Requests',
          code: 'INVOICE_AI_LIMIT_REACHED',
          message: 'Llegaste al límite de lecturas de facturas de hoy.',
          dailyLimit,
          usedToday,
        },
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }

    // 4. Llamar al proveedor de IA configurado (en memoria; nunca se guarda el archivo ni su contenido)
    const reader = this.resolveProvider();
    const callStartedAt = Date.now();
    let readerOutput;

    try {
      readerOutput = await reader.read(
        validatedBatch.files.map((f) => ({
          buffer: f.buffer,
          mimeType: f.mimeType,
          detectedPages: f.detectedPages,
        })),
      );
    } catch (err: any) {
      if (err instanceof InvoiceReaderError) {
        const errorCode = err.code.slice(0, 60);
        let savedScanId: string | undefined;

        if (err.shouldLogScan) {
          const savedErr = await this.prisma.aiInvoiceScan
            .create({
              data: {
                businessId,
                userId,
                provider: err.provider,
                model: err.model,
                pages: validatedBatch.totalPages,
                inputTokens: err.inputTokens,
                outputTokens: err.outputTokens,
                thoughtsTokens: err.thoughtsTokens,
                totalTokens: err.totalTokens,
                estimatedCostUsd:
                  err.estimatedCostUsd != null
                    ? new Prisma.Decimal(err.estimatedCostUsd.toFixed(6))
                    : null,
                durationMs: err.durationMs,
                attempts: err.attempts,
                providerStatus: err.providerStatus,
                providerMessage: err.providerMessage
                  ? err.providerMessage.slice(0, 300)
                  : null,
                status: 'ERROR',
                errorCode,
              },
              select: { id: true },
            })
            .catch((logErr: any) => {
              this.logger.warn(
                `[InvoiceScanService] No se pudo registrar escaneo con error: ${logErr?.message || logErr}`,
              );
              return null;
            });

          if (savedErr?.id) {
            savedScanId = savedErr.id;
          }
        }

        this.logger.log(
          JSON.stringify({
            event: 'ai_invoice_scan',
            businessId,
            scanId: savedScanId ?? null,
            status: 'ERROR',
            errorCode,
            filesCount: validatedBatch.filesCount,
            pages: validatedBatch.totalPages,
            totalBytes: validatedBatch.totalBytes,
            durationMs: err.durationMs,
            totalTokens: err.totalTokens,
            estimatedCostUsd: err.estimatedCostUsd,
            attempts: err.attempts,
            providerStatus: err.providerStatus,
            attemptsDetail: err.attemptsDetail,
          }),
        );

        // 422 (INVOICE_AI_TOO_LONG) queda exactamente igual que antes
        if (err.httpStatus === 422) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: err.code,
            message: err.publicMessage,
          });
        }

        // 382k (#4): referencia y metadatos seguros (nunca incluir providerMessage)
        throw new ServiceUnavailableException({
          statusCode: 503,
          error: 'Service Unavailable',
          code: err.code,
          message: err.publicMessage,
          ...(savedScanId ? { scanId: savedScanId } : {}),
          providerStatus: err.providerStatus,
          providerReason: err.providerReason,
          attempts: err.attempts,
          retryable: err.retryable,
        });
      }

      const fallbackDurationMs = Date.now() - callStartedAt;
      const savedFallback = await this.prisma.aiInvoiceScan
        .create({
          data: {
            businessId,
            userId,
            provider: reader.providerName,
            model: (process.env.INVOICE_AI_MODEL_GEMINI || 'gemini-2.5-flash').trim(),
            pages: validatedBatch.totalPages,
            inputTokens: null,
            outputTokens: null,
            thoughtsTokens: null,
            totalTokens: null,
            estimatedCostUsd: null,
            durationMs: fallbackDurationMs,
            attempts: 1,
            providerStatus: null,
            providerMessage: null,
            status: 'ERROR',
            errorCode: 'INVOICE_AI_UNAVAILABLE',
          },
          select: { id: true },
        })
        .catch(() => null);

      this.logger.log(
        JSON.stringify({
          event: 'ai_invoice_scan',
          businessId,
          scanId: savedFallback?.id ?? null,
          status: 'ERROR',
          errorCode: 'INVOICE_AI_UNAVAILABLE',
          filesCount: validatedBatch.filesCount,
          pages: validatedBatch.totalPages,
          totalBytes: validatedBatch.totalBytes,
          durationMs: fallbackDurationMs,
          totalTokens: null,
          estimatedCostUsd: null,
          attempts: 1,
          providerStatus: null,
          attemptsDetail: [],
        }),
      );

      throw new ServiceUnavailableException({
        statusCode: 503,
        error: 'Service Unavailable',
        code: 'INVOICE_AI_UNAVAILABLE',
        message:
          'No se pudo leer la factura en este momento. Podés registrar la compra a mano.',
        ...(savedFallback?.id ? { scanId: savedFallback.id } : {}),
        providerStatus: null,
        providerReason: null,
        attempts: 1,
        retryable: true,
      });
    }

    // 5. Registrar metadatos del escaneo exitoso (sin contenido de la factura)
    const scanRecord = await this.prisma.aiInvoiceScan.create({
      data: {
        businessId,
        userId,
        provider: readerOutput.provider,
        model: readerOutput.model,
        pages: validatedBatch.totalPages,
        inputTokens: readerOutput.inputTokens,
        outputTokens: readerOutput.outputTokens,
        thoughtsTokens: readerOutput.thoughtsTokens,
        totalTokens: readerOutput.totalTokens,
        estimatedCostUsd:
          readerOutput.estimatedCostUsd != null
            ? new Prisma.Decimal(readerOutput.estimatedCostUsd.toFixed(6))
            : null,
        durationMs: readerOutput.durationMs,
        attempts: readerOutput.attempts,
        providerStatus: readerOutput.providerStatus,
        providerMessage: null,
        status: 'OK',
        errorCode: null,
      },
      select: { id: true },
    });

    this.logger.log(
      JSON.stringify({
        event: 'ai_invoice_scan',
        businessId,
        scanId: scanRecord.id,
        status: 'OK',
        errorCode: null,
        filesCount: validatedBatch.filesCount,
        pages: validatedBatch.totalPages,
        totalBytes: validatedBatch.totalBytes,
        durationMs: readerOutput.durationMs,
        totalTokens: readerOutput.totalTokens,
        estimatedCostUsd: readerOutput.estimatedCostUsd,
        attempts: readerOutput.attempts,
        providerStatus: readerOutput.providerStatus,
        attemptsDetail: readerOutput.attemptsDetail,
      }),
    );

    // 6. Emparejar proveedor, verificar duplicado y emparejar líneas contra productos ACTIVOS
    const raw = readerOutput.data;

    const suppliers = await this.prisma.supplier.findMany({
      where: { businessId, isActive: true },
      select: { id: true, name: true, taxId: true, invoicePricesIncludeTax: true },
    });

    // 386a: Si viene supplierId explícito, validar que pertenezca al negocio activo.
    // Si es válido, gana sobre matchedSupplier; si no pertenece, se ignora con WARN sin datos sensibles.
    const cleanRequestedSupplierId = requestedSupplierId?.trim() || null;
    let explicitSupplier: { id: string; name: string } | null = null;
    if (cleanRequestedSupplierId) {
      const found = suppliers.find((s) => s.id === cleanRequestedSupplierId);
      if (found) {
        explicitSupplier = { id: found.id, name: found.name };
      } else {
        this.logger.warn(
          '[InvoiceScanService] supplierId recibido en scan-invoice no pertenece al negocio activo; se ignora.',
        );
      }
    }

    const matchedSupplier =
      explicitSupplier ??
      matchSupplierFromCatalog(raw.supplierName, raw.supplierTaxId, suppliers);

    const supplierHistoryStartedAt = Date.now();
    const [catalogData, duplicateInvoice] = await Promise.all([
      this.loadCatalogAndSupplierHistory(businessId, matchedSupplier?.id ?? null),
      matchedSupplier && raw.invoiceNumber
        ? this.purchasesService.findDuplicateInvoice(
            this.prisma,
            businessId,
            matchedSupplier.id,
            raw.invoiceNumber,
          )
        : Promise.resolve(null),
    ]);
    const supplierHistoryQueryMs = Date.now() - supplierHistoryStartedAt;
    if (matchedSupplier) {
      this.logger.debug(
        `[InvoiceScanService] Historial de productos del proveedor cargado en ${supplierHistoryQueryMs}ms (productos=${catalogData.supplierPurchasedProductIds.size}, empaques=${catalogData.supplierPackagings.length}).`,
      );
    }

    const {
      activeProducts,
      catalogTruncated,
      learnedCodes,
      supplierPackagings,
      supplierPurchasedProductIds,
      sameSupplierLastBaseCostByProduct,
      sameSupplierLastCostInfoByProduct,
    } = catalogData;

    const costResolution = resolveInvoiceCostsAndChecks(raw);
    const businessCurrency = (business.currency || 'NIO').toUpperCase();
    const currencySymbol = businessCurrency === 'USD' ? 'US$' : 'C$';

    // 391a + 452a: Detección de IVA incluido / excluido / descuento general / exentos
    const matchedSupplierRecord = matchedSupplier
      ? suppliers.find((s) => s.id === matchedSupplier.id) ?? null
      : null;
    const taxDetection = detectInvoiceTaxInclusion({
      lines: raw.lines.map((l, idx) => ({
        quantity: l.quantity,
        unitCost: costResolution.lineCosts[idx]?.unitCost ?? null,
        lineTotal: costResolution.lineCosts[idx]?.lineTotal ?? null,
        taxExempt: costResolution.lineCosts[idx]?.taxExempt ?? false,
      })),
      subtotal: raw.subtotal,
      discountAmount: costResolution.headerDiscountAmount,
      discountPct: costResolution.headerDiscountPct,
      tax: raw.tax,
      total: raw.total,
      headerTaxRate: costResolution.effectiveTaxRate,
      supplierInvoicePricesIncludeTax:
        matchedSupplierRecord?.invoicePricesIncludeTax ?? null,
    });

    // 391a: Coherencia de effectiveLinesIncludeTax y taxRate con taxDetection
    const effectiveLinesIncludeTax =
      taxDetection.linePrices === 'INCLUDED'
        ? true
        : taxDetection.linePrices === 'EXCLUDED'
          ? false
          : costResolution.effectiveLinesIncludeTax;
    const effectiveHeaderTaxRate =
      taxDetection.taxRate ?? costResolution.effectiveTaxRate;

    // 452a (Decisión 5): subtotal y discountAmount de cabecera SIEMPRE sin IVA
    let headerSubtotalExTax = raw.subtotal;
    let headerDiscountExTax = costResolution.headerDiscountAmount;
    if (
      effectiveLinesIncludeTax &&
      effectiveHeaderTaxRate != null &&
      effectiveHeaderTaxRate > 0
    ) {
      if (headerSubtotalExTax == null && raw.total != null && raw.tax != null) {
        headerSubtotalExTax = round2(raw.total - raw.tax + (headerDiscountExTax ?? 0));
      }
      if (
        headerDiscountExTax != null &&
        headerDiscountExTax > 0 &&
        raw.subtotal != null &&
        raw.tax != null &&
        raw.total != null
      ) {
        // Si headerDiscount venía con IVA (subtotal + tax - disc == total), convertir a sin IVA
        const diffBeforeTax = Math.abs(
          round2(raw.subtotal - headerDiscountExTax + raw.tax) - raw.total,
        );
        const discAsExTax = round2(headerDiscountExTax / (1 + effectiveHeaderTaxRate));
        if (diffBeforeTax > 1.0 && Math.abs(round2(raw.subtotal - discAsExTax + raw.tax) - raw.total) <= 1.0) {
          headerDiscountExTax = discAsExTax;
        }
      }
    }

    const { lines: matchedLines, warnings: matcherWarnings } =
      matchInvoiceLinesWithCatalog({
        rawLines: raw.lines,
        lineCosts: costResolution.lineCosts,
        activeProducts,
        learnedCodes,
        businessTracksBatches: Boolean(business.tracksBatches),
        supplierId: matchedSupplier?.id ?? null,
        supplierName: matchedSupplier?.name ?? null,
        supplierScoped: Boolean(options?.supplierScoped),
        supplierPurchasedProductIds,
        supplierPackagings,
        sameSupplierLastBaseCostByProduct,
        sameSupplierLastCostInfoByProduct,
        costIncludesTax:
          taxDetection.linePrices === 'INCLUDED'
            ? true
            : taxDetection.linePrices === 'EXCLUDED'
              ? false
              : null,
        effectiveTaxRate: effectiveHeaderTaxRate,
        businessDefaultMarkupPct:
          business.defaultMarkupPct != null ? Number(business.defaultMarkupPct) : null,
        currencySymbol,
      });

    // 452a: Repartir descuento general en base sin IVA para calcular netUnitCostWithoutTax / netUnitCostWithTax
    const lineExTaxAmounts = matchedLines.map((l) => {
      const qty = l.quantity > 0 ? l.quantity : 1;
      const baseUc =
        taxDetection.linePrices === 'INCLUDED' &&
        !l.taxExempt &&
        effectiveHeaderTaxRate != null &&
        effectiveHeaderTaxRate > 0 &&
        l.unitCost != null
          ? computeUnitCostWithoutTax(l.unitCost, effectiveHeaderTaxRate) ?? l.unitCost
          : l.unitCost;
      if (baseUc == null) return 0;
      return round2(qty * baseUc);
    });
    const generalDiscountSharesExTax =
      headerDiscountExTax != null &&
      headerDiscountExTax > 0 &&
      !taxDetection.discountOrderWarning
        ? distributeAmountLargestRemainder(headerDiscountExTax, lineExTaxAmounts)
        : new Array<number>(matchedLines.length).fill(0);

    const lineNetExTaxAmounts = lineExTaxAmounts.map((amt, idx) =>
      round2(Math.max(0, amt - generalDiscountSharesExTax[idx])),
    );

    const headerTaxNum =
      raw.tax != null && Number.isFinite(raw.tax) && raw.tax > 0 ? round2(raw.tax) : 0;
    const perLineTaxAmounts =
      headerTaxNum > 0
        ? distributeAmountLargestRemainder(
            headerTaxNum,
            lineNetExTaxAmounts.map((amt, idx) => (matchedLines[idx].taxExempt ? 0 : amt)),
          )
        : new Array<number>(matchedLines.length).fill(0);

    // 391a + 452a:
    // - Con INCLUDED: unitCost se conserva leído tal cual, unitCostWithTax = unitCost (nunca doble IVA),
    //   y unitCostWithoutTax = unitCost / (1 + taxRate) (salvo exento, donde ambos son iguales).
    // - Con EXCLUDED: unitCostWithTax = unitCost × (1 + taxRate) (salvo exento, donde unitCostWithTax = unitCost).
    // - Siempre incluir netUnitCostWithoutTax, netUnitCostWithTax, generalDiscountShare y lineTaxAmount.
    const linesWithTaxInfo = matchedLines.map((l, idx) => {
      const qty = l.quantity > 0 ? l.quantity : 1;
      const shareExTax = generalDiscountSharesExTax[idx] ?? 0;
      const lineTaxAmt = perLineTaxAmounts[idx] ?? 0;
      const netExTaxTotal = lineNetExTaxAmounts[idx] ?? 0;
      const netUcWithoutTax =
        l.unitCost != null && qty > 0 ? round4(netExTaxTotal / qty) : null;
      const netUcWithTax =
        netUcWithoutTax != null
          ? l.taxExempt
            ? netUcWithoutTax
            : effectiveHeaderTaxRate != null && effectiveHeaderTaxRate > 0
              ? round4((netExTaxTotal + lineTaxAmt) / qty)
              : netUcWithoutTax
          : null;

      if (taxDetection.linePrices === 'INCLUDED') {
        const withoutTax = l.taxExempt
          ? l.unitCost
          : effectiveHeaderTaxRate != null && effectiveHeaderTaxRate > 0
            ? computeUnitCostWithoutTax(l.unitCost, effectiveHeaderTaxRate)
            : null;
        return {
          ...l,
          generalDiscountShare: shareExTax,
          lineTaxAmount: headerTaxNum > 0 ? lineTaxAmt : null,
          unitCostWithTax: l.unitCost != null ? l.unitCost : null,
          ...(withoutTax != null ? { unitCostWithoutTax: withoutTax } : {}),
          netUnitCostWithoutTax: netUcWithoutTax,
          netUnitCostWithTax: netUcWithTax,
        };
      }
      if (taxDetection.linePrices === 'EXCLUDED') {
        const withTax = l.taxExempt
          ? l.unitCost
          : l.unitCost != null &&
              effectiveHeaderTaxRate != null &&
              effectiveHeaderTaxRate > 0
            ? round4(l.unitCost * (1 + effectiveHeaderTaxRate))
            : null;
        return {
          ...l,
          generalDiscountShare: shareExTax,
          lineTaxAmount: headerTaxNum > 0 ? lineTaxAmt : null,
          unitCostWithTax: withTax,
          netUnitCostWithoutTax: netUcWithoutTax,
          netUnitCostWithTax: netUcWithTax,
        };
      }
      return {
        ...l,
        generalDiscountShare: shareExTax,
        lineTaxAmount: headerTaxNum > 0 ? lineTaxAmt : null,
        netUnitCostWithoutTax: netUcWithoutTax,
        netUnitCostWithTax: netUcWithTax,
      };
    });

    const linesWithChecks = linesWithTaxInfo.map((l) => {
      const effectiveFactor =
        l.packagingProposal?.conversionFactor ?? l.conversionFactor ?? 1;
      const lineCheck = checkInvoiceLine({
        quantity: l.quantity,
        unitCost: l.unitCost,
        unitCostWithoutTax: l.unitCostWithoutTax ?? null,
        lineTotal: l.lineTotal,
        conversionFactor: effectiveFactor,
        lastBaseUnitCost: l.packagingProposal?.lastBaseUnitCost ?? null,
        currencySymbol,
      });
      const reviewAlerts = Array.isArray(l.reviewAlerts) ? [...l.reviewAlerts] : [];
      if (
        lineCheck.status === 'LINE_TOTAL_MISMATCH' &&
        lineCheck.message &&
        !reviewAlerts.some((a) => a.code === 'LINE_TOTAL_MISMATCH')
      ) {
        reviewAlerts.push({
          code: 'LINE_TOTAL_MISMATCH',
          severity: 'WARNING',
          message: lineCheck.message,
          details: {
            expected: lineCheck.expected,
            computed: lineCheck.computed,
          },
        });
      }
      return {
        ...l,
        reviewAlerts,
        lineCheck,
      };
    });

    const finalTaxDetection: InvoiceTaxDetection =
      taxDetection.linePrices === 'MISMATCH'
        ? {
            ...taxDetection,
            ...buildSuspectLinesForMismatch(
              linesWithChecks.map((l) => ({
                lineNumber: l.lineNumber,
                description: l.description,
                quantity: l.quantity,
                conversionFactor:
                  l.packagingProposal?.conversionFactor ?? l.conversionFactor ?? 1,
                lineCheck: l.lineCheck,
              })),
            ),
          }
        : taxDetection;

    // 382a #6: Si currency viene null, asumir la moneda del negocio y NO marcar currencyMismatch
    const effectiveCurrency = (raw.currency || businessCurrency).toUpperCase();
    const currencyMismatch =
      raw.currency !== null && raw.currency.toUpperCase() !== businessCurrency;

    const hasAnyExemptLine = linesWithChecks.some((l) => l.taxExempt === true);
    const exemptSubtotal = hasAnyExemptLine
      ? round2(
          lineNetExTaxAmounts.reduce(
            (acc, amt, idx) => (linesWithChecks[idx].taxExempt ? acc + amt : acc),
            0,
          ),
        )
      : null;
    const taxableSubtotal = hasAnyExemptLine
      ? round2(
          lineNetExTaxAmounts.reduce(
            (acc, amt, idx) => (!linesWithChecks[idx].taxExempt ? acc + amt : acc),
            0,
          ),
        )
      : null;

    const warningsSet = new Set<string>();
    for (const w of raw.warnings) warningsSet.add(w);
    for (const w of costResolution.extraWarnings) warningsSet.add(w);
    for (const w of matcherWarnings) warningsSet.add(w);
    if (taxDetection.discountOrderWarning && taxDetection.message) {
      warningsSet.add(taxDetection.message);
    }
    if (catalogTruncated) {
      warningsSet.add(
        `El catálogo supera los ${INVOICE_MATCH_MAX_PRODUCTS.toLocaleString('es-NI')} productos activos; las sugerencias por nombre se evaluaron sobre los primeros ${INVOICE_MATCH_MAX_PRODUCTS.toLocaleString('es-NI')}.`,
      );
    }

    const invalidBarcodeLines = linesWithChecks
      .filter((l) => l.barcodeNeedsReview)
      .map((l) => l.lineNumber);
    if (invalidBarcodeLines.length > 0) {
      warningsSet.add(
        invalidBarcodeLines.length === 1
          ? `La línea ${invalidBarcodeLines[0]} tiene un código de barras por revisar (el dígito de control no coincide).`
          : `Las líneas ${invalidBarcodeLines.join(', ')} tienen códigos de barras por revisar (el dígito de control no coincide).`,
      );
    }

    return {
      scanId: scanRecord.id,
      header: {
        supplierName: raw.supplierName,
        supplierTaxId: raw.supplierTaxId,
        invoiceNumber: raw.invoiceNumber,
        invoiceDate: raw.invoiceDate,
        currency: effectiveCurrency,
        subtotal: headerSubtotalExTax,
        discountAmount: headerDiscountExTax,
        discountPct: costResolution.headerDiscountPct,
        promptPaymentNotice: raw.promptPaymentNotice ?? null,
        discountOrderWarning: Boolean(taxDetection.discountOrderWarning),
        taxableSubtotal,
        exemptSubtotal,
        tax: raw.tax,
        taxRate: effectiveHeaderTaxRate,
        linesIncludeTax: effectiveLinesIncludeTax,
        total: raw.total,
      },
      matchedSupplier,
      lines: linesWithChecks,
      taxDetection: finalTaxDetection,
      checks: {
        sumMatchesTotal: costResolution.sumMatchesTotal,
        difference: costResolution.difference,
        currencyMismatch,
        duplicateInvoice,
      },
      warnings: Array.from(warningsSet),
    };
  }

  /**
   * 452a (HACER C.6 + D): Recalcula los sugeridos, códigos aprendidos, empaques y alertas
   * de revisión al elegir o cambiar de proveedor sin volver a llamar a la IA.
   */
  async rematchInvoice(dto: RematchInvoiceDto, businessId: string) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        id: true,
        currency: true,
        tracksBatches: true,
        defaultMarkupPct: true,
      },
    });
    if (!business) {
      throw new NotFoundException('Negocio no encontrado.');
    }

    const cleanSupplierId = dto.supplierId?.trim() || null;
    let matchedSupplier: { id: string; name: string } | null = null;
    if (cleanSupplierId) {
      const sup = await this.prisma.supplier.findFirst({
        where: { id: cleanSupplierId, businessId, isActive: true },
        select: { id: true, name: true },
      });
      if (!sup) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'SUPPLIER_NOT_FOUND',
          message: 'Proveedor no encontrado en este negocio.',
        });
      }
      matchedSupplier = sup;
    }

    const [catalogData, duplicateInvoice] = await Promise.all([
      this.loadCatalogAndSupplierHistory(businessId, matchedSupplier?.id ?? null),
      matchedSupplier && dto.invoiceNumber?.trim()
        ? this.purchasesService.findDuplicateInvoice(
            this.prisma,
            businessId,
            matchedSupplier.id,
            dto.invoiceNumber.trim(),
          )
        : Promise.resolve(null),
    ]);

    const rawLines = dto.lines.map((l) => ({
      supplierCode: l.supplierCode ?? null,
      barcode: l.barcode ?? null,
      description: l.description,
      quantity: Number(l.quantity) > 0 ? Number(l.quantity) : 1,
      unit: l.unit ?? null,
      unitCost: l.unitCost ?? l.rawUnitCost ?? null,
      discountPct: l.discountPct ?? null,
      discountAmount: null,
      taxExempt: l.taxExempt ?? null,
      lineTotal: l.lineTotal ?? null,
      lotNumber: l.lotNumber ?? null,
      expiryDate: l.expiryDate ?? null,
      confidence: l.confidence ?? ('high' as const),
      detectedPackaging: l.detectedPackaging ?? null,
    }));

    const lineCosts = dto.lines.map((l) => {
      const preferredCost =
        dto.costIncludesTax === false
          ? l.unitCostWithoutTax ?? l.unitCost ?? l.rawUnitCost ?? null
          : dto.costIncludesTax === true
            ? l.unitCostWithTax ?? l.unitCost ?? l.rawUnitCost ?? null
            : l.unitCost ?? l.rawUnitCost ?? null;
      return {
        rawUnitCost: l.rawUnitCost ?? l.unitCost ?? null,
        grossUnitCost: null,
        discountPct: l.discountPct ?? null,
        lineDiscountAmount: null,
        unitCostAlreadyNet: false,
        generalDiscountShare: 0,
        taxExempt: Boolean(l.taxExempt),
        unitCost: preferredCost,
        unitCostWithTax: l.unitCostWithTax ?? null,
        lineTotal: l.lineTotal ?? null,
      };
    });

    const selectedProductsByLineIndex = new Map<
      number,
      { productId: string; conversionFactor?: number | null }
    >();
    dto.lines.forEach((l, idx) => {
      if (l.selectedProductId?.trim()) {
        selectedProductsByLineIndex.set(idx, {
          productId: l.selectedProductId.trim(),
          conversionFactor: l.selectedConversionFactor ?? null,
        });
      }
    });

    const businessCurrency = (business.currency || 'NIO').toUpperCase();
    const currencySymbol = businessCurrency === 'USD' ? 'US$' : 'C$';

    const { lines, warnings } = matchInvoiceLinesWithCatalog({
      rawLines,
      lineCosts,
      activeProducts: catalogData.activeProducts,
      learnedCodes: catalogData.learnedCodes,
      businessTracksBatches: Boolean(business.tracksBatches),
      supplierId: matchedSupplier?.id ?? null,
      supplierName: matchedSupplier?.name ?? null,
      supplierScoped: dto.supplierScoped !== undefined ? Boolean(dto.supplierScoped) : true,
      supplierPurchasedProductIds: catalogData.supplierPurchasedProductIds,
      supplierPackagings: catalogData.supplierPackagings,
      sameSupplierLastBaseCostByProduct: catalogData.sameSupplierLastBaseCostByProduct,
      sameSupplierLastCostInfoByProduct: catalogData.sameSupplierLastCostInfoByProduct,
      costIncludesTax: dto.costIncludesTax ?? null,
      effectiveTaxRate: dto.taxRate ?? null,
      selectedProductsByLineIndex,
      businessDefaultMarkupPct:
        business.defaultMarkupPct != null ? Number(business.defaultMarkupPct) : null,
      currencySymbol,
    });

    // Preservar lineNumber enviado por el cliente si vino explícito y evaluar lineCheck (477a)
    const normalizedLines = lines.map((l, idx) => {
      const lineNumber = dto.lines[idx]?.lineNumber ?? l.lineNumber;
      const effectiveFactor =
        l.packagingProposal?.conversionFactor ?? l.conversionFactor ?? 1;
      const lineCheck = checkInvoiceLine({
        quantity: l.quantity,
        unitCost: l.unitCost,
        unitCostWithoutTax: dto.lines[idx]?.unitCostWithoutTax ?? null,
        lineTotal: l.lineTotal,
        conversionFactor: effectiveFactor,
        lastBaseUnitCost: l.packagingProposal?.lastBaseUnitCost ?? null,
        currencySymbol,
      });
      const reviewAlerts = Array.isArray(l.reviewAlerts) ? [...l.reviewAlerts] : [];
      if (
        lineCheck.status === 'LINE_TOTAL_MISMATCH' &&
        lineCheck.message &&
        !reviewAlerts.some((a) => a.code === 'LINE_TOTAL_MISMATCH')
      ) {
        reviewAlerts.push({
          code: 'LINE_TOTAL_MISMATCH',
          severity: 'WARNING',
          message: lineCheck.message,
          details: {
            expected: lineCheck.expected,
            computed: lineCheck.computed,
          },
        });
      }
      return {
        ...l,
        lineNumber,
        reviewAlerts,
        lineCheck,
      };
    });

    const warningsSet = new Set<string>(warnings);
    const invalidBarcodeLines = normalizedLines
      .filter((l) => l.barcodeNeedsReview)
      .map((l) => l.lineNumber);
    if (invalidBarcodeLines.length > 0) {
      warningsSet.add(
        invalidBarcodeLines.length === 1
          ? `La línea ${invalidBarcodeLines[0]} tiene un código de barras por revisar (el dígito de control no coincide).`
          : `Las líneas ${invalidBarcodeLines.join(', ')} tienen códigos de barras por revisar (el dígito de control no coincide).`,
      );
    }

    return {
      matchedSupplier,
      duplicateInvoiceWarning: duplicateInvoice,
      lines: normalizedLines,
      warnings: Array.from(warningsSet),
    };
  }

  private async loadCatalogAndSupplierHistory(
    businessId: string,
    matchedSupplierId: string | null,
  ) {
    const [
      activeProductsRaw,
      learnedCodesRaw,
      supplierLastCostRows,
      supplierPackagingsRaw,
      anyLastPurchaseRows,
    ] = await Promise.all([
      this.prisma.product.findMany({
        where: {
          businessId,
          isActive: true,
          isVariantParent: false,
        },
        select: {
          id: true,
          name: true,
          sku: true,
          barcode: true,
          unit: true,
          baseUnitName: true,
          cost: true,
          price: true,
          markupPct: true,
          tracksBatches: true,
          attributes: true,
          supplierId: true,
          supplier: {
            select: {
              id: true,
              name: true,
            },
          },
          presentations: {
            where: { isActive: true },
            select: {
              id: true,
              productId: true,
              name: true,
              factor: true,
              price: true,
              cost: true,
              barcode: true,
              sku: true,
              isDefaultPurchase: true,
              isActive: true,
              sellEnabled: true,
              childPresentationId: true,
              unitsPerParent: true,
            },
          },
        },
        take: INVOICE_MATCH_MAX_PRODUCTS + 1,
      }),
      matchedSupplierId
        ? this.prisma.supplierProductCode.findMany({
            where: {
              businessId,
              supplierId: matchedSupplierId,
            },
            select: {
              supplierCode: true,
              productId: true,
              presentationId: true,
              packagingName: true,
              conversionFactor: true,
              packagingLevels: true,
            },
          })
        : Promise.resolve([]),
      matchedSupplierId
        ? this.prisma.$queryRaw<
            Array<{
              productId: string;
              unitCost: any;
              conversionFactor: any;
              costIncludesTax: boolean | null;
              taxRate: any;
            }>
          >`
            SELECT DISTINCT ON (pi."productId")
              pi."productId",
              pi."unitCost",
              pi."conversionFactor",
              p."costIncludesTax",
              p."taxRate"
            FROM "pos_purchase_items" pi
            INNER JOIN "pos_purchases" p ON p."id" = pi."purchaseId"
            WHERE p."businessId" = ${businessId}
              AND p."supplierId" = ${matchedSupplierId}
              AND p."status" = 'RECEIVED'
            ORDER BY pi."productId", p."purchaseDate" DESC, pi."createdAt" DESC
          `
        : Promise.resolve(
            [] as Array<{
              productId: string;
              unitCost: any;
              conversionFactor: any;
              costIncludesTax: boolean | null;
              taxRate: any;
            }>,
          ),
      matchedSupplierId
        ? this.prisma.supplierProductPackaging.findMany({
            where: {
              businessId,
              supplierId: matchedSupplierId,
            },
            select: {
              productId: true,
              presentationId: true,
              packagingName: true,
              conversionFactor: true,
              packagingLevels: true,
              lastBaseUnitCost: true,
            },
          })
        : Promise.resolve([]),
      this.prisma.$queryRaw<
        Array<{
          productId: string;
          supplierId: string | null;
          supplierName: string | null;
          unitCost: any;
          conversionFactor: any;
          costIncludesTax: boolean | null;
          taxRate: any;
        }>
      >`
        SELECT DISTINCT ON (pi."productId")
          pi."productId",
          p."supplierId",
          s."name" AS "supplierName",
          pi."unitCost",
          pi."conversionFactor",
          p."costIncludesTax",
          p."taxRate"
        FROM "pos_purchase_items" pi
        INNER JOIN "pos_purchases" p ON p."id" = pi."purchaseId"
        LEFT JOIN "pos_suppliers" s ON s."id" = p."supplierId"
        WHERE p."businessId" = ${businessId}
          AND p."status" = 'RECEIVED'
        ORDER BY pi."productId", p."purchaseDate" DESC, pi."createdAt" DESC
      `,
    ]);

    const anyLastPurchaseByProduct = new Map<
      string,
      {
        supplierId: string | null;
        supplierName: string | null;
        baseCost: number | null;
        costIncludesTax: boolean | null;
        taxRate: number | null;
      }
    >();
    for (const row of anyLastPurchaseRows) {
      const factor =
        row.conversionFactor != null && Number(row.conversionFactor) > 0
          ? Number(row.conversionFactor)
          : 1;
      const baseCost =
        row.unitCost != null
          ? Number(
              new Prisma.Decimal(row.unitCost.toString()).div(factor).toDecimalPlaces(4),
            )
          : null;
      anyLastPurchaseByProduct.set(row.productId, {
        supplierId: row.supplierId ?? null,
        supplierName: row.supplierName?.trim() || null,
        baseCost: baseCost != null && Number.isFinite(baseCost) ? baseCost : null,
        costIncludesTax:
          row.costIncludesTax === true
            ? true
            : row.costIncludesTax === false
              ? false
              : null,
        taxRate: row.taxRate != null ? Number(row.taxRate) : null,
      });
    }

    const catalogTruncated = activeProductsRaw.length > INVOICE_MATCH_MAX_PRODUCTS;
    const activeProducts: CatalogProductItem[] = (
      catalogTruncated
        ? activeProductsRaw.slice(0, INVOICE_MATCH_MAX_PRODUCTS)
        : activeProductsRaw
    ).map((p) => {
      const attrs =
        p.attributes && typeof p.attributes === 'object'
          ? (p.attributes as Record<string, any>)
          : null;
      const rawBrand = attrs?.marca ?? attrs?.brand ?? null;
      const brand =
        typeof rawBrand === 'string' && rawBrand.trim().length > 0
          ? rawBrand.trim()
          : null;
      const lastP = anyLastPurchaseByProduct.get(p.id) ?? null;
      return {
        id: p.id,
        name: p.name,
        sku: p.sku,
        barcode: p.barcode,
        unit: p.unit,
        baseUnitName: p.baseUnitName ?? null,
        cost: p.cost != null ? Number(p.cost) : null,
        price: p.price != null ? Number(p.price) : null,
        markupPct: p.markupPct != null ? Number(p.markupPct) : null,
        tracksBatches: p.tracksBatches,
        brand,
        supplierId: p.supplierId ?? null,
        supplierName: p.supplier?.name ?? null,
        lastPurchaseSupplierId: lastP?.supplierId ?? null,
        lastPurchaseSupplierName: lastP?.supplierName ?? null,
        lastPurchaseBaseCost: lastP?.baseCost ?? null,
        lastPurchaseCostIncludesTax: lastP?.costIncludesTax ?? null,
        lastPurchaseTaxRate: lastP?.taxRate ?? null,
        presentations: p.presentations.map((pr) => ({
          id: pr.id,
          productId: pr.productId,
          name: pr.name,
          factor: Number(pr.factor),
          price: pr.price != null ? Number(pr.price) : null,
          cost: pr.cost != null ? Number(pr.cost) : null,
          barcode: pr.barcode,
          sku: pr.sku,
          isDefaultPurchase: Boolean(pr.isDefaultPurchase),
          isActive: pr.isActive,
          sellEnabled: pr.sellEnabled !== false,
          childPresentationId: pr.childPresentationId ?? null,
          unitsPerParent: pr.unitsPerParent != null ? Number(pr.unitsPerParent) : null,
        })),
      };
    });

    const learnedCodes: LearnedCodeEntry[] = (learnedCodesRaw as any[]).map((lc) => ({
      supplierCode: lc.supplierCode,
      productId: lc.productId,
      presentationId: lc.presentationId ?? null,
      packagingName: lc.packagingName ?? null,
      conversionFactor: lc.conversionFactor != null ? Number(lc.conversionFactor) : null,
      packagingLevels: normalizeStoredPackagingLevels(lc.packagingLevels),
    }));

    const supplierPackagings: SupplierPackagingHistoryEntry[] = (
      supplierPackagingsRaw as any[]
    ).map((sp) => ({
      productId: sp.productId,
      presentationId: sp.presentationId ?? null,
      packagingName: sp.packagingName ?? null,
      conversionFactor: sp.conversionFactor != null ? Number(sp.conversionFactor) : 1,
      packagingLevels: normalizeStoredPackagingLevels(sp.packagingLevels),
      lastBaseUnitCost: sp.lastBaseUnitCost != null ? Number(sp.lastBaseUnitCost) : null,
    }));

    const supplierPurchasedProductIds = new Set<string>();
    const sameSupplierLastBaseCostByProduct = new Map<string, number>();
    const sameSupplierLastCostInfoByProduct = new Map<string, SupplierLastCostInfo>();
    for (const row of supplierLastCostRows) {
      supplierPurchasedProductIds.add(row.productId);
      const factor =
        row.conversionFactor != null && Number(row.conversionFactor) > 0
          ? Number(row.conversionFactor)
          : 1;
      const baseCost = Number(
        new Prisma.Decimal(row.unitCost.toString()).div(factor).toDecimalPlaces(4),
      );
      if (Number.isFinite(baseCost) && baseCost > 0) {
        sameSupplierLastBaseCostByProduct.set(row.productId, baseCost);
        sameSupplierLastCostInfoByProduct.set(row.productId, {
          baseCost,
          costIncludesTax:
            row.costIncludesTax === true
              ? true
              : row.costIncludesTax === false
                ? false
                : null,
          taxRate: row.taxRate != null ? Number(row.taxRate) : null,
        });
      }
    }

    return {
      activeProducts,
      catalogTruncated,
      learnedCodes,
      supplierPackagings,
      supplierPurchasedProductIds,
      sameSupplierLastBaseCostByProduct,
      sameSupplierLastCostInfoByProduct,
    };
  }
}
