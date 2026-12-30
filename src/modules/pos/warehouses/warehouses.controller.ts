import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { Request } from 'express';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { PosGuard } from '../../../common/guards/pos.guard';
import { SkipMembershipCheck } from '../../../common/decorators/skip-membership.decorator';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { resolveBusinessId } from '../pos.utils';
import { WarehousesService, WarehouseAuditMeta } from './warehouses.service';
import {
  CreateWarehouseDto,
  CreateWarehouseTransferDto,
  UpdateWarehouseDto,
  VoidWarehouseTransferDto,
} from './dto/warehouse.dto';

@SkipMembershipCheck()
@UseGuards(JwtAuthGuard, PosGuard)
@Controller('pos/warehouses')
export class WarehousesController {
  constructor(private readonly service: WarehousesService) {}

  private extractAuditMeta(req?: Request): WarehouseAuditMeta {
    if (!req) return {};
    const rawDev = req.headers?.['x-device-id'] ?? req.headers?.['x-terminal-id'];
    const terminalId = Array.isArray(rawDev)
      ? rawDev[0]?.trim() || undefined
      : typeof rawDev === 'string'
        ? rawDev.trim() || undefined
        : undefined;
    const rawFwd = req.headers?.['x-forwarded-for'];
    const fwdIp = Array.isArray(rawFwd)
      ? rawFwd[0]?.split(',')[0]?.trim()
      : typeof rawFwd === 'string'
        ? rawFwd.split(',')[0]?.trim()
        : undefined;
    const ipAddress = fwdIp || req.ip || req.socket?.remoteAddress || undefined;
    return {
      ...(terminalId ? { terminalId } : {}),
      ...(ipAddress ? { ipAddress } : {}),
    };
  }

  @Get()
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN, UserRole.CAJERO, UserRole.VENDEDOR)
  @RequirePermission('inventory', 'VIEW')
  listWarehouses(
    @CurrentUser() user: JwtPayload,
    @Query('includeInactive') includeInactive?: string,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.listWarehouses(
      resolveBusinessId(user, qBid),
      includeInactive === 'true' || includeInactive === '1',
    );
  }

  @Post()
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('inventory', 'EDIT')
  createWarehouse(
    @Body() dto: CreateWarehouseDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.createWarehouse(
      resolveBusinessId(user, qBid),
      dto,
      user,
      this.extractAuditMeta(req),
    );
  }

  @Patch(':id')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('inventory', 'EDIT')
  @HttpCode(HttpStatus.OK)
  updateWarehouse(
    @Param('id') id: string,
    @Body() dto: UpdateWarehouseDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.updateWarehouse(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user,
      this.extractAuditMeta(req),
    );
  }

  @Post(':id/deactivate')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('inventory', 'EDIT')
  @HttpCode(HttpStatus.OK)
  deactivateWarehouse(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.deactivateWarehouse(
      resolveBusinessId(user, qBid),
      id,
      user,
      this.extractAuditMeta(req),
    );
  }

  @Get('products/:productId/stock')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN, UserRole.CAJERO, UserRole.VENDEDOR)
  @RequirePermission('inventory', 'VIEW')
  getProductStock(
    @Param('productId') productId: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.getProductStockByWarehouses(
      resolveBusinessId(user, qBid),
      productId,
    );
  }

  @Get('transfers')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN, UserRole.CAJERO, UserRole.VENDEDOR)
  @RequirePermission('inventory', 'VIEW')
  listTransfers(
    @CurrentUser() user: JwtPayload,
    @Query('warehouseId') warehouseId?: string,
    @Query('status') status?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.listTransfers(resolveBusinessId(user, qBid), {
      warehouseId,
      status,
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
  }

  @Get('transfers/:id')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN, UserRole.CAJERO, UserRole.VENDEDOR)
  @RequirePermission('inventory', 'VIEW')
  getTransferById(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.getTransferById(resolveBusinessId(user, qBid), id);
  }

  @Post('transfers')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('inventory', 'EDIT')
  createTransfer(
    @Body() dto: CreateWarehouseTransferDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.createTransfer(
      resolveBusinessId(user, qBid),
      dto,
      user,
      this.extractAuditMeta(req),
    );
  }

  @Post('transfers/:id/void')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('inventory', 'EDIT')
  @HttpCode(HttpStatus.OK)
  voidTransfer(
    @Param('id') id: string,
    @Body() dto: VoidWarehouseTransferDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.voidTransfer(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user,
      this.extractAuditMeta(req),
    );
  }
}
