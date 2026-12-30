import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { BusinessProductsModule } from '../../business-products/business-products.module';
import { AuditModule } from '../audit/audit.module';
import { PushModule } from '../push/push.module';
import { ReceiptLinksModule } from '../receipt-links/receipt-links.module';
import { SalesModule } from '../sales/sales.module';
import { PosDevicesModule } from '../devices/pos-devices.module';
import { PreventaController } from './preventa.controller';
import { PreventaService } from './preventa.service';
import { PreventaCustomersService } from './preventa-customers.service';
import { PreventaRoutesService } from './preventa-routes.service';
import { PreventaCatalogService } from './preventa-catalog.service';
import { PreventaOrdersService } from './preventa-orders.service';
import { PreventaReportsService } from './preventa-reports.service';
import { PreventaGuard } from './preventa.guard';

@Module({
  imports: [
    PrismaModule,
    BusinessProductsModule,
    AuditModule,
    PushModule,
    ReceiptLinksModule,
    SalesModule,
    PosDevicesModule,
  ],
  controllers: [PreventaController],
  providers: [
    PreventaService,
    PreventaCustomersService,
    PreventaRoutesService,
    PreventaCatalogService,
    PreventaOrdersService,
    PreventaReportsService,
    PreventaGuard,
  ],
  exports: [
    PreventaService,
    PreventaCustomersService,
    PreventaRoutesService,
    PreventaCatalogService,
    PreventaOrdersService,
    PreventaReportsService,
    PreventaGuard,
  ],
})
export class PreventaModule {}
