import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { SanitizeText } from '../../../common/decorators/sanitize-text.decorator';
import {
  COBROS_CURRENCIES,
  COBROS_DISBURSEMENT_DOC_TYPES,
  COBROS_DISBURSEMENT_STATUSES,
  COBROS_EXPENSE_METHODS,
  CobrosCurrency,
  CobrosDisbursementDocType,
  CobrosDisbursementStatus,
  CobrosExpenseMethod,
} from '../../../common/utils/cobros.util';

export class CobrosSignatureItemDto {
  @SanitizeText()
  @IsString({ message: 'El cargo de la firma es obligatorio.' })
  @IsNotEmpty({ message: 'El cargo de la firma es obligatorio.' })
  @MaxLength(80, { message: 'El cargo no puede superar 80 caracteres.' })
  role: string;

  @SanitizeText()
  @IsString({ message: 'El nombre de la firma es obligatorio.' })
  @IsNotEmpty({ message: 'El nombre de la firma es obligatorio.' })
  @MaxLength(120, { message: 'El nombre no puede superar 120 caracteres.' })
  name: string;
}

export class UpdateCobrosDisbursementConfigDto {
  @IsOptional()
  @IsBoolean()
  requireAuthorization?: boolean;

  @IsOptional()
  @IsBoolean()
  requireFundsReceived?: boolean;

  @IsOptional()
  @IsBoolean()
  allowSelfAuthorize?: boolean;

  @IsOptional()
  @IsArray({ message: 'Las firmas deben enviarse como una lista.' })
  @ArrayMaxSize(4, { message: 'Podés configurar hasta 4 firmas como máximo.' })
  @ValidateNested({ each: true })
  @Type(() => CobrosSignatureItemDto)
  signatures?: CobrosSignatureItemDto[];
}

export class UpsertCobrosDisbursementSequenceDto {
  @IsOptional()
  @IsString()
  unitId?: string | null;

  @IsIn(COBROS_DISBURSEMENT_DOC_TYPES, {
    message: 'El tipo de documento debe ser AUTHORIZATION, VOUCHER o WITHHOLDING_CERTIFICATE.',
  })
  docType: CobrosDisbursementDocType;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(20, { message: 'El prefijo no puede superar 20 caracteres.' })
  prefix?: string;

  @Type(() => Number)
  @IsInt({ message: 'El número inicial debe ser un entero.' })
  @Min(1, { message: 'El número inicial debe ser al menos 1.' })
  @Max(99999999, { message: 'El número inicial es demasiado grande.' })
  nextNumber: number;
}

export class CreateCobrosWithholdingTypeDto {
  @SanitizeText()
  @IsString({ message: 'El nombre de la retención es obligatorio.' })
  @IsNotEmpty({ message: 'El nombre de la retención es obligatorio.' })
  @MaxLength(120)
  name: string;

  @Type(() => Number)
  @IsNumber({}, { message: 'El porcentaje debe ser un número.' })
  @Min(0.01, { message: 'El porcentaje debe ser mayor a 0.' })
  @Max(100, { message: 'El porcentaje no puede superar 100.' })
  ratePct: number;

  @SanitizeText()
  @IsString({ message: 'Indicá a quién se entrega la retención.' })
  @IsNotEmpty({ message: 'Indicá a quién se entrega la retención.' })
  @MaxLength(120)
  entityName: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'El monto mínimo debe ser un número.' })
  @Min(0, { message: 'El monto mínimo no puede ser negativo.' })
  minAmount?: number | null;
}

export class UpdateCobrosWithholdingTypeDto {
  @IsOptional()
  @SanitizeText()
  @IsString()
  @IsNotEmpty({ message: 'El nombre no puede estar vacío.' })
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'El porcentaje debe ser un número.' })
  @Min(0.01, { message: 'El porcentaje debe ser mayor a 0.' })
  @Max(100, { message: 'El porcentaje no puede superar 100.' })
  ratePct?: number;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @IsNotEmpty({ message: 'Indicá a quién se entrega la retención.' })
  @MaxLength(120)
  entityName?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'El monto mínimo debe ser un número.' })
  @Min(0, { message: 'El monto mínimo no puede ser negativo.' })
  minAmount?: number | null;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class ListCobrosWithholdingTypesQueryDto {
  @IsOptional()
  @IsIn(['true', 'false'])
  isActive?: string;
}

export class CreateCobrosBeneficiaryDto {
  @SanitizeText()
  @IsString({ message: 'El nombre del beneficiario es obligatorio.' })
  @IsNotEmpty({ message: 'El nombre del beneficiario es obligatorio.' })
  @MaxLength(160)
  name: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(40)
  taxId?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(40)
  phone?: string | null;

  @IsOptional()
  @IsString()
  defaultCategoryId?: string | null;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  defaultWithholdingTypeIds?: string[];

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(1000)
  notes?: string | null;
}

export class UpdateCobrosBeneficiaryDto {
  @IsOptional()
  @SanitizeText()
  @IsString()
  @IsNotEmpty({ message: 'El nombre del beneficiario no puede estar vacío.' })
  @MaxLength(160)
  name?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(40)
  taxId?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(40)
  phone?: string | null;

  @IsOptional()
  @IsString()
  defaultCategoryId?: string | null;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  defaultWithholdingTypeIds?: string[];

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(1000)
  notes?: string | null;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class ListCobrosBeneficiariesQueryDto {
  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  isActive?: string;
}

// ─── Etapa 2: Egresos, retenciones y entregas ───

export class CreateCobrosDisbursementDto {
  @IsOptional()
  @IsString()
  unitId?: string | null;

  @IsOptional()
  @IsBoolean()
  general?: boolean;

  @IsOptional()
  @IsString()
  beneficiaryId?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(160)
  beneficiaryName?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(40)
  beneficiaryTaxId?: string | null;

  @IsOptional()
  @IsString()
  categoryId?: string;

  @SanitizeText()
  @IsString({ message: 'El concepto del egreso es obligatorio.' })
  @IsNotEmpty({ message: 'El concepto del egreso es obligatorio.' })
  @MaxLength(300)
  concept: string;

  @IsOptional()
  @IsString()
  date?: string;

  @IsOptional()
  @IsIn(COBROS_CURRENCIES, { message: 'La moneda debe ser NIO o USD.' })
  currency?: CobrosCurrency;

  @Type(() => Number)
  @IsNumber({}, { message: 'El monto bruto debe ser un número.' })
  @Min(0.01, { message: 'El monto bruto debe ser mayor a cero.' })
  grossAmount: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'La base de retención debe ser un número.' })
  @Min(0, { message: 'La base de retención no puede ser negativa.' })
  withholdingBase?: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  withholdingTypeIds?: string[];

  @IsOptional()
  @IsIn(COBROS_EXPENSE_METHODS, {
    message: 'El método debe ser CASH, TRANSFER u OTHER.',
  })
  method?: CobrosExpenseMethod;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(120)
  reference?: string | null;

  @IsOptional()
  @IsBoolean()
  fromCashRegister?: boolean;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(1000)
  notes?: string | null;
}

export class UpdateCobrosDisbursementDto {
  @IsOptional()
  @IsString()
  unitId?: string | null;

  @IsOptional()
  @IsBoolean()
  general?: boolean;

  @IsOptional()
  @IsString()
  beneficiaryId?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(160)
  beneficiaryName?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(40)
  beneficiaryTaxId?: string | null;

  @IsOptional()
  @IsString()
  categoryId?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @IsNotEmpty({ message: 'El concepto no puede estar vacío.' })
  @MaxLength(300)
  concept?: string;

  @IsOptional()
  @IsString()
  date?: string;

  @IsOptional()
  @IsIn(COBROS_CURRENCIES, { message: 'La moneda debe ser NIO o USD.' })
  currency?: CobrosCurrency;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'El monto bruto debe ser un número.' })
  @Min(0.01, { message: 'El monto bruto debe ser mayor a cero.' })
  grossAmount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'La base de retención debe ser un número.' })
  @Min(0, { message: 'La base de retención no puede ser negativa.' })
  withholdingBase?: number;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  withholdingTypeIds?: string[];

  @IsOptional()
  @IsIn(COBROS_EXPENSE_METHODS, {
    message: 'El método debe ser CASH, TRANSFER u OTHER.',
  })
  method?: CobrosExpenseMethod;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(120)
  reference?: string | null;

  @IsOptional()
  @IsBoolean()
  fromCashRegister?: boolean;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(1000)
  notes?: string | null;
}

export class ReceiveFundsCobrosDisbursementDto {
  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(500)
  note?: string | null;
}

export class PayCobrosDisbursementDto {
  @IsOptional()
  @IsIn(COBROS_EXPENSE_METHODS, {
    message: 'El método debe ser CASH, TRANSFER u OTHER.',
  })
  method?: CobrosExpenseMethod;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(120)
  reference?: string | null;

  @IsOptional()
  @IsBoolean()
  fromCashRegister?: boolean;

  @IsOptional()
  @IsString()
  date?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  clientRequestId?: string;
}

export class VoidCobrosDisbursementDto {
  @SanitizeText()
  @IsString({ message: 'El motivo de anulación es obligatorio.' })
  @IsNotEmpty({ message: 'El motivo de anulación es obligatorio.' })
  @MaxLength(500)
  reason: string;
}

export class ListCobrosDisbursementsQueryDto {
  @IsOptional()
  @IsString()
  from?: string;

  @IsOptional()
  @IsString()
  to?: string;

  @IsOptional()
  @IsString()
  unitId?: string;

  @IsOptional()
  @IsString()
  categoryId?: string;

  @IsOptional()
  @IsString()
  beneficiaryId?: string;

  @IsOptional()
  @IsIn(COBROS_DISBURSEMENT_STATUSES)
  status?: CobrosDisbursementStatus;

  @IsOptional()
  @IsIn(COBROS_EXPENSE_METHODS)
  method?: CobrosExpenseMethod;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class ListPendingWithholdingsQueryDto {
  @IsOptional()
  @IsString()
  entityName?: string;

  @IsOptional()
  @IsString()
  from?: string;

  @IsOptional()
  @IsString()
  to?: string;

  @IsOptional()
  @IsString()
  unitId?: string;

  @IsOptional()
  @IsIn(['PENDING', 'REMITTED', 'VOIDED', 'ALL'])
  status?: string;
}

export class CreateCobrosWithholdingRemittanceDto {
  @IsArray({ message: 'Elegí al menos una retención pendiente.' })
  @ArrayMinSize(1, { message: 'Elegí al menos una retención pendiente.' })
  @IsString({ each: true })
  withholdingIds: string[];

  @IsOptional()
  @IsString()
  date?: string;

  @IsIn(COBROS_EXPENSE_METHODS, {
    message: 'El método debe ser CASH, TRANSFER u OTHER.',
  })
  method: CobrosExpenseMethod;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(120)
  reference?: string | null;

  @IsOptional()
  @IsBoolean()
  fromCashRegister?: boolean;

  @IsOptional()
  @IsString()
  unitId?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(1000)
  notes?: string | null;
}

export class ListCobrosWithholdingRemittancesQueryDto {
  @IsOptional()
  @IsString()
  entityName?: string;

  @IsOptional()
  @IsString()
  from?: string;

  @IsOptional()
  @IsString()
  to?: string;

  @IsOptional()
  @IsIn(['ACTIVE', 'VOIDED'])
  status?: string;
}

// ─── Etapa 3: Pagos recurrentes y reportes ───

export class CreateCobrosRecurringDisbursementDto {
  @IsOptional()
  @IsString()
  unitId?: string | null;

  @IsOptional()
  @IsBoolean()
  general?: boolean;

  @IsOptional()
  @IsString()
  beneficiaryId?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(160)
  beneficiaryName?: string;

  @IsOptional()
  @IsString()
  categoryId?: string;

  @SanitizeText()
  @IsString({ message: 'El concepto es obligatorio.' })
  @IsNotEmpty({ message: 'El concepto es obligatorio.' })
  @MaxLength(300)
  concept: string;

  @IsOptional()
  @IsIn(COBROS_CURRENCIES)
  currency?: CobrosCurrency;

  @Type(() => Number)
  @IsNumber()
  @Min(0.01)
  grossAmount: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  withholdingBase?: number | null;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  withholdingTypeIds?: string[];

  @IsOptional()
  @IsIn(COBROS_EXPENSE_METHODS)
  method?: CobrosExpenseMethod;

  @IsOptional()
  @IsBoolean()
  fromCashRegister?: boolean;

  @IsIn(['MONTHLY', 'BIWEEKLY'], {
    message: 'La frecuencia debe ser MONTHLY (mensual) o BIWEEKLY (quincenal).',
  })
  frequency: 'MONTHLY' | 'BIWEEKLY';

  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(31)
  dayOfMonth: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(31)
  secondDayOfMonth?: number | null;
}

export class UpdateCobrosRecurringDisbursementDto {
  @IsOptional()
  @IsString()
  unitId?: string | null;

  @IsOptional()
  @IsBoolean()
  general?: boolean;

  @IsOptional()
  @IsString()
  beneficiaryId?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(160)
  beneficiaryName?: string;

  @IsOptional()
  @IsString()
  categoryId?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(300)
  concept?: string;

  @IsOptional()
  @IsIn(COBROS_CURRENCIES)
  currency?: CobrosCurrency;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.01)
  grossAmount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  withholdingBase?: number | null;

  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  withholdingTypeIds?: string[];

  @IsOptional()
  @IsIn(COBROS_EXPENSE_METHODS)
  method?: CobrosExpenseMethod;

  @IsOptional()
  @IsBoolean()
  fromCashRegister?: boolean;

  @IsOptional()
  @IsIn(['MONTHLY', 'BIWEEKLY'])
  frequency?: 'MONTHLY' | 'BIWEEKLY';

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(31)
  dayOfMonth?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(31)
  secondDayOfMonth?: number | null;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class GenerateRecurringDisbursementsDto {
  @IsOptional()
  @IsString()
  date?: string; // YYYY-MM-DD (Managua), default hoy
}

export class CobrosDisbursementsReportQueryDto {
  @IsOptional()
  @IsString()
  from?: string;

  @IsOptional()
  @IsString()
  to?: string;

  @IsOptional()
  @IsString()
  unitId?: string;

  @IsOptional()
  @IsIn(['json', 'csv'])
  format?: 'json' | 'csv';
}
