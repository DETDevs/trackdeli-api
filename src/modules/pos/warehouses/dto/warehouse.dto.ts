import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { SanitizeText } from '../../../../common/decorators/sanitize-text.decorator';

export class CreateWarehouseDto {
  @SanitizeText()
  @IsString({ message: 'El nombre de la bodega es obligatorio.' })
  @IsNotEmpty({ message: 'El nombre de la bodega es obligatorio.' })
  @MaxLength(100, { message: 'El nombre de la bodega no puede superar 100 caracteres.' })
  name: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(30, { message: 'El código de la bodega no puede superar 30 caracteres.' })
  code?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class UpdateWarehouseDto {
  @IsOptional()
  @SanitizeText()
  @IsString()
  @IsNotEmpty({ message: 'El nombre de la bodega no puede estar vacío.' })
  @MaxLength(100, { message: 'El nombre de la bodega no puede superar 100 caracteres.' })
  name?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(30)
  code?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(500)
  notes?: string | null;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class CreateWarehouseTransferItemDto {
  @IsString({ message: 'El producto es obligatorio en cada línea.' })
  @IsNotEmpty({ message: 'El producto es obligatorio en cada línea.' })
  productId: string;

  @IsOptional()
  @IsString()
  presentationId?: string | null;

  @Type(() => Number)
  @IsNumber({}, { message: 'La cantidad debe ser un número.' })
  @Min(0.001, { message: 'La cantidad debe ser mayor a cero.' })
  quantity: number;
}

export class CreateWarehouseTransferDto {
  @IsString({ message: 'La bodega de origen es obligatoria.' })
  @IsNotEmpty({ message: 'La bodega de origen es obligatoria.' })
  fromWarehouseId: string;

  @IsString({ message: 'La bodega de destino es obligatoria.' })
  @IsNotEmpty({ message: 'La bodega de destino es obligatoria.' })
  toWarehouseId: string;

  @IsArray({ message: 'Debés incluir al menos un producto en el traspaso.' })
  @ArrayMinSize(1, { message: 'Debés incluir al menos un producto en el traspaso.' })
  @ValidateNested({ each: true })
  @Type(() => CreateWarehouseTransferItemDto)
  items: CreateWarehouseTransferItemDto[];

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(500)
  notes?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  clientRequestId?: string;
}

export class VoidWarehouseTransferDto {
  @SanitizeText()
  @IsString({ message: 'Indicá el motivo de la anulación.' })
  @IsNotEmpty({ message: 'Indicá el motivo de la anulación.' })
  @MaxLength(500)
  reason: string;
}
