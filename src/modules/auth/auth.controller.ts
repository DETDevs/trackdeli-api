import { Body, Controller, Get, HttpCode, HttpStatus, Post, Req, UseGuards } from '@nestjs/common';
import { Throttle } from '@nestjs/throttler';
import { UserRole } from '@prisma/client';
import { AuthService } from './auth.service';
import { LoginDto } from './dto/login.dto';
import { DevicePinLoginDto } from './dto/device-pin-login.dto';
import { RegisterRiderDto } from './dto/register-rider.dto';
import { SocialLoginDto } from './dto/social-login.dto';
import { TokenResponseDto } from './dto/token-response.dto';
import { SwitchBranchDto } from './dto/switch-branch.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { Public } from '../../common/decorators/public.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { SkipMembership } from '../../common/decorators/skip-membership.decorator';
import { SkipWebAdminAccess } from '../../common/decorators/skip-web-admin-access.decorator';
import { JwtRefreshGuard } from '../../common/guards/jwt-refresh.guard';
import { JwtPayload } from '../../common/types/jwt-payload.interface';

@Controller('auth')
@SkipMembership()
@SkipWebAdminAccess()
export class AuthController {
  constructor(private readonly authService: AuthService) {}

  @Get('health')
  @Public()
  healthCheck() {
    return { status: 'ok', module: 'auth' };
  }

  @Post('login')
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async login(@Body() dto: LoginDto, @Req() req: any): Promise<TokenResponseDto> {
    return this.authService.login(dto, req);
  }

  @Post('device-pin-login')
  @Public()
  @HttpCode(HttpStatus.OK)
  async devicePinLogin(@Body() dto: DevicePinLoginDto, @Req() req: any): Promise<TokenResponseDto> {
    return this.authService.devicePinLogin(dto, req);
  }

  @Post('social-login')
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async socialLogin(@Body() dto: SocialLoginDto): Promise<TokenResponseDto> {
    return this.authService.socialLogin(dto);
  }

  @Post('register/rider')
  @Public()
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  async registerRider(@Body() dto: RegisterRiderDto): Promise<TokenResponseDto> {
    return this.authService.registerRider(dto);
  }

  @Post('refresh')
  @Public()
  async refresh(@Body() body: { refreshToken: string }, @Req() req: any): Promise<TokenResponseDto> {
    return this.authService.refresh(body.refreshToken, req);
  }

  @Post('change-password')
  @HttpCode(HttpStatus.OK)
  @RequirePermission({ bypass: 'BOOTSTRAP' })
  @Throttle({ default: { limit: 5, ttl: 60000 } })
  @Roles(
    UserRole.SUPERADMIN,
    UserRole.ENCARGADO,
    UserRole.CAJERO,
    UserRole.REPARTIDOR,
    UserRole.WAITER,
    UserRole.VENDEDOR,
    UserRole.PREVENTISTA,
  )
  async changePassword(
    @Body() dto: ChangePasswordDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.authService.changePassword(user, dto);
  }

  @Post('logout')
  @HttpCode(HttpStatus.OK)
  @RequirePermission({ bypass: 'BOOTSTRAP' })
  @Roles(
    UserRole.SUPERADMIN,
    UserRole.ENCARGADO,
    UserRole.CAJERO,
    UserRole.REPARTIDOR,
    UserRole.WAITER,
    UserRole.VENDEDOR,
    UserRole.PREVENTISTA,
  )
  async logout(@CurrentUser() user: JwtPayload) {
    return this.authService.logout(user.sub);
  }

  @Get('me')
  @RequirePermission({ bypass: 'BOOTSTRAP' })
  @Roles(
    UserRole.SUPERADMIN,
    UserRole.ENCARGADO,
    UserRole.CAJERO,
    UserRole.REPARTIDOR,
    UserRole.WAITER,
    UserRole.VENDEDOR,
    UserRole.PREVENTISTA,
  )
  async me(@CurrentUser() user: JwtPayload) {
    return this.authService.getProfile(user.sub, user.businessId);
  }

  @Get('branches')
  @RequirePermission({ bypass: 'BOOTSTRAP' })
  async getBranches(@CurrentUser() user: JwtPayload) {
    return this.authService.getUserBranchesByUserId(user.sub);
  }

  @Post('switch-branch')
  @RequirePermission({ bypass: 'BOOTSTRAP' })
  async switchBranch(
    @Body() dto: SwitchBranchDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: any,
  ): Promise<TokenResponseDto> {
    return this.authService.switchBranch(user.sub, dto.businessId, req, user.businessId);
  }
}
