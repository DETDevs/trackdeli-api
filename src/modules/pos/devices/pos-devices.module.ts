import { Module } from '@nestjs/common';
import { PosDevicesController } from './pos-devices.controller';
import { WebDevicesController } from './web-devices.controller';
import { MobileDevicesController } from './mobile-devices.controller';
import { PosDevicesService } from './pos-devices.service';
import { PrismaModule } from '../../../prisma/prisma.module';
import { AuditModule } from '../audit/audit.module';
import { BusinessProductsModule } from '../../business-products/business-products.module';
import { PosPermissionsModule } from '../permissions/permissions.module';

@Module({
  imports: [PrismaModule, AuditModule, BusinessProductsModule, PosPermissionsModule],
  controllers: [PosDevicesController, WebDevicesController, MobileDevicesController],
  providers: [PosDevicesService],
  exports: [PosDevicesService],
})
export class PosDevicesModule {}
