import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import { AuditService } from '../pos/audit/audit.service';
import {
  COBROS_IMPORT_MAX_ROWS,
  COBROS_STUDENTS_EXPORT_HEADERS,
  escapeLikePattern,
  formatStudentCode,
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
  ExportCobrosStudentsQueryDto,
  ImportCobrosStudentsDto,
} from './dto/cobros-students-import.dto';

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

    // 1. Precarga en memoria (3 consultas planas, cero N+1)
    const [activeGroups, existingFamilies, existingStudents] = await Promise.all([
      this.prisma.cobrosGroup.findMany({
        where: { businessId, isActive: true },
        select: { id: true, name: true },
      }),
      this.prisma.cobrosFamily.findMany({
        where: { businessId },
        select: { id: true, tutorName: true, tutorPhone: true, tutorIdNumber: true },
        orderBy: [{ createdAt: 'asc' }],
      }),
      this.prisma.cobrosStudent.findMany({
        where: { businessId },
        select: { id: true, code: true, fullName: true, familyId: true, status: true },
      }),
    ]);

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
        errors.push('El nombre completo del alumno es obligatorio.');
      } else if (fullName.length > 160) {
        errors.push('El nombre completo no puede superar 160 caracteres.');
      }

      // Grado (solo grados activos; error si no existe o si es ambiguo)
      let matchedGroup: { id: string; name: string } | null = null;
      if (!groupName) {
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

      // Tutor y teléfono normalizado
      if (!tutorName) {
        errors.push('El nombre del tutor es obligatorio.');
      } else if (tutorName.length > 150) {
        errors.push('El nombre del tutor no puede superar 150 caracteres.');
      }

      const normPhone = normalizeCobrosPhone(tutorPhone);
      if (!tutorPhone || !normPhone) {
        errors.push('El teléfono del tutor es obligatorio.');
      } else if (tutorPhone.length > 40) {
        errors.push('El teléfono del tutor no puede superar 40 caracteres.');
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
      const normTutorName = normalizeCobrosText(tutorName);

      if (normPhone) {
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

    const previewResponse = {
      dryRun: Boolean(dto.dryRun),
      totalRows,
      validRows,
      errorRows,
      newFamilies,
      existingFamilies: existingFamiliesCount,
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
          let cursor = Number(counterRows[0]?.lastNumber ?? 0);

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
                candidate = formatStudentCode(cursor);
                if (!occupiedCodes.has(candidate.toLowerCase())) {
                  occupiedCodes.add(candidate.toLowerCase());
                  break;
                }
              }
              assignedCodes.push(candidate);
            }
          }

          if (needsAutoCount > 0) {
            await tx.cobrosStudentCounter.update({
              where: { businessId },
              data: { lastNumber: cursor },
            });
          }

          // 3b. Crear familias nuevas en bloque (createMany)
          const familiesToCreate = Array.from(newFamiliesByPhone.values())
            .filter((f) => usedNewFamilyIds.has(f.id))
            .map((f) => ({
              id: f.id,
              businessId,
              tutorName: f.tutorName,
              tutorPhone: f.tutorPhone,
              tutorIdNumber: f.tutorIdNumber,
            }));

          if (familiesToCreate.length > 0) {
            await tx.cobrosFamily.createMany({ data: familiesToCreate });
          }

          // 3c. Crear alumnos en bloque (createMany), con createdAt incremental para preservar orden de hermanos
          const baseTimeMs = Date.now();
          const studentsToCreate = preparedValidRows.map((row, idx) => ({
            id: randomUUID(),
            businessId,
            code: assignedCodes[idx],
            fullName: row.fullName,
            groupId: row.groupId,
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

  /**
   * 365a — Exportación completa de alumnos a CSV (sin paginar) con BOM UTF-8,
   * neutralización de fórmulas y encabezados idénticos a la plantilla de importación + 3 columnas de estado.
   */
  async exportStudentsCsv(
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
