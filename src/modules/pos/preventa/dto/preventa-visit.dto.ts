import { Type } from 'class-transformer';
import {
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
} from 'class-validator';
import { SanitizeText } from '../../../../common/decorators/sanitize-text.decorator';

export const NO_ORDER_REASONS = [
  'CLOSED',
  'HAS_STOCK',
  'NO_MONEY',
  'OWNER_ABSENT',
  'OTHER',
] as const;

export type NoOrderReason = (typeof NO_ORDER_REASONS)[number];

export class CreateNoOrderVisitDto {
  @IsString({ message: 'El cliente es obligatorio.' })
  @IsNotEmpty({ message: 'El cliente es obligatorio.' })
  customerId: string;

  @IsString({ message: 'El motivo es obligatorio.' })
  @IsIn(NO_ORDER_REASONS, {
    message: 'El motivo debe ser CLOSED, HAS_STOCK, NO_MONEY, OWNER_ABSENT u OTHER.',
  })
  noOrderReason: NoOrderReason;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(500, { message: 'Las notas no pueden superar los 500 caracteres.' })
  noOrderNotes?: string | null;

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

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== '')
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'La fecha de visita debe tener formato YYYY-MM-DD.',
  })
  visitDate?: string;

  @IsString({ message: 'El identificador de solicitud (clientRequestId) es obligatorio.' })
  @IsNotEmpty({ message: 'El identificador de solicitud (clientRequestId) es obligatorio.' })
  @MaxLength(100)
  clientRequestId: string;
}
