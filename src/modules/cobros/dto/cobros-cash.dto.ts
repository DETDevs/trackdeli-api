import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';
import {
  COBROS_CASH_MOVEMENT_TYPES,
  COBROS_CURRENCIES,
  CobrosCashMovementType,
  CobrosCurrency,
} from '../../../common/utils/cobros.util';

export class OpenCobrosCashRegisterDto {
  @Type(() => Number)
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'El fondo inicial en córdobas debe ser un número con hasta 2 decimales.' },
  )
  @Min(0, { message: 'El fondo inicial en córdobas no puede ser negativo.' })
  openingCashNio: number;

  @Type(() => Number)
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'El fondo inicial en dólares debe ser un número con hasta 2 decimales.' },
  )
  @Min(0, { message: 'El fondo inicial en dólares no puede ser negativo.' })
  openingCashUsd: number;

  @IsOptional()
  @IsString({ message: 'El nombre del equipo debe ser texto.' })
  @MaxLength(120, { message: 'El nombre del equipo no puede superar 120 caracteres.' })
  deviceName?: string;
}

export class CreateCobrosCashMovementDto {
  @IsIn(COBROS_CASH_MOVEMENT_TYPES, {
    message: 'El tipo de movimiento debe ser IN o OUT.',
  })
  type: CobrosCashMovementType;

  @IsIn(COBROS_CURRENCIES, {
    message: 'La moneda debe ser NIO o USD.',
  })
  currency: CobrosCurrency;

  @Type(() => Number)
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'El monto debe ser un número con hasta 2 decimales.' },
  )
  @Min(0.01, { message: 'El monto del movimiento debe ser mayor a 0.' })
  amount: number;

  @IsString({ message: 'El motivo debe ser texto.' })
  @MinLength(1, { message: 'El motivo del movimiento es obligatorio.' })
  @MaxLength(500, { message: 'El motivo no puede superar 500 caracteres.' })
  reason: string;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsUUID('4', { message: 'El identificador de unidad no es válido.' })
  unitId?: string | null;

  @IsOptional()
  @IsBoolean({ message: 'general debe ser verdadero o falso.' })
  general?: boolean;
}

export class CloseCobrosCashRegisterDto {
  @Type(() => Number)
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'El efectivo contado en córdobas debe ser un número con hasta 2 decimales.' },
  )
  @Min(0, { message: 'El efectivo contado en córdobas no puede ser negativo.' })
  closingCashNio: number;

  @Type(() => Number)
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'El efectivo contado en dólares debe ser un número con hasta 2 decimales.' },
  )
  @Min(0, { message: 'El efectivo contado en dólares no puede ser negativo.' })
  closingCashUsd: number;

  @IsOptional()
  @IsString({ message: 'Las notas de cierre deben ser texto.' })
  @MaxLength(1000, { message: 'Las notas de cierre no pueden superar 1000 caracteres.' })
  closingNotes?: string;
}

export class ListCobrosCashRegistersQueryDto {
  @IsOptional()
  @IsString()
  businessId?: string;

  @IsOptional()
  @IsIn(['OPEN', 'CLOSED'], { message: 'El estado debe ser OPEN o CLOSED.' })
  status?: 'OPEN' | 'CLOSED';

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'La página debe ser un número entero.' })
  @Min(1, { message: 'La página mínima es 1.' })
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'El límite debe ser un número entero.' })
  @Min(1, { message: 'El límite mínimo es 1.' })
  @Max(100, { message: 'El límite máximo es 100.' })
  limit?: number;
}
