import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { BusinessProductType, Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { BusinessProductsService } from '../../business-products/business-products.service';
import { PushService } from '../push/push.service';
import { PushCategory } from '../push/push.constants';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { PreventaCustomersService } from './preventa-customers.service';
import {
  CancelPreorderDto,
  CreatePreorderDto,
  PreorderItemInputDto,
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
  ) {}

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

  private formatOrder(order: any, extra?: { warnings?: any[]; idempotentReplay?: boolean }) {
    return {
      id: order.id,
      businessId: order.businessId,
      orderNumber: order.orderNumber,
      clientRequestId: order.clientRequestId ?? null,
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
        reservedBaseQty: Number(it.reservedBaseQty || 0),
        unitPrice: Number(new Prisma.Decimal(it.unitPrice.toString()).toDecimalPlaces(2)),
        priceTierApplied: it.priceTierApplied,
        discountAmount: Number(new Prisma.Decimal((it.discountAmount || 0).toString()).toDecimalPlaces(2)),
        lineTotal: Number(new Prisma.Decimal(it.lineTotal.toString()).toDecimalPlaces(2)),
        shortageReason: it.shortageReason ?? null,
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
          where: { isActive: true },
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
  ): Promise<Array<{ code: string; message: string; [k: string]: any }>> {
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

    const warnings: Array<{ code: string; message: string; [k: string]: any }> = [];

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
                SET "reservedStock" = "reservedStock" + ${addBase}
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
          body: `Nuevo pedido ${createdOrder.orderNumber} de ${customer.name} por C$${totalFormatted}`,
          data: {
            category: PushCategory.PEDIDO_PREVENTA_NUEVO,
            screen: 'preventa_order_detail',
            id: createdOrder.id,
          },
          dedupeKey: `pedido_preventa:${createdOrder.id}`,
        }),
      ).catch(() => {});
    } catch {}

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

    const { updated, warnings } = await this.prisma.$transaction(async (tx) => {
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

      if (existing.status !== 'RAISED') {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'PREORDER_LOCKED',
          message: 'Este pedido ya está en preparación y no se puede cambiar.',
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
                SET "reservedStock" = GREATEST(0, "reservedStock" + ${delta})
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

      return { updated: nextOrder, warnings: creditWarnings };
    });

    return this.formatOrder(updated, { warnings });
  }

  async cancelOrder(
    businessId: string,
    orderId: string,
    dto: CancelPreorderDto,
    user: JwtPayload,
  ) {
    const actorUser = await this.prisma.user.findUnique({
      where: { id: user.sub },
      select: { id: true, name: true },
    });
    const actorName = actorUser?.name || user.name || 'Usuario';
    const cleanReason = dto?.reason ? dto.reason.trim() : null;

    const cancelled = await this.prisma.$transaction(async (tx) => {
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

      if (user.role === UserRole.PREVENTISTA && existing.sellerId !== user.sub) {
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
              SET "reservedStock" = GREATEST(0, "reservedStock" - ${dec})
              WHERE id = ${pid} AND "businessId" = ${businessId}
            `;
          }
        }
      }

      await tx.posPreorderItem.updateMany({
        where: { preorderId: existing.id },
        data: { reservedBaseQty: new Prisma.Decimal(0) },
      });

      return tx.posPreorder.update({
        where: { id: existing.id },
        data: {
          status: 'CANCELLED',
          cancelReason: cleanReason,
          events: {
            create: {
              fromStatus: 'RAISED',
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
    });

    return this.formatOrder(cancelled);
  }

  async listOrders(
    businessId: string,
    user: JwtPayload,
    query: {
      status?: string;
      deliveryDate?: string;
      customerId?: string;
      sellerId?: string;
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

    if (query.status) {
      where.status = query.status.trim().toUpperCase();
    }
    if (query.deliveryDate) {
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

    return {
      items: orders.map((o) => this.formatOrder(o)),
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

    return this.formatOrder(order);
  }
}
