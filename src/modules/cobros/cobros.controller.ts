import { Body, Controller, Get, Headers, Patch, Query, UseGuards } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CobrosGuard } from '../../common/guards/cobros.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { SkipMembershipCheck } from '../../common/decorators/skip-membership.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import { resolveBusinessId } from '../pos/pos.utils';
import { PosDevicesService } from '../pos/devices/pos-devices.service';
import { CobrosSettingsService } from './cobros-settings.service';
import { UpdateCobrosSettingsDto } from './dto/update-cobros-settings.dto';

@SkipMembershipCheck()
@UseGuards(JwtAuthGuard, CobrosGuard, RolesGuard)
@Controller('cobros')
export class CobrosController {
  constructor(
    private readonly settingsService: CobrosSettingsService,
    private readonly posDevicesService: PosDevicesService,
  ) {}

  @Get('settings')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  getSettings(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.settingsService.getSettings(resolveBusinessId(user, qBid));
  }

  @Patch('settings')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  updateSettings(
    @CurrentUser() user: JwtPayload,
    @Body() dto: UpdateCobrosSettingsDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.settingsService.updateSettings(resolveBusinessId(user, qBid), dto, user);
  }

  /**
   * Credenciales offline por PIN para el desktop en negocios con NEXOL Cobros
   * (sin abrir PosGuard ni las rutas /pos/*).
   */
  @Get('devices/offline-credentials')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  getOfflineCredentials(
    @CurrentUser() user: JwtPayload,
    @Headers('x-device-id') deviceId?: string,
    @Headers('x-device-secret') deviceSecret?: string,
    @Query('businessId') qBid?: string,
  ) {
    return this.posDevicesService.getOfflineCredentials(
      resolveBusinessId(user, qBid),
      user,
      deviceId,
      deviceSecret,
    );
  }
}
