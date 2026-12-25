import {
  Body,
  Controller,
  Get,
  Param,
  Post,
  Query,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { PosGuard } from '../../../common/guards/pos.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { SkipMembershipCheck } from '../../../common/decorators/skip-membership.decorator';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { resolveBusinessId } from '../pos.utils';
import { IdempotencyInterceptor } from '../idempotency/idempotency.interceptor';
import { TransfersService } from './transfers.service';
import { CreateTransferDto } from './dto/create-transfer.dto';
import { ReceiveTransferDto } from './dto/receive-transfer.dto';
import { CancelTransferDto } from './dto/cancel-transfer.dto';

@SkipMembershipCheck()
@UseGuards(JwtAuthGuard, PosGuard, RolesGuard)
@RequirePermission('inventory', 'EDIT')
@Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
@Controller('pos/transfers')
export class TransfersController {
  constructor(private readonly service: TransfersService) {}

  @Get('pending-count')
  @RequirePermission('inventory', 'VIEW')
  getPendingCount(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.getPendingCount(resolveBusinessId(user, qBid));
  }

  @Get('destinations')
  @RequirePermission('inventory', 'VIEW')
  getDestinations(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.getDestinations(resolveBusinessId(user, qBid));
  }

  @Get()
  @RequirePermission('inventory', 'VIEW')
  findAll(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
    @Query('direction') direction?: string,
    @Query('status') status?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
  ) {
    return this.service.findAll(resolveBusinessId(user, qBid), {
      direction,
      status,
      from,
      to,
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
  }

  @Get(':id')
  @RequirePermission('inventory', 'VIEW')
  findOne(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.findOne(resolveBusinessId(user, qBid), id, user);
  }

  @Post()
  @UseInterceptors(IdempotencyInterceptor)
  create(
    @Body() dto: CreateTransferDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.create(resolveBusinessId(user, qBid), dto, user);
  }

  @Post(':id/receive')
  receive(
    @Param('id') id: string,
    @Body() dto: ReceiveTransferDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.receive(resolveBusinessId(user, qBid), id, dto, user);
  }

  @Post(':id/cancel')
  cancel(
    @Param('id') id: string,
    @Body() dto: CancelTransferDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.cancel(resolveBusinessId(user, qBid), id, dto, user);
  }
}
