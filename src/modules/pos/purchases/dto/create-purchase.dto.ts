import {
  IsString,
  IsOptional,
  IsArray,
  ValidateNested,
  IsNumber,
  Min,
  Max,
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
import { CreateProductDto } from '../../products/dto/create-product.dto';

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
  @ValidateIf((o) => !o.newProduct)
  @IsString({ message: 'Indicá el producto existente (productId) o los datos del producto nuevo (newProduct).' })
  @IsNotEmpty({ message: 'Indicá el producto existente (productId) o los datos del producto nuevo (newProduct).' })
  productId?: string;

  /** 476a: Producto nuevo a crear atómicamente al confirmar la compra (con stock inicial 0) */
  @IsOptional()
  @ValidateNested()
  @Type(() => CreateProductDto)
  newProduct?: CreateProductDto;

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

  /** 452a: Total impreso de la línea (si viene, se usa para el cuadre contra subtotal) */
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber({}, { message: 'El total de línea debe ser un número.' })
  @Min(0)
  lineTotal?: number | null;

  /** 452a: Costo unitario bruto impreso antes de descuentos (opcional) */
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber({}, { message: 'El costo unitario bruto debe ser un número.' })
  @Min(0)
  grossUnitCost?: number | null;

  /** 452a: Porcentaje de descuento de línea (0–100) */
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber({}, { message: 'El porcentaje de descuento de línea debe ser un número.' })
  @Min(0)
  @Max(100)
  lineDiscountPct?: number | null;

  /** 452a: Monto de descuento de línea */
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber({}, { message: 'El monto de descuento de línea debe ser un número.' })
  @Min(0)
  lineDiscountAmount?: number | null;

  /** 452a: true si el producto/línea está exento de IVA */
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsBoolean()
  taxExempt?: boolean | null;

  /** 452a: IVA explícito de la línea (opcional; si se omite y la factura tiene IVA, se prorratea) */
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber({}, { message: 'El IVA de línea debe ser un número.' })
  @Min(0)
  taxAmount?: number | null;
}

export class CreatePurchaseDto {
  @IsOptional()
  @IsString()
  supplierId?: string;

  /** 468b: Bodega destino opcional (vacío = bodega principal) */
  @IsOptional()
  @IsString()
  warehouseId?: string;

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

  /** 452a: Subtotal de la factura SIEMPRE sin IVA y antes del descuento general */
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber({}, { message: 'El subtotal debe ser un número.' })
  @Min(0)
  subtotal?: number | null;

  /** 452a: Descuento general al pie SIEMPRE sin IVA */
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber({}, { message: 'El descuento general debe ser un número.' })
  @Min(0)
  discountAmount?: number | null;

  /** 452a: Porcentaje de descuento general (0–100) */
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber({}, { message: 'El porcentaje de descuento general debe ser un número.' })
  @Min(0)
  @Max(100)
  discountPct?: number | null;

  /** 452a: IVA total de la factura */
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber({}, { message: 'El monto de IVA debe ser un número.' })
  @Min(0)
  taxAmount?: number | null;

  /** 452a: Tasa de IVA (decimal 0–1, ej. 0.15) */
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber({}, { message: 'La tasa de IVA debe ser un número.' })
  @Min(0)
  @Max(100)
  taxRate?: number | null;

  /** 452a: Total real de la factura (siempre con IVA y con descuentos) */
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber({}, { message: 'El total de la factura debe ser un número.' })
  @Min(0)
  invoiceTotal?: number | null;

  /** 452a: true si los costos del inventario se guardan con IVA; false si sin IVA */
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsBoolean()
  costIncludesTax?: boolean | null;

  /** 452a: true si los unitCost enviados aún no tienen repartido el descuento general */
  @IsOptional()
  @IsBoolean()
  applyGeneralDiscountToItems?: boolean;

  @IsArray()
  @ArrayMinSize(1)
  @ValidateNested({ each: true })
  @ValidatePurchaseItemsExpiry()
  @Type(() => PurchaseItemDto)
  items: PurchaseItemDto[];
}
