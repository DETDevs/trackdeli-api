import { Type } from 'class-transformer';
import { IsBoolean, IsIn, IsInt, IsNumber, IsObject, IsOptional, Max, Min, ValidateIf, ValidateNested } from 'class-validator';

export class OfflineCapabilitiesDto {
  @IsOptional()
  @IsBoolean()
  openShift?: boolean;

  @IsOptional()
  @IsBoolean()
  closeShift?: boolean;

  @IsOptional()
  @IsBoolean()
  void?: boolean;

  @IsOptional()
  @IsBoolean()
  return?: boolean;

  @IsOptional()
  @IsBoolean()
  cashMovements?: boolean;

  @IsOptional()
  @IsBoolean()
  createProduct?: boolean;

  @IsOptional()
  @IsBoolean()
  editProduct?: boolean;

  @IsOptional()
  @IsBoolean()
  purchases?: boolean;

  @IsOptional()
  @IsBoolean()
  createCustomer?: boolean;

  @IsOptional()
  @IsBoolean()
  editCustomer?: boolean;

  @IsOptional()
  @IsBoolean()
  creditSales?: boolean;

  @IsOptional()
  @IsBoolean()
  creditPayments?: boolean;

  @IsOptional()
  @IsBoolean()
  expenses?: boolean;
}

export class UpdatePosSubscriptionDto {
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1)
  maxDevices?: number | null;

  @IsOptional()
  @IsBoolean()
  webAdminEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  webBillingEnabled?: boolean;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(0)
  maxWebDevices?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(0)
  @Max(50)
  maxMobileDevices?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsNumber()
  @Min(0)
  webBillingMonthlyUsd?: number | null;

  @IsOptional()
  @IsIn(['RESTAURANTE', 'TALLER', null])
  salonProfile?: 'RESTAURANTE' | 'TALLER' | null;

  @IsOptional()
  @IsIn(['BASIC', 'PRO', null])
  backofficeTier?: 'BASIC' | 'PRO' | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1)
  trialHours?: number | null;

  @IsOptional()
  @IsIn(['extend', 'reset', 'terminate', null])
  trialAction?: 'extend' | 'reset' | 'terminate' | null;

  @IsOptional()
  @IsInt()
  @Min(1)
  extendHours?: number;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsNumber()
  @Min(0)
  preventaMonthlyFee?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1)
  @Max(4)
  maxRouteSellers?: number | null;

  @IsOptional()
  @IsBoolean()
  offlineLoginEnabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(15)
  maxOfflineDays?: number;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => OfflineCapabilitiesDto)
  offlineCapabilities?: OfflineCapabilitiesDto;
}
