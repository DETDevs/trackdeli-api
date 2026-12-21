import {
  ArrayMaxSize,
  IsArray,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export const PACKAGING_SUGGESTION_MAX_ITEMS = 200;

export class PackagingSuggestionItemDto {
  @IsString()
  productId: string;

  @Type(() => Number)
  @IsNumber({}, { message: 'La cantidad debe ser un número válido.' })
  @Min(0.001, { message: 'La cantidad debe ser mayor que 0.' })
  quantity: number;

  @Type(() => Number)
  @IsNumber({}, { message: 'El costo unitario debe ser un número válido.' })
  @Min(0, { message: 'El costo unitario no puede ser negativo.' })
  unitCost: number;

  @IsOptional()
  @IsString()
  @MaxLength(60)
  unitText?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  description?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  supplierCode?: string;
}

export class PackagingSuggestionDto {
  @IsOptional()
  @IsString()
  supplierId?: string;

  @IsArray()
  @ArrayMaxSize(PACKAGING_SUGGESTION_MAX_ITEMS, {
    message: `No se pueden consultar más de ${PACKAGING_SUGGESTION_MAX_ITEMS} líneas a la vez.`,
  })
  @ValidateNested({ each: true })
  @Type(() => PackagingSuggestionItemDto)
  items: PackagingSuggestionItemDto[];
}
