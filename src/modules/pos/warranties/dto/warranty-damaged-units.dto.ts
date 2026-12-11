import {
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { SanitizeText } from '../../../../common/decorators/sanitize-text.decorator';
import {
  WARRANTY_DAMAGED_UNIT_RESOLUTIONS,
  WARRANTY_DAMAGED_UNIT_STATUSES,
} from '../../../../common/utils/warranty.util';

export class ListDamagedUnitsQueryDto {
  @IsOptional()
  @IsString()
  businessId?: string;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsString()
  supplierId?: string;

  @IsOptional()
  @IsString()
  @IsIn(WARRANTY_DAMAGED_UNIT_STATUSES, {
    message:
      'El estado debe ser PENDING_SUPPLIER, SENT_TO_SUPPLIER, RESOLVED_REPLACED, RESOLVED_CREDIT o RESOLVED_REJECTED.',
  })
  status?:
    | 'PENDING_SUPPLIER'
    | 'SENT_TO_SUPPLIER'
    | 'RESOLVED_REPLACED'
    | 'RESOLVED_CREDIT'
    | 'RESOLVED_REJECTED';

  @IsOptional()
  @IsString()
  from?: string;

  @IsOptional()
  @IsString()
  to?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}

export class SendDamagedUnitsDto {
  @IsArray({ message: 'Debés indicar al menos una unidad dañada.' })
  @ArrayMinSize(1, { message: 'Debés indicar al menos una unidad dañada.' })
  @IsString({ each: true })
  ids: string[];

  @IsOptional()
  @IsString()
  supplierId?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(120, { message: 'La referencia de envío no puede superar los 120 caracteres.' })
  sentReference?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(1000, { message: 'Las notas de envío no pueden superar los 1000 caracteres.' })
  sentNotes?: string;
}

export class ResolveDamagedUnitsDto {
  @IsArray({ message: 'Debés indicar al menos una unidad dañada.' })
  @ArrayMinSize(1, { message: 'Debés indicar al menos una unidad dañada.' })
  @IsString({ each: true })
  ids: string[];

  @IsString()
  @IsIn(WARRANTY_DAMAGED_UNIT_RESOLUTIONS, {
    message:
      'La resolución debe ser RESOLVED_REPLACED, RESOLVED_CREDIT o RESOLVED_REJECTED.',
  })
  resolution: 'RESOLVED_REPLACED' | 'RESOLVED_CREDIT' | 'RESOLVED_REJECTED';

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0, { message: 'El monto de nota de crédito no puede ser negativo.' })
  creditAmount?: number;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(120, { message: 'La referencia de crédito no puede superar los 120 caracteres.' })
  creditReference?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(1000, { message: 'Las notas de resolución no pueden superar los 1000 caracteres.' })
  resolvedNotes?: string;

  // Opcional si el producto original controla lotes (para RESOLVED_REPLACED)
  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(80)
  batchNumber?: string;

  @IsOptional()
  @IsString()
  expiryDate?: string;
}

export class WarrantyReportsQueryDto {
  @IsOptional()
  @IsString()
  businessId?: string;

  @IsOptional()
  @IsString()
  from?: string;

  @IsOptional()
  @IsString()
  to?: string;
}
