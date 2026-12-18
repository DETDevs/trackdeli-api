import {
  IsBoolean,
  IsBooleanString,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { SanitizeText } from '../../../common/decorators/sanitize-text.decorator';

export class CreateCobrosGroupDto {
  @IsNotEmpty({ message: 'El nombre del grado es obligatorio.' })
  @SanitizeText()
  @IsString()
  @MaxLength(100, { message: 'El nombre del grado no puede superar los 100 caracteres.' })
  name: string;

  @IsNotEmpty({ message: 'El nivel del grado es obligatorio (ej. Preescolar, Primaria, Secundaria).' })
  @SanitizeText()
  @IsString()
  @MaxLength(60, { message: 'El nivel no puede superar los 60 caracteres.' })
  level: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'El orden debe ser un número entero.' })
  @Min(0, { message: 'El orden no puede ser negativo.' })
  sortOrder?: number;
  @IsOptional()
  @IsUUID('4', { message: 'El identificador de unidad no es válido.' })
  unitId?: string;
}

export class UpdateCobrosGroupDto {
  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(100, { message: 'El nombre del grado no puede superar los 100 caracteres.' })
  name?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(60, { message: 'El nivel no puede superar los 60 caracteres.' })
  level?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'El orden debe ser un número entero.' })
  @Min(0, { message: 'El orden no puede ser negativo.' })
  sortOrder?: number;

  @IsOptional()
  @IsBoolean({ message: 'isActive debe ser verdadero o falso.' })
  isActive?: boolean;
}

export class ListCobrosGroupsQueryDto {
  @IsOptional()
  @IsString()
  businessId?: string;

  @IsOptional()
  @IsBooleanString()
  isActive?: string;

  @IsOptional()
  @IsString()
  level?: string;

  @IsOptional()
  @IsUUID('4', { message: 'El identificador de unidad no es válido.' })
  unitId?: string;
}
