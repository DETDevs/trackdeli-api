import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { PosPaymentMethod } from '@prisma/client';
import { SanitizeText } from '../../../../common/decorators/sanitize-text.decorator';
import { IsValidDateInRange } from '../../../../common/utils/expiry-date.util';

export const SUPPLIER_RETURN_REASONS = [
  'EXPIRING',
  'EXPIRED',
  'DAMAGED',
  'WRONG_ITEM',
  'OTHER',
] as const;
export type SupplierReturnReason = (typeof SUPPLIER_RETURN_REASONS)[number];

export const SUPPLIER_RETURN_RESOLUTIONS = [
  'DEBT_DISCOUNT',
  'SUPPLIER_CREDIT',
  'PENDING_REPLACEMENT',
  'CASH_REFUND',
] as const;
export type SupplierReturnResolution = (typeof SUPPLIER_RETURN_RESOLUTIONS)[number];

export const SUPPLIER_RETURN_EXCESS_RESOLUTIONS = [
  'SUPPLIER_CREDIT',
  'CASH_REFUND',
] as const;
export type SupplierReturnExcessResolution =
  (typeof SUPPLIER_RETURN_EXCESS_RESOLUTIONS)[number];

export class CreateSupplierReturnItemDto {
  @IsOptional()
  @IsString()
  purchaseItemId?: string;

  @IsOptional()
  @IsString()
  productId?: string;

  @IsOptional()
  @IsString()
  batchId?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(100)
  batchNumber?: string;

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

  @Type(() => Number)
  @IsNumber({}, { message: 'La cantidad debe ser un número.' })
  @Min(0.001, { message: 'La cantidad a devolver debe ser mayor que 0.' })
  quantity: number;

  /** Solo aplicable en devoluciones sin compra (en compras se toma del PurchaseItem). */
  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'El costo unitario debe ser un número.' })
  @Min(0, { message: 'El costo unitario no puede ser negativo.' })
  unitCost?: number;

  @IsOptional()
  @IsIn(SUPPLIER_RETURN_REASONS, {
    message: 'El motivo del ítem debe ser EXPIRING, EXPIRED, DAMAGED, WRONG_ITEM u OTHER.',
  })
  reason?: SupplierReturnReason;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(300)
  notes?: string;
}

export class CreateSupplierReturnDto {
  @IsOptional()
  @IsString()
  purchaseId?: string;

  @IsOptional()
  @IsString()
  supplierId?: string;

  @IsIn(SUPPLIER_RETURN_REASONS, {
    message: 'El motivo debe ser EXPIRING, EXPIRED, DAMAGED, WRONG_ITEM u OTHER.',
  })
  reason: SupplierReturnReason;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @IsIn(SUPPLIER_RETURN_RESOLUTIONS, {
    message:
      'La resolución debe ser DEBT_DISCOUNT, SUPPLIER_CREDIT, PENDING_REPLACEMENT o CASH_REFUND.',
  })
  resolution: SupplierReturnResolution;

  @IsOptional()
  @IsIn(SUPPLIER_RETURN_EXCESS_RESOLUTIONS, {
    message: 'El destino del excedente debe ser SUPPLIER_CREDIT o CASH_REFUND.',
  })
  excessResolution?: SupplierReturnExcessResolution;

  @IsOptional()
  @IsIn(Object.values(PosPaymentMethod), {
    message: 'El método de reembolso no es válido.',
  })
  refundMethod?: PosPaymentMethod;

  @IsOptional()
  @IsBoolean()
  addToCurrentShift?: boolean;

  @IsOptional()
  @IsString()
  @IsValidDateInRange('La fecha de devolución')
  returnDate?: string;

  @IsArray({ message: 'Los ítems a devolver deben enviarse como una lista.' })
  @ArrayMinSize(1, { message: 'Debés incluir al menos un producto a devolver.' })
  @ValidateNested({ each: true })
  @Type(() => CreateSupplierReturnItemDto)
  items: CreateSupplierReturnItemDto[];
}

export class VoidSupplierReturnDto {
  @SanitizeText()
  @IsString({ message: 'El motivo de anulación es obligatorio.' })
  @IsNotEmpty({ message: 'El motivo de anulación es obligatorio.' })
  @MaxLength(500, { message: 'El motivo de anulación no puede superar 500 caracteres.' })
  reason: string;
}

export class ReceiveReplacementItemDto {
  @IsString({ message: 'Debés indicar el ítem de la devolución (returnItemId).' })
  @IsNotEmpty({ message: 'Debés indicar el ítem de la devolución (returnItemId).' })
  returnItemId: string;

  @Type(() => Number)
  @IsNumber({}, { message: 'La cantidad recibida debe ser un número.' })
  @Min(0.001, { message: 'La cantidad recibida debe ser mayor que 0.' })
  quantity: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'El factor de conversión debe ser un número.' })
  @Min(0.001, { message: 'El factor de conversión debe ser mayor que 0.' })
  conversionFactor?: number;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(100)
  lotNumber?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(100)
  batchNumber?: string;

  @IsOptional()
  @IsString()
  expiryDate?: string;
}

export class ReceiveReplacementDto {
  @IsOptional()
  @IsString()
  @IsValidDateInRange('La fecha de recepción')
  receivedAt?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsArray({ message: 'Los ítems recibidos deben enviarse como una lista.' })
  @ArrayMinSize(1, { message: 'Debés incluir al menos un producto recibido.' })
  @ValidateNested({ each: true })
  @Type(() => ReceiveReplacementItemDto)
  items: ReceiveReplacementItemDto[];
}

export class ApplySupplierCreditDto {
  @IsString({ message: 'Debés indicar la cuenta por pagar destino.' })
  @IsNotEmpty({ message: 'Debés indicar la cuenta por pagar destino.' })
  payableAccountId: string;

  @Type(() => Number)
  @IsNumber({ maxDecimalPlaces: 2 }, { message: 'El monto a aplicar debe ser un número válido.' })
  @Min(0.01, { message: 'El monto a aplicar debe ser mayor que cero.' })
  amount: number;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class VoidSupplierReturnChildDto {
  @SanitizeText()
  @IsString({ message: 'El motivo de anulación es obligatorio.' })
  @IsNotEmpty({ message: 'El motivo de anulación es obligatorio.' })
  @MaxLength(500, { message: 'El motivo de anulación no puede superar 500 caracteres.' })
  reason: string;
}
