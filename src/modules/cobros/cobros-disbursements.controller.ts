import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Put,
  Query,
  Res,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { Response } from 'express';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { CobrosGuard } from '../../common/guards/cobros.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { SkipMembershipCheck } from '../../common/decorators/skip-membership.decorator';
import { Roles } from '../../common/decorators/roles.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import { resolveBusinessId } from '../pos/pos.utils';
import { CobrosExcelFileInterceptor } from './cobros-excel-file.interceptor';
import { CobrosDisbursementCatalogsService } from './cobros-disbursement-catalogs.service';
import { CobrosDisbursementsService } from './cobros-disbursements.service';
import { CobrosDisbursementRecurringService } from './cobros-disbursement-recurring.service';
import { CobrosDisbursementReportsService } from './cobros-disbursement-reports.service';
import { CobrosDisbursementImportService } from './cobros-disbursement-import.service';
import {
  CobrosDisbursementsReportQueryDto,
  CreateCobrosBeneficiaryDto,
  CreateCobrosDisbursementDto,
  CreateCobrosRecurringDisbursementDto,
  CreateCobrosWithholdingRemittanceDto,
  CreateCobrosWithholdingTypeDto,
  GenerateRecurringDisbursementsDto,
  ListCobrosBeneficiariesQueryDto,
  ListCobrosDisbursementsQueryDto,
  ListCobrosWithholdingRemittancesQueryDto,
  ListCobrosWithholdingTypesQueryDto,
  ListPendingWithholdingsQueryDto,
  PayCobrosDisbursementDto,
  ReceiveFundsCobrosDisbursementDto,
  UpdateCobrosBeneficiaryDto,
  UpdateCobrosDisbursementConfigDto,
  UpdateCobrosDisbursementDto,
  UpdateCobrosRecurringDisbursementDto,
  UpdateCobrosWithholdingTypeDto,
  UpsertCobrosDisbursementSequenceDto,
  VoidCobrosDisbursementDto,
} from './dto/cobros-disbursements.dto';

@SkipMembershipCheck()
@UseGuards(JwtAuthGuard, CobrosGuard, RolesGuard)
@Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
@Controller('cobros/disbursements')
export class CobrosDisbursementsController {
  constructor(
    private readonly catalogsService: CobrosDisbursementCatalogsService,
    private readonly disbursementsService: CobrosDisbursementsService,
    private readonly recurringService: CobrosDisbursementRecurringService,
    private readonly reportsService: CobrosDisbursementReportsService,
    private readonly importService: CobrosDisbursementImportService,
  ) {}

  // ─── Configuración ───

  @Get('config')
  getConfig(@CurrentUser() user: JwtPayload, @Query('businessId') qBid?: string) {
    return this.catalogsService.getConfig(resolveBusinessId(user, qBid));
  }

  @Patch('config')
  @HttpCode(HttpStatus.OK)
  updateConfig(
    @Body() dto: UpdateCobrosDisbursementConfigDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.catalogsService.updateConfig(resolveBusinessId(user, qBid), dto, user);
  }

  // ─── Numeración por unidad y por documento ───

  @Get('sequences')
  listSequences(@CurrentUser() user: JwtPayload, @Query('businessId') qBid?: string) {
    return this.catalogsService.listSequences(resolveBusinessId(user, qBid));
  }

  @Put('sequences')
  @HttpCode(HttpStatus.OK)
  upsertSequence(
    @Body() dto: UpsertCobrosDisbursementSequenceDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.catalogsService.upsertSequence(resolveBusinessId(user, qBid), dto, user);
  }

  // ─── Tipos de retención ───

  @Get('withholding-types')
  listWithholdingTypes(
    @Query() query: ListCobrosWithholdingTypesQueryDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.catalogsService.listWithholdingTypes(resolveBusinessId(user, qBid), query);
  }

  @Post('withholding-types')
  createWithholdingType(
    @Body() dto: CreateCobrosWithholdingTypeDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.catalogsService.createWithholdingType(resolveBusinessId(user, qBid), dto, user);
  }

  @Patch('withholding-types/:id')
  @HttpCode(HttpStatus.OK)
  updateWithholdingType(
    @Param('id') id: string,
    @Body() dto: UpdateCobrosWithholdingTypeDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.catalogsService.updateWithholdingType(resolveBusinessId(user, qBid), id, dto, user);
  }

  @Delete('withholding-types/:id')
  @HttpCode(HttpStatus.OK)
  deleteWithholdingType(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.catalogsService.deleteWithholdingType(resolveBusinessId(user, qBid), id, user);
  }

  // ─── Beneficiarios ───

  @Get('beneficiaries')
  listBeneficiaries(
    @Query() query: ListCobrosBeneficiariesQueryDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.catalogsService.listBeneficiaries(resolveBusinessId(user, qBid), query);
  }

  @Get('beneficiaries/:id')
  getBeneficiary(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.catalogsService.getBeneficiary(resolveBusinessId(user, qBid), id);
  }

  @Post('beneficiaries')
  createBeneficiary(
    @Body() dto: CreateCobrosBeneficiaryDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.catalogsService.createBeneficiary(resolveBusinessId(user, qBid), dto, user);
  }

  @Patch('beneficiaries/:id')
  @HttpCode(HttpStatus.OK)
  updateBeneficiary(
    @Param('id') id: string,
    @Body() dto: UpdateCobrosBeneficiaryDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.catalogsService.updateBeneficiary(resolveBusinessId(user, qBid), id, dto, user);
  }

  // ─── Retenciones pendientes y entregas ───

  @Get('withholdings')
  listWithholdings(
    @Query() query: ListPendingWithholdingsQueryDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.disbursementsService.listWithholdings(resolveBusinessId(user, qBid), query);
  }

  @Get('remittances')
  listRemittances(
    @Query() query: ListCobrosWithholdingRemittancesQueryDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.disbursementsService.listRemittances(resolveBusinessId(user, qBid), query);
  }

  @Post('remittances')
  createRemittance(
    @Body() dto: CreateCobrosWithholdingRemittanceDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.disbursementsService.createRemittance(resolveBusinessId(user, qBid), dto, user);
  }

  @Post('remittances/:id/void')
  @HttpCode(HttpStatus.OK)
  voidRemittance(
    @Param('id') id: string,
    @Body() dto: VoidCobrosDisbursementDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.disbursementsService.voidRemittance(resolveBusinessId(user, qBid), id, dto, user);
  }

  // ─── Pagos recurrentes (Etapa 3) ───

  @Get('recurring')
  listRecurring(@CurrentUser() user: JwtPayload, @Query('businessId') qBid?: string) {
    return this.recurringService.listRecurring(resolveBusinessId(user, qBid));
  }

  @Post('recurring')
  createRecurring(
    @Body() dto: CreateCobrosRecurringDisbursementDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.recurringService.createRecurring(resolveBusinessId(user, qBid), dto, user);
  }

  @Patch('recurring/:id')
  @HttpCode(HttpStatus.OK)
  updateRecurring(
    @Param('id') id: string,
    @Body() dto: UpdateCobrosRecurringDisbursementDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.recurringService.updateRecurring(resolveBusinessId(user, qBid), id, dto, user);
  }

  @Post('recurring/generate')
  @HttpCode(HttpStatus.OK)
  generateRecurring(
    @Body() dto: GenerateRecurringDisbursementsDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.recurringService.generateDueDraftsForBusiness(
      resolveBusinessId(user, qBid),
      dto?.date,
      user,
    );
  }

  // ─── Reportes (Etapa 3) ───

  @Get('reports/summary')
  async getSummaryReport(
    @Query() query: CobrosDisbursementsReportQueryDto,
    @CurrentUser() user: JwtPayload,
    @Res({ passthrough: true }) res: Response,
    @Query('businessId') qBid?: string,
  ) {
    const result = await this.reportsService.getSummaryReport(
      resolveBusinessId(user, qBid),
      query,
    );
    if ((result as any)?.isCsv) {
      const csv = result as { isCsv: true; filename: string; csvData: string };
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${csv.filename}"`);
      res.send(csv.csvData);
      return;
    }
    return result;
  }

  // ─── Importación histórica desde Excel (Etapa 3) ───

  @Get('import-template')
  async downloadImportTemplate(
    @CurrentUser() user: JwtPayload,
    @Res() res: Response,
    @Query('businessId') qBid?: string,
  ) {
    const { filename, buffer } = await this.importService.generateTemplate(
      resolveBusinessId(user, qBid),
    );
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  }

  @Post('import/preview')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(CobrosExcelFileInterceptor)
  previewImport(
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.importService.previewImport(resolveBusinessId(user, qBid), file);
  }

  @Post('import/apply')
  @HttpCode(HttpStatus.OK)
  @UseInterceptors(CobrosExcelFileInterceptor)
  applyImport(
    @UploadedFile() file: Express.Multer.File,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.importService.applyImport(resolveBusinessId(user, qBid), file, user);
  }

  // ─── Egresos (flujo completo) ───

  @Get()
  listDisbursements(
    @Query() query: ListCobrosDisbursementsQueryDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.disbursementsService.listDisbursements(resolveBusinessId(user, qBid), query);
  }

  @Post()
  createDraft(
    @Body() dto: CreateCobrosDisbursementDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.disbursementsService.createDraft(resolveBusinessId(user, qBid), dto, user);
  }

  @Get(':id')
  getDisbursement(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.disbursementsService.getDisbursementById(resolveBusinessId(user, qBid), id);
  }

  @Patch(':id')
  @HttpCode(HttpStatus.OK)
  updateDraft(
    @Param('id') id: string,
    @Body() dto: UpdateCobrosDisbursementDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.disbursementsService.updateDraft(resolveBusinessId(user, qBid), id, dto, user);
  }

  @Post(':id/authorize')
  @HttpCode(HttpStatus.OK)
  authorize(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.disbursementsService.authorize(resolveBusinessId(user, qBid), id, user);
  }

  @Post(':id/receive-funds')
  @HttpCode(HttpStatus.OK)
  markFundsReceived(
    @Param('id') id: string,
    @Body() dto: ReceiveFundsCobrosDisbursementDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.disbursementsService.markFundsReceived(resolveBusinessId(user, qBid), id, dto, user);
  }

  @Post(':id/pay')
  @HttpCode(HttpStatus.OK)
  pay(
    @Param('id') id: string,
    @Body() dto: PayCobrosDisbursementDto,
    @CurrentUser() user: JwtPayload,
    @Headers('idempotency-key') idempotencyKey?: string,
    @Query('businessId') qBid?: string,
  ) {
    return this.disbursementsService.pay(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user,
      idempotencyKey,
    );
  }

  @Post(':id/void')
  @HttpCode(HttpStatus.OK)
  voidDisbursement(
    @Param('id') id: string,
    @Body() dto: VoidCobrosDisbursementDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.disbursementsService.voidDisbursement(resolveBusinessId(user, qBid), id, dto, user);
  }

  @Get(':id/documents/:docType')
  getPrintableDocument(
    @Param('id') id: string,
    @Param('docType') docType: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.disbursementsService.getPrintableDocument(
      resolveBusinessId(user, qBid),
      id,
      docType,
    );
  }
}
