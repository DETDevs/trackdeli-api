import { IsString, IsOptional, IsNumber, IsInt, Min, Max, IsBoolean, IsNotEmpty, IsIn, MaxLength, ValidateIf, IsArray, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { SanitizeText } from '../../../../common/decorators/sanitize-text.decorator';
import { WARRANTY_UNITS, WarrantyUnit } from '../../../../common/utils/warranty.util';
import {
  COMBO_PRICING_MODES,
  ComboPricingMode,
  COMPONENTS_PRICING_MODES,
  ComponentsPricingMode,
  SERVICE_KINDS,
  ServiceKind,
} from '../../../../common/utils/service-combo.util';
import { RecipeComponentItemDto } from './set-recipe-components.dto';

export class UpdateProductDto {
  @IsOptional()
  @SanitizeText()
  @IsString()
  name?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  description?: string;

  @IsOptional()
  @IsString()
  barcode?: string;

  @IsOptional()
  @IsString()
  sku?: string;

  @IsOptional()
  @IsString()
  imageUrl?: string;

  @IsOptional()
  @IsString()
  @MaxLength(10, { message: 'El código de la unidad de medida no puede superar los 10 caracteres' })
  unit?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(50, { message: 'El nombre de la unidad base no puede superar los 50 caracteres' })
  baseUnitName?: string | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  price?: number;

  @IsOptional()
  @IsNumber()
  wholesalePrice?: number | null;

  @IsOptional()
  @IsNumber()
  wholesaleMinQty?: number | null;

  @IsOptional()
  @IsNumber()
  wholesale_price?: number | null;

  @IsOptional()
  @IsNumber()
  wholesale_min_qty?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  cost?: number;

  @IsOptional()
  @IsNotEmpty({ message: 'La categoría no puede estar vacía' })
  @IsString({ message: 'El ID de la categoría debe ser una cadena de texto' })
  categoryId?: string;

  @IsOptional()
  @IsString()
  supplierId?: string;

  @IsOptional()
  @IsString()
  supplier_id?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  laboratorio?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  laboratory?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  presentacion?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  presentation?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  principio_activo?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  activeIngredient?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  active_ingredient?: string;

  @IsOptional()
  @IsNumber()
  list_price?: number;

  @IsOptional()
  @IsNumber()
  min_stock?: number;

  @IsOptional()
  @IsBoolean()
  trackStock?: boolean;

  @IsOptional()
  @IsBoolean()
  sendToKitchen?: boolean;

  @IsOptional()
  @IsBoolean()
  trackInventory?: boolean;

  @IsOptional()
  @IsNumber()
  stock?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  minStock?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  maxStock?: number;

  @IsOptional()
  @IsBoolean()
  taxIncluded?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0, { message: 'El precio de etiqueta debe ser mayor o igual a 0' })
  listPrice?: number;

  @IsOptional()
  @IsNumber()
  @Min(0, { message: 'El margen debe ser mayor o igual a 0' })
  @Max(1000, { message: 'El margen no puede superar 1000%' })
  markupPct?: number;

  @IsOptional()
  @IsBoolean()
  taxable?: boolean;

  @IsOptional()
  @IsBoolean()
  allowDiscount?: boolean;

  @IsOptional()
  @IsBoolean()
  allow_discount?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0, { message: 'El porcentaje de descuento debe ser mayor o igual a 0' })
  @Max(99.99, { message: 'El porcentaje de descuento debe ser menor a 100' })
  promoDiscountPct?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(0, { message: 'El porcentaje de descuento debe ser mayor o igual a 0' })
  @Max(99.99, { message: 'El porcentaje de descuento debe ser menor a 100' })
  promo_discount_pct?: number | null;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;

  @IsOptional()
  attributes?: Record<string, any>;

  @IsOptional()
  @IsIn(['PRODUCT', 'SERVICE'], { message: 'El tipo debe ser PRODUCT o SERVICE' })
  type?: 'PRODUCT' | 'SERVICE';

  @IsOptional()
  @IsBoolean()
  tracksBatches?: boolean;

  @IsOptional()
  @IsBoolean()
  confirm?: boolean;

  @IsOptional()
  @IsBoolean()
  priceOverridden?: boolean;

  @IsOptional()
  @IsBoolean()
  price_overridden?: boolean;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(500, { message: 'El motivo del ajuste no puede superar los 500 caracteres' })
  stockAdjustmentReason?: string;

  // 358a: Garantía a nivel de producto (null = hereda de la categoría)
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsBoolean()
  warrantyEnabled?: boolean | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt({ message: 'La duración de la garantía debe ser un número entero.' })
  @Min(1, { message: 'La duración de la garantía debe ser al menos 1.' })
  warrantyDuration?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  @IsIn(WARRANTY_UNITS, { message: 'La unidad de garantía debe ser DAYS, MONTHS o YEARS.' })
  warrantyUnit?: WarrantyUnit | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @SanitizeText()
  @IsString()
  @MaxLength(2000, { message: 'Los términos de garantía no pueden superar los 2000 caracteres.' })
  warrantyTerms?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsBoolean()
  warrantyRequiresSerial?: boolean | null;

  // 373a: Tipo de producto en farmacia ('MEDICINE' | 'SUPPLY'); ignorado en otros rubros
  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  pharmacyItemType?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsString()
  pharmacy_item_type?: string | null;

  // 380a: Separación de Servicio y Combo
  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsIn(SERVICE_KINDS, { message: 'El campo serviceKind debe ser SERVICE o COMBO.' })
  serviceKind?: ServiceKind | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsIn(COMPONENTS_PRICING_MODES, {
    message: 'El campo componentsPricing debe ser INCLUDED o CHARGED.',
  })
  componentsPricing?: ComponentsPricingMode | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsIn(COMBO_PRICING_MODES, {
    message: 'El campo comboPricingMode debe ser FIXED o SUM.',
  })
  comboPricingMode?: ComboPricingMode | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @Type(() => Number)
  @IsNumber({}, { message: 'La mano de obra debe ser un número válido.' })
  @Min(0, { message: 'La mano de obra debe ser mayor o igual a 0.' })
  laborPrice?: number | null;

  @IsOptional()
  @IsArray({ message: 'Los componentes deben enviarse como una lista.' })
  @ValidateNested({ each: true })
  @Type(() => RecipeComponentItemDto)
  components?: RecipeComponentItemDto[];
}
