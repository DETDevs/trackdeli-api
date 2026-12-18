import { Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
} from 'class-validator';

export class CreateCobrosFamilyDto {
  @IsString({ message: 'El nombre del tutor debe ser texto.' })
  @MinLength(1, { message: 'El nombre del tutor es obligatorio.' })
  @MaxLength(150, { message: 'El nombre del tutor no puede superar 150 caracteres.' })
  tutorName: string;

  @IsString({ message: 'El teléfono del tutor debe ser texto.' })
  @MinLength(1, { message: 'El teléfono del tutor es obligatorio.' })
  @MaxLength(40, { message: 'El teléfono del tutor no puede superar 40 caracteres.' })
  tutorPhone: string;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'La cédula del tutor debe ser texto.' })
  @MaxLength(40, { message: 'La cédula del tutor no puede superar 40 caracteres.' })
  tutorIdNumber?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'Las notas deben ser texto.' })
  @MaxLength(1000, { message: 'Las notas no pueden superar 1000 caracteres.' })
  notes?: string | null;

  @IsOptional()
  @IsUUID('4', { message: 'El identificador de unidad no es válido.' })
  unitId?: string;
}

export class UpdateCobrosFamilyDto {
  @IsOptional()
  @IsString({ message: 'El nombre del tutor debe ser texto.' })
  @MinLength(1, { message: 'El nombre del tutor no puede estar vacío.' })
  @MaxLength(150, { message: 'El nombre del tutor no puede superar 150 caracteres.' })
  tutorName?: string;

  @IsOptional()
  @IsString({ message: 'El teléfono del tutor debe ser texto.' })
  @MinLength(1, { message: 'El teléfono del tutor no puede estar vacío.' })
  @MaxLength(40, { message: 'El teléfono del tutor no puede superar 40 caracteres.' })
  tutorPhone?: string;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'La cédula del tutor debe ser texto.' })
  @MaxLength(40, { message: 'La cédula del tutor no puede superar 40 caracteres.' })
  tutorIdNumber?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString({ message: 'Las notas deben ser texto.' })
  @MaxLength(1000, { message: 'Las notas no pueden superar 1000 caracteres.' })
  notes?: string | null;

  @IsOptional()
  @IsUUID('4', { message: 'El identificador de unidad no es válido.' })
  unitId?: string;
}

export class ListCobrosFamiliesQueryDto {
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
