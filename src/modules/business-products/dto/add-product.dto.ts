import { IsBoolean, IsEnum, IsIn, IsInt, IsNumber, IsOptional, IsString, Max, Min, ValidateIf } from 'class-validator';
import { BusinessProductType } from '@prisma/client';
import { COBROS_VERTICALS, CobrosVertical } from '../../../common/utils/cobros.util';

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
}
