import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { UserRole } from '@prisma/client';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import {
  PERMISSION_REQUIREMENT_KEY,
  PermissionRequirement,
} from '../decorators/require-permission.decorator';
import { JwtPayload } from '../types/jwt-payload.interface';
import {
  isRoleCustomizableForPermissions,
  MODULE_LEVEL_RANK,
  ResolvedUserPermissionsContext,
} from '../utils/user-permissions.util';
import { UserPermissionsCacheService } from '../permissions/user-permissions-cache.service';

export type PermissionDecision = 'PASSTHROUGH' | 'GRANT_ELEVATED' | 'DENY';

/**
 * 400b — Evaluación pura del guard (Regla #1):
 * - Sin excepción guardada aplicable: PASSTHROUGH (deciden RolesGuard, PosGuard, etc. igual que hoy).
 * - Solo DENY cuando una excepción guardada baja el acceso (o falta una bandera requerida).
 * - Solo GRANT_ELEVATED (`modulePermissionGranted = true`) cuando una excepción guardada
 *   sube el acceso por encima de la plantilla del rol. Nunca por plantilla sola ni por anyOf de plantilla.
 */
export function evaluateModulePermissionRequirement(
  req: PermissionRequirement,
  ctx: ResolvedUserPermissionsContext,
  userRole: UserRole,
): PermissionDecision {
  if (req.bypass || !ctx.enabled) {
    return 'PASSTHROUGH';
  }

  const anyOf = req.anyOf ?? [];
  const relevantModuleOverride = anyOf.some(
    (opt) => ctx.overrides.modules[opt.module] !== undefined,
  );
  const relevantFlagOverride = Boolean(
    req.requireFlag && ctx.overrides.flags[req.requireFlag] !== undefined,
  );

  // Regla base #1: si ninguna excepción guardada toca este endpoint, no intervenir.
  if (!relevantModuleOverride && !relevantFlagOverride) {
    return 'PASSTHROUGH';
  }

  // Bandera delicada obligatoria (ej. viewCosts en reportes de utilidad/valuación)
  if (req.requireFlag && !ctx.effective.flags[req.requireFlag]) {
    return 'DENY';
  }

  if (anyOf.length > 0) {
    const applicableOpts = anyOf.filter(
      (opt) => !opt.allowRoles || opt.allowRoles.includes(userRole),
    );
    const satisfiedOpts = applicableOpts.filter(
      (opt) =>
        MODULE_LEVEL_RANK[ctx.effective.modules[opt.module]] >= MODULE_LEVEL_RANK[opt.level],
    );

    if (satisfiedOpts.length === 0) {
      return 'DENY';
    }

    // 457a: Rutas marcadas con noRoleBypass nunca elevan permisos por encima de @Roles
    // (siguen pudiendo denegar con DENY si un rol autorizado fue restringido por excepción).
    if (req.noRoleBypass) {
      return 'PASSTHROUGH';
    }

    const elevatedByModule = satisfiedOpts.some(
      (opt) =>
        ctx.overrides.modules[opt.module] !== undefined &&
        MODULE_LEVEL_RANK[ctx.template.modules[opt.module]] < MODULE_LEVEL_RANK[opt.level],
    );
    const elevatedByFlag = Boolean(
      req.requireFlag &&
        ctx.overrides.flags[req.requireFlag] === true &&
        !ctx.template.flags[req.requireFlag],
    );
    const moduleAlreadyInTemplate = applicableOpts.some(
      (opt) =>
        MODULE_LEVEL_RANK[ctx.template.modules[opt.module]] >= MODULE_LEVEL_RANK[opt.level],
    );

    if (elevatedByModule || (elevatedByFlag && moduleAlreadyInTemplate)) {
      return 'GRANT_ELEVATED';
    }

    return 'PASSTHROUGH';
  }

  // Solo requireFlag sin anyOf
  if (
    !req.noRoleBypass &&
    req.requireFlag &&
    ctx.overrides.flags[req.requireFlag] === true &&
    !ctx.template.flags[req.requireFlag]
  ) {
    return 'GRANT_ELEVATED';
  }

  return 'PASSTHROUGH';
}

@Injectable()
export class ModulePermissionsGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly permissionsCache: UserPermissionsCacheService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const requirement = this.reflector.getAllAndOverride<PermissionRequirement>(
      PERMISSION_REQUIREMENT_KEY,
      [context.getHandler(), context.getClass()],
    );
    if (!requirement) {
      return true;
    }

    const request = context.switchToHttp().getRequest();
    const user: JwtPayload | undefined = request.user;
    if (!user) {
      return true;
    }

    const isOrgOwner = Boolean(user.isOrgOwner);
    if (!isRoleCustomizableForPermissions(user.role, isOrgOwner)) {
      return true;
    }

    const businessId = user.businessId;
    if (!businessId) {
      return true;
    }

    const ctx = await this.permissionsCache.resolveForRequest({
      businessId,
      userId: user.sub,
      role: user.role,
      isOrgOwner,
    });

    // Con el interruptor apagado no hace nada
    if (!ctx.enabled) {
      return true;
    }

    // Adjuntar contexto resuelto para que los servicios (costos, anular, descuentos, etc.) lo usen sin re-consultar BD
    request.userPermissions = ctx;

    if (requirement.bypass) {
      return true;
    }

    const decision = evaluateModulePermissionRequirement(requirement, ctx, user.role);
    if (decision === 'DENY') {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'MODULE_PERMISSION_DENIED',
        message: 'No tenés permiso para hacer esto.',
      });
    }

    if (decision === 'GRANT_ELEVATED') {
      request.modulePermissionGranted = true;
    }

    return true;
  }
}
