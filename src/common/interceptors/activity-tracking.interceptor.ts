import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import { Observable } from 'rxjs';
import { BusinessActivityService } from '../activity/business-activity.service';

/**
 * 383b — Interceptor global liviano de actividad por negocio y versión del desktop.
 * Corre después de JwtAuthGuard (solo peticiones autenticadas), excluye /health y /superadmin/*,
 * y dispara escrituras amortiguadas en memoria (ventana de 5 min) sin retrasar la respuesta.
 */
@Injectable()
export class ActivityTrackingInterceptor implements NestInterceptor {
  constructor(private readonly activityService: BusinessActivityService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    if (context.getType() !== 'http') {
      return next.handle();
    }

    try {
      const req = context.switchToHttp().getRequest();
      const rawPath = String(
        req?.path || req?.originalUrl?.split('?')[0] || req?.url?.split('?')[0] || '',
      )
        .toLowerCase()
        .replace(/^\/api\/v1/, '');

      if (
        rawPath === '/health' ||
        rawPath.startsWith('/health/') ||
        rawPath === '/superadmin' ||
        rawPath.startsWith('/superadmin/')
      ) {
        return next.handle();
      }

      const user = req?.user;
      const businessId =
        typeof user?.businessId === 'string' && user.businessId.trim()
          ? user.businessId.trim()
          : null;

      if (businessId) {
        this.activityService.touchBusinessActivity(businessId);

        const headers = req?.headers || {};
        const platform = String(
          headers['x-client-platform'] || headers['X-Client-Platform'] || '',
        )
          .trim()
          .toLowerCase();

        if (platform.startsWith('desktop-')) {
          const deviceId = String(
            headers['x-device-id'] || headers['X-Device-Id'] || '',
          ).trim();
          const appVersion = String(
            headers['x-client-version'] || headers['X-Client-Version'] || '',
          ).trim();

          if (deviceId && appVersion) {
            this.activityService.touchDesktopDevice({
              businessId,
              deviceId,
              appVersion,
              userId: typeof user?.sub === 'string' ? user.sub : null,
            });
          }
        }
      }
    } catch {
      // Nunca interrumpir ni retrasar una petición por el rastreo de actividad
    }

    return next.handle();
  }
}
