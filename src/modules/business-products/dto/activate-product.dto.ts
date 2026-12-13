import { IsBoolean, IsEnum, IsIn, IsInt, IsNumber, IsOptional, IsString, Max, Min, ValidateIf } from 'class-validator';
import { PosVertical } from '@prisma/client';
import { COBROS_VERTICALS, CobrosVertical } from '../../../common/utils/cobros.util';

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

  // 360a: NEXOL Cobros
  @IsOptional()
  @IsIn(COBROS_VERTICALS, { message: 'La vertical de Cobros debe ser COLEGIO, AGUA o GENERICO.' })
  cobrosVertical?: CobrosVertical;

  @IsOptional()
  @IsNumber()
  @Min(0)
  cobrosMonthlyFee?: number;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1)
  maxDevices?: number | null;

  @IsOptional()
  @IsBoolean()
  offlineLoginEnabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  maxOfflineDays?: number;

  @IsOptional()
  @IsString()
  reason?: string;
}

