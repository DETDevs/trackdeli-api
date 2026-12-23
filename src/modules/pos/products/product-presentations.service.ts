import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { SharedCatalogService } from '../shared-catalog/shared-catalog.service';
import { CreatePresentationDto } from './dto/create-presentation.dto';
import { UpdatePresentationDto } from './dto/update-presentation.dto';
import { round3 } from './product-unit.util';
import {
  canUserViewCosts,
  ResolvedUserPermissionsContext,
} from '../../../common/utils/user-permissions.util';

export const MAX_ACTIVE_PRESENTATIONS_PER_PRODUCT = 5;
export const MAX_SELLABLE_PRESENTATIONS_PER_PRODUCT = 5;
export const MAX_TOTAL_PRESENTATIONS_PER_PRODUCT = 8;

export function canSeePresentationCost(
  userRole?: string,
  userPermissions?: ResolvedUserPermissionsContext,
): boolean {
  if (userPermissions?.enabled && userPermissions.overrides.flags.viewCosts !== undefined) {
    return canUserViewCosts(userPermissions, userRole);
  }
  return !userRole || userRole === UserRole.ENCARGADO || userRole === UserRole.SUPERADMIN;
}

export function formatPresentation(
  p: any,
  userRole?: string,
  productStock?: number | null,
  userPermissions?: ResolvedUserPermissionsContext,
) {
  if (!p) return null;
  const factorNum = p.factor != null ? Number(p.factor) : 1;
  const formatted: Record<string, any> = {
    id: p.id,
    businessId: p.businessId,
    productId: p.productId,
    name: p.name,
    factor: factorNum,
    price: p.price != null ? Number(p.price) : 0,
    listPrice: p.listPrice != null ? Number(p.listPrice) : null,
    wholesalePrice: p.wholesalePrice != null ? Number(p.wholesalePrice) : null,
    wholesaleMinQty: p.wholesaleMinQty != null ? Number(p.wholesaleMinQty) : null,
    barcode: p.barcode ?? null,
    sku: p.sku ?? null,
    isDefaultPurchase: Boolean(p.isDefaultPurchase),
    sortOrder: p.sortOrder != null ? Number(p.sortOrder) : 0,
    isActive: Boolean(p.isActive),
    sellEnabled: p.sellEnabled !== false,
    childPresentationId: p.childPresentationId ?? null,
    unitsPerParent: p.unitsPerParent != null ? Number(p.unitsPerParent) : null,
    sharedPresentationId: p.sharedPresentationId ?? null,
    priceOverridden: Boolean(p.priceOverridden),
    isShared: Boolean(p.sharedPresentationId),
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };

  if (productStock !== undefined && productStock !== null) {
    const stockNum = Number(productStock);
    formatted.availableUnits =
      Number.isFinite(stockNum) && factorNum > 0
        ? Math.floor(Math.max(0, stockNum) / factorNum)
        : 0;
  }

  if (canSeePresentationCost(userRole, userPermissions)) {
    formatted.cost = p.cost != null ? Number(p.cost) : null;
  }

  return formatted;
}

@Injectable()
export class ProductPresentationsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly sharedCatalogService: SharedCatalogService,
  ) {}

  private validateWholesalePair(
    price: number,
    wholesalePrice: number | null | undefined,
    wholesaleMinQty: number | null | undefined,
  ): void {
    const hasPrice = wholesalePrice !== undefined && wholesalePrice !== null;
    const hasMinQty = wholesaleMinQty !== undefined && wholesaleMinQty !== null;

    if (!hasPrice && !hasMinQty) return;

    if (hasPrice && !hasMinQty) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'WHOLESALE_MIN_QTY_REQUIRED',
        message: 'Si definís precio por mayor en la presentación, debés indicar la cantidad mínima.',
      });
    }
    if (!hasPrice && hasMinQty) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'WHOLESALE_PRICE_REQUIRED',
        message: 'Si definís cantidad mínima por mayor, debés indicar el precio por mayor.',
      });
    }

    const wp = Number(wholesalePrice);
    const wq = Number(wholesaleMinQty);

    if (!Number.isFinite(wp) || wp <= 0) {
      throw new BadRequestException('El precio por mayor de la presentación debe ser mayor a 0.');
    }
    if (wp >= price) {
      throw new BadRequestException(
        'El precio por mayor de la presentación debe ser menor que su precio normal.',
      );
    }
    if (!Number.isFinite(wq) || wq < 2 || !Number.isInteger(wq)) {
      throw new BadRequestException(
        'La cantidad mínima por mayor de la presentación debe ser un entero mayor o igual a 2.',
      );
    }
  }

  private async assertBarcodeAvailable(
    tx: Prisma.TransactionClient,
    businessId: string,
    barcode: string,
    excludePresentationId?: string,
  ): Promise<void> {
    const existingProduct = await tx.product.findFirst({
      where: { businessId, barcode },
      select: { id: true },
    });
    if (existingProduct) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'BARCODE_TAKEN',
        message: `El código de barras "${barcode}" ya está en uso en este negocio.`,
      });
    }

    const existingPres = await tx.productPresentation.findFirst({
      where: {
        businessId,
        barcode,
        ...(excludePresentationId ? { NOT: { id: excludePresentationId } } : {}),
      },
      select: { id: true },
    });
    if (existingPres) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'BARCODE_TAKEN',
        message: `El código de barras "${barcode}" ya está en uso en este negocio.`,
      });
    }
  }

  async findByProduct(
    businessId: string,
    productId: string,
    includeInactive = false,
    userRole?: string,
    includePurchaseOnly = false,
    userPermissions?: ResolvedUserPermissionsContext,
  ) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, businessId },
      select: { id: true, stock: true },
    });
    if (!product) {
      throw new NotFoundException('Producto no encontrado.');
    }

    const isPrivilegedRole =
      !userRole || userRole === UserRole.ENCARGADO || userRole === UserRole.SUPERADMIN;
    const canSeeInactive = includeInactive && isPrivilegedRole;
    const canSeePurchaseOnly = (includePurchaseOnly || includeInactive) && isPrivilegedRole;

    const rows = await this.prisma.productPresentation.findMany({
      where: {
        businessId,
        productId,
        ...(canSeeInactive ? {} : { isActive: true }),
        ...(canSeePurchaseOnly ? {} : { sellEnabled: true }),
      },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });

    const productStock = Number(product.stock ?? 0);
    return rows.map((p) => formatPresentation(p, userRole, productStock, userPermissions));
  }

  async create(businessId: string, productId: string, dto: CreatePresentationDto) {
    const product = await this.prisma.product.findFirst({
      where: { id: productId, businessId },
      select: { id: true, isVariantParent: true, parentProductId: true, stock: true },
    });
    if (!product) {
      throw new NotFoundException('Producto no encontrado.');
    }

    if (product.isVariantParent || product.parentProductId) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'PRODUCT_HAS_VARIANTS',
        message:
          'Un producto con variantes no puede tener presentaciones. Usá variantes o presentaciones, pero no ambas.',
      });
    }

    const name = (dto.name || '').trim();
    if (!name) {
      throw new BadRequestException('El nombre de la presentación es obligatorio.');
    }

    const factor = round3(Number(dto.factor));
    if (!Number.isFinite(factor) || factor <= 0) {
      throw new BadRequestException('El factor de conversión debe ser mayor que 0.');
    }

    const price = Number(dto.price);
    if (!Number.isFinite(price) || price < 0) {
      throw new BadRequestException('El precio de la presentación debe ser mayor o igual a 0.');
    }

    const sellEnabled = dto.sellEnabled !== undefined ? Boolean(dto.sellEnabled) : true;
    if (sellEnabled && price <= 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'PRESENTATION_SELL_PRICE_REQUIRED',
        message: 'Poné un precio de venta antes de habilitar la venta de esta presentación.',
      });
    }

    this.validateWholesalePair(price, dto.wholesalePrice, dto.wholesaleMinQty);

    const barcode = dto.barcode?.trim() || null;
    const sku = dto.sku?.trim() || null;
    const childPresentationId = dto.childPresentationId?.trim() || null;
    const unitsPerParent =
      dto.unitsPerParent != null && Number.isFinite(Number(dto.unitsPerParent))
        ? round3(Number(dto.unitsPerParent))
        : null;

    const created = await this.prisma.$transaction(async (tx) => {
      const [activeTotalCount, activeSellableCount] = await Promise.all([
        tx.productPresentation.count({
          where: { businessId, productId, isActive: true },
        }),
        tx.productPresentation.count({
          where: { businessId, productId, isActive: true, sellEnabled: true },
        }),
      ]);
      if (activeTotalCount >= MAX_TOTAL_PRESENTATIONS_PER_PRODUCT) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'PRESENTATION_LIMIT_EXCEEDED',
          message: `Solo podés tener hasta ${MAX_TOTAL_PRESENTATIONS_PER_PRODUCT} presentaciones activas en total por producto.`,
        });
      }
      if (sellEnabled && activeSellableCount >= MAX_SELLABLE_PRESENTATIONS_PER_PRODUCT) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'PRESENTATION_SELLABLE_LIMIT_EXCEEDED',
          message: `Solo podés tener hasta ${MAX_SELLABLE_PRESENTATIONS_PER_PRODUCT} formas de venta activas por producto.`,
        });
      }

      if (childPresentationId) {
        const childPres = await tx.productPresentation.findFirst({
          where: { id: childPresentationId, businessId, productId },
          select: { id: true },
        });
        if (!childPres) {
          throw new BadRequestException(
            'La presentación contenida seleccionada no pertenece a este producto.',
          );
        }
      }

      const duplicateName = await tx.productPresentation.findFirst({
        where: {
          businessId,
          productId,
          name: { equals: name, mode: 'insensitive' },
        },
        select: { id: true },
      });
      if (duplicateName) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'PRESENTATION_NAME_TAKEN',
          message: `Ya existe una presentación llamada "${name}" en este producto.`,
        });
      }

      if (barcode) {
        await this.assertBarcodeAvailable(tx, businessId, barcode);
      }

      if (dto.isDefaultPurchase) {
        await tx.productPresentation.updateMany({
          where: { businessId, productId },
          data: { isDefaultPurchase: false },
        });
      }

      const priceOverridden = Boolean(
        dto.priceOverridden ?? dto.price_overridden ?? false,
      );

      return tx.productPresentation.create({
        data: {
          businessId,
          productId,
          name,
          factor: new Prisma.Decimal(factor),
          price: new Prisma.Decimal(price),
          listPrice: dto.listPrice != null ? new Prisma.Decimal(Number(dto.listPrice)) : null,
          wholesalePrice:
            dto.wholesalePrice != null ? new Prisma.Decimal(Number(dto.wholesalePrice)) : null,
          wholesaleMinQty:
            dto.wholesaleMinQty != null ? new Prisma.Decimal(Number(dto.wholesaleMinQty)) : null,
          barcode,
          sku,
          cost: dto.cost != null ? new Prisma.Decimal(Number(dto.cost)) : null,
          isDefaultPurchase: Boolean(dto.isDefaultPurchase),
          sortOrder: dto.sortOrder !== undefined ? Number(dto.sortOrder) : 0,
          priceOverridden,
          isActive: true,
          sellEnabled,
          childPresentationId,
          unitsPerParent: unitsPerParent != null ? new Prisma.Decimal(unitsPerParent) : null,
        },
      });
    });

    const rep = await this.sharedCatalogService.replicatePresentationUpsert(
      businessId,
      productId,
      created.id,
    );
    const refreshed = await this.prisma.productPresentation.findUnique({
      where: { id: created.id },
    });
    const formatted = formatPresentation(refreshed || created, UserRole.ENCARGADO, Number(product.stock ?? 0));
    return rep.warnings.length > 0 && formatted
      ? { ...formatted, sharedCatalogWarnings: rep.warnings }
      : formatted;
  }

  async update(
    businessId: string,
    productId: string,
    presentationId: string,
    dto: UpdatePresentationDto,
  ) {
    const existing = await this.prisma.productPresentation.findFirst({
      where: { id: presentationId, productId, businessId },
      include: { product: { select: { stock: true } } },
    });
    if (!existing) {
      throw new NotFoundException('Presentación no encontrada.');
    }

    let nextName: string | undefined;
    if (dto.name !== undefined) {
      const trimmed = dto.name.trim();
      if (!trimmed) {
        throw new BadRequestException('El nombre de la presentación no puede estar vacío.');
      }
      nextName = trimmed;
    }

    let nextFactor: Prisma.Decimal | undefined;
    if (dto.factor !== undefined) {
      const f = round3(Number(dto.factor));
      if (!Number.isFinite(f) || f <= 0) {
        throw new BadRequestException('El factor de conversión debe ser mayor que 0.');
      }
      nextFactor = new Prisma.Decimal(f);
    }

    const effectivePrice = dto.price !== undefined ? Number(dto.price) : Number(existing.price);
    if (!Number.isFinite(effectivePrice) || effectivePrice < 0) {
      throw new BadRequestException('El precio de la presentación debe ser mayor o igual a 0.');
    }

    const effectiveSellEnabled =
      dto.sellEnabled !== undefined
        ? Boolean(dto.sellEnabled)
        : existing.sellEnabled !== false;
    if (
      (dto.sellEnabled === true || (effectiveSellEnabled && dto.price !== undefined)) &&
      effectivePrice <= 0
    ) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'PRESENTATION_SELL_PRICE_REQUIRED',
        message: 'Poné un precio de venta antes de habilitar la venta de esta presentación.',
      });
    }

    const effectiveWholesalePrice =
      dto.wholesalePrice !== undefined
        ? dto.wholesalePrice
        : existing.wholesalePrice != null
          ? Number(existing.wholesalePrice)
          : null;
    const effectiveWholesaleMinQty =
      dto.wholesaleMinQty !== undefined
        ? dto.wholesaleMinQty
        : existing.wholesaleMinQty != null
          ? Number(existing.wholesaleMinQty)
          : null;

    if (
      dto.price !== undefined ||
      dto.wholesalePrice !== undefined ||
      dto.wholesaleMinQty !== undefined
    ) {
      this.validateWholesalePair(effectivePrice, effectiveWholesalePrice, effectiveWholesaleMinQty);
    }

    const nextBarcode =
      dto.barcode !== undefined ? (dto.barcode ? dto.barcode.trim() : null) : undefined;
    const nextSku = dto.sku !== undefined ? (dto.sku ? dto.sku.trim() : null) : undefined;

    const updated = await this.prisma.$transaction(async (tx) => {
      if (nextName !== undefined && nextName.toLowerCase() !== existing.name.toLowerCase()) {
        const duplicateName = await tx.productPresentation.findFirst({
          where: {
            businessId,
            productId,
            name: { equals: nextName, mode: 'insensitive' },
            NOT: { id: presentationId },
          },
          select: { id: true },
        });
        if (duplicateName) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'PRESENTATION_NAME_TAKEN',
            message: `Ya existe una presentación llamada "${nextName}" en este producto.`,
          });
        }
      }

      const nextIsActive =
        dto.isActive !== undefined ? Boolean(dto.isActive) : Boolean(existing.isActive);
      const nextSellEnabled =
        dto.sellEnabled !== undefined
          ? Boolean(dto.sellEnabled)
          : existing.sellEnabled !== false;

      const becomingActive = !existing.isActive && nextIsActive;
      const becomingActiveSellable =
        nextIsActive && nextSellEnabled && (!existing.isActive || existing.sellEnabled === false);

      if (becomingActive) {
        const activeTotalCount = await tx.productPresentation.count({
          where: { businessId, productId, isActive: true },
        });
        if (activeTotalCount >= MAX_TOTAL_PRESENTATIONS_PER_PRODUCT) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'PRESENTATION_LIMIT_EXCEEDED',
            message: `Solo podés tener hasta ${MAX_TOTAL_PRESENTATIONS_PER_PRODUCT} presentaciones activas en total por producto.`,
          });
        }
      }

      if (becomingActiveSellable) {
        const activeSellableCount = await tx.productPresentation.count({
          where: { businessId, productId, isActive: true, sellEnabled: true },
        });
        if (activeSellableCount >= MAX_SELLABLE_PRESENTATIONS_PER_PRODUCT) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'PRESENTATION_SELLABLE_LIMIT_EXCEEDED',
            message: `Solo podés tener hasta ${MAX_SELLABLE_PRESENTATIONS_PER_PRODUCT} formas de venta activas por producto.`,
          });
        }
      }

      const nextChildPresId =
        dto.childPresentationId !== undefined
          ? dto.childPresentationId?.trim() || null
          : undefined;
      if (nextChildPresId) {
        if (nextChildPresId === presentationId) {
          throw new BadRequestException('Una presentación no puede contenerse a sí misma.');
        }
        const childPres = await tx.productPresentation.findFirst({
          where: { id: nextChildPresId, businessId, productId },
          select: { id: true },
        });
        if (!childPres) {
          throw new BadRequestException(
            'La presentación contenida seleccionada no pertenece a este producto.',
          );
        }
      }

      if (nextBarcode && nextBarcode !== existing.barcode) {
        await this.assertBarcodeAvailable(tx, businessId, nextBarcode, presentationId);
      }

      if (dto.isDefaultPurchase === true) {
        await tx.productPresentation.updateMany({
          where: { businessId, productId, NOT: { id: presentationId } },
          data: { isDefaultPurchase: false },
        });
      }

      return tx.productPresentation.update({
        where: { id: presentationId },
        data: {
          ...(nextName !== undefined && { name: nextName }),
          ...(nextFactor !== undefined && { factor: nextFactor }),
          ...(dto.price !== undefined && { price: new Prisma.Decimal(effectivePrice) }),
          ...(dto.listPrice !== undefined && {
            listPrice: dto.listPrice != null ? new Prisma.Decimal(Number(dto.listPrice)) : null,
          }),
          ...(dto.wholesalePrice !== undefined && {
            wholesalePrice:
              dto.wholesalePrice != null ? new Prisma.Decimal(Number(dto.wholesalePrice)) : null,
          }),
          ...(dto.wholesaleMinQty !== undefined && {
            wholesaleMinQty:
              dto.wholesaleMinQty != null ? new Prisma.Decimal(Number(dto.wholesaleMinQty)) : null,
          }),
          ...(nextBarcode !== undefined && { barcode: nextBarcode }),
          ...(nextSku !== undefined && { sku: nextSku }),
          ...(dto.cost !== undefined && {
            cost: dto.cost != null ? new Prisma.Decimal(Number(dto.cost)) : null,
          }),
          ...(dto.isDefaultPurchase !== undefined && {
            isDefaultPurchase: Boolean(dto.isDefaultPurchase),
          }),
          ...(dto.sortOrder !== undefined && { sortOrder: Number(dto.sortOrder) }),
          ...(dto.isActive !== undefined && { isActive: Boolean(dto.isActive) }),
          ...(dto.sellEnabled !== undefined && { sellEnabled: Boolean(dto.sellEnabled) }),
          ...(nextChildPresId !== undefined && { childPresentationId: nextChildPresId }),
          ...(dto.unitsPerParent !== undefined && {
            unitsPerParent:
              dto.unitsPerParent != null ? new Prisma.Decimal(round3(Number(dto.unitsPerParent))) : null,
          }),
          ...((dto.priceOverridden !== undefined || dto.price_overridden !== undefined) && {
            priceOverridden: Boolean(
              dto.priceOverridden !== undefined ? dto.priceOverridden : dto.price_overridden,
            ),
          }),
        },
      });
    });

    const requestedPriceOverridden =
      dto.priceOverridden !== undefined
        ? Boolean(dto.priceOverridden)
        : dto.price_overridden !== undefined
          ? Boolean(dto.price_overridden)
          : undefined;

    let finalPres = updated;
    if (
      requestedPriceOverridden === false &&
      existing.priceOverridden === true &&
      dto.price === undefined
    ) {
      const synced = await this.sharedCatalogService.syncPresentationPriceFromShared(
        businessId,
        productId,
        updated.id,
      );
      if (synced) {
        finalPres = (await this.prisma.productPresentation.findUnique({ where: { id: updated.id } })) || updated;
      }
    }

    let repWarnings: any[] = [];
    if (dto.isActive !== false) {
      const rep = await this.sharedCatalogService.replicatePresentationUpsert(
        businessId,
        productId,
        updated.id,
      );
      repWarnings = rep.warnings;
    }

    const formatted = formatPresentation(finalPres, UserRole.ENCARGADO, Number(existing.product?.stock ?? 0));
    return repWarnings.length > 0 && formatted
      ? { ...formatted, sharedCatalogWarnings: repWarnings }
      : formatted;
  }

  async setPriceOverride(
    businessId: string,
    productId: string,
    presentationId: string,
    body: {
      priceOverridden: boolean;
      price?: number;
      wholesalePrice?: number | null;
      wholesaleMinQty?: number | null;
    },
  ) {
    const dto: UpdatePresentationDto = {
      priceOverridden: Boolean(body.priceOverridden),
      ...(body.priceOverridden && body.price !== undefined ? { price: body.price } : {}),
      ...(body.priceOverridden && body.wholesalePrice !== undefined
        ? { wholesalePrice: body.wholesalePrice }
        : {}),
      ...(body.priceOverridden && body.wholesaleMinQty !== undefined
        ? { wholesaleMinQty: body.wholesaleMinQty }
        : {}),
    };
    return this.update(businessId, productId, presentationId, dto);
  }

  async remove(businessId: string, productId: string, presentationId: string) {
    const existing = await this.prisma.productPresentation.findFirst({
      where: { id: presentationId, productId, businessId },
      select: { id: true },
    });
    if (!existing) {
      throw new NotFoundException('Presentación no encontrada.');
    }

    const [usedInSales, usedInPurchases] = await Promise.all([
      this.prisma.saleItem.count({ where: { presentationId } }),
      this.prisma.purchaseItem.count({ where: { presentationId } }),
    ]);

    if (usedInSales + usedInPurchases > 0) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'PRESENTATION_IN_USE',
        message: 'Ya se usó en ventas o compras. Desactivala en vez de borrarla.',
      });
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.productPresentation.delete({
        where: { id: presentationId },
      });
      await tx.product.update({
        where: { id: productId },
        data: { updatedAt: new Date() },
      });
    });

    return { deleted: true, id: presentationId };
  }
}
