import { PosPolicies, Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { isCostHiddenRole } from './user-hierarchy.util';

export const USER_PERMISSION_MODULES = [
  'pos',
  'cash_register',
  'catalog',
  'inventory',
  'purchases',
  'customers_credit',
  'expenses_finances',
  'reports',
  'settings',
  'users',
] as const;

export type UserPermissionModuleKey = (typeof USER_PERMISSION_MODULES)[number];

export const MODULE_ACCESS_LEVELS = ['NONE', 'VIEW', 'EDIT'] as const;
export type ModuleAccessLevel = (typeof MODULE_ACCESS_LEVELS)[number];

export const MODULE_LEVEL_RANK: Record<ModuleAccessLevel, number> = {
  NONE: 0,
  VIEW: 1,
  EDIT: 2,
};

export const USER_PERMISSION_FLAGS = [
  'viewCosts',
  'voidOrReturn',
  'applyDiscounts',
] as const;

export type UserPermissionFlagKey = (typeof USER_PERMISSION_FLAGS)[number];

export type ModulePermissionsMap = Record<UserPermissionModuleKey, ModuleAccessLevel>;
export type SensitiveFlagsMap = Record<UserPermissionFlagKey, boolean>;

export interface UserPermissionsTemplate {
  modules: ModulePermissionsMap;
  flags: SensitiveFlagsMap;
}

export interface UserPermissionOverrides {
  modules: Partial<Record<UserPermissionModuleKey, ModuleAccessLevel>>;
  flags: Partial<Record<UserPermissionFlagKey, boolean>>;
}

export interface ResolvedUserPermissions {
  enabled: boolean;
  modules: ModulePermissionsMap;
  flags: SensitiveFlagsMap;
  overrides: UserPermissionOverrides;
  version: number;
}

export type PolicyFlagsContext = Pick<
  PosPolicies,
  | 'discountsEnabled'
  | 'voidsCompletedEnabled'
  | 'voidsRequireApproval'
  | 'returnsEnabled'
  | 'returnsRequireApproval'
>;

export interface ResolvedUserPermissionsContext {
  enabled: boolean;
  role: UserRole;
  isOrgOwner: boolean;
  template: UserPermissionsTemplate;
  overrides: UserPermissionOverrides;
  effective: ResolvedUserPermissions;
  hasAnyOverride: boolean;
}

export interface UserModulePermissionRowLike {
  userId: string;
  businessId: string;
  moduleOverrides: Prisma.JsonValue | Record<string, unknown> | null;
  flagOverrides: Prisma.JsonValue | Record<string, unknown> | null;
  permissionsVersion: number;
}

export interface UserPermissionModuleMeta {
  key: UserPermissionModuleKey;
  label: string;
  maxLevel: ModuleAccessLevel;
}

export const USER_PERMISSION_MODULE_META: readonly UserPermissionModuleMeta[] = [
  { key: 'pos', label: 'Punto de venta', maxLevel: 'EDIT' },
  { key: 'cash_register', label: 'Caja y turnos', maxLevel: 'EDIT' },
  { key: 'catalog', label: 'Catálogo', maxLevel: 'EDIT' },
  { key: 'inventory', label: 'Inventario', maxLevel: 'EDIT' },
  { key: 'purchases', label: 'Compras y proveedores', maxLevel: 'EDIT' },
  { key: 'customers_credit', label: 'Clientes y crédito', maxLevel: 'EDIT' },
  { key: 'expenses_finances', label: 'Gastos y finanzas', maxLevel: 'EDIT' },
  { key: 'reports', label: 'Reportes', maxLevel: 'VIEW' },
  { key: 'settings', label: 'Configuración', maxLevel: 'EDIT' },
  { key: 'users', label: 'Usuarios', maxLevel: 'EDIT' },
] as const;

export const USER_PERMISSION_FLAG_META: ReadonlyArray<{
  key: UserPermissionFlagKey;
  label: string;
}> = [
  { key: 'viewCosts', label: 'Ver costos y utilidades' },
  { key: 'voidOrReturn', label: 'Anular o devolver' },
  { key: 'applyDiscounts', label: 'Aplicar descuentos' },
] as const;

/**
 * 400a (v1): Solo se personalizan ENCARGADO, CAJERO y VENDEDOR.
 * WAITER, PREVENTISTA, REPARTIDOR y SUPERADMIN (así como dueños del grupo) conservan su plantilla.
 */
export const CUSTOMIZABLE_PERMISSION_ROLES: ReadonlySet<UserRole> = new Set<UserRole>([
  UserRole.ENCARGADO,
  UserRole.CAJERO,
  UserRole.VENDEDOR,
]);

const MODULE_KEY_SET: ReadonlySet<string> = new Set(USER_PERMISSION_MODULES);
const LEVEL_SET: ReadonlySet<string> = new Set(MODULE_ACCESS_LEVELS);
const FLAG_KEY_SET: ReadonlySet<string> = new Set(USER_PERMISSION_FLAGS);

const FULL_ADMIN_TEMPLATE: UserPermissionsTemplate = {
  modules: {
    pos: 'EDIT',
    cash_register: 'EDIT',
    catalog: 'EDIT',
    inventory: 'EDIT',
    purchases: 'EDIT',
    customers_credit: 'EDIT',
    expenses_finances: 'EDIT',
    reports: 'VIEW',
    settings: 'EDIT',
    users: 'EDIT',
  },
  flags: {
    viewCosts: true,
    voidOrReturn: true,
    applyDiscounts: true,
  },
};

const ROLE_TEMPLATES: Record<UserRole, UserPermissionsTemplate> = {
  [UserRole.SUPERADMIN]: FULL_ADMIN_TEMPLATE,
  [UserRole.ENCARGADO]: FULL_ADMIN_TEMPLATE,
  [UserRole.CAJERO]: {
    modules: {
      pos: 'EDIT',
      cash_register: 'EDIT',
      catalog: 'VIEW',
      inventory: 'NONE',
      purchases: 'NONE',
      customers_credit: 'VIEW',
      expenses_finances: 'NONE',
      reports: 'NONE',
      settings: 'NONE',
      users: 'NONE',
    },
    flags: {
      viewCosts: false,
      voidOrReturn: false,
      applyDiscounts: true,
    },
  },
  [UserRole.VENDEDOR]: {
    modules: {
      pos: 'EDIT',
      cash_register: 'NONE',
      catalog: 'VIEW',
      inventory: 'NONE',
      purchases: 'NONE',
      customers_credit: 'VIEW',
      expenses_finances: 'NONE',
      reports: 'NONE',
      settings: 'NONE',
      users: 'NONE',
    },
    flags: {
      viewCosts: false,
      voidOrReturn: false,
      applyDiscounts: false,
    },
  },
  [UserRole.WAITER]: {
    modules: {
      pos: 'EDIT',
      cash_register: 'NONE',
      catalog: 'VIEW',
      inventory: 'NONE',
      purchases: 'NONE',
      customers_credit: 'NONE',
      expenses_finances: 'NONE',
      reports: 'NONE',
      settings: 'NONE',
      users: 'NONE',
    },
    flags: {
      viewCosts: false,
      voidOrReturn: false,
      applyDiscounts: false,
    },
  },
  [UserRole.PREVENTISTA]: {
    modules: {
      pos: 'NONE',
      cash_register: 'NONE',
      catalog: 'VIEW',
      inventory: 'NONE',
      purchases: 'NONE',
      customers_credit: 'VIEW',
      expenses_finances: 'NONE',
      reports: 'NONE',
      settings: 'NONE',
      users: 'NONE',
    },
    flags: {
      viewCosts: false,
      voidOrReturn: false,
      applyDiscounts: false,
    },
  },
  [UserRole.REPARTIDOR]: {
    modules: {
      pos: 'NONE',
      cash_register: 'NONE',
      catalog: 'NONE',
      inventory: 'NONE',
      purchases: 'NONE',
      customers_credit: 'NONE',
      expenses_finances: 'NONE',
      reports: 'NONE',
      settings: 'NONE',
      users: 'NONE',
    },
    flags: {
      viewCosts: false,
      voidOrReturn: false,
      applyDiscounts: false,
    },
  },
};

export function isValidPermissionModuleKey(key: string): key is UserPermissionModuleKey {
  return MODULE_KEY_SET.has(key);
}

export function isValidModuleAccessLevel(level: unknown): level is ModuleAccessLevel {
  return typeof level === 'string' && LEVEL_SET.has(level);
}

export function isValidPermissionFlagKey(key: string): key is UserPermissionFlagKey {
  return FLAG_KEY_SET.has(key);
}

export function getModuleMaxLevel(key: UserPermissionModuleKey): ModuleAccessLevel {
  const meta = USER_PERMISSION_MODULE_META.find((m) => m.key === key);
  return meta?.maxLevel ?? 'EDIT';
}

export function isRoleCustomizableForPermissions(
  role: UserRole,
  isOrgOwner = false,
): boolean {
  if (isOrgOwner || role === UserRole.SUPERADMIN) {
    return false;
  }
  return CUSTOMIZABLE_PERMISSION_ROLES.has(role);
}

/**
 * Devuelve una copia fresca de la plantilla base de permisos para un rol.
 * Dueños del grupo (`isOrgOwner`) siempre reciben la plantilla completa de administrador.
 */
export function getRolePermissionsTemplate(
  role: UserRole,
  isOrgOwner = false,
): UserPermissionsTemplate {
  const tpl = isOrgOwner ? FULL_ADMIN_TEMPLATE : (ROLE_TEMPLATES[role] ?? ROLE_TEMPLATES[UserRole.REPARTIDOR]);
  return {
    modules: { ...tpl.modules },
    flags: { ...tpl.flags },
  };
}

export function sanitizeStoredOverrides(
  rawModules: unknown,
  rawFlags: unknown,
): UserPermissionOverrides {
  const modules: Partial<Record<UserPermissionModuleKey, ModuleAccessLevel>> = {};
  if (rawModules && typeof rawModules === 'object' && !Array.isArray(rawModules)) {
    for (const [k, v] of Object.entries(rawModules as Record<string, unknown>)) {
      if (isValidPermissionModuleKey(k) && isValidModuleAccessLevel(v)) {
        const maxLevel = getModuleMaxLevel(k);
        modules[k] = MODULE_LEVEL_RANK[v] > MODULE_LEVEL_RANK[maxLevel] ? maxLevel : v;
      }
    }
  }

  const flags: Partial<Record<UserPermissionFlagKey, boolean>> = {};
  if (rawFlags && typeof rawFlags === 'object' && !Array.isArray(rawFlags)) {
    for (const [k, v] of Object.entries(rawFlags as Record<string, unknown>)) {
      if (isValidPermissionFlagKey(k) && typeof v === 'boolean') {
        flags[k] = v;
      }
    }
  }

  return { modules, flags };
}

/**
 * Calcula únicamente las excepciones respecto a la plantilla del rol.
 * Si todo coincide con la plantilla, ambos objetos vuelven vacíos (indica borrar la fila).
 */
export function computePermissionOverrides(
  role: UserRole,
  desiredModules: ModulePermissionsMap,
  desiredFlags: SensitiveFlagsMap,
  isOrgOwner = false,
  policies?: PolicyFlagsContext | null,
): {
  moduleOverrides: Partial<Record<UserPermissionModuleKey, ModuleAccessLevel>>;
  flagOverrides: Partial<Record<UserPermissionFlagKey, boolean>>;
  isEmpty: boolean;
} {
  const template = getRolePermissionsTemplate(role, isOrgOwner);
  const templateFlags = resolveTemplateFlagsWithPolicies(role, isOrgOwner, policies);
  const moduleOverrides: Partial<Record<UserPermissionModuleKey, ModuleAccessLevel>> = {};
  const flagOverrides: Partial<Record<UserPermissionFlagKey, boolean>> = {};

  for (const key of USER_PERMISSION_MODULES) {
    if (desiredModules[key] !== template.modules[key]) {
      moduleOverrides[key] = desiredModules[key];
    }
  }

  for (const key of USER_PERMISSION_FLAGS) {
    if (desiredFlags[key] !== templateFlags[key]) {
      flagOverrides[key] = desiredFlags[key];
    }
  }

  const isEmpty =
    Object.keys(moduleOverrides).length === 0 && Object.keys(flagOverrides).length === 0;

  return { moduleOverrides, flagOverrides, isEmpty };
}

/**
 * Calcula los interruptores efectivos de plantilla respetando las PosPolicies del negocio
 * cuando NO existe una excepción guardada para ese usuario (400b Ajuste #1).
 */
export function resolveTemplateFlagsWithPolicies(
  role: UserRole,
  isOrgOwner: boolean,
  policies?: PolicyFlagsContext | null,
): SensitiveFlagsMap {
  const base = getRolePermissionsTemplate(role, isOrgOwner).flags;
  if (!policies) {
    return base;
  }

  const next: SensitiveFlagsMap = { ...base };
  const isAdmin = isOrgOwner || role === UserRole.SUPERADMIN || role === UserRole.ENCARGADO;

  if (policies.discountsEnabled === false) {
    next.applyDiscounts = false;
  }

  const voidsAllowedByBiz = policies.voidsCompletedEnabled !== false;
  const returnsAllowedByBiz = policies.returnsEnabled !== false;
  if (!voidsAllowedByBiz && !returnsAllowedByBiz) {
    next.voidOrReturn = false;
  } else if (role === UserRole.CAJERO && !isAdmin) {
    const canVoidDirect = voidsAllowedByBiz && policies.voidsRequireApproval === false;
    const canReturnDirect = returnsAllowedByBiz && policies.returnsRequireApproval === false;
    next.voidOrReturn = canVoidDirect || canReturnDirect;
  }

  return next;
}

/**
 * Resolvedor puro con contexto completo (plantilla + excepciones crudas + efectivo).
 */
export function resolveUserPermissionsContextFromRow(params: {
  role: UserRole;
  isOrgOwner?: boolean;
  businessEnabled: boolean;
  row?: Pick<UserModulePermissionRowLike, 'moduleOverrides' | 'flagOverrides' | 'permissionsVersion'> | null;
  policies?: PolicyFlagsContext | null;
}): ResolvedUserPermissionsContext {
  const { role, isOrgOwner = false, businessEnabled, row, policies } = params;
  const template = getRolePermissionsTemplate(role, isOrgOwner);
  const policyAwareFlags = resolveTemplateFlagsWithPolicies(role, isOrgOwner, policies);

  if (!businessEnabled) {
    return {
      enabled: false,
      role,
      isOrgOwner,
      template,
      overrides: { modules: {}, flags: {} },
      hasAnyOverride: false,
      effective: {
        enabled: false,
        modules: { ...template.modules },
        flags: policyAwareFlags,
        overrides: { modules: {}, flags: {} },
        version: 0,
      },
    };
  }

  if (!isRoleCustomizableForPermissions(role, isOrgOwner) || !row) {
    return {
      enabled: true,
      role,
      isOrgOwner,
      template,
      overrides: { modules: {}, flags: {} },
      hasAnyOverride: false,
      effective: {
        enabled: true,
        modules: { ...template.modules },
        flags: policyAwareFlags,
        overrides: { modules: {}, flags: {} },
        version: 1,
      },
    };
  }

  const overrides = sanitizeStoredOverrides(row.moduleOverrides, row.flagOverrides);
  const modules: ModulePermissionsMap = { ...template.modules };
  const flags: SensitiveFlagsMap = { ...policyAwareFlags };

  for (const [k, v] of Object.entries(overrides.modules) as Array<[UserPermissionModuleKey, ModuleAccessLevel]>) {
    modules[k] = v;
  }
  for (const [k, v] of Object.entries(overrides.flags) as Array<[UserPermissionFlagKey, boolean]>) {
    flags[k] = v;
  }

  // Las políticas globales de apagado del negocio siguen mandando como techo
  if (policies) {
    if (policies.discountsEnabled === false) {
      flags.applyDiscounts = false;
    }
    if (policies.voidsCompletedEnabled === false && policies.returnsEnabled === false) {
      flags.voidOrReturn = false;
    }
  }

  const hasAnyOverride =
    Object.keys(overrides.modules).length > 0 || Object.keys(overrides.flags).length > 0;

  return {
    enabled: true,
    role,
    isOrgOwner,
    template,
    overrides,
    hasAnyOverride,
    effective: {
      enabled: true,
      modules,
      flags,
      overrides: {
        modules: { ...overrides.modules },
        flags: { ...overrides.flags },
      },
      version: Math.max(1, Number(row.permissionsVersion ?? 1)),
    },
  };
}

/**
 * Resolvedor puro único: plantilla por rol + excepciones → `{ enabled, modules, flags, version }`.
 * - Si `userPermissionsEnabled === false`: siempre devuelve la plantilla del rol con `enabled: false, version: 0`.
 * - Si el rol no es personalizable (v1) o es dueño del grupo / SUPERADMIN: ignora excepciones.
 * - Si no hay excepción guardada para un interruptor, respeta `PosPolicies` del negocio.
 */
export function resolveUserPermissionsFromRow(params: {
  role: UserRole;
  isOrgOwner?: boolean;
  businessEnabled: boolean;
  row?: Pick<UserModulePermissionRowLike, 'moduleOverrides' | 'flagOverrides' | 'permissionsVersion'> | null;
  policies?: PolicyFlagsContext | null;
}): ResolvedUserPermissions {
  return resolveUserPermissionsContextFromRow(params).effective;
}

/**
 * Helper único para visibilidad de costos, márgenes y utilidades (400b):
 * - Si `userPermissionsEnabled = true` y hay excepción explícita `viewCosts`: usa esa excepción.
 * - Si no hay excepción o el interruptor está apagado: idéntico a `!isCostHiddenRole(role)`.
 */
export function canUserViewCosts(
  userPermissions?: ResolvedUserPermissionsContext | null,
  role?: UserRole | string | null,
): boolean {
  if (userPermissions?.enabled && userPermissions.overrides.flags.viewCosts !== undefined) {
    return userPermissions.overrides.flags.viewCosts;
  }
  return !isCostHiddenRole(role);
}

/**
 * Resuelve permisos efectivos de un usuario para una sucursal leyendo BD (1-2 queries livianas).
 */
export async function resolveUserPermissions(
  prisma: PrismaService | Prisma.TransactionClient,
  params: {
    userId: string;
    role: UserRole;
    businessId?: string | null;
    isOrgOwner?: boolean;
    businessEnabled?: boolean;
    policies?: PolicyFlagsContext | null;
  },
): Promise<ResolvedUserPermissions> {
  const { userId, role, businessId, isOrgOwner = false, policies } = params;

  if (!businessId) {
    return resolveUserPermissionsFromRow({
      role,
      isOrgOwner,
      businessEnabled: false,
      row: null,
      policies,
    });
  }

  let businessEnabled = params.businessEnabled;
  if (businessEnabled === undefined) {
    const biz = await prisma.business.findUnique({
      where: { id: businessId },
      select: { userPermissionsEnabled: true },
    });
    businessEnabled = Boolean(biz?.userPermissionsEnabled);
  }

  let resolvedPolicies = policies;
  if (resolvedPolicies === undefined) {
    resolvedPolicies = await prisma.posPolicies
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
  }

  if (!businessEnabled || !isRoleCustomizableForPermissions(role, isOrgOwner)) {
    return resolveUserPermissionsFromRow({
      role,
      isOrgOwner,
      businessEnabled,
      row: null,
      policies: resolvedPolicies,
    });
  }

  const row = await prisma.userModulePermission.findUnique({
    where: {
      userId_businessId: {
        userId,
        businessId,
      },
    },
    select: {
      moduleOverrides: true,
      flagOverrides: true,
      permissionsVersion: true,
    },
  });

  return resolveUserPermissionsFromRow({
    role,
    isOrgOwner,
    businessEnabled,
    row,
    policies: resolvedPolicies,
  });
}

/**
 * Resuelve permisos efectivos en lote para varios usuarios de una misma sucursal (sin N+1).
 */
export async function resolveUsersPermissionsForBusiness(
  prisma: PrismaService | Prisma.TransactionClient,
  businessId: string,
  users: Array<{ id: string; role: UserRole; isOrgOwner?: boolean }>,
  businessEnabled?: boolean,
  policies?: PolicyFlagsContext | null,
): Promise<{
  enabled: boolean;
  byUserId: Map<string, ResolvedUserPermissions>;
  contextByUserId: Map<string, ResolvedUserPermissionsContext>;
}> {
  let enabled = businessEnabled;
  if (enabled === undefined) {
    const biz = await prisma.business.findUnique({
      where: { id: businessId },
      select: { userPermissionsEnabled: true },
    });
    enabled = Boolean(biz?.userPermissionsEnabled);
  }

  let resolvedPolicies = policies;
  if (resolvedPolicies === undefined) {
    resolvedPolicies = await prisma.posPolicies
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
  }

  const rowsByUserId = new Map<string, UserModulePermissionRowLike>();
  if (enabled && users.length > 0) {
    const rows = await prisma.userModulePermission.findMany({
      where: {
        businessId,
        userId: { in: users.map((u) => u.id) },
      },
      select: {
        userId: true,
        businessId: true,
        moduleOverrides: true,
        flagOverrides: true,
        permissionsVersion: true,
      },
    });
    for (const r of rows) {
      rowsByUserId.set(r.userId, r);
    }
  }

  const byUserId = new Map<string, ResolvedUserPermissions>();
  const contextByUserId = new Map<string, ResolvedUserPermissionsContext>();
  for (const u of users) {
    const ctx = resolveUserPermissionsContextFromRow({
      role: u.role,
      isOrgOwner: Boolean(u.isOrgOwner),
      businessEnabled: enabled,
      row: rowsByUserId.get(u.id) ?? null,
      policies: resolvedPolicies,
    });
    byUserId.set(u.id, ctx.effective);
    contextByUserId.set(u.id, ctx);
  }

  return { enabled, byUserId, contextByUserId };
}
