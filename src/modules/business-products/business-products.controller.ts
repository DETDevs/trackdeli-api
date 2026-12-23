import {
  Body,
  Controller,
  ForbiddenException,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { BusinessProductType, UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { SkipMembershipCheck } from '../../common/decorators/skip-membership.decorator';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import { BusinessProductsService } from './business-products.service';
import { ActivateProductDto } from './dto/activate-product.dto';
import { AddProductDto } from './dto/add-product.dto';
import { UpdateProductConfigDto } from './dto/update-product-config.dto';
import { DeactivateProductDto } from './dto/deactivate-product.dto';
import { CancelRenewalDto } from './dto/cancel-renewal.dto';
import { DeactivateNowProductDto } from './dto/deactivate-now-product.dto';

@Controller(['businesses/:id/products', 'businesses/me/products'])
@UseGuards(JwtAuthGuard, RolesGuard)
export class BusinessProductsController {
  constructor(private readonly service: BusinessProductsService) {}

  @Get()
  @SkipMembershipCheck()
  @RequirePermission({ bypass: 'BOOTSTRAP' })
  @Roles(UserRole.SUPERADMIN, UserRole.ENCARGADO, UserRole.CAJERO, UserRole.VENDEDOR)
  async getProducts(
    @Param('id') businessId: string | undefined,
    @CurrentUser() user: JwtPayload,
  ) {
    const targetBusinessId =
      !businessId || businessId === 'me' ? user.businessId : businessId;

    if (!targetBusinessId) {
      throw new ForbiddenException('Sin negocio asociado');
    }

    if (
      user.role !== UserRole.SUPERADMIN &&
      user.businessId !== targetBusinessId
    ) {
      throw new ForbiddenException(
        'No tienes permiso para ver los productos de este negocio',
      );
    }

    const result = await this.service.getProducts(targetBusinessId);
    if (user.role === UserRole.VENDEDOR) {
      return {
        businessId: result.businessId,
        businessName: result.businessName,
        products: {
          DELIVERY: { status: result.products?.DELIVERY?.status || 'INACTIVE' },
          POS: { status: result.products?.POS?.status || 'INACTIVE' },
          CARTERA_COBRO: { status: result.products?.CARTERA_COBRO?.status || 'INACTIVE' },
          CITAS: { status: result.products?.CITAS?.status || 'INACTIVE' },
        },
      };
    }

    return result;
  }

  @Post()
  @Roles(UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.CREATED)
  addProduct(
    @Param('id') businessId: string,
    @Body() dto: AddProductDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.service.addProduct(businessId, dto, user.sub);
  }

  @Patch(':productType')
  @Roles(UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  updateProductConfig(
    @Param('id') businessId: string,
    @Param('productType') productTypeStr: string,
    @Body() dto: UpdateProductConfigDto,
    @CurrentUser() user: JwtPayload,
  ) {
    const productType = productTypeStr.toUpperCase() as BusinessProductType;
    return this.service.updateProductConfig(businessId, productType, dto, user.sub);
  }

  @Post(':productType/activate')
  @Roles(UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  activateProduct(
    @Param('id') businessId: string,
    @Param('productType') productTypeStr: string,
    @Body() dto: ActivateProductDto,
    @CurrentUser() user: JwtPayload,
  ) {
    const productType = productTypeStr.toUpperCase() as BusinessProductType;
    return this.service.activateProduct(businessId, productType, dto, user.sub);
  }

  @Post(':productType/deactivate')
  @Roles(UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  deactivateProduct(
    @Param('id') businessId: string,
    @Param('productType') productTypeStr: string,
    @Query('force') forceQuery: string,
    @Body() dto: DeactivateProductDto,
    @CurrentUser() user: JwtPayload,
  ) {
    const productType = productTypeStr.toUpperCase() as BusinessProductType;
    const force = forceQuery === 'true';
    return this.service.deactivateProduct(businessId, productType, dto, force, user.sub);
  }

  @Post(':productType/cancel-renewal')
  @Roles(UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  cancelRenewal(
    @Param('id') businessId: string,
    @Param('productType') productTypeStr: string,
    @Body() dto: CancelRenewalDto,
    @CurrentUser() user: JwtPayload,
  ) {
    const productType = productTypeStr.toUpperCase() as BusinessProductType;
    return this.service.cancelRenewal(businessId, productType, dto, user.sub);
  }

  @Post(':productType/deactivate-now')
  @Roles(UserRole.SUPERADMIN)
  @HttpCode(HttpStatus.OK)
  deactivateNow(
    @Param('id') businessId: string,
    @Param('productType') productTypeStr: string,
    @Body() dto: DeactivateNowProductDto,
    @CurrentUser() user: JwtPayload,
  ) {
    const productType = productTypeStr.toUpperCase() as BusinessProductType;
    return this.service.deactivateNow(businessId, productType, dto, user.sub);
  }

  @Get(':productType/audit-log')
  @Roles(UserRole.SUPERADMIN)
  getAuditLog(
    @Param('id') businessId: string,
    @Param('productType') productTypeStr: string,
  ) {
    const productType = productTypeStr.toUpperCase() as BusinessProductType;
    return this.service.getAuditLog(businessId, productType);
  }
}

