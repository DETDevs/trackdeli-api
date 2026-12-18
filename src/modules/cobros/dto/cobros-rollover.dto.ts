import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsInt,
  IsOptional,
  IsUUID,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

export class RolloverGroupMappingItemDto {
  @IsUUID('4', { message: 'fromGroupId debe ser un UUID válido.' })
  fromGroupId: string;

  /**
   * Grado destino al que pasan los alumnos activos.
   * `null` indica que los alumnos de `fromGroupId` egresan (`GRADUATED`).
   */
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsUUID('4', { message: 'toGroupId debe ser un UUID válido o null.' })
  toGroupId?: string | null;
}

export class PreviewSchoolYearRolloverDto {
  @Type(() => Number)
  @IsInt({ message: 'fromYear debe ser un número entero.' })
  @Min(2000)
  @Max(2100)
  fromYear: number;

  @Type(() => Number)
  @IsInt({ message: 'toYear debe ser un número entero.' })
  @Min(2000)
  @Max(2100)
  toYear: number;

  @IsArray({ message: 'mapping debe ser una lista de equivalencias de grados.' })
  @ArrayMinSize(1, { message: 'Debés indicar al menos un grado en mapping.' })
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => RolloverGroupMappingItemDto)
  mapping: RolloverGroupMappingItemDto[];

  @IsOptional()
  @IsUUID('4', { message: 'unitId debe ser un UUID válido.' })
  unitId?: string;
}

export class ApplySchoolYearRolloverDto extends PreviewSchoolYearRolloverDto {
  @IsBoolean({ message: 'generateEnrollment debe ser verdadero o falso.' })
  generateEnrollment: boolean;
}
