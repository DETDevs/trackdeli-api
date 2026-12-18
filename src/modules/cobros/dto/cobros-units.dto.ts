import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  COBROS_CHARGE_SELECTIONS,
  COBROS_LATE_FEE_APPLIES_TO,
  COBROS_LATE_FEE_MODES,
  COBROS_LATE_FEE_TYPES,
  COBROS_PARTIAL_PAYMENT_ORDERS,
  COBROS_SIBLING_DISCOUNT_TYPES,
  COBROS_VERTICALS,
  CobrosChargeSelection,
  CobrosLateFeeAppliesTo,
  CobrosLateFeeMode,
  CobrosLateFeeType,
  CobrosPartialPaymentOrder,
  CobrosSiblingDiscountType,
  CobrosVertical,
} from '../../../common/utils/cobros.util';

export class CobrosUnitPolicyOverridesDto {
  @IsOptional()
  @IsBoolean()
  lateFeeEnabled?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0, { message: 'Los días de gracia deben estar entre 0 y 60.' })
  @Max(60, { message: 'Los días de gracia deben estar entre 0 y 60.' })
  graceDays?: number;

  @IsOptional()
  @IsIn(COBROS_LATE_FEE_TYPES)
  lateFeeType?: CobrosLateFeeType;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.01)
  lateFeeValue?: number;

  @IsOptional()
  @IsIn(COBROS_LATE_FEE_MODES)
  lateFeeMode?: CobrosLateFeeMode;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.01)
  lateFeeMaxAmount?: number | null;

  @IsOptional()
  @IsIn(COBROS_LATE_FEE_APPLIES_TO)
  lateFeeAppliesTo?: CobrosLateFeeAppliesTo;

  @IsOptional()
  @IsBoolean()
  allowLateFeeWaiver?: boolean;

  @IsOptional()
  @IsBoolean()
  allowPartialPayments?: boolean;

  @IsOptional()
  @IsIn(COBROS_PARTIAL_PAYMENT_ORDERS)
  partialPaymentOrder?: CobrosPartialPaymentOrder;

  @IsOptional()
  @IsIn(COBROS_CHARGE_SELECTIONS)
  chargeSelection?: CobrosChargeSelection;

  @IsOptional()
  @IsBoolean()
  discountsEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  siblingDiscountEnabled?: boolean;

  @IsOptional()
  @IsIn(COBROS_SIBLING_DISCOUNT_TYPES)
  siblingDiscountType?: CobrosSiblingDiscountType;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  siblingDiscountValue?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(2)
  @Max(20)
  siblingDiscountAppliesFrom?: number;
}

export class ListCobrosUnitsQueryDto {
  @IsOptional()
  @IsString()
  businessId?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  includeInactive?: 'true' | 'false';
}

export class CreateCobrosUnitDto {
  @IsOptional()
  @IsString()
  @MaxLength(32)
  @Matches(/^[A-Za-z0-9_-]{1,32}$/, {
    message: 'El código de la unidad debe tener entre 1 y 32 caracteres alfanuméricos, guion o guion bajo.',
  })
  code?: string;

  @IsString()
  @MaxLength(120)
  name: string;

  @IsIn(COBROS_VERTICALS, {
    message: 'La vertical de la unidad debe ser COLEGIO, AGUA o GENERICO.',
  })
  verticalType: CobrosVertical;

  @IsOptional()
  @IsString()
  @MaxLength(180)
  receiptTitle?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  receiptAddress?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  receiptPhone?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  receiptTaxId?: string | null;

  @IsString()
  @MaxLength(10)
  @Matches(/^[A-Za-z0-9-]{1,10}$/, {
    message: 'El prefijo de recibo debe tener entre 1 y 10 caracteres alfanuméricos o guion.',
  })
  receiptPrefix: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  receiptFooter?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  @Matches(/^[A-Za-z0-9-]{1,10}$/, {
    message: 'El prefijo de código debe tener entre 1 y 10 caracteres alfanuméricos o guion.',
  })
  studentPrefix?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => CobrosUnitPolicyOverridesDto)
  policyOverrides?: CobrosUnitPolicyOverridesDto | null;

  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  sortOrder?: number;
}

export class UpdateCobrosUnitDto {
  @IsOptional()
  @IsString()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsIn(COBROS_VERTICALS, {
    message: 'La vertical de la unidad debe ser COLEGIO, AGUA o GENERICO.',
  })
  verticalType?: CobrosVertical;

  @IsOptional()
  @IsString()
  @MaxLength(180)
  receiptTitle?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  receiptAddress?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  receiptPhone?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  receiptTaxId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  @Matches(/^[A-Za-z0-9-]{1,10}$/, {
    message: 'El prefijo de recibo debe tener entre 1 y 10 caracteres alfanuméricos o guion.',
  })
  receiptPrefix?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  receiptFooter?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(10)
  @Matches(/^[A-Za-z0-9-]{1,10}$/, {
    message: 'El prefijo de código debe tener entre 1 y 10 caracteres alfanuméricos o guion.',
  })
  studentPrefix?: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => CobrosUnitPolicyOverridesDto)
  policyOverrides?: CobrosUnitPolicyOverridesDto | null;

  @IsOptional()
  @IsBoolean()
  isDefault?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(0)
  sortOrder?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}
