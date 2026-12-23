import { Controller, Get, Post, Patch, Put, Param, Body, Query, UseGuards, ForbiddenException } from '@nestjs/common';
import { PosUsersService } from './pos-users.service';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { UserRole } from '@prisma/client';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { SkipMembershipCheck } from '../../../common/decorators/skip-membership.decorator';
import { resolveBusinessId } from '../pos.utils';
import { SetUserPinDto } from './dto/set-user-pin.dto';
import { UpdateUserPermissionsDto } from './dto/update-user-permissions.dto';

@Controller('pos/users')
@UseGuards(RolesGuard)
@Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
export class PosUsersController {
  constructor(private readonly posUsersService: PosUsersService) {}

  @Get('staff-options')
  @SkipMembershipCheck()
  @RequirePermission({
    anyOf: [
      { module: 'users', level: 'VIEW' },
      { module: 'pos', level: 'VIEW' },
      { module: 'reports', level: 'VIEW' },
    ],
  })
  @Roles(UserRole.CAJERO, UserRole.ENCARGADO, UserRole.SUPERADMIN, UserRole.VENDEDOR)
  async getStaffOptions(@CurrentUser() user: JwtPayload, @Query('businessId') qBid?: string) {
    const businessId = resolveBusinessId(user, qBid);
    return this.posUsersService.findStaffOptions(businessId);
  }

  @Get()
  @RequirePermission('users', 'VIEW')
  async getBusinessUsers(@CurrentUser() user: JwtPayload, @Query('businessId') qBid?: string) {
    const businessId = resolveBusinessId(user, qBid);
    return this.posUsersService.getUsers(businessId);
  }

  @Post()
  @RequirePermission('users', 'EDIT')
  async createBusinessUser(@CurrentUser() user: JwtPayload, @Body() dto: any, @Query('businessId') qBid?: string) {
    const businessId = resolveBusinessId(user, qBid);
    return this.posUsersService.createUser(businessId, dto, user);
  }

  @Patch(':id/pin')
  @RequirePermission('users', 'EDIT')
  async setUserPin(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: SetUserPinDto,
    @Query('businessId') qBid?: string,
  ) {
    const businessId = resolveBusinessId(user, qBid);
    return this.posUsersService.setUserPin(businessId, id, dto.pin, user);
  }

  @Patch(':id')
  @RequirePermission('users', 'EDIT')
  async updateBusinessUser(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: any,
    @Query('businessId') qBid?: string,
  ) {
    const businessId = resolveBusinessId(user, qBid);
    return this.posUsersService.updateUser(businessId, id, dto, user);
  }

  @Patch(':id/deactivate')
  @RequirePermission('users', 'EDIT')
  async deactivateUser(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Query('businessId') qBid?: string) {
    const businessId = resolveBusinessId(user, qBid);
    return this.posUsersService.deactivateUser(businessId, id, user);
  }

  @Patch(':id/activate')
  @RequirePermission('users', 'EDIT')
  async activateUser(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Query('businessId') qBid?: string) {
    const businessId = resolveBusinessId(user, qBid);
    return this.posUsersService.activateUser(businessId, id, user);
  }

  @Post(':id/reset-password')
  @RequirePermission('users', 'EDIT')
  async resetPassword(@CurrentUser() user: JwtPayload, @Param('id') id: string, @Query('businessId') qBid?: string) {
    const businessId = resolveBusinessId(user, qBid);
    return this.posUsersService.resetPassword(businessId, id, user);
  }

  @Get(':id/permissions')
  @RequirePermission('users', 'VIEW')
  async getUserPermissions(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Query('businessId') qBid?: string,
  ) {
    const businessId = resolveBusinessId(user, qBid);
    return this.posUsersService.getUserPermissions(businessId, id, user);
  }

  @Put(':id/permissions')
  @RequirePermission('users', 'EDIT')
  async updateUserPermissions(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: UpdateUserPermissionsDto,
    @Query('businessId') qBid?: string,
  ) {
    const businessId = resolveBusinessId(user, qBid);
    return this.posUsersService.updateUserPermissions(businessId, id, dto, user);
  }
}
