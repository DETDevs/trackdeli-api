import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { Observable, of, throwError } from 'rxjs';
import { catchError, concatMap } from 'rxjs/operators';
import { PrismaService } from '../../../prisma/prisma.service';
import * as crypto from 'crypto';

@Injectable()
export class IdempotencyInterceptor implements NestInterceptor {
  private readonly logger = new Logger(IdempotencyInterceptor.name);
  private readonly EXPIRATION_HOURS = 24;

  constructor(private readonly prisma: PrismaService) {}

  async intercept(context: ExecutionContext, next: CallHandler): Promise<Observable<any>> {
    const request = context.switchToHttp().getRequest();
    const rawKey =
      (request.headers['idempotency-key'] as string | undefined) ||
      (request.headers['x-client-request-id'] as string | undefined);
    const idempotencyKey = typeof rawKey === 'string' ? rawKey.trim() : '';

    // Si no hay llave (o viene vacía), simplemente procesa la solicitud
    if (!idempotencyKey) {
      return next.handle();
    }

    // Calculamos hash del body para evitar reutilización fraudulenta con cuerpos distintos
    const bodyString = JSON.stringify(request.body || {});
    const requestHash = crypto.createHash('sha256').update(bodyString).digest('hex');
    const businessId =
      request.body?.businessId ||
      request.query?.businessId ||
      request.user?.businessId ||
      request.user?.id;

    if (!businessId) {
      // Sin businessId no podemos particionar la idempotencia
      return next.handle();
    }

    const throwKeyReused = () => {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'IDEMPOTENCY_KEY_REUSED',
        message: {
          code: 'IDEMPOTENCY_KEY_REUSED',
          message: 'La Idempotency-Key ya fue usada con un body diferente.',
        },
      });
    };

    const throwConcurrentInProgress = () => {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'CONCURRENT_REQUEST_IN_PROGRESS',
        message: 'Una solicitud con la misma Idempotency-Key aún está en proceso.',
      });
    };

    try {
      // 1. Buscamos si ya existe
      const existingKey = await this.prisma.idempotencyKey.findUnique({
        where: {
          businessId_key: {
            businessId,
            key: idempotencyKey,
          },
        },
      });

      if (existingKey) {
        // Verificar expiración
        if (new Date() > existingKey.expiresAt) {
          // Si expiró, la borramos y seguimos como nueva
          await this.prisma.idempotencyKey.delete({ where: { id: existingKey.id } });
        } else {
          // Verificar Hash del body
          if (existingKey.requestHash !== requestHash) {
            throwKeyReused();
          }

          // Si statusCode === 0, hay una petición en curso con la misma clave
          let currentKey = existingKey;
          if (currentKey.statusCode === 0) {
            const completed = await this.waitForInFlightRequest(businessId, idempotencyKey);
            if (completed && completed.statusCode !== 0) {
              if (completed.requestHash !== requestHash) {
                throwKeyReused();
              }
              currentKey = completed;
            } else {
              throwConcurrentInProgress();
            }
          }

          // Retornar la respuesta cacheada
          this.logger.debug(`[Idempotency] Devolviendo respuesta cacheada para key: ${idempotencyKey}`);
          const res = context.switchToHttp().getResponse();
          res.status(currentKey.statusCode);
          return of(currentKey.responseBody);
        }
      }

      // 2. Si no existe, guardamos un registro preliminar (statusCode 0 significa en proceso)
      const expiresAt = new Date();
      expiresAt.setHours(expiresAt.getHours() + this.EXPIRATION_HOURS);

      const record = await this.prisma.idempotencyKey.create({
        data: {
          businessId,
          key: idempotencyKey,
          requestHash,
          statusCode: 0,
          responseBody: {},
          expiresAt,
        },
      });

      // 3. Procesar y guardar el resultado:
      // - catchError va ANTES de concatMap para que solo limpie la fila si falló la operación real.
      // - Si la operación salió bien pero falla el UPDATE en idempotency_keys, devolvemos el éxito,
      //   registramos el error y NO borramos la fila.
      return next.handle().pipe(
        catchError((err) => {
          this.prisma.idempotencyKey
            .delete({ where: { id: record.id } })
            .catch((deleteErr) =>
              this.logger.error(`Error limpiando idempotencia fallida: ${deleteErr.message}`),
            );
          return throwError(() => err);
        }),
        concatMap(async (responseBody) => {
          const res = context.switchToHttp().getResponse();
          try {
            await this.prisma.idempotencyKey.update({
              where: { id: record.id },
              data: {
                statusCode: res.statusCode,
                responseBody: responseBody ?? {},
              },
            });
          } catch (saveErr: any) {
            this.logger.error(
              `Error guardando idempotencia (key=${idempotencyKey}): ${saveErr?.message || saveErr}`,
            );
          }
          return responseBody;
        }),
      );
    } catch (e: any) {
      // Si hay ConflictException, lo propagamos
      if (e instanceof ConflictException) {
        return throwError(() => e);
      }
      // Concurrencia exacta: si otra petición insertó el registro preliminar al mismo milisegundo.
      // Ante la duda responder 409, NUNCA volver a ejecutar next.handle().
      if (e?.code === 'P2002') {
        const completed = await this.waitForInFlightRequest(businessId, idempotencyKey);
        if (completed && completed.statusCode !== 0) {
          if (completed.requestHash !== requestHash) {
            return throwError(
              () =>
                new ConflictException({
                  statusCode: 409,
                  error: 'Conflict',
                  code: 'IDEMPOTENCY_KEY_REUSED',
                  message: {
                    code: 'IDEMPOTENCY_KEY_REUSED',
                    message: 'La Idempotency-Key ya fue usada con un body diferente.',
                  },
                }),
            );
          }
          const res = context.switchToHttp().getResponse();
          res.status(completed.statusCode);
          return of(completed.responseBody);
        }
        return throwError(
          () =>
            new ConflictException({
              statusCode: 409,
              error: 'Conflict',
              code: 'CONCURRENT_REQUEST_IN_PROGRESS',
              message: 'Una solicitud con la misma Idempotency-Key aún está en proceso.',
            }),
        );
      }
      this.logger.error(`Error en idempotency interceptor: ${e.message}`);
      return next.handle();
    }
  }

  private async waitForInFlightRequest(businessId: string, key: string, maxWaitMs = 10000, intervalMs = 100) {
    const start = Date.now();
    while (Date.now() - start < maxWaitMs) {
      await new Promise((resolve) => setTimeout(resolve, intervalMs));
      const record = await this.prisma.idempotencyKey.findUnique({
        where: { businessId_key: { businessId, key } },
      });
      if (!record) return null;
      if (record.statusCode !== 0) return record;
    }
    return null;
  }
}
