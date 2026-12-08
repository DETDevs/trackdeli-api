import { Module } from '@nestjs/common';
import { PrismaModule } from '../../../prisma/prisma.module';
import { AuditModule } from '../audit/audit.module';
import { SharedCatalogService } from './shared-catalog.service';

@Module({
  imports: [PrismaModule, AuditModule],
  providers: [SharedCatalogService],
  exports: [SharedCatalogService],
})
export class SharedCatalogModule {}
