import { Body, Controller, Get, Headers, Param, Patch, Post, Query, UseGuards } from '@nestjs/common';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { PosGuard } from '../../../common/guards/pos.guard';
import { SkipMembershipCheck } from '../../../common/decorators/skip-membership.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { PosDeviceStatus, UserRole } from '@prisma/client';
import { resolveBusinessId } from '../pos.utils';
import { PosDevicesService } from './pos-devices.service';
import { UpdateDeviceDto } from './dto/update-device.dto';
import { MobileDeviceScope } from './mobile-device-access.util';

@SkipMembershipCheck()
@UseGuards(JwtAuthGuard, PosGuard)
@Controller('pos/devices')
export class PosDevicesController {
  constructor(private readonly service: PosDevicesService) {}

  @Get('offline-credentials')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.VENDEDOR, UserRole.SUPERADMIN)
  @RequirePermission({ bypass: 'BOOTSTRAP' })
  getOfflineCredentials(
    @CurrentUser() user: JwtPayload,
    @Headers('x-device-id') deviceId?: string,
    @Headers('x-device-secret') deviceSecret?: string,
    @Query('businessId') qBid?: string,
  ) {
    const businessId = resolveBusinessId(user, qBid);
    return this.service.getOfflineCredentials(businessId, user, deviceId, deviceSecret);
  }

  @Post('offline-barcode-block')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  @RequirePermission({ bypass: 'BOOTSTRAP' })
  requestOfflineBarcodeBlock(
    @CurrentUser() user: JwtPayload,
    @Headers('x-device-id') deviceId?: string,
    @Headers('x-device-secret') deviceSecret?: string,
    @Body() body?: { currentNext?: number; clientRequestId?: string; forceNew?: boolean },
    @Query('businessId') qBid?: string,
  ) {
    const businessId = resolveBusinessId(user, qBid);
    return this.service.requestOfflineBarcodeBlock(
      businessId,
      user,
      deviceId,
      deviceSecret,
      body,
    );
  }

  @Get('mobile-quotas')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN, UserRole.CAJERO)
  @RequirePermission('settings', 'VIEW')
  getMobileQuotas(@CurrentUser() user: JwtPayload, @Query('businessId') qBid?: string) {
    const businessId = resolveBusinessId(user, qBid);
    return this.service.getMobileQuotas(businessId);
  }

  @Get()
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN, UserRole.CAJERO)
  @RequirePermission('settings', 'VIEW')
  getDevices(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
    @Query('scope') rawScope?: string,
    @Query('includeQuotas') includeQuotas?: string,
  ) {
    const businessId = resolveBusinessId(user, qBid);
    const upperScope = String(rawScope || '').trim().toUpperCase();
    const scope: MobileDeviceScope | undefined =
      upperScope === 'POS' || upperScope === 'PREVENTA'
        ? (upperScope as MobileDeviceScope)
        : undefined;
    if (includeQuotas === 'true' || includeQuotas === '1') {
      return this.service.getBusinessDevicesWithQuotas(businessId, scope);
    }
    return this.service.getBusinessDevices(businessId, scope);
  }

  @Patch(':id')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('settings', 'EDIT', { noRoleBypass: true })
  updateDevice(
    @Param('id') id: string,
    @Body() dto: UpdateDeviceDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    const businessId = resolveBusinessId(user, qBid);
    return this.service.updateDevice(businessId, id, dto, user);
  }

  @Patch(':id/revoke')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('settings', 'EDIT', { noRoleBypass: true })
  revokeDevice(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    const businessId = resolveBusinessId(user, qBid);
    return this.service.updateDevice(
      businessId,
      id,
      { status: PosDeviceStatus.REVOKED },
      user,
    );
  }

  @Patch(':id/archive')
  @Roles(UserRole.SUPERADMIN)
  archiveDevice(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.service.archiveDevice(id, user);
  }

  @Patch(':id/unarchive')
  @Roles(UserRole.SUPERADMIN)
  unarchiveDevice(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.service.unarchiveDevice(id, user);
  }
}
