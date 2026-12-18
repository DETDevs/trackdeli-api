import { Type } from 'class-transformer';
import {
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
  ValidateIf,
} from 'class-validator';
import {
  COBROS_CURRENCIES,
  COBROS_EXPENSE_METHODS,
  COBROS_EXPENSE_STATUSES,
  CobrosCurrency,
  CobrosExpenseMethod,
  CobrosExpenseStatus,
} from '../../../common/utils/cobros.util';

export class CreateCobrosExpenseCategoryDto {
  @IsString({ message: 'El nombre de la categoría debe ser texto.' })
  @MinLength(1, { message: 'El nombre de la categoría es obligatorio.' })
  @MaxLength(100, { message: 'El nombre de la categoría no puede superar 100 caracteres.' })
  name: string;
}

export class UpdateCobrosExpenseCategoryDto {
  @IsOptional()
  @IsString({ message: 'El nombre de la categoría debe ser texto.' })
  @MinLength(1, { message: 'El nombre de la categoría no puede estar vacío.' })
  @MaxLength(100, { message: 'El nombre de la categoría no puede superar 100 caracteres.' })
  name?: string;

  @IsOptional()
  @IsBoolean({ message: 'isActive debe ser verdadero o falso.' })
  isActive?: boolean;
}

export class ListCobrosExpenseCategoriesQueryDto {
  @IsOptional()
  @IsString()
  businessId?: string;

  @IsOptional()
  @IsIn(['true', 'false'])
  isActive?: string;
}

export class CreateCobrosExpenseDto {
  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'La fecha del gasto debe tener formato YYYY-MM-DD.',
  })
  date?: string;

  @IsUUID('4', { message: 'El identificador de categoría no es válido.' })
  categoryId: string;

  @IsString({ message: 'La descripción del gasto debe ser texto.' })
  @MinLength(1, { message: 'La descripción del gasto es obligatoria.' })
  @MaxLength(300, { message: 'La descripción no puede superar 300 caracteres.' })
  description: string;

  @Type(() => Number)
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'El monto debe ser un número con hasta 2 decimales.' },
  )
  @Min(0.01, { message: 'El monto del gasto debe ser mayor a 0.' })
  amount: number;

  @IsOptional()
  @IsIn(COBROS_CURRENCIES, { message: 'La moneda debe ser NIO o USD.' })
  currency?: CobrosCurrency;

  @IsIn(COBROS_EXPENSE_METHODS, {
    message: 'El método de pago debe ser CASH, TRANSFER u OTHER.',
  })
  method: CobrosExpenseMethod;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'La referencia debe ser texto.' })
  @MaxLength(120, { message: 'La referencia no puede superar 120 caracteres.' })
  reference?: string | null;

  @IsOptional()
  @IsBoolean({ message: 'fromCashRegister debe ser verdadero o falso.' })
  fromCashRegister?: boolean;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsUUID('4', { message: 'El identificador de unidad no es válido.' })
  unitId?: string | null;

  @IsOptional()
  @IsBoolean({ message: 'general debe ser verdadero o falso.' })
  general?: boolean;
}

export class VoidCobrosExpenseDto {
  @IsString({ message: 'El motivo de anulación debe ser texto.' })
  @MinLength(1, { message: 'El motivo de anulación es obligatorio.' })
  @MaxLength(500, { message: 'El motivo no puede superar 500 caracteres.' })
  reason: string;
}

export class ListCobrosExpensesQueryDto {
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
  @IsUUID('4', { message: 'categoryId debe ser un UUID válido.' })
  categoryId?: string;

  @IsOptional()
  @IsIn(COBROS_EXPENSE_METHODS, {
    message: 'method debe ser CASH, TRANSFER u OTHER.',
  })
  method?: CobrosExpenseMethod;

  @IsOptional()
  @IsIn(COBROS_CURRENCIES, { message: 'currency debe ser NIO o USD.' })
  currency?: CobrosCurrency;

  @IsOptional()
  @IsIn(COBROS_EXPENSE_STATUSES, { message: 'status debe ser ACTIVE o VOIDED.' })
  status?: CobrosExpenseStatus;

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
