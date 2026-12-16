/**
 * Normaliza un número de factura de proveedor para detección de duplicados:
 * - trim, mayúsculas, sin espacios internos y sin ceros a la izquierda.
 * - Vacío, "S/N", "SN" y "S-N" devuelven null (nunca se consideran duplicados).
 */
export function normalizePurchaseInvoiceNumber(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const compact = String(raw).trim().toUpperCase().replace(/\s+/g, '');
  if (!compact || compact === 'S/N' || compact === 'SN' || compact === 'S-N') {
    return null;
  }
  const stripped = compact.replace(/^0+/, '');
  return stripped || '0';
}
