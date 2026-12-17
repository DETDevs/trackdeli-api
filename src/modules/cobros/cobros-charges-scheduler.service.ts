import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import {
  BusinessProductStatus,
  BusinessProductType,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { BusinessProductsService } from '../business-products/business-products.service';
import { AuditService } from '../pos/audit/audit.service';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import {
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
  getDaysInMonth,
} from '../../common/utils/date.util';
import { COBROS_DAILY_CHARGES_CRON_LOCK_ID } from '../../common/utils/cobros.util';
import { withDedicatedTryAdvisoryLock } from '../../common/utils/advisory-lock.util';
import { CobrosChargesService } from './cobros-charges.service';

const COBROS_CRON_BATCH_SIZE = 50;

export interface CobrosDailyCronSummary {
  skipped?: string;
  dateManagua: string;
  period: string;
  businessesProcessed: number;
  created: number;
  skippedCharges: number;
  errors: number;
}

/**
 * 362a — Cron diario de generación de cargos mensuales para NEXOL Cobros.
 * - Corre todos los días a las 00:15 hora America/Managua.
 * - Usa `pg_try_advisory_lock(340018)` como protección multi-instancia (la garantía
 *   de idempotencia es el índice único parcial en `cobros_charges`).
 * - Nunca calcula ni escribe mora; únicamente genera cargos faltantes del mes en curso.
 */
@Injectable()
export class CobrosChargesSchedulerService {
  private readonly logger = new Logger(CobrosChargesSchedulerService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly businessProductsService: BusinessProductsService,
    private readonly chargesService: CobrosChargesService,
    private readonly auditService: AuditService,
  ) {}

  @Cron('15 0 * * *', { timeZone: DEFAULT_BUSINESS_TIMEZONE })
  async handleDailyCron(): Promise<void> {
    await this.runDailyGenerationForAllBusinesses(new Date());
  }

  /**
   * Recorre todos los negocios con `COBROS` activo en lotes de 50 y genera los cargos
   * mensuales faltantes del mes correspondiente a `referenceDate` (Managua).
   */
  async runDailyGenerationForAllBusinesses(
    referenceDate: Date = new Date(),
  ): Promise<CobrosDailyCronSummary> {
    const dateManagua = formatDateInTimezone(
      referenceDate,
      DEFAULT_BUSINESS_TIMEZONE,
    );
    const period = dateManagua.slice(0, 7);

    const summary: CobrosDailyCronSummary = {
      dateManagua,
      period,
      businessesProcessed: 0,
      created: 0,
      skippedCharges: 0,
      errors: 0,
    };

    const lockRun = await withDedicatedTryAdvisoryLock(
      {
        lockId: COBROS_DAILY_CHARGES_CRON_LOCK_ID,
        jobName: 'CobrosChargesSchedulerService.runDailyGenerationForAllBusinesses',
        logger: this.logger,
      },
      async () => {
        let cursorId: string | undefined = undefined;
        while (true) {
          const subs = await this.prisma.businessProductSubscription.findMany({
            where: {
              productType: BusinessProductType.COBROS,
              status: BusinessProductStatus.ACTIVE,
              business: { isActive: true },
            },
            select: { id: true, businessId: true },
            orderBy: { id: 'asc' },
            take: COBROS_CRON_BATCH_SIZE,
            ...(cursorId ? { skip: 1, cursor: { id: cursorId } } : {}),
          });

          if (subs.length === 0) break;

          for (const sub of subs) {
            try {
              const active = await this.businessProductsService.isActive(
                sub.businessId,
                BusinessProductType.COBROS,
                referenceDate,
              );
              if (!active) continue;

              const res = await this.chargesService.generateMonthlyCharges(
                sub.businessId,
                period,
                null,
              );
              summary.businessesProcessed++;
              summary.created += res.created;
              summary.skippedCharges += res.skipped;
            } catch (err: any) {
              summary.errors++;
              this.logger.warn(
                `[CobrosChargesSchedulerService] Error en negocio ${sub.businessId}: ${err?.message || 'desconocido'}`,
              );
            }
          }

          if (subs.length < COBROS_CRON_BATCH_SIZE) break;
          cursorId = subs[subs.length - 1].id;
        }

        this.logger.log(
          `[CobrosChargesSchedulerService] Cron diario 00:15 (${dateManagua}, período ${period}): negocios=${summary.businessesProcessed}, creados=${summary.created}, existentes=${summary.skippedCharges}, errores=${summary.errors}`,
        );
        return summary;
      },
    );

    if (!lockRun.acquired) {
      summary.skipped = 'LOCK_HELD_BY_ANOTHER_INSTANCE';
      return summary;
    }

    return lockRun.result;
  }

  /**
   * 362a (Definición 7): Ejecución manual del cron solo para SUPERADMIN y para UN solo `businessId`.
   * Nunca corre para todos los negocios por HTTP. Queda auditado en `pos_audit_logs`.
   */
  async runDailyGenerationForSingleBusiness(
    businessId: string,
    dateStr: string | undefined,
    actor: JwtPayload,
  ) {
    if (!businessId || !businessId.trim()) {
      throw new BadRequestException(
        'Debés indicar el businessId del negocio para ejecutar la generación diaria.',
      );
    }

    let dateManagua: string;
    if (dateStr) {
      const clean = dateStr.trim();
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(clean);
      if (!match) {
        throw new BadRequestException('La fecha debe tener formato YYYY-MM-DD.');
      }
      const y = Number(match[1]);
      const m = Number(match[2]);
      const d = Number(match[3]);
      if (y < 2000 || y > 2100 || m < 1 || m > 12 || d < 1 || d > getDaysInMonth(y, m)) {
        throw new BadRequestException('La fecha indicada no corresponde a un día real del calendario.');
      }
      dateManagua = clean;
    } else {
      dateManagua = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    }

    const period = dateManagua.slice(0, 7);

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true, name: true, isActive: true },
    });
    if (!business) {
      throw new NotFoundException('El negocio indicado no existe.');
    }
    if (!business.isActive) {
      throw new BadRequestException('El negocio indicado está inactivo.');
    }

    const isCobrosActive = await this.businessProductsService.isActive(
      businessId,
      BusinessProductType.COBROS,
    );
    if (!isCobrosActive) {
      throw new BadRequestException(
        'El negocio indicado no tiene NEXOL Cobros activo.',
      );
    }

    const lockRun = await withDedicatedTryAdvisoryLock(
      {
        lockId: COBROS_DAILY_CHARGES_CRON_LOCK_ID,
        jobName: 'CobrosChargesSchedulerService.runDailyGenerationForSingleBusiness',
        logger: this.logger,
      },
      async () => {
        const res = await this.chargesService.generateMonthlyCharges(
          businessId,
          period,
          actor.sub ?? null,
        );

        if (actor?.sub) {
          await this.auditService.record({
            businessId,
            userId: actor.sub,
            userRole: actor.role || UserRole.SUPERADMIN,
            action: 'COBROS_CHARGES_DAILY_CRON_MANUAL',
            entityType: 'CobrosCharge',
            after: {
              businessId,
              dateManagua,
              period,
              created: res.created,
              skipped: res.skipped,
            },
            reason: `Ejecución manual de cron diario de cargos (${period})`,
          });
        }

        return {
          businessId,
          dateManagua,
          period,
          created: res.created,
          skippedCharges: res.skipped,
        };
      },
    );

    if (!lockRun.acquired) {
      return {
        businessId,
        dateManagua,
        period,
        skipped: 'LOCK_HELD_BY_ANOTHER_INSTANCE',
        created: 0,
        skippedCharges: 0,
      };
    }

    return lockRun.result;
  }
}
