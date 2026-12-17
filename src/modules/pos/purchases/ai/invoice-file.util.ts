import { BadRequestException } from '@nestjs/common';

export const INVOICE_SCAN_MAX_FILE_BYTES = 10 * 1024 * 1024; // 10 MB
export const INVOICE_SCAN_MAX_PDF_PAGES = 5;

export interface ValidatedInvoiceFile {
  buffer: Buffer;
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp' | 'application/pdf';
  detectedPages: number;
}

/**
 * Detecta el tipo real del archivo por sus magic bytes (no confía solo en la extensión).
 */
export function detectInvoiceMimeFromMagicBytes(
  buffer: Buffer,
): ValidatedInvoiceFile['mimeType'] | null {
  if (!buffer || buffer.length < 12) return null;

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WEBP: RIFF....WEBP
  if (
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return 'image/webp';
  }

  // PDF: %PDF-
  if (buffer.subarray(0, 5).toString('ascii') === '%PDF-') {
    return 'application/pdf';
  }

  return null;
}

/**
 * Cuenta páginas de un PDF en memoria como mejor esfuerzo (sin librerías externas).
 * Devuelve el número de páginas solo cuando logra leer el /Count del diccionario /Pages con certeza;
 * si la estructura está comprimida o es indeterminada, devuelve null para NO rechazar el archivo.
 */
export function estimatePdfPageCount(buffer: Buffer): number | null {
  try {
    const text = buffer.toString('latin1');

    // 1. Intentar localizar el /Catalog más reciente y seguir su referencia /Pages N 0 R
    const catalogRegex =
      /\/Type\s*\/Catalog\b[\s\S]{0,600}?\/Pages\s+(\d+)\s+\d+\s+R/g;
    let lastCatalogPagesObj: string | null = null;
    let catMatch: RegExpExecArray | null;
    while ((catMatch = catalogRegex.exec(text)) !== null) {
      lastCatalogPagesObj = catMatch[1];
    }

    if (lastCatalogPagesObj) {
      const objRegex = new RegExp(
        `(?:^|[\\r\\n\\s])${lastCatalogPagesObj}\\s+\\d+\\s+obj\\b([\\s\\S]{0,800}?)\\bendobj\\b`,
        'g',
      );
      let lastCount: number | null = null;
      let objMatch: RegExpExecArray | null;
      while ((objMatch = objRegex.exec(text)) !== null) {
        const countMatch = objMatch[1].match(/\/Count\s+(\d+)/);
        if (countMatch) {
          const parsed = parseInt(countMatch[1], 10);
          if (Number.isFinite(parsed) && parsed > 0) {
            lastCount = parsed;
          }
        }
      }
      if (lastCount !== null) {
        return lastCount;
      }
    }

    // 2. Respaldo: buscar diccionarios con /Type /Pages (nunca /Type /Page) y su /Count
    const pagesDictRegex = /<<([\s\S]{0,800}?\/Type\s*\/Pages(?![A-Za-z])[\s\S]{0,800}?)>>/g;
    let maxCount: number | null = null;
    let pMatch: RegExpExecArray | null;
    while ((pMatch = pagesDictRegex.exec(text)) !== null) {
      const countMatch = pMatch[1].match(/\/Count\s+(\d+)/);
      if (countMatch) {
        const parsed = parseInt(countMatch[1], 10);
        if (Number.isFinite(parsed) && parsed > 0) {
          if (maxCount === null || parsed > maxCount) {
            maxCount = parsed;
          }
        }
      }
    }

    return maxCount;
  } catch {
    return null;
  }
}

export function validateInvoiceFileBuffer(
  file: Express.Multer.File | undefined,
): ValidatedInvoiceFile {
  if (!file || !file.buffer || file.buffer.length === 0) {
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      code: 'INVOICE_FILE_REQUIRED',
      message: 'Debés subir una foto (JPG, PNG, WEBP) o un archivo PDF de la factura.',
    });
  }

  if (file.buffer.length > INVOICE_SCAN_MAX_FILE_BYTES) {
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      code: 'INVOICE_FILE_TOO_LARGE',
      message:
        'El archivo supera el límite de 10 MB. Reducí su tamaño o subilo en partes.',
    });
  }

  const detectedMime = detectInvoiceMimeFromMagicBytes(file.buffer);
  if (!detectedMime) {
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      code: 'INVOICE_FILE_UNSUPPORTED_TYPE',
      message:
        'Formato de archivo no permitido. Subí una imagen JPG, PNG, WEBP o un archivo PDF.',
    });
  }

  let detectedPages = 1;
  if (detectedMime === 'application/pdf') {
    const confidentPages = estimatePdfPageCount(file.buffer);
    if (confidentPages !== null && confidentPages > INVOICE_SCAN_MAX_PDF_PAGES) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVOICE_PDF_TOO_MANY_PAGES',
        message: `El PDF tiene ${confidentPages} páginas y el máximo permitido es ${INVOICE_SCAN_MAX_PDF_PAGES}. Dividilo en partes más pequeñas.`,
      });
    }
    if (confidentPages !== null) {
      detectedPages = confidentPages;
    }
  }

  return {
    buffer: file.buffer,
    mimeType: detectedMime,
    detectedPages,
  };
}
