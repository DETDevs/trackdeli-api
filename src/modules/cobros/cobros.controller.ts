import {
  Body,
  Controller,
  Get,
  Headers,
  HttpCode,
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
import { PosDevicesService } from '../pos/devices/pos-devices.service';
import { ExchangeRateService } from '../pos/exchange-rate/exchange-rate.service';
import { UpdateExchangeRateDto } from '../pos/exchange-rate/dto/update-exchange-rate.dto';
import { CobrosSettingsService } from './cobros-settings.service';
import { UpdateCobrosSettingsDto } from './dto/update-cobros-settings.dto';
import { CobrosUnitsService } from './cobros-units.service';
import {
  CreateCobrosUnitDto,
  ListCobrosUnitsQueryDto,
  UpdateCobrosUnitDto,
} from './dto/cobros-units.dto';
import { CobrosGroupsService } from './cobros-groups.service';
import {
  CreateCobrosGroupDto,
  ListCobrosGroupsQueryDto,
  UpdateCobrosGroupDto,
} from './dto/cobros-groups.dto';
import { CobrosPlansService } from './cobros-plans.service';
import {
  CopyCobrosPlansYearDto,
  CreateCobrosPlanDto,
  ListCobrosPlansQueryDto,
  UpdateCobrosPlanDto,
} from './dto/cobros-plans.dto';
import { CobrosFamiliesService } from './cobros-families.service';
import {
  CreateCobrosFamilyDto,
  ListCobrosFamiliesQueryDto,
  UpdateCobrosFamilyDto,
} from './dto/cobros-families.dto';
import { CobrosStudentsService } from './cobros-students.service';
import {
  CreateCobrosStudentDto,
  ListCobrosStudentsQueryDto,
  UpdateCobrosStudentDto,
} from './dto/cobros-students.dto';
import { CobrosChargesService } from './cobros-charges.service';
import { CobrosChargesSchedulerService } from './cobros-charges-scheduler.service';
import {
  CreateExtraChargeDto,
  GenerateEnrollmentChargesDto,
  GenerateMonthlyChargesDto,
  ListCobrosChargesQueryDto,
  RunDailyCobrosCronDto,
  StudentStatementQueryDto,
  VoidChargeDto,
  WaiveLateFeeDto,
} from './dto/cobros-charges.dto';
import { CobrosCashService } from './cobros-cash.service';
import {
  CloseCobrosCashRegisterDto,
  CreateCobrosCashMovementDto,
  ListCobrosCashRegistersQueryDto,
  OpenCobrosCashRegisterDto,
} from './dto/cobros-cash.dto';
import { CobrosPaymentsService } from './cobros-payments.service';
import {
  CreateCobrosPaymentDto,
  ListCobrosPaymentsQueryDto,
  VoidCobrosPaymentDto,
} from './dto/cobros-payments.dto';
import { CobrosSolvencyService } from './cobros-solvency.service';
import {
  CreateSolvencyCertificateDto,
  ListSolvencyCertificatesQueryDto,
  StudentSolvencyQueryDto,
} from './dto/cobros-solvency.dto';
import { CobrosExpensesService } from './cobros-expenses.service';
import {
  CreateCobrosExpenseCategoryDto,
  CreateCobrosExpenseDto,
  ListCobrosExpenseCategoriesQueryDto,
  ListCobrosExpensesQueryDto,
  UpdateCobrosExpenseCategoryDto,
  VoidCobrosExpenseDto,
} from './dto/cobros-expenses.dto';
import { CobrosNoticesService } from './cobros-notices.service';
import { CobrosReportsService } from './cobros-reports.service';
import {
  CobrosArrearsReportQueryDto,
  CobrosDateRangeReportQueryDto,
} from './dto/cobros-reports.dto';
import { CobrosRolloverService } from './cobros-rollover.service';
import {
  ApplySchoolYearRolloverDto,
  PreviewSchoolYearRolloverDto,
} from './dto/cobros-rollover.dto';
import { CobrosStudentsImportService } from './cobros-students-import.service';
import { CobrosExcelFileInterceptor } from './cobros-excel-file.interceptor';
import {
  ExportCobrosStudentsQueryDto,
  ImportCobrosFileQueryDto,
  ImportCobrosStudentsDto,
} from './dto/cobros-students-import.dto';

@SkipMembershipCheck()
@UseGuards(JwtAuthGuard, CobrosGuard, RolesGuard)
@Controller('cobros')
export class CobrosController {
  constructor(
    private readonly settingsService: CobrosSettingsService,
    private readonly unitsService: CobrosUnitsService,
    private readonly posDevicesService: PosDevicesService,
    private readonly exchangeRateService: ExchangeRateService,
    private readonly groupsService: CobrosGroupsService,
    private readonly plansService: CobrosPlansService,
    private readonly familiesService: CobrosFamiliesService,
    private readonly studentsService: CobrosStudentsService,
    private readonly chargesService: CobrosChargesService,
    private readonly chargesSchedulerService: CobrosChargesSchedulerService,
    private readonly cashService: CobrosCashService,
    private readonly paymentsService: CobrosPaymentsService,
    private readonly solvencyService: CobrosSolvencyService,
    private readonly expensesService: CobrosExpensesService,
    private readonly noticesService: CobrosNoticesService,
    private readonly reportsService: CobrosReportsService,
    private readonly rolloverService: CobrosRolloverService,
    private readonly studentsImportService: CobrosStudentsImportService,
  ) {}

  private buildContentDisposition(filenameUtf8: string): string {
    const asciiFallback = filenameUtf8
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^\x20-\x7E]/g, '')
      .replace(/["\\]/g, '_');
    const encoded = encodeURIComponent(filenameUtf8);
    return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
  }

  private sendXlsx(buffer: Buffer, filename: string, res: Response) {
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader('Content-Disposition', this.buildContentDisposition(filename));
    res.send(buffer);
  }

  private sendJsonOrCsv(result: any, res: Response) {
    if (result && result.isCsv) {
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader(
        'Content-Disposition',
        this.buildContentDisposition(result.filename),
      );
      return result.csvData;
    }
    return result;
  }

  // ── Políticas de NEXOL Cobros ───────────────────────────────────────────

  @Get('settings')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  getSettings(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.settingsService.getSettings(resolveBusinessId(user, qBid));
  }

  @Patch('settings')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  updateSettings(
    @CurrentUser() user: JwtPayload,
    @Body() dto: UpdateCobrosSettingsDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.settingsService.updateSettings(resolveBusinessId(user, qBid), dto, user);
  }

  // ── Unidades de cobro (388d, opt-in por negocio) ────────────────────────

  @Get('units')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  listUnits(
    @CurrentUser() user: JwtPayload,
    @Query() query: ListCobrosUnitsQueryDto,
  ) {
    return this.unitsService.findAll(resolveBusinessId(user, query.businessId), query);
  }

  @Post('units')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  createUnit(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateCobrosUnitDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.unitsService.create(resolveBusinessId(user, qBid), dto, user);
  }

  @Patch('units/:id')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  updateUnit(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: UpdateCobrosUnitDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.unitsService.update(resolveBusinessId(user, qBid), id, dto, user);
  }

  /**
   * Credenciales offline por PIN para el desktop en negocios con NEXOL Cobros
   * (sin abrir PosGuard ni las rutas /pos/*).
   */
  @Get('devices/offline-credentials')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  getOfflineCredentials(
    @CurrentUser() user: JwtPayload,
    @Headers('x-device-id') deviceId?: string,
    @Headers('x-device-secret') deviceSecret?: string,
    @Query('businessId') qBid?: string,
  ) {
    return this.posDevicesService.getOfflineCredentials(
      resolveBusinessId(user, qBid),
      user,
      deviceId,
      deviceSecret,
    );
  }

  // ── Tasa de cambio (reutiliza ExchangeRateService sin PosGuard) ─────────

  @Get('exchange-rate')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  async getExchangeRate(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    const rate = await this.exchangeRateService.getCurrentRate(
      resolveBusinessId(user, qBid),
    );
    return {
      ...rate,
      isDefault: rate.source === 'OFICIAL' && !rate.setById,
    };
  }

  @Put('exchange-rate')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  async updateExchangeRate(
    @CurrentUser() user: JwtPayload,
    @Body() dto: UpdateExchangeRateDto,
    @Query('businessId') qBid?: string,
  ) {
    const updated = await this.exchangeRateService.updateRate(
      resolveBusinessId(user, qBid),
      dto,
      user.sub,
      user.role,
    );
    return {
      ...updated,
      isDefault: false,
    };
  }

  // ── Grados (cobros_groups) ──────────────────────────────────────────────

  @Get('groups')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  listGroups(
    @CurrentUser() user: JwtPayload,
    @Query() query: ListCobrosGroupsQueryDto,
  ) {
    return this.groupsService.findAll(
      resolveBusinessId(user, query.businessId),
      query,
    );
  }

  @Post('groups')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  createGroup(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateCobrosGroupDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.groupsService.create(resolveBusinessId(user, qBid), dto);
  }

  @Patch('groups/:id')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  updateGroup(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: UpdateCobrosGroupDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.groupsService.update(resolveBusinessId(user, qBid), id, dto);
  }

  // ── Planes de cobro (cobros_plans) ──────────────────────────────────────

  @Get('plans')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  listPlans(
    @CurrentUser() user: JwtPayload,
    @Query() query: ListCobrosPlansQueryDto,
  ) {
    return this.plansService.findAll(
      resolveBusinessId(user, query.businessId),
      query,
    );
  }

  @Post('plans/copy-year')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  copyPlansYear(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CopyCobrosPlansYearDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.plansService.copyYear(resolveBusinessId(user, qBid), dto);
  }

  @Post('plans')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  createPlan(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateCobrosPlanDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.plansService.create(resolveBusinessId(user, qBid), dto);
  }

  @Patch('plans/:id')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  updatePlan(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: UpdateCobrosPlanDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.plansService.update(resolveBusinessId(user, qBid), id, dto);
  }

  // ── Familias (cobros_families) ──────────────────────────────────────────

  @Get('families')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  listFamilies(
    @CurrentUser() user: JwtPayload,
    @Query() query: ListCobrosFamiliesQueryDto,
  ) {
    return this.familiesService.findAll(
      resolveBusinessId(user, query.businessId),
      query,
    );
  }

  @Post('families')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  createFamily(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateCobrosFamilyDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.familiesService.create(resolveBusinessId(user, qBid), dto);
  }

  @Patch('families/:id')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  updateFamily(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: UpdateCobrosFamilyDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.familiesService.update(resolveBusinessId(user, qBid), id, dto);
  }

  // ── Alumnos (cobros_students) + estado de cuenta + solvencia ────────────

  @Get('students')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  listStudents(
    @CurrentUser() user: JwtPayload,
    @Query() query: ListCobrosStudentsQueryDto,
  ) {
    return this.studentsService.findAll(
      resolveBusinessId(user, query.businessId),
      query,
    );
  }

  @Get('students/import-template')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  async getStudentsImportTemplate(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid: string | undefined,
    @Query('unitId') unitId: string | undefined,
    @Res() res: Response,
  ) {
    const { buffer, filename } =
      await this.studentsImportService.generateImportTemplate(
        resolveBusinessId(user, qBid),
        unitId,
      );
    this.sendXlsx(buffer, filename, res);
  }

  @Get('students/export')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  async exportStudents(
    @CurrentUser() user: JwtPayload,
    @Query() query: ExportCobrosStudentsQueryDto,
    @Res() res: Response,
  ) {
    const result = await this.studentsImportService.exportStudents(
      resolveBusinessId(user, query.businessId),
      query,
    );
    if ('buffer' in result) {
      this.sendXlsx(result.buffer, result.filename, res);
      return;
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      this.buildContentDisposition(result.filename),
    );
    res.send(result.csvData);
  }

  @Post('students/import/file')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @UseInterceptors(CobrosExcelFileInterceptor)
  importStudentsFromFile(
    @UploadedFile() file: Express.Multer.File,
    @Query() query: ImportCobrosFileQueryDto,
    @CurrentUser() user: JwtPayload,
  ) {
    return this.studentsImportService.importStudentsFromFile(
      resolveBusinessId(user, query.businessId),
      file,
      query,
      user,
    );
  }

  @Post('students/import/errors-file')
  @HttpCode(200)
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @UseInterceptors(CobrosExcelFileInterceptor)
  async downloadStudentsImportErrorsFile(
    @UploadedFile() file: Express.Multer.File,
    @Query('businessId') qBid: string | undefined,
    @Query('unitId') unitId: string | undefined,
    @CurrentUser() user: JwtPayload,
    @Res() res: Response,
  ) {
    const { buffer, filename } =
      await this.studentsImportService.buildImportErrorsWorkbook(
        resolveBusinessId(user, qBid),
        file,
        user,
        unitId,
      );
    this.sendXlsx(buffer, filename, res);
  }

  @Post('students/import')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  importStudents(
    @CurrentUser() user: JwtPayload,
    @Body() dto: ImportCobrosStudentsDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.studentsImportService.importStudents(
      resolveBusinessId(user, qBid),
      dto,
      user,
    );
  }

  @Get('students/:id/statement')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  getStudentStatement(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Query() query: StudentStatementQueryDto,
  ) {
    return this.chargesService.getStudentStatement(
      resolveBusinessId(user, query.businessId),
      id,
      query.asOf,
    );
  }

  @Get('students/:id/solvency')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  getStudentSolvency(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Query() query: StudentSolvencyQueryDto,
  ) {
    return this.solvencyService.getStudentSolvency(
      resolveBusinessId(user, query.businessId),
      id,
      query.asOf,
    );
  }

  @Post('students/:id/solvency-certificates')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  issueSolvencyCertificate(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: CreateSolvencyCertificateDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.solvencyService.issueCertificate(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user,
    );
  }

  @Get('students/:id')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  getStudent(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Query('businessId') qBid?: string,
  ) {
    return this.studentsService.findOne(resolveBusinessId(user, qBid), id);
  }

  @Post('students')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  createStudent(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateCobrosStudentDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.studentsService.create(resolveBusinessId(user, qBid), dto, user);
  }

  @Patch('students/:id')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  updateStudent(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: UpdateCobrosStudentDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.studentsService.update(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user,
    );
  }

  // ── Cargos y mora (cobros_charges) ──────────────────────────────────────

  @Get('charges')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  listCharges(
    @CurrentUser() user: JwtPayload,
    @Query() query: ListCobrosChargesQueryDto,
  ) {
    return this.chargesService.findAll(
      resolveBusinessId(user, query.businessId),
      query,
    );
  }

  @Post('charges/generate')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  generateMonthlyCharges(
    @CurrentUser() user: JwtPayload,
    @Body() dto: GenerateMonthlyChargesDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.chargesService.generateMonthlyCharges(
      resolveBusinessId(user, qBid),
      dto.period,
      user.sub ?? null,
      dto.unitId,
    );
  }

  @Post('charges/generate-enrollment')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  generateEnrollmentCharges(
    @CurrentUser() user: JwtPayload,
    @Body() dto: GenerateEnrollmentChargesDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.chargesService.generateEnrollmentCharges(
      resolveBusinessId(user, qBid),
      dto.academicYear,
      user.sub ?? null,
      dto.unitId,
    );
  }

  @Post('charges/extra')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  createExtraCharges(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateExtraChargeDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.chargesService.createExtraCharges(
      resolveBusinessId(user, qBid),
      dto,
      user,
    );
  }

  @Post('charges/run-daily-cron')
  @Roles(UserRole.SUPERADMIN)
  runDailyCronForBusiness(
    @CurrentUser() user: JwtPayload,
    @Body() dto: RunDailyCobrosCronDto,
    @Query('businessId') qBid?: string,
  ) {
    const targetBusinessId = (dto.businessId || qBid || '').trim();
    return this.chargesSchedulerService.runDailyGenerationForSingleBusiness(
      targetBusinessId,
      dto.date,
      user,
    );
  }

  @Post('charges/:id/waive-late-fee')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  waiveLateFee(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: WaiveLateFeeDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.chargesService.waiveLateFee(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user,
    );
  }

  @Post('charges/:id/void')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  voidCharge(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: VoidChargeDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.chargesService.voidCharge(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user,
    );
  }

  // ── Caja propia de NEXOL Cobros (/cobros/cash) ──────────────────────────

  @Get('cash/current')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  getCurrentCash(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
  ) {
    return this.cashService.getCurrent(resolveBusinessId(user, qBid));
  }

  @Post('cash/open')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  openCash(
    @CurrentUser() user: JwtPayload,
    @Body() dto: OpenCobrosCashRegisterDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.cashService.open(resolveBusinessId(user, qBid), dto, user);
  }

  @Post('cash/movements')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  addCashMovement(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateCobrosCashMovementDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.cashService.addMovement(resolveBusinessId(user, qBid), dto, user);
  }

  @Post('cash/close')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  closeCash(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CloseCobrosCashRegisterDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.cashService.close(resolveBusinessId(user, qBid), dto, user);
  }

  @Get('cash/registers')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  listCashRegisters(
    @CurrentUser() user: JwtPayload,
    @Query() query: ListCobrosCashRegistersQueryDto,
  ) {
    return this.cashService.listRegisters(
      resolveBusinessId(user, query.businessId),
      query,
    );
  }

  @Get('cash/registers/:id')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  getCashRegisterDetail(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Query('businessId') qBid?: string,
  ) {
    return this.cashService.getRegisterDetail(resolveBusinessId(user, qBid), id);
  }

  // ── Pagos y recibos (/cobros/payments) ──────────────────────────────────

  @Post('payments')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  createPayment(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateCobrosPaymentDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.paymentsService.create(resolveBusinessId(user, qBid), dto, user);
  }

  @Get('payments')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  listPayments(
    @CurrentUser() user: JwtPayload,
    @Query() query: ListCobrosPaymentsQueryDto,
  ) {
    return this.paymentsService.findAll(
      resolveBusinessId(user, query.businessId),
      query,
    );
  }

  @Post('payments/:id/void')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  voidPayment(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: VoidCobrosPaymentDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.paymentsService.voidPayment(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user,
    );
  }

  @Get('payments/:id')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  getPayment(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Query('businessId') qBid?: string,
  ) {
    return this.paymentsService.findOne(resolveBusinessId(user, qBid), id);
  }

  // ── Historial de constancias de solvencia ───────────────────────────────

  @Get('solvency-certificates')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  listSolvencyCertificates(
    @CurrentUser() user: JwtPayload,
    @Query() query: ListSolvencyCertificatesQueryDto,
  ) {
    return this.solvencyService.listCertificates(
      resolveBusinessId(user, query.businessId),
      query,
    );
  }

  @Get('solvency-certificates/:id')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  getSolvencyCertificate(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Query('businessId') qBid?: string,
  ) {
    return this.solvencyService.getCertificateById(
      resolveBusinessId(user, qBid),
      id,
    );
  }

  // ── Inicio / Dashboard (/cobros/dashboard) ──────────────────────────────

  @Get('dashboard')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  getDashboard(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
    @Query('unitId') unitId?: string,
  ) {
    return this.reportsService.getDashboard(resolveBusinessId(user, qBid), user, unitId);
  }

  // ── Reportes (/cobros/reports/*) ────────────────────────────────────────

  @Get('reports/collections')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  async reportCollections(
    @CurrentUser() user: JwtPayload,
    @Query() query: CobrosDateRangeReportQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.reportsService.getCollectionsReport(
      resolveBusinessId(user, query.businessId),
      query,
    );
    return this.sendJsonOrCsv(result, res);
  }

  @Get('reports/arrears')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  async reportArrears(
    @CurrentUser() user: JwtPayload,
    @Query() query: CobrosArrearsReportQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.reportsService.getArrearsReport(
      resolveBusinessId(user, query.businessId),
      query,
    );
    return this.sendJsonOrCsv(result, res);
  }

  @Get('reports/voids')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  async reportVoids(
    @CurrentUser() user: JwtPayload,
    @Query() query: CobrosDateRangeReportQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.reportsService.getVoidsReport(
      resolveBusinessId(user, query.businessId),
      query,
    );
    return this.sendJsonOrCsv(result, res);
  }

  @Get('reports/income-expenses')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  async reportIncomeExpenses(
    @CurrentUser() user: JwtPayload,
    @Query() query: CobrosDateRangeReportQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.reportsService.getIncomeExpensesReport(
      resolveBusinessId(user, query.businessId),
      query,
    );
    return this.sendJsonOrCsv(result, res);
  }

  @Get('reports/cash-closings')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  async reportCashClosings(
    @CurrentUser() user: JwtPayload,
    @Query() query: CobrosDateRangeReportQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.reportsService.getCashClosingsReport(
      resolveBusinessId(user, query.businessId),
      query,
    );
    return this.sendJsonOrCsv(result, res);
  }

  // ── Avisos dentro del sistema (/cobros/notices) ─────────────────────────

  @Get('notices')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  getNotices(
    @CurrentUser() user: JwtPayload,
    @Query('businessId') qBid?: string,
    @Query('unitId') unitId?: string,
  ) {
    return this.noticesService.getNotices(resolveBusinessId(user, qBid), user, unitId);
  }

  @Post('notices/:type/dismiss')
  @Roles(UserRole.ENCARGADO, UserRole.CAJERO, UserRole.SUPERADMIN)
  dismissNotice(
    @CurrentUser() user: JwtPayload,
    @Param('type') type: string,
    @Query('businessId') qBid?: string,
  ) {
    return this.noticesService.dismissNotice(
      resolveBusinessId(user, qBid),
      type,
      user,
    );
  }

  // ── Gastos (/cobros/expense-categories y /cobros/expenses) ──────────────

  @Get('expense-categories')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  listExpenseCategories(
    @CurrentUser() user: JwtPayload,
    @Query() query: ListCobrosExpenseCategoriesQueryDto,
  ) {
    return this.expensesService.listCategories(
      resolveBusinessId(user, query.businessId),
      query,
    );
  }

  @Post('expense-categories')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  createExpenseCategory(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateCobrosExpenseCategoryDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.expensesService.createCategory(
      resolveBusinessId(user, qBid),
      dto,
    );
  }

  @Patch('expense-categories/:id')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  updateExpenseCategory(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: UpdateCobrosExpenseCategoryDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.expensesService.updateCategory(
      resolveBusinessId(user, qBid),
      id,
      dto,
    );
  }

  @Get('expenses')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  listExpenses(
    @CurrentUser() user: JwtPayload,
    @Query() query: ListCobrosExpensesQueryDto,
  ) {
    return this.expensesService.listExpenses(
      resolveBusinessId(user, query.businessId),
      query,
    );
  }

  @Post('expenses')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  createExpense(
    @CurrentUser() user: JwtPayload,
    @Body() dto: CreateCobrosExpenseDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.expensesService.createExpense(
      resolveBusinessId(user, qBid),
      dto,
      user,
    );
  }

  @Post('expenses/:id/void')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  voidExpense(
    @CurrentUser() user: JwtPayload,
    @Param('id') id: string,
    @Body() dto: VoidCobrosExpenseDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.expensesService.voidExpense(
      resolveBusinessId(user, qBid),
      id,
      dto,
      user,
    );
  }

  // ── Reinscripción anual (/cobros/school-year/rollover) ──────────────────

  @Post('school-year/rollover/preview')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  previewRollover(
    @CurrentUser() user: JwtPayload,
    @Body() dto: PreviewSchoolYearRolloverDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.rolloverService.preview(resolveBusinessId(user, qBid), dto);
  }

  @Post('school-year/rollover/apply')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  applyRollover(
    @CurrentUser() user: JwtPayload,
    @Body() dto: ApplySchoolYearRolloverDto,
    @Query('businessId') qBid?: string,
  ) {
    return this.rolloverService.apply(resolveBusinessId(user, qBid), dto, user);
  }
}
