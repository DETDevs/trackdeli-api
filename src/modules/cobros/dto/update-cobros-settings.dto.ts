import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { Type } from 'class-transformer';
import { SanitizeText } from '../../../common/decorators/sanitize-text.decorator';
import {
  COBROS_CHARGE_SELECTIONS,
  COBROS_LATE_FEE_APPLIES_TO,
  COBROS_LATE_FEE_MODES,
  COBROS_LATE_FEE_TYPES,
  COBROS_PARTIAL_PAYMENT_ORDERS,
  COBROS_SIBLING_DISCOUNT_TYPES,
  CobrosChargeSelection,
  CobrosLateFeeAppliesTo,
  CobrosLateFeeMode,
  CobrosLateFeeType,
  CobrosPartialPaymentOrder,
  CobrosSiblingDiscountType,
} from '../../../common/utils/cobros.util';

export class UpdateCobrosSettingsDto {
  // ── Mora ──
  @IsOptional()
  @IsBoolean({ message: 'lateFeeEnabled debe ser verdadero o falso.' })
  lateFeeEnabled?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'Los días de gracia deben ser un número entero.' })
  @Min(0, { message: 'Los días de gracia no pueden ser negativos.' })
  @Max(60, { message: 'Los días de gracia no pueden superar 60.' })
  graceDays?: number;

  @IsOptional()
  @IsIn(COBROS_LATE_FEE_TYPES, {
    message: 'El tipo de mora debe ser FIXED o PERCENT.',
  })
  lateFeeType?: CobrosLateFeeType;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'El valor de mora debe ser numérico.' })
  @Min(0.01, { message: 'El valor de mora debe ser mayor a 0.' })
  lateFeeValue?: number;

  @IsOptional()
  @IsIn(COBROS_LATE_FEE_MODES, {
    message: 'El modo de mora debe ser ONCE_PER_CHARGE o MONTHLY_ACCUMULATIVE.',
  })
  lateFeeMode?: CobrosLateFeeMode;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsNumber({}, { message: 'El tope de mora debe ser numérico.' })
  @Min(0.01, { message: 'El tope de mora debe ser mayor a 0.' })
  lateFeeMaxAmount?: number | null;

  @IsOptional()
  @IsIn(COBROS_LATE_FEE_APPLIES_TO, {
    message: 'lateFeeAppliesTo debe ser TUITION_ONLY, TUITION_AND_ENROLLMENT o ALL.',
  })
  lateFeeAppliesTo?: CobrosLateFeeAppliesTo;

  @IsOptional()
  @IsBoolean({ message: 'allowLateFeeWaiver debe ser verdadero o falso.' })
  allowLateFeeWaiver?: boolean;

  // ── Abonos ──
  @IsOptional()
  @IsBoolean({ message: 'allowPartialPayments debe ser verdadero o falso.' })
  allowPartialPayments?: boolean;

  @IsOptional()
  @IsIn(COBROS_PARTIAL_PAYMENT_ORDERS, {
    message: 'El orden de abono debe ser LATE_FEE_FIRST o PRINCIPAL_FIRST.',
  })
  partialPaymentOrder?: CobrosPartialPaymentOrder;

  @IsOptional()
  @IsIn(COBROS_CHARGE_SELECTIONS, {
    message: 'La selección de cargos debe ser OLDEST_FIRST o FREE.',
  })
  chargeSelection?: CobrosChargeSelection;

  // ── Métodos de pago ──
  @IsOptional()
  @IsBoolean({ message: 'acceptCashNio debe ser verdadero o falso.' })
  acceptCashNio?: boolean;

  @IsOptional()
  @IsBoolean({ message: 'acceptCashUsd debe ser verdadero o falso.' })
  acceptCashUsd?: boolean;

  @IsOptional()
  @IsBoolean({ message: 'acceptTransfer debe ser verdadero o falso.' })
  acceptTransfer?: boolean;

  @IsOptional()
  @IsBoolean({ message: 'allowMixedCurrency debe ser verdadero o falso.' })
  allowMixedCurrency?: boolean;

  // ── Descuentos ──
  @IsOptional()
  @IsBoolean({ message: 'discountsEnabled debe ser verdadero o falso.' })
  discountsEnabled?: boolean;

  @IsOptional()
  @IsBoolean({ message: 'siblingDiscountEnabled debe ser verdadero o falso.' })
  siblingDiscountEnabled?: boolean;

  @IsOptional()
  @IsIn(COBROS_SIBLING_DISCOUNT_TYPES, {
    message: 'El tipo de descuento por hermanos debe ser PERCENT o FIXED.',
  })
  siblingDiscountType?: CobrosSiblingDiscountType;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'El valor de descuento por hermanos debe ser numérico.' })
  @Min(0, { message: 'El descuento por hermanos no puede ser negativo.' })
  siblingDiscountValue?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'siblingDiscountAppliesFrom debe ser un número entero.' })
  @Min(2, { message: 'El descuento por hermanos aplica como mínimo desde el 2.º hijo.' })
  @Max(20, { message: 'siblingDiscountAppliesFrom no puede superar 20.' })
  siblingDiscountAppliesFrom?: number;

  // ── Recibo ──
  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(10, { message: 'El prefijo de recibo no puede superar los 10 caracteres.' })
  receiptPrefix?: string;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @SanitizeText()
  @IsString()
  @MaxLength(1000, { message: 'El pie de recibo no puede superar los 1000 caracteres.' })
  receiptFooter?: string | null;
}
