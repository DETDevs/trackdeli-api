import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  ValidateNested,
} from 'class-validator';
import { SanitizeText } from '../../../../common/decorators/sanitize-text.decorator';

export class CreateTransferItemDto {
  @IsString({ message: 'El producto es obligatorio.' })
  @IsNotEmpty({ message: 'El producto es obligatorio.' })
  productId: string;

  @Type(() => Number)
  @IsNumber({}, { message: 'La cantidad debe ser un número.' })
  @Min(0.001, { message: 'La cantidad a enviar debe ser mayor a 0.' })
  qty: number;

  @IsOptional()
  @IsString({ message: 'El identificador de presentación debe ser texto.' })
  presentationId?: string;
}

export class CreateTransferDto {
  @IsString({ message: 'La sucursal destino es obligatoria.' })
  @IsNotEmpty({ message: 'La sucursal destino es obligatoria.' })
  toBusinessId: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(500, { message: 'Las notas no pueden superar los 500 caracteres.' })
  notes?: string;

  @IsArray({ message: 'Debés indicar al menos un producto para trasladar.' })
  @ArrayMinSize(1, { message: 'Debés indicar al menos un producto para trasladar.' })
  @ValidateNested({ each: true })
  @Type(() => CreateTransferItemDto)
  items: CreateTransferItemDto[];
}
