import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  UnprocessableEntityException,
} from '@nestjs/common';
import * as bcrypt from 'bcrypt';
import { PosPaymentMethod, Prisma, TableOrderStatus, TableShape, UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { getBranchAuthorizedUsers } from '../../../common/utils/branch-access.util';
import { ResolvedUserPermissionsContext } from '../../../common/utils/user-permissions.util';
import { SalesService } from '../sales/sales.service';
import { AuditService } from '../audit/audit.service';
import { CreateSaleDto } from '../sales/dto/create-sale.dto';
import { CreateTableDto } from './dto/create-table.dto';
import { UpdateTableDto } from './dto/update-table.dto';
import { AddOrderItemsDto } from './dto/add-order-items.dto';
import { UpdateOrderItemDto } from './dto/update-order-item.dto';
import { CheckoutTableOrderDto } from './dto/checkout-table-order.dto';
import { CancelTableOrderDto } from './dto/cancel-table-order.dto';
import { ReceiveVehicleDto } from './dto/receive-vehicle.dto';
import { UpdateOrderAssignmentDto } from './dto/update-order-assignment.dto';
import { SendToKitchenDto } from './dto/send-to-kitchen.dto';
import { VoidOrderItemDto } from './dto/void-order-item.dto';
import { StartSplitDto } from './dto/start-split.dto';
import { MoveSplitItemDto } from './dto/move-split-item.dto';
import { AddSubAccountDto } from './dto/add-sub-account.dto';
import { MergeSubAccountsDto } from './dto/merge-sub-accounts.dto';
import { UndoSplitDto } from './dto/undo-split.dto';
import { SetOrderDiscountDto } from './dto/set-order-discount.dto';
import { SetOrderTipDto } from './dto/set-order-tip.dto';
import { RequestTableBillDto } from './dto/request-table-bill.dto';
import { PoliciesService } from '../policies/policies.service';
import { getSalonLabels } from '../salon/salon-profile.util';
import { validateProductQuantity, round3 } from '../products/product-unit.util';
import { assertNotVariantParent } from '../products/variant.utils';
import { WorkshopService } from '../workshop/workshop.service';
import {
  formatTableDisplayName,
  sortSubAccountsDeterministically,
  calculateEqualSplitItems,
} from './split-equal.util';
import {
  calculateSaleTotals,
  calculateTipFromTotal,
  CalculatedSaleSummary,
  RawSaleItemCalculationInput,
} from '../sales/utils/sale-calculation.util';

const ORDER_ITEM_PRODUCT_SELECT = {
  id: true,
  name: true,
  imageUrl: true,
  price: true,
  unit: true,
  stock: true,
  sendToKitchen: true,
  taxable: true,
  listPrice: true,
  allowDiscount: true,
  barcode: true,
};

const ORDER_BUSINESS_TAX_SELECT = {
  salonProfile: true,
  taxRate: true,
  taxEnabled: true,
  taxIncluded: true,
  useListPrice: true,
};

@Injectable()
export class TablesService {
  private readonly logger = new Logger(TablesService.name);
  private pinFailedAttempts = new Map<string, { count: number; resetAt: number }>();

  private checkPinRateLimit(keyOrKeys: string | string[]) {
    const keys = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys];
    const now = Date.now();
    for (const key of keys) {
      if (!key) continue;
      const record = this.pinFailedAttempts.get(key);
      if (record && record.resetAt > now) {
        if (record.count >= 5) {
          throw new HttpException(
            {
              statusCode: HttpStatus.TOO_MANY_REQUESTS,
              error: 'Too Many Requests',
              message: 'Demasiados intentos fallidos. Intente de nuevo en 5 minutos.',
            },
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
      }
    }
  }

  private recordPinFailure(keyOrKeys: string | string[]) {
    const keys = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys];
    const now = Date.now();
    for (const key of keys) {
      if (!key) continue;
      const record = this.pinFailedAttempts.get(key);
      if (!record || record.resetAt <= now) {
        this.pinFailedAttempts.set(key, { count: 1, resetAt: now + 5 * 60 * 1000 });
      } else {
        record.count += 1;
      }
    }
  }

  private resetPinLimit(keyOrKeys: string | string[]) {
    const keys = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys];
    for (const key of keys) {
      if (!key) continue;
      this.pinFailedAttempts.delete(key);
    }
  }

  constructor(
    private readonly prisma: PrismaService,
    private readonly salesService: SalesService,
    private readonly auditService: AuditService,
    private readonly workshopService: WorkshopService,
    private readonly policiesService: PoliciesService,
  ) {}

  /**
   * 267a0 - Único método interno de cálculo de totales de orden de mesa,
   * usando calculateSaleTotals (PER_LINE) con los datos del negocio y de cada producto.
   */
  computeOrderTotals(
    items: any[],
    discountInput?: {
      discountPercent?: any;
      discountAmount?: any;
      overrideDiscountAmount?: number;
    },
    business?: {
      taxRate?: number | null;
      taxEnabled?: boolean | null;
      taxIncluded?: boolean | null;
      useListPrice?: boolean | null;
    } | null,
  ): CalculatedSaleSummary {
    const useListPrice = Boolean(business?.useListPrice);
    const rawItems: RawSaleItemCalculationInput[] = (items || []).map((item: any) => {
      const prod = item.product;
      const listPrice =
        item.listPrice !== undefined && item.listPrice !== null
          ? Number(item.listPrice)
          : useListPrice && prod?.listPrice != null
          ? Number(prod.listPrice)
          : null;
      const taxable =
        item.taxable !== undefined && item.taxable !== null
          ? Boolean(item.taxable)
          : Boolean(prod?.taxable);
      const allowDiscount =
        item.allowDiscount !== undefined
          ? Boolean(item.allowDiscount)
          : prod
          ? prod.allowDiscount !== false
          : true;

      return {
        productId: item.productId || null,
        productName: item.productName || prod?.name || 'Producto',
        barcode: item.barcode || prod?.barcode || null,
        unitPrice: Number(item.unitPrice),
        quantity: Number(item.quantity),
        discount: 0,
        priceTier: item.priceTier || 'RETAIL',
        listPrice,
        taxable,
        allowDiscount,
      };
    });

    const businessCtx = {
      useListPrice,
      taxEnabled:
        business?.taxEnabled !== undefined && business?.taxEnabled !== null
          ? Boolean(business.taxEnabled)
          : true,
      taxIncluded: Boolean(business?.taxIncluded),
      taxRate:
        business?.taxRate !== undefined && business?.taxRate !== null && Number(business.taxRate) > 0
          ? Number(business.taxRate)
          : 15,
    };

    const baseCalc = calculateSaleTotals(rawItems, 0, businessCtx);
    const eligibleSubtotal = baseCalc.eligibleForGlobalDiscountSubtotal;
    const rawSubtotal = baseCalc.subtotal;

    let storedOrderDiscount = 0;
    const discountPercent = Number(discountInput?.discountPercent || 0);
    const discountAmountOrder = Number(discountInput?.discountAmount || 0);
    if (discountPercent > 0) {
      const baseForPct = eligibleSubtotal > 0 ? eligibleSubtotal : rawSubtotal;
      storedOrderDiscount = Math.round(baseForPct * (discountPercent / 100) * 100) / 100;
    } else if (discountAmountOrder > 0) {
      storedOrderDiscount = Math.min(rawSubtotal, Math.round(discountAmountOrder * 100) / 100);
    }

    const effectiveDiscountAmount =
      discountInput?.overrideDiscountAmount !== undefined
        ? Math.max(0, Math.round(Number(discountInput.overrideDiscountAmount) * 100) / 100)
        : storedOrderDiscount;

    return calculateSaleTotals(rawItems, effectiveDiscountAmount, businessCtx);
  }

  private buildSaleDtoItems(
    items: any[],
    business?: { useListPrice?: boolean | null } | null,
  ) {
    const useListPrice = Boolean(business?.useListPrice);
    return (items || []).map((i: any) => {
      const prod = i.product;
      const listPrice =
        i.listPrice !== undefined && i.listPrice !== null
          ? Number(i.listPrice)
          : useListPrice && prod?.listPrice != null
          ? Number(prod.listPrice)
          : undefined;
      const taxable =
        i.taxable !== undefined && i.taxable !== null
          ? Boolean(i.taxable)
          : Boolean(prod?.taxable);

      return {
        productId: i.productId,
        productName: i.productName,
        unitPrice: Number(i.unitPrice),
        quantity: round3(Number(i.quantity)),
        discount: 0,
        taxable,
        ...(listPrice !== undefined ? { listPrice } : {}),
      };
    });
  }

  private computeItemsSplitSubAccountTotals(
    order: any,
    business?: {
      taxRate?: number | null;
      taxEnabled?: boolean | null;
      taxIncluded?: boolean | null;
      useListPrice?: boolean | null;
    } | null,
  ) {
    const rawSubAccounts = order.subAccounts || [];
    const sorted = [...rawSubAccounts].sort(
      (a: any, b: any) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
    );

    const orderCalc = this.computeOrderTotals(
      order.items || [],
      {
        discountPercent: order.discountPercent,
        discountAmount: order.discountAmount,
      },
      business,
    );
    const totalOrderDiscount = orderCalc.discountAmount;

    const baseBySub = sorted.map((sa: any) => {
      const saRawItems = (order.items || []).filter((i: any) => i.subAccountId === sa.id);
      const baseCalc = this.computeOrderTotals(
        saRawItems,
        { overrideDiscountAmount: 0 },
        business,
      );
      return {
        sa,
        saRawItems,
        baseCalc,
        eligibleSubtotal: baseCalc.eligibleForGlobalDiscountSubtotal,
      };
    });

    const totalEligible =
      Math.round(
        baseBySub.reduce((sum, entry) => sum + entry.eligibleSubtotal, 0) * 100,
      ) / 100;

    let lastEligibleIdx = -1;
    for (let i = baseBySub.length - 1; i >= 0; i--) {
      if (baseBySub[i].eligibleSubtotal > 0) {
        lastEligibleIdx = i;
        break;
      }
    }
    if (lastEligibleIdx === -1 && baseBySub.length > 0) {
      lastEligibleIdx = baseBySub.length - 1;
    }

    let accDiscount = 0;
    const resultMap = new Map<
      string,
      {
        subtotal: number;
        discount: number;
        tax: number;
        total: number;
        itemsCount: number;
        calc: CalculatedSaleSummary;
      }
    >();

    for (let idx = 0; idx < baseBySub.length; idx++) {
      const { sa, saRawItems, eligibleSubtotal } = baseBySub[idx];
      let saDisc = 0;
      if (totalOrderDiscount > 0 && totalEligible > 0 && eligibleSubtotal > 0) {
        if (idx === lastEligibleIdx) {
          saDisc = Math.max(0, Math.round((totalOrderDiscount - accDiscount) * 100) / 100);
        } else {
          saDisc = Math.round(totalOrderDiscount * (eligibleSubtotal / totalEligible) * 100) / 100;
          accDiscount = Math.round((accDiscount + saDisc) * 100) / 100;
        }
      }

      const saCalc = this.computeOrderTotals(
        saRawItems,
        { overrideDiscountAmount: saDisc },
        business,
      );
      let itemsCount = 0;
      for (const it of saRawItems) {
        itemsCount += Number(it.quantity);
      }

      resultMap.set(sa.id, {
        subtotal: saCalc.subtotal,
        discount: saCalc.discountAmount,
        tax: saCalc.taxAmount,
        total: saCalc.total,
        itemsCount,
        calc: saCalc,
      });
    }

    return {
      orderCalc,
      subAccountsMap: resultMap,
    };
  }

  private async assertCanMutateEqualSplitOrder(orderId: string, splitMode?: string | null) {
    if (splitMode !== 'EQUAL') return;
    const paidCount = await this.prisma.orderSubAccount.count({
      where: { tableOrderId: orderId, status: 'PAID' },
    });
    if (paidCount > 0) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'SPLIT_HAS_PAID_ACCOUNTS',
        message:
          'No se puede modificar el pedido porque la cuenta está dividida en partes iguales y ya tiene subcuentas pagadas',
      });
    }
  }

  private async recalculateEqualSplitAmountsIfNeeded(businessId: string, orderId: string) {
    const order = await this.prisma.tableOrder.findUnique({
      where: { id: orderId },
      include: {
        items: {
          include: {
            product: { select: ORDER_ITEM_PRODUCT_SELECT },
          },
          orderBy: { createdAt: 'asc' },
        },
        subAccounts: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!order || order.splitMode !== 'EQUAL' || !order.subAccounts || order.subAccounts.length === 0) {
      return;
    }

    const hasPaid = order.subAccounts.some((sa) => sa.status === 'PAID');
    if (hasPaid) {
      return;
    }

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: ORDER_BUSINESS_TAX_SELECT,
    });

    const calc = this.computeOrderTotals(
      order.items,
      {
        discountPercent: order.discountPercent,
        discountAmount: order.discountAmount,
      },
      business,
    );

    const sorted = sortSubAccountsDeterministically(order.subAccounts);
    const parts = sorted.length;
    const totalCents = Math.round(calc.total * 100);
    const baseCents = Math.floor(totalCents / parts);
    const remainderCents = totalCents - baseCents * parts;

    await this.prisma.$transaction(async (tx) => {
      for (let i = 0; i < parts; i++) {
        const partCents = i === parts - 1 ? baseCents + remainderCents : baseCents;
        await tx.orderSubAccount.update({
          where: { id: sorted[i].id },
          data: { fixedAmount: partCents / 100 },
        });
      }
      await tx.tableOrder.update({
        where: { id: order.id },
        data: { splitVersion: { increment: 1 } },
      });
    });
  }

  /**
   * 267a - Si la orden estaba en bill_status = 'REQUESTED' (o tenía cuentas ACTIVE),
   * al modificarse el pedido vuelve a 'NONE', sube bill_version y las cuentas ACTIVE pasan a SUPERSEDED (ORDER_MODIFIED).
   */
  private async markBillSupersededOnOrderModified(
    orderId: string,
    tx?: Prisma.TransactionClient,
  ) {
    const db = tx || this.prisma;
    const current = await db.tableOrder.findUnique({
      where: { id: orderId },
      select: { id: true, billStatus: true },
    });
    if (!current) return;

    const activeBillsCount = await db.tableOrderBill.count({
      where: { tableOrderId: orderId, status: 'ACTIVE' },
    });

    if (current.billStatus === 'REQUESTED' || activeBillsCount > 0) {
      const now = new Date();
      if (activeBillsCount > 0) {
        await db.tableOrderBill.updateMany({
          where: { tableOrderId: orderId, status: 'ACTIVE' },
          data: {
            status: 'SUPERSEDED',
            supersededReason: 'ORDER_MODIFIED',
            supersededAt: now,
          },
        });
      }
      await db.tableOrder.update({
        where: { id: orderId },
        data: {
          billStatus: 'NONE',
          billRequestedAt: null,
          billRequestedByName: null,
          billVersion: { increment: 1 },
        },
      });
    }
  }

  private async getReceiptSettingsForBill(businessId: string) {
    const settings = await this.prisma.posReceiptSettings.findUnique({
      where: { businessId },
    });
    if (settings) {
      return settings;
    }
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { posFooter: true },
    });
    return {
      id: null,
      businessId,
      logoImage: null,
      showLogo: false,
      headerLines: [],
      footerLines: business?.posFooter ? [business.posFooter] : ['¡Gracias por su compra!'],
      showBusinessName: true,
      showAddress: true,
      showPhone: true,
      showTaxId: true,
      showCashier: true,
      showCustomer: true,
      showTaxBreakdown: true,
      showBatches: false,
      paperWidthMm: 80,
      updatedAt: null,
      updatedById: null,
    };
  }

  private isSameBillConsumption(prevSnapshot: any, nextSnapshot: any): boolean {
    if (!prevSnapshot || !nextSnapshot) return false;
    if (
      Number(prevSnapshot.subtotal) !== Number(nextSnapshot.subtotal) ||
      Number(prevSnapshot.discountAmount) !== Number(nextSnapshot.discountAmount) ||
      Number(prevSnapshot.taxAmount) !== Number(nextSnapshot.taxAmount) ||
      Number(prevSnapshot.total) !== Number(nextSnapshot.total)
    ) {
      return false;
    }
    const prevLines = Array.isArray(prevSnapshot.lines) ? prevSnapshot.lines : [];
    const nextLines = Array.isArray(nextSnapshot.lines) ? nextSnapshot.lines : [];
    if (prevLines.length !== nextLines.length) return false;
    for (let i = 0; i < prevLines.length; i++) {
      const a = prevLines[i];
      const b = nextLines[i];
      if (
        (a.productId || null) !== (b.productId || null) ||
        a.productName !== b.productName ||
        Number(a.quantity) !== Number(b.quantity) ||
        Number(a.unitPrice) !== Number(b.unitPrice) ||
        Number(a.subtotal) !== Number(b.subtotal)
      ) {
        return false;
      }
    }
    return true;
  }

  private formatBillResponse(bill: any, isReprint: boolean) {
    return {
      id: bill.id,
      businessId: bill.businessId,
      tableOrderId: bill.tableOrderId,
      tableId: bill.tableId,
      subAccountId: bill.subAccountId || null,
      sequence: bill.sequence,
      status: bill.status,
      supersededReason: bill.supersededReason || null,
      supersededAt: bill.supersededAt || null,
      requestedById: bill.requestedById,
      requestedByRole: bill.requestedByRole,
      requestedByName: bill.requestedByName,
      snapshot: bill.snapshot,
      clientRequestId: bill.clientRequestId || null,
      createdAt: bill.createdAt,
      isReprint,
    };
  }

  async findAllTables(businessId: string, zoneId?: string) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { salonProfile: true },
    });
    const isTaller = business?.salonProfile === 'TALLER';

    const where: any = { businessId, isActive: true };
    if (zoneId) {
      if (zoneId === 'null' || zoneId === 'none' || zoneId === 'sin-zona') {
        where.zoneId = null;
      } else {
        where.zoneId = zoneId;
      }
    }

    const tables = await this.prisma.restaurantTable.findMany({
      where,
      include: {
        zone: {
          select: { id: true, name: true },
        },
      },
      orderBy: isTaller
        ? [{ createdAt: 'asc' }]
        : [{ gridY: 'asc' }, { gridX: 'asc' }, { number: 'asc' }],
    });

    return tables.map((t) => {
      const { zone, ...rest } = t;
      return {
        ...rest,
        zoneId: t.zoneId || null,
        zoneName: zone?.name || 'Sin zona',
      };
    });
  }

  async createTable(businessId: string, dto: CreateTableDto, user?: JwtPayload) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true, gridColumns: true, gridRows: true, salonProfile: true },
    });
    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }
    const isTaller = business.salonProfile === 'TALLER';

    if (!dto.zoneId || !dto.zoneId.trim()) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: 'ZONE_REQUIRED',
      });
    }

    const zone = await this.prisma.salonZone.findFirst({
      where: { id: dto.zoneId.trim(), businessId, isActive: true },
    });
    if (!zone) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        message: 'ZONE_NOT_FOUND',
      });
    }

    const hasCoords =
      dto.gridX !== undefined && dto.gridX !== null && dto.gridY !== undefined && dto.gridY !== null;

    if (!isTaller) {
      if (!hasCoords) {
        throw new BadRequestException('Las coordenadas (gridX, gridY) son requeridas para este perfil');
      }
      if (
        dto.gridX < 0 ||
        dto.gridX >= business.gridColumns ||
        dto.gridY < 0 ||
        dto.gridY >= business.gridRows
      ) {
        throw new BadRequestException(
          `Coordenadas (${dto.gridX}, ${dto.gridY}) fuera de los límites de la grilla (${business.gridColumns}x${business.gridRows}).`,
        );
      }

      const existingPosition = await this.prisma.restaurantTable.findFirst({
        where: {
          businessId,
          zoneId: zone.id,
          gridX: dto.gridX,
          gridY: dto.gridY,
          isActive: true,
        },
      });
      if (existingPosition) {
        throw new ConflictException(
          `La celda (${dto.gridX}, ${dto.gridY}) ya está ocupada por la mesa "${existingPosition.number}" en esta zona`,
        );
      }
    } else {
      // In TALLER: validate grid bounds & collision only if coordinates are provided
      if (hasCoords) {
        if (
          dto.gridX < 0 ||
          dto.gridX >= business.gridColumns ||
          dto.gridY < 0 ||
          dto.gridY >= business.gridRows
        ) {
          throw new BadRequestException(
            `Coordenadas (${dto.gridX}, ${dto.gridY}) fuera de los límites de la grilla (${business.gridColumns}x${business.gridRows}).`,
          );
        }

        const existingPosition = await this.prisma.restaurantTable.findFirst({
          where: {
            businessId,
            zoneId: zone.id,
            gridX: dto.gridX,
            gridY: dto.gridY,
            isActive: true,
          },
        });
        if (existingPosition) {
          throw new ConflictException(
            `La celda (${dto.gridX}, ${dto.gridY}) ya está ocupada por la mesa "${existingPosition.number}" en esta zona`,
          );
        }
      }
    }

    const existingNumber = await this.prisma.restaurantTable.findFirst({
      where: {
        businessId,
        number: { equals: dto.number.trim(), mode: 'insensitive' },
        isActive: true,
      },
    });
    if (existingNumber) {
      throw new ConflictException(`Ya existe una mesa con el identificador "${dto.number}"`);
    }

    const table = await this.prisma.restaurantTable.create({
      data: {
        businessId,
        zoneId: zone.id,
        number: dto.number.trim(),
        capacity: dto.capacity,
        shape: dto.shape || TableShape.SQUARE,
        gridX: dto.gridX !== undefined ? dto.gridX : null,
        gridY: dto.gridY !== undefined ? dto.gridY : null,
      },
      include: {
        zone: {
          select: { id: true, name: true },
        },
      },
    });

    await this.auditService.record({
      businessId,
      userId: user?.sub || 'system',
      userRole: user?.role || 'ENCARGADO',
      action: 'TABLE_CREATED',
      entityType: 'RestaurantTable',
      entityId: table.id,
      after: {
        number: table.number,
        zoneId: table.zoneId,
        zoneName: table.zone?.name || 'Sin zona',
        capacity: table.capacity,
        shape: table.shape,
        gridX: table.gridX,
        gridY: table.gridY,
      },
    });

    this.logger.log(`[createTable] Mesa creada: id=${table.id} (${table.number}) en zona "${zone.name}" en businessId=${businessId}`);
    const { zone: zoneData, ...rest } = table;
    return {
      ...rest,
      zoneId: table.zoneId || null,
      zoneName: zoneData?.name || 'Sin zona',
    };
  }

  async updateTable(businessId: string, tableId: string, dto: UpdateTableDto, user?: JwtPayload) {
    const table = await this.prisma.restaurantTable.findFirst({
      where: { id: tableId, businessId, isActive: true },
      include: {
        zone: {
          select: { id: true, name: true },
        },
      },
    });
    if (!table) {
      throw new NotFoundException('Mesa no encontrada');
    }

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true, gridColumns: true, gridRows: true, salonProfile: true },
    });
    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }
    const isTaller = business.salonProfile === 'TALLER';

    let targetZoneId = table.zoneId;
    let targetZoneName = table.zone?.name || 'Sin zona';
    let isMovingZone = false;

    if (dto.zoneId !== undefined) {
      if (!dto.zoneId || !dto.zoneId.trim()) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          message: 'ZONE_REQUIRED',
        });
      }
      const targetZone = await this.prisma.salonZone.findFirst({
        where: { id: dto.zoneId.trim(), businessId, isActive: true },
      });
      if (!targetZone) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          message: 'ZONE_NOT_FOUND',
        });
      }
      if (targetZone.id !== table.zoneId) {
        isMovingZone = true;
      }
      targetZoneId = targetZone.id;
      targetZoneName = targetZone.name;
    }

    if (dto.number && dto.number.trim().toLowerCase() !== table.number.toLowerCase()) {
      const existingNumber = await this.prisma.restaurantTable.findFirst({
        where: {
          businessId,
          number: { equals: dto.number.trim(), mode: 'insensitive' },
          isActive: true,
          id: { not: tableId },
        },
      });
      if (existingNumber) {
        throw new ConflictException(`Ya existe una mesa con el identificador "${dto.number}"`);
      }
    }

    const newX = dto.gridX !== undefined ? dto.gridX : table.gridX;
    const newY = dto.gridY !== undefined ? dto.gridY : table.gridY;
    const hasCoordinates = newX !== null && newX !== undefined && newY !== null && newY !== undefined;

    if (!isTaller) {
      if (dto.gridX !== undefined || dto.gridY !== undefined || isMovingZone) {
        if (!hasCoordinates) {
          throw new BadRequestException('Las coordenadas (gridX, gridY) son requeridas para este perfil');
        }
        if (
          newX < 0 ||
          newX >= business.gridColumns ||
          newY < 0 ||
          newY >= business.gridRows
        ) {
          throw new BadRequestException(
            `Coordenadas (${newX}, ${newY}) fuera de los límites de la grilla (${business.gridColumns}x${business.gridRows}).`,
          );
        }

        const collisionWhere: any = {
          businessId,
          gridX: newX,
          gridY: newY,
          isActive: true,
          id: { not: tableId },
        };
        if (targetZoneId) {
          collisionWhere.zoneId = targetZoneId;
        } else {
          collisionWhere.zoneId = null;
        }

        const collision = await this.prisma.restaurantTable.findFirst({
          where: collisionWhere,
        });
        if (collision) {
          throw new ConflictException(
            `La celda (${newX}, ${newY}) ya está ocupada por la mesa "${collision.number}" en la zona destino`,
          );
        }
      }
    } else {
      if (hasCoordinates && (dto.gridX !== undefined || dto.gridY !== undefined)) {
        if (
          newX < 0 ||
          newX >= business.gridColumns ||
          newY < 0 ||
          newY >= business.gridRows
        ) {
          throw new BadRequestException(
            `Coordenadas (${newX}, ${newY}) fuera de los límites de la grilla (${business.gridColumns}x${business.gridRows}).`,
          );
        }

        const collisionWhere: any = {
          businessId,
          gridX: newX,
          gridY: newY,
          isActive: true,
          id: { not: tableId },
        };
        if (targetZoneId) {
          collisionWhere.zoneId = targetZoneId;
        } else {
          collisionWhere.zoneId = null;
        }

        const collision = await this.prisma.restaurantTable.findFirst({
          where: collisionWhere,
        });
        if (collision) {
          throw new ConflictException(
            `La celda (${newX}, ${newY}) ya está ocupada por la mesa "${collision.number}" en la zona destino`,
          );
        }
      }
    }

    const updated = await this.prisma.restaurantTable.update({
      where: { id: tableId },
      data: {
        ...(dto.number !== undefined && { number: dto.number.trim() }),
        ...(dto.capacity !== undefined && { capacity: dto.capacity }),
        ...(dto.shape !== undefined && { shape: dto.shape }),
        ...(dto.gridX !== undefined && { gridX: dto.gridX }),
        ...(dto.gridY !== undefined && { gridY: dto.gridY }),
        ...(dto.zoneId !== undefined && { zoneId: targetZoneId }),
        ...(dto.isActive !== undefined && { isActive: dto.isActive }),
      },
      include: {
        zone: {
          select: { id: true, name: true },
        },
      },
    });

    const action = isMovingZone ? 'TABLE_MOVED_ZONE' : 'TABLE_UPDATED';
    await this.auditService.record({
      businessId,
      userId: user?.sub || 'system',
      userRole: user?.role || 'ENCARGADO',
      action,
      entityType: 'RestaurantTable',
      entityId: tableId,
      before: {
        number: table.number,
        zoneId: table.zoneId,
        zoneName: table.zone?.name || 'Sin zona',
        gridX: table.gridX,
        gridY: table.gridY,
        capacity: table.capacity,
        shape: table.shape,
      },
      after: {
        number: updated.number,
        zoneId: updated.zoneId,
        zoneName: updated.zone?.name || 'Sin zona',
        gridX: updated.gridX,
        gridY: updated.gridY,
        capacity: updated.capacity,
        shape: updated.shape,
      },
    });

    const { zone: updatedZone, ...rest } = updated;
    return {
      ...rest,
      zoneId: updated.zoneId || null,
      zoneName: updatedZone?.name || 'Sin zona',
    };
  }

  async deleteTable(businessId: string, tableId: string, user?: JwtPayload) {
    const table = await this.prisma.restaurantTable.findFirst({
      where: { id: tableId, businessId, isActive: true },
      include: {
        zone: {
          select: { id: true, name: true },
        },
      },
    });
    if (!table) {
      throw new NotFoundException('Mesa no encontrada');
    }

    const openOrder = await this.prisma.tableOrder.findFirst({
      where: { tableId, status: TableOrderStatus.OPEN },
    });
    if (openOrder) {
      throw new BadRequestException('No se puede eliminar una mesa que tiene un pedido abierto en curso');
    }

    await this.prisma.restaurantTable.update({
      where: { id: tableId },
      data: {
        isActive: false,
        number: `${table.number}_deleted_${Date.now()}`,
      },
    });

    await this.auditService.record({
      businessId,
      userId: user?.sub || 'system',
      userRole: user?.role || 'ENCARGADO',
      action: 'TABLE_DELETED',
      entityType: 'RestaurantTable',
      entityId: tableId,
      before: {
        number: table.number,
        zoneId: table.zoneId,
        zoneName: table.zone?.name || 'Sin zona',
      },
    });

    this.logger.log(`[deleteTable] Mesa desactivada: id=${tableId} en businessId=${businessId}`);
    return { success: true, message: 'Mesa eliminada exitosamente' };
  }

  async getTablesStatus(businessId: string, zoneId?: string) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: ORDER_BUSINESS_TAX_SELECT,
    });
    const isTaller = business?.salonProfile === 'TALLER';

    const where: any = { businessId, isActive: true };
    if (zoneId) {
      if (zoneId === 'null' || zoneId === 'none' || zoneId === 'sin-zona') {
        where.zoneId = null;
      } else {
        where.zoneId = zoneId;
      }
    }

    const tables = await this.prisma.restaurantTable.findMany({
      where,
      include: {
        zone: {
          select: { id: true, name: true },
        },
        orders: {
          where: { status: TableOrderStatus.OPEN },
          include: {
            items: {
              include: {
                product: {
                  select: ORDER_ITEM_PRODUCT_SELECT,
                },
              },
            },
            assignedWaiter: {
              select: { id: true, name: true },
            },
          },
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
      },
      orderBy: isTaller
        ? [{ createdAt: 'asc' }]
        : [{ gridY: 'asc' }, { gridX: 'asc' }, { number: 'asc' }],
    });

    return tables.map((t) => {
      const currentOrder = t.orders.length > 0 ? t.orders[0] : null;
      const isOccupied = currentOrder !== null;

      let itemsCount = 0;
      let total = 0;

      if (currentOrder) {
        for (const item of currentOrder.items) {
          itemsCount += Number(item.quantity);
        }
        const calc = this.computeOrderTotals(
          currentOrder.items,
          {
            discountPercent: currentOrder.discountPercent,
            discountAmount: currentOrder.discountAmount,
          },
          business,
        );
        total = calc.total;
      }

      const assignedWaiter = currentOrder?.assignedWaiter
        ? { id: currentOrder.assignedWaiter.id, name: currentOrder.assignedWaiter.name }
        : null;

      const billStatus = currentOrder ? ((currentOrder as any).billStatus || 'NONE') : 'NONE';
      const billRequestedAt = currentOrder ? ((currentOrder as any).billRequestedAt || null) : null;
      const billRequestedByName = currentOrder ? ((currentOrder as any).billRequestedByName || null) : null;
      const billVersion = currentOrder ? ((currentOrder as any).billVersion ?? 0) : 0;
      const displayStatus = !isOccupied
        ? ('FREE' as const)
        : billStatus === 'REQUESTED'
        ? ('BILL_REQUESTED' as const)
        : ('OCCUPIED' as const);

      return {
        id: t.id,
        number: t.number,
        capacity: t.capacity,
        shape: t.shape,
        gridX: t.gridX,
        gridY: t.gridY,
        zoneId: t.zoneId || null,
        zoneName: t.zone?.name || 'Sin zona',
        customerName: currentOrder?.customerName || null,
        customerPhone: currentOrder?.customerPhone || null,
        vehicleInfo: currentOrder?.vehicleInfo || null,
        assignedWaiterId: currentOrder?.assignedWaiterId || null,
        assignedWaiter,
        status: isOccupied ? ('OCCUPIED' as const) : ('FREE' as const),
        displayStatus,
        billStatus,
        billRequestedAt,
        billRequestedByName,
        currentOrder: currentOrder
          ? {
              id: currentOrder.id,
              status: currentOrder.status,
              openedAt: currentOrder.createdAt,
              createdAt: currentOrder.createdAt,
              notes: currentOrder.notes,
              customerName: currentOrder.customerName || null,
              customerPhone: currentOrder.customerPhone || null,
              vehicleInfo: currentOrder.vehicleInfo || null,
              assignedWaiterId: currentOrder.assignedWaiterId || null,
              assignedWaiter,
              itemsCount,
              total: Math.round(total * 100) / 100,
              billStatus,
              billRequestedAt,
              billRequestedByName,
              billVersion,
            }
          : null,
      };
    });
  }

  async openTableOrder(businessId: string, tableId: string, user?: JwtPayload) {
    const table = await this.prisma.restaurantTable.findFirst({
      where: { id: tableId, businessId, isActive: true },
    });
    if (!table) {
      throw new NotFoundException('Mesa no encontrada');
    }

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: ORDER_BUSINESS_TAX_SELECT,
    });

    const existingOrder = await this.prisma.tableOrder.findFirst({
      where: { tableId, status: TableOrderStatus.OPEN },
      include: {
        items: {
          include: {
            product: {
              select: ORDER_ITEM_PRODUCT_SELECT,
            },
          },
        },
        table: {
          select: {
            id: true,
            number: true,
            capacity: true,
            shape: true,
            zoneId: true,
            zone: { select: { id: true, name: true } },
          },
        },
        assignedWaiter: {
          select: { id: true, name: true },
        },
        subAccounts: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (existingOrder) {
      return this.formatOrderResponse(existingOrder, business?.taxRate || 0, business);
    }

    const isWaiter = user?.role === UserRole.WAITER;
    const openedByWaiterId = isWaiter ? user.sub : null;
    const openedByWaiterName = isWaiter ? (user.waiterName || null) : null;

    const newOrder = await this.prisma.tableOrder.create({
      data: {
        businessId,
        tableId,
        status: TableOrderStatus.OPEN,
        openedByWaiterId,
        openedByWaiterName,
      },
      include: {
        items: {
          include: {
            product: {
              select: ORDER_ITEM_PRODUCT_SELECT,
            },
          },
        },
        table: {
          select: {
            id: true,
            number: true,
            capacity: true,
            shape: true,
            zoneId: true,
            zone: { select: { id: true, name: true } },
          },
        },
        assignedWaiter: {
          select: { id: true, name: true },
        },
      },
    });

    this.logger.log(`[openTableOrder] Orden ${newOrder.id} abierta para mesa ${table.number}`);
    return this.formatOrderResponse(newOrder, business?.taxRate || 0, business);
  }

  async getActiveTableOrder(businessId: string, tableId: string) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: ORDER_BUSINESS_TAX_SELECT,
    });

    const order = await this.prisma.tableOrder.findFirst({
      where: { tableId, businessId, status: TableOrderStatus.OPEN },
      include: {
        items: {
          include: {
            product: {
              select: ORDER_ITEM_PRODUCT_SELECT,
            },
          },
          orderBy: { createdAt: 'asc' },
        },
        table: {
          select: {
            id: true,
            number: true,
            capacity: true,
            shape: true,
            zoneId: true,
            zone: { select: { id: true, name: true } },
          },
        },
        assignedWaiter: {
          select: { id: true, name: true },
        },
        subAccounts: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    if (!order) {
      throw new NotFoundException('No hay un pedido abierto para esta mesa');
    }

    const policies = await this.policiesService.get(businessId);
    return this.formatOrderResponse(order, business?.taxRate || 0, business, policies);
  }

  async addOrderItems(businessId: string, tableId: string, dto: AddOrderItemsDto, user?: JwtPayload) {
    if (dto.items.some((i) => i.presentationId)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'PRESENTATION_NOT_SUPPORTED',
        message: 'Las presentaciones todavía no se pueden usar aquí.',
      });
    }

    const table = await this.prisma.restaurantTable.findFirst({
      where: { id: tableId, businessId, isActive: true },
    });
    if (!table) {
      throw new NotFoundException('Mesa no encontrada');
    }

    const isWaiter = user?.role === UserRole.WAITER;
    const openedByWaiterId = isWaiter ? user.sub : null;
    const openedByWaiterName = isWaiter ? (user.waiterName || null) : null;
    const waiterId = isWaiter ? user.sub : null;
    const waiterName = isWaiter ? (user.waiterName || null) : null;

    let order = await this.prisma.tableOrder.findFirst({
      where: { tableId, status: TableOrderStatus.OPEN },
    });

    if (!order) {
      order = await this.prisma.tableOrder.create({
        data: {
          businessId,
          tableId,
          status: TableOrderStatus.OPEN,
          openedByWaiterId,
          openedByWaiterName,
        },
      });
    }

    let defaultSubAccountId: string | null = null;
    if (order.splitMode === 'ITEMS') {
      const firstOpen = await this.prisma.orderSubAccount.findFirst({
        where: { tableOrderId: order.id, status: 'OPEN' },
        orderBy: { createdAt: 'asc' },
      });
      defaultSubAccountId = firstOpen ? firstOpen.id : null;
    } else if (order.splitMode === 'EQUAL') {
      await this.assertCanMutateEqualSplitOrder(order.id, order.splitMode);
    }

    const businessUnits = await this.prisma.posUnit.findMany({
      where: { businessId },
      select: { code: true, allowsDecimals: true },
    });
    const unitDecimalsMap = new Map<string, boolean>(
      businessUnits.map((u) => [u.code.toUpperCase(), u.allowsDecimals]),
    );

    for (const item of dto.items) {
      const product = await this.prisma.product.findFirst({
        where: { id: item.productId, businessId, isActive: true },
      });
      if (!product) {
        throw new NotFoundException(`Producto ${item.productId} no encontrado o inactivo`);
      }
      assertNotVariantParent(product);

      const prodUnitCode = (product.unit || 'UND').trim().toUpperCase();
      const itemQty = validateProductQuantity(
        prodUnitCode,
        item.quantity,
        product.name,
        false,
        unitDecimalsMap.get(prodUnitCode),
      );

      const existingItem = await this.prisma.tableOrderItem.findFirst({
        where: {
          tableOrderId: order.id,
          productId: product.id,
          notes: item.notes ? item.notes.trim() : null,
          kitchenRoundId: null,
        },
      });

      if (existingItem) {
        await this.prisma.tableOrderItem.update({
          where: { id: existingItem.id },
          data: { quantity: round3(Number(existingItem.quantity) + itemQty) },
        });
      } else {
        await this.prisma.tableOrderItem.create({
          data: {
            tableOrderId: order.id,
            productId: product.id,
            productName: product.name,
            unitPrice: product.price,
            quantity: itemQty,
            notes: item.notes?.trim() || null,
            waiterId,
            waiterName,
            subAccountId: defaultSubAccountId,
          },
        });
      }
    }

    if (order.splitMode === 'EQUAL') {
      await this.recalculateEqualSplitAmountsIfNeeded(businessId, order.id);
    }
    await this.markBillSupersededOnOrderModified(order.id);

    return this.getActiveTableOrder(businessId, tableId);
  }

  async updateOrderItem(
    businessId: string,
    tableId: string,
    itemId: string,
    dto: UpdateOrderItemDto,
    user?: JwtPayload,
  ) {
    if (dto.presentationId) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'PRESENTATION_NOT_SUPPORTED',
        message: 'Las presentaciones todavía no se pueden usar aquí.',
      });
    }

    const order = await this.prisma.tableOrder.findFirst({
      where: { tableId, businessId, status: TableOrderStatus.OPEN },
    });
    if (!order) {
      throw new NotFoundException('No hay un pedido abierto para esta mesa');
    }

    const item = await this.prisma.tableOrderItem.findFirst({
      where: { id: itemId, tableOrderId: order.id },
    });
    if (!item) {
      throw new NotFoundException('Ítem de pedido no encontrado');
    }

    const currentQty = Number(item.quantity);
    const isSent = Boolean(item.kitchenRoundId);

    if (dto.quantity !== undefined && dto.quantity < currentQty) {
      if (isSent) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          message: 'AUTHORIZATION_REQUIRED',
        });
      }
    }

    if (dto.quantity !== undefined && dto.quantity <= 0) {
      if (isSent) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          message: 'AUTHORIZATION_REQUIRED',
        });
      }
      await this.assertCanMutateEqualSplitOrder(order.id, order.splitMode);
      await this.prisma.tableOrderItem.delete({ where: { id: itemId } });
      if (order.splitMode === 'EQUAL') {
        await this.recalculateEqualSplitAmountsIfNeeded(businessId, order.id);
      }
      await this.markBillSupersededOnOrderModified(order.id);
      return this.getActiveTableOrder(businessId, tableId);
    }

    await this.assertCanMutateEqualSplitOrder(order.id, order.splitMode);

    const product = await this.prisma.product.findUnique({ where: { id: item.productId } });
    const prodUnitCode = (product?.unit || 'UND').trim().toUpperCase();
    const unitRow = await this.prisma.posUnit.findUnique({
      where: { businessId_code: { businessId, code: prodUnitCode } },
      select: { allowsDecimals: true },
    });

    // 170d: Si el renglón ya fue enviado a cocina y se aumenta la cantidad,
    // el renglón enviado conserva su cantidad original y la diferencia se convierte en un renglón nuevo sin enviar.
    if (isSent && dto.quantity !== undefined && dto.quantity > currentQty) {
      const targetQty = validateProductQuantity(
        prodUnitCode,
        dto.quantity,
        product?.name || item.productName,
        false,
        unitRow?.allowsDecimals,
      );
      const diffQty = round3(targetQty - currentQty);

      if (diffQty > 0) {
        const notesToMatch = dto.notes !== undefined ? (dto.notes?.trim() || null) : item.notes;
        const existingUnsent = await this.prisma.tableOrderItem.findFirst({
          where: {
            tableOrderId: order.id,
            productId: item.productId,
            notes: notesToMatch,
            kitchenRoundId: null,
            subAccountId: item.subAccountId,
          },
        });

        if (existingUnsent) {
          await this.prisma.tableOrderItem.update({
            where: { id: existingUnsent.id },
            data: { quantity: round3(Number(existingUnsent.quantity) + diffQty) },
          });
        } else {
          await this.prisma.tableOrderItem.create({
            data: {
              tableOrderId: order.id,
              productId: item.productId,
              productName: item.productName,
              unitPrice: item.unitPrice,
              quantity: diffQty,
              notes: notesToMatch,
              waiterId: user?.role === UserRole.WAITER ? user.sub : item.waiterId,
              waiterName: user?.role === UserRole.WAITER ? (user.waiterName || null) : item.waiterName,
              subAccountId: item.subAccountId,
            },
          });
        }
      }

      if (order.splitMode === 'EQUAL') {
        await this.recalculateEqualSplitAmountsIfNeeded(businessId, order.id);
      }
      await this.markBillSupersededOnOrderModified(order.id);
      return this.getActiveTableOrder(businessId, tableId);
    }

    const validQty = dto.quantity !== undefined
      ? validateProductQuantity(
          prodUnitCode,
          dto.quantity,
          product?.name || item.productName,
          false,
          unitRow?.allowsDecimals,
        )
      : currentQty;

    await this.prisma.tableOrderItem.update({
      where: { id: itemId },
      data: {
        ...(dto.quantity !== undefined && !isSent && { quantity: validQty }),
        ...(dto.notes !== undefined && { notes: dto.notes.trim() || null }),
      },
    });

    if (order.splitMode === 'EQUAL') {
      await this.recalculateEqualSplitAmountsIfNeeded(businessId, order.id);
    }
    await this.markBillSupersededOnOrderModified(order.id);

    return this.getActiveTableOrder(businessId, tableId);
  }

  async deleteOrderItem(businessId: string, tableId: string, itemId: string) {
    const order = await this.prisma.tableOrder.findFirst({
      where: { tableId, businessId, status: TableOrderStatus.OPEN },
    });
    if (!order) {
      throw new NotFoundException('No hay un pedido abierto para esta mesa');
    }

    const item = await this.prisma.tableOrderItem.findFirst({
      where: { id: itemId, tableOrderId: order.id },
    });
    if (!item) {
      throw new NotFoundException('Ítem de pedido no encontrado');
    }

    if (item.kitchenRoundId) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        message: 'AUTHORIZATION_REQUIRED',
      });
    }

    await this.assertCanMutateEqualSplitOrder(order.id, order.splitMode);
    await this.prisma.tableOrderItem.delete({ where: { id: itemId } });
    if (order.splitMode === 'EQUAL') {
      await this.recalculateEqualSplitAmountsIfNeeded(businessId, order.id);
    }
    await this.markBillSupersededOnOrderModified(order.id);
    return this.getActiveTableOrder(businessId, tableId);
  }

  async checkoutTableOrder(
    businessId: string,
    cashierId: string,
    tableId: string,
    dto: CheckoutTableOrderDto,
    userRole?: string,
    clientInfo?: {
      channel?: string;
      deviceId?: string;
      userPermissions?: ResolvedUserPermissionsContext;
    },
  ) {
    const postCommitHooks: Array<() => void> = [];
    const result = await this.prisma.$transaction(
      async (tx) => {
        // Bloqueo de fila para evitar doble cobro concurrente
        const lockedOrders = await tx.$queryRaw<Array<{ id: string; status: TableOrderStatus; saleId: string | null }>>`
          SELECT id, status, "saleId"
          FROM pos_table_orders
          WHERE "tableId" = ${tableId} AND "businessId" = ${businessId}
          ORDER BY "createdAt" DESC
          LIMIT 1
          FOR UPDATE
        `;

        if (lockedOrders.length === 0) {
          throw new BadRequestException('No hay un pedido abierto para cobrar en esta mesa');
        }

        const lockedOrder = lockedOrders[0];

        if (lockedOrder.status !== TableOrderStatus.OPEN) {
          let existingInvoice: string | null = null;
          if (lockedOrder.saleId) {
            const sale = await tx.sale.findUnique({
              where: { id: lockedOrder.saleId },
              select: { invoiceNumber: true },
            });
            existingInvoice = sale?.invoiceNumber || null;
          }
          const message = existingInvoice
            ? `Esta cuenta ya fue cobrada (${existingInvoice})`
            : 'Esta cuenta ya fue cobrada';
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'ORDER_ALREADY_CLOSED',
            message,
            saleId: lockedOrder.saleId || undefined,
            invoiceNumber: existingInvoice || undefined,
          });
        }

        const order = await tx.tableOrder.findUnique({
          where: { id: lockedOrder.id },
          include: {
            items: {
              include: {
                product: {
                  select: ORDER_ITEM_PRODUCT_SELECT,
                },
              },
              orderBy: { createdAt: 'asc' },
            },
            subAccounts: {
              orderBy: { createdAt: 'asc' },
            },
            table: {
              include: {
                zone: { select: { id: true, name: true } },
              },
            },
            assignedWaiter: { select: { id: true, name: true } },
          },
        });

        if (!order) {
          throw new BadRequestException('No hay un pedido abierto para cobrar en esta mesa');
        }

        if (order.items.length === 0) {
          throw new BadRequestException('El pedido de la mesa no contiene productos para cobrar');
        }

        const business = await tx.business.findUnique({
          where: { id: businessId },
          select: ORDER_BUSINESS_TAX_SELECT,
        });
        const labels = getSalonLabels(business?.salonProfile);

        const isSplit = Boolean(order.splitMode) || (order.subAccounts && order.subAccounts.length > 0);
        let orderWaiterId: string | undefined = order.assignedWaiterId || undefined;
        if (!orderWaiterId && order.openedByWaiterId) {
          const openerWaiter = await tx.waiter.findFirst({
            where: { id: order.openedByWaiterId, businessId },
            select: { id: true },
          });
          if (openerWaiter) {
            orderWaiterId = openerWaiter.id;
          }
        }

        // If order is split, subAccountId is required
        if (isSplit && !dto.subAccountId) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'SUB_ACCOUNT_REQUIRED',
            message: 'La orden está dividida, debe especificar subAccountId para cobrar',
          });
        }

        if (dto.subAccountId) {
          const lockedSubAccounts = await tx.$queryRaw<Array<{ id: string; status: string; saleId: string | null; label: string }>>`
            SELECT id, status, sale_id as "saleId", label
            FROM order_sub_accounts
            WHERE id = ${dto.subAccountId} AND table_order_id = ${order.id}
            FOR UPDATE
          `;

          if (lockedSubAccounts.length === 0) {
            throw new NotFoundException({
              statusCode: 404,
              error: 'Not Found',
              code: 'SUB_ACCOUNT_NOT_FOUND',
              message: 'Subcuenta no encontrada en la orden',
            });
          }

          const lockedSub = lockedSubAccounts[0];

          if (lockedSub.status === 'PAID') {
            let existingInvoice: string | null = null;
            if (lockedSub.saleId) {
              const sale = await tx.sale.findUnique({
                where: { id: lockedSub.saleId },
                select: { invoiceNumber: true },
              });
              existingInvoice = sale?.invoiceNumber || null;
            }
            const message = existingInvoice
              ? `Esta cuenta ya fue cobrada (${existingInvoice})`
              : 'Esta cuenta ya fue cobrada';
            throw new ConflictException({
              statusCode: 409,
              error: 'Conflict',
              code: 'SUB_ACCOUNT_ALREADY_PAID',
              message,
              saleId: lockedSub.saleId || undefined,
              invoiceNumber: existingInvoice || undefined,
            });
          }

          const subAccount = order.subAccounts.find((sa) => sa.id === dto.subAccountId)!;

          let saleDto: CreateSaleDto;

          if (order.splitMode === 'ITEMS') {
            const saItems = order.items.filter((i) => i.subAccountId === subAccount.id);
            if (saItems.length === 0) {
              throw new BadRequestException('La subcuenta no contiene productos para cobrar');
            }

            const { subAccountsMap } = this.computeItemsSplitSubAccountTotals(order, business);
            const saTotals = subAccountsMap.get(subAccount.id);
            const saDiscount = saTotals ? saTotals.discount : 0;
            const total = saTotals ? saTotals.total : 0;

            const amountPaid = dto.amountPaid !== undefined ? dto.amountPaid : total;

            saleDto = {
              paymentMethod: dto.paymentMethod || PosPaymentMethod.EFECTIVO,
              amountPaid,
              discountAmount: saDiscount,
              customerId: dto.customerId || order.customerId || undefined,
              customerName: dto.customerName || order.customerName || undefined,
              customerPhone: dto.customerPhone || order.customerPhone || undefined,
              customerRuc: dto.customerRuc,
              tableNumber: order.table?.number || undefined,
              zoneName: order.table?.zone?.name || undefined,
              waiterId: orderWaiterId,
              waiterName: order.assignedWaiter?.name || order.openedByWaiterName || undefined,
              tip: dto.tip,
              vehicleInfo: order.vehicleInfo || undefined,
              workshopVehicleId: order.workshopVehicleId || undefined,
              cashRegisterId: dto.cashRegisterId,
              notes: dto.notes
                ? `${dto.notes} (${formatTableDisplayName(labels.table, order.table?.number)} - ${subAccount.label})`
                : `${formatTableDisplayName(labels.table, order.table?.number)} (${subAccount.label})`,
              reference: dto.reference || dto.paymentReference,
              payments: dto.payments,
              items: this.buildSaleDtoItems(saItems, business),
            };
          } else {
            // EQUAL mode: 171e Prorrateo determinístico de productos reales
            const splitResult = calculateEqualSplitItems(
              order,
              order.subAccounts,
              subAccount.id,
              business,
            );

            const tableDisplay = formatTableDisplayName(labels.table, order.table?.number);
            const partLabel = subAccount.label.includes(' de ')
              ? subAccount.label
              : `${subAccount.label} de ${order.subAccounts.length}`;
            const finalNotes = dto.notes
              ? `${dto.notes} (${tableDisplay} - ${partLabel})`
              : `${tableDisplay} (${partLabel})`;

            const amountPaid = dto.amountPaid !== undefined ? dto.amountPaid : splitResult.fixedAmount;

            saleDto = {
              isSplitSale: true,
              paymentMethod: dto.paymentMethod || PosPaymentMethod.EFECTIVO,
              amountPaid,
              discountAmount: splitResult.saDiscount,
              customerId: dto.customerId || order.customerId || undefined,
              customerName: dto.customerName || order.customerName || undefined,
              customerPhone: dto.customerPhone || order.customerPhone || undefined,
              customerRuc: dto.customerRuc,
              tableNumber: order.table?.number || undefined,
              zoneName: order.table?.zone?.name || undefined,
              waiterId: orderWaiterId,
              waiterName: order.assignedWaiter?.name || order.openedByWaiterName || undefined,
              tip: dto.tip,
              vehicleInfo: order.vehicleInfo || undefined,
              workshopVehicleId: order.workshopVehicleId || undefined,
              cashRegisterId: dto.cashRegisterId,
              notes: finalNotes,
              reference: dto.reference || dto.paymentReference,
              payments: dto.payments,
              bankId: dto.bankId,
              bankName: dto.bankName,
              items: splitResult.items,
            };
          }

          const sale = await this.salesService.create(saleDto, businessId, cashierId, userRole, clientInfo, tx, { postCommitHooks });

          await tx.orderSubAccount.update({
            where: { id: subAccount.id },
            data: {
              status: 'PAID',
              saleId: sale.id,
            },
          });

          const remainingOpen = await tx.orderSubAccount.count({
            where: {
              tableOrderId: order.id,
              status: 'OPEN',
            },
          });

          if (remainingOpen === 0) {
            await tx.tableOrderBill.updateMany({
              where: { tableOrderId: order.id, status: 'ACTIVE' },
              data: { status: 'PAID' },
            });

            const closedOrder = await tx.tableOrder.update({
              where: { id: order.id },
              data: {
                status: TableOrderStatus.CLOSED,
                closedAt: new Date(),
                saleId: sale.id,
                billStatus: 'NONE',
                billRequestedAt: null,
                billRequestedByName: null,
              },
            });

            if (business?.salonProfile === 'TALLER') {
              await tx.restaurantTable.update({
                where: { id: order.tableId },
                data: { isActive: false },
              });
            }

            this.logger.log(
              `[checkoutTableOrder] Mesa ${order.table.number} - todas las subcuentas pagadas. Orden cerrada con éxito: saleId=${sale.id} orderId=${order.id}`,
            );

            return {
              sale,
              tableOrder: {
                id: closedOrder.id,
                tableId: closedOrder.tableId,
                status: closedOrder.status,
                closedAt: closedOrder.closedAt,
                saleId: closedOrder.saleId,
              },
              allAccountsPaid: true,
            };
          } else {
            await tx.tableOrderBill.updateMany({
              where: {
                tableOrderId: order.id,
                subAccountId: subAccount.id,
                status: 'ACTIVE',
              },
              data: { status: 'PAID' },
            });

            this.logger.log(
              `[checkoutTableOrder] Mesa ${order.table.number} - subcuenta "${subAccount.label}" pagada (quedan ${remainingOpen} abiertas). Venta: ${sale.id}`,
            );

            return {
              sale,
              tableOrder: {
                id: order.id,
                tableId: order.tableId,
                status: order.status,
                closedAt: null,
                saleId: null,
              },
              remainingOpenAccounts: remainingOpen,
              allAccountsPaid: false,
            };
          }
        }

        // Normal checkout (unsplit order)
        const storedOrderCalc = this.computeOrderTotals(
          order.items,
          {
            discountPercent: order.discountPercent,
            discountAmount: order.discountAmount,
          },
          business,
        );
        const hasStoredOrderDiscount =
          Number(order.discountPercent || 0) > 0 || Number(order.discountAmount || 0) > 0;
        const clientSentDiscount =
          dto.discountAmount !== undefined && dto.discountAmount !== null
            ? Math.max(0, Math.round(Number(dto.discountAmount) * 100) / 100)
            : 0;

        // Regla 267a0: la fuente de verdad es el descuento guardado en la orden;
        // si la orden no tiene descuento guardado y el cliente manda discountAmount (ej. desktop en carrito), se usa ese sin duplicar.
        const effectiveDiscountInput = hasStoredOrderDiscount
          ? storedOrderCalc.discountAmount
          : clientSentDiscount;

        const finalOrderCalc =
          effectiveDiscountInput !== storedOrderCalc.discountAmount
            ? this.computeOrderTotals(
                order.items,
                { overrideDiscountAmount: effectiveDiscountInput },
                business,
              )
            : storedOrderCalc;

        const discountAmount = finalOrderCalc.discountAmount;
        const total = finalOrderCalc.total;

        const amountPaid = dto.amountPaid !== undefined ? dto.amountPaid : total;

        const saleDto: CreateSaleDto = {
          paymentMethod: dto.paymentMethod || PosPaymentMethod.EFECTIVO,
          amountPaid,
          discountAmount,
          customerId: dto.customerId || order.customerId || undefined,
          customerName: dto.customerName || order.customerName || undefined,
          customerPhone: dto.customerPhone || order.customerPhone || undefined,
          customerRuc: dto.customerRuc,
          tableNumber: order.table?.number || undefined,
          zoneName: order.table?.zone?.name || undefined,
          waiterId: orderWaiterId,
          waiterName: order.assignedWaiter?.name || order.openedByWaiterName || undefined,
          tip: dto.tip,
          vehicleInfo: order.vehicleInfo || undefined,
          workshopVehicleId: order.workshopVehicleId || undefined,
          cashRegisterId: dto.cashRegisterId,
          notes: dto.notes
            ? `${dto.notes} (${formatTableDisplayName(labels.table, order.table?.number)})`
            : formatTableDisplayName(labels.table, order.table?.number),
          reference: dto.reference || dto.paymentReference,
          payments: dto.payments,
          bankId: dto.bankId,
          bankName: dto.bankName,
          items: this.buildSaleDtoItems(order.items, business),
        };

        const sale = await this.salesService.create(saleDto, businessId, cashierId, userRole, clientInfo, tx, { postCommitHooks });

        await tx.tableOrderBill.updateMany({
          where: { tableOrderId: order.id, status: 'ACTIVE' },
          data: { status: 'PAID' },
        });

        const closedOrder = await tx.tableOrder.update({
          where: { id: order.id },
          data: {
            status: TableOrderStatus.CLOSED,
            closedAt: new Date(),
            saleId: sale.id,
            billStatus: 'NONE',
            billRequestedAt: null,
            billRequestedByName: null,
          },
        });

        if (business?.salonProfile === 'TALLER') {
          await tx.restaurantTable.update({
            where: { id: order.tableId },
            data: { isActive: false },
          });
          this.logger.log(
            `[checkoutTableOrder] Vehículo desactivado (isActive=false): tableId=${order.tableId} (${order.table.number})`,
          );
        }

        this.logger.log(
          `[checkoutTableOrder] Mesa ${order.table.number} cobrada con éxito: saleId=${sale.id} invoice=${sale.invoiceNumber} orderId=${order.id}`,
        );

        return {
          sale,
          tableOrder: {
            id: closedOrder.id,
            tableId: closedOrder.tableId,
            status: closedOrder.status,
            closedAt: closedOrder.closedAt,
            saleId: closedOrder.saleId,
          },
          allAccountsPaid: true,
        };
      },
      {
        maxWait: 5000,
        timeout: 15000,
      },
    );

    // 424a (Etapa 1 #3): efectos secundarios de push solo después del commit externo
    for (const hook of postCommitHooks) {
      try {
        hook();
      } catch {}
    }

    return result;
  }

  async cancelTableOrder(
    businessId: string,
    user: JwtPayload,
    tableId: string,
    dto?: CancelTableOrderDto,
  ) {
    const order = await this.prisma.tableOrder.findFirst({
      where: { tableId, businessId, status: TableOrderStatus.OPEN },
      include: {
        items: true,
        table: true,
        subAccounts: true,
      },
    });

    if (!order) {
      throw new BadRequestException('No hay un pedido abierto para cancelar en esta mesa');
    }

    const hasPaidAccounts = order.subAccounts.some((sa) => sa.status === 'PAID');
    if (hasPaidAccounts) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'SPLIT_HAS_PAID_ACCOUNTS',
        message: 'No se puede cancelar una orden con subcuentas pagadas',
      });
    }

    await this.prisma.tableOrderItem.updateMany({
      where: { tableOrderId: order.id },
      data: { subAccountId: null },
    });
    await this.prisma.orderSubAccount.deleteMany({
      where: { tableOrderId: order.id },
    });

    let cancelledByUserName: string | null = null;
    if (user?.sub) {
      const dbUser = await this.prisma.user.findUnique({
        where: { id: user.sub },
        select: { name: true },
      });
      cancelledByUserName = dbUser?.name || user.email || null;
    }

    await this.prisma.tableOrderBill.updateMany({
      where: { tableOrderId: order.id, status: 'ACTIVE' },
      data: {
        status: 'CANCELLED',
        supersededReason: 'ORDER_CANCELLED',
        supersededAt: new Date(),
      },
    });

    const cancelledOrder = await this.prisma.tableOrder.update({
      where: { id: order.id },
      data: {
        status: TableOrderStatus.CANCELLED,
        cancelledAt: new Date(),
        cancelledByUserId: user?.sub || null,
        cancelledByUserName,
        cancellationReason: dto?.reason?.trim() || null,
        billStatus: 'NONE',
        billRequestedAt: null,
        billRequestedByName: null,
      },
    });

    this.logger.log(
      `[cancelTableOrder] Mesa ${order.table?.number || tableId} orden cancelada: orderId=${order.id} por user=${cancelledByUserName || user?.sub} motivo=${dto?.reason || 'sin motivo'}`,
    );

    return {
      success: true,
      message: 'Mesa liberada y pedido cancelado exitosamente',
      tableOrder: {
        id: cancelledOrder.id,
        tableId: cancelledOrder.tableId,
        status: cancelledOrder.status,
        cancelledAt: cancelledOrder.cancelledAt,
        cancelledByUserId: cancelledOrder.cancelledByUserId,
        cancelledByUserName: cancelledOrder.cancelledByUserName,
        reason: cancelledOrder.cancellationReason,
        cancellationReason: cancelledOrder.cancellationReason,
      },
    };
  }

  async receiveVehicle(businessId: string, dto: ReceiveVehicleDto, user?: JwtPayload) {
    if (!dto.zoneId || !dto.zoneId.trim()) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: 'ZONE_REQUIRED',
      });
    }

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true, salonProfile: true },
    });
    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }
    if (business.salonProfile !== 'TALLER') {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        message: 'SALON_PROFILE_MISMATCH',
      });
    }

    const zone = await this.prisma.salonZone.findFirst({
      where: { id: dto.zoneId.trim(), businessId, isActive: true },
    });
    if (!zone) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        message: 'ZONE_NOT_FOUND',
      });
    }

    const plateNumber = dto.number.trim();

    let table = await this.prisma.restaurantTable.findFirst({
      where: {
        businessId,
        number: { equals: plateNumber, mode: 'insensitive' },
      },
      include: {
        zone: { select: { id: true, name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    if (table) {
      const openOrder = await this.prisma.tableOrder.findFirst({
        where: { tableId: table.id, status: TableOrderStatus.OPEN },
      });
      if (openOrder) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          message: 'VEHICLE_ALREADY_OPEN',
        });
      }

      table = await this.prisma.restaurantTable.update({
        where: { id: table.id },
        data: {
          isActive: true,
          zoneId: zone.id,
        },
        include: {
          zone: { select: { id: true, name: true } },
        },
      });
    } else {
      table = await this.prisma.restaurantTable.create({
        data: {
          businessId,
          zoneId: zone.id,
          number: plateNumber,
          capacity: 1,
          shape: TableShape.SQUARE,
          gridX: null,
          gridY: null,
          isActive: true,
        },
        include: {
          zone: { select: { id: true, name: true } },
        },
      });
    }

    const customerName = dto.customerName?.trim();
    if (!customerName || customerName.length < 2 || customerName.length > 120) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: 'El nombre del cliente debe tener entre 2 y 120 caracteres',
      });
    }

    const assignedWaiter = dto.technicianId !== undefined
      ? await this.resolveTechnician(businessId, dto.technicianId)
      : null;

    const isWaiter = user?.role === UserRole.WAITER;
    const openedByWaiterId = isWaiter ? user.sub : null;
    const openedByWaiterName = isWaiter ? (user.waiterName || null) : null;

    // Ficha del vehículo y cliente (Taller)
    let vehicleData: { vehicleId: string; customerId: string | null } | null = null;
    try {
      vehicleData = await this.workshopService.ensureVehicleOnReceive(businessId, {
        number: plateNumber,
        customerName,
        customerPhone: dto.customerPhone,
        customerId: dto.customerId,
        vehicleInfo: dto.vehicleInfo,
        mileage: dto.mileage,
      });
    } catch (vErr: any) {
      this.logger.error(`[receiveVehicle] Error no bloqueante al gestionar ficha de taller: ${vErr.message}`);
    }

    const newOrder = await this.prisma.tableOrder.create({
      data: {
        businessId,
        tableId: table.id,
        status: TableOrderStatus.OPEN,
        openedByWaiterId,
        openedByWaiterName,
        customerName,
        customerPhone: dto.customerPhone ? dto.customerPhone.trim() : null,
        vehicleInfo: dto.vehicleInfo ? dto.vehicleInfo.trim() : null,
        workshopVehicleId: vehicleData?.vehicleId || null,
        customerId: vehicleData?.customerId || dto.customerId || null,
        mileage: dto.mileage !== undefined ? dto.mileage : null,
        assignedWaiterId: assignedWaiter ? assignedWaiter.id : null,
        notes: dto.note ? dto.note.trim() : null,
      },
      include: {
        items: {
          include: {
            product: {
              select: { id: true, name: true, imageUrl: true, price: true, unit: true, stock: true },
            },
          },
        },
        table: {
          select: {
            id: true,
            number: true,
            capacity: true,
            shape: true,
            zoneId: true,
            zone: { select: { id: true, name: true } },
          },
        },
        assignedWaiter: {
          select: { id: true, name: true },
        },
      },
    });

    this.logger.log(`[receiveVehicle] Vehículo ${table.number} recibido con comanda ${newOrder.id} en zona ${zone.name}`);

    const formattedOrder = this.formatOrderResponse(newOrder);
    const formattedTable = {
      id: table.id,
      businessId: table.businessId,
      number: table.number,
      capacity: table.capacity,
      shape: table.shape,
      gridX: table.gridX,
      gridY: table.gridY,
      zoneId: table.zoneId || null,
      zoneName: table.zone?.name || 'Sin zona',
      customerName: formattedOrder.customerName,
      customerPhone: formattedOrder.customerPhone,
      vehicleInfo: formattedOrder.vehicleInfo,
      assignedWaiterId: formattedOrder.assignedWaiterId,
      assignedWaiter: formattedOrder.assignedWaiter,
      workshopVehicleId: formattedOrder.workshopVehicleId,
      customerId: formattedOrder.customerId,
      mileage: formattedOrder.mileage,
      isActive: table.isActive,
      createdAt: table.createdAt,
      updatedAt: table.updatedAt,
      status: 'OCCUPIED' as const,
      order: formattedOrder,
      currentOrder: formattedOrder,
    };

    return {
      ...formattedTable,
      table: formattedTable,
      order: formattedOrder,
    };
  }

  private formatOrderResponse(
    order: any,
    taxRate: number = 0,
    business?: {
      taxRate?: number | null;
      taxEnabled?: boolean | null;
      taxIncluded?: boolean | null;
      useListPrice?: boolean | null;
    } | null,
    policies?: { tipEnabled?: boolean | null; tipDefaultPercent?: any } | null,
  ) {
    let itemsCount = 0;

    const formattedItems = (order.items || []).map((item: any) => {
      const itemQty = Number(item.quantity);
      const itemSubtotal = itemQty * item.unitPrice;
      itemsCount += itemQty;
      return {
        id: item.id,
        productId: item.productId,
        productName: item.productName,
        unitPrice: item.unitPrice,
        quantity: itemQty,
        subtotal: Math.round(itemSubtotal * 100) / 100,
        notes: item.notes,
        waiterId: item.waiterId || null,
        waiterName: item.waiterName || null,
        kitchenRoundId: item.kitchenRoundId || null,
        sentAt: item.sentAt || null,
        isSent: Boolean(item.kitchenRoundId),
        subAccountId: item.subAccountId || null,
        product: item.product
          ? {
              ...item.product,
              sendToKitchen: item.product.sendToKitchen !== false,
              stock: item.product.stock != null ? Number(item.product.stock) : undefined,
              unit: item.product.unit || 'UND',
            }
          : null,
        createdAt: item.createdAt,
      };
    });

    const effectiveBusiness = business || {
      taxRate,
      taxEnabled: taxRate > 0,
      taxIncluded: false,
      useListPrice: false,
    };

    const orderCalc = this.computeOrderTotals(
      order.items || [],
      {
        discountPercent: order.discountPercent,
        discountAmount: order.discountAmount,
      },
      effectiveBusiness,
    );

    const discountPercent = Number(order.discountPercent || 0);
    const discountAmount = Number(order.discountAmount || 0);
    let subtotal = orderCalc.subtotal;
    let totalDiscount = orderCalc.discountAmount;
    let taxTotal = orderCalc.taxAmount;
    let orderTotal = orderCalc.total;
    const resolvedTaxRate =
      effectiveBusiness.taxEnabled === false ? 0 : Number(effectiveBusiness.taxRate ?? taxRate);

    // Formatear subcuentas con cálculo proporcional exacto al centavo
    let formattedSubAccounts: any[] = [];
    const rawSubAccounts = order.subAccounts || [];

    if (rawSubAccounts.length > 0) {
      if (order.splitMode === 'EQUAL') {
        const sorted = sortSubAccountsDeterministically(rawSubAccounts);
        formattedSubAccounts = sorted.map((sa: any) => {
          const fixed = Number(sa.fixedAmount || 0);
          try {
            const splitResult = calculateEqualSplitItems(order, sorted, sa.id, effectiveBusiness);
            const saTaxable = Math.max(0, splitResult.targetSubtotal - splitResult.saDiscount);
            let saTax = 0;
            const effectiveTaxRate =
              effectiveBusiness?.taxEnabled === false
                ? 0
                : (effectiveBusiness?.taxRate ?? taxRate);
            if (effectiveTaxRate > 0) {
              if (effectiveBusiness?.taxIncluded) {
                saTax = Math.round((saTaxable - saTaxable / (1 + effectiveTaxRate / 100)) * 100) / 100;
              } else {
                saTax = Math.round(saTaxable * (effectiveTaxRate / 100) * 100) / 100;
              }
            }
            return {
              id: sa.id,
              label: sa.label,
              status: sa.status,
              saleId: sa.saleId || null,
              fixedAmount: fixed,
              tipMode: sa.tipMode || null,
              tipPercent: sa.tipPercent != null ? Number(sa.tipPercent) : null,
              tipAmount: sa.tipAmount != null ? Number(sa.tipAmount) : null,
              tipCurrency: sa.tipCurrency || null,
              itemsCount: splitResult.items.length,
              subtotal: splitResult.targetSubtotal,
              discount: splitResult.saDiscount,
              tax: saTax,
              total: fixed,
              createdBy: sa.createdBy,
              createdAt: sa.createdAt,
              items: splitResult.items,
            };
          } catch {
            return {
              id: sa.id,
              label: sa.label,
              status: sa.status,
              saleId: sa.saleId || null,
              fixedAmount: fixed,
              tipMode: sa.tipMode || null,
              tipPercent: sa.tipPercent != null ? Number(sa.tipPercent) : null,
              tipAmount: sa.tipAmount != null ? Number(sa.tipAmount) : null,
              tipCurrency: sa.tipCurrency || null,
              itemsCount: 0,
              subtotal: fixed,
              discount: 0,
              tax: 0,
              total: fixed,
              createdBy: sa.createdBy,
              createdAt: sa.createdAt,
              items: [],
            };
          }
        });
      } else {
        // Modo ITEMS: usar computeItemsSplitSubAccountTotals con computeOrderTotals
        const itemsBySub = new Map<string, any[]>();
        for (const sa of rawSubAccounts) {
          itemsBySub.set(sa.id, []);
        }
        for (const fi of formattedItems) {
          if (fi.subAccountId && itemsBySub.has(fi.subAccountId)) {
            itemsBySub.get(fi.subAccountId)!.push(fi);
          }
        }

        const sorted = [...rawSubAccounts].sort(
          (a, b) => new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
        );
        const { subAccountsMap } = this.computeItemsSplitSubAccountTotals(order, effectiveBusiness);

        let sumSubTotals = 0;
        let sumSubTaxes = 0;
        let sumSubDiscounts = 0;

        formattedSubAccounts = sorted.map((sa: any) => {
          const saItems = itemsBySub.get(sa.id) || [];
          const saTotals = subAccountsMap.get(sa.id);
          const saSub = saTotals ? saTotals.subtotal : 0;
          const saDisc = saTotals ? saTotals.discount : 0;
          const saTax = saTotals ? saTotals.tax : 0;
          const saTot = saTotals ? saTotals.total : 0;
          const saCount = saTotals ? saTotals.itemsCount : 0;

          sumSubTotals = Math.round((sumSubTotals + saTot) * 100) / 100;
          sumSubTaxes = Math.round((sumSubTaxes + saTax) * 100) / 100;
          sumSubDiscounts = Math.round((sumSubDiscounts + saDisc) * 100) / 100;

          return {
            id: sa.id,
            label: sa.label,
            status: sa.status,
            saleId: sa.saleId || null,
            fixedAmount: sa.fixedAmount ? Number(sa.fixedAmount) : null,
            tipMode: sa.tipMode || null,
            tipPercent: sa.tipPercent != null ? Number(sa.tipPercent) : null,
            tipAmount: sa.tipAmount != null ? Number(sa.tipAmount) : null,
            tipCurrency: sa.tipCurrency || null,
            itemsCount: saCount,
            subtotal: saSub,
            discount: saDisc,
            tax: saTax,
            total: saTot,
            createdBy: sa.createdBy,
            createdAt: sa.createdAt,
            items: saItems,
          };
        });

        // Asegurar que la orden dividida por ITEMS cuadre exactamente al centavo con la suma de sus subcuentas
        const assignedItemsCount = formattedItems.filter(
          (fi: any) => fi.subAccountId && itemsBySub.has(fi.subAccountId),
        ).length;
        if (assignedItemsCount === formattedItems.length && formattedSubAccounts.length > 0) {
          totalDiscount = sumSubDiscounts;
          taxTotal = sumSubTaxes;
          orderTotal = sumSubTotals;
        }
      }
    }

    return {
      id: order.id,
      businessId: order.businessId,
      tableId: order.tableId,
      status: order.status,
      notes: order.notes,
      openedByWaiterId: order.openedByWaiterId || null,
      openedByWaiterName: order.openedByWaiterName || null,
      customerName: order.customerName || null,
      customerPhone: order.customerPhone || null,
      vehicleInfo: order.vehicleInfo || null,
      workshopVehicleId: order.workshopVehicleId || null,
      customerId: order.customerId || null,
      mileage: order.mileage !== undefined ? order.mileage : null,
      assignedWaiterId: order.assignedWaiterId || null,
      assignedWaiter: order.assignedWaiter
        ? {
            id: order.assignedWaiter.id,
            name: order.assignedWaiter.name,
          }
        : null,
      cancelledAt: order.cancelledAt || null,
      cancelledByUserId: order.cancelledByUserId || null,
      cancelledByUserName: order.cancelledByUserName || null,
      cancellationReason: order.cancellationReason || null,
      createdAt: order.createdAt,
      closedAt: order.closedAt,
      saleId: order.saleId,
      table: order.table
        ? {
            id: order.table.id,
            number: order.table.number,
            capacity: order.table.capacity,
            shape: order.table.shape,
            zoneId: order.table.zoneId || null,
            zoneName: order.table.zone?.name || 'Sin zona',
          }
        : null,
      itemsCount,
      subtotal,
      discountPercent,
      discountAmount,
      discountTotal: totalDiscount,
      taxRate: resolvedTaxRate,
      taxTotal,
      total: orderTotal,
      splitVersion: order.splitVersion !== undefined ? order.splitVersion : 0,
      splitMode: order.splitMode || null,
      billStatus: order.billStatus || 'NONE',
      billRequestedAt: order.billRequestedAt || null,
      billRequestedByName: order.billRequestedByName || null,
      billVersion: order.billVersion !== undefined ? order.billVersion : 0,
      tipMode: order.tipMode || null,
      tipPercent: order.tipPercent != null ? Number(order.tipPercent) : null,
      tipAmount: order.tipAmount != null ? Number(order.tipAmount) : null,
      tipCurrency: order.tipCurrency || null,
      ...(policies ? {
        tipPolicy: {
          tipEnabled: Boolean(policies.tipEnabled),
          tipDefaultPercent: Number(policies.tipDefaultPercent ?? 10),
        },
      } : {}),
      subAccounts: formattedSubAccounts,
      items: formattedItems,
    };
  }

  async findFirstAvailableTechnician(businessId: string): Promise<any | null> {
    const activeWaiters = await this.prisma.waiter.findMany({
      where: {
        businessId,
        active: true,
      },
      orderBy: { name: 'asc' },
    });

    if (activeWaiters.length === 0) {
      return null;
    }

    const waiterIds = activeWaiters.map((w) => w.id);

    const openOrders = await this.prisma.tableOrder.groupBy({
      by: ['assignedWaiterId'],
      where: {
        businessId,
        assignedWaiterId: { in: waiterIds },
        status: TableOrderStatus.OPEN,
      },
      _count: { id: true },
    });

    const openCountMap = new Map<string, number>();
    for (const item of openOrders) {
      if (item.assignedWaiterId) {
        openCountMap.set(item.assignedWaiterId, item._count.id);
      }
    }

    const lastAssignments = await this.prisma.tableOrder.groupBy({
      by: ['assignedWaiterId'],
      where: {
        businessId,
        assignedWaiterId: { in: waiterIds },
      },
      _max: { createdAt: true },
    });

    const lastAssignedMap = new Map<string, number>();
    for (const item of lastAssignments) {
      if (item.assignedWaiterId && item._max.createdAt) {
        lastAssignedMap.set(item.assignedWaiterId, item._max.createdAt.getTime());
      }
    }

    const sorted = [...activeWaiters].sort((a, b) => {
      const countA = openCountMap.get(a.id) || 0;
      const countB = openCountMap.get(b.id) || 0;
      if (countA !== countB) {
        return countA - countB;
      }

      const timeA = lastAssignedMap.get(a.id) || 0;
      const timeB = lastAssignedMap.get(b.id) || 0;
      if (timeA !== timeB) {
        return timeA - timeB;
      }

      return a.createdAt.getTime() - b.createdAt.getTime();
    });

    return sorted[0] || null;
  }

  async resolveTechnician(businessId: string, technicianId?: string | null): Promise<any | null> {
    if (technicianId === undefined || technicianId === null || technicianId === '' || technicianId === 'null') {
      return null;
    }

    const trimmed = typeof technicianId === 'string' ? technicianId.trim() : technicianId;

    if (trimmed.toUpperCase() === 'AUTO') {
      return this.findFirstAvailableTechnician(businessId);
    }

    const waiter = await this.prisma.waiter.findFirst({
      where: {
        id: trimmed,
        businessId,
      },
    });

    if (!waiter) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        message: 'Técnico no encontrado',
      });
    }

    if (!waiter.active) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: 'El técnico seleccionado está inactivo',
      });
    }

    return waiter;
  }

  async updateOrderAssignment(
    businessId: string,
    tableId: string,
    dto: UpdateOrderAssignmentDto,
    user?: JwtPayload,
  ) {
    const table = await this.prisma.restaurantTable.findFirst({
      where: { id: tableId, businessId, isActive: true },
    });
    if (!table) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        message: 'Mesa o vehículo no encontrado',
      });
    }

    const order = await this.prisma.tableOrder.findFirst({
      where: { tableId, status: TableOrderStatus.OPEN },
      include: {
        assignedWaiter: { select: { id: true, name: true } },
      },
    });

    if (!order) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        message: 'No hay una comanda abierta para este vehículo o mesa',
      });
    }

    const updateData: any = {};

    if (dto.customerName !== undefined) {
      const trimmedName = dto.customerName?.trim();
      if (!trimmedName || trimmedName.length < 2 || trimmedName.length > 120) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          message: 'El nombre del cliente debe tener entre 2 y 120 caracteres',
        });
      }
      updateData.customerName = trimmedName;
    }

    if (dto.customerPhone !== undefined) {
      updateData.customerPhone = dto.customerPhone ? dto.customerPhone.trim() : null;
    }

    if (dto.vehicleInfo !== undefined) {
      updateData.vehicleInfo = dto.vehicleInfo ? dto.vehicleInfo.trim() : null;
    }

    let technicianChanged = false;

    if (dto.technicianId !== undefined) {
      if (dto.technicianId === null || dto.technicianId === '' || dto.technicianId === 'null') {
        updateData.assignedWaiterId = null;
        technicianChanged = order.assignedWaiterId !== null;
      } else {
        const waiter = await this.resolveTechnician(businessId, dto.technicianId);
        const resolvedId = waiter ? waiter.id : null;
        updateData.assignedWaiterId = resolvedId;
        technicianChanged = order.assignedWaiterId !== resolvedId;
      }
    }

    const updatedOrder = await this.prisma.tableOrder.update({
      where: { id: order.id },
      data: updateData,
      include: {
        items: {
          include: {
            product: {
              select: { id: true, name: true, imageUrl: true, price: true, unit: true, stock: true },
            },
          },
        },
        table: {
          select: {
            id: true,
            number: true,
            capacity: true,
            shape: true,
            zoneId: true,
            zone: { select: { id: true, name: true } },
          },
        },
        assignedWaiter: {
          select: { id: true, name: true },
        },
      },
    });

    await this.auditService.record({
      businessId,
      userId: user?.sub || 'system',
      userRole: user?.role || 'ENCARGADO',
      action: technicianChanged ? 'ORDER_TECHNICIAN_REASSIGNED' : 'ORDER_ASSIGNMENT_UPDATED',
      entityType: 'TableOrder',
      entityId: order.id,
      before: {
        assignedWaiterId: order.assignedWaiterId,
        assignedWaiterName: order.assignedWaiter?.name || null,
        customerName: order.customerName,
        customerPhone: order.customerPhone,
        vehicleInfo: order.vehicleInfo,
      },
      after: {
        assignedWaiterId: updatedOrder.assignedWaiterId,
        assignedWaiterName: updatedOrder.assignedWaiter?.name || null,
        customerName: updatedOrder.customerName,
        customerPhone: updatedOrder.customerPhone,
        vehicleInfo: updatedOrder.vehicleInfo,
      },
    });

    this.logger.log(
      `[updateOrderAssignment] Comanda ${order.id} actualizada (técnico: ${order.assignedWaiterId} -> ${updatedOrder.assignedWaiterId}) por ${user?.sub || 'system'}`,
    );

    return this.formatOrderResponse(updatedOrder);
  }

  /**
   * 319a - Asigna o cambia el mesero activo de un pedido de mesa abierto (antes de cobrar).
   */
  async assignOrderWaiter(
    businessId: string,
    tableId: string,
    waiterId: string,
    user: JwtPayload,
  ) {
    const cleanWaiterId = (waiterId || '').trim();
    if (!cleanWaiterId) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'WAITER_REQUIRED',
        message: 'Debes seleccionar un mesero.',
      });
    }

    const table = await this.prisma.restaurantTable.findFirst({
      where: { id: tableId, businessId, isActive: true },
    });
    if (!table) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'TABLE_NOT_FOUND',
        message: 'Mesa no encontrada.',
      });
    }

    const order = await this.prisma.tableOrder.findFirst({
      where: { tableId, businessId, status: TableOrderStatus.OPEN },
      include: {
        assignedWaiter: { select: { id: true, name: true } },
      },
    });
    if (!order) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'TABLE_ORDER_NOT_OPEN',
        message: 'No hay un pedido abierto para asignar mesero en esta mesa.',
      });
    }

    const waiter = await this.prisma.waiter.findFirst({
      where: { id: cleanWaiterId, businessId, active: true },
      select: { id: true, name: true },
    });
    if (!waiter) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_WAITER',
        message: 'El mesero seleccionado no existe o no está activo en este negocio.',
      });
    }

    const updatedOrder = await this.prisma.tableOrder.update({
      where: { id: order.id },
      data: { assignedWaiterId: waiter.id },
      include: {
        items: {
          include: {
            product: {
              select: { id: true, name: true, imageUrl: true, price: true, unit: true, stock: true },
            },
          },
        },
        table: {
          select: {
            id: true,
            number: true,
            capacity: true,
            shape: true,
            zoneId: true,
            zone: { select: { id: true, name: true } },
          },
        },
        assignedWaiter: {
          select: { id: true, name: true },
        },
      },
    });

    await this.auditService.record({
      businessId,
      userId: user.sub,
      userRole: user.role,
      action: 'TABLE_WAITER_ASSIGNED',
      entityType: 'TableOrder',
      entityId: order.id,
      before: {
        tableId,
        assignedWaiterId: order.assignedWaiterId,
        assignedWaiterName: order.assignedWaiter?.name || order.openedByWaiterName || null,
      },
      after: {
        tableId,
        assignedWaiterId: updatedOrder.assignedWaiterId,
        assignedWaiterName: updatedOrder.assignedWaiter?.name || null,
      },
    });

    return this.formatOrderResponse(updatedOrder);
  }

  /**
   * 170a - Envía a cocina los ítems sin ronda cuyo producto tenga send_to_kitchen = true.
   * Crea una ronda con consecutivo por orden y marca los renglones como enviados.
   * Idempotente por clientRequestId.
   */
  async sendToKitchen(
    businessId: string,
    tableId: string,
    dto: SendToKitchenDto,
    user: JwtPayload,
  ) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { salonProfile: true, kitchenMode: true },
    });
    if (business?.salonProfile === 'TALLER') {
      throw new BadRequestException('NOT_AVAILABLE');
    }

    if (dto.clientRequestId) {
      const existingRound = await this.prisma.kitchenRound.findFirst({
        where: {
          businessId,
          clientRequestId: dto.clientRequestId.trim(),
        },
      });
      if (existingRound) {
        return {
          round: existingRound,
          tableOrder: await this.getActiveTableOrder(businessId, tableId),
        };
      }
    }

    const order = await this.prisma.tableOrder.findFirst({
      where: { tableId, businessId, status: TableOrderStatus.OPEN },
      include: {
        items: {
          include: {
            product: { select: { id: true, sendToKitchen: true } },
          },
        },
      },
    });

    if (!order) {
      throw new NotFoundException('No hay un pedido abierto para esta mesa');
    }

    let candidates = order.items.filter((it) => !it.kitchenRoundId);
    if (dto.itemIds && dto.itemIds.length > 0) {
      candidates = candidates.filter((it) => dto.itemIds!.includes(it.id));
    }

    const itemsToSend = candidates.filter(
      (it) => (it.product ? it.product.sendToKitchen !== false : true),
    );

    if (itemsToSend.length === 0) {
      throw new BadRequestException('NOTHING_TO_SEND');
    }

    const lastRound = await this.prisma.kitchenRound.findFirst({
      where: { tableOrderId: order.id },
      orderBy: { number: 'desc' },
    });
    const roundNumber = (lastRound?.number || 0) + 1;

    const kitchenMode = business?.kitchenMode || 'NONE';
    const printStatus = kitchenMode === 'PRINT' ? 'PENDING' : 'NOT_REQUIRED';

    const itemsJson = itemsToSend.map((item) => ({
      id: item.id,
      name: item.productName,
      quantity: Number(item.quantity),
      notes: item.notes || null,
      productId: item.productId,
    }));

    const round = await this.prisma.$transaction(async (tx) => {
      const createdRound = await tx.kitchenRound.create({
        data: {
          businessId,
          tableOrderId: order.id,
          tableId,
          number: roundNumber,
          type: 'SEND',
          status: 'SENT',
          printStatus,
          createdBy: user.sub || user.waiterName || 'unknown',
          clientRequestId: dto.clientRequestId?.trim() || null,
          items: itemsJson,
        },
      });

      const itemIdsToSend = itemsToSend.map((it) => it.id);
      await tx.tableOrderItem.updateMany({
        where: { id: { in: itemIdsToSend } },
        data: {
          kitchenRoundId: createdRound.id,
          sentAt: new Date(),
        },
      });

      return createdRound;
    });

    return {
      round,
      tableOrder: await this.getActiveTableOrder(businessId, tableId),
    };
  }

  /**
   * Obtiene las rondas de la orden de una mesa con su print_status.
   */
  async getTableOrderRounds(businessId: string, tableId: string) {
    const order = await this.prisma.tableOrder.findFirst({
      where: { tableId, businessId, status: TableOrderStatus.OPEN },
      select: { id: true },
    });
    if (!order) {
      throw new NotFoundException('No hay un pedido abierto para esta mesa');
    }
    return this.prisma.kitchenRound.findMany({
      where: { businessId, tableOrderId: order.id },
      orderBy: { number: 'asc' },
    });
  }

  /**
   * Anula un ítem de pedido.
   * Renglón sin enviar: libre sin PIN.
   * Renglón enviado: requiere CAJERO/ENCARGADO/SUPERADMIN o authorizerPin válido de uno de ellos (no mesero).
   * Límite de intentos: 5 por 5 minutos por usuario -> 429.
   * Bitácora en order_item_voids. Si kitchenMode = PRINT, crea ronda VOID.
   */
  async voidOrderItem(
    businessId: string,
    tableId: string,
    itemId: string,
    dto: VoidOrderItemDto,
    user: JwtPayload,
    clientContext?: { deviceId?: string | null; ip?: string | null },
  ) {
    const order = await this.prisma.tableOrder.findFirst({
      where: { tableId, businessId, status: TableOrderStatus.OPEN },
    });
    if (!order) {
      throw new NotFoundException('No hay un pedido abierto para esta mesa');
    }

    const item = await this.prisma.tableOrderItem.findFirst({
      where: { id: itemId, tableOrderId: order.id },
    });
    if (!item) {
      throw new NotFoundException('Ítem de pedido no encontrado');
    }

    const wasSent = Boolean(item.kitchenRoundId);
    let authorizedBy: string | null = null;

    if (!wasSent) {
      authorizedBy = null;
    } else {
      if (!dto.reason || dto.reason.trim().length < 3) {
        throw new BadRequestException('El motivo es obligatorio (mínimo 3 caracteres)');
      }

      const isStaffRole =
        user.role === UserRole.CAJERO ||
        user.role === UserRole.ENCARGADO ||
        user.role === UserRole.SUPERADMIN;

      if (isStaffRole) {
        authorizedBy = user.sub;
      } else {
        if (!dto.authorizerPin || !dto.authorizerPin.trim()) {
          throw new ForbiddenException({
            statusCode: 403,
            error: 'Forbidden',
            message: 'AUTHORIZATION_REQUIRED',
          });
        }

        const limiterKeys: string[] = [];
        if (user.sub) {
          limiterKeys.push(`${businessId}:user:${user.sub}`);
        }
        if (clientContext?.deviceId) {
          limiterKeys.push(`${businessId}:device:${clientContext.deviceId}`);
        }
        if (clientContext?.ip) {
          limiterKeys.push(`${businessId}:ip:${clientContext.ip}`);
        }
        if (limiterKeys.length === 0) {
          limiterKeys.push(`${businessId}:unknown`);
        }

        this.checkPinRateLimit(limiterKeys);

        const cleanPin = dto.authorizerPin.trim();

        // 170d / 346c: CAJERO/ENCARGADO/SUPERADMIN locales, dueños del grupo y multi-sucursal con pinHash asignado
        const staffUsers = await getBranchAuthorizedUsers(this.prisma, businessId, {
          allowedEffectiveRoles: [UserRole.CAJERO, UserRole.ENCARGADO, UserRole.SUPERADMIN],
          requirePin: true,
        });

        let matchedStaff: { id: string; name: string } | null = null;
        for (const staff of staffUsers) {
          if (staff.pinHash && (await bcrypt.compare(cleanPin, staff.pinHash))) {
            matchedStaff = staff;
            break;
          }
        }

        if (!matchedStaff) {
          this.recordPinFailure(limiterKeys);
          this.logger.warn(`[voidOrderItem] PIN inválido de autorización para mesa ${tableId} por usuario ${user.sub}`);
          throw new ForbiddenException({
            statusCode: 403,
            error: 'Forbidden',
            message: 'INVALID_AUTHORIZATION',
          });
        }

        this.resetPinLimit(limiterKeys);
        authorizedBy = matchedStaff.id;
      }
    }

    await this.assertCanMutateEqualSplitOrder(order.id, order.splitMode);

    const currentQty = Number(item.quantity);
    const voidQty =
      dto.qty !== undefined && dto.qty > 0 && dto.qty < currentQty
        ? round3(dto.qty)
        : currentQty;
    const remainingQty = round3(currentQty - voidQty);

    if (remainingQty <= 0) {
      await this.prisma.tableOrderItem.delete({ where: { id: item.id } });
    } else {
      await this.prisma.tableOrderItem.update({
        where: { id: item.id },
        data: { quantity: remainingQty },
      });
    }

    if (order.splitMode === 'EQUAL') {
      await this.recalculateEqualSplitAmountsIfNeeded(businessId, order.id);
    }
    await this.markBillSupersededOnOrderModified(order.id);

    await this.prisma.orderItemVoid.create({
      data: {
        businessId,
        orderId: order.id,
        tableId,
        productId: item.productId,
        productName: item.productName,
        quantity: voidQty,
        unitPrice: item.unitPrice,
        wasSent,
        reason: dto.reason?.trim() || 'Sin enviar',
        requestedBy: user.sub || user.waiterName || 'unknown',
        authorizedBy,
      },
    });

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { kitchenMode: true },
    });

    if (wasSent && business?.kitchenMode === 'PRINT') {
      const lastRound = await this.prisma.kitchenRound.findFirst({
        where: { tableOrderId: order.id },
        orderBy: { number: 'desc' },
      });
      const roundNumber = (lastRound?.number || 0) + 1;

      await this.prisma.kitchenRound.create({
        data: {
          businessId,
          tableOrderId: order.id,
          tableId,
          number: roundNumber,
          type: 'VOID',
          status: 'SENT',
          printStatus: 'PENDING',
          createdBy: user.sub || user.waiterName || 'unknown',
          items: [
            {
              id: item.id,
              name: item.productName,
              quantity: voidQty,
              notes: item.notes || null,
              productId: item.productId,
              voidReason: dto.reason?.trim() || 'Anulado',
            },
          ],
          reason: dto.reason?.trim() || null,
          authorizedBy,
        },
      });
    }

    return {
      success: true,
      voided: {
        itemId: item.id,
        productName: item.productName,
        quantity: voidQty,
      },
      tableOrder: await this.getActiveTableOrder(businessId, tableId),
    };
  }

  /**
   * 171a - Inicia la división de la orden de una mesa (ITEMS o EQUAL).
   */
  async startSplitOrder(
    businessId: string,
    tableId: string,
    dto: StartSplitDto,
    user: JwtPayload,
  ) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: ORDER_BUSINESS_TAX_SELECT,
    });
    if (business?.salonProfile === 'TALLER') {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'NOT_AVAILABLE',
        message: 'La división de cuentas no está disponible para el perfil Taller',
      });
    }

    const order = await this.prisma.tableOrder.findFirst({
      where: { tableId, businessId, status: TableOrderStatus.OPEN },
      include: {
        items: {
          include: {
            product: {
              select: ORDER_ITEM_PRODUCT_SELECT,
            },
          },
          orderBy: { createdAt: 'asc' },
        },
        subAccounts: true,
      },
    });
    if (!order) {
      throw new NotFoundException('No hay un pedido abierto para esta mesa');
    }

    if (order.items.length === 0) {
      throw new BadRequestException('La orden no tiene productos para dividir');
    }

    if (dto.splitVersion !== undefined && dto.splitVersion !== order.splitVersion) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'SPLIT_VERSION_CONFLICT',
        message: 'La cuenta fue modificada por otro usuario. Recargue para ver los cambios.',
      });
    }

    const hasPaidAccounts = order.subAccounts.some((sa) => sa.status === 'PAID');
    if (hasPaidAccounts) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'SPLIT_HAS_PAID_ACCOUNTS',
        message: 'No se puede reiniciar la división porque ya existen subcuentas pagadas',
      });
    }

    if (user?.role === UserRole.WAITER && (dto.discountPercent !== undefined || dto.discountAmount !== undefined)) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        message: 'Los meseros no tienen permiso para aplicar o modificar descuentos',
      });
    }

    const discountPercent = dto.discountPercent !== undefined ? dto.discountPercent : Number(order.discountPercent || 0);
    const discountAmount = dto.discountAmount !== undefined ? dto.discountAmount : Number(order.discountAmount || 0);

    const orderCalc = this.computeOrderTotals(
      order.items,
      { discountPercent, discountAmount },
      business,
    );
    const orderTotal = orderCalc.total;

    const newSplitVersion = order.splitVersion + 1;

    await this.prisma.$transaction(async (tx) => {
      await tx.tableOrderItem.updateMany({
        where: { tableOrderId: order.id },
        data: { subAccountId: null },
      });
      await tx.orderSubAccount.deleteMany({
        where: { tableOrderId: order.id },
      });

      if (dto.mode === 'ITEMS') {
        const accountA = await tx.orderSubAccount.create({
          data: {
            businessId,
            tableOrderId: order.id,
            label: 'Cuenta A',
            status: 'OPEN',
            createdBy: user?.sub || 'system',
          },
        });
        await tx.orderSubAccount.create({
          data: {
            businessId,
            tableOrderId: order.id,
            label: 'Cuenta B',
            status: 'OPEN',
            createdBy: user?.sub || 'system',
          },
        });

        await tx.tableOrderItem.updateMany({
          where: { tableOrderId: order.id },
          data: { subAccountId: accountA.id },
        });

        await tx.tableOrder.update({
          where: { id: order.id },
          data: {
            splitMode: 'ITEMS',
            splitVersion: newSplitVersion,
            discountPercent,
            discountAmount,
          },
        });

        await tx.orderSplitLog.create({
          data: {
            businessId,
            tableOrderId: order.id,
            action: 'SPLIT',
            userId: user?.sub || 'system',
            details: `División iniciada en modo ITEMS con Cuenta A y Cuenta B`,
          },
        });
      } else {
        const parts = dto.parts || 2;
        if (parts < 2 || parts > 12) {
          throw new BadRequestException('El número de partes debe ser entre 2 y 12');
        }

        const totalCents = Math.round(orderTotal * 100);
        const baseCents = Math.floor(totalCents / parts);
        const remainderCents = totalCents - baseCents * parts;

        for (let i = 0; i < parts; i++) {
          const partCents = i === parts - 1 ? baseCents + remainderCents : baseCents;
          const fixedAmount = partCents / 100;
          await tx.orderSubAccount.create({
            data: {
              businessId,
              tableOrderId: order.id,
              label: `Parte ${i + 1}`,
              status: 'OPEN',
              fixedAmount,
              createdBy: user?.sub || 'system',
            },
          });
        }

        await tx.tableOrder.update({
          where: { id: order.id },
          data: {
            splitMode: 'EQUAL',
            splitVersion: newSplitVersion,
            discountPercent,
            discountAmount,
          },
        });

        await tx.orderSplitLog.create({
          data: {
            businessId,
            tableOrderId: order.id,
            action: 'SPLIT',
            userId: user?.sub || 'system',
            details: `División iniciada en modo EQUAL en ${parts} partes (total: ${orderTotal})`,
          },
        });
      }
      await this.markBillSupersededOnOrderModified(order.id, tx);
    });

    return this.getActiveTableOrder(businessId, tableId);
  }

  /**
   * 171a - Mueve un renglón (o cantidad) de una subcuenta a otra en modo ITEMS.
   */
  async moveSplitItem(
    businessId: string,
    tableId: string,
    dto: MoveSplitItemDto,
    user: JwtPayload,
  ) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { salonProfile: true },
    });
    if (business?.salonProfile === 'TALLER') {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'NOT_AVAILABLE',
        message: 'La división de cuentas no está disponible para el perfil Taller',
      });
    }

    const order = await this.prisma.tableOrder.findFirst({
      where: { tableId, businessId, status: TableOrderStatus.OPEN },
      include: {
        items: true,
        subAccounts: true,
      },
    });
    if (!order) {
      throw new NotFoundException('No hay un pedido abierto para esta mesa');
    }

    if (order.splitMode !== 'ITEMS') {
      throw new BadRequestException('Solo se pueden mover productos en modo ITEMS');
    }

    if (dto.splitVersion !== undefined && dto.splitVersion !== order.splitVersion) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'SPLIT_VERSION_CONFLICT',
        message: 'La cuenta fue modificada por otro usuario. Recargue para ver los cambios.',
      });
    }

    const destAccount = order.subAccounts.find((sa) => sa.id === dto.toSubAccountId);
    if (!destAccount) {
      throw new NotFoundException('Subcuenta de destino no encontrada');
    }
    if (destAccount.status !== 'OPEN') {
      throw new BadRequestException('No se pueden mover productos a una subcuenta pagada');
    }

    const item = order.items.find((i) => i.id === dto.itemId);
    if (!item) {
      throw new NotFoundException('Ítem de pedido no encontrado');
    }

    const sourceAccount = order.subAccounts.find((sa) => sa.id === item.subAccountId);
    if (sourceAccount && sourceAccount.status === 'PAID') {
      throw new BadRequestException('No se pueden mover productos de una subcuenta pagada');
    }

    if (item.subAccountId === dto.toSubAccountId) {
      return this.getActiveTableOrder(businessId, tableId);
    }

    const currentQty = Number(item.quantity);
    const moveQty = dto.qty !== undefined ? round3(dto.qty) : currentQty;

    if (moveQty <= 0 || moveQty > currentQty) {
      throw new BadRequestException(`Cantidad inválida para mover (disponible: ${currentQty}, solicitado: ${moveQty})`);
    }

    const newSplitVersion = order.splitVersion + 1;

    await this.prisma.$transaction(async (tx) => {
      if (moveQty === currentQty) {
        await tx.tableOrderItem.update({
          where: { id: item.id },
          data: { subAccountId: dto.toSubAccountId },
        });
      } else {
        const remainingQty = round3(currentQty - moveQty);
        await tx.tableOrderItem.update({
          where: { id: item.id },
          data: { quantity: remainingQty },
        });

        await tx.tableOrderItem.create({
          data: {
            tableOrderId: order.id,
            productId: item.productId,
            productName: item.productName,
            unitPrice: item.unitPrice,
            quantity: moveQty,
            notes: item.notes,
            waiterId: item.waiterId,
            waiterName: item.waiterName,
            kitchenRoundId: item.kitchenRoundId,
            sentAt: item.sentAt,
            subAccountId: dto.toSubAccountId,
          },
        });
      }

      await tx.tableOrder.update({
        where: { id: order.id },
        data: { splitVersion: newSplitVersion },
      });

      await tx.orderSplitLog.create({
        data: {
          businessId,
          tableOrderId: order.id,
          action: 'MOVE',
          userId: user?.sub || 'system',
          details: `Movido ${moveQty} de "${item.productName}" a "${destAccount.label}"`,
        },
      });
      await this.markBillSupersededOnOrderModified(order.id, tx);
    });

    return this.getActiveTableOrder(businessId, tableId);
  }

  /**
   * 171a - Agrega una subcuenta adicional a la orden dividida (máximo 12).
   */
  async addSubAccount(
    businessId: string,
    tableId: string,
    dto: AddSubAccountDto,
    user: JwtPayload,
  ) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { salonProfile: true, taxRate: true },
    });
    if (business?.salonProfile === 'TALLER') {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'NOT_AVAILABLE',
        message: 'La división de cuentas no está disponible para el perfil Taller',
      });
    }

    const order = await this.prisma.tableOrder.findFirst({
      where: { tableId, businessId, status: TableOrderStatus.OPEN },
      include: {
        items: true,
        subAccounts: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!order) {
      throw new NotFoundException('No hay un pedido abierto para esta mesa');
    }

    if (!order.splitMode) {
      throw new BadRequestException('La cuenta no ha sido dividida aún');
    }

    if (dto.splitVersion !== undefined && dto.splitVersion !== order.splitVersion) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'SPLIT_VERSION_CONFLICT',
        message: 'La cuenta fue modificada por otro usuario. Recargue para ver los cambios.',
      });
    }

    if (order.subAccounts.length >= 12) {
      throw new BadRequestException('Máximo 12 subcuentas permitidas');
    }

    const nextIndex = order.subAccounts.length;
    const label = dto.label?.trim() || (order.splitMode === 'ITEMS' ? `Cuenta ${String.fromCharCode(65 + nextIndex)}` : `Parte ${nextIndex + 1}`);

    const newSplitVersion = order.splitVersion + 1;

    await this.prisma.$transaction(async (tx) => {
      if (order.splitMode === 'ITEMS') {
        await tx.orderSubAccount.create({
          data: {
            businessId,
            tableOrderId: order.id,
            label,
            status: 'OPEN',
            createdBy: user?.sub || 'system',
          },
        });
      } else {
        const openAccounts = order.subAccounts.filter((sa) => sa.status === 'OPEN');
        let remainingTotal = 0;
        for (const sa of openAccounts) {
          remainingTotal += Number(sa.fixedAmount || 0);
        }
        remainingTotal = Math.round(remainingTotal * 100) / 100;

        const totalOpen = openAccounts.length + 1;
        const totalCents = Math.round(remainingTotal * 100);
        const baseCents = Math.floor(totalCents / totalOpen);
        const remainderCents = totalCents - baseCents * totalOpen;

        for (let i = 0; i < openAccounts.length; i++) {
          const partCents = baseCents;
          await tx.orderSubAccount.update({
            where: { id: openAccounts[i].id },
            data: { fixedAmount: partCents / 100 },
          });
        }

        const lastPartCents = baseCents + remainderCents;
        await tx.orderSubAccount.create({
          data: {
            businessId,
            tableOrderId: order.id,
            label,
            status: 'OPEN',
            fixedAmount: lastPartCents / 100,
            createdBy: user?.sub || 'system',
          },
        });
      }

      await tx.tableOrder.update({
        where: { id: order.id },
        data: { splitVersion: newSplitVersion },
      });

      await tx.orderSplitLog.create({
        data: {
          businessId,
          tableOrderId: order.id,
          action: 'ADD_ACCOUNT',
          userId: user?.sub || 'system',
          details: `Agregada subcuenta "${label}"`,
        },
      });
      await this.markBillSupersededOnOrderModified(order.id, tx);
    });

    return this.getActiveTableOrder(businessId, tableId);
  }

  /**
   * 171a - Junta dos subcuentas abiertas en una sola.
   */
  async mergeSubAccounts(
    businessId: string,
    tableId: string,
    dto: MergeSubAccountsDto,
    user: JwtPayload,
  ) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { salonProfile: true },
    });
    if (business?.salonProfile === 'TALLER') {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'NOT_AVAILABLE',
        message: 'La división de cuentas no está disponible para el perfil Taller',
      });
    }

    if (dto.fromSubAccountId === dto.toSubAccountId) {
      throw new BadRequestException('Las subcuentas origen y destino deben ser distintas');
    }

    const order = await this.prisma.tableOrder.findFirst({
      where: { tableId, businessId, status: TableOrderStatus.OPEN },
      include: {
        items: true,
        subAccounts: true,
      },
    });
    if (!order) {
      throw new NotFoundException('No hay un pedido abierto para esta mesa');
    }

    if (dto.splitVersion !== undefined && dto.splitVersion !== order.splitVersion) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'SPLIT_VERSION_CONFLICT',
        message: 'La cuenta fue modificada por otro usuario. Recargue para ver los cambios.',
      });
    }

    const fromAccount = order.subAccounts.find((sa) => sa.id === dto.fromSubAccountId);
    const toAccount = order.subAccounts.find((sa) => sa.id === dto.toSubAccountId);

    if (!fromAccount || !toAccount) {
      throw new NotFoundException('Una o ambas subcuentas no fueron encontradas');
    }

    if (fromAccount.status !== 'OPEN' || toAccount.status !== 'OPEN') {
      throw new BadRequestException('Solo se pueden combinar subcuentas abiertas');
    }

    const newSplitVersion = order.splitVersion + 1;

    await this.prisma.$transaction(async (tx) => {
      if (order.splitMode === 'ITEMS') {
        await tx.tableOrderItem.updateMany({
          where: { tableOrderId: order.id, subAccountId: fromAccount.id },
          data: { subAccountId: toAccount.id },
        });
      } else {
        const newFixedAmount = Math.round((Number(toAccount.fixedAmount || 0) + Number(fromAccount.fixedAmount || 0)) * 100) / 100;
        await tx.orderSubAccount.update({
          where: { id: toAccount.id },
          data: { fixedAmount: newFixedAmount },
        });
      }

      await tx.orderSubAccount.delete({
        where: { id: fromAccount.id },
      });

      await tx.tableOrder.update({
        where: { id: order.id },
        data: { splitVersion: newSplitVersion },
      });

      await tx.orderSplitLog.create({
        data: {
          businessId,
          tableOrderId: order.id,
          action: 'MERGE',
          userId: user?.sub || 'system',
          details: `Subcuenta "${fromAccount.label}" combinada en "${toAccount.label}"`,
        },
      });
      await this.markBillSupersededOnOrderModified(order.id, tx);
    });

    return this.getActiveTableOrder(businessId, tableId);
  }

  /**
   * 171a - Deshace ("rebobina") la división de la orden volviendo a una cuenta única normal.
   * Si alguna subcuenta ya está pagada -> 409 SPLIT_HAS_PAID_ACCOUNTS.
   */
  async undoSplitOrder(
    businessId: string,
    tableId: string,
    dto: UndoSplitDto,
    user: JwtPayload,
  ) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { salonProfile: true },
    });
    if (business?.salonProfile === 'TALLER') {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'NOT_AVAILABLE',
        message: 'La división de cuentas no está disponible para el perfil Taller',
      });
    }

    const order = await this.prisma.tableOrder.findFirst({
      where: { tableId, businessId, status: TableOrderStatus.OPEN },
      include: {
        items: true,
        subAccounts: true,
      },
    });
    if (!order) {
      throw new NotFoundException('No hay un pedido abierto para esta mesa');
    }

    if (dto.splitVersion !== undefined && dto.splitVersion !== order.splitVersion) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'SPLIT_VERSION_CONFLICT',
        message: 'La cuenta fue modificada por otro usuario. Recargue para ver los cambios.',
      });
    }

    const paidAccounts = order.subAccounts.filter((sa) => sa.status === 'PAID');
    if (paidAccounts.length > 0) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'SPLIT_HAS_PAID_ACCOUNTS',
        message: 'No se puede deshacer la división porque hay subcuentas pagadas',
        paidAccounts: paidAccounts.map((sa) => ({
          id: sa.id,
          label: sa.label,
          saleId: sa.saleId,
        })),
      });
    }

    const newSplitVersion = order.splitVersion + 1;

    await this.prisma.$transaction(async (tx) => {
      await tx.tableOrderItem.updateMany({
        where: { tableOrderId: order.id },
        data: { subAccountId: null },
      });

      await tx.orderSubAccount.deleteMany({
        where: { tableOrderId: order.id },
      });

      await tx.tableOrder.update({
        where: { id: order.id },
        data: {
          splitMode: null,
          splitVersion: newSplitVersion,
        },
      });

      await tx.orderSplitLog.create({
        data: {
          businessId,
          tableOrderId: order.id,
          action: 'UNDO',
          userId: user?.sub || 'system',
          details: 'División deshecha. La orden vuelve a ser cuenta única normal.',
        },
      });
      await this.markBillSupersededOnOrderModified(order.id, tx);
    });

    return this.getActiveTableOrder(businessId, tableId);
  }

  /**
   * 171a - Establece el descuento a nivel de orden.
   */
  /**
   * 263a - Guarda la intención de propina en la orden activa o en una subcuenta específica.
   */
  async setOrderTip(
    businessId: string,
    tableId: string,
    dto: SetOrderTipDto,
  ) {
    const policies = await this.policiesService.get(businessId);
    const mode = (dto.mode || '').toUpperCase().trim();
    if (!['NONE', 'PERCENT', 'CUSTOM'].includes(mode)) {
      throw new BadRequestException('Modo de propina inválido (use NONE, PERCENT o CUSTOM)');
    }
    if (mode !== 'NONE' && !policies.tipEnabled) {
      throw new UnprocessableEntityException({
        statusCode: 422,
        error: 'Unprocessable Entity',
        code: 'TIP_DISABLED',
        message: 'La propina opcional no está habilitada en las políticas de este negocio',
      });
    }

    const order = await this.prisma.tableOrder.findFirst({
      where: { tableId, businessId, status: TableOrderStatus.OPEN },
      include: { subAccounts: true },
    });
    if (!order) {
      throw new NotFoundException('No hay un pedido abierto para esta mesa');
    }

    let tipData: {
      tipMode: string;
      tipPercent: number | null;
      tipAmount: number | null;
      tipCurrency: string | null;
    };

    if (mode === 'NONE') {
      tipData = {
        tipMode: 'NONE',
        tipPercent: null,
        tipAmount: null,
        tipCurrency: null,
      };
    } else if (mode === 'PERCENT') {
      const percent = dto.percent !== undefined ? Number(dto.percent) : Number((policies as any).tipDefaultPercent ?? 10);
      if (!Number.isFinite(percent) || percent <= 0 || percent > 100) {
        throw new BadRequestException('Porcentaje de propina inválido');
      }
      tipData = {
        tipMode: 'PERCENT',
        tipPercent: percent,
        tipAmount: null,
        tipCurrency: 'NIO',
      };
    } else {
      const amount = Number(dto.amount);
      if (!Number.isFinite(amount) || amount <= 0) {
        throw new BadRequestException('El monto de la propina debe ser mayor a cero');
      }
      const currency = (dto.currency || 'NIO').toUpperCase().trim();
      if (!['NIO', 'USD'].includes(currency)) {
        throw new BadRequestException('Moneda de propina inválida (use NIO o USD)');
      }
      tipData = {
        tipMode: 'CUSTOM',
        tipPercent: null,
        tipAmount: Math.round(amount * 100) / 100,
        tipCurrency: currency,
      };
    }

    if (dto.subAccountId) {
      const subAccount = (order.subAccounts || []).find((sa) => sa.id === dto.subAccountId);
      if (!subAccount) {
        throw new NotFoundException('Subcuenta no encontrada en este pedido');
      }
      if (subAccount.status === 'PAID') {
        throw new BadRequestException('No se puede modificar la propina de una subcuenta ya cobrada');
      }
      await this.prisma.orderSubAccount.update({
        where: { id: subAccount.id },
        data: tipData,
      });
    } else {
      await this.prisma.tableOrder.update({
        where: { id: order.id },
        data: tipData,
      });
    }

    return this.getActiveTableOrder(businessId, tableId);
  }

  async setOrderDiscount(
    businessId: string,
    tableId: string,
    dto: SetOrderDiscountDto,
    user: JwtPayload,
    userPermissions?: ResolvedUserPermissionsContext,
  ) {
    const discountOverride = userPermissions?.enabled
      ? userPermissions.overrides.flags.applyDiscounts
      : undefined;
    const requestedDiscountPercent = dto.discountPercent !== undefined ? dto.discountPercent : 0;
    const requestedDiscountAmount = dto.discountAmount !== undefined ? dto.discountAmount : 0;
    if (discountOverride === false && (requestedDiscountPercent > 0 || requestedDiscountAmount > 0)) {
      throw new ForbiddenException({
        statusCode: 403,
        code: 'MODULE_PERMISSION_DENIED',
        message: 'No tenés permiso para hacer esto.',
      });
    }
    if (discountOverride !== true && user?.role === UserRole.WAITER) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        message: 'Los meseros no tienen permiso para aplicar o modificar descuentos',
      });
    }

    const order = await this.prisma.tableOrder.findFirst({
      where: { tableId, businessId, status: TableOrderStatus.OPEN },
    });
    if (!order) {
      throw new NotFoundException('No hay un pedido abierto para esta mesa');
    }

    await this.assertCanMutateEqualSplitOrder(order.id, order.splitMode);

    const discountPercent = dto.discountPercent !== undefined ? dto.discountPercent : 0;
    const discountAmount = dto.discountAmount !== undefined ? dto.discountAmount : 0;

    await this.prisma.tableOrder.update({
      where: { id: order.id },
      data: {
        discountPercent,
        discountAmount,
        splitVersion: { increment: 1 },
      },
    });

    if (order.splitMode === 'EQUAL') {
      await this.recalculateEqualSplitAmountsIfNeeded(businessId, order.id);
    }
    await this.markBillSupersededOnOrderModified(order.id);

    return this.getActiveTableOrder(businessId, tableId);
  }

  /**
   * 267a - "Pedir la cuenta" (precuenta):
   * - Cambia bill_status a REQUESTED
   * - Crea fila en table_order_bills con snapshot del cálculo único (267a0)
   * - No cierra la mesa ni crea venta
   * - Idempotente por clientRequestId
   */
  async requestTableBill(
    businessId: string,
    tableId: string,
    dto: RequestTableBillDto,
    user: JwtPayload,
  ) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        id: true,
        name: true,
        posAddress: true,
        posPhone: true,
        whatsappNumber: true,
        taxId: true,
        currency: true,
        salonProfile: true,
        taxRate: true,
        taxEnabled: true,
        taxIncluded: true,
        useListPrice: true,
      },
    });
    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }
    if (business.salonProfile === 'TALLER') {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'NOT_AVAILABLE',
        message: 'La solicitud de cuenta (precuenta) solo está disponible para restaurantes, comedores y bares',
      });
    }

    const table = await this.prisma.restaurantTable.findFirst({
      where: { id: tableId, businessId, isActive: true },
      include: {
        zone: { select: { id: true, name: true } },
      },
    });
    if (!table) {
      throw new NotFoundException('Mesa no encontrada');
    }

    const cleanClientReqId = dto?.clientRequestId?.trim() || null;
    if (cleanClientReqId) {
      const existingBill = await this.prisma.tableOrderBill.findUnique({
        where: {
          businessId_clientRequestId: {
            businessId,
            clientRequestId: cleanClientReqId,
          },
        },
      });
      if (existingBill) {
        const isReprint = Boolean((existingBill.snapshot as any)?.isReprint ?? existingBill.sequence > 1);
        const tableOrder = await this.getActiveTableOrder(businessId, tableId).catch(() => null);
        const receiptSettings = await this.getReceiptSettingsForBill(businessId);
        return {
          bill: this.formatBillResponse(existingBill, isReprint),
          isReprint,
          tableOrder,
          receiptSettings,
        };
      }
    }

    // Si el cuerpo incluye intención de propina, reutilizamos la lógica de setOrderTip (263a)
    if (dto?.tip) {
      await this.setOrderTip(businessId, tableId, {
        subAccountId: dto.subAccountId,
        mode: dto.tip.mode,
        percent: dto.tip.percent,
        amount: dto.tip.amount,
        currency: dto.tip.currency,
      });
    }

    const openOrder = await this.prisma.tableOrder.findFirst({
      where: { tableId, businessId, status: TableOrderStatus.OPEN },
      include: {
        items: {
          include: {
            product: {
              select: ORDER_ITEM_PRODUCT_SELECT,
            },
          },
          orderBy: { createdAt: 'asc' },
        },
        subAccounts: {
          orderBy: { createdAt: 'asc' },
        },
        table: {
          select: {
            id: true,
            number: true,
            capacity: true,
            shape: true,
            zoneId: true,
            zone: { select: { id: true, name: true } },
          },
        },
        assignedWaiter: {
          select: { id: true, name: true },
        },
      },
    });

    if (!openOrder) {
      const latestOrder = await this.prisma.tableOrder.findFirst({
        where: { tableId, businessId },
        orderBy: { createdAt: 'desc' },
        select: { id: true, status: true },
      });
      if (!latestOrder) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'EMPTY_ORDER',
          message: 'La mesa no tiene productos para pedir la cuenta',
        });
      }
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'EMPTY_ORDER',
        message: 'La mesa no tiene un pedido abierto con productos para pedir la cuenta',
      });
    }

    if (!openOrder.items || openOrder.items.length === 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'EMPTY_ORDER',
        message: 'La mesa no tiene productos para pedir la cuenta',
      });
    }

    let targetSubAccount: any = null;
    if (dto?.subAccountId) {
      targetSubAccount = (openOrder.subAccounts || []).find((sa) => sa.id === dto.subAccountId);
      if (!targetSubAccount) {
        throw new NotFoundException({
          statusCode: 404,
          error: 'Not Found',
          code: 'SUB_ACCOUNT_NOT_FOUND',
          message: 'Subcuenta no encontrada en la orden',
        });
      }
      if (targetSubAccount.status === 'PAID') {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'SUB_ACCOUNT_ALREADY_PAID',
          message: 'Esta subcuenta ya fue cobrada',
        });
      }
      if (openOrder.splitMode === 'ITEMS') {
        const saItems = openOrder.items.filter((i) => i.subAccountId === targetSubAccount.id);
        if (saItems.length === 0) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'EMPTY_ORDER',
            message: 'La subcuenta no tiene productos para pedir la cuenta',
          });
        }
      }
    }

    // Resolver nombre del solicitante (sin FK a users: el mesero vive en pos_waiters)
    const requestedById = user?.sub || 'unknown';
    const requestedByRole = user?.role || 'CAJERO';
    let requestedByName = '';
    if (user?.role === UserRole.WAITER) {
      if (user.waiterName) {
        requestedByName = user.waiterName;
      } else {
        const waiter = await this.prisma.waiter.findFirst({
          where: { id: user.sub, businessId },
          select: { name: true },
        });
        requestedByName = waiter?.name || 'Mesero';
      }
    } else {
      const dbUser = user?.sub
        ? await this.prisma.user.findUnique({
            where: { id: user.sub },
            select: { name: true, email: true },
          })
        : null;
      requestedByName = dbUser?.name || dbUser?.email || user?.email || requestedByRole;
    }

    const policies = await this.policiesService.get(businessId);
    const labels = getSalonLabels(business.salonProfile);
    const tableLabel = formatTableDisplayName(labels.table, openOrder.table?.number || table.number);

    // Construir totales y líneas usando el cálculo único del 267a0
    let billLines: any[] = [];
    let subtotal = 0;
    let discountPercent = Number(openOrder.discountPercent || 0);
    let discountAmount = 0;
    let subtotalBeforeTax = 0;
    let taxEnabled = Boolean(business.taxEnabled);
    let taxIncluded = Boolean(business.taxIncluded);
    let taxRate = business.taxEnabled === false ? 0 : Number(business.taxRate ?? 15);
    let taxAmount = 0;
    let total = 0;
    let subAccountLabel: string | null = null;

    if (targetSubAccount) {
      subAccountLabel = targetSubAccount.label;
      if (openOrder.splitMode === 'EQUAL') {
        const sorted = sortSubAccountsDeterministically(openOrder.subAccounts);
        const splitResult = calculateEqualSplitItems(openOrder, sorted, targetSubAccount.id, business);
        const fixed = Number(targetSubAccount.fixedAmount || 0);
        const saTaxable = Math.max(0, splitResult.targetSubtotal - splitResult.saDiscount);
        let saTax = 0;
        const effectiveRate = business.taxEnabled === false ? 0 : Number(business.taxRate || 0);
        if (effectiveRate > 0) {
          if (business.taxIncluded) {
            saTax = Math.round((saTaxable - saTaxable / (1 + effectiveRate / 100)) * 100) / 100;
          } else {
            saTax = Math.round(saTaxable * (effectiveRate / 100) * 100) / 100;
          }
        }
        subtotal = splitResult.targetSubtotal;
        discountAmount = splitResult.saDiscount;
        subtotalBeforeTax = saTaxable;
        taxAmount = saTax;
        taxRate = effectiveRate;
        total = fixed;
        billLines = splitResult.items.map((it) => ({
          productId: it.productId || null,
          productName: it.productName,
          quantity: it.quantity,
          unitPrice: it.unitPrice,
          subtotal: it.subtotal,
          discount: it.discount || 0,
        }));
      } else {
        // ITEMS subaccount
        const { subAccountsMap } = this.computeItemsSplitSubAccountTotals(openOrder, business);
        const saTotals = subAccountsMap.get(targetSubAccount.id);
        if (!saTotals) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'EMPTY_ORDER',
            message: 'La subcuenta no tiene productos para pedir la cuenta',
          });
        }
        const saCalc = saTotals.calc;
        subtotal = saCalc.subtotal;
        discountAmount = saCalc.discountAmount;
        subtotalBeforeTax = saCalc.subtotalBeforeTax;
        taxEnabled = saCalc.taxEnabled;
        taxIncluded = saCalc.taxIncluded;
        taxRate = saCalc.taxRate;
        taxAmount = saCalc.taxAmount;
        total = saCalc.total;
        const saRawItems = openOrder.items.filter((i) => i.subAccountId === targetSubAccount.id);
        billLines = saCalc.lines.map((l, idx) => ({
          id: saRawItems[idx]?.id || null,
          productId: l.productId,
          productName: l.productName,
          quantity: l.quantity,
          unitPrice: l.unitPrice,
          subtotal: l.subtotal,
          discount: l.discount,
          manualDiscountShare: l.manualDiscountShare,
          taxable: l.taxable,
          taxRate: l.taxRate,
          taxAmount: l.taxAmount,
          notes: saRawItems[idx]?.notes || null,
        }));
      }
    } else {
      // Orden completa
      const orderCalc = this.computeOrderTotals(
        openOrder.items,
        {
          discountPercent: openOrder.discountPercent,
          discountAmount: openOrder.discountAmount,
        },
        business,
      );
      subtotal = orderCalc.subtotal;
      discountAmount = orderCalc.discountAmount;
      subtotalBeforeTax = orderCalc.subtotalBeforeTax;
      taxEnabled = orderCalc.taxEnabled;
      taxIncluded = orderCalc.taxIncluded;
      taxRate = orderCalc.taxRate;
      taxAmount = orderCalc.taxAmount;
      total = orderCalc.total;
      billLines = orderCalc.lines.map((l, idx) => ({
        id: openOrder.items[idx]?.id || null,
        productId: l.productId,
        productName: l.productName,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        subtotal: l.subtotal,
        discount: l.discount,
        manualDiscountShare: l.manualDiscountShare,
        taxable: l.taxable,
        taxRate: l.taxRate,
        taxAmount: l.taxAmount,
        notes: openOrder.items[idx]?.notes || null,
      }));
    }

    // Propina elegida (263): se muestra como información en el snapshot y en totalWithTip,
    // sin alterar el total a pagar (total).
    const tipSource = targetSubAccount && targetSubAccount.tipMode ? targetSubAccount : openOrder;
    const rawTipMode = tipSource?.tipMode || null;
    const rawTipPercent = tipSource?.tipPercent != null ? Number(tipSource.tipPercent) : null;
    const rawTipCustomAmount = tipSource?.tipAmount != null ? Number(tipSource.tipAmount) : null;
    const rawTipCurrency = tipSource?.tipCurrency || 'NIO';

    let resolvedTipAmount = 0;
    let resolvedTipMode: string | null = rawTipMode;
    let resolvedTipPercent: number | null = null;
    let resolvedTipCurrency: string | null = null;

    if (policies.tipEnabled && rawTipMode && rawTipMode !== 'NONE') {
      if (rawTipMode === 'PERCENT' && rawTipPercent && rawTipPercent > 0) {
        resolvedTipPercent = rawTipPercent;
        resolvedTipAmount = calculateTipFromTotal(total, rawTipPercent);
        resolvedTipCurrency = 'NIO';
      } else if (rawTipMode === 'CUSTOM' && rawTipCustomAmount && rawTipCustomAmount > 0) {
        resolvedTipAmount = Math.round(rawTipCustomAmount * 100) / 100;
        resolvedTipCurrency = rawTipCurrency;
      }
    } else if (rawTipMode === 'NONE') {
      resolvedTipMode = 'NONE';
    } else {
      resolvedTipMode = null;
    }

    const totalWithTip = Math.round((total + resolvedTipAmount) * 100) / 100;
    const now = new Date();

    const baseSnapshot: any = {
      businessName: business.name,
      businessAddress: business.posAddress || null,
      businessPhone: business.posPhone || business.whatsappNumber || null,
      businessTaxId: business.taxId || null,
      currency: business.currency || 'NIO',
      tableId: openOrder.tableId,
      tableNumber: openOrder.table?.number || table.number,
      tableLabel,
      zoneName: openOrder.table?.zone?.name || table.zone?.name || 'Sin zona',
      subAccountId: targetSubAccount ? targetSubAccount.id : null,
      subAccountLabel,
      splitMode: openOrder.splitMode || null,
      waiterId: openOrder.assignedWaiter?.id || openOrder.openedByWaiterId || null,
      waiterName: openOrder.assignedWaiter?.name || openOrder.openedByWaiterName || null,
      customerName: openOrder.customerName || null,
      requestedById,
      requestedByRole,
      requestedByName,
      requestedAt: now.toISOString(),
      lines: billLines,
      items: billLines,
      subtotal,
      discountPercent,
      discountAmount,
      discountTotal: discountAmount,
      subtotalBeforeTax,
      taxEnabled,
      taxIncluded,
      taxRate,
      taxAmount,
      taxTotal: taxAmount,
      total,
      tipMode: resolvedTipMode,
      tipPercent: resolvedTipPercent,
      tipAmount: resolvedTipAmount,
      tipCurrency: resolvedTipCurrency,
      tip:
        resolvedTipMode && resolvedTipMode !== 'NONE' && resolvedTipAmount > 0
          ? {
              mode: resolvedTipMode,
              percent: resolvedTipPercent,
              amount: resolvedTipAmount,
              currency: resolvedTipCurrency || 'NIO',
            }
          : null,
      totalWithTip,
      legend: 'Cuenta. No es un comprobante de pago.',
      disclaimer: 'Cuenta. No es un comprobante de pago.',
    };

    const targetSubId = targetSubAccount ? targetSubAccount.id : null;

    const { createdBill, isReprint } = await this.prisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<Array<{ id: string; status: TableOrderStatus }>>`
        SELECT id, status
        FROM pos_table_orders
        WHERE id = ${openOrder.id}
        FOR UPDATE
      `;
      if (!lockedRows.length || lockedRows[0].status !== TableOrderStatus.OPEN) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'ORDER_NOT_OPEN',
          message: 'La orden ya no está abierta',
        });
      }

      if (cleanClientReqId) {
        const dup = await tx.tableOrderBill.findUnique({
          where: {
            businessId_clientRequestId: {
              businessId,
              clientRequestId: cleanClientReqId,
            },
          },
        });
        if (dup) {
          const dupReprint = Boolean((dup.snapshot as any)?.isReprint ?? dup.sequence > 1);
          return { createdBill: dup, isReprint: dupReprint };
        }
      }

      const prevBills = await tx.tableOrderBill.findMany({
        where: {
          tableOrderId: openOrder.id,
          subAccountId: targetSubId,
        },
        orderBy: { sequence: 'desc' },
      });

      const lastBill = prevBills.length > 0 ? prevBills[0] : null;
      const nextSequence = lastBill ? lastBill.sequence + 1 : 1;
      const sameConsumption = lastBill
        ? this.isSameBillConsumption(lastBill.snapshot, baseSnapshot)
        : false;
      const computedIsReprint = nextSequence > 1 && sameConsumption;

      const activePrevBills = prevBills.filter((b) => b.status === 'ACTIVE');
      if (activePrevBills.length > 0) {
        const supReason = sameConsumption ? 'REPRINT' : 'ORDER_MODIFIED';
        await tx.tableOrderBill.updateMany({
          where: {
            id: { in: activePrevBills.map((b) => b.id) },
          },
          data: {
            status: 'SUPERSEDED',
            supersededReason: supReason,
            supersededAt: now,
          },
        });
      }

      const finalSnapshot = {
        ...baseSnapshot,
        sequence: nextSequence,
        isReprint: computedIsReprint,
      };

      const bill = await tx.tableOrderBill.create({
        data: {
          businessId,
          tableOrderId: openOrder.id,
          tableId: openOrder.tableId,
          subAccountId: targetSubId,
          sequence: nextSequence,
          status: 'ACTIVE',
          requestedById,
          requestedByRole,
          requestedByName,
          snapshot: finalSnapshot,
          clientRequestId: cleanClientReqId,
          createdAt: now,
        },
      });

      await tx.tableOrder.update({
        where: { id: openOrder.id },
        data: {
          billStatus: 'REQUESTED',
          billRequestedAt: now,
          billRequestedByName: requestedByName,
        },
      });

      return { createdBill: bill, isReprint: computedIsReprint };
    });

    await this.auditService.record({
      businessId,
      userId: requestedById,
      userRole: requestedByRole,
      action: 'TABLE_BILL_REQUESTED',
      entityType: 'TableOrderBill',
      entityId: createdBill.id,
      after: {
        tableOrderId: openOrder.id,
        tableId: openOrder.tableId,
        subAccountId: createdBill.subAccountId,
        sequence: createdBill.sequence,
        isReprint,
        total,
        tipAmount: resolvedTipAmount,
        totalWithTip,
      },
    });

    const [updatedOrder, receiptSettings] = await Promise.all([
      this.getActiveTableOrder(businessId, tableId),
      this.getReceiptSettingsForBill(businessId),
    ]);

    return {
      bill: this.formatBillResponse(createdBill, isReprint),
      isReprint,
      tableOrder: updatedOrder,
      receiptSettings,
    };
  }

  /**
   * 267a - Historial de cuentas de la orden de la mesa.
   */
  async getTableOrderBills(businessId: string, tableId: string, orderId?: string) {
    let targetOrderId = orderId?.trim() || null;

    if (!targetOrderId) {
      const openOrder = await this.prisma.tableOrder.findFirst({
        where: { tableId, businessId, status: TableOrderStatus.OPEN },
        select: { id: true },
      });
      if (openOrder) {
        targetOrderId = openOrder.id;
      } else {
        const latestOrder = await this.prisma.tableOrder.findFirst({
          where: { tableId, businessId },
          orderBy: { createdAt: 'desc' },
          select: { id: true },
        });
        if (!latestOrder) {
          return [];
        }
        targetOrderId = latestOrder.id;
      }
    }

    const bills = await this.prisma.tableOrderBill.findMany({
      where: {
        businessId,
        tableOrderId: targetOrderId,
      },
      orderBy: [{ createdAt: 'desc' }, { sequence: 'desc' }],
    });

    return bills.map((b) =>
      this.formatBillResponse(
        b,
        Boolean((b.snapshot as any)?.isReprint ?? b.sequence > 1),
      ),
    );
  }

  /**
   * 267a - Cancela la solicitud de cuenta (vuelve a bill_status = 'NONE' y marca las cuentas activas como CANCELLED).
   */
  async cancelTableBillRequest(
    businessId: string,
    tableId: string,
    subAccountId?: string,
    user?: JwtPayload,
  ) {
    const order = await this.prisma.tableOrder.findFirst({
      where: { tableId, businessId, status: TableOrderStatus.OPEN },
    });
    if (!order) {
      throw new NotFoundException('No hay un pedido abierto para esta mesa');
    }

    const now = new Date();
    await this.prisma.$transaction(async (tx) => {
      const whereClause: any = {
        tableOrderId: order.id,
        status: 'ACTIVE',
      };
      if (subAccountId) {
        whereClause.subAccountId = subAccountId;
      }

      await tx.tableOrderBill.updateMany({
        where: whereClause,
        data: {
          status: 'CANCELLED',
          supersededReason: 'CANCELLED_BY_USER',
          supersededAt: now,
        },
      });

      const remainingActive = await tx.tableOrderBill.count({
        where: {
          tableOrderId: order.id,
          status: 'ACTIVE',
        },
      });

      if (remainingActive === 0 || !subAccountId) {
        await tx.tableOrder.update({
          where: { id: order.id },
          data: {
            billStatus: 'NONE',
            billRequestedAt: null,
            billRequestedByName: null,
            billVersion: { increment: 1 },
          },
        });
      }
    });

    this.logger.log(
      `[cancelTableBillRequest] Solicitud de cuenta cancelada para mesa ${tableId} (orden ${order.id}) por ${user?.sub || 'system'}`,
    );

    return {
      success: true,
      tableOrder: await this.getActiveTableOrder(businessId, tableId),
    };
  }
}


