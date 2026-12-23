import {
  Body,
  Controller,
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
import { ProductVariantsService } from './product-variants.service';
import { GenerateVariantsDto } from './dto/generate-variants.dto';
import { UpdateVariantDto } from './dto/update-variant.dto';

@SkipMembershipCheck()
@UseGuards(JwtAuthGuard, PosGuard)
@RequirePermission('catalog', 'EDIT')
@Controller('pos/products/:id/variants')
export class ProductVariantsController {
  constructor(private readonly service: ProductVariantsService) {}

  @Post('generate')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  generate(
    @Param('id') productId: string,
    @Body() dto: GenerateVariantsDto,
    @CurrentUser() user: JwtPayload,
    @Req() req?: any,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.generate(
      resolveBusinessId(user, qBid),
      productId,
      dto,
      user.role,
      req?.userPermissions,
    );
  }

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
  listByParent(
    @Param('id') productId: string,
    @CurrentUser() user: JwtPayload,
    @Req() req?: any,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.listByParent(
      resolveBusinessId(user, qBid),
      productId,
      user.role,
      req?.userPermissions,
    );
  }

  @Patch(':variantId')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  updateVariant(
    @Param('id') productId: string,
    @Param('variantId') variantId: string,
    @Body() dto: UpdateVariantDto,
    @CurrentUser() user: JwtPayload,
    @Req() req?: any,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.updateVariant(
      resolveBusinessId(user, qBid),
      productId,
      variantId,
      dto,
      user.role,
      req?.userPermissions,
    );
  }
}
