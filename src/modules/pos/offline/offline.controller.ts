import {
  Controller,
  Get,
  Post,
  Patch,
  Param,
  Body,
  Query,
  Req,
  Headers,
  UseGuards,
} from "@nestjs/common";
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard";
import { PosGuard } from "../../../common/guards/pos.guard";
import { NoWebPlatformGuard } from "../../../common/guards/no-web-platform.guard";
import { SkipMembershipCheck } from "../../../common/decorators/skip-membership.decorator";
import { CurrentUser } from "../../../common/decorators/current-user.decorator";
import { JwtPayload } from "../../../common/types/jwt-payload.interface";
import { Roles } from "../../../common/decorators/roles.decorator";
import { RequirePermission } from "../../../common/decorators/require-permission.decorator";
import { UserRole } from "@prisma/client";
import { resolveBusinessId } from "../pos.utils";
import { OfflineService } from "./offline.service";
import { OfflineBatchService } from "./offline-batch.service";
import {
  RegisterTerminalDto,
  UpdateTerminalStatusDto,
  SyncOfflineBatchDto,
  ResolveDiscrepancyDto,
} from "./dto/offline.dto";
import {
  ResolveOfflineReviewDto,
  SyncOfflineQueueBatchDto,
} from "./dto/offline-batch.dto";

@SkipMembershipCheck()
@UseGuards(JwtAuthGuard, PosGuard)
@Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
@Controller("pos")
export class OfflineController {
  constructor(
    private readonly service: OfflineService,
    private readonly batchService: OfflineBatchService,
  ) {}

  @Get("offline-eligibility")
  @RequirePermission({ bypass: 'OFFLINE_SYNC' })
  checkEligibility(
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
    @Query("deviceIdentifier") deviceIdentifier?: string,
    @Query("pendingCount") pendingCount?: string,
    @Headers("x-device-identifier") hDeviceIdentifier?: string,
  ) {
    const finalDevice = deviceIdentifier || hDeviceIdentifier;
    const count = pendingCount !== undefined ? parseInt(pendingCount, 10) : undefined;
    return this.service.checkEligibility(resolveBusinessId(user, qBid), finalDevice, count);
  }

  @Post("sync-offline-sales")
  @RequirePermission({ bypass: 'OFFLINE_SYNC' })
  @UseGuards(NoWebPlatformGuard)
  syncOfflineSales(
    @Body() dto: SyncOfflineBatchDto,
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
    @Headers("x-device-id") hDeviceId?: string,
  ) {
    return this.service.syncOfflineSales(resolveBusinessId(user, qBid), user.sub, dto, hDeviceId);
  }

  @Post("sync-offline-batch")
  @RequirePermission({ bypass: 'OFFLINE_SYNC' })
  @UseGuards(NoWebPlatformGuard)
  syncOfflineBatch(
    @Body() dto: SyncOfflineQueueBatchDto,
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
    @Headers("x-device-id") hDeviceId?: string,
    @Headers("x-device-secret") hDeviceSecret?: string,
  ) {
    return this.batchService.syncBatch(
      resolveBusinessId(user, qBid),
      user,
      dto,
      hDeviceId,
      hDeviceSecret,
    );
  }

  @Get("offline-review")
  @RequirePermission('pos', 'VIEW')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  getOfflineReview(
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
    @Query("status") status?: string,
    @Query("entityType") entityType?: string,
    @Query("deviceId") deviceId?: string,
  ) {
    return this.batchService.getOfflineReview(resolveBusinessId(user, qBid), {
      status,
      entityType,
      deviceId,
    });
  }

  @Post("offline-review/:id/resolve")
  @RequirePermission('pos', 'EDIT')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  resolveOfflineReview(
    @Param("id") id: string,
    @Body() dto: ResolveOfflineReviewDto,
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
  ) {
    return this.batchService.resolveOfflineReview(
      resolveBusinessId(user, qBid),
      id,
      user,
      dto,
    );
  }

  @Get("catalog-snapshot")
  @RequirePermission({ bypass: 'OFFLINE_SYNC' })
  getCatalogSnapshot(
    @CurrentUser() user: JwtPayload,
    @Req() req?: any,
    @Query("businessId") qBid?: string,
    @Query("since") since?: string,
  ) {
    return this.service.getCatalogSnapshot(resolveBusinessId(user, qBid), since, user.role, req?.userPermissions);
  }

  @Post("terminals")
  @RequirePermission({ bypass: 'BOOTSTRAP' })
  registerTerminal(
    @Body() dto: RegisterTerminalDto,
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.registerTerminal(resolveBusinessId(user, qBid), dto, user.role);
  }

  @Get("terminals")
  @RequirePermission('settings', 'VIEW')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  getTerminals(
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.getTerminals(resolveBusinessId(user, qBid));
  }

  @Patch("terminals/:id")
  @RequirePermission('settings', 'EDIT', { noRoleBypass: true })
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  updateTerminal(
    @Param("id") id: string,
    @Body() dto: UpdateTerminalStatusDto,
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.updateTerminal(id, resolveBusinessId(user, qBid), dto);
  }

  @Get("inventory-discrepancies")
  @RequirePermission('inventory', 'VIEW')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  getDiscrepancies(
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
    @Query("resolved") resolved?: string,
  ) {
    const isResolved = resolved !== undefined ? resolved === "true" : undefined;
    return this.service.getDiscrepancies(resolveBusinessId(user, qBid), isResolved);
  }

  @Patch("inventory-discrepancies/:id/resolve")
  @RequirePermission('inventory', 'EDIT')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  resolveDiscrepancy(
    @Param("id") id: string,
    @Body() dto: ResolveDiscrepancyDto,
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.resolveDiscrepancy(id, resolveBusinessId(user, qBid), user.sub, dto);
  }
}

