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
  Query,
  Req,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { IdempotencyInterceptor } from '../idempotency/idempotency.interceptor';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { PosGuard } from '../../../common/guards/pos.guard';
import { WebBillingGuard } from '../../../common/guards/web-billing.guard';
import { SkipMembershipCheck } from '../../../common/decorators/skip-membership.decorator';
import { SkipWebAdminAccess } from '../../../common/decorators/skip-web-admin-access.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { UserRole } from '@prisma/client';
import { resolveBusinessId } from '../pos.utils';
import { TablesService } from './tables.service';
import { CreateTableDto } from './dto/create-table.dto';
import { UpdateTableDto } from './dto/update-table.dto';
import { AddOrderItemsDto } from './dto/add-order-items.dto';
import { UpdateOrderItemDto } from './dto/update-order-item.dto';
import { CheckoutTableOrderDto } from './dto/checkout-table-order.dto';
import { CancelTableOrderDto } from './dto/cancel-table-order.dto';
import { ReceiveVehicleDto } from './dto/receive-vehicle.dto';
import { UpdateOrderAssignmentDto } from './dto/update-order-assignment.dto';
import { AssignTableWaiterDto } from './dto/assign-table-waiter.dto';
import { SendToKitchenDto } from './dto/send-to-kitchen.dto';
import { VoidOrderItemDto } from './dto/void-order-item.dto';
import { StartSplitDto } from './dto/start-split.dto';
import { MoveSplitItemDto } from './dto/move-split-item.dto';
import { AddSubAccountDto } from './dto/add-sub-account.dto';
import { MergeSubAccountsDto } from './dto/merge-sub-accounts.dto';
import { UndoSplitDto } from './dto/undo-split.dto';
import { SetOrderDiscountDto } from './dto/set-order-discount.dto';
import { SetOrderTipDto } from './dto/set-order-tip.dto';
import { RequestTableBillDto } from './dto/request-table-bill.dto';

@SkipMembershipCheck()
@SkipWebAdminAccess()
@UseGuards(JwtAuthGuard, PosGuard)
@RequirePermission('pos', 'EDIT')
@Controller('pos/tables')
export class TablesController {
  constructor(private readonly service: TablesService) {}

  @Get()
  @RequirePermission('pos', 'VIEW')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  findAll(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
    @Query('zoneId') zoneId?: string,
  ) {
    return this.service.findAllTables(resolveBusinessId(user, qBid), zoneId);
  }

  @Post()
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  createTable(
    @Body() dto: CreateTableDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.createTable(resolveBusinessId(user, qBid), dto, user);
  }

  @Post('receive')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN, UserRole.WAITER)
  receiveVehicle(
    @Body() dto: ReceiveVehicleDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.receiveVehicle(resolveBusinessId(user, qBid), dto, user);
  }

  @Get('status')
  @RequirePermission('pos', 'VIEW')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN, UserRole.WAITER)
  getTablesStatus(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
    @Query('zoneId') zoneId?: string,
  ) {
    return this.service.getTablesStatus(resolveBusinessId(user, qBid), zoneId);
  }

  @Patch(':id')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  updateTable(
    @Param('id') id: string,
    @Body() dto: UpdateTableDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.updateTable(resolveBusinessId(user, qBid), id, dto, user);
  }

  @Delete(':id')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  deleteTable(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.deleteTable(resolveBusinessId(user, qBid), id, user);
  }

  @Post(':id/open-order')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN, UserRole.WAITER)
  @HttpCode(HttpStatus.OK)
  openOrder(
    @Param('id') tableId: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.openTableOrder(resolveBusinessId(user, qBid), tableId, user);
  }

  @Get(':id/order')
  @RequirePermission('pos', 'VIEW')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN, UserRole.WAITER)
  getActiveOrder(
    @Param('id') tableId: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.getActiveTableOrder(resolveBusinessId(user, qBid), tableId);
  }

  @Post(':id/order/items')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN, UserRole.WAITER)
  addItems(
    @Param('id') tableId: string,
    @Body() dto: AddOrderItemsDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.addOrderItems(resolveBusinessId(user, qBid), tableId, dto, user);
  }

  @Patch(':id/order/items/:itemId')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN, UserRole.WAITER)
  updateItem(
    @Param('id') tableId: string,
    @Param('itemId') itemId: string,
    @Body() dto: UpdateOrderItemDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.updateOrderItem(
      resolveBusinessId(user, qBid),
      tableId,
      itemId,
      dto,
      user,
    );
  }

  @Delete(':id/order/items/:itemId')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN, UserRole.WAITER)
  deleteItem(
    @Param('id') tableId: string,
    @Param('itemId') itemId: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.deleteOrderItem(
      resolveBusinessId(user, qBid),
      tableId,
      itemId,
    );
  }

  @Post(':id/order/send-to-kitchen')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN, UserRole.WAITER)
  @HttpCode(HttpStatus.OK)
  sendToKitchen(
    @Param('id') tableId: string,
    @Body() dto: SendToKitchenDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.sendToKitchen(
      resolveBusinessId(user, qBid),
      tableId,
      dto,
      user,
    );
  }

  @Get(':id/order/rounds')
  @RequirePermission('pos', 'VIEW')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN, UserRole.WAITER)
  getTableOrderRounds(
    @Param('id') tableId: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.getTableOrderRounds(
      resolveBusinessId(user, qBid),
      tableId,
    );
  }

  @Post(':id/order/items/:itemId/void')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN, UserRole.WAITER)
  @HttpCode(HttpStatus.OK)
  voidItem(
    @Param('id') tableId: string,
    @Param('itemId') itemId: string,
    @Body() dto: VoidOrderItemDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: any,
    @Query('businessId') qBid?: string,
  ) {
    const deviceId = (req?.headers?.['x-device-id'] || req?.headers?.['X-Device-Id'] || req?.headers?.['x-pos-device-id'] || '').toString().trim() || null;
    const ip = (req?.headers?.['x-forwarded-for'] || req?.socket?.remoteAddress || req?.ip || '').toString().trim() || null;
    return this.service.voidOrderItem(
      resolveBusinessId(user, qBid),
      tableId,
      itemId,
      dto,
      user,
      { deviceId, ip },
    );
  }

  @Post(':id/order/checkout')
  @UseGuards(WebBillingGuard)
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(IdempotencyInterceptor)
  checkout(
    @Param('id') tableId: string,
    @Body() dto: CheckoutTableOrderDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: any,
    @Query('businessId') qBid?: string,
  ) {
    const platform = (req?.headers?.['x-client-platform'] || req?.headers?.['X-Client-Platform'] || '').toString().toLowerCase();
    const channel = platform.startsWith('web') ? 'WEB' : 'DESKTOP';
    const deviceId = (req?.headers?.['x-device-id'] || req?.headers?.['X-Device-Id'] || null)?.toString().trim() || null;
    return this.service.checkoutTableOrder(
      resolveBusinessId(user, qBid),
      user.sub,
      tableId,
      dto,
      user.role,
      { channel, deviceId, userPermissions: req?.userPermissions },
    );
  }

  @Post(':id/order/cancel')
  @UseGuards(WebBillingGuard)
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  cancelOrder(
    @Param('id') tableId: string,
    @Body() dto: CancelTableOrderDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.cancelTableOrder(
      resolveBusinessId(user, qBid),
      user,
      tableId,
      dto,
    );
  }

  @Patch(':id/order/assignment')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  updateOrderAssignment(
    @Param('id') tableId: string,
    @Body() dto: UpdateOrderAssignmentDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.updateOrderAssignment(
      resolveBusinessId(user, qBid),
      tableId,
      dto,
      user,
    );
  }

  @Patch(':id/order/waiter')
  @Roles(UserRole.CAJERO, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  assignOrderWaiter(
    @Param('id') tableId: string,
    @Body() dto: AssignTableWaiterDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.assignOrderWaiter(
      resolveBusinessId(user, qBid),
      tableId,
      dto.waiterId,
      user,
    );
  }

  @Post(':id/order/split/start')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN, UserRole.WAITER)
  @HttpCode(HttpStatus.OK)
  startSplit(
    @Param('id') tableId: string,
    @Body() dto: StartSplitDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.startSplitOrder(resolveBusinessId(user, qBid), tableId, dto, user);
  }

  @Post(':id/order/split/move')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN, UserRole.WAITER)
  @HttpCode(HttpStatus.OK)
  moveItem(
    @Param('id') tableId: string,
    @Body() dto: MoveSplitItemDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.moveSplitItem(resolveBusinessId(user, qBid), tableId, dto, user);
  }

  @Post(':id/order/split/add-account')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN, UserRole.WAITER)
  @HttpCode(HttpStatus.OK)
  addSubAccount(
    @Param('id') tableId: string,
    @Body() dto: AddSubAccountDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.addSubAccount(resolveBusinessId(user, qBid), tableId, dto, user);
  }

  @Post(':id/order/split/merge')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN, UserRole.WAITER)
  @HttpCode(HttpStatus.OK)
  mergeSubAccounts(
    @Param('id') tableId: string,
    @Body() dto: MergeSubAccountsDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.mergeSubAccounts(resolveBusinessId(user, qBid), tableId, dto, user);
  }

  @Post(':id/order/split/undo')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN, UserRole.WAITER)
  @HttpCode(HttpStatus.OK)
  undoSplit(
    @Param('id') tableId: string,
    @Body() dto: UndoSplitDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.undoSplitOrder(resolveBusinessId(user, qBid), tableId, dto, user);
  }

  @Post(':id/order/discount')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  setDiscount(
    @Param('id') tableId: string,
    @Body() dto: SetOrderDiscountDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
    @Req() req?: any,
  ) {
    return this.service.setOrderDiscount(resolveBusinessId(user, qBid), tableId, dto, user, req?.userPermissions);
  }

  @Patch(':id/order/tip')
  @Roles(UserRole.WAITER, UserRole.CAJERO, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  setTip(
    @Param('id') tableId: string,
    @Body() dto: SetOrderTipDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.setOrderTip(resolveBusinessId(user, qBid), tableId, dto);
  }

  @Post(':id/order/request-bill')
  @Roles(UserRole.WAITER, UserRole.CAJERO, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  requestBill(
    @Param('id') tableId: string,
    @Body() dto: RequestTableBillDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.requestTableBill(resolveBusinessId(user, qBid), tableId, dto || {}, user);
  }

  @Get(':id/order/bills')
  @RequirePermission('pos', 'VIEW')
  @Roles(UserRole.WAITER, UserRole.CAJERO, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  getOrderBills(
    @Param('id') tableId: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
    @Query('orderId') orderId?: string,
  ) {
    return this.service.getTableOrderBills(resolveBusinessId(user, qBid), tableId, orderId);
  }

  @Post(':id/order/cancel-bill-request')
  @Roles(UserRole.WAITER, UserRole.CAJERO, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  cancelBillRequest(
    @Param('id') tableId: string,
    @Body() body: { subAccountId?: string },
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.cancelTableBillRequest(
      resolveBusinessId(user, qBid),
      tableId,
      body?.subAccountId,
      user,
    );
  }
}

