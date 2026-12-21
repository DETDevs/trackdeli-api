import { Transform, Type } from 'class-transformer';
import {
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
  COBROS_ACCOUNT_STATUSES,
  COBROS_SCHOLARSHIP_TYPES,
  COBROS_STUDENT_STATUSES,
  CobrosAccountStatus,
  CobrosScholarshipType,
  CobrosStudentStatus,
} from '../../../common/utils/cobros.util';

export class CreateCobrosStudentDto {
  @IsOptional()
  @IsString({ message: 'El código del alumno debe ser texto.' })
  @MaxLength(32, { message: 'El código del alumno no puede superar 32 caracteres.' })
  code?: string;

  @IsString({ message: 'El nombre completo del alumno debe ser texto.' })
  @MinLength(1, { message: 'El nombre completo del alumno es obligatorio.' })
  @MaxLength(160, { message: 'El nombre completo no puede superar 160 caracteres.' })
  fullName: string;

  @IsOptional()
  @IsUUID('4', { message: 'El identificador de unidad no es válido.' })
  unitId?: string;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== '')
  @IsUUID('4', { message: 'El identificador de grado no es válido.' })
  groupId?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'La sección debe ser texto.' })
  @MaxLength(20, { message: 'La sección no puede superar 20 caracteres.' })
  section?: string | null;

  /**
   * Familia existente. Si no se envía, se crea una familia nueva con tutorName y tutorPhone.
   */
  @IsOptional()
  @IsUUID('4', { message: 'El identificador de familia no es válido.' })
  familyId?: string;

  @IsOptional()
  @IsString({ message: 'El nombre del tutor debe ser texto.' })
  @MaxLength(150, { message: 'El nombre del tutor no puede superar 150 caracteres.' })
  tutorName?: string;

  @IsOptional()
  @IsString({ message: 'El teléfono del tutor debe ser texto.' })
  @MaxLength(40, { message: 'El teléfono del tutor no puede superar 40 caracteres.' })
  tutorPhone?: string;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'La cédula del tutor debe ser texto.' })
  @MaxLength(40, { message: 'La cédula del tutor no puede superar 40 caracteres.' })
  tutorIdNumber?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'Las notas de familia deben ser texto.' })
  @MaxLength(1000, { message: 'Las notas de familia no pueden superar 1000 caracteres.' })
  familyNotes?: string | null;

  @IsOptional()
  @IsIn(COBROS_STUDENT_STATUSES, {
    message: 'El estado debe ser ACTIVE, WITHDRAWN, GRADUATED o SUSPENDED.',
  })
  status?: CobrosStudentStatus;

  @IsOptional()
  @IsIn(COBROS_ACCOUNT_STATUSES, {
    message: 'accountStatus debe ser AL_DIA, EN_GRACIA o EN_MORA.',
  })
  accountStatus?: CobrosAccountStatus;

  /** Fecha de matrícula (YYYY-MM-DD o ISO). Si no se envía, usa la fecha actual. */
  @IsOptional()
  @IsString({ message: 'La fecha de matrícula debe ser una fecha válida (YYYY-MM-DD).' })
  enrolledAt?: string;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsIn(COBROS_SCHOLARSHIP_TYPES, {
    message: 'El tipo de beca debe ser PERCENT o FIXED.',
  })
  scholarshipType?: CobrosScholarshipType | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Transform(({ value }) => (value === null || value === undefined || value === '' ? value : Number(value)))
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'El valor de la beca debe ser un número con hasta 2 decimales.' },
  )
  @Min(0.01, { message: 'El valor de la beca debe ser mayor a 0.' })
  scholarshipValue?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'La nota de beca debe ser texto.' })
  @MaxLength(300, { message: 'La nota de beca no puede superar 300 caracteres.' })
  scholarshipNote?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'Las notas deben ser texto.' })
  @MaxLength(1000, { message: 'Las notas no pueden superar 1000 caracteres.' })
  notes?: string | null;
}

export class UpdateCobrosStudentDto {
  @IsOptional()
  @IsString({ message: 'El código del alumno debe ser texto.' })
  @MinLength(1, { message: 'El código del alumno no puede estar vacío.' })
  @MaxLength(32, { message: 'El código del alumno no puede superar 32 caracteres.' })
  code?: string;

  @IsOptional()
  @IsString({ message: 'El nombre completo del alumno debe ser texto.' })
  @MinLength(1, { message: 'El nombre completo del alumno no puede estar vacío.' })
  @MaxLength(160, { message: 'El nombre completo no puede superar 160 caracteres.' })
  fullName?: string;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== '')
  @IsUUID('4', { message: 'El identificador de grado no es válido.' })
  groupId?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'La sección debe ser texto.' })
  @MaxLength(20, { message: 'La sección no puede superar 20 caracteres.' })
  section?: string | null;

  @IsOptional()
  @IsUUID('4', { message: 'El identificador de familia no es válido.' })
  familyId?: string;

  @IsOptional()
  @IsIn(COBROS_STUDENT_STATUSES, {
    message: 'El estado debe ser ACTIVE, WITHDRAWN, GRADUATED o SUSPENDED.',
  })
  status?: CobrosStudentStatus;

  @IsOptional()
  @IsIn(COBROS_ACCOUNT_STATUSES, {
    message: 'accountStatus debe ser AL_DIA, EN_GRACIA o EN_MORA.',
  })
  accountStatus?: CobrosAccountStatus;

  @IsOptional()
  @IsString({ message: 'La fecha de matrícula debe ser una fecha válida (YYYY-MM-DD).' })
  enrolledAt?: string;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'La fecha de retiro debe ser una fecha válida (YYYY-MM-DD).' })
  withdrawnAt?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsIn(COBROS_SCHOLARSHIP_TYPES, {
    message: 'El tipo de beca debe ser PERCENT o FIXED.',
  })
  scholarshipType?: CobrosScholarshipType | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Transform(({ value }) => (value === null || value === undefined || value === '' ? value : Number(value)))
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'El valor de la beca debe ser un número con hasta 2 decimales.' },
  )
  @Min(0.01, { message: 'El valor de la beca debe ser mayor a 0.' })
  scholarshipValue?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'La nota de beca debe ser texto.' })
  @MaxLength(300, { message: 'La nota de beca no puede superar 300 caracteres.' })
  scholarshipNote?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'Las notas deben ser texto.' })
  @MaxLength(1000, { message: 'Las notas no pueden superar 1000 caracteres.' })
  notes?: string | null;
}

export class ListCobrosStudentsQueryDto {
  @IsOptional()
  @IsString()
  businessId?: string;

  @IsOptional()
  @IsUUID('4', { message: 'El identificador de unidad no es válido.' })
  unitId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120, { message: 'La búsqueda no puede superar 120 caracteres.' })
  q?: string;

  @IsOptional()
  @IsUUID('4', { message: 'El identificador de grado no es válido.' })
  groupId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  section?: string;

  @IsOptional()
  @IsIn(COBROS_STUDENT_STATUSES, {
    message: 'El estado debe ser ACTIVE, WITHDRAWN, GRADUATED o SUSPENDED.',
  })
  status?: CobrosStudentStatus;

  @IsOptional()
  @IsIn(COBROS_ACCOUNT_STATUSES, {
    message: 'accountStatus debe ser AL_DIA, EN_GRACIA o EN_MORA.',
  })
  accountStatus?: CobrosAccountStatus;

  @IsOptional()
  @IsUUID('4', { message: 'El identificador de familia no es válido.' })
  familyId?: string;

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
