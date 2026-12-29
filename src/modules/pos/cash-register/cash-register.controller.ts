import { Body, Controller, Get, Headers, Param, Post, Query, Req, UseGuards, BadRequestException, ForbiddenException, UseInterceptors } from "@nestjs/common";
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard";
import { IdempotencyInterceptor } from "../idempotency/idempotency.interceptor";
import { PosGuard } from "../../../common/guards/pos.guard";
import { WebBillingGuard } from "../../../common/guards/web-billing.guard";
import { NoWebPlatformGuard } from "../../../common/guards/no-web-platform.guard";
import { SkipMembershipCheck } from '../../../common/decorators/skip-membership.decorator';
import { CurrentUser } from "../../../common/decorators/current-user.decorator";
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { UserRole } from '@prisma/client';
import { resolveBusinessId } from "../pos.utils";
import { CashRegisterService } from "./cash-register.service";
import { OpenCashRegisterDto } from "./dto/open-register.dto";
import { CloseCashRegisterDto } from "./dto/close-register.dto";
import { CashMovementDto } from "./dto/cash-movement.dto";
import { CreateTipPayoutDto } from "./dto/create-tip-payout.dto";
import { PosPermissionsGuard } from "../permissions/permissions.guard";
import { RequirePosAction } from "../permissions/require-action.decorator";
import { PosAction } from "../permissions/permissions.service";

@SkipMembershipCheck()
@UseGuards(JwtAuthGuard, PosGuard, PosPermissionsGuard)
@Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
@Controller("pos/cash-register")
export class CashRegisterController {
  constructor(private readonly service: CashRegisterService) {}

  @Get()
  @RequirePermission({
    anyOf: [
      { module: 'cash_register', level: 'VIEW' },
      { module: 'reports', level: 'VIEW' },
    ],
  })
  findAll(@CurrentUser() user: JwtPayload, @Query("businessId") qBid?: string) {
    return this.service.findAll(resolveBusinessId(user, qBid), user.role, user.sub);
  }

  @Get("history")
  @RequirePermission({
    anyOf: [
      { module: 'cash_register', level: 'VIEW' },
      { module: 'reports', level: 'VIEW' },
    ],
  })
  getHistory(@CurrentUser() user: JwtPayload, @Query("businessId") qBid?: string) {
    return this.service.findAll(resolveBusinessId(user, qBid), user.role, user.sub);
  }

  @Get("open-list")
  @RequirePermission('cash_register', 'VIEW', { noRoleBypass: true })
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  getOpenList(
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.getOpenList(resolveBusinessId(user, qBid));
  }

  @Get("current")
  @RequirePermission({
    anyOf: [
      { module: 'cash_register', level: 'VIEW' },
      { module: 'pos', level: 'VIEW' },
    ],
  })
  getCurrent(
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
    @Headers("x-device-id") deviceId?: string,
    @Headers("x-client-platform") hPlatform?: string,
  ) {
    return this.service.getCurrent(resolveBusinessId(user, qBid), user.sub, user.role, deviceId, hPlatform);
  }

  @Get("status")
  @RequirePermission({
    anyOf: [
      { module: 'cash_register', level: 'VIEW' },
      { module: 'pos', level: 'VIEW' },
    ],
  })
  async getStatus(
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
    @Headers("x-device-id") deviceId?: string,
    @Headers("x-client-platform") hPlatform?: string,
  ) {
    const current = await this.service.getCurrent(resolveBusinessId(user, qBid), user.sub, user.role, deviceId, hPlatform);
    return {
      isOpen: !!current,
      shiftId: current?.id ?? null,
      openedAt: current?.openedAt ?? null,
      cashierName: current?.cashier?.name ?? current?.openedBy?.name ?? null,
      openHours: current ? (current.openHours ?? 0) : null,
      isStale: current ? Boolean(current.isStale) : false,
      shift: current,
      otherOpenWebRegisters: Array.isArray(current?.otherOpenWebRegisters) ? current.otherOpenWebRegisters : [],
    };
  }

  @Post("open")
  @UseGuards(WebBillingGuard)
  @RequirePermission({
    anyOf: [
      { module: 'cash_register', level: 'EDIT' },
      { module: 'pos', level: 'EDIT' },
    ],
  })
  open(
    @Body() dto: OpenCashRegisterDto,
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
    @Headers("x-device-id") hDeviceId?: string,
    @Headers("x-device-name") hDeviceName?: string,
    @Headers("x-client-platform") hPlatform?: string,
  ) {
    const deviceId = (hDeviceId || dto.deviceId || '').trim() || undefined;
    const deviceName = (hDeviceName || dto.deviceName || '').trim() || undefined;
    return this.service.open(dto, resolveBusinessId(user, qBid), user.sub, deviceId, deviceName, user.role, hPlatform);
  }

  @Post("close")
  // 405a (Corrección #8): Sin WebBillingGuard — cerrar una caja abierta siempre se permite aunque el negocio ya no tenga cobro web.
  @UseInterceptors(IdempotencyInterceptor)
  @RequirePermission({
    anyOf: [
      { module: 'cash_register', level: 'EDIT' },
      { module: 'pos', level: 'EDIT' },
    ],
  })
  @RequirePosAction(PosAction.CIERRE_TURNO_PROPIO)
  closeCurrent(
    @Body() dto: CloseCashRegisterDto,
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
    @Headers("x-device-id") hDeviceId?: string,
    @Headers("x-client-platform") hPlatform?: string,
  ) {
    const deviceId = (hDeviceId || dto.deviceId || '').trim() || undefined;
    return this.service.close(null, dto, resolveBusinessId(user, qBid), user.sub, user.role, deviceId, hPlatform);
  }

  @Post(":id/close")
  // 405a (Decisión #3 y Corrección #8): Sin WebBillingGuard. El CAJERO puede cerrar SU propia caja web vieja;
  // cualquier otra caja exige ENCARGADO/SUPERADMIN (validado en CashRegisterService.close).
  @UseInterceptors(IdempotencyInterceptor)
  @RequirePermission({
    anyOf: [
      { module: 'cash_register', level: 'EDIT' },
      { module: 'pos', level: 'EDIT' },
    ],
  })
  @RequirePosAction(PosAction.CIERRE_TURNO_OTRO)
  close(
    @Param("id") id: string,
    @Body() dto: CloseCashRegisterDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: any,
    @Query("businessId") qBid?: string,
    @Headers("x-device-id") hDeviceId?: string,
    @Headers("x-client-platform") hPlatform?: string,
  ) {
    const deviceId = (hDeviceId || dto.deviceId || '').trim() || undefined;
    return this.service.close(id, dto, resolveBusinessId(user, qBid), user.sub, user.role, deviceId, hPlatform, {
      isForceClose: false,
      userPermissions: req?.userPermissions,
    });
  }

  @Post(":id/force-close")
  @RequirePermission('cash_register', 'EDIT')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @UseInterceptors(IdempotencyInterceptor)
  @RequirePosAction(PosAction.CIERRE_TURNO_OTRO)
  forceClose(
    @Param("id") id: string,
    @Body() dto: CloseCashRegisterDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: any,
    @Query("businessId") qBid?: string,
    @Headers("x-device-id") hDeviceId?: string,
    @Headers("x-client-platform") hPlatform?: string,
  ) {
    if (user.role === UserRole.CAJERO || (user.role !== UserRole.ENCARGADO && user.role !== UserRole.SUPERADMIN)) {
      throw new ForbiddenException('Solo el encargado puede forzar el cierre de turno de otro usuario');
    }
    if (!dto.reason) {
      throw new BadRequestException({
        statusCode: 400,
        code: 'REASON_REQUIRED',
        message: 'El motivo es obligatorio para forzar el cierre del turno'
      });
    }
    const deviceId = (hDeviceId || dto.deviceId || '').trim() || undefined;
    return this.service.close(id, dto, resolveBusinessId(user, qBid), user.sub, user.role, deviceId, hPlatform, {
      isForceClose: true,
      userPermissions: req?.userPermissions,
    });
  }

  @Post("movements")
  @UseGuards(WebBillingGuard)
  @UseInterceptors(IdempotencyInterceptor)
  @RequirePermission('cash_register', 'EDIT')
  @RequirePosAction(PosAction.MOVIMIENTO_CAJA)
  addMovementCurrent(
    @Body() dto: CashMovementDto,
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
    @Headers("x-device-id") hDeviceId?: string,
    @Headers("x-client-platform") hPlatform?: string,
  ) {
    return this.service.addMovement(null, dto, resolveBusinessId(user, qBid), user.sub, user.role, hDeviceId, hPlatform);
  }

  @Post(":id/movements")
  @UseGuards(WebBillingGuard)
  @UseInterceptors(IdempotencyInterceptor)
  @RequirePermission('cash_register', 'EDIT')
  @RequirePosAction(PosAction.MOVIMIENTO_CAJA)
  addMovementPlural(
    @Param("id") id: string,
    @Body() dto: CashMovementDto,
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
    @Headers("x-device-id") hDeviceId?: string,
    @Headers("x-client-platform") hPlatform?: string,
  ) {
    return this.service.addMovement(id, dto, resolveBusinessId(user, qBid), user.sub, user.role, hDeviceId, hPlatform);
  }

  @Post("tip-payouts")
  @UseGuards(WebBillingGuard)
  @RequirePermission('cash_register', 'EDIT')
  createTipPayout(
    @Body() dto: CreateTipPayoutDto,
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
    @Headers("x-device-id") hDeviceId?: string,
    @Headers("x-client-platform") hPlatform?: string,
  ) {
    return this.service.createTipPayout(
      dto,
      resolveBusinessId(user, qBid),
      user.sub,
      user.role,
      hDeviceId,
      hPlatform,
    );
  }

  @Get(":id/summary")
  @RequirePermission({
    anyOf: [
      { module: 'cash_register', level: 'VIEW' },
      { module: 'reports', level: 'VIEW' },
    ],
  })
  getSummary(
    @Param("id") id: string,
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
    @Headers("x-device-id") deviceId?: string,
  ) {
    return this.service.getSummary(id, resolveBusinessId(user, qBid), user.role, user.sub, deviceId);
  }

  @Post(":id/drawer-open")
  @UseGuards(NoWebPlatformGuard)
  @RequirePermission('cash_register', 'EDIT')
  @RequirePosAction(PosAction.ABRIR_CAJON_SIN_VENTA)
  drawerOpen(
    @Param("id") id: string,
    @Body() dto: { reason: string },
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.drawerOpen(id, dto.reason, resolveBusinessId(user, qBid), user.sub, user.role);
  }

  @Post("drawer-open")
  @UseGuards(NoWebPlatformGuard)
  @RequirePermission('cash_register', 'EDIT')
  @RequirePosAction(PosAction.ABRIR_CAJON_SIN_VENTA)
  drawerOpenCurrent(
    @Body() dto: { reason: string },
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
    @Headers("x-device-id") hDeviceId?: string,
  ) {
    return this.service.drawerOpen(null, dto.reason, resolveBusinessId(user, qBid), user.sub, user.role, hDeviceId);
  }
}
