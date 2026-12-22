import { Injectable, NotFoundException, ForbiddenException, UnprocessableEntityException, ConflictException, BadRequestException, Logger } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { UserQuotaService } from '../../users/user-quota.service';
import { UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PushService } from '../push/push.service';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import {
  assertCanAssignRole,
  assertCanManageUser,
} from '../../../common/utils/user-hierarchy.util';
import { getBranchAuthorizedUsers } from '../../../common/utils/branch-access.util';

type ManageActor = Pick<JwtPayload, 'sub' | 'role' | 'businessId'>;

@Injectable()
export class PosUsersService {
  private readonly logger = new Logger(PosUsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly quotaService: UserQuotaService,
    private readonly pushService: PushService,
  ) {}

  private generateTempPassword(): string {
    const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let result = '';
    for (let i = 0; i < 8; i++) {
      result += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return result;
  }

  async validateAndHashPin(businessId: string, pin: string, excludeUserId?: string): Promise<string> {
    const cleanPin = pin ? pin.toString().trim() : '';
    if (!/^\d{4,6}$/.test(cleanPin)) {
      throw new BadRequestException('El PIN debe tener entre 4 y 6 dígitos numéricos');
    }

    // 1. Comparar con otros usuarios activos con PIN del mismo negocio
    const otherUsers = await this.prisma.user.findMany({
      where: {
        businessId,
        isActive: true,
        ...(excludeUserId && { id: { not: excludeUserId } }),
        pinHash: { not: null },
      },
      select: { id: true, pinHash: true },
    });

    for (const other of otherUsers) {
      if (other.pinHash && (await bcrypt.compare(cleanPin, other.pinHash))) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'PIN_IN_USE',
          message: 'El PIN ingresado ya está en uso por otro colaborador',
        });
      }
    }

    // 2. Comparar con meseros activos del mismo negocio con PIN
    const waiters = await this.prisma.waiter.findMany({
      where: {
        businessId,
        active: true,
      },
      select: { id: true, pinHash: true },
    });

    for (const w of waiters) {
      if (w.pinHash && (await bcrypt.compare(cleanPin, w.pinHash))) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'PIN_IN_USE',
          message: 'El PIN ingresado ya está en uso por otro colaborador',
        });
      }
    }

    return bcrypt.hash(cleanPin, 10);
  }

  async setUserPin(businessId: string, userId: string, pin: string, actor: ManageActor) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });
    if (!user) {
      throw new NotFoundException('Usuario no encontrado');
    }
    if (userId !== actor.sub) {
      if (actor.role === UserRole.SUPERADMIN && businessId && user.businessId !== businessId) {
        throw new ForbiddenException('No puedes modificar usuarios de otra sucursal');
      }
      await assertCanManageUser(this.prisma, actor, user, businessId);
    }
    if (!user.isActive) {
      throw new BadRequestException('El usuario está inactivo');
    }

    const targetBranchId = user.businessId || businessId;
    const pinHash = await this.validateAndHashPin(targetBranchId, pin, userId);
    await this.prisma.user.update({
      where: { id: userId },
      data: { pinHash },
    });

    this.logger.log(`[setUserPin] updaterId=${actor.sub} asignó PIN a userId=${userId} en businessId=${targetBranchId}`);
    return { success: true, message: 'PIN actualizado exitosamente' };
  }

  async getUsers(businessId: string) {
    // 240a / 346c: Incluye usuarios locales, dueños del grupo (isOrgOwner: true) y encargados multi-sucursal (con rol efectivo)
    const [authorizedUsers, usage] = await Promise.all([
      getBranchAuthorizedUsers(this.prisma, businessId, {
        includeInactiveLocal: true,
      }),
      this.quotaService.getUsage(businessId),
    ]);

    const users = authorizedUsers.map((u) => ({
      id: u.id,
      name: u.name,
      email: u.email,
      phone: u.phone,
      role: u.effectiveRole,
      isActive: u.isActive,
      hasPin: Boolean(u.pinHash),
      createdAt: u.createdAt,
      isOrgOwner: u.isOrgOwner,
      isVisiting: u.isVisiting,
      primaryBusinessName: u.primaryBusinessName,
    }));

    return { users, usage };
  }

  async createUser(businessId: string, dto: any, actor: ManageActor) {
    if (dto.role === UserRole.WAITER) {
      throw new UnprocessableEntityException('Los meseros se gestionan en su propia sección (pos_waiters). No se permite crear rol WAITER aquí.');
    }

    if (
      dto.role !== UserRole.ENCARGADO &&
      dto.role !== UserRole.CAJERO &&
      dto.role !== UserRole.VENDEDOR &&
      dto.role !== UserRole.REPARTIDOR &&
      dto.role !== UserRole.SUPERADMIN
    ) {
      throw new UnprocessableEntityException('Rol inválido. Solo puede crear CAJERO, VENDEDOR, REPARTIDOR o ENCARGADO (si sos dueño).');
    }

    await assertCanAssignRole(
      this.prisma,
      actor,
      dto.role,
      businessId,
      [UserRole.CAJERO, UserRole.VENDEDOR, UserRole.REPARTIDOR],
      [UserRole.ENCARGADO, UserRole.CAJERO, UserRole.VENDEDOR, UserRole.REPARTIDOR],
      { message: 'No tenés permiso para crear un usuario con este rol.' },
    );

    await this.quotaService.checkQuota(businessId);

    const tempPassword = this.generateTempPassword();
    const passwordHash = await bcrypt.hash(tempPassword, 10);
    const pinHash = dto.pin ? await this.validateAndHashPin(businessId, dto.pin) : null;
    const email = dto.email?.trim().toLowerCase();

    if (email) {
      const existing = await this.prisma.user.findUnique({ where: { email } });
      if (existing) throw new UnprocessableEntityException('El email ya está en uso');
    }

    const user = await this.prisma.user.create({
      data: {
        businessId,
        name: dto.name,
        email: email || `user-${Date.now()}@trackdeli.temp`,
        phone: dto.phone,
        role: dto.role,
        passwordHash,
        pinHash,
        isActive: true,
      },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        businessId: true,
        isActive: true,
        createdAt: true,
      }
    });

    this.logger.log(`[createUser] creatorId=${actor.sub} creó a userId=${user.id} role=${user.role} en businessId=${businessId}`);
    return { user, tempPassword };
  }

  async updateUser(businessId: string, id: string, dto: any, actor: ManageActor) {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException('Usuario no encontrado');
    if (id !== actor.sub) {
      if (actor.role === UserRole.SUPERADMIN && businessId && user.businessId !== businessId) {
        throw new ForbiddenException('No puedes modificar usuarios de otra sucursal');
      }
      await assertCanManageUser(this.prisma, actor, user, businessId);
    }

    const targetBranchId = user.businessId || businessId;
    const updateData: any = {};
    if (dto.name) updateData.name = dto.name;
    if (dto.phone !== undefined) updateData.phone = dto.phone;
    if (dto.pin !== undefined) {
      updateData.pinHash = dto.pin ? await this.validateAndHashPin(targetBranchId, dto.pin, id) : null;
    }

    if (dto.role) {
      if (user.id === actor.sub) {
        throw new ForbiddenException('No puede cambiar su propio rol');
      }
      if (dto.role === UserRole.WAITER) {
        throw new UnprocessableEntityException('Los meseros se gestionan en su propia sección (pos_waiters). No se permite asignar rol WAITER aquí.');
      }
      if (
        dto.role !== UserRole.ENCARGADO &&
        dto.role !== UserRole.CAJERO &&
        dto.role !== UserRole.VENDEDOR &&
        dto.role !== UserRole.SUPERADMIN
      ) {
        throw new UnprocessableEntityException('Solo puede cambiar el rol a CAJERO, VENDEDOR o ENCARGADO (si sos dueño)');
      }

      await assertCanAssignRole(
        this.prisma,
        actor,
        dto.role,
        targetBranchId,
        [UserRole.CAJERO, UserRole.VENDEDOR],
        [UserRole.ENCARGADO, UserRole.CAJERO, UserRole.VENDEDOR],
        { message: 'No tenés permiso para modificar a este usuario.' },
      );

      if (dto.role === UserRole.VENDEDOR) {
        const business = await this.prisma.business.findUnique({
          where: { id: targetBranchId },
          select: { twoStepSaleEnabled: true },
        });
        if (!business?.twoStepSaleEnabled) {
          throw new BadRequestException('El modo Venta en dos pasos no está habilitado para este negocio. No se puede asignar el rol VENDEDOR.');
        }
      }
      updateData.role = dto.role;
    }

    const updated = await this.prisma.user.update({
      where: { id },
      data: updateData,
      select: { id: true, name: true, email: true, phone: true, role: true, isActive: true, createdAt: true }
    });
    this.logger.log(`[updateUser] updaterId=${actor.sub} editó a userId=${id}`);
    return updated;
  }

  async deactivateUser(businessId: string, id: string, actor: ManageActor) {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException('Usuario no encontrado');
    if (user.id === actor.sub) throw new BadRequestException('No podés desactivar tu propio usuario.');
    if (actor.role === UserRole.SUPERADMIN && businessId && user.businessId !== businessId) {
      throw new ForbiddenException('No puedes desactivar usuarios de otra sucursal');
    }
    await assertCanManageUser(this.prisma, actor, user, businessId);

    const targetBranchId = user.businessId || businessId;
    if (user.role === UserRole.ENCARGADO) {
      const activeEncargados = await this.prisma.user.count({
        where: { businessId: targetBranchId, role: UserRole.ENCARGADO, isActive: true, id: { not: id } }
      });
      if (activeEncargados === 0) {
        throw new UnprocessableEntityException('No puede desactivar al único encargado activo del negocio');
      }
    }

    const updated = await this.prisma.user.update({
      where: { id },
      data: { isActive: false },
      select: { id: true, name: true, email: true, phone: true, role: true, isActive: true, createdAt: true }
    });
    try {
      await this.pushService.deactivateTokensByUser(id);
    } catch (err: any) {
      this.logger.warn(
        `[deactivateUser] No se pudieron desactivar tokens push del usuario ${id}: ${err?.message || 'desconocido'}`,
      );
    }
    this.logger.log(`[deactivateUser] updaterId=${actor.sub} desactivó a userId=${id}`);
    return updated;
  }

  async activateUser(businessId: string, id: string, actor: ManageActor) {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException('Usuario no encontrado');
    if (actor.role === UserRole.SUPERADMIN && businessId && user.businessId !== businessId) {
      throw new ForbiddenException('No puedes reactivar usuarios de otra sucursal');
    }
    await assertCanManageUser(this.prisma, actor, user, businessId);

    const targetBranchId = user.businessId || businessId;
    if (!user.isActive) {
      await this.quotaService.checkQuota(targetBranchId);
    }

    const updated = await this.prisma.user.update({
      where: { id },
      data: { isActive: true },
      select: { id: true, name: true, email: true, phone: true, role: true, isActive: true, createdAt: true }
    });
    this.logger.log(`[activateUser] updaterId=${actor.sub} reactivó a userId=${id}`);
    return updated;
  }

  async resetPassword(businessId: string, id: string, actor: ManageActor) {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user) throw new NotFoundException('Usuario no encontrado');
    if (actor.role === UserRole.SUPERADMIN && businessId && user.businessId !== businessId) {
      throw new ForbiddenException('No puedes reiniciar la contraseña de usuarios de otra sucursal');
    }
    await assertCanManageUser(this.prisma, actor, user, businessId);

    const tempPassword = this.generateTempPassword();
    const passwordHash = await bcrypt.hash(tempPassword, 10);

    await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id },
        data: {
          passwordHash,
          tokenVersion: { increment: 1 },
          passwordChangedAt: new Date(),
        },
      }),
      this.prisma.passwordChangeLog.create({
        data: {
          targetUserId: id,
          changedByUserId: actor.sub,
        },
      }),
    ]);

    this.logger.log(`[resetPassword] updaterId=${actor.sub} reinició la contraseña de userId=${id}`);
    return { tempPassword };
  }

  /**
   * Lista liviana del personal activo (vendedores, cajeros, encargados) disponible
   * para atribuir ventas, rutas y filtrar historial/reportes en el POS.
   */
  async findStaffOptions(businessId: string) {
    return this.prisma.user.findMany({
      where: {
        businessId,
        isActive: true,
        role: {
          in: [
            UserRole.VENDEDOR,
            UserRole.CAJERO,
            UserRole.ENCARGADO,
            UserRole.SUPERADMIN,
          ],
        },
      },
      select: {
        id: true,
        name: true,
        role: true,
      },
      orderBy: { name: 'asc' },
    });
  }
}
