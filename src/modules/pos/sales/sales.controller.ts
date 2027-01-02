import {
  Body, Controller, ForbiddenException, Get, HttpCode, HttpStatus, Param, Patch, Post, Query, Req, UseGuards,
} from "@nestjs/common";
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard";
import { PosGuard } from "../../../common/guards/pos.guard";
import { WebBillingGuard } from "../../../common/guards/web-billing.guard";

import { SkipMembershipCheck } from '../../../common/decorators/skip-membership.decorator';
import { CurrentUser } from "../../../common/decorators/current-user.decorator";
import { JwtPayload } from "../../../common/types/jwt-payload.interface";
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { UserRole } from '@prisma/client';
import { resolveBusinessId } from "../pos.utils";
import { SalesService } from "./sales.service";
import { CreateSaleDto } from "./dto/create-sale.dto";
import { PreviewSaleDto } from "./dto/preview-sale.dto";
import { CancelSaleDto } from "./dto/cancel-sale.dto";
import { PosPermissionsGuard } from "../permissions/permissions.guard";
import { RequirePosAction } from "../permissions/require-action.decorator";
import { PosAction } from "../permissions/permissions.service";

import { IdempotencyInterceptor } from "../idempotency/idempotency.interceptor";
import { UseInterceptors } from "@nestjs/common";

import { VoidSaleDto } from "./dto/void-sale.dto";
import { CreateReturnDto } from "./dto/create-return.dto";
import { UpdateSaleTipDto } from "./dto/update-sale-tip.dto";
import { UpdateSaleSellerDto } from "./dto/update-sale-seller.dto";

@SkipMembershipCheck()
@UseGuards(JwtAuthGuard, PosGuard, PosPermissionsGuard)
@Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
@Controller("pos/sales")
export class SalesController {
  constructor(private readonly service: SalesService) {}

  @Get()
  @RequirePermission({
    anyOf: [
      { module: 'pos', level: 'VIEW' },
      { module: 'reports', level: 'VIEW' },
    ],
  })
  findAll(
    @CurrentUser() user: JwtPayload,
    @Req() req?: any,
    @Query("businessId") qBid?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("status") status?: string,
    @Query("paymentMethod") paymentMethod?: string,
    @Query("cashRegisterId") cashRegisterId?: string,
    @Query("bankId") bankId?: string,
    @Query("channel") channel?: string,
    @Query("sellerId") sellerId?: string,
    @Query("staffId") staffId?: string,
    @Query("page") page?: string,
    @Query("limit") limit?: string,
    @Query("pedidosYaPaymentMode") pedidosYaPaymentMode?: string,
    @Query("pedidosYaSettlementStatus") pedidosYaSettlementStatus?: string,
    @Query("sortBy") sortBy?: string,
    @Query("sortDir") sortDir?: string,
    @Query("minTotal") minTotal?: string,
    @Query("maxTotal") maxTotal?: string,
    @Query("hasPromotion") hasPromotion?: string,
    @Query("includeSummary") includeSummary?: string,
  ) {
    return this.service.findAll(
      resolveBusinessId(user, qBid),
      {
        from,
        to,
        status,
        paymentMethod,
        cashRegisterId,
        bankId,
        channel,
        sellerId,
        staffId,
        page: page ? parseInt(page, 10) : undefined,
        limit: limit ? parseInt(limit, 10) : undefined,
        pedidosYaPaymentMode,
        pedidosYaSettlementStatus,
        sortBy,
        sortDir,
        minTotal,
        maxTotal,
        hasPromotion,
        includeSummary,
      },
      user.role,
      req?.userPermissions,
    );
  }

  @Post("preview")
  @HttpCode(HttpStatus.OK)
  @RequirePermission('pos', 'EDIT')
  @RequirePosAction(PosAction.VENDER_COBRAR)
  preview(
    @Body() dto: PreviewSaleDto,
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.preview(dto, resolveBusinessId(user, qBid));
  }

  @Post()
  @UseGuards(WebBillingGuard)
  @RequirePermission('pos', 'EDIT')
  @RequirePosAction(PosAction.VENDER_COBRAR)
  @UseInterceptors(IdempotencyInterceptor)
  create(
    @Body() dto: CreateSaleDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: any,
    @Query("businessId") qBid?: string,
  ) {
    const platform = (req.headers['x-client-platform'] || req.headers['X-Client-Platform'] || '').toString().toLowerCase();
    const channel = platform.startsWith('web') ? 'WEB' : 'DESKTOP';
    const deviceId = (req.headers['x-device-id'] || req.headers['X-Device-Id'] || null)?.toString().trim() || null;
    return this.service.create(dto, resolveBusinessId(user, qBid), user.sub, user.role, { channel, deviceId, userPermissions: req?.userPermissions });
  }

  @Get(":id")
  @RequirePermission({
    anyOf: [
      { module: 'pos', level: 'VIEW' },
      { module: 'reports', level: 'VIEW' },
    ],
  })
  findOne(
    @Param("id") id: string,
    @CurrentUser() user: JwtPayload,
    @Req() req?: any,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.findOne(id, resolveBusinessId(user, qBid), user.role, req?.userPermissions);
  }

  @Post(":id/void")
  @RequirePermission('pos', 'EDIT')
  @RequirePosAction(PosAction.ANULAR_VENTA_COBRADA)
  @UseGuards(WebBillingGuard)
  @UseInterceptors(IdempotencyInterceptor)
  void(
    @Param("id") id: string,
    @Body() dto: VoidSaleDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: any,
    @Query("businessId") qBid?: string,
  ) {
    const deviceId = (req.headers['x-device-id'] || req.headers['X-Device-Id'] || null)?.toString().trim() || undefined;
    const clientPlatform = (req.headers['x-client-platform'] || req.headers['X-Client-Platform'] || '').toString().trim() || undefined;
    return this.service.voidSale(id, resolveBusinessId(user, qBid), user.sub, user.role, dto, deviceId, req?.userPermissions, clientPlatform);
  }

  @Post(":id/cancel")
  @RequirePermission('pos', 'EDIT')
  @RequirePosAction(PosAction.ANULAR_VENTA_COBRADA)
  @UseGuards(WebBillingGuard)
  @UseInterceptors(IdempotencyInterceptor)
  cancel(
    @Param("id") id: string,
    @Body() dto: CancelSaleDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: any,
    @Query("businessId") qBid?: string,
  ) {
    const deviceId = (req.headers['x-device-id'] || req.headers['X-Device-Id'] || null)?.toString().trim() || undefined;
    const clientPlatform = (req.headers['x-client-platform'] || req.headers['X-Client-Platform'] || '').toString().trim() || undefined;
    return this.service.voidSale(id, resolveBusinessId(user, qBid), user.sub, user.role, {
      reason: dto.reason || 'Cancelación de venta',
      approvalToken: dto.approvalToken,
    }, deviceId, req?.userPermissions, clientPlatform);
  }

  @Post(":id/returns")
  @RequirePermission('pos', 'EDIT')
  @RequirePosAction(PosAction.DEVOLUCION)
  @UseGuards(WebBillingGuard)
  @UseInterceptors(IdempotencyInterceptor)
  createReturn(
    @Param("id") id: string,
    @Body() dto: CreateReturnDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: any,
    @Query("businessId") qBid?: string,
  ) {
    const deviceId = (req.headers['x-device-id'] || req.headers['X-Device-Id'] || null)?.toString().trim() || undefined;
    const clientPlatform = (req.headers['x-client-platform'] || req.headers['X-Client-Platform'] || '').toString().trim() || undefined;
    return this.service.createReturn(id, resolveBusinessId(user, qBid), user.sub, user.role, dto, deviceId, req?.userPermissions, clientPlatform);
  }

  @Patch(":id/tip")
  @RequirePermission('pos', 'EDIT')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  updateTip(
    @Param("id") id: string,
    @Body() dto: UpdateSaleTipDto,
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.updateSaleTip(id, resolveBusinessId(user, qBid), user.sub, user.role, dto);
  }

  @Patch(":id/seller")
  @RequirePermission('pos', 'EDIT')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  updateSeller(
    @Param("id") id: string,
    @Body() dto: UpdateSaleSellerDto,
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.updateSaleSeller(
      id,
      resolveBusinessId(user, qBid),
      user.sub,
      user.role,
      dto,
    );
  }

  @Get(":id/receipt")
  @RequirePermission({
    anyOf: [
      { module: 'pos', level: 'VIEW' },
      { module: 'reports', level: 'VIEW' },
    ],
  })
  receipt(
    @Param("id") id: string,
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.getReceiptData(id, resolveBusinessId(user, qBid));
  }
}
