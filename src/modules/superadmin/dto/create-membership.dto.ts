import {
  IsArray,
  IsDateString,
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Min,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { BusinessProductType, MembershipStatus, MembershipType, PaymentMethod } from '@prisma/client';
import { SanitizeText } from '../../../common/decorators/sanitize-text.decorator';

export class CreateMembershipDto {
  @IsString()
  @IsNotEmpty()
  businessId: string;

  /**
   * 328a — Opcional: si se envía, el pago corresponde a un producto con fecha propia (OWN_PERIOD)
   * y se calcula sobre la vigencia de ese producto sin tocar la membresía del negocio.
   */
  @IsEnum(BusinessProductType)
  @IsOptional()
  productType?: BusinessProductType;

  @IsEnum(MembershipType)
  @IsOptional()
  type?: MembershipType;

  @IsEnum(['CONTINUE', 'TODAY', 'CUSTOM'])
  @IsOptional()
  startMode?: 'CONTINUE' | 'TODAY' | 'CUSTOM';

  @IsNumber()
  @Min(1)
  @IsOptional()
  trialDays?: number;

  @IsDateString()
  @IsOptional()
  startDate?: string;

  @IsDateString()
  @IsOptional()
  endDate?: string;

  @IsNumber()
  @Min(0)
  amount: number;

  @IsString()
  @IsOptional()
  currency?: string;

  @IsEnum(PaymentMethod)
  @IsOptional()
  paymentMethod?: PaymentMethod;

  @IsDateString()
  @IsOptional()
  paidAt?: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  notes?: string;

  @IsEnum(MembershipStatus)
  @IsOptional()
  status?: MembershipStatus;

  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  businessProductSubscriptionIds?: string[];

  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  businessProductSubscriptionId?: string[];

  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => MembershipProductItemDto)
  @IsOptional()
  products?: MembershipProductItemDto[];
}

export class MembershipProductItemDto {
  @IsString()
  @IsNotEmpty()
  businessProductSubscriptionId: string;

  @IsNumber()
  @Min(0)
  @IsOptional()
  amountAttributed?: number;
}
