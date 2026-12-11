import { Module } from "@nestjs/common";
import { PrismaModule } from "../../../prisma/prisma.module";
import { TrackingModule } from "../../tracking/tracking.module";
import { BatchesModule } from "../batches/batches.module";
import { BusinessProductsModule } from "../../business-products/business-products.module";
import { PoliciesModule } from "../policies/policies.module";
import { AuditModule } from "../audit/audit.module";
import { ExchangeRateModule } from "../exchange-rate/exchange-rate.module";
import { PosDevicesModule } from "../devices/pos-devices.module";
import { SharedCatalogModule } from "../shared-catalog/shared-catalog.module";
import { WarrantiesModule } from "../warranties/warranties.module";
import { OfflineController } from "./offline.controller";
import { OfflineService } from "./offline.service";
import { OfflineBatchService } from "./offline-batch.service";

@Module({
  imports: [
    PrismaModule,
    TrackingModule,
    BatchesModule,
    BusinessProductsModule,
    PoliciesModule,
    AuditModule,
    ExchangeRateModule,
    PosDevicesModule,
    SharedCatalogModule,
    WarrantiesModule,
  ],
  controllers: [OfflineController],
  providers: [OfflineService, OfflineBatchService],
  exports: [OfflineService, OfflineBatchService],
})
export class OfflineModule {}

