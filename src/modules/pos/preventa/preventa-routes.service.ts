import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { PreventaCustomersService } from './preventa-customers.service';
import {
  CreatePreventaRouteDto,
  ReassignRouteSellerDto,
  UpdatePreventaRouteDto,
} from './dto/preventa-route.dto';
import { CreateNoOrderVisitDto } from './dto/preventa-visit.dto';

const MANAGUA_TZ = 'America/Managua';
const MS_PER_DAY = 24 * 60 * 60 * 1000;

function getManaguaTodayYmd(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: MANAGUA_TZ,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

function parseYmdParts(ymd: string): { year: number; month: number; day: number; dayOfWeek: number; utcDayNum: number } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return null;
  }
  return {
    year,
    month,
    day,
    dayOfWeek: dt.getUTCDay(), // 0 = domingo .. 6 = sábado
    utcDayNum: Math.floor(dt.getTime() / MS_PER_DAY),
  };
}

function routeAppliesToDate(
  route: { visitDays: number[]; visitFrequency: string; biweeklyAnchorDate: string | null },
  targetYmd: string,
): boolean {
  const target = parseYmdParts(targetYmd);
  if (!target) return false;
  if (!Array.isArray(route.visitDays) || !route.visitDays.includes(target.dayOfWeek)) {
    return false;
  }
  if ((route.visitFrequency || 'WEEKLY').toUpperCase() !== 'BIWEEKLY') {
    return true;
  }
  if (!route.biweeklyAnchorDate) {
    return false;
  }
  const anchor = parseYmdParts(route.biweeklyAnchorDate);
  if (!anchor) return false;

  // Comparar por inicio de semana (domingo) para manejar múltiples días en la misma semana quincenal
  const targetWeekStart = target.utcDayNum - target.dayOfWeek;
  const anchorWeekStart = anchor.utcDayNum - anchor.dayOfWeek;
  const weeksDiff = Math.round((targetWeekStart - anchorWeekStart) / 7);
  return Math.abs(weeksDiff) % 2 === 0;
}

@Injectable()
export class PreventaRoutesService {
  private readonly logger = new Logger(PreventaRoutesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly customersService: PreventaCustomersService,
  ) {}

  private normalizeVisitDays(days: number[]): number[] {
    const unique = Array.from(new Set(days.map((d) => Number(d)))).filter(
      (d) => Number.isInteger(d) && d >= 0 && d <= 6,
    );
    if (unique.length === 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_VISIT_DAYS',
        message: 'Debes indicar al menos un día de visita válido (0 = domingo a 6 = sábado).',
      });
    }
    return unique.sort((a, b) => a - b);
  }

  private async assertActivePreventista(businessId: string, sellerId: string) {
    const seller = await this.prisma.user.findFirst({
      where: {
        id: sellerId.trim(),
        businessId,
        role: UserRole.PREVENTISTA,
        isActive: true,
      },
      select: { id: true, name: true },
    });
    if (!seller) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_ROUTE_SELLER',
        message: 'El vendedor seleccionado debe ser un preventista activo de este negocio.',
      });
    }
    return seller;
  }

  private formatRoute(r: any) {
    return {
      id: r.id,
      businessId: r.businessId,
      name: r.name,
      sellerId: r.sellerId,
      sellerName: r.seller?.name ?? null,
      visitDays: r.visitDays,
      visitFrequency: r.visitFrequency,
      biweeklyAnchorDate: r.biweeklyAnchorDate ?? null,
      isActive: r.isActive,
      notes: r.notes ?? null,
      customersCount: r._count?.customers ?? 0,
      createdAt: r.createdAt,
      updatedAt: r.updatedAt,
    };
  }

  async listRoutes(
    businessId: string,
    query: { sellerId?: string; includeInactive?: string },
  ) {
    const routes = await this.prisma.posRoute.findMany({
      where: {
        businessId,
        ...(query.sellerId ? { sellerId: query.sellerId.trim() } : {}),
        ...(query.includeInactive === 'true' ? {} : { isActive: true }),
      },
      include: {
        seller: { select: { id: true, name: true } },
        _count: {
          select: {
            customers: { where: { isActive: true } },
          },
        },
      },
      orderBy: [{ isActive: 'desc' }, { name: 'asc' }],
    });

    return {
      routes: routes.map((r) => this.formatRoute(r)),
    };
  }

  async createRoute(
    businessId: string,
    dto: CreatePreventaRouteDto,
    actor: JwtPayload,
    auditMeta?: { terminalId?: string; ipAddress?: string },
  ) {
    const name = (dto.name || '').trim();
    if (!name) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'ROUTE_NAME_REQUIRED',
        message: 'El nombre de la ruta es obligatorio.',
      });
    }

    const seller = await this.assertActivePreventista(businessId, dto.sellerId);
    const visitDays = this.normalizeVisitDays(dto.visitDays);
    const visitFrequency = (dto.visitFrequency || 'WEEKLY').toUpperCase();
    const biweeklyAnchorDate = dto.biweeklyAnchorDate ? dto.biweeklyAnchorDate.trim() : null;

    if (visitFrequency === 'BIWEEKLY') {
      if (!biweeklyAnchorDate || !parseYmdParts(biweeklyAnchorDate)) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'ANCHOR_DATE_REQUIRED',
          message: 'La fecha ancla (YYYY-MM-DD) es obligatoria para rutas quincenales.',
        });
      }
    }

    const created = await this.prisma.$transaction(async (tx) => {
      const route = await tx.posRoute.create({
        data: {
          businessId,
          name,
          sellerId: seller.id,
          visitDays,
          visitFrequency,
          biweeklyAnchorDate: visitFrequency === 'BIWEEKLY' ? biweeklyAnchorDate : null,
          notes: dto.notes ? dto.notes.trim() : null,
          isActive: true,
        },
        include: {
          seller: { select: { id: true, name: true } },
          _count: { select: { customers: { where: { isActive: true } } } },
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role,
          action: 'PREVENTA_ROUTE_CREATED',
          entityType: 'PosRoute',
          entityId: route.id,
          after: {
            name: route.name,
            sellerId: route.sellerId,
            sellerName: route.seller?.name ?? null,
            visitDays: route.visitDays,
            visitFrequency: route.visitFrequency,
            biweeklyAnchorDate: route.biweeklyAnchorDate,
            isActive: route.isActive,
            notes: route.notes,
          },
          terminalId: auditMeta?.terminalId,
          ipAddress: auditMeta?.ipAddress,
        },
        tx,
      );

      return route;
    });

    this.logger.log(`[createRoute] actorId=${actor.sub} creó ruta ${created.id} (${created.name}) sellerId=${seller.id}`);
    return this.formatRoute(created);
  }

  async updateRoute(
    businessId: string,
    routeId: string,
    dto: UpdatePreventaRouteDto,
    actor: JwtPayload,
    auditMeta?: { terminalId?: string; ipAddress?: string },
  ) {
    const existing = await this.prisma.posRoute.findFirst({
      where: { id: routeId, businessId },
    });
    if (!existing) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'ROUTE_NOT_FOUND',
        message: 'Ruta no encontrada.',
      });
    }

    const updateData: any = {};
    if (dto.name !== undefined) {
      const cleanName = dto.name.trim();
      if (!cleanName) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'ROUTE_NAME_REQUIRED',
          message: 'El nombre de la ruta no puede estar vacío.',
        });
      }
      updateData.name = cleanName;
    }

    let sellerChangedTo: string | null = null;
    if (dto.sellerId !== undefined && dto.sellerId.trim() !== existing.sellerId) {
      const seller = await this.assertActivePreventista(businessId, dto.sellerId);
      updateData.sellerId = seller.id;
      sellerChangedTo = seller.id;
    }

    if (dto.visitDays !== undefined) {
      updateData.visitDays = this.normalizeVisitDays(dto.visitDays);
    }

    const nextFreq = (dto.visitFrequency ?? existing.visitFrequency).toUpperCase();
    const nextAnchor =
      dto.biweeklyAnchorDate !== undefined
        ? (dto.biweeklyAnchorDate ? dto.biweeklyAnchorDate.trim() : null)
        : existing.biweeklyAnchorDate;

    if (nextFreq === 'BIWEEKLY') {
      if (!nextAnchor || !parseYmdParts(nextAnchor)) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'ANCHOR_DATE_REQUIRED',
          message: 'La fecha ancla (YYYY-MM-DD) es obligatoria para rutas quincenales.',
        });
      }
      updateData.visitFrequency = 'BIWEEKLY';
      updateData.biweeklyAnchorDate = nextAnchor;
    } else if (dto.visitFrequency !== undefined) {
      updateData.visitFrequency = 'WEEKLY';
      updateData.biweeklyAnchorDate = null;
    }

    if (dto.notes !== undefined) {
      updateData.notes = dto.notes ? dto.notes.trim() : null;
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const r = await tx.posRoute.update({
        where: { id: existing.id },
        data: updateData,
        include: {
          seller: { select: { id: true, name: true } },
          _count: { select: { customers: { where: { isActive: true } } } },
        },
      });

      if (sellerChangedTo) {
        await tx.customer.updateMany({
          where: { businessId, routeId: existing.id },
          data: { assignedSellerId: sellerChangedTo },
        });
      }

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role,
          action: 'PREVENTA_ROUTE_UPDATED',
          entityType: 'PosRoute',
          entityId: r.id,
          before: {
            name: existing.name,
            sellerId: existing.sellerId,
            visitDays: existing.visitDays,
            visitFrequency: existing.visitFrequency,
            biweeklyAnchorDate: existing.biweeklyAnchorDate,
            isActive: existing.isActive,
            notes: existing.notes,
          },
          after: {
            name: r.name,
            sellerId: r.sellerId,
            sellerName: r.seller?.name ?? null,
            visitDays: r.visitDays,
            visitFrequency: r.visitFrequency,
            biweeklyAnchorDate: r.biweeklyAnchorDate,
            isActive: r.isActive,
            notes: r.notes,
          },
          terminalId: auditMeta?.terminalId,
          ipAddress: auditMeta?.ipAddress,
        },
        tx,
      );

      return r;
    });

    this.logger.log(`[updateRoute] actorId=${actor.sub} actualizó ruta ${updated.id}`);
    return this.formatRoute(updated);
  }

  async deactivateRoute(
    businessId: string,
    routeId: string,
    actor: JwtPayload,
    auditMeta?: { terminalId?: string; ipAddress?: string },
  ) {
    const existing = await this.prisma.posRoute.findFirst({
      where: { id: routeId, businessId },
    });
    if (!existing) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'ROUTE_NOT_FOUND',
        message: 'Ruta no encontrada.',
      });
    }

    // Desactivar no borra nada; clientes siguen visibles para el encargado
    const updated = await this.prisma.$transaction(async (tx) => {
      const r = await tx.posRoute.update({
        where: { id: existing.id },
        data: { isActive: false },
        include: {
          seller: { select: { id: true, name: true } },
          _count: { select: { customers: { where: { isActive: true } } } },
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role,
          action: 'PREVENTA_ROUTE_DEACTIVATED',
          entityType: 'PosRoute',
          entityId: r.id,
          before: {
            name: existing.name,
            sellerId: existing.sellerId,
            isActive: existing.isActive,
          },
          after: {
            name: r.name,
            sellerId: r.sellerId,
            isActive: r.isActive,
          },
          terminalId: auditMeta?.terminalId,
          ipAddress: auditMeta?.ipAddress,
        },
        tx,
      );

      return r;
    });

    this.logger.log(`[deactivateRoute] actorId=${actor.sub} desactivó ruta ${updated.id}`);
    return this.formatRoute(updated);
  }

  async setRouteCustomers(
    businessId: string,
    routeId: string,
    customerIds: string[],
    actor: JwtPayload,
    auditMeta?: { terminalId?: string; ipAddress?: string },
  ) {
    const route = await this.prisma.posRoute.findFirst({
      where: { id: routeId, businessId },
      select: { id: true, name: true, sellerId: true },
    });
    if (!route) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'ROUTE_NOT_FOUND',
        message: 'Ruta no encontrada.',
      });
    }

    const dedupedIds: string[] = [];
    const seen = new Set<string>();
    for (const rawId of customerIds || []) {
      const clean = String(rawId || '').trim();
      if (clean && !seen.has(clean)) {
        seen.add(clean);
        dedupedIds.push(clean);
      }
    }

    if (dedupedIds.length > 0) {
      const validCustomers = await this.prisma.customer.findMany({
        where: { businessId, id: { in: dedupedIds } },
        select: { id: true },
      });
      if (validCustomers.length !== dedupedIds.length) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_CUSTOMER_IDS',
          message: 'Uno o más clientes seleccionados no pertenecen a este negocio.',
        });
      }
    }

    await this.prisma.$transaction(async (tx) => {
      const beforeCustomers = await tx.customer.findMany({
        where: { businessId, routeId: route.id },
        select: { id: true },
        orderBy: [{ visitOrder: 'asc' }, { name: 'asc' }],
      });

      // Quitar los que salieron de esta ruta
      await tx.customer.updateMany({
        where: {
          businessId,
          routeId: route.id,
          ...(dedupedIds.length > 0 ? { id: { notIn: dedupedIds } } : {}),
        },
        data: {
          routeId: null,
          visitOrder: null,
        },
      });

      // Asignar y ordenar (si un cliente estaba en otra ruta, se mueve a esta)
      for (let i = 0; i < dedupedIds.length; i++) {
        await tx.customer.update({
          where: { id: dedupedIds[i] },
          data: {
            routeId: route.id,
            visitOrder: i + 1,
            assignedSellerId: route.sellerId,
          },
        });
      }

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role,
          action: 'PREVENTA_ROUTE_CUSTOMERS_UPDATED',
          entityType: 'PosRoute',
          entityId: route.id,
          before: {
            routeName: route.name,
            customerIds: beforeCustomers.map((c) => c.id),
          },
          after: {
            routeName: route.name,
            customerIds: dedupedIds,
            customersCount: dedupedIds.length,
          },
          terminalId: auditMeta?.terminalId,
          ipAddress: auditMeta?.ipAddress,
        },
        tx,
      );
    });

    this.logger.log(`[setRouteCustomers] actorId=${actor.sub} asignó ${dedupedIds.length} clientes a ruta ${route.id}`);

    const customers = await this.prisma.customer.findMany({
      where: { businessId, routeId: route.id },
      select: {
        id: true,
        name: true,
        contactName: true,
        phone: true,
        visitOrder: true,
        isActive: true,
      },
      orderBy: [{ visitOrder: 'asc' }, { name: 'asc' }],
    });

    return {
      routeId: route.id,
      routeName: route.name,
      customersCount: customers.length,
      customers,
    };
  }

  async reassignSeller(
    businessId: string,
    dto: ReassignRouteSellerDto,
    actor: JwtPayload,
    auditMeta?: { terminalId?: string; ipAddress?: string },
  ) {
    const fromId = dto.fromSellerId.trim();
    const toId = dto.toSellerId.trim();

    if (fromId === toId) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'SAME_SELLER',
        message: 'El vendedor de origen y el de destino no pueden ser el mismo.',
      });
    }

    const fromSeller = await this.prisma.user.findFirst({
      where: { id: fromId, businessId, role: UserRole.PREVENTISTA },
      select: { id: true, name: true },
    });
    if (!fromSeller) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'SOURCE_SELLER_NOT_FOUND',
        message: 'El vendedor de origen no existe en este negocio.',
      });
    }

    const toSeller = await this.assertActivePreventista(businessId, toId);

    const { routesMoved, customersMoved } = await this.prisma.$transaction(async (tx) => {
      const rRes = await tx.posRoute.updateMany({
        where: { businessId, sellerId: fromSeller.id },
        data: { sellerId: toSeller.id },
      });

      const cRes = await tx.customer.updateMany({
        where: { businessId, assignedSellerId: fromSeller.id },
        data: { assignedSellerId: toSeller.id },
      });

      await this.auditService.record(
        {
          businessId,
          userId: actor.sub,
          userRole: actor.role,
          action: 'PREVENTA_SELLER_REASSIGNED',
          entityType: 'PosRoute',
          entityId: toSeller.id,
          before: { sellerId: fromSeller.id, sellerName: fromSeller.name },
          after: {
            sellerId: toSeller.id,
            sellerName: toSeller.name,
            routesMoved: rRes.count,
            customersMoved: cRes.count,
          },
          terminalId: auditMeta?.terminalId,
          ipAddress: auditMeta?.ipAddress,
        },
        tx,
      );

      return { routesMoved: rRes.count, customersMoved: cRes.count };
    });

    return {
      fromSellerId: fromSeller.id,
      toSellerId: toSeller.id,
      routesMoved,
      customersMoved,
    };
  }

  async getMyRoute(
    businessId: string,
    user: JwtPayload,
    dateParam?: string,
    sellerIdParam?: string,
  ) {
    const isPreventista = user.role === UserRole.PREVENTISTA;
    const targetSellerId = isPreventista ? user.sub : (sellerIdParam || '').trim();

    if (!targetSellerId) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'SELLER_ID_REQUIRED',
        message: 'Debes indicar sellerId para consultar la ruta de un vendedor.',
      });
    }

    const visitDate = dateParam && dateParam.trim() ? dateParam.trim() : getManaguaTodayYmd();
    const parsed = parseYmdParts(visitDate);
    if (!parsed) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_DATE',
        message: 'La fecha debe tener formato válido YYYY-MM-DD.',
      });
    }

    const allSellerRoutes = await this.prisma.posRoute.findMany({
      where: {
        businessId,
        sellerId: targetSellerId,
        isActive: true,
      },
      include: {
        customers: {
          where: { isActive: true },
          orderBy: [{ visitOrder: 'asc' }, { name: 'asc' }],
        },
      },
      orderBy: { name: 'asc' },
    });

    const todayRoutes = allSellerRoutes.filter((r) => routeAppliesToDate(r, visitDate));
    const allCustomers = todayRoutes.flatMap((r) => r.customers);
    const customerIds = allCustomers.map((c) => c.id);

    const [creditInfo, visits] = await Promise.all([
      this.customersService.buildCreditSummaryMap(businessId, allCustomers),
      customerIds.length > 0
        ? this.prisma.posRouteVisit.findMany({
            where: {
              businessId,
              visitDate,
              customerId: { in: customerIds },
            },
            orderBy: { visitedAt: 'desc' },
          })
        : Promise.resolve([]),
    ]);

    const latestVisitByCustomer = new Map<string, any>();
    for (const v of visits) {
      if (!latestVisitByCustomer.has(v.customerId)) {
        latestVisitByCustomer.set(v.customerId, v);
      }
    }

    let total = 0;
    let visited = 0;

    const routesOut = todayRoutes.map((r) => {
      const customersOut = r.customers.map((c) => {
        total += 1;
        const visit = latestVisitByCustomer.get(c.id) || null;
        const status = visit ? visit.outcome : 'PENDING';
        if (visit) visited += 1;

        return {
          id: c.id,
          name: c.name,
          contactName: c.contactName ?? null,
          phone: c.phone ?? null,
          whatsapp: c.whatsapp ?? null,
          address: c.lastAddressText ?? null,
          municipality: c.municipality ?? null,
          department: c.department ?? null,
          reference: c.deliveryReference ?? null,
          latitude: c.lastLatitude ?? null,
          longitude: c.lastLongitude ?? null,
          visitOrder: c.visitOrder ?? null,
          priceTier: c.priceTier || 'RETAIL',
          paymentCondition: c.paymentCondition || 'CONTADO',
          isPendingReview: Boolean(c.isPendingReview),
          creditSummary: creditInfo.hasCartera ? (creditInfo.map.get(c.id) ?? null) : null,
          status,
          visit: visit
            ? {
                id: visit.id,
                outcome: visit.outcome,
                preorderId: visit.preorderId ?? null,
                noOrderReason: visit.noOrderReason ?? null,
                noOrderNotes: visit.noOrderNotes ?? null,
                visitedAt: visit.visitedAt,
                latitude: visit.latitude ?? null,
                longitude: visit.longitude ?? null,
              }
            : null,
        };
      });

      return {
        id: r.id,
        name: r.name,
        visitDays: r.visitDays,
        visitFrequency: r.visitFrequency,
        biweeklyAnchorDate: r.biweeklyAnchorDate ?? null,
        customers: customersOut,
      };
    });

    return {
      date: visitDate,
      timeZone: MANAGUA_TZ,
      dayOfWeek: parsed.dayOfWeek,
      sellerId: targetSellerId,
      summary: {
        total,
        visited,
        pending: Math.max(0, total - visited),
      },
      routes: routesOut,
    };
  }

  async createNoOrderVisit(
    businessId: string,
    dto: CreateNoOrderVisitDto,
    user: JwtPayload,
    auditMeta?: { terminalId?: string; ipAddress?: string },
  ) {
    const cleanClientRequestId = (dto.clientRequestId || '').trim();
    if (!cleanClientRequestId) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'CLIENT_REQUEST_ID_REQUIRED',
        message: 'El identificador de solicitud es obligatorio.',
      });
    }

    // 1. Verificar idempotencia antes de validar reglas transitorias
    const existingVisit = await this.prisma.posRouteVisit.findUnique({
      where: {
        businessId_clientRequestId: {
          businessId,
          clientRequestId: cleanClientRequestId,
        },
      },
    });
    if (existingVisit) {
      return {
        ...existingVisit,
        idempotentReplay: true,
      };
    }

    const cleanNotes = dto.noOrderNotes ? dto.noOrderNotes.trim() : null;
    if (dto.noOrderReason === 'OTHER' && !cleanNotes) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'NO_ORDER_NOTES_REQUIRED',
        message: 'Debes escribir una nota cuando el motivo es "Otro".',
      });
    }

    const settings = await this.prisma.posPreventaSettings.upsert({
      where: { businessId },
      create: { businessId },
      update: {},
    });

    if (
      settings.requireGpsOnVisit &&
      (dto.latitude === undefined || dto.latitude === null || dto.longitude === undefined || dto.longitude === null)
    ) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'GPS_REQUIRED',
        message: 'Debes enviar la ubicación GPS para registrar esta visita.',
      });
    }

    const customer = await this.prisma.customer.findFirst({
      where: { id: dto.customerId.trim(), businessId },
      include: {
        route: { select: { id: true, sellerId: true } },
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
      (!customer.isActive || !this.customersService.isCustomerOwnedBySeller(customer, user.sub))
    ) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'CUSTOMER_NOT_FOUND',
        message: 'Cliente no encontrado.',
      });
    }

    const visitDate = dto.visitDate && dto.visitDate.trim() ? dto.visitDate.trim() : getManaguaTodayYmd();
    if (!parseYmdParts(visitDate)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_DATE',
        message: 'La fecha de visita debe tener formato válido YYYY-MM-DD.',
      });
    }

    const effectiveSellerId =
      user.role === UserRole.PREVENTISTA
        ? user.sub
        : customer.route?.sellerId || customer.assignedSellerId || user.sub;

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const visit = await tx.posRouteVisit.create({
          data: {
            businessId,
            routeId: customer.routeId ?? null,
            customerId: customer.id,
            sellerId: effectiveSellerId,
            visitDate,
            outcome: 'NO_ORDER',
            noOrderReason: dto.noOrderReason,
            noOrderNotes: cleanNotes,
            latitude: dto.latitude ?? null,
            longitude: dto.longitude ?? null,
            visitedAt: new Date(),
            clientRequestId: cleanClientRequestId,
          },
        });

        await this.auditService.record(
          {
            businessId,
            userId: user.sub,
            userRole: user.role,
            action: 'PREVENTA_NO_ORDER_VISIT_CREATED',
            entityType: 'PosRouteVisit',
            entityId: visit.id,
            after: {
              visitId: visit.id,
              customerId: customer.id,
              customerName: customer.name,
              routeId: visit.routeId,
              sellerId: effectiveSellerId,
              recordedById: user.sub,
              recordedByRole: user.role,
              visitDate,
              outcome: 'NO_ORDER',
              noOrderReason: dto.noOrderReason,
              noOrderNotes: cleanNotes,
            },
            reason: cleanNotes || dto.noOrderReason,
            terminalId: auditMeta?.terminalId,
            ipAddress: auditMeta?.ipAddress,
          },
          tx,
        );

        return visit;
      });

      return {
        ...created,
        idempotentReplay: false,
      };
    } catch (err: any) {
      if (err?.code === 'P2002') {
        const replay = await this.prisma.posRouteVisit.findUnique({
          where: {
            businessId_clientRequestId: {
              businessId,
              clientRequestId: cleanClientRequestId,
            },
          },
        });
        if (replay) {
          return {
            ...replay,
            idempotentReplay: true,
          };
        }
      }
      throw err;
    }
  }
}
