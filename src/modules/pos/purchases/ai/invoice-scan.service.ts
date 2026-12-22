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
    const [
      activeProductsRaw,
      learnedCodesRaw,
      duplicateInvoice,
      supplierLastCostRows,
      supplierPackagingsRaw,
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
      matchedSupplier
        ? this.prisma.supplierProductCode.findMany({
            where: {
              businessId,
              supplierId: matchedSupplier.id,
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
      matchedSupplier && raw.invoiceNumber
        ? this.purchasesService.findDuplicateInvoice(
            this.prisma,
            businessId,
            matchedSupplier.id,
            raw.invoiceNumber,
          )
        : Promise.resolve(null),
      matchedSupplier
        ? this.prisma.$queryRaw<
            Array<{ productId: string; unitCost: any; conversionFactor: any }>
          >`
            SELECT DISTINCT ON (pi."productId")
              pi."productId",
              pi."unitCost",
              pi."conversionFactor"
            FROM "pos_purchase_items" pi
            INNER JOIN "pos_purchases" p ON p."id" = pi."purchaseId"
            WHERE p."businessId" = ${businessId}
              AND p."supplierId" = ${matchedSupplier.id}
              AND p."status" = 'RECEIVED'
            ORDER BY pi."productId", p."purchaseDate" DESC, pi."createdAt" DESC
          `
        : Promise.resolve(
            [] as Array<{ productId: string; unitCost: any; conversionFactor: any }>,
          ),
      matchedSupplier
        ? this.prisma.supplierProductPackaging.findMany({
            where: {
              businessId,
              supplierId: matchedSupplier.id,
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
    ]);
    const supplierHistoryQueryMs = Date.now() - supplierHistoryStartedAt;
    if (matchedSupplier) {
      this.logger.debug(
        `[InvoiceScanService] Historial de productos del proveedor cargado en ${supplierHistoryQueryMs}ms (productos=${supplierLastCostRows.length}, empaques=${supplierPackagingsRaw.length}).`,
      );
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
      }
    }

    const costResolution = resolveInvoiceCostsAndChecks(raw);
    const businessCurrency = (business.currency || 'NIO').toUpperCase();
    const currencySymbol = businessCurrency === 'USD' ? 'US$' : 'C$';
    const { lines: matchedLines, warnings: matcherWarnings } =
      matchInvoiceLinesWithCatalog({
        rawLines: raw.lines,
        lineCosts: costResolution.lineCosts,
        activeProducts,
        learnedCodes,
        businessTracksBatches: Boolean(business.tracksBatches),
        supplierName: matchedSupplier?.name ?? null,
        supplierPurchasedProductIds,
        supplierPackagings,
        sameSupplierLastBaseCostByProduct,
        businessDefaultMarkupPct:
          business.defaultMarkupPct != null ? Number(business.defaultMarkupPct) : null,
        currencySymbol,
      });

    // 391a: Detección de precios con IVA incluido y respaldo por memoria de proveedor
    const matchedSupplierRecord = matchedSupplier
      ? suppliers.find((s) => s.id === matchedSupplier.id) ?? null
      : null;
    const taxDetection = detectInvoiceTaxInclusion({
      lines: matchedLines.map((l) => ({
        quantity: l.quantity,
        unitCost: l.unitCost,
      })),
      subtotal: raw.subtotal,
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

    // 391a:
    // - Con INCLUDED: unitCost se conserva leído tal cual, unitCostWithTax = unitCost (nunca doble IVA),
    //   y unitCostWithoutTax = unitCost / (1 + taxRate) a 4 decimales.
    // - Con EXCLUDED: unitCostWithTax = unitCost × (1 + taxRate) (sin unitCostWithoutTax).
    const linesWithTaxInfo = matchedLines.map((l) => {
      if (taxDetection.linePrices === 'INCLUDED') {
        const withoutTax =
          effectiveHeaderTaxRate != null && effectiveHeaderTaxRate > 0
            ? computeUnitCostWithoutTax(l.unitCost, effectiveHeaderTaxRate)
            : null;
        return {
          ...l,
          unitCostWithTax: l.unitCost != null ? l.unitCost : null,
          ...(withoutTax != null ? { unitCostWithoutTax: withoutTax } : {}),
        };
      }
      if (taxDetection.linePrices === 'EXCLUDED') {
        const withTax =
          l.unitCost != null &&
          effectiveHeaderTaxRate != null &&
          effectiveHeaderTaxRate > 0
            ? Math.round(l.unitCost * (1 + effectiveHeaderTaxRate) * 10000) / 10000
            : null;
        return {
          ...l,
          unitCostWithTax: withTax,
        };
      }
      return l;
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
      return {
        ...l,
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

    const warningsSet = new Set<string>();
    for (const w of raw.warnings) warningsSet.add(w);
    for (const w of costResolution.extraWarnings) warningsSet.add(w);
    for (const w of matcherWarnings) warningsSet.add(w);
    if (catalogTruncated) {
      warningsSet.add(
        `El catálogo supera los ${INVOICE_MATCH_MAX_PRODUCTS.toLocaleString('es-NI')} productos activos; las sugerencias por nombre se evaluaron sobre los primeros ${INVOICE_MATCH_MAX_PRODUCTS.toLocaleString('es-NI')}.`,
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
        subtotal: raw.subtotal,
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
}
