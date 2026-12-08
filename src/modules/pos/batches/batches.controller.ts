import {
  BadRequestException,
  Body,
  Controller,
  Get,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { PosGuard } from '../../../common/guards/pos.guard';
import { RolesGuard } from '../../../common/guards/roles.guard';
import { PosPermissionsGuard } from '../permissions/permissions.guard';
import { SkipMembershipCheck } from '../../../common/decorators/skip-membership.decorator';
import { Roles } from '../../../common/decorators/roles.decorator';
import { UserRole } from '@prisma/client';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { resolveBusinessId } from '../pos.utils';
import { BatchesService } from './batches.service';
import { GetExpiringBatchesDto } from './dto/get-expiring-batches.dto';
import { UpdateBatchDto } from './dto/update-batch.dto';
import { RegularizeBatchDto } from './dto/regularize-batch.dto';

@SkipMembershipCheck()
@UseGuards(JwtAuthGuard, PosGuard, RolesGuard, PosPermissionsGuard)
@Controller(['pos/inventory/batches', 'pos/batches'])
export class BatchesController {
  constructor(private readonly batchesService: BatchesService) {}

  /**
   * GET /pos/batches/mismatches (y alias /pos/inventory/batches/mismatches)
   * Lista productos con control de lotes donde Product.stock != SUM(ProductBatch.quantity).
   */
  @Get('mismatches')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  async getMismatches(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    const businessId = resolveBusinessId(user, qBid);
    return this.batchesService.getMismatches(businessId);
  }

  /**
   * GET /pos/inventory/batches/expiring?days=30|60|90
   * Reporte y alertas de lotes por vencer / vencidos.
   */
  @Get('expiring')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  async getExpiring(
    @CurrentUser() user: JwtPayload,
    @Query() query: GetExpiringBatchesDto,
    @Query('businessId') qBid?: string,
  ) {
    const businessId = resolveBusinessId(user, qBid);
    const days = query.days ? Number(query.days) : 30;
    return this.batchesService.getExpiringBatches(businessId, days);
  }

  /**
   * PATCH /pos/inventory/batches/:id
   * Modifica batchNumber y/o expiryDate de un lote existente.
   */
  @Patch(':id')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  async updateBatch(
    @Param('id') id: string,
    @Body() dto: UpdateBatchDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    const businessId = resolveBusinessId(user, qBid);
    return this.batchesService.updateBatch(businessId, id, dto, user.sub, user.role);
  }

  /**
   * GET /pos/inventory/batches?productId=...
   * Lista los lotes de un producto dado.
   */
  @Get()
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  async getByProduct(
    @Query('productId') productId: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    if (!productId) {
      throw new BadRequestException('El parámetro productId es obligatorio');
    }
    const businessId = resolveBusinessId(user, qBid);
    return this.batchesService.getBatchesByProduct(businessId, productId, user.role);
  }
}

@SkipMembershipCheck()
@UseGuards(JwtAuthGuard, PosGuard, RolesGuard, PosPermissionsGuard)
@Controller('pos/products/:id/batches')
export class ProductBatchesController {
  constructor(private readonly batchesService: BatchesService) {}

  /**
   * POST /pos/products/:id/batches/regularize
   * Regulariza el desfase entre Product.stock y la suma de lotes del producto.
   */
  @Post('regularize')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  async regularize(
    @Param('id') productId: string,
    @Body() dto: RegularizeBatchDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    const businessId = resolveBusinessId(user, qBid);
    return this.batchesService.regularizeProductBatches(
      businessId,
      productId,
      dto,
      user.sub,
      user.role,
    );
  }
}
