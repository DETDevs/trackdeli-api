import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { BusinessProductsModule } from '../business-products/business-products.module';
import { PosDevicesModule } from '../pos/devices/pos-devices.module';
import { AuditModule } from '../pos/audit/audit.module';
import { CobrosGuard } from '../../common/guards/cobros.guard';
import { CobrosController } from './cobros.controller';
import { CobrosSettingsService } from './cobros-settings.service';
import { CobrosGroupsService } from './cobros-groups.service';
import { CobrosPlansService } from './cobros-plans.service';
import { CobrosFamiliesService } from './cobros-families.service';
import { CobrosStudentsService } from './cobros-students.service';

@Module({
  imports: [PrismaModule, BusinessProductsModule, PosDevicesModule, AuditModule],
  controllers: [CobrosController],
  providers: [
    CobrosGuard,
    CobrosSettingsService,
    CobrosGroupsService,
    CobrosPlansService,
    CobrosFamiliesService,
    CobrosStudentsService,
  ],
  exports: [
    CobrosGuard,
    CobrosSettingsService,
    CobrosGroupsService,
    CobrosPlansService,
    CobrosFamiliesService,
    CobrosStudentsService,
  ],
})
export class CobrosModule {}
