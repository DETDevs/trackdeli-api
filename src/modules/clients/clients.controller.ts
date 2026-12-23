import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import { ClientsService } from './clients.service';
import { CreateClientDto } from './dto/create-client.dto';
import { UpdateClientDto } from './dto/update-client.dto';
import { Roles } from '../../common/decorators/roles.decorator';
import { RequirePermission } from '../../common/decorators/require-permission.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import { UserRole } from '@prisma/client';

@Controller(['businesses/me/business-clients', 'business-clients'])
export class ClientsController {
  constructor(private readonly clientsService: ClientsService) {}

  private resolveBusinessId(user: JwtPayload, queryBusinessId?: string): string {
    if (user.role === UserRole.SUPERADMIN && queryBusinessId) {
      return queryBusinessId;
    }
    return user.businessId!;
  }

  @Get()
  @RequirePermission('customers_credit', 'VIEW')
  @Roles(UserRole.CAJERO, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  findAll(
    @CurrentUser() user: JwtPayload,
    @Query('q') query?: string,
    @Query('page') page?: number,
    @Query('limit') limit?: number,
    @Query('isActive') isActiveStr?: string,
    @Query('businessId') queryBusinessId?: string,
  ) {
    let isActive: boolean | undefined = undefined;
    if (isActiveStr !== undefined && isActiveStr !== '') {
      isActive = isActiveStr === 'true' || isActiveStr === '1';
    }
    return this.clientsService.findAll(this.resolveBusinessId(user, queryBusinessId), {
      q: query,
      page,
      limit,
      isActive,
    });
  }

  @Get(':id')
  @RequirePermission('customers_credit', 'VIEW')
  @Roles(UserRole.CAJERO, UserRole.ENCARGADO, UserRole.SUPERADMIN)
  findOne(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') queryBusinessId?: string,
  ) {
    return this.clientsService.findOne(id, this.resolveBusinessId(user, queryBusinessId));
  }

  @Post()
  @RequirePermission('customers_credit', 'EDIT')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  create(
    @Body() dto: CreateClientDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') queryBusinessId?: string,
  ) {
    return this.clientsService.create(dto, this.resolveBusinessId(user, queryBusinessId));
  }

  @Patch(':id')
  @RequirePermission('customers_credit', 'EDIT')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  update(
    @Param('id') id: string,
    @Body() dto: UpdateClientDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') queryBusinessId?: string,
  ) {
    return this.clientsService.update(id, dto, this.resolveBusinessId(user, queryBusinessId));
  }

  @Put(':id')
  @RequirePermission('customers_credit', 'EDIT')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  updatePut(
    @Param('id') id: string,
    @Body() dto: UpdateClientDto,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') queryBusinessId?: string,
  ) {
    return this.clientsService.update(id, dto, this.resolveBusinessId(user, queryBusinessId));
  }

  @Delete(':id')
  @RequirePermission('customers_credit', 'EDIT')
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  remove(
    @Param('id') id: string,
    @CurrentUser() user: JwtPayload,
    @Query('businessId') queryBusinessId?: string,
  ) {
    return this.clientsService.remove(id, this.resolveBusinessId(user, queryBusinessId));
  }
}
