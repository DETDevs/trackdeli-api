import { Global, Module } from '@nestjs/common';
import { PrismaModule } from '../../prisma/prisma.module';
import { UserPermissionsCacheService } from './user-permissions-cache.service';

@Global()
@Module({
  imports: [PrismaModule],
  providers: [UserPermissionsCacheService],
  exports: [UserPermissionsCacheService],
})
export class UserPermissionsCacheModule {}
