import { Injectable, NotFoundException, ForbiddenException, UnprocessableEntityException, ConflictException, BadRequestException, Logger } from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { UserQuotaService } from '../../users/user-quota.service';
import { UserRole } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PushService } from '../push/push.service';
import { AuditService } from '../audit/audit.service';
import { UserPermissionsCacheService } from '../../../common/permissions/user-permissions-cache.service';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import {
  assertCanAssignRole,
  assertCanManageUser,
  canManageUser,
} from '../../../common/utils/user-hierarchy.util';
import {
  getBranchAuthorizedUsers,
  resolveBranchAccess,
} from '../../../common/utils/branch-access.util';
import {
  findConflictingUserByEmail,
  normalizeUserEmail,
} from '../../../common/utils/user-email.util';
import {
  computePermissionOverrides,
  getModuleMaxLevel,
  getRolePermissionsTemplate,
  isRoleCustomizableForPermissions,
  isValidModuleAccessLevel,
  isValidPermissionFlagKey,
  isValidPermissionModuleKey,
  MODULE_LEVEL_RANK,
  ModulePermissionsMap,
  resolveTemplateFlagsWithPolicies,
  resolveUserPermissions,
  resolveUserPermissionsFromRow,
  resolveUsersPermissionsForBusiness,
  sanitizeStoredOverrides,
  SensitiveFlagsMap,
  USER_PERMISSION_FLAG_META,
  USER_PERMISSION_FLAGS,
  USER_PERMISSION_MODULE_META,
  USER_PERMISSION_MODULES,
} from '../../../common/utils/user-permissions.util';
import { UpdateUserPermissionsDto } from './dto/update-user-permissions.dto';

type ManageActor = Pick<JwtPayload, 'sub' | 'role' | 'businessId'>;

@Injectable()
export class PosUsersService {
  private readonly logger = new Logger(PosUsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly quotaService: UserQuotaService,
    private readonly pushService: PushService,
    private readonly auditService: AuditService,
    private readonly permissionsCache: UserPermissionsCacheService,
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
    const email = dto.email ? normalizeUserEmail(dto.email) : undefined;

    if (email) {
      const existing = await findConflictingUserByEmail(this.prisma, email);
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
      data: {
        isActive: false,
        tokenVersion: { increment: 1 },
      },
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
   * 400a — Consulta la plantilla del rol, las excepciones guardadas y los permisos efectivos
   * de un usuario en la sucursal activa.
   */
  async getUserPermissions(businessId: string, targetUserId: string, actor: ManageActor) {
    const [business, targetUser] = await Promise.all([
      this.prisma.business.findUnique({
        where: { id: businessId },
        select: { id: true, userPermissionsEnabled: true },
      }),
      this.prisma.user.findUnique({
        where: { id: targetUserId },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          businessId: true,
          isActive: true,
        },
      }),
    ]);

    if (!business) {
      throw new NotFoundException('Negocio no encontrado.');
    }
    if (!targetUser) {
      throw new NotFoundException('Usuario no encontrado.');
    }

    const targetAccess = await resolveBranchAccess(this.prisma, targetUser, businessId, {
      ignoreInactiveUser: true,
    });
    if (!targetAccess.allowed) {
      throw new NotFoundException('Usuario no encontrado en esta sucursal.');
    }

    const enabled = Boolean(business.userPermissionsEnabled);
    const effectiveRole = targetAccess.effectiveRole;
    const isOrgOwner = targetAccess.isOrgOwner;
    const customizable = isRoleCustomizableForPermissions(effectiveRole, isOrgOwner);
    const template = getRolePermissionsTemplate(effectiveRole, isOrgOwner);

    const row =
      enabled && customizable
        ? await this.prisma.userModulePermission.findUnique({
            where: {
              userId_businessId: {
                userId: targetUser.id,
                businessId,
              },
            },
            select: {
              moduleOverrides: true,
              flagOverrides: true,
              permissionsVersion: true,
              updatedAt: true,
            },
          })
        : null;

    const overrides = row
      ? sanitizeStoredOverrides(row.moduleOverrides, row.flagOverrides)
      : { modules: {}, flags: {} };

    const effective = resolveUserPermissionsFromRow({
      role: effectiveRole,
      isOrgOwner,
      businessEnabled: enabled,
      row,
    });

    let canEdit = false;
    if (enabled && customizable && targetUser.id !== actor.sub) {
      const canManage = await canManageUser(this.prisma, actor, targetUser, businessId);
      if (canManage) {
        const actorAccess =
          actor.role === UserRole.SUPERADMIN
            ? { effectiveRole: UserRole.SUPERADMIN, isOrgOwner: false }
            : await this.resolveActorEffectiveAccess(actor, businessId);
        const actorEffective = await resolveUserPermissions(this.prisma, {
          userId: actor.sub,
          role: actorAccess.effectiveRole,
          businessId,
          isOrgOwner: actorAccess.isOrgOwner,
          businessEnabled: enabled,
        });
        canEdit = actorEffective.modules.users === 'EDIT';
      }
    }

    return {
      userId: targetUser.id,
      userName: targetUser.name,
      businessId,
      role: effectiveRole,
      isOrgOwner,
      enabled,
      customizable,
      canEdit,
      hasOverrides:
        Object.keys(overrides.modules).length > 0 || Object.keys(overrides.flags).length > 0,
      template,
      overrides,
      effective,
      catalog: {
        modules: USER_PERMISSION_MODULE_META,
        flags: USER_PERMISSION_FLAG_META,
      },
      updatedAt: row?.updatedAt ?? null,
    };
  }

  /**
   * 400a — Actualiza las excepciones de permisos de un usuario en la sucursal activa.
   * Reglas:
   * - Requiere userPermissionsEnabled = true en el negocio.
   * - Nadie edita sus propios permisos.
   * - Solo ENCARGADO, CAJERO y VENDEDOR (v1). Al dueño no se le restringe.
   * - Jerarquía: encargado edita cajeros y vendedores de su sucursal; dueño además encargados; superadmin cualquiera no dueño.
   * - Nadie da más de lo que tiene (módulos y banderas delicadas).
   * - Nunca queda una sucursal sin un encargado o dueño activo con `users: EDIT`.
   * - Si el resultado coincide con la plantilla del rol, borra la fila de excepciones.
   */
  async updateUserPermissions(
    businessId: string,
    targetUserId: string,
    dto: UpdateUserPermissionsDto,
    actor: ManageActor,
  ) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true, userPermissionsEnabled: true },
    });
    if (!business) {
      throw new NotFoundException('Negocio no encontrado.');
    }
    if (!business.userPermissionsEnabled) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'USER_PERMISSIONS_DISABLED',
        message: 'Los permisos por usuario no están habilitados para este negocio.',
      });
    }

    if (targetUserId === actor.sub) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'CANNOT_EDIT_OWN_PERMISSIONS',
        message: 'No podés modificar tus propios permisos.',
      });
    }

    const targetUser = await this.prisma.user.findUnique({
      where: { id: targetUserId },
      select: {
        id: true,
        name: true,
        email: true,
        role: true,
        businessId: true,
        isActive: true,
      },
    });
    if (!targetUser) {
      throw new NotFoundException('Usuario no encontrado.');
    }

    const targetAccess = await resolveBranchAccess(this.prisma, targetUser, businessId, {
      ignoreInactiveUser: true,
    });
    if (!targetAccess.allowed) {
      throw new NotFoundException('Usuario no encontrado en esta sucursal.');
    }

    if (targetAccess.isOrgOwner) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'CANNOT_RESTRICT_OWNER',
        message: 'No se pueden restringir los permisos del dueño del negocio.',
      });
    }

    if (targetUser.role === UserRole.SUPERADMIN) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'CANNOT_EDIT_SUPERADMIN',
        message: 'No podés modificar los permisos de un superadministrador.',
      });
    }

    const effectiveRole = targetAccess.effectiveRole;
    if (!isRoleCustomizableForPermissions(effectiveRole, false)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'ROLE_NOT_CUSTOMIZABLE',
        message: 'Solo se pueden personalizar los permisos de encargados, cajeros y vendedores.',
      });
    }

    // Validar jerarquía de gestión (encargado vs dueño vs superadmin)
    await assertCanManageUser(this.prisma, actor, targetUser, businessId);

    // Validar claves y valores recibidos
    const policies = await this.prisma.posPolicies
      .findUnique({
        where: { businessId },
        select: {
          discountsEnabled: true,
          voidsCompletedEnabled: true,
          voidsRequireApproval: true,
          returnsEnabled: true,
          returnsRequireApproval: true,
        },
      })
      .catch(() => null);
    const template = getRolePermissionsTemplate(effectiveRole, false);
    const templateFlags = resolveTemplateFlagsWithPolicies(effectiveRole, false, policies);
    const desiredModules: ModulePermissionsMap = { ...template.modules };
    const desiredFlags: SensitiveFlagsMap = { ...templateFlags };

    if (dto.modules !== undefined) {
      for (const [key, level] of Object.entries(dto.modules)) {
        if (!isValidPermissionModuleKey(key)) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVALID_PERMISSION_MODULE',
            message: `Módulo de permiso no reconocido: "${key}".`,
          });
        }
        if (!isValidModuleAccessLevel(level)) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVALID_PERMISSION_LEVEL',
            message: `Nivel de acceso inválido para "${key}". Usá NONE, VIEW o EDIT.`,
          });
        }
        const maxLevel = getModuleMaxLevel(key);
        if (MODULE_LEVEL_RANK[level] > MODULE_LEVEL_RANK[maxLevel]) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'MODULE_MAX_LEVEL_EXCEEDED',
            message: `El módulo "${key}" solo admite hasta el nivel ${maxLevel}.`,
          });
        }
        desiredModules[key] = level;
      }
    }

    if (dto.flags !== undefined) {
      for (const [key, val] of Object.entries(dto.flags)) {
        if (!isValidPermissionFlagKey(key)) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVALID_PERMISSION_FLAG',
            message: `Interruptor de permiso no reconocido: "${key}".`,
          });
        }
        if (typeof val !== 'boolean') {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVALID_PERMISSION_FLAG_VALUE',
            message: `El valor de "${key}" debe ser verdadero o falso.`,
          });
        }
        desiredFlags[key] = val;
      }
    }

    // Regla "nadie da más de lo que tiene" (y el actor debe poder administrar usuarios)
    const actorAccess =
      actor.role === UserRole.SUPERADMIN
        ? { effectiveRole: UserRole.SUPERADMIN, isOrgOwner: false }
        : await this.resolveActorEffectiveAccess(actor, businessId);
    const actorEffective = await resolveUserPermissions(this.prisma, {
      userId: actor.sub,
      role: actorAccess.effectiveRole,
      businessId,
      isOrgOwner: actorAccess.isOrgOwner,
      businessEnabled: true,
    });

    if (actorEffective.modules.users !== 'EDIT') {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'PERMISSION_ESCALATION_DENIED',
        message: 'No tenés permiso para administrar usuarios.',
      });
    }

    for (const modKey of USER_PERMISSION_MODULES) {
      if (MODULE_LEVEL_RANK[desiredModules[modKey]] > MODULE_LEVEL_RANK[actorEffective.modules[modKey]]) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'PERMISSION_ESCALATION_DENIED',
          message: 'No podés otorgar un nivel de acceso mayor al que vos tenés.',
        });
      }
    }

    for (const flagKey of USER_PERMISSION_FLAGS) {
      if (desiredFlags[flagKey] && !actorEffective.flags[flagKey]) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'PERMISSION_ESCALATION_DENIED',
          message: 'No podés otorgar un permiso delicado que vos no tenés.',
        });
      }
    }

    // Regla "nunca queda una sucursal sin quien administre usuarios"
    if (effectiveRole === UserRole.ENCARGADO && desiredModules.users !== 'EDIT') {
      const activeBranchUsers = await getBranchAuthorizedUsers(this.prisma, businessId, {
        allowedEffectiveRoles: [UserRole.ENCARGADO],
      });
      const otherCandidates = activeBranchUsers.filter((u) => u.id !== targetUser.id);
      const { byUserId } = await resolveUsersPermissionsForBusiness(
        this.prisma,
        businessId,
        otherCandidates.map((u) => ({
          id: u.id,
          role: u.effectiveRole,
          isOrgOwner: u.isOrgOwner,
        })),
        true,
      );
      const remainingAdmins = otherCandidates.filter(
        (u) => byUserId.get(u.id)?.modules.users === 'EDIT',
      );
      if (remainingAdmins.length === 0) {
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'LAST_USER_ADMIN_REQUIRED',
          message:
            'La sucursal debe conservar al menos un encargado o dueño activo con permiso para administrar usuarios.',
        });
      }
    }

    const { moduleOverrides, flagOverrides, isEmpty } = computePermissionOverrides(
      effectiveRole,
      desiredModules,
      desiredFlags,
      false,
      policies,
    );

    await this.prisma.$transaction(async (tx) => {
      const existing = await tx.userModulePermission.findUnique({
        where: {
          userId_businessId: {
            userId: targetUser.id,
            businessId,
          },
        },
        select: {
          id: true,
          moduleOverrides: true,
          flagOverrides: true,
          permissionsVersion: true,
        },
      });

      const before = existing
        ? {
            moduleOverrides: existing.moduleOverrides,
            flagOverrides: existing.flagOverrides,
            permissionsVersion: existing.permissionsVersion,
          }
        : { moduleOverrides: {}, flagOverrides: {}, permissionsVersion: 1 };

      let after: Record<string, any>;
      if (isEmpty) {
        if (existing) {
          await tx.userModulePermission.delete({ where: { id: existing.id } });
        }
        after = { moduleOverrides: {}, flagOverrides: {}, resetToTemplate: true };
      } else if (existing) {
        const updated = await tx.userModulePermission.update({
          where: { id: existing.id },
          data: {
            moduleOverrides: moduleOverrides as any,
            flagOverrides: flagOverrides as any,
            permissionsVersion: { increment: 1 },
            updatedById: actor.sub,
          },
          select: { permissionsVersion: true },
        });
        after = {
          moduleOverrides,
          flagOverrides,
          permissionsVersion: updated.permissionsVersion,
        };
      } else {
        const created = await tx.userModulePermission.create({
          data: {
            userId: targetUser.id,
            businessId,
            moduleOverrides: moduleOverrides as any,
            flagOverrides: flagOverrides as any,
            permissionsVersion: 1,
            updatedById: actor.sub,
          },
          select: { permissionsVersion: true },
        });
        after = {
          moduleOverrides,
          flagOverrides,
          permissionsVersion: created.permissionsVersion,
        };
      }

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role,
          action: 'USER_PERMISSIONS_UPDATED',
          entityType: 'UserModulePermission',
          entityId: targetUser.id,
          before,
          after,
          reason: isEmpty
            ? 'Permisos restablecidos a la plantilla del rol'
            : 'Actualización de permisos de usuario',
        },
        tx,
      );
    });

    this.permissionsCache.invalidateUser(businessId, targetUser.id);

    this.logger.log(
      `[updateUserPermissions] actorId=${actor.sub} actualizó permisos de targetUserId=${targetUser.id} en businessId=${businessId} (resetToTemplate=${isEmpty})`,
    );

    return this.getUserPermissions(businessId, targetUser.id, actor);
  }

  private async resolveActorEffectiveAccess(
    actor: ManageActor,
    businessId: string,
  ): Promise<{ effectiveRole: UserRole; isOrgOwner: boolean }> {
    const actorUser = await this.prisma.user.findUnique({
      where: { id: actor.sub },
      select: { id: true, role: true, businessId: true, isActive: true },
    });
    if (!actorUser) {
      return { effectiveRole: actor.role, isOrgOwner: false };
    }
    const resolved = await resolveBranchAccess(this.prisma, actorUser, businessId);
    if (!resolved.allowed) {
      return { effectiveRole: actor.role, isOrgOwner: false };
    }
    return { effectiveRole: resolved.effectiveRole, isOrgOwner: resolved.isOrgOwner };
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
