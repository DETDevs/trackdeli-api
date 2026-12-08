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

export class ReceiveTransferItemDto {
  @IsString({ message: 'El identificador de línea (itemId) es obligatorio.' })
  @IsNotEmpty({ message: 'El identificador de línea (itemId) es obligatorio.' })
  itemId: string;

  @Type(() => Number)
  @IsNumber({}, { message: 'La cantidad recibida debe ser un número.' })
  @Min(0, { message: 'La cantidad recibida no puede ser negativa.' })
  qtyReceived: number;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(500, {
    message: 'El motivo de diferencia no puede superar los 500 caracteres.',
  })
  diffReason?: string;
}

export class ReceiveTransferDto {
  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(500, {
    message: 'Las notas de recepción no pueden superar los 500 caracteres.',
  })
  receiveNotes?: string;

  @IsArray({ message: 'Debés confirmar las líneas recibidas del traslado.' })
  @ArrayMinSize(1, { message: 'Debés confirmar al menos una línea del traslado.' })
  @ValidateNested({ each: true })
  @Type(() => ReceiveTransferItemDto)
  items: ReceiveTransferItemDto[];
}
