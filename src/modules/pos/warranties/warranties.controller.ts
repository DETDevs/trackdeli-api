import { Body, Controller, Get, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { Response } from 'express';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { PosGuard } from '../../../common/guards/pos.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { SkipMembershipCheck } from '../../../common/decorators/skip-membership.decorator';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { canUserViewCosts } from '../../../common/utils/user-permissions.util';
import { resolveBusinessId } from '../pos.utils';
import { WarrantiesService } from './warranties.service';
import { WarrantyClaimsService } from './warranty-claims.service';
import { WarrantyReportsService } from './warranty-reports.service';
import { ListWarrantiesQueryDto } from './dto/list-warranties-query.dto';
import {
  ApproveWarrantyClaimDto,
  CreateWarrantyClaimDto,
  ListWarrantyClaimsQueryDto,
  RejectWarrantyClaimDto,
} from './dto/warranty-claims.dto';
import {
  ListDamagedUnitsQueryDto,
  ResolveDamagedUnitsDto,
  SendDamagedUnitsDto,
  WarrantyReportsQueryDto,
} from './dto/warranty-damaged-units.dto';
import {
  WarrantyCasesReportQueryDto,
  WarrantyReportViewExportQueryDto,
} from './dto/warranty-reports.dto';

function buildContentDisposition(filename: string): string {
  const ascii = filename
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7E]/g, '')
    .replace(/["\\]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

@SkipMembershipCheck()
@UseGuards(JwtAuthGuard, PosGuard, RolesGuard)
@Roles(UserRole.CAJERO, UserRole.VENDEDOR, UserRole.ENCARGADO, UserRole.SUPERADMIN)
@RequirePermission('customers_credit', 'VIEW')
@Controller('pos/warranties')
export class WarrantiesController {
  constructor(
    private readonly service: WarrantiesService,
    private readonly claimsService: WarrantyClaimsService,
    private readonly reportsService: WarrantyReportsService,
  ) {}

  // ── 378a: Reportes detallados y exportación de garantías (solo ENCARGADO / dueño / SUPERADMIN) ──
  @Get('reports/cases')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission({
    anyOf: [{ module: 'reports', level: 'VIEW' }],
    requireFlag: 'viewCosts',
  })
  async getCasesReport(
    @CurrentUser() user: JwtPayload,
    @Query() query: WarrantyCasesReportQueryDto,
    @Res() res: Response,
  ) {
    const businessId = resolveBusinessId(user, query.businessId);
    const fmt = (query.format || 'json').trim().toLowerCase();

    if (fmt === 'csv') {
      const { filename, csvData } = await this.reportsService.exportCasesCsv(businessId, query);
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', buildContentDisposition(filename));
      res.send(csvData);
      return;
    }

    if (fmt === 'xlsx') {
      const { filename, buffer } = await this.reportsService.exportCasesXlsx(businessId, query);
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      res.setHeader('Content-Disposition', buildContentDisposition(filename));
      res.send(buffer);
      return;
    }

    const report = await this.reportsService.getCasesReport(businessId, query);
    res.json(report);
  }

  @Get('reports/export')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission({
    anyOf: [{ module: 'reports', level: 'VIEW' }],
    requireFlag: 'viewCosts',
  })
  async exportReportView(
    @CurrentUser() user: JwtPayload,
    @Query() query: WarrantyReportViewExportQueryDto,
    @Res() res: Response,
  ) {
    const businessId = resolveBusinessId(user, query.businessId);
    const out = await this.reportsService.exportReportView(businessId, query);

    if (out.format === 'xlsx') {
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      );
      res.setHeader('Content-Disposition', buildContentDisposition(out.filename));
      res.send(out.buffer);
      return;
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', buildContentDisposition(out.filename));
    res.send(out.csvData);
  }

  // ── 358b: Reportes de garantías (solo ENCARGADO / dueño / SUPERADMIN) ──
  @Get('reports')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission({
    anyOf: [{ module: 'reports', level: 'VIEW' }],
    requireFlag: 'viewCosts',
  })
  getReports(
    @CurrentUser() user: JwtPayload,
    @Query() query: WarrantyReportsQueryDto,
  ) {
    return this.claimsService.getReports(resolveBusinessId(user, query.businessId), query);
  }

  // ── 358b: Unidades dañadas / devolución al proveedor (solo ENCARGADO / dueño / SUPERADMIN) ──
  @Get('damaged-units')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('customers_credit', 'VIEW', { noRoleBypass: true })
  findAllDamagedUnits(
    @CurrentUser() user: JwtPayload,
    @Query() query: ListDamagedUnitsQueryDto,
    @Req() req?: any,
  ) {
    return this.claimsService.findAllDamagedUnits(
      resolveBusinessId(user, query.businessId),
      query,
      !canUserViewCosts(req?.userPermissions, user.role),
    );
  }

  @Post('damaged-units/send')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('customers_credit', 'EDIT', { noRoleBypass: true })
  sendDamagedUnits(
    @CurrentUser() user: JwtPayload,
    @Body() dto: SendDamagedUnitsDto,
    @Query('businessId') qBid?: string,
    @Req() req?: any,
  ) {
    return this.claimsService.sendDamagedUnitsToSupplier(
      resolveBusinessId(user, qBid),
      dto,
      user,
      !canUserViewCosts(req?.userPermissions, user.role),
    );
  }

  @Post('damaged-units/resolve')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('customers_credit', 'EDIT', { noRoleBypass: true })
  resolveDamagedUnits(
    @CurrentUser() user: JwtPayload,
    @Body() dto: ResolveDamagedUnitsDto,
    @Query('businessId') qBid?: string,
    @Req() req?: any,
  ) {
    return this.claimsService.resolveDamagedUnits(
      resolveBusinessId(user, qBid),
      dto,
      user,
      !canUserViewCosts(req?.userPermissions, user.role),
    );
  }

  // ── 358b: Reclamos de garantías ──
  @Get('claims')
  @Roles(UserRole.CAJERO, UserRole.VENDEDOR, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  findAllClaims(
    @CurrentUser() user: JwtPayload,
    @Query() query: ListWarrantyClaimsQueryDto,
    @Req() req?: any,
  ) {
    return this.claimsService.findAllClaims(
      resolveBusinessId(user, query.businessId),
      query,
      !canUserViewCosts(req?.userPermissions, user.role),
    );
  }

  @Get('claims/:id/act')
  @Roles(UserRole.CAJERO, UserRole.VENDEDOR, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  getClaimAct(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Query('businessId') qBid?: string,
    @Req() req?: any,
  ) {
    return this.claimsService.findOneClaim(
      resolveBusinessId(user, qBid),
      id,
      !canUserViewCosts(req?.userPermissions, user.role),
    );
  }

  @Get('claims/:id/timeline')
  @Roles(UserRole.CAJERO, UserRole.VENDEDOR, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  getClaimTimeline(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Query('businessId') qBid?: string,
    @Req() req?: any,
  ) {
    return this.reportsService.getClaimTimeline(
      resolveBusinessId(user, qBid),
      id,
      !canUserViewCosts(req?.userPermissions, user.role),
    );
  }

  @Get('claims/:id')
  @Roles(UserRole.CAJERO, UserRole.VENDEDOR, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  findOneClaim(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Query('businessId') qBid?: string,
    @Req() req?: any,
  ) {
    return this.claimsService.findOneClaim(
      resolveBusinessId(user, qBid),
      id,
      !canUserViewCosts(req?.userPermissions, user.role),
    );
  }

  @Post('claims/:id/approve')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('customers_credit', 'EDIT', { noRoleBypass: true })
  approveClaim(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: ApproveWarrantyClaimDto,
    @Query('businessId') qBid?: string,
    @Req() req?: any,
  ) {
    return this.claimsService.approveClaim(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user,
      !canUserViewCosts(req?.userPermissions, user.role),
    );
  }

  @Post('claims/:id/reject')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('customers_credit', 'EDIT', { noRoleBypass: true })
  rejectClaim(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: RejectWarrantyClaimDto,
    @Query('businessId') qBid?: string,
    @Req() req?: any,
  ) {
    return this.claimsService.rejectClaim(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user,
      !canUserViewCosts(req?.userPermissions, user.role),
    );
  }

  // ── 358a + 358b: Garantías individuales ──
  @Get()
  findAll(
    @CurrentUser() user: JwtPayload,
    @Query() query: ListWarrantiesQueryDto,
  ) {
    return this.service.findAll(resolveBusinessId(user, query.businessId), query);
  }

  @Post(':id/claims')
  @Roles(UserRole.CAJERO, UserRole.VENDEDOR, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission('customers_credit', 'EDIT')
  createClaim(
    @CurrentUser() user: JwtPayload,
    @Param('id') warrantyId: string,
    @Body() dto: CreateWarrantyClaimDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.claimsService.createClaim(
      resolveBusinessId(user, qBid),
      warrantyId,
      dto,
      user,
    );
  }

  @Get(':id')
  findOne(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.findOne(resolveBusinessId(user, qBid), id);
  }
}
