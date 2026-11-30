import { IsEnum, IsInt, IsNumber, IsOptional, IsString, Max, Min } from 'class-validator';
import { PosVertical } from '@prisma/client';

export class ActivateProductDto {

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  commissionRate?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(1)
  altCommissionRate?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  altCommissionDistanceKm?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(60)
  dispatchTimeoutMin?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  deliveryMonthlyFee?: number;

  @IsOptional()
  @IsEnum(PosVertical)
  posVertical?: PosVertical;

  @IsOptional()
  @IsNumber()
  @Min(0)
  posMonthlyFee?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  carteraMonthlyFee?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  carteraCobroMonthlyFee?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  citasMonthlyFee?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  preventaMonthlyFee?: number;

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
  @IsString()
  reason?: string;
}

