import { IsBoolean, IsIn, IsInt, IsNumber, IsOptional, IsString, Max, Min, ValidateIf } from 'class-validator';
import { COBROS_VERTICALS, CobrosVertical } from '../../../common/utils/cobros.util';

export class UpdateProductConfigDto {
  @IsOptional()
  @IsNumber()
  @Min(0)
  monthlyPrice?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  deliveryMonthlyFee?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  carteraMonthlyFee?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  citasMonthlyFee?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  preventaMonthlyFee?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(4)
  maxRouteSellers?: number;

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
