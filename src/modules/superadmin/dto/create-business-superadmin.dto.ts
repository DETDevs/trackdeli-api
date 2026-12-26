import { IsArray, IsBoolean, IsDateString, IsEmail, IsEnum, IsIn, IsInt, IsNotEmpty, IsNumber, IsObject, IsOptional, IsString, Max, Min, MinLength, ValidateIf, ValidateNested } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { BusinessProductType, BusinessType, PosVertical, PaymentMethod } from '@prisma/client';
import { SanitizeText } from '../../../common/decorators/sanitize-text.decorator';
import {
  ALLOWED_SALE_MODALITIES,
  SaleModalityInput,
  UpsertCommercialAgreementDto,
} from '../commercial/dto/upsert-commercial-agreement.dto';
import { COBROS_VERTICALS, CobrosVertical } from '../../../common/utils/cobros.util';

export class InitialProductConfigDto {
  @IsEnum(BusinessProductType)
  productType: BusinessProductType;

  @IsOptional()
  @IsNumber()
  @Min(0)
  monthlyPrice?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(4)
  maxRouteSellers?: number;

  @IsOptional()
  @IsIn(['WITH_MEMBERSHIP', 'OWN_PERIOD'])
  billingMode?: 'WITH_MEMBERSHIP' | 'OWN_PERIOD';

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  trialDays?: number;
}

export class FirstPaymentDto {
  @IsOptional()
  @IsNumber()
  @Min(0)
  amount?: number;

  @IsOptional()
  @IsEnum(PaymentMethod)
  paymentMethod?: PaymentMethod;

  @IsOptional()
  @IsDateString()
  paidAt?: string;

  @IsOptional()
  @IsString()
  notes?: string;

  @IsOptional()
  @IsString()
  paymentProofUrl?: string;
}

export class EncargadoDto {
  @SanitizeText()
  @IsString()
  @IsNotEmpty()
  name: string;

  @Transform(({ value }) => (typeof value === 'string' ? value.trim() : value))
  @IsEmail()
  @IsNotEmpty()
  email: string;

  @IsString()
  @MinLength(6)
  password: string;
}

export class CreateBusinessSuperAdminDto {
  @SanitizeText()
  @IsString()
  @IsNotEmpty()
  name: string;

  @IsOptional()
  @SanitizeText()
  @IsString()
  type?: string;

  @IsOptional()
  @IsString()
  industryId?: string;

  @IsOptional()
  @IsString()
  organizationId?: string;

  @IsOptional()
  @IsIn(['SINGLE', 'NEW_GROUP', 'EXISTING_GROUP'])
  branchMode?: 'SINGLE' | 'NEW_GROUP' | 'EXISTING_GROUP';

  @IsOptional()
  @SanitizeText()
  @IsString()
  groupName?: string;

  @IsOptional()
  @IsIn(['SHARED', 'COPY_ONCE', 'EMPTY'])
  productsMode?: 'SHARED' | 'COPY_ONCE' | 'EMPTY';

  @IsOptional()
  @IsString()
  sourceBusinessId?: string;

  @IsOptional()
  @IsBoolean()
  enableSharedCatalog?: boolean;

  @IsOptional()
  @IsIn(['NEW', 'EXISTING'])
  managerMode?: 'NEW' | 'EXISTING';

  @IsOptional()
  @IsString()
  managerUserId?: string;

  @IsOptional()
  @IsString()
  ownerUserId?: string;

  @IsString()
  @IsOptional()
  whatsappNumber?: string;

  @IsString()
  @IsOptional()
  whatsappDisplay?: string;

  @IsOptional()
  @IsEnum(BusinessType)
  businessType?: BusinessType;

  @IsOptional()
  @IsNumber()
  @Min(0)
  commissionRate?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  altCommissionRate?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  altCommissionDistanceKm?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  dispatchTimeoutMin?: number;

  @IsOptional()
  @IsBoolean()
  hasDelivery?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  deliveryMonthlyFee?: number;

  @IsOptional()
  @IsBoolean()
  hasPOS?: boolean;

  @IsOptional()
  @IsEnum(PosVertical)
  posVertical?: PosVertical;

  @IsOptional()
  @IsNumber()
  @Min(0)
  posMonthlyFee?: number;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1)
  maxDevices?: number | null;

  @IsOptional()
  @IsBoolean()
  webAdminEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  webBillingEnabled?: boolean;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(0)
  maxWebDevices?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(0)
  @Max(50)
  maxMobileDevices?: number | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsNumber()
  @Min(0)
  webBillingMonthlyUsd?: number | null;

  @IsOptional()
  @IsIn(['RESTAURANTE', 'TALLER', null])
  salonProfile?: 'RESTAURANTE' | 'TALLER' | null;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsInt()
  @Min(1)
  trialHours?: number | null;

  @IsOptional()
  @IsBoolean()
  hasCarteraCobro?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  carteraMonthlyFee?: number;

  @IsOptional()
  @IsBoolean()
  hasCitas?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  citasMonthlyFee?: number;

  @IsOptional()
  @IsBoolean()
  hasPreventa?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  preventaMonthlyFee?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(4)
  maxRouteSellers?: number;

  @IsOptional()
  @IsIn(['WITH_MEMBERSHIP', 'OWN_PERIOD'])
  preventaBillingMode?: 'WITH_MEMBERSHIP' | 'OWN_PERIOD';

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  preventaTrialDays?: number;

  @IsOptional()
  @IsIn(['WITH_MEMBERSHIP', 'OWN_PERIOD'])
  carteraBillingMode?: 'WITH_MEMBERSHIP' | 'OWN_PERIOD';

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  carteraTrialDays?: number;

  @IsOptional()
  @IsIn(['WITH_MEMBERSHIP', 'OWN_PERIOD'])
  citasBillingMode?: 'WITH_MEMBERSHIP' | 'OWN_PERIOD';

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  citasTrialDays?: number;

  @IsOptional()
  @IsIn(['WITH_MEMBERSHIP', 'OWN_PERIOD'])
  deliveryBillingMode?: 'WITH_MEMBERSHIP' | 'OWN_PERIOD';

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(30)
  deliveryTrialDays?: number;

  // 360e: NEXOL Cobros en el alta de negocio
  @IsOptional()
  @IsBoolean()
  hasCobros?: boolean;

  @IsOptional()
  @ValidateIf((o) => Boolean(o.hasCobros) || o.cobrosVertical !== undefined)
  @IsIn(COBROS_VERTICALS, {
    message: 'La vertical de NEXOL Cobros debe ser COLEGIO, AGUA o GENERICO.',
  })
  cobrosVertical?: CobrosVertical;

  @IsOptional()
  @ValidateIf((_, v) => v !== null)
  @IsNumber()
  @Min(0)
  cobrosMonthlyFee?: number | null;

  @IsOptional()
  @IsBoolean()
  cobrosOfflineLoginEnabled?: boolean;

  @IsOptional()
  @IsInt()
  @Min(1, { message: 'cobrosMaxOfflineDays debe estar entre 1 y 30.' })
  @Max(30, { message: 'cobrosMaxOfflineDays debe estar entre 1 y 30.' })
  cobrosMaxOfflineDays?: number;

  @IsOptional()
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => InitialProductConfigDto)
  productConfigs?: InitialProductConfigDto[];

  @IsOptional()
  @IsBoolean()
  tracksBatches?: boolean;

  @IsOptional()
  @IsBoolean()
  useListPrice?: boolean;

  @IsOptional()
  @IsNumber()
  @Min(0)
  defaultMarkupPct?: number;

  @IsOptional()
  @IsBoolean()
  autoUpdatePriceOnPurchase?: boolean;

  @IsOptional()
  @IsBoolean()
  twoStepSaleEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  distributorFeaturesEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  warrantiesEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  userPermissionsEnabled?: boolean;

  @IsOptional()
  @IsIn(['CONTINUE_ORIGINAL', 'RESTART', 'NONE'], {
    message:
      'La política de reemplazo de garantía debe ser CONTINUE_ORIGINAL, RESTART o NONE.',
  })
  warrantyReplacementPolicy?: 'CONTINUE_ORIGINAL' | 'RESTART' | 'NONE';

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsInt({ message: 'El límite de reemplazos por unidad debe ser un número entero.' })
  @Min(1, { message: 'El límite de reemplazos por unidad debe estar entre 1 y 10.' })
  @Max(10, { message: 'El límite de reemplazos por unidad debe estar entre 1 y 10.' })
  warrantyMaxReplacementsPerUnit?: number | null;

  @IsOptional()
  @IsIn(['BLOCK', 'REQUIRE_AUTHORIZATION'], {
    message: 'La acción al alcanzar el límite debe ser BLOCK o REQUIRE_AUTHORIZATION.',
  })
  warrantyLimitAction?: 'BLOCK' | 'REQUIRE_AUTHORIZATION';

  @IsOptional()
  @IsNumber()
  @Min(1)
  twoStepTicketTtlHours?: number;

  @IsOptional()
  @IsBoolean()
  deliveryChannelEnabled?: boolean;

  @IsOptional()
  @IsBoolean()
  pedidosYaChannelEnabled?: boolean;

  @IsObject()
  @IsOptional()
  @ValidateNested()
  @Type(() => EncargadoDto)
  encargado?: EncargadoDto;

  @IsOptional()
  @IsIn(['TRIAL', 'PAID'])
  startType?: 'TRIAL' | 'PAID';

  @IsOptional()
  @IsNumber()
  @Min(1)
  trialDays?: number;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => FirstPaymentDto)
  firstPayment?: FirstPaymentDto;

  @IsOptional()
  @IsIn(ALLOWED_SALE_MODALITIES)
  saleModality?: SaleModalityInput;

  @IsOptional()
  @IsObject()
  @ValidateNested()
  @Type(() => UpsertCommercialAgreementDto)
  commercial?: UpsertCommercialAgreementDto;
}
