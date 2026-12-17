import {
  BadRequestException,
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import multer from 'multer';
import { Observable } from 'rxjs';
import {
  INVOICE_SCAN_MAX_FILE_BYTES,
  INVOICE_SCAN_MAX_FILES,
} from './invoice-file.util';

/**
 * 382a / 382n — Interceptor multipart en memoria exclusivo para POST /pos/purchases/scan-invoice.
 * Acepta el campo `file` (1 archivo, compatible hacia atrás) o `files` (hasta 6 archivos en orden).
 * Nunca escribe las imágenes/PDF a disco y convierte errores de Multer en HTTP 400 con código claro.
 */
@Injectable()
export class InvoiceScanFileInterceptor implements NestInterceptor {
  private readonly upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: INVOICE_SCAN_MAX_FILE_BYTES,
      files: INVOICE_SCAN_MAX_FILES + 1,
    },
  }).fields([
    { name: 'file', maxCount: 1 },
    { name: 'files', maxCount: INVOICE_SCAN_MAX_FILES },
  ]);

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
              code: 'INVOICE_FILE_TOO_LARGE',
              message:
                'El archivo supera el límite de 10 MB. Reducí su tamaño o subilo en partes.',
            }),
          );
        }

        if (
          err?.code === 'LIMIT_FILE_COUNT' ||
          (err?.code === 'LIMIT_UNEXPECTED_FILE' && err?.field === 'files')
        ) {
          return reject(
            new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'INVOICE_FILES_TOO_MANY',
              message: `Podés subir hasta ${INVOICE_SCAN_MAX_FILES} archivos por factura.`,
            }),
          );
        }

        if (err?.code === 'LIMIT_UNEXPECTED_FILE' && err?.field === 'file') {
          return reject(
            new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'INVOICE_FILE_INVALID',
              message:
                'El campo file solo admite un archivo. Para subir varios, usá el campo files.',
            }),
          );
        }

        return reject(
          new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVOICE_FILE_INVALID',
            message:
              'No se pudo recibir el archivo. Subí una foto (JPG, PNG, WEBP) o un archivo PDF.',
          }),
        );
      });
    });

    return next.handle();
  }
}
