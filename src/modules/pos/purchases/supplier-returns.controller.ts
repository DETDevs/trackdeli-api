import {
  Body,
  Controller,
  Get,
  Headers,
  Param,
  Post,
  Query,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { PosGuard } from '../../../common/guards/pos.guard';
import { SkipMembershipCheck } from '../../../common/decorators/skip-membership.decorator';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { resolveBusinessId } from '../pos.utils';
import { IdempotencyInterceptor } from '../idempotency/idempotency.interceptor';
import { SupplierReturnsService } from './supplier-returns.service';
import {
  ApplySupplierCreditDto,
  CreateSupplierReturnDto,
  ReceiveReplacementDto,
  VoidSupplierReturnChildDto,
  VoidSupplierReturnDto,
} from './dto/supplier-return.dto';

@SkipMembershipCheck()
@UseGuards(JwtAuthGuard, PosGuard)
@Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
@RequirePermission('purchases', 'EDIT')
@Controller('pos/supplier-returns')
export class SupplierReturnsController {
  constructor(private readonly service: SupplierReturnsService) {}

  @Get()
  @RequirePermission('purchases', 'VIEW')
  findAll(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('supplierId') supplierId?: string,
    @Query('purchaseId') purchaseId?: string,
    @Query('status') status?: string,
    @Query('resolution') resolution?: string,
    @Query('reason') reason?: string,
    @Query('search') search?: string,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
  ) {
    return this.service.findAll(resolveBusinessId(user, qBid), {
      from,
      to,
      supplierId,
      purchaseId,
      status,
      resolution,
      reason,
      search,
      page,
      limit,
    });
  }

  @Get(':id')
  @RequirePermission('purchases', 'VIEW')
  findOne(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.findOne(id, resolveBusinessId(user, qBid));
  }

  @Post()
  @UseInterceptors(IdempotencyInterceptor)
  create(
    @Body() dto: CreateSupplierReturnDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
    @Headers('x-device-id') deviceId?: string,
    @Headers('x-client-platform') clientPlatform?: string,
  ) {
    return this.service.create(dto, resolveBusinessId(user, qBid), user.sub, {
      deviceId,
      clientPlatform,
    });
  }

  @Post(':id/void')
  @UseInterceptors(IdempotencyInterceptor)
  voidReturn(
    @Param('id') id: string,
    @Body() dto: VoidSupplierReturnDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.voidReturn(id, dto, resolveBusinessId(user, qBid), user.sub);
  }

  @Post(':id/replacements')
  @UseInterceptors(IdempotencyInterceptor)
  receiveReplacement(
    @Param('id') id: string,
    @Body() dto: ReceiveReplacementDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.receiveReplacement(id, dto, resolveBusinessId(user, qBid), user.sub);
  }

  @Post(':id/replacements/:replacementId/void')
  @UseInterceptors(IdempotencyInterceptor)
  voidReplacement(
    @Param('id') id: string,
    @Param('replacementId') replacementId: string,
    @Body() dto: VoidSupplierReturnChildDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.voidReplacement(
      id,
      replacementId,
      dto,
      resolveBusinessId(user, qBid),
      user.sub,
    );
  }

  @Post(':id/apply-credit')
  @UseInterceptors(IdempotencyInterceptor)
  applyCredit(
    @Param('id') id: string,
    @Body() dto: ApplySupplierCreditDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.applyCredit(id, dto, resolveBusinessId(user, qBid), user.sub);
  }

  @Post(':id/credit-applications/:applicationId/void')
  @UseInterceptors(IdempotencyInterceptor)
  voidCreditApplication(
    @Param('id') id: string,
    @Param('applicationId') applicationId: string,
    @Body() dto: VoidSupplierReturnChildDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.voidCreditApplication(
      id,
      applicationId,
      dto,
      resolveBusinessId(user, qBid),
      user.sub,
    );
  }
}
