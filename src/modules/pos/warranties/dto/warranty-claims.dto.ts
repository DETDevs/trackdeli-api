import {
  IsBooleanString,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { SanitizeText } from '../../../../common/decorators/sanitize-text.decorator';
import { WARRANTY_CLAIM_DECISIONS } from '../../../../common/utils/warranty.util';

export class CreateWarrantyClaimDto {
  @IsNotEmpty({ message: 'Debés indicar el problema reportado por el cliente.' })
  @SanitizeText()
  @IsString()
  @MaxLength(2000, { message: 'El problema reportado no puede superar los 2000 caracteres.' })
  reportedIssue: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(2000, { message: 'El diagnóstico no puede superar los 2000 caracteres.' })
  diagnosis?: string;
}

export class ApproveWarrantyClaimDto {
  @IsOptional()
  @IsString()
  replacementProductId?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(100, { message: 'El número de serie no puede superar los 100 caracteres.' })
  replacementSerialNumber?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(2000, { message: 'El diagnóstico no puede superar los 2000 caracteres.' })
  diagnosis?: string;

  @IsOptional()
  @IsString()
  supplierId?: string;
}

export class RejectWarrantyClaimDto {
  @IsNotEmpty({ message: 'El motivo de rechazo es obligatorio.' })
  @SanitizeText()
  @IsString()
  @MaxLength(2000, { message: 'El motivo de rechazo no puede superar los 2000 caracteres.' })
  rejectionReason: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(2000, { message: 'El diagnóstico no puede superar los 2000 caracteres.' })
  diagnosis?: string;
}

export class ListWarrantyClaimsQueryDto {
  @IsOptional()
  @IsString()
  businessId?: string;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsString()
  warrantyId?: string;

  @IsOptional()
  @IsString()
  @IsIn(WARRANTY_CLAIM_DECISIONS, { message: 'La decisión debe ser PENDING, APPROVED o REJECTED.' })
  decision?: 'PENDING' | 'APPROVED' | 'REJECTED';

  @IsOptional()
  @IsBooleanString()
  isOutOfWarranty?: string;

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
