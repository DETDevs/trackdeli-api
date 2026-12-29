import {
  ExceptionFilter,
  Catch,
  ArgumentsHost,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import * as Sentry from '@sentry/nestjs';
import { isRetryableInvoiceAiErrorCode } from '../../modules/pos/purchases/ai/invoice-reader.interface';
import { stripUrlQuery } from '../utils/url-sanitize.util';

/**
 * 383b — Construye etiquetas seguras para Sentry a partir del request HTTP.
 * Nunca incluye correos, nombres de personas, claves, tokens ni body.
 */
export function buildSentryErrorTags(request: any): Record<string, string> {
  const user = request?.user;
  const headers = request?.headers || {};

  const businessId =
    typeof user?.businessId === 'string' && user.businessId.trim()
      ? user.businessId.trim()
      : 'none';
  const userRole =
    typeof user?.role === 'string' && user.role.trim()
      ? user.role.trim()
      : 'anon';

  const platform =
    String(headers['x-client-platform'] || headers['X-Client-Platform'] || '')
      .trim()
      .toLowerCase()
      .slice(0, 50) || 'unknown';
  const appVersion =
    String(headers['x-client-version'] || headers['X-Client-Version'] || '')
      .trim()
      .slice(0, 50) || 'unknown';

  let route = 'unknown';
  if (request?.route?.path) {
    const base = typeof request.baseUrl === 'string' ? request.baseUrl : '';
    route = `${base}${request.route.path}`;
  } else if (typeof request?.originalUrl === 'string' || typeof request?.url === 'string') {
    route = stripUrlQuery(request.originalUrl || request.url) || 'unknown';
  }

  return {
    businessId,
    userRole,
    platform,
    appVersion,
    route: route.slice(0, 150),
  };
}

@Catch()
export class AllExceptionsFilter implements ExceptionFilter {
  private readonly logger = new Logger('ExceptionFilter');

  private redactSensitive(value: any, depth = 0): any {
    if (value === null || value === undefined || typeof value !== 'object' || depth > 5) {
      return value;
    }
    if (Array.isArray(value)) {
      return value.map((item) => this.redactSensitive(item, depth + 1));
    }
    const sanitized: Record<string, any> = {};
    for (const key of Object.keys(value)) {
      const lower = key.toLowerCase();
      if (
        lower === 'pin' ||
        lower.endsWith('pin') ||
        lower.includes('password') ||
        lower.includes('secret') ||
        lower.includes('token') ||
        lower.includes('verifier') ||
        lower === 'authorization'
      ) {
        sanitized[key] = '[REDACTED]';
      } else {
        sanitized[key] = this.redactSensitive(value[key], depth + 1);
      }
    }
    return sanitized;
  }

  catch(exception: unknown, host: ArgumentsHost) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse();
    const request = ctx.getRequest();

    const userId = request.user?.sub ?? 'anon';
    const bodyStr = request.body ? JSON.stringify(this.redactSensitive(request.body)) : '{}';

    let status: number;
    let message: any;
    let technicalLogDetail: string | null = null;

    if (exception instanceof HttpException) {
      status = exception.getStatus();
      message = exception.getResponse();
    } else if (exception instanceof Prisma.PrismaClientKnownRequestError) {
      technicalLogDetail = `Prisma ${exception.code} meta=${JSON.stringify(exception.meta ?? {})} | ${exception.message}`;
      if (exception.code === 'P2002') {
        status = HttpStatus.CONFLICT;
        message = {
          error: 'Conflict',
          code: 'DUPLICATE',
          message: 'Ya existe un registro con ese dato.',
        };
      } else if (exception.code === 'P2003') {
        status = HttpStatus.BAD_REQUEST;
        message = {
          error: 'Bad Request',
          code: 'RELATED_NOT_FOUND',
          message: 'Uno de los datos relacionados ya no existe.',
        };
      } else if (exception.code === 'P2025') {
        status = HttpStatus.NOT_FOUND;
        message = {
          error: 'Not Found',
          code: 'NOT_FOUND',
          message: 'No se encontró el registro.',
        };
      } else {
        status = HttpStatus.INTERNAL_SERVER_ERROR;
        message = {
          error: 'Internal Server Error',
          code: 'UNKNOWN_ERROR',
          message: 'Ocurrió un error inesperado. Intentá de nuevo.',
        };
      }
    } else {
      status = HttpStatus.INTERNAL_SERVER_ERROR;
      message = {
        error: 'Internal Server Error',
        code: 'UNKNOWN_ERROR',
        message: 'Ocurrió un error inesperado. Intentá de nuevo.',
      };
    }

    const isObject = typeof message === 'object' && message !== null;
    const msgObj = isObject ? (message as Record<string, any>) : {};
    const errCode = typeof msgObj.code === 'string' ? msgObj.code : null;

    const safeLogUrl = stripUrlQuery(request.url || request.originalUrl);

    if (status >= 500) {
      const sentryTags = buildSentryErrorTags(request);
      // 383b: Enviar exactamente un evento a Sentry solo para 5xx / excepciones no HTTP.
      // Sin SENTRY_DSN configurado, no se envía nada.
      if (process.env.SENTRY_DSN?.trim() && Sentry.getClient()) {
        Sentry.withScope((scope) => {
          scope.setTags(sentryTags);
          // 382k: Agrupar errores de lectura de facturas con IA por código y marcar como warning
          // solo los transitorios reintentables; configuración/modelo retirado quedan en error.
          if (errCode && errCode.startsWith('INVOICE_AI_')) {
            scope.setFingerprint(['invoice-ai', errCode]);
            scope.setLevel(isRetryableInvoiceAiErrorCode(errCode) ? 'warning' : 'error');
          }
          Sentry.captureException(exception);
        });
      }

      this.logger.error(
        `${request.method} ${safeLogUrl} → ${status} | businessId=${sentryTags.businessId} | userRole=${sentryTags.userRole} | body=${bodyStr} | userId=${userId}${technicalLogDetail ? ` | ${technicalLogDetail}` : ''}`,
        exception instanceof Error ? exception.stack : String(exception)
      );
    } else if (status >= 400) {
      this.logger.warn(
        `${request.method} ${safeLogUrl} → ${status} | err=${JSON.stringify(
          message
        )} | userId=${userId} | body=${bodyStr}${technicalLogDetail ? ` | detail=${technicalLogDetail}` : ''}`
      );
    }

    let finalMessage = msgObj.message ?? message;
    if (status === 403 && (finalMessage === 'Forbidden resource' || (typeof finalMessage === 'string' && finalMessage.includes('Forbidden resource')))) {
      const url = request.url || '';
      if (url.includes('/groups')) {
        finalMessage = 'Solo el encargado puede eliminar una empresa cliente';
      } else if (url.includes('/statements') && url.includes('/cancel')) {
        finalMessage = 'Solo el encargado puede anular un estado de cuenta';
      } else if (url.includes('/force-close')) {
        finalMessage = 'Solo el encargado puede forzar el cierre de turno de otro usuario';
      } else {
        finalMessage = 'Solo el encargado o administrador puede realizar esta acción';
      }
      if (isObject && msgObj.message) {
        msgObj.message = finalMessage;
      }
    }

    response.status(status).json({
      statusCode: status,
      ...msgObj,
      message: finalMessage,
      timestamp: new Date().toISOString(),
      path: request.url,
    });
  }
}

