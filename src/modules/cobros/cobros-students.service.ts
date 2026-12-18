import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import { AuditService } from '../pos/audit/audit.service';
import {
  CobrosAccountStatus,
  escapeLikePattern,
  formatStudentCode,
  PG_ACCENT_DST,
  PG_ACCENT_SRC,
} from '../../common/utils/cobros.util';
import { CobrosChargesService } from './cobros-charges.service';
import { CobrosUnitsService } from './cobros-units.service';
import {
  formatDateInTimezone,
  parseLocalDateToUtc,
} from '../../common/utils/date.util';
import {
  CreateCobrosStudentDto,
  ListCobrosStudentsQueryDto,
  UpdateCobrosStudentDto,
} from './dto/cobros-students.dto';

function toNumOrNull(v: any): number | null {
  if (v === null || v === undefined) return null;
  return Math.round(Number(v) * 100) / 100;
}

function toNum(v: any, fallback = 0): number {
  if (v === null || v === undefined) return fallback;
  return Math.round(Number(v) * 100) / 100;
}

function parseStudentDate(raw: string, fieldLabel: string): Date {
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    const [y, m, d] = trimmed.split('-').map(Number);
    if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) {
      throw new BadRequestException(`${fieldLabel} no es válida.`);
    }
    const probe = new Date(Date.UTC(y, m - 1, d));
    if (
      probe.getUTCFullYear() !== y ||
      probe.getUTCMonth() + 1 !== m ||
      probe.getUTCDate() !== d
    ) {
      throw new BadRequestException(`${fieldLabel} no existe en el calendario.`);
    }
    return parseLocalDateToUtc(trimmed, '12:00:00.000');
  }
  const dt = new Date(trimmed);
  if (isNaN(dt.getTime())) {
    throw new BadRequestException(`${fieldLabel} no es válida.`);
  }
  const year = dt.getUTCFullYear();
  if (year < 1900 || year > 2100) {
    throw new BadRequestException(`${fieldLabel} tiene un año fuera de rango.`);
  }
  return dt;
}

function formatStudentRow(
  s: any,
  siblingOrder: number | null,
  accountSummary?: { accountStatus: CobrosAccountStatus; overdueAmount: number },
  siblings?: Array<any>,
) {
  return {
    id: s.id,
    businessId: s.businessId,
    ...(s.unitId ? { unitId: s.unitId } : {}),
    code: s.code,
    fullName: s.fullName,
    groupId: s.groupId,
    group: s.group
      ? {
          id: s.group.id,
          name: s.group.name,
          level: s.group.level,
          isActive: Boolean(s.group.isActive),
        }
      : undefined,
    section: s.section ?? null,
    familyId: s.familyId,
    family: s.family
      ? {
          id: s.family.id,
          tutorName: s.family.tutorName,
          tutorPhone: s.family.tutorPhone,
          tutorIdNumber: s.family.tutorIdNumber ?? null,
          notes: s.family.notes ?? null,
        }
      : undefined,
    status: s.status,
    enrolledAt: s.enrolledAt,
    enrolledDate: formatDateInTimezone(s.enrolledAt) || null,
    withdrawnAt: s.withdrawnAt ?? null,
    withdrawnDate: s.withdrawnAt ? formatDateInTimezone(s.withdrawnAt) : null,
    scholarshipType: s.scholarshipType ?? null,
    scholarshipValue: toNumOrNull(s.scholarshipValue),
    scholarshipNote: s.scholarshipNote ?? null,
    creditBalance: toNum(s.creditBalance, 0),
    notes: s.notes ?? null,
    siblingOrder,
    accountStatus: accountSummary?.accountStatus ?? 'AL_DIA',
    overdueAmount: accountSummary?.overdueAmount ?? 0,
    ...(siblings !== undefined ? { siblings } : {}),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
  };
}

function buildStudentAuditSnapshot(s: any) {
  return {
    code: s.code,
    fullName: s.fullName,
    groupId: s.groupId,
    groupName: s.group?.name ?? null,
    section: s.section ?? null,
    familyId: s.familyId,
    status: s.status,
    enrolledDate: formatDateInTimezone(s.enrolledAt) || null,
    withdrawnDate: s.withdrawnAt ? formatDateInTimezone(s.withdrawnAt) : null,
    scholarshipType: s.scholarshipType ?? null,
    scholarshipValue: toNumOrNull(s.scholarshipValue),
    scholarshipNote: s.scholarshipNote ?? null,
  };
}

@Injectable()
export class CobrosStudentsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly chargesService: CobrosChargesService,
    private readonly unitsService: CobrosUnitsService,
  ) {}

  /**
   * Calcula `siblingOrder` (1, 2, 3…) para todos los alumnos ACTIVOS
   * pertenecientes a los `familyIds` dados, ordenados por fecha de matrícula
   * ascendente (`enrolledAt ASC, createdAt ASC, id ASC`).
   * Los alumnos en estado distinto de `ACTIVE` no cuentan y reciben `null`.
   */
  private async computeSiblingOrderMap(
    businessId: string,
    familyIds: string[],
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ): Promise<Map<string, number>> {
    const uniqueFamilyIds = Array.from(new Set(familyIds.filter(Boolean)));
    const result = new Map<string, number>();
    if (uniqueFamilyIds.length === 0) return result;

    const activeRows = await db.cobrosStudent.findMany({
      where: {
        businessId,
        familyId: { in: uniqueFamilyIds },
        status: 'ACTIVE',
      },
      select: {
        id: true,
        familyId: true,
      },
      orderBy: [{ enrolledAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
    });

    const counterByFamily = new Map<string, number>();
    for (const row of activeRows) {
      const next = (counterByFamily.get(row.familyId) ?? 0) + 1;
      counterByFamily.set(row.familyId, next);
      result.set(row.id, next);
    }

    return result;
  }

  /**
   * Genera el siguiente código secuencial `A-NNNN` atómicamente por negocio
   * usando `cobros_student_counters`, saltando cualquier código ya ocupado manualmente.
   */
  private async allocateStudentCode(
    tx: Prisma.TransactionClient,
    businessId: string,
  ): Promise<string> {
    for (let attempt = 0; attempt < 2000; attempt++) {
      const rows = await tx.$queryRaw<Array<{ lastNumber: number }>>(Prisma.sql`
        INSERT INTO cobros_student_counters ("businessId", "lastNumber")
        VALUES (${businessId}, 1)
        ON CONFLICT ("businessId")
        DO UPDATE SET
          "lastNumber" = cobros_student_counters."lastNumber" + 1
        RETURNING "lastNumber"
      `);
      const nextNum = Number(rows[0]?.lastNumber ?? 1);
      const candidate = formatStudentCode(nextNum);

      const collision = await tx.cobrosStudent.findFirst({
        where: { businessId, code: candidate },
        select: { id: true },
      });
      if (!collision) {
        return candidate;
      }
    }
    throw new ConflictException({
      statusCode: 409,
      error: 'Conflict',
      code: 'COBROS_STUDENT_CODE_EXHAUSTED',
      message: 'No se pudo asignar un código de alumno libre. Ingresalo manualmente.',
    });
  }

  private async ensureDiscountsEnabled(
    businessId: string,
    unitId?: string | null,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    const settings = await this.unitsService.resolveEffectiveSettings(
      businessId,
      unitId,
      db,
    );
    if (!settings.discountsEnabled) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'COBROS_DISCOUNTS_DISABLED',
        message:
          'Las becas y descuentos están desactivados en las Políticas de NEXOL Cobros. Activalos primero en Configuración.',
      });
    }
  }

  private validateScholarshipCoherence(
    type: string | null,
    value: number | null,
  ) {
    if (type !== null) {
      if (value === null || !Number.isFinite(value) || value <= 0) {
        throw new BadRequestException(
          'Indicá un valor de beca mayor a 0 para el tipo seleccionado.',
        );
      }
      if (type === 'PERCENT' && value > 100) {
        throw new BadRequestException(
          'Cuando la beca es porcentual, el valor debe estar entre 0.01 y 100.',
        );
      }
    } else if (value !== null) {
      throw new BadRequestException(
        'Indicá el tipo de beca (PERCENT o FIXED) junto con el valor.',
      );
    }
  }

  async findAll(businessId: string, query: ListCobrosStudentsQueryDto) {
    const page = Math.max(1, Number(query.page ?? 1));
    const limit = Math.min(100, Math.max(1, Number(query.limit ?? 25)));
    const skip = (page - 1) * limit;

    // Aislamiento estricto: validar unitId, groupId y familyId si vienen como filtro
    if (query.unitId) {
      await this.unitsService.validateUnitBelongsToBusiness(businessId, query.unitId);
    }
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
      conditions.push(Prisma.sql`s."unitId" = ${query.unitId}`);
    }
    if (query.groupId) {
      conditions.push(Prisma.sql`s."groupId" = ${query.groupId}`);
    }
    if (query.familyId) {
      conditions.push(Prisma.sql`s."familyId" = ${query.familyId}`);
    }
    if (query.status) {
      conditions.push(Prisma.sql`s."status" = ${query.status}`);
    }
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

    let total: number;
    let ids: string[];
    let precomputedAccountMap: Map<
      string,
      { accountStatus: CobrosAccountStatus; overdueAmount: number }
    > | null = null;

    if (query.accountStatus) {
      // Filtro accountStatus en bloque (cero N+1): trae candidatos ordenados + 1 consulta de cargos abiertos
      const candidates = await this.prisma.$queryRaw<
        Array<{
          id: string;
          status: string;
          withdrawnAt: Date | null;
          updatedAt: Date;
        }>
      >(Prisma.sql`
        SELECT s.id, s."status", s."withdrawnAt", s."updatedAt"
        FROM cobros_students s
        INNER JOIN cobros_families f ON f.id = s."familyId"
        WHERE ${whereClause}
        ORDER BY s."fullName" ASC, s."createdAt" ASC
      `);

      if (candidates.length === 0) {
        return { data: [], total: 0, page, limit, totalPages: 0 };
      }

      const accountMap = await this.chargesService.computeAccountStatusMapForStudents(
        businessId,
        candidates,
      );
      const filtered = candidates.filter(
        (c) => (accountMap.get(c.id)?.accountStatus ?? 'AL_DIA') === query.accountStatus,
      );

      total = filtered.length;
      if (total === 0) {
        return { data: [], total: 0, page, limit, totalPages: 0 };
      }

      ids = filtered.slice(skip, skip + limit).map((c) => c.id);
      precomputedAccountMap = accountMap;
    } else {
      const countRows = await this.prisma.$queryRaw<Array<{ total: bigint }>>(Prisma.sql`
        SELECT COUNT(*)::bigint AS total
        FROM cobros_students s
        INNER JOIN cobros_families f ON f.id = s."familyId"
        WHERE ${whereClause}
      `);

      total = Number(countRows[0]?.total ?? 0);
      if (total === 0) {
        return {
          data: [],
          total: 0,
          page,
          limit,
          totalPages: 0,
        };
      }

      const idRows = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT s.id
        FROM cobros_students s
        INNER JOIN cobros_families f ON f.id = s."familyId"
        WHERE ${whereClause}
        ORDER BY s."fullName" ASC, s."createdAt" ASC
        LIMIT ${limit} OFFSET ${skip}
      `);
      ids = idRows.map((r) => r.id);
    }

    const students = await this.prisma.cobrosStudent.findMany({
      where: { businessId, id: { in: ids } },
      include: {
        unit: { select: { id: true, verticalType: true } },
        group: { select: { id: true, name: true, level: true, isActive: true } },
        family: {
          select: {
            id: true,
            tutorName: true,
            tutorPhone: true,
            tutorIdNumber: true,
            notes: true,
          },
        },
      },
    });

    const [siblingOrderMap, accountMap] = await Promise.all([
      this.computeSiblingOrderMap(
        businessId,
        students.map((s) => s.familyId),
      ),
      precomputedAccountMap
        ? Promise.resolve(precomputedAccountMap)
        : this.chargesService.computeAccountStatusMapForStudents(businessId, students),
    ]);

    const byId = new Map(students.map((s) => [s.id, s]));
    const ordered = ids.map((id) => byId.get(id)).filter(Boolean);

    return {
      data: ordered.map((s) =>
        formatStudentRow(
          s,
          siblingOrderMap.get(s.id) ?? null,
          accountMap.get(s.id),
        ),
      ),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async findOne(businessId: string, id: string) {
    const student = await this.prisma.cobrosStudent.findFirst({
      where: { id, businessId },
      include: {
        unit: { select: { id: true, verticalType: true } },
        group: { select: { id: true, name: true, level: true, isActive: true } },
        family: {
          select: {
            id: true,
            tutorName: true,
            tutorPhone: true,
            tutorIdNumber: true,
            notes: true,
            students: {
              select: {
                id: true,
                code: true,
                fullName: true,
                status: true,
                groupId: true,
                section: true,
                enrolledAt: true,
                group: { select: { id: true, name: true } },
              },
              orderBy: [{ enrolledAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
            },
          },
        },
      },
    });

    if (!student) {
      throw new NotFoundException('El alumno indicado no existe en este negocio.');
    }

    const [siblingOrderMap, accountMap] = await Promise.all([
      this.computeSiblingOrderMap(businessId, [student.familyId]),
      this.chargesService.computeAccountStatusMapForStudents(businessId, [student]),
    ]);

    const siblings = (student.family?.students ?? []).map((sib) => ({
      id: sib.id,
      code: sib.code,
      fullName: sib.fullName,
      status: sib.status,
      groupId: sib.groupId,
      groupName: sib.group?.name ?? null,
      section: sib.section ?? null,
      enrolledDate: formatDateInTimezone(sib.enrolledAt) || null,
      siblingOrder: siblingOrderMap.get(sib.id) ?? null,
    }));

    return formatStudentRow(
      student,
      siblingOrderMap.get(student.id) ?? null,
      accountMap.get(student.id),
      siblings,
    );
  }

  async create(
    businessId: string,
    dto: CreateCobrosStudentDto,
    actor: JwtPayload,
  ) {
    // Regla 4: CAJERO no puede mandar campos de beca → 403
    const scholarshipSent =
      dto.scholarshipType !== undefined ||
      dto.scholarshipValue !== undefined ||
      dto.scholarshipNote !== undefined;

    if (actor.role === UserRole.CAJERO && scholarshipSent) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'COBROS_SCHOLARSHIP_FORBIDDEN',
        message: 'Solo el encargado o el dueño puede asignar o modificar becas.',
      });
    }

    const fullName = dto.fullName.trim();
    if (!fullName) {
      throw new BadRequestException('El nombre completo del alumno es obligatorio.');
    }

    // Resolver unidad objetivo (null si el negocio no es multi-unidad y no se envió unitId)
    let explicitGroup: {
      id: string;
      name: string;
      level: string;
      isActive: boolean;
      unitId: string | null;
    } | null = null;
    if (dto.groupId) {
      explicitGroup = await this.prisma.cobrosGroup.findFirst({
        where: { id: dto.groupId, businessId },
        select: { id: true, name: true, level: true, isActive: true, unitId: true },
      });
      if (!explicitGroup) {
        throw new NotFoundException('El grado indicado no existe en este negocio.');
      }
    }

    const targetUnit = await this.unitsService.resolveTargetUnit(
      businessId,
      dto.unitId ?? explicitGroup?.unitId ?? null,
      this.prisma,
      { requireActive: true },
    );

    const isNonSchoolUnit = Boolean(targetUnit && targetUnit.verticalType !== 'COLEGIO');

    if (explicitGroup && targetUnit && explicitGroup.unitId !== targetUnit.id) {
      throw new BadRequestException(
        isNonSchoolUnit
          ? 'El grupo indicado pertenece a otra unidad de cobro.'
          : 'El grado indicado pertenece a otra unidad de cobro.',
      );
    }

    if (explicitGroup && isNonSchoolUnit && !explicitGroup.isActive) {
      throw new BadRequestException(
        'El grupo indicado está inactivo. Elegí un grupo activo.',
      );
    }

    if (!explicitGroup && !isNonSchoolUnit) {
      throw new BadRequestException('El grado es obligatorio.');
    }

    // Validar familia existente o datos inline de nueva familia
    if (dto.familyId) {
      const existingFamily = await this.prisma.cobrosFamily.findFirst({
        where: { id: dto.familyId, businessId },
        select: { id: true },
      });
      if (!existingFamily) {
        throw new NotFoundException('La familia indicada no existe en este negocio.');
      }
    } else if (!isNonSchoolUnit) {
      const tutorName = dto.tutorName?.trim();
      const tutorPhone = dto.tutorPhone?.trim();
      if (!tutorName || !tutorPhone) {
        throw new BadRequestException(
          'Indicá una familia existente o el nombre y teléfono del tutor.',
        );
      }
    }

    // Validar beca si viene configurada
    const scholarshipType = dto.scholarshipType ?? null;
    const scholarshipValue =
      scholarshipType !== null
        ? dto.scholarshipValue !== undefined && dto.scholarshipValue !== null
          ? Number(dto.scholarshipValue)
          : null
        : dto.scholarshipValue !== undefined && dto.scholarshipValue !== null
          ? Number(dto.scholarshipValue)
          : null;
    const scholarshipNote =
      scholarshipType !== null && dto.scholarshipNote
        ? dto.scholarshipNote.trim() || null
        : null;

    this.validateScholarshipCoherence(scholarshipType, scholarshipValue);
    if (scholarshipType !== null) {
      await this.ensureDiscountsEnabled(businessId, targetUnit?.id ?? null);
    }

    const enrolledAt = dto.enrolledAt
      ? parseStudentDate(dto.enrolledAt, 'La fecha de matrícula')
      : new Date();
    const status = dto.status ?? 'ACTIVE';
    const withdrawnAt = status === 'WITHDRAWN' ? new Date() : null;

    const created = await this.prisma.$transaction(async (tx) => {
      let resolvedGroupId = explicitGroup?.id;
      if (!resolvedGroupId && targetUnit) {
        const autoGroup = await this.unitsService.ensureGenericUnitGroup(
          tx,
          businessId,
          targetUnit.id,
        );
        resolvedGroupId = autoGroup.id;
      }

      let familyId = dto.familyId;
      if (!familyId) {
        const autoTutorName = dto.tutorName?.trim() || fullName;
        const autoTutorPhone = dto.tutorPhone?.trim() || 'N/A';
        const autoNotes =
          dto.familyNotes !== undefined
            ? dto.familyNotes
              ? dto.familyNotes.trim() || null
              : null
            : isNonSchoolUnit
              ? 'Responsable automático'
              : null;
        const newFamily = await tx.cobrosFamily.create({
          data: {
            businessId,
            unitId: targetUnit?.id ?? null,
            tutorName: autoTutorName,
            tutorPhone: autoTutorPhone,
            tutorIdNumber: dto.tutorIdNumber
              ? dto.tutorIdNumber.trim() || null
              : null,
            notes: autoNotes,
          },
          select: { id: true },
        });
        familyId = newFamily.id;
      }

      let code = dto.code?.trim() || '';
      if (code) {
        const dup = await tx.cobrosStudent.findFirst({
          where: {
            businessId,
            code: { equals: code, mode: 'insensitive' },
          },
          select: { id: true },
        });
        if (dup) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'COBROS_STUDENT_CODE_TAKEN',
            message: `Ya existe un alumno con el código "${code}" en este negocio.`,
          });
        }
      } else if (targetUnit) {
        code = await this.unitsService.allocateUnitStudentCode(
          tx,
          businessId,
          targetUnit.id,
        );
      } else {
        code = await this.allocateStudentCode(tx, businessId);
      }

      const student = await tx.cobrosStudent.create({
        data: {
          businessId,
          unitId: targetUnit?.id ?? null,
          code,
          fullName,
          groupId: resolvedGroupId!,
          section: dto.section ? dto.section.trim() || null : null,
          familyId,
          status,
          enrolledAt,
          withdrawnAt,
          scholarshipType,
          scholarshipValue:
            scholarshipValue !== null
              ? new Prisma.Decimal(scholarshipValue.toFixed(2))
              : null,
          scholarshipNote,
          notes: dto.notes ? dto.notes.trim() || null : null,
        },
        include: {
          group: { select: { id: true, name: true, level: true, isActive: true } },
          family: {
            select: {
              id: true,
              tutorName: true,
              tutorPhone: true,
              tutorIdNumber: true,
              notes: true,
            },
          },
        },
      });

      if (actor?.sub) {
        await this.auditService.record(
          {
            businessId,
            userId: actor.sub,
            userRole: actor.role || UserRole.ENCARGADO,
            action: 'COBROS_STUDENT_CREATED',
            entityType: 'CobrosStudent',
            entityId: student.id,
            after: buildStudentAuditSnapshot(student),
            reason: `Alta de alumno ${student.code} (${student.fullName})`,
          },
          tx,
        );

        if (student.scholarshipType !== null) {
          await this.auditService.record(
            {
              businessId,
              userId: actor.sub,
              userRole: actor.role || UserRole.ENCARGADO,
              action: 'COBROS_STUDENT_SCHOLARSHIP_CHANGED',
              entityType: 'CobrosStudent',
              entityId: student.id,
              before: {
                scholarshipType: null,
                scholarshipValue: null,
                scholarshipNote: null,
              },
              after: {
                scholarshipType: student.scholarshipType,
                scholarshipValue: toNumOrNull(student.scholarshipValue),
                scholarshipNote: student.scholarshipNote ?? null,
              },
              reason: `Beca asignada al crear alumno ${student.code}`,
            },
            tx,
          );
        }
      }

      // 362a (Definición 4): Generar automáticamente matrícula del año actual y mensualidad del mes en curso
      await this.chargesService.generateInitialChargesForNewStudent(
        tx,
        businessId,
        student,
        actor?.sub ?? null,
      );

      return student;
    });

    const [siblingOrderMap, accountMap] = await Promise.all([
      this.computeSiblingOrderMap(businessId, [created.familyId]),
      this.chargesService.computeAccountStatusMapForStudents(businessId, [created]),
    ]);

    return formatStudentRow(
      created,
      siblingOrderMap.get(created.id) ?? null,
      accountMap.get(created.id),
    );
  }

  async update(
    businessId: string,
    id: string,
    dto: UpdateCobrosStudentDto,
    actor: JwtPayload,
  ) {
    const existing = await this.prisma.cobrosStudent.findFirst({
      where: { id, businessId },
      include: {
        unit: { select: { id: true, verticalType: true } },
        group: { select: { id: true, name: true, level: true, isActive: true } },
        family: {
          select: {
            id: true,
            tutorName: true,
            tutorPhone: true,
            tutorIdNumber: true,
            notes: true,
          },
        },
      },
    });
    if (!existing) {
      throw new NotFoundException('El alumno indicado no existe en este negocio.');
    }

    // Regla 4: CAJERO que mande cualquier campo de beca → 403
    const scholarshipSent =
      dto.scholarshipType !== undefined ||
      dto.scholarshipValue !== undefined ||
      dto.scholarshipNote !== undefined;

    if (actor.role === UserRole.CAJERO && scholarshipSent) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'COBROS_SCHOLARSHIP_FORBIDDEN',
        message: 'Solo el encargado o el dueño puede asignar o modificar becas.',
      });
    }

    // Validar aislamiento de groupId y familyId si vienen en el PATCH
    const existingIsNonSchool = Boolean(
      existing.unit && existing.unit.verticalType !== 'COLEGIO',
    );
    let nextGroup = existing.group;
    let shouldAssignAutoGenericGroup = false;
    if (dto.groupId !== undefined) {
      if (dto.groupId === null || dto.groupId === '') {
        if (!existingIsNonSchool || !existing.unitId) {
          throw new BadRequestException('El grado es obligatorio.');
        }
        shouldAssignAutoGenericGroup = true;
      } else if (dto.groupId !== existing.groupId) {
        const foundGroup = await this.prisma.cobrosGroup.findFirst({
          where: { id: dto.groupId, businessId },
          select: { id: true, name: true, level: true, isActive: true, unitId: true },
        });
        if (!foundGroup) {
          throw new NotFoundException(
            existingIsNonSchool
              ? 'El grupo indicado no existe en este negocio.'
              : 'El grado indicado no existe en este negocio.',
          );
        }
        if (existing.unitId && foundGroup.unitId !== existing.unitId) {
          throw new BadRequestException(
            existingIsNonSchool
              ? 'El grupo indicado pertenece a otra unidad de cobro.'
              : 'El grado indicado pertenece a otra unidad de cobro.',
          );
        }
        if (existingIsNonSchool && !foundGroup.isActive) {
          throw new BadRequestException(
            'El grupo indicado está inactivo. Elegí un grupo activo.',
          );
        }
        nextGroup = foundGroup;
      }
    }

    if (dto.familyId !== undefined && dto.familyId !== existing.familyId) {
      const foundFamily = await this.prisma.cobrosFamily.findFirst({
        where: { id: dto.familyId, businessId },
        select: { id: true },
      });
      if (!foundFamily) {
        throw new NotFoundException('La familia indicada no existe en este negocio.');
      }
    }

    // Evaluar cambio real de beca (solo exigir discountsEnabled si se cambia a una beca activa)
    const curScholarshipType = existing.scholarshipType ?? null;
    const curScholarshipValue = toNumOrNull(existing.scholarshipValue);
    const curScholarshipNote = existing.scholarshipNote ?? null;

    let nextScholarshipType = curScholarshipType;
    let nextScholarshipValue = curScholarshipValue;
    let nextScholarshipNote = curScholarshipNote;

    if (scholarshipSent) {
      if (dto.scholarshipType === null) {
        nextScholarshipType = null;
        nextScholarshipValue = null;
        nextScholarshipNote =
          dto.scholarshipNote !== undefined
            ? dto.scholarshipNote
              ? dto.scholarshipNote.trim() || null
              : null
            : null;
      } else {
        if (dto.scholarshipType !== undefined) {
          nextScholarshipType = dto.scholarshipType;
        }
        if (dto.scholarshipValue !== undefined) {
          nextScholarshipValue =
            dto.scholarshipValue === null ? null : Number(dto.scholarshipValue);
        }
        if (dto.scholarshipNote !== undefined) {
          nextScholarshipNote =
            dto.scholarshipNote === null
              ? null
              : dto.scholarshipNote.trim() || null;
        }
      }
    }

    const scholarshipChanged =
      nextScholarshipType !== curScholarshipType ||
      nextScholarshipValue !== curScholarshipValue ||
      nextScholarshipNote !== curScholarshipNote;

    if (scholarshipSent && scholarshipChanged) {
      this.validateScholarshipCoherence(nextScholarshipType, nextScholarshipValue);
      // Solo exigir discountsEnabled cuando se activa o modifica una beca vigente.
      // Quitar la beca (nextScholarshipType === null) o editar otros campos sin tocar beca siempre se permite.
      if (nextScholarshipType !== null) {
        await this.ensureDiscountsEnabled(businessId, existing.unitId ?? null);
      }
    }

    const updateData: Prisma.CobrosStudentUncheckedUpdateInput = {};

    if (dto.code !== undefined) {
      const cleanCode = dto.code.trim();
      if (!cleanCode) {
        throw new BadRequestException('El código del alumno no puede estar vacío.');
      }
      if (cleanCode.toLowerCase() !== existing.code.toLowerCase()) {
        const dup = await this.prisma.cobrosStudent.findFirst({
          where: {
            businessId,
            id: { not: existing.id },
            code: { equals: cleanCode, mode: 'insensitive' },
          },
          select: { id: true },
        });
        if (dup) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'COBROS_STUDENT_CODE_TAKEN',
            message: `Ya existe un alumno con el código "${cleanCode}" en este negocio.`,
          });
        }
      }
      updateData.code = cleanCode;
    }

    if (dto.fullName !== undefined) {
      const fullName = dto.fullName.trim();
      if (!fullName) {
        throw new BadRequestException(
          'El nombre completo del alumno no puede estar vacío.',
        );
      }
      updateData.fullName = fullName;
    }

    if (dto.groupId !== undefined && !shouldAssignAutoGenericGroup && dto.groupId) {
      updateData.groupId = dto.groupId;
    }

    if (dto.section !== undefined) {
      updateData.section = dto.section === null ? null : dto.section.trim() || null;
    }

    if (dto.familyId !== undefined) {
      updateData.familyId = dto.familyId;
    }

    if (dto.enrolledAt !== undefined) {
      updateData.enrolledAt = parseStudentDate(
        dto.enrolledAt,
        'La fecha de matrícula',
      );
    }

    if (dto.status !== undefined) {
      updateData.status = dto.status;
      if (
        dto.status === 'WITHDRAWN' &&
        existing.status !== 'WITHDRAWN' &&
        dto.withdrawnAt === undefined
      ) {
        updateData.withdrawnAt = new Date();
      } else if (
        dto.status === 'ACTIVE' &&
        existing.status !== 'ACTIVE' &&
        dto.withdrawnAt === undefined
      ) {
        updateData.withdrawnAt = null;
      }
    }

    if (dto.withdrawnAt !== undefined) {
      updateData.withdrawnAt =
        dto.withdrawnAt === null
          ? null
          : parseStudentDate(dto.withdrawnAt, 'La fecha de retiro');
    }

    if (scholarshipSent && scholarshipChanged) {
      updateData.scholarshipType = nextScholarshipType;
      updateData.scholarshipValue =
        nextScholarshipValue !== null
          ? new Prisma.Decimal(nextScholarshipValue.toFixed(2))
          : null;
      updateData.scholarshipNote = nextScholarshipNote;
    }

    if (dto.notes !== undefined) {
      updateData.notes = dto.notes === null ? null : dto.notes.trim() || null;
    }

    const beforeSnapshot = buildStudentAuditSnapshot(existing);
    const groupChanged =
      dto.groupId !== undefined && dto.groupId !== existing.groupId;
    const statusChanged =
      dto.status !== undefined && dto.status !== existing.status;

    const updated = await this.prisma.$transaction(async (tx) => {
      if (shouldAssignAutoGenericGroup && existing.unitId) {
        const autoGroup = await this.unitsService.ensureGenericUnitGroup(
          tx,
          businessId,
          existing.unitId,
        );
        updateData.groupId = autoGroup.id;
        nextGroup = {
          id: autoGroup.id,
          name: autoGroup.name,
          level: autoGroup.level,
          isActive: true,
        };
      }
      const student = await tx.cobrosStudent.update({
        where: { id: existing.id },
        data: updateData,
        include: {
          group: { select: { id: true, name: true, level: true, isActive: true } },
          family: {
            select: {
              id: true,
              tutorName: true,
              tutorPhone: true,
              tutorIdNumber: true,
              notes: true,
            },
          },
        },
      });

      if (actor?.sub) {
        const afterSnapshot = buildStudentAuditSnapshot(student);

        await this.auditService.record(
          {
            businessId,
            userId: actor.sub,
            userRole: actor.role || UserRole.ENCARGADO,
            action: 'COBROS_STUDENT_UPDATED',
            entityType: 'CobrosStudent',
            entityId: student.id,
            before: beforeSnapshot,
            after: afterSnapshot,
            reason: `Edición de alumno ${student.code}`,
          },
          tx,
        );

        if (groupChanged) {
          await this.auditService.record(
            {
              businessId,
              userId: actor.sub,
              userRole: actor.role || UserRole.ENCARGADO,
              action: 'COBROS_STUDENT_GROUP_CHANGED',
              entityType: 'CobrosStudent',
              entityId: student.id,
              before: {
                groupId: existing.groupId,
                groupName: existing.group?.name ?? null,
              },
              after: {
                groupId: student.groupId,
                groupName: nextGroup?.name ?? student.group?.name ?? null,
              },
              reason: `Cambio de grado de ${student.code}`,
            },
            tx,
          );
        }

        if (statusChanged) {
          await this.auditService.record(
            {
              businessId,
              userId: actor.sub,
              userRole: actor.role || UserRole.ENCARGADO,
              action: 'COBROS_STUDENT_STATUS_CHANGED',
              entityType: 'CobrosStudent',
              entityId: student.id,
              before: {
                status: existing.status,
                withdrawnDate: existing.withdrawnAt
                  ? formatDateInTimezone(existing.withdrawnAt)
                  : null,
              },
              after: {
                status: student.status,
                withdrawnDate: student.withdrawnAt
                  ? formatDateInTimezone(student.withdrawnAt)
                  : null,
              },
              reason: `Cambio de estado de ${student.code}: ${existing.status} → ${student.status}`,
            },
            tx,
          );
        }

        if (scholarshipChanged) {
          await this.auditService.record(
            {
              businessId,
              userId: actor.sub,
              userRole: actor.role || UserRole.ENCARGADO,
              action: 'COBROS_STUDENT_SCHOLARSHIP_CHANGED',
              entityType: 'CobrosStudent',
              entityId: student.id,
              before: {
                scholarshipType: curScholarshipType,
                scholarshipValue: curScholarshipValue,
                scholarshipNote: curScholarshipNote,
              },
              after: {
                scholarshipType: student.scholarshipType ?? null,
                scholarshipValue: toNumOrNull(student.scholarshipValue),
                scholarshipNote: student.scholarshipNote ?? null,
              },
              reason: `Cambio de beca de ${student.code}`,
            },
            tx,
          );
        }
      }

      return student;
    });

    const [siblingOrderMap, accountMap] = await Promise.all([
      this.computeSiblingOrderMap(businessId, [updated.familyId]),
      this.chargesService.computeAccountStatusMapForStudents(businessId, [updated]),
    ]);

    return formatStudentRow(
      updated,
      siblingOrderMap.get(updated.id) ?? null,
      accountMap.get(updated.id),
    );
  }
}
