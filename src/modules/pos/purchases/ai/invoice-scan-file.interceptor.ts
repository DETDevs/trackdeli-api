import {
  BadRequestException,
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common';
import multer from 'multer';
import { Observable } from 'rxjs';
import { INVOICE_SCAN_MAX_FILE_BYTES } from './invoice-file.util';

/**
 * 382a — Interceptor multipart en memoria exclusivo para POST /pos/purchases/scan-invoice.
 * Nunca escribe la factura a disco y convierte LIMIT_FILE_SIZE en HTTP 400 con código claro.
 */
@Injectable()
export class InvoiceScanFileInterceptor implements NestInterceptor {
  private readonly upload = multer({
    storage: multer.memoryStorage(),
    limits: {
      fileSize: INVOICE_SCAN_MAX_FILE_BYTES,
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
              code: 'INVOICE_FILE_TOO_LARGE',
              message:
                'El archivo supera el límite de 10 MB. Reducí su tamaño o subilo en partes.',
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
