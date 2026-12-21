import {
  IsString,
  IsOptional,
  IsArray,
  ValidateNested,
  IsNumber,
  Min,
  IsBoolean,
  ArrayMinSize,
  ArrayMaxSize,
  IsIn,
  IsInt,
  IsNotEmpty,
  MaxLength,
  ValidateIf,
} from 'class-validator';
import { Type } from 'class-transformer';
import { PosPaymentMethod } from '@prisma/client';
import { SanitizeText } from '../../../../common/decorators/sanitize-text.decorator';
import {
  IsValidDateInRange,
  ValidatePurchaseItemsExpiry,
} from '../../../../common/utils/expiry-date.util';

export class PackagingLevelInputDto {
  @SanitizeText()
  @IsString({ message: 'El nombre del nivel debe ser texto.' })
  @IsNotEmpty({ message: 'El nombre del nivel de presentación es obligatorio.' })
  @MaxLength(100, { message: 'El nombre del nivel no puede superar los 100 caracteres.' })
  name: string;

  @Type(() => Number)
  @IsNumber({}, { message: 'La cantidad contenida debe ser un número.' })
  @Min(0.001, { message: 'La cantidad contenida debe ser mayor que 0.' })
  containsNext: number;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  presentationId?: string | null;

  @IsOptional()
  @IsBoolean()
  sellEnabled?: boolean;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber({}, { message: 'El precio del nivel debe ser un número.' })
  @Min(0, { message: 'El precio del nivel no puede ser negativo.' })
  price?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  @MaxLength(50, { message: 'El código de barras no puede superar los 50 caracteres.' })
  barcode?: string | null;

  @IsOptional()
  @IsBoolean()
  confirmFactorChange?: boolean;
}

export class PurchaseItemDto {
  @IsString()
  productId: string;

  @IsOptional()
  @IsString()
  presentationId?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(100)
  presentationName?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'El factor de conversión debe ser un número.' })
  @Min(0.001, { message: 'El factor de conversión debe ser mayor que 0.' })
  conversionFactor?: number;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(2, {
    message: 'Se admiten como máximo 3 niveles de presentación (2 envases sobre la unidad base).',
  })
  @ValidateNested({ each: true })
  @Type(() => PackagingLevelInputDto)
  packagingLevels?: PackagingLevelInputDto[];

  @IsOptional()
  @IsIn(['PURCHASE_ONLY', 'SAVE_TO_PRODUCT'], {
    message: 'El modo de guardado debe ser PURCHASE_ONLY o SAVE_TO_PRODUCT.',
  })
  packagingSaveMode?: 'PURCHASE_ONLY' | 'SAVE_TO_PRODUCT';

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

  /** 391a: Memoria por proveedor cuando la compra viene de factura escaneada (opcional) */
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsBoolean()
  invoicePricesIncludeTax?: boolean | null;

  /** 391a: Alternativa para enviar directamente taxDetection.linePrices ('INCLUDED' | 'EXCLUDED') */
  @IsOptional()
  @IsIn(['INCLUDED', 'EXCLUDED', 'MISMATCH', 'UNKNOWN'])
  taxLinePrices?: 'INCLUDED' | 'EXCLUDED' | 'MISMATCH' | 'UNKNOWN';

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @ValidatePurchaseItemsExpiry()
  @Type(() => PurchaseItemDto)
  items: PurchaseItemDto[];
}
