import { Type } from 'class-transformer';
import {
  ArrayMinSize,
  IsArray,
  IsEnum,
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
import { PosPaymentMethod } from '@prisma/client';
import { SanitizeText } from '../../../../common/decorators/sanitize-text.decorator';
import { PaymentDto } from '../../sales/dto/create-sale.dto';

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

  @IsOptional()
  @IsString({ message: 'expectedUpdatedAt debe ser una fecha ISO válida.' })
  expectedUpdatedAt?: string;
}

export class CancelPreorderDto {
  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(500)
  reason?: string;
}

export class BatchPreorderIdsDto {
  @IsArray({ message: 'orderIds debe ser una lista de pedidos.' })
  @ArrayMinSize(1, { message: 'Debés seleccionar al menos un pedido.' })
  @IsString({ each: true, message: 'Cada identificador de pedido debe ser texto.' })
  orderIds: string[];
}

export class ShortageItemInputDto {
  @IsString({ message: 'itemId es obligatorio en cada línea.' })
  @IsNotEmpty({ message: 'itemId es obligatorio en cada línea.' })
  itemId: string;

  @Type(() => Number)
  @IsNumber({}, { message: 'La cantidad preparada debe ser un número.' })
  @Min(0, { message: 'La cantidad preparada no puede ser negativa.' })
  preparedQty: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'La cantidad de regalía debe ser un número.' })
  @Min(0, { message: 'La cantidad de regalía no puede ser negativa.' })
  bonusQty?: number;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(300)
  reason?: string;
}

export class ShortagePreorderDto {
  @IsArray({ message: 'items debe ser una lista de líneas a ajustar.' })
  @ArrayMinSize(1, { message: 'Debés enviar al menos una línea para ajustar.' })
  @ValidateNested({ each: true })
  @Type(() => ShortageItemInputDto)
  items: ShortageItemInputDto[];

  @IsOptional()
  @IsString({ message: 'expectedUpdatedAt debe ser una fecha ISO válida.' })
  expectedUpdatedAt?: string;
}

export class DeliverPreorderItemInputDto {
  @IsString({ message: 'itemId es obligatorio en cada línea.' })
  @IsNotEmpty({ message: 'itemId es obligatorio en cada línea.' })
  itemId: string;

  @Type(() => Number)
  @IsNumber({}, { message: 'La cantidad entregada debe ser un número.' })
  @Min(0, { message: 'La cantidad entregada no puede ser negativa.' })
  deliveredQty: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber({}, { message: 'La cantidad de regalía entregada debe ser un número.' })
  @Min(0, { message: 'La cantidad de regalía entregada no puede ser negativa.' })
  deliveredBonusQty?: number;
}

export class DeliverPreorderDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  clientRequestId?: string;

  @IsOptional()
  @IsArray({ message: 'items debe ser una lista de líneas entregadas.' })
  @ValidateNested({ each: true })
  @Type(() => DeliverPreorderItemInputDto)
  items?: DeliverPreorderItemInputDto[];

  @IsOptional()
  @IsIn(['CONTADO', 'CREDITO'], { message: 'La condición de pago debe ser CONTADO o CREDITO.' })
  paymentCondition?: 'CONTADO' | 'CREDITO';

  @IsOptional()
  @IsString()
  cashRegisterId?: string;

  @IsOptional()
  @IsEnum(PosPaymentMethod)
  paymentMethod?: PosPaymentMethod;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  amountPaid?: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  reference?: string;

  @IsOptional()
  @IsString()
  bankId?: string;

  @IsOptional()
  @IsString()
  bankName?: string;

  @IsOptional()
  @IsString()
  currency?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  exchangeRate?: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PaymentDto)
  payments?: PaymentDto[];

  @IsOptional()
  @IsString()
  approvalToken?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(500)
  notes?: string;
}

export class NotDeliveredPreorderDto {
  @IsIn(['CLOSED', 'REJECTED', 'NO_MONEY', 'OTHER'], {
    message: 'El motivo debe ser CLOSED, REJECTED, NO_MONEY u OTHER.',
  })
  reason: 'CLOSED' | 'REJECTED' | 'NO_MONEY' | 'OTHER';

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(500)
  notes?: string;
}
