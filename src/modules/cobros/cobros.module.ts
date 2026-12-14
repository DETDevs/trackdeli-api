import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { BusinessProductsModule } from '../business-products/business-products.module';
import { PosDevicesModule } from '../pos/devices/pos-devices.module';
import { AuditModule } from '../pos/audit/audit.module';
import { ExchangeRateModule } from '../pos/exchange-rate/exchange-rate.module';
import { CobrosGuard } from '../../common/guards/cobros.guard';
import { CobrosController } from './cobros.controller';
import { CobrosSettingsService } from './cobros-settings.service';
import { CobrosGroupsService } from './cobros-groups.service';
import { CobrosPlansService } from './cobros-plans.service';
import { CobrosFamiliesService } from './cobros-families.service';
import { CobrosStudentsService } from './cobros-students.service';
import { CobrosChargesService } from './cobros-charges.service';
import { CobrosChargesSchedulerService } from './cobros-charges-scheduler.service';
import { CobrosCashService } from './cobros-cash.service';
import { CobrosPaymentsService } from './cobros-payments.service';
import { CobrosSolvencyService } from './cobros-solvency.service';

@Module({
  imports: [
    PrismaModule,
    BusinessProductsModule,
    PosDevicesModule,
    AuditModule,
    ExchangeRateModule,
  ],
  controllers: [CobrosController],
  providers: [
    CobrosGuard,
    CobrosSettingsService,
    CobrosGroupsService,
    CobrosPlansService,
    CobrosFamiliesService,
    CobrosStudentsService,
    CobrosChargesService,
    CobrosChargesSchedulerService,
    CobrosCashService,
    CobrosPaymentsService,
    CobrosSolvencyService,
  ],
  exports: [
    CobrosGuard,
    CobrosSettingsService,
    CobrosGroupsService,
    CobrosPlansService,
    CobrosFamiliesService,
    CobrosStudentsService,
    CobrosChargesService,
    CobrosChargesSchedulerService,
    CobrosCashService,
    CobrosPaymentsService,
    CobrosSolvencyService,
  ],
})
export class CobrosModule {}
