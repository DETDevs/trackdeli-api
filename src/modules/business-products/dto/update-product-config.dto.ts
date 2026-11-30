import { IsInt, IsNumber, IsOptional, IsString, Max, Min } from 'class-validator';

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
}
