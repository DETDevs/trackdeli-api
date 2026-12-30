import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { BusinessProductType, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { BusinessProductsService } from '../../business-products/business-products.service';
import { resolveAuthorizedMobileDevice } from '../devices/mobile-device-access.util';
import { shouldWriteMobileDeviceLastSeen } from '../../../common/activity/business-activity.service';

/**
 * 320a — Guard del módulo de preventa (/pos/preventa/*).
 * - Sin WebBillingGuard: los celulares de vendedores nunca consumen cupo de navegadores.
 * - PREVENTA inactivo o vencido:
 *     - PREVENTISTA: 403 PREVENTA_INACTIVE en cualquier método (GET incluido).
 *     - ENCARGADO / SUPERADMIN: solo lectura (GET pasa; POST/PATCH/PUT/DELETE -> 403 PREVENTA_INACTIVE).
 */
@Injectable()
export class PreventaGuard implements CanActivate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly businessProductsService: BusinessProductsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const user = request.user;

    if (!user) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'NOT_AUTHENTICATED',
        message: 'Debes iniciar sesión para continuar.',
      });
    }

    const allowedRoles: UserRole[] = [
      UserRole.PREVENTISTA,
      UserRole.CAJERO,
      UserRole.ENCARGADO,
      UserRole.SUPERADMIN,
    ];
    if (!allowedRoles.includes(user.role)) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'PREVENTA_ROLE_FORBIDDEN',
        message: 'Tu rol no tiene acceso al módulo de preventa.',
      });
    }

    const businessId =
      user.role === UserRole.SUPERADMIN
        ? request.query?.businessId || user.businessId
        : user.businessId;

    if (!businessId) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'NO_BUSINESS',
        message: 'No tenés un negocio asociado.',
      });
    }

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true, isActive: true },
    });

    if (!business?.isActive) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'BUSINESS_INACTIVE',
        message: 'El negocio está inactivo.',
      });
    }

    const isPreventaActive = await this.businessProductsService.isActive(
      businessId,
      BusinessProductType.PREVENTA,
    );

    if (!isPreventaActive) {
      if (user.role === UserRole.PREVENTISTA || user.role === UserRole.CAJERO) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'PREVENTA_INACTIVE',
          message: 'El módulo de preventa no está activo en este negocio. Hablá con tu encargado.',
        });
      }

      // Solo permitir lectura (GET) al encargado/superadmin si el negocio tuvo PREVENTA activado alguna vez
      // (vencido o desactivado). Si nunca tuvo PREVENTA, todo /pos/preventa/* devuelve 403.
      const sub = await this.prisma.businessProductSubscription.findUnique({
        where: {
          businessId_productType: {
            businessId,
            productType: BusinessProductType.PREVENTA,
          },
        },
        select: { activatedAt: true },
      });

      const method = (request.method || 'GET').toUpperCase();
      if (!sub?.activatedAt || (method !== 'GET' && method !== 'HEAD')) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'PREVENTA_INACTIVE',
          message: !sub?.activatedAt
            ? 'El módulo de preventa no está activo en este negocio.'
            : 'El módulo de preventa está inactivo o vencido. Solo tenés acceso de lectura.',
        });
      }
    }

    // 469a: Solo cuando X-Client-Platform empieza con "mobile":
    // - PREVENTISTA exige teléfono activo de scope PREVENTA (sin tocar la preventa web).
    // - Roles POS (CAJERO, ENCARGADO) desde un teléfono PREVENTA son rechazados con MOBILE_DEVICE_PREVENTA_ONLY.
    const rawPlatform =
      request.headers?.['x-client-platform'] || request.headers?.['X-Client-Platform'];
    const platform = String(rawPlatform || '').trim().toLowerCase();
    if (platform.startsWith('mobile')) {
      const deviceIdRaw =
        request.headers?.['x-device-id'] || request.headers?.['X-Device-Id'];
      const deviceSecretRaw =
        request.headers?.['x-device-secret'] || request.headers?.['X-Device-Secret'];

      if (user.role === UserRole.PREVENTISTA) {
        const resolvedMobile = await resolveAuthorizedMobileDevice(this.prisma, {
          activeBusinessId: businessId,
          deviceId: deviceIdRaw ? String(deviceIdRaw) : null,
          deviceSecret: deviceSecretRaw ? String(deviceSecretRaw) : null,
          platform,
          expectedScope: 'PREVENTA',
        });

        if (shouldWriteMobileDeviceLastSeen(resolvedMobile.id, user.sub)) {
          this.prisma
            .$executeRaw`UPDATE "pos_devices" SET "lastSeenAt" = NOW(), "lastUserId" = ${user.sub} WHERE "id" = ${resolvedMobile.id}`
            .catch(() => {});
        }
      } else if (user.role !== UserRole.SUPERADMIN) {
        await resolveAuthorizedMobileDevice(this.prisma, {
          activeBusinessId: businessId,
          deviceId: deviceIdRaw ? String(deviceIdRaw) : null,
          deviceSecret: deviceSecretRaw ? String(deviceSecretRaw) : null,
          platform,
          expectedScope: 'POS',
        });
      }
    }

    return true;
  }
}
