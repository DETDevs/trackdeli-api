import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';

export const PREVIEW_PRICE_SUGGESTIONS_MAX_ITEMS = 500;

export class PreviewPriceSuggestionItemDto {
  @IsString()
  productId: string;

  @IsNumber()
  @Min(0)
  unitCost: number;

  @IsOptional()
  @IsNumber()
  @Min(0.0001)
  conversionFactor?: number;

  @IsOptional()
  @IsString()
  presentationId?: string;

  @IsOptional()
  @IsBoolean()
  updatePrice?: boolean;
}

export class PreviewPriceSuggestionsDto {
  @IsOptional()
  @IsString()
  supplierId?: string;

  @IsArray()
  @ArrayMaxSize(PREVIEW_PRICE_SUGGESTIONS_MAX_ITEMS, {
    message: `No se pueden consultar más de ${PREVIEW_PRICE_SUGGESTIONS_MAX_ITEMS} líneas a la vez.`,
  })
  @ValidateNested({ each: true })
  @Type(() => PreviewPriceSuggestionItemDto)
  items: PreviewPriceSuggestionItemDto[];
}
