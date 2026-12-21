import { Injectable, NotFoundException } from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { PreventaCustomersService } from './preventa-customers.service';

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

@Injectable()
export class PreventaCatalogService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly customersService: PreventaCustomersService,
  ) {}

  private async resolvePriceTier(
    businessId: string,
    user: JwtPayload,
    customerId?: string,
  ): Promise<'RETAIL' | 'WHOLESALE'> {
    if (!customerId || !customerId.trim()) {
      return 'RETAIL';
    }

    const customer = await this.prisma.customer.findFirst({
      where: { id: customerId.trim(), businessId },
      include: {
        route: { select: { sellerId: true } },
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

    return (customer.priceTier || 'RETAIL').toUpperCase() === 'WHOLESALE'
      ? 'WHOLESALE'
      : 'RETAIL';
  }

  /**
   * Formatea un producto para preventa SIN costo, margen ni ganancia.
   */
  private formatCatalogProduct(p: any, priceTier: 'RETAIL' | 'WHOLESALE') {
    const stock = Number(p.stock || 0);
    const reserved = Number(p.reservedStock || 0);
    const available = p.trackStock === false ? null : Math.max(0, round3(stock - reserved));

    const retailPrice = round2(Number(p.price || 0));
    const wholesalePrice =
      p.wholesalePrice != null && Number(p.wholesalePrice) > 0
        ? round2(Number(p.wholesalePrice))
        : null;
    const effectivePrice =
      priceTier === 'WHOLESALE' && wholesalePrice != null ? wholesalePrice : retailPrice;

    const presentations = (p.presentations || []).map((pr: any) => {
      const prRetail = round2(Number(pr.price || 0));
      const prWholesale =
        pr.wholesalePrice != null && Number(pr.wholesalePrice) > 0
          ? round2(Number(pr.wholesalePrice))
          : null;
      const prEffective =
        priceTier === 'WHOLESALE' && prWholesale != null ? prWholesale : prRetail;
      const factor = round3(Number(pr.factor || 1));
      return {
        id: pr.id,
        name: pr.name,
        unitsPerPresentation: factor,
        factor,
        price: prRetail,
        wholesalePrice: prWholesale,
        effectivePrice: prEffective,
        barcode: pr.barcode ?? null,
      };
    });

    return {
      id: p.id,
      name: p.name,
      categoryId: p.categoryId ?? null,
      categoryName: p.category?.name ?? null,
      barcode: p.barcode ?? null,
      sku: p.sku ?? null,
      imageUrl: p.imageUrl ?? null,
      trackStock: Boolean(p.trackStock),
      available,
      unit: p.baseUnitName?.trim() || p.unit || 'UND',
      price: retailPrice,
      wholesalePrice,
      effectivePrice,
      priceTierApplied: priceTier === 'WHOLESALE' && wholesalePrice != null ? 'WHOLESALE' : 'RETAIL',
      presentations,
      updatedAt: p.updatedAt,
    };
  }

  async getCatalog(
    businessId: string,
    user: JwtPayload,
    query: {
      customerId?: string;
      search?: string;
      categoryId?: string;
      page?: number;
      limit?: number;
    },
  ) {
    const priceTier = await this.resolvePriceTier(businessId, user, query.customerId);
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(query.limit) || 30));
    const skip = (page - 1) * limit;

    const where: Prisma.ProductWhereInput = {
      businessId,
      isActive: true,
      isVariantParent: false,
      ...(query.categoryId ? { categoryId: query.categoryId.trim() } : {}),
    };

    const search = query.search?.trim();
    if (search) {
      where.OR = [
        { name: { contains: search, mode: 'insensitive' } },
        { barcode: { contains: search, mode: 'insensitive' } },
        { sku: { contains: search, mode: 'insensitive' } },
      ];
    }

    const [total, products] = await Promise.all([
      this.prisma.product.count({ where }),
      this.prisma.product.findMany({
        where,
        skip,
        take: limit,
        select: {
          id: true,
          name: true,
          categoryId: true,
          category: { select: { id: true, name: true } },
          barcode: true,
          sku: true,
          imageUrl: true,
          trackStock: true,
          stock: true,
          reservedStock: true,
          unit: true,
          baseUnitName: true,
          price: true,
          wholesalePrice: true,
          updatedAt: true,
          presentations: {
            where: { isActive: true, sellEnabled: true },
            select: {
              id: true,
              name: true,
              factor: true,
              price: true,
              wholesalePrice: true,
              barcode: true,
              sortOrder: true,
            },
            orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
          },
        },
        orderBy: { name: 'asc' },
      }),
    ]);

    return {
      priceTier,
      items: products.map((p) => this.formatCatalogProduct(p, priceTier)),
      total,
      page,
      limit,
      totalPages: Math.max(1, Math.ceil(total / limit)),
    };
  }

  async getAllCatalog(
    businessId: string,
    user: JwtPayload,
    query: { customerId?: string; updatedSince?: string },
  ) {
    const priceTier = await this.resolvePriceTier(businessId, user, query.customerId);
    const serverNow = new Date();

    const where: Prisma.ProductWhereInput = {
      businessId,
      isActive: true,
      isVariantParent: false,
    };

    if (query.updatedSince && query.updatedSince.trim()) {
      const parsed = new Date(query.updatedSince.trim());
      if (!Number.isNaN(parsed.getTime())) {
        where.updatedAt = { gte: parsed };
      }
    }

    const products = await this.prisma.product.findMany({
      where,
      select: {
        id: true,
        name: true,
        categoryId: true,
        category: { select: { id: true, name: true } },
        barcode: true,
        sku: true,
        imageUrl: true,
        trackStock: true,
        stock: true,
        reservedStock: true,
        unit: true,
        baseUnitName: true,
        price: true,
        wholesalePrice: true,
        updatedAt: true,
        presentations: {
          where: { isActive: true, sellEnabled: true },
          select: {
            id: true,
            name: true,
            factor: true,
            price: true,
            wholesalePrice: true,
            barcode: true,
            sortOrder: true,
          },
          orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
        },
      },
      orderBy: { name: 'asc' },
    });

    return {
      serverNow: serverNow.toISOString(),
      priceTier,
      total: products.length,
      items: products.map((p) => this.formatCatalogProduct(p, priceTier)),
    };
  }

  /**
   * 323a (#11) — Lista liviana de existencias disponibles para refrescar en el teléfono
   * sin bajar el catálogo completo (incluye cambios por reservas de preventa).
   */
  async getCatalogStock(businessId: string) {
    const serverNow = new Date();
    const products = await this.prisma.product.findMany({
      where: {
        businessId,
        isActive: true,
        isVariantParent: false,
      },
      select: {
        id: true,
        trackStock: true,
        stock: true,
        reservedStock: true,
      },
      orderBy: { id: 'asc' },
    });

    return {
      serverNow: serverNow.toISOString(),
      total: products.length,
      items: products.map((p) => ({
        id: p.id,
        available:
          p.trackStock === false
            ? null
            : Math.max(0, round3(Number(p.stock || 0) - Number(p.reservedStock || 0))),
      })),
    };
  }
}
