import { IsBoolean, IsEnum, IsInt, IsNumber, IsOptional, IsString, Max, Min } from 'class-validator';
import { BusinessProductType } from '@prisma/client';

export class AddProductDto {
  @IsEnum(BusinessProductType)
  productType: BusinessProductType;

  @IsOptional()
  @IsNumber()
  @Min(0)
  monthlyPrice?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(4)
  maxRouteSellers?: number;

  @IsOptional()
  @IsEnum(['WITH_MEMBERSHIP', 'OWN_PERIOD'])
  billingMode?: 'WITH_MEMBERSHIP' | 'OWN_PERIOD';

  @IsOptional()
  @IsString()
  startsAt?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  trialDays?: number;

  @IsOptional()
  @IsBoolean()
  force?: boolean;

  @IsOptional()
  @IsString()
  reason?: string;
}
