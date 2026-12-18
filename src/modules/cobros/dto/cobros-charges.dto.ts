import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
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
} from 'class-validator';
import {
  COBROS_CHARGE_STATUSES,
  COBROS_PLAN_CATEGORIES,
  CobrosChargeStatus,
  CobrosPlanCategory,
} from '../../../common/utils/cobros.util';

export class GenerateMonthlyChargesDto {
  @IsString({ message: 'El período debe ser texto con formato YYYY-MM.' })
  @Matches(/^\d{4}-(0[1-9]|1[0-2])$/, {
    message: 'El período debe tener formato YYYY-MM (por ejemplo, 2026-03).',
  })
  period: string;

  @IsOptional()
  @IsUUID('4', { message: 'El identificador de unidad no es válido.' })
  unitId?: string;
}

export class GenerateEnrollmentChargesDto {
  @Type(() => Number)
  @IsInt({ message: 'El año lectivo debe ser un número entero.' })
  @Min(2000, { message: 'El año lectivo mínimo es 2000.' })
  @Max(2100, { message: 'El año lectivo máximo es 2100.' })
  academicYear: number;

  @IsOptional()
  @IsUUID('4', { message: 'El identificador de unidad no es válido.' })
  unitId?: string;
}

export class CreateExtraChargeDto {
  @IsString({ message: 'El concepto debe ser texto.' })
  @MinLength(1, { message: 'El concepto del cargo es obligatorio.' })
  @MaxLength(200, { message: 'El concepto no puede superar 200 caracteres.' })
  concept: string;

  @Type(() => Number)
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'El monto debe ser un número con hasta 2 decimales.' },
  )
  @Min(0.01, { message: 'El monto del cargo debe ser mayor a 0.' })
  amount: number;

  @IsString({ message: 'La fecha de vencimiento debe tener formato YYYY-MM-DD.' })
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'La fecha de vencimiento debe tener formato YYYY-MM-DD.',
  })
  dueDate: string;

  @IsBoolean({ message: 'appliesLateFee debe ser verdadero o falso.' })
  appliesLateFee: boolean;

  @IsOptional()
  @IsArray({ message: 'studentIds debe ser una lista de identificadores.' })
  @ArrayMaxSize(1000, { message: 'No podés incluir más de 1000 alumnos por solicitud.' })
  @IsUUID('4', { each: true, message: 'Cada identificador de alumno debe ser un UUID válido.' })
  studentIds?: string[];

  @IsOptional()
  @IsArray({ message: 'groupIds debe ser una lista de identificadores.' })
  @ArrayMaxSize(100, { message: 'No podés incluir más de 100 grados por solicitud.' })
  @IsUUID('4', { each: true, message: 'Cada identificador de grado debe ser un UUID válido.' })
  groupIds?: string[];
}

export class WaiveLateFeeDto {
  @IsOptional()
  @Type(() => Number)
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'El monto a exonerar debe ser un número con hasta 2 decimales.' },
  )
  @Min(0.01, { message: 'El monto a exonerar debe ser mayor a 0.' })
  amount?: number;

  @IsString({ message: 'El motivo de exoneración debe ser texto.' })
  @MinLength(1, { message: 'El motivo de exoneración es obligatorio.' })
  @MaxLength(500, { message: 'El motivo no puede superar 500 caracteres.' })
  reason: string;
}

export class VoidChargeDto {
  @IsString({ message: 'El motivo de anulación debe ser texto.' })
  @MinLength(1, { message: 'El motivo de anulación es obligatorio.' })
  @MaxLength(500, { message: 'El motivo no puede superar 500 caracteres.' })
  reason: string;
}

export class ListCobrosChargesQueryDto {
  @IsOptional()
  @IsString()
  businessId?: string;

  @IsOptional()
  @IsUUID('4', { message: 'El identificador de unidad no es válido.' })
  unitId?: string;

  @IsOptional()
  @IsUUID('4', { message: 'El identificador de alumno no es válido.' })
  studentId?: string;

  @IsOptional()
  @IsUUID('4', { message: 'El identificador de grado no es válido.' })
  groupId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  section?: string;

  @IsOptional()
  @IsString()
  @MaxLength(64)
  period?: string;

  @IsOptional()
  @IsIn(COBROS_PLAN_CATEGORIES, {
    message: 'La categoría debe ser ENROLLMENT, TUITION u OTHER.',
  })
  category?: CobrosPlanCategory;

  @IsOptional()
  @IsIn(COBROS_CHARGE_STATUSES, {
    message: 'El estado debe ser PENDING, PARTIAL, PAID o VOIDED.',
  })
  status?: CobrosChargeStatus;

  @IsOptional()
  @IsIn(['true', 'false'], { message: 'overdue debe ser true o false.' })
  overdue?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'La fecha asOf debe tener formato YYYY-MM-DD.',
  })
  asOf?: string;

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

export class StudentStatementQueryDto {
  @IsOptional()
  @IsString()
  businessId?: string;

  @IsOptional()
  @IsUUID('4', { message: 'El identificador de unidad no es válido.' })
  unitId?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'La fecha asOf debe tener formato YYYY-MM-DD.',
  })
  asOf?: string;
}

export class RunDailyCobrosCronDto {
  @IsOptional()
  @IsUUID('4', { message: 'El businessId debe ser un UUID válido.' })
  businessId?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'La fecha debe tener formato YYYY-MM-DD.',
  })
  date?: string;
}
