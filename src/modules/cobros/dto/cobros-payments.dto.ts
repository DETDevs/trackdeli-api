import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import {
  COBROS_EXCESS_TARGETS,
  COBROS_PAYMENT_METHODS,
  COBROS_PAYMENT_STATUSES,
  CobrosExcessTarget,
  CobrosPaymentMethod,
  CobrosPaymentStatus,
} from '../../../common/utils/cobros.util';

export class CobrosPaymentChargeItemDto {
  @IsUUID('4', { message: 'El identificador de cargo debe ser un UUID válido.' })
  chargeId: string;

  /**
   * Monto a abonar a este cargo (solo si `allowPartialPayments` está activo en Políticas).
   * Si se omite, se cobra el saldo completo pendiente del cargo (capital + mora).
   */
  @IsOptional()
  @Type(() => Number)
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'El monto por cargo debe ser un número con hasta 2 decimales.' },
  )
  @Min(0.01, { message: 'El monto a aplicar por cargo debe ser mayor a 0.' })
  amount?: number;

  /**
   * Opcional: saldo que el cliente vio en pantalla para este cargo.
   * Si el servidor recalcula un saldo distinto (ej. subió mora tras medianoche), responde 409 COBROS_BALANCE_CHANGED.
   */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  expectedAmount?: number;
}

export class CobrosPaymentTenderItemDto {
  @IsIn(COBROS_PAYMENT_METHODS, {
    message: 'El método de pago debe ser CASH_NIO, CASH_USD o TRANSFER.',
  })
  method: CobrosPaymentMethod;

  @Type(() => Number)
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'El monto recibido debe ser un número con hasta 2 decimales.' },
  )
  @Min(0.01, { message: 'El monto de cada método de pago debe ser mayor a 0.' })
  amount: number;

  @IsOptional()
  @IsString({ message: 'La referencia debe ser texto.' })
  @MaxLength(120, { message: 'La referencia no puede superar 120 caracteres.' })
  reference?: string;
}

export class CreateCobrosPaymentDto {
  @IsString({ message: 'clientRequestId debe ser texto.' })
  @MinLength(4, { message: 'clientRequestId es obligatorio (mínimo 4 caracteres).' })
  @MaxLength(120, { message: 'clientRequestId no puede superar 120 caracteres.' })
  clientRequestId: string;

  @IsUUID('4', { message: 'El identificador de alumno debe ser un UUID válido.' })
  studentId: string;

  @IsArray({ message: 'charges debe ser una lista de cargos.' })
  @ArrayMinSize(1, { message: 'Debés incluir al menos un cargo para cobrar.' })
  @ArrayMaxSize(100, { message: 'No podés cobrar más de 100 cargos en un solo recibo.' })
  @ValidateNested({ each: true })
  @Type(() => CobrosPaymentChargeItemDto)
  charges: CobrosPaymentChargeItemDto[];

  @IsOptional()
  @IsArray({ message: 'tenders debe ser una lista de métodos de pago.' })
  @ArrayMaxSize(20, { message: 'Máximo 20 líneas de pago por recibo.' })
  @ValidateNested({ each: true })
  @Type(() => CobrosPaymentTenderItemDto)
  tenders?: CobrosPaymentTenderItemDto[];

  @IsOptional()
  @IsBoolean({ message: 'useCreditBalance debe ser verdadero o falso.' })
  useCreditBalance?: boolean;

  @IsOptional()
  @IsIn(COBROS_EXCESS_TARGETS, {
    message: 'excessTo debe ser CHANGE o CREDIT.',
  })
  excessTo?: CobrosExcessTarget;

  /**
   * Opcional: total en córdobas que el cliente esperaba cobrar.
   * Si difiere del total recalculado por el servidor (ej. cambió mora o hubo otro pago), responde 409 COBROS_BALANCE_CHANGED.
   */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 })
  @Min(0)
  expectedTotalNio?: number;

  @IsOptional()
  @IsString({ message: 'Las notas deben ser texto.' })
  @MaxLength(500, { message: 'Las notas no pueden superar 500 caracteres.' })
  notes?: string;
}

export class VoidCobrosPaymentDto {
  @IsString({ message: 'El motivo de anulación debe ser texto.' })
  @MinLength(1, { message: 'El motivo de anulación es obligatorio.' })
  @MaxLength(500, { message: 'El motivo no puede superar 500 caracteres.' })
  reason: string;
}

export class ListCobrosPaymentsQueryDto {
  @IsOptional()
  @IsString()
  businessId?: string;

  @IsOptional()
  @IsUUID('4', { message: 'unitId debe ser un UUID válido.' })
  unitId?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'from debe tener formato YYYY-MM-DD.' })
  from?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, { message: 'to debe tener formato YYYY-MM-DD.' })
  to?: string;

  @IsOptional()
  @IsUUID('4', { message: 'studentId debe ser un UUID válido.' })
  studentId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  receivedById?: string;

  @IsOptional()
  @IsIn(COBROS_PAYMENT_METHODS, {
    message: 'method debe ser CASH_NIO, CASH_USD o TRANSFER.',
  })
  method?: CobrosPaymentMethod;

  @IsOptional()
  @IsIn(COBROS_PAYMENT_STATUSES, {
    message: 'status debe ser COMPLETED o VOIDED.',
  })
  status?: CobrosPaymentStatus;

  @IsOptional()
  @IsUUID('4', { message: 'registerId debe ser un UUID válido.' })
  registerId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'La página debe ser un número entero.' })
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'El límite debe ser un número entero.' })
  @Min(1)
  @Max(100)
  limit?: number;
}
