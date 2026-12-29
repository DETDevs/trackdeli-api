import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  Headers,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Response } from 'express';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { CarteraCobroGuard } from '../../../common/guards/cartera-cobro.guard';
import { SkipMembershipCheck } from '../../../common/decorators/skip-membership.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { resolveBusinessId } from '../pos.utils';
import { CreditService } from './credit.service';
import { RegisterCreditPaymentDto } from './dto/register-payment.dto';
import { CreateCreditGroupDto } from './dto/create-credit-group.dto';
import { UpdateCreditGroupDto } from './dto/update-credit-group.dto';
import { CreateCreditStatementDto } from './dto/create-statement.dto';
import { SettleCreditStatementDto } from './dto/settle-statement.dto';
import { ImportGroupCustomersDto } from './dto/import-group-customers.dto';
import { CancelCreditStatementDto } from './dto/cancel-statement.dto';
import { PosPermissionsGuard } from '../permissions/permissions.guard';
import { RequirePosAction } from '../permissions/require-action.decorator';
import { PosAction } from '../permissions/permissions.service';
import { IdempotencyInterceptor } from '../idempotency/idempotency.interceptor';

import { PosGuard } from '../../../common/guards/pos.guard';
import { WebBillingGuard } from '../../../common/guards/web-billing.guard';
import { NoWebPlatformGuard } from '../../../common/guards/no-web-platform.guard';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { UserRole } from '@prisma/client';

@SkipMembershipCheck()
@UseGuards(JwtAuthGuard, PosGuard, CarteraCobroGuard, PosPermissionsGuard)
@Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
@RequirePermission('customers_credit', 'EDIT')
@Controller()
export class CreditController {
  constructor(private readonly service: CreditService) {}

  // -------------------------------------------------------------
  // ABONOS INDIVIDUALES EXISTENTES
  // -------------------------------------------------------------
  @Post(['pos/credit-accounts/:id/payments', 'credit-accounts/:id/payments'])
  @UseGuards(WebBillingGuard)
  @RequirePosAction(PosAction.ABONAR_CREDITO)
  @RequirePermission('customers_credit', 'EDIT')
  @UseInterceptors(IdempotencyInterceptor)
  registerPayment(
    @Param('id') id: string,
    @Body() dto: RegisterCreditPaymentDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
    @Headers('x-device-id') deviceId?: string,
    @Headers('x-client-platform') clientPlatform?: string,
  ) {
    return this.service.registerPayment(
      id,
      dto,
      user.sub,
      resolveBusinessId(user, qBid),
      { deviceId, clientPlatform },
    );
  }

  @Get(['pos/customers/:id/credit-accounts', 'customers/:id/credit-accounts'])
  @RequirePermission({
    anyOf: [
      { module: 'customers_credit', level: 'VIEW' },
      { module: 'pos', level: 'VIEW' },
    ],
  })
  getCustomerCreditAccounts(
    @Param('id') customerId: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.getCustomerCreditAccounts(
      customerId,
      resolveBusinessId(user, qBid),
    );
  }

  @Get(['pos/credit-accounts/:id', 'credit-accounts/:id'])
  @RequirePermission({
    anyOf: [
      { module: 'customers_credit', level: 'VIEW' },
      { module: 'pos', level: 'VIEW' },
    ],
  })
  getCreditAccount(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.getCreditAccount(id, resolveBusinessId(user, qBid));
  }

  // -------------------------------------------------------------
  // EMPRESAS / CONVENIOS (CREDIT GROUPS)
  // -------------------------------------------------------------
  @Post(['pos/credit/groups', 'credit/groups'])
  @RequirePosAction(PosAction.GROUP_MANAGE)
  createGroup(
    @Body() dto: CreateCreditGroupDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.createGroup(
      resolveBusinessId(user, qBid),
      dto,
      user.sub,
      user.role,
    );
  }

  @Get(['pos/credit/groups', 'credit/groups'])
  @RequirePosAction(PosAction.GROUP_MANAGE)
  @RequirePermission('customers_credit', 'VIEW')
  findAllGroups(
    @Query('isActive') isActive: string,
    @Query('q') q: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    const activeBool = isActive !== undefined ? isActive === 'true' || isActive === '1' : undefined;
    return this.service.findAllGroups(resolveBusinessId(user, qBid), {
      isActive: activeBool,
      q,
    });
  }

  @Get(['pos/credit/groups/:id/next-cut', 'credit/groups/:id/next-cut'])
  @RequirePosAction(PosAction.GROUP_MANAGE)
  @RequirePermission('customers_credit', 'VIEW')
  getNextCut(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.getNextCut(resolveBusinessId(user, qBid), id);
  }

  @Get(['pos/credit/groups/:id', 'credit/groups/:id'])
  @RequirePosAction(PosAction.GROUP_MANAGE)
  @RequirePermission('customers_credit', 'VIEW')
  findGroupById(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.findGroupById(resolveBusinessId(user, qBid), id);
  }

  @Patch(['pos/credit/groups/:id', 'credit/groups/:id'])
  @RequirePosAction(PosAction.GROUP_MANAGE)
  updateGroup(
    @Param('id') id: string,
    @Body() dto: UpdateCreditGroupDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.updateGroup(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user.sub,
      user.role,
    );
  }

  @Delete(['pos/credit/groups/:id', 'credit/groups/:id'])
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePosAction(PosAction.GROUP_MANAGE)
  deleteGroup(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
    @Req() req?: any,
  ) {
    if (
      !req?.modulePermissionGranted &&
      (user.role === UserRole.CAJERO ||
        (user.role !== UserRole.ENCARGADO && user.role !== UserRole.SUPERADMIN))
    ) {
      throw new ForbiddenException('Solo el encargado puede eliminar una empresa cliente');
    }
    return this.service.deleteGroup(
      resolveBusinessId(user, qBid),
      id,
      user.sub,
      user.role,
    );
  }

  @Post(['pos/credit/groups/:id/customers/import', 'credit/groups/:id/customers/import'])
  @RequirePosAction(PosAction.GROUP_MANAGE)
  importGroupCustomers(
    @Param('id') id: string,
    @Body() dto: ImportGroupCustomersDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.importCustomers(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user.sub,
      user.role,
    );
  }

  // -------------------------------------------------------------
  // REPORTE DE DEDUCCIÓN POR EMPRESA
  // -------------------------------------------------------------
  @Get(['pos/credit/groups/:id/statement', 'credit/groups/:id/statement'])
  @RequirePosAction(PosAction.GROUP_STATEMENT)
  @RequirePermission('customers_credit', 'VIEW')
  async getGroupStatementReport(
    @Param('id') id: string,
    @Query('from') from: string,
    @Query('to') to: string,
    @Query('format') format: string = 'json',
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 100,
    @CurrentUser() user: JwtPayload,
    @Res({ passthrough: true }) res: Response,
    @Query('businessId') qBid?: string,
  ) {
    const result = await this.service.getGroupStatementReport(
      resolveBusinessId(user, qBid),
      id,
      from,
      to,
      format,
      page,
      limit,
    );

    if (result && (result as any).isCsv) {
      const csvObj = result as any;
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${csvObj.filename}"`);
      return csvObj.csvData;
    }

    return result;
  }

  // -------------------------------------------------------------
  // CORTES CONGELADOS Y LIQUIDACIÓN
  // -------------------------------------------------------------
  @Post(['pos/credit/groups/:id/statements', 'credit/groups/:id/statements'])
  @RequirePosAction(PosAction.GROUP_STATEMENT)
  createStatement(
    @Param('id') groupId: string,
    @Body() dto: CreateCreditStatementDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.createStatement(
      resolveBusinessId(user, qBid),
      groupId,
      dto,
      user.sub,
      user.role,
    );
  }

  @Get(['pos/credit/groups/:id/statements', 'credit/groups/:id/statements'])
  @RequirePosAction(PosAction.GROUP_STATEMENT)
  @RequirePermission('customers_credit', 'VIEW')
  findStatementsByGroup(
    @Param('id') groupId: string,
    @Query('page') page: number = 1,
    @Query('limit') limit: number = 20,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.findStatementsByGroup(
      resolveBusinessId(user, qBid),
      groupId,
      page,
      limit,
    );
  }

  @Get(['pos/credit/statements/:id', 'credit/statements/:id'])
  @RequirePosAction(PosAction.GROUP_STATEMENT)
  @RequirePermission('customers_credit', 'VIEW')
  findStatementById(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.findStatementById(
      resolveBusinessId(user, qBid),
      id,
    );
  }

  @Post(['pos/credit/statements/:id/settle', 'credit/statements/:id/settle'])
  @UseGuards(WebBillingGuard)
  @RequirePosAction(PosAction.GROUP_SETTLE)
  @UseInterceptors(IdempotencyInterceptor)
  settleStatement(
    @Param('id') id: string,
    @Body() dto: SettleCreditStatementDto,
    @Headers() headers: Record<string, string>,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    const idempKey = headers['idempotency-key'] || headers['Idempotency-Key'];
    if (!idempKey) {
      throw new BadRequestException('El encabezado Idempotency-Key es obligatorio para liquidar cortes');
    }

    const deviceId = headers['x-device-id'] || headers['X-Device-Id'];
    const clientPlatform = headers['x-client-platform'] || headers['X-Client-Platform'];

    return this.service.settleStatement(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user.sub,
      user.role,
      { deviceId, clientPlatform },
    );
  }

  @Patch(['pos/credit/statements/:id/cancel', 'credit/statements/:id/cancel'])
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @UseGuards(NoWebPlatformGuard)
  @RequirePosAction(PosAction.GROUP_SETTLE)
  @UseInterceptors(IdempotencyInterceptor)
  cancelStatement(
    @Param('id') id: string,
    @Body() dto: CancelCreditStatementDto,
    @Headers() headers: Record<string, string>,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
    @Req() req?: any,
  ) {
    if (
      !req?.modulePermissionGranted &&
      (user.role === UserRole.CAJERO ||
        (user.role !== UserRole.ENCARGADO && user.role !== UserRole.SUPERADMIN))
    ) {
      throw new ForbiddenException('Solo el encargado puede anular un estado de cuenta');
    }
    const idempKey = headers['idempotency-key'] || headers['Idempotency-Key'];
    if (!idempKey) {
      throw new BadRequestException('El encabezado Idempotency-Key es obligatorio para cancelar cortes');
    }

    return this.service.cancelStatement(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user.sub,
      user.role,
    );
  }

  @Post(['pos/credit/statements/:id/cancel', 'credit/statements/:id/cancel'])
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @UseGuards(NoWebPlatformGuard)
  @RequirePosAction(PosAction.GROUP_SETTLE)
  @UseInterceptors(IdempotencyInterceptor)
  cancelStatementPost(
    @Param('id') id: string,
    @Body() dto: CancelCreditStatementDto,
    @Headers() headers: Record<string, string>,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
    @Req() req?: any,
  ) {
    return this.cancelStatement(id, dto, headers, user, qBid, req);
  }
}
