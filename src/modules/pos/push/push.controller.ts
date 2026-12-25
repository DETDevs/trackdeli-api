import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { PosGuard } from '../../../common/guards/pos.guard';
import { SkipMembershipCheck } from '../../../common/decorators/skip-membership.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import {
  MobileDeviceContext,
  MobileDeviceGuard,
} from './guards/mobile-device.guard';
import { PushService } from './push.service';
import { RegisterPushTokenDto } from './dto/register-push-token.dto';
import { UpdatePushPreferencesDto } from './dto/update-push-preferences.dto';

@SkipMembershipCheck()
@UseGuards(JwtAuthGuard, PosGuard, MobileDeviceGuard)
@RequirePermission({ bypass: 'BOOTSTRAP' })
@Controller('pos/push')
export class PushController {
  constructor(private readonly pushService: PushService) {}

  @Put('token')
  @HttpCode(HttpStatus.OK)
  registerToken(
    @Body() dto: RegisterPushTokenDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: any,
  ) {
    const mobileDevice: MobileDeviceContext = req.mobileDevice;
    // 413c: El token siempre queda en la sucursal donde está vinculado el teléfono (pairedBusinessId)
    return this.pushService.registerToken(
      mobileDevice.pairedBusinessId,
      user.sub,
      mobileDevice.deviceId,
      dto,
      mobileDevice.platform,
    );
  }

  @Delete('token')
  @HttpCode(HttpStatus.OK)
  deactivateToken(@Req() req: any) {
    const mobileDevice: MobileDeviceContext = req.mobileDevice;
    return this.pushService.deactivateToken(mobileDevice.deviceId);
  }

  @Get('preferences')
  getPreferences(@CurrentUser() user: JwtPayload, @Req() req?: any) {
    const mobileDevice: MobileDeviceContext | undefined = req?.mobileDevice;
    return this.pushService.getPreferences(
      user.sub,
      user.role,
      mobileDevice?.activeBusinessId ?? mobileDevice?.businessId,
      req?.userPermissions,
    );
  }

  @Put('preferences')
  @HttpCode(HttpStatus.OK)
  updatePreferences(
    @Body() dto: UpdatePushPreferencesDto,
    @CurrentUser() user: JwtPayload,
    @Req() req?: any,
  ) {
    const mobileDevice: MobileDeviceContext | undefined = req?.mobileDevice;
    return this.pushService.updatePreferences(
      user.sub,
      user.role,
      dto,
      mobileDevice?.activeBusinessId ?? mobileDevice?.businessId,
      req?.userPermissions,
    );
  }

  @Post('test')
  @HttpCode(HttpStatus.OK)
  sendTest(@CurrentUser() user: JwtPayload, @Req() req: any) {
    const mobileDevice: MobileDeviceContext = req.mobileDevice;
    return this.pushService.sendTestPush(
      mobileDevice.pairedBusinessId,
      user.sub,
      mobileDevice.deviceId,
    );
  }

  @Get('inbox')
  getInbox(
    @CurrentUser() user: JwtPayload,
    @Req() req: any,
    @Query('cursor') cursor?: string,
    @Query('take') take?: string,
    @Query('allBranches') allBranches?: string,
  ) {
    const mobileDevice: MobileDeviceContext = req.mobileDevice;
    const parsedTake = take !== undefined && take !== '' ? Number(take) : undefined;
    const includeAllBranches =
      allBranches === 'true' || allBranches === '1';
    // 413c + 424a (#9): por defecto usa la sucursal activa; allBranches=true devuelve todas las sucursales del usuario
    return this.pushService.listInbox(
      mobileDevice.activeBusinessId,
      user.sub,
      cursor,
      parsedTake,
      includeAllBranches,
    );
  }

  @Get('inbox/unread-count')
  getInboxUnreadCount(
    @CurrentUser() user: JwtPayload,
    @Req() req: any,
    @Query('allBranches') allBranches?: string,
  ) {
    const mobileDevice: MobileDeviceContext = req.mobileDevice;
    const includeAllBranches =
      allBranches === 'true' || allBranches === '1';
    return this.pushService.getInboxUnreadCount(
      mobileDevice.activeBusinessId,
      user.sub,
      includeAllBranches,
    );
  }

  @Patch('inbox/:id/read')
  @HttpCode(HttpStatus.OK)
  markInboxItemRead(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Req() req: any,
    @Query('allBranches') allBranches?: string,
  ) {
    const mobileDevice: MobileDeviceContext = req.mobileDevice;
    const includeAllBranches =
      allBranches === 'true' || allBranches === '1';
    return this.pushService.markInboxItemRead(
      mobileDevice.activeBusinessId,
      user.sub,
      id,
      includeAllBranches,
    );
  }

  @Post('inbox/read-all')
  @HttpCode(HttpStatus.OK)
  markAllInboxRead(
    @CurrentUser() user: JwtPayload,
    @Req() req: any,
    @Query('allBranches') allBranches?: string,
  ) {
    const mobileDevice: MobileDeviceContext = req.mobileDevice;
    const includeAllBranches =
      allBranches === 'true' || allBranches === '1';
    return this.pushService.markAllInboxRead(
      mobileDevice.activeBusinessId,
      user.sub,
      includeAllBranches,
    );
  }
}
