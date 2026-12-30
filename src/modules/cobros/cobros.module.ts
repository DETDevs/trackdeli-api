import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { BusinessProductsModule } from '../business-products/business-products.module';
import { PosDevicesModule } from '../pos/devices/pos-devices.module';
import { AuditModule } from '../pos/audit/audit.module';
import { ExchangeRateModule } from '../pos/exchange-rate/exchange-rate.module';
import { CobrosGuard } from '../../common/guards/cobros.guard';
import { CobrosController } from './cobros.controller';
import { CobrosSettingsService } from './cobros-settings.service';
import { CobrosUnitsService } from './cobros-units.service';
import { CobrosGroupsService } from './cobros-groups.service';
import { CobrosPlansService } from './cobros-plans.service';
import { CobrosFamiliesService } from './cobros-families.service';
import { CobrosStudentsService } from './cobros-students.service';
import { CobrosChargesService } from './cobros-charges.service';
import { CobrosChargesSchedulerService } from './cobros-charges-scheduler.service';
import { CobrosCashService } from './cobros-cash.service';
import { CobrosPaymentsService } from './cobros-payments.service';
import { CobrosSolvencyService } from './cobros-solvency.service';
import { CobrosExpensesService } from './cobros-expenses.service';
import { CobrosNoticesService } from './cobros-notices.service';
import { CobrosReportsService } from './cobros-reports.service';
import { CobrosRolloverService } from './cobros-rollover.service';
import { CobrosStudentsImportService } from './cobros-students-import.service';
import { CobrosDisbursementCatalogsService } from './cobros-disbursement-catalogs.service';
import { CobrosDisbursementsService } from './cobros-disbursements.service';
import { CobrosDisbursementRecurringService } from './cobros-disbursement-recurring.service';
import { CobrosDisbursementReportsService } from './cobros-disbursement-reports.service';
import { CobrosDisbursementImportService } from './cobros-disbursement-import.service';
import { CobrosDisbursementsController } from './cobros-disbursements.controller';

@Module({
  imports: [
    PrismaModule,
    BusinessProductsModule,
    PosDevicesModule,
    AuditModule,
    ExchangeRateModule,
  ],
  controllers: [CobrosController, CobrosDisbursementsController],
  providers: [
    CobrosGuard,
    CobrosSettingsService,
    CobrosUnitsService,
    CobrosGroupsService,
    CobrosPlansService,
    CobrosFamiliesService,
    CobrosStudentsService,
    CobrosChargesService,
    CobrosChargesSchedulerService,
    CobrosCashService,
    CobrosPaymentsService,
    CobrosSolvencyService,
    CobrosExpensesService,
    CobrosNoticesService,
    CobrosReportsService,
    CobrosRolloverService,
    CobrosStudentsImportService,
    CobrosDisbursementCatalogsService,
    CobrosDisbursementsService,
    CobrosDisbursementRecurringService,
    CobrosDisbursementReportsService,
    CobrosDisbursementImportService,
  ],
  exports: [
    CobrosGuard,
    CobrosSettingsService,
    CobrosUnitsService,
    CobrosGroupsService,
    CobrosPlansService,
    CobrosFamiliesService,
    CobrosStudentsService,
    CobrosChargesService,
    CobrosChargesSchedulerService,
    CobrosCashService,
    CobrosPaymentsService,
    CobrosSolvencyService,
    CobrosExpensesService,
    CobrosNoticesService,
    CobrosReportsService,
    CobrosRolloverService,
    CobrosStudentsImportService,
    CobrosDisbursementCatalogsService,
    CobrosDisbursementsService,
    CobrosDisbursementRecurringService,
    CobrosDisbursementReportsService,
    CobrosDisbursementImportService,
  ],
})
export class CobrosModule {}
