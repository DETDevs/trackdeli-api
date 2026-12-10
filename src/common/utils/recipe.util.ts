/**
 * 356a — Utilidades compartidas para combos/recetas:
 * - Cálculo de `maxMakeable` (máximo armable según existencia disponible de componentes con trackStock)
 * - Snapshot `recipeBreakdown` guardado en pos_sale_items
 * - Lectura segura de `reservedComponents` en pos_presale_ticket_items
 */

export interface RecipeBreakdownEntry {
  componentProductId: string;
  name: string;
  unit: string;
  quantityPerUnit: number;
  totalQuantity: number;
}

export interface PresaleReservedComponentEntry {
  productId: string;
  quantityPerUnit: number;
  reservedQty: number;
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

/**
 * Calcula cuántas unidades completas de un producto combo/receta se pueden armar
 * con el stock actual de sus componentes que controlan inventario (`trackStock = true`).
 * Devuelve `null` si el producto no es receta o no tiene componentes con `trackStock = true`.
 */
export function computeMaxMakeable(
  product: {
    isRecipe?: boolean | null;
    recipeComponents?: Array<{
      quantity: any;
      componentProduct?: {
        trackStock?: boolean | null;
        stock?: any;
        reservedStock?: any;
      } | null;
    }> | null;
  } | null | undefined,
  subtractReserved: boolean,
): number | null {
  if (
    !product?.isRecipe ||
    !Array.isArray(product.recipeComponents) ||
    product.recipeComponents.length === 0
  ) {
    return null;
  }

  let minMakeable: number | null = null;
  for (const comp of product.recipeComponents) {
    const compProd = comp?.componentProduct;
    if (!compProd || compProd.trackStock !== true) continue;

    const stockNum = Number(compProd.stock ?? 0);
    const reservedNum = subtractReserved ? Number(compProd.reservedStock ?? 0) : 0;
    const available = Math.max(0, round3(stockNum - reservedNum));
    const qtyPerCombo = Number(comp.quantity);
    const makeable = qtyPerCombo > 0 ? Math.floor((available + 1e-9) / qtyPerCombo) : 0;

    minMakeable = minMakeable === null ? makeable : Math.min(minMakeable, makeable);
  }

  return minMakeable;
}

/**
 * Arma el snapshot de desglose de componentes consumidos al vender un combo/receta.
 * Devuelve `null` si el producto no es receta o no tiene componentes.
 */
export function buildRecipeBreakdown(
  product: {
    isRecipe?: boolean | null;
    recipeComponents?: Array<{
      componentProductId: string;
      quantity: any;
      componentProduct?: {
        id?: string;
        name: string;
        unit?: string | null;
      } | null;
    }> | null;
  } | null | undefined,
  soldBaseQty: number,
): RecipeBreakdownEntry[] | null {
  if (
    !product?.isRecipe ||
    !Array.isArray(product.recipeComponents) ||
    product.recipeComponents.length === 0
  ) {
    return null;
  }

  const breakdown: RecipeBreakdownEntry[] = [];
  for (const comp of product.recipeComponents) {
    const compProd = comp?.componentProduct;
    if (!compProd) continue;
    const quantityPerUnit = round3(Number(comp.quantity));
    const totalQuantity = round3(soldBaseQty * quantityPerUnit);
    breakdown.push({
      componentProductId: comp.componentProductId || compProd.id || '',
      name: compProd.name,
      unit: compProd.unit || 'UND',
      quantityPerUnit,
      totalQuantity,
    });
  }

  return breakdown.length > 0 ? breakdown : null;
}

/**
 * Parsea de forma segura el campo JSONB `reservedComponents` de un PresaleTicketItem.
 */
export function parsePresaleReservedComponents(
  raw: unknown,
): PresaleReservedComponentEntry[] {
  if (!Array.isArray(raw)) return [];
  const entries: PresaleReservedComponentEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const productId = typeof (item as any).productId === 'string' ? (item as any).productId.trim() : '';
    const quantityPerUnit = round3(Number((item as any).quantityPerUnit ?? 0));
    const reservedQty = round3(Number((item as any).reservedQty ?? 0));
    if (productId && Number.isFinite(reservedQty) && reservedQty > 0) {
      entries.push({
        productId,
        quantityPerUnit: Number.isFinite(quantityPerUnit) && quantityPerUnit > 0 ? quantityPerUnit : 0,
        reservedQty,
      });
    }
  }
  return entries;
}
