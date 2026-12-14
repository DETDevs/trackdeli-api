import { Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { BusinessProductsModule } from '../business-products/business-products.module';
import { PosDevicesModule } from '../pos/devices/pos-devices.module';
import { AuditModule } from '../pos/audit/audit.module';
import { CobrosGuard } from '../../common/guards/cobros.guard';
import { CobrosController } from './cobros.controller';
import { CobrosSettingsService } from './cobros-settings.service';

@Module({
  imports: [PrismaModule, BusinessProductsModule, PosDevicesModule, AuditModule],
  controllers: [CobrosController],
  providers: [CobrosGuard, CobrosSettingsService],
  exports: [CobrosGuard, CobrosSettingsService],
})
export class CobrosModule {}
