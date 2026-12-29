import 'dotenv/config';
import * as Sentry from '@sentry/nestjs';
import { setupGlobalRedisSafety } from './common/utils/redis.util';
import { stripUrlQuery } from './common/utils/url-sanitize.util';

// 193: Proteger el proceso contra excepciones no capturadas de Redis
setupGlobalRedisSafety();

Sentry.init({
  dsn: process.env.SENTRY_DSN,
  environment: process.env.NODE_ENV || 'development',
  tracesSampleRate: process.env.NODE_ENV === 'production' ? 0.2 : 1.0,
  enableLogs: true,
  // Filtra eventos antes de enviarlos: no reportar como "error" los rechazos
  // esperados del negocio (400/403/404 lanzados a propósito por validaciones,
  // ej. caja cerrada, stock insuficiente, rol sin permiso). Sentry debe capturar
  // solo lo verdaderamente inesperado.
  beforeSend(event, hint) {
    const exception = hint?.originalException;
    if (
      exception &&
      typeof exception === 'object' &&
      'getStatus' in exception &&
      typeof (exception as any).getStatus === 'function'
    ) {
      const status = (exception as any).getStatus();
      if (status >= 400 && status < 500) {
        return null; // no enviar a Sentry — es un rechazo de negocio esperado
      }
    }

    // 457a: Quitar query strings de URLs y breadcrumbs para no filtrar datos personales (?q=...)
    if (event.request) {
      if (typeof event.request.url === 'string') {
        event.request.url = stripUrlQuery(event.request.url);
      }
      if ('query_string' in event.request) {
        delete event.request.query_string;
      }
    }
    if (Array.isArray(event.breadcrumbs)) {
      for (const bc of event.breadcrumbs) {
        if (bc?.data && typeof bc.data.url === 'string') {
          bc.data.url = stripUrlQuery(bc.data.url);
        }
      }
    }

    return event;
  },
});
