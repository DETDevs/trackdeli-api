import { ForbiddenException } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtPayload } from '../types/jwt-payload.interface';

export const OPERATIONAL_USER_ROLES: ReadonlySet<UserRole> = new Set<UserRole>([
  UserRole.CAJERO,
  UserRole.VENDEDOR,
  UserRole.PREVENTISTA,
  UserRole.REPARTIDOR,
]);

export const COST_HIDDEN_ROLES: ReadonlySet<UserRole> = new Set<UserRole>([
  UserRole.CAJERO,
  UserRole.VENDEDOR,
  UserRole.PREVENTISTA,
  UserRole.WAITER,
]);

export function isCostHiddenRole(role?: UserRole | string | null): boolean {
  if (!role) return false;
  return COST_HIDDEN_ROLES.has(role as UserRole);
}

export interface ManageUserTarget {
  id: string;
  role: UserRole;
  businessId: string | null;
}

/**
 * Evalúa si `actor` puede gestionar (editar, cambiar PIN, reiniciar clave, desactivar/activar)
 * al usuario `target` dentro del contexto de `activeBusinessId`.
 *
 * Reglas (346b):
 * - SUPERADMIN: siempre permitido.
 * - Nadie excepto SUPERADMIN puede tocar a un SUPERADMIN.
 * - Dueño del grupo (`organization_owners` del grupo de `activeBusinessId`):
 *   puede gestionar ENCARGADO y roles operativos de cualquier sucursal de su grupo;
 *   nunca a otro dueño del grupo ni a SUPERADMIN.
 * - ENCARGADO (no dueño): solo puede gestionar roles estrictamente operativos
 *   (CAJERO, VENDEDOR, PREVENTISTA, REPARTIDOR) de su misma sucursal (`activeBusinessId`),
 *   nunca a otro ENCARGADO, a un dueño del grupo ni a SUPERADMIN.
 */
export async function canManageUser(
  prisma: PrismaService,
  actor: Pick<JwtPayload, 'sub' | 'role' | 'businessId'>,
  target: ManageUserTarget,
  activeBusinessId: string,
): Promise<boolean> {
  if (actor.role === UserRole.SUPERADMIN) {
    return true;
  }

  if (target.role === UserRole.SUPERADMIN) {
    return false;
  }

  if (actor.role !== UserRole.ENCARGADO) {
    return false;
  }

  if (!activeBusinessId || !target.businessId) {
    return false;
  }

  const [activeBiz, targetBiz] = await Promise.all([
    prisma.business.findUnique({
      where: { id: activeBusinessId },
      select: { id: true, organizationId: true },
    }),
    target.businessId === activeBusinessId
      ? Promise.resolve(null)
      : prisma.business.findUnique({
          where: { id: target.businessId },
          select: { id: true, organizationId: true },
        }),
  ]);

  if (!activeBiz) {
    return false;
  }

  const activeOrgId = activeBiz.organizationId ?? null;
  const targetOrgId =
    target.businessId === activeBusinessId
      ? activeOrgId
      : (targetBiz?.organizationId ?? null);

  let actorIsOwner = false;
  let targetIsOwner = false;

  if (activeOrgId) {
    const ownerRows = await prisma.organizationOwner.findMany({
      where: {
        organizationId: activeOrgId,
        userId: { in: [actor.sub, target.id] },
      },
      select: { userId: true },
    });
    actorIsOwner = ownerRows.some((r) => r.userId === actor.sub);
    targetIsOwner = ownerRows.some((r) => r.userId === target.id);
  }

  if (!targetIsOwner && targetOrgId && targetOrgId !== activeOrgId) {
    const otherOwnerRow = await prisma.organizationOwner.findUnique({
      where: {
        organizationId_userId: {
          organizationId: targetOrgId,
          userId: target.id,
        },
      },
      select: { id: true },
    });
    targetIsOwner = Boolean(otherOwnerRow);
  }

  if (targetIsOwner) {
    return false;
  }

  if (actorIsOwner) {
    // Dueño del grupo: gestiona ENCARGADO y operativos de cualquier sucursal de su grupo
    if (!activeOrgId || targetOrgId !== activeOrgId) {
      return false;
    }
    return (
      target.role === UserRole.ENCARGADO ||
      OPERATIONAL_USER_ROLES.has(target.role)
    );
  }

  // ENCARGADO (no dueño): solo operativos de su misma sucursal
  if (target.businessId !== activeBusinessId) {
    return false;
  }

  return OPERATIONAL_USER_ROLES.has(target.role);
}

export async function assertCanManageUser(
  prisma: PrismaService,
  actor: Pick<JwtPayload, 'sub' | 'role' | 'businessId'>,
  target: ManageUserTarget,
  activeBusinessId: string,
): Promise<void> {
  const allowed = await canManageUser(prisma, actor, target, activeBusinessId);
  if (!allowed) {
    throw new ForbiddenException('No tenés permiso para modificar a este usuario.');
  }
}
