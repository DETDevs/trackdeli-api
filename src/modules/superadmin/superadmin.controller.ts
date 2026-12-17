import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Req,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { Throttle } from '@nestjs/throttler';
import { SuperAdminService } from './superadmin.service';
import { SuperAdminGuard } from '../../common/guards/superadmin.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { UserRole } from '@prisma/client';
import { CreateBusinessSuperAdminDto } from './dto/create-business-superadmin.dto';
import { OrdersMetricsQueryDto } from './dto/orders-metrics-query.dto';
import { CreateMembershipDto } from './dto/create-membership.dto';
import { PreviewMembershipDto } from './dto/preview-membership.dto';
import { UpdateMembershipDto } from './dto/update-membership.dto';
import { VoidMembershipDto } from './dto/void-membership.dto';
import { MembershipsQueryDto } from './dto/memberships-query.dto';
import { IdempotencyInterceptor } from '../pos/idempotency/idempotency.interceptor';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import { DeleteBusinessDto } from './dto/delete-business.dto';
import { CommissionsService } from '../commissions/commissions.service';
import { BusinessesService } from '../businesses/businesses.service';
import { SuperAdminUpdateBusinessDto } from './dto/update-business-superadmin.dto';

import { LatencyDiagnosticsService } from './latency-diagnostics.service';
import { ClientVersionService } from '../client-version/client-version.service';
import { UpdateClientVersionDto } from '../client-version/dto/update-client-version.dto';
import { GetClientVersionQueryDto } from '../client-version/dto/get-client-version.dto';
import { DEFAULT_PLATFORM } from '../client-version/client-version.constants';
import { UpdateDeviceDto } from '../pos/devices/dto/update-device.dto';
import { UpdatePosSubscriptionDto } from '../pos/devices/dto/update-pos-subscription.dto';
import { BroadcastPushDto } from '../pos/push/dto/broadcast-push.dto';

import { BusinessesQueryDto } from './dto/businesses-query.dto';
import { CreateOrganizationDto } from './dto/create-organization.dto';
import { UpdateBusinessOrganizationDto } from './dto/update-business-organization.dto';
import { GrantBranchAccessDto } from './dto/grant-branch-access.dto';
import { AddOrganizationOwnerDto } from './dto/add-organization-owner.dto';

@Controller('superadmin')
@UseGuards(SuperAdminGuard)
@Roles(UserRole.SUPERADMIN)
export class SuperAdminController {
  constructor(
    private readonly superAdminService: SuperAdminService,
    private readonly commissionsService: CommissionsService,
    private readonly businessesService: BusinessesService,
    private readonly latencyDiagnosticsService: LatencyDiagnosticsService,
    private readonly clientVersionService: ClientVersionService,
  ) {}

  @Get('diagnostics/latency')
  async getLatencyDiagnostics() {
    return this.latencyDiagnosticsService.getDiagnostics();
  }

  @Get('summary')
  async getSummary() {
    return this.superAdminService.getSummary();
  }

  @Get('businesses/summary')
  async getBusinessesSummary() {
    return this.superAdminService.getBusinessesSummary();
  }

  // 383b — Resumen de salud y actividad de negocios activos
  @Get('businesses/health')
  async getBusinessesHealth() {
    return this.superAdminService.getBusinessesHealth();
  }

  @Get('businesses')
  async getBusinesses(@Query() query: BusinessesQueryDto) {
    return this.superAdminService.getBusinesses(query);
  }

  @Get('businesses/:id/payments')
  async getBusinessUnifiedPayments(
    @Param('id') id: string,
    @Query('scope') scope?: string,
    @Query('productType') productType?: string,
    @Query('includeVoided') includeVoided?: string,
  ) {
    return this.superAdminService.getBusinessUnifiedPayments(id, {
      scope,
      productType,
      includeVoided,
    });
  }

  @Get('businesses/:id/memberships/preview')
  async previewMembershipPeriod(
    @Param('id') id: string,
    @Query() query: PreviewMembershipDto,
  ) {
    return this.superAdminService.previewMembershipPeriod(id, query);
  }

  @Get('businesses/:id/memberships')
  async getBusinessMemberships(@Param('id') id: string) {
    return this.superAdminService.getBusinessMemberships(id);
  }

  @Get('businesses/:id')
  async getBusinessById(@Param('id') id: string) {
    return this.superAdminService.getBusinessById(id);
  }

  @Get('businesses/:id/deletion-preview')
  async getBusinessDeletionPreview(@Param('id') id: string) {
    return this.superAdminService.getBusinessDeletionPreview(id);
  }

  @Delete('businesses/:id')
  async deleteBusiness(
    @Param('id') id: string,
    @Body() dto: DeleteBusinessDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.superAdminService.deleteBusiness(id, dto, user?.sub || 'system-superadmin');
  }

  @Patch('businesses/:id')
  async updateBusiness(
    @Param('id') id: string,
    @Body() dto: SuperAdminUpdateBusinessDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.superAdminService.updateBusiness(id, dto, user?.sub);
  }

  @Put('businesses/:id')
  async updateBusinessPut(
    @Param('id') id: string,
    @Body() dto: SuperAdminUpdateBusinessDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.superAdminService.updateBusiness(id, dto, user?.sub);
  }

  @Patch('businesses/:id/toggle')
  async toggleBusiness(@Param('id') id: string) {
    return this.superAdminService.toggleBusiness(id);
  }

  @Post('businesses')
  @Throttle({ default: { limit: 30, ttl: 60000 } })
  async createBusiness(
    @Body() dto: CreateBusinessSuperAdminDto,
    @CurrentUser() user?: JwtPayload,
  ) {
    const creatorId = user?.sub || 'system-superadmin';
    return this.superAdminService.createBusiness(dto, creatorId);
  }

  @Get('riders/active')
  async getActiveRiders() {
    return this.superAdminService.getActiveRiders();
  }

  @Get('riders')
  async getRiders() {
    return this.superAdminService.getRiders();
  }

  @Patch('riders/:id/toggle')
  async toggleRider(@Param('id') id: string) {
    return this.superAdminService.toggleRider(id);
  }

  @Get('memberships/expiring')
  async getExpiringMemberships() {
    return this.superAdminService.getExpiringMemberships();
  }

  @Get('memberships')
  async getMemberships(@Query() query: MembershipsQueryDto) {
    return this.superAdminService.getMemberships(query);
  }

  @Post('memberships')
  @UseInterceptors(IdempotencyInterceptor)
  async createMembership(
    @Body() dto: CreateMembershipDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.superAdminService.createMembership(dto, user.sub);
  }

  @Post('memberships/:id/void')
  async voidMembership(
    @Param('id') id: string,
    @Body() dto: VoidMembershipDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.superAdminService.voidMembership(id, dto, user.sub);
  }

  @Post('memberships/:id/proof')
  @UseInterceptors(
    FileInterceptor('file', {
      limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
      fileFilter: (req, file, cb) => {
        if (!file.mimetype.match(/\/(jpg|jpeg|png|webp|pdf)$/)) {
          return cb(
            new BadRequestException('Solo se permiten imágenes (JPG, PNG, WebP) o PDF'),
            false,
          );
        }
        cb(null, true);
      },
    }),
  )
  async uploadPaymentProof(
    @Param('id') id: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    return this.superAdminService.uploadPaymentProof(id, file);
  }

  @Patch('memberships/:id')
  async updateMembership(
    @Param('id') id: string,
    @Body() dto: UpdateMembershipDto,
  ) {
    return this.superAdminService.updateMembership(id, dto);
  }

  @Get('metrics')
  async getGlobalMetrics() {
    return this.superAdminService.getGlobalMetrics();
  }

  @Get('metrics/orders')
  async getOrdersMetrics(@Query() query: OrdersMetricsQueryDto) {
    return this.superAdminService.getOrdersMetrics(query);
  }

  @Get('logs')
  async getRecentLogs() {
    return this.superAdminService.getRecentLogs();
  }

  @Get('commissions')
  async getCommissions(
    @Query('month') month?: string,
    @Query('year') year?: string,
    @Query('businessId') businessId?: string,
  ) {
    return this.commissionsService.getAllCommissions(
      month ? parseInt(month) : undefined,
      year ? parseInt(year) : undefined,
      businessId,
    );
  }

  @Post('statements/generate')
  async generateStatements(
    @Body() dto: { month: number; year: number },
  ) {
    return this.commissionsService.generateMonthlyStatements(dto.month, dto.year);
  }

  @Patch('statements/:id/pay')
  async payStatement(
    @Param('id') id: string,
    @Body() dto: { paidAmount?: number; notes?: string },
  ) {
    return this.commissionsService.payStatement(id, dto);
  }

  @Get('debtors')
  async getDebtors() {
    return this.commissionsService.getDebtors();
  }

  @Get('businesses/:id/user-quota')
  async getUserQuota(@Param('id') id: string) {
    return this.superAdminService.getBusinessById(id).then(b => b.userUsage);
  }

  @Patch('businesses/:id/user-quota')
  async updateUserQuota(@Param('id') id: string, @Body() dto: { extraUserSlots: number }) {
    return this.superAdminService.updateUserQuota(id, dto.extraUserSlots);
  }

  @Get('client-version')
  async getClientVersion(@Query() query: GetClientVersionQueryDto) {
    const platform = query?.platform || DEFAULT_PLATFORM;
    return this.clientVersionService.getSettingDetails(platform);
  }

  @Patch('client-version')
  async updateClientVersion(
    @Body() dto: UpdateClientVersionDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: any,
  ) {
    const platform = dto.platform || DEFAULT_PLATFORM;
    const ipAddress = req?.ip || req?.connection?.remoteAddress;

    if (dto.twoStepMinVersion !== undefined) {
      await this.clientVersionService.setMinVersion({
        platform: 'two-step',
        minVersion: dto.twoStepMinVersion,
        userId: user.sub,
        userRole: user.role,
        businessId: user.businessId,
        reason: dto.reason || 'Actualización de versión mínima para venta en dos pasos',
        ipAddress,
      });
    }

    if (dto.minVersion !== undefined) {
      await this.clientVersionService.setMinVersion({
        platform,
        minVersion: dto.minVersion,
        userId: user.sub,
        userRole: user.role,
        businessId: user.businessId,
        reason: dto.reason,
        ipAddress,
      });
    }

    return this.clientVersionService.getSettingDetails(platform);
  }

  @Put('client-version')
  async updateClientVersionPut(
    @Body() dto: UpdateClientVersionDto,
    @CurrentUser() user: JwtPayload,
    @Req() req: any,
  ) {
    return this.updateClientVersion(dto, user, req);
  }

  @Get('businesses/:id/devices')
  async getBusinessDevices(
    @Param('id') id: string,
    @Query('includeArchived') includeArchived?: string,
  ) {
    return this.superAdminService.getBusinessDevices(id, includeArchived === 'true');
  }

  @Get('businesses/:id/devices/summary')
  async getBusinessDevicesSummary(@Param('id') id: string) {
    return this.superAdminService.getBusinessDevicesSummary(id);
  }

  @Post('businesses/:id/devices/archive-revoked')
  async archiveRevokedDevices(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.superAdminService.archiveRevokedDevices(id, user);
  }

  @Post('push/broadcast')
  async broadcastPush(
    @Body() dto: BroadcastPushDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.superAdminService.broadcastPush(dto, user);
  }

  @Patch('businesses/:id/devices/:deviceId')
  async updateBusinessDevice(
    @Param('id') id: string,
    @Param('deviceId') deviceId: string,
    @Body() dto: UpdateDeviceDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.superAdminService.updateBusinessDevice(id, deviceId, dto, user);
  }

  @Get('businesses/:id/web-devices')
  async getBusinessWebDevices(@Param('id') id: string) {
    return this.superAdminService.getBusinessWebDevices(id);
  }

  @Patch('businesses/:id/web-devices/:deviceId')
  async updateBusinessWebDevice(
    @Param('id') id: string,
    @Param('deviceId') deviceId: string,
    @Body() dto: UpdateDeviceDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.superAdminService.updateBusinessWebDevice(id, deviceId, dto, user);
  }

  @Patch('businesses/:id/pos-subscription')
  async updatePosSubscription(
    @Param('id') id: string,
    @Body() dto: UpdatePosSubscriptionDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.superAdminService.updatePosSubscription(id, dto, user);
  }

  @Post('businesses/:id/pos-subscription/extend-trial')
  async extendTrial(
    @Param('id') id: string,
    @Body() body: { hours?: number },
    @CurrentUser() user: JwtPayload,
  ) {
    return this.superAdminService.updatePosSubscription(
      id,
      { trialAction: 'extend', extendHours: body?.hours },
      user,
    );
  }

  @Post('businesses/:id/pos-subscription/reset-trial')
  async resetTrial(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.superAdminService.updatePosSubscription(
      id,
      { trialAction: 'reset' },
      user,
    );
  }

  @Post('businesses/:id/pos-subscription/terminate-trial')
  async terminateTrial(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.superAdminService.updatePosSubscription(
      id,
      { trialAction: 'terminate' },
      user,
    );
  }

  // 240a — Gestión de Empresas y Sucursales
  @Get('organizations')
  async listOrganizations() {
    return this.superAdminService.listOrganizations();
  }

  @Post('organizations')
  async createOrganization(
    @Body() dto: CreateOrganizationDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.superAdminService.createOrganization(dto, user);
  }

  @Get('organizations/:id')
  async getOrganization(@Param('id') id: string) {
    return this.superAdminService.getOrganization(id);
  }

  @Delete('organizations/:id')
  async deleteOrganization(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.superAdminService.deleteOrganization(id, user);
  }

  @Patch('businesses/:id/organization')
  async updateBusinessOrganization(
    @Param('id') id: string,
    @Body() dto: UpdateBusinessOrganizationDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.superAdminService.updateBusinessOrganization(id, dto, user);
  }

  @Post('organizations/:id/access')
  async grantBranchAccess(
    @Param('id') id: string,
    @Body() dto: GrantBranchAccessDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.superAdminService.grantBranchAccess(id, dto, user);
  }

  @Delete('organizations/:id/access/:accessId')
  async revokeBranchAccess(
    @Param('id') id: string,
    @Param('accessId') accessId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.superAdminService.revokeBranchAccess(id, accessId, user);
  }

  // 341a — Dueños del grupo
  @Post('organizations/:id/owners')
  async addOrganizationOwner(
    @Param('id') id: string,
    @Body() dto: AddOrganizationOwnerDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.superAdminService.addOrganizationOwner(id, dto, user);
  }

  @Delete('organizations/:id/owners/:userId')
  async removeOrganizationOwner(
    @Param('id') id: string,
    @Param('userId') userId: string,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.superAdminService.removeOrganizationOwner(id, userId, user);
  }

  // 342a — Activar o previsualizar catálogo compartido del grupo
  @Post('organizations/:id/shared-catalog')
  async activateSharedCatalog(
    @Param('id') id: string,
    @Query('dryRun') dryRunQuery?: string,
    @Body() body?: { dryRun?: boolean },
    @CurrentUser() user?: JwtPayload,
  ) {
    const isDryRun =
      dryRunQuery === 'true' ||
      dryRunQuery === '1' ||
      body?.dryRun === true;
    return this.superAdminService.activateOrganizationSharedCatalog(id, isDryRun, user);
  }

  // 382a / 382i — Resumen mensual de uso, costo estimado y alertas de lecturas de facturas con IA
  @Get('ai-invoice-scans/usage')
  async getAiInvoiceScansUsage(
    @Query('month') month?: string,
    @Query('businessId') businessId?: string,
  ) {
    return this.superAdminService.getAiInvoiceScansUsage({ month, businessId });
  }

  // 382i / 382k — Últimos eventos de lectura de facturas con IA (sin contenido ni datos personales)
  @Get('ai-invoice-scans/recent')
  async getAiInvoiceScansRecent(
    @Query('businessId') businessId?: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('id') id?: string,
  ) {
    return this.superAdminService.getAiInvoiceScansRecent({
      businessId,
      status,
      limit,
      id,
    });
  }
}

