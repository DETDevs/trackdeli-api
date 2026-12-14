import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import { AuditService } from '../pos/audit/audit.service';
import { fromCents, toCents } from './cobros-late-fee.util';
import {
  CloseCobrosCashRegisterDto,
  CreateCobrosCashMovementDto,
  ListCobrosCashRegistersQueryDto,
  OpenCobrosCashRegisterDto,
} from './dto/cobros-cash.dto';

function toDec(val: number): Prisma.Decimal {
  return new Prisma.Decimal(fromCents(toCents(val)).toFixed(2));
}

function formatMovement(m: any) {
  return {
    id: m.id,
    registerId: m.registerId,
    type: m.type,
    currency: m.currency,
    amount: fromCents(toCents(m.amount)),
    reason: m.reason,
    createdById: m.createdById,
    createdByName: m.createdByName ?? null,
    paymentId: m.paymentId ?? null,
    expenseId: m.expenseId ?? null,
    createdAt: m.createdAt,
  };
}

export function computeRegisterLiveSummary(
  register: any,
  payments: Array<{
    status: string;
    changeNio: any;
    totalAppliedNio: any;
    tenders: Array<{ method: string; amount: any; amountNio: any }>;
  }>,
  movements: Array<{ type: string; currency: string; amount: any }>,
) {
  const openingCashNioCents = toCents(register.openingCashNio);
  const openingCashUsdCents = toCents(register.openingCashUsd);

  // Gaveta física: suma todo el efectivo recibido en este turno (incluidos pagos que luego se anularon,
  // ya que la anulación registra su salida correspondiente en cobros_cash_movements) menos todos los vueltos.
  let drawerCashNioReceivedCents = 0;
  let drawerCashUsdReceivedCents = 0;
  let drawerChangeNioCents = 0;

  // Resumen comercial neto de pagos COMPLETED por método
  let completedCashNioNetCents = 0;
  let completedCashUsdCents = 0;
  let completedTransferNioCents = 0;
  let completedTotalAppliedNioCents = 0;
  let completedPaymentsCount = 0;
  let voidedPaymentsCount = 0;

  for (const p of payments) {
    let payCashNio = 0;
    let payCashUsd = 0;
    let payTransferNio = 0;
    for (const t of p.tenders || []) {
      if (t.method === 'CASH_NIO') payCashNio += toCents(t.amount);
      else if (t.method === 'CASH_USD') payCashUsd += toCents(t.amount);
      else if (t.method === 'TRANSFER') payTransferNio += toCents(t.amountNio);
    }
    const payChange = toCents(p.changeNio);

    drawerCashNioReceivedCents += payCashNio;
    drawerCashUsdReceivedCents += payCashUsd;
    drawerChangeNioCents += payChange;

    if (p.status === 'COMPLETED') {
      completedPaymentsCount++;
      completedCashNioNetCents += payCashNio - payChange;
      completedCashUsdCents += payCashUsd;
      completedTransferNioCents += payTransferNio;
      completedTotalAppliedNioCents += toCents(p.totalAppliedNio);
    } else if (p.status === 'VOIDED') {
      voidedPaymentsCount++;
    }
  }

  let movementsInNioCents = 0;
  let movementsOutNioCents = 0;
  let movementsInUsdCents = 0;
  let movementsOutUsdCents = 0;

  for (const m of movements) {
    const amt = toCents(m.amount);
    if (m.currency === 'NIO') {
      if (m.type === 'IN') movementsInNioCents += amt;
      else if (m.type === 'OUT') movementsOutNioCents += amt;
    } else if (m.currency === 'USD') {
      if (m.type === 'IN') movementsInUsdCents += amt;
      else if (m.type === 'OUT') movementsOutUsdCents += amt;
    }
  }

  const expectedCashNioCents =
    openingCashNioCents +
    drawerCashNioReceivedCents -
    drawerChangeNioCents +
    movementsInNioCents -
    movementsOutNioCents;

  const expectedCashUsdCents =
    openingCashUsdCents +
    drawerCashUsdReceivedCents +
    movementsInUsdCents -
    movementsOutUsdCents;

  return {
    openingCashNio: fromCents(openingCashNioCents),
    openingCashUsd: fromCents(openingCashUsdCents),
    collectedCashNioGross: fromCents(drawerCashNioReceivedCents),
    totalChangeNio: fromCents(drawerChangeNioCents),
    collectedCashNio: fromCents(completedCashNioNetCents),
    collectedCashUsd: fromCents(completedCashUsdCents),
    collectedTransferNio: fromCents(completedTransferNioCents),
    totalAppliedNio: fromCents(completedTotalAppliedNioCents),
    movementsInNio: fromCents(movementsInNioCents),
    movementsOutNio: fromCents(movementsOutNioCents),
    movementsInUsd: fromCents(movementsInUsdCents),
    movementsOutUsd: fromCents(movementsOutUsdCents),
    expectedCashNio: fromCents(expectedCashNioCents),
    expectedCashUsd: fromCents(expectedCashUsdCents),
    completedPaymentsCount,
    voidedPaymentsCount,
  };
}

@Injectable()
export class CobrosCashService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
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

  private formatRegisterBase(r: any, summary?: ReturnType<typeof computeRegisterLiveSummary>) {
    return {
      id: r.id,
      businessId: r.businessId,
      status: r.status,
      openedById: r.openedById,
      openedByName: r.openedByName ?? null,
      openedAt: r.openedAt,
      openingCashNio: fromCents(toCents(r.openingCashNio)),
      openingCashUsd: fromCents(toCents(r.openingCashUsd)),
      closedById: r.closedById ?? null,
      closedByName: r.closedByName ?? null,
      closedAt: r.closedAt ?? null,
      closingCashNio:
        r.closingCashNio !== null && r.closingCashNio !== undefined
          ? fromCents(toCents(r.closingCashNio))
          : null,
      closingCashUsd:
        r.closingCashUsd !== null && r.closingCashUsd !== undefined
          ? fromCents(toCents(r.closingCashUsd))
          : null,
      expectedCashNio:
        r.expectedCashNio !== null && r.expectedCashNio !== undefined
          ? fromCents(toCents(r.expectedCashNio))
          : summary?.expectedCashNio ?? null,
      expectedCashUsd:
        r.expectedCashUsd !== null && r.expectedCashUsd !== undefined
          ? fromCents(toCents(r.expectedCashUsd))
          : summary?.expectedCashUsd ?? null,
      differenceNio:
        r.differenceNio !== null && r.differenceNio !== undefined
          ? fromCents(toCents(r.differenceNio))
          : null,
      differenceUsd:
        r.differenceUsd !== null && r.differenceUsd !== undefined
          ? fromCents(toCents(r.differenceUsd))
          : null,
      closingNotes: r.closingNotes ?? null,
      deviceName: r.deviceName ?? null,
      ...(summary ? { summary } : {}),
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  /**
   * Devuelve la caja abierta actual con su resumen en vivo, o `null` si no hay caja abierta.
   */
  async getCurrent(businessId: string) {
    const reg = await this.prisma.cobrosCashRegister.findFirst({
      where: { businessId, status: 'OPEN' },
      include: {
        movements: { orderBy: { createdAt: 'asc' } },
        payments: {
          include: { tenders: true },
          orderBy: { collectedAt: 'asc' },
        },
      },
    });
    if (!reg) return null;

    const summary = computeRegisterLiveSummary(reg, reg.payments, reg.movements);
    return {
      ...this.formatRegisterBase(reg, summary),
      movements: reg.movements.map(formatMovement),
    };
  }

  /**
   * Abre la caja de NEXOL Cobros. Si ya existe una OPEN, responde 409.
   */
  async open(
    businessId: string,
    dto: OpenCobrosCashRegisterDto,
    actor: JwtPayload,
  ) {
    const existing = await this.prisma.cobrosCashRegister.findFirst({
      where: { businessId, status: 'OPEN' },
      select: { id: true, openedAt: true, openedByName: true },
    });
    if (existing) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'COBROS_CASH_ALREADY_OPEN',
        message: 'Ya hay una caja abierta en este negocio. Cerrala antes de abrir una nueva.',
      });
    }

    const actorName = await this.resolveActorName(actor);

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const reg = await tx.cobrosCashRegister.create({
          data: {
            businessId,
            status: 'OPEN',
            openedById: actor.sub,
            openedByName: actorName,
            openingCashNio: toDec(dto.openingCashNio),
            openingCashUsd: toDec(dto.openingCashUsd),
            deviceName: dto.deviceName?.trim() || null,
          },
        });

        await this.auditService.record(
          {
            businessId,
            userId: actor.sub,
            userRole: actor.role || UserRole.CAJERO,
            action: 'COBROS_CASH_OPENED',
            entityType: 'CobrosCashRegister',
            entityId: reg.id,
            after: {
              openingCashNio: fromCents(toCents(reg.openingCashNio)),
              openingCashUsd: fromCents(toCents(reg.openingCashUsd)),
              deviceName: reg.deviceName,
            },
            reason: 'Apertura de caja NEXOL Cobros',
          },
          tx,
        );

        return reg;
      });

      const summary = computeRegisterLiveSummary(created, [], []);
      return {
        ...this.formatRegisterBase(created, summary),
        movements: [],
      };
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'COBROS_CASH_ALREADY_OPEN',
          message: 'Ya hay una caja abierta en este negocio. Cerrala antes de abrir una nueva.',
        });
      }
      throw err;
    }
  }

  /**
   * Registra una entrada (`IN`) o salida (`OUT`) de efectivo en la caja abierta actual.
   */
  async addMovement(
    businessId: string,
    dto: CreateCobrosCashMovementDto,
    actor: JwtPayload,
  ) {
    const reason = dto.reason.trim();
    if (!reason) {
      throw new BadRequestException('El motivo del movimiento es obligatorio.');
    }

    const openReg = await this.prisma.cobrosCashRegister.findFirst({
      where: { businessId, status: 'OPEN' },
      select: { id: true },
    });
    if (!openReg) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'COBROS_CASH_NOT_OPEN',
        message: 'Abrí la caja antes de registrar movimientos de efectivo.',
      });
    }

    const actorName = await this.resolveActorName(actor);

    const created = await this.prisma.$transaction(async (tx) => {
      const mov = await tx.cobrosCashMovement.create({
        data: {
          businessId,
          registerId: openReg.id,
          type: dto.type,
          currency: dto.currency,
          amount: toDec(dto.amount),
          reason,
          createdById: actor.sub,
          createdByName: actorName,
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.CAJERO,
          action: 'COBROS_CASH_MOVEMENT_CREATED',
          entityType: 'CobrosCashMovement',
          entityId: mov.id,
          after: {
            registerId: openReg.id,
            type: mov.type,
            currency: mov.currency,
            amount: fromCents(toCents(mov.amount)),
          },
          reason,
        },
        tx,
      );

      return mov;
    });

    return formatMovement(created);
  }

  /**
   * Cierra la caja abierta actual, calculando esperado y diferencia en C$ y US$ por separado.
   */
  async close(
    businessId: string,
    dto: CloseCobrosCashRegisterDto,
    actor: JwtPayload,
  ) {
    const actorName = await this.resolveActorName(actor);

    return this.prisma.$transaction(async (tx) => {
      // Bloquear la fila de la caja abierta
      const openRows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT id FROM "cobros_cash_registers"
        WHERE "businessId" = ${businessId} AND "status" = 'OPEN'
        FOR UPDATE
      `);
      if (openRows.length === 0) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'COBROS_CASH_NOT_OPEN',
          message: 'No hay ninguna caja abierta para cerrar.',
        });
      }

      const reg = await tx.cobrosCashRegister.findUniqueOrThrow({
        where: { id: openRows[0].id },
        include: {
          movements: { orderBy: { createdAt: 'asc' } },
          payments: {
            include: { tenders: true },
            orderBy: { collectedAt: 'asc' },
          },
        },
      });

      const summary = computeRegisterLiveSummary(reg, reg.payments, reg.movements);
      const closingNioCents = toCents(dto.closingCashNio);
      const closingUsdCents = toCents(dto.closingCashUsd);
      const expectedNioCents = toCents(summary.expectedCashNio);
      const expectedUsdCents = toCents(summary.expectedCashUsd);
      const diffNioCents = closingNioCents - expectedNioCents;
      const diffUsdCents = closingUsdCents - expectedUsdCents;

      const updated = await tx.cobrosCashRegister.update({
        where: { id: reg.id },
        data: {
          status: 'CLOSED',
          closedById: actor.sub,
          closedByName: actorName,
          closedAt: new Date(),
          closingCashNio: toDec(fromCents(closingNioCents)),
          closingCashUsd: toDec(fromCents(closingUsdCents)),
          expectedCashNio: toDec(fromCents(expectedNioCents)),
          expectedCashUsd: toDec(fromCents(expectedUsdCents)),
          differenceNio: toDec(fromCents(diffNioCents)),
          differenceUsd: toDec(fromCents(diffUsdCents)),
          closingNotes: dto.closingNotes?.trim() || null,
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.CAJERO,
          action: 'COBROS_CASH_CLOSED',
          entityType: 'CobrosCashRegister',
          entityId: updated.id,
          after: {
            expectedCashNio: fromCents(expectedNioCents),
            closingCashNio: fromCents(closingNioCents),
            differenceNio: fromCents(diffNioCents),
            expectedCashUsd: fromCents(expectedUsdCents),
            closingCashUsd: fromCents(closingUsdCents),
            differenceUsd: fromCents(diffUsdCents),
          },
          reason: dto.closingNotes?.trim() || 'Cierre de caja NEXOL Cobros',
        },
        tx,
      );

      return {
        ...this.formatRegisterBase(updated, summary),
        movements: reg.movements.map(formatMovement),
      };
    });
  }

  /**
   * Historial paginado de cajas cerradas y abiertas.
   */
  async listRegisters(
    businessId: string,
    query: ListCobrosCashRegistersQueryDto,
  ) {
    const page = Math.max(1, Number(query.page ?? 1));
    const limit = Math.min(100, Math.max(1, Number(query.limit ?? 25)));
    const skip = (page - 1) * limit;

    const where: Prisma.CobrosCashRegisterWhereInput = { businessId };
    if (query.status) where.status = query.status;

    const [total, rows] = await Promise.all([
      this.prisma.cobrosCashRegister.count({ where }),
      this.prisma.cobrosCashRegister.findMany({
        where,
        include: {
          _count: {
            select: { payments: true, movements: true },
          },
        },
        orderBy: [{ openedAt: 'desc' }],
        skip,
        take: limit,
      }),
    ]);

    return {
      data: rows.map((r) => ({
        ...this.formatRegisterBase(r),
        paymentsCount: r._count?.payments ?? 0,
        movementsCount: r._count?.movements ?? 0,
      })),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Detalle completo de una caja (con resumen, movimientos y pagos).
   */
  async getRegisterDetail(businessId: string, registerId: string) {
    const reg = await this.prisma.cobrosCashRegister.findFirst({
      where: { id: registerId, businessId },
      include: {
        movements: { orderBy: { createdAt: 'asc' } },
        payments: {
          include: {
            student: { select: { id: true, code: true, fullName: true } },
            tenders: true,
            allocations: {
              include: {
                charge: { select: { id: true, concept: true, periodKey: true, category: true } },
              },
            },
          },
          orderBy: { collectedAt: 'asc' },
        },
      },
    });
    if (!reg) {
      throw new NotFoundException('La caja indicada no existe en este negocio.');
    }

    const summary = computeRegisterLiveSummary(reg, reg.payments, reg.movements);

    return {
      ...this.formatRegisterBase(reg, summary),
      movements: reg.movements.map(formatMovement),
      payments: reg.payments.map((p) => ({
        id: p.id,
        receiptNumber: p.receiptNumber,
        collectedAt: p.collectedAt,
        status: p.status,
        student: p.student,
        receivedById: p.receivedById,
        receivedByName: p.receivedByName ?? null,
        exchangeRate: Number(p.exchangeRate),
        totalAppliedNio: fromCents(toCents(p.totalAppliedNio)),
        creditBalanceUsedNio: fromCents(toCents(p.creditBalanceUsedNio)),
        changeNio: fromCents(toCents(p.changeNio)),
        toCreditBalanceNio: fromCents(toCents(p.toCreditBalanceNio)),
        voidReason: p.voidReason ?? null,
        tenders: p.tenders.map((t) => ({
          id: t.id,
          method: t.method,
          amount: fromCents(toCents(t.amount)),
          amountNio: fromCents(toCents(t.amountNio)),
          reference: t.reference ?? null,
        })),
        allocations: p.allocations.map((a) => ({
          id: a.id,
          chargeId: a.chargeId,
          concept: a.charge?.concept ?? null,
          periodKey: a.charge?.periodKey ?? null,
          principalApplied: fromCents(toCents(a.principalApplied)),
          lateFeeApplied: fromCents(toCents(a.lateFeeApplied)),
          lateFeeQuoted: fromCents(toCents(a.lateFeeQuoted)),
        })),
      })),
    };
  }
}
