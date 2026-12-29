import { SetMetadata } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import {
  UserPermissionFlagKey,
  UserPermissionModuleKey,
} from '../utils/user-permissions.util';

export const PERMISSION_REQUIREMENT_KEY = 'module_permission_requirement';

export type RequiredModuleLevel = 'VIEW' | 'EDIT';

export interface ModulePermissionOption {
  module: UserPermissionModuleKey;
  level: RequiredModuleLevel;
  /** Si se indica, esta rama solo aplica a los roles listados (ej. VENDEDOR en sales-by-seller). */
  allowRoles?: readonly UserRole[];
}

export interface PermissionRequirement {
  bypass?: 'BOOTSTRAP' | 'OFFLINE_SYNC';
  anyOf?: readonly ModulePermissionOption[];
  requireFlag?: UserPermissionFlagKey;
  /** 457a: Cuando es true, una excepción de módulo nunca omite @Roles (solo puede denegar a un rol ya autorizado). */
  noRoleBypass?: boolean;
}

export function RequirePermission(
  module: UserPermissionModuleKey,
  level: RequiredModuleLevel,
  opts?: { noRoleBypass?: boolean },
): MethodDecorator & ClassDecorator;
export function RequirePermission(
  requirement: PermissionRequirement,
): MethodDecorator & ClassDecorator;
export function RequirePermission(
  moduleOrReq: UserPermissionModuleKey | PermissionRequirement,
  level?: RequiredModuleLevel,
  opts?: { noRoleBypass?: boolean },
): MethodDecorator & ClassDecorator {
  const requirement: PermissionRequirement =
    typeof moduleOrReq === 'string'
      ? {
          anyOf: [{ module: moduleOrReq, level: level ?? 'VIEW' }],
          ...(opts?.noRoleBypass ? { noRoleBypass: true } : {}),
        }
      : moduleOrReq;
  return SetMetadata(PERMISSION_REQUIREMENT_KEY, requirement);
}
