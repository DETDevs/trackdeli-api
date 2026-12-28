export const STOCK_MOVEMENT_TYPE_LABELS: Record<string, string> = {
  COMPRA: 'Compra',
  PURCHASE: 'Compra',
  CORRECCION_COMPRA: 'Corrección de compra',
  VENTA: 'Venta',
  AJUSTE: 'Ajuste',
  DEVOLUCION: 'Devolución',
  PERDIDA: 'Pérdida',
  TRASLADO: 'Traslado',
  INITIAL: 'Stock inicial',
  REGULARIZACION: 'Regularización',
  GARANTIA: 'Garantía',
  REPOSICION_GARANTIA: 'Reposición de garantía',
  DEVOLUCION_PROVEEDOR: 'Devolución a proveedor',
};

export function getStockMovementTypeLabel(type: string | null | undefined): string {
  if (!type) return '';
  return STOCK_MOVEMENT_TYPE_LABELS[type] ?? type;
}
