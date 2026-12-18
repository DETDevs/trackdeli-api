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
import { ExchangeRateService } from '../pos/exchange-rate/exchange-rate.service';
import { CobrosUnitsService } from './cobros-units.service';
import {
  buildBusinessDateRange,
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
} from '../../common/utils/date.util';
import { formatCobrosReceiptNumber } from '../../common/utils/cobros.util';
import {
  computeChargeAmounts,
  fromCents,
  resolveStudentFreezeDate,
  toCents,
} from './cobros-late-fee.util';
import {
  CreateCobrosPaymentDto,
  ListCobrosPaymentsQueryDto,
  VoidCobrosPaymentDto,
} from './dto/cobros-payments.dto';

function toDec(val: number): Prisma.Decimal {
  return new Prisma.Decimal(fromCents(toCents(val)).toFixed(2));
}

@Injectable()
export class CobrosPaymentsService {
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

  private async allocateReceiptNumber(
    tx: Prisma.TransactionClient,
    businessId: string,
    prefix: string,
  ): Promise<string> {
    const rows = await tx.$queryRaw<Array<{ lastNumber: number }>>(Prisma.sql`
      INSERT INTO "cobros_payment_counters" ("businessId", "lastNumber")
      VALUES (${businessId}, 1)
      ON CONFLICT ("businessId")
      DO UPDATE SET "lastNumber" = "cobros_payment_counters"."lastNumber" + 1
      RETURNING "lastNumber"
    `);
    return formatCobrosReceiptNumber(prefix, Number(rows[0]?.lastNumber ?? 1));
  }

  /**
   * Construye la respuesta completa del pago incluyendo el objeto `receipt` listo para imprimir/reimprimir.
   */
  private async buildPaymentWithReceipt(
    paymentId: string,
    businessId: string,
    db: Prisma.TransactionClient | PrismaService = this.prisma,
  ) {
    const payment = await db.cobrosPayment.findFirst({
      where: { id: paymentId, businessId },
      include: {
        business: {
          select: {
            id: true,
            name: true,
            posAddress: true,
            posPhone: true,
            taxId: true,
            cobrosSettings: {
              select: { receiptFooter: true, receiptPrefix: true },
            },
          },
        },
        unit: {
          select: {
            id: true,
            code: true,
            name: true,
            verticalType: true,
            receiptTitle: true,
            receiptAddress: true,
            receiptPhone: true,
            receiptTaxId: true,
            receiptPrefix: true,
            receiptFooter: true,
          },
        },
        student: {
          include: {
            group: { select: { id: true, name: true, level: true } },
            family: {
              select: { id: true, tutorName: true, tutorPhone: true, tutorIdNumber: true },
            },
          },
        },
        tenders: true,
        allocations: {
          include: {
            charge: {
              select: {
                id: true,
                concept: true,
                periodKey: true,
                category: true,
                principalAmount: true,
                discountAmount: true,
                discountNote: true,
                dueDate: true,
              },
            },
          },
          orderBy: { id: 'asc' },
        },
      },
    });
    if (!payment) {
      throw new NotFoundException('El pago indicado no existe en este negocio.');
    }

    // Calcular saldo pendiente actual del alumno tras este pago
    const todayYmd = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    const openCharges = await db.cobrosCharge.findMany({
      where: {
        businessId,
        studentId: payment.studentId,
        status: { in: ['PENDING', 'PARTIAL'] },
      },
    });
    const freezeDate = resolveStudentFreezeDate(payment.student);
    let remainingStudentBalanceCents = 0;
    for (const ch of openCharges) {
      const calc = computeChargeAmounts(ch, todayYmd, freezeDate);
      remainingStudentBalanceCents += toCents(calc.balance);
    }

    let totalDiscountCents = 0;
    const lines = payment.allocations.map((a) => {
      const principalApplied = fromCents(toCents(a.principalApplied));
      const lateFeeApplied = fromCents(toCents(a.lateFeeApplied));
      const lineTotal = fromCents(toCents(a.principalApplied) + toCents(a.lateFeeApplied));
      const chargeDiscount = fromCents(toCents(a.charge?.discountAmount ?? 0));
      totalDiscountCents += toCents(a.charge?.discountAmount ?? 0);
      return {
        chargeId: a.chargeId,
        concept: a.charge?.concept ?? '',
        periodKey: a.charge?.periodKey ?? '',
        category: a.charge?.category ?? 'OTHER',
        discountAmount: chargeDiscount,
        discountNote: a.charge?.discountNote ?? null,
        principalApplied,
        lateFeeApplied,
        lateFeeQuoted: fromCents(toCents(a.lateFeeQuoted)),
        subtotal: lineTotal,
      };
    });

    const tenders = payment.tenders.map((t) => ({
      id: t.id,
      method: t.method,
      amount: fromCents(toCents(t.amount)),
      amountNio: fromCents(toCents(t.amountNio)),
      reference: t.reference ?? null,
    }));

    const totalAppliedNio = fromCents(toCents(payment.totalAppliedNio));
    const creditBalanceUsedNio = fromCents(toCents(payment.creditBalanceUsedNio));
    const changeNio = fromCents(toCents(payment.changeNio));
    const toCreditBalanceNio = fromCents(toCents(payment.toCreditBalanceNio));
    const exchangeRate = Number(
      new Prisma.Decimal(payment.exchangeRate.toString()).toDecimalPlaces(4),
    );
    const totalReceivedNio = fromCents(
      tenders.reduce((acc, t) => acc + toCents(t.amountNio), 0),
    );

    const unit = payment.unit ?? null;
    const receipt = {
      receiptNumber: payment.receiptNumber,
      status: payment.status,
      collectedAt: payment.collectedAt,
      collectedDate: formatDateInTimezone(payment.collectedAt, DEFAULT_BUSINESS_TIMEZONE),
      ...(unit
        ? {
            unit: {
              id: unit.id,
              code: unit.code,
              name: unit.name,
              verticalType: unit.verticalType,
              receiptPrefix: unit.receiptPrefix,
            },
          }
        : {}),
      school: {
        name: unit?.receiptTitle || unit?.name || payment.business?.name || '',
        address: unit?.receiptAddress ?? payment.business?.posAddress ?? null,
        phone: unit?.receiptPhone ?? payment.business?.posPhone ?? null,
        taxId: unit?.receiptTaxId ?? payment.business?.taxId ?? null,
      },
      cashier: {
        id: payment.receivedById,
        name: payment.receivedByName ?? null,
      },
      student: {
        id: payment.student.id,
        code: payment.student.code,
        fullName: payment.student.fullName,
        groupName: payment.student.group?.name ?? '',
        section: payment.student.section ?? null,
        tutorName: payment.student.family?.tutorName ?? '',
        tutorPhone: payment.student.family?.tutorPhone ?? '',
      },
      lines,
      totalDiscountNio: fromCents(totalDiscountCents),
      totalAppliedNio,
      creditBalanceUsedNio,
      tenders,
      totalReceivedNio,
      exchangeRate,
      changeNio,
      toCreditBalanceNio,
      remainingBalanceAfterPaymentNio: fromCents(remainingStudentBalanceCents),
      studentCreditBalanceAfterPaymentNio: fromCents(
        toCents(payment.student.creditBalance),
      ),
      notes: payment.notes ?? null,
      footer: unit?.receiptFooter ?? payment.business?.cobrosSettings?.receiptFooter ?? null,
    };

    return {
      id: payment.id,
      businessId: payment.businessId,
      ...(payment.unitId ? { unitId: payment.unitId } : {}),
      studentId: payment.studentId,
      registerId: payment.registerId,
      receiptNumber: payment.receiptNumber,
      clientRequestId: payment.clientRequestId,
      collectedAt: payment.collectedAt,
      receivedById: payment.receivedById,
      receivedByName: payment.receivedByName ?? null,
      exchangeRate,
      totalAppliedNio,
      creditBalanceUsedNio,
      changeNio,
      toCreditBalanceNio,
      notes: payment.notes ?? null,
      status: payment.status,
      voidReason: payment.voidReason ?? null,
      voidedById: payment.voidedById ?? null,
      voidedAt: payment.voidedAt ?? null,
      tenders,
      allocations: lines,
      receipt,
      createdAt: payment.createdAt,
      updatedAt: payment.updatedAt,
    };
  }

  /**
   * Registra un pago de uno o varios cargos de un alumno.
   * Idempotente por `(businessId, clientRequestId)`.
   * Bloquea filas de cargos con `FOR UPDATE` y recalcula mora en servidor como fuente de verdad.
   */
  async create(
    businessId: string,
    dto: CreateCobrosPaymentDto,
    actor: JwtPayload,
  ) {
    const cleanClientRequestId = dto.clientRequestId.trim();
    if (!cleanClientRequestId) {
      throw new BadRequestException('clientRequestId es obligatorio.');
    }

    // 1. Verificación previa de idempotencia (devuelve el mismo pago + recibo sin duplicar)
    const preExisting = await this.prisma.cobrosPayment.findUnique({
      where: {
        businessId_clientRequestId: {
          businessId,
          clientRequestId: cleanClientRequestId,
        },
      },
      select: { id: true },
    });
    if (preExisting) {
      return this.buildPaymentWithReceipt(preExisting.id, businessId);
    }

    // 2. Validar cargos sin duplicados en la solicitud
    const requestedChargeIds = dto.charges.map((c) => c.chargeId);
    if (new Set(requestedChargeIds).size !== requestedChargeIds.length) {
      throw new BadRequestException(
        'No podés incluir el mismo cargo dos veces en un mismo pago.',
      );
    }

    const tendersInput = dto.tenders || [];
    const useCreditBalance = Boolean(dto.useCreditBalance);
    const excessTo = dto.excessTo ?? 'CHANGE';

    if (!useCreditBalance && tendersInput.length === 0) {
      throw new BadRequestException(
        'Debés indicar al menos un método de pago (efectivo o transferencia).',
      );
    }

    // 3. Verificar unidad de los cargos solicitados (un recibo pertenece a una sola unidad)
    const [preStudent, preCharges, rateInfo, actorName] = await Promise.all([
      this.prisma.cobrosStudent.findFirst({
        where: { id: dto.studentId, businessId },
        select: { id: true, unitId: true },
      }),
      this.prisma.cobrosCharge.findMany({
        where: { businessId, id: { in: requestedChargeIds }, status: { not: 'VOIDED' } },
        select: { id: true, studentId: true, unitId: true },
      }),
      this.exchangeRateService.getCurrentRate(businessId),
      this.resolveActorName(actor),
    ]);

    if (!preStudent) {
      throw new NotFoundException('El alumno indicado no existe en este negocio.');
    }

    const distinctChargeUnits = new Set(
      preCharges.map((c) => c.unitId ?? null).filter((u) => u !== null),
    );
    if (distinctChargeUnits.size > 1) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'COBROS_MIXED_UNITS_PAYMENT',
        message:
          'No podés cobrar cargos de distintas unidades en un mismo recibo. Generá un recibo por cada unidad.',
      });
    }
    const studentUnitId = preStudent.unitId ?? null;
    if (
      studentUnitId !== null &&
      preCharges.some((c) => c.unitId !== null && c.unitId !== studentUnitId)
    ) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'COBROS_MIXED_UNITS_PAYMENT',
        message:
          'No podés cobrar cargos de distintas unidades en un mismo recibo. Generá un recibo por cada unidad.',
      });
    }

    const paymentUnitId =
      studentUnitId ?? (preCharges.find((c) => c.unitId)?.unitId ?? null);

    // Cargar Políticas efectivas de la unidad (métodos de pago a nivel negocio + overrides de la unidad)
    const settings = await this.unitsService.resolveEffectiveSettings(
      businessId,
      paymentUnitId,
    );

    const exchangeRate = Number(rateInfo.rate);

    // Validar métodos de pago contra Políticas
    let hasCashNio = false;
    let hasCashUsd = false;
    for (const t of tendersInput) {
      if (t.method === 'CASH_NIO') {
        if (!settings.acceptCashNio) {
          throw new BadRequestException(
            'El cobro en efectivo en córdobas está desactivado en las Políticas de NEXOL Cobros.',
          );
        }
        hasCashNio = true;
      } else if (t.method === 'CASH_USD') {
        if (!settings.acceptCashUsd) {
          throw new BadRequestException(
            'El cobro en efectivo en dólares está desactivado en las Políticas de NEXOL Cobros.',
          );
        }
        hasCashUsd = true;
      } else if (t.method === 'TRANSFER') {
        if (!settings.acceptTransfer) {
          throw new BadRequestException(
            'El cobro por transferencia está desactivado en las Políticas de NEXOL Cobros.',
          );
        }
        if (!t.reference || !t.reference.trim()) {
          throw new BadRequestException(
            'La referencia es obligatoria para pagos por transferencia.',
          );
        }
      }
    }

    if (hasCashNio && hasCashUsd && !settings.allowMixedCurrency) {
      throw new BadRequestException(
        'Los pagos combinando córdobas y dólares están desactivados en las Políticas de NEXOL Cobros.',
      );
    }

    try {
      const paymentId = await this.prisma.$transaction(async (tx) => {
        // Re-verificar idempotencia dentro de la transacción
        const txExisting = await tx.cobrosPayment.findUnique({
          where: {
            businessId_clientRequestId: {
              businessId,
              clientRequestId: cleanClientRequestId,
            },
          },
          select: { id: true },
        });
        if (txExisting) {
          return txExisting.id;
        }

        // Exigir caja abierta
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
            message: 'Abrí la caja antes de cobrar.',
          });
        }
        const registerId = openRegRows[0].id;

        // Bloquear fila del alumno
        const lockedStudentRows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
          SELECT id FROM "cobros_students"
          WHERE id = ${dto.studentId} AND "businessId" = ${businessId}
          FOR UPDATE
        `);
        if (lockedStudentRows.length === 0) {
          throw new NotFoundException('El alumno indicado no existe en este negocio.');
        }

        const student = await tx.cobrosStudent.findUniqueOrThrow({
          where: { id: dto.studentId },
          select: {
            id: true,
            code: true,
            fullName: true,
            status: true,
            creditBalance: true,
            withdrawnAt: true,
            updatedAt: true,
          },
        });

        // Bloquear TODOS los cargos no anulados del alumno con FOR UPDATE (ordenados por id para evitar deadlocks)
        await tx.$queryRaw(Prisma.sql`
          SELECT id FROM "cobros_charges"
          WHERE "businessId" = ${businessId}
            AND "studentId" = ${student.id}
            AND "status" <> 'VOIDED'
          ORDER BY "id" ASC
          FOR UPDATE
        `);

        const allNonVoidedCharges = await tx.cobrosCharge.findMany({
          where: {
            businessId,
            studentId: student.id,
            status: { not: 'VOIDED' },
          },
          orderBy: [{ dueDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        });

        const collectedAt = new Date();
        const collectedAtYmd = formatDateInTimezone(
          collectedAt,
          DEFAULT_BUSINESS_TIMEZONE,
        );
        const freezeDate = resolveStudentFreezeDate(student);

        const chargeMap = new Map<
          string,
          { row: (typeof allNonVoidedCharges)[number]; calc: ReturnType<typeof computeChargeAmounts> }
        >();
        for (const ch of allNonVoidedCharges) {
          chargeMap.set(ch.id, {
            row: ch,
            calc: computeChargeAmounts(ch, collectedAtYmd, freezeDate),
          });
        }

        // Verificar que todos los cargos solicitados pertenecen al alumno y calcular aplicaciones
        const appliedByChargeId = new Map<
          string,
          {
            row: (typeof allNonVoidedCharges)[number];
            calc: ReturnType<typeof computeChargeAmounts>;
            appliedCents: number;
            principalAppliedCents: number;
            lateFeeAppliedCents: number;
            lateFeeQuotedCents: number;
          }
        >();

        for (const item of dto.charges) {
          const entry = chargeMap.get(item.chargeId);
          if (!entry) {
            throw new NotFoundException(
              'Uno o más cargos indicados no pertenecen a este alumno o fueron anulados.',
            );
          }

          const { row, calc } = entry;
          const balanceCents = toCents(calc.balance);

          if (balanceCents <= 0) {
            throw new ConflictException({
              statusCode: 409,
              error: 'Conflict',
              code: 'COBROS_BALANCE_CHANGED',
              message: `El cargo "${row.concept}" ya fue pagado o su saldo cambió. Revisá el saldo actual e intentá de nuevo.`,
              chargeId: row.id,
              currentBalanceNio: 0,
            });
          }

          if (item.expectedAmount !== undefined && toCents(item.expectedAmount) !== balanceCents) {
            throw new ConflictException({
              statusCode: 409,
              error: 'Conflict',
              code: 'COBROS_BALANCE_CHANGED',
              message: `El saldo del cargo "${row.concept}" cambió (saldo actual: C$${calc.balance.toFixed(2)}). Revisá el saldo e intentá de nuevo.`,
              chargeId: row.id,
              currentBalanceNio: calc.balance,
            });
          }

          let appliedCents: number;
          if (item.amount !== undefined) {
            const reqCents = toCents(item.amount);
            if (reqCents > balanceCents) {
              throw new ConflictException({
                statusCode: 409,
                error: 'Conflict',
                code: 'COBROS_BALANCE_CHANGED',
                message: `El monto enviado para "${row.concept}" supera el saldo actual (C$${calc.balance.toFixed(2)}). Revisá el saldo e intentá de nuevo.`,
                chargeId: row.id,
                currentBalanceNio: calc.balance,
              });
            }
            if (reqCents < balanceCents && !settings.allowPartialPayments) {
              throw new BadRequestException({
                statusCode: 400,
                error: 'Bad Request',
                code: 'COBROS_PARTIAL_PAYMENTS_DISABLED',
                message: `Los abonos parciales están desactivados en las Políticas. Debés pagar completo "${row.concept}" (C$${calc.balance.toFixed(2)}).`,
              });
            }
            appliedCents = reqCents;
          } else {
            appliedCents = balanceCents;
          }

          const pendingLateFeeCents = toCents(calc.pendingLateFee);
          const remainingPrincipalCents = toCents(calc.remainingPrincipal);

          let lateFeeAppliedCents = 0;
          let principalAppliedCents = 0;

          if (settings.partialPaymentOrder === 'PRINCIPAL_FIRST') {
            principalAppliedCents = Math.min(appliedCents, remainingPrincipalCents);
            lateFeeAppliedCents = appliedCents - principalAppliedCents;
          } else {
            // LATE_FEE_FIRST (por defecto)
            lateFeeAppliedCents = Math.min(appliedCents, pendingLateFeeCents);
            principalAppliedCents = appliedCents - lateFeeAppliedCents;
          }

          appliedByChargeId.set(row.id, {
            row,
            calc,
            appliedCents,
            principalAppliedCents,
            lateFeeAppliedCents,
            lateFeeQuotedCents: pendingLateFeeCents,
          });
        }

        // Regla OLDEST_FIRST: no permitir pagar un cargo posterior si queda uno anterior con saldo pendiente
        if (settings.chargeSelection === 'OLDEST_FIRST') {
          const openSorted = allNonVoidedCharges.filter((ch) => {
            const c = chargeMap.get(ch.id)!.calc;
            return toCents(c.balance) > 0;
          });

          let foundUnfinishedOlder: (typeof openSorted)[number] | null = null;
          for (const ch of openSorted) {
            const alloc = appliedByChargeId.get(ch.id);
            const balanceCents = toCents(chargeMap.get(ch.id)!.calc.balance);

            if (alloc) {
              if (foundUnfinishedOlder) {
                const olderCalc = chargeMap.get(foundUnfinishedOlder.id)!.calc;
                throw new BadRequestException({
                  statusCode: 400,
                  error: 'Bad Request',
                  code: 'COBROS_OLDEST_CHARGE_REQUIRED',
                  message: `Según las Políticas, debés pagar primero el cargo más antiguo: "${foundUnfinishedOlder.concept}" (vence ${olderCalc.dueDateYmd}).`,
                  requiredChargeId: foundUnfinishedOlder.id,
                  requiredConcept: foundUnfinishedOlder.concept,
                });
              }
              if (alloc.appliedCents < balanceCents) {
                foundUnfinishedOlder = ch;
              }
            } else {
              if (!foundUnfinishedOlder) {
                foundUnfinishedOlder = ch;
              }
            }
          }
        }

        // Total a aplicar en centavos
        let totalAppliedCents = 0;
        for (const a of appliedByChargeId.values()) {
          totalAppliedCents += a.appliedCents;
        }

        if (
          dto.expectedTotalNio !== undefined &&
          toCents(dto.expectedTotalNio) !== totalAppliedCents
        ) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'COBROS_BALANCE_CHANGED',
            message: `El saldo total a cobrar cambió (actual: C$${fromCents(totalAppliedCents).toFixed(2)}). Revisá el saldo e intentá de nuevo.`,
            currentTotalNio: fromCents(totalAppliedCents),
          });
        }

        // Descontar saldo a favor si `useCreditBalance`
        const availableCreditCents = toCents(student.creditBalance);
        const creditBalanceUsedCents = useCreditBalance
          ? Math.min(availableCreditCents, totalAppliedCents)
          : 0;
        const remainingDueAfterCreditCents =
          totalAppliedCents - creditBalanceUsedCents;

        // Calcular montos recibidos por método
        let totalTransferNioCents = 0;
        let totalTenderNioCents = 0;
        const tenderRowsToCreate: Array<{
          method: string;
          amount: Prisma.Decimal;
          amountNio: Prisma.Decimal;
          reference: string | null;
        }> = [];

        for (const t of tendersInput) {
          const amountCents = toCents(t.amount);
          let amountNioCents: number;
          if (t.method === 'CASH_USD') {
            amountNioCents = Math.round(amountCents * exchangeRate);
          } else {
            amountNioCents = amountCents;
          }

          if (t.method === 'TRANSFER') {
            totalTransferNioCents += amountNioCents;
          }
          totalTenderNioCents += amountNioCents;

          tenderRowsToCreate.push({
            method: t.method,
            amount: toDec(fromCents(amountCents)),
            amountNio: toDec(fromCents(amountNioCents)),
            reference: t.reference ? t.reference.trim() || null : null,
          });
        }

        if (totalTransferNioCents > remainingDueAfterCreditCents) {
          throw new BadRequestException(
            `El monto por transferencia (C$${fromCents(totalTransferNioCents).toFixed(2)}) no puede superar el total a pagar (C$${fromCents(remainingDueAfterCreditCents).toFixed(2)}).`,
          );
        }

        if (totalTenderNioCents < remainingDueAfterCreditCents) {
          throw new BadRequestException(
            `El monto recibido (C$${fromCents(totalTenderNioCents).toFixed(2)}) no cubre el total a pagar (C$${fromCents(remainingDueAfterCreditCents).toFixed(2)}).`,
          );
        }

        const excessCents = totalTenderNioCents - remainingDueAfterCreditCents;
        const changeNioCents = excessTo === 'CREDIT' ? 0 : excessCents;
        const toCreditBalanceNioCents = excessTo === 'CREDIT' ? excessCents : 0;

        // Correlativo atómico de recibo (por unidad si tiene unitId, o contador global del negocio)
        const receiptNumber = paymentUnitId
          ? await this.unitsService.allocateUnitReceiptNumber(
              tx,
              paymentUnitId,
              settings.receiptPrefix || 'REC',
            )
          : await this.allocateReceiptNumber(
              tx,
              businessId,
              settings.receiptPrefix || 'REC',
            );

        // Crear pago, tenders y allocations
        const payment = await tx.cobrosPayment.create({
          data: {
            businessId,
            unitId: paymentUnitId,
            studentId: student.id,
            registerId,
            receiptNumber,
            clientRequestId: cleanClientRequestId,
            collectedAt,
            receivedById: actor.sub,
            receivedByName: actorName,
            exchangeRate: new Prisma.Decimal(exchangeRate.toFixed(4)),
            totalAppliedNio: toDec(fromCents(totalAppliedCents)),
            creditBalanceUsedNio: toDec(fromCents(creditBalanceUsedCents)),
            changeNio: toDec(fromCents(changeNioCents)),
            toCreditBalanceNio: toDec(fromCents(toCreditBalanceNioCents)),
            notes: dto.notes?.trim() || null,
            status: 'COMPLETED',
            tenders: { create: tenderRowsToCreate },
            allocations: {
              create: Array.from(appliedByChargeId.values()).map((a) => ({
                chargeId: a.row.id,
                principalApplied: toDec(fromCents(a.principalAppliedCents)),
                lateFeeApplied: toDec(fromCents(a.lateFeeAppliedCents)),
                lateFeeQuoted: toDec(fromCents(a.lateFeeQuotedCents)),
              })),
            },
          },
        });

        // Actualizar cada cargo (paidPrincipal, paidLateFee, principalPaidAt, status)
        for (const a of appliedByChargeId.values()) {
          const newPaidPrincipalCents =
            toCents(a.row.paidPrincipal) + a.principalAppliedCents;
          const newPaidLateFeeCents =
            toCents(a.row.paidLateFee) + a.lateFeeAppliedCents;
          const netPrincipalCents = toCents(a.calc.netPrincipal);
          const newRemainingPrincipalCents = Math.max(
            0,
            netPrincipalCents - newPaidPrincipalCents,
          );
          const newPendingLateFeeCents = Math.max(
            0,
            a.lateFeeQuotedCents - a.lateFeeAppliedCents,
          );

          const newPrincipalPaidAt =
            a.row.principalPaidAt ??
            (newRemainingPrincipalCents === 0 ? collectedAt : null);

          const newStatus =
            newRemainingPrincipalCents === 0 && newPendingLateFeeCents === 0
              ? 'PAID'
              : 'PARTIAL';

          await tx.cobrosCharge.update({
            where: { id: a.row.id },
            data: {
              paidPrincipal: toDec(fromCents(newPaidPrincipalCents)),
              paidLateFee: toDec(fromCents(newPaidLateFeeCents)),
              principalPaidAt: newPrincipalPaidAt,
              status: newStatus,
            },
          });
        }

        // Actualizar saldo a favor del alumno si cambió
        if (creditBalanceUsedCents > 0 || toCreditBalanceNioCents > 0) {
          const nextCreditCents =
            availableCreditCents - creditBalanceUsedCents + toCreditBalanceNioCents;
          await tx.cobrosStudent.update({
            where: { id: student.id },
            data: { creditBalance: toDec(fromCents(Math.max(0, nextCreditCents))) },
          });
        }

        await this.auditService.record(
          {
            businessId,
            userId: actor.sub,
            userRole: actor.role || UserRole.CAJERO,
            action: 'COBROS_PAYMENT_CREATED',
            entityType: 'CobrosPayment',
            entityId: payment.id,
            after: {
              receiptNumber,
              studentId: student.id,
              studentCode: student.code,
              totalAppliedNio: fromCents(totalAppliedCents),
              changeNio: fromCents(changeNioCents),
              creditBalanceUsedNio: fromCents(creditBalanceUsedCents),
              toCreditBalanceNio: fromCents(toCreditBalanceNioCents),
              chargesCount: appliedByChargeId.size,
            },
            reason: `Cobro recibo ${receiptNumber} (${student.code})`,
          },
          tx,
        );

        return payment.id;
      });

      return this.buildPaymentWithReceipt(paymentId, businessId);
    } catch (err: any) {
      if (err?.code === 'P2002') {
        const existingAfterRace = await this.prisma.cobrosPayment.findUnique({
          where: {
            businessId_clientRequestId: {
              businessId,
              clientRequestId: cleanClientRequestId,
            },
          },
          select: { id: true },
        });
        if (existingAfterRace) {
          return this.buildPaymentWithReceipt(existingAfterRace.id, businessId);
        }
      }
      throw err;
    }
  }

  /**
   * Listado paginado de pagos con filtros de fecha, alumno, cajero, método y estado.
   */
  async findAll(businessId: string, query: ListCobrosPaymentsQueryDto) {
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

    const where: Prisma.CobrosPaymentWhereInput = { businessId };
    if (query.unitId) where.unitId = query.unitId;
    if (query.studentId) where.studentId = query.studentId;
    if (query.receivedById) where.receivedById = query.receivedById;
    if (query.status) where.status = query.status;
    if (query.registerId) where.registerId = query.registerId;
    if (query.method) {
      where.tenders = { some: { method: query.method } };
    }
    if (query.from || query.to) {
      where.collectedAt = buildBusinessDateRange(query.from, query.to);
    }

    const [total, rows] = await Promise.all([
      this.prisma.cobrosPayment.count({ where }),
      this.prisma.cobrosPayment.findMany({
        where,
        include: {
          student: {
            select: {
              id: true,
              code: true,
              fullName: true,
              groupId: true,
              section: true,
              group: { select: { id: true, name: true } },
            },
          },
          tenders: true,
          allocations: {
            include: {
              charge: { select: { id: true, concept: true, periodKey: true, category: true } },
            },
          },
        },
        orderBy: [{ collectedAt: 'desc' }],
        skip,
        take: limit,
      }),
    ]);

    return {
      data: rows.map((p) => ({
        id: p.id,
        businessId: p.businessId,
        ...(p.unitId ? { unitId: p.unitId } : {}),
        studentId: p.studentId,
        registerId: p.registerId,
        receiptNumber: p.receiptNumber,
        clientRequestId: p.clientRequestId,
        collectedAt: p.collectedAt,
        receivedById: p.receivedById,
        receivedByName: p.receivedByName ?? null,
        exchangeRate: Number(p.exchangeRate),
        totalAppliedNio: fromCents(toCents(p.totalAppliedNio)),
        creditBalanceUsedNio: fromCents(toCents(p.creditBalanceUsedNio)),
        changeNio: fromCents(toCents(p.changeNio)),
        toCreditBalanceNio: fromCents(toCents(p.toCreditBalanceNio)),
        notes: p.notes ?? null,
        status: p.status,
        voidReason: p.voidReason ?? null,
        voidedById: p.voidedById ?? null,
        voidedAt: p.voidedAt ?? null,
        student: {
          id: p.student.id,
          code: p.student.code,
          fullName: p.student.fullName,
          groupId: p.student.groupId,
          groupName: p.student.group?.name ?? null,
          section: p.student.section ?? null,
        },
        tenders: p.tenders.map((t) => ({
          id: t.id,
          method: t.method,
          amount: fromCents(toCents(t.amount)),
          amountNio: fromCents(toCents(t.amountNio)),
          reference: t.reference ?? null,
        })),
        allocations: p.allocations.map((a) => ({
          chargeId: a.chargeId,
          concept: a.charge?.concept ?? null,
          periodKey: a.charge?.periodKey ?? null,
          category: a.charge?.category ?? null,
          principalApplied: fromCents(toCents(a.principalApplied)),
          lateFeeApplied: fromCents(toCents(a.lateFeeApplied)),
          lateFeeQuoted: fromCents(toCents(a.lateFeeQuoted)),
        })),
      })),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  /**
   * Detalle de un pago con su objeto `receipt` listo para reimprimir.
   */
  async findOne(businessId: string, id: string) {
    return this.buildPaymentWithReceipt(id, businessId);
  }

  /**
   * Anula un pago: solo ENCARGADO o SUPERADMIN y solo con la caja del pago todavía abierta.
   * Revierte aplicaciones a los cargos (incluyendo `principalPaidAt` y estado),
   * saldo a favor y registra la salida de efectivo en la caja (transferencias no mueven gaveta).
   */
  async voidPayment(
    businessId: string,
    paymentId: string,
    dto: VoidCobrosPaymentDto,
    actor: JwtPayload,
  ) {
    const reason = dto.reason.trim();
    if (!reason) {
      throw new BadRequestException('El motivo de anulación es obligatorio.');
    }

    const actorName = await this.resolveActorName(actor);

    await this.prisma.$transaction(async (tx) => {
      const lockedPayRows = await tx.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT id FROM "cobros_payments"
        WHERE id = ${paymentId} AND "businessId" = ${businessId}
        FOR UPDATE
      `);
      if (lockedPayRows.length === 0) {
        throw new NotFoundException('El pago indicado no existe en este negocio.');
      }

      const payment = await tx.cobrosPayment.findUniqueOrThrow({
        where: { id: paymentId },
        include: {
          register: true,
          tenders: true,
          allocations: true,
        },
      });

      if (payment.status === 'VOIDED') {
        throw new BadRequestException('Este pago ya se encuentra anulado.');
      }

      // Regla del ticket: solo con la caja del pago todavía abierta
      if (!payment.register || payment.register.status !== 'OPEN') {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'COBROS_PAYMENT_REGISTER_CLOSED',
          message:
            'No podés anular este pago porque la caja donde se cobró ya está cerrada.',
        });
      }

      // Bloquear alumno y cargos asignados
      await tx.$queryRaw(Prisma.sql`
        SELECT id FROM "cobros_students"
        WHERE id = ${payment.studentId} AND "businessId" = ${businessId}
        FOR UPDATE
      `);

      const student = await tx.cobrosStudent.findUniqueOrThrow({
        where: { id: payment.studentId },
        select: {
          id: true,
          status: true,
          creditBalance: true,
          withdrawnAt: true,
          updatedAt: true,
        },
      });

      const chargeIds = Array.from(
        new Set(payment.allocations.map((a) => a.chargeId)),
      ).sort();

      if (chargeIds.length > 0) {
        await tx.$queryRaw(Prisma.sql`
          SELECT id FROM "cobros_charges"
          WHERE "businessId" = ${businessId}
            AND "id" IN (${Prisma.join(chargeIds)})
          ORDER BY "id" ASC
          FOR UPDATE
        `);
      }

      // Verificar reversión de saldo a favor
      const curCreditCents = toCents(student.creditBalance);
      const usedCreditCents = toCents(payment.creditBalanceUsedNio);
      const addedCreditCents = toCents(payment.toCreditBalanceNio);
      const nextCreditCents = curCreditCents + usedCreditCents - addedCreditCents;
      if (nextCreditCents < 0) {
        throw new BadRequestException(
          'No podés anular este pago porque el saldo a favor acreditado ya fue utilizado en otro pago.',
        );
      }

      // Revertir cada cargo
      const todayYmd = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
      const freezeDate = resolveStudentFreezeDate(student);

      for (const alloc of payment.allocations) {
        const ch = await tx.cobrosCharge.findUniqueOrThrow({
          where: { id: alloc.chargeId },
        });

        const newPaidPrincipalCents = Math.max(
          0,
          toCents(ch.paidPrincipal) - toCents(alloc.principalApplied),
        );
        const newPaidLateFeeCents = Math.max(
          0,
          toCents(ch.paidLateFee) - toCents(alloc.lateFeeApplied),
        );
        const netPrincipalCents = Math.max(
          0,
          toCents(ch.principalAmount) - toCents(ch.discountAmount),
        );

        const newPrincipalPaidAt =
          newPaidPrincipalCents < netPrincipalCents ? null : ch.principalPaidAt;

        const recomputed = computeChargeAmounts(
          {
            ...ch,
            paidPrincipal: fromCents(newPaidPrincipalCents),
            paidLateFee: fromCents(newPaidLateFeeCents),
            principalPaidAt: newPrincipalPaidAt,
          },
          todayYmd,
          freezeDate,
        );

        let newStatus: string;
        if (newPaidPrincipalCents === 0 && newPaidLateFeeCents === 0) {
          newStatus = 'PENDING';
        } else if (
          toCents(recomputed.remainingPrincipal) === 0 &&
          toCents(recomputed.pendingLateFee) === 0
        ) {
          newStatus = 'PAID';
        } else {
          newStatus = 'PARTIAL';
        }

        await tx.cobrosCharge.update({
          where: { id: ch.id },
          data: {
            paidPrincipal: toDec(fromCents(newPaidPrincipalCents)),
            paidLateFee: toDec(fromCents(newPaidLateFeeCents)),
            principalPaidAt: newPrincipalPaidAt,
            status: newStatus,
          },
        });
      }

      // Revertir saldo a favor del alumno si aplica
      if (usedCreditCents > 0 || addedCreditCents > 0) {
        await tx.cobrosStudent.update({
          where: { id: student.id },
          data: { creditBalance: toDec(fromCents(nextCreditCents)) },
        });
      }

      // Registrar movimiento(s) de gaveta por efectivo devuelto (transferencias NO mueven gaveta)
      let cashNioCents = 0;
      let cashUsdCents = 0;
      for (const t of payment.tenders) {
        if (t.method === 'CASH_NIO') cashNioCents += toCents(t.amount);
        else if (t.method === 'CASH_USD') cashUsdCents += toCents(t.amount);
      }
      const changeNioCents = toCents(payment.changeNio);
      const netCashNioCents = cashNioCents - changeNioCents;

      const movReason = `Anulación del recibo ${payment.receiptNumber}: ${reason}`;

      if (netCashNioCents > 0) {
        await tx.cobrosCashMovement.create({
          data: {
            businessId,
            unitId: payment.unitId ?? null,
            registerId: payment.registerId,
            type: 'OUT',
            currency: 'NIO',
            amount: toDec(fromCents(netCashNioCents)),
            reason: movReason,
            createdById: actor.sub,
            createdByName: actorName,
            paymentId: payment.id,
          },
        });
      } else if (netCashNioCents < 0) {
        // Caso pago solo en USD con vuelto en NIO: el cliente devuelve el vuelto en NIO al recibir sus USD
        await tx.cobrosCashMovement.create({
          data: {
            businessId,
            unitId: payment.unitId ?? null,
            registerId: payment.registerId,
            type: 'IN',
            currency: 'NIO',
            amount: toDec(fromCents(Math.abs(netCashNioCents))),
            reason: `Reintegro de vuelto por anulación del recibo ${payment.receiptNumber}: ${reason}`,
            createdById: actor.sub,
            createdByName: actorName,
            paymentId: payment.id,
          },
        });
      }

      if (cashUsdCents > 0) {
        await tx.cobrosCashMovement.create({
          data: {
            businessId,
            unitId: payment.unitId ?? null,
            registerId: payment.registerId,
            type: 'OUT',
            currency: 'USD',
            amount: toDec(fromCents(cashUsdCents)),
            reason: movReason,
            createdById: actor.sub,
            createdByName: actorName,
            paymentId: payment.id,
          },
        });
      }

      // Marcar pago como VOIDED
      await tx.cobrosPayment.update({
        where: { id: payment.id },
        data: {
          status: 'VOIDED',
          voidReason: reason,
          voidedById: actor.sub,
          voidedAt: new Date(),
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role || UserRole.ENCARGADO,
          action: 'COBROS_PAYMENT_VOIDED',
          entityType: 'CobrosPayment',
          entityId: payment.id,
          before: {
            status: 'COMPLETED',
            receiptNumber: payment.receiptNumber,
            totalAppliedNio: fromCents(toCents(payment.totalAppliedNio)),
          },
          after: {
            status: 'VOIDED',
            voidReason: reason,
            cashReturnedNio: netCashNioCents > 0 ? fromCents(netCashNioCents) : 0,
            cashReturnedUsd: fromCents(cashUsdCents),
          },
          reason,
        },
        tx,
      );
    });

    return this.buildPaymentWithReceipt(paymentId, businessId);
  }
}
