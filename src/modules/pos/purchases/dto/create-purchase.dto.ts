import {
  IsString,
  IsOptional,
  IsArray,
  ValidateNested,
  IsNumber,
  Min,
  IsBoolean,
  ArrayMinSize,
  IsInt,
  MaxLength,
} from 'class-validator';
import { Type } from 'class-transformer';
import { PosPaymentMethod } from '@prisma/client';
import { SanitizeText } from '../../../../common/decorators/sanitize-text.decorator';
import {
  IsValidDateInRange,
  ValidatePurchaseItemsExpiry,
} from '../../../../common/utils/expiry-date.util';

export class PurchaseItemDto {
  @IsString()
  productId: string;

  @IsOptional()
  @IsString()
  presentationId?: string;

  @IsNumber()
  @Min(0.001)
  quantity: number;

  @IsNumber()
  @Min(0)
  unitCost: number;

  @IsOptional()
  @IsString()
  lotNumber?: string;

  @IsOptional()
  @IsString()
  batchNumber?: string;

  @IsOptional()
  @IsString()
  expiryDate?: string;

  @IsOptional()
  @IsBoolean()
  updatePrice?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  newPrice?: number;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(100)
  supplierCode?: string;
}

export class CreatePurchaseDto {
  @IsOptional()
  @IsString()
  supplierId?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  invoiceNumber?: string;

  @IsOptional()
  @IsString()
  @IsValidDateInRange('La fecha de compra')
  purchaseDate?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsBoolean()
  force?: boolean;

  @IsOptional()
  @IsString()
  paymentCondition?: 'CONTADO' | 'CREDITO';

  @IsOptional()
  @IsString()
  @IsValidDateInRange('La fecha de vencimiento')
  dueDate?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  downPayment?: number;

  @IsOptional()
  @IsString()
  downPaymentMethod?: PosPaymentMethod;

  @IsOptional()
  @IsBoolean()
  deductFromCurrentShift?: boolean;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @ValidatePurchaseItemsExpiry()
  @Type(() => PurchaseItemDto)
  items: PurchaseItemDto[];
}
