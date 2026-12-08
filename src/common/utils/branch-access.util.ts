import { Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';

export type PrismaClientLike = PrismaService | Prisma.TransactionClient;

export interface ResolvedBranchAccess {
  allowed: boolean;
  effectiveRole: UserRole;
  isOrgOwner: boolean;
  organizationId: string | null;
}

export interface BranchAccessUserInput {
  id: string;
  role: UserRole;
  businessId?: string | null;
  isActive?: boolean;
}

export interface ResolveBranchAccessOptions {
  /**
   * Permite resolver pertenencia y rol aunque el usuario esté desactivado
   * (útil para atribuir operaciones offline históricas con advertencia).
   */
  ignoreInactiveUser?: boolean;
}

export interface BranchAuthorizedUser {
  id: string;
  name: string;
  email: string;
  phone: string | null;
  role: UserRole;
  effectiveRole: UserRole;
  isActive: boolean;
  pinHash: string | null;
  createdAt: Date;
  isOrgOwner: boolean;
  isVisiting: boolean;
  primaryBusinessName: string | null;
}

export interface GetBranchAuthorizedUsersOptions {
  allowedEffectiveRoles?: UserRole[];
  requirePin?: boolean;
  email?: string;
  includeInactiveLocal?: boolean;
}

/**
 * 341a / 346c: Resolución unificada de acceso multi-sucursal, dueño de grupo y rol efectivo.
 * Fuente única de verdad compartida entre AuthService, aprobaciones, cierre de caja,
 * mesas, offline, dispositivos, personal POS y traslados.
 */
export async function resolveBranchAccess(
  db: PrismaClientLike,
  user: BranchAccessUserInput,
  targetBusinessId: string,
  options?: ResolveBranchAccessOptions,
): Promise<ResolvedBranchAccess> {
  const denied: ResolvedBranchAccess = {
    allowed: false,
    effectiveRole: user.role,
    isOrgOwner: false,
    organizationId: null,
  };

  if (!targetBusinessId || (!options?.ignoreInactiveUser && user.isActive === false)) {
    return denied;
  }

  const targetBiz = await db.business.findUnique({
    where: { id: targetBusinessId },
    select: { id: true, organizationId: true, isActive: true },
  });

  if (!targetBiz || !targetBiz.isActive) {
    return denied;
  }

  if (user.role === UserRole.SUPERADMIN) {
    let isOwner = false;
    if (targetBiz.organizationId) {
      const ownerRow = await db.organizationOwner.findUnique({
        where: {
          organizationId_userId: {
            organizationId: targetBiz.organizationId,
            userId: user.id,
          },
        },
        select: { id: true },
      });
      isOwner = Boolean(ownerRow);
    }
    return {
      allowed: true,
      effectiveRole: UserRole.SUPERADMIN,
      isOrgOwner: isOwner,
      organizationId: targetBiz.organizationId ?? null,
    };
  }

  // 1. Dueño del grupo de esa sucursal -> acceso a todas las sucursales activas del grupo como ENCARGADO
  if (targetBiz.organizationId) {
    const ownerRow = await db.organizationOwner.findUnique({
      where: {
        organizationId_userId: {
          organizationId: targetBiz.organizationId,
          userId: user.id,
        },
      },
      select: { id: true },
    });

    if (ownerRow) {
      return {
        allowed: true,
        effectiveRole: UserRole.ENCARGADO,
        isOrgOwner: true,
        organizationId: targetBiz.organizationId,
      };
    }
  }

  // 2. Sucursal principal del usuario -> rol de user.role
  if (user.businessId === targetBusinessId) {
    return {
      allowed: true,
      effectiveRole: user.role,
      isOrgOwner: false,
      organizationId: targetBiz.organizationId ?? null,
    };
  }

  // 3. Acceso explícito en user_business_access (solo ENCARGADO dentro del mismo grupo)
  if (user.role !== UserRole.ENCARGADO || !user.businessId || !targetBiz.organizationId) {
    return denied;
  }

  const [primaryBiz, access] = await Promise.all([
    db.business.findUnique({
      where: { id: user.businessId },
      select: { organizationId: true, isActive: true },
    }),
    db.userBusinessAccess.findUnique({
      where: {
        userId_businessId: {
          userId: user.id,
          businessId: targetBusinessId,
        },
      },
      select: { id: true, role: true },
    }),
  ]);

  if (!access || !primaryBiz?.organizationId || primaryBiz.organizationId !== targetBiz.organizationId) {
    return denied;
  }

  return {
    allowed: true,
    effectiveRole: access.role ?? user.role,
    isOrgOwner: false,
    organizationId: targetBiz.organizationId,
  };
}

export async function canAccessBranch(
  db: PrismaClientLike,
  user: BranchAccessUserInput,
  targetBusinessId: string,
  options?: ResolveBranchAccessOptions,
): Promise<boolean> {
  const resolved = await resolveBranchAccess(db, user, targetBusinessId, options);
  return resolved.allowed;
}

/**
 * 346c: Devuelve la lista deduplicada de usuarios autorizados para operar en `businessId`:
 * - Usuarios locales de `businessId`
 * - Dueños del grupo (`organization_owners`), con `isOrgOwner: true` y rol efectivo ENCARGADO (o SUPERADMIN)
 * - Encargados con acceso multi-sucursal (`user_business_access`), con rol efectivo `access.role ?? user.role`
 */
export async function getBranchAuthorizedUsers(
  db: PrismaClientLike,
  businessId: string,
  options?: GetBranchAuthorizedUsersOptions,
): Promise<BranchAuthorizedUser[]> {
  const cleanEmail = options?.email ? options.email.trim().toLowerCase() : undefined;
  const requirePin = Boolean(options?.requirePin);
  const includeInactiveLocal = Boolean(options?.includeInactiveLocal);
  const allowedRoles = options?.allowedEffectiveRoles;

  const [targetBiz, localUsers] = await Promise.all([
    db.business.findUnique({
      where: { id: businessId },
      select: { id: true, organizationId: true },
    }),
    db.user.findMany({
      where: {
        businessId,
        ...(includeInactiveLocal ? {} : { isActive: true }),
        ...(requirePin ? { pinHash: { not: null } } : {}),
        ...(cleanEmail ? { email: { equals: cleanEmail, mode: 'insensitive' } } : {}),
      },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        isActive: true,
        pinHash: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'asc' },
    }),
  ]);

  const usersById = new Map<string, BranchAuthorizedUser>();

  for (const u of localUsers) {
    usersById.set(u.id, {
      id: u.id,
      name: u.name,
      email: u.email,
      phone: u.phone,
      role: u.role,
      effectiveRole: u.role,
      isActive: u.isActive,
      pinHash: u.pinHash,
      createdAt: u.createdAt,
      isOrgOwner: false,
      isVisiting: false,
      primaryBusinessName: null,
    });
  }

  if (targetBiz?.organizationId) {
    const orgId = targetBiz.organizationId;
    const [orgOwners, accesses] = await Promise.all([
      db.organizationOwner.findMany({
        where: {
          organizationId: orgId,
          user: {
            isActive: true,
            ...(requirePin ? { pinHash: { not: null } } : {}),
            ...(cleanEmail ? { email: { equals: cleanEmail, mode: 'insensitive' } } : {}),
          },
        },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              phone: true,
              role: true,
              businessId: true,
              isActive: true,
              pinHash: true,
              createdAt: true,
              business: { select: { name: true } },
            },
          },
        },
        orderBy: { createdAt: 'asc' },
      }),
      db.userBusinessAccess.findMany({
        where: {
          businessId,
          user: {
            isActive: true,
            role: UserRole.ENCARGADO,
            business: { organizationId: orgId },
            ...(requirePin ? { pinHash: { not: null } } : {}),
            ...(cleanEmail ? { email: { equals: cleanEmail, mode: 'insensitive' } } : {}),
          },
        },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              phone: true,
              role: true,
              businessId: true,
              isActive: true,
              pinHash: true,
              createdAt: true,
              business: { select: { name: true } },
            },
          },
        },
        orderBy: { createdAt: 'asc' },
      }),
    ]);

    for (const owner of orgOwners) {
      const u = owner.user;
      if (!u) continue;
      const effectiveRole =
        u.role === UserRole.SUPERADMIN ? UserRole.SUPERADMIN : UserRole.ENCARGADO;
      const existing = usersById.get(u.id);
      if (existing) {
        existing.isOrgOwner = true;
        existing.effectiveRole = effectiveRole;
      } else {
        usersById.set(u.id, {
          id: u.id,
          name: u.name,
          email: u.email,
          phone: u.phone,
          role: u.role,
          effectiveRole,
          isActive: u.isActive,
          pinHash: u.pinHash,
          createdAt: u.createdAt,
          isOrgOwner: true,
          isVisiting: u.businessId !== businessId,
          primaryBusinessName: u.businessId !== businessId ? (u.business?.name || null) : null,
        });
      }
    }

    for (const acc of accesses) {
      const u = acc.user;
      if (!u || usersById.has(u.id)) continue;
      const effectiveRole = acc.role ?? u.role;
      usersById.set(u.id, {
        id: u.id,
        name: u.name,
        email: u.email,
        phone: u.phone,
        role: u.role,
        effectiveRole,
        isActive: u.isActive,
        pinHash: u.pinHash,
        createdAt: u.createdAt,
        isOrgOwner: false,
        isVisiting: true,
        primaryBusinessName: u.business?.name || null,
      });
    }
  }

  const all = Array.from(usersById.values());
  if (allowedRoles && allowedRoles.length > 0) {
    return all.filter((u) => allowedRoles.includes(u.effectiveRole));
  }
  return all;
}
