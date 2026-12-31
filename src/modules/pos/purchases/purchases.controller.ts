import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
  Req,
  UploadedFiles,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { JwtAuthGuard } from '../../../common/guards/jwt-auth.guard';
import { PosGuard } from '../../../common/guards/pos.guard';
import { SkipMembershipCheck } from '../../../common/decorators/skip-membership.decorator';
import { Roles } from '../../../common/decorators/roles.decorator';
import { RequirePermission } from '../../../common/decorators/require-permission.decorator';
import { UserRole } from '@prisma/client';
import { CurrentUser } from '../../../common/decorators/current-user.decorator';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { resolveBusinessId } from '../pos.utils';
import { IdempotencyInterceptor } from '../idempotency/idempotency.interceptor';
import { PurchasesService } from './purchases.service';
import { SupplierReturnsService } from './supplier-returns.service';
import { CreatePurchaseDto } from './dto/create-purchase.dto';
import { VoidPurchaseDto } from './dto/void-purchase.dto';
import { ApplyPurchasePriceUpdatesDto } from './dto/apply-price-updates.dto';
import { CorrectPurchaseDto } from './dto/correct-purchase.dto';
import { PreviewPriceSuggestionsDto } from './dto/preview-price-suggestions.dto';
import { PackagingSuggestionDto } from './dto/packaging-suggestion.dto';
import { RematchInvoiceDto } from './dto/rematch-invoice.dto';
import { InvoiceScanService } from './ai/invoice-scan.service';
import { InvoiceScanFileInterceptor } from './ai/invoice-scan-file.interceptor';
import { UploadedInvoiceFilesMap } from './ai/invoice-file.util';

@SkipMembershipCheck()
@UseGuards(JwtAuthGuard, PosGuard)
@Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
@RequirePermission('purchases', 'EDIT')
@Controller('pos/purchases')
export class PurchasesController {
  constructor(
    private readonly service: PurchasesService,
    private readonly invoiceScanService: InvoiceScanService,
    private readonly supplierReturnsService: SupplierReturnsService,
  ) {}

  @Get()
  @RequirePermission('purchases', 'VIEW')
  findAll(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('supplierId') supplierId?: string,
    @Query('status') status?: string,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
  ) {
    return this.service.findAll(resolveBusinessId(user, qBid), {
      from,
      to,
      supplierId,
      status,
      page,
      limit,
    });
  }

  @Get('check-invoice')
  @RequirePermission('purchases', 'VIEW')
  checkInvoice(
    @CurrentUser() user: JwtPayload,
    @Query('supplierId') supplierId?: string,
    @Query('invoiceNumber') invoiceNumber?: string,
    @Query('excludeId') excludeId?: string,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.checkDuplicateInvoice(resolveBusinessId(user, qBid), {
      supplierId,
      invoiceNumber,
      excludeId,
    });
  }

  @Post('scan-invoice')
  @UseInterceptors(InvoiceScanFileInterceptor)
  scanInvoice(
    @UploadedFiles() files: UploadedInvoiceFilesMap | undefined,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
    @Query('supplierId') qSupplierId?: string,
    @Body('supplierId') bodySupplierId?: string,
    @Query('supplierScoped') qSupplierScoped?: string,
    @Body('supplierScoped') bodySupplierScoped?: string | boolean,
  ) {
    const rawScoped = qSupplierScoped ?? bodySupplierScoped;
    const supplierScoped =
      rawScoped === true ||
      rawScoped === 'true' ||
      rawScoped === '1';
    return this.invoiceScanService.scanInvoice(
      files,
      resolveBusinessId(user, qBid),
      user.sub,
      qSupplierId || bodySupplierId,
      { supplierScoped },
    );
  }

  @Post('rematch-invoice')
  @HttpCode(HttpStatus.OK)
  rematchInvoice(
    @Body() dto: RematchInvoiceDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.invoiceScanService.rematchInvoice(dto, resolveBusinessId(user, qBid));
  }

  @Post('price-suggestions')
  @HttpCode(HttpStatus.OK)
  previewPriceSuggestions(
    @Body() dto: PreviewPriceSuggestionsDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.previewPriceSuggestions(dto, resolveBusinessId(user, qBid));
  }

  @Post('packaging-suggestion')
  @HttpCode(HttpStatus.OK)
  suggestPackaging(
    @Body() dto: PackagingSuggestionDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.suggestPackaging(dto, resolveBusinessId(user, qBid));
  }

  @Post()
  @UseInterceptors(IdempotencyInterceptor)
  create(
    @Body() dto: CreatePurchaseDto,
    @CurrentUser() user: JwtPayload,
    @Req() req?: any,
    @Query('businessId') qBid?: string,
    @Headers('x-device-id') deviceId?: string,
    @Headers('x-client-platform') clientPlatform?: string,
  ) {
    return this.service.create(dto, resolveBusinessId(user, qBid), user.sub, {
      deviceId,
      clientPlatform,
      userRole: user?.role,
      userPermissions: req?.userPermissions,
    });
  }

  @Get(':id/revisions')
  @RequirePermission('purchases', 'VIEW')
  getRevisions(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.getRevisions(id, resolveBusinessId(user, qBid));
  }

  @Get(':id/returnable-items')
  @RequirePermission('purchases', 'VIEW')
  getReturnableItems(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.supplierReturnsService.getReturnableItemsForPurchase(
      id,
      resolveBusinessId(user, qBid),
    );
  }

  @Put(':id')
  @UseInterceptors(IdempotencyInterceptor)
  correct(
    @Param('id') id: string,
    @Body() dto: CorrectPurchaseDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.correctPurchase(
      id,
      dto,
      resolveBusinessId(user, qBid),
      user.sub,
      user.role,
    );
  }

  @Get(':id')
  @RequirePermission('purchases', 'VIEW')
  findOne(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.findOne(id, resolveBusinessId(user, qBid));
  }

  @Post(':id/void')
  @UseInterceptors(IdempotencyInterceptor)
  void(
    @Param('id') id: string,
    @Body() dto: VoidPurchaseDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.voidPurchase(id, resolveBusinessId(user, qBid), user.sub, dto);
  }

  @Post(':id/apply-price-updates')
  applyPriceUpdates(
    @Param('id') id: string,
    @Body() dto: ApplyPurchasePriceUpdatesDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.service.applyPriceUpdates(id, resolveBusinessId(user, qBid), user.sub, user.role, dto);
  }
}
