import { IsIn, IsOptional } from 'class-validator';
import { MOBILE_DEVICE_SCOPES, MobileDeviceScope } from '../mobile-device-access.util';

export class CreateMobilePairingCodeDto {
  @IsOptional()
  @IsIn(MOBILE_DEVICE_SCOPES, {
    message: 'El tipo de código debe ser POS o PREVENTA.',
  })
  scope?: MobileDeviceScope;
}
