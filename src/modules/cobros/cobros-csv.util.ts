import { BadRequestException } from '@nestjs/common';
import {
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
  formatYearMonthDay,
  getDaysInMonth,
  parseLocalDateToUtc,
} from '../../common/utils/date.util';
import { COBROS_MAX_REPORT_DAYS } from '../../common/utils/cobros.util';

export type CsvCellValue = string | number | boolean | null | undefined;

/**
 * Neutraliza fórmulas de Excel (CSV injection) en celdas de texto libre:
 * si el texto comienza con `=`, `+`, `-`, `@`, tab o retorno de carro,
 * antepone una comilla simple `'` para evitar ejecución en Excel.
 * Los valores numéricos (`typeof v === 'number'`) se conservan como número
 * (por ejemplo diferencias negativas como `-15.50`).
 */
export function formatCsvCell(value: CsvCellValue): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return '';
    return String(value);
  }
  if (typeof value === 'boolean') {
    return value ? 'Sí' : 'No';
  }
  let text = String(value);
  if (/^[\t\r\n]*[=+\-@\t\r]/.test(text)) {
    text = `'${text}`;
  }
  const escaped = text.replace(/"/g, '""');
  return `"${escaped}"`;
}

/**
 * Construye un CSV con BOM UTF-8 (`\uFEFF`) y saltos CRLF (`\r\n`) para abrir directo en Excel
 * preservando tildes y ñ sin dependencias externas.
 */
export function buildUtf8BomCsv(
  headers: string[],
  rows: CsvCellValue[][],
): string {
  const lines: string[] = [];
  lines.push(headers.map((h) => formatCsvCell(h)).join(','));
  for (const row of rows) {
    lines.push(row.map((cell) => formatCsvCell(cell)).join(','));
  }
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export function validateCobrosYmd(raw: string, fieldLabel: string): string {
  const clean = String(raw || '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean);
  if (!match) {
    throw new BadRequestException(`${fieldLabel} debe tener formato YYYY-MM-DD.`);
  }
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > getDaysInMonth(y, m)) {
    throw new BadRequestException(
      `${fieldLabel} no corresponde a un día real del calendario.`,
    );
  }
  return clean;
}

export function calendarDaysDiff(fromYmd: string, toYmd: string): number {
  const [fy, fm, fd] = fromYmd.split('-').map(Number);
  const [ty, tm, td] = toYmd.split('-').map(Number);
  const a = Date.UTC(fy, fm - 1, fd);
  const b = Date.UTC(ty, tm - 1, td);
  return Math.round((b - a) / (24 * 60 * 60 * 1000));
}

export interface CobrosReportDateRange {
  fromYmd: string;
  toYmd: string;
  startUtc: Date;
  endUtc: Date;
}

/**
 * Resuelve el rango de fechas de reportes en America/Managua.
 * Por defecto cubre desde el día 1 del mes en curso hasta hoy.
 * Rechaza con 400 si `from > to` o si el rango supera 400 días.
 */
export function resolveCobrosReportDateRange(
  from?: string,
  to?: string,
): CobrosReportDateRange {
  const todayYmd = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
  const year = Number(todayYmd.slice(0, 4));
  const month = Number(todayYmd.slice(5, 7));
  const monthStartYmd = formatYearMonthDay(year, month, 1);

  const cleanFrom = from?.trim();
  const cleanTo = to?.trim();

  const fromYmd = cleanFrom
    ? validateCobrosYmd(cleanFrom, 'La fecha inicial (from)')
    : cleanTo
      ? validateCobrosYmd(cleanTo, 'La fecha final (to)')
      : monthStartYmd;
  const toYmd = cleanTo
    ? validateCobrosYmd(cleanTo, 'La fecha final (to)')
    : cleanFrom
      ? fromYmd
      : todayYmd;

  if (fromYmd > toYmd) {
    throw new BadRequestException(
      'La fecha inicial (from) no puede ser posterior a la fecha final (to).',
    );
  }

  const days = calendarDaysDiff(fromYmd, toYmd) + 1;
  if (days > COBROS_MAX_REPORT_DAYS) {
    throw new BadRequestException(
      `El rango de fechas no puede superar ${COBROS_MAX_REPORT_DAYS} días (solicitaste ${days} días).`,
    );
  }

  return {
    fromYmd,
    toYmd,
    startUtc: parseLocalDateToUtc(fromYmd, '00:00:00.000', DEFAULT_BUSINESS_TIMEZONE),
    endUtc: parseLocalDateToUtc(toYmd, '23:59:59.999', DEFAULT_BUSINESS_TIMEZONE),
  };
}
