import { Module } from '@nestjs/common';
import { PurchasesController } from './purchases.controller';
import { PurchasesService } from './purchases.service';
import { SupplierReturnsController } from './supplier-returns.controller';
import { SupplierReturnsService } from './supplier-returns.service';
import { PrismaModule } from '../../../prisma/prisma.module';
import { PoliciesModule } from '../policies/policies.module';
import { AuditModule } from '../audit/audit.module';
import { IdempotencyModule } from '../idempotency/idempotency.module';
import { BusinessProductsModule } from '../../business-products/business-products.module';
import { BatchesModule } from '../batches/batches.module';
import { SharedCatalogModule } from '../shared-catalog/shared-catalog.module';
import { WarehousesModule } from '../warehouses/warehouses.module';
import { ProductsModule } from '../products/products.module';
import { InvoiceScanService } from './ai/invoice-scan.service';
import { GeminiInvoiceReader } from './ai/gemini-invoice.reader';
import { ClaudeInvoiceReader } from './ai/claude-invoice.reader';

@Module({
  imports: [
    PrismaModule,
    PoliciesModule,
    AuditModule,
    IdempotencyModule,
    BusinessProductsModule,
    BatchesModule,
    SharedCatalogModule,
    WarehousesModule,
    ProductsModule,
  ],
  controllers: [PurchasesController, SupplierReturnsController],
  providers: [
    PurchasesService,
    SupplierReturnsService,
    InvoiceScanService,
    GeminiInvoiceReader,
    ClaudeInvoiceReader,
  ],
  exports: [PurchasesService, SupplierReturnsService],
})
export class PurchasesModule {}
