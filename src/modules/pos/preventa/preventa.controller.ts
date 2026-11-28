import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  UseGuards,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { SkipMembershipCheck } from '../../../common/decorators/skip-membership.decorator';
import { SkipWebAdminAccess } from '../../../common/decorators/skip-web-admin-access.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { Roles } from '../../../common/decorators/roles.decorator';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { resolveBusinessId } from '../pos.utils';
import { PreventaGuard } from './preventa.guard';
import { PreventaService } from './preventa.service';
import { PreventaCustomersService } from './preventa-customers.service';
import { PreventaRoutesService } from './preventa-routes.service';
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

/**
 * 320a / 321a — Módulo de Preventa (sin WebBillingGuard).
 */
@SkipMembershipCheck()
@SkipWebAdminAccess()
@UseGuards(JwtAuthGuard, PreventaGuard)
@Controller('pos/preventa')
export class PreventaController {
  constructor(
    private readonly service: PreventaService,
    private readonly customersService: PreventaCustomersService,
    private readonly routesService: PreventaRoutesService,
  ) {}

  @Get('sellers')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  listSellers(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.listSellers(resolveBusinessId(user, qBid));
  }

  @Post('sellers')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  createSeller(
    @Body() dto: CreateRouteSellerDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.createSeller(resolveBusinessId(user, qBid), dto, user);
  }

  @Patch('sellers/:id')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  updateSeller(
    @Param('id') id: string,
    @Body() dto: UpdateRouteSellerDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.updateSeller(resolveBusinessId(user, qBid), id, dto, user);
  }

  @Get('settings')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN, UserRole.PREVENTISTA)
  getSettings(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.getSettings(resolveBusinessId(user, qBid), user.role);
  }

  @Patch('settings')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  updateSettings(
    @Body() dto: UpdatePreventaSettingsDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.updateSettings(resolveBusinessId(user, qBid), dto, user);
  }

  // ─── 321a: Clientes de ruta ───

  @Get('customers')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN, UserRole.PREVENTISTA)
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
  getCustomerById(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.customersService.getCustomerById(resolveBusinessId(user, qBid), id, user);
  }

  @Post('customers')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN, UserRole.PREVENTISTA)
  createCustomer(
    @Body() dto: CreatePreventaCustomerDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.customersService.createCustomer(resolveBusinessId(user, qBid), dto, user);
  }

  @Patch('customers/:id')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN, UserRole.PREVENTISTA)
  @HttpCode(HttpStatus.OK)
  updateCustomer(
    @Param('id') id: string,
    @Body() dto: UpdatePreventaCustomerDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.customersService.updateCustomer(resolveBusinessId(user, qBid), id, dto, user);
  }

  @Post('customers/:id/approve')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  approveCustomer(
    @Param('id') id: string,
    @Body() dto: ApprovePreventaCustomerDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.customersService.approveCustomer(resolveBusinessId(user, qBid), id, dto, user);
  }

  // ─── 321a: Rutas ───

  @Get('routes')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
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
    @Query('businessId') qBid?: string,
  ) {
    return this.routesService.createRoute(resolveBusinessId(user, qBid), dto, user);
  }

  @Post('routes/reassign-seller')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  reassignSeller(
    @Body() dto: ReassignRouteSellerDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.routesService.reassignSeller(resolveBusinessId(user, qBid), dto, user);
  }

  @Patch('routes/:id')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  updateRoute(
    @Param('id') id: string,
    @Body() dto: UpdatePreventaRouteDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.routesService.updateRoute(resolveBusinessId(user, qBid), id, dto, user);
  }

  @Post('routes/:id/deactivate')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  deactivateRoute(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.routesService.deactivateRoute(resolveBusinessId(user, qBid), id, user);
  }

  @Put('routes/:id/customers')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  setRouteCustomers(
    @Param('id') id: string,
    @Body() dto: SetRouteCustomersDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.routesService.setRouteCustomers(
      resolveBusinessId(user, qBid),
      id,
      dto.customerIds,
      user,
    );
  }

  // ─── 321a: Mi ruta de hoy y visitas sin pedido ───

  @Get('my-route')
  @Roles(UserRole.PREVENTISTA, UserRole.ENCARGADO, UserRole.SUPERADMIN)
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
    @Query('businessId') qBid?: string,
  ) {
    return this.routesService.createNoOrderVisit(resolveBusinessId(user, qBid), dto, user);
  }
}
