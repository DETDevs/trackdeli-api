import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { createHash, randomUUID } from 'crypto';
import * as exceljs from 'exceljs';
import { parse as parseCsv } from 'csv-parse/sync';
import { PrismaService } from '../../prisma/prisma.service';
import { AuditService } from '../pos/audit/audit.service';
import { ExchangeRateService } from '../pos/exchange-rate/exchange-rate.service';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import {
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
  parseLocalDateToUtc,
} from '../../common/utils/date.util';
import {
  COBROS_IMPORT_MAX_ROWS,
  normalizeCobrosText,
} from '../../common/utils/cobros.util';
import { fromCents, toCents } from './cobros-late-fee.util';
import { CobrosUnitsService } from './cobros-units.service';
import { CobrosDisbursementCatalogsService } from './cobros-disbursement-catalogs.service';

export const COBROS_DISBURSEMENTS_TEMPLATE_HEADERS = [
  'Fecha',
  'Unidad',
  'Beneficiario',
  'RUC o cédula',
  'Rubro',
  'Concepto',
  'Moneda',
  'Monto bruto',
  'Monto retenido',
  'Entidad retención',
  'Método',
  'Referencia',
  'Notas',
] as const;

type ImportColKey =
  | 'date'
  | 'unit'
  | 'beneficiary'
  | 'taxId'
  | 'category'
  | 'concept'
  | 'currency'
  | 'grossAmount'
  | 'withholdingAmount'
  | 'withholdingEntity'
  | 'method'
  | 'reference'
  | 'notes';

const HEADER_MAP: Record<string, ImportColKey> = {
  [normalizeCobrosText('Fecha')]: 'date',
  [normalizeCobrosText('Unidad')]: 'unit',
  [normalizeCobrosText('Beneficiario')]: 'beneficiary',
  [normalizeCobrosText('RUC o cédula')]: 'taxId',
  [normalizeCobrosText('RUC/Cédula')]: 'taxId',
  [normalizeCobrosText('Rubro')]: 'category',
  [normalizeCobrosText('Categoría')]: 'category',
  [normalizeCobrosText('Concepto')]: 'concept',
  [normalizeCobrosText('Moneda')]: 'currency',
  [normalizeCobrosText('Monto bruto')]: 'grossAmount',
  [normalizeCobrosText('Bruto')]: 'grossAmount',
  [normalizeCobrosText('Monto retenido')]: 'withholdingAmount',
  [normalizeCobrosText('Retención')]: 'withholdingAmount',
  [normalizeCobrosText('Entidad retención')]: 'withholdingEntity',
  [normalizeCobrosText('Método')]: 'method',
  [normalizeCobrosText('Referencia')]: 'reference',
  [normalizeCobrosText('Notas')]: 'notes',
};

function toDec2(cents: number): Prisma.Decimal {
  return new Prisma.Decimal(fromCents(cents).toFixed(2));
}

function parseImportDate(raw: any): string | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (raw instanceof Date && !isNaN(raw.getTime())) {
    const y = raw.getUTCFullYear();
    const m = String(raw.getUTCMonth() + 1).padStart(2, '0');
    const d = String(raw.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  const s = String(raw).trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const dmy = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(s);
  if (dmy) {
    const dd = dmy[1].padStart(2, '0');
    const mm = dmy[2].padStart(2, '0');
    const yyyy = dmy[3];
    return `${yyyy}-${mm}-${dd}`;
  }
  return null;
}

function parseMethod(raw: string): 'CASH' | 'TRANSFER' | 'OTHER' | null {
  const n = normalizeCobrosText(raw || 'EFECTIVO');
  if (!n || n === 'efectivo' || n === 'cash' || n === 'caja') return 'CASH';
  if (n === 'transferencia' || n === 'transfer' || n === 'banco' || n === 'cheque') {
    return 'TRANSFER';
  }
  if (n === 'otro' || n === 'otros' || n === 'other') return 'OTHER';
  return null;
}

function parseCurrency(raw: string): 'NIO' | 'USD' | null {
  const s = String(raw || 'NIO').trim().toUpperCase();
  if (!s || s === 'NIO' || s === 'C$' || s === 'CORDOBAS' || s === 'CÓRDOBAS') return 'NIO';
  if (s === 'USD' || s === 'US$' || s === '$' || s === 'DOLARES' || s === 'DÓLARES') return 'USD';
  return null;
}

function parseMoney(raw: any): number | null {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  const cleaned = String(raw)
    .trim()
    .replace(/C\$|US\$|\$/gi, '')
    .replace(/,/g, '')
    .trim();
  if (!cleaned) return null;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

function computeImportHash(parts: {
  dateYmd: string;
  unitScope: string;
  beneficiaryName: string;
  categoryName: string;
  concept: string;
  currency: string;
  grossCents: number;
  withholdingCents: number;
  method: string;
  reference: string;
}): string {
  const payload = [
    parts.dateYmd,
    parts.unitScope,
    normalizeCobrosText(parts.beneficiaryName),
    normalizeCobrosText(parts.categoryName),
    normalizeCobrosText(parts.concept),
    parts.currency,
    String(parts.grossCents),
    String(parts.withholdingCents),
    parts.method,
    normalizeCobrosText(parts.reference),
  ].join('|');
  return createHash('sha256').update(payload).digest('hex');
}

interface ParsedHistoricalRow {
  rowNumber: number;
  dateYmd: string;
  unitId: string | null;
  unitName: string;
  beneficiaryName: string;
  taxId: string | null;
  categoryId: string | null;
  categoryName: string;
  concept: string;
  currency: 'NIO' | 'USD';
  grossCents: number;
  withholdingCents: number;
  withholdingEntity: string | null;
  netCents: number;
  method: 'CASH' | 'TRANSFER' | 'OTHER';
  reference: string | null;
  notes: string | null;
  importHash: string;
}

@Injectable()
export class CobrosDisbursementImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly exchangeRateService: ExchangeRateService,
    private readonly unitsService: CobrosUnitsService,
    private readonly catalogsService: CobrosDisbursementCatalogsService,
  ) {}

  async generateTemplate(businessId: string): Promise<{ filename: string; buffer: Buffer }> {
    await this.catalogsService.assertDisbursementsEnabled(businessId);

    const wb = new exceljs.Workbook();
    wb.creator = 'NEXOL Cobros';
    const ws = wb.addWorksheet('Egresos históricos');

    const headerRow = ws.addRow([...COBROS_DISBURSEMENTS_TEMPLATE_HEADERS]);
    headerRow.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    headerRow.eachCell((cell) => {
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    });

    ws.addRow([
      formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE),
      'General',
      'Proveedor ejemplo',
      'J0310000000000',
      'Servicios básicos',
      'Pago de energía eléctrica',
      'NIO',
      2500,
      0,
      '',
      'Transferencia',
      'REF-001',
      'Ejemplo histórico',
    ]);

    ws.columns = [
      { width: 14 },
      { width: 18 },
      { width: 26 },
      { width: 18 },
      { width: 22 },
      { width: 32 },
      { width: 10 },
      { width: 14 },
      { width: 16 },
      { width: 20 },
      { width: 15 },
      { width: 16 },
      { width: 24 },
    ];

    const ab = await wb.xlsx.writeBuffer();
    return {
      filename: 'Plantilla egresos historicos.xlsx',
      buffer: Buffer.from(ab as ArrayBuffer),
    };
  }

  private async extractRawRows(
    buffer: Buffer,
    originalname: string,
  ): Promise<{ headers: string[]; rows: Array<{ rowNumber: number; values: any[] }> }> {
    const ext = (originalname || '').toLowerCase();
    if (ext.endsWith('.csv')) {
      const records = parseCsv(buffer.toString('utf8'), {
        skip_empty_lines: true,
        relax_column_count: true,
      }) as string[][];
      if (!records.length) {
        throw new BadRequestException('El archivo CSV está vacío.');
      }
      const headers = records[0].map((h) => String(h ?? '').trim());
      const rows = records.slice(1).map((vals, i) => ({
        rowNumber: i + 2,
        values: vals,
      }));
      return { headers, rows };
    }

    const wb = new exceljs.Workbook();
    await wb.xlsx.load(buffer as any);
    const ws = wb.worksheets[0];
    if (!ws) throw new BadRequestException('El archivo Excel no contiene hojas.');

    const headers: string[] = [];
    const firstRow = ws.getRow(1);
    firstRow.eachCell({ includeEmpty: true }, (cell, colNumber) => {
      headers[colNumber - 1] = String(cell.value ?? '').trim();
    });

    const rows: Array<{ rowNumber: number; values: any[] }> = [];
    ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      if (rowNumber === 1) return;
      const values: any[] = [];
      for (let c = 1; c <= headers.length; c++) {
        const val = row.getCell(c).value;
        values.push(
          val && typeof val === 'object' && 'result' in (val as any)
            ? (val as any).result
            : val && typeof val === 'object' && 'text' in (val as any)
              ? (val as any).text
              : val,
        );
      }
      const hasAny = values.some((v) => v !== null && v !== undefined && String(v).trim() !== '');
      if (hasAny) rows.push({ rowNumber, values });
    });

    return { headers, rows };
  }

  private async validateImportBuffer(
    businessId: string,
    file: Express.Multer.File,
  ) {
    if (!file?.buffer) {
      throw new BadRequestException('Adjuntá un archivo Excel (.xlsx) o CSV.');
    }

    const { headers, rows } = await this.extractRawRows(file.buffer, file.originalname);
    if (rows.length === 0) {
      throw new BadRequestException('El archivo no contiene filas de datos para importar.');
    }
    if (rows.length > COBROS_IMPORT_MAX_ROWS) {
      throw new BadRequestException(
        `El archivo supera el máximo permitido de ${COBROS_IMPORT_MAX_ROWS} filas por importación.`,
      );
    }

    const colIndexByKey = new Map<ImportColKey, number>();
    headers.forEach((h, idx) => {
      const key = HEADER_MAP[normalizeCobrosText(h)];
      if (key && !colIndexByKey.has(key)) colIndexByKey.set(key, idx);
    });

    const [multiUnit, categories, existingHashesRows] = await Promise.all([
      this.unitsService.getBusinessMultiUnitState(businessId),
      this.prisma.cobrosExpenseCategory.findMany({ where: { businessId } }),
      this.prisma.cobrosDisbursement.findMany({
        where: { businessId, importHash: { not: null } },
        select: { importHash: true },
      }),
    ]);

    const unitByNorm = new Map<string, { id: string; name: string }>();
    for (const u of multiUnit.units) {
      unitByNorm.set(normalizeCobrosText(u.name), { id: u.id, name: u.name });
      unitByNorm.set(normalizeCobrosText(u.code), { id: u.id, name: u.name });
    }

    const catByNorm = new Map<string, { id: string; name: string }>();
    for (const c of categories) {
      catByNorm.set(normalizeCobrosText(c.name), { id: c.id, name: c.name });
    }

    const existingHashSet = new Set(
      existingHashesRows.map((r) => r.importHash).filter(Boolean) as string[],
    );
    const seenInFileSet = new Set<string>();

    const validRows: ParsedHistoricalRow[] = [];
    const errors: Array<{ rowNumber: number; field: string; message: string }> = [];
    const duplicates: Array<{ rowNumber: number; reason: string }> = [];

    const getCell = (vals: any[], key: ImportColKey) => {
      const idx = colIndexByKey.get(key);
      return idx !== undefined ? vals[idx] : undefined;
    };

    for (const r of rows) {
      const rowErrors: Array<{ field: string; message: string }> = [];

      const dateYmd = parseImportDate(getCell(r.values, 'date'));
      if (!dateYmd) {
        rowErrors.push({ field: 'date', message: 'Fecha inválida (usá AAAA-MM-DD o DD/MM/AAAA).' });
      }

      const beneficiaryName = String(getCell(r.values, 'beneficiary') ?? '').trim();
      if (!beneficiaryName) {
        rowErrors.push({ field: 'beneficiary', message: 'El beneficiario es obligatorio.' });
      }

      const categoryNameRaw = String(getCell(r.values, 'category') ?? '').trim();
      if (!categoryNameRaw) {
        rowErrors.push({ field: 'category', message: 'El rubro es obligatorio.' });
      }

      const concept = String(getCell(r.values, 'concept') ?? '').trim();
      if (!concept) {
        rowErrors.push({ field: 'concept', message: 'El concepto es obligatorio.' });
      }

      const currency = parseCurrency(String(getCell(r.values, 'currency') ?? 'NIO'));
      if (!currency) {
        rowErrors.push({ field: 'currency', message: 'Moneda inválida (usá NIO o USD).' });
      }

      const grossNum = parseMoney(getCell(r.values, 'grossAmount'));
      if (grossNum === null || grossNum <= 0) {
        rowErrors.push({ field: 'grossAmount', message: 'El monto bruto debe ser mayor a cero.' });
      }

      const whRaw = getCell(r.values, 'withholdingAmount');
      const whNum = whRaw === null || whRaw === undefined || String(whRaw).trim() === ''
        ? 0
        : parseMoney(whRaw);
      if (whNum === null || whNum < 0) {
        rowErrors.push({ field: 'withholdingAmount', message: 'El monto retenido no es válido.' });
      } else if (grossNum !== null && grossNum > 0 && whNum > grossNum) {
        rowErrors.push({
          field: 'withholdingAmount',
          message: 'El monto retenido no puede superar el monto bruto.',
        });
      }

      const method = parseMethod(String(getCell(r.values, 'method') ?? 'Efectivo'));
      if (!method) {
        rowErrors.push({ field: 'method', message: 'Método inválido (Efectivo, Transferencia u Otro).' });
      }

      // Unidad
      const unitRaw = String(getCell(r.values, 'unit') ?? '').trim();
      let unitId: string | null = null;
      let unitName = 'General';
      if (unitRaw && normalizeCobrosText(unitRaw) !== 'general') {
        const foundUnit = unitByNorm.get(normalizeCobrosText(unitRaw));
        if (!foundUnit) {
          rowErrors.push({ field: 'unit', message: `La unidad "${unitRaw}" no existe.` });
        } else {
          unitId = foundUnit.id;
          unitName = foundUnit.name;
        }
      }

      if (rowErrors.length > 0) {
        for (const e of rowErrors) {
          errors.push({ rowNumber: r.rowNumber, field: e.field, message: e.message });
        }
        continue;
      }

      const grossCents = toCents(grossNum!);
      const withholdingCents = toCents(whNum!);
      const netCents = grossCents - withholdingCents;
      const matchedCat = catByNorm.get(normalizeCobrosText(categoryNameRaw));
      const reference = String(getCell(r.values, 'reference') ?? '').trim() || null;
      const taxId = String(getCell(r.values, 'taxId') ?? '').trim() || null;
      const notes = String(getCell(r.values, 'notes') ?? '').trim() || null;
      const withholdingEntity =
        String(getCell(r.values, 'withholdingEntity') ?? '').trim() || null;

      const importHash = computeImportHash({
        dateYmd: dateYmd!,
        unitScope: unitId || 'GENERAL',
        beneficiaryName,
        categoryName: matchedCat?.name || categoryNameRaw,
        concept,
        currency: currency!,
        grossCents,
        withholdingCents,
        method: method!,
        reference: reference || '',
      });

      if (existingHashSet.has(importHash)) {
        duplicates.push({
          rowNumber: r.rowNumber,
          reason: 'Ya fue importado previamente.',
        });
        continue;
      }
      if (seenInFileSet.has(importHash)) {
        duplicates.push({
          rowNumber: r.rowNumber,
          reason: 'Fila duplicada dentro del mismo archivo.',
        });
        continue;
      }
      seenInFileSet.add(importHash);

      validRows.push({
        rowNumber: r.rowNumber,
        dateYmd: dateYmd!,
        unitId,
        unitName,
        beneficiaryName,
        taxId,
        categoryId: matchedCat?.id ?? null,
        categoryName: matchedCat?.name || categoryNameRaw,
        concept,
        currency: currency!,
        grossCents,
        withholdingCents,
        withholdingEntity,
        netCents,
        method: method!,
        reference,
        notes,
        importHash,
      });
    }

    return {
      totalRows: rows.length,
      validRows,
      errors,
      duplicates,
    };
  }

  async previewImport(businessId: string, file: Express.Multer.File) {
    await this.catalogsService.assertDisbursementsEnabled(businessId);
    const parsed = await this.validateImportBuffer(businessId, file);

    const invalidRowSet = new Set(parsed.errors.map((e) => e.rowNumber));

    return {
      totalRows: parsed.totalRows,
      validCount: parsed.validRows.length,
      invalidCount: invalidRowSet.size,
      duplicateCount: parsed.duplicates.length,
      errors: parsed.errors,
      duplicates: parsed.duplicates,
      preview: parsed.validRows.slice(0, 50).map((r) => ({
        rowNumber: r.rowNumber,
        date: r.dateYmd,
        unitName: r.unitName,
        beneficiaryName: r.beneficiaryName,
        categoryName: r.categoryName,
        concept: r.concept,
        currency: r.currency,
        grossAmount: fromCents(r.grossCents),
        withholdingAmount: fromCents(r.withholdingCents),
        netAmount: fromCents(r.netCents),
        method: r.method,
        reference: r.reference,
      })),
    };
  }

  async applyImport(
    businessId: string,
    file: Express.Multer.File,
    actor: JwtPayload,
  ) {
    await this.catalogsService.assertDisbursementsEnabled(businessId);
    const parsed = await this.validateImportBuffer(businessId, file);
    const invalidRowSet = new Set(parsed.errors.map((e) => e.rowNumber));

    if (parsed.validRows.length === 0) {
      return {
        totalRows: parsed.totalRows,
        imported: 0,
        skippedDuplicates: parsed.duplicates.length,
        invalidCount: invalidRowSet.size,
        errors: parsed.errors,
        duplicates: parsed.duplicates,
      };
    }

    const [rateInfo, uRow] = await Promise.all([
      this.exchangeRateService.getCurrentRate(businessId),
      this.prisma.user.findUnique({ where: { id: actor.sub }, select: { name: true } }),
    ]);
    const actorName = actor.name || uRow?.name || null;

    let imported = 0;
    let skippedDuplicates = parsed.duplicates.length;

    await this.prisma.$transaction(
      async (tx) => {
        // Crear rubros faltantes si el Excel trae rubros nuevos
        const existingCats = await tx.cobrosExpenseCategory.findMany({
          where: { businessId },
        });
        const catMap = new Map<string, string>(
          existingCats.map((c) => [normalizeCobrosText(c.name), c.id]),
        );

        for (const r of parsed.validRows) {
          let categoryId = r.categoryId || catMap.get(normalizeCobrosText(r.categoryName));
          if (!categoryId) {
            const newCat = await tx.cobrosExpenseCategory.create({
              data: { businessId, name: r.categoryName.slice(0, 100), isActive: true },
            });
            categoryId = newCat.id;
            catMap.set(normalizeCobrosText(newCat.name), newCat.id);
          }

          const dupInTx = await tx.cobrosDisbursement.findUnique({
            where: {
              businessId_importHash: { businessId, importHash: r.importHash },
            },
            select: { id: true },
          });
          if (dupInTx) {
            skippedDuplicates++;
            continue;
          }

          const rateNum = r.currency === 'USD' ? Number(rateInfo.rate) : 1;
          const grossNioCents =
            r.currency === 'USD' ? Math.round(r.grossCents * rateNum) : r.grossCents;
          const whNioCents =
            r.currency === 'USD'
              ? Math.round(r.withholdingCents * rateNum)
              : r.withholdingCents;
          const netNioCents = grossNioCents - whNioCents;
          const dateUtc = parseLocalDateToUtc(r.dateYmd, '12:00:00.000');
          const disbId = randomUUID();

          // Históricos: NO mueven caja (fromCashRegister = false, registerId = null)
          // y NO gastan correlativos (authorizationNumber = null, voucherNumber = null)
          const expense = await tx.cobrosExpense.create({
            data: {
              businessId,
              unitId: r.unitId,
              date: dateUtc,
              categoryId,
              description: `[Histórico] ${r.beneficiaryName} — ${r.concept}`.slice(0, 300),
              amount: toDec2(r.grossCents),
              currency: r.currency,
              exchangeRate: new Prisma.Decimal(rateNum.toFixed(4)),
              amountNio: toDec2(grossNioCents),
              method: r.method,
              reference: r.reference,
              fromCashRegister: false,
              registerId: null,
              disbursementId: disbId,
              createdById: actor.sub,
              createdByName: actorName,
              status: 'ACTIVE',
            },
          });

          await tx.cobrosDisbursement.create({
            data: {
              id: disbId,
              businessId,
              unitId: r.unitId,
              status: 'PAID',
              authorizationNumber: null,
              voucherNumber: null,
              beneficiaryId: null,
              beneficiaryName: r.beneficiaryName,
              beneficiaryTaxId: r.taxId,
              categoryId,
              concept: r.concept,
              date: dateUtc,
              currency: r.currency,
              exchangeRate: new Prisma.Decimal(rateNum.toFixed(4)),
              grossAmount: toDec2(r.grossCents),
              grossAmountNio: toDec2(grossNioCents),
              withholdingBase: toDec2(r.grossCents),
              totalWithholdings: toDec2(r.withholdingCents),
              totalWithholdingsNio: toDec2(whNioCents),
              netAmount: toDec2(r.netCents),
              netAmountNio: toDec2(netNioCents),
              method: r.method,
              reference: r.reference,
              fromCashRegister: false,
              registerId: null,
              expenseId: expense.id,
              notes: r.notes,
              isHistorical: true,
              importHash: r.importHash,
              requestedById: actor.sub,
              requestedByName: actorName,
              requestedAt: dateUtc,
              paidById: actor.sub,
              paidByName: actorName,
              paidAt: dateUtc,
            },
          });

          imported++;
        }

        await this.auditService.record(
          {
            businessId,
            userId: actor.sub,
            userRole: actor.role || UserRole.ENCARGADO,
            action: 'COBROS_DISBURSEMENTS_HISTORICAL_IMPORTED',
            entityType: 'CobrosDisbursement',
            entityId: businessId,
            after: {
              totalRows: parsed.totalRows,
              imported,
              skippedDuplicates,
              invalidCount: invalidRowSet.size,
            },
            reason: `Importación histórica de ${imported} egresos desde Excel`,
          },
          tx,
        );
      },
      { timeout: 60000 },
    );

    return {
      totalRows: parsed.totalRows,
      imported,
      skippedDuplicates,
      invalidCount: invalidRowSet.size,
      errors: parsed.errors,
      duplicates: parsed.duplicates,
    };
  }
}
