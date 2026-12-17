import { Injectable, Logger } from '@nestjs/common';
import {
  InvoiceFileInput,
  InvoiceReader,
  InvoiceReaderError,
  InvoiceReaderOutput,
} from './invoice-reader.interface';

/**
 * 382a — Estructura preparada para conectar Claude (Anthropic) vía fetch REST
 * en una fase futura cambiando INVOICE_AI_PROVIDER=claude, sin tocar el resto del flujo.
 */
@Injectable()
export class ClaudeInvoiceReader implements InvoiceReader {
  readonly providerName = 'claude';
  private readonly logger = new Logger(ClaudeInvoiceReader.name);

  async read(_files: InvoiceFileInput[]): Promise<InvoiceReaderOutput> {
    const model =
      (process.env.INVOICE_AI_MODEL_CLAUDE || '').trim() || 'claude-sonnet-4';
    const apiKey = (process.env.ANTHROPIC_API_KEY || '').trim();

    if (!apiKey) {
      this.logger.warn(
        '[ClaudeInvoiceReader] Falta la clave de API configurada para el proveedor Claude.',
      );
      throw new InvoiceReaderError({
        httpStatus: 503,
        code: 'INVOICE_AI_NOT_CONFIGURED',
        publicMessage:
          'El servicio de lectura de facturas con IA no está configurado en este momento. Podés registrar la compra a mano.',
        provider: this.providerName,
        model,
        attempts: 0,
        providerStatus: null,
        providerMessage: null,
        shouldLogScan: true,
      });
    }

    throw new InvoiceReaderError({
      httpStatus: 503,
      code: 'INVOICE_AI_UNAVAILABLE',
      publicMessage:
        'No se pudo leer la factura en este momento. Podés registrar la compra a mano.',
      provider: this.providerName,
      model,
      attempts: 0,
      providerStatus: null,
      providerMessage: 'PROVIDER_NOT_ENABLED',
      shouldLogScan: true,
    });
  }
}
