import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import {
  COBROS_ACCOUNT_STATUSES,
  COBROS_IMPORT_MAX_ROWS,
  COBROS_STUDENT_STATUSES,
  CobrosAccountStatus,
  CobrosStudentStatus,
} from '../../../common/utils/cobros.util';

/**
 * Fila individual enviada por el desktop desde Excel.
 * Los campos se mantienen opcionales a nivel DTO para que la validación por fila
 * reporte todos los errores juntos en `dryRun: true` y `COBROS_IMPORT_HAS_ERRORS`
 * (sin abortar el payload completo antes de entrar al servicio).
 */
export class ImportCobrosStudentRowDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'rowNumber debe ser un número entero.' })
  @Min(1, { message: 'rowNumber debe ser mayor o igual a 1.' })
  rowNumber?: number;

  @IsOptional()
  code?: string | number | null;

  @IsOptional()
  fullName?: string | null;

  @IsOptional()
  groupName?: string | null;

  @IsOptional()
  section?: string | number | null;

  @IsOptional()
  tutorName?: string | null;

  @IsOptional()
  tutorPhone?: string | number | null;

  @IsOptional()
  tutorIdNumber?: string | number | null;

  @IsOptional()
  enrolledAt?: string | null;

  @IsOptional()
  notes?: string | null;

  // Columnas adicionales presentes en el archivo exportado: se aceptan y se ignoran
  @IsOptional()
  status?: any;

  @IsOptional()
  accountStatus?: any;

  @IsOptional()
  overdueAmount?: any;
}

export class ImportCobrosStudentsDto {
  @IsBoolean({ message: 'dryRun debe ser verdadero o falso.' })
  dryRun: boolean;

  @IsOptional()
  @IsBoolean({ message: 'generateCharges debe ser verdadero o falso.' })
  generateCharges?: boolean;

  @IsOptional()
  @IsUUID('4', { message: 'El identificador de unidad no es válido.' })
  unitId?: string;

  @IsArray({ message: 'rows debe ser una lista de filas.' })
  @ArrayMinSize(1, { message: 'Debés enviar al menos una fila para importar.' })
  @ArrayMaxSize(COBROS_IMPORT_MAX_ROWS, {
    message: `No podés importar más de ${COBROS_IMPORT_MAX_ROWS} alumnos por solicitud.`,
  })
  @ValidateNested({ each: true })
  @Type(() => ImportCobrosStudentRowDto)
  rows: ImportCobrosStudentRowDto[];
}

export class ExportCobrosStudentsQueryDto {
  @IsOptional()
  @IsString()
  businessId?: string;

  @IsOptional()
  @IsUUID('4', { message: 'El identificador de unidad no es válido.' })
  unitId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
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
  @IsIn(['csv', 'xlsx'], {
    message: 'El formato de exportación debe ser csv o xlsx.',
  })
  format?: 'csv' | 'xlsx';
}

function parseOptionalQueryBoolean({ value }: { value: any }): any {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'boolean') return value;
  const normalized = String(value).trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') return true;
  if (normalized === 'false' || normalized === '0') return false;
  return value;
}

export class ImportCobrosFileQueryDto {
  @IsOptional()
  @IsString()
  businessId?: string;

  @IsOptional()
  @IsUUID('4', { message: 'El identificador de unidad no es válido.' })
  unitId?: string;

  @IsOptional()
  @Transform(parseOptionalQueryBoolean)
  @IsBoolean({ message: 'dryRun debe ser verdadero o falso.' })
  dryRun?: boolean;

  @IsOptional()
  @Transform(parseOptionalQueryBoolean)
  @IsBoolean({ message: 'generateCharges debe ser verdadero o falso.' })
  generateCharges?: boolean;
}
