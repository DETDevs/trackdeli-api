import { IsOptional, IsString, MaxLength } from 'class-validator';
import { IsValidExpiryDate } from '../../../../common/utils/expiry-date.util';

export class UpdateBatchDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  batchNumber?: string;

  @IsOptional()
  @IsString()
  @IsValidExpiryDate()
  expiryDate?: string | null;
}
