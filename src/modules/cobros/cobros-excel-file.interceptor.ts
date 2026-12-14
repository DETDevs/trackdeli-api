import {
  BadRequestException,
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import multer from 'multer';
import { Observable } from 'rxjs';

export const COBROS_IMPORT_MAX_FILE_BYTES = 5 * 1024 * 1024; // 5 MB

/**
 * 365c — Interceptor multipart exclusivo para las rutas de importación de alumnos
 * de NEXOL Cobros. Limita a 5 MB en memoria y convierte LIMIT_FILE_SIZE en HTTP 400
 * con código COBROS_IMPORT_FILE_TOO_LARGE, sin tocar el módulo POS ni el filtro global.
 */
@Injectable()
export class CobrosExcelFileInterceptor implements NestInterceptor {
  private readonly upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: COBROS_IMPORT_MAX_FILE_BYTES,
      files: 1,
    },
  }).single('file');

  async intercept(
    context: ExecutionContext,
    next: CallHandler,
  ): Promise<Observable<any>> {
    const http = context.switchToHttp();
    const req = http.getRequest();
    const res = http.getResponse();

    await new Promise<void>((resolve, reject) => {
      this.upload(req, res, (err: any) => {
        if (!err) return resolve();

        if (err?.code === 'LIMIT_FILE_SIZE') {
          return reject(
            new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'COBROS_IMPORT_FILE_TOO_LARGE',
              message:
                'El archivo pesa más de 5 MB. Dejá solo la hoja de alumnos y volvé a intentarlo.',
            }),
          );
        }

        return reject(
          new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'COBROS_IMPORT_BAD_FILE',
            message:
              'No se pudo leer el archivo. Guardalo como Excel (.xlsx) y volvé a intentarlo.',
          }),
        );
      });
    });

    return next.handle();
  }
}
