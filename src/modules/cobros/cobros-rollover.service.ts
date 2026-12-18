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
import { CobrosUnitsService } from './cobros-units.service';
import {
  addDaysToDateStr,
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
  formatYearMonthDay,
  parseLocalDateToUtc,
} from '../../common/utils/date.util';
import {
  computeChargeAmounts,
  fromCents,
  resolveLateFeeApplies,
  resolveStudentFreezeDate,
  toCents,
  toManaguaYmd,
} from './cobros-late-fee.util';
import {
  ApplySchoolYearRolloverDto,
  PreviewSchoolYearRolloverDto,
} from './dto/cobros-rollover.dto';

function buildEnrollmentConcept(planName: string, academicYear: number): string {
  if (/matr[íi]cula/i.test(planName)) {
    return `Matrícula ${academicYear}`;
  }
  return `Matrícula ${academicYear} — ${planName}`.slice(0, 200);
}

@Injectable()
export class CobrosRolloverService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly unitsService: CobrosUnitsService,
  ) {}

  private async resolveActorName(actor: JwtPayload): Promise<string | null> {
    if (actor?.name) return actor.name;
    if (!actor?.sub) return null;
    const u = await this.prisma.user.findUnique({
      where: { id: actor.sub },
      select: { name: true },
    });
    return u?.name ?? null;
  }

  /**
   * Analiza el mapeo de reinscripción sin modificar nada en la base de datos.
   */
  private async analyzeRollover(
    businessId: string,
    dto: PreviewSchoolYearRolloverDto,
  ) {
    if (dto.toYear <= dto.fromYear) {
      throw new BadRequestException(
        'El año destino (toYear) debe ser mayor que el año de origen (fromYear).',
      );
    }

    const fromIds = dto.mapping.map((m) => m.fromGroupId);
    if (new Set(fromIds).size !== fromIds.length) {
      throw new BadRequestException(
        'No podés repetir el mismo grado de origen (fromGroupId) en el mapeo.',
      );
    }

    const toIds = dto.mapping
      .map((m) => m.toGroupId)
      .filter((id): id is string => Boolean(id));
    const allReferencedGroupIds = Array.from(new Set([...fromIds, ...toIds]));

    // 388d: En negocios multi-unidad, la reinscripción anual se acota exclusivamente a unidades COLEGIO
    const multiUnitState = await this.unitsService.getBusinessMultiUnitState(businessId);
    let scopedSchoolUnitIds: string[] | null = null;
    if (dto.unitId) {
      const unit = await this.unitsService.validateUnitBelongsToBusiness(
        businessId,
        dto.unitId,
      );
      if (unit.verticalType !== 'COLEGIO') {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'COBROS_ROLLOVER_SCHOOL_ONLY',
          message:
            'La reinscripción anual solo aplica a unidades de tipo Colegio.',
        });
      }
      scopedSchoolUnitIds = [unit.id];
    } else if (multiUnitState.enabled) {
      const schoolUnits = multiUnitState.units.filter((u) => u.verticalType === 'COLEGIO');
      if (schoolUnits.length === 0) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'COBROS_ROLLOVER_SCHOOL_ONLY',
          message:
            'Este negocio no tiene ninguna unidad de tipo Colegio activa para aplicar reinscripción anual.',
        });
      }
      scopedSchoolUnitIds = schoolUnits.map((u) => u.id);
    }

    const unitFilter =
      scopedSchoolUnitIds !== null ? { unitId: { in: scopedSchoolUnitIds } } : {};

    const [existingRollover, allGroups, activeStudents, toYearPlans] =
      await Promise.all([
        this.prisma.cobrosSchoolYearRollover.findUnique({
          where: {
            businessId_toYear: { businessId, toYear: dto.toYear },
          },
        }),
        this.prisma.cobrosGroup.findMany({
          where: { businessId, ...unitFilter },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        }),
        this.prisma.cobrosStudent.findMany({
          where: { businessId, status: 'ACTIVE', ...unitFilter },
          select: {
            id: true,
            unitId: true,
            groupId: true,
            status: true,
            withdrawnAt: true,
            updatedAt: true,
          },
        }),
        this.prisma.cobrosPlan.findMany({
          where: {
            businessId,
            academicYear: dto.toYear,
            isActive: true,
            ...unitFilter,
          },
        }),
      ]);

    const groupById = new Map(allGroups.map((g) => [g.id, g]));
    for (const gid of allReferencedGroupIds) {
      if (!groupById.has(gid)) {
        throw new NotFoundException(
          'Uno o más grados indicados en el mapeo no existen en este negocio.',
        );
      }
    }

    // Identificar deuda pendiente por alumno activo en una sola consulta
    const todayYmd = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    const activeStudentIds = activeStudents.map((s) => s.id);
    const openCharges =
      activeStudentIds.length > 0
        ? await this.prisma.cobrosCharge.findMany({
            where: {
              businessId,
              studentId: { in: activeStudentIds },
              status: { in: ['PENDING', 'PARTIAL'] },
            },
          })
        : [];

    const studentById = new Map(activeStudents.map((s) => [s.id, s]));
    const studentsWithDebtSet = new Set<string>();
    for (const ch of openCharges) {
      const st = studentById.get(ch.studentId);
      const calc = computeChargeAmounts(ch, todayYmd, resolveStudentFreezeDate(st));
      if (calc.balance > 0) {
        studentsWithDebtSet.add(ch.studentId);
      }
    }

    // Agrupar alumnos activos por grado actual
    const studentsByGroup = new Map<string, string[]>();
    for (const st of activeStudents) {
      const arr = studentsByGroup.get(st.groupId);
      if (arr) arr.push(st.id);
      else studentsByGroup.set(st.groupId, [st.id]);
    }

    const mappedFromSet = new Set(fromIds);
    const unmappedActiveGroups: Array<{
      groupId: string;
      groupName: string;
      activeStudentsCount: number;
    }> = [];

    for (const [gid, stIds] of studentsByGroup.entries()) {
      if (!mappedFromSet.has(gid) && stIds.length > 0) {
        const g = groupById.get(gid);
        unmappedActiveGroups.push({
          groupId: gid,
          groupName: g?.name ?? gid,
          activeStudentsCount: stIds.length,
        });
      }
    }

    // Desglose por cada regla del mapeo
    let totalStudentsToMove = 0;
    let totalStudentsToGraduate = 0;
    let totalStudentsWithPendingDebt = 0;
    const destinationGroupIdsReceivingStudents = new Set<string>();

    const breakdown = dto.mapping.map((item) => {
      const fromGroup = groupById.get(item.fromGroupId)!;
      const toGroup = item.toGroupId ? groupById.get(item.toGroupId)! : null;
      const stIds = studentsByGroup.get(item.fromGroupId) || [];
      const withDebtCount = stIds.filter((id) => studentsWithDebtSet.has(id)).length;

      totalStudentsWithPendingDebt += withDebtCount;
      if (toGroup) {
        totalStudentsToMove += stIds.length;
        if (stIds.length > 0) {
          destinationGroupIdsReceivingStudents.add(toGroup.id);
        }
      } else {
        totalStudentsToGraduate += stIds.length;
      }

      return {
        fromGroupId: fromGroup.id,
        fromGroupName: fromGroup.name,
        toGroupId: toGroup?.id ?? null,
        toGroupName: toGroup?.name ?? null,
        action: toGroup ? 'PROMOTE' : 'GRADUATE',
        studentsCount: stIds.length,
        studentsWithDebtCount: withDebtCount,
        _studentIds: stIds,
      };
    });

    // Verificar planes de toYear para los grados destino que recibirán alumnos
    const enrollmentPlans = toYearPlans.filter((p) => p.category === 'ENROLLMENT');
    const tuitionPlans = toYearPlans.filter(
      (p) => p.category === 'TUITION' && p.frequency === 'MONTHLY',
    );

    const missingEnrollmentGroups: Array<{ groupId: string; groupName: string }> = [];
    const missingTuitionGroups: Array<{ groupId: string; groupName: string }> = [];

    for (const destGroupId of destinationGroupIdsReceivingStudents) {
      const g = groupById.get(destGroupId)!;
      const hasEnrollment = enrollmentPlans.some(
        (p) => p.groupIds.length === 0 || p.groupIds.includes(destGroupId),
      );
      const hasTuition = tuitionPlans.some(
        (p) => p.groupIds.length === 0 || p.groupIds.includes(destGroupId),
      );
      if (!hasEnrollment) {
        missingEnrollmentGroups.push({ groupId: g.id, groupName: g.name });
      }
      if (!hasTuition) {
        missingTuitionGroups.push({ groupId: g.id, groupName: g.name });
      }
    }

    const warnings: string[] = [];
    if (existingRollover) {
      warnings.push(
        `La reinscripción hacia el año ${dto.toYear} ya fue aplicada anteriormente.`,
      );
    }
    if (unmappedActiveGroups.length > 0) {
      warnings.push(
        `Faltan grados con alumnos activos en el mapeo: ${unmappedActiveGroups.map((g) => g.groupName).join(', ')}.`,
      );
    }
    if (missingEnrollmentGroups.length > 0) {
      warnings.push(
        `Faltan planes de matrícula del año ${dto.toYear} para: ${missingEnrollmentGroups.map((g) => g.groupName).join(', ')}.`,
      );
    }
    if (missingTuitionGroups.length > 0) {
      warnings.push(
        `Faltan planes de mensualidad del año ${dto.toYear} para: ${missingTuitionGroups.map((g) => g.groupName).join(', ')}.`,
      );
    }

    const canApply =
      !existingRollover &&
      unmappedActiveGroups.length === 0 &&
      missingEnrollmentGroups.length === 0 &&
      missingTuitionGroups.length === 0;

    return {
      scopedSchoolUnitIds,
      existingRollover,
      enrollmentPlans,
      toYearPlans,
      breakdown,
      summary: {
        fromYear: dto.fromYear,
        toYear: dto.toYear,
        alreadyApplied: Boolean(existingRollover),
        totalStudentsToMove,
        totalStudentsToGraduate,
        totalStudentsWithPendingDebt,
        unmappedActiveGroups,
        missingEnrollmentGroups,
        missingTuitionGroups,
        canApply,
        warnings,
        breakdown: breakdown.map(({ _studentIds, ...clean }) => clean),
      },
    };
  }

  /**
   * Preview de solo lectura: no escribe nada.
   */
  async preview(businessId: string, dto: PreviewSchoolYearRolloverDto) {
    const analysis = await this.analyzeRollover(businessId, dto);
    return analysis.summary;
  }

  /**
   * Aplica la reinscripción en una sola transacción atómica (una sola vez por businessId + toYear).
   */
  async apply(
    businessId: string,
    dto: ApplySchoolYearRolloverDto,
    actor: JwtPayload,
  ) {
    const analysis = await this.analyzeRollover(businessId, dto);

    if (analysis.existingRollover) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'COBROS_ROLLOVER_ALREADY_APPLIED',
        message: `La reinscripción para el año ${dto.toYear} ya fue aplicada anteriormente.`,
      });
    }

    if (analysis.summary.unmappedActiveGroups.length > 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'COBROS_ROLLOVER_UNMAPPED_GROUPS',
        message: `El mapeo debe cubrir todos los grados con alumnos activos. Faltan: ${analysis.summary.unmappedActiveGroups.map((g) => g.groupName).join(', ')}.`,
        unmappedActiveGroups: analysis.summary.unmappedActiveGroups,
      });
    }

    const missingPlansErrors: string[] = [];
    if (
      dto.generateEnrollment &&
      analysis.summary.missingEnrollmentGroups.length > 0
    ) {
      missingPlansErrors.push(
        `matrícula ${dto.toYear} (${analysis.summary.missingEnrollmentGroups.map((g) => g.groupName).join(', ')})`,
      );
    }
    if (analysis.summary.missingTuitionGroups.length > 0) {
      missingPlansErrors.push(
        `mensualidad ${dto.toYear} (${analysis.summary.missingTuitionGroups.map((g) => g.groupName).join(', ')})`,
      );
    }
    if (missingPlansErrors.length > 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'COBROS_ROLLOVER_MISSING_PLANS',
        message: `Faltan planes activos del año ${dto.toYear}: ${missingPlansErrors.join('; ')}. Crealos o copiá el año antes de aplicar la reinscripción.`,
        missingEnrollmentGroups: analysis.summary.missingEnrollmentGroups,
        missingTuitionGroups: analysis.summary.missingTuitionGroups,
      });
    }

    const actorName = await this.resolveActorName(actor);

    try {
      return await this.prisma.$transaction(async (tx) => {
        const scopedUnitFilter =
          analysis.scopedSchoolUnitIds !== null
            ? { unitId: { in: analysis.scopedSchoolUnitIds } }
            : {};
        const rolloverUnitId =
          dto.unitId ??
          (analysis.scopedSchoolUnitIds && analysis.scopedSchoolUnitIds.length === 1
            ? analysis.scopedSchoolUnitIds[0]
            : null);

        // 1. Insertar registro único (businessId, toYear) primero para impedir ejecuciones concurrentes
        const rolloverRow = await tx.cobrosSchoolYearRollover.create({
          data: {
            businessId,
            unitId: rolloverUnitId,
            fromYear: dto.fromYear,
            toYear: dto.toYear,
            mapping: dto.mapping.map((m) => ({
              fromGroupId: m.fromGroupId,
              toGroupId: m.toGroupId ?? null,
            })),
            movedCount: 0,
            graduatedCount: 0,
            enrollmentCreatedCount: 0,
            appliedById: actor.sub,
            appliedByName: actorName,
          },
        });

        // 2. Capturar IDs actuales dentro de la transacción ANTES de mover, evitando colisiones en cadena (1.º→2.º→3.º)
        const movesToApply: Array<{
          toGroupId: string | null;
          studentIds: string[];
        }> = [];
        for (const item of dto.mapping) {
          const rows = await tx.cobrosStudent.findMany({
            where: {
              businessId,
              groupId: item.fromGroupId,
              status: 'ACTIVE',
              ...scopedUnitFilter,
            },
            select: { id: true },
          });
          movesToApply.push({
            toGroupId: item.toGroupId ?? null,
            studentIds: rows.map((r) => r.id),
          });
        }

        let movedCount = 0;
        let graduatedCount = 0;
        for (const mv of movesToApply) {
          if (mv.studentIds.length === 0) continue;
          if (mv.toGroupId) {
            const res = await tx.cobrosStudent.updateMany({
              where: { businessId, id: { in: mv.studentIds } },
              data: { groupId: mv.toGroupId },
            });
            movedCount += res.count;
          } else {
            const res = await tx.cobrosStudent.updateMany({
              where: { businessId, id: { in: mv.studentIds } },
              data: { status: 'GRADUATED' },
            });
            graduatedCount += res.count;
          }
        }

        // 3. Si generateEnrollment = true, generar matrícula de toYear para los alumnos escolares ACTIVE
        let enrollmentCreatedCount = 0;
        if (dto.generateEnrollment) {
          const [plans, remainingActiveStudents] = await Promise.all([
            tx.cobrosPlan.findMany({
              where: {
                businessId,
                academicYear: dto.toYear,
                category: 'ENROLLMENT',
                isActive: true,
                ...scopedUnitFilter,
              },
            }),
            tx.cobrosStudent.findMany({
              where: { businessId, status: 'ACTIVE', ...scopedUnitFilter },
              select: { id: true, unitId: true, groupId: true },
            }),
          ]);

          const periodKey = `${dto.toYear}-MAT`;

          for (const plan of plans) {
            const planUnitId = plan.unitId ?? null;
            const settings = await this.unitsService.resolveEffectiveSettings(
              businessId,
              planUnitId,
              tx,
            );
            const lateFeeApplies = resolveLateFeeApplies(settings, 'ENROLLMENT');
            const lateFeeValStr = fromCents(toCents(settings.lateFeeValue)).toFixed(2);
            const lateFeeMaxStr =
              settings.lateFeeMaxAmount !== null &&
              settings.lateFeeMaxAmount !== undefined
                ? fromCents(toCents(settings.lateFeeMaxAmount)).toFixed(2)
                : null;

            const dueDateYmd = plan.dueDate
              ? toManaguaYmd(plan.dueDate)
              : formatYearMonthDay(dto.toYear, 1, 31);
            const graceEndsAtYmd = addDaysToDateStr(
              dueDateYmd,
              Number(settings.graceDays),
            );
            const dueDateUtc = parseLocalDateToUtc(dueDateYmd, '12:00:00.000');
            const graceEndsAtUtc = parseLocalDateToUtc(
              graceEndsAtYmd,
              '12:00:00.000',
            );
            const concept = buildEnrollmentConcept(plan.name, dto.toYear);
            const principalStr = fromCents(toCents(plan.amount)).toFixed(2);

            const unitStudents = remainingActiveStudents.filter(
              (s) => (s.unitId ?? null) === planUnitId,
            );
            const targetStudents =
              plan.groupIds.length === 0
                ? unitStudents
                : unitStudents.filter((s) =>
                    plan.groupIds.includes(s.groupId),
                  );

            for (const st of targetStudents) {
              const inserted = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
                INSERT INTO "cobros_charges" (
                  "id", "businessId", "unitId", "studentId", "planId", "kind", "category",
                  "periodKey", "concept",
                  "principalAmount", "discountAmount", "discountNote",
                  "dueDate", "graceEndsAt",
                  "lateFeeEnabled", "graceDays", "lateFeeType", "lateFeeValue",
                  "lateFeeMode", "lateFeeMaxAmount", "lateFeeAppliesTo", "lateFeeApplies",
                  "paidPrincipal", "paidLateFee", "waivedLateFee", "principalPaidAt",
                  "status", "notes", "createdById", "createdAt", "updatedAt"
                )
                VALUES (
                  ${randomUUID()}, ${businessId}, ${planUnitId}, ${st.id}, ${plan.id}, 'PLAN', 'ENROLLMENT',
                  ${periodKey}, ${concept},
                  CAST(${principalStr} AS DECIMAL(12, 2)),
                  0, NULL,
                  ${dueDateUtc}, ${graceEndsAtUtc},
                  ${Boolean(settings.lateFeeEnabled)},
                  ${Number(settings.graceDays)},
                  ${settings.lateFeeType},
                  CAST(${lateFeeValStr} AS DECIMAL(12, 2)),
                  ${settings.lateFeeMode},
                  CAST(${lateFeeMaxStr} AS DECIMAL(12, 2)),
                  ${settings.lateFeeAppliesTo},
                  ${lateFeeApplies},
                  0, 0, 0, NULL,
                  'PENDING', NULL, ${actor.sub}, NOW(), NOW()
                )
                ON CONFLICT ("studentId", "planId", "periodKey")
                WHERE "planId" IS NOT NULL AND "status" <> 'VOIDED'
                DO NOTHING
                RETURNING "id"
              `);
              if (inserted.length > 0) enrollmentCreatedCount++;
            }
          }
        }

        const updatedRollover = await tx.cobrosSchoolYearRollover.update({
          where: { id: rolloverRow.id },
          data: {
            movedCount,
            graduatedCount,
            enrollmentCreatedCount,
          },
        });

        await this.auditService.record(
          {
            businessId,
            userId: actor.sub,
            userRole: actor.role || UserRole.ENCARGADO,
            action: 'COBROS_SCHOOL_YEAR_ROLLOVER_APPLIED',
            entityType: 'CobrosSchoolYearRollover',
            entityId: updatedRollover.id,
            after: {
              fromYear: dto.fromYear,
              toYear: dto.toYear,
              movedCount,
              graduatedCount,
              enrollmentCreatedCount,
              generateEnrollment: dto.generateEnrollment,
            },
            reason: `Reinscripción anual ${dto.fromYear} → ${dto.toYear}`,
          },
          tx,
        );

        return {
          id: updatedRollover.id,
          fromYear: updatedRollover.fromYear,
          toYear: updatedRollover.toYear,
          movedCount: updatedRollover.movedCount,
          graduatedCount: updatedRollover.graduatedCount,
          enrollmentCreatedCount: updatedRollover.enrollmentCreatedCount,
          appliedById: updatedRollover.appliedById,
          appliedByName: updatedRollover.appliedByName,
          appliedAt: updatedRollover.appliedAt,
        };
      });
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'COBROS_ROLLOVER_ALREADY_APPLIED',
          message: `La reinscripción para el año ${dto.toYear} ya fue aplicada anteriormente.`,
        });
      }
      throw err;
    }
  }
}
