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
}

export function RequirePermission(
  module: UserPermissionModuleKey,
  level: RequiredModuleLevel,
): MethodDecorator & ClassDecorator;
export function RequirePermission(
  requirement: PermissionRequirement,
): MethodDecorator & ClassDecorator;
export function RequirePermission(
  moduleOrReq: UserPermissionModuleKey | PermissionRequirement,
  level?: RequiredModuleLevel,
): MethodDecorator & ClassDecorator {
  const requirement: PermissionRequirement =
    typeof moduleOrReq === 'string'
      ? { anyOf: [{ module: moduleOrReq, level: level ?? 'VIEW' }] }
      : moduleOrReq;
  return SetMetadata(PERMISSION_REQUIREMENT_KEY, requirement);
}
