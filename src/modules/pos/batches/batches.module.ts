import { Module } from '@nestjs/common';
import { BatchesService } from './batches.service';
import { BatchesController, ProductBatchesController } from './batches.controller';
import { PrismaModule } from '../../../prisma/prisma.module';
import { PosPermissionsModule } from '../permissions/permissions.module';
import { AuditModule } from '../audit/audit.module';

@Module({
  imports: [PrismaModule, PosPermissionsModule, AuditModule],
  controllers: [BatchesController, ProductBatchesController],
  providers: [BatchesService],
  exports: [BatchesService],
})
export class BatchesModule {}
