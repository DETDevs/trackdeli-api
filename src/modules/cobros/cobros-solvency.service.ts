import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import { AuditService } from '../pos/audit/audit.service';
import { CobrosUnitsService } from './cobros-units.service';
import {
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
  formatYearMonthDay,
  getDaysInMonth,
  parseLocalDateToUtc,
} from '../../common/utils/date.util';
import { formatSolvencyNumber } from '../../common/utils/cobros.util';
import {
  computeChargeAmounts,
  fromCents,
  resolveStudentFreezeDate,
  toCents,
} from './cobros-late-fee.util';
import {
  CreateSolvencyCertificateDto,
  ListSolvencyCertificatesQueryDto,
} from './dto/cobros-solvency.dto';

function validateYmd(raw: string): string {
  const clean = String(raw || '').trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean);
  if (!match) {
    throw new BadRequestException('La fecha asOf debe tener formato YYYY-MM-DD.');
  }
  const y = Number(match[1]);
  const m = Number(match[2]);
  const d = Number(match[3]);
  if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > getDaysInMonth(y, m)) {
    throw new BadRequestException('La fecha asOf no corresponde a un día real del calendario.');
  }
  return clean;
}

function formatCertificate(cert: any) {
  return {
    id: cert.id,
    businessId: cert.businessId,
    ...(cert.unitId ? { unitId: cert.unitId } : {}),
    studentId: cert.studentId,
    number: cert.number,
    issuedAt: cert.issuedAt,
    issuedDate: formatDateInTimezone(cert.issuedAt, DEFAULT_BUSINESS_TIMEZONE),
    issuedById: cert.issuedById,
    issuedByName: cert.issuedByName ?? null,
    validUntil: formatDateInTimezone(cert.validUntil, DEFAULT_BUSINESS_TIMEZONE),
    purpose: cert.purpose ?? null,
    businessName: cert.businessName,
    studentName: cert.studentName,
    studentCode: cert.studentCode,
    groupName: cert.groupName,
    section: cert.section ?? null,
    tutorName: cert.tutorName,
    tutorPhone: cert.tutorPhone,
    createdAt: cert.createdAt,
  };
}

@Injectable()
export class CobrosSolvencyService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly unitsService: CobrosUnitsService,
  ) {}

  private async allocateSolvencyNumber(
    tx: Prisma.TransactionClient,
    businessId: string,
  ): Promise<string> {
    const rows = await tx.$queryRaw<Array<{ lastNumber: number }>>(Prisma.sql`
      INSERT INTO "cobros_solvency_counters" ("businessId", "lastNumber")
      VALUES (${businessId}, 1)
      ON CONFLICT ("businessId")
      DO UPDATE SET "lastNumber" = "cobros_solvency_counters"."lastNumber" + 1
      RETURNING "lastNumber"
    `);
    return formatSolvencyNumber(Number(rows[0]?.lastNumber ?? 1));
  }

  /**
   * Evalúa solvencia de un alumno a la fecha `asOf` (default hoy Managua).
   * Regla: es solvente si NO tiene ningún cargo no anulado con `balance > 0` y `dueDate < asOf`
   * (tanto cargos en gracia como en mora bloquean la solvencia; un cargo que vence hoy o después NO bloquea).
   */
  async checkSolvency(businessId: string, studentId: string, asOf?: string) {
    const asOfYmd = asOf
      ? validateYmd(asOf)
      : formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);

    const student = await this.prisma.cobrosStudent.findFirst({
      where: { id: studentId, businessId },
      include: {
        business: { select: { name: true } },
        unit: { select: { id: true, name: true, receiptTitle: true } },
        group: { select: { id: true, name: true, level: true } },
        family: { select: { id: true, tutorName: true, tutorPhone: true } },
      },
    });
    if (!student) {
      throw new NotFoundException('El alumno indicado no existe en este negocio.');
    }

    const charges = await this.prisma.cobrosCharge.findMany({
      where: {
        businessId,
        studentId: student.id,
        status: { not: 'VOIDED' },
      },
      orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }],
    });

    const freezeDate = resolveStudentFreezeDate(student);
    let pendingPrincipalCents = 0;
    let pendingLateFeeCents = 0;
    const overdueCharges: Array<{
      id: string;
      concept: string;
      periodKey: string;
      category: string;
      dueDate: string;
      graceEndsAt: string;
      remainingPrincipal: number;
      pendingLateFee: number;
      balance: number;
      inGrace: boolean;
      inMora: boolean;
    }> = [];

    for (const ch of charges) {
      const calc = computeChargeAmounts(ch, asOfYmd, freezeDate);
      if (calc.balance <= 0) continue;

      // Bloquea solvencia si la fecha de vencimiento ya pasó (incluye EN_GRACIA y EN_MORA)
      if (calc.dueDateYmd < asOfYmd) {
        pendingPrincipalCents += toCents(calc.remainingPrincipal);
        pendingLateFeeCents += toCents(calc.pendingLateFee);
        overdueCharges.push({
          id: ch.id,
          concept: ch.concept,
          periodKey: ch.periodKey,
          category: ch.category,
          dueDate: calc.dueDateYmd,
          graceEndsAt: calc.graceEndsAtYmd,
          remainingPrincipal: calc.remainingPrincipal,
          pendingLateFee: calc.pendingLateFee,
          balance: calc.balance,
          inGrace: calc.isInGrace,
          inMora: calc.isOverdue,
        });
      }
    }

    const pendingTotalCents = pendingPrincipalCents + pendingLateFeeCents;

    return {
      asOf: asOfYmd,
      studentId: student.id,
      solvent: overdueCharges.length === 0,
      pendingPrincipal: fromCents(pendingPrincipalCents),
      pendingLateFee: fromCents(pendingLateFeeCents),
      pendingTotal: fromCents(pendingTotalCents),
      overdueCharges,
      _student: student,
    };
  }

  /**
   * Public endpoint payload for GET /cobros/students/:id/solvency
   */
  async getStudentSolvency(businessId: string, studentId: string, asOf?: string) {
    const res = await this.checkSolvency(businessId, studentId, asOf);
    return {
      asOf: res.asOf,
      solvent: res.solvent,
      pendingPrincipal: res.pendingPrincipal,
      pendingLateFee: res.pendingLateFee,
      pendingTotal: res.pendingTotal,
      overdueCharges: res.overdueCharges,
    };
  }

  /**
   * Emite una constancia de solvencia (`SOL-NNNN`) solo si el alumno está solvente hoy.
   * Guarda copia inmutable de los datos para reimprimir sin consumir otro número.
   */
  async issueCertificate(
    businessId: string,
    studentId: string,
    dto: CreateSolvencyCertificateDto,
    actor: JwtPayload,
  ) {
    const todayYmd = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    const check = await this.checkSolvency(businessId, studentId, todayYmd);

    if (!check.solvent) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'COBROS_STUDENT_NOT_SOLVENT',
        message: `El alumno tiene C$${check.pendingTotal.toFixed(2)} vencidos pendientes y no está solvente.`,
        pendingPrincipal: check.pendingPrincipal,
        pendingLateFee: check.pendingLateFee,
        pendingTotal: check.pendingTotal,
        overdueCharges: check.overdueCharges,
      });
    }

    const student = check._student;
    const year = Number(todayYmd.slice(0, 4));
    const month = Number(todayYmd.slice(5, 7));
    const lastDay = getDaysInMonth(year, month);
    const validUntilYmd = formatYearMonthDay(year, month, lastDay);
    const validUntilUtc = parseLocalDateToUtc(validUntilYmd, '23:59:59.000');

    let issuedByName = actor?.name || null;
    if (!issuedByName && actor?.sub) {
      const u = await this.prisma.user.findUnique({
        where: { id: actor.sub },
        select: { name: true },
      });
      issuedByName = u?.name ?? null;
    }

    const cert = await this.prisma.$transaction(async (tx) => {
      const number = await this.allocateSolvencyNumber(tx, businessId);
      const created = await tx.cobrosSolvencyCertificate.create({
        data: {
          businessId,
          unitId: student.unitId ?? null,
          studentId: student.id,
          number,
          issuedAt: new Date(),
          issuedById: actor.sub,
          issuedByName,
          validUntil: validUntilUtc,
          purpose: dto.purpose?.trim() || null,
          businessName:
            student.unit?.receiptTitle ||
            student.unit?.name ||
            student.business?.name ||
            'Centro Educativo',
          studentName: student.fullName,
          studentCode: student.code,
          groupName: student.group?.name || '',
          section: student.section ?? null,
          tutorName: student.family?.tutorName || '',
          tutorPhone: student.family?.tutorPhone || '',
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.CAJERO,
          action: 'COBROS_SOLVENCY_ISSUED',
          entityType: 'CobrosSolvencyCertificate',
          entityId: created.id,
          after: {
            number: created.number,
            studentId: student.id,
            studentCode: student.code,
            validUntil: validUntilYmd,
            purpose: created.purpose,
          },
          reason: `Emisión de constancia de solvencia ${created.number}`,
        },
        tx,
      );

      return created;
    });

    return formatCertificate(cert);
  }

  /**
   * Historial paginado de certificados de solvencia emitidos (permite reimpresión sin crear otro número).
   */
  async listCertificates(
    businessId: string,
    query: ListSolvencyCertificatesQueryDto,
  ) {
    const page = Math.max(1, Number(query.page ?? 1));
    const limit = Math.min(100, Math.max(1, Number(query.limit ?? 25)));
    const skip = (page - 1) * limit;

    if (query.unitId) {
      await this.unitsService.validateUnitBelongsToBusiness(businessId, query.unitId);
    }

    if (query.studentId) {
      const exists = await this.prisma.cobrosStudent.findFirst({
        where: { id: query.studentId, businessId },
        select: { id: true },
      });
      if (!exists) {
        throw new NotFoundException('El alumno indicado no existe en este negocio.');
      }
    }

    const where: Prisma.CobrosSolvencyCertificateWhereInput = { businessId };
    if (query.unitId) where.unitId = query.unitId;
    if (query.studentId) where.studentId = query.studentId;

    const [total, rows] = await Promise.all([
      this.prisma.cobrosSolvencyCertificate.count({ where }),
      this.prisma.cobrosSolvencyCertificate.findMany({
        where,
        orderBy: [{ issuedAt: 'desc' }],
        skip,
        take: limit,
      }),
    ]);

    return {
      data: rows.map(formatCertificate),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Obtiene un certificado existente por ID para reimprimirlo sin generar nuevo número.
   */
  async getCertificateById(businessId: string, id: string) {
    const cert = await this.prisma.cobrosSolvencyCertificate.findFirst({
      where: { id, businessId },
    });
    if (!cert) {
      throw new NotFoundException('La constancia de solvencia indicada no existe en este negocio.');
    }
    return formatCertificate(cert);
  }
}
