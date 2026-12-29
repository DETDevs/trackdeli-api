import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { SanitizeText } from '../../../../common/decorators/sanitize-text.decorator';
import {
  IsValidDateInRange,
  ValidatePurchaseItemsExpiry,
} from '../../../../common/utils/expiry-date.util';
import { PackagingLevelInputDto } from './create-purchase.dto';

export class CorrectPurchaseItemDto {
  @IsOptional()
  @IsString()
  id?: string;

  @IsString({ message: 'El producto es obligatorio en cada línea.' })
  productId: string;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  presentationId?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @SanitizeText()
  @IsString()
  @MaxLength(100)
  presentationName?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber({}, { message: 'El factor de conversión debe ser un número.' })
  @Min(0.001, { message: 'El factor de conversión debe ser mayor que 0.' })
  conversionFactor?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsArray()
  @ArrayMaxSize(2, {
    message: 'Se admiten como máximo 3 niveles de presentación (2 envases sobre la unidad base).',
  })
  @ValidateNested({ each: true })
  @Type(() => PackagingLevelInputDto)
  packagingLevels?: PackagingLevelInputDto[] | null;

  @Type(() => Number)
  @IsNumber({}, { message: 'La cantidad debe ser un número válido.' })
  @Min(0.001, { message: 'La cantidad debe ser mayor a 0.' })
  quantity: number;

  @Type(() => Number)
  @IsNumber({}, { message: 'El costo unitario debe ser un número válido.' })
  @Min(0, { message: 'El costo unitario no puede ser negativo.' })
  unitCost: number;

  @IsOptional()
  @IsBoolean()
  unitCostEdited?: boolean;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  lotNumber?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  batchNumber?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  expiryDate?: string | null;

  @IsOptional()
  @IsBoolean()
  updatePrice?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  newPrice?: number;

  /** 452a: Campos financieros por línea (opcionales) */
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  lineTotal?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  grossUnitCost?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(100)
  lineDiscountPct?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  lineDiscountAmount?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsBoolean()
  taxExempt?: boolean | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  taxAmount?: number | null;
}

export class CorrectPurchaseDto {
  @SanitizeText()
  @IsString({ message: 'El motivo de la corrección es obligatorio.' })
  @MinLength(5, { message: 'El motivo de la corrección debe tener al menos 5 caracteres.' })
  @MaxLength(300, { message: 'El motivo de la corrección no puede superar los 300 caracteres.' })
  reason: string;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsString()
  supplierId?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @SanitizeText()
  @IsString()
  @MaxLength(100)
  invoiceNumber?: string | null;

  @IsOptional()
  @IsString()
  @IsValidDateInRange('La fecha de compra')
  purchaseDate?: string;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @SanitizeText()
  @IsString()
  notes?: string | null;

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
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  downPayment?: number;

  /** 452a: Campos financieros de cabecera (opcionales; requeridos si la compra original tenía IVA o descuento) */
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  subtotal?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  discountAmount?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(100)
  discountPct?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  taxAmount?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(100)
  taxRate?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  invoiceTotal?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsBoolean()
  costIncludesTax?: boolean | null;

  @IsOptional()
  @IsBoolean()
  applyGeneralDiscountToItems?: boolean;

  @IsArray({ message: 'La compra debe contener al menos una línea.' })
  @ArrayMinSize(1, { message: 'La compra debe contener al menos una línea.' })
  @ValidateNested({ each: true })
  @ValidatePurchaseItemsExpiry()
  @Type(() => CorrectPurchaseItemDto)
  items: CorrectPurchaseItemDto[];
}
