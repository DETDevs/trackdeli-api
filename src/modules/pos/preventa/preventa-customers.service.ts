import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  BusinessProductType,
  CreditAccountStatus,
  Prisma,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { BusinessProductsService } from '../../business-products/business-products.service';
import { AuditService } from '../audit/audit.service';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import {
  ApprovePreventaCustomerDto,
  CreatePreventaCustomerDto,
  UpdatePreventaCustomerDto,
} from './dto/preventa-customer.dto';

export interface CustomerCreditSummary {
  balance: number;
  creditLimit: number | null;
  available: number | null;
  overdueCount: number;
  overdueAmount: number;
}

@Injectable()
export class PreventaCustomersService {
  private readonly logger = new Logger(PreventaCustomersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly businessProductsService: BusinessProductsService,
    private readonly auditService: AuditService,
  ) {}

  private pickCustomerAuditSnapshot(c: any) {
    return {
      name: c.name ?? null,
      contactName: c.contactName ?? null,
      phone: c.phone ?? null,
      whatsapp: c.whatsapp ?? null,
      ruc: c.ruc ?? null,
      email: c.email ?? null,
      address: c.lastAddressText ?? null,
      municipality: c.municipality ?? null,
      department: c.department ?? null,
      deliveryReference: c.deliveryReference ?? null,
      creditLimit: c.creditLimit != null ? Number(c.creditLimit) : null,
      creditTermDays: c.creditTermDays ?? null,
      paymentCondition: c.paymentCondition ?? null,
      priceTier: c.priceTier ?? null,
      routeId: c.routeId ?? null,
      visitOrder: c.visitOrder ?? null,
      assignedSellerId: c.assignedSellerId ?? null,
      isPendingReview: Boolean(c.isPendingReview),
      isActive: Boolean(c.isActive),
    };
  }

  private cleanText(val?: string | null): string | null {
    if (val === undefined || val === null) return null;
    const trimmed = String(val).trim();
    return trimmed === '' ? null : trimmed;
  }

  private getPhoneVariants(phone: string): string[] {
    const clean = phone.trim();
    const digits = clean.replace(/\D/g, '');
    const set = new Set<string>([clean]);
    if (digits) {
      set.add(digits);
      if (digits.length === 8) {
        set.add(`505${digits}`);
        set.add(`+505${digits}`);
      } else if (digits.length === 11 && digits.startsWith('505')) {
        const local = digits.slice(3);
        set.add(local);
        set.add(`+${digits}`);
      }
    }
    return Array.from(set);
  }

  /**
   * Vendedor efectivo: si el cliente pertenece a una ruta, el vendedor de la ruta;
   * si no tiene ruta, assignedSellerId.
   */
  public buildEffectiveSellerWhere(sellerId: string): Prisma.CustomerWhereInput {
    return {
      OR: [
        { routeId: { not: null }, route: { sellerId } },
        { routeId: null, assignedSellerId: sellerId },
      ],
    };
  }

  public isCustomerOwnedBySeller(
    customer: { routeId: string | null; assignedSellerId: string | null; route?: { sellerId: string } | null },
    sellerId: string,
  ): boolean {
    if (customer.routeId && customer.route) {
      return customer.route.sellerId === sellerId;
    }
    return customer.assignedSellerId === sellerId;
  }

  public async buildCreditSummaryMap(
    businessId: string,
    customers: Array<{ id: string; creditLimit?: number | null }>,
  ): Promise<{ hasCartera: boolean; map: Map<string, CustomerCreditSummary> }> {
    const map = new Map<string, CustomerCreditSummary>();
    if (customers.length === 0) {
      return { hasCartera: false, map };
    }

    const hasCartera = await this.businessProductsService.isActive(
      businessId,
      BusinessProductType.CARTERA_COBRO,
    );
    if (!hasCartera) {
      return { hasCartera: false, map };
    }

    const ids = customers.map((c) => c.id);
    const openAccounts = await this.prisma.creditAccount.findMany({
      where: {
        businessId,
        customerId: { in: ids },
        status: {
          in: [
            CreditAccountStatus.PENDING,
            CreditAccountStatus.PARTIALLY_PAID,
            CreditAccountStatus.OVERDUE,
          ],
        },
      },
      select: {
        customerId: true,
        balance: true,
        status: true,
        dueDate: true,
      },
    });

    const now = new Date();
    const accByCustomer = new Map<
      string,
      { balance: Prisma.Decimal; overdueCount: number; overdueAmount: Prisma.Decimal }
    >();

    for (const acc of openAccounts) {
      if (!acc.customerId) continue;
      let entry = accByCustomer.get(acc.customerId);
      if (!entry) {
        entry = {
          balance: new Prisma.Decimal(0),
          overdueCount: 0,
          overdueAmount: new Prisma.Decimal(0),
        };
        accByCustomer.set(acc.customerId, entry);
      }
      const bal = new Prisma.Decimal(acc.balance.toString());
      entry.balance = entry.balance.plus(bal);
      const isOverdue =
        acc.status === CreditAccountStatus.OVERDUE ||
        (acc.dueDate != null && new Date(acc.dueDate) < now && bal.greaterThan(0));
      if (isOverdue) {
        entry.overdueCount += 1;
        entry.overdueAmount = entry.overdueAmount.plus(bal);
      }
    }

    for (const c of customers) {
      const agg = accByCustomer.get(c.id);
      const balance = agg ? Number(agg.balance.toDecimalPlaces(2)) : 0;
      const creditLimit = c.creditLimit != null ? Number(c.creditLimit) : null;
      const available =
        creditLimit != null ? Math.max(0, Math.round((creditLimit - balance) * 100) / 100) : null;
      map.set(c.id, {
        balance,
        creditLimit,
        available,
        overdueCount: agg ? agg.overdueCount : 0,
        overdueAmount: agg ? Number(agg.overdueAmount.toDecimalPlaces(2)) : 0,
      });
    }

    return { hasCartera: true, map };
  }

  private formatCustomer(
    c: any,
    creditSummary: CustomerCreditSummary | null,
    hasCartera: boolean,
  ) {
    const effectiveSeller = c.route?.seller || c.assignedSeller || null;
    return {
      id: c.id,
      businessId: c.businessId,
      name: c.name,
      contactName: c.contactName ?? null,
      phone: c.phone ?? null,
      whatsapp: c.whatsapp ?? null,
      ruc: c.ruc ?? null,
      email: c.email ?? null,
      address: c.lastAddressText ?? null,
      lastAddressText: c.lastAddressText ?? null,
      municipality: c.municipality ?? null,
      department: c.department ?? null,
      reference: c.deliveryReference ?? null,
      deliveryReference: c.deliveryReference ?? null,
      latitude: c.lastLatitude ?? null,
      longitude: c.lastLongitude ?? null,
      notes: c.notes ?? null,
      routeId: c.routeId ?? null,
      route: c.route
        ? {
            id: c.route.id,
            name: c.route.name,
            sellerId: c.route.sellerId,
            visitDays: c.route.visitDays,
            visitFrequency: c.route.visitFrequency,
            biweeklyAnchorDate: c.route.biweeklyAnchorDate ?? null,
            isActive: c.route.isActive,
          }
        : null,
      visitOrder: c.visitOrder ?? null,
      assignedSellerId: c.assignedSellerId ?? null,
      effectiveSellerId: effectiveSeller?.id ?? null,
      effectiveSellerName: effectiveSeller?.name ?? null,
      priceTier: c.priceTier || 'RETAIL',
      paymentCondition: c.paymentCondition || 'CONTADO',
      creditLimit: hasCartera ? (c.creditLimit ?? null) : null,
      creditTermDays: hasCartera ? (c.creditTermDays ?? null) : null,
      isPendingReview: Boolean(c.isPendingReview),
      createdById: c.createdById ?? null,
      isActive: c.isActive,
      creditSummary: hasCartera ? creditSummary : null,
      createdAt: c.createdAt,
      updatedAt: c.updatedAt,
    };
  }

  private async checkDuplicateCustomer(
    businessId: string,
    keys: { phone?: string | null; ruc?: string | null },
    excludeId: string | null,
    actor: JwtPayload,
  ) {
    const conditions: Prisma.CustomerWhereInput[] = [];
    if (keys.phone) {
      conditions.push({ phone: { in: this.getPhoneVariants(keys.phone) } });
    }
    if (keys.ruc) {
      conditions.push({ ruc: { equals: keys.ruc, mode: 'insensitive' } });
    }
    if (conditions.length === 0) return;

    const existing = await this.prisma.customer.findFirst({
      where: {
        businessId,
        ...(excludeId ? { id: { not: excludeId } } : {}),
        OR: conditions,
      },
      select: {
        id: true,
        name: true,
        routeId: true,
        assignedSellerId: true,
        route: { select: { sellerId: true } },
      },
    });

    if (!existing) return;

    const isPreventista = actor.role === UserRole.PREVENTISTA;
    const isOwn = isPreventista && this.isCustomerOwnedBySeller(existing, actor.sub);

    if (isPreventista && !isOwn) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'DUPLICATE_CUSTOMER',
        message: 'Ya existe un cliente con ese teléfono o RUC. Avisale a tu encargado.',
      });
    }

    throw new ConflictException({
      statusCode: 409,
      error: 'Conflict',
      code: 'DUPLICATE_CUSTOMER',
      message: `Ya existe un cliente con ese teléfono o RUC: ${existing.name}.`,
    });
  }

  async listCustomers(
    businessId: string,
    user: JwtPayload,
    query: {
      routeId?: string;
      sellerId?: string;
      pendingReview?: string;
      search?: string;
      page?: number;
      limit?: number;
    },
  ) {
    const isPreventista = user.role === UserRole.PREVENTISTA;
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 25));
    const skip = (page - 1) * limit;

    const andConditions: Prisma.CustomerWhereInput[] = [{ businessId }];

    if (isPreventista) {
      andConditions.push({ isActive: true });
      andConditions.push(this.buildEffectiveSellerWhere(user.sub));
    } else {
      if (query.routeId) {
        if (query.routeId === 'NONE' || query.routeId === 'null') {
          andConditions.push({ routeId: null });
        } else {
          andConditions.push({ routeId: query.routeId.trim() });
        }
      }
      if (query.sellerId) {
        andConditions.push(this.buildEffectiveSellerWhere(query.sellerId.trim()));
      }
      if (query.pendingReview === 'true') {
        andConditions.push({ isPendingReview: true });
      } else if (query.pendingReview === 'false') {
        andConditions.push({ isPendingReview: false });
      }
    }

    const search = this.cleanText(query.search);
    if (search) {
      andConditions.push({
        OR: [
          { name: { contains: search, mode: 'insensitive' } },
          { contactName: { contains: search, mode: 'insensitive' } },
          { phone: { contains: search, mode: 'insensitive' } },
          { whatsapp: { contains: search, mode: 'insensitive' } },
          { ruc: { contains: search, mode: 'insensitive' } },
        ],
      });
    }

    const where: Prisma.CustomerWhereInput = { AND: andConditions };

    const [total, rows] = await Promise.all([
      this.prisma.customer.count({ where }),
      this.prisma.customer.findMany({
        where,
        skip,
        take: limit,
        include: {
          route: {
            include: { seller: { select: { id: true, name: true } } },
          },
          assignedSeller: { select: { id: true, name: true } },
        },
        orderBy: [{ isPendingReview: 'desc' }, { name: 'asc' }],
      }),
    ]);

    const { hasCartera, map } = await this.buildCreditSummaryMap(businessId, rows);

    return {
      items: rows.map((c) => this.formatCustomer(c, map.get(c.id) ?? null, hasCartera)),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async getCustomerById(businessId: string, customerId: string, user: JwtPayload) {
    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId, businessId },
      include: {
        route: {
          include: { seller: { select: { id: true, name: true } } },
        },
        assignedSeller: { select: { id: true, name: true } },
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
      (!customer.isActive || !this.isCustomerOwnedBySeller(customer, user.sub))
    ) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'CUSTOMER_NOT_FOUND',
        message: 'Cliente no encontrado.',
      });
    }

    const { hasCartera, map } = await this.buildCreditSummaryMap(businessId, [customer]);
    return this.formatCustomer(customer, map.get(customer.id) ?? null, hasCartera);
  }

  async createCustomer(
    businessId: string,
    dto: CreatePreventaCustomerDto,
    user: JwtPayload,
    auditMeta?: { terminalId?: string; ipAddress?: string },
  ) {
    const isPreventista = user.role === UserRole.PREVENTISTA;
    const name = this.cleanText(dto.name);
    if (!name) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'CUSTOMER_NAME_REQUIRED',
        message: 'El nombre del negocio o cliente es obligatorio.',
      });
    }

    if (isPreventista) {
      const settings = await this.prisma.posPreventaSettings.upsert({
        where: { businessId },
        create: { businessId },
        update: {},
      });
      if (!settings.allowSellerCreateCustomers) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'SELLER_CREATE_CUSTOMER_DISABLED',
          message: 'Tu negocio no permite que los vendedores creen clientes nuevos desde ruta.',
        });
      }
    }

    const phone = this.cleanText(dto.phone);
    const ruc = this.cleanText(dto.ruc);

    await this.checkDuplicateCustomer(businessId, { phone, ruc }, null, user);

    const address = this.cleanText(dto.address ?? dto.lastAddressText);
    const reference = this.cleanText(dto.reference ?? dto.deliveryReference);
    const latitude = dto.latitude !== undefined ? dto.latitude : (dto.lastLatitude ?? null);
    const longitude = dto.longitude !== undefined ? dto.longitude : (dto.lastLongitude ?? null);

    let routeId: string | null = null;
    let visitOrder: number | null = null;
    let assignedSellerId: string | null = null;
    let priceTier = 'RETAIL';
    let paymentCondition = 'CONTADO';
    let creditLimit: number | null = null;
    let creditTermDays: number | null = null;
    let isPendingReview = false;
    let isActive = true;

    if (isPreventista) {
      // PREVENTISTA: ignora cualquier campo de crédito, precio o ruta
      assignedSellerId = user.sub;
      isPendingReview = true;
    } else {
      if (dto.routeId) {
        const route = await this.prisma.posRoute.findFirst({
          where: { id: dto.routeId, businessId },
          select: { id: true, sellerId: true },
        });
        if (!route) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVALID_ROUTE',
            message: 'La ruta seleccionada no existe en este negocio.',
          });
        }
        routeId = route.id;
        assignedSellerId = route.sellerId;
        if (dto.visitOrder !== undefined && dto.visitOrder !== null) {
          visitOrder = dto.visitOrder;
        } else {
          const maxOrd = await this.prisma.customer.aggregate({
            where: { businessId, routeId: route.id },
            _max: { visitOrder: true },
          });
          visitOrder = (maxOrd._max.visitOrder ?? 0) + 1;
        }
      } else if (dto.assignedSellerId) {
        const seller = await this.prisma.user.findFirst({
          where: { id: dto.assignedSellerId, businessId, role: UserRole.PREVENTISTA },
          select: { id: true },
        });
        if (!seller) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVALID_SELLER',
            message: 'El vendedor seleccionado no existe en este negocio.',
          });
        }
        assignedSellerId = seller.id;
      }

      priceTier = dto.priceTier || 'RETAIL';
      paymentCondition = dto.paymentCondition || 'CONTADO';
      creditLimit = dto.creditLimit ?? null;
      creditTermDays = dto.creditTermDays ?? null;
      isActive = dto.isActive ?? true;
    }

    try {
      const created = await this.prisma.$transaction(async (tx) => {
        const cust = await tx.customer.create({
          data: {
            businessId,
            name,
            contactName: this.cleanText(dto.contactName),
            phone,
            whatsapp: this.cleanText(dto.whatsapp),
            ruc,
            email: this.cleanText(dto.email),
            lastAddressText: address,
            municipality: this.cleanText(dto.municipality),
            department: this.cleanText(dto.department),
            deliveryReference: reference,
            lastLatitude: latitude,
            lastLongitude: longitude,
            ...(latitude != null && longitude != null ? { lastConfirmedAt: new Date() } : {}),
            notes: this.cleanText(dto.notes),
            routeId,
            visitOrder,
            assignedSellerId,
            priceTier,
            paymentCondition,
            creditLimit,
            creditTermDays,
            isPendingReview,
            createdById: user.sub,
            isActive,
          },
          include: {
            route: {
              include: { seller: { select: { id: true, name: true } } },
            },
            assignedSeller: { select: { id: true, name: true } },
          },
        });

        await this.auditService.record(
          {
            businessId,
            userId: user.sub,
            userRole: user.role,
            action: 'PREVENTA_CUSTOMER_CREATED',
            entityType: 'Customer',
            entityId: cust.id,
            after: this.pickCustomerAuditSnapshot(cust),
            terminalId: auditMeta?.terminalId,
            ipAddress: auditMeta?.ipAddress,
          },
          tx,
        );

        return cust;
      });

      const { hasCartera, map } = await this.buildCreditSummaryMap(businessId, [created]);
      return this.formatCustomer(created, map.get(created.id) ?? null, hasCartera);
    } catch (err: any) {
      if (err?.code === 'P2002') {
        await this.checkDuplicateCustomer(businessId, { phone, ruc }, null, user);
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'DUPLICATE_CUSTOMER',
          message: isPreventista
            ? 'Ya existe un cliente con ese teléfono o RUC. Avisale a tu encargado.'
            : 'Ya existe un cliente con ese teléfono o RUC.',
        });
      }
      throw err;
    }
  }

  async updateCustomer(
    businessId: string,
    customerId: string,
    dto: UpdatePreventaCustomerDto,
    user: JwtPayload,
    auditMeta?: { terminalId?: string; ipAddress?: string },
  ) {
    const isPreventista = user.role === UserRole.PREVENTISTA;

    const existing = await this.prisma.customer.findFirst({
      where: { id: customerId, businessId },
      include: {
        route: { select: { id: true, sellerId: true } },
      },
    });

    if (!existing) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'CUSTOMER_NOT_FOUND',
        message: 'Cliente no encontrado.',
      });
    }

    if (
      isPreventista &&
      (!existing.isActive || !this.isCustomerOwnedBySeller(existing, user.sub))
    ) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'CUSTOMER_NOT_FOUND',
        message: 'Cliente no encontrado.',
      });
    }

    const nextPhone = dto.phone !== undefined ? this.cleanText(dto.phone) : undefined;
    const nextRuc = !isPreventista && dto.ruc !== undefined ? this.cleanText(dto.ruc) : undefined;

    if (nextPhone !== undefined || nextRuc !== undefined) {
      await this.checkDuplicateCustomer(
        businessId,
        {
          phone: nextPhone ?? undefined,
          ruc: nextRuc ?? undefined,
        },
        existing.id,
        user,
      );
    }

    const updateData: any = {};

    // Campos editables por PREVENTISTA (contacto, dirección, referencia y GPS)
    if (dto.contactName !== undefined) updateData.contactName = this.cleanText(dto.contactName);
    if (dto.phone !== undefined) updateData.phone = nextPhone;
    if (dto.whatsapp !== undefined) updateData.whatsapp = this.cleanText(dto.whatsapp);
    if (dto.address !== undefined || dto.lastAddressText !== undefined) {
      updateData.lastAddressText = this.cleanText(dto.address ?? dto.lastAddressText);
    }
    if (dto.municipality !== undefined) updateData.municipality = this.cleanText(dto.municipality);
    if (dto.department !== undefined) updateData.department = this.cleanText(dto.department);
    if (dto.reference !== undefined || dto.deliveryReference !== undefined) {
      updateData.deliveryReference = this.cleanText(dto.reference ?? dto.deliveryReference);
    }
    const nextLat = dto.latitude !== undefined ? dto.latitude : dto.lastLatitude;
    const nextLng = dto.longitude !== undefined ? dto.longitude : dto.lastLongitude;
    if (nextLat !== undefined) updateData.lastLatitude = nextLat;
    if (nextLng !== undefined) updateData.lastLongitude = nextLng;
    if (nextLat != null && nextLng != null) updateData.lastConfirmedAt = new Date();
    if (dto.notes !== undefined) updateData.notes = this.cleanText(dto.notes);

    // Campos exclusivos de ENCARGADO / SUPERADMIN
    if (!isPreventista) {
      if (dto.name !== undefined) {
        const cleanName = this.cleanText(dto.name);
        if (!cleanName) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'CUSTOMER_NAME_REQUIRED',
            message: 'El nombre del negocio o cliente no puede estar vacío.',
          });
        }
        updateData.name = cleanName;
      }
      if (dto.ruc !== undefined) updateData.ruc = nextRuc;
      if (dto.email !== undefined) updateData.email = this.cleanText(dto.email);
      if (dto.priceTier !== undefined) updateData.priceTier = dto.priceTier;
      if (dto.paymentCondition !== undefined) updateData.paymentCondition = dto.paymentCondition;
      if (dto.creditLimit !== undefined) updateData.creditLimit = dto.creditLimit;
      if (dto.creditTermDays !== undefined) updateData.creditTermDays = dto.creditTermDays;
      if (dto.isActive !== undefined) updateData.isActive = dto.isActive;

      if (dto.routeId !== undefined) {
        if (dto.routeId === null || dto.routeId === '') {
          updateData.routeId = null;
          updateData.visitOrder = null;
        } else {
          const route = await this.prisma.posRoute.findFirst({
            where: { id: dto.routeId, businessId },
            select: { id: true, sellerId: true },
          });
          if (!route) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'INVALID_ROUTE',
              message: 'La ruta seleccionada no existe en este negocio.',
            });
          }
          updateData.routeId = route.id;
          updateData.assignedSellerId = route.sellerId;
          if (dto.visitOrder !== undefined) {
            updateData.visitOrder = dto.visitOrder;
          } else if (existing.routeId !== route.id) {
            const maxOrd = await this.prisma.customer.aggregate({
              where: { businessId, routeId: route.id },
              _max: { visitOrder: true },
            });
            updateData.visitOrder = (maxOrd._max.visitOrder ?? 0) + 1;
          }
        }
      } else if (dto.visitOrder !== undefined) {
        updateData.visitOrder = dto.visitOrder;
      }

      if (dto.assignedSellerId !== undefined && !updateData.routeId) {
        if (dto.assignedSellerId === null || dto.assignedSellerId === '') {
          updateData.assignedSellerId = null;
        } else {
          const seller = await this.prisma.user.findFirst({
            where: { id: dto.assignedSellerId, businessId, role: UserRole.PREVENTISTA },
            select: { id: true },
          });
          if (!seller) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'INVALID_SELLER',
              message: 'El vendedor seleccionado no existe en este negocio.',
            });
          }
          updateData.assignedSellerId = seller.id;
        }
      }
    }

    try {
      const beforeSnapshot = this.pickCustomerAuditSnapshot(existing);
      const updated = await this.prisma.$transaction(async (tx) => {
        const next = await tx.customer.update({
          where: { id: existing.id },
          data: updateData,
          include: {
            route: {
              include: { seller: { select: { id: true, name: true } } },
            },
            assignedSeller: { select: { id: true, name: true } },
          },
        });

        const afterSnapshot = this.pickCustomerAuditSnapshot(next);
        const changedFields = Object.keys(afterSnapshot).filter(
          (k) =>
            JSON.stringify((beforeSnapshot as any)[k]) !==
            JSON.stringify((afterSnapshot as any)[k]),
        );

        const isDeactivation = dto.isActive === false && existing.isActive;
        await this.auditService.record(
          {
            businessId,
            userId: user.sub,
            userRole: user.role,
            action: isDeactivation
              ? 'PREVENTA_CUSTOMER_DEACTIVATED'
              : 'PREVENTA_CUSTOMER_UPDATED',
            entityType: 'Customer',
            entityId: next.id,
            before: beforeSnapshot,
            after: {
              ...afterSnapshot,
              changedFields,
            },
            terminalId: auditMeta?.terminalId,
            ipAddress: auditMeta?.ipAddress,
          },
          tx,
        );

        return next;
      });

      const { hasCartera, map } = await this.buildCreditSummaryMap(businessId, [updated]);
      return this.formatCustomer(updated, map.get(updated.id) ?? null, hasCartera);
    } catch (err: any) {
      if (err?.code === 'P2002') {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'DUPLICATE_CUSTOMER',
          message: isPreventista
            ? 'Ya existe un cliente con ese teléfono o RUC. Avisale a tu encargado.'
            : 'Ya existe un cliente con ese teléfono o RUC.',
        });
      }
      throw err;
    }
  }

  async approveCustomer(
    businessId: string,
    customerId: string,
    dto: ApprovePreventaCustomerDto,
    user: JwtPayload,
    auditMeta?: { terminalId?: string; ipAddress?: string },
  ) {
    const existing = await this.prisma.customer.findFirst({
      where: { id: customerId, businessId },
    });

    if (!existing) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'CUSTOMER_NOT_FOUND',
        message: 'Cliente no encontrado.',
      });
    }

    const updateData: any = {
      isPendingReview: false,
    };

    if (dto.routeId !== undefined) {
      if (dto.routeId === null || dto.routeId === '') {
        updateData.routeId = null;
        updateData.visitOrder = null;
      } else {
        const route = await this.prisma.posRoute.findFirst({
          where: { id: dto.routeId, businessId },
          select: { id: true, sellerId: true },
        });
        if (!route) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVALID_ROUTE',
            message: 'La ruta seleccionada no existe en este negocio.',
          });
        }
        updateData.routeId = route.id;
        updateData.assignedSellerId = route.sellerId;
        if (dto.visitOrder !== undefined && dto.visitOrder !== null) {
          updateData.visitOrder = dto.visitOrder;
        } else {
          const maxOrd = await this.prisma.customer.aggregate({
            where: { businessId, routeId: route.id },
            _max: { visitOrder: true },
          });
          updateData.visitOrder = (maxOrd._max.visitOrder ?? 0) + 1;
        }
      }
    } else if (dto.assignedSellerId !== undefined) {
      if (dto.assignedSellerId === null || dto.assignedSellerId === '') {
        updateData.assignedSellerId = null;
      } else {
        const seller = await this.prisma.user.findFirst({
          where: { id: dto.assignedSellerId, businessId, role: UserRole.PREVENTISTA },
          select: { id: true },
        });
        if (!seller) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVALID_SELLER',
            message: 'El vendedor seleccionado no existe en este negocio.',
          });
        }
        updateData.assignedSellerId = seller.id;
      }
    }

    if (dto.priceTier !== undefined) updateData.priceTier = dto.priceTier;
    if (dto.paymentCondition !== undefined) updateData.paymentCondition = dto.paymentCondition;
    if (dto.creditLimit !== undefined) updateData.creditLimit = dto.creditLimit;
    if (dto.creditTermDays !== undefined) updateData.creditTermDays = dto.creditTermDays;

    const updated = await this.prisma.$transaction(async (tx) => {
      const next = await tx.customer.update({
        where: { id: existing.id },
        data: updateData,
        include: {
          route: {
            include: { seller: { select: { id: true, name: true } } },
          },
          assignedSeller: { select: { id: true, name: true } },
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: user.sub,
          userRole: user.role,
          action: 'PREVENTA_CUSTOMER_APPROVED',
          entityType: 'Customer',
          entityId: next.id,
          before: {
            isPendingReview: existing.isPendingReview,
            routeId: existing.routeId,
            priceTier: existing.priceTier,
            paymentCondition: existing.paymentCondition,
            creditLimit: existing.creditLimit,
            creditTermDays: existing.creditTermDays,
          },
          after: {
            isPendingReview: next.isPendingReview,
            routeId: next.routeId,
            priceTier: next.priceTier,
            paymentCondition: next.paymentCondition,
            creditLimit: next.creditLimit,
            creditTermDays: next.creditTermDays,
          },
          terminalId: auditMeta?.terminalId,
          ipAddress: auditMeta?.ipAddress,
        },
        tx,
      );

      return next;
    });

    const { hasCartera, map } = await this.buildCreditSummaryMap(businessId, [updated]);
    return this.formatCustomer(updated, map.get(updated.id) ?? null, hasCartera);
  }
}
