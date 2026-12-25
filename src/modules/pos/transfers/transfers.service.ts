import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  StockMovementType,
  StockTransferStatus,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { buildBusinessDateRange } from '../../../common/utils/date.util';
import { resolveBranchAccess } from '../../../common/utils/branch-access.util';
import { AuditService } from '../audit/audit.service';
import { SharedCatalogService } from '../shared-catalog/shared-catalog.service';
import { round3, validateProductQuantity } from '../products/product-unit.util';
import { assertNotVariantParent } from '../products/variant.utils';
import { CreateTransferDto } from './dto/create-transfer.dto';
import { ReceiveTransferDto } from './dto/receive-transfer.dto';
import { CancelTransferDto } from './dto/cancel-transfer.dto';

function cleanCode(val?: string | null): string | null {
  if (!val) return null;
  const t = val.trim();
  return t.length > 0 ? t : null;
}

@Injectable()
export class TransfersService {
  private readonly logger = new Logger(TransfersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly sharedCatalogService: SharedCatalogService,
  ) {}

  private assertValidUserId(user: JwtPayload): string {
    const uid = user?.sub?.trim();
    if (!uid || uid === 'system') {
      throw new BadRequestException(
        'Se requiere un usuario autenticado para registrar movimientos de traslado.',
      );
    }
    return uid;
  }

  private async findTargetProductTx(
    tx: Prisma.TransactionClient,
    toBusinessId: string,
    source: {
      sharedProductId?: string | null;
      barcode?: string | null;
      sku?: string | null;
    },
  ): Promise<{
    id: string;
    name: string;
    stock: Prisma.Decimal;
    tracksBatches: boolean;
    isRecipe: boolean;
    trackStock: boolean;
    isActive: boolean;
    sharedProductId: string | null;
  } | null> {
    const select = {
      id: true,
      name: true,
      stock: true,
      tracksBatches: true,
      isRecipe: true,
      trackStock: true,
      isActive: true,
      sharedProductId: true,
    };

    if (source.sharedProductId) {
      const byShared = await tx.product.findFirst({
        where: { businessId: toBusinessId, sharedProductId: source.sharedProductId },
        select,
      });
      if (byShared) return byShared;
    }

    const barcode = cleanCode(source.barcode);
    if (barcode) {
      const byBarcode = await tx.product.findFirst({
        where: { businessId: toBusinessId, barcode },
        select,
      });
      if (byBarcode) return byBarcode;
    }

    const sku = cleanCode(source.sku);
    if (sku) {
      const bySku = await tx.product.findFirst({
        where: { businessId: toBusinessId, sku },
        select,
      });
      if (bySku) return bySku;
    }

    return null;
  }

  private async loadPresentationsMap(
    txOrPrisma: Prisma.TransactionClient | PrismaService,
    items: Array<{ presentationId?: string | null }> | undefined,
  ): Promise<
    Map<string, { name: string; sku: string | null; barcode: string | null }>
  > {
    const map = new Map<
      string,
      { name: string; sku: string | null; barcode: string | null }
    >();
    if (!Array.isArray(items) || items.length === 0) return map;

    const presIds = Array.from(
      new Set(
        items
          .map((it) => it.presentationId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0),
      ),
    );
    if (presIds.length === 0) return map;

    const rows = await (txOrPrisma as any).productPresentation.findMany({
      where: { id: { in: presIds } },
      select: { id: true, name: true, sku: true, barcode: true },
    });
    for (const row of rows) {
      map.set(row.id, {
        name: row.name,
        sku: row.sku ?? null,
        barcode: row.barcode ?? null,
      });
    }
    return map;
  }

  private formatTransfer(
    t: any,
    presentationById?: Map<
      string,
      { name: string; sku: string | null; barcode: string | null }
    >,
  ) {
    const items = Array.isArray(t.items)
      ? t.items.map((it: any) => {
          const pres =
            it.presentationId && presentationById
              ? presentationById.get(it.presentationId)
              : undefined;
          return {
            id: it.id,
            sharedProductId: it.sharedProductId ?? null,
            fromProductId: it.fromProductId,
            toProductId: it.toProductId ?? null,
            productNameSnapshot: it.productNameSnapshot,
            unitSnapshot: it.unitSnapshot,
            sku: it.fromProduct?.sku ?? null,
            barcode: it.fromProduct?.barcode ?? null,
            presentationId: it.presentationId ?? null,
            presentationName: pres?.name ?? null,
            presentationSku: pres?.sku ?? null,
            presentationBarcode: pres?.barcode ?? null,
            presentationFactor: round3(Number(it.presentationFactor ?? 1)),
            qtySent: round3(Number(it.qtySent)),
            qtyReceived: it.qtyReceived != null ? round3(Number(it.qtyReceived)) : null,
            qtyDiff: it.qtyDiff != null ? round3(Number(it.qtyDiff)) : null,
            diffReason: it.diffReason ?? null,
            unitCost: it.unitCost != null ? Number(it.unitCost) : null,
          };
        })
      : undefined;

    return {
      id: t.id,
      organizationId: t.organizationId,
      transferNumber: t.transferNumber,
      fromBusinessId: t.fromBusinessId,
      fromBusinessName: t.fromBusiness?.name ?? null,
      toBusinessId: t.toBusinessId,
      toBusinessName: t.toBusiness?.name ?? null,
      status: t.status,
      notes: t.notes ?? null,
      receiveNotes: t.receiveNotes ?? null,
      sentById: t.sentById,
      sentByName: t.sentBy?.name ?? null,
      sentAt: t.sentAt,
      receivedById: t.receivedById ?? null,
      receivedByName: t.receivedBy?.name ?? null,
      receivedAt: t.receivedAt ?? null,
      cancelledById: t.cancelledById ?? null,
      cancelledByName: t.cancelledBy?.name ?? null,
      cancelledAt: t.cancelledAt ?? null,
      cancelReason: t.cancelReason ?? null,
      createdAt: t.createdAt,
      updatedAt: t.updatedAt,
      itemsCount: t._count?.items ?? items?.length ?? 0,
      ...(items !== undefined ? { items } : {}),
    };
  }

  private async loadFormattedTransfer(
    txOrPrisma: Prisma.TransactionClient | PrismaService,
    id: string,
  ) {
    const transfer = await (txOrPrisma as any).stockTransfer.findUnique({
      where: { id },
      include: {
        fromBusiness: { select: { id: true, name: true } },
        toBusiness: { select: { id: true, name: true } },
        sentBy: { select: { id: true, name: true } },
        receivedBy: { select: { id: true, name: true } },
        cancelledBy: { select: { id: true, name: true } },
        items: {
          orderBy: { productNameSnapshot: 'asc' },
          include: {
            fromProduct: { select: { sku: true, barcode: true } },
          },
        },
      },
    });
    if (!transfer) return null;
    const presMap = await this.loadPresentationsMap(txOrPrisma, transfer.items);
    return this.formatTransfer(transfer, presMap);
  }

  /**
   * POST /pos/transfers
   * Paso 1: Enviar mercancía desde la sucursal activa hacia otra sucursal del mismo grupo.
   */
  async create(fromBusinessId: string, dto: CreateTransferDto, user: JwtPayload) {
    const userId = this.assertValidUserId(user);
    const toBusinessId = dto.toBusinessId?.trim();
    if (!toBusinessId) {
      throw new BadRequestException('La sucursal destino es obligatoria.');
    }

    if (toBusinessId === fromBusinessId) {
      throw new BadRequestException(
        'La sucursal destino debe ser distinta a la sucursal origen.',
      );
    }

    const [fromBusiness, toBusiness] = await Promise.all([
      this.prisma.business.findUnique({
        where: { id: fromBusinessId },
        select: {
          id: true,
          name: true,
          isActive: true,
          organizationId: true,
          tracksBatches: true,
          organization: {
            select: { id: true, name: true, sharedCatalogEnabled: true },
          },
        },
      }),
      this.prisma.business.findUnique({
        where: { id: toBusinessId },
        select: {
          id: true,
          name: true,
          isActive: true,
          organizationId: true,
        },
      }),
    ]);

    if (!fromBusiness || !fromBusiness.isActive) {
      throw new NotFoundException('Sucursal origen no encontrada o inactiva.');
    }

    if (!fromBusiness.organizationId || !fromBusiness.organization) {
      throw new BadRequestException(
        'Esta sucursal no pertenece a ningún grupo para realizar traslados.',
      );
    }

    if (!toBusiness || !toBusiness.isActive) {
      throw new BadRequestException(
        'La sucursal destino no existe o está inactiva.',
      );
    }

    if (toBusiness.organizationId !== fromBusiness.organizationId) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'DIFFERENT_ORGANIZATION',
        message: 'Solo podés trasladar productos entre sucursales del mismo grupo.',
      });
    }

    // Validar que no haya productId repetidos
    const seenProducts = new Set<string>();
    for (const item of dto.items) {
      const pid = item.productId?.trim();
      if (!pid) {
        throw new BadRequestException('Todos los ítems deben indicar un producto válido.');
      }
      if (seenProducts.has(pid)) {
        throw new BadRequestException(
          'No podés repetir el mismo producto dentro del mismo traslado.',
        );
      }
      seenProducts.add(pid);
    }

    const orgId = fromBusiness.organizationId;
    const sharedCatalogEnabled = Boolean(fromBusiness.organization.sharedCatalogEnabled);
    const notes = dto.notes?.trim() || null;

    // Ordenar determinísticamente por productId para evitar deadlocks en FOR UPDATE
    const sortedItems = [...dto.items].sort((a, b) =>
      a.productId.localeCompare(b.productId),
    );

    const createdId = await this.prisma.$transaction(async (tx) => {
      const prepared: Array<{
        productId: string;
        sharedProductId: string | null;
        name: string;
        unit: string;
        barcode: string | null;
        sku: string | null;
        cost: Prisma.Decimal | null;
        stockBefore: number;
        presentationId: string | null;
        presentationFactor: number;
        presentationLabel: string | null;
        qtySent: number;
      }> = [];

      const missingInDestination: Array<{
        productId: string;
        name: string;
        barcode: string | null;
        sku: string | null;
      }> = [];

      for (const item of sortedItems) {
        const lockedRows = await tx.$queryRaw<
          Array<{
            id: string;
            name: string;
            unit: string;
            barcode: string | null;
            sku: string | null;
            stock: Prisma.Decimal;
            reservedStock: Prisma.Decimal;
            cost: Prisma.Decimal | null;
            trackStock: boolean;
            tracksBatches: boolean;
            isRecipe: boolean;
            isActive: boolean;
            isVariantParent: boolean;
            shared_product_id: string | null;
          }>
        >`
          SELECT
            "id",
            "name",
            "unit",
            "barcode",
            "sku",
            "stock",
            "reservedStock",
            "cost",
            "trackStock",
            "tracksBatches",
            "isRecipe",
            "isActive",
            "isVariantParent",
            "shared_product_id"
          FROM "pos_products"
          WHERE "id" = ${item.productId} AND "businessId" = ${fromBusinessId}
          FOR UPDATE
        `;

        if (!lockedRows.length) {
          throw new NotFoundException(
            `Producto "${item.productId}" no encontrado en la sucursal origen.`,
          );
        }

        const prod = lockedRows[0];
        if (!prod.isActive) {
          throw new BadRequestException(
            `El producto "${prod.name}" está inactivo y no se puede trasladar.`,
          );
        }

        assertNotVariantParent(prod as any);

        if (!prod.trackStock) {
          throw new BadRequestException(
            `El producto "${prod.name}" no controla inventario y no se puede trasladar.`,
          );
        }

        if (prod.isRecipe) {
          throw new BadRequestException(
            `No se pueden trasladar productos con receta ("${prod.name}").`,
          );
        }

        if (prod.tracksBatches) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'BATCH_PRODUCT_TRANSFER_NOT_SUPPORTED',
            message: `No se pueden trasladar productos con control de lotes ("${prod.name}") en esta versión.`,
          });
        }

        const unitCode = (prod.unit || 'UND').trim().toUpperCase();
        const unitRow = await tx.posUnit.findUnique({
          where: { businessId_code: { businessId: fromBusinessId, code: unitCode } },
          select: { allowsDecimals: true },
        });

        let presentationId: string | null = null;
        let presentationFactor = 1;
        let presentationLabel: string | null = null;
        let qtySent: number;

        if (item.presentationId?.trim()) {
          const pres = await tx.productPresentation.findFirst({
            where: {
              id: item.presentationId.trim(),
              businessId: fromBusinessId,
              productId: prod.id,
              isActive: true,
            },
            select: { id: true, name: true, factor: true },
          });
          if (!pres) {
            throw new BadRequestException(
              `La presentación indicada no existe o no pertenece al producto "${prod.name}".`,
            );
          }
          const rawQty = Number(item.qty);
          if (!Number.isFinite(rawQty) || rawQty <= 0) {
            throw new BadRequestException(
              `La cantidad a enviar para "${prod.name}" debe ser mayor a 0.`,
            );
          }
          presentationId = pres.id;
          presentationFactor = round3(Number(pres.factor));
          presentationLabel = `${rawQty} × ${pres.name}`;
          qtySent = validateProductQuantity(
            unitCode,
            round3(rawQty * presentationFactor),
            prod.name,
            false,
            unitRow?.allowsDecimals,
          );
        } else {
          qtySent = validateProductQuantity(
            unitCode,
            item.qty,
            prod.name,
            false,
            unitRow?.allowsDecimals,
          );
        }

        if (qtySent <= 0) {
          throw new BadRequestException(
            `La cantidad a enviar para "${prod.name}" debe ser mayor a 0.`,
          );
        }

        const stockBefore = round3(Number(prod.stock));
        const reservedStock = round3(Number(prod.reservedStock || 0));
        const availableStock = round3(stockBefore - reservedStock);

        if (availableStock < qtySent) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INSUFFICIENT_AVAILABLE_STOCK',
            message: `Stock disponible insuficiente para "${prod.name}". Disponible: ${availableStock} ${unitCode} (stock: ${stockBefore}, reservado: ${reservedStock}), solicitado: ${qtySent} ${unitCode}.`,
            details: {
              productId: prod.id,
              productName: prod.name,
              stock: stockBefore,
              reservedStock,
              available: availableStock,
              requested: qtySent,
            },
          });
        }

        // Si el grupo NO tiene catálogo compartido, el producto debe existir en destino antes de enviar
        if (!sharedCatalogEnabled) {
          const targetProd = await this.findTargetProductTx(tx, toBusinessId, {
            sharedProductId: prod.shared_product_id,
            barcode: prod.barcode,
            sku: prod.sku,
          });
          if (!targetProd) {
            missingInDestination.push({
              productId: prod.id,
              name: prod.name,
              barcode: prod.barcode ?? null,
              sku: prod.sku ?? null,
            });
          } else if (targetProd.tracksBatches) {
            throw new BadRequestException(
              `El producto "${prod.name}" controla lotes en la sucursal destino (${toBusiness.name}) y no se puede trasladar en esta versión.`,
            );
          } else if (targetProd.isRecipe) {
            throw new BadRequestException(
              `El producto "${prod.name}" es una receta en la sucursal destino (${toBusiness.name}) y no se puede trasladar.`,
            );
          }
        }

        prepared.push({
          productId: prod.id,
          sharedProductId: prod.shared_product_id,
          name: prod.name,
          unit: unitCode,
          barcode: prod.barcode ?? null,
          sku: prod.sku ?? null,
          cost: prod.cost != null ? new Prisma.Decimal(prod.cost.toString()) : null,
          stockBefore,
          presentationId,
          presentationFactor,
          presentationLabel,
          qtySent,
        });
      }

      if (missingInDestination.length > 0) {
        const namesList = missingInDestination.map((m) => `"${m.name}"`).join(', ');
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'DESTINATION_PRODUCTS_MISSING',
          message: `Los siguientes productos no existen en ${toBusiness.name}: ${namesList}. Crealos en la sucursal destino o activá el catálogo compartido.`,
          missingProducts: missingInDestination,
        });
      }

      // Contador seguro ante concurrencia por grupo
      const seqRows = await tx.$queryRaw<Array<{ transfer_counter: number }>>`
        UPDATE "organizations"
        SET "transfer_counter" = "transfer_counter" + 1
        WHERE "id" = ${orgId}
        RETURNING "transfer_counter"
      `;
      const seq = Number(seqRows[0]?.transfer_counter || 1);
      const transferNumber = `TR-${String(seq).padStart(4, '0')}`;

      const transfer = await tx.stockTransfer.create({
        data: {
          organizationId: orgId,
          transferNumber,
          fromBusinessId,
          toBusinessId,
          status: StockTransferStatus.IN_TRANSIT,
          notes,
          sentById: userId,
          sentAt: new Date(),
          items: {
            create: prepared.map((p) => ({
              sharedProductId: p.sharedProductId,
              fromProductId: p.productId,
              toProductId: null,
              productNameSnapshot: p.name,
              unitSnapshot: p.unit,
              presentationId: p.presentationId,
              presentationFactor: new Prisma.Decimal(p.presentationFactor),
              qtySent: new Prisma.Decimal(p.qtySent),
              unitCost: p.cost,
            })),
          },
        },
        select: { id: true, transferNumber: true },
      });

      const notesSuffix = notes ? ` — ${notes}` : '';

      for (const p of prepared) {
        const updatedOrigin = await tx.product.update({
          where: { id: p.productId },
          data: { stock: { decrement: p.qtySent } },
          select: { stock: true },
        });
        const stockAfter = round3(Number(updatedOrigin.stock));
        const presPart = p.presentationLabel ? ` (${p.presentationLabel})` : '';

        await tx.stockMovement.create({
          data: {
            businessId: fromBusinessId,
            productId: p.productId,
            userId,
            type: StockMovementType.TRASLADO,
            quantity: -p.qtySent,
            stockBefore: p.stockBefore,
            stockAfter,
            cost: p.cost,
            concept: `Traslado enviado a ${toBusiness.name}${presPart}${notesSuffix}`.slice(
              0,
              300,
            ),
            reference: transferNumber,
          },
        });
      }

      await this.auditService.record(
        {
          businessId: fromBusinessId,
          userId,
          userRole: user.role || UserRole.ENCARGADO,
          action: 'STOCK_TRANSFER_SENT',
          entityType: 'StockTransfer',
          entityId: transfer.id,
          after: {
            transferNumber,
            fromBusinessId,
            toBusinessId,
            toBusinessName: toBusiness.name,
            itemsCount: prepared.length,
            totalQtySent: round3(prepared.reduce((s, p) => s + p.qtySent, 0)),
          },
          reason: notes || `Traslado ${transferNumber} enviado a ${toBusiness.name}`,
        },
        tx as any,
      );

      this.logger.log(
        `[create] ${transferNumber} from=${fromBusinessId} to=${toBusinessId} items=${prepared.length} by=${userId}`,
      );

      return transfer.id;
    });

    return this.loadFormattedTransfer(this.prisma, createdId);
  }

  /**
   * POST /pos/transfers/:id/receive
   * Paso 2: Confirmar recepción en la sucursal destino.
   */
  async receive(
    activeBusinessId: string,
    transferId: string,
    dto: ReceiveTransferDto,
    user: JwtPayload,
  ) {
    const userId = this.assertValidUserId(user);
    const receiveNotes = dto.receiveNotes?.trim() || null;

    await this.prisma.$transaction(async (tx) => {
      // Bloqueo exclusivo sobre el traslado para evitar doble recepción concurrente
      const lockedTransfers = await tx.$queryRaw<
        Array<{
          id: string;
          organization_id: string;
          transfer_number: string;
          from_business_id: string;
          to_business_id: string;
          status: StockTransferStatus;
        }>
      >`
        SELECT
          "id",
          "organization_id",
          "transfer_number",
          "from_business_id",
          "to_business_id",
          "status"
        FROM "pos_stock_transfers"
        WHERE "id" = ${transferId}
        FOR UPDATE
      `;

      if (!lockedTransfers.length) {
        throw new NotFoundException('Traslado no encontrado.');
      }

      const locked = lockedTransfers[0];

      if (locked.to_business_id !== activeBusinessId) {
        throw new ForbiddenException(
          'Solo podés confirmar la recepción desde la sucursal destino del traslado.',
        );
      }

      if (locked.status !== StockTransferStatus.IN_TRANSIT) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'TRANSFER_NOT_IN_TRANSIT',
          message: `Este traslado ya no está en tránsito (estado actual: ${locked.status}).`,
        });
      }

      const [fromBusiness, toBusiness, dbItems] = await Promise.all([
        tx.business.findUnique({
          where: { id: locked.from_business_id },
          select: { id: true, name: true },
        }),
        tx.business.findUnique({
          where: { id: locked.to_business_id },
          select: {
            id: true,
            name: true,
            organization: { select: { sharedCatalogEnabled: true } },
          },
        }),
        tx.stockTransferItem.findMany({
          where: { transferId },
          include: {
            fromProduct: {
              select: {
                id: true,
                name: true,
                barcode: true,
                sku: true,
                unit: true,
                sharedProductId: true,
              },
            },
          },
        }),
      ]);

      if (!fromBusiness || !toBusiness) {
        throw new NotFoundException('Sucursal origen o destino no encontrada.');
      }

      const sharedCatalogEnabled = Boolean(
        toBusiness.organization?.sharedCatalogEnabled,
      );

      // Validar que dto.items cubra exactamente las líneas del traslado
      const inputMap = new Map<
        string,
        { qtyReceived: number; diffReason: string | null }
      >();
      const dbItemIds = new Set(dbItems.map((i) => i.id));

      for (const inp of dto.items) {
        const iid = inp.itemId?.trim();
        if (!iid || !dbItemIds.has(iid)) {
          throw new BadRequestException(
            `La línea "${inp.itemId}" no pertenece a este traslado.`,
          );
        }
        if (inputMap.has(iid)) {
          throw new BadRequestException(
            `La línea "${iid}" viene repetida en la recepción.`,
          );
        }
        inputMap.set(iid, {
          qtyReceived: Number(inp.qtyReceived),
          diffReason: inp.diffReason?.trim() || null,
        });
      }

      if (inputMap.size !== dbItems.length) {
        throw new BadRequestException(
          'Debés confirmar la cantidad recibida de todas las líneas del traslado.',
        );
      }

      // Resolver producto destino y validar cantidades por línea
      const resolvedLines: Array<{
        dbItem: (typeof dbItems)[number];
        toProductId: string;
        resolvedSharedProductId: string | null;
        qtySent: number;
        qtyReceived: number;
        qtyDiff: number;
        diffReason: string | null;
      }> = [];

      let hasDiff = false;

      for (const dbItem of dbItems) {
        const inp = inputMap.get(dbItem.id)!;
        const qtySent = round3(Number(dbItem.qtySent));

        if (!Number.isFinite(inp.qtyReceived) || inp.qtyReceived < 0) {
          throw new BadRequestException(
            `Cantidad recibida inválida para "${dbItem.productNameSnapshot}".`,
          );
        }

        const unitCode = (dbItem.unitSnapshot || dbItem.fromProduct?.unit || 'UND')
          .trim()
          .toUpperCase();
        const unitRow = await tx.posUnit.findUnique({
          where: {
            businessId_code: { businessId: locked.to_business_id, code: unitCode },
          },
          select: { allowsDecimals: true },
        });

        const qtyReceived = validateProductQuantity(
          unitCode,
          inp.qtyReceived,
          dbItem.productNameSnapshot,
          false,
          unitRow?.allowsDecimals,
        );

        if (qtyReceived > qtySent) {
          throw new BadRequestException(
            `La cantidad recibida (${qtyReceived}) de "${dbItem.productNameSnapshot}" no puede superar lo enviado (${qtySent}).`,
          );
        }

        const qtyDiff = round3(qtySent - qtyReceived);
        if (qtyDiff > 0) {
          hasDiff = true;
          if (!inp.diffReason) {
            throw new BadRequestException(
              `Debés indicar el motivo de la diferencia para "${dbItem.productNameSnapshot}" (enviado: ${qtySent}, recibido: ${qtyReceived}).`,
            );
          }
        }

        let targetProd = await this.findTargetProductTx(tx, locked.to_business_id, {
          sharedProductId:
            dbItem.sharedProductId || dbItem.fromProduct?.sharedProductId,
          barcode: dbItem.fromProduct?.barcode,
          sku: dbItem.fromProduct?.sku,
        });

        let resolvedSharedProductId =
          dbItem.sharedProductId || dbItem.fromProduct?.sharedProductId || null;

        if (!targetProd) {
          if (sharedCatalogEnabled) {
            const rep = await this.sharedCatalogService.ensureProductReplicaInBranchTx(
              tx,
              locked.from_business_id,
              dbItem.fromProductId,
              locked.to_business_id,
              { userId, userRole: user.role || UserRole.ENCARGADO },
            );
            resolvedSharedProductId = rep.sharedProductId;
            targetProd = await tx.product.findUnique({
              where: { id: rep.productId },
              select: {
                id: true,
                name: true,
                stock: true,
                tracksBatches: true,
                isRecipe: true,
                trackStock: true,
                isActive: true,
                sharedProductId: true,
              },
            });
          } else {
            throw new BadRequestException(
              `El producto "${dbItem.productNameSnapshot}" no existe en la sucursal destino (${toBusiness.name}).`,
            );
          }
        }

        if (!targetProd) {
          throw new BadRequestException(
            `No se pudo resolver el producto "${dbItem.productNameSnapshot}" en la sucursal destino.`,
          );
        }

        if (targetProd.tracksBatches) {
          throw new BadRequestException(
            `El producto "${targetProd.name}" controla lotes en destino y no se puede recibir por traslado en esta versión.`,
          );
        }

        if (targetProd.isRecipe) {
          throw new BadRequestException(
            `El producto "${targetProd.name}" es una receta en destino y no se puede recibir por traslado.`,
          );
        }

        resolvedLines.push({
          dbItem,
          toProductId: targetProd.id,
          resolvedSharedProductId:
            resolvedSharedProductId || targetProd.sharedProductId || null,
          qtySent,
          qtyReceived,
          qtyDiff,
          diffReason: qtyDiff > 0 ? inp.diffReason : null,
        });
      }

      // Bloquear productos destino ordenados por id para evitar deadlocks
      const sortedTargetIds = [
        ...new Set(resolvedLines.map((l) => l.toProductId)),
      ].sort((a, b) => a.localeCompare(b));

      const lockedDestStock = new Map<string, number>();
      for (const pid of sortedTargetIds) {
        const rows = await tx.$queryRaw<Array<{ id: string; stock: Prisma.Decimal }>>`
          SELECT "id", "stock"
          FROM "pos_products"
          WHERE "id" = ${pid} AND "businessId" = ${locked.to_business_id}
          FOR UPDATE
        `;
        if (!rows.length) {
          throw new NotFoundException(`Producto destino "${pid}" no encontrado.`);
        }
        lockedDestStock.set(pid, round3(Number(rows[0].stock)));
      }

      const diffDetails: Array<Record<string, any>> = [];

      for (const line of resolvedLines) {
        const stockBefore = lockedDestStock.get(line.toProductId) ?? 0;

        if (line.qtyReceived > 0) {
          const updatedDest = await tx.product.update({
            where: { id: line.toProductId },
            data: { stock: { increment: line.qtyReceived } },
            select: { stock: true },
          });
          const stockAfter = round3(Number(updatedDest.stock));
          lockedDestStock.set(line.toProductId, stockAfter);

          const detailPart = line.diffReason
            ? ` (diferencia: ${line.qtyDiff}, motivo: ${line.diffReason})`
            : receiveNotes
              ? ` — ${receiveNotes}`
              : '';

          await tx.stockMovement.create({
            data: {
              businessId: locked.to_business_id,
              productId: line.toProductId,
              userId,
              type: StockMovementType.TRASLADO,
              quantity: line.qtyReceived,
              stockBefore,
              stockAfter,
              cost: line.dbItem.unitCost,
              concept: `Traslado recibido de ${fromBusiness.name}${detailPart}`.slice(
                0,
                300,
              ),
              reference: locked.transfer_number,
            },
          });
        }

        await tx.stockTransferItem.update({
          where: { id: line.dbItem.id },
          data: {
            toProductId: line.toProductId,
            ...(line.resolvedSharedProductId
              ? { sharedProductId: line.resolvedSharedProductId }
              : {}),
            qtyReceived: new Prisma.Decimal(line.qtyReceived),
            qtyDiff: new Prisma.Decimal(line.qtyDiff),
            diffReason: line.diffReason,
          },
        });

        if (line.qtyDiff > 0) {
          diffDetails.push({
            itemId: line.dbItem.id,
            productName: line.dbItem.productNameSnapshot,
            qtySent: line.qtySent,
            qtyReceived: line.qtyReceived,
            qtyDiff: line.qtyDiff,
            diffReason: line.diffReason,
          });
        }
      }

      const finalStatus = hasDiff
        ? StockTransferStatus.RECEIVED_WITH_DIFF
        : StockTransferStatus.RECEIVED;

      await tx.stockTransfer.update({
        where: { id: transferId },
        data: {
          status: finalStatus,
          receiveNotes,
          receivedById: userId,
          receivedAt: new Date(),
        },
      });

      await this.auditService.record(
        {
          businessId: locked.to_business_id,
          userId,
          userRole: user.role || UserRole.ENCARGADO,
          action: hasDiff
            ? 'STOCK_TRANSFER_RECEIVED_WITH_DIFF'
            : 'STOCK_TRANSFER_RECEIVED',
          entityType: 'StockTransfer',
          entityId: transferId,
          before: { status: StockTransferStatus.IN_TRANSIT },
          after: {
            transferNumber: locked.transfer_number,
            status: finalStatus,
            fromBusinessId: locked.from_business_id,
            fromBusinessName: fromBusiness.name,
            toBusinessId: locked.to_business_id,
            receiveNotes,
            differences: diffDetails,
          },
          reason: hasDiff
            ? `Traslado ${locked.transfer_number} recibido con diferencias (${diffDetails.length} línea(s))`
            : receiveNotes ||
              `Traslado ${locked.transfer_number} recibido completo de ${fromBusiness.name}`,
        },
        tx as any,
      );

      this.logger.log(
        `[receive] ${locked.transfer_number} status=${finalStatus} to=${locked.to_business_id} by=${userId}`,
      );
    });

    return this.loadFormattedTransfer(this.prisma, transferId);
  }

  /**
   * POST /pos/transfers/:id/cancel
   * Anular un traslado IN_TRANSIT desde la sucursal origen, devolviendo qtySent al stock origen.
   */
  async cancel(
    activeBusinessId: string,
    transferId: string,
    dto: CancelTransferDto,
    user: JwtPayload,
  ) {
    const userId = this.assertValidUserId(user);
    const cancelReason = dto.cancelReason?.trim();
    if (!cancelReason) {
      throw new BadRequestException('El motivo de anulación es obligatorio.');
    }

    await this.prisma.$transaction(async (tx) => {
      const lockedTransfers = await tx.$queryRaw<
        Array<{
          id: string;
          transfer_number: string;
          from_business_id: string;
          to_business_id: string;
          status: StockTransferStatus;
        }>
      >`
        SELECT
          "id",
          "transfer_number",
          "from_business_id",
          "to_business_id",
          "status"
        FROM "pos_stock_transfers"
        WHERE "id" = ${transferId}
        FOR UPDATE
      `;

      if (!lockedTransfers.length) {
        throw new NotFoundException('Traslado no encontrado.');
      }

      const locked = lockedTransfers[0];

      if (locked.from_business_id !== activeBusinessId) {
        throw new ForbiddenException(
          'Solo podés anular el traslado desde la sucursal origen.',
        );
      }

      if (locked.status !== StockTransferStatus.IN_TRANSIT) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'TRANSFER_NOT_IN_TRANSIT',
          message: `Solo se pueden anular traslados en tránsito (estado actual: ${locked.status}).`,
        });
      }

      const dbItems = await tx.stockTransferItem.findMany({
        where: { transferId },
        orderBy: { fromProductId: 'asc' },
      });

      for (const item of dbItems) {
        const qtySent = round3(Number(item.qtySent));
        const lockedOriginRows = await tx.$queryRaw<
          Array<{ id: string; stock: Prisma.Decimal }>
        >`
          SELECT "id", "stock"
          FROM "pos_products"
          WHERE "id" = ${item.fromProductId} AND "businessId" = ${locked.from_business_id}
          FOR UPDATE
        `;
        if (!lockedOriginRows.length) {
          throw new NotFoundException(
            `Producto origen "${item.productNameSnapshot}" no encontrado al anular el traslado.`,
          );
        }

        const stockBefore = round3(Number(lockedOriginRows[0].stock));
        const updatedOrigin = await tx.product.update({
          where: { id: item.fromProductId },
          data: { stock: { increment: qtySent } },
          select: { stock: true },
        });
        const stockAfter = round3(Number(updatedOrigin.stock));

        await tx.stockMovement.create({
          data: {
            businessId: locked.from_business_id,
            productId: item.fromProductId,
            userId,
            type: StockMovementType.TRASLADO,
            quantity: qtySent,
            stockBefore,
            stockAfter,
            cost: item.unitCost,
            concept: `Traslado anulado: ${cancelReason}`.slice(0, 300),
            reference: locked.transfer_number,
          },
        });
      }

      await tx.stockTransfer.update({
        where: { id: transferId },
        data: {
          status: StockTransferStatus.CANCELLED,
          cancelledById: userId,
          cancelledAt: new Date(),
          cancelReason,
        },
      });

      await this.auditService.record(
        {
          businessId: locked.from_business_id,
          userId,
          userRole: user.role || UserRole.ENCARGADO,
          action: 'STOCK_TRANSFER_CANCELLED',
          entityType: 'StockTransfer',
          entityId: transferId,
          before: { status: StockTransferStatus.IN_TRANSIT },
          after: {
            transferNumber: locked.transfer_number,
            status: StockTransferStatus.CANCELLED,
            cancelReason,
          },
          reason: cancelReason,
        },
        tx as any,
      );

      this.logger.log(
        `[cancel] ${locked.transfer_number} from=${locked.from_business_id} by=${userId}`,
      );
    });

    return this.loadFormattedTransfer(this.prisma, transferId);
  }

  /**
   * GET /pos/transfers?direction=incoming|outgoing|all&status=&from=&to=&page=&limit=
   */
  async findAll(
    activeBusinessId: string,
    filters?: {
      direction?: string;
      status?: string;
      from?: string;
      to?: string;
      page?: number;
      limit?: number;
    },
  ) {
    const dir = (filters?.direction || 'all').toLowerCase().trim();
    const where: Prisma.StockTransferWhereInput = {};

    if (dir === 'incoming') {
      where.toBusinessId = activeBusinessId;
    } else if (dir === 'outgoing') {
      where.fromBusinessId = activeBusinessId;
    } else {
      where.OR = [
        { fromBusinessId: activeBusinessId },
        { toBusinessId: activeBusinessId },
      ];
    }

    if (filters?.status) {
      const normalizedStatus = filters.status.toUpperCase().trim() as StockTransferStatus;
      if (!Object.values(StockTransferStatus).includes(normalizedStatus)) {
        throw new BadRequestException(
          'Estado de traslado inválido. Valores permitidos: IN_TRANSIT, RECEIVED, RECEIVED_WITH_DIFF, CANCELLED.',
        );
      }
      where.status = normalizedStatus;
    }

    if (filters?.from || filters?.to) {
      where.createdAt = buildBusinessDateRange(filters.from, filters.to);
    }

    const page = Math.max(1, Number(filters?.page) || 1);
    const limit = Math.min(100, Math.max(1, Number(filters?.limit) || 20));
    const skip = (page - 1) * limit;

    const [total, rows] = await Promise.all([
      this.prisma.stockTransfer.count({ where }),
      this.prisma.stockTransfer.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          fromBusiness: { select: { id: true, name: true } },
          toBusiness: { select: { id: true, name: true } },
          sentBy: { select: { id: true, name: true } },
          receivedBy: { select: { id: true, name: true } },
          cancelledBy: { select: { id: true, name: true } },
          _count: { select: { items: true } },
        },
      }),
    ]);

    return {
      data: rows.map((r) => this.formatTransfer(r)),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  /**
   * GET /pos/transfers/:id
   * Visible para la sucursal origen, la sucursal destino, los dueños del grupo y SUPERADMIN.
   */
  async findOne(activeBusinessId: string, transferId: string, user: JwtPayload) {
    const transfer = await this.prisma.stockTransfer.findUnique({
      where: { id: transferId },
      include: {
        fromBusiness: { select: { id: true, name: true } },
        toBusiness: { select: { id: true, name: true } },
        sentBy: { select: { id: true, name: true } },
        receivedBy: { select: { id: true, name: true } },
        cancelledBy: { select: { id: true, name: true } },
        items: {
          orderBy: { productNameSnapshot: 'asc' },
          include: {
            fromProduct: { select: { sku: true, barcode: true } },
          },
        },
      },
    });

    if (!transfer) {
      throw new NotFoundException('Traslado no encontrado.');
    }

    const isDirectBranch =
      transfer.fromBusinessId === activeBusinessId ||
      transfer.toBusinessId === activeBusinessId;

    if (!isDirectBranch && user.role !== UserRole.SUPERADMIN) {
      const access = await resolveBranchAccess(
        this.prisma,
        { id: user.sub, role: user.role, businessId: user.businessId },
        transfer.fromBusinessId,
      );
      if (!access.isOrgOwner) {
        throw new ForbiddenException('No tenés permiso para ver este traslado.');
      }
    }

    const presMap = await this.loadPresentationsMap(this.prisma, transfer.items);
    return this.formatTransfer(transfer, presMap);
  }

  /**
   * GET /pos/transfers/pending-count
   * Cantidad de traslados IN_TRANSIT hacia la sucursal activa.
   */
  async getPendingCount(activeBusinessId: string) {
    const pendingCount = await this.prisma.stockTransfer.count({
      where: {
        toBusinessId: activeBusinessId,
        status: StockTransferStatus.IN_TRANSIT,
      },
    });
    return { pendingCount };
  }

  /**
   * GET /pos/transfers/destinations
   * Sucursales activas del mismo grupo a las que se puede enviar desde la sucursal activa.
   */
  async getDestinations(activeBusinessId: string) {
    const current = await this.prisma.business.findUnique({
      where: { id: activeBusinessId },
      select: {
        id: true,
        organizationId: true,
        organization: { select: { id: true, name: true, sharedCatalogEnabled: true } },
      },
    });

    if (!current?.organizationId) {
      return {
        organizationId: null,
        sharedCatalogEnabled: false,
        data: [],
      };
    }

    const destinations = await this.prisma.business.findMany({
      where: {
        organizationId: current.organizationId,
        isActive: true,
        id: { not: activeBusinessId },
      },
      select: {
        id: true,
        name: true,
        posAddress: true,
      },
      orderBy: { name: 'asc' },
    });

    return {
      organizationId: current.organizationId,
      sharedCatalogEnabled: Boolean(current.organization?.sharedCatalogEnabled),
      data: destinations,
    };
  }
}
