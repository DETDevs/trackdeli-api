import { IsIn, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import { WARRANTY_STATUSES } from '../../../../common/utils/warranty.util';

export class ListWarrantiesQueryDto {
  @IsOptional()
  @IsString()
  businessId?: string;

  @IsOptional()
  @IsString()
  search?: string;

  @IsOptional()
  @IsString()
  customer?: string;

  @IsOptional()
  @IsString()
  serial?: string;

  @IsOptional()
  @IsString()
  invoiceNumber?: string;

  @IsOptional()
  @IsString()
  @IsIn(WARRANTY_STATUSES, { message: 'El estado debe ser ACTIVE, VOID o REPLACED.' })
  status?: 'ACTIVE' | 'VOID' | 'REPLACED';

  @IsOptional()
  @IsString()
  @IsIn(['VALID', 'EXPIRED'], { message: 'La vigencia debe ser VALID o EXPIRED.' })
  validity?: 'VALID' | 'EXPIRED';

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
