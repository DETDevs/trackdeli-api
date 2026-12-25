import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
} from '@nestjs/common';
import { PrismaService } from '../../../../prisma/prisma.service';
import { resolveBusinessId } from '../../pos.utils';
import { JwtPayload } from '../../../../common/types/jwt-payload.interface';
import { resolveAuthorizedMobileDevice } from '../../devices/mobile-device-access.util';

export interface MobileDeviceContext {
  id: string;
  deviceId: string;
  /** Sucursal donde está vinculado el teléfono (compatibilidad). */
  businessId: string;
  /** 413c — Sucursal donde está vinculado el teléfono en pos_devices (dueña del token push). */
  pairedBusinessId: string;
  /** 413c — Sucursal activa de la sesión JWT (usada por bandeja de avisos y permisos). */
  activeBusinessId: string;
  platform: string;
}

/**
 * 300a / 413c - Guard exclusivo para endpoints de la app móvil.
 * Valida que la petición provenga de un teléfono vinculado (en la sucursal activa o en otra
 * sucursal del mismo grupo) y deja request.mobileDevice con pairedBusinessId y activeBusinessId.
 */
@Injectable()
export class MobileDeviceGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const user: JwtPayload | undefined = request.user;

    if (!user) {
      throw new ForbiddenException('No autenticado.');
    }

    const rawPlatform =
      request.headers['x-client-platform'] || request.headers['X-Client-Platform'];
    const platform = (rawPlatform || '').toString().trim().toLowerCase();

    if (!platform.startsWith('mobile')) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'MOBILE_ONLY_ENDPOINT',
        message: 'Este recurso solo está disponible desde la aplicación móvil.',
      });
    }

    const deviceIdRaw =
      request.headers['x-device-id'] || request.headers['X-Device-Id'];
    const deviceSecretRaw =
      request.headers['x-device-secret'] || request.headers['X-Device-Secret'];

    const activeBusinessId = resolveBusinessId(user, request.query?.businessId);

    const resolved = await resolveAuthorizedMobileDevice(this.prisma, {
      activeBusinessId,
      deviceId: deviceIdRaw ? String(deviceIdRaw) : null,
      deviceSecret: deviceSecretRaw ? String(deviceSecretRaw) : null,
      platform,
    });

    request.mobileDevice = {
      id: resolved.id,
      deviceId: resolved.deviceId,
      businessId: resolved.pairedBusinessId,
      pairedBusinessId: resolved.pairedBusinessId,
      activeBusinessId: resolved.activeBusinessId,
      platform: resolved.platform,
    } as MobileDeviceContext;

    return true;
  }
}
