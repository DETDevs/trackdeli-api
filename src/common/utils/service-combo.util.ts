import { Prisma } from '@prisma/client';

export const SERVICE_KINDS = ['SERVICE', 'COMBO'] as const;
export type ServiceKind = (typeof SERVICE_KINDS)[number];

export const COMPONENTS_PRICING_MODES = ['INCLUDED', 'CHARGED'] as const;
export type ComponentsPricingMode = (typeof COMPONENTS_PRICING_MODES)[number];

export const COMBO_PRICING_MODES = ['FIXED', 'SUM'] as const;
export type ComboPricingMode = (typeof COMBO_PRICING_MODES)[number];

export function toCents(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100);
}

export function fromCents(cents: number): number {
  return Math.round(cents) / 100;
}

export interface ComponentPriceCostInput {
  quantity: any;
  componentProduct?: {
    price?: any;
    cost?: any;
  } | null;
  price?: any;
  cost?: any;
}

export interface ComponentsTotals {
  componentsCostCents: number;
  componentsPriceSumCents: number;
  componentsCost: number;
  componentsPriceSum: number;
}

/**
 * Calcula en centavos el costo total y la suma de precios base de los componentes.
 * Si no hay componentes, ambos son 0.
 */
export function computeComponentsTotals(
  components?: ComponentPriceCostInput[] | null,
): ComponentsTotals {
  if (!Array.isArray(components) || components.length === 0) {
    return {
      componentsCostCents: 0,
      componentsPriceSumCents: 0,
      componentsCost: 0,
      componentsPriceSum: 0,
    };
  }

  let costCents = 0;
  let priceSumCents = 0;

  for (const c of components) {
    const qty = Number(c?.quantity) || 0;
    if (qty <= 0) continue;
    const rawPrice = c.componentProduct !== undefined ? c.componentProduct?.price : c.price;
    const rawCost = c.componentProduct !== undefined ? c.componentProduct?.cost : c.cost;

    costCents += Math.round(qty * toCents(rawCost ?? 0));
    priceSumCents += Math.round(qty * toCents(rawPrice ?? 0));
  }

  return {
    componentsCostCents: costCents,
    componentsPriceSumCents: priceSumCents,
    componentsCost: fromCents(costCents),
    componentsPriceSum: fromCents(priceSumCents),
  };
}

/**
 * Calcula en centavos el precio final al cliente (fuente de verdad: pos_products.price).
 * - SERVICE / INCLUDED -> laborPrice
 * - SERVICE / CHARGED  -> laborPrice + componentsPriceSum
 * - COMBO   / FIXED    -> fixedPrice
 * - COMBO   / SUM      -> componentsPriceSum
 */
export function computeCustomerPriceCents(params: {
  serviceKind: ServiceKind;
  componentsPricing?: ComponentsPricingMode | null;
  comboPricingMode?: ComboPricingMode | null;
  laborPrice?: number | null;
  fixedPrice?: number | null;
  componentsPriceSumCents: number;
}): number {
  if (params.serviceKind === 'SERVICE') {
    const laborCents = toCents(params.laborPrice ?? params.fixedPrice ?? 0);
    if (params.componentsPricing === 'CHARGED') {
      return laborCents + params.componentsPriceSumCents;
    }
    return laborCents;
  }

  if (params.comboPricingMode === 'SUM') {
    return params.componentsPriceSumCents;
  }
  return toCents(params.fixedPrice ?? 0);
}

/**
 * Construye los campos de servicio/combo para respuestas del catálogo y snapshot.
 * Para roles sin costo (CAJERO / WAITER), omite componentsCost, estimatedProfit y belowCost.
 */
export function buildServiceComboResponseFields(
  product: any,
  options?: { hideCost?: boolean },
): Record<string, any> {
  const hideCost = Boolean(options?.hideCost);
  const rawKind = product?.serviceKind ?? null;
  const serviceKind: ServiceKind | null =
    rawKind === 'SERVICE' || rawKind === 'COMBO' ? rawKind : null;

  const componentsPricing: ComponentsPricingMode | null =
    serviceKind === 'SERVICE'
      ? product?.componentsPricing === 'CHARGED'
        ? 'CHARGED'
        : 'INCLUDED'
      : null;

  const comboPricingMode: ComboPricingMode | null =
    serviceKind === 'COMBO'
      ? product?.comboPricingMode === 'SUM'
        ? 'SUM'
        : 'FIXED'
      : null;

  const laborPrice: number | null =
    serviceKind === 'SERVICE'
      ? fromCents(
          toCents(product?.laborPrice !== null && product?.laborPrice !== undefined ? product.laborPrice : product?.price ?? 0),
        )
      : null;

  const rawComponents = Array.isArray(product?.recipeComponents)
    ? product.recipeComponents
    : Array.isArray(product?.components)
      ? product.components
      : [];

  const { componentsCostCents, componentsPriceSumCents, componentsCost, componentsPriceSum } =
    computeComponentsTotals(rawComponents);

  const customerPriceCents = toCents(product?.price ?? 0);
  const customerPrice = fromCents(customerPriceCents);

  const base: Record<string, any> = {
    serviceKind,
    componentsPricing,
    comboPricingMode,
    laborPrice,
    componentsPriceSum,
    customerPrice,
  };

  if (!hideCost) {
    let estimatedProfit: number | null = null;
    if (serviceKind !== null) {
      estimatedProfit = fromCents(customerPriceCents - componentsCostCents);
    } else if (product?.cost !== null && product?.cost !== undefined) {
      estimatedProfit = fromCents(customerPriceCents - toCents(product.cost));
    }

    const belowCost = Boolean(
      serviceKind !== null &&
        componentsCostCents > 0 &&
        customerPriceCents < componentsCostCents,
    );

    base.componentsCost = componentsCost;
    base.estimatedProfit = estimatedProfit;
    base.belowCost = belowCost;
  }

  return base;
}

/**
 * Recalcula pos_products.price (solo para SERVICE/CHARGED y COMBO/SUM) y pos_products.cost
 * de todos los padres que usan alguno de los componentProductIds indicados, dentro de la MISMA transacción.
 * - INCLUDED y FIXED nunca cambian su price.
 * - Recetas de restaurante (type='PRODUCT', serviceKind=NULL) no cambian su price.
 */
export async function recalculateDependentParentsForComponents(
  tx: Prisma.TransactionClient,
  businessId: string,
  componentProductIds: string[],
): Promise<string[]> {
  const uniqueCompIds = Array.from(new Set(componentProductIds.filter(Boolean)));
  if (uniqueCompIds.length === 0) return [];

  const links = await tx.productComponent.findMany({
    where: {
      businessId,
      componentProductId: { in: uniqueCompIds },
    },
    select: { parentProductId: true },
  });

  const parentIds = Array.from(new Set(links.map((l) => l.parentProductId)));
  if (parentIds.length === 0) return [];

  const parents = await tx.product.findMany({
    where: {
      businessId,
      id: { in: parentIds },
      serviceKind: { in: ['SERVICE', 'COMBO'] },
    },
    select: {
      id: true,
      price: true,
      cost: true,
      serviceKind: true,
      componentsPricing: true,
      comboPricingMode: true,
      laborPrice: true,
      recipeComponents: {
        select: {
          quantity: true,
          componentProduct: {
            select: { price: true, cost: true },
          },
        },
      },
    },
  });

  const updatedIds: string[] = [];

  for (const parent of parents) {
    const totals = computeComponentsTotals(parent.recipeComponents);
    const updateData: Record<string, any> = {};

    const nextCost = totals.componentsCost;
    if (toCents(parent.cost ?? 0) !== totals.componentsCostCents || parent.cost === null) {
      updateData.cost = nextCost;
    }

    if (parent.serviceKind === 'SERVICE' && parent.componentsPricing === 'CHARGED') {
      const nextPrice = fromCents(
        toCents(parent.laborPrice ?? 0) + totals.componentsPriceSumCents,
      );
      if (toCents(parent.price) !== toCents(nextPrice)) {
        updateData.price = nextPrice;
      }
    } else if (parent.serviceKind === 'COMBO' && parent.comboPricingMode === 'SUM') {
      const nextPrice = totals.componentsPriceSum;
      if (toCents(parent.price) !== toCents(nextPrice)) {
        updateData.price = nextPrice;
      }
    }

    if (Object.keys(updateData).length > 0) {
      await tx.product.update({
        where: { id: parent.id },
        data: updateData,
      });
      updatedIds.push(parent.id);
    }
  }

  return updatedIds;
}
