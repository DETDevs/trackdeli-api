import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import { AuditService } from '../pos/audit/audit.service';
import { UpdateCobrosSettingsDto } from './dto/update-cobros-settings.dto';
import { formatCobrosUnitSummary } from './cobros-units.service';

function toNum(v: any, fallback = 0): number {
  if (v === null || v === undefined) return fallback;
  return Math.round(Number(v) * 100) / 100;
}

/**
 * Políticas de NEXOL Cobros por negocio (`cobros_settings`).
 *
 * REGLA IMPORTANTE (no retroactividad):
 * Un cambio de política NO es retroactivo sobre cargos ya emitidos.
 * La configuración de mora, gracia y recargos se lee al momento de GENERAR
 * cada cargo (ticket 360c), y el cargo guarda una copia (snapshot) de su regla.
 */
@Injectable()
export class CobrosSettingsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
  ) {}

  private formatSettings(row: any) {
    return {
      id: row.id,
      businessId: row.businessId,
      // Mora
      lateFeeEnabled: Boolean(row.lateFeeEnabled),
      graceDays: Number(row.graceDays),
      lateFeeType: row.lateFeeType,
      lateFeeValue: toNum(row.lateFeeValue, 50),
      lateFeeMode: row.lateFeeMode,
      lateFeeMaxAmount: row.lateFeeMaxAmount != null ? toNum(row.lateFeeMaxAmount) : null,
      lateFeeAppliesTo: row.lateFeeAppliesTo,
      allowLateFeeWaiver: Boolean(row.allowLateFeeWaiver),
      // Abonos
      allowPartialPayments: Boolean(row.allowPartialPayments),
      partialPaymentOrder: row.partialPaymentOrder,
      chargeSelection: row.chargeSelection,
      // Métodos de pago
      acceptCashNio: Boolean(row.acceptCashNio),
      acceptCashUsd: Boolean(row.acceptCashUsd),
      acceptTransfer: Boolean(row.acceptTransfer),
      allowMixedCurrency: Boolean(row.allowMixedCurrency),
      // Descuentos
      discountsEnabled: Boolean(row.discountsEnabled),
      siblingDiscountEnabled: Boolean(row.siblingDiscountEnabled),
      siblingDiscountType: row.siblingDiscountType,
      siblingDiscountValue: toNum(row.siblingDiscountValue, 0),
      siblingDiscountAppliesFrom: Number(row.siblingDiscountAppliesFrom),
      // Recibo
      receiptPrefix: row.receiptPrefix,
      receiptFooter: row.receiptFooter ?? null,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }

  /**
   * Obtiene las Políticas de NEXOL Cobros del negocio.
   * Si aún no existen, las crea con los valores por defecto la primera vez que se leen.
   */
  async getSettings(businessId: string) {
    const [row, biz] = await Promise.all([
      this.prisma.cobrosSettings.upsert({
        where: { businessId },
        create: { businessId },
        update: {},
      }),
      this.prisma.business.findUnique({
        where: { id: businessId },
        select: { cobrosMultiUnitEnabled: true, cobrosDisbursementsEnabled: true },
      }),
    ]);
    const cobrosMultiUnitEnabled = Boolean(biz?.cobrosMultiUnitEnabled);
    const cobrosDisbursementsEnabled = Boolean((biz as any)?.cobrosDisbursementsEnabled);
    const units = cobrosMultiUnitEnabled
      ? await this.prisma.cobrosUnit.findMany({
          where: { businessId, isActive: true },
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        })
      : [];
    return {
      ...this.formatSettings(row),
      cobrosMultiUnitEnabled,
      cobrosDisbursementsEnabled,
      cobrosUnits: units.map(formatCobrosUnitSummary),
    };
  }

  /**
   * Actualiza parcialmente las Políticas de NEXOL Cobros (solo ENCARGADO y SUPERADMIN).
   * Solo modifica los campos enviados sin pisar los demás.
   * Nota: el cambio aplica a cargos generados en adelante; no altera cargos previos (360c).
   */
  async updateSettings(
    businessId: string,
    dto: UpdateCobrosSettingsDto,
    actor?: JwtPayload,
  ) {
    const current = await this.prisma.cobrosSettings.upsert({
      where: { businessId },
      create: { businessId },
      update: {},
    });

    const nextLateFeeType = dto.lateFeeType ?? current.lateFeeType;
    const nextLateFeeValue =
      dto.lateFeeValue !== undefined ? Number(dto.lateFeeValue) : Number(current.lateFeeValue);
    const nextAcceptCashNio =
      dto.acceptCashNio !== undefined ? Boolean(dto.acceptCashNio) : Boolean(current.acceptCashNio);
    const nextAcceptCashUsd =
      dto.acceptCashUsd !== undefined ? Boolean(dto.acceptCashUsd) : Boolean(current.acceptCashUsd);
    const nextAcceptTransfer =
      dto.acceptTransfer !== undefined ? Boolean(dto.acceptTransfer) : Boolean(current.acceptTransfer);
    const nextSiblingType = dto.siblingDiscountType ?? current.siblingDiscountType;
    const nextSiblingValue =
      dto.siblingDiscountValue !== undefined
        ? Number(dto.siblingDiscountValue)
        : Number(current.siblingDiscountValue);

    // Validaciones combinadas en español
    if (!nextAcceptCashNio && !nextAcceptCashUsd && !nextAcceptTransfer) {
      throw new BadRequestException(
        'Debés mantener al menos un método de pago habilitado (efectivo en córdobas, efectivo en dólares o transferencia).',
      );
    }

    if (!Number.isFinite(nextLateFeeValue) || nextLateFeeValue <= 0) {
      throw new BadRequestException('El valor de mora debe ser mayor a 0.');
    }
    if (nextLateFeeType === 'PERCENT' && nextLateFeeValue > 100) {
      throw new BadRequestException(
        'Cuando la mora es porcentual, el valor debe estar entre 0.01 y 100.',
      );
    }

    if (dto.lateFeeMaxAmount !== undefined && dto.lateFeeMaxAmount !== null) {
      if (!Number.isFinite(Number(dto.lateFeeMaxAmount)) || Number(dto.lateFeeMaxAmount) <= 0) {
        throw new BadRequestException('El tope de mora debe ser mayor a 0.');
      }
    }

    if (!Number.isFinite(nextSiblingValue) || nextSiblingValue < 0) {
      throw new BadRequestException('El descuento por hermanos no puede ser negativo.');
    }
    if (nextSiblingType === 'PERCENT' && nextSiblingValue > 100) {
      throw new BadRequestException(
        'Cuando el descuento por hermanos es porcentual, el valor no puede superar 100.',
      );
    }

    const updateData: Prisma.CobrosSettingsUncheckedUpdateInput = {};

    if (dto.lateFeeEnabled !== undefined) updateData.lateFeeEnabled = dto.lateFeeEnabled;
    if (dto.graceDays !== undefined) updateData.graceDays = dto.graceDays;
    if (dto.lateFeeType !== undefined) updateData.lateFeeType = dto.lateFeeType;
    if (dto.lateFeeValue !== undefined) {
      updateData.lateFeeValue = new Prisma.Decimal(dto.lateFeeValue.toFixed(2));
    }
    if (dto.lateFeeMode !== undefined) updateData.lateFeeMode = dto.lateFeeMode;
    if (dto.lateFeeMaxAmount !== undefined) {
      updateData.lateFeeMaxAmount =
        dto.lateFeeMaxAmount === null
          ? null
          : new Prisma.Decimal(Number(dto.lateFeeMaxAmount).toFixed(2));
    }
    if (dto.lateFeeAppliesTo !== undefined) updateData.lateFeeAppliesTo = dto.lateFeeAppliesTo;
    if (dto.allowLateFeeWaiver !== undefined) updateData.allowLateFeeWaiver = dto.allowLateFeeWaiver;

    if (dto.allowPartialPayments !== undefined) {
      updateData.allowPartialPayments = dto.allowPartialPayments;
    }
    if (dto.partialPaymentOrder !== undefined) {
      updateData.partialPaymentOrder = dto.partialPaymentOrder;
    }
    if (dto.chargeSelection !== undefined) updateData.chargeSelection = dto.chargeSelection;

    if (dto.acceptCashNio !== undefined) updateData.acceptCashNio = dto.acceptCashNio;
    if (dto.acceptCashUsd !== undefined) updateData.acceptCashUsd = dto.acceptCashUsd;
    if (dto.acceptTransfer !== undefined) updateData.acceptTransfer = dto.acceptTransfer;
    if (dto.allowMixedCurrency !== undefined) updateData.allowMixedCurrency = dto.allowMixedCurrency;

    if (dto.discountsEnabled !== undefined) updateData.discountsEnabled = dto.discountsEnabled;
    if (dto.siblingDiscountEnabled !== undefined) {
      updateData.siblingDiscountEnabled = dto.siblingDiscountEnabled;
    }
    if (dto.siblingDiscountType !== undefined) {
      updateData.siblingDiscountType = dto.siblingDiscountType;
    }
    if (dto.siblingDiscountValue !== undefined) {
      updateData.siblingDiscountValue = new Prisma.Decimal(dto.siblingDiscountValue.toFixed(2));
    }
    if (dto.siblingDiscountAppliesFrom !== undefined) {
      updateData.siblingDiscountAppliesFrom = dto.siblingDiscountAppliesFrom;
    }

    if (dto.receiptPrefix !== undefined) {
      const cleanPrefix = dto.receiptPrefix.trim().toUpperCase();
      if (!cleanPrefix || !/^[A-Z0-9-]{1,10}$/.test(cleanPrefix)) {
        throw new BadRequestException(
          'El prefijo de recibo debe tener entre 1 y 10 caracteres alfanuméricos (o guion).',
        );
      }
      updateData.receiptPrefix = cleanPrefix;
    }

    if (dto.receiptFooter !== undefined) {
      updateData.receiptFooter =
        dto.receiptFooter === null ? null : dto.receiptFooter.trim() || null;
    }

    const updated = await this.prisma.cobrosSettings.update({
      where: { businessId },
      data: updateData,
    });

    if (actor?.sub) {
      await this.auditService.record({
        businessId,
        userId: actor.sub,
        userRole: actor.role || UserRole.ENCARGADO,
        action: 'COBROS_SETTINGS_UPDATED',
        entityType: 'CobrosSettings',
        entityId: updated.id,
        before: this.formatSettings(current),
        after: this.formatSettings(updated),
        reason: 'Actualización de Políticas de NEXOL Cobros',
      });
    }

    return this.formatSettings(updated);
  }
}
