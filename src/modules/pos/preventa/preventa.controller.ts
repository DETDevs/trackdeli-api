import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { FileInterceptor } from '@nestjs/platform-express';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { SkipMembershipCheck } from '../../../common/decorators/skip-membership.decorator';
import { SkipWebAdminAccess } from '../../../common/decorators/skip-web-admin-access.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { resolveBusinessId } from '../pos.utils';
import { PreventaGuard } from './preventa.guard';
import { PreventaService } from './preventa.service';
import { PreventaCustomersService } from './preventa-customers.service';
import { PreventaRoutesService } from './preventa-routes.service';
import { PreventaCatalogService } from './preventa-catalog.service';
import { PreventaOrdersService } from './preventa-orders.service';
import { PreventaReportsService } from './preventa-reports.service';
import { ReceiptLinksService } from '../receipt-links/receipt-links.service';
import { PosDevicesService } from '../devices/pos-devices.service';
import { CreateRouteSellerDto } from './dto/create-route-seller.dto';
import { UpdateRouteSellerDto } from './dto/update-route-seller.dto';
import { UpdatePreventaSettingsDto } from './dto/update-preventa-settings.dto';
import {
  ApprovePreventaCustomerDto,
  CreatePreventaCustomerDto,
  UpdatePreventaCustomerDto,
} from './dto/preventa-customer.dto';
import {
  CreatePreventaRouteDto,
  ReassignRouteSellerDto,
  SetRouteCustomersDto,
  UpdatePreventaRouteDto,
} from './dto/preventa-route.dto';
import { CreateNoOrderVisitDto } from './dto/preventa-visit.dto';
import {
  BatchPreorderIdsDto,
  CancelPreorderDto,
  CreatePreorderDto,
  DeliverPreorderDto,
  NotDeliveredPreorderDto,
  ShortagePreorderDto,
  UpdatePreorderDto,
} from './dto/preventa-order.dto';

/**
 * 320a / 321a / 322a / 323a / 324a — Módulo de Preventa (sin WebBillingGuard).
 */
@SkipMembershipCheck()
@SkipWebAdminAccess()
@UseGuards(JwtAuthGuard, PreventaGuard)
@RequirePermission('pos', 'EDIT')
@Controller('pos/preventa')
export class PreventaController {
  constructor(
    private readonly service: PreventaService,
    private readonly customersService: PreventaCustomersService,
    private readonly routesService: PreventaRoutesService,
    private readonly catalogService: PreventaCatalogService,
    private readonly ordersService: PreventaOrdersService,
    private readonly reportsService: PreventaReportsService,
    private readonly receiptLinksService: ReceiptLinksService,
    private readonly posDevicesService: PosDevicesService,
  ) {}

  private extractAuditMeta(req?: Request): { terminalId?: string; ipAddress?: string } {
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

  private sendReportResponse(
    res: Response,
    result: { json: any; xlsxBuffer?: Buffer; filename?: string },
  ) {
    if (result.xlsxBuffer) {
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      res.setHeader(
        'Content-Disposition',
        `attachment; filename="${result.filename || 'reporte-preventa.xlsx'}"`,
      );
      res.send(result.xlsxBuffer);
      return;
    }
    res.json(result.json);
  }

  @Get('sellers')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('users', 'VIEW')
  listSellers(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.listSellers(resolveBusinessId(user, qBid));
  }

  @Post('sellers')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('users', 'EDIT', { noRoleBypass: true })
  createSeller(
    @Body() dto: CreateRouteSellerDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.createSeller(
      resolveBusinessId(user, qBid),
      dto,
      user,
      this.extractAuditMeta(req),
    );
  }

  @Patch('sellers/:id')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('users', 'EDIT', { noRoleBypass: true })
  @HttpCode(HttpStatus.OK)
  updateSeller(
    @Param('id') id: string,
    @Body() dto: UpdateRouteSellerDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.updateSeller(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user,
      this.extractAuditMeta(req),
    );
  }

  /**
   * 469a - Generar código de vinculación móvil exclusivo para vendedores de preventa
   * (bajo PreventaGuard: funciona aun con maxMobileDevices = 0 o sin suscripción POS).
   */
  @Post('mobile-pairing-codes')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('settings', 'EDIT', { noRoleBypass: true })
  createPreventaMobilePairingCode(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.posDevicesService.createMobilePairingCode(
      resolveBusinessId(user, qBid),
      user.sub,
      'PREVENTA',
    );
  }

  /**
   * 469a - Listar teléfonos vinculados de vendedores de preventa + ambos cupos por separado.
   */
  @Get('mobile-devices')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('settings', 'VIEW')
  listPreventaMobileDevices(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.posDevicesService.getBusinessDevicesWithQuotas(
      resolveBusinessId(user, qBid),
      'PREVENTA',
    );
  }

  /**
   * 469a - Desvincular un teléfono de vendedor de preventa (bajo PreventaGuard).
   */
  @Patch('mobile-devices/:id/revoke')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('settings', 'EDIT', { noRoleBypass: true })
  revokePreventaMobileDevice(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.posDevicesService.revokeScopedMobileDevice(
      resolveBusinessId(user, qBid),
      id,
      'PREVENTA',
      user,
    );
  }

  @Get('settings')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN, UserRole.PREVENTISTA)
  @RequirePermission({
    anyOf: [
      { module: 'settings', level: 'VIEW' },
      { module: 'pos', level: 'VIEW' },
    ],
  })
  getSettings(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.getSettings(resolveBusinessId(user, qBid), user.role);
  }

  @Patch('settings')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('settings', 'EDIT')
  @HttpCode(HttpStatus.OK)
  updateSettings(
    @Body() dto: UpdatePreventaSettingsDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.updateSettings(
      resolveBusinessId(user, qBid),
      dto,
      user,
      this.extractAuditMeta(req),
    );
  }

  // ─── 321a: Clientes de ruta ───

  @Get('customers')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN, UserRole.PREVENTISTA)
  @RequirePermission({
    anyOf: [
      { module: 'customers_credit', level: 'VIEW' },
      { module: 'pos', level: 'VIEW' },
    ],
  })
  listCustomers(
    @CurrentUser() user: JwtPayload,
    @Query('routeId') routeId?: string,
    @Query('sellerId') sellerId?: string,
    @Query('pendingReview') pendingReview?: string,
    @Query('search') search?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('businessId') qBid?: string,
  ) {
    return this.customersService.listCustomers(resolveBusinessId(user, qBid), user, {
      routeId,
      sellerId,
      pendingReview,
      search,
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
  }

  @Get('customers/:id')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN, UserRole.PREVENTISTA)
  @RequirePermission({
    anyOf: [
      { module: 'customers_credit', level: 'VIEW' },
      { module: 'pos', level: 'VIEW' },
    ],
  })
  getCustomerById(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.customersService.getCustomerById(resolveBusinessId(user, qBid), id, user);
  }

  @Post('customers')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN, UserRole.PREVENTISTA)
  @RequirePermission({
    anyOf: [
      { module: 'customers_credit', level: 'EDIT' },
      { module: 'pos', level: 'EDIT' },
    ],
  })
  createCustomer(
    @Body() dto: CreatePreventaCustomerDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.customersService.createCustomer(
      resolveBusinessId(user, qBid),
      dto,
      user,
      this.extractAuditMeta(req),
    );
  }

  @Patch('customers/:id')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN, UserRole.PREVENTISTA)
  @RequirePermission({
    anyOf: [
      { module: 'customers_credit', level: 'EDIT' },
      { module: 'pos', level: 'EDIT' },
    ],
  })
  @HttpCode(HttpStatus.OK)
  updateCustomer(
    @Param('id') id: string,
    @Body() dto: UpdatePreventaCustomerDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.customersService.updateCustomer(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user,
      this.extractAuditMeta(req),
    );
  }

  @Post('customers/:id/approve')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('customers_credit', 'EDIT', { noRoleBypass: true })
  @HttpCode(HttpStatus.OK)
  approveCustomer(
    @Param('id') id: string,
    @Body() dto: ApprovePreventaCustomerDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.customersService.approveCustomer(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user,
      this.extractAuditMeta(req),
    );
  }

  // ─── 321a: Rutas ───

  @Get('routes')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('pos', 'VIEW')
  listRoutes(
    @CurrentUser() user: JwtPayload,
    @Query('sellerId') sellerId?: string,
    @Query('includeInactive') includeInactive?: string,
    @Query('businessId') qBid?: string,
  ) {
    return this.routesService.listRoutes(resolveBusinessId(user, qBid), {
      sellerId,
      includeInactive,
    });
  }

  @Post('routes')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  createRoute(
    @Body() dto: CreatePreventaRouteDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.routesService.createRoute(
      resolveBusinessId(user, qBid),
      dto,
      user,
      this.extractAuditMeta(req),
    );
  }

  @Post('routes/reassign-seller')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  reassignSeller(
    @Body() dto: ReassignRouteSellerDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.routesService.reassignSeller(
      resolveBusinessId(user, qBid),
      dto,
      user,
      this.extractAuditMeta(req),
    );
  }

  @Patch('routes/:id')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  updateRoute(
    @Param('id') id: string,
    @Body() dto: UpdatePreventaRouteDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.routesService.updateRoute(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user,
      this.extractAuditMeta(req),
    );
  }

  @Post('routes/:id/deactivate')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  deactivateRoute(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.routesService.deactivateRoute(
      resolveBusinessId(user, qBid),
      id,
      user,
      this.extractAuditMeta(req),
    );
  }

  @Put('routes/:id/customers')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  setRouteCustomers(
    @Param('id') id: string,
    @Body() dto: SetRouteCustomersDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.routesService.setRouteCustomers(
      resolveBusinessId(user, qBid),
      id,
      dto.customerIds,
      user,
      this.extractAuditMeta(req),
    );
  }

  // ─── 321a: Mi ruta de hoy y visitas sin pedido ───

  @Get('my-route')
  @Roles(UserRole.PREVENTISTA, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('pos', 'VIEW')
  getMyRoute(
    @CurrentUser() user: JwtPayload,
    @Query('date') date?: string,
    @Query('sellerId') sellerId?: string,
    @Query('businessId') qBid?: string,
  ) {
    return this.routesService.getMyRoute(
      resolveBusinessId(user, qBid),
      user,
      date,
      sellerId,
    );
  }

  @Post('visits/no-order')
  @Roles(UserRole.PREVENTISTA, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  createNoOrderVisit(
    @Body() dto: CreateNoOrderVisitDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.routesService.createNoOrderVisit(
      resolveBusinessId(user, qBid),
      dto,
      user,
      this.extractAuditMeta(req),
    );
  }

  // ─── 322a: Catálogo del vendedor ───

  @Get('catalog')
  @Roles(UserRole.PREVENTISTA, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('pos', 'VIEW')
  getCatalog(
    @CurrentUser() user: JwtPayload,
    @Query('customerId') customerId?: string,
    @Query('search') search?: string,
    @Query('categoryId') categoryId?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('businessId') qBid?: string,
  ) {
    return this.catalogService.getCatalog(resolveBusinessId(user, qBid), user, {
      customerId,
      search,
      categoryId,
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
  }

  @Get('catalog/all')
  @Roles(UserRole.PREVENTISTA, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('pos', 'VIEW')
  getAllCatalog(
    @CurrentUser() user: JwtPayload,
    @Query('customerId') customerId?: string,
    @Query('updatedSince') updatedSince?: string,
    @Query('businessId') qBid?: string,
  ) {
    return this.catalogService.getAllCatalog(resolveBusinessId(user, qBid), user, {
      customerId,
      updatedSince,
    });
  }

  @Get('catalog/stock')
  @Roles(UserRole.PREVENTISTA, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('pos', 'VIEW')
  getCatalogStock(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.catalogService.getCatalogStock(resolveBusinessId(user, qBid));
  }

  // ─── 323a: Bodega (lista de carga) ───

  @Get('warehouse/loading-list')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('pos', 'VIEW')
  getLoadingList(
    @CurrentUser() user: JwtPayload,
    @Query('deliveryDate') deliveryDate?: string,
    @Query('routeId') routeId?: string,
    @Query('statuses') statuses?: string,
    @Query('businessId') qBid?: string,
  ) {
    return this.ordersService.getLoadingList(resolveBusinessId(user, qBid), {
      deliveryDate,
      routeId,
      statuses,
    });
  }

  // ─── 322a / 323a: Pedidos de preventa ───

  @Get('orders')
  @Roles(UserRole.PREVENTISTA, UserRole.CAJERO, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('pos', 'VIEW')
  listOrders(
    @CurrentUser() user: JwtPayload,
    @Query('status') status?: string,
    @Query('deliveryDate') deliveryDate?: string,
    @Query('customerId') customerId?: string,
    @Query('sellerId') sellerId?: string,
    @Query('overdue') overdue?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('page') page?: string,
    @Query('limit') limit?: string,
    @Query('businessId') qBid?: string,
  ) {
    return this.ordersService.listOrders(resolveBusinessId(user, qBid), user, {
      status,
      deliveryDate,
      customerId,
      sellerId,
      overdue,
      from,
      to,
      page: page ? parseInt(page, 10) : undefined,
      limit: limit ? parseInt(limit, 10) : undefined,
    });
  }

  @Post('orders')
  @Roles(UserRole.PREVENTISTA, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  createOrder(
    @Body() dto: CreatePreorderDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.ordersService.createOrder(
      resolveBusinessId(user, qBid),
      dto,
      user,
      this.extractAuditMeta(req),
    );
  }

  @Post('orders/prepare')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  prepareOrders(
    @Body() dto: BatchPreorderIdsDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.ordersService.prepareOrders(
      resolveBusinessId(user, qBid),
      dto,
      user,
      this.extractAuditMeta(req),
    );
  }

  @Post('orders/ready')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  markOrdersReady(
    @Body() dto: BatchPreorderIdsDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.ordersService.markOrdersReady(
      resolveBusinessId(user, qBid),
      dto,
      user,
      this.extractAuditMeta(req),
    );
  }

  @Get('orders/:id/pick-sheet')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  @RequirePermission('pos', 'VIEW')
  getPickSheet(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.ordersService.getPickSheet(resolveBusinessId(user, qBid), id, user);
  }

  @Get('orders/:id')
  @Roles(UserRole.PREVENTISTA, UserRole.CAJERO, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('pos', 'VIEW')
  getOrderById(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.ordersService.getOrderById(resolveBusinessId(user, qBid), id, user);
  }

  @Patch('orders/:id')
  @Roles(UserRole.PREVENTISTA, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  updateOrder(
    @Param('id') id: string,
    @Body() dto: UpdatePreorderDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.ordersService.updateOrder(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user,
      this.extractAuditMeta(req),
    );
  }

  @Post('orders/:id/shortage')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  reportShortage(
    @Param('id') id: string,
    @Body() dto: ShortagePreorderDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.ordersService.reportShortage(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user,
      this.extractAuditMeta(req),
    );
  }

  @Post('orders/:id/deliver')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  deliverOrder(
    @Param('id') id: string,
    @Body() dto: DeliverPreorderDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
    @Headers('x-device-id') deviceId?: string,
    @Headers('x-client-platform') clientPlatform?: string,
  ) {
    const auditMeta = this.extractAuditMeta(req);
    return this.ordersService.deliverOrder(resolveBusinessId(user, qBid), id, dto || {}, user, {
      deviceId,
      clientPlatform,
      terminalId: auditMeta.terminalId,
      ipAddress: auditMeta.ipAddress,
    });
  }

  @Post('orders/:id/not-delivered')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  markNotDelivered(
    @Param('id') id: string,
    @Body() dto: NotDeliveredPreorderDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.ordersService.markNotDelivered(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user,
      this.extractAuditMeta(req),
    );
  }

  @Post('orders/:id/cancel')
  @Roles(UserRole.PREVENTISTA, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  cancelOrder(
    @Param('id') id: string,
    @Body() dto: CancelPreorderDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: Request,
    @Query('businessId') qBid?: string,
  ) {
    return this.ordersService.cancelOrder(
      resolveBusinessId(user, qBid),
      id,
      dto || {},
      user,
      this.extractAuditMeta(req),
    );
  }

  @Post('orders/:id/share-link')
  @Roles(UserRole.PREVENTISTA, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 500 * 1024 } }))
  shareOrderLink(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.receiptLinksService.uploadPreorderReceiptPdf(
      id,
      resolveBusinessId(user, qBid),
      user.sub,
      user.role,
      file,
    );
  }

  // ─── 324a: Reportes de preventa (JSON y Excel .xlsx, solo lectura) ───

  @Get('reports/by-seller')
  @Roles(UserRole.PREVENTISTA, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission({
    anyOf: [
      { module: 'reports', level: 'VIEW' },
      { module: 'pos', level: 'VIEW', allowRoles: [UserRole.PREVENTISTA] },
    ],
  })
  async reportBySeller(
    @CurrentUser() user: JwtPayload,
    @Res() res: Response,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('sellerId') sellerId?: string,
    @Query('routeId') routeId?: string,
    @Query('detail') detail?: string,
    @Query('format') format?: string,
    @Query('businessId') qBid?: string,
  ) {
    const result = await this.reportsService.getBySellerReport(
      resolveBusinessId(user, qBid),
      user,
      { from, to, sellerId, routeId, detail, format },
    );
    this.sendReportResponse(res, result);
  }

  @Get('reports/visits')
  @Roles(UserRole.PREVENTISTA, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission({
    anyOf: [
      { module: 'reports', level: 'VIEW' },
      { module: 'pos', level: 'VIEW', allowRoles: [UserRole.PREVENTISTA] },
    ],
  })
  async reportVisits(
    @CurrentUser() user: JwtPayload,
    @Res() res: Response,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('sellerId') sellerId?: string,
    @Query('routeId') routeId?: string,
    @Query('format') format?: string,
    @Query('businessId') qBid?: string,
  ) {
    const result = await this.reportsService.getVisitsReport(
      resolveBusinessId(user, qBid),
      user,
      { from, to, sellerId, routeId, format },
    );
    this.sendReportResponse(res, result);
  }

  @Get('reports/by-customer-route')
  @Roles(UserRole.PREVENTISTA, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission({
    anyOf: [
      { module: 'reports', level: 'VIEW' },
      { module: 'pos', level: 'VIEW', allowRoles: [UserRole.PREVENTISTA] },
    ],
  })
  async reportByCustomerRoute(
    @CurrentUser() user: JwtPayload,
    @Res() res: Response,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('sellerId') sellerId?: string,
    @Query('routeId') routeId?: string,
    @Query('format') format?: string,
    @Query('businessId') qBid?: string,
  ) {
    const result = await this.reportsService.getByCustomerRouteReport(
      resolveBusinessId(user, qBid),
      user,
      { from, to, sellerId, routeId, format },
    );
    this.sendReportResponse(res, result);
  }

  @Get('reports/top-products')
  @Roles(UserRole.PREVENTISTA, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission({
    anyOf: [
      { module: 'reports', level: 'VIEW' },
      { module: 'pos', level: 'VIEW', allowRoles: [UserRole.PREVENTISTA] },
    ],
  })
  async reportTopProducts(
    @CurrentUser() user: JwtPayload,
    @Res() res: Response,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('sellerId') sellerId?: string,
    @Query('routeId') routeId?: string,
    @Query('limit') limit?: string,
    @Query('format') format?: string,
    @Query('businessId') qBid?: string,
  ) {
    const result = await this.reportsService.getTopProductsReport(
      resolveBusinessId(user, qBid),
      user,
      {
        from,
        to,
        sellerId,
        routeId,
        limit: limit ? parseInt(limit, 10) : undefined,
        format,
      },
    );
    this.sendReportResponse(res, result);
  }

  @Get('reports/shortages')
  @Roles(UserRole.PREVENTISTA, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission({
    anyOf: [
      { module: 'reports', level: 'VIEW' },
      { module: 'pos', level: 'VIEW', allowRoles: [UserRole.PREVENTISTA] },
    ],
  })
  async reportShortages(
    @CurrentUser() user: JwtPayload,
    @Res() res: Response,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('sellerId') sellerId?: string,
    @Query('routeId') routeId?: string,
    @Query('detail') detail?: string,
    @Query('format') format?: string,
    @Query('businessId') qBid?: string,
  ) {
    const result = await this.reportsService.getShortagesReport(
      resolveBusinessId(user, qBid),
      user,
      { from, to, sellerId, routeId, detail, format },
    );
    this.sendReportResponse(res, result);
  }

  @Get('reports/my-summary')
  @Roles(UserRole.PREVENTISTA)
  @RequirePermission('pos', 'VIEW')
  async reportMySummary(
    @CurrentUser() user: JwtPayload,
    @Res() res: Response,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('routeId') routeId?: string,
    @Query('format') format?: string,
    @Query('businessId') qBid?: string,
  ) {
    const result = await this.reportsService.getMySummaryReport(
      resolveBusinessId(user, qBid),
      user,
      { from, to, routeId, format },
    );
    this.sendReportResponse(res, result);
  }
}
