import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsIn,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { SanitizeText } from '../../../../common/decorators/sanitize-text.decorator';

export class PreorderItemInputDto {
  @IsOptional()
  @IsString()
  id?: string;

  @IsString({ message: 'productId es obligatorio en cada línea.' })
  @IsNotEmpty({ message: 'productId es obligatorio en cada línea.' })
  productId: string;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== '')
  @IsString()
  presentationId?: string | null;

  @Type(() => Number)
  @IsNumber({}, { message: 'La cantidad debe ser un número.' })
  @Min(0.001, { message: 'La cantidad debe ser mayor a cero.' })
  quantity: number;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsNumber({}, { message: 'El precio unitario debe ser un número.' })
  @Min(0, { message: 'El precio unitario no puede ser negativo.' })
  unitPrice?: number | null;
}

export class CreatePreorderDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  clientRequestId?: string;

  @IsString({ message: 'El cliente es obligatorio.' })
  @IsNotEmpty({ message: 'El cliente es obligatorio.' })
  customerId: string;

  @IsArray({ message: 'Debes incluir al menos un producto en el pedido.' })
  @ArrayMinSize(1, { message: 'Debes incluir al menos un producto en el pedido.' })
  @ValidateNested({ each: true })
  @Type(() => PreorderItemInputDto)
  items: PreorderItemInputDto[];

  @IsOptional()
  @IsIn(['CONTADO', 'CREDITO'], { message: 'La condición de pago debe ser CONTADO o CREDITO.' })
  paymentCondition?: 'CONTADO' | 'CREDITO';

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== '')
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'La fecha de entrega debe tener formato YYYY-MM-DD.',
  })
  deliveryDate?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(1000)
  notes?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  latitude?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  longitude?: number | null;
}

export class UpdatePreorderDto {
  @IsOptional()
  @IsArray({ message: 'items debe ser una lista de productos.' })
  @ArrayMinSize(1, { message: 'El pedido debe tener al menos un producto.' })
  @ValidateNested({ each: true })
  @Type(() => PreorderItemInputDto)
  items?: PreorderItemInputDto[];

  @IsOptional()
  @IsIn(['CONTADO', 'CREDITO'], { message: 'La condición de pago debe ser CONTADO o CREDITO.' })
  paymentCondition?: 'CONTADO' | 'CREDITO';

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== '')
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'La fecha de entrega debe tener formato YYYY-MM-DD.',
  })
  deliveryDate?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(1000)
  notes?: string | null;
}

export class CancelPreorderDto {
  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(500)
  reason?: string;
}
