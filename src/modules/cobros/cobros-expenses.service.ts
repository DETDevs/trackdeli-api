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
import { ExchangeRateService } from '../pos/exchange-rate/exchange-rate.service';
import { CobrosUnitsService } from './cobros-units.service';
import {
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
  parseLocalDateToUtc,
} from '../../common/utils/date.util';
import { COBROS_DEFAULT_EXPENSE_CATEGORIES } from '../../common/utils/cobros.util';
import { fromCents, toCents } from './cobros-late-fee.util';
import {
  resolveCobrosReportDateRange,
  validateCobrosYmd,
} from './cobros-csv.util';
import {
  CreateCobrosExpenseCategoryDto,
  CreateCobrosExpenseDto,
  ListCobrosExpenseCategoriesQueryDto,
  ListCobrosExpensesQueryDto,
  UpdateCobrosExpenseCategoryDto,
  VoidCobrosExpenseDto,
} from './dto/cobros-expenses.dto';

function toDec(val: number): Prisma.Decimal {
  return new Prisma.Decimal(fromCents(toCents(val)).toFixed(2));
}

function formatCategory(cat: any) {
  return {
    id: cat.id,
    businessId: cat.businessId,
    name: cat.name,
    isActive: Boolean(cat.isActive),
    expensesCount: cat._count?.expenses ?? undefined,
    createdAt: cat.createdAt,
    updatedAt: cat.updatedAt,
  };
}

function formatExpense(e: any) {
  return {
    id: e.id,
    businessId: e.businessId,
    ...(e.unitId ? { unitId: e.unitId } : {}),
    date: formatDateInTimezone(e.date, DEFAULT_BUSINESS_TIMEZONE),
    dateIso: e.date,
    categoryId: e.categoryId,
    category: e.category
      ? { id: e.category.id, name: e.category.name, isActive: Boolean(e.category.isActive) }
      : undefined,
    description: e.description,
    amount: fromCents(toCents(e.amount)),
    currency: e.currency,
    exchangeRate: Number(new Prisma.Decimal(e.exchangeRate.toString()).toDecimalPlaces(4)),
    amountNio: fromCents(toCents(e.amountNio)),
    method: e.method,
    reference: e.reference ?? null,
    fromCashRegister: Boolean(e.fromCashRegister),
    registerId: e.registerId ?? null,
    createdById: e.createdById,
    createdByName: e.createdByName ?? null,
    status: e.status,
    voidReason: e.voidReason ?? null,
    voidedById: e.voidedById ?? null,
    voidedAt: e.voidedAt ?? null,
    createdAt: e.createdAt,
    updatedAt: e.updatedAt,
  };
}

@Injectable()
export class CobrosExpensesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly exchangeRateService: ExchangeRateService,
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
   * 364a (Definición 3): Siembra idempotente y segura ante concurrencia de las
   * 5 categorías por defecto usando `INSERT ... ON CONFLICT ("businessId", "name") DO NOTHING`.
   */
  async ensureDefaultCategories(businessId: string): Promise<void> {
    const count = await this.prisma.cobrosExpenseCategory.count({
      where: { businessId },
    });
    if (count > 0) return;

    for (const name of COBROS_DEFAULT_EXPENSE_CATEGORIES) {
      await this.prisma.$executeRaw(Prisma.sql`
        INSERT INTO "cobros_expense_categories" ("id", "businessId", "name", "isActive", "createdAt", "updatedAt")
        VALUES (${randomUUID()}, ${businessId}, ${name}, true, NOW(), NOW())
        ON CONFLICT ("businessId", "name") DO NOTHING
      `);
    }
  }

  async listCategories(
    businessId: string,
    query: ListCobrosExpenseCategoriesQueryDto,
  ) {
    await this.ensureDefaultCategories(businessId);

    const where: Prisma.CobrosExpenseCategoryWhereInput = { businessId };
    if (query.isActive === 'true') where.isActive = true;
    else if (query.isActive === 'false') where.isActive = false;

    const rows = await this.prisma.cobrosExpenseCategory.findMany({
      where,
      include: {
        _count: { select: { expenses: { where: { status: 'ACTIVE' } } } },
      },
      orderBy: [{ name: 'asc' }],
    });

    return {
      data: rows.map(formatCategory),
      total: rows.length,
    };
  }

  async createCategory(
    businessId: string,
    dto: CreateCobrosExpenseCategoryDto,
  ) {
    await this.ensureDefaultCategories(businessId);
    const name = dto.name.trim();
    if (!name) {
      throw new BadRequestException('El nombre de la categoría es obligatorio.');
    }

    const dup = await this.prisma.cobrosExpenseCategory.findFirst({
      where: { businessId, name: { equals: name, mode: 'insensitive' } },
      select: { id: true },
    });
    if (dup) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'COBROS_EXPENSE_CATEGORY_DUPLICATE',
        message: `Ya existe una categoría de gastos llamada "${name}" en este negocio.`,
      });
    }

    const created = await this.prisma.cobrosExpenseCategory.create({
      data: { businessId, name, isActive: true },
      include: { _count: { select: { expenses: { where: { status: 'ACTIVE' } } } } },
    });
    return formatCategory(created);
  }

  async updateCategory(
    businessId: string,
    id: string,
    dto: UpdateCobrosExpenseCategoryDto,
  ) {
    const existing = await this.prisma.cobrosExpenseCategory.findFirst({
      where: { id, businessId },
    });
    if (!existing) {
      throw new NotFoundException(
        'La categoría de gastos indicada no existe en este negocio.',
      );
    }

    const data: Prisma.CobrosExpenseCategoryUncheckedUpdateInput = {};
    if (dto.name !== undefined) {
      const name = dto.name.trim();
      if (!name) {
        throw new BadRequestException('El nombre de la categoría no puede estar vacío.');
      }
      if (name.toLowerCase() !== existing.name.toLowerCase()) {
        const dup = await this.prisma.cobrosExpenseCategory.findFirst({
          where: {
            businessId,
            id: { not: existing.id },
            name: { equals: name, mode: 'insensitive' },
          },
          select: { id: true },
        });
        if (dup) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'COBROS_EXPENSE_CATEGORY_DUPLICATE',
            message: `Ya existe una categoría de gastos llamada "${name}" en este negocio.`,
          });
        }
      }
      data.name = name;
    }

    // Desactivación lógica: nunca borra gastos previos que usan esta categoría
    if (dto.isActive !== undefined) {
      data.isActive = dto.isActive;
    }

    const updated = await this.prisma.cobrosExpenseCategory.update({
      where: { id: existing.id },
      data,
      include: { _count: { select: { expenses: { where: { status: 'ACTIVE' } } } } },
    });

    return formatCategory(updated);
  }

  async listExpenses(businessId: string, query: ListCobrosExpensesQueryDto) {
    const page = Math.max(1, Number(query.page ?? 1));
    const limit = Math.min(100, Math.max(1, Number(query.limit ?? 25)));
    const skip = (page - 1) * limit;

    if (query.unitId) {
      await this.unitsService.validateUnitBelongsToBusiness(businessId, query.unitId);
    }

    if (query.categoryId) {
      const cat = await this.prisma.cobrosExpenseCategory.findFirst({
        where: { id: query.categoryId, businessId },
        select: { id: true },
      });
      if (!cat) {
        throw new NotFoundException(
          'La categoría de gastos indicada no existe en este negocio.',
        );
      }
    }

    const where: Prisma.CobrosExpenseWhereInput = { businessId };
    if (query.unitId) where.unitId = query.unitId;
    if (query.categoryId) where.categoryId = query.categoryId;
    if (query.method) where.method = query.method;
    if (query.currency) where.currency = query.currency;
    if (query.status) where.status = query.status;

    if (query.from || query.to) {
      const range = resolveCobrosReportDateRange(query.from, query.to);
      where.date = { gte: range.startUtc, lte: range.endUtc };
    }

    const [total, rows] = await Promise.all([
      this.prisma.cobrosExpense.count({ where }),
      this.prisma.cobrosExpense.findMany({
        where,
        include: {
          category: { select: { id: true, name: true, isActive: true } },
        },
        orderBy: [{ date: 'desc' }, { createdAt: 'desc' }],
        skip,
        take: limit,
      }),
    ]);

    return {
      data: rows.map(formatExpense),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async createExpense(
    businessId: string,
    dto: CreateCobrosExpenseDto,
    actor: JwtPayload,
  ) {
    const description = dto.description.trim();
    if (!description) {
      throw new BadRequestException('La descripción del gasto es obligatoria.');
    }

    const currency = dto.currency ?? 'NIO';
    const fromCashRegister = Boolean(dto.fromCashRegister);

    if (fromCashRegister && dto.method !== 'CASH') {
      throw new BadRequestException(
        'Solo los gastos en efectivo (method: CASH) pueden registrarse como salida de caja.',
      );
    }

    const multiUnitState = await this.unitsService.getBusinessMultiUnitState(businessId);
    let resolvedUnitId: string | null = null;
    if (multiUnitState.enabled) {
      if (dto.unitId && dto.general) {
        throw new BadRequestException(
          'Indicá una unidad específica o marcá el gasto como General, no ambos a la vez.',
        );
      }
      if (!dto.unitId && !dto.general) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'COBROS_UNIT_REQUIRED',
          message:
            'En un negocio con varias unidades debés indicar a qué unidad pertenece el gasto o marcarlo como General.',
        });
      }
      if (dto.unitId) {
        const u = await this.unitsService.validateUnitBelongsToBusiness(
          businessId,
          dto.unitId,
          this.prisma,
          { requireActive: true },
        );
        resolvedUnitId = u.id;
      }
    } else if (dto.unitId) {
      const u = await this.unitsService.validateUnitBelongsToBusiness(businessId, dto.unitId);
      resolvedUnitId = u.id;
    }

    const category = await this.prisma.cobrosExpenseCategory.findFirst({
      where: { id: dto.categoryId, businessId },
    });
    if (!category) {
      throw new NotFoundException(
        'La categoría de gastos indicada no existe en este negocio.',
      );
    }
    if (!category.isActive) {
      throw new BadRequestException(
        `La categoría "${category.name}" está inactiva. Elegí otra categoría.`,
      );
    }

    const dateYmd = dto.date
      ? validateCobrosYmd(dto.date, 'La fecha del gasto')
      : formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    const dateUtc = parseLocalDateToUtc(dateYmd, '12:00:00.000');

    const [rateInfo, actorName] = await Promise.all([
      this.exchangeRateService.getCurrentRate(businessId),
      this.resolveActorName(actor),
    ]);

    const rateNum = currency === 'USD' ? Number(rateInfo.rate) : 1;
    const amountCents = toCents(dto.amount);
    const amountNioCents =
      currency === 'USD' ? Math.round(amountCents * rateNum) : amountCents;

    const created = await this.prisma.$transaction(async (tx) => {
      let registerId: string | null = null;
      if (fromCashRegister) {
        const openRegRows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          SELECT id FROM "cobros_cash_registers"
          WHERE "businessId" = ${businessId} AND "status" = 'OPEN'
          FOR UPDATE
        `);
        if (openRegRows.length === 0) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'COBROS_CASH_NOT_OPEN',
            message: 'Abrí la caja antes de registrar un gasto en efectivo desde caja.',
          });
        }
        registerId = openRegRows[0].id;
      }

      const expense = await tx.cobrosExpense.create({
        data: {
          businessId,
          unitId: resolvedUnitId,
          date: dateUtc,
          categoryId: category.id,
          description,
          amount: toDec(fromCents(amountCents)),
          currency,
          exchangeRate: new Prisma.Decimal(rateNum.toFixed(4)),
          amountNio: toDec(fromCents(amountNioCents)),
          method: dto.method,
          reference: dto.reference ? dto.reference.trim() || null : null,
          fromCashRegister,
          registerId,
          createdById: actor.sub,
          createdByName: actorName,
          status: 'ACTIVE',
        },
        include: {
          category: { select: { id: true, name: true, isActive: true } },
        },
      });

      if (fromCashRegister && registerId) {
        await tx.cobrosCashMovement.create({
          data: {
            businessId,
            unitId: resolvedUnitId,
            registerId,
            type: 'OUT',
            currency,
            amount: toDec(fromCents(amountCents)),
            reason: `Gasto (${category.name}): ${description}`,
            createdById: actor.sub,
            createdByName: actorName,
            expenseId: expense.id,
          },
        });
      }

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'COBROS_EXPENSE_CREATED',
          entityType: 'CobrosExpense',
          entityId: expense.id,
          after: {
            date: dateYmd,
            categoryName: category.name,
            description,
            amount: fromCents(amountCents),
            currency,
            exchangeRate: rateNum,
            amountNio: fromCents(amountNioCents),
            method: dto.method,
            fromCashRegister,
            registerId,
          },
          reason: `Registro de gasto: ${description}`,
        },
        tx,
      );

      return expense;
    });

    return formatExpense(created);
  }

  async voidExpense(
    businessId: string,
    id: string,
    dto: VoidCobrosExpenseDto,
    actor: JwtPayload,
  ) {
    const reason = dto.reason.trim();
    if (!reason) {
      throw new BadRequestException('El motivo de anulación es obligatorio.');
    }

    const actorName = await this.resolveActorName(actor);

    const { updated, cashReversalCreated } = await this.prisma.$transaction(
      async (tx) => {
        const locked = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          SELECT id FROM "cobros_expenses"
          WHERE id = ${id} AND "businessId" = ${businessId}
          FOR UPDATE
        `);
        if (locked.length === 0) {
          throw new NotFoundException('El gasto indicado no existe en este negocio.');
        }

        const existing = await tx.cobrosExpense.findUniqueOrThrow({
          where: { id },
          include: {
            category: { select: { id: true, name: true, isActive: true } },
            register: { select: { id: true, status: true } },
          },
        });

        if (existing.status === 'VOIDED') {
          throw new BadRequestException('Este gasto ya se encuentra anulado.');
        }

        // 474a: Un gasto nacido de un egreso no se anula desde Gastos
        if ((existing as any).disbursementId) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'COBROS_EXPENSE_FROM_DISBURSEMENT',
            message:
              'Este gasto nació de un egreso. Anulalo desde el módulo de Egresos y retenciones.',
          });
        }

        const voided = await tx.cobrosExpense.update({
          where: { id: existing.id },
          data: {
            status: 'VOIDED',
            voidReason: reason,
            voidedById: actor.sub,
            voidedAt: new Date(),
          },
          include: {
            category: { select: { id: true, name: true, isActive: true } },
          },
        });

        let reversalCreated = false;
        if (
          existing.fromCashRegister &&
          existing.registerId &&
          existing.register?.status === 'OPEN'
        ) {
          await tx.cobrosCashMovement.create({
            data: {
              businessId,
              unitId: existing.unitId ?? null,
              registerId: existing.registerId,
              type: 'IN',
              currency: existing.currency,
              amount: existing.amount,
              reason: `Anulación de gasto (${existing.description}): ${reason}`,
              createdById: actor.sub,
              createdByName: actorName,
              expenseId: existing.id,
            },
          });
          reversalCreated = true;
        }

        await this.auditService.record(
          {
            businessId,
            userId: actor.sub,
            userRole: actor.role || UserRole.ENCARGADO,
            action: 'COBROS_EXPENSE_VOIDED',
            entityType: 'CobrosExpense',
            entityId: voided.id,
            before: {
              status: 'ACTIVE',
              description: existing.description,
              amount: fromCents(toCents(existing.amount)),
              currency: existing.currency,
              amountNio: fromCents(toCents(existing.amountNio)),
            },
            after: {
              status: 'VOIDED',
              voidReason: reason,
              cashReversalCreated: reversalCreated,
            },
            reason,
          },
          tx,
        );

        return { updated: voided, cashReversalCreated: reversalCreated };
      },
    );

    return {
      ...formatExpense(updated),
      cashReversalCreated,
    };
  }
}
