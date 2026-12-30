import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { randomUUID } from 'crypto';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import { CobrosUnitsService } from './cobros-units.service';
import {
  addDaysToDateStr,
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
  parseLocalDateToUtc,
} from '../../common/utils/date.util';
import {
  COBROS_NOTICE_TYPES,
  CobrosNoticeType,
} from '../../common/utils/cobros.util';

export interface CobrosNoticeItem {
  type: CobrosNoticeType;
  severity: 'info' | 'warning' | 'danger';
  title: string;
  message: string;
  count: number;
  link: string;
}

@Injectable()
export class CobrosNoticesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly unitsService: CobrosUnitsService,
  ) {}

  /**
   * Calcula los avisos internos del sistema al vuelo (sin WhatsApp, correo ni push)
   * y filtra los que el usuario actual ya descartó hoy en Managua.
   */
  async getNotices(businessId: string, actor: JwtPayload, unitId?: string) {
    if (unitId) {
      await this.unitsService.validateUnitBelongsToBusiness(businessId, unitId);
    }
    const unitClauseC = unitId ? Prisma.sql`AND c."unitId" = ${unitId}` : Prisma.empty;
    const unitClauseS = unitId ? Prisma.sql`AND s."unitId" = ${unitId}` : Prisma.empty;
    const now = new Date();
    const todayYmd = formatDateInTimezone(now, DEFAULT_BUSINESS_TIMEZONE);
    const todayStartUtc = parseLocalDateToUtc(todayYmd, '00:00:00.000');
    const todayEndUtc = parseLocalDateToUtc(todayYmd, '23:59:59.999');

    const in3DaysYmd = addDaysToDateStr(todayYmd, 3);
    const in3DaysEndUtc = parseLocalDateToUtc(in3DaysYmd, '23:59:59.999');

    const minus7DaysYmd = addDaysToDateStr(todayYmd, -7);
    const minus7DaysStartUtc = parseLocalDateToUtc(minus7DaysYmd, '00:00:00.000');

    const currentYear = Number(todayYmd.slice(0, 4));
    const currentMonth = Number(todayYmd.slice(5, 7));
    const currentPeriod = todayYmd.slice(0, 7);

    const isManager =
      actor.role === UserRole.ENCARGADO || actor.role === UserRole.SUPERADMIN;

    const [
      dismissedRows,
      upcomingCount,
      newArrearsRows,
      openRegister,
      missingChargesRows,
      latestRate,
      voidedTodayCount,
    ] = await Promise.all([
      this.prisma.cobrosNoticeDismissal.findMany({
        where: {
          businessId,
          userId: actor.sub,
          dismissedDate: todayYmd,
        },
        select: { noticeType: true },
      }),
      // 1. Cargos que vencen en los próximos 3 días
      this.prisma.cobrosCharge.count({
        where: {
          businessId,
          ...(unitId ? { unitId } : {}),
          status: { in: ['PENDING', 'PARTIAL'] },
          dueDate: { gte: todayStartUtc, lte: in3DaysEndUtc },
        },
      }),
      // 2. Alumnos que entraron en mora en los últimos 7 días (graceEndsAt entre hoy-7d y ayer)
      this.prisma.$queryRaw<Array<{ cnt: bigint }>>(Prisma.sql`
        SELECT COUNT(DISTINCT c."studentId")::bigint AS cnt
        FROM "cobros_charges" c
        WHERE c."businessId" = ${businessId}
          AND c."status" IN ('PENDING', 'PARTIAL')
          AND c."graceEndsAt" >= ${minus7DaysStartUtc}
          AND c."graceEndsAt" < ${todayStartUtc}
          ${unitClauseC}
      `),
      // 3. Caja abierta desde un día anterior
      this.prisma.cobrosCashRegister.findFirst({
        where: { businessId, status: 'OPEN' },
        select: { id: true, openedAt: true, openedByName: true },
      }),
      // 4. Alumnos activos a los que les falta algún cargo mensual del mes en curso
      this.prisma.$queryRaw<Array<{ cnt: bigint }>>(Prisma.sql`
        SELECT COUNT(DISTINCT s.id)::bigint AS cnt
        FROM "cobros_students" s
        INNER JOIN "cobros_plans" p
          ON p."businessId" = s."businessId"
         AND COALESCE(p."unitId", '') = COALESCE(s."unitId", '')
         AND p."academicYear" = ${currentYear}
         AND p."frequency" = 'MONTHLY'
         AND p."isActive" = true
         AND ${currentMonth} = ANY(p."activeMonths")
         AND (cardinality(p."groupIds") = 0 OR s."groupId" = ANY(p."groupIds"))
        LEFT JOIN "cobros_charges" c
          ON c."studentId" = s.id
         AND c."planId" = p.id
         AND c."periodKey" = ${currentPeriod}
         AND c."status" <> 'VOIDED'
        WHERE s."businessId" = ${businessId}
          AND s."status" = 'ACTIVE'
          AND c.id IS NULL
          ${unitClauseS}
      `),
      // 5. Tasa de cambio del negocio
      this.prisma.posExchangeRate.findFirst({
        where: { businessId, quote: 'USD' },
        orderBy: { effectiveFrom: 'desc' },
        select: { effectiveFrom: true, source: true, setById: true },
      }),
      // 6. Pagos anulados hoy (solo encargado y superadmin)
      isManager
        ? this.prisma.cobrosPayment.count({
            where: {
              businessId,
              ...(unitId ? { unitId } : {}),
              status: 'VOIDED',
              voidedAt: { gte: todayStartUtc, lte: todayEndUtc },
            },
          })
        : Promise.resolve(0),
    ]);

    const dismissedSet = new Set(dismissedRows.map((d) => d.noticeType));
    const notices: CobrosNoticeItem[] = [];

    if (upcomingCount > 0 && !dismissedSet.has('UPCOMING_DUE_3D')) {
      notices.push({
        type: 'UPCOMING_DUE_3D',
        severity: 'info',
        title: 'Cargos próximos a vencer',
        message:
          upcomingCount === 1
            ? 'Hay 1 cargo que vence en los próximos 3 días.'
            : `Hay ${upcomingCount} cargos que vencen en los próximos 3 días.`,
        count: upcomingCount,
        link: '/cobros/charges?overdue=false',
      });
    }

    const newArrearsCount = Number(newArrearsRows[0]?.cnt ?? 0);
    if (newArrearsCount > 0 && !dismissedSet.has('NEW_ARREARS_7D')) {
      notices.push({
        type: 'NEW_ARREARS_7D',
        severity: 'warning',
        title: 'Nuevos alumnos en mora',
        message:
          newArrearsCount === 1
            ? '1 alumno entró en mora en los últimos 7 días.'
            : `${newArrearsCount} alumnos entraron en mora en los últimos 7 días.`,
        count: newArrearsCount,
        link: '/cobros/reports/arrears',
      });
    }

    if (openRegister && !dismissedSet.has('CASH_OPEN_PREVIOUS_DAY')) {
      const openedYmd = formatDateInTimezone(
        openRegister.openedAt,
        DEFAULT_BUSINESS_TIMEZONE,
      );
      if (openedYmd < todayYmd) {
        notices.push({
          type: 'CASH_OPEN_PREVIOUS_DAY',
          severity: 'danger',
          title: 'Caja abierta desde un día anterior',
          message: `La caja sigue abierta desde el ${openedYmd}. Recordá hacer el arqueo y cerrarla.`,
          count: 1,
          link: '/cobros/cash',
        });
      }
    }

    const missingCount = Number(missingChargesRows[0]?.cnt ?? 0);
    if (missingCount > 0 && !dismissedSet.has('MISSING_MONTH_CHARGES')) {
      notices.push({
        type: 'MISSING_MONTH_CHARGES',
        severity: 'warning',
        title: 'Faltan cargos del mes en curso',
        message:
          missingCount === 1
            ? `1 alumno activo aún no tiene generado su cargo de ${currentPeriod}.`
            : `${missingCount} alumnos activos aún no tienen generado su cargo de ${currentPeriod}.`,
        count: missingCount,
        link: '/cobros/charges',
      });
    }

    if (!dismissedSet.has('EXCHANGE_RATE_STALE_7D')) {
      const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
      const isDefault =
        !latestRate || (latestRate.source === 'OFICIAL' && !latestRate.setById);
      const isStale =
        latestRate && now.getTime() - new Date(latestRate.effectiveFrom).getTime() > sevenDaysMs;

      if (isDefault || isStale) {
        notices.push({
          type: 'EXCHANGE_RATE_STALE_7D',
          severity: 'info',
          title: 'Revisá la tasa de cambio',
          message: isDefault
            ? 'Aún estás usando la tasa de cambio por defecto. Configurala según la tasa actual del colegio.'
            : 'La tasa de cambio no se actualiza desde hace más de 7 días.',
          count: 1,
          link: '/cobros/settings',
        });
      }
    }

    if (isManager && voidedTodayCount > 0 && !dismissedSet.has('VOIDED_PAYMENTS_TODAY')) {
      notices.push({
        type: 'VOIDED_PAYMENTS_TODAY',
        severity: 'warning',
        title: 'Pagos anulados hoy',
        message:
          voidedTodayCount === 1
            ? 'Se anuló 1 recibo el día de hoy.'
            : `Se anularon ${voidedTodayCount} recibos el día de hoy.`,
        count: voidedTodayCount,
        link: '/cobros/reports/voids',
      });
    }

    // 474a: Avisos de Egresos y retenciones (solo ENCARGADO/SUPERADMIN y solo si está activado)
    if (isManager) {
      const bizDisb = await this.prisma.business.findUnique({
        where: { id: businessId },
        select: { cobrosDisbursementsEnabled: true },
      });
      if (bizDisb?.cobrosDisbursementsEnabled) {
        const firstOfCurrentMonthYmd = `${currentPeriod}-01`;
        const firstOfCurrentMonthUtc = parseLocalDateToUtc(
          firstOfCurrentMonthYmd,
          '00:00:00.000',
        );

        const [cfgRow, draftCount, readyToPayCount, prevMonthPendingWh] =
          await Promise.all([
            this.prisma.cobrosDisbursementConfig.findUnique({
              where: { businessId },
              select: { requireAuthorization: true },
            }),
            this.prisma.cobrosDisbursement.count({
              where: {
                businessId,
                ...(unitId ? { unitId } : {}),
                status: 'DRAFT',
              },
            }),
            this.prisma.cobrosDisbursement.count({
              where: {
                businessId,
                ...(unitId ? { unitId } : {}),
                status: { in: ['AUTHORIZED', 'FUNDS_RECEIVED'] },
              },
            }),
            this.prisma.cobrosDisbursementWithholding.count({
              where: {
                businessId,
                status: 'PENDING',
                disbursement: {
                  ...(unitId ? { unitId } : {}),
                  status: 'PAID',
                  date: { lt: firstOfCurrentMonthUtc },
                },
              },
            }),
          ]);

        const requireAuth = cfgRow ? Boolean(cfgRow.requireAuthorization) : true;

        if (
          requireAuth &&
          draftCount > 0 &&
          !dismissedSet.has('DISBURSEMENTS_PENDING_AUTH')
        ) {
          notices.push({
            type: 'DISBURSEMENTS_PENDING_AUTH',
            severity: 'warning',
            title: 'Egresos por autorizar',
            message:
              draftCount === 1
                ? 'Tenés 1 borrador de egreso pendiente de autorización.'
                : `Tenés ${draftCount} borradores de egreso pendientes de autorización.`,
            count: draftCount,
            link: '/cobros/disbursements?status=DRAFT',
          });
        }

        const pendingPayCount = requireAuth
          ? readyToPayCount
          : draftCount + readyToPayCount;
        if (
          pendingPayCount > 0 &&
          !dismissedSet.has('DISBURSEMENTS_PENDING_PAY')
        ) {
          notices.push({
            type: 'DISBURSEMENTS_PENDING_PAY',
            severity: 'info',
            title: 'Egresos autorizados sin pagar',
            message:
              pendingPayCount === 1
                ? 'Tenés 1 egreso listo y pendiente de pago.'
                : `Tenés ${pendingPayCount} egresos listos y pendientes de pago.`,
            count: pendingPayCount,
            link: '/cobros/disbursements?status=AUTHORIZED',
          });
        }

        if (
          prevMonthPendingWh > 0 &&
          !dismissedSet.has('WITHHOLDINGS_UNREMITTED_PREV_MONTH')
        ) {
          notices.push({
            type: 'WITHHOLDINGS_UNREMITTED_PREV_MONTH',
            severity: 'danger',
            title: 'Retenciones del mes anterior sin entregar',
            message:
              prevMonthPendingWh === 1
                ? 'Tenés 1 retención de meses anteriores pendiente de entregar.'
                : `Tenés ${prevMonthPendingWh} retenciones de meses anteriores pendientes de entregar.`,
            count: prevMonthPendingWh,
            link: '/cobros/disbursements/withholdings?status=PENDING',
          });
        }
      }
    }

    return {
      date: todayYmd,
      data: notices,
      total: notices.length,
    };
  }

  /**
   * Oculta un aviso para el usuario actual por el resto del día (America/Managua).
   */
  async dismissNotice(
    businessId: string,
    noticeType: string,
    actor: JwtPayload,
  ) {
    const cleanType = String(noticeType || '').trim().toUpperCase();
    if (!(COBROS_NOTICE_TYPES as readonly string[]).includes(cleanType)) {
      throw new BadRequestException(
        `Tipo de aviso inválido. Valores permitidos: ${COBROS_NOTICE_TYPES.join(', ')}.`,
      );
    }

    const todayYmd = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);

    await this.prisma.$executeRaw(Prisma.sql`
      INSERT INTO "cobros_notice_dismissals" ("id", "businessId", "userId", "noticeType", "dismissedDate", "createdAt")
      VALUES (${randomUUID()}, ${businessId}, ${actor.sub}, ${cleanType}, ${todayYmd}, NOW())
      ON CONFLICT ("businessId", "userId", "noticeType", "dismissedDate") DO NOTHING
    `);

    return {
      noticeType: cleanType,
      dismissedDate: todayYmd,
      dismissed: true,
    };
  }
}
