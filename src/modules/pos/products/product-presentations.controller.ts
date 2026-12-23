import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Query,
  Req,
  UseGuards,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { PosGuard } from '../../../common/guards/pos.guard';
import { SkipMembershipCheck } from '../../../common/decorators/skip-membership.decorator';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { resolveBusinessId } from '../pos.utils';
import { ProductPresentationsService } from './product-presentations.service';
import { CreatePresentationDto } from './dto/create-presentation.dto';
import { UpdatePresentationDto } from './dto/update-presentation.dto';

@SkipMembershipCheck()
@UseGuards(JwtAuthGuard, PosGuard)
@RequirePermission('catalog', 'EDIT')
@Controller('pos/products/:id/presentations')
export class ProductPresentationsController {
  constructor(private readonly service: ProductPresentationsService) {}

  @Get()
  @RequirePermission({
    anyOf: [
      { module: 'catalog', level: 'VIEW' },
      { module: 'pos', level: 'VIEW' },
      { module: 'purchases', level: 'VIEW' },
    ],
  })
  @Roles(
    UserRole.ENCARGADO,
    UserRole.CAJERO,
    UserRole.SUPERADMIN,
    UserRole.WAITER,
    UserRole.VENDEDOR,
  )
  findByProduct(
    @Param('id') productId: string,
    @CurrentUser() user: JwtPayload,
    @Req() req?: any,
    @Query('includeInactive') includeInactive?: string,
    @Query('includePurchaseOnly') includePurchaseOnly?: string,
    @Query('businessId') qBid?: string,
  ) {
    const wantInactive = includeInactive === 'true' || includeInactive === '1';
    const wantPurchaseOnly =
      includePurchaseOnly === 'true' || includePurchaseOnly === '1';
    return this.service.findByProduct(
      resolveBusinessId(user, qBid),
      productId,
      wantInactive,
      user.role,
      wantPurchaseOnly,
      req?.userPermissions,
    );
  }

  @Post()
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  create(
    @Param('id') productId: string,
    @Body() dto: CreatePresentationDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.create(resolveBusinessId(user, qBid), productId, dto);
  }

  @Patch(':presentationId/price-override')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  setPriceOverride(
    @Param('id') productId: string,
    @Param('presentationId') presentationId: string,
    @Body()
    body: {
      priceOverridden: boolean;
      price?: number;
      wholesalePrice?: number | null;
      wholesaleMinQty?: number | null;
    },
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.setPriceOverride(
      resolveBusinessId(user, qBid),
      productId,
      presentationId,
      body,
    );
  }

  @Patch(':presentationId')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  update(
    @Param('id') productId: string,
    @Param('presentationId') presentationId: string,
    @Body() dto: UpdatePresentationDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.update(
      resolveBusinessId(user, qBid),
      productId,
      presentationId,
      dto,
    );
  }

  @Delete(':presentationId')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  remove(
    @Param('id') productId: string,
    @Param('presentationId') presentationId: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.remove(
      resolveBusinessId(user, qBid),
      productId,
      presentationId,
    );
  }
}
