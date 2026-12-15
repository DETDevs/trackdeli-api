import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { BatchesModule } from '../batches/batches.module';
import { PoliciesModule } from '../policies/policies.module';
import { AuditModule } from '../audit/audit.module';
import { WarrantiesController } from './warranties.controller';
import { WarrantiesService } from './warranties.service';
import { WarrantyClaimsService } from './warranty-claims.service';
import { WarrantyReportsService } from './warranty-reports.service';

@Module({
  imports: [PrismaModule, BatchesModule, PoliciesModule, AuditModule],
  controllers: [WarrantiesController],
  providers: [WarrantiesService, WarrantyClaimsService, WarrantyReportsService],
  exports: [WarrantiesService, WarrantyClaimsService, WarrantyReportsService],
})
export class WarrantiesModule {}
