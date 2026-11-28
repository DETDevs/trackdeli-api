import { Type } from 'class-transformer';
import {
  IsBoolean,
  IsEmail,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
  ValidateIf,
} from 'class-validator';
import { SanitizeText } from '../../../../common/decorators/sanitize-text.decorator';

export class CreatePreventaCustomerDto {
  @SanitizeText()
  @IsString({ message: 'El nombre del cliente debe ser texto.' })
  @IsNotEmpty({ message: 'El nombre del negocio o cliente es obligatorio.' })
  @MaxLength(100, { message: 'El nombre no puede superar los 100 caracteres.' })
  name: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(120)
  contactName?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(30)
  phone?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(30)
  whatsapp?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(30)
  ruc?: string | null;

  @IsOptional()
  @IsEmail({}, { message: 'El correo electrónico no es válido.' })
  @MaxLength(255)
  email?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(300)
  address?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(300)
  lastAddressText?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(100)
  municipality?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(100)
  department?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(300)
  reference?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(300)
  deliveryReference?: string | null;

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
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  lastLatitude?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  lastLongitude?: number | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(1000)
  notes?: string | null;

  // Campos exclusivos de ENCARGADO / SUPERADMIN (ignorados si los envía PREVENTISTA)
  @IsOptional()
  @IsString()
  routeId?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  visitOrder?: number | null;

  @IsOptional()
  @IsString()
  assignedSellerId?: string | null;

  @IsOptional()
  @IsIn(['RETAIL', 'WHOLESALE'], { message: 'El tipo de precio debe ser RETAIL o WHOLESALE.' })
  priceTier?: 'RETAIL' | 'WHOLESALE';

  @IsOptional()
  @IsIn(['CONTADO', 'CREDITO'], { message: 'La condición de pago debe ser CONTADO o CREDITO.' })
  paymentCondition?: 'CONTADO' | 'CREDITO';

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  creditLimit?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(365)
  creditTermDays?: number | null;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class UpdatePreventaCustomerDto {
  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(100)
  name?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(120)
  contactName?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(30)
  phone?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(30)
  whatsapp?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(30)
  ruc?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== '')
  @IsEmail({}, { message: 'El correo electrónico no es válido.' })
  @MaxLength(255)
  email?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(300)
  address?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(300)
  lastAddressText?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(100)
  municipality?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(100)
  department?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(300)
  reference?: string | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(300)
  deliveryReference?: string | null;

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
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsNumber()
  @Min(-90)
  @Max(90)
  lastLatitude?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsNumber()
  @Min(-180)
  @Max(180)
  lastLongitude?: number | null;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(1000)
  notes?: string | null;

  @IsOptional()
  @IsString()
  routeId?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  visitOrder?: number | null;

  @IsOptional()
  @IsString()
  assignedSellerId?: string | null;

  @IsOptional()
  @IsIn(['RETAIL', 'WHOLESALE'], { message: 'El tipo de precio debe ser RETAIL o WHOLESALE.' })
  priceTier?: 'RETAIL' | 'WHOLESALE';

  @IsOptional()
  @IsIn(['CONTADO', 'CREDITO'], { message: 'La condición de pago debe ser CONTADO o CREDITO.' })
  paymentCondition?: 'CONTADO' | 'CREDITO';

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  creditLimit?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(365)
  creditTermDays?: number | null;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class ApprovePreventaCustomerDto {
  @IsOptional()
  @IsString()
  routeId?: string | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsInt()
  @Min(1)
  visitOrder?: number | null;

  @IsOptional()
  @IsString()
  assignedSellerId?: string | null;

  @IsOptional()
  @IsIn(['RETAIL', 'WHOLESALE'], { message: 'El tipo de precio debe ser RETAIL o WHOLESALE.' })
  priceTier?: 'RETAIL' | 'WHOLESALE';

  @IsOptional()
  @IsIn(['CONTADO', 'CREDITO'], { message: 'La condición de pago debe ser CONTADO o CREDITO.' })
  paymentCondition?: 'CONTADO' | 'CREDITO';

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  creditLimit?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @Type(() => Number)
  @IsInt()
  @Min(0)
  @Max(365)
  creditTermDays?: number | null;
}
