import {
  IsArray,
  IsBoolean,
  IsBooleanString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { Type } from 'class-transformer';
import { SanitizeText } from '../../../common/decorators/sanitize-text.decorator';
import {
  COBROS_PLAN_CATEGORIES,
  COBROS_PLAN_FREQUENCIES,
  CobrosPlanCategory,
  CobrosPlanFrequency,
} from '../../../common/utils/cobros.util';

export class CreateCobrosPlanDto {
  @IsNotEmpty({ message: 'El nombre del plan de cobro es obligatorio.' })
  @SanitizeText()
  @IsString()
  @MaxLength(150, { message: 'El nombre del plan no puede superar los 150 caracteres.' })
  name: string;

  @Type(() => Number)
  @IsInt({ message: 'El año lectivo debe ser un número entero.' })
  @Min(2000, { message: 'El año lectivo debe estar entre 2000 y 2100.' })
  @Max(2100, { message: 'El año lectivo debe estar entre 2000 y 2100.' })
  academicYear: number;

  @IsIn(COBROS_PLAN_CATEGORIES, {
    message: 'La categoría del plan debe ser ENROLLMENT, TUITION o OTHER.',
  })
  category: CobrosPlanCategory;

  @Type(() => Number)
  @IsNumber({}, { message: 'El monto debe ser numérico.' })
  @Min(0.01, { message: 'El monto del plan debe ser mayor a 0.' })
  amount: number;

  @IsIn(COBROS_PLAN_FREQUENCIES, {
    message: 'La frecuencia del plan debe ser MONTHLY o ONCE.',
  })
  frequency: CobrosPlanFrequency;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsInt({ message: 'El día de vencimiento debe ser un número entero.' })
  @Min(1, { message: 'El día de vencimiento debe estar entre 1 y 31.' })
  @Max(31, { message: 'El día de vencimiento debe estar entre 1 y 31.' })
  dueDay?: number | null;

  @IsOptional()
  @IsArray({ message: 'activeMonths debe ser un arreglo de meses (1 a 12).' })
  @Type(() => Number)
  @IsInt({ each: true, message: 'Cada mes en activeMonths debe ser un número entero.' })
  @Min(1, { each: true, message: 'Cada mes en activeMonths debe estar entre 1 y 12.' })
  @Max(12, { each: true, message: 'Cada mes en activeMonths debe estar entre 1 y 12.' })
  activeMonths?: number[];

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'La fecha de vencimiento debe enviarse en formato YYYY-MM-DD.' })
  dueDate?: string | null;

  @IsOptional()
  @IsArray({ message: 'groupIds debe ser un arreglo de identificadores de grados.' })
  @IsString({ each: true })
  groupIds?: string[];

  @IsOptional()
  @IsUUID('4', { message: 'El identificador de unidad no es válido.' })
  unitId?: string;
}

export class UpdateCobrosPlanDto {
  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(150, { message: 'El nombre del plan no puede superar los 150 caracteres.' })
  name?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'El año lectivo debe ser un número entero.' })
  @Min(2000, { message: 'El año lectivo debe estar entre 2000 y 2100.' })
  @Max(2100, { message: 'El año lectivo debe estar entre 2000 y 2100.' })
  academicYear?: number;

  @IsOptional()
  @IsIn(COBROS_PLAN_CATEGORIES, {
    message: 'La categoría del plan debe ser ENROLLMENT, TUITION o OTHER.',
  })
  category?: CobrosPlanCategory;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'El monto debe ser numérico.' })
  @Min(0.01, { message: 'El monto del plan debe ser mayor a 0.' })
  amount?: number;

  @IsOptional()
  @IsIn(COBROS_PLAN_FREQUENCIES, {
    message: 'La frecuencia del plan debe ser MONTHLY o ONCE.',
  })
  frequency?: CobrosPlanFrequency;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsInt({ message: 'El día de vencimiento debe ser un número entero.' })
  @Min(1, { message: 'El día de vencimiento debe estar entre 1 y 31.' })
  @Max(31, { message: 'El día de vencimiento debe estar entre 1 y 31.' })
  dueDay?: number | null;

  @IsOptional()
  @IsArray({ message: 'activeMonths debe ser un arreglo de meses (1 a 12).' })
  @Type(() => Number)
  @IsInt({ each: true, message: 'Cada mes en activeMonths debe ser un número entero.' })
  @Min(1, { each: true, message: 'Cada mes en activeMonths debe estar entre 1 y 12.' })
  @Max(12, { each: true, message: 'Cada mes en activeMonths debe estar entre 1 y 12.' })
  activeMonths?: number[];

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'La fecha de vencimiento debe enviarse en formato YYYY-MM-DD.' })
  dueDate?: string | null;

  @IsOptional()
  @IsArray({ message: 'groupIds debe ser un arreglo de identificadores de grados.' })
  @IsString({ each: true })
  groupIds?: string[];

  @IsOptional()
  @IsBoolean({ message: 'isActive debe ser verdadero o falso.' })
  isActive?: boolean;
}

export class ListCobrosPlansQueryDto {
  @IsOptional()
  @IsString()
  businessId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  academicYear?: number;

  @IsOptional()
  @IsIn(COBROS_PLAN_CATEGORIES)
  category?: CobrosPlanCategory;

  @IsOptional()
  @IsIn(COBROS_PLAN_FREQUENCIES)
  frequency?: CobrosPlanFrequency;

  @IsOptional()
  @IsString()
  groupId?: string;

  @IsOptional()
  @IsBooleanString()
  isActive?: string;

  @IsOptional()
  @IsUUID('4', { message: 'El identificador de unidad no es válido.' })
  unitId?: string;
}

export class CopyCobrosPlansYearDto {
  @Type(() => Number)
  @IsInt({ message: 'fromYear debe ser un año entero válido.' })
  @Min(2000, { message: 'fromYear debe estar entre 2000 y 2100.' })
  @Max(2100, { message: 'fromYear debe estar entre 2000 y 2100.' })
  fromYear: number;

  @Type(() => Number)
  @IsInt({ message: 'toYear debe ser un año entero válido.' })
  @Min(2000, { message: 'toYear debe estar entre 2000 y 2100.' })
  @Max(2100, { message: 'toYear debe estar entre 2000 y 2100.' })
  toYear: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'adjustPercent debe ser un número.' })
  @Min(-90, { message: 'adjustPercent no puede ser menor a -90 %.' })
  @Max(500, { message: 'adjustPercent no puede ser mayor a 500 %.' })
  adjustPercent?: number;

  @IsOptional()
  @IsUUID('4', { message: 'El identificador de unidad no es válido.' })
  unitId?: string;
}
