import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  Min,
} from 'class-validator';

export class CobrosDateRangeReportQueryDto {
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
  @IsIn(['json', 'csv'], { message: 'format debe ser json o csv.' })
  format?: 'json' | 'csv';
}

export class CobrosArrearsReportQueryDto {
  @IsOptional()
  @IsString()
  businessId?: string;

  @IsOptional()
  @IsUUID('4', { message: 'unitId debe ser un UUID válido.' })
  unitId?: string;

  @IsOptional()
  @IsUUID('4', { message: 'groupId debe ser un UUID válido.' })
  groupId?: string;

  @IsOptional()
  @IsString()
  @MaxLength(20)
  section?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'minDays debe ser un número entero.' })
  @Min(0, { message: 'minDays no puede ser negativo.' })
  minDays?: number;

  @IsOptional()
  @IsIn(['amount', 'days'], { message: 'sortBy debe ser amount o days.' })
  sortBy?: 'amount' | 'days';

  @IsOptional()
  @IsIn(['json', 'csv'], { message: 'format debe ser json o csv.' })
  format?: 'json' | 'csv';
}
