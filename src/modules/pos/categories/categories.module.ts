import { Module } from '@nestjs/common';
import { CategoriesController } from './categories.controller';
import { CategoriesService } from './categories.service';
import { PrismaModule } from '../../../prisma/prisma.module';
import { SharedCatalogModule } from '../shared-catalog/shared-catalog.module';

@Module({
  imports: [PrismaModule, SharedCatalogModule],
  controllers: [CategoriesController],
  providers: [CategoriesService],
  exports: [CategoriesService],
})
export class CategoriesModule {}
