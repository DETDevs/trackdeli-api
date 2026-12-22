/**
 * 393b — Regla de redondeo hacia arriba para todo precio de venta SUGERIDO
 * (calculado desde costo y margen):
 * - Menor que C$5: redondea hacia arriba a la siguiente media córdoba (C$0.50).
 *   Ej.: 0.39 → 0.50, 3.198 → 3.50, 4.50 → 4.50.
 * - C$5 o más: redondea hacia arriba al córdoba entero.
 *   Ej.: 7.1045 → 8, 180.8695 → 181, 115.00 → 115 (nunca 116).
 *
 * Usa `.toFixed(6)` antes de `Math.ceil` para evitar artefactos de punto flotante
 * (ej. 100 * 1.15 = 114.99999999999999 → 115, no 116).
 *
 * No usar para precios escritos a mano por el usuario ni para costos, subtotales o IVA.
 */
export function roundUpSuggestedPrice(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  const safe = Number(value.toFixed(6));
  if (safe < 5) {
    return Math.ceil(Number((safe * 2).toFixed(6))) / 2;
  }
  return Math.ceil(safe);
}
