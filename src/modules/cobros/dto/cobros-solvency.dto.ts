import { Type } from 'class-transformer';
import {
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class StudentSolvencyQueryDto {
  @IsOptional()
  @IsString()
  businessId?: string;

  @IsOptional()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'La fecha asOf debe tener formato YYYY-MM-DD.',
  })
  asOf?: string;
}

export class CreateSolvencyCertificateDto {
  @IsOptional()
  @IsString({ message: 'El propósito debe ser texto.' })
  @MaxLength(200, { message: 'El propósito no puede superar 200 caracteres.' })
  purpose?: string;
}

export class ListSolvencyCertificatesQueryDto {
  @IsOptional()
  @IsString()
  businessId?: string;

  @IsOptional()
  @IsUUID('4', { message: 'unitId debe ser un UUID válido.' })
  unitId?: string;

  @IsOptional()
  @IsUUID('4', { message: 'studentId debe ser un UUID válido.' })
  studentId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'La página debe ser un número entero.' })
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'El límite debe ser un número entero.' })
  @Min(1)
  @Max(100)
  limit?: number;
}
