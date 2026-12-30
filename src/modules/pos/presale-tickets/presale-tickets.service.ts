import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { SalesService } from '../sales/sales.service';
import { PoliciesService } from '../policies/policies.service';
import { AuditService } from '../audit/audit.service';
import {
  formatDateInTimezone,
  getEndOfDayInTimezone,
  parseLocalDateToUtc,
} from '../../../common/utils/date.util';
import { calculateSaleTotals } from '../sales/utils/sale-calculation.util';
import { round3 } from '../products/product-unit.util';
import { assertNotVariantParent } from '../products/variant.utils';
import { resolveLineUnitPrice } from '../sales/utils/pricing.util';
import {
  parsePresaleReservedComponents,
  PresaleReservedComponentEntry,
} from '../../../common/utils/recipe.util';
import { CreatePresaleTicketDto } from './dto/create-presale-ticket.dto';
import { UpdatePresaleItemsDto } from './dto/update-presale-items.dto';
import { ChargePresaleTicketDto } from './dto/charge-presale-ticket.dto';

function formatPresaleItem(item: any) {
  const currentPrice =
    item.product?.price != null
      ? Number(item.product.price)
      : Number(item.unitPrice);
  const { product, ...rest } = item;
  return {
    ...rest,
    quantity: Number(item.quantity),
    reservedQty: Number(item.reservedQty),
    unitPrice: Number(item.unitPrice),
    currentPrice,
    subtotal: Number(item.subtotal),
    discount: Number(item.discount || 0),
    taxRate: Number(item.taxRate || 0),
    listPrice: item.listPrice != null ? Number(item.listPrice) : null,
    listPriceDiscount:
      item.listPriceDiscount != null ? Number(item.listPriceDiscount) : 0,
  };
}

function formatTicketWithItems(ticket: any) {
  if (!ticket) return ticket;
  return {
    ...ticket,
    subtotal: Number(ticket.subtotal),
    discountAmount: Number(ticket.discountAmount || 0),
    taxAmount: Number(ticket.taxAmount),
    total: Number(ticket.total),
    listPriceTotal:
      ticket.listPriceTotal != null ? Number(ticket.listPriceTotal) : null,
    items: (ticket.items || []).map(formatPresaleItem),
  };
}

@Injectable()
export class PresaleTicketsService {
  private readonly logger = new Logger(PresaleTicketsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly salesService: SalesService,
    private readonly policiesService: PoliciesService,
    private readonly auditService: AuditService,
  ) {}

  /**
   * 356a: Libera las reservas de stock asociadas a una línea de ticket por cobrar
   * (producto simple via reservedQty y componentes de combo/receta via reservedComponents).
   */
  private async releaseTicketItemReservations(
    tx: Prisma.TransactionClient,
    item: {
      productId: string | null;
      reservedQty: any;
      reservedComponents?: unknown;
    },
  ): Promise<void> {
    const releaseByProd = new Map<string, number>();
    const directQty = round3(Number(item.reservedQty || 0));
    if (item.productId && directQty > 0) {
      releaseByProd.set(
        item.productId,
        round3((releaseByProd.get(item.productId) || 0) + directQty),
      );
    }
    const compEntries = parsePresaleReservedComponents(item.reservedComponents);
    for (const rc of compEntries) {
      releaseByProd.set(
        rc.productId,
        round3((releaseByProd.get(rc.productId) || 0) + rc.reservedQty),
      );
    }

    const sortedIds = Array.from(releaseByProd.keys()).sort();
    for (const pid of sortedIds) {
      const dec = releaseByProd.get(pid) || 0;
      if (dec > 0) {
        await tx.$executeRaw`
          UPDATE "pos_products"
          SET "reservedStock" = GREATEST(0, "reservedStock" - ${dec}),
              "updatedAt" = NOW()
          WHERE "id" = ${pid}
        `;
      }
    }
  }

  /**
   * Crea un ticket por cobrar (preventa), reserva stock atómicamente y asigna número diario.
   */
  async create(
    businessId: string,
    user: { sub: string; name?: string; email?: string; role?: string },
    dto: CreatePresaleTicketDto,
  ) {
    // 1. Validar que el negocio tenga el modo activo
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        id: true,
        twoStepSaleEnabled: true,
        twoStepTicketTtlHours: true,
        wholesaleEnabled: true,
        tracksBatches: true,
        useListPrice: true,
        taxRate: true,
        taxEnabled: true,
        taxIncluded: true,
      },
    });

    if (!business || !business.twoStepSaleEnabled) {
      throw new BadRequestException(
        'La venta en dos pasos no está habilitada para este negocio',
      );
    }

    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestException('El ticket debe contener al menos un producto');
    }

    if (dto.items.some((i) => i.presentationId)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'PRESENTATION_NOT_SUPPORTED',
        message: 'Las presentaciones todavía no se pueden usar aquí.',
      });
    }

    // 2. Idempotencia por clientRequestId
    if (dto.clientRequestId) {
      const existing = await this.prisma.presaleTicket.findUnique({
        where: {
          businessId_clientRequestId: {
            businessId,
            clientRequestId: dto.clientRequestId,
          },
        },
        include: {
          items: {
            include: {
              product: { select: { id: true, price: true, name: true } },
            },
          },
        },
      });
      if (existing) {
        return formatTicketWithItems(existing);
      }
    }

    const now = new Date();
    const businessDateStr = formatDateInTimezone(now, 'America/Managua');
    const businessDate = parseLocalDateToUtc(
      businessDateStr,
      '00:00:00.000',
      'America/Managua',
    );

    // 3. Vencimiento: min(now + ttlHours, fin del día operativo Managua)
    const ttlHours = business.twoStepTicketTtlHours || 4;
    const ttlExpiresAt = new Date(now.getTime() + ttlHours * 60 * 60 * 1000);
    const endOfDay = getEndOfDayInTimezone(businessDateStr, 'America/Managua');
    const expiresAt =
      ttlExpiresAt.getTime() < endOfDay.getTime() ? ttlExpiresAt : endOfDay;

    return this.prisma.$transaction(async (tx) => {
      // 4. Contador diario atómico
      const counterResult: any[] = await tx.$queryRaw`
        INSERT INTO pos_presale_counters ("businessId", "businessDate", "lastNumber")
        VALUES (${businessId}, ${businessDate}::date, 1)
        ON CONFLICT ("businessId", "businessDate")
        DO UPDATE SET "lastNumber" = pos_presale_counters."lastNumber" + 1
        RETURNING "lastNumber";
      `;
      const dailyNumber = Number(counterResult[0]?.lastNumber || 1);
      const displayNumber = `P-${String(dailyNumber).padStart(4, '0')}`;
      const randomSuffix = `${Date.now().toString(36).slice(-4).toUpperCase()}${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
      const scanCode = `TK-${displayNumber}-${randomSuffix}`;

      // 5. Reserva de stock atómica: descubrir insumos de recetas y bloquear TODOS los productos
      // en una sola consulta ORDER BY id ASC FOR UPDATE antes de leer stock/reservedStock (471a).
      const requestedProductIds = Array.from(
        new Set(dto.items.map((i) => i.productId)),
      );
      const recipeLinks = await tx.productComponent.findMany({
        where: { businessId, parentProductId: { in: requestedProductIds } },
        select: { componentProductId: true },
      });
      const allLockIds = Array.from(
        new Set([
          ...requestedProductIds,
          ...recipeLinks.map((r) => r.componentProductId).filter(Boolean),
        ]),
      ).sort();

      if (allLockIds.length > 0) {
        await tx.$executeRaw`
          SELECT id FROM pos_products
          WHERE id = ANY(${allLockIds}::text[]) AND "businessId" = ${businessId}
          ORDER BY id ASC FOR UPDATE;
        `;
      }

      const products = await tx.product.findMany({
        where: { id: { in: requestedProductIds }, businessId },
        include: {
          recipeComponents: {
            include: { componentProduct: true },
          },
        },
      });

      const productMap = new Map(products.map((p) => [p.id, p]));
      for (const p of products) {
        assertNotVariantParent(p);
      }

      // Validar disponibilidad acumulando demanda dentro del mismo ticket
      const policies = await this.policiesService.get(businessId, tx);
      const unavailableProducts: any[] = [];
      const stockReservationsToApply: Array<{ productId: string; qty: number }> = [];
      const pendingReserveByProd = new Map<string, number>();

      for (const item of dto.items) {
        const product = productMap.get(item.productId);
        if (!product) {
          throw new NotFoundException('Producto no encontrado');
        }

        const requestedQty = Number(item.quantity);

        if (product.isRecipe && product.recipeComponents && product.recipeComponents.length > 0) {
          for (const comp of product.recipeComponents) {
            const compProd = comp.componentProduct;
            if (compProd && compProd.trackStock) {
              const compReqQty = round3(requestedQty * Number(comp.quantity));
              const alreadyPending = pendingReserveByProd.get(compProd.id) || 0;
              const compAvailable = round3(
                Number(compProd.stock) - Number(compProd.reservedStock || 0) - alreadyPending,
              );
              if (compAvailable < compReqQty && !policies.allowNegativeStock) {
                unavailableProducts.push({
                  productId: compProd.id,
                  productName: `${compProd.name} (insumo de ${product.name})`,
                  available: Math.max(0, compAvailable),
                  requested: compReqQty,
                });
              } else {
                pendingReserveByProd.set(compProd.id, round3(alreadyPending + compReqQty));
                stockReservationsToApply.push({
                  productId: compProd.id,
                  qty: compReqQty,
                });
              }
            }
          }
        } else if (product.trackStock) {
          const alreadyPending = pendingReserveByProd.get(product.id) || 0;
          const available = round3(
            Number(product.stock) - Number(product.reservedStock || 0) - alreadyPending,
          );
          if (available < requestedQty && !policies.allowNegativeStock) {
            unavailableProducts.push({
              productId: product.id,
              productName: product.name,
              available: Math.max(0, available),
              requested: requestedQty,
            });
          } else {
            pendingReserveByProd.set(product.id, round3(alreadyPending + requestedQty));
            stockReservationsToApply.push({
              productId: product.id,
              qty: requestedQty,
            });
          }
        }
      }

      if (unavailableProducts.length > 0) {
        throw new ConflictException({
          statusCode: 409,
          code: 'INSUFFICIENT_STOCK',
          message: 'Uno o más productos no tienen stock disponible para reservar',
          details: unavailableProducts,
        });
      }

      // Aplicar reservas de stock
      for (const r of stockReservationsToApply) {
        await tx.product.update({
          where: { id: r.productId },
          data: { reservedStock: { increment: r.qty } },
        });
      }

      // 6. Calcular totales y líneas de preventa
      const isSeller = user.role === UserRole.VENDEDOR;
      const isPrivileged =
        user.role === UserRole.ENCARGADO || user.role === UserRole.SUPERADMIN;

      const rawLinesForCalc = dto.items.map((item) => {
        const product = productMap.get(item.productId)!;
        const requestedQty = Number(item.quantity);
        const resolved = resolveLineUnitPrice(product, requestedQty, business);

        let unitPrice = resolved.unitPrice;
        if (item.unitPrice !== undefined && item.unitPrice !== null) {
          const clientPrice = Number(item.unitPrice);
          const diff = Math.abs(clientPrice - resolved.unitPrice);
          if (diff > 0.01) {
            if (isSeller) {
              // El vendedor no puede fijar precios: el servidor ignora el valor enviado y toma el vigente
              unitPrice = resolved.unitPrice;
            } else if (isPrivileged && policies.priceOverrideEnabled) {
              // Solo ENCARGADO o SUPERADMIN con política activa pueden cambiar precio
              unitPrice = clientPrice;
            } else {
              unitPrice = resolved.unitPrice;
            }
          } else {
            unitPrice = clientPrice;
          }
        }

        return {
          productId: product.id,
          productName: product.name,
          barcode: product.barcode || null,
          unitPrice,
          priceTier: resolved.priceTier,
          quantity: requestedQty,
          discount: item.discount || 0,
          listPrice:
            item.listPrice !== undefined
              ? Number(item.listPrice)
              : product.listPrice != null
              ? Number(product.listPrice)
              : null,
          taxable: item.taxable !== undefined ? Boolean(item.taxable) : Boolean(product.taxable),
        };
      });

      const totals = calculateSaleTotals(rawLinesForCalc, 0, business);

      const sellerName = user.name || user.email || 'Vendedor';

      // Validar cliente si viene especificado
      let targetCustomerId: string | null = null;
      let targetCustomerName = dto.customerName || null;
      if (dto.customerId && dto.customerId.trim()) {
        const customer = await tx.customer.findFirst({
          where: { id: dto.customerId.trim(), businessId },
          select: { id: true, name: true },
        });
        if (!customer) {
          throw new NotFoundException('Cliente no encontrado');
        }
        targetCustomerId = customer.id;
        if (!targetCustomerName) {
          targetCustomerName = customer.name;
        }
      }

      // 7. Crear el ticket
      const ticket = await tx.presaleTicket.create({
        data: {
          businessId,
          number: dailyNumber,
          businessDate,
          displayNumber,
          scanCode,
          status: 'PENDING',
          sellerId: user.sub,
          sellerName,
          sellerDeviceId: dto.sellerDeviceId || null,
          customerId: targetCustomerId,
          customerName: targetCustomerName,
          notes: dto.notes || null,
          subtotal: totals.subtotal,
          discountAmount: totals.discountAmount,
          taxAmount: totals.taxAmount,
          total: totals.total,
          listPriceTotal: totals.listPriceTotal,
          sentAt: now,
          expiresAt,
          clientRequestId: dto.clientRequestId || null,
          items: {
            create: totals.lines.map((l) => {
              const prod = productMap.get(l.productId!)!;
              const isRecipe = Boolean(prod.isRecipe && prod.recipeComponents && prod.recipeComponents.length > 0);
              const reservedQty = !isRecipe && prod.trackStock ? l.quantity : 0;
              const reservedComponents: PresaleReservedComponentEntry[] = isRecipe
                ? prod.recipeComponents
                    .filter((comp: any) => comp.componentProduct?.trackStock)
                    .map((comp: any) => {
                      const qtyPerUnit = round3(Number(comp.quantity));
                      return {
                        productId: comp.componentProduct.id,
                        quantityPerUnit: qtyPerUnit,
                        reservedQty: round3(l.quantity * qtyPerUnit),
                      };
                    })
                : [];
              return {
                productId: l.productId,
                productName: l.productName,
                barcode: l.barcode,
                quantity: l.quantity,
                reservedQty,
                ...(reservedComponents.length > 0
                  ? { reservedComponents: reservedComponents as any }
                  : {}),
                unitPrice: l.unitPrice,
                priceTier: l.priceTier,
                listPrice: l.listPrice,
                listPriceDiscount: l.listPriceDiscount,
                taxable: l.taxable,
                taxRate: l.taxRate,
                discount: l.discount,
                subtotal: l.subtotal,
                origin: 'SELLER',
              };
            }),
          },
          events: {
            create: {
              businessId,
              eventType: 'SENT',
              userId: user.sub,
              userRole: user.role || 'VENDEDOR',
              details: {
                displayNumber,
                itemCount: dto.items.length,
                total: totals.total,
              },
            },
          },
        },
        include: {
          items: {
            include: {
              product: { select: { id: true, price: true, name: true } },
            },
          },
        },
      });

      return formatTicketWithItems(ticket);
    });
  }

  /**
   * Consulta tickets pendientes (para la caja con polling liviano).
   * Ejecuta barrido perezoso de vencidos.
   */
  async findPending(businessId: string, status?: string) {
    await this.sweepExpirations(businessId);

    const targetStatus = status ? status.toUpperCase() : 'PENDING';

    const tickets = await this.prisma.presaleTicket.findMany({
      where: {
        businessId,
        status: targetStatus,
      },
      include: {
        items: {
          where: { removedAt: null },
          include: {
            product: { select: { id: true, price: true, name: true } },
          },
        },
        claimedBy: { select: { id: true, name: true, email: true } },
      },
      orderBy: { sentAt: 'asc' },
    });

    const now = Date.now();
    return tickets.map((t) => {
      const isClaimedActive =
        Boolean(t.claimedById) &&
        Boolean(t.claimedAt) &&
        now - new Date(t.claimedAt!).getTime() < 2 * 60 * 1000;

      const formatted = formatTicketWithItems(t);
      const activeItems = (t.items || []).filter((i: any) => !i.removedAt);
      const itemsCount = activeItems.length;
      const ageSeconds = Math.max(0, Math.floor((now - new Date(t.sentAt).getTime()) / 1000));

      return {
        ...formatted,
        itemsCount,
        ageSeconds,
        isClaimed: isClaimedActive,
        claimedByName: isClaimedActive ? (t.claimedBy?.name || t.claimedBy?.email || 'Otro cajero') : null,
      };
    });
  }

  /**
   * Consulta tickets del día del vendedor actual.
   */
  async findMine(businessId: string, sellerId: string) {
    await this.sweepExpirations(businessId);

    const todayStr = formatDateInTimezone(new Date(), 'America/Managua');
    const today = parseLocalDateToUtc(todayStr, '00:00:00.000', 'America/Managua');

    const tickets = await this.prisma.presaleTicket.findMany({
      where: {
        businessId,
        sellerId,
        businessDate: today,
      },
      include: {
        items: {
          include: {
            product: { select: { id: true, price: true, name: true } },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    const sentCount = tickets.length;
    const chargedTickets = tickets.filter((t) => t.status === 'CHARGED');
    const chargedCount = chargedTickets.length;
    const pendingTickets = tickets.filter((t) => t.status === 'PENDING');
    const pendingCount = pendingTickets.length;
    const cancelledCount = tickets.filter((t) => t.status === 'CANCELLED').length;
    const expiredCount = tickets.filter((t) => t.status === 'EXPIRED').length;
    const totalSentAmount = tickets.reduce(
      (sum, t) => sum + Number(t.total),
      0,
    );
    const totalChargedAmount = chargedTickets.reduce(
      (sum, t) => sum + Number(t.total),
      0,
    );

    return {
      summary: {
        sentCount,
        chargedCount,
        pendingCount,
        cancelledCount,
        expiredCount,
        totalSentAmount,
        totalChargedAmount,
      },
      tickets: tickets.map((t) => formatTicketWithItems(t)),
    };
  }

  /**
   * Consulta un ticket por ID.
   */
  async findById(businessId: string, id: string, user?: any) {
    const ticket = await this.prisma.presaleTicket.findFirst({
      where: { id, businessId },
      include: {
        items: {
          include: {
            product: { select: { id: true, price: true, name: true } },
          },
        },
        events: { orderBy: { createdAt: 'asc' } },
        sale: { select: { id: true, invoiceNumber: true, total: true } },
      },
    });

    if (!ticket) throw new NotFoundException('Ticket por cobrar no encontrado');

    if (user?.role === UserRole.VENDEDOR && ticket.sellerId !== user.sub) {
      throw new NotFoundException('Ticket por cobrar no encontrado');
    }

    // Si está pendiente pero expiró, ejecutar barrido
    if (ticket.status === 'PENDING' && ticket.expiresAt.getTime() <= Date.now()) {
      await this.sweepExpirations(businessId);
      return this.findById(businessId, id, user);
    }

    return formatTicketWithItems(ticket);
  }

  /**
   * Consulta un ticket por código de barras o displayNumber (ej. TK-P-0042-... o P-0042).
   */
  async findByCode(businessId: string, code: string, user?: any) {
    const normalized = code.trim();
    const isScanCode = normalized.toUpperCase().startsWith('TK-');

    let where: any;
    if (isScanCode) {
      where = {
        businessId,
        scanCode: normalized,
      };
    } else {
      const todayStr = formatDateInTimezone(new Date(), 'America/Managua');
      const today = parseLocalDateToUtc(todayStr, '00:00:00.000', 'America/Managua');
      where = {
        businessId,
        displayNumber: normalized.toUpperCase(),
        businessDate: today,
        status: { notIn: ['CANCELLED', 'EXPIRED'] },
      };
    }

    const ticket = await this.prisma.presaleTicket.findFirst({
      where,
      include: {
        items: {
          include: {
            product: { select: { id: true, price: true, name: true } },
          },
        },
        events: { orderBy: { createdAt: 'asc' } },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (!ticket) throw new NotFoundException('Ticket no encontrado');

    if (user?.role === UserRole.VENDEDOR && ticket.sellerId !== user.sub) {
      throw new NotFoundException('Ticket no encontrado');
    }

    if (ticket.status === 'PENDING' && ticket.expiresAt.getTime() <= Date.now()) {
      await this.sweepExpirations(businessId);
      return this.findByCode(businessId, code, user);
    }

    return formatTicketWithItems(ticket);
  }

  /**
   * Bloqueo temporal de caja (2 minutos).
   */
  async claim(
    businessId: string,
    id: string,
    cashier: { sub: string; name?: string; email?: string },
  ) {
    return this.prisma.$transaction(async (tx) => {
      const [ticket]: any[] = await tx.$queryRaw`
        SELECT * FROM pos_presale_tickets
        WHERE id = ${id} AND "businessId" = ${businessId}
        FOR UPDATE;
      `;

      if (!ticket) throw new NotFoundException('Ticket no encontrado');

      if (ticket.status !== 'PENDING') {
        throw new ConflictException(
          `El ticket no se encuentra pendiente (estado actual: ${ticket.status})`,
        );
      }

      const now = Date.now();
      const claimedAtMs = ticket.claimedAt ? new Date(ticket.claimedAt).getTime() : 0;
      const isClaimedByOther =
        ticket.claimedById &&
        ticket.claimedById !== cashier.sub &&
        now - claimedAtMs < 2 * 60 * 1000;

      if (isClaimedByOther) {
        const claimingUser = await tx.user.findUnique({
          where: { id: ticket.claimedById },
          select: { name: true, email: true },
        });
        const name = claimingUser?.name || claimingUser?.email || 'otro cajero';
        throw new ConflictException({
          statusCode: 409,
          code: 'TICKET_CLAIMED_BY_OTHER',
          message: `Lo está cobrando ${name}`,
          claimedByName: name,
        });
      }

      const cashierName = cashier.name || cashier.email || 'Cajero';
      const updated = await tx.presaleTicket.update({
        where: { id },
        data: {
          claimedById: cashier.sub,
          claimedAt: new Date(),
          events: {
            create: {
              businessId,
              eventType: 'CLAIMED',
              userId: cashier.sub,
              userRole: 'CAJERO',
              details: { cashierName },
            },
          },
        },
        include: {
          items: {
            include: {
              product: { select: { id: true, price: true, name: true } },
            },
          },
        },
      });

      return formatTicketWithItems(updated);
    });
  }

  /**
   * Modifica líneas de preventa en caja (quitar, bajar cantidad, agregar).
   * Ajusta reservas y marca agregados con origin = 'CASHIER'.
   */
  async updateItems(
    businessId: string,
    id: string,
    cashier: { sub: string; name?: string; email?: string; role?: string },
    dto: UpdatePresaleItemsDto,
  ) {
    const actions = dto.actions || dto.items || [];
    if (actions.length === 0) {
      throw new BadRequestException('Se requiere al menos una acción sobre los items');
    }

    if (actions.some((a) => a.presentationId)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'PRESENTATION_NOT_SUPPORTED',
        message: 'Las presentaciones todavía no se pueden usar aquí.',
      });
    }

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        wholesaleEnabled: true,
        taxRate: true,
        taxEnabled: true,
        taxIncluded: true,
        useListPrice: true,
      },
    });

    return this.prisma.$transaction(async (tx) => {
      const [ticket]: any[] = await tx.$queryRaw`
        SELECT * FROM pos_presale_tickets
        WHERE id = ${id} AND "businessId" = ${businessId}
        FOR UPDATE;
      `;

      if (!ticket) throw new NotFoundException('Ticket no encontrado');
      if (ticket.status !== 'PENDING') {
        throw new ConflictException('Solo se pueden editar tickets pendientes');
      }

      const cashierName = cashier.name || cashier.email || 'Cajero';

      for (const act of actions) {
        if (!act.reason) {
          throw new BadRequestException('El motivo de la modificación es obligatorio');
        }

        if (act.action === 'REMOVE') {
          const item = await tx.presaleTicketItem.findFirst({
            where: {
              ticketId: id,
              OR: [
                ...(act.ticketItemId ? [{ id: act.ticketItemId }] : []),
                ...(act.productId ? [{ productId: act.productId }] : []),
              ],
              removedAt: null,
            },
          });

          if (item) {
            // Liberar reserva (producto simple y/o componentes de combo)
            await this.releaseTicketItemReservations(tx, item);

            await tx.presaleTicketItem.update({
              where: { id: item.id },
              data: {
                removedAt: new Date(),
                removedById: cashier.sub,
                removedReason: act.reason,
                reservedQty: 0,
                reservedComponents: Prisma.DbNull,
              },
            });

            await tx.presaleTicketEvent.create({
              data: {
                ticketId: id,
                businessId,
                eventType: 'ITEM_REMOVED',
                userId: cashier.sub,
                userRole: cashier.role || 'CAJERO',
                details: {
                  itemId: item.id,
                  productName: item.productName,
                  reason: act.reason,
                },
              },
            });
          }
        } else if (act.action === 'MODIFY') {
          const item = await tx.presaleTicketItem.findFirst({
            where: {
              ticketId: id,
              OR: [
                ...(act.ticketItemId ? [{ id: act.ticketItemId }] : []),
                ...(act.productId ? [{ productId: act.productId }] : []),
              ],
              removedAt: null,
            },
          });

          if (!item) {
            throw new NotFoundException('Línea a modificar no encontrada');
          }

          const newQty = Number(act.quantity);
          const oldQty = Number(item.quantity);
          const oldReserved = Number(item.reservedQty);

          const existingReservedComps = parsePresaleReservedComponents(
            (item as any).reservedComponents,
          );

          if (newQty <= 0) {
            // Equivalente a quitar
            await this.releaseTicketItemReservations(tx, item);

            await tx.presaleTicketItem.update({
              where: { id: item.id },
              data: {
                removedAt: new Date(),
                removedById: cashier.sub,
                removedReason: act.reason,
                reservedQty: 0,
                reservedComponents: Prisma.DbNull,
              },
            });

            await tx.presaleTicketEvent.create({
              data: {
                ticketId: id,
                businessId,
                eventType: 'ITEM_REMOVED',
                userId: cashier.sub,
                userRole: cashier.role || 'CAJERO',
                details: {
                  itemId: item.id,
                  productName: item.productName,
                  reason: act.reason,
                },
              },
            });
          } else if (newQty < oldQty) {
            // Reducir cantidad: liberar diferencia (producto simple y/o componentes de combo)
            const diff = round3(oldQty - newQty);
            const newReserved = Math.max(0, round3(oldReserved - diff));
            if (item.productId && diff > 0 && oldReserved > 0) {
              const releaseSimple = Math.min(diff, oldReserved);
              await tx.$executeRaw`
                UPDATE "pos_products"
                SET "reservedStock" = GREATEST(0, "reservedStock" - ${releaseSimple}),
                    "updatedAt" = NOW()
                WHERE "id" = ${item.productId}
              `;
            }

            let nextReservedComps: PresaleReservedComponentEntry[] | undefined;
            if (existingReservedComps.length > 0) {
              nextReservedComps = [];
              const sortedComps = [...existingReservedComps].sort((a, b) =>
                a.productId.localeCompare(b.productId),
              );
              const compLockIds = Array.from(new Set(sortedComps.map((rc) => rc.productId)));
              if (compLockIds.length > 0) {
                await tx.$executeRaw`
                  SELECT id FROM pos_products
                  WHERE id = ANY(${compLockIds}::text[]) AND "businessId" = ${businessId}
                  ORDER BY id ASC FOR UPDATE;
                `;
              }
              for (const rc of sortedComps) {
                const targetReserved =
                  rc.quantityPerUnit > 0
                    ? Math.min(rc.reservedQty, round3(newQty * rc.quantityPerUnit))
                    : Math.min(rc.reservedQty, round3(rc.reservedQty * (newQty / oldQty)));
                const releaseComp = round3(rc.reservedQty - targetReserved);
                if (releaseComp > 0) {
                  await tx.$executeRaw`
                    UPDATE "pos_products"
                    SET "reservedStock" = GREATEST(0, "reservedStock" - ${releaseComp}),
                        "updatedAt" = NOW()
                    WHERE "id" = ${rc.productId}
                  `;
                }
                if (targetReserved > 0) {
                  nextReservedComps.push({
                    productId: rc.productId,
                    quantityPerUnit: rc.quantityPerUnit,
                    reservedQty: targetReserved,
                  });
                }
              }
            }

            const newSubtotal = round3(newQty * Number(item.unitPrice));
            await tx.presaleTicketItem.update({
              where: { id: item.id },
              data: {
                quantity: newQty,
                reservedQty: newReserved,
                ...(nextReservedComps !== undefined
                  ? {
                      reservedComponents:
                        nextReservedComps.length > 0
                          ? (nextReservedComps as any)
                          : Prisma.DbNull,
                    }
                  : {}),
                subtotal: newSubtotal,
              },
            });

            await tx.presaleTicketEvent.create({
              data: {
                ticketId: id,
                businessId,
                eventType: 'QTY_CHANGED',
                userId: cashier.sub,
                userRole: cashier.role || 'CAJERO',
                details: {
                  itemId: item.id,
                  productName: item.productName,
                  oldQty,
                  newQty,
                  reason: act.reason,
                },
              },
            });
          }
        } else if (act.action === 'ADD') {
          if (!act.productId) {
            throw new BadRequestException('El productId es obligatorio para agregar producto');
          }
          const qty = Number(act.quantity || 1);

          // 471a: Descubrir posibles componentes de receta y bloquear TODOS los productos
          // en orden determinístico (ORDER BY id ASC FOR UPDATE) antes de leer stock/reservedStock.
          const addRecipeLinks = await tx.productComponent.findMany({
            where: { businessId, parentProductId: act.productId },
            select: { componentProductId: true },
          });
          const addLockIds = Array.from(
            new Set([
              act.productId,
              ...addRecipeLinks.map((r) => r.componentProductId).filter(Boolean),
            ]),
          ).sort();
          await tx.$executeRaw`
            SELECT id FROM pos_products
            WHERE id = ANY(${addLockIds}::text[]) AND "businessId" = ${businessId}
            ORDER BY id ASC FOR UPDATE;
          `;

          const product = await tx.product.findFirst({
            where: { id: act.productId, businessId },
            include: {
              recipeComponents: {
                include: { componentProduct: true },
              },
            },
          });
          if (!product) throw new NotFoundException('Producto no encontrado');
          assertNotVariantParent(product);

          const policies = await this.policiesService.get(businessId, tx);

          // Reservar stock si aplica (producto simple o componentes de combo/receta) con datos ya bloqueados
          let reservedQty = 0;
          const addedReservedComps: PresaleReservedComponentEntry[] = [];
          if (product.isRecipe && product.recipeComponents && product.recipeComponents.length > 0) {
            const sortedRecipeComps = [...product.recipeComponents].sort((a, b) =>
              String(a.componentProductId || '').localeCompare(String(b.componentProductId || '')),
            );
            for (const comp of sortedRecipeComps) {
              const compProd = comp.componentProduct;
              if (!compProd?.trackStock) continue;
              const qtyPerUnit = round3(Number(comp.quantity));
              const compReqQty = round3(qty * qtyPerUnit);
              const compAvailable = round3(
                Number(compProd.stock) - Number(compProd.reservedStock || 0),
              );
              if (compAvailable < compReqQty && !policies.allowNegativeStock) {
                throw new ConflictException(
                  `Stock insuficiente para "${compProd.name}" (insumo de "${product.name}"). Disponible: ${Math.max(0, compAvailable)}, solicitado: ${compReqQty}`,
                );
              }
              await tx.product.update({
                where: { id: compProd.id },
                data: { reservedStock: { increment: compReqQty } },
              });
              addedReservedComps.push({
                productId: compProd.id,
                quantityPerUnit: qtyPerUnit,
                reservedQty: compReqQty,
              });
            }
          } else if (product.trackStock) {
            const available = round3(
              Number(product.stock) - Number(product.reservedStock || 0),
            );
            if (available < qty && !policies.allowNegativeStock) {
              throw new ConflictException(
                `Stock insuficiente para "${product.name}". Disponible: ${Math.max(0, available)}, solicitado: ${qty}`,
              );
            }
            await tx.product.update({
              where: { id: product.id },
              data: { reservedStock: { increment: qty } },
            });
            reservedQty = qty;
          }

          const isPrivileged =
            cashier.role === UserRole.ENCARGADO || cashier.role === UserRole.SUPERADMIN;
          const canOverride = isPrivileged && policies.priceOverrideEnabled;
          const resolved = resolveLineUnitPrice(product, qty, business);
          const unitPrice =
            canOverride && act.unitPrice !== undefined && act.unitPrice !== null
              ? Number(act.unitPrice)
              : resolved.unitPrice;
          const subtotal = round3(qty * unitPrice);

          const newItem = await tx.presaleTicketItem.create({
            data: {
              ticketId: id,
              productId: product.id,
              productName: product.name,
              barcode: product.barcode,
              quantity: qty,
              reservedQty,
              ...(addedReservedComps.length > 0
                ? { reservedComponents: addedReservedComps as any }
                : {}),
              unitPrice,
              priceTier: resolved.priceTier,
              listPrice: product.listPrice != null ? Number(product.listPrice) : null,
              taxable: Boolean(product.taxable),
              taxRate: product.taxable ? Number(business?.taxRate || 15) : 0,
              subtotal,
              origin: 'CASHIER',
            },
          });

          await tx.presaleTicketEvent.create({
            data: {
              ticketId: id,
              businessId,
              eventType: 'ITEM_ADDED',
              userId: cashier.sub,
              userRole: cashier.role || 'CAJERO',
              details: {
                itemId: newItem.id,
                productName: product.name,
                qty,
                unitPrice,
                reason: act.reason,
              },
            },
          });
        }
      }

      // Recalcular totales del ticket con las líneas activas
      const activeItems = await tx.presaleTicketItem.findMany({
        where: { ticketId: id, removedAt: null },
      });

      const rawLines = activeItems.map((ai) => ({
        productId: ai.productId,
        productName: ai.productName,
        barcode: ai.barcode,
        unitPrice: Number(ai.unitPrice),
        quantity: Number(ai.quantity),
        discount: Number(ai.discount),
        listPrice: ai.listPrice != null ? Number(ai.listPrice) : null,
        taxable: Boolean(ai.taxable),
      }));

      const newTotals = calculateSaleTotals(rawLines, 0, business);

      const updatedTicket = await tx.presaleTicket.update({
        where: { id },
        data: {
          subtotal: newTotals.subtotal,
          discountAmount: newTotals.discountAmount,
          taxAmount: newTotals.taxAmount,
          total: newTotals.total,
          listPriceTotal: newTotals.listPriceTotal,
          version: { increment: 1 },
        },
        include: {
          items: {
            include: {
              product: { select: { id: true, price: true, name: true } },
            },
          },
        },
      });

      return formatTicketWithItems(updatedTicket);
    });
  }

  /**
   * Cobro atómico de un ticket por cobrar.
   * Ejecuta SalesService.create dentro de la misma transacción, libera reservas y marca CHARGED.
   */
  async charge(
    businessId: string,
    id: string,
    cashier: { sub: string; name?: string; email?: string; role?: string },
    clientInfo: { channel?: string; deviceId?: string; platform?: string },
    dto: ChargePresaleTicketDto,
  ) {
    const postCommitHooks: Array<() => void> = [];
    const chargedSale = await this.prisma.$transaction(async (tx) => {
      // 1. SELECT FOR UPDATE del ticket
      const [ticket]: any[] = await tx.$queryRaw`
        SELECT * FROM pos_presale_tickets
        WHERE id = ${id} AND "businessId" = ${businessId}
        FOR UPDATE;
      `;

      if (!ticket) throw new NotFoundException('Ticket por cobrar no encontrado');

      if (ticket.status === 'CHARGED') {
        const existingSale = ticket.saleId
          ? await tx.sale.findUnique({
              where: { id: ticket.saleId },
              select: { id: true, invoiceNumber: true, total: true },
            })
          : null;

        throw new ConflictException({
          statusCode: 409,
          code: 'TICKET_ALREADY_CHARGED',
          message: 'El ticket ya fue cobrado por otra caja',
          ticketId: id,
          saleId: ticket.saleId,
          sale: existingSale,
        });
      }

      if (ticket.status === 'CANCELLED') {
        throw new ConflictException('El ticket se encuentra anulado');
      }

      if (ticket.status === 'EXPIRED' || new Date(ticket.expiresAt).getTime() <= Date.now()) {
        throw new ConflictException('El ticket se encuentra vencido');
      }

      const now = Date.now();
      const claimedAtMs = ticket.claimedAt ? new Date(ticket.claimedAt).getTime() : 0;
      const isClaimedByOther =
        ticket.claimedById &&
        ticket.claimedById !== cashier.sub &&
        now - claimedAtMs < 2 * 60 * 1000;

      if (isClaimedByOther) {
        const claimingUser = await tx.user.findUnique({
          where: { id: ticket.claimedById },
          select: { name: true, email: true },
        });
        const name = claimingUser?.name || claimingUser?.email || 'otro cajero';
        throw new ConflictException({
          statusCode: 409,
          code: 'TICKET_CLAIMED_BY_OTHER',
          message: `Lo está cobrando ${name}`,
          claimedByName: name,
        });
      }

      // 2. Obtener líneas activas
      const activeItems = await tx.presaleTicketItem.findMany({
        where: { ticketId: id, removedAt: null },
      });

      if (activeItems.length === 0) {
        throw new BadRequestException('El ticket no contiene productos activos para cobrar');
      }

      // 3. Validar cliente si aplica y construir CreateSaleDto para SalesService.create
      const rawCustomerId = (dto.customerId || ticket.customerId || '').trim();
      let customerName = dto.customerName || ticket.customerName || null;
      let customerPhone = dto.customerPhone || ticket.customerPhone || null;
      let customerRuc = dto.customerRuc || null;
      let customerId: string | null = null;

      if (rawCustomerId) {
        const customer = await tx.customer.findFirst({
          where: { id: rawCustomerId, businessId },
          select: { id: true, name: true, phone: true, ruc: true },
        });
        if (!customer) {
          throw new NotFoundException('Cliente no encontrado');
        }
        customerId = customer.id;
        if (!customerName) customerName = customer.name;
        if (!customerPhone) customerPhone = customer.phone;
        if (!customerRuc) customerRuc = customer.ruc;
      }

      const saleDto: any = {
        cashRegisterId: dto.cashRegisterId,
        paymentMethod: dto.paymentMethod,
        amountPaid: dto.amountPaid,
        payments: dto.payments,
        discountAmount: dto.discountAmount || 0,
        creditPlan: dto.creditPlan,
        customerId,
        customerName,
        customerPhone,
        customerRuc,
        channel: dto.channel,
        deliveryFee: dto.deliveryFee,
        deliveryAddress: dto.deliveryAddress,
        deliveryPhone: dto.deliveryPhone,
        deliveryReference: dto.deliveryReference,
        deliveryDriverId: dto.deliveryDriverId,
        deliveryDriverName: dto.deliveryDriverName,
        pedidosYaOrderNumber: dto.pedidosYaOrderNumber,
        pedidosYaPaymentMode: dto.pedidosYaPaymentMode,
        notes: dto.notes
          ? `${dto.notes} [Ticket ${ticket.displayNumber}]`
          : `[Ticket ${ticket.displayNumber}]`,
        reference: dto.reference || null,
        approvalToken: dto.approvalToken,
        sellerId: ticket.sellerId,
        sellerName: ticket.sellerName,
        presaleTicketId: ticket.id,
        items: activeItems.map((item) => ({
          productId: item.productId,
          productName: item.productName,
          barcode: item.barcode,
          unitPrice: Number(item.unitPrice),
          quantity: Number(item.quantity),
          listPrice: item.listPrice != null ? Number(item.listPrice) : null,
          taxable: Boolean(item.taxable),
          origin: item.origin, // 'SELLER' o 'CASHIER'
        })),
      };

      // 4. 471a / 471d: Bloquear TODOS los productos del ticket y sus componentes de combos/recetas
      // en una sola consulta ORDER BY id ASC FOR UPDATE antes de liberar reservas y entrar a SalesService.create()
      // (que luego bloquea businesses), evitando deadlocks AB-BA.
      const ticketReleaseLockIds = new Set<string>();
      const ticketDirectProdIds: string[] = [];
      for (const item of activeItems) {
        if (item.productId) {
          ticketReleaseLockIds.add(item.productId);
          ticketDirectProdIds.push(item.productId);
        }
        const comps = Array.isArray(item.reservedComponents)
          ? (item.reservedComponents as any[])
          : [];
        for (const rc of comps) {
          if (rc?.productId) {
            ticketReleaseLockIds.add(String(rc.productId));
          }
        }
      }
      if (ticketDirectProdIds.length > 0) {
        const ticketCompLinks = await tx.productComponent.findMany({
          where: {
            businessId,
            parentProductId: { in: Array.from(new Set(ticketDirectProdIds)) },
          },
          select: { componentProductId: true },
        });
        for (const link of ticketCompLinks) {
          if (link.componentProductId) {
            ticketReleaseLockIds.add(link.componentProductId);
          }
        }
      }
      const sortedTicketReleaseIds = Array.from(ticketReleaseLockIds).sort();
      if (sortedTicketReleaseIds.length > 0) {
        await tx.$executeRaw`
          SELECT id FROM pos_products
          WHERE id = ANY(${sortedTicketReleaseIds}::text[]) AND "businessId" = ${businessId}
          ORDER BY id ASC FOR UPDATE;
        `;
      }
      for (const item of activeItems) {
        await this.releaseTicketItemReservations(tx, item);
      }

      // 5. Crear la venta atómicamente pasando externalTx
      const sale = await this.salesService.create(
        saleDto,
        businessId,
        cashier.sub,
        cashier.role,
        clientInfo,
        tx,
        { postCommitHooks, presaleReservationReleased: true },
      );

      const cashierName = cashier.name || cashier.email || 'Cajero';

      // 6. Marcar ticket CHARGED
      await tx.presaleTicket.update({
        where: { id },
        data: {
          status: 'CHARGED',
          chargedAt: new Date(),
          chargedById: cashier.sub,
          saleId: sale.id,
          events: {
            create: {
              businessId,
              eventType: 'CHARGED',
              userId: cashier.sub,
              userRole: cashier.role || 'CAJERO',
              details: {
                saleId: sale.id,
                invoiceNumber: sale.invoiceNumber,
                total: sale.total,
              },
            },
          },
        },
      });

      return sale;
    });

    // 424a (Etapa 1 #3): efectos secundarios de push solo después del commit externo
    for (const hook of postCommitHooks) {
      try {
        hook();
      } catch {}
    }

    return chargedSale;
  }

  /**
   * Anulación de ticket (vendedor solo los suyos; cajero/encargado cualquiera).
   * Libera stock reservado.
   */
  async cancel(
    businessId: string,
    id: string,
    user: { sub: string; name?: string; email?: string; role?: string },
    reason: string,
  ) {
    if (!reason || reason.trim() === '') {
      throw new BadRequestException('El motivo de anulación es obligatorio');
    }

    return this.prisma.$transaction(async (tx) => {
      const [ticket]: any[] = await tx.$queryRaw`
        SELECT * FROM pos_presale_tickets
        WHERE id = ${id} AND "businessId" = ${businessId}
        FOR UPDATE;
      `;

      if (!ticket) throw new NotFoundException('Ticket por cobrar no encontrado');

      // Vendedor solo puede anular sus propios tickets
      if (user.role === UserRole.VENDEDOR && ticket.sellerId !== user.sub) {
        throw new ForbiddenException(
          'Los vendedores solo pueden anular sus propios tickets',
        );
      }

      if (ticket.status !== 'PENDING') {
        throw new ConflictException(
          `No se puede anular un ticket en estado "${ticket.status}"`,
        );
      }

      // Liberar stock reservado
      const items = await tx.presaleTicketItem.findMany({
        where: { ticketId: id, removedAt: null },
      });

      for (const item of items) {
        await this.releaseTicketItemReservations(tx, item);
      }

      const userName = user.name || user.email || 'Usuario';

      const updated = await tx.presaleTicket.update({
        where: { id },
        data: {
          status: 'CANCELLED',
          cancelledAt: new Date(),
          cancelledById: user.sub,
          cancelReason: reason,
          events: {
            create: {
              businessId,
              eventType: 'CANCELLED',
              userId: user.sub,
              userRole: user.role || 'VENDEDOR',
              details: { reason, cancelledByName: userName },
            },
          },
        },
        include: {
          items: {
            include: {
              product: { select: { id: true, price: true, name: true } },
            },
          },
        },
      });

      return formatTicketWithItems(updated);
    });
  }

  /**
   * Barrido de vencimiento: marca EXPIRED y libera reservas de tickets pendientes vencidos.
   */
  async sweepExpirations(businessId?: string): Promise<number> {
    const now = new Date();
    const where: any = {
      status: 'PENDING',
      expiresAt: { lte: now },
    };
    if (businessId) where.businessId = businessId;

    const expiredTickets = await this.prisma.presaleTicket.findMany({
      where,
      select: { id: true, businessId: true },
    });

    let expiredCount = 0;

    for (const t of expiredTickets) {
      try {
        await this.prisma.$transaction(async (tx) => {
          const [locked]: any[] = await tx.$queryRaw`
            SELECT * FROM pos_presale_tickets
            WHERE id = ${t.id} FOR UPDATE;
          `;
          if (!locked || locked.status !== 'PENDING') return;

          const items = await tx.presaleTicketItem.findMany({
            where: { ticketId: t.id, removedAt: null },
          });

          for (const item of items) {
            await this.releaseTicketItemReservations(tx, item);
          }

          await tx.presaleTicket.update({
            where: { id: t.id },
            data: {
              status: 'EXPIRED',
              events: {
                create: {
                  businessId: t.businessId,
                  eventType: 'EXPIRED',
                  details: { reason: 'Vencimiento automático por tiempo o fin de día' },
                },
              },
            },
          });
          expiredCount++;
        });
      } catch (err: any) {
        this.logger.warn(`[sweepExpirations] Error al expirar ticket ${t.id}: ${err.message}`);
      }
    }

    if (expiredCount > 0) {
      this.logger.log(`[sweepExpirations] Se expiraron ${expiredCount} tickets pendientes.`);
    }

    return expiredCount;
  }
}

