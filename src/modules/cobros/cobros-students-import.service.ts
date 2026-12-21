import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { randomUUID } from 'crypto';
import * as exceljs from 'exceljs';
import { parse as parseCsv } from 'csv-parse/sync';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import { AuditService } from '../pos/audit/audit.service';
import {
  COBROS_IMPORT_MAX_ROWS,
  COBROS_STUDENTS_EXPORT_HEADERS,
  COBROS_STUDENTS_TEMPLATE_HEADERS,
  escapeLikePattern,
  formatStudentCode,
  formatUnitStudentCode,
  normalizeCobrosPhone,
  normalizeCobrosText,
  PG_ACCENT_DST,
  PG_ACCENT_SRC,
} from '../../common/utils/cobros.util';
import {
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
  getDaysInMonth,
  parseLocalDateToUtc,
} from '../../common/utils/date.util';
import { buildUtf8BomCsv } from './cobros-csv.util';
import { CobrosChargesService } from './cobros-charges.service';
import {
  COBROS_GENERIC_DEFAULT_GROUP_LEVEL,
  COBROS_GENERIC_DEFAULT_GROUP_NAME,
  CobrosUnitsService,
} from './cobros-units.service';
import {
  ExportCobrosStudentsQueryDto,
  ImportCobrosFileQueryDto,
  ImportCobrosStudentRowDto,
  ImportCobrosStudentsDto,
} from './dto/cobros-students-import.dto';

type ImportFieldKey =
  | 'code'
  | 'fullName'
  | 'groupName'
  | 'section'
  | 'tutorName'
  | 'tutorPhone'
  | 'tutorIdNumber'
  | 'enrolledAt'
  | 'notes';

interface HeaderColumnSpec {
  field: ImportFieldKey;
  label: string;
  required: boolean;
}

interface RawImportRowValues {
  code: string;
  fullName: string;
  groupName: string;
  section: string;
  tutorName: string;
  tutorPhone: string;
  tutorIdNumber: string;
  enrolledAt: string;
  notes: string;
}

const IMPORT_HEADER_SPECS: Record<string, HeaderColumnSpec> = {
  [normalizeCobrosText('Código')]: { field: 'code', label: 'Código', required: false },
  [normalizeCobrosText('Nombre completo')]: {
    field: 'fullName',
    label: 'Nombre completo',
    required: true,
  },
  [normalizeCobrosText('Grado')]: { field: 'groupName', label: 'Grado', required: true },
  [normalizeCobrosText('Grupo')]: { field: 'groupName', label: 'Grupo', required: false },
  [normalizeCobrosText('Sección')]: { field: 'section', label: 'Sección', required: false },
  [normalizeCobrosText('Nombre del tutor')]: {
    field: 'tutorName',
    label: 'Nombre del tutor',
    required: true,
  },
  [normalizeCobrosText('Teléfono del tutor')]: {
    field: 'tutorPhone',
    label: 'Teléfono del tutor',
    required: true,
  },
  [normalizeCobrosText('Teléfono')]: {
    field: 'tutorPhone',
    label: 'Teléfono',
    required: false,
  },
  [normalizeCobrosText('Cédula del tutor')]: {
    field: 'tutorIdNumber',
    label: 'Cédula del tutor',
    required: false,
  },
  [normalizeCobrosText('Fecha de ingreso')]: {
    field: 'enrolledAt',
    label: 'Fecha de ingreso',
    required: false,
  },
  [normalizeCobrosText('Notas')]: { field: 'notes', label: 'Notas', required: false },
};

const COBROS_CLIENTS_TEMPLATE_HEADERS = [
  'Código',
  'Nombre completo',
  'Grupo',
  'Teléfono',
  'Fecha de ingreso',
  'Notas',
] as const;

const REQUIRED_IMPORT_FIELDS: HeaderColumnSpec[] = Object.values(IMPORT_HEADER_SPECS).filter(
  (spec) => spec.required,
);

const BAD_FILE_MESSAGE =
  'No se pudo leer el archivo. Guardalo como Excel (.xlsx) y volvé a intentarlo.';

function neutralizeExcelFormula(value: string): string {
  if (!value) return '';
  if (/^[\t\r\n]*[=+\-@\t\r]/.test(value)) {
    return `'${value}`;
  }
  return value;
}

function unwrapExcelCellValue(val: any): any {
  if (val === null || val === undefined || val instanceof Date) return val;
  if (typeof val === 'object') {
    if ('result' in val) {
      const res = (val as any).result;
      if (res && typeof res === 'object' && 'error' in res) return '';
      return res ?? '';
    }
    if (Array.isArray((val as any).richText)) {
      return (val as any).richText.map((r: any) => r?.text ?? '').join('');
    }
    if ('text' in val) {
      return unwrapExcelCellValue((val as any).text);
    }
  }
  return val;
}

function formatUtcDateToYmd(d: Date): string {
  const yyyy = String(d.getUTCFullYear()).padStart(4, '0');
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(d.getUTCDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd}`;
}

function ymdToExcelUtcDate(ymd: string): Date {
  const [y, m, d] = ymd.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function cellValueToCleanString(val: any, isCodeOrPhone = false): string {
  const unwrapped = unwrapExcelCellValue(val);
  if (unwrapped === null || unwrapped === undefined) return '';
  if (typeof unwrapped === 'number') {
    if (!Number.isFinite(unwrapped)) return '';
    if (isCodeOrPhone && Number.isInteger(unwrapped)) {
      return unwrapped.toFixed(0);
    }
    return String(unwrapped).trim();
  }
  if (unwrapped instanceof Date) {
    if (Number.isNaN(unwrapped.getTime())) return '';
    return formatUtcDateToYmd(unwrapped);
  }
  if (typeof unwrapped === 'boolean') {
    return unwrapped ? 'SI' : 'NO';
  }
  return String(unwrapped).trim();
}

function parseDateCellToYmd(val: any): { ymd?: string; rawDisplay: string } {
  const unwrapped = unwrapExcelCellValue(val);
  if (unwrapped === null || unwrapped === undefined) {
    return { ymd: undefined, rawDisplay: '' };
  }

  if (unwrapped instanceof Date) {
    if (Number.isNaN(unwrapped.getTime())) {
      return { ymd: 'fecha inválida', rawDisplay: '' };
    }
    const ymd = formatUtcDateToYmd(unwrapped);
    const [yyyy, mm, dd] = ymd.split('-');
    return { ymd, rawDisplay: `${dd}/${mm}/${yyyy}` };
  }

  if (typeof unwrapped === 'number') {
    if (!Number.isFinite(unwrapped)) {
      return { ymd: String(unwrapped), rawDisplay: String(unwrapped) };
    }
    // Serial de Excel: 1 = 1900-01-01; desde 61 el epoch UTC exacto es 1899-12-30
    if (unwrapped >= 1 && unwrapped <= 2958465) {
      const wholeDays = Math.floor(unwrapped);
      const epochMs =
        wholeDays < 60
          ? Date.UTC(1899, 11, 31) + wholeDays * 86_400_000
          : Date.UTC(1899, 11, 30) + wholeDays * 86_400_000;
      const d = new Date(epochMs);
      const ymd = formatUtcDateToYmd(d);
      const [yyyy, mm, dd] = ymd.split('-');
      return { ymd, rawDisplay: `${dd}/${mm}/${yyyy}` };
    }
    const rawStr = String(unwrapped);
    return { ymd: rawStr, rawDisplay: rawStr };
  }

  const trimmed = String(unwrapped).trim();
  if (!trimmed) {
    return { ymd: undefined, rawDisplay: '' };
  }

  // YYYY-MM-DD o YYYY/MM/DD (con o sin ceros a la izquierda)
  const isoMatch = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(trimmed);
  if (isoMatch) {
    const yyyy = isoMatch[1];
    const mm = isoMatch[2].padStart(2, '0');
    const dd = isoMatch[3].padStart(2, '0');
    return { ymd: `${yyyy}-${mm}-${dd}`, rawDisplay: trimmed };
  }

  // DD/MM/YYYY, D/M/YYYY, DD-MM-YYYY, D-M-YYYY
  const dmyMatch = /^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/.exec(trimmed);
  if (dmyMatch) {
    const dd = dmyMatch[1].padStart(2, '0');
    const mm = dmyMatch[2].padStart(2, '0');
    const yyyy = dmyMatch[3];
    return { ymd: `${yyyy}-${mm}-${dd}`, rawDisplay: trimmed };
  }

  // Texto no reconocido: se deja pasar tal cual para que 365a marque el error en esa fila
  return { ymd: trimmed, rawDisplay: trimmed };
}

function detectCsvDelimiter(content: string): ',' | ';' {
  const withoutBom = content.replace(/^\uFEFF/, '');
  const firstLine = withoutBom
    .split(/\r?\n/)
    .find((line) => line.trim().length > 0) ?? '';
  let inQuotes = false;
  let commas = 0;
  let semicolons = 0;
  for (let i = 0; i < firstLine.length; i++) {
    const ch = firstLine[i];
    if (ch === '"') {
      if (inQuotes && firstLine[i + 1] === '"') {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (!inQuotes) {
      if (ch === ',') commas++;
      else if (ch === ';') semicolons++;
    }
  }
  return semicolons > commas ? ';' : ',';
}

function cleanText(val: any): string {
  if (val === null || val === undefined) return '';
  return String(val).trim();
}

function parseImportEnrolledAt(raw: string): { date?: Date; error?: string } {
  const trimmed = raw.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) {
    return {
      error: `La fecha de ingreso "${trimmed}" no es válida (usá formato YYYY-MM-DD con año entre 2000 y 2100).`,
    };
  }
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > getDaysInMonth(y, m)) {
    return {
      error: `La fecha de ingreso "${trimmed}" no es una fecha real o está fuera del rango 2000–2100.`,
    };
  }
  return { date: parseLocalDateToUtc(trimmed, '12:00:00.000') };
}

export type ImportFamilyAction = 'NEW' | 'EXISTING' | 'SAME_AS_ROW';

interface PreparedValidRow {
  rowNumber: number;
  code: string | null;
  fullName: string;
  groupId: string;
  groupName: string;
  section: string | null;
  familyId: string;
  familyAction: ImportFamilyAction;
  enrolledAt: Date;
  notes: string | null;
}

@Injectable()
export class CobrosStudentsImportService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly chargesService: CobrosChargesService,
    private readonly unitsService: CobrosUnitsService,
  ) {}

  /**
   * 365a — Importación masiva de alumnos desde Excel (validación previa `dryRun: true`
   * o importación atómica `dryRun: false` en una sola transacción).
   */
  async importStudents(
    businessId: string,
    dto: ImportCobrosStudentsDto,
    actor: JwtPayload,
  ) {
    if (!Array.isArray(dto.rows) || dto.rows.length === 0) {
      throw new BadRequestException('Debés enviar al menos una fila para importar.');
    }
    if (dto.rows.length > COBROS_IMPORT_MAX_ROWS) {
      throw new BadRequestException(
        `No podés importar más de ${COBROS_IMPORT_MAX_ROWS} alumnos por solicitud.`,
      );
    }

    const targetUnit = await this.unitsService.resolveTargetUnit(
      businessId,
      dto.unitId,
      this.prisma,
      { requireActive: true },
    );
    const targetUnitId = targetUnit?.id ?? null;
    const isGenericUnit = Boolean(targetUnit && targetUnit.verticalType !== 'COLEGIO');

    // 1. Precarga en memoria (3 consultas planas, cero N+1)
    const [allBusinessGroups, existingFamilies, existingStudents] = await Promise.all([
      this.prisma.cobrosGroup.findMany({
        where: { businessId },
        select: { id: true, name: true, unitId: true, isActive: true },
      }),
      this.prisma.cobrosFamily.findMany({
        where: {
          businessId,
          ...(targetUnitId ? { unitId: targetUnitId } : {}),
        },
        select: { id: true, tutorName: true, tutorPhone: true, tutorIdNumber: true },
        orderBy: [{ createdAt: 'asc' }],
      }),
      this.prisma.cobrosStudent.findMany({
        where: { businessId },
        select: { id: true, unitId: true, code: true, fullName: true, familyId: true, status: true },
      }),
    ]);

    const activeGroups = allBusinessGroups.filter(
      (g) => g.isActive && (!targetUnitId || g.unitId === targetUnitId),
    );
    const unitInactiveGroupsByNorm = new Map<string, { id: string; name: string }>();
    const otherUnitGroupsByNorm = new Map<string, { id: string; name: string }>();
    if (isGenericUnit && targetUnitId) {
      for (const g of allBusinessGroups) {
        const key = normalizeCobrosText(g.name);
        if (g.unitId === targetUnitId && !g.isActive) {
          if (!unitInactiveGroupsByNorm.has(key)) {
            unitInactiveGroupsByNorm.set(key, { id: g.id, name: g.name });
          }
        } else if (g.unitId !== targetUnitId) {
          if (!otherUnitGroupsByNorm.has(key)) {
            otherUnitGroupsByNorm.set(key, { id: g.id, name: g.name });
          }
        }
      }
    }

    const existingGenericClientByName = new Map<string, string>();
    if (isGenericUnit && targetUnitId) {
      for (const st of existingStudents) {
        if (st.unitId === targetUnitId && st.status === 'ACTIVE') {
          const normName = normalizeCobrosText(st.fullName);
          if (normName && !existingGenericClientByName.has(normName)) {
            existingGenericClientByName.set(normName, st.code);
          }
        }
      }
    }
    const newGenericGroupsByNorm = new Map<string, string>();
    const usedNewGenericGroupKeys = new Set<string>();

    // Índice de grados activos normalizados (detecta ambigüedad si 2 grados coinciden al normalizar)
    const groupsByNormName = new Map<string, Array<{ id: string; name: string }>>();
    for (const g of activeGroups) {
      const key = normalizeCobrosText(g.name);
      const list = groupsByNormName.get(key);
      if (list) list.push(g);
      else groupsByNormName.set(key, [g]);
    }

    // Índice de familias existentes por teléfono normalizado (solo dígitos, sin 505 si 11 dígitos)
    const existingFamilyByPhone = new Map<
      string,
      { id: string; tutorName: string; normTutorName: string; tutorPhone: string }
    >();
    for (const f of existingFamilies) {
      const normPhone = normalizeCobrosPhone(f.tutorPhone);
      if (normPhone && !existingFamilyByPhone.has(normPhone)) {
        existingFamilyByPhone.set(normPhone, {
          id: f.id,
          tutorName: f.tutorName,
          normTutorName: normalizeCobrosText(f.tutorName),
          tutorPhone: f.tutorPhone,
        });
      }
    }

    // Índices de códigos existentes y alumnos activos por familia
    const existingCodeSet = new Set<string>();
    const existingActiveByFamily = new Map<string, Map<string, string>>();
    for (const st of existingStudents) {
      existingCodeSet.add(st.code.toLowerCase());
      if (st.status === 'ACTIVE') {
        let famMap = existingActiveByFamily.get(st.familyId);
        if (!famMap) {
          famMap = new Map<string, string>();
          existingActiveByFamily.set(st.familyId, famMap);
        }
        const normName = normalizeCobrosText(st.fullName);
        if (normName && !famMap.has(normName)) {
          famMap.set(normName, st.code);
        }
      }
    }

    // 2. Validación fila por fila en memoria
    const seenCodesInFile = new Map<string, number>();
    const seenStudentsInFile = new Map<string, number>(); // `${normPhone}::${normFullName}` -> rowNumber
    const newFamiliesByPhone = new Map<
      string,
      {
        id: string;
        firstRowNumber: number;
        tutorName: string;
        normTutorName: string;
        tutorPhone: string;
        tutorIdNumber: string | null;
      }
    >();

    const usedNewFamilyIds = new Set<string>();
    const usedExistingFamilyIds = new Set<string>();
    const preparedValidRows: PreparedValidRow[] = [];
    const rowResults: Array<any> = [];
    const defaultNow = new Date();

    for (let i = 0; i < dto.rows.length; i++) {
      const raw = dto.rows[i] || {};
      const rowNumber =
        typeof raw.rowNumber === 'number' && Number.isInteger(raw.rowNumber) && raw.rowNumber >= 1
          ? raw.rowNumber
          : i + 2;

      const errors: string[] = [];
      const warnings: string[] = [];

      const code = cleanText(raw.code);
      const fullName = cleanText(raw.fullName);
      const groupName = cleanText(raw.groupName);
      const section = cleanText(raw.section);
      const tutorName = cleanText(raw.tutorName);
      const tutorPhone = cleanText(raw.tutorPhone);
      const tutorIdNumber = cleanText(raw.tutorIdNumber);
      const enrolledAtRaw = cleanText(raw.enrolledAt);
      const notes = cleanText(raw.notes);

      // Nombre completo
      if (!fullName) {
        errors.push(
          isGenericUnit
            ? 'El nombre completo del cliente es obligatorio.'
            : 'El nombre completo del alumno es obligatorio.',
        );
      } else if (fullName.length > 160) {
        errors.push('El nombre completo no puede superar 160 caracteres.');
      }

      // Grado / Grupo
      let matchedGroup: { id: string; name: string } | null = null;
      let groupAction: 'EXISTING' | 'NEW' = 'EXISTING';
      let pendingNewGroupNormKey: string | null = null;
      if (isGenericUnit) {
        const desiredGroupName = groupName || COBROS_GENERIC_DEFAULT_GROUP_NAME;
        if (desiredGroupName.length > 100) {
          errors.push('El nombre del grupo no puede superar 100 caracteres.');
        } else {
          const normGroupKey = normalizeCobrosText(desiredGroupName);
          const matches = groupsByNormName.get(normGroupKey) || [];
          if (matches.length === 1) {
            matchedGroup = matches[0];
            groupAction = 'EXISTING';
          } else if (matches.length > 1) {
            errors.push(
              `El grupo "${desiredGroupName}" es ambiguo porque coincide con varios grupos activos (${matches.map((m) => m.name).join(', ')}).`,
            );
          } else if (unitInactiveGroupsByNorm.has(normGroupKey)) {
            errors.push(
              `El grupo "${desiredGroupName}" está inactivo en esta unidad. Reactivalo antes de importar.`,
            );
          } else if (otherUnitGroupsByNorm.has(normGroupKey)) {
            errors.push(
              `El grupo "${desiredGroupName}" ya existe en otra unidad de cobro. Usá otro nombre.`,
            );
          } else {
            // Grupo nuevo: se listará en groupsToCreate y se creará en la misma transacción al aplicar
            if (!newGenericGroupsByNorm.has(normGroupKey)) {
              newGenericGroupsByNorm.set(normGroupKey, desiredGroupName);
            }
            const canonicalName = newGenericGroupsByNorm.get(normGroupKey)!;
            matchedGroup = {
              id: `__NEW_GROUP__::${normGroupKey}`,
              name: canonicalName,
            };
            groupAction = 'NEW';
            pendingNewGroupNormKey = normGroupKey;
          }
        }
      } else if (!groupName) {
        errors.push('El grado es obligatorio.');
      } else {
        const matches = groupsByNormName.get(normalizeCobrosText(groupName)) || [];
        if (matches.length === 0) {
          errors.push(
            `El grado "${groupName}" no existe. Crealo en Configuración → Grados y tarifas.`,
          );
        } else if (matches.length > 1) {
          errors.push(
            `El grado "${groupName}" es ambiguo porque coincide con varios grados activos (${matches.map((m) => m.name).join(', ')}). Corregí el nombre en Configuración → Grados y tarifas.`,
          );
        } else {
          matchedGroup = matches[0];
        }
      }

      // Sección, cédula, notas
      if (section.length > 20) {
        errors.push('La sección no puede superar 20 caracteres.');
      }
      if (tutorIdNumber.length > 40) {
        errors.push('La cédula del tutor no puede superar 40 caracteres.');
      }
      if (notes.length > 1000) {
        errors.push('Las notas no pueden superar 1000 caracteres.');
      }

      // Tutor y teléfono normalizado (en unidades no escolares son opcionales: responsable automático)
      const effectiveTutorName = isGenericUnit ? tutorName || fullName : tutorName;
      const effectiveTutorPhone = isGenericUnit ? tutorPhone || 'N/A' : tutorPhone;
      const normPhone = normalizeCobrosPhone(tutorPhone);

      if (!isGenericUnit) {
        if (!tutorName) {
          errors.push('El nombre del tutor es obligatorio.');
        } else if (tutorName.length > 150) {
          errors.push('El nombre del tutor no puede superar 150 caracteres.');
        }

        if (!tutorPhone || !normPhone) {
          errors.push('El teléfono del tutor es obligatorio.');
        } else if (tutorPhone.length > 40) {
          errors.push('El teléfono del tutor no puede superar 40 caracteres.');
        }
      } else if (tutorPhone && tutorPhone.length > 40) {
        errors.push('El teléfono no puede superar 40 caracteres.');
      }

      // Fecha de ingreso (opcional; si viene debe ser válida y entre 2000–2100)
      let parsedEnrolledAt: Date = defaultNow;
      if (enrolledAtRaw) {
        const parsed = parseImportEnrolledAt(enrolledAtRaw);
        if (parsed.error) {
          errors.push(parsed.error);
        } else if (parsed.date) {
          parsedEnrolledAt = parsed.date;
        }
      }

      // Código opcional (no puede existir en BD ni repetirse en el archivo)
      if (code) {
        if (code.length > 32) {
          errors.push('El código del alumno no puede superar 32 caracteres.');
        } else {
          const codeKey = code.toLowerCase();
          if (existingCodeSet.has(codeKey)) {
            errors.push(`El código "${code}" ya está registrado en este negocio.`);
          } else if (seenCodesInFile.has(codeKey)) {
            errors.push(
              `El código "${code}" está repetido en el archivo (fila ${seenCodesInFile.get(codeKey)}).`,
            );
          } else {
            seenCodesInFile.set(codeKey, rowNumber);
          }
        }
      }

      // Resolución de familia y detección de duplicado probable (BD y dentro del archivo)
      let familyAction: ImportFamilyAction = 'NEW';
      let resolvedFamilyId = '';
      const normFullName = normalizeCobrosText(fullName);
      const normTutorName = normalizeCobrosText(effectiveTutorName);

      if (isGenericUnit) {
        if (normFullName) {
          const existingCode = existingGenericClientByName.get(normFullName);
          if (existingCode) {
            errors.push(`Este cliente ya está registrado (${existingCode}).`);
          }
          const prevRow = seenStudentsInFile.get(`generic::${normFullName}`);
          if (prevRow !== undefined) {
            errors.push(`Cliente duplicado dentro del mismo archivo (fila ${prevRow}).`);
          } else {
            seenStudentsInFile.set(`generic::${normFullName}`, rowNumber);
          }
        }
        const newId = randomUUID();
        familyAction = 'NEW';
        resolvedFamilyId = newId;
        newFamiliesByPhone.set(`generic::${newId}`, {
          id: newId,
          firstRowNumber: rowNumber,
          tutorName: effectiveTutorName || fullName,
          normTutorName,
          tutorPhone: effectiveTutorPhone || 'N/A',
          tutorIdNumber: tutorIdNumber || null,
        });
      } else if (normPhone) {
        const existingFam = existingFamilyByPhone.get(normPhone);
        if (existingFam) {
          familyAction = 'EXISTING';
          resolvedFamilyId = existingFam.id;

          if (normFullName) {
            const existingDupCode = existingActiveByFamily
              .get(existingFam.id)
              ?.get(normFullName);
            if (existingDupCode) {
              errors.push(`Este alumno ya está registrado (${existingDupCode}).`);
            }
          }

          if (normTutorName && existingFam.normTutorName !== normTutorName) {
            warnings.push(
              `El teléfono "${tutorPhone}" ya pertenece a la familia de "${existingFam.tutorName}"; el alumno se asociará a esa familia existente.`,
            );
          }
        } else {
          const seenFam = newFamiliesByPhone.get(normPhone);
          if (seenFam) {
            familyAction = 'SAME_AS_ROW';
            resolvedFamilyId = seenFam.id;
            if (normTutorName && seenFam.normTutorName !== normTutorName) {
              warnings.push(
                `El teléfono "${tutorPhone}" ya apareció en la fila ${seenFam.firstRowNumber} con el tutor "${seenFam.tutorName}"; se usará ese nombre de tutor.`,
              );
            }
          } else if (tutorName) {
            const newId = randomUUID();
            familyAction = 'NEW';
            resolvedFamilyId = newId;
            newFamiliesByPhone.set(normPhone, {
              id: newId,
              firstRowNumber: rowNumber,
              tutorName,
              normTutorName,
              tutorPhone,
              tutorIdNumber: tutorIdNumber || null,
            });
          }
        }

        // Duplicado dentro del mismo archivo (mismo nombre sin tildes/mayúsculas + misma familia)
        if (normFullName) {
          const fileStudentKey = `${normPhone}::${normFullName}`;
          const prevRow = seenStudentsInFile.get(fileStudentKey);
          if (prevRow !== undefined) {
            errors.push(
              `Alumno duplicado dentro del mismo archivo (fila ${prevRow}).`,
            );
          } else {
            seenStudentsInFile.set(fileStudentKey, rowNumber);
          }
        }
      }

      if (errors.length > 0) {
        rowResults.push({
          rowNumber,
          status: 'ERROR',
          ...(fullName ? { fullName } : {}),
          ...(groupName ? { groupName } : {}),
          errors,
          ...(warnings.length > 0 ? { warnings } : {}),
        });
      } else {
        if (familyAction === 'EXISTING') {
          usedExistingFamilyIds.add(resolvedFamilyId);
        } else {
          usedNewFamilyIds.add(resolvedFamilyId);
        }
        if (pendingNewGroupNormKey) {
          usedNewGenericGroupKeys.add(pendingNewGroupNormKey);
        }

        preparedValidRows.push({
          rowNumber,
          code: code || null,
          fullName,
          groupId: matchedGroup!.id,
          groupName: matchedGroup!.name,
          section: section || null,
          familyId: resolvedFamilyId,
          familyAction,
          enrolledAt: parsedEnrolledAt,
          notes: notes || null,
        });

        rowResults.push({
          rowNumber,
          status: 'OK',
          code: code || null,
          fullName,
          groupName: matchedGroup!.name,
          ...(isGenericUnit ? { groupAction } : {}),
          familyAction,
          warnings,
        });
      }
    }

    const totalRows = dto.rows.length;
    const validRows = preparedValidRows.length;
    const errorRows = totalRows - validRows;
    const newFamilies = usedNewFamilyIds.size;
    const existingFamiliesCount = usedExistingFamilyIds.size;
    const groupsToCreate = isGenericUnit
      ? Array.from(usedNewGenericGroupKeys).map((k) => newGenericGroupsByNorm.get(k)!)
      : [];

    const previewResponse = {
      dryRun: Boolean(dto.dryRun),
      totalRows,
      validRows,
      errorRows,
      newFamilies,
      existingFamilies: existingFamiliesCount,
      ...(isGenericUnit ? { groupsToCreate } : {}),
      rows: rowResults,
    };

    if (dto.dryRun) {
      return previewResponse;
    }

    // dryRun: false — si hay cualquier fila con error, rechazar sin importar nada
    if (errorRows > 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'COBROS_IMPORT_HAS_ERRORS',
        message: `No se importó ningún alumno porque hay ${errorRows} fila(s) con errores. Corregilas e intentá de nuevo.`,
        ...previewResponse,
      });
    }

    const generateCharges = Boolean(dto.generateCharges);

    // 3. Importación atómica en UNA sola transacción
    try {
      return await this.prisma.$transaction(
        async (tx) => {
          // 3a. Bloquear contador de códigos con FOR UPDATE y reservar códigos automáticos necesarios
          let cursor = 0;
          let unitStudentPrefix: string | null = null;
          if (targetUnitId) {
            const unitRows = await tx.$queryRaw<
              Array<{ lastStudentNumber: number; studentPrefix: string }>
            >(Prisma.sql`
              SELECT "lastStudentNumber", "studentPrefix" FROM "cobros_units"
              WHERE "id" = ${targetUnitId} AND "businessId" = ${businessId}
              FOR UPDATE
            `);
            cursor = Number(unitRows[0]?.lastStudentNumber ?? 0);
            unitStudentPrefix = unitRows[0]?.studentPrefix || 'A';
          } else {
            await tx.$executeRaw(Prisma.sql`
              INSERT INTO "cobros_student_counters" ("businessId", "lastNumber")
              VALUES (${businessId}, 0)
              ON CONFLICT ("businessId") DO NOTHING
            `);

            const counterRows = await tx.$queryRaw<Array<{ lastNumber: number }>>(Prisma.sql`
              SELECT "lastNumber" FROM "cobros_student_counters"
              WHERE "businessId" = ${businessId}
              FOR UPDATE
            `);
            cursor = Number(counterRows[0]?.lastNumber ?? 0);
          }

          const currentDbCodes = await tx.cobrosStudent.findMany({
            where: { businessId },
            select: { code: true },
          });
          const occupiedCodes = new Set(
            currentDbCodes.map((r) => r.code.toLowerCase()),
          );

          // Verificar que ningún código manual del lote colisionó de forma concurrente
          for (const row of preparedValidRows) {
            if (row.code) {
              const key = row.code.toLowerCase();
              if (occupiedCodes.has(key)) {
                throw new ConflictException({
                  statusCode: 409,
                  error: 'Conflict',
                  code: 'COBROS_STUDENT_CODE_TAKEN',
                  message: `El código "${row.code}" (fila ${row.rowNumber}) ya fue registrado por otro usuario. Volvé a validar e intentá de nuevo.`,
                });
              }
              occupiedCodes.add(key);
            }
          }

          // Asignar códigos automáticos A-NNNN saltando cualquier código ocupado
          const needsAutoCount = preparedValidRows.filter((r) => !r.code).length;
          const assignedCodes: string[] = [];
          for (const row of preparedValidRows) {
            if (row.code) {
              assignedCodes.push(row.code);
            } else {
              let candidate = '';
              for (let guard = 0; guard < 100000; guard++) {
                cursor++;
                candidate = unitStudentPrefix
                  ? formatUnitStudentCode(unitStudentPrefix, cursor)
                  : formatStudentCode(cursor);
                if (!occupiedCodes.has(candidate.toLowerCase())) {
                  occupiedCodes.add(candidate.toLowerCase());
                  break;
                }
              }
              assignedCodes.push(candidate);
            }
          }

          if (needsAutoCount > 0) {
            if (targetUnitId) {
              await tx.cobrosUnit.update({
                where: { id: targetUnitId },
                data: { lastStudentNumber: cursor },
              });
            } else {
              await tx.cobrosStudentCounter.update({
                where: { businessId },
                data: { lastNumber: cursor },
              });
            }
          }

          // 3b. Crear grupos nuevos (solo unidades no escolares) y familias nuevas en la misma transacción
          const createdGroupIdByPlaceholder = new Map<string, string>();
          if (isGenericUnit && targetUnitId && usedNewGenericGroupKeys.size > 0) {
            const maxSortAgg = await tx.cobrosGroup.aggregate({
              where: { businessId },
              _max: { sortOrder: true },
            });
            let nextSortOrder = (maxSortAgg._max.sortOrder ?? -1) + 1;

            for (const normKey of usedNewGenericGroupKeys) {
              const displayName = newGenericGroupsByNorm.get(normKey)!;
              const createdGroup = await tx.cobrosGroup.create({
                data: {
                  businessId,
                  unitId: targetUnitId,
                  name: displayName,
                  level: COBROS_GENERIC_DEFAULT_GROUP_LEVEL,
                  sortOrder: nextSortOrder++,
                  isActive: true,
                },
                select: { id: true },
              });
              createdGroupIdByPlaceholder.set(`__NEW_GROUP__::${normKey}`, createdGroup.id);
            }
          }

          const familiesToCreate = Array.from(newFamiliesByPhone.values())
            .filter((f) => usedNewFamilyIds.has(f.id))
            .map((f) => ({
              id: f.id,
              businessId,
              unitId: targetUnitId,
              tutorName: f.tutorName,
              tutorPhone: f.tutorPhone,
              tutorIdNumber: f.tutorIdNumber,
              ...(isGenericUnit ? { notes: 'Responsable automático' } : {}),
            }));

          if (familiesToCreate.length > 0) {
            await tx.cobrosFamily.createMany({ data: familiesToCreate });
          }

          // 3c. Crear alumnos en bloque (createMany), con createdAt incremental para preservar orden de hermanos
          const baseTimeMs = Date.now();
          const studentsToCreate = preparedValidRows.map((row, idx) => ({
            id: randomUUID(),
            businessId,
            unitId: targetUnitId,
            code: assignedCodes[idx],
            fullName: row.fullName,
            groupId: createdGroupIdByPlaceholder.get(row.groupId) ?? row.groupId,
            section: row.section,
            familyId: row.familyId,
            status: 'ACTIVE',
            enrolledAt: row.enrolledAt,
            notes: row.notes,
            createdAt: new Date(baseTimeMs + idx),
            updatedAt: new Date(baseTimeMs + idx),
          }));

          await tx.cobrosStudent.createMany({ data: studentsToCreate });

          // 3d. Si generateCharges = true, generar cargos iniciales (matrícula del año + mensualidad mes actual)
          let chargesCreated = 0;
          if (generateCharges) {
            const res =
              await this.chargesService.generateInitialChargesForStudentsBatch(
                tx,
                businessId,
                studentsToCreate.map((s) => ({
                  id: s.id,
                  unitId: s.unitId,
                  groupId: s.groupId,
                  familyId: s.familyId,
                  status: s.status,
                  scholarshipType: null,
                  scholarshipValue: null,
                  scholarshipNote: null,
                })),
                actor.sub ?? null,
              );
            chargesCreated = res.created;
          }

          // 3e. Un solo registro de auditoría COBROS_STUDENTS_IMPORTED
          if (actor?.sub) {
            await this.auditService.record(
              {
                businessId,
                userId: actor.sub,
                userRole: actor.role || UserRole.ENCARGADO,
                action: 'COBROS_STUDENTS_IMPORTED',
                entityType: 'CobrosStudent',
                after: {
                  created: studentsToCreate.length,
                  newFamilies: familiesToCreate.length,
                  existingFamilies: existingFamiliesCount,
                  chargesCreated,
                  generateCharges,
                },
                reason: `Importación masiva de ${studentsToCreate.length} alumno(s) desde Excel`,
              },
              tx,
            );
          }

          return {
            created: studentsToCreate.length,
            newFamilies: familiesToCreate.length,
            existingFamilies: existingFamiliesCount,
            chargesCreated,
            ...(isGenericUnit
              ? {
                  createdGroups: createdGroupIdByPlaceholder.size,
                  groupsToCreate,
                }
              : {}),
          };
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'COBROS_STUDENT_CODE_TAKEN',
          message:
            'Uno o más códigos de alumno ya fueron registrados de forma concurrente. Volvé a validar e intentá de nuevo.',
        });
      }
      throw err;
    }
  }

  private async normalizeXlsxBuffer(fileBuffer: Buffer): Promise<Buffer> {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const JSZip = require('jszip');
    const zip = await JSZip.loadAsync(fileBuffer);
    let modified = false;
    for (const [name, entry] of Object.entries<any>(zip.files)) {
      if (!entry.dir && (name.endsWith('.xml') || name.endsWith('.rels'))) {
        const content: string = await entry.async('string');
        const cleaned = content
          .replace(/^\uFEFF/, '')
          .replace(/<x:/g, '<')
          .replace(/<\/x:/g, '</')
          .replace(/\s+xmlns:x=/g, ' xmlns=');
        if (cleaned !== content) {
          zip.file(name, cleaned);
          modified = true;
        }
      }
    }
    return modified ? await zip.generateAsync({ type: 'nodebuffer' }) : fileBuffer;
  }

  private async loadExcelWorkbook(fileBuffer: Buffer): Promise<exceljs.Workbook> {
    const workbook = new exceljs.Workbook();
    try {
      await workbook.xlsx.load(fileBuffer as any);
      if (workbook.worksheets.length > 0) {
        return workbook;
      }
    } catch {
      // Fallback para archivos OpenXML con prefijo explícito `x:` o BOM en XML internos
    }
    const normalizedBuffer = await this.normalizeXlsxBuffer(fileBuffer);
    const fallbackWorkbook = new exceljs.Workbook();
    await fallbackWorkbook.xlsx.load(normalizedBuffer as any);
    if (fallbackWorkbook.worksheets.length === 0) {
      throw new Error('Libro sin hojas');
    }
    return fallbackWorkbook;
  }

  private throwBadFile(): never {
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      code: 'COBROS_IMPORT_BAD_FILE',
      message: BAD_FILE_MESSAGE,
    });
  }

  /**
   * 365c — Lee un archivo .xlsx o .csv y lo traduce al formato exacto de 365a
   * preservando el número real de fila de Excel y los valores originales para `errors-file`.
   */
  private async parseUploadedFileToImportRows(
    file: Express.Multer.File | undefined,
    isGenericUnit = false,
  ): Promise<{
    rows: ImportCobrosStudentRowDto[];
    rawByRowNumber: Map<number, RawImportRowValues>;
  }> {
    if (!file || !file.buffer || file.buffer.length === 0) {
      this.throwBadFile();
    }

    const lowerName = (file.originalname || '').toLowerCase().trim();
    const lowerMime = (file.mimetype || '').toLowerCase().trim();

    if (lowerName.endsWith('.xls') && !lowerName.endsWith('.xlsx')) {
      this.throwBadFile();
    }

    const isXlsx =
      lowerName.endsWith('.xlsx') ||
      lowerMime.includes('spreadsheetml');
    const isCsv =
      !isXlsx &&
      (lowerName.endsWith('.csv') || lowerMime.includes('csv'));

    if (!isXlsx && !isCsv) {
      this.throwBadFile();
    }

    let headerCells: any[] = [];
    const dataEntries: Array<{ rowNumber: number; cells: any[] }> = [];

    if (isXlsx) {
      try {
        const workbook = await this.loadExcelWorkbook(file.buffer);
        const ws =
          workbook.worksheets.find((sheet) => {
            const normSheet = normalizeCobrosText(sheet.name);
            return isGenericUnit
              ? normSheet === 'clientes' || normSheet === 'alumnos'
              : normSheet === 'alumnos';
          }) ?? workbook.worksheets[0];

        if (!ws) {
          this.throwBadFile();
        }

        const headerRow = ws.getRow(1);
        const maxHeaderCol = Math.max(headerRow.cellCount, ws.columnCount, 0);
        for (let col = 1; col <= maxHeaderCol; col++) {
          headerCells.push(unwrapExcelCellValue(headerRow.getCell(col).value));
        }

        ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
          if (rowNumber === 1) return;
          const maxCol = Math.max(maxHeaderCol, row.cellCount);
          const cells: any[] = [];
          for (let col = 1; col <= maxCol; col++) {
            cells.push(unwrapExcelCellValue(row.getCell(col).value));
          }
          dataEntries.push({ rowNumber, cells });
        });
      } catch (err) {
        if (err instanceof BadRequestException) throw err;
        this.throwBadFile();
      }
    } else {
      // Validación básica contra binarios renombrados a .csv (PDF, ZIP/XLSX, bytes NUL)
      const head = file.buffer.subarray(0, 4);
      if (
        file.buffer.includes(0) ||
        (head[0] === 0x50 && head[1] === 0x4b && head[2] === 0x03 && head[3] === 0x04) ||
        head.toString('ascii') === '%PDF'
      ) {
        this.throwBadFile();
      }

      try {
        const text = file.buffer.toString('utf8');
        const delimiter = detectCsvDelimiter(text);
        const parsed: string[][] = parseCsv(text, {
          bom: true,
          delimiter,
          relax_column_count: true,
          skip_empty_lines: false,
        });

        if (!parsed.length) {
          this.throwBadFile();
        }

        headerCells = parsed[0] ?? [];
        for (let i = 1; i < parsed.length; i++) {
          dataEntries.push({ rowNumber: i + 1, cells: parsed[i] ?? [] });
        }
      } catch (err) {
        if (err instanceof BadRequestException) throw err;
        this.throwBadFile();
      }
    }

    // Mapear encabezados de la fila 1 (normalizados sin tildes/mayúsculas)
    const fieldToColIndex = new Map<ImportFieldKey, number>();
    const duplicatedLabels: string[] = [];

    for (let idx = 0; idx < headerCells.length; idx++) {
      const rawHeader = cellValueToCleanString(headerCells[idx]);
      if (!rawHeader) continue;
      const norm = normalizeCobrosText(rawHeader);
      const spec = IMPORT_HEADER_SPECS[norm];
      if (!spec) {
        // Columnas no reconocidas (incluidas Estado, Estado de cuenta, Saldo vencido) se ignoran
        continue;
      }
      if (fieldToColIndex.has(spec.field)) {
        if (!duplicatedLabels.includes(spec.label)) {
          duplicatedLabels.push(spec.label);
        }
      } else {
        fieldToColIndex.set(spec.field, idx);
      }
    }

    if (duplicatedLabels.length > 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'COBROS_IMPORT_BAD_HEADERS',
        message: `El archivo tiene columnas repetidas en el encabezado: ${duplicatedLabels.join(', ')}.`,
        duplicatedHeaders: duplicatedLabels,
      });
    }

    const requiredFields = isGenericUnit
      ? REQUIRED_IMPORT_FIELDS.filter((spec) => spec.field === 'fullName')
      : REQUIRED_IMPORT_FIELDS;

    const missingLabels = requiredFields
      .filter((spec) => !fieldToColIndex.has(spec.field))
      .map((spec) => spec.label);

    if (missingLabels.length > 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'COBROS_IMPORT_BAD_HEADERS',
        message: `Faltan columnas obligatorias en el encabezado: ${missingLabels.join(', ')}.`,
        missingHeaders: missingLabels,
      });
    }

    const getCell = (cells: any[], field: ImportFieldKey): any => {
      const idx = fieldToColIndex.get(field);
      if (idx === undefined || idx >= cells.length) return undefined;
      return cells[idx];
    };

    const rows: ImportCobrosStudentRowDto[] = [];
    const rawByRowNumber = new Map<number, RawImportRowValues>();

    for (const entry of dataEntries) {
      const rawCode = cellValueToCleanString(getCell(entry.cells, 'code'), true);
      const rawFullName = cellValueToCleanString(getCell(entry.cells, 'fullName'));
      const rawGroupName = cellValueToCleanString(getCell(entry.cells, 'groupName'));
      const rawSection = cellValueToCleanString(getCell(entry.cells, 'section'), true);
      const rawTutorName = cellValueToCleanString(getCell(entry.cells, 'tutorName'));
      const rawTutorPhone = cellValueToCleanString(
        getCell(entry.cells, 'tutorPhone'),
        true,
      );
      const rawTutorIdNumber = cellValueToCleanString(
        getCell(entry.cells, 'tutorIdNumber'),
        true,
      );
      const dateParsed = parseDateCellToYmd(getCell(entry.cells, 'enrolledAt'));
      const rawNotes = cellValueToCleanString(getCell(entry.cells, 'notes'));

      // Saltar filas completamente vacías en todas las columnas de importación
      const isEmptyRow =
        !rawCode &&
        !rawFullName &&
        !rawGroupName &&
        !rawSection &&
        !rawTutorName &&
        !rawTutorPhone &&
        !rawTutorIdNumber &&
        !dateParsed.rawDisplay &&
        !rawNotes;

      if (isEmptyRow) continue;

      if (rows.length >= COBROS_IMPORT_MAX_ROWS) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'COBROS_IMPORT_TOO_MANY_ROWS',
          message: `No podés importar más de ${COBROS_IMPORT_MAX_ROWS} alumnos por archivo. Dividilo en archivos de máximo ${COBROS_IMPORT_MAX_ROWS} filas.`,
        });
      }

      rawByRowNumber.set(entry.rowNumber, {
        code: rawCode,
        fullName: rawFullName,
        groupName: rawGroupName,
        section: rawSection,
        tutorName: rawTutorName,
        tutorPhone: rawTutorPhone,
        tutorIdNumber: rawTutorIdNumber,
        enrolledAt: dateParsed.rawDisplay,
        notes: rawNotes,
      });

      rows.push({
        rowNumber: entry.rowNumber,
        code: rawCode || undefined,
        fullName: rawFullName || undefined,
        groupName: rawGroupName || undefined,
        section: rawSection || undefined,
        tutorName: rawTutorName || undefined,
        tutorPhone: rawTutorPhone || undefined,
        tutorIdNumber: rawTutorIdNumber || undefined,
        enrolledAt: dateParsed.ymd,
        notes: rawNotes || undefined,
      });
    }

    if (rows.length === 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'COBROS_IMPORT_EMPTY',
        message: 'El archivo no tiene filas de alumnos para importar.',
      });
    }

    return { rows, rawByRowNumber };
  }

  /**
   * 365c / 388d — Plantilla Excel (.xlsx).
   * - Sin unitId o en unidad COLEGIO: hoja "Alumnos" (9 encabezados + ejemplo) y hoja "Grados".
   * - En unidad GENERICO (no escolar): hoja "Clientes" (5 encabezados sin columnas escolares).
   */
  async generateImportTemplate(
    businessId: string,
    unitId?: string,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const unit = unitId
      ? await this.unitsService.validateUnitBelongsToBusiness(businessId, unitId)
      : null;
    const isGenericUnit = Boolean(unit && unit.verticalType !== 'COLEGIO');

    const todayYmd = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    const workbook = new exceljs.Workbook();
    workbook.creator = 'NEXOL Cobros';
    workbook.created = new Date();

    if (isGenericUnit) {
      const existingGenericGroups = unit
        ? await this.prisma.cobrosGroup.findMany({
            where: { businessId, unitId: unit.id, isActive: true },
            select: { name: true },
            orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
            take: 1,
          })
        : [];
      const wsClientes = workbook.addWorksheet('Clientes');
      wsClientes.columns = [
        { header: COBROS_CLIENTS_TEMPLATE_HEADERS[0], key: 'code', width: 14, style: { numFmt: '@' } },
        { header: COBROS_CLIENTS_TEMPLATE_HEADERS[1], key: 'fullName', width: 32 },
        { header: COBROS_CLIENTS_TEMPLATE_HEADERS[2], key: 'groupName', width: 24 },
        { header: COBROS_CLIENTS_TEMPLATE_HEADERS[3], key: 'phone', width: 20, style: { numFmt: '@' } },
        { header: COBROS_CLIENTS_TEMPLATE_HEADERS[4], key: 'enrolledAt', width: 18, style: { numFmt: 'dd/mm/yyyy' } },
        { header: COBROS_CLIENTS_TEMPLATE_HEADERS[5], key: 'notes', width: 36 },
      ];
      wsClientes.getRow(1).font = { bold: true };

      const sampleRow = wsClientes.addRow({
        code: '',
        fullName: 'Capilla San Pedro',
        groupName: existingGenericGroups[0]?.name ?? COBROS_GENERIC_DEFAULT_GROUP_NAME,
        phone: '8822-3301',
        enrolledAt: ymdToExcelUtcDate(todayYmd),
        notes: 'Fila de ejemplo (podés reemplazarla o borrarla)',
      });
      sampleRow.getCell('code').numFmt = '@';
      sampleRow.getCell('phone').numFmt = '@';
      sampleRow.getCell('enrolledAt').numFmt = 'dd/mm/yyyy';

      const arrayBuf = await workbook.xlsx.writeBuffer();
      return {
        buffer: Buffer.from(arrayBuf),
        filename: 'Plantilla clientes.xlsx',
      };
    }

    const activeGroups = await this.prisma.cobrosGroup.findMany({
      where: {
        businessId,
        isActive: true,
        ...(unit ? { unitId: unit.id } : {}),
      },
      select: { name: true, level: true },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });

    if (activeGroups.length === 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'COBROS_NO_GROUPS',
        message: 'Primero creá los grados en Configuración → Grados y tarifas.',
      });
    }

    // Hoja 1: Alumnos
    const wsAlumnos = workbook.addWorksheet('Alumnos');
    wsAlumnos.columns = [
      { header: COBROS_STUDENTS_TEMPLATE_HEADERS[0], key: 'code', width: 14, style: { numFmt: '@' } },
      { header: COBROS_STUDENTS_TEMPLATE_HEADERS[1], key: 'fullName', width: 30 },
      { header: COBROS_STUDENTS_TEMPLATE_HEADERS[2], key: 'groupName', width: 22 },
      { header: COBROS_STUDENTS_TEMPLATE_HEADERS[3], key: 'section', width: 12, style: { numFmt: '@' } },
      { header: COBROS_STUDENTS_TEMPLATE_HEADERS[4], key: 'tutorName', width: 28 },
      { header: COBROS_STUDENTS_TEMPLATE_HEADERS[5], key: 'tutorPhone', width: 20, style: { numFmt: '@' } },
      { header: COBROS_STUDENTS_TEMPLATE_HEADERS[6], key: 'tutorIdNumber', width: 22, style: { numFmt: '@' } },
      { header: COBROS_STUDENTS_TEMPLATE_HEADERS[7], key: 'enrolledAt', width: 18, style: { numFmt: 'dd/mm/yyyy' } },
      { header: COBROS_STUDENTS_TEMPLATE_HEADERS[8], key: 'notes', width: 34 },
    ];
    wsAlumnos.getRow(1).font = { bold: true };

    const sampleRow = wsAlumnos.addRow({
      code: '',
      fullName: 'María José López',
      groupName: activeGroups[0].name,
      section: 'A',
      tutorName: 'Carlos López',
      tutorPhone: '8822-3301',
      tutorIdNumber: '001-120585-0001A',
      enrolledAt: ymdToExcelUtcDate(todayYmd),
      notes: 'Fila de ejemplo (podés reemplazarla o borrarla)',
    });
    sampleRow.getCell('code').numFmt = '@';
    sampleRow.getCell('section').numFmt = '@';
    sampleRow.getCell('tutorPhone').numFmt = '@';
    sampleRow.getCell('tutorIdNumber').numFmt = '@';
    sampleRow.getCell('enrolledAt').numFmt = 'dd/mm/yyyy';

    // Hoja 2: Grados
    const wsGrados = workbook.addWorksheet('Grados');
    wsGrados.columns = [
      { header: 'Grado', key: 'name', width: 28 },
      { header: 'Nivel', key: 'level', width: 24 },
    ];
    wsGrados.getRow(1).font = { bold: true };
    for (const g of activeGroups) {
      wsGrados.addRow({ name: g.name, level: g.level });
    }

    const arrayBuf = await workbook.xlsx.writeBuffer();
    return {
      buffer: Buffer.from(arrayBuf),
      filename: 'Plantilla alumnos.xlsx',
    };
  }

  /**
   * 365c — Importación desde archivo .xlsx o .csv delegando el 100% de las validaciones
   * y la transacción atómica a `importStudents` (365a).
   */
  async importStudentsFromFile(
    businessId: string,
    file: Express.Multer.File | undefined,
    query: ImportCobrosFileQueryDto,
    actor: JwtPayload,
  ) {
    const unit = query.unitId
      ? await this.unitsService.validateUnitBelongsToBusiness(businessId, query.unitId)
      : null;
    const isGenericUnit = Boolean(unit && unit.verticalType !== 'COLEGIO');
    const { rows } = await this.parseUploadedFileToImportRows(file, isGenericUnit);
    return this.importStudents(
      businessId,
      {
        dryRun: query.dryRun ?? true,
        generateCharges: query.generateCharges ?? false,
        unitId: query.unitId,
        rows,
      },
      actor,
    );
  }

  /**
   * 365c / 388d — Valida el archivo en dryRun y genera un .xlsx con únicamente las filas con error.
   * Si no hay errores responde 400 COBROS_IMPORT_NO_ERRORS.
   */
  async buildImportErrorsWorkbook(
    businessId: string,
    file: Express.Multer.File | undefined,
    actor: JwtPayload,
    unitId?: string,
  ): Promise<{ buffer: Buffer; filename: string }> {
    const unit = unitId
      ? await this.unitsService.validateUnitBelongsToBusiness(businessId, unitId)
      : null;
    const isGenericUnit = Boolean(unit && unit.verticalType !== 'COLEGIO');

    const { rows, rawByRowNumber } = await this.parseUploadedFileToImportRows(
      file,
      isGenericUnit,
    );
    const analysis = (await this.importStudents(
      businessId,
      {
        dryRun: true,
        generateCharges: false,
        unitId,
        rows,
      },
      actor,
    )) as {
      rows: Array<{
        rowNumber: number;
        status: 'OK' | 'ERROR';
        errors: string[];
      }>;
    };

    const errorRows = analysis.rows.filter((r) => r.status === 'ERROR');
    if (errorRows.length === 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'COBROS_IMPORT_NO_ERRORS',
        message: 'El archivo no tiene filas con errores.',
      });
    }

    const todayYmd = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    const workbook = new exceljs.Workbook();
    workbook.creator = 'NEXOL Cobros';
    workbook.created = new Date();

    const ws = workbook.addWorksheet('Errores');
    if (isGenericUnit) {
      ws.columns = [
        { header: 'Fila', key: 'rowNumber', width: 10 },
        { header: COBROS_CLIENTS_TEMPLATE_HEADERS[0], key: 'code', width: 14, style: { numFmt: '@' } },
        { header: COBROS_CLIENTS_TEMPLATE_HEADERS[1], key: 'fullName', width: 32 },
        { header: COBROS_CLIENTS_TEMPLATE_HEADERS[2], key: 'groupName', width: 24 },
        { header: COBROS_CLIENTS_TEMPLATE_HEADERS[3], key: 'phone', width: 20, style: { numFmt: '@' } },
        { header: COBROS_CLIENTS_TEMPLATE_HEADERS[4], key: 'enrolledAt', width: 18, style: { numFmt: '@' } },
        { header: COBROS_CLIENTS_TEMPLATE_HEADERS[5], key: 'notes', width: 32 },
        { header: 'Error', key: 'error', width: 55 },
      ];
      ws.getRow(1).font = { bold: true };

      for (const errRow of errorRows) {
        const raw = rawByRowNumber.get(errRow.rowNumber);
        const added = ws.addRow({
          rowNumber: errRow.rowNumber,
          code: neutralizeExcelFormula(raw?.code ?? ''),
          fullName: neutralizeExcelFormula(raw?.fullName ?? ''),
          groupName: neutralizeExcelFormula(raw?.groupName ?? ''),
          phone: neutralizeExcelFormula(raw?.tutorPhone ?? ''),
          enrolledAt: neutralizeExcelFormula(raw?.enrolledAt ?? ''),
          notes: neutralizeExcelFormula(raw?.notes ?? ''),
          error: neutralizeExcelFormula(errRow.errors.join('; ')),
        });
        added.getCell('code').numFmt = '@';
        added.getCell('phone').numFmt = '@';
        added.getCell('enrolledAt').numFmt = '@';
      }

      const arrayBuf = await workbook.xlsx.writeBuffer();
      return {
        buffer: Buffer.from(arrayBuf),
        filename: `Errores importación clientes ${todayYmd}.xlsx`,
      };
    }

    ws.columns = [
      { header: 'Fila', key: 'rowNumber', width: 10 },
      { header: COBROS_STUDENTS_TEMPLATE_HEADERS[0], key: 'code', width: 14, style: { numFmt: '@' } },
      { header: COBROS_STUDENTS_TEMPLATE_HEADERS[1], key: 'fullName', width: 30 },
      { header: COBROS_STUDENTS_TEMPLATE_HEADERS[2], key: 'groupName', width: 22 },
      { header: COBROS_STUDENTS_TEMPLATE_HEADERS[3], key: 'section', width: 12, style: { numFmt: '@' } },
      { header: COBROS_STUDENTS_TEMPLATE_HEADERS[4], key: 'tutorName', width: 28 },
      { header: COBROS_STUDENTS_TEMPLATE_HEADERS[5], key: 'tutorPhone', width: 20, style: { numFmt: '@' } },
      { header: COBROS_STUDENTS_TEMPLATE_HEADERS[6], key: 'tutorIdNumber', width: 22, style: { numFmt: '@' } },
      { header: COBROS_STUDENTS_TEMPLATE_HEADERS[7], key: 'enrolledAt', width: 18, style: { numFmt: '@' } },
      { header: COBROS_STUDENTS_TEMPLATE_HEADERS[8], key: 'notes', width: 30 },
      { header: 'Error', key: 'error', width: 55 },
    ];
    ws.getRow(1).font = { bold: true };

    for (const errRow of errorRows) {
      const raw = rawByRowNumber.get(errRow.rowNumber);
      const added = ws.addRow({
        rowNumber: errRow.rowNumber,
        code: neutralizeExcelFormula(raw?.code ?? ''),
        fullName: neutralizeExcelFormula(raw?.fullName ?? ''),
        groupName: neutralizeExcelFormula(raw?.groupName ?? ''),
        section: neutralizeExcelFormula(raw?.section ?? ''),
        tutorName: neutralizeExcelFormula(raw?.tutorName ?? ''),
        tutorPhone: neutralizeExcelFormula(raw?.tutorPhone ?? ''),
        tutorIdNumber: neutralizeExcelFormula(raw?.tutorIdNumber ?? ''),
        enrolledAt: neutralizeExcelFormula(raw?.enrolledAt ?? ''),
        notes: neutralizeExcelFormula(raw?.notes ?? ''),
        error: neutralizeExcelFormula(errRow.errors.join('; ')),
      });
      added.getCell('code').numFmt = '@';
      added.getCell('section').numFmt = '@';
      added.getCell('tutorPhone').numFmt = '@';
      added.getCell('tutorIdNumber').numFmt = '@';
      added.getCell('enrolledAt').numFmt = '@';
    }

    const arrayBuf = await workbook.xlsx.writeBuffer();
    return {
      buffer: Buffer.from(arrayBuf),
      filename: `Errores importación alumnos ${todayYmd}.xlsx`,
    };
  }

  private async fetchStudentsForExport(
    businessId: string,
    query: ExportCobrosStudentsQueryDto,
  ) {
    if (query.groupId) {
      const group = await this.prisma.cobrosGroup.findFirst({
        where: { id: query.groupId, businessId },
        select: { id: true },
      });
      if (!group) {
        throw new NotFoundException('El grado indicado no existe en este negocio.');
      }
    }

    if (query.familyId) {
      const family = await this.prisma.cobrosFamily.findFirst({
        where: { id: query.familyId, businessId },
        select: { id: true },
      });
      if (!family) {
        throw new NotFoundException('La familia indicada no existe en este negocio.');
      }
    }

    const conditions: Prisma.Sql[] = [Prisma.sql`s."businessId" = ${businessId}`];
    if (query.unitId) {
      await this.unitsService.validateUnitBelongsToBusiness(businessId, query.unitId);
      conditions.push(Prisma.sql`s."unitId" = ${query.unitId}`);
    }
    if (query.groupId) conditions.push(Prisma.sql`s."groupId" = ${query.groupId}`);
    if (query.familyId) conditions.push(Prisma.sql`s."familyId" = ${query.familyId}`);
    if (query.status) conditions.push(Prisma.sql`s."status" = ${query.status}`);
    if (query.section && query.section.trim()) {
      const trimmedSection = query.section.trim();
      conditions.push(
        Prisma.sql`lower(COALESCE(s."section", '')) = lower(${trimmedSection})`,
      );
    }

    const trimmedQ = query.q?.trim() ?? '';
    if (trimmedQ.length >= 1) {
      const likePattern = `%${escapeLikePattern(trimmedQ)}%`;
      conditions.push(Prisma.sql`(
        translate(lower(s."fullName"), ${PG_ACCENT_SRC}, ${PG_ACCENT_DST})
          LIKE translate(lower(${likePattern}), ${PG_ACCENT_SRC}, ${PG_ACCENT_DST}) ESCAPE '\\'
        OR translate(lower(s."code"), ${PG_ACCENT_SRC}, ${PG_ACCENT_DST})
          LIKE translate(lower(${likePattern}), ${PG_ACCENT_SRC}, ${PG_ACCENT_DST}) ESCAPE '\\'
        OR translate(lower(f."tutorName"), ${PG_ACCENT_SRC}, ${PG_ACCENT_DST})
          LIKE translate(lower(${likePattern}), ${PG_ACCENT_SRC}, ${PG_ACCENT_DST}) ESCAPE '\\'
        OR translate(lower(f."tutorPhone"), ${PG_ACCENT_SRC}, ${PG_ACCENT_DST})
          LIKE translate(lower(${likePattern}), ${PG_ACCENT_SRC}, ${PG_ACCENT_DST}) ESCAPE '\\'
      )`);
    }

    const whereClause = Prisma.join(conditions, ' AND ');
    const idRows = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT s.id
      FROM "cobros_students" s
      INNER JOIN "cobros_families" f ON f.id = s."familyId"
      WHERE ${whereClause}
      ORDER BY s."fullName" ASC, s."createdAt" ASC
    `);

    const ids = idRows.map((r) => r.id);
    const students =
      ids.length > 0
        ? await this.prisma.cobrosStudent.findMany({
            where: { businessId, id: { in: ids } },
            include: {
              group: { select: { id: true, name: true } },
              family: {
                select: {
                  id: true,
                  tutorName: true,
                  tutorPhone: true,
                  tutorIdNumber: true,
                },
              },
            },
          })
        : [];

    const todayYmd = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    const accountMap =
      await this.chargesService.computeAccountStatusMapForStudents(
        businessId,
        students,
        todayYmd,
      );

    const byId = new Map(students.map((s) => [s.id, s]));
    const ordered = ids
      .map((id) => byId.get(id))
      .filter((s): s is (typeof students)[number] => Boolean(s))
      .filter((s) => {
        if (!query.accountStatus) return true;
        return (accountMap.get(s.id)?.accountStatus ?? 'AL_DIA') === query.accountStatus;
      });

    return { todayYmd, ordered, accountMap };
  }

  /**
   * 365a / 365c — Exportación completa de alumnos (sin paginar) en CSV (por defecto)
   * o Excel real `.xlsx` (`format=xlsx`), con los 12 encabezados exactos y neutralización de fórmulas.
   */
  async exportStudents(
    businessId: string,
    query: ExportCobrosStudentsQueryDto,
  ): Promise<
    | { isCsv: true; isXlsx?: false; filename: string; csvData: string }
    | { isXlsx: true; isCsv?: false; filename: string; buffer: Buffer }
  > {
    const { todayYmd, ordered, accountMap } = await this.fetchStudentsForExport(
      businessId,
      query,
    );

    if (query.format === 'xlsx') {
      const workbook = new exceljs.Workbook();
      workbook.creator = 'NEXOL Cobros';
      workbook.created = new Date();

      const ws = workbook.addWorksheet('Alumnos');
      ws.columns = [
        { header: COBROS_STUDENTS_EXPORT_HEADERS[0], key: 'code', width: 14, style: { numFmt: '@' } },
        { header: COBROS_STUDENTS_EXPORT_HEADERS[1], key: 'fullName', width: 30 },
        { header: COBROS_STUDENTS_EXPORT_HEADERS[2], key: 'groupName', width: 22 },
        { header: COBROS_STUDENTS_EXPORT_HEADERS[3], key: 'section', width: 12, style: { numFmt: '@' } },
        { header: COBROS_STUDENTS_EXPORT_HEADERS[4], key: 'tutorName', width: 28 },
        { header: COBROS_STUDENTS_EXPORT_HEADERS[5], key: 'tutorPhone', width: 20, style: { numFmt: '@' } },
        { header: COBROS_STUDENTS_EXPORT_HEADERS[6], key: 'tutorIdNumber', width: 22, style: { numFmt: '@' } },
        { header: COBROS_STUDENTS_EXPORT_HEADERS[7], key: 'enrolledAt', width: 18, style: { numFmt: 'dd/mm/yyyy' } },
        { header: COBROS_STUDENTS_EXPORT_HEADERS[8], key: 'notes', width: 32 },
        { header: COBROS_STUDENTS_EXPORT_HEADERS[9], key: 'status', width: 14 },
        { header: COBROS_STUDENTS_EXPORT_HEADERS[10], key: 'accountStatus', width: 18 },
        { header: COBROS_STUDENTS_EXPORT_HEADERS[11], key: 'overdueAmount', width: 18, style: { numFmt: '0.00' } },
      ];
      ws.getRow(1).font = { bold: true };

      for (const s of ordered) {
        const acc = accountMap.get(s.id) ?? {
          accountStatus: 'AL_DIA',
          overdueAmount: 0,
        };
        const enrolledYmd = formatDateInTimezone(
          s.enrolledAt,
          DEFAULT_BUSINESS_TIMEZONE,
        );
        const added = ws.addRow({
          code: neutralizeExcelFormula(s.code),
          fullName: neutralizeExcelFormula(s.fullName),
          groupName: neutralizeExcelFormula(s.group?.name ?? ''),
          section: neutralizeExcelFormula(s.section ?? ''),
          tutorName: neutralizeExcelFormula(s.family?.tutorName ?? ''),
          tutorPhone: neutralizeExcelFormula(s.family?.tutorPhone ?? ''),
          tutorIdNumber: neutralizeExcelFormula(s.family?.tutorIdNumber ?? ''),
          enrolledAt: ymdToExcelUtcDate(enrolledYmd),
          notes: neutralizeExcelFormula(s.notes ?? ''),
          status: s.status,
          accountStatus: acc.accountStatus,
          overdueAmount: acc.overdueAmount,
        });
        added.getCell('code').numFmt = '@';
        added.getCell('section').numFmt = '@';
        added.getCell('tutorPhone').numFmt = '@';
        added.getCell('tutorIdNumber').numFmt = '@';
        added.getCell('enrolledAt').numFmt = 'dd/mm/yyyy';
        added.getCell('overdueAmount').numFmt = '0.00';
      }

      const arrayBuf = await workbook.xlsx.writeBuffer();
      return {
        isXlsx: true as const,
        filename: `cobros-alumnos-${todayYmd}.xlsx`,
        buffer: Buffer.from(arrayBuf),
      };
    }

    const rows = ordered.map((s) => {
      const acc = accountMap.get(s.id) ?? {
        accountStatus: 'AL_DIA',
        overdueAmount: 0,
      };
      return [
        s.code,
        s.fullName,
        s.group?.name ?? '',
        s.section ?? '',
        s.family?.tutorName ?? '',
        s.family?.tutorPhone ?? '',
        s.family?.tutorIdNumber ?? '',
        formatDateInTimezone(s.enrolledAt, DEFAULT_BUSINESS_TIMEZONE),
        s.notes ?? '',
        s.status,
        acc.accountStatus,
        acc.overdueAmount,
      ];
    });

    return {
      isCsv: true as const,
      filename: `cobros-alumnos-${todayYmd}.csv`,
      csvData: buildUtf8BomCsv([...COBROS_STUDENTS_EXPORT_HEADERS], rows),
    };
  }
}
