import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { BusinessProductType, PosPaymentMethod, Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { BusinessProductsService } from '../../business-products/business-products.service';
import { PushService } from '../push/push.service';
import { PushCategory } from '../push/push.constants';
import { SalesService } from '../sales/sales.service';
import { AuditService } from '../audit/audit.service';
import {
  isWebClientPlatform,
  NON_WEB_REGISTER_SOURCE_WHERE,
} from '../cash-register/cash-register-platform.util';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { PreventaCustomersService } from './preventa-customers.service';
import { formatBreakdownLabel } from './preventa-unit.util';
import {
  BatchPreorderIdsDto,
  CancelPreorderDto,
  CreatePreorderDto,
  DeliverPreorderDto,
  NotDeliveredPreorderDto,
  PreorderItemInputDto,
  ShortagePreorderDto,
  UpdatePreorderDto,
} from './dto/preventa-order.dto';

const MANAGUA_TZ = 'America/Managua';

function getManaguaTodayYmd(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: MANAGUA_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function addDaysToYmd(ymd: string, days: number): string {
  const [y, m, d] = ymd.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

function isValidYmd(ymd: string): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

interface ResolvedOrderLine {
  productId: string;
  presentationId: string | null;
  productNameSnapshot: string;
  unitNameSnapshot: string;
  unitsPerPresentation: number;
  orderedQty: number;
  preparedQty: number;
  reservedBaseQty: number;
  unitPrice: number;
  priceTierApplied: 'RETAIL' | 'WHOLESALE';
  lineTotal: number;
  trackStock: boolean;
}

@Injectable()
export class PreventaOrdersService {
  private readonly logger = new Logger(PreventaOrdersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly businessProductsService: BusinessProductsService,
    private readonly customersService: PreventaCustomersService,
    private readonly pushService: PushService,
    private readonly salesService: SalesService,
    private readonly auditService: AuditService,
  ) { }

  private formatAuditOrderItem(it: any) {
    return {
      itemId: it.id,
      productId: it.productId,
      presentationId: it.presentationId ?? null,
      productName: it.productNameSnapshot,
      unitName: it.unitNameSnapshot,
      orderedQty: Number(it.orderedQty),
      preparedQty: Number(it.preparedQty),
      bonusQty: Number(it.bonusQty || 0),
      deliveredQty: it.deliveredQty != null ? Number(it.deliveredQty) : null,
      deliveredBonusQty:
        it.deliveredBonusQty != null ? Number(it.deliveredBonusQty) : null,
      unitPrice: Number(it.unitPrice),
      lineTotal: Number(it.lineTotal),
    };
  }

  private async allocateNextOrderNumber(
    tx: Prisma.TransactionClient,
    businessId: string,
    prefix: string,
  ): Promise<string> {
    const cleanPrefix = (prefix || 'PV').trim().toUpperCase() || 'PV';
    const rows = await tx.$queryRaw<Array<{ lastNumber: number }>>`
      INSERT INTO "pos_preorder_counters" ("businessId", "lastNumber")
      VALUES (${businessId}, 1)
      ON CONFLICT ("businessId")
      DO UPDATE SET "lastNumber" = "pos_preorder_counters"."lastNumber" + 1
      RETURNING "lastNumber"
    `;
    const nextNum = Number(rows[0]?.lastNumber || 1);
    return `${cleanPrefix}-${String(nextNum).padStart(4, '0')}`;
  }

  private assertExpectedUpdatedAt(
    expectedUpdatedAt: string | undefined,
    actualUpdatedAt: Date,
  ): void {
    const clean = expectedUpdatedAt?.trim();
    if (!clean) return;
    const parsed = new Date(clean);
    if (Number.isNaN(parsed.getTime())) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_EXPECTED_UPDATED_AT',
        message: 'La versión del pedido (expectedUpdatedAt) no es una fecha válida.',
      });
    }
    if (Math.abs(parsed.getTime() - actualUpdatedAt.getTime()) > 1) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'PREORDER_CONCURRENT_MODIFICATION',
        message:
          'El pedido fue modificado por otro usuario. Actualizá la vista antes de guardar los cambios.',
      });
    }
  }

  private async loadShortageUserNamesMap(
    db: PrismaService | Prisma.TransactionClient,
    orders: Array<{ items?: Array<{ shortageByUserId?: string | null }> }>,
  ): Promise<Map<string, string>> {
    const ids = new Set<string>();
    for (const order of orders) {
      for (const it of order.items || []) {
        if (it.shortageByUserId) ids.add(it.shortageByUserId);
      }
    }
    if (ids.size === 0) return new Map();

    const users = await db.user.findMany({
      where: { id: { in: Array.from(ids) } },
      select: { id: true, name: true, email: true },
    });
    return new Map(users.map((u) => [u.id, (u.name || u.email || 'Usuario').trim()]));
  }

  private computeOrderAdjustmentMeta(
    items: Array<{
      orderedQty: any;
      preparedQty: any;
      bonusQty?: any;
      shortageByUserId?: string | null;
      shortageAt?: Date | null;
    }>,
    userNamesMap: Map<string, string>,
  ): {
    hasAdjustments: boolean;
    shortageAt: Date | null;
    shortageByName: string | null;
  } {
    let hasAdjustments = false;
    let latestAt: Date | null = null;
    let latestUserId: string | null = null;

    for (const it of items) {
      const ord = round3(Number(it.orderedQty));
      const prep = round3(Number(it.preparedQty));
      const bonus = round3(Number(it.bonusQty || 0));
      if (ord !== prep || bonus > 0 || it.shortageAt != null) {
        hasAdjustments = true;
      }
      if (it.shortageAt) {
        const dt = it.shortageAt instanceof Date ? it.shortageAt : new Date(it.shortageAt);
        if (!Number.isNaN(dt.getTime()) && (!latestAt || dt.getTime() > latestAt.getTime())) {
          latestAt = dt;
          latestUserId = it.shortageByUserId ?? null;
        }
      }
    }

    return {
      hasAdjustments,
      shortageAt: latestAt,
      shortageByName: latestUserId ? (userNamesMap.get(latestUserId) ?? null) : null,
    };
  }

  private formatOrder(
    order: any,
    extra?: {
      warnings?: any[];
      idempotentReplay?: boolean;
      shortageUserNames?: Map<string, string>;
      shareLinkInvalidated?: boolean;
    },
  ) {
    const userNamesMap = new Map<string, string>(extra?.shortageUserNames || []);
    if (Array.isArray(order.events)) {
      for (const ev of order.events) {
        if (ev?.actorId && ev?.actorName && !userNamesMap.has(ev.actorId)) {
          userNamesMap.set(ev.actorId, ev.actorName);
        }
      }
    }
    const adjMeta = this.computeOrderAdjustmentMeta(order.items || [], userNamesMap);

    return {
      id: order.id,
      businessId: order.businessId,
      orderNumber: order.orderNumber,
      clientRequestId: order.clientRequestId ?? null,
      deliveryClientRequestId: order.deliveryClientRequestId ?? null,
      customerId: order.customerId,
      customer: order.customer
        ? {
          id: order.customer.id,
          name: order.customer.name,
          contactName: order.customer.contactName ?? null,
          phone: order.customer.phone ?? null,
          whatsapp: order.customer.whatsapp ?? null,
          address: order.customer.lastAddressText ?? null,
          reference: order.customer.deliveryReference ?? null,
        }
        : undefined,
      routeId: order.routeId ?? null,
      routeName: order.route?.name ?? null,
      sellerId: order.sellerId,
      sellerName: order.sellerNameSnapshot,
      status: order.status,
      paymentCondition: order.paymentCondition,
      creditTermDays: order.creditTermDays ?? null,
      deliveryDate: order.deliveryDate,
      notes: order.notes ?? null,
      subtotal: Number(new Prisma.Decimal(order.subtotal.toString()).toDecimalPlaces(2)),
      total: Number(new Prisma.Decimal(order.total.toString()).toDecimalPlaces(2)),
      deliveredTotal:
        order.deliveredTotal != null
          ? Number(new Prisma.Decimal(order.deliveredTotal.toString()).toDecimalPlaces(2))
          : null,
      saleId: order.saleId ?? null,
      notDeliveredReason: order.notDeliveredReason ?? null,
      cancelReason: order.cancelReason ?? null,
      creditWarningSnapshot: order.creditWarningSnapshot ?? null,
      latitude: order.latitude ?? null,
      longitude: order.longitude ?? null,
      hasAdjustments: adjMeta.hasAdjustments,
      shortageByName: adjMeta.shortageByName,
      shortageAt: adjMeta.shortageAt,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
      items: (order.items || []).map((it: any) => ({
        id: it.id,
        productId: it.productId,
        presentationId: it.presentationId ?? null,
        productName: it.productNameSnapshot,
        unitName: it.unitNameSnapshot,
        unitsPerPresentation: Number(it.unitsPerPresentation),
        orderedQty: Number(it.orderedQty),
        preparedQty: Number(it.preparedQty),
        deliveredQty: it.deliveredQty != null ? Number(it.deliveredQty) : null,
        bonusQty: Number(it.bonusQty || 0),
        deliveredBonusQty: it.deliveredBonusQty != null ? Number(it.deliveredBonusQty) : null,
        reservedBaseQty: Number(it.reservedBaseQty || 0),
        unitPrice: Number(new Prisma.Decimal(it.unitPrice.toString()).toDecimalPlaces(2)),
        priceTierApplied: it.priceTierApplied,
        discountAmount: Number(new Prisma.Decimal((it.discountAmount || 0).toString()).toDecimalPlaces(2)),
        lineTotal: Number(new Prisma.Decimal(it.lineTotal.toString()).toDecimalPlaces(2)),
        shortageReason: it.shortageReason ?? null,
        shortageByUserId: it.shortageByUserId ?? null,
        shortageByName: it.shortageByUserId ? (userNamesMap.get(it.shortageByUserId) ?? null) : null,
        shortageAt: it.shortageAt ?? null,
      })),
      ...(order.events
        ? {
          events: order.events.map((ev: any) => ({
            id: ev.id,
            fromStatus: ev.fromStatus ?? null,
            toStatus: ev.toStatus,
            actorId: ev.actorId,
            actorName: ev.actorName,
            actorRole: ev.actorRole,
            note: ev.note ?? null,
            metadata: ev.metadata ?? null,
            createdAt: ev.createdAt,
          })),
        }
        : {}),
      ...(extra?.warnings !== undefined ? { warnings: extra.warnings } : {}),
      ...(extra?.idempotentReplay !== undefined ? { idempotentReplay: extra.idempotentReplay } : {}),
      ...(extra?.shareLinkInvalidated !== undefined
        ? { shareLinkInvalidated: extra.shareLinkInvalidated }
        : {}),
    };
  }

  private async resolveLines(
    tx: Prisma.TransactionClient,
    businessId: string,
    rawItems: PreorderItemInputDto[],
    customerPriceTier: 'RETAIL' | 'WHOLESALE',
    canEditPrice: boolean,
    existingItemsMap?: Map<string, { unitPrice: number; priceTierApplied: 'RETAIL' | 'WHOLESALE' }>,
  ): Promise<ResolvedOrderLine[]> {
    const productIds = Array.from(new Set(rawItems.map((i) => i.productId.trim())));
    const products = await tx.product.findMany({
      where: {
        businessId,
        id: { in: productIds },
        isActive: true,
        isVariantParent: false,
      },
      include: {
        presentations: {
          where: { isActive: true, sellEnabled: true },
        },
      },
    });
    const prodMap = new Map(products.map((p) => [p.id, p]));

    const lines: ResolvedOrderLine[] = [];
    for (const raw of rawItems) {
      const pid = raw.productId.trim();
      const prod = prodMap.get(pid);
      if (!prod) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_PRODUCT',
          message: 'Uno de los productos del pedido no existe o está inactivo.',
        });
      }

      const qty = round3(Number(raw.quantity));
      if (!Number.isFinite(qty) || qty <= 0) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_QUANTITY',
          message: `La cantidad de "${prod.name}" debe ser mayor a cero.`,
        });
      }

      let presentation: any = null;
      const presId = raw.presentationId ? raw.presentationId.trim() : null;
      if (presId) {
        presentation = (prod.presentations || []).find((pr) => pr.id === presId);
        if (!presentation) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVALID_PRESENTATION',
            message: `La forma de venta seleccionada no pertenece a "${prod.name}".`,
          });
        }
      }

      const unitsPerPresentation = presentation ? round3(Number(presentation.factor || 1)) : 1;
      const unitNameSnapshot = presentation
        ? presentation.name
        : prod.baseUnitName?.trim() || prod.unit || 'UND';

      // Determinar precio unitario:
      // 1) Si viene en edición y la línea ya existía (sin precio custom permitido), conserva su precio original.
      const matchKey = `${pid}::${presId || 'BASE'}`;
      const existingLinePrice =
        (raw.id && existingItemsMap?.get(`id:${raw.id}`)) || existingItemsMap?.get(matchKey);

      let unitPrice: number;
      let priceTierApplied: 'RETAIL' | 'WHOLESALE';

      if (canEditPrice && raw.unitPrice !== undefined && raw.unitPrice !== null) {
        unitPrice = round2(Number(raw.unitPrice));
        priceTierApplied = customerPriceTier;
      } else if (existingLinePrice) {
        unitPrice = existingLinePrice.unitPrice;
        priceTierApplied = existingLinePrice.priceTierApplied;
      } else if (presentation) {
        const prWholesale =
          presentation.wholesalePrice != null && Number(presentation.wholesalePrice) > 0
            ? round2(Number(presentation.wholesalePrice))
            : null;
        if (customerPriceTier === 'WHOLESALE' && prWholesale != null) {
          unitPrice = prWholesale;
          priceTierApplied = 'WHOLESALE';
        } else {
          unitPrice = round2(Number(presentation.price || 0));
          priceTierApplied = 'RETAIL';
        }
      } else {
        const prodWholesale =
          prod.wholesalePrice != null && Number(prod.wholesalePrice) > 0
            ? round2(Number(prod.wholesalePrice))
            : null;
        if (customerPriceTier === 'WHOLESALE' && prodWholesale != null) {
          unitPrice = prodWholesale;
          priceTierApplied = 'WHOLESALE';
        } else {
          unitPrice = round2(Number(prod.price || 0));
          priceTierApplied = 'RETAIL';
        }
      }

      const reservedBaseQty = prod.trackStock ? round3(qty * unitsPerPresentation) : 0;
      const lineTotal = round2(qty * unitPrice);

      lines.push({
        productId: prod.id,
        presentationId: presentation ? presentation.id : null,
        productNameSnapshot: prod.name,
        unitNameSnapshot,
        unitsPerPresentation,
        orderedQty: qty,
        preparedQty: qty,
        reservedBaseQty,
        unitPrice,
        priceTierApplied,
        lineTotal,
        trackStock: Boolean(prod.trackStock),
      });
    }

    return lines;
  }

  private async validateCreditRules(
    businessId: string,
    customer: any,
    paymentCondition: string,
    orderTotal: number,
    settings: any,
  ): Promise<Array<{ code: string; message: string;[k: string]: any }>> {
    if (paymentCondition !== 'CREDITO') {
      return [];
    }

    const hasCartera = await this.businessProductsService.isActive(
      businessId,
      BusinessProductType.CARTERA_COBRO,
    );

    if (!hasCartera || (customer.paymentCondition || 'CONTADO').toUpperCase() !== 'CREDITO') {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'CREDIT_NOT_ALLOWED',
        message: 'Este cliente compra de contado.',
      });
    }

    const { map } = await this.customersService.buildCreditSummaryMap(businessId, [customer]);
    const summary = map.get(customer.id) || {
      balance: 0,
      creditLimit: customer.creditLimit ?? null,
      available: customer.creditLimit ?? null,
      overdueCount: 0,
      overdueAmount: 0,
    };

    const warnings: Array<{ code: string; message: string;[k: string]: any }> = [];

    if (summary.overdueCount > 0) {
      if ((settings.creditPolicyOnOverdue || 'WARN').toUpperCase() === 'BLOCK') {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'CREDIT_BLOCKED',
          message: 'Este cliente tiene facturas vencidas. No se puede levantar a crédito.',
        });
      }
      warnings.push({
        code: 'CUSTOMER_OVERDUE',
        message: 'Este cliente tiene facturas vencidas.',
        overdueCount: summary.overdueCount,
        overdueAmount: summary.overdueAmount,
      });
    }

    const projectedBalance = round2(summary.balance + orderTotal);
    if (summary.creditLimit != null && projectedBalance > summary.creditLimit) {
      if ((settings.creditPolicyOnLimitExceeded || 'WARN').toUpperCase() === 'BLOCK') {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'CREDIT_BLOCKED',
          message: 'Este pedido pasa el límite de crédito del cliente.',
        });
      }
      warnings.push({
        code: 'CREDIT_LIMIT_EXCEEDED',
        message: 'Este pedido pasa el límite de crédito del cliente.',
        balance: summary.balance,
        creditLimit: summary.creditLimit,
        projectedBalance,
      });
    }

    return warnings;
  }

  async createOrder(
    businessId: string,
    dto: CreatePreorderDto,
    user: JwtPayload,
    auditMeta?: { terminalId?: string; ipAddress?: string },
  ) {
    const cleanClientReqId = dto.clientRequestId?.trim() || null;

    // 1. Idempotencia previa
    if (cleanClientReqId) {
      const existing = await this.prisma.posPreorder.findUnique({
        where: {
          businessId_clientRequestId: {
            businessId,
            clientRequestId: cleanClientReqId,
          },
        },
        include: {
          items: true,
          events: { orderBy: { createdAt: 'asc' } },
          customer: true,
          route: { select: { id: true, name: true } },
        },
      });
      if (existing) {
        return this.formatOrder(existing, {
          warnings: Array.isArray(existing.creditWarningSnapshot)
            ? (existing.creditWarningSnapshot as any[])
            : [],
          idempotentReplay: true,
        });
      }
    }

    const settings = await this.prisma.posPreventaSettings.upsert({
      where: { businessId },
      create: { businessId },
      update: {},
    });

    const todayYmd = getManaguaTodayYmd();
    const deliveryDate = dto.deliveryDate?.trim()
      ? dto.deliveryDate.trim()
      : addDaysToYmd(todayYmd, settings.defaultDeliveryDaysOffset ?? 2);

    if (!isValidYmd(deliveryDate)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_DELIVERY_DATE',
        message: 'La fecha de entrega debe tener formato válido YYYY-MM-DD.',
      });
    }
    if (deliveryDate < todayYmd) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_DELIVERY_DATE',
        message: 'La fecha de entrega no puede estar en el pasado.',
      });
    }

    const customer = await this.prisma.customer.findFirst({
      where: { id: dto.customerId.trim(), businessId, isActive: true },
      include: {
        route: { select: { id: true, name: true, sellerId: true } },
      },
    });
    if (!customer) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'CUSTOMER_NOT_FOUND',
        message: 'Cliente no encontrado.',
      });
    }
    if (
      user.role === UserRole.PREVENTISTA &&
      !this.customersService.isCustomerOwnedBySeller(customer, user.sub)
    ) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'CUSTOMER_NOT_FOUND',
        message: 'Cliente no encontrado.',
      });
    }

    const paymentCondition = (dto.paymentCondition || 'CONTADO').toUpperCase();
    const customerPriceTier: 'RETAIL' | 'WHOLESALE' =
      (customer.priceTier || 'RETAIL').toUpperCase() === 'WHOLESALE' ? 'WHOLESALE' : 'RETAIL';
    const canEditPrice =
      user.role !== UserRole.PREVENTISTA || Boolean(settings.allowSellerPriceEdit);

    const actorUser = await this.prisma.user.findUnique({
      where: { id: user.sub },
      select: { id: true, name: true },
    });
    const actorName = actorUser?.name || user.name || 'Usuario';

    // Determinar vendedor del pedido
    let sellerId = user.sub;
    let sellerNameSnapshot = actorName;
    if (user.role !== UserRole.PREVENTISTA) {
      const effSellerId = customer.route?.sellerId || customer.assignedSellerId;
      if (effSellerId) {
        const effSeller = await this.prisma.user.findUnique({
          where: { id: effSellerId },
          select: { id: true, name: true },
        });
        if (effSeller) {
          sellerId = effSeller.id;
          sellerNameSnapshot = effSeller.name;
        }
      }
    }

    let createdOrder: any;
    let creditWarnings: any[] = [];

    try {
      const txRes = await this.prisma.$transaction(async (tx) => {
        if (cleanClientReqId) {
          const replay = await tx.posPreorder.findUnique({
            where: {
              businessId_clientRequestId: {
                businessId,
                clientRequestId: cleanClientReqId,
              },
            },
            include: {
              items: true,
              events: { orderBy: { createdAt: 'asc' } },
              customer: true,
              route: { select: { id: true, name: true } },
            },
          });
          if (replay) {
            return { order: replay, warnings: [], replay: true };
          }
        }

        const lines = await this.resolveLines(
          tx,
          businessId,
          dto.items,
          customerPriceTier,
          canEditPrice,
        );

        const subtotal = round2(lines.reduce((acc, l) => acc + l.lineTotal, 0));
        const total = subtotal;

        const warnings = await this.validateCreditRules(
          businessId,
          customer,
          paymentCondition,
          total,
          settings,
        );

        // Agrupar demanda base por producto (solo trackStock = true)
        const demandByProduct = new Map<string, number>();
        for (const l of lines) {
          if (!l.trackStock) continue;
          demandByProduct.set(
            l.productId,
            round3((demandByProduct.get(l.productId) || 0) + l.reservedBaseQty),
          );
        }

        const sortedProductIds = Array.from(demandByProduct.keys()).sort();
        if (sortedProductIds.length > 0) {
          const lockedRows = await tx.$queryRaw<
            Array<{ id: string; name: string; stock: any; reservedStock: any }>
          >`
            SELECT id, name, stock, "reservedStock"
            FROM "pos_products"
            WHERE "businessId" = ${businessId}
              AND id = ANY(${sortedProductIds}::text[])
            ORDER BY id ASC
            FOR UPDATE
          `;
          const lockedMap = new Map(lockedRows.map((r) => [r.id, r]));

          const insufficient: Array<{
            productId: string;
            name: string;
            requested: number;
            available: number;
          }> = [];

          for (const pid of sortedProductIds) {
            const row = lockedMap.get(pid);
            const neededBase = demandByProduct.get(pid) || 0;
            const stock = Number(row?.stock || 0);
            const reserved = Number(row?.reservedStock || 0);
            const availableBase = Math.max(0, round3(stock - reserved));

            if (availableBase < neededBase) {
              // Reportar en la unidad pedida (por cada línea que pidió este producto)
              const matchingLines = lines.filter((l) => l.productId === pid);
              for (const ml of matchingLines) {
                const factor = ml.unitsPerPresentation > 0 ? ml.unitsPerPresentation : 1;
                const availInUnit =
                  ml.presentationId != null
                    ? Math.floor(availableBase / factor)
                    : round3(availableBase / factor);
                insufficient.push({
                  productId: pid,
                  name: ml.productNameSnapshot,
                  requested: ml.orderedQty,
                  available: Math.max(0, availInUnit),
                });
              }
            }
          }

          if (insufficient.length > 0) {
            throw new ConflictException({
              statusCode: 409,
              error: 'Conflict',
              code: 'INSUFFICIENT_STOCK',
              message: 'No hay suficiente de algunos productos.',
              items: insufficient,
            });
          }

          // Incrementar reservedStock atómicamente
          for (const pid of sortedProductIds) {
            const addBase = demandByProduct.get(pid) || 0;
            if (addBase > 0) {
              await tx.$executeRaw`
                UPDATE "pos_products"
                SET "reservedStock" = "reservedStock" + ${addBase},
                    "updatedAt" = NOW()
                WHERE id = ${pid} AND "businessId" = ${businessId}
              `;
            }
          }
        }

        const orderNumber = await this.allocateNextOrderNumber(
          tx,
          businessId,
          settings.preorderNumberPrefix || 'PV',
        );

        const order = await tx.posPreorder.create({
          data: {
            businessId,
            orderNumber,
            clientRequestId: cleanClientReqId,
            customerId: customer.id,
            routeId: customer.routeId ?? null,
            sellerId,
            sellerNameSnapshot,
            status: 'RAISED',
            paymentCondition,
            creditTermDays: paymentCondition === 'CREDITO' ? (customer.creditTermDays ?? null) : null,
            deliveryDate,
            notes: dto.notes ? dto.notes.trim() : null,
            subtotal: new Prisma.Decimal(subtotal.toFixed(2)),
            total: new Prisma.Decimal(total.toFixed(2)),
            creditWarningSnapshot: warnings.length > 0 ? warnings : Prisma.DbNull,
            latitude: dto.latitude ?? null,
            longitude: dto.longitude ?? null,
            items: {
              create: lines.map((l) => ({
                productId: l.productId,
                presentationId: l.presentationId,
                productNameSnapshot: l.productNameSnapshot,
                unitNameSnapshot: l.unitNameSnapshot,
                unitsPerPresentation: new Prisma.Decimal(l.unitsPerPresentation.toFixed(3)),
                orderedQty: new Prisma.Decimal(l.orderedQty.toFixed(3)),
                preparedQty: new Prisma.Decimal(l.preparedQty.toFixed(3)),
                bonusQty: new Prisma.Decimal(0),
                reservedBaseQty: new Prisma.Decimal(l.reservedBaseQty.toFixed(3)),
                unitPrice: new Prisma.Decimal(l.unitPrice.toFixed(2)),
                priceTierApplied: l.priceTierApplied,
                discountAmount: new Prisma.Decimal(0),
                lineTotal: new Prisma.Decimal(l.lineTotal.toFixed(2)),
              })),
            },
            events: {
              create: {
                fromStatus: null,
                toStatus: 'RAISED',
                actorId: user.sub,
                actorName,
                actorRole: user.role,
                note: 'Pedido levantado',
                metadata: {
                  orderNumber,
                  itemsCount: lines.length,
                  total,
                  paymentCondition,
                },
              },
            },
          },
          include: {
            items: true,
            events: { orderBy: { createdAt: 'asc' } },
            customer: true,
            route: { select: { id: true, name: true } },
          },
        });

        // Registrar o actualizar visita del día como WITH_ORDER (permite múltiples pedidos el mismo día)
        const existingVisitToday = await tx.posRouteVisit.findFirst({
          where: {
            businessId,
            customerId: customer.id,
            visitDate: todayYmd,
          },
          orderBy: { visitedAt: 'desc' },
        });
        if (existingVisitToday) {
          await tx.posRouteVisit.update({
            where: { id: existingVisitToday.id },
            data: {
              outcome: 'WITH_ORDER',
              preorderId: order.id,
              noOrderReason: null,
              noOrderNotes: null,
              visitedAt: new Date(),
              ...(dto.latitude != null ? { latitude: dto.latitude } : {}),
              ...(dto.longitude != null ? { longitude: dto.longitude } : {}),
            },
          });
        } else {
          await tx.posRouteVisit.create({
            data: {
              businessId,
              routeId: customer.routeId ?? null,
              customerId: customer.id,
              sellerId,
              visitDate: todayYmd,
              outcome: 'WITH_ORDER',
              preorderId: order.id,
              latitude: dto.latitude ?? null,
              longitude: dto.longitude ?? null,
              visitedAt: new Date(),
              clientRequestId: `order-visit:${order.id}`,
            },
          });
        }

        await this.auditService.record(
          {
            businessId,
            userId: user.sub,
            userRole: user.role,
            action: 'PREVENTA_ORDER_CREATED',
            entityType: 'PosPreorder',
            entityId: order.id,
            after: {
              orderNumber: order.orderNumber,
              customerId: order.customerId,
              customerName: order.customer?.name ?? null,
              sellerId: order.sellerId,
              status: order.status,
              paymentCondition: order.paymentCondition,
              deliveryDate: order.deliveryDate,
              subtotal: Number(order.subtotal),
              total: Number(order.total),
              items: order.items.map((it) => this.formatAuditOrderItem(it)),
            },
            terminalId: auditMeta?.terminalId,
            ipAddress: auditMeta?.ipAddress,
          },
          tx,
        );

        return { order, warnings, replay: false };
      });

      if (txRes.replay) {
        return this.formatOrder(txRes.order, {
          warnings: Array.isArray(txRes.order.creditWarningSnapshot)
            ? (txRes.order.creditWarningSnapshot as any[])
            : [],
          idempotentReplay: true,
        });
      }

      createdOrder = txRes.order;
      creditWarnings = txRes.warnings;
    } catch (err: any) {
      if (err?.code === 'P2002' && cleanClientReqId) {
        const existing = await this.prisma.posPreorder.findUnique({
          where: {
            businessId_clientRequestId: {
              businessId,
              clientRequestId: cleanClientReqId,
            },
          },
          include: {
            items: true,
            events: { orderBy: { createdAt: 'asc' } },
            customer: true,
            route: { select: { id: true, name: true } },
          },
        });
        if (existing) {
          return this.formatOrder(existing, {
            warnings: Array.isArray(existing.creditWarningSnapshot)
              ? (existing.creditWarningSnapshot as any[])
              : [],
            idempotentReplay: true,
          });
        }
      }
      throw err;
    }

    // Push al encargado después del commit (fire-and-forget)
    try {
      const totalFormatted = Number(createdOrder.total).toLocaleString('en-US', {
        minimumFractionDigits: 0,
        maximumFractionDigits: 2,
      });
      void Promise.resolve(
        this.pushService.sendFireAndForget({
          businessId,
          roles: [UserRole.ENCARGADO, UserRole.SUPERADMIN],
          category: PushCategory.PEDIDO_PREVENTA_NUEVO,
          title: 'Nuevo pedido de preventa',
          body: `Nuevo pedido ${createdOrder.orderNumber} por C$${totalFormatted}`,
          data: {
            category: PushCategory.PEDIDO_PREVENTA_NUEVO,
            screen: 'preventa_order_detail',
            id: createdOrder.id,
          },
          dedupeKey: `pedido_preventa:${createdOrder.id}`,
        }),
      ).catch(() => { });
    } catch { }

    return this.formatOrder(createdOrder, {
      warnings: creditWarnings,
      idempotentReplay: false,
    });
  }

  async updateOrder(
    businessId: string,
    orderId: string,
    dto: UpdatePreorderDto,
    user: JwtPayload,
    auditMeta?: { terminalId?: string; ipAddress?: string },
  ) {
    const settings = await this.prisma.posPreventaSettings.upsert({
      where: { businessId },
      create: { businessId },
      update: {},
    });

    const todayYmd = getManaguaTodayYmd();
    if (dto.deliveryDate !== undefined) {
      const d = dto.deliveryDate.trim();
      if (!isValidYmd(d) || d < todayYmd) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_DELIVERY_DATE',
          message: 'La fecha de entrega debe ser válida y no puede estar en el pasado.',
        });
      }
    }

    const actorUser = await this.prisma.user.findUnique({
      where: { id: user.sub },
      select: { id: true, name: true },
    });
    const actorName = actorUser?.name || user.name || 'Usuario';

    const { updated, warnings, shareLinkInvalidated } = await this.prisma.$transaction(async (tx) => {
      // 447b (#7): Bloquear la fila del pedido con FOR UPDATE antes de validar estado/edición
      await tx.$queryRaw`
        SELECT id FROM "pos_preorders"
        WHERE id = ${orderId} AND "businessId" = ${businessId}
        FOR UPDATE
      `;

      const existing = await tx.posPreorder.findFirst({
        where: { id: orderId, businessId },
        include: {
          items: true,
          customer: true,
        },
      });

      if (!existing) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'PREORDER_NOT_FOUND',
          message: 'Pedido no encontrado.',
        });
      }

      if (user.role === UserRole.PREVENTISTA && existing.sellerId !== user.sub) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'PREORDER_NOT_FOUND',
          message: 'Pedido no encontrado.',
        });
      }

      // 447b (#8): Optimistic concurrency opcional
      this.assertExpectedUpdatedAt(dto.expectedUpdatedAt, existing.updatedAt);

      if (existing.status !== 'RAISED') {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'PREORDER_LOCKED',
          message: 'Este pedido ya está en preparación y no se puede cambiar.',
        });
      }

      // 447b (#7): Rechazar edición si bodega ya registró ajustes en este pedido
      const hasWarehouseAdjustment = existing.items.some(
        (it) =>
          it.shortageAt != null ||
          round3(Number(it.preparedQty)) !== round3(Number(it.orderedQty)),
      );
      if (hasWarehouseAdjustment) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'PREORDER_LOCKED',
          message:
            'Este pedido ya fue ajustado por bodega y no se puede editar. Si necesitás otro ajuste, pedilo al encargado.',
        });
      }

      const nextPaymentCondition = (
        dto.paymentCondition || existing.paymentCondition
      ).toUpperCase();
      const nextDeliveryDate = dto.deliveryDate?.trim() || existing.deliveryDate;
      const nextNotes =
        dto.notes !== undefined ? (dto.notes ? dto.notes.trim() : null) : existing.notes;

      const customerPriceTier: 'RETAIL' | 'WHOLESALE' =
        (existing.customer.priceTier || 'RETAIL').toUpperCase() === 'WHOLESALE'
          ? 'WHOLESALE'
          : 'RETAIL';
      const canEditPrice =
        user.role !== UserRole.PREVENTISTA || Boolean(settings.allowSellerPriceEdit);

      let nextSubtotal = Number(existing.subtotal);
      let nextTotal = Number(existing.total);
      let resolvedLines: ResolvedOrderLine[] | null = null;

      if (dto.items) {
        const existingPricesMap = new Map<
          string,
          { unitPrice: number; priceTierApplied: 'RETAIL' | 'WHOLESALE' }
        >();
        for (const it of existing.items) {
          const entry = {
            unitPrice: round2(Number(it.unitPrice)),
            priceTierApplied:
              it.priceTierApplied === 'WHOLESALE' ? ('WHOLESALE' as const) : ('RETAIL' as const),
          };
          existingPricesMap.set(`id:${it.id}`, entry);
          const key = `${it.productId}::${it.presentationId || 'BASE'}`;
          if (!existingPricesMap.has(key)) {
            existingPricesMap.set(key, entry);
          }
        }

        resolvedLines = await this.resolveLines(
          tx,
          businessId,
          dto.items,
          customerPriceTier,
          canEditPrice,
          existingPricesMap,
        );

        nextSubtotal = round2(resolvedLines.reduce((acc, l) => acc + l.lineTotal, 0));
        nextTotal = nextSubtotal;

        // Calcular deltas de reserva por producto
        const oldReservedByProd = new Map<string, number>();
        for (const it of existing.items) {
          oldReservedByProd.set(
            it.productId,
            round3((oldReservedByProd.get(it.productId) || 0) + Number(it.reservedBaseQty || 0)),
          );
        }
        const newReservedByProd = new Map<string, number>();
        for (const l of resolvedLines) {
          if (!l.trackStock) continue;
          newReservedByProd.set(
            l.productId,
            round3((newReservedByProd.get(l.productId) || 0) + l.reservedBaseQty),
          );
        }

        const affectedIds = Array.from(
          new Set([...oldReservedByProd.keys(), ...newReservedByProd.keys()]),
        ).sort();

        if (affectedIds.length > 0) {
          const lockedRows = await tx.$queryRaw<
            Array<{ id: string; name: string; stock: any; reservedStock: any }>
          >`
            SELECT id, name, stock, "reservedStock"
            FROM "pos_products"
            WHERE "businessId" = ${businessId}
              AND id = ANY(${affectedIds}::text[])
            ORDER BY id ASC
            FOR UPDATE
          `;
          const lockedMap = new Map(lockedRows.map((r) => [r.id, r]));

          const insufficient: Array<{
            productId: string;
            name: string;
            requested: number;
            available: number;
          }> = [];

          for (const pid of affectedIds) {
            const oldQty = oldReservedByProd.get(pid) || 0;
            const newQty = newReservedByProd.get(pid) || 0;
            const delta = round3(newQty - oldQty);
            if (delta > 0) {
              const row = lockedMap.get(pid);
              const stock = Number(row?.stock || 0);
              const reserved = Number(row?.reservedStock || 0);
              const freeBase = Math.max(0, round3(stock - reserved));
              if (freeBase < delta) {
                const maxTotalForOrder = round3(oldQty + freeBase);
                const matchingLines = resolvedLines.filter((l) => l.productId === pid);
                for (const ml of matchingLines) {
                  const factor = ml.unitsPerPresentation > 0 ? ml.unitsPerPresentation : 1;
                  const availInUnit =
                    ml.presentationId != null
                      ? Math.floor(maxTotalForOrder / factor)
                      : round3(maxTotalForOrder / factor);
                  insufficient.push({
                    productId: pid,
                    name: ml.productNameSnapshot,
                    requested: ml.orderedQty,
                    available: Math.max(0, availInUnit),
                  });
                }
              }
            }
          }

          if (insufficient.length > 0) {
            throw new ConflictException({
              statusCode: 409,
              error: 'Conflict',
              code: 'INSUFFICIENT_STOCK',
              message: 'No hay suficiente de algunos productos.',
              items: insufficient,
            });
          }

          for (const pid of affectedIds) {
            const oldQty = oldReservedByProd.get(pid) || 0;
            const newQty = newReservedByProd.get(pid) || 0;
            const delta = round3(newQty - oldQty);
            if (delta !== 0) {
              await tx.$executeRaw`
                UPDATE "pos_products"
                SET "reservedStock" = GREATEST(0, "reservedStock" + ${delta}),
                    "updatedAt" = NOW()
                WHERE id = ${pid} AND "businessId" = ${businessId}
              `;
            }
          }
        }
      }

      const creditWarnings = await this.validateCreditRules(
        businessId,
        existing.customer,
        nextPaymentCondition,
        nextTotal,
        settings,
      );

      const beforeOrderSnapshot = {
        orderNumber: existing.orderNumber,
        customerId: existing.customerId,
        customerName: existing.customer?.name ?? null,
        paymentCondition: existing.paymentCondition,
        deliveryDate: existing.deliveryDate,
        notes: existing.notes ?? null,
        subtotal: Number(existing.subtotal),
        total: Number(existing.total),
        items: existing.items.map((it) => this.formatAuditOrderItem(it)),
      };

      if (resolvedLines) {
        await tx.posPreorderItem.deleteMany({ where: { preorderId: existing.id } });
        await tx.posPreorderItem.createMany({
          data: resolvedLines.map((l) => ({
            preorderId: existing.id,
            productId: l.productId,
            presentationId: l.presentationId,
            productNameSnapshot: l.productNameSnapshot,
            unitNameSnapshot: l.unitNameSnapshot,
            unitsPerPresentation: new Prisma.Decimal(l.unitsPerPresentation.toFixed(3)),
            orderedQty: new Prisma.Decimal(l.orderedQty.toFixed(3)),
            preparedQty: new Prisma.Decimal(l.preparedQty.toFixed(3)),
            bonusQty: new Prisma.Decimal(0),
            reservedBaseQty: new Prisma.Decimal(l.reservedBaseQty.toFixed(3)),
            unitPrice: new Prisma.Decimal(l.unitPrice.toFixed(2)),
            priceTierApplied: l.priceTierApplied,
            discountAmount: new Prisma.Decimal(0),
            lineTotal: new Prisma.Decimal(l.lineTotal.toFixed(2)),
          })),
        });
      }

      const nextOrder = await tx.posPreorder.update({
        where: { id: existing.id },
        data: {
          paymentCondition: nextPaymentCondition,
          creditTermDays:
            nextPaymentCondition === 'CREDITO'
              ? (existing.customer.creditTermDays ?? null)
              : null,
          deliveryDate: nextDeliveryDate,
          notes: nextNotes,
          subtotal: new Prisma.Decimal(nextSubtotal.toFixed(2)),
          total: new Prisma.Decimal(nextTotal.toFixed(2)),
          creditWarningSnapshot: creditWarnings.length > 0 ? creditWarnings : Prisma.DbNull,
          events: {
            create: {
              fromStatus: 'RAISED',
              toStatus: 'RAISED',
              actorId: user.sub,
              actorName,
              actorRole: user.role,
              note: 'Pedido editado',
              metadata: {
                previousTotal: Number(existing.total),
                newTotal: nextTotal,
                deliveryDate: nextDeliveryDate,
                paymentCondition: nextPaymentCondition,
              },
            },
          },
        },
        include: {
          items: true,
          events: { orderBy: { createdAt: 'asc' } },
          customer: true,
          route: { select: { id: true, name: true } },
        },
      });

      const revokeRes = await tx.posReceiptLink.updateMany({
        where: {
          preorderId: existing.id,
          businessId,
          revokedAt: null,
        },
        data: {
          revokedAt: new Date(),
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: user.sub,
          userRole: user.role,
          action: 'PREVENTA_ORDER_UPDATED',
          entityType: 'PosPreorder',
          entityId: nextOrder.id,
          before: beforeOrderSnapshot,
          after: {
            orderNumber: nextOrder.orderNumber,
            customerId: nextOrder.customerId,
            customerName: nextOrder.customer?.name ?? null,
            paymentCondition: nextOrder.paymentCondition,
            deliveryDate: nextOrder.deliveryDate,
            notes: nextOrder.notes ?? null,
            subtotal: Number(nextOrder.subtotal),
            total: Number(nextOrder.total),
            items: nextOrder.items.map((it) => this.formatAuditOrderItem(it)),
          },
          terminalId: auditMeta?.terminalId,
          ipAddress: auditMeta?.ipAddress,
        },
        tx,
      );

      return {
        updated: nextOrder,
        warnings: creditWarnings,
        shareLinkInvalidated: revokeRes.count > 0,
      };
    });

    return this.formatOrder(updated, {
      warnings,
      ...(shareLinkInvalidated ? { shareLinkInvalidated: true } : {}),
    });
  }

  async cancelOrder(
    businessId: string,
    orderId: string,
    dto: CancelPreorderDto,
    user: JwtPayload,
    auditMeta?: { terminalId?: string; ipAddress?: string },
  ) {
    const actorUser = await this.prisma.user.findUnique({
      where: { id: user.sub },
      select: { id: true, name: true },
    });
    const actorName = actorUser?.name || user.name || 'Usuario';
    const cleanReason = dto?.reason ? dto.reason.trim() : null;

    const cancelled = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM "pos_preorders"
        WHERE id = ${orderId} AND "businessId" = ${businessId}
        FOR UPDATE
      `;

      const existing = await tx.posPreorder.findFirst({
        where: { id: orderId, businessId },
        include: { items: true },
      });

      if (!existing) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'PREORDER_NOT_FOUND',
          message: 'Pedido no encontrado.',
        });
      }

      if (user.role === UserRole.PREVENTISTA) {
        if (existing.sellerId !== user.sub) {
          throw new NotFoundException({
            statusCode: 404,
            error: 'Not Found',
            code: 'PREORDER_NOT_FOUND',
            message: 'Pedido no encontrado.',
          });
        }
        if (existing.status !== 'RAISED') {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'PREORDER_LOCKED',
            message: 'Este pedido ya está en preparación y no se puede cambiar.',
          });
        }
      } else {
        if (!['RAISED', 'PREPARING', 'READY'].includes(existing.status)) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'INVALID_PREORDER_STATUS',
            message: 'Este pedido ya fue cerrado y no se puede cancelar.',
          });
        }
        if ((existing.status === 'PREPARING' || existing.status === 'READY') && !cleanReason) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'CANCEL_REASON_REQUIRED',
            message: 'Debés indicar el motivo para cancelar un pedido en preparación o listo.',
          });
        }
      }

      // Liberar toda la reserva atómicamente con FOR UPDATE
      const releaseByProd = new Map<string, number>();
      for (const it of existing.items) {
        const qty = Number(it.reservedBaseQty || 0);
        if (qty > 0) {
          releaseByProd.set(it.productId, round3((releaseByProd.get(it.productId) || 0) + qty));
        }
      }
      const sortedIds = Array.from(releaseByProd.keys()).sort();
      if (sortedIds.length > 0) {
        await tx.$queryRaw`
          SELECT id FROM "pos_products"
          WHERE "businessId" = ${businessId}
            AND id = ANY(${sortedIds}::text[])
          ORDER BY id ASC
          FOR UPDATE
        `;
        for (const pid of sortedIds) {
          const dec = releaseByProd.get(pid) || 0;
          if (dec > 0) {
            await tx.$executeRaw`
              UPDATE "pos_products"
              SET "reservedStock" = GREATEST(0, "reservedStock" - ${dec}),
                  "updatedAt" = NOW()
              WHERE id = ${pid} AND "businessId" = ${businessId}
            `;
          }
        }
      }

      await tx.posPreorderItem.updateMany({
        where: { preorderId: existing.id },
        data: { reservedBaseQty: new Prisma.Decimal(0) },
      });

      const cancelledOrder = await tx.posPreorder.update({
        where: { id: existing.id },
        data: {
          status: 'CANCELLED',
          cancelReason: cleanReason,
          events: {
            create: {
              fromStatus: existing.status,
              toStatus: 'CANCELLED',
              actorId: user.sub,
              actorName,
              actorRole: user.role,
              note: cleanReason || 'Pedido cancelado',
            },
          },
        },
        include: {
          items: true,
          events: { orderBy: { createdAt: 'asc' } },
          customer: true,
          route: { select: { id: true, name: true } },
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: user.sub,
          userRole: user.role,
          action: 'PREVENTA_ORDER_CANCELLED',
          entityType: 'PosPreorder',
          entityId: cancelledOrder.id,
          before: {
            orderNumber: existing.orderNumber,
            customerId: existing.customerId,
            customerName: cancelledOrder.customer?.name ?? null,
            status: existing.status,
            total: Number(existing.total),
          },
          after: {
            orderNumber: cancelledOrder.orderNumber,
            customerId: cancelledOrder.customerId,
            customerName: cancelledOrder.customer?.name ?? null,
            status: 'CANCELLED',
            cancelReason: cleanReason,
          },
          reason: cleanReason || 'Pedido cancelado',
          terminalId: auditMeta?.terminalId,
          ipAddress: auditMeta?.ipAddress,
        },
        tx,
      );

      return cancelledOrder;
    });

    return this.formatOrder(cancelled);
  }

  // ─── 323a: Bodega (preparar, faltantes, listo, lista de carga, hoja de pedido) ───

  async prepareOrders(
    businessId: string,
    dto: BatchPreorderIdsDto,
    user: JwtPayload,
    auditMeta?: { terminalId?: string; ipAddress?: string },
  ) {
    const uniqueIds = Array.from(
      new Set((dto.orderIds || []).map((id) => id.trim()).filter(Boolean)),
    );
    if (uniqueIds.length === 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'EMPTY_ORDER_IDS',
        message: 'Debés seleccionar al menos un pedido.',
      });
    }

    const actorUser = await this.prisma.user.findUnique({
      where: { id: user.sub },
      select: { id: true, name: true },
    });
    const actorName = actorUser?.name || user.name || 'Usuario';

    return this.prisma.$transaction(async (tx) => {
      const sortedIds = [...uniqueIds].sort();
      const locked = await tx.$queryRaw<
        Array<{ id: string; orderNumber: string; status: string }>
      >`
        SELECT id, "orderNumber", status
        FROM "pos_preorders"
        WHERE "businessId" = ${businessId}
          AND id = ANY(${sortedIds}::text[])
        ORDER BY id ASC
        FOR UPDATE
      `;
      const foundMap = new Map(locked.map((r) => [r.id, r]));

      const updatedOrders: any[] = [];
      const ignored: Array<{
        id: string;
        orderNumber: string | null;
        currentStatus: string | null;
        reason: string;
      }> = [];

      for (const id of uniqueIds) {
        const row = foundMap.get(id);
        if (!row) {
          ignored.push({
            id,
            orderNumber: null,
            currentStatus: null,
            reason: 'Pedido no encontrado.',
          });
          continue;
        }
        if (row.status !== 'RAISED') {
          ignored.push({
            id: row.id,
            orderNumber: row.orderNumber,
            currentStatus: row.status,
            reason: `El pedido ${row.orderNumber} no está en estado levantado (actual: ${row.status}).`,
          });
          continue;
        }

        const upd = await tx.posPreorder.update({
          where: { id: row.id },
          data: {
            status: 'PREPARING',
            events: {
              create: {
                fromStatus: 'RAISED',
                toStatus: 'PREPARING',
                actorId: user.sub,
                actorName,
                actorRole: user.role,
                note: 'Pedido pasado a preparación en bodega',
              },
            },
          },
          include: {
            items: true,
            events: { orderBy: { createdAt: 'asc' } },
            customer: true,
            route: { select: { id: true, name: true } },
          },
        });

        await this.auditService.record(
          {
            businessId,
            userId: user.sub,
            userRole: user.role,
            action: 'PREVENTA_ORDER_PREPARED',
            entityType: 'PosPreorder',
            entityId: upd.id,
            before: {
              orderNumber: upd.orderNumber,
              customerId: upd.customerId,
              customerName: upd.customer?.name ?? null,
              status: 'RAISED',
            },
            after: {
              orderNumber: upd.orderNumber,
              customerId: upd.customerId,
              customerName: upd.customer?.name ?? null,
              status: 'PREPARING',
            },
            terminalId: auditMeta?.terminalId,
            ipAddress: auditMeta?.ipAddress,
          },
          tx,
        );

        updatedOrders.push(this.formatOrder(upd));
      }

      return {
        updatedCount: updatedOrders.length,
        updatedIds: updatedOrders.map((o) => o.id),
        orders: updatedOrders,
        ignored,
      };
    });
  }

  async reportShortage(
    businessId: string,
    orderId: string,
    dto: ShortagePreorderDto,
    user: JwtPayload,
    auditMeta?: { terminalId?: string; ipAddress?: string },
  ) {
    const settings = await this.prisma.posPreventaSettings.upsert({
      where: { businessId },
      create: { businessId },
      update: {},
    });

    const actorUser = await this.prisma.user.findUnique({
      where: { id: user.sub },
      select: { id: true, name: true },
    });
    const actorName = actorUser?.name || user.name || 'Usuario';

    const txOut = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM "pos_preorders"
        WHERE id = ${orderId} AND "businessId" = ${businessId}
        FOR UPDATE
      `;

      const order = await tx.posPreorder.findFirst({
        where: { id: orderId, businessId },
        include: {
          customer: true,
          items: {
            include: {
              product: {
                select: {
                  id: true,
                  trackStock: true,
                  isRecipe: true,
                  recipeComponents: {
                    include: {
                      componentProduct: {
                        select: { id: true, name: true, trackStock: true },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      });

      if (!order) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'PREORDER_NOT_FOUND',
          message: 'Pedido no encontrado.',
        });
      }

      // 447b (#8): Optimistic concurrency opcional
      this.assertExpectedUpdatedAt(dto.expectedUpdatedAt, order.updatedAt);

      // 447b (#1): Aceptar RAISED, PREPARING y READY sin cambiar el estado
      if (!['RAISED', 'PREPARING', 'READY'].includes(order.status)) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'INVALID_PREORDER_STATUS',
          message:
            'Solo podés ajustar cantidades en pedidos levantados, en preparación o listos.',
        });
      }

      const allowOverDispatch = Boolean(settings.allowOverDispatch);
      const itemById = new Map(order.items.map((it) => [it.id, it]));
      const seenItemIds = new Set<string>();
      const adjustments: Array<{
        item: (typeof order.items)[number];
        orderedQty: number;
        prevPreparedQty: number;
        newPreparedQty: number;
        prevBonusQty: number;
        newBonusQty: number;
        oldReservedBaseQty: number;
        newReservedBaseQty: number;
        deltaBaseQty: number;
        releaseBaseQty: number;
        newLineTotal: number;
        reason: string;
      }> = [];

      for (const inp of dto.items) {
        const cleanItemId = inp.itemId.trim();
        if (seenItemIds.has(cleanItemId)) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'DUPLICATE_PREORDER_ITEM',
            message: 'Enviaste una línea repetida en el ajuste de faltantes.',
          });
        }
        seenItemIds.add(cleanItemId);

        const item = itemById.get(cleanItemId);
        if (!item) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVALID_PREORDER_ITEM',
            message: 'Una de las líneas indicadas no pertenece a este pedido.',
          });
        }

        const orderedQty = round3(Number(item.orderedQty));
        const prevPreparedQty = round3(Number(item.preparedQty));
        const newPreparedQty = round3(Number(inp.preparedQty));
        const prevBonusQty = round3(Number(item.bonusQty || 0));
        // 462a (Decisión #4): si un cliente viejo no envía bonusQty, se conserva el que había
        const bonusWasProvided = inp.bonusQty !== undefined && inp.bonusQty !== null;
        const newBonusQty = bonusWasProvided ? round3(Number(inp.bonusQty)) : prevBonusQty;

        if (!Number.isFinite(newPreparedQty) || newPreparedQty < 0) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVALID_QUANTITY',
            message: `La cantidad preparada de "${item.productNameSnapshot}" no puede ser negativa.`,
          });
        }

        if (!Number.isFinite(newBonusQty) || newBonusQty < 0) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVALID_QUANTITY',
            message: `La cantidad de regalía de "${item.productNameSnapshot}" no puede ser negativa.`,
          });
        }

        if (!allowOverDispatch) {
          if (newPreparedQty > orderedQty) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'SHORTAGE_EXCEEDS_ORDERED',
              message: `No podés preparar más de lo pedido (${orderedQty} ${item.unitNameSnapshot} de "${item.productNameSnapshot}").`,
            });
          }
          if (bonusWasProvided && newBonusQty > prevBonusQty) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'OVER_DISPATCH_NOT_ALLOWED',
              message:
                'Este negocio no tiene habilitado despachar más de lo pedido ni agregar regalías.',
            });
          }
        }

        const factor = Number(item.unitsPerPresentation || 1);
        const oldReservedBaseQty = round3(Number(item.reservedBaseQty || 0));
        const trackStock = Boolean(item.product?.trackStock);
        const totalPreparedUnits = round3(newPreparedQty + newBonusQty);
        const newReservedBaseQty = trackStock ? round3(totalPreparedUnits * factor) : 0;
        const deltaBaseQty = round3(newReservedBaseQty - oldReservedBaseQty);
        const releaseBaseQty = Math.max(0, round3(-deltaBaseQty));
        const newLineTotal = round2(newPreparedQty * Number(item.unitPrice));
        const isOverDispatchChange = newPreparedQty > orderedQty || newBonusQty > prevBonusQty;
        const reason =
          inp.reason?.trim() || (isOverDispatchChange ? 'Ajuste de despacho' : 'Sin stock');

        adjustments.push({
          item,
          orderedQty,
          prevPreparedQty,
          newPreparedQty,
          prevBonusQty,
          newBonusQty,
          oldReservedBaseQty,
          newReservedBaseQty,
          deltaBaseQty,
          releaseBaseQty,
          newLineTotal,
          reason,
        });
      }

      const adjById = new Map(adjustments.map((a) => [a.item.id, a]));

      // 447b (#3) + 462a (Decisión #3): se permiten líneas solo de regalía, pero el pedido necesita al menos 1 unidad cobrada
      let anyPositiveCharged = false;
      let anyPositiveBonus = false;
      for (const it of order.items) {
        const adj = adjById.get(it.id);
        const effPrepared = adj ? adj.newPreparedQty : round3(Number(it.preparedQty));
        const effBonus = adj ? adj.newBonusQty : round3(Number(it.bonusQty || 0));
        if (effPrepared > 0) anyPositiveCharged = true;
        if (effBonus > 0) anyPositiveBonus = true;
      }
      if (!anyPositiveCharged) {
        if (anyPositiveBonus) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: 'PREORDER_NO_CHARGED_ITEMS',
            message: 'El pedido necesita al menos 1 unidad cobrada.',
          });
        }
        throw new UnprocessableEntityException({
          statusCode: 422,
          error: 'Unprocessable Entity',
          code: 'PREORDER_ALL_ITEMS_ZERO',
          message: 'Si no hay nada para entregar, cancelá el pedido.',
        });
      }

      // 447b (#4): Recalcular subtotal y total con precios congelados + validar crédito
      const previousTotal = round2(Number(order.total));
      let newSubtotal = 0;
      for (const it of order.items) {
        const adj = adjById.get(it.id);
        newSubtotal = round2(newSubtotal + (adj ? adj.newLineTotal : Number(it.lineTotal)));
      }
      const newTotal = newSubtotal;

      let creditWarnings: Array<{ code: string; message: string; [k: string]: any }> = [];
      if (order.paymentCondition === 'CREDITO' && order.customer) {
        const effectiveCreditSettings =
          newTotal > previousTotal
            ? settings
            : {
                ...settings,
                creditPolicyOnOverdue: 'WARN',
                creditPolicyOnLimitExceeded: 'WARN',
              };
        creditWarnings = await this.validateCreditRules(
          businessId,
          order.customer,
          'CREDITO',
          newTotal,
          effectiveCreditSettings,
        );
      }

      // 447b (#2): Ajustar reservas en pos_products bajo FOR UPDATE (bajar libera; subir valida stock - reservedStock)
      const deltaByProd = new Map<string, number>();
      const oldReservedByProd = new Map<string, number>();
      for (const it of order.items) {
        oldReservedByProd.set(
          it.productId,
          round3((oldReservedByProd.get(it.productId) || 0) + Number(it.reservedBaseQty || 0)),
        );
      }
      for (const adj of adjustments) {
        if (adj.deltaBaseQty !== 0) {
          deltaByProd.set(
            adj.item.productId,
            round3((deltaByProd.get(adj.item.productId) || 0) + adj.deltaBaseQty),
          );
        }
      }

      const sortedProdIds = Array.from(deltaByProd.keys()).sort();
      if (sortedProdIds.length > 0) {
        const lockedRows = await tx.$queryRaw<
          Array<{ id: string; name: string; stock: any; reservedStock: any }>
        >`
          SELECT id, name, stock, "reservedStock"
          FROM "pos_products"
          WHERE "businessId" = ${businessId}
            AND id = ANY(${sortedProdIds}::text[])
          ORDER BY id ASC
          FOR UPDATE
        `;
        const lockedMap = new Map(lockedRows.map((r) => [r.id, r]));

        const insufficient: Array<{
          productId: string;
          name: string;
          requested: number;
          available: number;
        }> = [];

        for (const pid of sortedProdIds) {
          const delta = deltaByProd.get(pid) || 0;
          if (delta > 0) {
            const row = lockedMap.get(pid);
            const stock = Number(row?.stock || 0);
            const reserved = Number(row?.reservedStock || 0);
            const freeBase = Math.max(0, round3(stock - reserved));
            if (freeBase < delta) {
              const oldOrderReserved = oldReservedByProd.get(pid) || 0;
              const maxTotalForOrder = round3(oldOrderReserved + freeBase);
              const matchingAdjs = adjustments.filter((a) => a.item.productId === pid);
              for (const ma of matchingAdjs) {
                const factor = Number(ma.item.unitsPerPresentation || 1) || 1;
                const availInUnit =
                  ma.item.presentationId != null
                    ? Math.floor(maxTotalForOrder / factor)
                    : round3(maxTotalForOrder / factor);
                insufficient.push({
                  productId: pid,
                  name: ma.item.productNameSnapshot,
                  requested: round3(ma.newPreparedQty + ma.newBonusQty),
                  available: Math.max(0, availInUnit),
                });
              }
            }
          }
        }

        if (insufficient.length > 0) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'INSUFFICIENT_STOCK',
            message: 'No hay suficiente de algunos productos.',
            items: insufficient,
          });
        }

        for (const pid of sortedProdIds) {
          const delta = deltaByProd.get(pid) || 0;
          if (delta !== 0) {
            await tx.$executeRaw`
              UPDATE "pos_products"
              SET "reservedStock" = GREATEST(0, "reservedStock" + ${delta}),
                  "updatedAt" = NOW()
              WHERE id = ${pid} AND "businessId" = ${businessId}
            `;
          }
        }
      }

      // 462a (#3): Validar componentes de combos (isRecipe) cuando se sube la cantidad a preparar
      const recipeCompDemand = new Map<
        string,
        { compName: string; totalNeeded: number }
      >();
      let hasRecipeIncrease = false;
      for (const it of order.items) {
        const prod = it.product as any;
        if (!prod?.isRecipe || !Array.isArray(prod.recipeComponents) || prod.recipeComponents.length === 0) {
          continue;
        }
        const adj = adjById.get(it.id);
        const effUnits = adj
          ? round3(adj.newPreparedQty + adj.newBonusQty)
          : round3(Number(it.preparedQty) + Number(it.bonusQty || 0));
        if (adj && effUnits > round3(adj.prevPreparedQty + adj.prevBonusQty)) {
          hasRecipeIncrease = true;
        }
        if (effUnits <= 0) continue;
        const factor = Number(it.unitsPerPresentation || 1) || 1;
        for (const rc of prod.recipeComponents) {
          const cp = rc.componentProduct;
          if (!cp || !cp.trackStock) continue;
          const compNeed = round3(effUnits * factor * Number(rc.quantity || 0));
          if (compNeed <= 0) continue;
          const entry = recipeCompDemand.get(cp.id) || {
            compName: cp.name,
            totalNeeded: 0,
          };
          entry.totalNeeded = round3(entry.totalNeeded + compNeed);
          recipeCompDemand.set(cp.id, entry);
        }
      }

      if (hasRecipeIncrease && recipeCompDemand.size > 0) {
        const compIds = Array.from(recipeCompDemand.keys()).sort();
        const compRows = await tx.$queryRaw<
          Array<{ id: string; name: string; stock: any; reservedStock: any }>
        >`
          SELECT id, name, stock, "reservedStock"
          FROM "pos_products"
          WHERE "businessId" = ${businessId}
            AND id = ANY(${compIds}::text[])
          ORDER BY id ASC
          FOR UPDATE
        `;
        const compMap = new Map(compRows.map((r) => [r.id, r]));
        const compInsufficient: Array<{
          productId: string;
          name: string;
          requested: number;
          available: number;
        }> = [];
        for (const cid of compIds) {
          const reqInfo = recipeCompDemand.get(cid)!;
          const row = compMap.get(cid);
          const avail = Math.max(
            0,
            round3(Number(row?.stock || 0) - Number(row?.reservedStock || 0)),
          );
          if (avail < reqInfo.totalNeeded) {
            compInsufficient.push({
              productId: cid,
              name: reqInfo.compName,
              requested: reqInfo.totalNeeded,
              available: avail,
            });
          }
        }
        if (compInsufficient.length > 0) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'INSUFFICIENT_STOCK',
            message: 'No hay suficiente existencia de los componentes del combo.',
            items: compInsufficient,
          });
        }
      }

      const now = new Date();
      const eventsToCreate: Array<{
        fromStatus: string;
        toStatus: string;
        actorId: string;
        actorName: string;
        actorRole: string;
        note: string;
        metadata: any;
      }> = [];

      for (const adj of adjustments) {
        await tx.posPreorderItem.update({
          where: { id: adj.item.id },
          data: {
            preparedQty: new Prisma.Decimal(adj.newPreparedQty.toFixed(3)),
            bonusQty: new Prisma.Decimal(adj.newBonusQty.toFixed(3)),
            reservedBaseQty: new Prisma.Decimal(adj.newReservedBaseQty.toFixed(3)),
            lineTotal: new Prisma.Decimal(adj.newLineTotal.toFixed(2)),
            shortageReason: adj.reason,
            shortageByUserId: user.sub,
            shortageAt: now,
          },
        });

        const bonusNotePart =
          adj.newBonusQty > 0 || adj.prevBonusQty > 0
            ? `, regalía: ${adj.prevBonusQty} → ${adj.newBonusQty}`
            : '';

        eventsToCreate.push({
          fromStatus: order.status,
          toStatus: order.status,
          actorId: user.sub,
          actorName,
          actorRole: user.role,
          note: `Bodega ajustó ${adj.item.productNameSnapshot}: ${adj.prevPreparedQty} → ${adj.newPreparedQty}${bonusNotePart} (pedido original: ${adj.orderedQty}) · ${adj.reason}`,
          metadata: {
            type: 'SHORTAGE',
            itemId: adj.item.id,
            productId: adj.item.productId,
            productName: adj.item.productNameSnapshot,
            orderedQty: adj.orderedQty,
            previousPreparedQty: adj.prevPreparedQty,
            preparedQty: adj.newPreparedQty,
            previousBonusQty: adj.prevBonusQty,
            bonusQty: adj.newBonusQty,
            deltaBaseQty: adj.deltaBaseQty,
            releasedBaseQty: adj.releaseBaseQty,
            reason: adj.reason,
            previousTotal,
            newTotal,
          },
        });
      }

      // 447b (#6): Revocar enlace PDF compartido si existía
      const revokeRes = await tx.posReceiptLink.updateMany({
        where: {
          preorderId: order.id,
          businessId,
          revokedAt: null,
        },
        data: {
          revokedAt: now,
        },
      });
      const shareLinkInvalidated = revokeRes.count > 0;

      const beforeShortageSnapshot = {
        orderNumber: order.orderNumber,
        customerId: order.customerId,
        customerName: order.customer?.name ?? null,
        status: order.status,
        total: previousTotal,
        items: order.items.map((it) => this.formatAuditOrderItem(it)),
      };

      const updatedOrder = await tx.posPreorder.update({
        where: { id: order.id },
        data: {
          subtotal: new Prisma.Decimal(newSubtotal.toFixed(2)),
          total: new Prisma.Decimal(newTotal.toFixed(2)),
          ...(order.paymentCondition === 'CREDITO'
            ? {
                creditWarningSnapshot:
                  creditWarnings.length > 0 ? creditWarnings : Prisma.DbNull,
              }
            : {}),
          events: {
            create: eventsToCreate,
          },
        },
        include: {
          items: true,
          events: { orderBy: { createdAt: 'asc' } },
          customer: true,
          route: { select: { id: true, name: true } },
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: user.sub,
          userRole: user.role,
          action: 'PREVENTA_ORDER_ADJUSTED',
          entityType: 'PosPreorder',
          entityId: updatedOrder.id,
          before: beforeShortageSnapshot,
          after: {
            orderNumber: updatedOrder.orderNumber,
            customerId: updatedOrder.customerId,
            customerName: updatedOrder.customer?.name ?? null,
            status: updatedOrder.status,
            total: Number(updatedOrder.total),
            items: updatedOrder.items.map((it) => this.formatAuditOrderItem(it)),
          },
          reason: adjustments.map((a) => a.reason).filter(Boolean).join(' · ') || undefined,
          terminalId: auditMeta?.terminalId,
          ipAddress: auditMeta?.ipAddress,
        },
        tx,
      );

      const shortageUserNames = await this.loadShortageUserNamesMap(tx, [updatedOrder]);
      return {
        updated: updatedOrder,
        warnings: creditWarnings,
        shareLinkInvalidated,
        shortageUserNames,
      };
    });

    return this.formatOrder(txOut.updated, {
      warnings: txOut.warnings,
      shortageUserNames: txOut.shortageUserNames,
      shareLinkInvalidated: txOut.shareLinkInvalidated,
    });
  }

  async markOrdersReady(
    businessId: string,
    dto: BatchPreorderIdsDto,
    user: JwtPayload,
    auditMeta?: { terminalId?: string; ipAddress?: string },
  ) {
    const uniqueIds = Array.from(
      new Set((dto.orderIds || []).map((id) => id.trim()).filter(Boolean)),
    );
    if (uniqueIds.length === 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'EMPTY_ORDER_IDS',
        message: 'Debés seleccionar al menos un pedido.',
      });
    }

    const actorUser = await this.prisma.user.findUnique({
      where: { id: user.sub },
      select: { id: true, name: true },
    });
    const actorName = actorUser?.name || user.name || 'Usuario';

    return this.prisma.$transaction(async (tx) => {
      const sortedIds = [...uniqueIds].sort();
      const locked = await tx.$queryRaw<
        Array<{ id: string; orderNumber: string; status: string }>
      >`
        SELECT id, "orderNumber", status
        FROM "pos_preorders"
        WHERE "businessId" = ${businessId}
          AND id = ANY(${sortedIds}::text[])
        ORDER BY id ASC
        FOR UPDATE
      `;
      const foundMap = new Map(locked.map((r) => [r.id, r]));

      const updatedOrders: any[] = [];
      const ignored: Array<{
        id: string;
        orderNumber: string | null;
        currentStatus: string | null;
        reason: string;
      }> = [];

      for (const id of uniqueIds) {
        const row = foundMap.get(id);
        if (!row) {
          ignored.push({
            id,
            orderNumber: null,
            currentStatus: null,
            reason: 'Pedido no encontrado.',
          });
          continue;
        }
        if (row.status !== 'PREPARING') {
          ignored.push({
            id: row.id,
            orderNumber: row.orderNumber,
            currentStatus: row.status,
            reason: `El pedido ${row.orderNumber} no está en preparación (actual: ${row.status}).`,
          });
          continue;
        }

        const upd = await tx.posPreorder.update({
          where: { id: row.id },
          data: {
            status: 'READY',
            events: {
              create: {
                fromStatus: 'PREPARING',
                toStatus: 'READY',
                actorId: user.sub,
                actorName,
                actorRole: user.role,
                note: 'Pedido listo para entrega',
              },
            },
          },
          include: {
            items: true,
            events: { orderBy: { createdAt: 'asc' } },
            customer: true,
            route: { select: { id: true, name: true } },
          },
        });

        await this.auditService.record(
          {
            businessId,
            userId: user.sub,
            userRole: user.role,
            action: 'PREVENTA_ORDER_READY',
            entityType: 'PosPreorder',
            entityId: upd.id,
            before: {
              orderNumber: upd.orderNumber,
              customerId: upd.customerId,
              customerName: upd.customer?.name ?? null,
              status: 'PREPARING',
            },
            after: {
              orderNumber: upd.orderNumber,
              customerId: upd.customerId,
              customerName: upd.customer?.name ?? null,
              status: 'READY',
            },
            terminalId: auditMeta?.terminalId,
            ipAddress: auditMeta?.ipAddress,
          },
          tx,
        );

        updatedOrders.push(this.formatOrder(upd));
      }

      return {
        updatedCount: updatedOrders.length,
        updatedIds: updatedOrders.map((o) => o.id),
        orders: updatedOrders,
        ignored,
      };
    });
  }

  async getLoadingList(
    businessId: string,
    query: { deliveryDate?: string; routeId?: string; statuses?: string },
  ) {
    const allowedStatuses = new Set([
      'RAISED',
      'PREPARING',
      'READY',
      'DELIVERED',
      'PARTIALLY_DELIVERED',
      'NOT_DELIVERED',
      'CANCELLED',
    ]);
    const rawStatuses = query.statuses?.trim()
      ? query.statuses
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter((s) => allowedStatuses.has(s))
      : ['PREPARING', 'READY'];
    const statusList = rawStatuses.length > 0 ? rawStatuses : ['PREPARING', 'READY'];

    const where: Prisma.PosPreorderWhereInput = {
      businessId,
      status: { in: statusList },
      ...(query.deliveryDate?.trim() ? { deliveryDate: query.deliveryDate.trim() } : {}),
      ...(query.routeId?.trim() ? { routeId: query.routeId.trim() } : {}),
    };

    const orders = await this.prisma.posPreorder.findMany({
      where,
      include: {
        customer: { select: { id: true, name: true } },
        route: { select: { id: true, name: true } },
        items: {
          include: {
            product: {
              select: {
                id: true,
                name: true,
                barcode: true,
                sku: true,
                unit: true,
                baseUnitName: true,
              },
            },
          },
        },
      },
      orderBy: [{ deliveryDate: 'asc' }, { orderNumber: 'asc' }],
    });

    const customerIds = new Set<string>();
    let totalAmount = 0;

    type BreakdownEntry = {
      presentationId: string | null;
      unitName: string;
      unitsPerPresentation: number;
      qty: number;
    };

    const prodAgg = new Map<
      string,
      {
        productId: string;
        name: string;
        barcode: string | null;
        sku: string | null;
        baseUnit: string;
        totalBaseQty: number;
        breakdownMap: Map<string, BreakdownEntry>;
        orders: Array<{
          orderId: string;
          orderNumber: string;
          customerId: string;
          customerName: string;
          sellerId: string;
          sellerName: string;
          routeId: string | null;
          routeName: string | null;
          deliveryDate: string;
          status: string;
          qty: number;
          chargedQty: number;
          bonusQty: number;
          unitName: string;
          unitsPerPresentation: number;
          baseQty: number;
        }>;
      }
    >();

    for (const order of orders) {
      customerIds.add(order.customerId);
      totalAmount = round2(totalAmount + Number(order.total || 0));

      for (const item of order.items) {
        const preparedQty = round3(Number(item.preparedQty || 0));
        const bonusQty = round3(Number(item.bonusQty || 0));
        const totalQty = round3(preparedQty + bonusQty);
        if (totalQty <= 0) continue;

        const factor = round3(Number(item.unitsPerPresentation || 1));
        const baseQty = round3(totalQty * factor);
        const baseUnit =
          item.product?.baseUnitName?.trim() || item.product?.unit || 'UND';

        let entry = prodAgg.get(item.productId);
        if (!entry) {
          entry = {
            productId: item.productId,
            name: item.product?.name || item.productNameSnapshot,
            barcode: item.product?.barcode ?? null,
            sku: item.product?.sku ?? null,
            baseUnit,
            totalBaseQty: 0,
            breakdownMap: new Map(),
            orders: [],
          };
          prodAgg.set(item.productId, entry);
        }

        entry.totalBaseQty = round3(entry.totalBaseQty + baseQty);

        const isBase = !item.presentationId && factor === 1;
        const bKey = isBase
          ? 'BASE'
          : `${item.presentationId || item.unitNameSnapshot}::${factor}`;
        const existingBreakdown = entry.breakdownMap.get(bKey);
        if (existingBreakdown) {
          existingBreakdown.qty = round3(existingBreakdown.qty + totalQty);
        } else {
          entry.breakdownMap.set(bKey, {
            presentationId: item.presentationId ?? null,
            unitName: isBase ? baseUnit : item.unitNameSnapshot,
            unitsPerPresentation: factor,
            qty: totalQty,
          });
        }

        entry.orders.push({
          orderId: order.id,
          orderNumber: order.orderNumber,
          customerId: order.customerId,
          customerName: order.customer?.name || 'Cliente',
          sellerId: order.sellerId,
          sellerName: order.sellerNameSnapshot,
          routeId: order.routeId ?? null,
          routeName: order.route?.name ?? null,
          deliveryDate: order.deliveryDate,
          status: order.status,
          qty: totalQty,
          chargedQty: preparedQty,
          bonusQty,
          unitName: item.unitNameSnapshot,
          unitsPerPresentation: factor,
          baseQty,
        });
      }
    }

    const products = Array.from(prodAgg.values())
      .sort((a, b) => a.name.localeCompare(b.name, 'es'))
      .map((entry) => {
        const breakdown = Array.from(entry.breakdownMap.values()).sort(
          (a, b) => b.unitsPerPresentation - a.unitsPerPresentation,
        );
        const breakdownLabel = formatBreakdownLabel(breakdown);

        return {
          productId: entry.productId,
          name: entry.name,
          barcode: entry.barcode,
          sku: entry.sku,
          baseUnit: entry.baseUnit,
          totalBaseQty: entry.totalBaseQty,
          breakdown,
          breakdownLabel,
          orders: entry.orders,
        };
      });

    return {
      filters: {
        deliveryDate: query.deliveryDate?.trim() || null,
        routeId: query.routeId?.trim() || null,
        statuses: statusList,
      },
      summary: {
        ordersCount: orders.length,
        customersCount: customerIds.size,
        productsCount: products.length,
        totalAmount,
      },
      products,
    };
  }

  async getPickSheet(businessId: string, orderId: string, user: JwtPayload) {
    const order = await this.prisma.posPreorder.findFirst({
      where: { id: orderId, businessId },
      include: {
        customer: true,
        route: { select: { id: true, name: true } },
        items: {
          include: {
            product: {
              select: {
                barcode: true,
                sku: true,
                unit: true,
                baseUnitName: true,
              },
            },
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'PREORDER_NOT_FOUND',
        message: 'Pedido no encontrado.',
      });
    }

    if (user.role === UserRole.CAJERO && order.status !== 'READY') {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'PREORDER_NOT_FOUND',
        message: 'Pedido no encontrado.',
      });
    }

    const hasCartera = await this.businessProductsService.isActive(
      businessId,
      BusinessProductType.CARTERA_COBRO,
    );

    let customerCredit: {
      balance: number;
      creditLimit: number | null;
      available: number | null;
      overdueCount: number;
      overdueAmount: number;
    } | null = null;

    if (hasCartera && order.customer) {
      const { map } = await this.customersService.buildCreditSummaryMap(businessId, [
        order.customer,
      ]);
      customerCredit = map.get(order.customer.id) || {
        balance: 0,
        creditLimit: order.customer.creditLimit ?? null,
        available: order.customer.creditLimit ?? null,
        overdueCount: 0,
        overdueAmount: 0,
      };
    }

    const shortageUserNames = await this.loadShortageUserNamesMap(this.prisma, [order]);
    const adjMeta = this.computeOrderAdjustmentMeta(order.items, shortageUserNames);

    return {
      id: order.id,
      orderNumber: order.orderNumber,
      status: order.status,
      deliveryDate: order.deliveryDate,
      paymentCondition: order.paymentCondition,
      creditTermDays: order.creditTermDays ?? null,
      notes: order.notes ?? null,
      subtotal: Number(new Prisma.Decimal(order.subtotal.toString()).toDecimalPlaces(2)),
      total: Number(new Prisma.Decimal(order.total.toString()).toDecimalPlaces(2)),
      deliveredTotal:
        order.deliveredTotal != null
          ? Number(new Prisma.Decimal(order.deliveredTotal.toString()).toDecimalPlaces(2))
          : null,
      hasAdjustments: adjMeta.hasAdjustments,
      shortageByName: adjMeta.shortageByName,
      shortageAt: adjMeta.shortageAt,
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
      customer: {
        id: order.customer.id,
        name: order.customer.name,
        contactName: order.customer.contactName ?? null,
        ruc: order.customer.ruc ?? null,
        address: order.customer.lastAddressText ?? null,
        reference: order.customer.deliveryReference ?? null,
        phone: order.customer.phone ?? null,
        whatsapp: order.customer.whatsapp ?? null,
        latitude: order.customer.lastLatitude ?? null,
        longitude: order.customer.lastLongitude ?? null,
      },
      sellerId: order.sellerId,
      sellerName: order.sellerNameSnapshot,
      seller: {
        id: order.sellerId,
        name: order.sellerNameSnapshot,
      },
      route: order.route ? { id: order.route.id, name: order.route.name } : null,
      items: order.items.map((it) => ({
        id: it.id,
        productId: it.productId,
        presentationId: it.presentationId ?? null,
        productName: it.productNameSnapshot,
        barcode: it.product?.barcode ?? null,
        sku: it.product?.sku ?? null,
        unitName: it.unitNameSnapshot,
        unitsPerPresentation: Number(it.unitsPerPresentation),
        orderedQty: Number(it.orderedQty),
        preparedQty: Number(it.preparedQty),
        bonusQty: Number(it.bonusQty || 0),
        totalPreparedQty: round3(Number(it.preparedQty) + Number(it.bonusQty || 0)),
        deliveredQty: it.deliveredQty != null ? Number(it.deliveredQty) : null,
        deliveredBonusQty: it.deliveredBonusQty != null ? Number(it.deliveredBonusQty) : null,
        unitPrice: Number(new Prisma.Decimal(it.unitPrice.toString()).toDecimalPlaces(2)),
        priceTierApplied: it.priceTierApplied,
        lineTotal: Number(new Prisma.Decimal(it.lineTotal.toString()).toDecimalPlaces(2)),
        shortageReason: it.shortageReason ?? null,
        shortageByUserId: it.shortageByUserId ?? null,
        shortageByName: it.shortageByUserId
          ? (shortageUserNames.get(it.shortageByUserId) ?? null)
          : null,
        shortageAt: it.shortageAt ?? null,
      })),
      previousBalance: customerCredit ? customerCredit.balance : null,
      customerCredit,
    };
  }

  // ─── 323a: Entrega y no entregado ───

  private async buildIdempotentDeliveryResponse(
    businessId: string,
    order: any,
    userRole: string,
  ) {
    const sale = order.saleId
      ? await this.salesService.findOne(order.saleId, businessId, userRole)
      : null;
    return {
      order: this.formatOrder(order, { idempotentReplay: true }),
      sale,
      idempotentReplay: true,
    };
  }

  async deliverOrder(
    businessId: string,
    orderId: string,
    dto: DeliverPreorderDto,
    user: JwtPayload,
    clientInfo?: {
      deviceId?: string;
      clientPlatform?: string;
      terminalId?: string;
      ipAddress?: string;
    },
  ) {
    const cleanReqId = dto?.clientRequestId?.trim() || null;

    // 1. Idempotencia previa fuera de transacción
    if (cleanReqId) {
      const existingByReq = await this.prisma.posPreorder.findUnique({
        where: {
          businessId_deliveryClientRequestId: {
            businessId,
            deliveryClientRequestId: cleanReqId,
          },
        },
        include: {
          items: true,
          events: { orderBy: { createdAt: 'asc' } },
          customer: true,
          route: { select: { id: true, name: true } },
        },
      });
      if (existingByReq) {
        if (existingByReq.id !== orderId) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'DUPLICATE_DELIVERY_REQUEST',
            message: 'Este identificador de entrega ya fue usado en otro pedido.',
          });
        }
        return this.buildIdempotentDeliveryResponse(businessId, existingByReq, user.role);
      }
    }

    const settings = await this.prisma.posPreventaSettings.upsert({
      where: { businessId },
      create: { businessId },
      update: {},
    });

    const actorUser = await this.prisma.user.findUnique({
      where: { id: user.sub },
      select: { id: true, name: true },
    });
    const actorName = actorUser?.name || user.name || 'Usuario';

    const postCommitHooks: Array<() => void> = [];
    try {
      const txResult = await this.prisma.$transaction(async (tx) => {
        await tx.$queryRaw`
          SELECT id FROM "pos_preorders"
          WHERE id = ${orderId} AND "businessId" = ${businessId}
          FOR UPDATE
        `;

        const order = await tx.posPreorder.findFirst({
          where: { id: orderId, businessId },
          include: {
            items: {
              include: {
                product: { select: { id: true, barcode: true, trackStock: true } },
              },
            },
            events: { orderBy: { createdAt: 'asc' } },
            customer: true,
            route: { select: { id: true, name: true } },
          },
        });

        if (!order) {
          throw new NotFoundException({
            statusCode: 404,
            error: 'Not Found',
            code: 'PREORDER_NOT_FOUND',
            message: 'Pedido no encontrado.',
          });
        }

        // Re-chequear idempotencia dentro del lock
        if (cleanReqId && order.deliveryClientRequestId === cleanReqId) {
          return { replay: true as const, order };
        }

        if (order.status !== 'READY') {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'INVALID_PREORDER_STATUS',
            message: 'Solo podés registrar la entrega de pedidos que estén listos.',
          });
        }

        // Resolver cantidades entregadas (cobradas y regalía) por línea
        const allowOverDispatch = Boolean(settings.allowOverDispatch);
        const canOverDispatchByRole =
          user.role === UserRole.ENCARGADO || user.role === UserRole.SUPERADMIN;
        const deliveredByItemId = new Map<string, number>();
        const deliveredBonusByItemId = new Map<string, number>();
        const overDispatchedAtDelivery: Array<{
          itemId: string;
          productName: string;
          orderedQty: number;
          preparedQty: number;
          deliveredQty: number;
          preparedBonusQty: number;
          deliveredBonusQty: number;
        }> = [];

        if (dto?.items !== undefined) {
          const itemById = new Map(order.items.map((it) => [it.id, it]));
          const seen = new Set<string>();
          for (const inp of dto.items) {
            const cleanItemId = inp.itemId.trim();
            if (seen.has(cleanItemId)) {
              throw new BadRequestException({
                statusCode: 400,
                error: 'Bad Request',
                code: 'DUPLICATE_PREORDER_ITEM',
                message: 'Enviaste una línea repetida en la entrega.',
              });
            }
            seen.add(cleanItemId);

            const item = itemById.get(cleanItemId);
            if (!item) {
              throw new BadRequestException({
                statusCode: 400,
                error: 'Bad Request',
                code: 'INVALID_PREORDER_ITEM',
                message: 'Una de las líneas indicadas no pertenece a este pedido.',
              });
            }
            const preparedQty = round3(Number(item.preparedQty));
            const preparedBonusQty = round3(Number(item.bonusQty || 0));
            const deliveredQty = round3(Number(inp.deliveredQty));
            const bonusProvided =
              inp.deliveredBonusQty !== undefined && inp.deliveredBonusQty !== null;
            const deliveredBonusQty = bonusProvided
              ? round3(Number(inp.deliveredBonusQty))
              : preparedBonusQty;

            if (!Number.isFinite(deliveredQty) || deliveredQty < 0) {
              throw new BadRequestException({
                statusCode: 400,
                error: 'Bad Request',
                code: 'INVALID_QUANTITY',
                message: `La cantidad entregada de "${item.productNameSnapshot}" no puede ser negativa.`,
              });
            }
            if (!Number.isFinite(deliveredBonusQty) || deliveredBonusQty < 0) {
              throw new BadRequestException({
                statusCode: 400,
                error: 'Bad Request',
                code: 'INVALID_QUANTITY',
                message: `La cantidad de regalía entregada de "${item.productNameSnapshot}" no puede ser negativa.`,
              });
            }

            const exceedsPreparedCharged = deliveredQty > preparedQty;
            const exceedsPreparedBonus = deliveredBonusQty > preparedBonusQty;

            if (exceedsPreparedCharged || exceedsPreparedBonus) {
              // 462a (Decisión #1): CAJERO solo entrega hasta lo preparado, sin regalías nuevas ni PIN
              if (!canOverDispatchByRole) {
                throw new ForbiddenException({
                  statusCode: 403,
                  error: 'Forbidden',
                  code: 'OVER_DISPATCH_FORBIDDEN',
                  message:
                    'Solo un encargado puede despachar más de lo preparado o agregar regalías.',
                });
              }
              if (!allowOverDispatch) {
                if (exceedsPreparedCharged) {
                  throw new BadRequestException({
                    statusCode: 400,
                    error: 'Bad Request',
                    code: 'DELIVERED_EXCEEDS_PREPARED',
                    message: `No podés entregar más de lo preparado (${preparedQty} ${item.unitNameSnapshot} de "${item.productNameSnapshot}").`,
                  });
                }
                throw new BadRequestException({
                  statusCode: 400,
                  error: 'Bad Request',
                  code: 'OVER_DISPATCH_NOT_ALLOWED',
                  message:
                    'Este negocio no tiene habilitado despachar más de lo pedido ni agregar regalías.',
                });
              }

              overDispatchedAtDelivery.push({
                itemId: item.id,
                productName: item.productNameSnapshot,
                orderedQty: round3(Number(item.orderedQty)),
                preparedQty,
                deliveredQty,
                preparedBonusQty,
                deliveredBonusQty,
              });
            }

            deliveredByItemId.set(cleanItemId, deliveredQty);
            deliveredBonusByItemId.set(cleanItemId, deliveredBonusQty);
          }
          for (const it of order.items) {
            if (!deliveredByItemId.has(it.id)) {
              deliveredByItemId.set(it.id, 0);
              deliveredBonusByItemId.set(it.id, 0);
            }
          }
        } else {
          for (const it of order.items) {
            deliveredByItemId.set(it.id, round3(Number(it.preparedQty)));
            deliveredBonusByItemId.set(it.id, round3(Number(it.bonusQty || 0)));
          }
        }

        const deliveredLines = order.items
          .map((item) => ({
            item,
            deliveredQty: deliveredByItemId.get(item.id) ?? 0,
            deliveredBonusQty: deliveredBonusByItemId.get(item.id) ?? 0,
          }))
          .filter((l) => l.deliveredQty > 0 || l.deliveredBonusQty > 0);

        if (deliveredLines.length === 0) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'NOTHING_DELIVERED',
            message: 'No se entregó nada. Marcá el pedido como no entregado.',
          });
        }

        const hasAnyChargedDelivered = deliveredLines.some((l) => l.deliveredQty > 0);
        if (!hasAnyChargedDelivered) {
          throw new UnprocessableEntityException({
            statusCode: 422,
            error: 'Unprocessable Entity',
            code: 'PREORDER_NO_CHARGED_ITEMS',
            message: 'El pedido necesita al menos 1 unidad cobrada.',
          });
        }

        const paymentCondition = (
          dto?.paymentCondition ||
          order.paymentCondition ||
          'CONTADO'
        ).toUpperCase() as 'CONTADO' | 'CREDITO';

        // Verificar turno abierto del usuario que registra la entrega (405a: separar web vs desktop solo si X-Client-Platform empieza con web)
        const isWeb = isWebClientPlatform(clientInfo?.clientPlatform);
        const cleanDeviceId = clientInfo?.deviceId?.trim() || null;
        let openShift: { id: string } | null = null;
        if (dto?.cashRegisterId) {
          openShift = await tx.cashRegister.findFirst({
            where: {
              id: dto.cashRegisterId.trim(),
              businessId,
              cashierId: user.sub,
              status: 'OPEN',
              ...(isWeb ? { registerSource: 'WEB' } : NON_WEB_REGISTER_SOURCE_WHERE),
            },
            select: { id: true },
          });
        } else if (isWeb) {
          openShift = await tx.cashRegister.findFirst({
            where: {
              businessId,
              cashierId: user.sub,
              status: 'OPEN',
              registerSource: 'WEB',
            },
            select: { id: true },
            orderBy: { openedAt: 'desc' },
          });
        } else {
          if (cleanDeviceId) {
            openShift = await tx.cashRegister.findFirst({
              where: {
                businessId,
                deviceId: cleanDeviceId,
                status: 'OPEN',
                ...NON_WEB_REGISTER_SOURCE_WHERE,
              },
              select: { id: true },
              orderBy: { openedAt: 'desc' },
            });
          }
          if (!openShift) {
            openShift = await tx.cashRegister.findFirst({
              where: {
                businessId,
                cashierId: user.sub,
                status: 'OPEN',
                ...NON_WEB_REGISTER_SOURCE_WHERE,
              },
              select: { id: true },
              orderBy: { openedAt: 'desc' },
            });
          }
        }

        if (paymentCondition === 'CONTADO') {
          if (!openShift) {
            throw new ConflictException({
              statusCode: 409,
              error: 'Conflict',
              code: 'NO_OPEN_SHIFT',
              message: 'Abrí caja para registrar entregas de contado.',
            });
          }
          if (
            dto?.paymentMethod === PosPaymentMethod.CREDITO ||
            dto?.payments?.some((p) => p.method === PosPaymentMethod.CREDITO)
          ) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'INVALID_PAYMENT_METHOD',
              message: 'Para entregar de contado no podés usar método de pago crédito.',
            });
          }
        } else {
          const hasCartera = await this.businessProductsService.isActive(
            businessId,
            BusinessProductType.CARTERA_COBRO,
            new Date(),
            tx,
          );
          if (
            !hasCartera ||
            (order.customer.paymentCondition || 'CONTADO').toUpperCase() !== 'CREDITO'
          ) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'CREDIT_NOT_ALLOWED',
              message: 'Este cliente compra de contado.',
            });
          }
          if (!openShift && !settings.allowCreditDeliveryWithoutShift) {
            throw new ConflictException({
              statusCode: 409,
              error: 'Conflict',
              code: 'NO_OPEN_SHIFT',
              message: 'Abrí caja para registrar entregas a crédito.',
            });
          }
        }

        // Liberar TODA la reserva de este pedido antes de invocar SalesService.create()
        // para que SalesService vea las unidades reservadas como disponibles y solo descuente lo entregado.
        // 471d: Incluir TODOS los productos del pedido y sus componentes de combos/recetas
        // en un solo bloqueo ORDER BY id ASC FOR UPDATE antes de entrar a SalesService.create()
        // (que luego bloquea businesses), evitando deadlocks AB-BA.
        const releaseByProd = new Map<string, number>();
        const deliverOrderProdIds = new Set<string>();
        for (const it of order.items) {
          if (it.productId) deliverOrderProdIds.add(it.productId);
          const qty = round3(Number(it.reservedBaseQty || 0));
          if (qty > 0) {
            releaseByProd.set(it.productId, round3((releaseByProd.get(it.productId) || 0) + qty));
          }
        }
        const seedDeliverIds = Array.from(deliverOrderProdIds);
        const deliverCompLinks =
          seedDeliverIds.length > 0
            ? await tx.productComponent.findMany({
                where: { businessId, parentProductId: { in: seedDeliverIds } },
                select: { componentProductId: true },
              })
            : [];
        const allDeliverLockIds = Array.from(
          new Set<string>([
            ...seedDeliverIds,
            ...deliverCompLinks.map((c) => c.componentProductId).filter(Boolean),
          ]),
        ).sort();
        if (allDeliverLockIds.length > 0) {
          await tx.$queryRaw`
            SELECT id FROM "pos_products"
            WHERE "businessId" = ${businessId}
              AND id = ANY(${allDeliverLockIds}::text[])
            ORDER BY id ASC
            FOR UPDATE
          `;
        }
        const sortedProdIds = Array.from(releaseByProd.keys()).sort();
        for (const pid of sortedProdIds) {
          const dec = releaseByProd.get(pid) || 0;
          if (dec > 0) {
            await tx.$executeRaw`
              UPDATE "pos_products"
              SET "reservedStock" = GREATEST(0, "reservedStock" - ${dec}),
                  "updatedAt" = NOW()
              WHERE id = ${pid} AND "businessId" = ${businessId}
            `;
          }
        }

        await tx.posPreorderItem.updateMany({
          where: { preorderId: order.id },
          data: { reservedBaseQty: new Prisma.Decimal(0) },
        });

        // Armar CreateSaleDto reutilizando el patrón de PresaleTicketsService.charge()
        const deliveredSubtotal = round2(
          deliveredLines.reduce(
            (acc, l) => acc + round2(l.deliveredQty * Number(l.item.unitPrice)),
            0,
          ),
        );

        // 462a: Separar unidades cobradas y unidades de regalía en líneas distintas de la venta
        // (las regalías van a C$0 con isBonus=true para reflejar costo en reportes y separar devoluciones)
        const saleItemsPayload: Array<Record<string, any>> = [];
        for (const l of deliveredLines) {
          if (l.deliveredQty > 0) {
            saleItemsPayload.push({
              productId: l.item.productId,
              presentationId: l.item.presentationId || undefined,
              productName: l.item.productNameSnapshot,
              barcode: l.item.product?.barcode || undefined,
              unitPrice: round2(Number(l.item.unitPrice)),
              quantity: l.deliveredQty,
              priceTier: l.item.priceTierApplied,
              isBonus: false,
            });
          }
          if (l.deliveredBonusQty > 0) {
            saleItemsPayload.push({
              productId: l.item.productId,
              presentationId: l.item.presentationId || undefined,
              productName: l.item.productNameSnapshot,
              barcode: l.item.product?.barcode || undefined,
              unitPrice: 0,
              quantity: l.deliveredBonusQty,
              priceTier: l.item.priceTierApplied,
              isBonus: true,
            });
          }
        }

        const saleDto: any = {
          cashRegisterId: openShift ? openShift.id : undefined,
          channel: 'MOSTRADOR',
          customerId: order.customerId,
          customerName: order.customer.name,
          customerPhone: order.customer.phone || undefined,
          customerRuc: order.customer.ruc || undefined,
          sellerId: order.sellerId,
          sellerName: order.sellerNameSnapshot,
          applyPromotions: false,
          notes: dto?.notes?.trim()
            ? `${dto.notes.trim()} [Preventa ${order.orderNumber}]`
            : `[Preventa ${order.orderNumber}]`,
          approvalToken: dto?.approvalToken,
          items: saleItemsPayload,
        };

        if (paymentCondition === 'CREDITO') {
          const termDays = Math.max(
            1,
            Number(order.creditTermDays ?? order.customer.creditTermDays ?? 30),
          );
          const dueDate = new Date(Date.now() + termDays * 24 * 60 * 60 * 1000);
          saleDto.paymentMethod = PosPaymentMethod.CREDITO;
          saleDto.creditDueDate = dueDate.toISOString();
        } else if (dto?.payments && dto.payments.length > 0) {
          saleDto.payments = dto.payments;
        } else if (dto?.currency && dto.currency.trim().toUpperCase() !== 'NIO') {
          saleDto.payments = [
            {
              method: dto.paymentMethod || PosPaymentMethod.EFECTIVO,
              amount: deliveredSubtotal,
              amountTendered: dto.amountPaid != null ? dto.amountPaid : deliveredSubtotal,
              currency: dto.currency.trim().toUpperCase(),
              exchangeRate: dto.exchangeRate,
              bankId: dto.bankId,
              bankName: dto.bankName,
              reference: dto.reference,
            },
          ];
        } else {
          saleDto.paymentMethod = dto?.paymentMethod || PosPaymentMethod.EFECTIVO;
          saleDto.amountPaid = dto?.amountPaid;
          saleDto.bankId = dto?.bankId;
          saleDto.bankName = dto?.bankName;
          saleDto.reference = dto?.reference;
        }

        let sale: any;
        try {
          sale = await this.salesService.create(
            saleDto,
            businessId,
            user.sub,
            user.role,
            {
              channel: isWeb ? 'WEB' : 'DESKTOP',
              deviceId: cleanDeviceId,
              platform: clientInfo?.clientPlatform,
            },
            tx,
            {
              allowFixedPrices: true,
              skipOpenShiftCheck:
                paymentCondition === 'CREDITO' &&
                Boolean(settings.allowCreditDeliveryWithoutShift),
              postCommitHooks,
            },
          );
        } catch (saleErr: any) {
          const resp = saleErr?.getResponse?.();
          if (resp?.code === 'CREDIT_LIMIT_EXCEEDED') {
            throw new UnprocessableEntityException({
              statusCode: 422,
              error: 'Unprocessable Entity',
              code: 'CREDIT_LIMIT_EXCEEDED',
              message:
                'Este pedido supera el límite de crédito del cliente. Podés cobrarlo de contado o marcarlo como no entregado.',
              details: resp?.message?.details ?? {
                limit: resp?.limit,
                balance: resp?.balance,
                requested: resp?.requested,
              },
            });
          }
          throw saleErr;
        }

        // Guardar deliveredQty y deliveredBonusQty por línea (+ auditoría si se sobre-despachó en entrega)
        const deliveryNow = new Date();
        const overDispatchItemIds = new Set(overDispatchedAtDelivery.map((o) => o.itemId));
        for (const it of order.items) {
          const delQty = deliveredByItemId.get(it.id) ?? 0;
          const delBonusQty = deliveredBonusByItemId.get(it.id) ?? 0;
          const wasOverDispatched = overDispatchItemIds.has(it.id);
          await tx.posPreorderItem.update({
            where: { id: it.id },
            data: {
              deliveredQty: new Prisma.Decimal(delQty.toFixed(3)),
              deliveredBonusQty: new Prisma.Decimal(delBonusQty.toFixed(3)),
              ...(wasOverDispatched
                ? {
                    shortageByUserId: user.sub,
                    shortageAt: deliveryNow,
                    shortageReason: it.shortageReason || 'Ajuste en entrega',
                  }
                : {}),
            },
          });
        }

        const isComplete = order.items.every(
          (it) =>
            round3(deliveredByItemId.get(it.id) ?? 0) >= round3(Number(it.preparedQty)) &&
            round3(deliveredBonusByItemId.get(it.id) ?? 0) >= round3(Number(it.bonusQty || 0)),
        );
        const nextStatus = isComplete ? 'DELIVERED' : 'PARTIALLY_DELIVERED';
        const deliveredTotal = round2(Number(sale.total));

        const updatedOrder = await tx.posPreorder.update({
          where: { id: order.id },
          data: {
            status: nextStatus,
            paymentCondition,
            deliveredTotal: new Prisma.Decimal(deliveredTotal.toFixed(2)),
            saleId: sale.id,
            deliveryClientRequestId: cleanReqId,
            events: {
              create: {
                fromStatus: 'READY',
                toStatus: nextStatus,
                actorId: user.sub,
                actorName,
                actorRole: user.role,
                note: isComplete
                  ? `Pedido entregado por ${actorName} · Comprobante ${sale.invoiceNumber}`
                  : `Entrega parcial registrada por ${actorName} · Comprobante ${sale.invoiceNumber}`,
                metadata: {
                  saleId: sale.id,
                  invoiceNumber: sale.invoiceNumber,
                  deliveredTotal,
                  paymentCondition,
                  ...(overDispatchedAtDelivery.length > 0
                    ? { overDispatchedAtDelivery }
                    : {}),
                },
              },
            },
          },
          include: {
            items: true,
            events: { orderBy: { createdAt: 'asc' } },
            customer: true,
            route: { select: { id: true, name: true } },
          },
        });

        await this.auditService.record(
          {
            businessId,
            userId: user.sub,
            userRole: user.role,
            action: isComplete
              ? 'PREVENTA_ORDER_DELIVERED'
              : 'PREVENTA_ORDER_PARTIALLY_DELIVERED',
            entityType: 'PosPreorder',
            entityId: updatedOrder.id,
            before: {
              orderNumber: order.orderNumber,
              customerId: order.customerId,
              customerName: updatedOrder.customer?.name ?? null,
              status: order.status,
              orderedTotal: Number(order.total),
              items: order.items.map((it) => this.formatAuditOrderItem(it)),
            },
            after: {
              orderNumber: updatedOrder.orderNumber,
              customerId: updatedOrder.customerId,
              customerName: updatedOrder.customer?.name ?? null,
              status: nextStatus,
              isPartial: !isComplete,
              saleId: sale.id,
              invoiceNumber: sale.invoiceNumber,
              paymentCondition,
              deliveredTotal,
              items: updatedOrder.items.map((it) => this.formatAuditOrderItem(it)),
            },
            terminalId: clientInfo?.terminalId || clientInfo?.deviceId,
            ipAddress: clientInfo?.ipAddress,
          },
          tx,
        );

        return { replay: false as const, order: updatedOrder, sale };
      });

      if (txResult.replay) {
        return this.buildIdempotentDeliveryResponse(businessId, txResult.order, user.role);
      }

      // 424a (Etapa 1 #3): efectos secundarios de push solo después del commit externo
      for (const hook of postCommitHooks) {
        try {
          hook();
        } catch {}
      }

      return {
        order: this.formatOrder(txResult.order, { idempotentReplay: false }),
        sale: txResult.sale,
        idempotentReplay: false,
      };
    } catch (err: any) {
      if (err?.code === 'P2002' && cleanReqId) {
        const existingByReq = await this.prisma.posPreorder.findUnique({
          where: {
            businessId_deliveryClientRequestId: {
              businessId,
              deliveryClientRequestId: cleanReqId,
            },
          },
          include: {
            items: true,
            events: { orderBy: { createdAt: 'asc' } },
            customer: true,
            route: { select: { id: true, name: true } },
          },
        });
        if (existingByReq && existingByReq.id === orderId) {
          return this.buildIdempotentDeliveryResponse(businessId, existingByReq, user.role);
        }
      }
      throw err;
    }
  }

  async markNotDelivered(
    businessId: string,
    orderId: string,
    dto: NotDeliveredPreorderDto,
    user: JwtPayload,
    auditMeta?: { terminalId?: string; ipAddress?: string },
  ) {
    const cleanNotes = dto.notes?.trim() || null;
    if (dto.reason === 'OTHER' && !cleanNotes) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'NOTES_REQUIRED',
        message: 'Debés explicar el motivo cuando seleccionás "Otro".',
      });
    }

    const reasonLabels: Record<string, string> = {
      CLOSED: 'Local cerrado',
      REJECTED: 'Cliente rechazó el pedido',
      NO_MONEY: 'Cliente sin dinero',
      OTHER: 'Otro',
    };

    const actorUser = await this.prisma.user.findUnique({
      where: { id: user.sub },
      select: { id: true, name: true },
    });
    const actorName = actorUser?.name || user.name || 'Usuario';

    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM "pos_preorders"
        WHERE id = ${orderId} AND "businessId" = ${businessId}
        FOR UPDATE
      `;

      const order = await tx.posPreorder.findFirst({
        where: { id: orderId, businessId },
        include: { items: true },
      });

      if (!order) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'PREORDER_NOT_FOUND',
          message: 'Pedido no encontrado.',
        });
      }

      if (order.status !== 'PREPARING' && order.status !== 'READY') {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'INVALID_PREORDER_STATUS',
          message: 'Solo podés marcar como no entregado un pedido en preparación o listo.',
        });
      }

      const releaseByProd = new Map<string, number>();
      for (const it of order.items) {
        const qty = round3(Number(it.reservedBaseQty || 0));
        if (qty > 0) {
          releaseByProd.set(it.productId, round3((releaseByProd.get(it.productId) || 0) + qty));
        }
      }
      const sortedProdIds = Array.from(releaseByProd.keys()).sort();
      if (sortedProdIds.length > 0) {
        await tx.$queryRaw`
          SELECT id FROM "pos_products"
          WHERE "businessId" = ${businessId}
            AND id = ANY(${sortedProdIds}::text[])
          ORDER BY id ASC
          FOR UPDATE
        `;
        for (const pid of sortedProdIds) {
          const dec = releaseByProd.get(pid) || 0;
          if (dec > 0) {
            await tx.$executeRaw`
              UPDATE "pos_products"
              SET "reservedStock" = GREATEST(0, "reservedStock" - ${dec}),
                  "updatedAt" = NOW()
              WHERE id = ${pid} AND "businessId" = ${businessId}
            `;
          }
        }
      }

      await tx.posPreorderItem.updateMany({
        where: { preorderId: order.id },
        data: { reservedBaseQty: new Prisma.Decimal(0) },
      });

      const storedReason = cleanNotes ? `${dto.reason}: ${cleanNotes}` : dto.reason;
      const eventNote = cleanNotes
        ? `No entregado · ${reasonLabels[dto.reason] || dto.reason}: ${cleanNotes}`
        : `No entregado · ${reasonLabels[dto.reason] || dto.reason}`;

      const notDeliveredOrder = await tx.posPreorder.update({
        where: { id: order.id },
        data: {
          status: 'NOT_DELIVERED',
          notDeliveredReason: storedReason,
          events: {
            create: {
              fromStatus: order.status,
              toStatus: 'NOT_DELIVERED',
              actorId: user.sub,
              actorName,
              actorRole: user.role,
              note: eventNote,
              metadata: {
                reason: dto.reason,
                notes: cleanNotes,
              },
            },
          },
        },
        include: {
          items: true,
          events: { orderBy: { createdAt: 'asc' } },
          customer: true,
          route: { select: { id: true, name: true } },
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: user.sub,
          userRole: user.role,
          action: 'PREVENTA_ORDER_NOT_DELIVERED',
          entityType: 'PosPreorder',
          entityId: notDeliveredOrder.id,
          before: {
            orderNumber: order.orderNumber,
            customerId: order.customerId,
            customerName: notDeliveredOrder.customer?.name ?? null,
            status: order.status,
            total: Number(order.total),
          },
          after: {
            orderNumber: notDeliveredOrder.orderNumber,
            customerId: notDeliveredOrder.customerId,
            customerName: notDeliveredOrder.customer?.name ?? null,
            status: 'NOT_DELIVERED',
            notDeliveredReason: storedReason,
          },
          reason: storedReason,
          terminalId: auditMeta?.terminalId,
          ipAddress: auditMeta?.ipAddress,
        },
        tx,
      );

      return notDeliveredOrder;
    });

    return this.formatOrder(updated);
  }

  async listOrders(
    businessId: string,
    user: JwtPayload,
    query: {
      status?: string;
      deliveryDate?: string;
      customerId?: string;
      sellerId?: string;
      overdue?: string;
      from?: string;
      to?: string;
      page?: number;
      limit?: number;
    },
  ) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const skip = (page - 1) * limit;

    const where: Prisma.PosPreorderWhereInput = { businessId };

    if (user.role === UserRole.PREVENTISTA) {
      where.sellerId = user.sub;
    } else if (query.sellerId) {
      where.sellerId = query.sellerId.trim();
    }

    const isOverdue = query.overdue === 'true' || query.overdue === '1';
    const activeStatuses = ['RAISED', 'PREPARING', 'READY'];

    if (user.role === UserRole.CAJERO) {
      // CAJERO solo ve pedidos READY para entregar
      where.status = 'READY';
    } else if (query.status) {
      const parts = query.status
        .split(',')
        .map((s) => s.trim().toUpperCase())
        .filter(Boolean);
      const filtered = isOverdue ? parts.filter((s) => activeStatuses.includes(s)) : parts;
      if (filtered.length === 1) {
        where.status = filtered[0];
      } else if (filtered.length > 1) {
        where.status = { in: filtered };
      } else if (isOverdue) {
        where.status = { in: [] };
      }
    } else if (isOverdue) {
      where.status = { in: activeStatuses };
    }

    if (isOverdue) {
      const todayYmd = getManaguaTodayYmd();
      where.deliveryDate = { lt: todayYmd };
    } else if (query.deliveryDate) {
      where.deliveryDate = query.deliveryDate.trim();
    }

    if (query.customerId) {
      where.customerId = query.customerId.trim();
    }
    if (query.from || query.to) {
      where.createdAt = {
        ...(query.from ? { gte: new Date(query.from) } : {}),
        ...(query.to ? { lte: new Date(query.to) } : {}),
      };
    }

    const [total, orders] = await Promise.all([
      this.prisma.posPreorder.count({ where }),
      this.prisma.posPreorder.findMany({
        where,
        skip,
        take: limit,
        include: {
          items: true,
          customer: true,
          route: { select: { id: true, name: true } },
        },
        orderBy: { createdAt: 'desc' },
      }),
    ]);

    const shortageUserNames = await this.loadShortageUserNamesMap(this.prisma, orders);

    return {
      items: orders.map((o) => this.formatOrder(o, { shortageUserNames })),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async getOrderById(businessId: string, orderId: string, user: JwtPayload) {
    const order = await this.prisma.posPreorder.findFirst({
      where: { id: orderId, businessId },
      include: {
        items: true,
        events: { orderBy: { createdAt: 'asc' } },
        customer: true,
        route: { select: { id: true, name: true } },
      },
    });

    if (!order) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'PREORDER_NOT_FOUND',
        message: 'Pedido no encontrado.',
      });
    }

    if (user.role === UserRole.PREVENTISTA && order.sellerId !== user.sub) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'PREORDER_NOT_FOUND',
        message: 'Pedido no encontrado.',
      });
    }

    if (user.role === UserRole.CAJERO && order.status !== 'READY') {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'PREORDER_NOT_FOUND',
        message: 'Pedido no encontrado.',
      });
    }

    const shortageUserNames = await this.loadShortageUserNamesMap(this.prisma, [order]);
    return this.formatOrder(order, { shortageUserNames });
  }
}
