import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsNumber,
  IsOptional,
  IsString,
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

  @Type(() => Number)
  @IsNumber({}, { message: 'La cantidad debe ser un número válido.' })
  @Min(0.001, { message: 'La cantidad debe ser mayor a 0.' })
  quantity: number;

  @Type(() => Number)
  @IsNumber({}, { message: 'El costo unitario debe ser un número válido.' })
  @Min(0, { message: 'El costo unitario no puede ser negativo.' })
  unitCost: number;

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

  @IsArray({ message: 'La compra debe contener al menos una línea.' })
  @ArrayMinSize(1, { message: 'La compra debe contener al menos una línea.' })
  @ValidateNested({ each: true })
  @ValidatePurchaseItemsExpiry()
  @Type(() => CorrectPurchaseItemDto)
  items: CorrectPurchaseItemDto[];
}
