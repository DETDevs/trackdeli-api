import {
  IsString,
  MinLength,
  IsOptional,
  IsBoolean,
  IsInt,
  Min,
  IsIn,
  ValidateIf,
  MaxLength,
} from 'class-validator';
import { SanitizeText } from '../../../../common/decorators/sanitize-text.decorator';
import { WARRANTY_UNITS, WarrantyUnit } from '../../../../common/utils/warranty.util';

export class UpdateCategoryDto {
  @IsOptional()
  @SanitizeText()
  @IsString()
  @MinLength(2)
  name?: string;

  @IsOptional()
  @IsString()
  color?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  icon?: string;

  @IsOptional()
  sortOrder?: number;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  @IsBoolean()
  warrantyEnabled?: boolean;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsInt()
  @Min(1)
  warrantyDuration?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsIn(WARRANTY_UNITS, { message: 'La unidad de garantía debe ser DAYS, MONTHS o YEARS.' })
  warrantyUnit?: WarrantyUnit | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @SanitizeText()
  @IsString()
  @MaxLength(2000)
  warrantyTerms?: string | null;

  @IsOptional()
  @IsBoolean()
  warrantyRequiresSerial?: boolean;

  @IsOptional()
  @IsBoolean()
  isMedicineCategory?: boolean;
}
