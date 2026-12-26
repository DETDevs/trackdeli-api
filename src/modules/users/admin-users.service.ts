import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  Logger,
  UnprocessableEntityException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { UserRole } from '@prisma/client';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import { AdminCreateUserDto } from './dto/admin-create-user.dto';
import { AdminResetPasswordDto } from './dto/admin-reset-password.dto';
import { AdminUpdateStatusDto } from './dto/admin-update-status.dto';
import { AdminListUsersQueryDto } from './dto/admin-list-users-query.dto';
import * as bcrypt from 'bcrypt';

import { UserQuotaService } from './user-quota.service';
import { PushService } from '../pos/push/push.service';
import {
  assertCanAssignRole,
  assertCanManageUser,
} from '../../common/utils/user-hierarchy.util';
import {
  findConflictingUserByEmail,
  normalizeUserEmail,
} from '../../common/utils/user-email.util';

const USER_SELECT_FIELDS = {
  id: true,
  name: true,
  email: true,
  phone: true,
  role: true,
  isActive: true,
  businessId: true,
  createdAt: true,
  isAvailable: true,
  profilePhotoUrl: true,
};

@Injectable()
export class AdminUsersService {
  private readonly logger = new Logger(AdminUsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly userQuotaService: UserQuotaService,
    private readonly pushService: PushService,
  ) { }

  async createUser(currentUser: JwtPayload, dto: AdminCreateUserDto) {
    if (dto.role === UserRole.WAITER) {
      throw new UnprocessableEntityException('Los meseros se gestionan en su propia sección (pos_waiters). No se permite crear rol WAITER en User.');
    }

    let targetBusinessId: string | null = null;
    const targetRole: UserRole = dto.role;

    if (currentUser.role === UserRole.ENCARGADO) {
      if (!currentUser.businessId) {
        throw new ForbiddenException('El usuario encargado no tiene un negocio asignado');
      }
      if (dto.businessId && dto.businessId !== currentUser.businessId) {
        throw new ForbiddenException('No tenés permiso para crear usuarios en esta sucursal.');
      }
      targetBusinessId = currentUser.businessId;

      await assertCanAssignRole(
        this.prisma,
        currentUser,
        targetRole,
        targetBusinessId,
        [UserRole.CAJERO, UserRole.VENDEDOR],
        [
          UserRole.ENCARGADO,
          UserRole.CAJERO,
          UserRole.VENDEDOR,
          UserRole.REPARTIDOR,
          UserRole.PREVENTISTA,
        ],
        { message: 'No tenés permiso para crear un usuario con este rol.' },
      );
    } else if (currentUser.role === UserRole.SUPERADMIN) {
      targetBusinessId = dto.businessId || null;
    } else {
      throw new ForbiddenException('No tienes permisos para crear usuarios');
    }

    if (targetBusinessId && (targetRole === UserRole.ENCARGADO || targetRole === UserRole.CAJERO || targetRole === UserRole.VENDEDOR)) {
      await this.userQuotaService.checkQuota(targetBusinessId);
    }

    const normalizedEmail = normalizeUserEmail(dto.email);
    const existing = await findConflictingUserByEmail(this.prisma, normalizedEmail);

    if (existing) {
      throw new ConflictException('Email ya registrado');
    }

    const passwordHash = await bcrypt.hash(dto.password, 10);

    const user = await this.prisma.user.create({
      data: {
        name: dto.name.trim(),
        email: normalizedEmail,
        phone: dto.phone?.trim() || null,
        passwordHash,
        role: targetRole,
        businessId: targetBusinessId,
      },
      select: USER_SELECT_FIELDS,
    });

    this.logger.log(`[createUser] OK id=${user.id}, email=${user.email}, role=${user.role}, businessId=${user.businessId}, createdBy=${currentUser.sub}`);
    return user;
  }

  async listUsers(currentUser: JwtPayload, query: AdminListUsersQueryDto) {
    const where: any = {};

    if (currentUser.role === UserRole.ENCARGADO) {
      if (!currentUser.businessId) {
        return [];
      }
      where.businessId = currentUser.businessId;
    } else if (currentUser.role === UserRole.SUPERADMIN) {
      if (query.businessId) {
        where.businessId = query.businessId;
      }
    } else {
      throw new ForbiddenException('No tienes permisos para listar usuarios');
    }

    return this.prisma.user.findMany({
      where,
      select: USER_SELECT_FIELDS,
      orderBy: { createdAt: 'desc' },
    });
  }

  async resetPassword(currentUser: JwtPayload, targetUserId: string, dto: AdminResetPasswordDto) {
    if (targetUserId === currentUser.sub) {
      throw new ForbiddenException('No puedes cambiar tu propia contraseña a través de este endpoint');
    }

    const targetUser = await this.prisma.user.findUnique({
      where: { id: targetUserId },
    });

    if (!targetUser) {
      throw new NotFoundException('Usuario no encontrado');
    }

    if (currentUser.role === UserRole.ENCARGADO) {
      if (!currentUser.businessId) {
        throw new ForbiddenException('No tenés permiso para modificar a este usuario.');
      }
      await assertCanManageUser(this.prisma, currentUser, targetUser, currentUser.businessId);
    } else if (currentUser.role !== UserRole.SUPERADMIN) {
      throw new ForbiddenException('No tienes permisos para cambiar contraseñas');
    }

    const passwordHash = await bcrypt.hash(dto.newPassword, 10);

    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: targetUser.id },
        data: {
          passwordHash,
          tokenVersion: { increment: 1 },
          passwordChangedAt: new Date(),
        },
      }),
      this.prisma.passwordChangeLog.create({
        data: {
          targetUserId: targetUser.id,
          changedByUserId: currentUser.sub,
        },
      }),
    ]);

    this.logger.log(`[resetPassword] OK targetUserId=${targetUser.id}, changedBy=${currentUser.sub}`);
    return {
      message: 'Contraseña actualizada exitosamente',
      userId: targetUser.id,
    };
  }

  async updateStatus(currentUser: JwtPayload, targetUserId: string, dto: AdminUpdateStatusDto) {
    if (targetUserId === currentUser.sub) {
      throw new BadRequestException('No podés desactivar tu propio usuario.');
    }

    const targetUser = await this.prisma.user.findUnique({
      where: { id: targetUserId },
    });

    if (!targetUser) {
      throw new NotFoundException('Usuario no encontrado');
    }

    if (currentUser.role === UserRole.ENCARGADO) {
      if (!currentUser.businessId) {
        throw new ForbiddenException('No tenés permiso para modificar a este usuario.');
      }
      await assertCanManageUser(this.prisma, currentUser, targetUser, currentUser.businessId);
    } else if (currentUser.role !== UserRole.SUPERADMIN) {
      throw new ForbiddenException('No tienes permisos para modificar usuarios');
    }

    const updated = await this.prisma.user.update({
      where: { id: targetUser.id },
      data: {
        isActive: dto.isActive,
        ...(dto.isActive === false && { tokenVersion: { increment: 1 } }),
      },
      select: USER_SELECT_FIELDS,
    });

    if (dto.isActive === false) {
      try {
        await this.pushService.deactivateTokensByUser(targetUser.id);
      } catch (err: any) {
        this.logger.warn(
          `[updateStatus] No se pudieron desactivar tokens push del usuario ${targetUser.id}: ${err?.message || 'desconocido'}`,
        );
      }
    }

    this.logger.log(`[updateStatus] OK targetUserId=${targetUser.id}, isActive=${dto.isActive}, changedBy=${currentUser.sub}`);
    return updated;
  }
}
