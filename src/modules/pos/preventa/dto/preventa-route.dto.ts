import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { SanitizeText } from '../../../../common/decorators/sanitize-text.decorator';

export class CreatePreventaRouteDto {
  @SanitizeText()
  @IsString({ message: 'El nombre de la ruta debe ser texto.' })
  @IsNotEmpty({ message: 'El nombre de la ruta es obligatorio.' })
  @MaxLength(120, { message: 'El nombre de la ruta no puede superar los 120 caracteres.' })
  name: string;

  @IsString({ message: 'El vendedor de la ruta es obligatorio.' })
  @IsNotEmpty({ message: 'El vendedor de la ruta es obligatorio.' })
  sellerId: string;

  @IsArray({ message: 'Los días de visita deben enviarse en una lista.' })
  @ArrayMinSize(1, { message: 'Debes seleccionar al menos un día de visita.' })
  @Type(() => Number)
  @IsInt({ each: true, message: 'Cada día de visita debe ser un entero entre 0 (domingo) y 6 (sábado).' })
  @Min(0, { each: true })
  @Max(6, { each: true })
  visitDays: number[];

  @IsOptional()
  @IsIn(['WEEKLY', 'BIWEEKLY'], { message: 'La frecuencia debe ser WEEKLY o BIWEEKLY.' })
  visitFrequency?: 'WEEKLY' | 'BIWEEKLY';

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== '')
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'La fecha ancla quincenal debe tener formato YYYY-MM-DD.',
  })
  biweeklyAnchorDate?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(1000)
  notes?: string | null;
}

export class UpdatePreventaRouteDto {
  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(120)
  name?: string;

  @IsOptional()
  @IsString()
  @IsNotEmpty()
  sellerId?: string;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1, { message: 'Debes seleccionar al menos un día de visita.' })
  @Type(() => Number)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(6, { each: true })
  visitDays?: number[];

  @IsOptional()
  @IsIn(['WEEKLY', 'BIWEEKLY'], { message: 'La frecuencia debe ser WEEKLY o BIWEEKLY.' })
  visitFrequency?: 'WEEKLY' | 'BIWEEKLY';

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== '')
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'La fecha ancla quincenal debe tener formato YYYY-MM-DD.',
  })
  biweeklyAnchorDate?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(1000)
  notes?: string | null;
}

export class SetRouteCustomersDto {
  @IsArray({ message: 'customerIds debe ser una lista de identificadores de clientes.' })
  @IsString({ each: true })
  customerIds: string[];
}

export class ReassignRouteSellerDto {
  @IsString({ message: 'fromSellerId es obligatorio.' })
  @IsNotEmpty({ message: 'Debes indicar el vendedor de origen.' })
  fromSellerId: string;

  @IsString({ message: 'toSellerId es obligatorio.' })
  @IsNotEmpty({ message: 'Debes indicar el vendedor de destino.' })
  toSellerId: string;
}
