import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { BatchesModule } from '../batches/batches.module';
import { PoliciesModule } from '../policies/policies.module';
import { AuditModule } from '../audit/audit.module';
import { WarrantiesController } from './warranties.controller';
import { WarrantiesService } from './warranties.service';
import { WarrantyClaimsService } from './warranty-claims.service';

@Module({
  imports: [PrismaModule, BatchesModule, PoliciesModule, AuditModule],
  controllers: [WarrantiesController],
  providers: [WarrantiesService, WarrantyClaimsService],
  exports: [WarrantiesService, WarrantyClaimsService],
})
export class WarrantiesModule {}
