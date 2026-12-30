import * as crypto from "crypto";
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from "@nestjs/common";
import {
  BusinessProductStatus,
  BusinessProductType,
  CreditAccountStatus,
  CreditInstallmentStatus,
  MovementType,
  PosDeviceStatus,
  PosPaymentMethod,
  Prisma,
  PurchaseStatus,
  StockMovementType,
  UserRole,
} from "@prisma/client";
import { PrismaService } from "../../../prisma/prisma.service";
import { JwtPayload } from "../../../common/types/jwt-payload.interface";
import { PosDevicesService } from "../devices/pos-devices.service";
import { hashDeviceSecret, timingSafeHexEqual } from "../devices/offline-pin-crypto.util";
import { PoliciesService } from "../policies/policies.service";
import { AuditService } from "../audit/audit.service";
import { BatchesService } from "../batches/batches.service";
import { ExchangeRateService } from "../exchange-rate/exchange-rate.service";
import { BusinessProductsService } from "../../business-products/business-products.service";
import { SharedCatalogService } from "../shared-catalog/shared-catalog.service";
import { resolveBranchAccess } from "../../../common/utils/branch-access.util";
import {
  resolveUsersPermissionsForBusiness,
  ResolvedUserPermissionsContext,
} from "../../../common/utils/user-permissions.util";
import { evaluateModulePermissionRequirement } from "../../../common/guards/module-permissions.guard";
import { PermissionRequirement } from "../../../common/decorators/require-permission.decorator";
import { getSalePaymentBreakdown } from "../cash-register/pos-cash.utils";
import {
  calculateSaleTotals,
  RawSaleItemCalculationInput,
} from "../sales/utils/sale-calculation.util";
import { round3, validateProductQuantity } from "../products/product-unit.util";
import { resolvePurchaseFinancials } from "../purchases/purchase-financials.util";
import {
  isPharmacyIndustry,
  parsePharmacyItemType,
  resolvePharmacyItemTypeForCategory,
} from "../products/product-industry-rules.util";
import { assertNotVariantParent } from "../products/variant.utils";
import { buildRecipeBreakdown } from "../../../common/utils/recipe.util";
import { WarrantiesService, WarrantySaleItemInput } from "../warranties/warranties.service";
import { PushService } from "../push/push.service";
import { PushCategory } from "../push/push.constants";
import { DEFAULT_BUSINESS_TIMEZONE } from "../../../common/utils/date.util";
import {
  formatOfflineInvoiceNumber,
  normalizeOfflineCapabilities,
  OfflineCapabilities,
  parseInternalEan13Sequence,
  parseOfflineInvoiceNumber,
} from "./offline-capabilities.util";
import {
  OfflineBatchOperationDto,
  OfflineOperationType,
  ResolveOfflineReviewDto,
  SyncOfflineQueueBatchDto,
} from "./dto/offline-batch.dto";

export type OfflineOpResultStatus =
  | "APPLIED"
  | "ALREADY_APPLIED"
  | "NEEDS_REVIEW"
  | "REJECTED";

export interface OfflineBatchOperationResult {
  clientRequestId: string;
  type: OfflineOperationType;
  localId?: string;
  status: OfflineOpResultStatus;
  serverId?: string;
  invoiceNumber?: string;
  code?: string;
  message?: string;
  conflictData?: Record<string, any>;
}

class OpRejectedError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "OpRejectedError";
  }
}

interface ResolvedOpUser {
  id: string;
  name: string;
  role: UserRole;
  isActive: boolean;
}

const OFFLINE_PUSH_MAX_AGE_MS = 24 * 60 * 60 * 1000;

type OfflinePushEvent =
  | {
      type: "SALE";
      saleId: string;
      invoiceNumber: string;
      total: number;
      actorId: string;
      actorName: string;
      stockChanges: Array<{ productId: string; stockBefore: number }>;
    }
  | {
      type: "VOID" | "RETURN";
      entityId: string;
      saleId: string;
      invoiceNumber: string;
      amount: number;
      actorId: string;
      actorName: string;
      reason: string;
      approvedById: string | null;
    }
  | {
      type: "SHIFT_CLOSE";
      registerId: string;
      cashierName: string;
      differenceNio: number;
      differenceUsd: number | null;
    }
  | {
      type: "CREDIT_PAYMENT";
      paymentId: string;
      amount: number;
      actorId: string;
    };

interface OfflineDeferredEventCandidate {
  eventType: "OFFLINE_VOID" | "OFFLINE_RETURN" | "OFFLINE_SHIFT_DISCREPANCY";
  entityId: string;
  occurredAt: Date;
  actorId: string | null;
  approvedById: string | null;
  differenceNio?: number;
  differenceUsd?: number | null;
}

interface OfflineBatchPushCollector {
  saleStockTouched: Map<string, { firstBefore: number; latestOccurredAt: Date }>;
  salesApplied: Array<{
    saleId: string;
    invoiceNumber: string;
    total: number;
    actorId: string;
    actorName: string;
    occurredAt: Date;
  }>;
  voidsAndReturns: Array<{
    kind: "VOID" | "RETURN";
    entityId: string;
    saleId: string;
    invoiceNumber: string;
    amount: number;
    occurredAt: Date;
    actorId: string;
    actorName: string;
    reason: string;
    approvedById: string | null;
  }>;
  shiftCloses: Array<{
    registerId: string;
    cashierName: string;
    differenceNio: number;
    differenceUsd: number | null;
    occurredAt: Date;
  }>;
  creditPayments: Array<{
    paymentId: string;
    amount: number;
    occurredAt: Date;
    actorId: string;
  }>;
  deferredEvents: OfflineDeferredEventCandidate[];
}

interface HandlerOutcome {
  status: "APPLIED" | "ALREADY_APPLIED" | "NEEDS_REVIEW";
  serverId?: string;
  invoiceNumber?: string;
  code?: string;
  message?: string;
  conflictData?: Record<string, any>;
  reviewEntityType?:
    | "SHIFT"
    | "SALE"
    | "VOID"
    | "RETURN"
    | "PRODUCT"
    | "PURCHASE"
    | "CUSTOMER"
    | "CREDIT_SALE"
    | "CREDIT_PAYMENT"
    | "EXPENSE";
  reviewReason?: string;
  pushEvent?: OfflinePushEvent;
}

@Injectable()
export class OfflineBatchService {
  private readonly logger = new Logger(OfflineBatchService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly posDevicesService: PosDevicesService,
    private readonly policiesService: PoliciesService,
    private readonly auditService: AuditService,
    private readonly batchesService: BatchesService,
    private readonly exchangeRateService: ExchangeRateService,
    private readonly businessProductsService: BusinessProductsService,
    private readonly sharedCatalogService: SharedCatalogService,
    private readonly warrantiesService: WarrantiesService,
    private readonly pushService: PushService,
  ) {}

  async syncBatch(
    businessId: string,
    actor: JwtPayload,
    dto: SyncOfflineQueueBatchDto,
    headerDeviceId?: string,
    headerDeviceSecret?: string,
  ) {
    const rawDeviceId = (headerDeviceId || dto.deviceIdentifier || "").trim();
    if (!rawDeviceId) {
      throw new BadRequestException({
        statusCode: 400,
        error: "Bad Request",
        code: "DEVICE_ID_REQUIRED",
        message: "Se requiere identificar la computadora (x-device-id o deviceIdentifier).",
      });
    }

    const posSub = await this.prisma.businessProductSubscription.findUnique({
      where: {
        businessId_productType: {
          businessId,
          productType: BusinessProductType.POS,
        },
      },
      select: {
        id: true,
        status: true,
        offlineCapabilities: true,
      },
    });

    if (!posSub || posSub.status !== BusinessProductStatus.ACTIVE) {
      throw new ForbiddenException({
        statusCode: 403,
        error: "Forbidden",
        code: "MODULE_NOT_ENABLED",
        message: "El módulo POS no está habilitado para este negocio.",
      });
    }

    const resolvedSyncDevice = await this.posDevicesService.resolveOfflineSyncDevice(
      businessId,
      actor,
      rawDeviceId,
      headerDeviceSecret,
    );
    const device = resolvedSyncDevice.device;
    const deviceSeriesPrefix = resolvedSyncDevice.offlineSeriesPrefix;
    const visitorBranchSeriesId = resolvedSyncDevice.branchSeriesId;

    const capabilities = normalizeOfflineCapabilities(posSub.offlineCapabilities);
    const policies = await this.policiesService.get(businessId);
    const hasCartera = await this.businessProductsService
      .isActive(businessId, BusinessProductType.CARTERA_COBRO)
      .catch(() => false);

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        id: true,
        organizationId: true,
        taxEnabled: true,
        taxRate: true,
        taxIncluded: true,
        tracksBatches: true,
        wholesaleEnabled: true,
        warrantiesEnabled: true,
        userPermissionsEnabled: true,
      },
    });

    if (!business) {
      throw new NotFoundException({
        statusCode: 404,
        error: "Not Found",
        code: "BUSINESS_NOT_FOUND",
        message: "Negocio no encontrado.",
      });
    }

    await this.prisma.posDevice.update({
      where: { id: device.id },
      data: { lastSeenAt: new Date(), lastUserId: actor.sub },
    });

    const batchLocalIdToServerId = new Map<string, string>();
    const rejectedLocalIds = new Set<string>();
    const opUserPermissionsCache = new Map<string, ResolvedUserPermissionsContext>();
    const batchNowMs = Date.now();
    const pushCollector: OfflineBatchPushCollector = {
      saleStockTouched: new Map(),
      salesApplied: [],
      voidsAndReturns: [],
      shiftCloses: [],
      creditPayments: [],
      deferredEvents: [],
    };
    const results: OfflineBatchOperationResult[] = [];

    for (const op of dto.operations) {
      const result = await this.processSingleOperation({
        businessId,
        business,
        actor,
        device: {
          id: device.id,
          deviceId: device.deviceId,
          name: device.name,
          offlineSeriesPrefix: deviceSeriesPrefix,
          branchSeriesId: visitorBranchSeriesId,
        },
        capabilities,
        hasCartera,
        policies,
        op,
        batchLocalIdToServerId,
        rejectedLocalIds,
        opUserPermissionsCache,
        batchNowMs,
        pushCollector,
      });
      results.push(result);
    }

    // 424a (Etapa 1 #4): un aviso agrupado por tipo y por sincronización, solo eventos aplicados < 24 h
    void this.dispatchOfflineBatchPushes(businessId, policies, pushCollector).catch(() => {});

    const refreshedSeries = visitorBranchSeriesId
      ? await this.prisma.posDeviceBranchSeries.findUnique({
          where: { id: visitorBranchSeriesId },
          select: { offlineSeriesPrefix: true, offlineInvoiceCounter: true },
        })
      : await this.prisma.posDevice.findUnique({
          where: { id: device.id },
          select: { offlineSeriesPrefix: true, offlineInvoiceCounter: true },
        });
    const nextCounter = Math.max(1, Number(refreshedSeries?.offlineInvoiceCounter || 1));
    const finalPrefix = refreshedSeries?.offlineSeriesPrefix || deviceSeriesPrefix;

    this.logger.log(
      `[syncBatch] businessId=${businessId} deviceId=${device.deviceId} totalOps=${results.length} applied=${results.filter((r) => r.status === "APPLIED").length} alreadyApplied=${results.filter((r) => r.status === "ALREADY_APPLIED").length} needsReview=${results.filter((r) => r.status === "NEEDS_REVIEW").length} rejected=${results.filter((r) => r.status === "REJECTED").length}`,
    );

    return {
      deviceId: device.deviceId,
      offlineSeriesPrefix: finalPrefix,
      nextOfflineInvoiceNumber: nextCounter,
      nextOfflineInvoiceFormatted: formatOfflineInvoiceNumber(finalPrefix, nextCounter),
      offlineCapabilities: capabilities,
      results,
    };
  }

  private isCapabilityEnabled(
    type: OfflineOperationType,
    capabilities: OfflineCapabilities,
  ): boolean {
    switch (type) {
      case "SHIFT_OPEN":
        return capabilities.openShift;
      case "SHIFT_CLOSE":
        return capabilities.closeShift;
      case "VOID":
        return capabilities.void;
      case "RETURN":
        return capabilities.return;
      case "CASH_IN":
      case "CASH_OUT":
        return capabilities.cashMovements;
      case "PRODUCT_CREATE":
        return capabilities.createProduct;
      case "PRODUCT_UPDATE":
        return capabilities.editProduct;
      case "PURCHASE":
        return capabilities.purchases;
      case "CUSTOMER_CREATE":
        return capabilities.createCustomer;
      case "CUSTOMER_UPDATE":
        return capabilities.editCustomer;
      case "CREDIT_PAYMENT":
        return capabilities.creditPayments;
      case "EXPENSE":
        return capabilities.expenses;
      case "SALE":
      default:
        return true;
    }
  }

  private parseLocalDate(raw: string): Date {
    const d = new Date(raw);
    if (Number.isNaN(d.getTime())) {
      throw new OpRejectedError(
        "INVALID_TIMESTAMP",
        "La fecha local (createdAtLocal) no es válida.",
      );
    }
    return d;
  }

  private async resolveOperationUser(
    tx: Prisma.TransactionClient,
    businessId: string,
    organizationId: string | null,
    actor: JwtPayload,
    offlineUserId?: string,
  ): Promise<{ user: ResolvedOpUser; inactiveWarning: boolean }> {
    const targetId = (offlineUserId || actor.sub || "").trim();
    if (!targetId) {
      throw new OpRejectedError(
        "USER_REQUIRED",
        "No se pudo determinar el usuario de la operación.",
      );
    }

    const found = await tx.user.findUnique({
      where: { id: targetId },
      select: {
        id: true,
        name: true,
        role: true,
        businessId: true,
        isActive: true,
        business: { select: { organizationId: true } },
      },
    });

    if (!found) {
      throw new OpRejectedError(
        "USER_NOT_IN_BUSINESS",
        "El usuario indicado no existe o no pertenece a este negocio.",
      );
    }

    const access = await resolveBranchAccess(tx, found, businessId, {
      ignoreInactiveUser: true,
    });

    if (!access.allowed) {
      throw new OpRejectedError(
        "USER_NOT_IN_BUSINESS",
        "El usuario indicado no pertenece a este negocio.",
      );
    }

    return {
      user: {
        id: found.id,
        name: found.name,
        role: access.effectiveRole,
        isActive: found.isActive,
      },
      inactiveWarning: !found.isActive,
    };
  }

  private async validateApproverUser(
    tx: Prisma.TransactionClient,
    businessId: string,
    _organizationId: string | null,
    approverId?: string | null,
  ): Promise<string | null> {
    const cleanId = (approverId || "").trim();
    if (!cleanId) return null;

    const approver = await tx.user.findUnique({
      where: { id: cleanId },
      select: {
        id: true,
        role: true,
        businessId: true,
        isActive: true,
      },
    });

    if (!approver || !approver.isActive) return null;

    const access = await resolveBranchAccess(tx, approver, businessId);
    if (
      access.allowed &&
      (access.effectiveRole === UserRole.ENCARGADO ||
        access.effectiveRole === UserRole.SUPERADMIN)
    ) {
      return approver.id;
    }

    return null;
  }

  private async resolveLocalRef(
    tx: Prisma.TransactionClient,
    businessId: string,
    deviceId: string,
    serverIdInput: string | undefined | null,
    localIdInput: string | undefined | null,
    batchMap: Map<string, string>,
    rejectedLocalIds: Set<string>,
    label: string,
  ): Promise<string | null> {
    const cleanServerId = (serverIdInput || "").trim();
    if (cleanServerId) return cleanServerId;

    const cleanLocalId = (localIdInput || "").trim();
    if (!cleanLocalId) return null;

    if (rejectedLocalIds.has(cleanLocalId)) {
      throw new OpRejectedError(
        "DEPENDENCY_REJECTED",
        `La operación previa (${label}) fue rechazada, por lo que esta operación tampoco puede aplicarse.`,
      );
    }

    const fromBatch = batchMap.get(cleanLocalId);
    if (fromBatch) return fromBatch;

    const existingOp = await tx.posOfflineOperation.findFirst({
      where: {
        businessId,
        deviceId,
        localId: cleanLocalId,
      },
      orderBy: { createdAt: "desc" },
      select: { status: true, serverId: true },
    });

    if (existingOp) {
      if (existingOp.status === "REJECTED") {
        rejectedLocalIds.add(cleanLocalId);
        throw new OpRejectedError(
          "DEPENDENCY_REJECTED",
          `La operación previa (${label}) fue rechazada, por lo que esta operación tampoco puede aplicarse.`,
        );
      }
      if (existingOp.serverId) {
        batchMap.set(cleanLocalId, existingOp.serverId);
        return existingOp.serverId;
      }
    }

    throw new OpRejectedError(
      "DEPENDENCY_NOT_FOUND",
      `No se encontró el registro previo (${label}) para el identificador local indicado.`,
    );
  }

  private getOfflineOperationPermissionRequirement(
    opType: OfflineOperationType,
  ): PermissionRequirement | null {
    switch (opType) {
      case "SHIFT_OPEN":
      case "SHIFT_CLOSE":
        return {
          anyOf: [
            { module: "cash_register", level: "EDIT" },
            { module: "pos", level: "EDIT" },
          ],
        };
      case "CASH_IN":
      case "CASH_OUT":
        return { anyOf: [{ module: "cash_register", level: "EDIT" }] };
      case "SALE":
      case "VOID":
      case "RETURN":
        return { anyOf: [{ module: "pos", level: "EDIT" }] };
      case "PRODUCT_CREATE":
      case "PRODUCT_UPDATE":
        return { anyOf: [{ module: "catalog", level: "EDIT" }] };
      case "PURCHASE":
        return { anyOf: [{ module: "purchases", level: "EDIT" }] };
      case "CUSTOMER_CREATE":
      case "CUSTOMER_UPDATE":
        return {
          anyOf: [
            { module: "customers_credit", level: "EDIT" },
            { module: "pos", level: "EDIT" },
          ],
        };
      case "CREDIT_PAYMENT":
        return { anyOf: [{ module: "customers_credit", level: "EDIT" }] };
      case "EXPENSE":
        return { anyOf: [{ module: "expenses_finances", level: "EDIT" }] };
      default:
        return null;
    }
  }

  private async resolveOfflineOpUserPermissions(
    businessId: string,
    userPermissionsEnabled: boolean,
    opUser: ResolvedOpUser,
    policies: any,
    cache: Map<string, ResolvedUserPermissionsContext>,
  ): Promise<ResolvedUserPermissionsContext> {
    const cacheKey = `${opUser.id}:${opUser.role}`;
    const existing = cache.get(cacheKey);
    if (existing) return existing;

    const batch = await resolveUsersPermissionsForBusiness(
      this.prisma,
      businessId,
      [{ id: opUser.id, role: opUser.role }],
      userPermissionsEnabled,
      policies,
    );
    const context = batch.contextByUserId.get(opUser.id)!;
    cache.set(cacheKey, context);
    return context;
  }

  private async processSingleOperation(ctx: {
    businessId: string;
    business: {
      id: string;
      organizationId: string | null;
      taxEnabled: boolean;
      taxRate: number;
      taxIncluded: boolean;
      tracksBatches: boolean;
      wholesaleEnabled: boolean;
      warrantiesEnabled: boolean;
      userPermissionsEnabled: boolean;
    };
    actor: JwtPayload;
    device: {
      id: string;
      deviceId: string;
      name: string;
      offlineSeriesPrefix: string;
      branchSeriesId?: string | null;
    };
    capabilities: OfflineCapabilities;
    hasCartera: boolean;
    policies: any;
    op: OfflineBatchOperationDto;
    batchLocalIdToServerId: Map<string, string>;
    rejectedLocalIds: Set<string>;
    opUserPermissionsCache: Map<string, ResolvedUserPermissionsContext>;
    batchNowMs: number;
    pushCollector: OfflineBatchPushCollector;
  }): Promise<OfflineBatchOperationResult> {
    const {
      businessId,
      business,
      actor,
      device,
      capabilities,
      hasCartera,
      policies,
      op,
      batchLocalIdToServerId,
      rejectedLocalIds,
      opUserPermissionsCache,
      batchNowMs,
      pushCollector,
    } = ctx;

    const cleanClientReqId = op.clientRequestId.trim();
    const cleanLocalId = op.localId?.trim() || undefined;

    // 1. Idempotencia por (businessId, clientRequestId)
    const already = await this.prisma.posOfflineOperation.findUnique({
      where: {
        businessId_clientRequestId: {
          businessId,
          clientRequestId: cleanClientReqId,
        },
      },
    });

    if (already) {
      if (already.status === "REJECTED") {
        if (cleanLocalId) rejectedLocalIds.add(cleanLocalId);
        return {
          clientRequestId: cleanClientReqId,
          type: op.type,
          localId: cleanLocalId,
          status: "REJECTED",
          code: already.code || "PREVIOUSLY_REJECTED",
          message: already.message || "Operación rechazada anteriormente.",
        };
      }

      if (cleanLocalId && already.serverId) {
        batchLocalIdToServerId.set(cleanLocalId, already.serverId);
      }
      const summary = (already.payloadSummary as any) || {};
      return {
        clientRequestId: cleanClientReqId,
        type: op.type,
        localId: cleanLocalId,
        status: "ALREADY_APPLIED",
        serverId: already.serverId || undefined,
        ...(summary.invoiceNumber ? { invoiceNumber: summary.invoiceNumber } : {}),
        ...(already.code ? { code: already.code } : {}),
        message: "Operación ya aplicada anteriormente.",
      };
    }

    // 2. Validar capacidad habilitada para el negocio
    if (!this.isCapabilityEnabled(op.type, capabilities)) {
      const msg = "Esta operación sin internet está deshabilitada para este negocio.";
      await this.recordRejectedOp({
        businessId,
        deviceId: device.deviceId,
        op,
        code: "OFFLINE_CAPABILITY_DISABLED",
        message: msg,
        rejectedLocalIds,
      });
      return {
        clientRequestId: cleanClientReqId,
        type: op.type,
        localId: cleanLocalId,
        status: "REJECTED",
        code: "OFFLINE_CAPABILITY_DISABLED",
        message: msg,
      };
    }

    try {
      const occurredAt = this.parseLocalDate(op.createdAtLocal);
      const outcome = await this.prisma.$transaction(
        async (tx) => {
          const { user: opUser, inactiveWarning } =
            await this.resolveOperationUser(
              tx,
              businessId,
              business.organizationId,
              actor,
              op.offlineUserId,
            );

          // 400b: Evaluar permisos por usuario sin bloquear ni rechazar operaciones offline.
          // Si perdió permiso antes de sincronizar, se aplica igual y queda en NEEDS_REVIEW (OFFLINE_USER_PERMISSION_CHANGED).
          let permissionChangedWarning = false;
          let allowManagerActionWithoutRole = false;
          let opUserPerms: ResolvedUserPermissionsContext | undefined;

          if (business.userPermissionsEnabled) {
            opUserPerms = await this.resolveOfflineOpUserPermissions(
              businessId,
              business.userPermissionsEnabled,
              opUser,
              policies,
              opUserPermissionsCache,
            );
            const req = this.getOfflineOperationPermissionRequirement(op.type);
            if (req) {
              const decision = evaluateModulePermissionRequirement(req, opUserPerms, opUser.role);
              if (decision === "DENY") {
                permissionChangedWarning = true;
                allowManagerActionWithoutRole = true;
              } else if (decision === "GRANT_ELEVATED") {
                allowManagerActionWithoutRole = true;
              } else if (
                (op.type === "PRODUCT_CREATE" ||
                  op.type === "PRODUCT_UPDATE" ||
                  op.type === "PURCHASE" ||
                  op.type === "EXPENSE") &&
                opUser.role !== UserRole.ENCARGADO &&
                opUser.role !== UserRole.SUPERADMIN
              ) {
                // El usuario pudo tener permiso elevado cuando trabajó sin internet y luego fue restaurado a su rol.
                permissionChangedWarning = true;
                allowManagerActionWithoutRole = true;
              }
            }
          }

          let handlerRes: HandlerOutcome;
          switch (op.type) {
            case "SHIFT_OPEN":
              handlerRes = await this.handleShiftOpen(tx, {
                businessId,
                device,
                opUser,
                inactiveWarning,
                occurredAt,
                op,
              });
              break;
            case "SALE":
              handlerRes = await this.handleSale(tx, {
                businessId,
                business,
                device,
                opUser,
                inactiveWarning,
                occurredAt,
                capabilities,
                hasCartera,
                policies,
                op,
                batchLocalIdToServerId,
                rejectedLocalIds,
              });
              break;
            case "VOID":
              handlerRes = await this.handleVoid(tx, {
                businessId,
                business,
                device,
                opUser,
                inactiveWarning,
                occurredAt,
                policies,
                op,
                batchLocalIdToServerId,
                rejectedLocalIds,
                opUserPerms,
                onPermissionChanged: () => {
                  permissionChangedWarning = true;
                },
              });
              break;
            case "RETURN":
              handlerRes = await this.handleReturn(tx, {
                businessId,
                business,
                device,
                opUser,
                inactiveWarning,
                occurredAt,
                policies,
                op,
                batchLocalIdToServerId,
                rejectedLocalIds,
                opUserPerms,
                onPermissionChanged: () => {
                  permissionChangedWarning = true;
                },
              });
              break;
            case "CASH_IN":
            case "CASH_OUT":
              handlerRes = await this.handleCashMovement(tx, {
                businessId,
                device,
                opUser,
                occurredAt,
                op,
                batchLocalIdToServerId,
                rejectedLocalIds,
              });
              break;
            case "SHIFT_CLOSE":
              handlerRes = await this.handleShiftClose(tx, {
                businessId,
                device,
                opUser,
                inactiveWarning,
                occurredAt,
                op,
                batchLocalIdToServerId,
                rejectedLocalIds,
              });
              break;
            case "PRODUCT_CREATE":
              handlerRes = await this.handleProductCreate(tx, {
                businessId,
                business,
                device,
                opUser,
                occurredAt,
                op,
                skipManagerRoleCheck: allowManagerActionWithoutRole,
              });
              break;
            case "PRODUCT_UPDATE":
              handlerRes = await this.handleProductUpdate(tx, {
                businessId,
                business,
                device,
                opUser,
                occurredAt,
                op,
                batchLocalIdToServerId,
                rejectedLocalIds,
                skipManagerRoleCheck: allowManagerActionWithoutRole,
              });
              break;
            case "PURCHASE":
              handlerRes = await this.handlePurchase(tx, {
                businessId,
                business,
                device,
                opUser,
                occurredAt,
                op,
                batchLocalIdToServerId,
                rejectedLocalIds,
                skipManagerRoleCheck: allowManagerActionWithoutRole,
              });
              break;
            case "CUSTOMER_CREATE":
              handlerRes = await this.handleCustomerCreate(tx, {
                businessId,
                device,
                opUser,
                occurredAt,
                op,
              });
              break;
            case "CUSTOMER_UPDATE":
              handlerRes = await this.handleCustomerUpdate(tx, {
                businessId,
                device,
                opUser,
                occurredAt,
                op,
                batchLocalIdToServerId,
                rejectedLocalIds,
              });
              break;
            case "CREDIT_PAYMENT":
              handlerRes = await this.handleCreditPayment(tx, {
                businessId,
                device,
                opUser,
                occurredAt,
                hasCartera,
                op,
                batchLocalIdToServerId,
                rejectedLocalIds,
              });
              break;
            case "EXPENSE":
              handlerRes = await this.handleExpense(tx, {
                businessId,
                device,
                opUser,
                occurredAt,
                hasCartera,
                op,
                batchLocalIdToServerId,
                rejectedLocalIds,
                skipManagerRoleCheck: allowManagerActionWithoutRole,
              });
              break;
            default:
              throw new OpRejectedError(
                "UNSUPPORTED_OPERATION",
                `Tipo de operación no soportado: ${op.type}`,
              );
          }

          // 400b: Si el usuario perdió permiso antes de sincronizar, aplicar igual y marcar revisión
          if (permissionChangedWarning && handlerRes.serverId) {
            const permConflictData = {
              ...(handlerRes.conflictData || {}),
              offlineUserId: opUser.id,
              offlineUserName: opUser.name,
              operationType: op.type,
            };
            if (handlerRes.status === "APPLIED") {
              handlerRes = {
                ...handlerRes,
                status: "NEEDS_REVIEW",
                code: "OFFLINE_USER_PERMISSION_CHANGED",
                message:
                  "Operación aplicada, pero el usuario ya no tiene permiso para este módulo.",
                conflictData: permConflictData,
              };
            }
            await tx.posOfflineReviewItem.create({
              data: {
                businessId,
                entityType: handlerRes.reviewEntityType || this.defaultEntityType(op.type),
                entityId: handlerRes.serverId,
                operationType: op.type,
                clientRequestId: cleanClientReqId,
                deviceId: device.deviceId,
                deviceName: device.name,
                userId: opUser.id,
                userName: opUser.name,
                code: "OFFLINE_USER_PERMISSION_CHANGED",
                reason:
                  "El usuario perdió permiso para esta operación antes de sincronizar.",
                conflictData: permConflictData as any,
              },
            });
          }

          // Si el usuario estaba inactivo y no se creó ya un review item específico, registrar revisión
          if (
            inactiveWarning &&
            handlerRes.status === "APPLIED" &&
            handlerRes.serverId
          ) {
            handlerRes = {
              ...handlerRes,
              status: "NEEDS_REVIEW",
              code: "OFFLINE_USER_INACTIVE",
              message: "Operación aplicada, pero el usuario estaba desactivado.",
              conflictData: {
                ...(handlerRes.conflictData || {}),
                offlineUserId: opUser.id,
                offlineUserName: opUser.name,
              },
            };
            await tx.posOfflineReviewItem.create({
              data: {
                businessId,
                entityType: handlerRes.reviewEntityType || this.defaultEntityType(op.type),
                entityId: handlerRes.serverId,
                operationType: op.type,
                clientRequestId: cleanClientReqId,
                deviceId: device.deviceId,
                deviceName: device.name,
                userId: opUser.id,
                userName: opUser.name,
                code: "OFFLINE_USER_INACTIVE",
                reason: "Usuario desactivado al sincronizar operación offline",
                conflictData: handlerRes.conflictData as any,
              },
            });
          }

          await tx.posOfflineOperation.create({
            data: {
              businessId,
              deviceId: device.deviceId,
              clientRequestId: cleanClientReqId,
              type: op.type,
              localId: cleanLocalId ?? null,
              serverId: handlerRes.serverId ?? null,
              status: handlerRes.status,
              code: handlerRes.code ?? null,
              message: handlerRes.message ?? null,
              offlineUserId: opUser.id,
              createdAtLocal: occurredAt,
              payloadSummary: handlerRes.invoiceNumber
                ? ({ invoiceNumber: handlerRes.invoiceNumber } as any)
                : Prisma.JsonNull,
            },
          });

          return handlerRes;
        },
        { timeout: 15000 },
      );

      if (cleanLocalId && outcome.serverId) {
        batchLocalIdToServerId.set(cleanLocalId, outcome.serverId);
      }

      // 424a (Etapa 1 #4 + Etapa 2 #13):
      // - Si ocurrió hace <= 24 h: entra al aviso agrupado post-sincronización.
      // - Si ocurrió hace > 24 h y es VOID, RETURN o SHIFT_CLOSE: se guarda para salir UNA sola vez en el aviso de las 8:00 siguiente.
      if (
        outcome.pushEvent &&
        (outcome.status === "APPLIED" || outcome.status === "NEEDS_REVIEW")
      ) {
        if (batchNowMs - occurredAt.getTime() <= OFFLINE_PUSH_MAX_AGE_MS) {
          this.recordOfflinePushEvent(pushCollector, outcome.pushEvent, occurredAt);
        } else if (
          outcome.pushEvent.type === "VOID" ||
          outcome.pushEvent.type === "RETURN"
        ) {
          pushCollector.deferredEvents.push({
            eventType:
              outcome.pushEvent.type === "VOID"
                ? "OFFLINE_VOID"
                : "OFFLINE_RETURN",
            entityId: outcome.pushEvent.entityId,
            occurredAt,
            actorId: outcome.pushEvent.actorId,
            approvedById: outcome.pushEvent.approvedById,
          });
        } else if (outcome.pushEvent.type === "SHIFT_CLOSE") {
          pushCollector.deferredEvents.push({
            eventType: "OFFLINE_SHIFT_DISCREPANCY",
            entityId: outcome.pushEvent.registerId,
            occurredAt,
            actorId: null,
            approvedById: null,
            differenceNio: outcome.pushEvent.differenceNio,
            differenceUsd: outcome.pushEvent.differenceUsd,
          });
        }
      }

      // 342a: Replicar creaciones y ediciones offline de productos cuando el grupo tiene catálogo compartido activo
      if (outcome.serverId && (op.type === "PRODUCT_CREATE" || op.type === "PRODUCT_UPDATE")) {
        try {
          if (op.type === "PRODUCT_CREATE") {
            await this.sharedCatalogService.replicateProductCreate(businessId, outcome.serverId, {
              userId: actor.sub,
              userRole: actor.role,
            });
          } else {
            await this.sharedCatalogService.replicateProductUpdate(businessId, outcome.serverId, {
              userId: actor.sub,
              userRole: actor.role,
            });
          }
        } catch (repErr: any) {
          this.logger.warn(
            `[syncBatch] Advertencia replicando ${op.type} (${outcome.serverId}) a sucursales: ${repErr?.message}`,
          );
        }
      }

      return {
        clientRequestId: cleanClientReqId,
        type: op.type,
        localId: cleanLocalId,
        status: outcome.status,
        serverId: outcome.serverId,
        ...(outcome.invoiceNumber ? { invoiceNumber: outcome.invoiceNumber } : {}),
        ...(outcome.code ? { code: outcome.code } : {}),
        ...(outcome.message ? { message: outcome.message } : {}),
        ...(outcome.conflictData ? { conflictData: outcome.conflictData } : {}),
      };
    } catch (err: any) {
      const code =
        err instanceof OpRejectedError ? err.code : "OPERATION_FAILED";
      const message =
        err instanceof OpRejectedError
          ? err.message
          : "No se pudo aplicar la operación en el servidor.";

      if (!(err instanceof OpRejectedError)) {
        this.logger.warn(
          `[syncBatch] Error inesperado en op=${op.type} clientRequestId=${cleanClientReqId}: ${err?.message || "desconocido"}`,
        );
      }

      await this.recordRejectedOp({
        businessId,
        deviceId: device.deviceId,
        op,
        code,
        message,
        rejectedLocalIds,
      });

      return {
        clientRequestId: cleanClientReqId,
        type: op.type,
        localId: cleanLocalId,
        status: "REJECTED",
        code,
        message,
      };
    }
  }

  private defaultEntityType(
    type: OfflineOperationType,
  ):
    | "SHIFT"
    | "SALE"
    | "VOID"
    | "RETURN"
    | "PRODUCT"
    | "PURCHASE"
    | "CUSTOMER"
    | "CREDIT_SALE"
    | "CREDIT_PAYMENT"
    | "EXPENSE" {
    switch (type) {
      case "SHIFT_OPEN":
      case "SHIFT_CLOSE":
      case "CASH_IN":
      case "CASH_OUT":
        return "SHIFT";
      case "VOID":
        return "VOID";
      case "RETURN":
        return "RETURN";
      case "PRODUCT_CREATE":
      case "PRODUCT_UPDATE":
        return "PRODUCT";
      case "PURCHASE":
        return "PURCHASE";
      case "CUSTOMER_CREATE":
      case "CUSTOMER_UPDATE":
        return "CUSTOMER";
      case "CREDIT_PAYMENT":
        return "CREDIT_PAYMENT";
      case "EXPENSE":
        return "EXPENSE";
      case "SALE":
      default:
        return "SALE";
    }
  }

  private async recordRejectedOp(params: {
    businessId: string;
    deviceId: string;
    op: OfflineBatchOperationDto;
    code: string;
    message: string;
    rejectedLocalIds: Set<string>;
  }) {
    const cleanLocalId = params.op.localId?.trim() || undefined;
    if (cleanLocalId) {
      params.rejectedLocalIds.add(cleanLocalId);
    }
    const parsedDate = new Date(params.op.createdAtLocal);
    const createdAtLocal = Number.isNaN(parsedDate.getTime()) ? null : parsedDate;
    try {
      await this.prisma.posOfflineOperation.create({
        data: {
          businessId: params.businessId,
          deviceId: params.deviceId,
          clientRequestId: params.op.clientRequestId.trim(),
          type: params.op.type,
          localId: cleanLocalId ?? null,
          serverId: null,
          status: "REJECTED",
          code: params.code,
          message: params.message,
          offlineUserId: params.op.offlineUserId?.trim() || null,
          createdAtLocal,
        },
      });
    } catch {
      // Si ya existía por carrera concurrente, ignorar
    }
  }

  // ═════════════════════════════════════════════════════════════════════════════
  // 1. SHIFT_OPEN
  // ═════════════════════════════════════════════════════════════════════════════
  private async handleShiftOpen(
    tx: Prisma.TransactionClient,
    ctx: {
      businessId: string;
      device: { id: string; deviceId: string; name: string };
      opUser: ResolvedOpUser;
      inactiveWarning: boolean;
      occurredAt: Date;
      op: OfflineBatchOperationDto;
    },
  ): Promise<HandlerOutcome> {
    const { businessId, device, opUser, occurredAt, op } = ctx;
    const payload = op.payload || {};

    const openingCashNum = Number(payload.openingCash ?? 0);
    if (!Number.isFinite(openingCashNum) || openingCashNum < 0) {
      throw new OpRejectedError(
        "INVALID_OPENING_CASH",
        "El monto de apertura de caja debe ser cero o mayor.",
      );
    }

    const existingOpenShifts = await tx.cashRegister.findMany({
      where: {
        businessId,
        deviceId: device.deviceId,
        status: "OPEN",
      },
      select: { id: true, openedAt: true, cashierId: true },
    });

    const hasConflict = existingOpenShifts.length > 0;
    const reasonConflict = "Dos turnos abiertos en la misma computadora";

    const created = await tx.cashRegister.create({
      data: {
        businessId,
        cashierId: opUser.id,
        deviceId: device.deviceId,
        deviceName: device.name,
        registerSource: "DESKTOP",
        openingCash: new Prisma.Decimal(openingCashNum.toFixed(2)),
        openedAt: occurredAt,
        createdAt: occurredAt,
        openedOffline: true,
        status: "OPEN",
        notes:
          typeof payload.notes === "string"
            ? payload.notes.trim() || null
            : typeof payload.openingNotes === "string"
              ? payload.openingNotes.trim() || null
              : null,
        needsReview: hasConflict,
        reviewReason: hasConflict ? reasonConflict : null,
      },
    });

    if (hasConflict) {
      const existingIds = existingOpenShifts.map((s) => s.id);
      await tx.cashRegister.updateMany({
        where: { id: { in: existingIds } },
        data: {
          needsReview: true,
          reviewReason: reasonConflict,
        },
      });

      const conflictData = {
        newShiftId: created.id,
        existingOpenShiftIds: existingIds,
        deviceId: device.deviceId,
        deviceName: device.name,
      };

      await tx.posOfflineReviewItem.create({
        data: {
          businessId,
          entityType: "SHIFT",
          entityId: created.id,
          operationType: "SHIFT_OPEN",
          clientRequestId: op.clientRequestId.trim(),
          deviceId: device.deviceId,
          deviceName: device.name,
          userId: opUser.id,
          userName: opUser.name,
          code: "DUPLICATE_OPEN_SHIFT",
          reason: reasonConflict,
          conflictData: conflictData as any,
        },
      });

      await this.auditService.record({
        businessId,
        userId: opUser.id,
        userRole: opUser.role,
        action: "APERTURA_CAJA",
        entityType: "CashRegister",
        entityId: created.id,
        after: {
          openedOffline: true,
          openingCash: openingCashNum,
          needsReview: true,
          code: "DUPLICATE_OPEN_SHIFT",
        },
        reason: "Apertura de caja sincronizada offline con turno abierto previo",
      });

      return {
        status: "NEEDS_REVIEW",
        serverId: created.id,
        code: "DUPLICATE_OPEN_SHIFT",
        message: reasonConflict,
        conflictData,
        reviewEntityType: "SHIFT",
      };
    }

    await this.auditService.record({
      businessId,
      userId: opUser.id,
      userRole: opUser.role,
      action: "APERTURA_CAJA",
      entityType: "CashRegister",
      entityId: created.id,
      after: {
        openedOffline: true,
        openingCash: openingCashNum,
        deviceId: device.deviceId,
      },
      reason: "Apertura de caja sincronizada offline",
    });

    return {
      status: "APPLIED",
      serverId: created.id,
      reviewEntityType: "SHIFT",
    };
  }

  // ═════════════════════════════════════════════════════════════════════════════
  // 2. SALE
  // ═════════════════════════════════════════════════════════════════════════════
  private async handleSale(
    tx: Prisma.TransactionClient,
    ctx: {
      businessId: string;
      business: {
        id: string;
        taxEnabled: boolean;
        taxRate: number;
        taxIncluded: boolean;
        tracksBatches: boolean;
        warrantiesEnabled: boolean;
      };
      device: {
        id: string;
        deviceId: string;
        name: string;
        offlineSeriesPrefix: string;
        branchSeriesId?: string | null;
      };
      opUser: ResolvedOpUser;
      inactiveWarning: boolean;
      occurredAt: Date;
      capabilities: OfflineCapabilities;
      hasCartera: boolean;
      policies: any;
      op: OfflineBatchOperationDto;
      batchLocalIdToServerId: Map<string, string>;
      rejectedLocalIds: Set<string>;
    },
  ): Promise<HandlerOutcome> {
    const {
      businessId,
      business,
      device,
      opUser,
      occurredAt,
      capabilities,
      hasCartera,
      policies,
      op,
      batchLocalIdToServerId,
      rejectedLocalIds,
    } = ctx;
    const allowNegativeStock = Boolean(policies?.allowNegativeStock);
    const payload = op.payload || {};

    // Verificar si ya existe por clientGeneratedId (compatibilidad con sync-offline-sales)
    const existingSaleByClientId = await tx.sale.findFirst({
      where: { businessId, clientGeneratedId: op.clientRequestId.trim() },
      select: { id: true, invoiceNumber: true },
    });
    if (existingSaleByClientId) {
      return {
        status: "ALREADY_APPLIED",
        serverId: existingSaleByClientId.id,
        invoiceNumber: existingSaleByClientId.invoiceNumber,
        message: "La venta ya estaba registrada en el servidor.",
      };
    }

    const rawItems = Array.isArray(payload.items) ? payload.items : [];
    if (rawItems.length === 0) {
      throw new OpRejectedError(
        "EMPTY_SALE_ITEMS",
        "La venta debe incluir al menos un producto.",
      );
    }

    // Resolver turno si se indicó por serverId o localId
    let resolvedShiftId: string | null = await this.resolveLocalRef(
      tx,
      businessId,
      device.deviceId,
      payload.cashRegisterId,
      payload.cashRegisterLocalId,
      batchLocalIdToServerId,
      rejectedLocalIds,
      "turno de caja",
    );

    if (resolvedShiftId) {
      const shiftExists = await tx.cashRegister.findFirst({
        where: { id: resolvedShiftId, businessId },
        select: { id: true },
      });
      if (!shiftExists) {
        resolvedShiftId = null;
      }
    }

    if (!resolvedShiftId) {
      const openDeviceShift = await tx.cashRegister.findFirst({
        where: {
          businessId,
          deviceId: device.deviceId,
          status: "OPEN",
        },
        orderBy: { openedAt: "desc" },
        select: { id: true },
      });
      resolvedShiftId = openDeviceShift?.id || null;
    }

    const soldWithoutOpenShift = !resolvedShiftId;

    // 335a: Resolver productLocalId -> serverId para artículos creados offline
    const resolvedItems: Array<{ raw: any; productId: string }> = [];
    for (const item of rawItems) {
      const resolvedProdId = await this.resolveLocalRef(
        tx,
        businessId,
        device.deviceId,
        item?.productId,
        item?.productLocalId,
        batchLocalIdToServerId,
        rejectedLocalIds,
        "producto",
      );
      if (!resolvedProdId) {
        throw new OpRejectedError(
          "PRODUCT_NOT_FOUND",
          "Todos los artículos de la venta deben indicar productId o productLocalId.",
        );
      }
      resolvedItems.push({ raw: item, productId: resolvedProdId });
    }

    // Cargar productos y validar
    const productIds: string[] = Array.from(
      new Set(resolvedItems.map((ri) => ri.productId)),
    );

    const products = await tx.product.findMany({
      where: { id: { in: productIds }, businessId },
      include: {
        category: true,
        presentations: true,
        recipeComponents: {
          include: { componentProduct: true },
        },
      },
    });
    const productMap = new Map(products.map((p) => [p.id, p]));

    const calcInputs: RawSaleItemCalculationInput[] = [];
    const preparedLines: Array<{
      product: any;
      presentation: any | null;
      quantity: number;
      conversionFactor: number;
      unitPrice: number;
      discount: number;
      taxable: boolean;
      notes: string | null;
      serialNumbers?: string[];
    }> = [];

    for (const { raw: item, productId: pid } of resolvedItems) {
      const prod = productMap.get(pid);
      if (!prod) {
        throw new OpRejectedError(
          "PRODUCT_NOT_FOUND",
          `El producto "${pid}" no existe en el catálogo de este negocio.`,
        );
      }

      try {
        assertNotVariantParent(prod as any);
      } catch {
        throw new OpRejectedError(
          "VARIANT_PARENT_NOT_SELLABLE",
          `El producto "${prod.name}" es un padre de variantes y no se puede vender directamente.`,
        );
      }

      const qty = Number(item.quantity ?? item.qty);
      if (!Number.isFinite(qty) || qty <= 0) {
        throw new OpRejectedError(
          "INVALID_QUANTITY",
          `Cantidad inválida para "${prod.name}".`,
        );
      }

      let presentation: any = null;
      if (item.presentationId) {
        presentation = (prod.presentations || []).find(
          (pr: any) => pr.id === item.presentationId,
        );
        if (!presentation) {
          throw new OpRejectedError(
            "PRESENTATION_NOT_FOUND",
            `Presentación no encontrada para "${prod.name}".`,
          );
        }
        if (!Number.isInteger(qty)) {
          throw new OpRejectedError(
            "QUANTITY_MUST_BE_INTEGER",
            `La cantidad de la presentación "${presentation.name}" debe ser entera.`,
          );
        }
      } else {
        try {
          validateProductQuantity(prod.unit, qty, prod.name);
        } catch (qErr: any) {
          throw new OpRejectedError(
            "INVALID_QUANTITY",
            qErr?.message || `Cantidad inválida para "${prod.name}".`,
          );
        }
      }

      const conversionFactor = presentation
        ? Number(presentation.factor)
        : 1;
      const defaultPrice = presentation
        ? Number(presentation.price)
        : Number(prod.price);
      const unitPrice =
        item.unitPrice !== undefined && item.unitPrice !== null
          ? Number(item.unitPrice)
          : defaultPrice;
      const discount = Number(item.discount ?? 0);

      if (!Number.isFinite(unitPrice) || unitPrice < 0) {
        throw new OpRejectedError(
          "INVALID_PRICE",
          `Precio unitario inválido para "${prod.name}".`,
        );
      }

      const taxable =
        item.taxable !== undefined ? Boolean(item.taxable) : Boolean((prod as any).taxable);

      preparedLines.push({
        product: prod,
        presentation,
        quantity: qty,
        conversionFactor,
        unitPrice,
        discount: Number.isFinite(discount) && discount > 0 ? discount : 0,
        taxable,
        notes: typeof item.notes === "string" ? item.notes.trim() || null : null,
        serialNumbers: Array.isArray(item.serialNumbers)
          ? item.serialNumbers.map((s: any) => (s != null ? String(s) : ""))
          : undefined,
      });

      calcInputs.push({
        productId: prod.id,
        productName: prod.name,
        quantity: qty,
        unitPrice,
        discount: Number.isFinite(discount) && discount > 0 ? discount : 0,
        taxable,
      });
    }

    const globalDiscount = Number(payload.discountAmount ?? payload.discount ?? 0);
    const calcResult = calculateSaleTotals(
      calcInputs,
      Number.isFinite(globalDiscount) && globalDiscount > 0 ? globalDiscount : 0,
      {
        taxEnabled: business.taxEnabled,
        taxRate: business.taxRate,
        taxIncluded: business.taxIncluded,
      },
    );

    // ── Numeración por serie de la computadora ──
    const prefix = device.offlineSeriesPrefix;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${businessId}:series:${prefix}`}))`;

    const counterRow = device.branchSeriesId
      ? await tx.posDeviceBranchSeries.findUnique({
          where: { id: device.branchSeriesId },
          select: { offlineInvoiceCounter: true },
        })
      : await tx.posDevice.findUnique({
          where: { id: device.id },
          select: { offlineInvoiceCounter: true },
        });
    let currentCounter = Math.max(1, Number(counterRow?.offlineInvoiceCounter || 1));

    const requestedInvoiceRaw =
      typeof payload.invoiceNumber === "string"
        ? payload.invoiceNumber.trim()
        : "";
    const parsedRequested = parseOfflineInvoiceNumber(requestedInvoiceRaw);

    let chosenSeq = currentCounter;
    let needsInvoiceReview = false;
    let invoiceReviewCode: string | undefined;
    let invoiceReviewReason: string | undefined;
    let invoiceConflictData: Record<string, any> | undefined;

    const isSeqTaken = async (seqToCheck: number) => {
      const formatted = formatOfflineInvoiceNumber(prefix, seqToCheck);
      const exists = await tx.sale.findFirst({
        where: {
          businessId,
          OR: [
            { offlineSeriesPrefix: prefix, offlineInvoiceSeq: seqToCheck },
            { invoiceNumber: formatted },
          ],
        },
        select: { id: true },
      });
      return Boolean(exists);
    };

    const findNextFreeSeq = async (startFrom: number) => {
      let candidate = Math.max(1, startFrom);
      while (await isSeqTaken(candidate)) {
        candidate += 1;
      }
      return candidate;
    };

    if (parsedRequested && parsedRequested.prefix === prefix) {
      if (!(await isSeqTaken(parsedRequested.seq))) {
        chosenSeq = parsedRequested.seq;
      } else {
        chosenSeq = await findNextFreeSeq(
          Math.max(currentCounter, parsedRequested.seq + 1),
        );
        needsInvoiceReview = true;
        invoiceReviewCode = "DUPLICATE_INVOICE_NUMBER";
        invoiceReviewReason = "Número de comprobante repetido";
        invoiceConflictData = {
          requestedInvoiceNumber: requestedInvoiceRaw,
          assignedInvoiceNumber: formatOfflineInvoiceNumber(prefix, chosenSeq),
          offlineSeriesPrefix: prefix,
        };
      }
    } else {
      chosenSeq = await findNextFreeSeq(currentCounter);
      if (requestedInvoiceRaw) {
        needsInvoiceReview = true;
        invoiceReviewCode = "INVALID_SERIES_PREFIX";
        invoiceReviewReason =
          "La serie del comprobante no coincide con la serie asignada a esta computadora";
        invoiceConflictData = {
          requestedInvoiceNumber: requestedInvoiceRaw,
          assignedInvoiceNumber: formatOfflineInvoiceNumber(prefix, chosenSeq),
          expectedPrefix: prefix,
        };
      }
    }

    const finalInvoiceNumber = formatOfflineInvoiceNumber(prefix, chosenSeq);
    const nextCounterToPersist = Math.max(currentCounter, chosenSeq + 1);
    if (device.branchSeriesId) {
      await tx.posDeviceBranchSeries.update({
        where: { id: device.branchSeriesId },
        data: { offlineInvoiceCounter: nextCounterToPersist },
      });
    } else {
      await tx.posDevice.update({
        where: { id: device.id },
        data: { offlineInvoiceCounter: nextCounterToPersist },
      });
    }

    // ── Pagos ──
    const rawPayments = Array.isArray(payload.payments) ? payload.payments : [];
    const normalizedPayments: Array<{
      method: PosPaymentMethod;
      amount: number;
      currency: string;
      exchangeRate: number;
      amountBase: number;
      amountTendered: number | null;
      change: number;
      reference: string | null;
    }> = [];

    if (rawPayments.length > 0) {
      for (const p of rawPayments) {
        const methodStr = String(p?.method || "EFECTIVO").toUpperCase();
        const method = (Object.values(PosPaymentMethod).includes(
          methodStr as PosPaymentMethod,
        )
          ? methodStr
          : PosPaymentMethod.EFECTIVO) as PosPaymentMethod;
        const currency =
          String(p?.currency || "NIO").toUpperCase() === "USD" ? "USD" : "NIO";
        let rate = Number(p?.exchangeRate || 1);
        if (currency === "USD" && (!Number.isFinite(rate) || rate <= 0)) {
          const currentRate = await this.exchangeRateService.getCurrentRate(
            businessId,
            tx,
          );
          rate = currentRate?.rate || 36.6243;
        }
        const amount = Number(p?.amount ?? calcResult.total);
        const amountTendered =
          p?.amountTendered !== undefined && p?.amountTendered !== null
            ? Number(p.amountTendered)
            : null;
        const change = Number(p?.change ?? 0);
        const amountBase =
          p?.amountBase !== undefined && p?.amountBase !== null
            ? Number(p.amountBase)
            : currency === "USD"
              ? Number((amount * rate).toFixed(2))
              : amount;

        normalizedPayments.push({
          method,
          amount,
          currency,
          exchangeRate: currency === "USD" ? rate : 1,
          amountBase,
          amountTendered,
          change: Number.isFinite(change) && change > 0 ? change : 0,
          reference: typeof p?.reference === "string" ? p.reference.trim() || null : null,
        });
      }
    } else {
      const pmStr = String(payload.paymentMethod || "EFECTIVO").toUpperCase();
      const method = (Object.values(PosPaymentMethod).includes(
        pmStr as PosPaymentMethod,
      )
        ? pmStr
        : PosPaymentMethod.EFECTIVO) as PosPaymentMethod;
      normalizedPayments.push({
        method,
        amount: calcResult.total,
        currency: "NIO",
        exchangeRate: 1,
        amountBase: calcResult.total,
        amountTendered: calcResult.total,
        change: 0,
        reference: null,
      });
    }

    const distinctMethods = Array.from(
      new Set(normalizedPayments.map((p) => p.method)),
    );
    const salePaymentMethod: PosPaymentMethod =
      distinctMethods.length > 1
        ? PosPaymentMethod.MIXTO
        : distinctMethods[0] || PosPaymentMethod.EFECTIVO;

    const totalTenderedNio = normalizedPayments.reduce(
      (sum, p) => sum + (p.amountTendered != null ? p.amountTendered : p.amountBase),
      0,
    );
    const totalChangeNio = normalizedPayments.reduce(
      (sum, p) => sum + (p.change || 0),
      0,
    );

    // 336a: Resolver cliente (customerId o customerLocalId) y validar venta a crédito
    const resolvedCustomerId = await this.resolveLocalRef(
      tx,
      businessId,
      device.deviceId,
      payload.customerId,
      payload.customerLocalId,
      batchLocalIdToServerId,
      rejectedLocalIds,
      "cliente",
    );

    const isCreditSale =
      String(payload.paymentCondition || "").toUpperCase() === "CREDITO" ||
      payload.isCredit === true ||
      salePaymentMethod === PosPaymentMethod.CREDITO ||
      normalizedPayments.some((p) => p.method === PosPaymentMethod.CREDITO);

    let resolvedCustomer: any = null;
    let creditAmount = 0;
    let creditDueDate: Date | null = null;
    let creditLimitExceeded = false;
    let creditLimitConflictData: Record<string, any> | undefined;

    if (isCreditSale) {
      if (!capabilities.creditSales) {
        throw new OpRejectedError(
          "OFFLINE_CAPABILITY_DISABLED",
          "Las ventas a crédito sin internet están deshabilitadas para este negocio.",
        );
      }
      if (!hasCartera) {
        throw new OpRejectedError(
          "FINANZAS_MODULE_REQUIRED",
          "Este negocio no tiene el módulo de Finanzas contratado para ventas a crédito.",
        );
      }
      if (!resolvedCustomerId) {
        throw new OpRejectedError(
          "CUSTOMER_REQUIRED_FOR_CREDIT",
          "Debés indicar un cliente (customerId o customerLocalId) para ventas a crédito.",
        );
      }

      // Bloqueo de fila del cliente para que dos computadoras sincronizando al mismo cliente evalúen saldo real en serie
      await tx.$queryRaw`SELECT id FROM customers WHERE id = ${resolvedCustomerId} FOR UPDATE`;
      resolvedCustomer = await tx.customer.findFirst({
        where: { id: resolvedCustomerId, businessId, isActive: true },
      });
      if (!resolvedCustomer) {
        throw new OpRejectedError(
          "CUSTOMER_NOT_FOUND",
          "El cliente indicado no existe o está inactivo en este negocio.",
        );
      }

      // 336a regla confirmada: CREDIT_NOT_ENABLED solo si cliente bloqueado o límite == 0
      if (
        resolvedCustomer.isBlocked === true ||
        (resolvedCustomer.creditLimit !== null &&
          resolvedCustomer.creditLimit !== undefined &&
          Number(resolvedCustomer.creditLimit) === 0)
      ) {
        throw new OpRejectedError(
          "CREDIT_NOT_ENABLED",
          "Este cliente no tiene crédito habilitado (bloqueado o límite en 0).",
        );
      }

      const creditPaymentsSum = normalizedPayments
        .filter((p) => p.method === PosPaymentMethod.CREDITO)
        .reduce((sum, p) => sum + p.amountBase, 0);
      creditAmount =
        creditPaymentsSum > 0
          ? Math.round(creditPaymentsSum * 100) / 100
          : calcResult.total;

      if (payload.creditDueDate) {
        const parsedDue = new Date(payload.creditDueDate);
        creditDueDate = !Number.isNaN(parsedDue.getTime())
          ? parsedDue
          : new Date(occurredAt.getTime() + (resolvedCustomer.creditTermDays || 30) * 86400000);
      } else {
        creditDueDate = new Date(
          occurredAt.getTime() + (resolvedCustomer.creditTermDays || 30) * 86400000,
        );
      }

      const debtAgg = await tx.creditAccount.aggregate({
        where: {
          businessId,
          customerId: resolvedCustomer.id,
          status: {
            in: [
              CreditAccountStatus.PENDING,
              CreditAccountStatus.PARTIALLY_PAID,
              CreditAccountStatus.OVERDUE,
            ],
          },
        },
        _sum: { balance: true },
      });
      const previousBalance = debtAgg._sum.balance
        ? Math.round(Number(debtAgg._sum.balance) * 100) / 100
        : 0;
      const resultingBalance = Math.round((previousBalance + creditAmount) * 100) / 100;

      if (
        resolvedCustomer.creditLimit !== null &&
        resolvedCustomer.creditLimit !== undefined &&
        resultingBalance > Number(resolvedCustomer.creditLimit)
      ) {
        creditLimitExceeded = true;
        creditLimitConflictData = {
          customerId: resolvedCustomer.id,
          customerName: resolvedCustomer.name,
          previousBalance,
          creditAmount,
          creditLimit: Number(resolvedCustomer.creditLimit),
          resultingBalance,
        };
      } else if (resolvedCustomer.groupId) {
        // 336a2: límite de crédito de la empresa/convenio (bloqueo FOR UPDATE para evitar carrera entre computadoras)
        await tx.$queryRaw`SELECT id FROM pos_credit_groups WHERE id = ${resolvedCustomer.groupId} FOR UPDATE`;
        const creditGroup = await tx.creditGroup.findFirst({
          where: { id: resolvedCustomer.groupId, businessId },
          select: { id: true, name: true, creditLimit: true },
        });
        if (
          creditGroup &&
          creditGroup.creditLimit !== null &&
          creditGroup.creditLimit !== undefined
        ) {
          const groupDebtAgg = await tx.creditAccount.aggregate({
            where: {
              businessId,
              customer: { groupId: creditGroup.id },
              status: {
                in: [
                  CreditAccountStatus.PENDING,
                  CreditAccountStatus.PARTIALLY_PAID,
                  CreditAccountStatus.OVERDUE,
                ],
              },
            },
            _sum: { balance: true },
          });
          const groupPreviousBalance = groupDebtAgg._sum.balance
            ? Math.round(Number(groupDebtAgg._sum.balance) * 100) / 100
            : 0;
          const groupResultingBalance =
            Math.round((groupPreviousBalance + creditAmount) * 100) / 100;
          const groupCreditLimit = Number(creditGroup.creditLimit);

          if (groupResultingBalance > groupCreditLimit) {
            creditLimitExceeded = true;
            creditLimitConflictData = {
              entity: "GROUP",
              groupId: creditGroup.id,
              groupName: creditGroup.name,
              customerId: resolvedCustomer.id,
              customerName: resolvedCustomer.name,
              previousBalance: groupPreviousBalance,
              creditAmount,
              creditLimit: groupCreditLimit,
              resultingBalance: groupResultingBalance,
            };
          }
        }
      }
    } else if (resolvedCustomerId) {
      resolvedCustomer = await tx.customer.findFirst({
        where: { id: resolvedCustomerId, businessId },
        select: { id: true, name: true, phone: true, ruc: true },
      });
    }

    const effectiveCustomerName =
      resolvedCustomer?.name ||
      (typeof payload.customerName === "string"
        ? payload.customerName.trim() || null
        : null);
    const effectiveCustomerPhone =
      (typeof payload.customerPhone === "string" ? payload.customerPhone.trim() || null : null) ||
      (resolvedCustomer as any)?.phone ||
      null;
    const effectiveCustomerRuc =
      (typeof payload.customerRuc === "string" ? payload.customerRuc.trim() || null : null) ||
      (resolvedCustomer as any)?.ruc ||
      null;
    const effectiveCustomerIdNumber =
      (typeof payload.customerIdNumber === "string" ? payload.customerIdNumber.trim() || null : null) ||
      effectiveCustomerRuc ||
      null;

    const creditLimitReviewMessage =
      creditLimitConflictData?.entity === "GROUP"
        ? "La venta a crédito superó el límite de crédito de la empresa"
        : "La venta a crédito superó el límite de crédito del cliente";

    const effectiveNeedsReview = needsInvoiceReview || creditLimitExceeded;
    let effectiveReviewReason =
      [
        invoiceReviewReason,
        creditLimitExceeded ? creditLimitReviewMessage : undefined,
      ]
        .filter(Boolean)
        .join(" · ") || null;

    // 371d: Leer sellerId y sellerName del payload offline (misma validación que SalesService.create).
    // Si el vendedor no existe, está inactivo o tiene rol inválido, nunca rechazar la venta:
    // se guarda sin vendedor y se deja registro en auditoría.
    const rawSellerId =
      typeof payload.sellerId === "string" && payload.sellerId.trim()
        ? payload.sellerId.trim()
        : null;
    const rawSellerName =
      typeof payload.sellerName === "string" && payload.sellerName.trim()
        ? payload.sellerName.trim()
        : null;
    let resolvedSellerId: string | null = null;
    let resolvedSellerName: string | null = null;
    let invalidOfflineSeller = false;

    if (rawSellerId) {
      const sellerUser = await tx.user.findFirst({
        where: {
          id: rawSellerId,
          businessId,
          role: {
            in: [
              UserRole.VENDEDOR,
              UserRole.PREVENTISTA,
              UserRole.CAJERO,
              UserRole.ENCARGADO,
              UserRole.SUPERADMIN,
            ],
          },
          isActive: true,
        },
        select: { id: true, name: true },
      });
      if (sellerUser) {
        resolvedSellerId = sellerUser.id;
        resolvedSellerName = sellerUser.name || rawSellerName || null;
      } else {
        invalidOfflineSeller = true;
      }
    } else if (rawSellerName) {
      resolvedSellerName = rawSellerName;
    }

    const sale = await tx.sale.create({
      data: {
        businessId,
        cashierId: opUser.id,
        sellerId: resolvedSellerId,
        sellerName: resolvedSellerName,
        cashRegisterId: resolvedShiftId,
        customerId: resolvedCustomer?.id ?? resolvedCustomerId ?? null,
        customerName: effectiveCustomerName,
        customerPhone: effectiveCustomerPhone,
        customerRuc: effectiveCustomerRuc,
        invoiceNumber: finalInvoiceNumber,
        invoiceDate: occurredAt,
        offlineSeriesPrefix: prefix,
        offlineInvoiceSeq: chosenSeq,
        subtotal: calcResult.subtotal,
        discountAmount: calcResult.discountAmount,
        taxAmount: calcResult.taxAmount,
        total: calcResult.total,
        taxEnabled: business.taxEnabled,
        taxRate: business.taxRate,
        taxIncluded: business.taxIncluded,
        taxModel: "PER_LINE",
        paymentMethod: salePaymentMethod,
        amountPaid: Number(totalTenderedNio.toFixed(2)),
        change: Number(totalChangeNio.toFixed(2)),
        notes: typeof payload.notes === "string" ? payload.notes.trim() || null : null,
        status: "COMPLETED",
        clientGeneratedId: op.clientRequestId.trim(),
        isOffline: true,
        occurredAt,
        syncedAt: new Date(),
        deviceId: device.deviceId,
        soldWithoutOpenShift,
        needsReview: effectiveNeedsReview,
        reviewReason: effectiveReviewReason,
        createdAt: occurredAt,
        items: {
          create: preparedLines.map((line, idx) => {
            const calcLine = calcResult.lines[idx];
            const lineBaseQty = round3(line.quantity * line.conversionFactor);
            const lineRecipeBreakdown = buildRecipeBreakdown(line.product, lineBaseQty);
            return {
              productId: line.product.id,
              productName: line.product.name,
              barcode: line.product.barcode || null,
              unit: line.product.unit || "UND",
              quantity: line.quantity,
              unitPrice: line.unitPrice,
              unitCost:
                line.product.cost != null
                  ? Number(line.product.cost) * line.conversionFactor
                  : null,
              costSource: line.product.cost != null ? "PRODUCT" : "NONE",
              discount: line.discount,
              subtotal: calcLine.subtotal,
              manualDiscountShare: calcLine.manualDiscountShare,
              taxable: calcLine.taxable,
              taxRate: calcLine.taxRate,
              taxAmount: calcLine.taxAmount,
              presentationId: line.presentation?.id || null,
              presentationName: line.presentation?.name || null,
              conversionFactor: new Prisma.Decimal(line.conversionFactor),
              ...(lineRecipeBreakdown
                ? { recipeBreakdown: lineRecipeBreakdown as any }
                : {}),
            };
          }),
        },
        payments: {
          create: normalizedPayments.map((p) => ({
            method: p.method,
            amount: new Prisma.Decimal(p.amount.toFixed(2)),
            currency: p.currency,
            exchangeRate: new Prisma.Decimal(p.exchangeRate.toFixed(4)),
            amountBase: new Prisma.Decimal(p.amountBase.toFixed(2)),
            amountTendered:
              p.amountTendered !== null
                ? new Prisma.Decimal(p.amountTendered.toFixed(2))
                : null,
            change: new Prisma.Decimal(p.change.toFixed(2)),
            reference: p.reference,
            shiftId: resolvedShiftId,
            createdById: opUser.id,
            createdAt: occurredAt,
          })),
        },
      },
      include: { items: true },
    });

    if (invalidOfflineSeller) {
      await this.auditService.record(
        {
          businessId,
          userId: opUser.id,
          userRole: opUser.role,
          action: "OFFLINE_SALE_INVALID_SELLER",
          entityType: "Sale",
          entityId: sale.id,
          after: {
            invoiceNumber: finalInvoiceNumber,
            requestedSellerId: rawSellerId,
            requestedSellerName: rawSellerName,
            clientRequestId: op.clientRequestId.trim(),
            syncedFromOfflineBatch: true,
          },
          reason:
            "La venta offline traía un vendedor inactivo, inválido o ajeno al negocio; se guardó sin vendedor.",
        },
        tx as any,
      );
    }

    // ── Descuento de inventario + StockMovement + InventoryDiscrepancy (471b) ──
    // Bloquear todos los productos a descontar (directos + componentes de receta)
    // en una sola consulta ORDER BY id ASC FOR UPDATE antes de leer stock/reservedStock.
    const lockProductIdsSet = new Set<string>();
    for (const line of preparedLines) {
      if (
        line.product.isRecipe &&
        Array.isArray(line.product.recipeComponents) &&
        line.product.recipeComponents.length > 0
      ) {
        for (const comp of line.product.recipeComponents) {
          if (comp.componentProduct?.trackStock && comp.componentProduct?.id) {
            lockProductIdsSet.add(comp.componentProduct.id);
          }
        }
      } else if (line.product.trackStock && line.product.id) {
        lockProductIdsSet.add(line.product.id);
      }
    }
    const orderedLockProductIds = Array.from(lockProductIdsSet).sort();
    if (orderedLockProductIds.length > 0) {
      await tx.$executeRaw`
        SELECT id FROM pos_products
        WHERE id = ANY(${orderedLockProductIds}::text[]) AND "businessId" = ${businessId}
        ORDER BY id ASC FOR UPDATE;
      `;
    }

    type OfflineStockReviewCode =
      | "OFFLINE_NEGATIVE_STOCK"
      | "OFFLINE_RESERVED_STOCK_USED"
      | "OFFLINE_BATCH_INSUFFICIENT";
    interface OfflineStockReviewEntry {
      code: OfflineStockReviewCode;
      productId: string;
      productName: string;
      soldQty: number;
      availableStock: number;
      stockBefore: number;
      stockAfter: number;
      reservedStock: number;
      unallocatedQty?: number;
      reason: string;
    }

    const stockReviewByCode = new Map<
      OfflineStockReviewCode,
      OfflineStockReviewEntry[]
    >();
    const addStockReview = (entry: OfflineStockReviewEntry) => {
      const list = stockReviewByCode.get(entry.code) || [];
      list.push(entry);
      stockReviewByCode.set(entry.code, list);
    };
    let saleHasNegativeStock = false;

    const saleStockChanges = new Map<string, number>();
    for (let idx = 0; idx < preparedLines.length; idx++) {
      const line = preparedLines[idx];
      const saleItem = sale.items[idx];
      const baseQty = round3(line.quantity * line.conversionFactor);

      if (
        line.product.isRecipe &&
        Array.isArray(line.product.recipeComponents) &&
        line.product.recipeComponents.length > 0
      ) {
        for (const comp of line.product.recipeComponents) {
          const compProd = comp.componentProduct;
          if (!compProd?.trackStock) continue;
          const compQty = round3(baseQty * Number(comp.quantity));
          const freshComp = await tx.product.findUnique({
            where: { id: compProd.id },
            select: { stock: true, reservedStock: true, name: true },
          });
          const stockBefore = freshComp ? round3(Number(freshComp.stock)) : 0;
          const reservedStock = freshComp
            ? Math.max(0, round3(Number(freshComp.reservedStock || 0)))
            : 0;
          const availableUnreserved = round3(stockBefore - reservedStock);
          if (!saleStockChanges.has(compProd.id)) {
            saleStockChanges.set(compProd.id, stockBefore);
          }
          const projectedStockAfter = round3(stockBefore - compQty);
          let stockAfter = projectedStockAfter;
          let unallocatedQty = 0;

          const isCompTracked = this.batchesService.isTracked(business, compProd);
          if (isCompTracked) {
            const allocRes = await this.batchesService.allocateOffline(tx, {
              businessId,
              productId: compProd.id,
              qty: compQty,
            });
            unallocatedQty = round3(Number(allocRes.unallocatedQty || 0));
            if (allocRes.productStockAfter !== undefined) {
              stockAfter = allocRes.productStockAfter;
            }
            if (allocRes.allocations.length > 0) {
              await tx.saleItemBatch.createMany({
                data: allocRes.allocations.map((a: any) => ({
                  saleItemId: saleItem.id,
                  batchId: a.batchId,
                  quantity: a.quantity,
                  createdAt: occurredAt,
                })),
              });
              for (const a of allocRes.allocations) {
                const batchRange =
                  a.batchStockBefore !== undefined && a.batchStockAfter !== undefined
                    ? `, lote ${a.batchStockBefore} → ${a.batchStockAfter}`
                    : '';
                await tx.stockMovement.create({
                  data: {
                    businessId,
                    productId: compProd.id,
                    userId: opUser.id,
                    type: "VENTA",
                    quantity: -a.quantity,
                    stockBefore,
                    stockAfter,
                    concept: `Venta offline ${finalInvoiceNumber} (receta: ${line.product.name}) (Lote: ${a.batchNumber}${batchRange})`,
                    reference: sale.id,
                    batchId: a.batchId,
                    createdAt: occurredAt,
                  },
                });
              }
            }
            if (unallocatedQty > 0) {
              await tx.stockMovement.create({
                data: {
                  businessId,
                  productId: compProd.id,
                  userId: opUser.id,
                  type: "VENTA",
                  quantity: -unallocatedQty,
                  stockBefore,
                  stockAfter,
                  concept: `Venta offline ${finalInvoiceNumber} (receta: ${line.product.name}) (Sin lote asignado)`,
                  reference: sale.id,
                  batchId: null,
                  createdAt: occurredAt,
                },
              });
            }
          } else {
            await tx.product.update({
              where: { id: compProd.id },
              data: { stock: { decrement: compQty } },
            });

            await tx.stockMovement.create({
              data: {
                businessId,
                productId: compProd.id,
                userId: opUser.id,
                type: "VENTA",
                quantity: -compQty,
                stockBefore,
                stockAfter,
                concept: `Venta offline ${finalInvoiceNumber} (receta: ${line.product.name})`,
                reference: sale.id,
                createdAt: occurredAt,
              },
            });
          }

          const compDiscrepancyReasons: string[] = [];
          if (stockAfter < 0) {
            const msg = `Existencia negativa en insumo "${compProd.name}": vendido ${compQty}, disponible ${stockBefore}, quedó en ${stockAfter}`;
            compDiscrepancyReasons.push(msg);
            if (!allowNegativeStock) {
              saleHasNegativeStock = true;
              addStockReview({
                code: "OFFLINE_NEGATIVE_STOCK",
                productId: compProd.id,
                productName: compProd.name,
                soldQty: compQty,
                availableStock: stockBefore,
                stockBefore,
                stockAfter,
                reservedStock,
                reason: msg,
              });
            }
          }
          if (reservedStock > 0 && projectedStockAfter < reservedStock) {
            const availFree = Math.max(0, availableUnreserved);
            const msg = `Insumo "${compProd.name}" usó unidades reservadas: vendido ${compQty}, disponible libre ${availFree} (existencia ${stockBefore}, reservado ${reservedStock})`;
            compDiscrepancyReasons.push(msg);
            addStockReview({
              code: "OFFLINE_RESERVED_STOCK_USED",
              productId: compProd.id,
              productName: compProd.name,
              soldQty: compQty,
              availableStock: availFree,
              stockBefore,
              stockAfter,
              reservedStock,
              reason: msg,
            });
          }
          if (unallocatedQty > 0) {
            const availBatch = round3(Math.max(0, compQty - unallocatedQty));
            const msg = `Lote insuficiente en insumo "${compProd.name}": vendido ${compQty}, disponible en lotes ${availBatch} (${unallocatedQty} sin lote asignado)`;
            compDiscrepancyReasons.push(msg);
            addStockReview({
              code: "OFFLINE_BATCH_INSUFFICIENT",
              productId: compProd.id,
              productName: compProd.name,
              soldQty: compQty,
              availableStock: availBatch,
              stockBefore,
              stockAfter,
              reservedStock,
              unallocatedQty,
              reason: msg,
            });
          }

          if (compDiscrepancyReasons.length > 0) {
            await tx.inventoryDiscrepancy.create({
              data: {
                businessId,
                saleId: sale.id,
                productId: compProd.id,
                expectedStock: stockBefore,
                resultingStock: projectedStockAfter,
                notes: `Venta sin conexión ${finalInvoiceNumber}: ${compDiscrepancyReasons.join(" · ")}`,
                createdAt: occurredAt,
              },
            });
          }
        }
      } else if (line.product.trackStock) {
        const freshProd = await tx.product.findUnique({
          where: { id: line.product.id },
          select: { stock: true, reservedStock: true, name: true },
        });
        const stockBefore = freshProd ? round3(Number(freshProd.stock)) : 0;
        const reservedStock = freshProd
          ? Math.max(0, round3(Number(freshProd.reservedStock || 0)))
          : 0;
        const availableUnreserved = round3(stockBefore - reservedStock);
        if (!saleStockChanges.has(line.product.id)) {
          saleStockChanges.set(line.product.id, stockBefore);
        }
        const projectedStockAfter = round3(stockBefore - baseQty);
        let stockAfter = projectedStockAfter;
        let unallocatedQty = 0;
        const baseConcept = line.presentation
          ? `Venta offline ${finalInvoiceNumber} (${line.quantity} × ${line.presentation.name})`
          : `Venta offline ${finalInvoiceNumber}`;

        const isTracked = this.batchesService.isTracked(business, line.product);
        if (isTracked) {
          const allocRes = await this.batchesService.allocateOffline(tx, {
            businessId,
            productId: line.product.id,
            qty: baseQty,
          });
          unallocatedQty = round3(Number(allocRes.unallocatedQty || 0));
          if (allocRes.productStockAfter !== undefined) {
            stockAfter = allocRes.productStockAfter;
          }
          if (allocRes.allocations.length > 0) {
            await tx.saleItemBatch.createMany({
              data: allocRes.allocations.map((a: any) => ({
                saleItemId: saleItem.id,
                batchId: a.batchId,
                quantity: a.quantity,
                createdAt: occurredAt,
              })),
            });
            for (const a of allocRes.allocations) {
              const batchRange =
                a.batchStockBefore !== undefined && a.batchStockAfter !== undefined
                  ? `, lote ${a.batchStockBefore} → ${a.batchStockAfter}`
                  : '';
              await tx.stockMovement.create({
                data: {
                  businessId,
                  productId: line.product.id,
                  userId: opUser.id,
                  type: "VENTA",
                  quantity: -a.quantity,
                  stockBefore,
                  stockAfter,
                  concept: `${baseConcept} (Lote: ${a.batchNumber}${batchRange})`,
                  reference: sale.id,
                  batchId: a.batchId,
                  createdAt: occurredAt,
                },
              });
            }
          }
          if (unallocatedQty > 0) {
            await tx.stockMovement.create({
              data: {
                businessId,
                productId: line.product.id,
                userId: opUser.id,
                type: "VENTA",
                quantity: -unallocatedQty,
                stockBefore,
                stockAfter,
                concept: `${baseConcept} (Sin lote asignado)`,
                reference: sale.id,
                batchId: null,
                createdAt: occurredAt,
              },
            });
          }
        } else {
          await tx.product.update({
            where: { id: line.product.id },
            data: { stock: { decrement: baseQty } },
          });

          await tx.stockMovement.create({
            data: {
              businessId,
              productId: line.product.id,
              userId: opUser.id,
              type: "VENTA",
              quantity: -baseQty,
              stockBefore,
              stockAfter,
              concept: baseConcept,
              reference: sale.id,
              createdAt: occurredAt,
            },
          });
        }

        const prodDiscrepancyReasons: string[] = [];
        if (stockAfter < 0) {
          const msg = `Existencia negativa en "${line.product.name}": vendido ${baseQty}, disponible ${stockBefore}, quedó en ${stockAfter}`;
          prodDiscrepancyReasons.push(msg);
          if (!allowNegativeStock) {
            saleHasNegativeStock = true;
            addStockReview({
              code: "OFFLINE_NEGATIVE_STOCK",
              productId: line.product.id,
              productName: line.product.name,
              soldQty: baseQty,
              availableStock: stockBefore,
              stockBefore,
              stockAfter,
              reservedStock,
              reason: msg,
            });
          }
        }
        if (reservedStock > 0 && projectedStockAfter < reservedStock) {
          const availFree = Math.max(0, availableUnreserved);
          const msg = `"${line.product.name}" usó unidades reservadas: vendido ${baseQty}, disponible libre ${availFree} (existencia ${stockBefore}, reservado ${reservedStock})`;
          prodDiscrepancyReasons.push(msg);
          addStockReview({
            code: "OFFLINE_RESERVED_STOCK_USED",
            productId: line.product.id,
            productName: line.product.name,
            soldQty: baseQty,
            availableStock: availFree,
            stockBefore,
            stockAfter,
            reservedStock,
            reason: msg,
          });
        }
        if (unallocatedQty > 0) {
          const availBatch = round3(Math.max(0, baseQty - unallocatedQty));
          const msg = `Lote insuficiente en "${line.product.name}": vendido ${baseQty}, disponible en lotes ${availBatch} (${unallocatedQty} sin lote asignado)`;
          prodDiscrepancyReasons.push(msg);
          addStockReview({
            code: "OFFLINE_BATCH_INSUFFICIENT",
            productId: line.product.id,
            productName: line.product.name,
            soldQty: baseQty,
            availableStock: availBatch,
            stockBefore,
            stockAfter,
            reservedStock,
            unallocatedQty,
            reason: msg,
          });
        }

        if (prodDiscrepancyReasons.length > 0) {
          await tx.inventoryDiscrepancy.create({
            data: {
              businessId,
              saleId: sale.id,
              productId: line.product.id,
              expectedStock: stockBefore,
              resultingStock: projectedStockAfter,
              notes: `Venta sin conexión ${finalInvoiceNumber}: ${prodDiscrepancyReasons.join(" · ")}`,
              createdAt: occurredAt,
            },
          });
        }
      }
    }

    // 471b: Si hubo existencia negativa, uso de unidades reservadas o lote insuficiente,
    // marcar la venta para revisión y crear UNA sola PosOfflineReviewItem por venta y motivo.
    let stockReviewSummary: string | null = null;
    if (stockReviewByCode.size > 0) {
      const allReasons: string[] = [];
      for (const [code, entries] of stockReviewByCode.entries()) {
        const codeReason = entries.map((e) => e.reason).join(" · ");
        allReasons.push(codeReason);

        const existingReview = await tx.posOfflineReviewItem.findFirst({
          where: { businessId, entityId: sale.id, code },
          select: { id: true },
        });
        if (!existingReview) {
          await tx.posOfflineReviewItem.create({
            data: {
              businessId,
              entityType: isCreditSale ? "CREDIT_SALE" : "SALE",
              entityId: sale.id,
              operationType: "SALE",
              clientRequestId: op.clientRequestId.trim(),
              deviceId: device.deviceId,
              deviceName: device.name,
              userId: opUser.id,
              userName: opUser.name,
              code,
              reason: codeReason,
              conflictData: {
                saleId: sale.id,
                invoiceNumber: finalInvoiceNumber,
                items: entries,
              } as any,
            },
          });
        }
      }
      stockReviewSummary = allReasons.join(" · ");
      effectiveReviewReason = [effectiveReviewReason, stockReviewSummary]
        .filter(Boolean)
        .join(" · ");
      await tx.sale.update({
        where: { id: sale.id },
        data: {
          hasNegativeStock: saleHasNegativeStock ? true : undefined,
          needsReview: true,
          reviewReason: effectiveReviewReason,
        },
      });
    }

    // 336a: Si es venta a crédito, crear CreditAccount + CreditInstallment y auditar
    if (isCreditSale && resolvedCustomer && creditDueDate) {
      const downPayment = Math.max(0, Math.round((calcResult.total - creditAmount) * 100) / 100);
      const createdCreditAccount = await tx.creditAccount.create({
        data: {
          saleId: sale.id,
          customerId: resolvedCustomer.id,
          businessId,
          originalAmount: creditAmount,
          balance: creditAmount,
          principalAmount: new Prisma.Decimal(creditAmount.toFixed(2)),
          downPaymentAmount: new Prisma.Decimal(downPayment.toFixed(2)),
          interestAmount: new Prisma.Decimal(0),
          installmentsCount: 1,
          dueDate: creditDueDate,
          finalDueDate: creditDueDate,
          status: CreditAccountStatus.PENDING,
          createdAt: occurredAt,
        },
      });

      await tx.creditInstallment.create({
        data: {
          creditAccountId: createdCreditAccount.id,
          installmentNumber: 1,
          dueDate: creditDueDate,
          amount: new Prisma.Decimal(creditAmount.toFixed(2)),
          paidAmount: new Prisma.Decimal(0),
          status: CreditInstallmentStatus.PENDING,
          createdAt: occurredAt,
        },
      });

      await this.auditService.record(
        {
          businessId,
          userId: opUser.id,
          userRole: opUser.role,
          action: "CREDIT_SALE_CREATED",
          entityType: "Sale",
          entityId: sale.id,
          after: {
            invoiceNumber: finalInvoiceNumber,
            customerId: resolvedCustomer.id,
            creditAccountId: createdCreditAccount.id,
            creditAmount,
            creditLimitExceeded,
            syncedFromOfflineBatch: true,
          },
          reason: "Venta a crédito registrada sin internet",
        },
        tx as any,
      );
    }

    // 358a: Crear garantías para ventas offline si el módulo está activo (nunca rechazar; marcar revisión si faltan datos o hay conflicto)
    let warrantyReviewIssues: Array<{
      code: 'WARRANTY_DATA_INCOMPLETE' | 'WARRANTY_SERIAL_CONFLICT';
      message: string;
      productId?: string | null;
      serialNumber?: string | null;
    }> = [];
    if (business.warrantiesEnabled) {
      const warrantyInputs: WarrantySaleItemInput[] = [];
      for (let idx = 0; idx < preparedLines.length; idx++) {
        const line = preparedLines[idx];
        const saleItem = sale.items[idx];
        if (!saleItem || !line.product) continue;
        const baseQty = round3(line.quantity * line.conversionFactor);
        const unitPriceSnapshot =
          baseQty > 0
            ? Math.round((Number(saleItem.subtotal) / baseQty) * 100) / 100
            : Number(line.unitPrice);
        warrantyInputs.push({
          saleItemId: saleItem.id,
          productId: line.product.id,
          product: line.product,
          productNameSnapshot: saleItem.productName || line.product.name,
          productCodeSnapshot: line.product.sku || line.product.barcode || null,
          unitPriceSnapshot,
          baseQty,
          serialNumbers: line.serialNumbers,
        });
      }
      const warrantyRes = await this.warrantiesService.createWarrantiesForSale(tx, {
        businessId,
        warrantiesEnabled: true,
        saleId: sale.id,
        startsAt: occurredAt,
        customerId: sale.customerId,
        customerName: effectiveCustomerName,
        customerIdNumber: effectiveCustomerIdNumber,
        customerPhone: effectiveCustomerPhone,
        sellerId: resolvedSellerId || opUser.id,
        sellerName: resolvedSellerName || opUser.name,
        items: warrantyInputs,
        isOffline: true,
      });
      warrantyReviewIssues = warrantyRes.reviewIssues;

      if (warrantyReviewIssues.length > 0) {
        const warrantyReviewReason = warrantyReviewIssues.map((i) => i.message).join(' · ');
        const primaryCode = warrantyReviewIssues.some((i) => i.code === 'WARRANTY_SERIAL_CONFLICT')
          ? 'WARRANTY_SERIAL_CONFLICT'
          : 'WARRANTY_DATA_INCOMPLETE';
        const mergedReason = [effectiveReviewReason, warrantyReviewReason]
          .filter(Boolean)
          .join(' · ');

        await tx.sale.update({
          where: { id: sale.id },
          data: {
            needsReview: true,
            reviewReason: mergedReason,
          },
        });

        await tx.posOfflineReviewItem.create({
          data: {
            businessId,
            entityType: isCreditSale ? "CREDIT_SALE" : "SALE",
            entityId: sale.id,
            operationType: "SALE",
            clientRequestId: op.clientRequestId.trim(),
            deviceId: device.deviceId,
            deviceName: device.name,
            userId: opUser.id,
            userName: opUser.name,
            code: primaryCode,
            reason: warrantyReviewReason,
            conflictData: {
              saleId: sale.id,
              invoiceNumber: finalInvoiceNumber,
              issues: warrantyReviewIssues,
            } as any,
          },
        });
      }
    }

    if (needsInvoiceReview && invoiceReviewCode && invoiceReviewReason) {
      await tx.posOfflineReviewItem.create({
        data: {
          businessId,
          entityType: isCreditSale ? "CREDIT_SALE" : "SALE",
          entityId: sale.id,
          operationType: "SALE",
          clientRequestId: op.clientRequestId.trim(),
          deviceId: device.deviceId,
          deviceName: device.name,
          userId: opUser.id,
          userName: opUser.name,
          code: invoiceReviewCode,
          reason: invoiceReviewReason,
          conflictData: invoiceConflictData as any,
        },
      });
    }

    const salePushEvent: OfflinePushEvent = {
      type: "SALE",
      saleId: sale.id,
      invoiceNumber: finalInvoiceNumber,
      total: Number(calcResult.total || 0),
      actorId: opUser.id,
      actorName: opUser.name || "Un cajero",
      stockChanges: Array.from(saleStockChanges.entries()).map(
        ([productId, stockBefore]) => ({ productId, stockBefore }),
      ),
    };

    if (creditLimitExceeded && creditLimitConflictData) {
      const creditConflictFull = {
        saleId: sale.id,
        invoiceNumber: finalInvoiceNumber,
        ...creditLimitConflictData,
      };
      const creditReviewReason = creditLimitReviewMessage;

      await tx.posOfflineReviewItem.create({
        data: {
          businessId,
          entityType: "CREDIT_SALE",
          entityId: sale.id,
          operationType: "SALE",
          clientRequestId: op.clientRequestId.trim(),
          deviceId: device.deviceId,
          deviceName: device.name,
          userId: opUser.id,
          userName: opUser.name,
          code: "CREDIT_LIMIT_EXCEEDED",
          reason: creditReviewReason,
          conflictData: creditConflictFull as any,
        },
      });

      return {
        status: "NEEDS_REVIEW",
        serverId: sale.id,
        invoiceNumber: finalInvoiceNumber,
        code: "CREDIT_LIMIT_EXCEEDED",
        message: creditReviewReason,
        conflictData: creditConflictFull,
        reviewEntityType: "CREDIT_SALE",
        pushEvent: salePushEvent,
      };
    }

    if (needsInvoiceReview && invoiceReviewCode && invoiceReviewReason) {
      return {
        status: "NEEDS_REVIEW",
        serverId: sale.id,
        invoiceNumber: finalInvoiceNumber,
        code: invoiceReviewCode,
        message: invoiceReviewReason,
        conflictData: invoiceConflictData,
        reviewEntityType: isCreditSale ? "CREDIT_SALE" : "SALE",
        pushEvent: salePushEvent,
      };
    }

    if (warrantyReviewIssues.length > 0) {
      const primaryCode = warrantyReviewIssues.some((i) => i.code === 'WARRANTY_SERIAL_CONFLICT')
        ? 'WARRANTY_SERIAL_CONFLICT'
        : 'WARRANTY_DATA_INCOMPLETE';
      const warrantyReviewReason = warrantyReviewIssues.map((i) => i.message).join(' · ');
      return {
        status: "NEEDS_REVIEW",
        serverId: sale.id,
        invoiceNumber: finalInvoiceNumber,
        code: primaryCode,
        message: warrantyReviewReason,
        conflictData: {
          saleId: sale.id,
          invoiceNumber: finalInvoiceNumber,
          issues: warrantyReviewIssues,
        },
        reviewEntityType: isCreditSale ? "CREDIT_SALE" : "SALE",
        pushEvent: salePushEvent,
      };
    }

    if (stockReviewByCode.size > 0 && stockReviewSummary) {
      const [primaryCode] = Array.from(stockReviewByCode.keys());
      const allStockIssues = Array.from(stockReviewByCode.values()).flat();
      return {
        status: "NEEDS_REVIEW",
        serverId: sale.id,
        invoiceNumber: finalInvoiceNumber,
        code: primaryCode,
        message: stockReviewSummary,
        conflictData: {
          saleId: sale.id,
          invoiceNumber: finalInvoiceNumber,
          issues: allStockIssues,
        },
        reviewEntityType: isCreditSale ? "CREDIT_SALE" : "SALE",
        pushEvent: salePushEvent,
      };
    }

    return {
      status: "APPLIED",
      serverId: sale.id,
      invoiceNumber: finalInvoiceNumber,
      reviewEntityType: isCreditSale ? "CREDIT_SALE" : "SALE",
      pushEvent: salePushEvent,
    };
  }

  // ═════════════════════════════════════════════════════════════════════════════
  // 3. VOID
  // ═════════════════════════════════════════════════════════════════════════════
  private async handleVoid(
    tx: Prisma.TransactionClient,
    ctx: {
      businessId: string;
      business: {
        id: string;
        organizationId: string | null;
        tracksBatches: boolean;
      };
      device: { id: string; deviceId: string; name: string };
      opUser: ResolvedOpUser;
      inactiveWarning: boolean;
      occurredAt: Date;
      policies: any;
      op: OfflineBatchOperationDto;
      batchLocalIdToServerId: Map<string, string>;
      rejectedLocalIds: Set<string>;
      opUserPerms?: ResolvedUserPermissionsContext;
      onPermissionChanged?: () => void;
    },
  ): Promise<HandlerOutcome> {
    const {
      businessId,
      business,
      device,
      opUser,
      occurredAt,
      policies,
      op,
      batchLocalIdToServerId,
      rejectedLocalIds,
      opUserPerms,
      onPermissionChanged,
    } = ctx;
    const payload = op.payload || {};

    const saleId = await this.resolveLocalRef(
      tx,
      businessId,
      device.deviceId,
      payload.saleId,
      payload.saleLocalId,
      batchLocalIdToServerId,
      rejectedLocalIds,
      "venta",
    );
    if (!saleId) {
      throw new OpRejectedError(
        "SALE_ID_REQUIRED",
        "Debés indicar saleId o saleLocalId para anular una venta.",
      );
    }

    const sale = await tx.sale.findFirst({
      where: { id: saleId, businessId },
      include: {
        items: {
          include: {
            product: {
              include: {
                recipeComponents: {
                  include: { componentProduct: true },
                },
              },
            },
          },
        },
        payments: true,
        returns: { select: { id: true } },
      },
    });

    if (!sale) {
      throw new OpRejectedError(
        "SALE_NOT_FOUND",
        "La venta a anular no existe en este negocio.",
      );
    }

    // Si la venta ya estaba anulada en el servidor -> ALREADY_APPLIED sin doble efecto
    if (sale.status === "VOIDED" || sale.status === "CANCELLED") {
      return {
        status: "ALREADY_APPLIED",
        serverId: sale.id,
        invoiceNumber: sale.invoiceNumber,
        code: "SALE_ALREADY_VOIDED",
        message: "La venta ya estaba anulada en el servidor.",
        reviewEntityType: "VOID",
      };
    }

    if (policies?.voidsCompletedEnabled === false) {
      throw new OpRejectedError(
        "VOIDS_DISABLED",
        "Las anulaciones de ventas están deshabilitadas por política del negocio.",
      );
    }

    const reason = String(payload.reason || "").trim();
    if (!reason) {
      throw new OpRejectedError(
        "REASON_REQUIRED",
        "Debés indicar el motivo de la anulación.",
      );
    }

    let approvedById: string | null = null;
    const isCashierOrSeller =
      opUser.role === UserRole.CAJERO || opUser.role === UserRole.VENDEDOR;
    const voidFlagOverride = opUserPerms?.enabled
      ? opUserPerms.overrides.flags.voidOrReturn
      : undefined;
    if (voidFlagOverride === false) {
      if (payload.authorizedByUserId) {
        approvedById = await this.validateApproverUser(
          tx,
          businessId,
          business.organizationId,
          payload.authorizedByUserId,
        );
      }
      if (!approvedById) {
        onPermissionChanged?.();
      }
    } else if (voidFlagOverride === true) {
      if (payload.authorizedByUserId) {
        approvedById = await this.validateApproverUser(
          tx,
          businessId,
          business.organizationId,
          payload.authorizedByUserId,
        );
      }
    } else if (isCashierOrSeller && policies?.voidsRequireApproval) {
      approvedById = await this.validateApproverUser(
        tx,
        businessId,
        business.organizationId,
        payload.authorizedByUserId,
      );
      if (!approvedById) {
        throw new OpRejectedError(
          "APPROVAL_REQUIRED",
          "La anulación requiere aprobación de un encargado o administrador activo.",
        );
      }
    } else if (payload.authorizedByUserId) {
      approvedById = await this.validateApproverUser(
        tx,
        businessId,
        business.organizationId,
        payload.authorizedByUserId,
      );
    }

    if (sale.returns && sale.returns.length > 0) {
      throw new OpRejectedError(
        "SALE_HAS_RETURNS",
        "La venta tiene devoluciones previas; debés devolver el resto en lugar de anular.",
      );
    }

    if (sale.status !== "COMPLETED") {
      throw new OpRejectedError(
        "SALE_NOT_VOIDABLE",
        "Solo se pueden anular ventas completadas.",
      );
    }

    // Reposición de stock
    for (const item of sale.items) {
      const factor =
        item.conversionFactor != null ? Number(item.conversionFactor) : 1;
      const baseQty = round3(Number(item.quantity) * factor);
      if (
        item.productId &&
        item.product?.isRecipe &&
        item.product.recipeComponents &&
        item.product.recipeComponents.length > 0
      ) {
        for (const comp of item.product.recipeComponents) {
          const compProd = comp.componentProduct;
          if (!compProd?.trackStock) continue;
          const returnQty = round3(baseQty * Number(comp.quantity));
          const currentComp = await tx.product.findUnique({
            where: { id: compProd.id },
            select: { stock: true, cost: true },
          });
          const stockBefore = currentComp ? round3(Number(currentComp.stock)) : 0;
          let stockAfter = round3(stockBefore + returnQty);
          const isCompTracked = this.batchesService.isTracked(business, compProd);
          if (isCompTracked) {
            const returnedBatches = await this.batchesService.returnToBatches(
              tx,
              item.id,
              returnQty,
              {
                businessId,
                productId: compProd.id,
                cost: currentComp?.cost != null ? Number(currentComp.cost) : null,
                occurredAt,
              },
            );
            const postComp = await tx.product.findUnique({
              where: { id: compProd.id },
              select: { stock: true },
            });
            if (postComp) stockAfter = round3(Number(postComp.stock));

            for (const r of returnedBatches) {
              await tx.stockMovement.create({
                data: {
                  businessId,
                  productId: compProd.id,
                  userId: opUser.id,
                  type: "DEVOLUCION",
                  quantity: r.quantity,
                  stockBefore,
                  stockAfter,
                  concept: `Anulación offline venta ${sale.invoiceNumber} (receta: ${item.productName}) (Lote: ${r.batchNumber}, lote ${r.batchStockBefore} → ${r.batchStockAfter})`,
                  reference: sale.id,
                  batchId: r.batchId,
                  createdAt: occurredAt,
                },
              });
            }
          } else {
            await tx.product.update({
              where: { id: compProd.id },
              data: { stock: { increment: returnQty } },
            });
            await tx.stockMovement.create({
              data: {
                businessId,
                productId: compProd.id,
                userId: opUser.id,
                type: "DEVOLUCION",
                quantity: returnQty,
                stockBefore,
                stockAfter,
                concept: `Anulación offline venta ${sale.invoiceNumber} (receta: ${item.productName})`,
                reference: sale.id,
                createdAt: occurredAt,
              },
            });
          }
        }
      } else if (item.productId && item.product?.trackStock) {
        const currentProd = await tx.product.findUnique({
          where: { id: item.productId },
          select: { stock: true, cost: true },
        });
        const stockBefore = currentProd ? round3(Number(currentProd.stock)) : 0;
        let stockAfter = round3(stockBefore + baseQty);
        const baseConcept = item.presentationName
          ? `Anulación offline venta ${sale.invoiceNumber} (${item.quantity} × ${item.presentationName})`
          : `Anulación offline venta ${sale.invoiceNumber}`;
        const isTracked = this.batchesService.isTracked(business, item.product);
        if (isTracked) {
          const returnedBatches = await this.batchesService.returnToBatches(
            tx,
            item.id,
            baseQty,
            {
              businessId,
              productId: item.productId,
              cost: currentProd?.cost != null ? Number(currentProd.cost) : null,
              occurredAt,
            },
          );
          const postProd = await tx.product.findUnique({
            where: { id: item.productId },
            select: { stock: true },
          });
          if (postProd) stockAfter = round3(Number(postProd.stock));

          for (const r of returnedBatches) {
            await tx.stockMovement.create({
              data: {
                businessId,
                productId: item.productId,
                userId: opUser.id,
                type: "DEVOLUCION",
                quantity: r.quantity,
                stockBefore,
                stockAfter,
                concept: `${baseConcept} (Lote: ${r.batchNumber}, lote ${r.batchStockBefore} → ${r.batchStockAfter})`,
                reference: sale.id,
                batchId: r.batchId,
                createdAt: occurredAt,
              },
            });
          }
        } else {
          await tx.product.update({
            where: { id: item.productId },
            data: { stock: { increment: baseQty } },
          });
          await tx.stockMovement.create({
            data: {
              businessId,
              productId: item.productId,
              userId: opUser.id,
              type: "DEVOLUCION",
              quantity: baseQty,
              stockBefore,
              stockAfter,
              concept: baseConcept,
              reference: sale.id,
              createdAt: occurredAt,
            },
          });
        }
      }
    }

    // Reverso de efectivo
    let netCashPaidDec = new Prisma.Decimal(0);
    if (sale.payments && sale.payments.length > 0) {
      for (const p of sale.payments) {
        if (p.method === PosPaymentMethod.EFECTIVO) {
          const tendered = new Prisma.Decimal(
            p.amountTendered != null
              ? p.amountTendered.toString()
              : p.amount.toString(),
          );
          const change = new Prisma.Decimal(
            p.change != null ? p.change.toString() : 0,
          );
          const isUsd = (p.currency || "").toUpperCase() === "USD";
          if (isUsd) {
            const rate = new Prisma.Decimal(
              p.exchangeRate != null ? p.exchangeRate.toString() : 1,
            );
            const baseTendered =
              p.amountBase != null
                ? new Prisma.Decimal(p.amountBase.toString())
                : tendered.times(rate).toDecimalPlaces(2);
            netCashPaidDec = netCashPaidDec.plus(baseTendered.minus(change));
          } else {
            netCashPaidDec = netCashPaidDec.plus(tendered.minus(change));
          }
        }
      }
    } else if (sale.paymentMethod === PosPaymentMethod.EFECTIVO) {
      netCashPaidDec = new Prisma.Decimal(
        sale.total != null ? sale.total.toString() : 0,
      );
    }

    if (netCashPaidDec.greaterThan(0)) {
      let targetShiftId = await this.resolveLocalRef(
        tx,
        businessId,
        device.deviceId,
        payload.cashRegisterId,
        payload.cashRegisterLocalId,
        batchLocalIdToServerId,
        rejectedLocalIds,
        "turno de caja",
      );
      if (!targetShiftId && sale.cashRegisterId) {
        const saleShift = await tx.cashRegister.findFirst({
          where: { id: sale.cashRegisterId, businessId, status: "OPEN" },
          select: { id: true },
        });
        targetShiftId = saleShift?.id || null;
      }
      if (!targetShiftId) {
        const openDeviceShift = await tx.cashRegister.findFirst({
          where: { businessId, deviceId: device.deviceId, status: "OPEN" },
          orderBy: { openedAt: "desc" },
          select: { id: true },
        });
        targetShiftId = openDeviceShift?.id || null;
      }

      if (targetShiftId) {
        await tx.cashMovement.create({
          data: {
            businessId,
            cashRegisterId: targetShiftId,
            userId: opUser.id,
            type: "SALIDA",
            amount: netCashPaidDec,
            concept: `Anulación venta ${sale.invoiceNumber}`,
            currency: "NIO",
            exchangeRate: new Prisma.Decimal(1),
            amountBase: netCashPaidDec,
            createdAt: occurredAt,
          },
        });
      }
    }

    await tx.sale.update({
      where: { id: sale.id },
      data: {
        status: "VOIDED",
        voidedAt: occurredAt,
        voidedById: opUser.id,
        voidReason: reason,
        voidApprovedById: approvedById,
      },
    });

    // 358a: Anular garantías activas asociadas al comprobante anulado offline
    await this.warrantiesService.voidWarrantiesForSale(
      tx,
      businessId,
      sale.id,
      `Anulación offline de comprobante ${sale.invoiceNumber}: ${reason}`,
    );

    await this.auditService.record({
      businessId,
      userId: opUser.id,
      userRole: opUser.role,
      action: "ANULAR_VENTA",
      entityType: "Sale",
      entityId: sale.id,
      after: {
        status: "VOIDED",
        reason,
        approvedById,
        syncedFromOfflineBatch: true,
      },
      reason,
    });

    return {
      status: "APPLIED",
      serverId: sale.id,
      invoiceNumber: sale.invoiceNumber,
      reviewEntityType: "VOID",
      pushEvent: {
        type: "VOID",
        entityId: sale.id,
        saleId: sale.id,
        invoiceNumber: sale.invoiceNumber,
        amount: Number(sale.total || 0),
        actorId: opUser.id,
        actorName: opUser.name || "Un usuario",
        reason,
        approvedById,
      },
    };
  }

  // ═════════════════════════════════════════════════════════════════════════════
  // 4. RETURN
  // ═════════════════════════════════════════════════════════════════════════════
  private async handleReturn(
    tx: Prisma.TransactionClient,
    ctx: {
      businessId: string;
      business: {
        id: string;
        organizationId: string | null;
        tracksBatches: boolean;
      };
      device: { id: string; deviceId: string; name: string };
      opUser: ResolvedOpUser;
      inactiveWarning: boolean;
      occurredAt: Date;
      policies: any;
      op: OfflineBatchOperationDto;
      batchLocalIdToServerId: Map<string, string>;
      rejectedLocalIds: Set<string>;
      opUserPerms?: ResolvedUserPermissionsContext;
      onPermissionChanged?: () => void;
    },
  ): Promise<HandlerOutcome> {
    const {
      businessId,
      business,
      device,
      opUser,
      occurredAt,
      policies,
      op,
      batchLocalIdToServerId,
      rejectedLocalIds,
      opUserPerms,
      onPermissionChanged,
    } = ctx;
    const payload = op.payload || {};

    if (policies?.returnsEnabled === false) {
      throw new OpRejectedError(
        "RETURNS_DISABLED",
        "Las devoluciones están deshabilitadas por política del negocio.",
      );
    }

    const reason = String(payload.reason || "").trim();
    if (!reason) {
      throw new OpRejectedError(
        "REASON_REQUIRED",
        "Debés indicar el motivo de la devolución.",
      );
    }

    let approvedById: string | null = null;
    const isCashierOrSeller =
      opUser.role === UserRole.CAJERO || opUser.role === UserRole.VENDEDOR;
    const returnFlagOverride = opUserPerms?.enabled
      ? opUserPerms.overrides.flags.voidOrReturn
      : undefined;
    if (returnFlagOverride === false) {
      if (payload.authorizedByUserId) {
        approvedById = await this.validateApproverUser(
          tx,
          businessId,
          business.organizationId,
          payload.authorizedByUserId,
        );
      }
      if (!approvedById) {
        onPermissionChanged?.();
      }
    } else if (returnFlagOverride === true) {
      if (payload.authorizedByUserId) {
        approvedById = await this.validateApproverUser(
          tx,
          businessId,
          business.organizationId,
          payload.authorizedByUserId,
        );
      }
    } else if (isCashierOrSeller && policies?.returnsRequireApproval) {
      approvedById = await this.validateApproverUser(
        tx,
        businessId,
        business.organizationId,
        payload.authorizedByUserId,
      );
      if (!approvedById) {
        throw new OpRejectedError(
          "APPROVAL_REQUIRED",
          "La devolución requiere aprobación de un encargado o administrador activo.",
        );
      }
    } else if (payload.authorizedByUserId) {
      approvedById = await this.validateApproverUser(
        tx,
        businessId,
        business.organizationId,
        payload.authorizedByUserId,
      );
    }

    const saleId = await this.resolveLocalRef(
      tx,
      businessId,
      device.deviceId,
      payload.saleId,
      payload.saleLocalId,
      batchLocalIdToServerId,
      rejectedLocalIds,
      "venta",
    );
    if (!saleId) {
      throw new OpRejectedError(
        "SALE_ID_REQUIRED",
        "Debés indicar saleId o saleLocalId para registrar una devolución.",
      );
    }

    const sale = await tx.sale.findFirst({
      where: { id: saleId, businessId },
      include: {
        items: {
          include: {
            product: {
              include: {
                recipeComponents: {
                  include: { componentProduct: true },
                },
              },
            },
          },
        },
        payments: true,
        returns: true,
        creditAccount: true,
      },
    });

    if (!sale) {
      throw new OpRejectedError(
        "SALE_NOT_FOUND",
        "La venta para devolución no existe en este negocio.",
      );
    }

    if (sale.status === "VOIDED" || sale.status === "CANCELLED") {
      throw new OpRejectedError(
        "SALE_VOIDED",
        "No se puede devolver una venta que ya fue anulada.",
      );
    }

    if (sale.status === "RETURNED") {
      return {
        status: "ALREADY_APPLIED",
        serverId: sale.id,
        invoiceNumber: sale.invoiceNumber,
        code: "SALE_ALREADY_RETURNED",
        message: "La venta ya había sido devuelta en su totalidad.",
        reviewEntityType: "RETURN",
      };
    }

    if (policies?.returnsMaxDays && policies.returnsMaxDays > 0) {
      const diffDays =
        (occurredAt.getTime() - new Date(sale.createdAt).getTime()) /
        (1000 * 60 * 60 * 24);
      if (diffDays > policies.returnsMaxDays) {
        throw new OpRejectedError(
          "RETURN_WINDOW_EXCEEDED",
          `La venta supera el plazo máximo de ${policies.returnsMaxDays} días para devoluciones.`,
        );
      }
    }

    const reqItems = Array.isArray(payload.items) ? payload.items : [];
    if (reqItems.length === 0) {
      throw new OpRejectedError(
        "EMPTY_RETURN_ITEMS",
        "Debés indicar al menos un artículo para devolver.",
      );
    }

    const previouslyRefundedDec = (sale.returns || []).reduce(
      (s, r) => s.plus(new Prisma.Decimal(r.refundAmount.toString())),
      new Prisma.Decimal(0),
    );
    const remainingSaleRefundableDec = new Prisma.Decimal(
      sale.total.toString(),
    ).minus(previouslyRefundedDec);

    let totalReturnRefundDec = new Prisma.Decimal(0);
    let totalReturnTaxDec = new Prisma.Decimal(0);
    const cappedAdjustments: Array<Record<string, any>> = [];
    const returnLinesData: Array<{
      saleItem: any;
      qty: number;
      restock: boolean;
      warrantyIds?: string[];
      serialNumbers?: string[];
      discountProrated: number;
      taxRate: number;
      taxIncluded: boolean;
      taxAmount: number;
      refundAmount: number;
    }> = [];

    const appliedBySaleItemId = new Map<string, number>();

    for (const itemInput of reqItems) {
      const saleItem =
        (itemInput.saleItemId
          ? sale.items.find((si) => si.id === itemInput.saleItemId)
          : undefined) ||
        sale.items.find(
          (si) =>
            si.productId === itemInput.productId &&
            (itemInput.presentationId
              ? si.presentationId === itemInput.presentationId
              : true),
        );

      if (!saleItem) {
        throw new OpRejectedError(
          "SALE_ITEM_NOT_FOUND",
          "Uno de los artículos a devolver no pertenece a la venta indicada.",
        );
      }

      const requestedQty = Number(itemInput.qty ?? itemInput.quantity);
      if (!Number.isFinite(requestedQty) || requestedQty <= 0) {
        throw new OpRejectedError(
          "INVALID_QUANTITY",
          `Cantidad a devolver inválida para ${saleItem.productName}.`,
        );
      }

      const alreadyInThisReq = appliedBySaleItemId.get(saleItem.id) || 0;
      const availableQty = round3(
        Number(saleItem.quantity) -
          Number(saleItem.returnedQty || 0) -
          alreadyInThisReq,
      );

      let effectiveQty = requestedQty;
      if (effectiveQty > availableQty) {
        effectiveQty = Math.max(0, availableQty);
        cappedAdjustments.push({
          saleItemId: saleItem.id,
          productId: saleItem.productId,
          productName: saleItem.productName,
          requestedQty,
          appliedQty: effectiveQty,
          alreadyReturnedQty: Number(saleItem.returnedQty || 0),
          soldQty: Number(saleItem.quantity),
        });
      }

      if (effectiveQty <= 0) {
        continue;
      }

      appliedBySaleItemId.set(saleItem.id, alreadyInThisReq + effectiveQty);

      const returningQtyDec = new Prisma.Decimal(effectiveQty.toString());
      const qtyRatio = returningQtyDec.dividedBy(
        new Prisma.Decimal(saleItem.quantity.toString()),
      );
      const lineChargedSubtotalDec = new Prisma.Decimal(
        saleItem.subtotal.toString(),
      ).times(qtyRatio);

      let lineTaxDec = new Prisma.Decimal(0);
      let lineRefundDec = new Prisma.Decimal(0);
      let proratedDiscountDec = new Prisma.Decimal(0);

      if (sale.taxModel === "PER_LINE") {
        proratedDiscountDec = new Prisma.Decimal(
          saleItem.manualDiscountShare || 0,
        )
          .times(qtyRatio)
          .toDecimalPlaces(2);
        const netBaseDec = lineChargedSubtotalDec.minus(proratedDiscountDec);

        if (saleItem.taxable && (saleItem.taxAmount || 0) > 0) {
          lineTaxDec = new Prisma.Decimal(saleItem.taxAmount.toString())
            .times(qtyRatio)
            .toDecimalPlaces(2);
        }
        lineRefundDec = sale.taxIncluded
          ? netBaseDec.toDecimalPlaces(2)
          : netBaseDec.plus(lineTaxDec).toDecimalPlaces(2);
      } else {
        const saleSubtotalDec = new Prisma.Decimal(sale.subtotal.toString());
        const saleDiscountDec = new Prisma.Decimal(
          sale.discountAmount.toString(),
        );
        if (
          saleSubtotalDec.greaterThan(0) &&
          saleDiscountDec.greaterThan(0)
        ) {
          proratedDiscountDec = lineChargedSubtotalDec
            .dividedBy(saleSubtotalDec)
            .times(saleDiscountDec)
            .toDecimalPlaces(2);
        }
        const netBaseDec = lineChargedSubtotalDec.minus(proratedDiscountDec);
        if (sale.taxEnabled && sale.taxRate > 0) {
          const rateDec = new Prisma.Decimal(sale.taxRate.toString()).dividedBy(
            100,
          );
          if (sale.taxIncluded) {
            lineTaxDec = netBaseDec
              .minus(netBaseDec.dividedBy(new Prisma.Decimal(1).plus(rateDec)))
              .toDecimalPlaces(2);
            lineRefundDec = netBaseDec.toDecimalPlaces(2);
          } else {
            lineTaxDec = netBaseDec.times(rateDec).toDecimalPlaces(2);
            lineRefundDec = netBaseDec.plus(lineTaxDec).toDecimalPlaces(2);
          }
        } else {
          lineRefundDec = netBaseDec.toDecimalPlaces(2);
        }
      }

      totalReturnRefundDec = totalReturnRefundDec.plus(lineRefundDec);
      totalReturnTaxDec = totalReturnTaxDec.plus(lineTaxDec);

      returnLinesData.push({
        saleItem,
        qty: effectiveQty,
        restock: itemInput.restock !== false,
        warrantyIds: Array.isArray(itemInput.warrantyIds) ? itemInput.warrantyIds : undefined,
        serialNumbers: Array.isArray(itemInput.serialNumbers) ? itemInput.serialNumbers : undefined,
        discountProrated: Number(proratedDiscountDec),
        taxRate:
          sale.taxModel === "PER_LINE"
            ? saleItem.taxable
              ? saleItem.taxRate
              : 0
            : sale.taxRate,
        taxIncluded: sale.taxModel === "PER_LINE" ? false : sale.taxIncluded,
        taxAmount: Number(lineTaxDec),
        refundAmount: Number(lineRefundDec),
      });
    }

    if (returnLinesData.length === 0) {
      throw new OpRejectedError(
        "NOTHING_TO_RETURN",
        "Los artículos indicados ya no tienen cantidad disponible para devolver.",
      );
    }

    let allItemsFullyReturned = true;
    for (const item of sale.items) {
      const added = appliedBySaleItemId.get(item.id) || 0;
      if (Number(item.returnedQty || 0) + added < Number(item.quantity)) {
        allItemsFullyReturned = false;
        break;
      }
    }

    if (allItemsFullyReturned) {
      if (!totalReturnRefundDec.equals(remainingSaleRefundableDec)) {
        totalReturnRefundDec = remainingSaleRefundableDec;
        if (returnLinesData.length > 0) {
          const othersSum = returnLinesData
            .slice(0, -1)
            .reduce(
              (s, l) => s.plus(new Prisma.Decimal(l.refundAmount)),
              new Prisma.Decimal(0),
            );
          returnLinesData[returnLinesData.length - 1].refundAmount = Number(
            remainingSaleRefundableDec.minus(othersSum),
          );
        }
      }
    } else if (totalReturnRefundDec.greaterThan(remainingSaleRefundableDec)) {
      totalReturnRefundDec = remainingSaleRefundableDec;
    }

    const rawRefundMethod = String(
      payload.refundMethod ||
        (sale.paymentMethod === PosPaymentMethod.CREDITO
          ? PosPaymentMethod.CREDITO
          : PosPaymentMethod.EFECTIVO),
    ).toUpperCase();
    const refundMethod = (Object.values(PosPaymentMethod).includes(
      rawRefundMethod as PosPaymentMethod,
    )
      ? rawRefundMethod
      : PosPaymentMethod.EFECTIVO) as PosPaymentMethod;

    // Movimiento de caja si es efectivo
    let openShiftId: string | null = null;
    if (
      refundMethod === PosPaymentMethod.EFECTIVO &&
      totalReturnRefundDec.greaterThan(0) &&
      payload.affectCashRegister !== false
    ) {
      let targetShiftId = await this.resolveLocalRef(
        tx,
        businessId,
        device.deviceId,
        payload.cashRegisterId,
        payload.cashRegisterLocalId,
        batchLocalIdToServerId,
        rejectedLocalIds,
        "turno de caja",
      );
      if (!targetShiftId && sale.cashRegisterId) {
        const saleShift = await tx.cashRegister.findFirst({
          where: { id: sale.cashRegisterId, businessId, status: "OPEN" },
          select: { id: true },
        });
        targetShiftId = saleShift?.id || null;
      }
      if (!targetShiftId) {
        const openDeviceShift = await tx.cashRegister.findFirst({
          where: { businessId, deviceId: device.deviceId, status: "OPEN" },
          orderBy: { openedAt: "desc" },
          select: { id: true },
        });
        targetShiftId = openDeviceShift?.id || null;
      }
      if (targetShiftId) {
        openShiftId = targetShiftId;
        await tx.cashMovement.create({
          data: {
            businessId,
            cashRegisterId: targetShiftId,
            userId: opUser.id,
            type: "SALIDA",
            amount: totalReturnRefundDec,
            concept: `Reembolso devolución venta ${sale.invoiceNumber}`,
            currency: "NIO",
            exchangeRate: new Prisma.Decimal(1),
            amountBase: totalReturnRefundDec,
            createdAt: occurredAt,
          },
        });
      }
    }

    if (refundMethod === PosPaymentMethod.CREDITO && sale.creditAccount) {
      const currentBalDec = new Prisma.Decimal(
        sale.creditAccount.balance.toString(),
      );
      if (totalReturnRefundDec.greaterThanOrEqualTo(currentBalDec)) {
        await tx.creditAccount.update({
          where: { id: sale.creditAccount.id },
          data: { balance: 0, status: CreditAccountStatus.CANCELLED },
        });
        await tx.creditInstallment.updateMany({
          where: { creditAccountId: sale.creditAccount.id },
          data: { status: CreditInstallmentStatus.CANCELLED },
        });
      } else {
        const newBalDec = currentBalDec.minus(totalReturnRefundDec);
        await tx.creditAccount.update({
          where: { id: sale.creditAccount.id },
          data: {
            balance: Number(newBalDec),
            status: newBalDec.equals(0)
              ? CreditAccountStatus.PAID
              : CreditAccountStatus.PARTIALLY_PAID,
          },
        });
      }
    }

    // Reposición de stock y actualización de returnedQty
    for (const line of returnLinesData) {
      const saleItem = line.saleItem;
      const factor =
        saleItem.conversionFactor != null
          ? Number(saleItem.conversionFactor)
          : 1;
      const baseRestockQty = round3(line.qty * factor);

      await tx.saleItem.update({
        where: { id: saleItem.id },
        data: { returnedQty: { increment: line.qty } },
      });

      // 358a: Anular las garantías correspondientes a las unidades devueltas offline
      await this.warrantiesService.voidWarrantiesForReturnItem(
        tx,
        businessId,
        saleItem.id,
        baseRestockQty,
        `Devolución offline en comprobante ${sale.invoiceNumber}: ${reason}`,
        {
          warrantyIds: (line as any).warrantyIds,
          serialNumbers: (line as any).serialNumbers,
        },
      );

      if (
        saleItem.productId &&
        saleItem.product?.isRecipe &&
        saleItem.product.recipeComponents &&
        saleItem.product.recipeComponents.length > 0
      ) {
        for (const comp of saleItem.product.recipeComponents) {
          const compProd = comp.componentProduct;
          if (!compProd?.trackStock) continue;
          const compQty = round3(baseRestockQty * Number(comp.quantity));
          const currentProd = await tx.product.findUnique({
            where: { id: compProd.id },
            select: { stock: true, cost: true },
          });
          const stockBefore = currentProd ? round3(Number(currentProd.stock)) : 0;
          if (line.restock) {
            let stockAfter = round3(stockBefore + compQty);
            const isCompTracked = this.batchesService.isTracked(
              business,
              compProd,
            );
            if (isCompTracked) {
              const returnedBatches = await this.batchesService.returnToBatches(
                tx,
                saleItem.id,
                compQty,
                {
                  businessId,
                  productId: compProd.id,
                  cost: currentProd?.cost != null ? Number(currentProd.cost) : null,
                  occurredAt,
                },
              );
              const postComp = await tx.product.findUnique({
                where: { id: compProd.id },
                select: { stock: true },
              });
              if (postComp) stockAfter = round3(Number(postComp.stock));

              for (const r of returnedBatches) {
                await tx.stockMovement.create({
                  data: {
                    businessId,
                    productId: compProd.id,
                    userId: opUser.id,
                    type: "DEVOLUCION",
                    quantity: r.quantity,
                    stockBefore,
                    stockAfter,
                    concept: `Devolución offline receta: ${saleItem.productName} (Lote: ${r.batchNumber}, lote ${r.batchStockBefore} → ${r.batchStockAfter})`,
                    reference: sale.id,
                    batchId: r.batchId,
                    createdAt: occurredAt,
                  },
                });
              }
            } else {
              await tx.product.update({
                where: { id: compProd.id },
                data: { stock: { increment: compQty } },
              });
              await tx.stockMovement.create({
                data: {
                  businessId,
                  productId: compProd.id,
                  userId: opUser.id,
                  type: "DEVOLUCION",
                  quantity: compQty,
                  stockBefore,
                  stockAfter,
                  concept: `Devolución offline receta: ${saleItem.productName}`,
                  reference: sale.id,
                  createdAt: occurredAt,
                },
              });
            }
          }
        }
      } else if (saleItem.productId && saleItem.product?.trackStock) {
        const currentProd = await tx.product.findUnique({
          where: { id: saleItem.productId },
          select: { stock: true, cost: true },
        });
        const stockBefore = currentProd ? round3(Number(currentProd.stock)) : 0;
        if (line.restock) {
          let stockAfter = round3(stockBefore + baseRestockQty);
          const baseConcept = saleItem.presentationName
            ? `Devolución offline venta ${sale.invoiceNumber} (${line.qty} × ${saleItem.presentationName})`
            : `Devolución offline venta ${sale.invoiceNumber}`;
          const isTracked = this.batchesService.isTracked(
            business,
            saleItem.product,
          );
          if (isTracked) {
            const returnedBatches = await this.batchesService.returnToBatches(
              tx,
              saleItem.id,
              baseRestockQty,
              {
                businessId,
                productId: saleItem.productId,
                cost: currentProd?.cost != null ? Number(currentProd.cost) : null,
                occurredAt,
              },
            );
            const postProd = await tx.product.findUnique({
              where: { id: saleItem.productId },
              select: { stock: true },
            });
            if (postProd) stockAfter = round3(Number(postProd.stock));

            for (const r of returnedBatches) {
              await tx.stockMovement.create({
                data: {
                  businessId,
                  productId: saleItem.productId,
                  userId: opUser.id,
                  type: "DEVOLUCION",
                  quantity: r.quantity,
                  stockBefore,
                  stockAfter,
                  concept: `${baseConcept} (Lote: ${r.batchNumber}, lote ${r.batchStockBefore} → ${r.batchStockAfter})`,
                  reference: sale.id,
                  batchId: r.batchId,
                  createdAt: occurredAt,
                },
              });
            }
          } else {
            await tx.product.update({
              where: { id: saleItem.productId },
              data: { stock: { increment: baseRestockQty } },
            });
            await tx.stockMovement.create({
              data: {
                businessId,
                productId: saleItem.productId,
                userId: opUser.id,
                type: "DEVOLUCION",
                quantity: baseRestockQty,
                stockBefore,
                stockAfter,
                concept: baseConcept,
                reference: sale.id,
                createdAt: occurredAt,
              },
            });
          }
        } else {
          await tx.stockMovement.create({
            data: {
              businessId,
              productId: saleItem.productId,
              userId: opUser.id,
              type: "AJUSTE",
              quantity: 0,
              stockBefore,
              stockAfter: stockBefore,
              concept: `Merma/daño devolución offline venta ${sale.invoiceNumber}`,
              reference: sale.id,
              createdAt: occurredAt,
            },
          });
        }
      }
    }

    const returnCount = await tx.saleReturn.count({ where: { businessId } });
    const returnNumber = `DEV-${String(returnCount + 1).padStart(4, "0")}`;

    const returnRecord = await tx.saleReturn.create({
      data: {
        saleId: sale.id,
        businessId,
        returnNumber,
        reason,
        notes:
          typeof payload.notes === "string" ? payload.notes.trim() || null : null,
        refundMethod,
        refundAmount: Number(totalReturnRefundDec),
        taxRefunded: Number(totalReturnTaxDec),
        createdById: opUser.id,
        approvedById,
        shiftId: openShiftId,
        createdAt: occurredAt,
        items: {
          create: returnLinesData.map((l) => ({
            saleItemId: l.saleItem.id,
            productId: l.saleItem.productId,
            productName: l.saleItem.productName,
            quantity: l.qty,
            unitPrice: l.saleItem.unitPrice,
            discountProrated: l.discountProrated,
            taxRate: l.taxRate,
            taxIncluded: l.taxIncluded,
            taxAmount: l.taxAmount,
            refundAmount: l.refundAmount,
            restock: l.restock,
          })),
        },
      },
    });

    await tx.sale.update({
      where: { id: sale.id },
      data: {
        status: allItemsFullyReturned ? "RETURNED" : "PARTIALLY_RETURNED",
      },
    });

    await this.auditService.record({
      businessId,
      userId: opUser.id,
      userRole: opUser.role,
      action: "DEVOLUCION_VENTA",
      entityType: "SaleReturn",
      entityId: returnRecord.id,
      after: {
        saleId: sale.id,
        returnNumber,
        refundMethod,
        refundAmount: Number(totalReturnRefundDec),
        capped: cappedAdjustments.length > 0,
        syncedFromOfflineBatch: true,
      },
      reason,
    });

    const returnPushEvent: OfflinePushEvent = {
      type: "RETURN",
      entityId: returnRecord.id,
      saleId: sale.id,
      invoiceNumber: sale.invoiceNumber,
      amount: Number(totalReturnRefundDec || 0),
      actorId: opUser.id,
      actorName: opUser.name || "Un usuario",
      reason,
      approvedById,
    };

    if (cappedAdjustments.length > 0) {
      const reviewReason =
        "La cantidad a devolver superó lo disponible y se ajustó al máximo devolvible";
      const conflictData = {
        saleId: sale.id,
        invoiceNumber: sale.invoiceNumber,
        returnId: returnRecord.id,
        returnNumber,
        adjustments: cappedAdjustments,
      };
      await tx.posOfflineReviewItem.create({
        data: {
          businessId,
          entityType: "RETURN",
          entityId: returnRecord.id,
          operationType: "RETURN",
          clientRequestId: op.clientRequestId.trim(),
          deviceId: device.deviceId,
          deviceName: device.name,
          userId: opUser.id,
          userName: opUser.name,
          code: "RETURN_QTY_CAPPED",
          reason: reviewReason,
          conflictData: conflictData as any,
        },
      });

      return {
        status: "NEEDS_REVIEW",
        serverId: returnRecord.id,
        invoiceNumber: sale.invoiceNumber,
        code: "RETURN_QTY_CAPPED",
        message: reviewReason,
        conflictData,
        reviewEntityType: "RETURN",
        pushEvent: returnPushEvent,
      };
    }

    return {
      status: "APPLIED",
      serverId: returnRecord.id,
      invoiceNumber: sale.invoiceNumber,
      reviewEntityType: "RETURN",
      pushEvent: returnPushEvent,
    };
  }

  // ═════════════════════════════════════════════════════════════════════════════
  // 5. CASH_IN / CASH_OUT
  // ═════════════════════════════════════════════════════════════════════════════
  private async handleCashMovement(
    tx: Prisma.TransactionClient,
    ctx: {
      businessId: string;
      device: { id: string; deviceId: string; name: string };
      opUser: ResolvedOpUser;
      occurredAt: Date;
      op: OfflineBatchOperationDto;
      batchLocalIdToServerId: Map<string, string>;
      rejectedLocalIds: Set<string>;
    },
  ): Promise<HandlerOutcome> {
    const {
      businessId,
      device,
      opUser,
      occurredAt,
      op,
      batchLocalIdToServerId,
      rejectedLocalIds,
    } = ctx;
    const payload = op.payload || {};

    const amountNum = Number(payload.amount);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      throw new OpRejectedError(
        "INVALID_AMOUNT",
        "El monto del movimiento de efectivo debe ser mayor que cero.",
      );
    }

    const concept = String(payload.concept || payload.reason || "").trim();
    if (!concept) {
      throw new OpRejectedError(
        "REASON_REQUIRED",
        "Debés indicar el motivo o concepto del movimiento de efectivo.",
      );
    }

    let shiftId = await this.resolveLocalRef(
      tx,
      businessId,
      device.deviceId,
      payload.cashRegisterId,
      payload.cashRegisterLocalId,
      batchLocalIdToServerId,
      rejectedLocalIds,
      "turno de caja",
    );

    if (!shiftId) {
      const openDeviceShift = await tx.cashRegister.findFirst({
        where: { businessId, deviceId: device.deviceId, status: "OPEN" },
        orderBy: { openedAt: "desc" },
        select: { id: true },
      });
      shiftId = openDeviceShift?.id || null;
    }

    if (!shiftId) {
      throw new OpRejectedError(
        "SHIFT_NOT_FOUND",
        "No hay turno de caja abierto para registrar este movimiento de efectivo.",
      );
    }

    const shift = await tx.cashRegister.findFirst({
      where: { id: shiftId, businessId },
      select: { id: true, status: true },
    });
    if (!shift) {
      throw new OpRejectedError(
        "SHIFT_NOT_FOUND",
        "El turno de caja indicado no existe.",
      );
    }
    if (shift.status !== "OPEN") {
      throw new OpRejectedError(
        "SHIFT_CLOSED",
        "No se pueden registrar movimientos en un turno que ya está cerrado.",
      );
    }

    const currency =
      String(payload.currency || "NIO").toUpperCase() === "USD" ? "USD" : "NIO";
    let exchangeRateNum = 1;
    if (currency === "USD") {
      const payloadRate = Number(payload.exchangeRate);
      if (Number.isFinite(payloadRate) && payloadRate > 0) {
        exchangeRateNum = payloadRate;
      } else {
        const currentRate = await this.exchangeRateService.getCurrentRate(
          businessId,
          tx,
        );
        exchangeRateNum = currentRate?.rate || 36.6243;
      }
    }

    const amountDec = new Prisma.Decimal(amountNum.toFixed(2));
    const rateDec = new Prisma.Decimal(exchangeRateNum.toFixed(4));
    const amountBaseDec =
      currency === "USD"
        ? amountDec.times(rateDec).toDecimalPlaces(2)
        : amountDec;

    const movementType = op.type === "CASH_IN" ? "ENTRADA" : "SALIDA";

    const movement = await tx.cashMovement.create({
      data: {
        businessId,
        cashRegisterId: shift.id,
        userId: opUser.id,
        type: movementType,
        amount: amountDec,
        concept,
        currency,
        exchangeRate: rateDec,
        amountBase: amountBaseDec,
        createdAt: occurredAt,
      },
    });

    await this.auditService.record({
      businessId,
      userId: opUser.id,
      userRole: opUser.role,
      action: "MOVIMIENTO_CAJA",
      entityType: "CashMovement",
      entityId: movement.id,
      after: {
        cashRegisterId: shift.id,
        type: movementType,
        amount: Number(amountDec),
        currency,
        concept,
        syncedFromOfflineBatch: true,
      },
      reason: concept,
    });

    return {
      status: "APPLIED",
      serverId: movement.id,
      reviewEntityType: "SHIFT",
    };
  }

  // ═════════════════════════════════════════════════════════════════════════════
  // 6. SHIFT_CLOSE
  // ═════════════════════════════════════════════════════════════════════════════
  private async handleShiftClose(
    tx: Prisma.TransactionClient,
    ctx: {
      businessId: string;
      device: { id: string; deviceId: string; name: string };
      opUser: ResolvedOpUser;
      inactiveWarning: boolean;
      occurredAt: Date;
      op: OfflineBatchOperationDto;
      batchLocalIdToServerId: Map<string, string>;
      rejectedLocalIds: Set<string>;
    },
  ): Promise<HandlerOutcome> {
    const {
      businessId,
      device,
      opUser,
      occurredAt,
      op,
      batchLocalIdToServerId,
      rejectedLocalIds,
    } = ctx;
    const payload = op.payload || {};

    let shiftId = await this.resolveLocalRef(
      tx,
      businessId,
      device.deviceId,
      payload.cashRegisterId,
      payload.cashRegisterLocalId,
      batchLocalIdToServerId,
      rejectedLocalIds,
      "turno de caja",
    );

    if (!shiftId) {
      const openDeviceShift = await tx.cashRegister.findFirst({
        where: { businessId, deviceId: device.deviceId, status: "OPEN" },
        orderBy: { openedAt: "desc" },
        select: { id: true },
      });
      shiftId = openDeviceShift?.id || null;
    }

    if (!shiftId) {
      throw new OpRejectedError(
        "SHIFT_NOT_FOUND",
        "No se encontró el turno de caja a cerrar.",
      );
    }

    const register = await tx.cashRegister.findFirst({
      where: { id: shiftId, businessId },
      include: {
        cashier: { select: { id: true, name: true } },
        sales: { include: { payments: true } },
        movements: true,
        tips: {
          select: {
            amount: true,
            currency: true,
            paymentMethod: true,
            status: true,
          },
        },
      },
    });

    if (!register) {
      throw new OpRejectedError(
        "SHIFT_NOT_FOUND",
        "El turno de caja indicado no existe.",
      );
    }

    if (register.status === "CLOSED") {
      return {
        status: "ALREADY_APPLIED",
        serverId: register.id,
        code: "SHIFT_ALREADY_CLOSED",
        message: "El turno ya estaba cerrado en el servidor.",
        reviewEntityType: "SHIFT",
      };
    }

    // Misma regla de roles que en línea: CAJERO solo cierra su propio turno/computadora
    const isCashierOrSeller =
      opUser.role === UserRole.CAJERO || opUser.role === UserRole.VENDEDOR;
    if (
      isCashierOrSeller &&
      register.cashierId !== opUser.id &&
      register.deviceId !== device.deviceId
    ) {
      throw new OpRejectedError(
        "FORBIDDEN_SHIFT_CLOSE",
        "Solo podés cerrar tu propio turno o el turno abierto en tu computadora.",
      );
    }

    const closingCashNum = Number(payload.closingCash);
    if (!Number.isFinite(closingCashNum) || closingCashNum < 0) {
      throw new OpRejectedError(
        "INVALID_CLOSING_CASH",
        "El monto contado de cierre (closingCash) debe ser cero o mayor.",
      );
    }
    const closingCashDec = new Prisma.Decimal(closingCashNum.toFixed(2));

    const hasClosingCashUsd =
      payload.closingCashUsd !== undefined && payload.closingCashUsd !== null;
    const closingCashUsdDec = hasClosingCashUsd
      ? new Prisma.Decimal(Number(payload.closingCashUsd).toFixed(2))
      : null;

    // Recálculo oficial del API (exactamente igual a CashRegisterService.close)
    let totalSalesDec = new Prisma.Decimal(0);
    let totalCashDec = new Prisma.Decimal(0);
    let totalCashUsdDec = new Prisma.Decimal(0);
    let totalCardDec = new Prisma.Decimal(0);
    let totalTransferDec = new Prisma.Decimal(0);

    for (const s of register.sales) {
      const breakdown = getSalePaymentBreakdown(s);
      if (s.status !== "VOIDED" && s.status !== "CANCELLED") {
        totalSalesDec = totalSalesDec.plus(
          new Prisma.Decimal(s.total != null ? s.total.toString() : 0),
        );
      }
      totalCashDec = totalCashDec.plus(
        new Prisma.Decimal(breakdown.cashNio.toString()),
      );
      totalCashUsdDec = totalCashUsdDec.plus(
        new Prisma.Decimal(breakdown.cashUsd.toString()),
      );
      totalCardDec = totalCardDec.plus(
        new Prisma.Decimal(breakdown.card.toString()),
      );
      totalTransferDec = totalTransferDec.plus(
        new Prisma.Decimal(breakdown.transfer.toString()),
      );
    }

    let movementsInNioDec = new Prisma.Decimal(0);
    let movementsOutNioDec = new Prisma.Decimal(0);
    let movementsInUsdDec = new Prisma.Decimal(0);
    let movementsOutUsdDec = new Prisma.Decimal(0);

    for (const m of register.movements) {
      const isUsd = (m.currency || "").toUpperCase() === "USD";
      const amt = new Prisma.Decimal(m.amount != null ? m.amount.toString() : 0);
      const mType = String(m.type);
      if (isUsd) {
        if (mType === "ENTRADA" || mType === "IN") {
          movementsInUsdDec = movementsInUsdDec.plus(amt);
        } else if (mType === "SALIDA" || mType === "OUT") {
          movementsOutUsdDec = movementsOutUsdDec.plus(amt);
        }
      } else {
        if (mType === "ENTRADA" || mType === "IN") {
          movementsInNioDec = movementsInNioDec.plus(amt);
        } else if (mType === "SALIDA" || mType === "OUT") {
          movementsOutNioDec = movementsOutNioDec.plus(amt);
        }
      }
    }

    let cashTipsNioDec = new Prisma.Decimal(0);
    let cashTipsUsdDec = new Prisma.Decimal(0);
    for (const t of register.tips || []) {
      if (t.status !== "ACTIVE") continue;
      if (t.paymentMethod !== "EFECTIVO") continue;
      const amt = new Prisma.Decimal(t.amount != null ? t.amount.toString() : 0);
      if ((t.currency || "NIO").toUpperCase() === "USD") {
        cashTipsUsdDec = cashTipsUsdDec.plus(amt);
      } else {
        cashTipsNioDec = cashTipsNioDec.plus(amt);
      }
    }

    const openingCashDec = new Prisma.Decimal(
      register.openingCash != null ? register.openingCash.toString() : 0,
    );
    const serverExpectedCashDec = openingCashDec
      .plus(totalCashDec)
      .plus(cashTipsNioDec)
      .plus(movementsInNioDec)
      .minus(movementsOutNioDec)
      .toDecimalPlaces(2);
    const differenceDec = closingCashDec
      .minus(serverExpectedCashDec)
      .toDecimalPlaces(2);

    const serverExpectedCashUsdDec = totalCashUsdDec
      .plus(cashTipsUsdDec)
      .plus(movementsInUsdDec)
      .minus(movementsOutUsdDec)
      .toDecimalPlaces(2);
    const differenceUsdDec =
      closingCashUsdDec != null
        ? closingCashUsdDec.minus(serverExpectedCashUsdDec).toDecimalPlaces(2)
        : null;

    const desktopExpectedCashNum =
      payload.desktopExpectedCash !== undefined &&
      payload.desktopExpectedCash !== null
        ? Number(payload.desktopExpectedCash)
        : null;
    const desktopExpectedCashUsdNum =
      payload.desktopExpectedCashUsd !== undefined &&
      payload.desktopExpectedCashUsd !== null
        ? Number(payload.desktopExpectedCashUsd)
        : null;

    const desktopExpectedCashDec =
      desktopExpectedCashNum !== null && Number.isFinite(desktopExpectedCashNum)
        ? new Prisma.Decimal(desktopExpectedCashNum.toFixed(2))
        : null;
    const desktopExpectedCashUsdDec =
      desktopExpectedCashUsdNum !== null &&
      Number.isFinite(desktopExpectedCashUsdNum)
        ? new Prisma.Decimal(desktopExpectedCashUsdNum.toFixed(2))
        : null;

    const nioMismatch =
      desktopExpectedCashDec !== null &&
      desktopExpectedCashDec
        .minus(serverExpectedCashDec)
        .abs()
        .greaterThan(new Prisma.Decimal("0.01"));
    const usdMismatch =
      desktopExpectedCashUsdDec !== null &&
      desktopExpectedCashUsdDec
        .minus(serverExpectedCashUsdDec)
        .abs()
        .greaterThan(new Prisma.Decimal("0.01"));

    const hasExpectedMismatch = nioMismatch || usdMismatch;
    const mismatchReason =
      "El efectivo esperado del desktop no coincide con el calculado por el servidor";

    await tx.cashRegister.update({
      where: { id: register.id },
      data: {
        closedAt: occurredAt,
        closedOffline: true,
        closingCash: closingCashDec,
        expectedCash: serverExpectedCashDec,
        difference: differenceDec,
        closingCashUsd: closingCashUsdDec,
        expectedCashUsd: serverExpectedCashUsdDec,
        differenceUsd: differenceUsdDec,
        desktopExpectedCash: desktopExpectedCashDec,
        desktopExpectedCashUsd: desktopExpectedCashUsdDec,
        totalSales: totalSalesDec,
        totalCash: totalCashDec,
        totalCashUsd: totalCashUsdDec,
        totalCard: totalCardDec,
        totalTransfer: totalTransferDec,
        notes:
          typeof payload.notes === "string"
            ? payload.notes.trim() || register.notes
            : register.notes,
        discrepancyReason:
          typeof payload.discrepancyReason === "string"
            ? payload.discrepancyReason.trim() || null
            : null,
        discrepancyNote:
          typeof payload.discrepancyNote === "string"
            ? payload.discrepancyNote.trim() || null
            : null,
        needsReview: register.needsReview || hasExpectedMismatch,
        reviewReason: hasExpectedMismatch
          ? mismatchReason
          : register.reviewReason,
        status: "CLOSED",
      },
    });

    await this.auditService.record({
      businessId,
      userId: opUser.id,
      userRole: opUser.role,
      action: "CIERRE_CAJA",
      entityType: "CashRegister",
      entityId: register.id,
      after: {
        closedOffline: true,
        closingCash: Number(closingCashDec),
        expectedCash: Number(serverExpectedCashDec),
        desktopExpectedCash:
          desktopExpectedCashDec != null ? Number(desktopExpectedCashDec) : null,
        difference: Number(differenceDec),
        hasExpectedMismatch,
      },
      reason: "Cierre de caja sincronizado offline",
    });

    const shiftClosePushEvent: OfflinePushEvent = {
      type: "SHIFT_CLOSE",
      registerId: register.id,
      cashierName: register.cashier?.name || opUser.name || "un cajero",
      differenceNio: Number(differenceDec.toDecimalPlaces(2)),
      differenceUsd:
        differenceUsdDec != null
          ? Number(differenceUsdDec.toDecimalPlaces(2))
          : null,
    };

    if (hasExpectedMismatch) {
      const conflictData = {
        cashRegisterId: register.id,
        desktopExpectedCash:
          desktopExpectedCashDec != null ? Number(desktopExpectedCashDec) : null,
        serverExpectedCash: Number(serverExpectedCashDec),
        expectedCashDelta:
          desktopExpectedCashDec != null
            ? Number(
                serverExpectedCashDec
                  .minus(desktopExpectedCashDec)
                  .toDecimalPlaces(2),
              )
            : null,
        desktopExpectedCashUsd:
          desktopExpectedCashUsdDec != null
            ? Number(desktopExpectedCashUsdDec)
            : null,
        serverExpectedCashUsd: Number(serverExpectedCashUsdDec),
        closingCash: Number(closingCashDec),
        officialDifference: Number(differenceDec),
      };

      await tx.posOfflineReviewItem.create({
        data: {
          businessId,
          entityType: "SHIFT",
          entityId: register.id,
          operationType: "SHIFT_CLOSE",
          clientRequestId: op.clientRequestId.trim(),
          deviceId: device.deviceId,
          deviceName: device.name,
          userId: opUser.id,
          userName: opUser.name,
          code: "EXPECTED_CASH_MISMATCH",
          reason: mismatchReason,
          conflictData: conflictData as any,
        },
      });

      return {
        status: "NEEDS_REVIEW",
        serverId: register.id,
        code: "EXPECTED_CASH_MISMATCH",
        message: mismatchReason,
        conflictData,
        reviewEntityType: "SHIFT",
        pushEvent: shiftClosePushEvent,
      };
    }

    return {
      status: "APPLIED",
      serverId: register.id,
      reviewEntityType: "SHIFT",
      pushEvent: shiftClosePushEvent,
    };
  }

  // ═════════════════════════════════════════════════════════════════════════════
  // 335a: VALIDACIÓN DE BLOQUE DE CÓDIGOS DE BARRAS POR COMPUTADORA
  // ═════════════════════════════════════════════════════════════════════════════
  private async validateAndConsumeDeviceInternalBarcode(
    tx: Prisma.TransactionClient,
    businessId: string,
    deviceId: string,
    barcode: string,
  ): Promise<void> {
    const parsed = parseInternalEan13Sequence(barcode);
    if (!parsed.isInternal) return;

    if (!parsed.valid) {
      throw new OpRejectedError(
        "INVALID_INTERNAL_BARCODE",
        "El código de barras interno (prefijo 20) tiene un dígito verificador inválido.",
      );
    }

    const block = await tx.posDeviceBarcodeBlock.findFirst({
      where: {
        businessId,
        deviceId,
        rangeStart: { lte: parsed.sequence },
        rangeEnd: { gte: parsed.sequence },
      },
      orderBy: { createdAt: "desc" },
    });

    if (!block) {
      throw new OpRejectedError(
        "BARCODE_OUT_OF_DEVICE_BLOCK",
        "El código de barras interno no pertenece a un bloque asignado a esta computadora.",
      );
    }

    const nextCandidate = parsed.sequence + 1n;
    if (nextCandidate > block.nextNumber) {
      const nextStatus =
        nextCandidate > block.rangeEnd ? "EXHAUSTED" : block.status;
      await tx.posDeviceBarcodeBlock.update({
        where: { id: block.id },
        data: {
          nextNumber: nextCandidate,
          status: nextStatus,
        },
      });
    }
  }

  private assertManagerRole(
    opUser: ResolvedOpUser,
    actionLabel: string,
    skipManagerRoleCheck?: boolean,
  ) {
    if (skipManagerRoleCheck) return;
    if (
      opUser.role !== UserRole.ENCARGADO &&
      opUser.role !== UserRole.SUPERADMIN
    ) {
      throw new OpRejectedError(
        "FORBIDDEN_ROLE",
        `Solo un encargado o administrador puede ${actionLabel}.`,
      );
    }
  }

  // ═════════════════════════════════════════════════════════════════════════════
  // 7. PRODUCT_CREATE (335a)
  // ═════════════════════════════════════════════════════════════════════════════
  private async handleProductCreate(
    tx: Prisma.TransactionClient,
    ctx: {
      businessId: string;
      business: { wholesaleEnabled: boolean };
      device: { id: string; deviceId: string; name: string };
      opUser: ResolvedOpUser;
      occurredAt: Date;
      op: OfflineBatchOperationDto;
      skipManagerRoleCheck?: boolean;
    },
  ): Promise<HandlerOutcome> {
    const { businessId, business, device, opUser, occurredAt, op, skipManagerRoleCheck } = ctx;
    const payload = op.payload || {};

    this.assertManagerRole(opUser, "crear productos", skipManagerRoleCheck);

    if (!op.localId || !op.localId.trim()) {
      throw new OpRejectedError(
        "LOCAL_ID_REQUIRED",
        "PRODUCT_CREATE requiere localId obligatorio.",
      );
    }

    // No permitir offline: variantes, formas de venta, recetas ni fotos
    if (
      payload.isVariantParent ||
      payload.parentProductId ||
      (Array.isArray(payload.variants) && payload.variants.length > 0) ||
      (Array.isArray(payload.presentations) && payload.presentations.length > 0) ||
      payload.isRecipe ||
      (Array.isArray(payload.recipeComponents) && payload.recipeComponents.length > 0) ||
      (typeof payload.imageUrl === "string" && payload.imageUrl.trim().length > 0)
    ) {
      throw new OpRejectedError(
        "UNSUPPORTED_OFFLINE_PRODUCT_FEATURE",
        "Sin internet solo se pueden crear productos simples (sin variantes, presentaciones, recetas ni foto).",
      );
    }

    const name = String(payload.name || "").trim();
    if (!name || name.length > 200) {
      throw new OpRejectedError(
        "INVALID_PRODUCT_NAME",
        "El nombre del producto es obligatorio (máximo 200 caracteres).",
      );
    }

    const priceNum = Number(payload.price);
    if (!Number.isFinite(priceNum) || priceNum < 0) {
      throw new OpRejectedError(
        "INVALID_PRICE",
        "El precio de venta del producto debe ser cero o mayor.",
      );
    }

    const categoryId = String(payload.categoryId || "").trim();
    if (!categoryId) {
      throw new OpRejectedError(
        "CATEGORY_REQUIRED",
        "Debés seleccionar una categoría existente para el producto.",
      );
    }

    const category = await tx.category.findFirst({
      where: { id: categoryId, businessId, isActive: true },
      select: { id: true, name: true, isMedicineCategory: true },
    });
    if (!category) {
      throw new OpRejectedError(
        "CATEGORY_NOT_FOUND",
        "La categoría seleccionada no existe o está inactiva en este negocio.",
      );
    }

    let costNum: number | null = null;
    if (payload.cost !== undefined && payload.cost !== null && payload.cost !== "") {
      const parsedCost = Number(payload.cost);
      if (!Number.isFinite(parsedCost) || parsedCost < 0) {
        throw new OpRejectedError(
          "INVALID_COST",
          "El costo del producto debe ser cero o mayor.",
        );
      }
      costNum = parsedCost;
    }

    const rawWholesalePrice =
      payload.wholesalePrice !== undefined
        ? payload.wholesalePrice
        : payload.wholesale_price;
    const rawWholesaleMinQty =
      payload.wholesaleMinQty !== undefined
        ? payload.wholesaleMinQty
        : payload.wholesale_min_qty;

    const hasWholesalePrice =
      rawWholesalePrice !== undefined &&
      rawWholesalePrice !== null &&
      rawWholesalePrice !== "";
    const hasWholesaleMinQty =
      rawWholesaleMinQty !== undefined &&
      rawWholesaleMinQty !== null &&
      rawWholesaleMinQty !== "";

    let wholesalePriceDec: Prisma.Decimal | null = null;
    let wholesaleMinQtyDec: Prisma.Decimal | null = null;
    if (hasWholesalePrice || hasWholesaleMinQty) {
      if (hasWholesalePrice && !hasWholesaleMinQty) {
        throw new OpRejectedError(
          "INVALID_WHOLESALE_MIN_QTY",
          "Si especificás precio por mayor, la cantidad mínima es obligatoria.",
        );
      }
      if (hasWholesaleMinQty && !hasWholesalePrice) {
        throw new OpRejectedError(
          "INVALID_WHOLESALE_PRICE",
          "Si especificás cantidad mínima por mayor, el precio por mayor es obligatorio.",
        );
      }
      if (!business.wholesaleEnabled) {
        throw new OpRejectedError(
          "WHOLESALE_DISABLED",
          "La venta por mayor no está habilitada en este negocio.",
        );
      }
      const wpNum = Number(rawWholesalePrice);
      if (!Number.isFinite(wpNum) || wpNum <= 0 || wpNum >= priceNum) {
        throw new OpRejectedError(
          "INVALID_WHOLESALE_PRICE",
          "El precio por mayor debe ser mayor a cero y menor que el precio de venta.",
        );
      }
      const wmqNum = Number(rawWholesaleMinQty);
      if (!Number.isFinite(wmqNum) || wmqNum < 2) {
        throw new OpRejectedError(
          "INVALID_WHOLESALE_MIN_QTY",
          "La cantidad mínima para precio por mayor debe ser mayor o igual a 2.",
        );
      }
      wholesalePriceDec = new Prisma.Decimal(wpNum.toFixed(2));
      wholesaleMinQtyDec = new Prisma.Decimal(wmqNum.toFixed(3));
    }

    const unit = String(payload.unit || "UND").trim().toUpperCase();
    const unitRow = await tx.posUnit.findUnique({
      where: { businessId_code: { businessId, code: unit } },
      select: { code: true, isActive: true },
    });
    if (unitRow && !unitRow.isActive) {
      throw new OpRejectedError(
        "INVALID_UNIT",
        `La unidad de medida "${unit}" está desactivada en este negocio.`,
      );
    }

    const skuTrimmed =
      typeof payload.sku === "string" && payload.sku.trim()
        ? payload.sku.trim().slice(0, 50)
        : null;
    if (skuTrimmed) {
      const existingSku = await tx.product.findFirst({
        where: { businessId, sku: skuTrimmed },
        select: { id: true },
      });
      if (existingSku) {
        throw new OpRejectedError(
          "SKU_TAKEN",
          `El SKU "${skuTrimmed}" ya está registrado en otro producto.`,
        );
      }
    }

    const rawBarcode =
      typeof payload.barcode === "string" && payload.barcode.trim()
        ? payload.barcode.trim().slice(0, 50)
        : null;

    if (rawBarcode) {
      await this.validateAndConsumeDeviceInternalBarcode(
        tx,
        businessId,
        device.deviceId,
        rawBarcode,
      );
    }

    let duplicateBarcodeConflict: Record<string, any> | null = null;
    let effectiveBarcode = rawBarcode;

    if (rawBarcode) {
      const [existingProd, existingPres] = await Promise.all([
        tx.product.findFirst({
          where: { businessId, barcode: rawBarcode },
          select: { id: true, name: true, barcode: true, price: true, categoryId: true },
        }),
        tx.productPresentation.findFirst({
          where: { businessId, barcode: rawBarcode },
          select: {
            id: true,
            name: true,
            barcode: true,
            productId: true,
            product: { select: { id: true, name: true, price: true } },
          },
        }),
      ]);

      if (existingProd || existingPres) {
        effectiveBarcode = null;
        duplicateBarcodeConflict = {
          attemptedBarcode: rawBarcode,
          existingProduct: existingProd
            ? {
                id: existingProd.id,
                name: existingProd.name,
                barcode: existingProd.barcode,
                price: existingProd.price,
              }
            : {
                id: existingPres!.productId,
                name: existingPres!.product?.name || existingPres!.name,
                presentationId: existingPres!.id,
                presentationName: existingPres!.name,
                barcode: existingPres!.barcode,
                price: existingPres!.product?.price ?? null,
              },
        };
      }
    }

    const minStockNum =
      payload.minStock !== undefined && payload.minStock !== null && Number.isFinite(Number(payload.minStock)) && Number(payload.minStock) >= 0
        ? Number(payload.minStock)
        : 5;

    // 373a: En farmacias, si viene sin pharmacyItemType se asigna el de la categoría (sin rechazar nunca)
    let offlinePharmacyItemType: string | null = null;
    const bizIndustry = await tx.business.findUnique({
      where: { id: businessId },
      select: { industry: { select: { code: true } } },
    });
    if (isPharmacyIndustry(bizIndustry?.industry?.code)) {
      const parsed = parsePharmacyItemType(
        payload.pharmacyItemType !== undefined
          ? payload.pharmacyItemType
          : payload.pharmacy_item_type,
      );
      offlinePharmacyItemType =
        parsed.valid && parsed.value
          ? parsed.value
          : resolvePharmacyItemTypeForCategory(category);
    }

    // Stock inicial SIEMPRE 0; la existencia entra por PURCHASE
    const createdProduct = await tx.product.create({
      data: {
        businessId,
        categoryId: category.id,
        name,
        description:
          typeof payload.description === "string"
            ? payload.description.trim() || null
            : null,
        barcode: effectiveBarcode,
        sku: skuTrimmed,
        price: priceNum,
        cost: costNum,
        wholesalePrice: wholesalePriceDec,
        wholesaleMinQty: wholesaleMinQtyDec,
        taxable: Boolean(payload.taxable),
        unit,
        type: "PRODUCT",
        pharmacyItemType: offlinePharmacyItemType,
        trackStock: true,
        stock: new Prisma.Decimal(0),
        minStock: new Prisma.Decimal(minStockNum.toFixed(3)),
        isRecipe: false,
        isVariantParent: false,
        isActive: true,
        createdAt: occurredAt,
        updatedAt: occurredAt,
      },
    });

    if (costNum !== null) {
      await tx.productCostHistory.create({
        data: {
          businessId,
          productId: createdProduct.id,
          oldCost: null,
          newCost: new Prisma.Decimal(costNum.toFixed(4)),
          date: occurredAt,
          reason: "Alta de producto offline",
        },
      });
    }

    await this.auditService.record(
      {
        businessId,
        userId: opUser.id,
        userRole: opUser.role,
        action: "PRODUCT_CREATED",
        entityType: "Product",
        entityId: createdProduct.id,
        after: {
          name: createdProduct.name,
          categoryId: createdProduct.categoryId,
          price: createdProduct.price,
          cost: createdProduct.cost,
          barcode: createdProduct.barcode,
          stock: 0,
          duplicateBarcodeCleared: Boolean(duplicateBarcodeConflict),
          syncedFromOfflineBatch: true,
        },
        reason: "Producto creado sin internet",
      },
      tx as any,
    );

    if (duplicateBarcodeConflict) {
      const reviewReason =
        "El código de barras ya existe en otro producto; el producto se creó sin código";
      const conflictData = {
        ...duplicateBarcodeConflict,
        createdProductId: createdProduct.id,
        createdProductName: createdProduct.name,
      };
      await tx.posOfflineReviewItem.create({
        data: {
          businessId,
          entityType: "PRODUCT",
          entityId: createdProduct.id,
          operationType: "PRODUCT_CREATE",
          clientRequestId: op.clientRequestId.trim(),
          deviceId: device.deviceId,
          deviceName: device.name,
          userId: opUser.id,
          userName: opUser.name,
          code: "DUPLICATE_BARCODE",
          reason: reviewReason,
          conflictData: conflictData as any,
        },
      });

      return {
        status: "NEEDS_REVIEW",
        serverId: createdProduct.id,
        code: "DUPLICATE_BARCODE",
        message: reviewReason,
        conflictData,
        reviewEntityType: "PRODUCT",
      };
    }

    return {
      status: "APPLIED",
      serverId: createdProduct.id,
      reviewEntityType: "PRODUCT",
    };
  }

  // ═════════════════════════════════════════════════════════════════════════════
  // 8. PRODUCT_UPDATE (335a)
  // ═════════════════════════════════════════════════════════════════════════════
  private async handleProductUpdate(
    tx: Prisma.TransactionClient,
    ctx: {
      businessId: string;
      business: { wholesaleEnabled: boolean };
      device: { id: string; deviceId: string; name: string };
      opUser: ResolvedOpUser;
      occurredAt: Date;
      op: OfflineBatchOperationDto;
      batchLocalIdToServerId: Map<string, string>;
      rejectedLocalIds: Set<string>;
      skipManagerRoleCheck?: boolean;
    },
  ): Promise<HandlerOutcome> {
    const {
      businessId,
      business,
      device,
      opUser,
      occurredAt,
      op,
      batchLocalIdToServerId,
      rejectedLocalIds,
      skipManagerRoleCheck,
    } = ctx;
    const payload = op.payload || {};

    this.assertManagerRole(opUser, "editar productos", skipManagerRoleCheck);

    const productId = await this.resolveLocalRef(
      tx,
      businessId,
      device.deviceId,
      payload.productId,
      payload.productLocalId,
      batchLocalIdToServerId,
      rejectedLocalIds,
      "producto",
    );
    if (!productId) {
      throw new OpRejectedError(
        "PRODUCT_ID_REQUIRED",
        "Debés indicar productId o productLocalId para editar el producto.",
      );
    }

    if (!payload.baseUpdatedAt || typeof payload.baseUpdatedAt !== "string") {
      throw new OpRejectedError(
        "BASE_UPDATED_AT_REQUIRED",
        "PRODUCT_UPDATE requiere baseUpdatedAt para detectar cambios en el servidor.",
      );
    }
    const baseUpdatedAt = new Date(payload.baseUpdatedAt);
    if (Number.isNaN(baseUpdatedAt.getTime())) {
      throw new OpRejectedError(
        "INVALID_BASE_UPDATED_AT",
        "La fecha baseUpdatedAt no es válida.",
      );
    }

    const product = await tx.product.findFirst({
      where: { id: productId, businessId },
    });
    if (!product) {
      throw new OpRejectedError(
        "PRODUCT_NOT_FOUND",
        "El producto a editar no existe en este negocio.",
      );
    }

    // Solo campos permitidos: nombre, precio, precio por mayor, costo, código de barras e isActive (NUNCA stock)
    const offlineChanges: Record<string, any> = {};
    if (payload.name !== undefined) offlineChanges.name = String(payload.name || "").trim();
    if (payload.price !== undefined) offlineChanges.price = Number(payload.price);
    const rawWholesale =
      payload.wholesalePrice !== undefined
        ? payload.wholesalePrice
        : payload.wholesale_price;
    if (rawWholesale !== undefined) {
      offlineChanges.wholesalePrice =
        rawWholesale === null || rawWholesale === "" ? null : Number(rawWholesale);
    }
    const rawWholesaleMinQty =
      payload.wholesaleMinQty !== undefined
        ? payload.wholesaleMinQty
        : payload.wholesale_min_qty;
    if (rawWholesaleMinQty !== undefined) {
      offlineChanges.wholesaleMinQty =
        rawWholesaleMinQty === null || rawWholesaleMinQty === ""
          ? null
          : Number(rawWholesaleMinQty);
    }
    if (payload.cost !== undefined) {
      offlineChanges.cost =
        payload.cost === null || payload.cost === "" ? null : Number(payload.cost);
    }
    if (payload.barcode !== undefined) {
      offlineChanges.barcode =
        payload.barcode === null || String(payload.barcode).trim() === ""
          ? null
          : String(payload.barcode).trim().slice(0, 50);
    }
    if (payload.isActive !== undefined) {
      if (typeof payload.isActive !== "boolean") {
        throw new OpRejectedError(
          "INVALID_IS_ACTIVE",
          "El campo isActive debe ser un valor booleano (true o false).",
        );
      }
      offlineChanges.isActive = payload.isActive;
    }

    const hasNonActiveChanges =
      offlineChanges.name !== undefined ||
      offlineChanges.price !== undefined ||
      offlineChanges.wholesalePrice !== undefined ||
      offlineChanges.wholesaleMinQty !== undefined ||
      offlineChanges.cost !== undefined ||
      offlineChanges.barcode !== undefined;

    if (product.isVariantParent && hasNonActiveChanges) {
      throw new OpRejectedError(
        "VARIANT_PARENT_NOT_SUPPORTED",
        "Los productos con variantes no se pueden editar sin internet.",
      );
    }

    // Si el servidor cambió el producto después de baseUpdatedAt -> NO aplica, NEEDS_REVIEW
    if (product.updatedAt.getTime() > baseUpdatedAt.getTime()) {
      const reviewReason =
        "El producto fue modificado en el servidor después de la última sincronización";
      const conflictData = {
        productId: product.id,
        productName: product.name,
        baseUpdatedAt: baseUpdatedAt.toISOString(),
        serverUpdatedAt: product.updatedAt.toISOString(),
        serverValues: {
          name: product.name,
          price: product.price,
          wholesalePrice:
            product.wholesalePrice != null ? Number(product.wholesalePrice) : null,
          cost: product.cost,
          barcode: product.barcode,
          isActive: product.isActive,
        },
        offlineValues: offlineChanges,
      };

      await tx.posOfflineReviewItem.create({
        data: {
          businessId,
          entityType: "PRODUCT",
          entityId: product.id,
          operationType: "PRODUCT_UPDATE",
          clientRequestId: op.clientRequestId.trim(),
          deviceId: device.deviceId,
          deviceName: device.name,
          userId: opUser.id,
          userName: opUser.name,
          code: "PRODUCT_CHANGED_ON_SERVER",
          reason: reviewReason,
          conflictData: conflictData as any,
        },
      });

      return {
        status: "NEEDS_REVIEW",
        serverId: product.id,
        code: "PRODUCT_CHANGED_ON_SERVER",
        message: reviewReason,
        conflictData,
        reviewEntityType: "PRODUCT",
      };
    }

    const updateData: Prisma.ProductUpdateInput = {};

    if (offlineChanges.name !== undefined) {
      if (!offlineChanges.name || offlineChanges.name.length > 200) {
        throw new OpRejectedError(
          "INVALID_PRODUCT_NAME",
          "El nombre del producto no puede estar vacío (máximo 200 caracteres).",
        );
      }
      updateData.name = offlineChanges.name;
    }

    const effectivePrice =
      offlineChanges.price !== undefined ? offlineChanges.price : product.price;
    if (offlineChanges.price !== undefined) {
      if (!Number.isFinite(offlineChanges.price) || offlineChanges.price < 0) {
        throw new OpRejectedError(
          "INVALID_PRICE",
          "El precio de venta debe ser cero o mayor.",
        );
      }
      updateData.price = offlineChanges.price;
    }

    const targetWholesalePrice =
      offlineChanges.wholesalePrice !== undefined
        ? offlineChanges.wholesalePrice
        : product.wholesalePrice != null
          ? Number(product.wholesalePrice)
          : null;
    const targetWholesaleMinQty =
      offlineChanges.wholesaleMinQty !== undefined
        ? offlineChanges.wholesaleMinQty
        : product.wholesaleMinQty != null
          ? Number(product.wholesaleMinQty)
          : null;

    if (
      offlineChanges.wholesalePrice !== undefined ||
      offlineChanges.wholesaleMinQty !== undefined
    ) {
      if (targetWholesalePrice === null && targetWholesaleMinQty === null) {
        updateData.wholesalePrice = null;
        updateData.wholesaleMinQty = null;
      } else if (targetWholesalePrice != null && targetWholesaleMinQty == null) {
        throw new OpRejectedError(
          "INVALID_WHOLESALE_MIN_QTY",
          "Si especificás precio por mayor, la cantidad mínima es obligatoria.",
        );
      } else if (targetWholesaleMinQty != null && targetWholesalePrice == null) {
        throw new OpRejectedError(
          "INVALID_WHOLESALE_PRICE",
          "Si especificás cantidad mínima por mayor, el precio por mayor es obligatorio.",
        );
      } else {
        if (!business.wholesaleEnabled) {
          throw new OpRejectedError(
            "WHOLESALE_DISABLED",
            "La venta por mayor no está habilitada en este negocio.",
          );
        }
        if (
          !Number.isFinite(targetWholesalePrice) ||
          targetWholesalePrice! <= 0 ||
          targetWholesalePrice! >= effectivePrice
        ) {
          throw new OpRejectedError(
            "INVALID_WHOLESALE_PRICE",
            "El precio por mayor debe ser mayor a cero y menor que el precio de venta.",
          );
        }
        if (!Number.isFinite(targetWholesaleMinQty) || targetWholesaleMinQty! < 2) {
          throw new OpRejectedError(
            "INVALID_WHOLESALE_MIN_QTY",
            "La cantidad mínima para precio por mayor debe ser mayor o igual a 2.",
          );
        }
        updateData.wholesalePrice = new Prisma.Decimal(
          targetWholesalePrice!.toFixed(2),
        );
        updateData.wholesaleMinQty = new Prisma.Decimal(
          targetWholesaleMinQty!.toFixed(3),
        );
      }
    } else if (
      offlineChanges.price !== undefined &&
      targetWholesalePrice !== null &&
      targetWholesalePrice >= effectivePrice
    ) {
      throw new OpRejectedError(
        "INVALID_WHOLESALE_PRICE",
        "El precio de venta no puede ser menor o igual al precio por mayor guardado.",
      );
    }

    let costChanged = false;
    let newCostForHistory: number | null = null;
    if (offlineChanges.cost !== undefined) {
      if (
        offlineChanges.cost !== null &&
        (!Number.isFinite(offlineChanges.cost) || offlineChanges.cost < 0)
      ) {
        throw new OpRejectedError(
          "INVALID_COST",
          "El costo del producto debe ser cero o mayor.",
        );
      }
      updateData.cost = offlineChanges.cost;
      if (offlineChanges.cost !== product.cost && offlineChanges.cost !== null) {
        costChanged = true;
        newCostForHistory = offlineChanges.cost;
      }
    }

    if (
      offlineChanges.barcode !== undefined &&
      offlineChanges.barcode !== product.barcode
    ) {
      const nextBarcode: string | null = offlineChanges.barcode;
      if (nextBarcode) {
        await this.validateAndConsumeDeviceInternalBarcode(
          tx,
          businessId,
          device.deviceId,
          nextBarcode,
        );
        const [existingProd, existingPres] = await Promise.all([
          tx.product.findFirst({
            where: { businessId, barcode: nextBarcode, NOT: { id: product.id } },
            select: { id: true, name: true, barcode: true, price: true },
          }),
          tx.productPresentation.findFirst({
            where: { businessId, barcode: nextBarcode },
            select: { id: true, name: true, barcode: true, productId: true },
          }),
        ]);
        if (existingProd || existingPres) {
          const reviewReason =
            "El código de barras ya pertenece a otro producto; la edición no se aplicó";
          const conflictData = {
            productId: product.id,
            attemptedBarcode: nextBarcode,
            existingProduct: existingProd || existingPres,
          };
          await tx.posOfflineReviewItem.create({
            data: {
              businessId,
              entityType: "PRODUCT",
              entityId: product.id,
              operationType: "PRODUCT_UPDATE",
              clientRequestId: op.clientRequestId.trim(),
              deviceId: device.deviceId,
              deviceName: device.name,
              userId: opUser.id,
              userName: opUser.name,
              code: "DUPLICATE_BARCODE",
              reason: reviewReason,
              conflictData: conflictData as any,
            },
          });
          return {
            status: "NEEDS_REVIEW",
            serverId: product.id,
            code: "DUPLICATE_BARCODE",
            message: reviewReason,
            conflictData,
            reviewEntityType: "PRODUCT",
          };
        }
      }
      updateData.barcode = nextBarcode;
    }

    if (offlineChanges.isActive !== undefined) {
      updateData.isActive = offlineChanges.isActive;
    }

    const updated = await tx.product.update({
      where: { id: product.id },
      data: updateData,
    });

    let cascadedVariantsCount = 0;
    if (product.isVariantParent && offlineChanges.isActive !== undefined) {
      const cascadeRes = await tx.product.updateMany({
        where: { businessId, parentProductId: product.id },
        data: { isActive: offlineChanges.isActive },
      });
      cascadedVariantsCount = cascadeRes.count;
    }

    if (costChanged && newCostForHistory !== null) {
      await tx.productCostHistory.create({
        data: {
          businessId,
          productId: product.id,
          oldCost:
            product.cost != null ? new Prisma.Decimal(product.cost.toString()) : null,
          newCost: new Prisma.Decimal(newCostForHistory.toFixed(4)),
          date: occurredAt,
          reason: "Edición de producto offline",
        },
      });
    }

    await this.auditService.record(
      {
        businessId,
        userId: opUser.id,
        userRole: opUser.role,
        action: "PRODUCT_UPDATED",
        entityType: "Product",
        entityId: product.id,
        before: {
          name: product.name,
          price: product.price,
          wholesalePrice:
            product.wholesalePrice != null ? Number(product.wholesalePrice) : null,
          cost: product.cost,
          barcode: product.barcode,
          isActive: product.isActive,
        },
        after: {
          name: updated.name,
          price: updated.price,
          wholesalePrice:
            updated.wholesalePrice != null ? Number(updated.wholesalePrice) : null,
          cost: updated.cost,
          barcode: updated.barcode,
          isActive: updated.isActive,
          ...(product.isVariantParent ? { cascadedVariantsCount } : {}),
          syncedFromOfflineBatch: true,
        },
        reason: "Producto editado sin internet",
      },
      tx as any,
    );

    return {
      status: "APPLIED",
      serverId: updated.id,
      reviewEntityType: "PRODUCT",
    };
  }

  // ═════════════════════════════════════════════════════════════════════════════
  // 9. PURCHASE (335a)
  // ═════════════════════════════════════════════════════════════════════════════
  private async handlePurchase(
    tx: Prisma.TransactionClient,
    ctx: {
      businessId: string;
      business: { tracksBatches: boolean };
      device: { id: string; deviceId: string; name: string };
      opUser: ResolvedOpUser;
      occurredAt: Date;
      op: OfflineBatchOperationDto;
      batchLocalIdToServerId: Map<string, string>;
      rejectedLocalIds: Set<string>;
      skipManagerRoleCheck?: boolean;
    },
  ): Promise<HandlerOutcome> {
    const {
      businessId,
      business,
      device,
      opUser,
      occurredAt,
      op,
      batchLocalIdToServerId,
      rejectedLocalIds,
      skipManagerRoleCheck,
    } = ctx;
    const payload = op.payload || {};

    this.assertManagerRole(opUser, "registrar compras", skipManagerRoleCheck);

    // Compras a crédito / anticipos / pagos a proveedor quedan fuera del modo offline
    if (
      String(payload.paymentCondition || "").toUpperCase() === "CREDITO" ||
      Number(payload.downPayment || 0) > 0
    ) {
      throw new OpRejectedError(
        "OFFLINE_CREDIT_PURCHASE_NOT_SUPPORTED",
        "Las compras a crédito o con pagos a proveedor deben registrarse en línea.",
      );
    }

    const supplierId = String(payload.supplierId || "").trim();
    if (!supplierId) {
      throw new OpRejectedError(
        "SUPPLIER_REQUIRED",
        "Debés seleccionar un proveedor existente para registrar la compra.",
      );
    }

    const supplier = await tx.supplier.findFirst({
      where: { id: supplierId, businessId, isActive: true },
      select: { id: true, name: true },
    });
    if (!supplier) {
      throw new OpRejectedError(
        "SUPPLIER_NOT_FOUND",
        "El proveedor seleccionado no existe o está inactivo en este negocio.",
      );
    }

    const rawItems = Array.isArray(payload.items) ? payload.items : [];
    if (rawItems.length === 0) {
      throw new OpRejectedError(
        "PURCHASE_ITEMS_REQUIRED",
        "La compra debe incluir al menos un producto.",
      );
    }

    const preparedItems: Array<{
      productId: string;
      quantity: number;
      unitCostDec: Prisma.Decimal;
      subtotalDec: Prisma.Decimal;
    }> = [];
    let calculatedTotalDec = new Prisma.Decimal(0);

    for (const item of rawItems) {
      const productId = await this.resolveLocalRef(
        tx,
        businessId,
        device.deviceId,
        item?.productId,
        item?.productLocalId,
        batchLocalIdToServerId,
        rejectedLocalIds,
        "producto",
      );
      if (!productId) {
        throw new OpRejectedError(
          "PRODUCT_NOT_FOUND",
          "Cada artículo de la compra debe indicar productId o productLocalId.",
        );
      }

      const qty = Number(item?.quantity ?? item?.qty);
      if (!Number.isFinite(qty) || qty <= 0) {
        throw new OpRejectedError(
          "INVALID_QUANTITY",
          "La cantidad de cada artículo en la compra debe ser mayor que cero.",
        );
      }

      const unitCost = Number(item?.unitCost);
      if (!Number.isFinite(unitCost) || unitCost < 0) {
        throw new OpRejectedError(
          "INVALID_COST",
          "El costo unitario de cada artículo en la compra debe ser cero o mayor.",
        );
      }

      const unitCostDec = new Prisma.Decimal(unitCost.toFixed(4));
      const subtotalDec = new Prisma.Decimal(qty.toString())
        .times(unitCostDec)
        .toDecimalPlaces(2);
      calculatedTotalDec = calculatedTotalDec.plus(subtotalDec);

      preparedItems.push({
        productId,
        quantity: qty,
        unitCostDec,
        subtotalDec,
      });
    }

    // 452a: Soportar campos financieros opcionales en compras offline; si no vienen, comportamiento idéntico a hoy
    let offlineFinancials: ReturnType<typeof resolvePurchaseFinancials>;
    try {
      offlineFinancials = resolvePurchaseFinancials(
        {
          subtotal: payload.subtotal,
          discountAmount: payload.discountAmount,
          discountPct: payload.discountPct,
          taxAmount: payload.taxAmount,
          taxRate: payload.taxRate,
          invoiceTotal: payload.invoiceTotal,
          costIncludesTax: payload.costIncludesTax,
          applyGeneralDiscountToItems: payload.applyGeneralDiscountToItems,
        },
        rawItems.map((it: any, idx: number) => ({
          quantity: preparedItems[idx].quantity,
          unitCost: Number(preparedItems[idx].unitCostDec),
          lineTotal: it?.lineTotal,
          grossUnitCost: it?.grossUnitCost,
          lineDiscountPct: it?.lineDiscountPct,
          lineDiscountAmount: it?.lineDiscountAmount,
          taxExempt: it?.taxExempt,
          taxAmount: it?.taxAmount,
        })),
      );
    } catch (finErr: any) {
      const resp = finErr?.getResponse?.();
      throw new OpRejectedError(
        resp?.code || "INVALID_PURCHASE_FINANCIALS",
        resp?.message || finErr?.message || "Los totales de la compra no cuadran.",
      );
    }

    if (!offlineFinancials.isLegacy) {
      calculatedTotalDec = offlineFinancials.totalDec;
      for (let i = 0; i < preparedItems.length; i++) {
        preparedItems[i].unitCostDec = offlineFinancials.items[i].effectiveUnitCostDec;
        preparedItems[i].subtotalDec = offlineFinancials.items[i].subtotalDec;
      }
    }

    const trimmedInvoice =
      typeof payload.invoiceNumber === "string" && payload.invoiceNumber.trim()
        ? payload.invoiceNumber.trim().slice(0, 100)
        : null;

    const purchase = await tx.purchase.create({
      data: {
        businessId,
        supplierId: supplier.id,
        invoiceNumber: trimmedInvoice,
        purchaseDate: occurredAt,
        notes:
          typeof payload.notes === "string" ? payload.notes.trim() || null : null,
        status: PurchaseStatus.RECEIVED,
        total: calculatedTotalDec,
        ...(!offlineFinancials.isLegacy
          ? {
              subtotal: offlineFinancials.subtotalDec,
              discountAmount: offlineFinancials.discountAmountDec,
              discountPct: offlineFinancials.discountPctDec,
              taxAmount: offlineFinancials.taxAmountDec,
              taxRate: offlineFinancials.taxRateDec,
              costIncludesTax: offlineFinancials.costIncludesTax,
            }
          : {}),
        createdById: opUser.id,
        createdAt: occurredAt,
      },
    });

    // 471b: Bloquear todos los productos de la compra en orden determinístico por id (evita deadlocks)
    const purchaseLockIds = Array.from(
      new Set(preparedItems.map((it) => it.productId).filter(Boolean)),
    ).sort();
    if (purchaseLockIds.length > 0) {
      await tx.$executeRaw`
        SELECT id FROM pos_products
        WHERE id = ANY(${purchaseLockIds}::text[]) AND "businessId" = ${businessId}
        ORDER BY id ASC FOR UPDATE;
      `;
    }

    for (let itemIdx = 0; itemIdx < preparedItems.length; itemIdx++) {
      const item = preparedItems[itemIdx];
      const finItem = offlineFinancials.items[itemIdx];
      const product = await tx.product.findFirst({
        where: { id: item.productId, businessId },
      });

      if (!product) {
        throw new OpRejectedError(
          "PRODUCT_NOT_FOUND",
          `El producto "${item.productId}" no existe en este negocio.`,
        );
      }
      try {
        assertNotVariantParent(product as any);
      } catch {
        throw new OpRejectedError(
          "VARIANT_PARENT_NOT_SUPPORTED",
          `El producto "${product.name}" es un padre de variantes y no puede comprarse directamente.`,
        );
      }

      if (this.batchesService.isTracked(business, product)) {
        throw new OpRejectedError(
          "BATCH_TRACKED_PRODUCT_OFFLINE_NOT_SUPPORTED",
          "Los productos con control de lotes y vencimiento deben registrarse por compra en línea.",
        );
      }

      const prodUnitCode = (product.unit || "UND").trim().toUpperCase();
      const unitRow = await tx.posUnit.findUnique({
        where: { businessId_code: { businessId, code: prodUnitCode } },
        select: { allowsDecimals: true },
      });
      let validQty: number;
      try {
        validQty = validateProductQuantity(
          prodUnitCode,
          item.quantity,
          product.name,
          false,
          unitRow?.allowsDecimals,
        );
      } catch (qErr: any) {
        throw new OpRejectedError(
          "INVALID_QUANTITY",
          qErr?.message || `Cantidad inválida para "${product.name}".`,
        );
      }

      await tx.purchaseItem.create({
        data: {
          purchaseId: purchase.id,
          productId: product.id,
          quantity: validQty,
          unitCost: item.unitCostDec,
          subtotal: item.subtotalDec,
          conversionFactor: new Prisma.Decimal(1),
          ...(!offlineFinancials.isLegacy
            ? {
                grossUnitCost: finItem.grossUnitCostDec,
                lineDiscountPct: finItem.lineDiscountPctDec,
                lineDiscountAmount: finItem.lineDiscountAmountDec,
                taxExempt: finItem.taxExempt,
                taxAmount: finItem.taxAmountDec,
              }
            : {}),
          createdAt: occurredAt,
        },
      });

      const stockBefore = Number(product.stock);
      const stockAfter = round3(stockBefore + validQty);
      const oldCostDec =
        product.cost != null ? new Prisma.Decimal(product.cost.toString()) : null;
      const newCostNum = Number(item.unitCostDec);

      // Regla de último costo (335a): actualizar costo SOLO si la fecha de esta compra
      // es más reciente o igual que el último cambio de costo registrado.
      const latestCostHistory = await tx.productCostHistory.findFirst({
        where: { businessId, productId: product.id },
        orderBy: { date: "desc" },
        select: { date: true },
      });
      const shouldUpdateCost =
        !latestCostHistory ||
        occurredAt.getTime() >= latestCostHistory.date.getTime();

      if (product.trackStock) {
        await tx.product.update({
          where: { id: product.id },
          data: {
            stock: { increment: validQty },
            ...(shouldUpdateCost ? { cost: newCostNum } : {}),
          },
        });

        await tx.stockMovement.create({
          data: {
            businessId,
            productId: product.id,
            userId: opUser.id,
            type: StockMovementType.COMPRA,
            quantity: validQty,
            stockBefore,
            stockAfter,
            cost: item.unitCostDec,
            concept: `Compra offline factura ${trimmedInvoice || "S/N"}`,
            reference: purchase.id,
            createdAt: occurredAt,
          },
        });
      } else if (shouldUpdateCost) {
        await tx.product.update({
          where: { id: product.id },
          data: { cost: newCostNum },
        });
      }

      if (shouldUpdateCost) {
        await tx.productCostHistory.create({
          data: {
            businessId,
            productId: product.id,
            oldCost: oldCostDec,
            newCost: item.unitCostDec,
            purchaseId: purchase.id,
            date: occurredAt,
            reason: `Compra offline factura ${trimmedInvoice || "S/N"}`,
          },
        });
      }
    }

    await this.auditService.record(
      {
        businessId,
        userId: opUser.id,
        userRole: opUser.role,
        action: "PURCHASE_CREATED",
        entityType: "Purchase",
        entityId: purchase.id,
        after: {
          supplierId: supplier.id,
          invoiceNumber: trimmedInvoice,
          total: Number(calculatedTotalDec),
          itemsCount: preparedItems.length,
          purchaseDate: occurredAt.toISOString(),
          syncedFromOfflineBatch: true,
        },
        reason: "Compra registrada sin internet",
      },
      tx as any,
    );

    return {
      status: "APPLIED",
      serverId: purchase.id,
      reviewEntityType: "PURCHASE",
    };
  }

  // ═════════════════════════════════════════════════════════════════════════════
  // 10. CUSTOMER_CREATE (336a)
  // ═════════════════════════════════════════════════════════════════════════════
  private async handleCustomerCreate(
    tx: Prisma.TransactionClient,
    ctx: {
      businessId: string;
      device: { id: string; deviceId: string; name: string };
      opUser: ResolvedOpUser;
      occurredAt: Date;
      op: OfflineBatchOperationDto;
    },
  ): Promise<HandlerOutcome> {
    const { businessId, device, opUser, occurredAt, op } = ctx;
    const payload = op.payload || {};

    if (!op.localId || !op.localId.trim()) {
      throw new OpRejectedError(
        "LOCAL_ID_REQUIRED",
        "CUSTOMER_CREATE requiere localId obligatorio.",
      );
    }

    // No permitir offline: límite de crédito, convenios/empresas ni bloqueo
    const rawLimit = payload.creditLimit;
    if (
      (rawLimit !== undefined && rawLimit !== null && rawLimit !== "" && Number(rawLimit) > 0) ||
      (typeof payload.groupId === "string" && payload.groupId.trim().length > 0) ||
      payload.isBlocked === true
    ) {
      throw new OpRejectedError(
        "UNSUPPORTED_OFFLINE_CUSTOMER_FIELD",
        "Sin internet no se puede asignar límite de crédito, empresa/convenio ni bloqueo al crear un cliente.",
      );
    }

    const name = String(payload.name || "").trim();
    if (!name || name.length > 100) {
      throw new OpRejectedError(
        "INVALID_CUSTOMER_NAME",
        "El nombre del cliente es obligatorio (máximo 100 caracteres).",
      );
    }

    const phone =
      typeof payload.phone === "string" && payload.phone.trim()
        ? payload.phone.trim().slice(0, 30)
        : null;
    const rawDoc = payload.documentId !== undefined ? payload.documentId : payload.ruc;
    const ruc =
      typeof rawDoc === "string" && rawDoc.trim()
        ? rawDoc.trim().slice(0, 30)
        : null;
    const address =
      typeof (payload.address ?? payload.lastAddressText) === "string" &&
      String(payload.address ?? payload.lastAddressText).trim()
        ? String(payload.address ?? payload.lastAddressText).trim().slice(0, 300)
        : null;
    const deliveryReference =
      typeof payload.deliveryReference === "string" && payload.deliveryReference.trim()
        ? payload.deliveryReference.trim().slice(0, 300)
        : null;
    const email =
      typeof payload.email === "string" && payload.email.trim()
        ? payload.email.trim().slice(0, 255)
        : null;
    const notes =
      typeof payload.notes === "string" && payload.notes.trim()
        ? payload.notes.trim()
        : null;
    const externalCode =
      typeof payload.externalCode === "string" && payload.externalCode.trim()
        ? payload.externalCode.trim().slice(0, 50)
        : null;

    // Si teléfono o RUC ya existe en el negocio: NO crear otro cliente, NEEDS_REVIEW (DUPLICATE_CUSTOMER)
    // y resolver customerLocalId hacia el cliente existente para operaciones dependientes.
    let existingMatch: any = null;
    let matchedBy: "phone" | "ruc" | null = null;

    if (phone) {
      existingMatch = await tx.customer.findUnique({
        where: { businessId_phone: { businessId, phone } },
        select: {
          id: true,
          name: true,
          phone: true,
          ruc: true,
          lastAddressText: true,
          creditLimit: true,
          isBlocked: true,
          isActive: true,
        },
      });
      if (existingMatch) matchedBy = "phone";
    }

    if (!existingMatch && ruc) {
      existingMatch = await tx.customer.findFirst({
        where: {
          businessId,
          isActive: true,
          ruc: { equals: ruc, mode: "insensitive" },
        },
        select: {
          id: true,
          name: true,
          phone: true,
          ruc: true,
          lastAddressText: true,
          creditLimit: true,
          isBlocked: true,
          isActive: true,
        },
      });
      if (existingMatch) matchedBy = "ruc";
    }

    if (existingMatch) {
      const reviewReason = `Ya existe un cliente registrado con el mismo ${matchedBy === "phone" ? "teléfono" : "RUC/cédula"}; no se creó duplicado`;
      const conflictData = {
        matchedBy,
        existingCustomer: existingMatch,
        offlinePayload: { name, phone, ruc, address },
      };

      await tx.posOfflineReviewItem.create({
        data: {
          businessId,
          entityType: "CUSTOMER",
          entityId: existingMatch.id,
          operationType: "CUSTOMER_CREATE",
          clientRequestId: op.clientRequestId.trim(),
          deviceId: device.deviceId,
          deviceName: device.name,
          userId: opUser.id,
          userName: opUser.name,
          code: "DUPLICATE_CUSTOMER",
          reason: reviewReason,
          conflictData: conflictData as any,
        },
      });

      return {
        status: "NEEDS_REVIEW",
        serverId: existingMatch.id,
        code: "DUPLICATE_CUSTOMER",
        message: reviewReason,
        conflictData,
        reviewEntityType: "CUSTOMER",
      };
    }

    if (externalCode) {
      const existingCode = await tx.customer.findFirst({
        where: { businessId, externalCode },
        select: { id: true },
      });
      if (existingCode) {
        throw new OpRejectedError(
          "CUSTOMER_EXTERNAL_CODE_TAKEN",
          `Ya existe un cliente con el código externo "${externalCode}".`,
        );
      }
    }

    const created = await tx.customer.create({
      data: {
        businessId,
        name,
        phone,
        ruc,
        email,
        notes,
        externalCode,
        lastAddressText: address,
        deliveryReference,
        creditLimit: null,
        groupId: null,
        isBlocked: false,
        isActive: true,
        createdById: opUser.id,
        createdAt: occurredAt,
        updatedAt: occurredAt,
      },
    });

    await this.auditService.record(
      {
        businessId,
        userId: opUser.id,
        userRole: opUser.role,
        action: "CUSTOMER_CREATED",
        entityType: "Customer",
        entityId: created.id,
        after: {
          name: created.name,
          phone: created.phone,
          ruc: created.ruc,
          lastAddressText: created.lastAddressText,
          syncedFromOfflineBatch: true,
        },
        reason: "Cliente creado sin internet",
      },
      tx as any,
    );

    return {
      status: "APPLIED",
      serverId: created.id,
      reviewEntityType: "CUSTOMER",
    };
  }

  // ═════════════════════════════════════════════════════════════════════════════
  // 11. CUSTOMER_UPDATE (336a)
  // ═════════════════════════════════════════════════════════════════════════════
  private async handleCustomerUpdate(
    tx: Prisma.TransactionClient,
    ctx: {
      businessId: string;
      device: { id: string; deviceId: string; name: string };
      opUser: ResolvedOpUser;
      occurredAt: Date;
      op: OfflineBatchOperationDto;
      batchLocalIdToServerId: Map<string, string>;
      rejectedLocalIds: Set<string>;
    },
  ): Promise<HandlerOutcome> {
    const {
      businessId,
      device,
      opUser,
      op,
      batchLocalIdToServerId,
      rejectedLocalIds,
    } = ctx;
    const payload = op.payload || {};

    // No cambiar límite de crédito, convenios ni bloqueo sin internet
    if (
      payload.creditLimit !== undefined ||
      payload.groupId !== undefined ||
      payload.isBlocked !== undefined
    ) {
      throw new OpRejectedError(
        "UNSUPPORTED_OFFLINE_CUSTOMER_FIELD",
        "Sin internet no se puede modificar el límite de crédito, empresa/convenio ni bloqueo del cliente.",
      );
    }

    const customerId = await this.resolveLocalRef(
      tx,
      businessId,
      device.deviceId,
      payload.customerId,
      payload.customerLocalId,
      batchLocalIdToServerId,
      rejectedLocalIds,
      "cliente",
    );
    if (!customerId) {
      throw new OpRejectedError(
        "CUSTOMER_ID_REQUIRED",
        "Debés indicar customerId o customerLocalId para editar el cliente.",
      );
    }

    if (!payload.baseUpdatedAt || typeof payload.baseUpdatedAt !== "string") {
      throw new OpRejectedError(
        "BASE_UPDATED_AT_REQUIRED",
        "CUSTOMER_UPDATE requiere baseUpdatedAt para detectar cambios en el servidor.",
      );
    }
    const baseUpdatedAt = new Date(payload.baseUpdatedAt);
    if (Number.isNaN(baseUpdatedAt.getTime())) {
      throw new OpRejectedError(
        "INVALID_BASE_UPDATED_AT",
        "La fecha baseUpdatedAt no es válida.",
      );
    }

    const customer = await tx.customer.findFirst({
      where: { id: customerId, businessId },
    });
    if (!customer) {
      throw new OpRejectedError(
        "CUSTOMER_NOT_FOUND",
        "El cliente a editar no existe en este negocio.",
      );
    }

    const offlineChanges: Record<string, any> = {};
    if (payload.name !== undefined) offlineChanges.name = String(payload.name || "").trim();
    if (payload.phone !== undefined) {
      offlineChanges.phone =
        payload.phone === null || String(payload.phone).trim() === ""
          ? null
          : String(payload.phone).trim().slice(0, 30);
    }
    const rawAddr =
      payload.address !== undefined ? payload.address : payload.lastAddressText;
    if (rawAddr !== undefined) {
      offlineChanges.address =
        rawAddr === null || String(rawAddr).trim() === ""
          ? null
          : String(rawAddr).trim().slice(0, 300);
    }

    if (customer.updatedAt.getTime() > baseUpdatedAt.getTime()) {
      const reviewReason =
        "El cliente fue modificado en el servidor después de la última sincronización";
      const conflictData = {
        customerId: customer.id,
        baseUpdatedAt: baseUpdatedAt.toISOString(),
        serverUpdatedAt: customer.updatedAt.toISOString(),
        serverValues: {
          name: customer.name,
          phone: customer.phone,
          address: customer.lastAddressText,
        },
        offlineValues: offlineChanges,
      };

      await tx.posOfflineReviewItem.create({
        data: {
          businessId,
          entityType: "CUSTOMER",
          entityId: customer.id,
          operationType: "CUSTOMER_UPDATE",
          clientRequestId: op.clientRequestId.trim(),
          deviceId: device.deviceId,
          deviceName: device.name,
          userId: opUser.id,
          userName: opUser.name,
          code: "CUSTOMER_CHANGED_ON_SERVER",
          reason: reviewReason,
          conflictData: conflictData as any,
        },
      });

      return {
        status: "NEEDS_REVIEW",
        serverId: customer.id,
        code: "CUSTOMER_CHANGED_ON_SERVER",
        message: reviewReason,
        conflictData,
        reviewEntityType: "CUSTOMER",
      };
    }

    const updateData: Prisma.CustomerUpdateInput = {};

    if (offlineChanges.name !== undefined) {
      if (!offlineChanges.name || offlineChanges.name.length > 100) {
        throw new OpRejectedError(
          "INVALID_CUSTOMER_NAME",
          "El nombre del cliente no puede quedar vacío (máximo 100 caracteres).",
        );
      }
      updateData.name = offlineChanges.name;
    }

    if (
      offlineChanges.phone !== undefined &&
      offlineChanges.phone !== (customer.phone ?? null)
    ) {
      if (offlineChanges.phone) {
        const dupPhone = await tx.customer.findUnique({
          where: {
            businessId_phone: { businessId, phone: offlineChanges.phone },
          },
          select: { id: true, name: true, phone: true },
        });
        if (dupPhone && dupPhone.id !== customer.id) {
          const reviewReason =
            "El teléfono indicado ya pertenece a otro cliente; la edición no se aplicó";
          const conflictData = {
            customerId: customer.id,
            attemptedPhone: offlineChanges.phone,
            existingCustomer: dupPhone,
          };
          await tx.posOfflineReviewItem.create({
            data: {
              businessId,
              entityType: "CUSTOMER",
              entityId: customer.id,
              operationType: "CUSTOMER_UPDATE",
              clientRequestId: op.clientRequestId.trim(),
              deviceId: device.deviceId,
              deviceName: device.name,
              userId: opUser.id,
              userName: opUser.name,
              code: "DUPLICATE_CUSTOMER",
              reason: reviewReason,
              conflictData: conflictData as any,
            },
          });
          return {
            status: "NEEDS_REVIEW",
            serverId: customer.id,
            code: "DUPLICATE_CUSTOMER",
            message: reviewReason,
            conflictData,
            reviewEntityType: "CUSTOMER",
          };
        }
      }
      updateData.phone = offlineChanges.phone;
    }

    if (offlineChanges.address !== undefined) {
      updateData.lastAddressText = offlineChanges.address;
    }

    const updated = await tx.customer.update({
      where: { id: customer.id },
      data: updateData,
    });

    await this.auditService.record(
      {
        businessId,
        userId: opUser.id,
        userRole: opUser.role,
        action: "CUSTOMER_UPDATED",
        entityType: "Customer",
        entityId: customer.id,
        before: {
          name: customer.name,
          phone: customer.phone,
          lastAddressText: customer.lastAddressText,
        },
        after: {
          name: updated.name,
          phone: updated.phone,
          lastAddressText: updated.lastAddressText,
          syncedFromOfflineBatch: true,
        },
        reason: "Cliente editado sin internet",
      },
      tx as any,
    );

    return {
      status: "APPLIED",
      serverId: updated.id,
      reviewEntityType: "CUSTOMER",
    };
  }

  // ═════════════════════════════════════════════════════════════════════════════
  // 12. CREDIT_PAYMENT (336a / 463a — abono offline, con ingreso opt-in a caja)
  // ═════════════════════════════════════════════════════════════════════════════
  private async handleCreditPayment(
    tx: Prisma.TransactionClient,
    ctx: {
      businessId: string;
      device: { id: string; deviceId: string; name: string };
      opUser: ResolvedOpUser;
      occurredAt: Date;
      hasCartera: boolean;
      op: OfflineBatchOperationDto;
      batchLocalIdToServerId: Map<string, string>;
      rejectedLocalIds: Set<string>;
    },
  ): Promise<HandlerOutcome> {
    const {
      businessId,
      device,
      opUser,
      occurredAt,
      hasCartera,
      op,
      batchLocalIdToServerId,
      rejectedLocalIds,
    } = ctx;
    const payload = op.payload || {};

    if (
      opUser.role !== UserRole.ENCARGADO &&
      opUser.role !== UserRole.CAJERO &&
      opUser.role !== UserRole.SUPERADMIN
    ) {
      throw new OpRejectedError(
        "FORBIDDEN_ROLE",
        "Solo un cajero, encargado o administrador puede registrar abonos de crédito.",
      );
    }

    if (!hasCartera) {
      throw new OpRejectedError(
        "FINANZAS_MODULE_REQUIRED",
        "Este negocio no tiene el módulo de Finanzas contratado para registrar abonos.",
      );
    }

    const requestedAmount = Math.round(Number(payload.amount) * 100) / 100;
    if (!Number.isFinite(requestedAmount) || requestedAmount <= 0) {
      throw new OpRejectedError(
        "INVALID_AMOUNT",
        "El monto del abono debe ser mayor que cero.",
      );
    }

    const pmRaw = String(payload.paymentMethod || "EFECTIVO").toUpperCase();
    const paymentMethod = (Object.values(PosPaymentMethod).includes(
      pmRaw as PosPaymentMethod,
    ) &&
    pmRaw !== PosPaymentMethod.CREDITO &&
    pmRaw !== PosPaymentMethod.MIXTO
      ? pmRaw
      : PosPaymentMethod.EFECTIVO) as PosPaymentMethod;

    // 463a: El ingreso a caja se activa SOLO con addToCurrentShift === true (nunca solo por cashRegisterId)
    const addToCurrentShift = payload.addToCurrentShift === true;
    if (addToCurrentShift && paymentMethod !== PosPaymentMethod.EFECTIVO) {
      throw new OpRejectedError(
        "CASH_MOVEMENT_REQUIRES_CASH_METHOD",
        "El ingreso a caja solo aplica cuando el método de pago es efectivo.",
      );
    }

    const explicitCreditAccountId =
      typeof payload.creditAccountId === "string" && payload.creditAccountId.trim()
        ? payload.creditAccountId.trim()
        : null;

    let customerId = await this.resolveLocalRef(
      tx,
      businessId,
      device.deviceId,
      payload.customerId,
      payload.customerLocalId,
      batchLocalIdToServerId,
      rejectedLocalIds,
      "cliente",
    );

    if (!customerId && explicitCreditAccountId) {
      const accLookup = await tx.creditAccount.findFirst({
        where: { id: explicitCreditAccountId, businessId },
        select: { customerId: true },
      });
      if (!accLookup) {
        throw new OpRejectedError(
          "CREDIT_ACCOUNT_NOT_FOUND",
          "La cuenta por cobrar indicada no existe en este negocio.",
        );
      }
      customerId = accLookup.customerId;
    }

    if (!customerId) {
      throw new OpRejectedError(
        "CUSTOMER_ID_REQUIRED",
        "Debés indicar customerId, customerLocalId o creditAccountId para registrar el abono.",
      );
    }

    await tx.$queryRaw`SELECT id FROM customers WHERE id = ${customerId} FOR UPDATE`;
    const customer = await tx.customer.findFirst({
      where: { id: customerId, businessId },
      select: { id: true, name: true },
    });
    if (!customer) {
      throw new OpRejectedError(
        "CUSTOMER_NOT_FOUND",
        "El cliente indicado no existe en este negocio.",
      );
    }

    // 463a: Resolver turno abierto cuando addToCurrentShift === true (sin rechazar el abono si la caja ya cerró o no existe)
    let openShiftId: string | null = null;
    let missingShiftReason: string | null = null;
    if (addToCurrentShift) {
      const explicitShiftRequested = Boolean(
        (typeof payload.cashRegisterId === "string" && payload.cashRegisterId.trim()) ||
          (typeof payload.cashRegisterLocalId === "string" &&
            payload.cashRegisterLocalId.trim()),
      );
      if (explicitShiftRequested) {
        let resolvedShiftId: string | null = null;
        try {
          resolvedShiftId = await this.resolveLocalRef(
            tx,
            businessId,
            device.deviceId,
            payload.cashRegisterId,
            payload.cashRegisterLocalId,
            batchLocalIdToServerId,
            rejectedLocalIds,
            "turno de caja",
          );
        } catch {
          resolvedShiftId = null;
        }
        if (resolvedShiftId) {
          const shift = await tx.cashRegister.findFirst({
            where: { id: resolvedShiftId, businessId },
            select: { id: true, status: true },
          });
          if (shift && shift.status === "OPEN") {
            openShiftId = shift.id;
          } else if (shift) {
            missingShiftReason =
              "El turno de caja indicado ya estaba cerrado al sincronizar; el abono se registró sin movimiento de caja.";
          } else {
            missingShiftReason =
              "El turno de caja indicado no existe al sincronizar; el abono se registró sin movimiento de caja.";
          }
        } else {
          missingShiftReason =
            "No se encontró el turno de caja indicado al sincronizar; el abono se registró sin movimiento de caja.";
        }
      } else {
        const openDeviceShift = await tx.cashRegister.findFirst({
          where: {
            businessId,
            deviceId: device.deviceId,
            status: "OPEN",
            OR: [{ registerSource: null }, { registerSource: { not: "WEB" } }],
          },
          orderBy: { openedAt: "desc" },
          select: { id: true },
        });
        if (openDeviceShift) {
          openShiftId = openDeviceShift.id;
        } else {
          missingShiftReason =
            "No había un turno de caja abierto al sincronizar; el abono se registró sin movimiento de caja.";
        }
      }
    }

    // Buscar cuentas abiertas: específica si viene creditAccountId, o FIFO por antigüedad
    const openAccounts = explicitCreditAccountId
      ? await tx.creditAccount.findMany({
          where: {
            id: explicitCreditAccountId,
            businessId,
            customerId: customer.id,
            status: {
              in: [
                CreditAccountStatus.PENDING,
                CreditAccountStatus.PARTIALLY_PAID,
                CreditAccountStatus.OVERDUE,
              ],
            },
            balance: { gt: 0 },
          },
        })
      : await tx.creditAccount.findMany({
          where: {
            businessId,
            customerId: customer.id,
            status: {
              in: [
                CreditAccountStatus.PENDING,
                CreditAccountStatus.PARTIALLY_PAID,
                CreditAccountStatus.OVERDUE,
              ],
            },
            balance: { gt: 0 },
          },
          orderBy: [{ createdAt: "asc" }, { dueDate: "asc" }],
        });

    const totalAvailableBalance =
      Math.round(
        openAccounts.reduce((sum, acc) => sum + Number(acc.balance || 0), 0) * 100,
      ) / 100;

    if (totalAvailableBalance <= 0) {
      let zeroBalanceCashMovementId: string | null = null;
      if (addToCurrentShift && openShiftId) {
        const zeroBalanceConcept = `Abono cliente ${customer.name} (C$${requestedAmount.toFixed(2)} en revisión por saldo en cero)`.slice(
          0,
          300,
        );
        const createdCm = await tx.cashMovement.create({
          data: {
            businessId,
            cashRegisterId: openShiftId,
            userId: opUser.id,
            type: MovementType.ENTRADA,
            source: "CREDIT_PAYMENT",
            amount: new Prisma.Decimal(requestedAmount.toFixed(2)),
            concept: zeroBalanceConcept,
            currency: "NIO",
            exchangeRate: new Prisma.Decimal(1),
            amountBase: new Prisma.Decimal(requestedAmount.toFixed(2)),
            createdAt: occurredAt,
          },
        });
        zeroBalanceCashMovementId = createdCm.id;
      }

      const reviewReason = missingShiftReason
        ? `El cliente ya no tenía saldo pendiente en el servidor al sincronizar el abono. ${missingShiftReason}`
        : zeroBalanceCashMovementId
          ? "El cliente ya no tenía saldo pendiente en el servidor al sincronizar el abono. El efectivo recibido quedó registrado en caja para revisión"
          : "El cliente ya no tenía saldo pendiente en el servidor al sincronizar el abono";
      const conflictData = {
        customerId: customer.id,
        customerName: customer.name,
        requestedAmount,
        appliedAmount: 0,
        excessAmount: requestedAmount,
        serverBalanceBefore: 0,
        serverBalanceAfter: 0,
        ...(addToCurrentShift
          ? {
              cashRegisterId: openShiftId,
              cashMovementId: zeroBalanceCashMovementId,
              cashMovementAmount: zeroBalanceCashMovementId ? requestedAmount : null,
              ...(missingShiftReason
                ? { cashMovementSkippedReason: missingShiftReason }
                : {}),
            }
          : {}),
      };
      await tx.posOfflineReviewItem.create({
        data: {
          businessId,
          entityType: "CREDIT_PAYMENT",
          entityId: customer.id,
          operationType: "CREDIT_PAYMENT",
          clientRequestId: op.clientRequestId.trim(),
          deviceId: device.deviceId,
          deviceName: device.name,
          userId: opUser.id,
          userName: opUser.name,
          code: "PAYMENT_EXCEEDS_BALANCE",
          reason: reviewReason,
          conflictData: conflictData as any,
        },
      });
      return {
        status: "NEEDS_REVIEW",
        serverId: customer.id,
        code: "PAYMENT_EXCEEDS_BALANCE",
        message: reviewReason,
        conflictData,
        reviewEntityType: "CREDIT_PAYMENT",
      };
    }

    const totalToApply =
      Math.round(Math.min(requestedAmount, totalAvailableBalance) * 100) / 100;
    const excessAmount =
      Math.round(Math.max(0, requestedAmount - totalAvailableBalance) * 100) / 100;

    // 463a: Crear un único CashMovement de ENTRADA por TODO el efectivo recibido (incluyendo excedente si hubo)
    let cashMovementId: string | null = null;
    if (addToCurrentShift && openShiftId) {
      const movementConcept =
        excessAmount > 0.005
          ? `Abono cliente ${customer.name} (C$${excessAmount.toFixed(2)} en revisión por excedente)`.slice(
              0,
              300,
            )
          : `Abono cliente ${customer.name}`.slice(0, 300);
      const createdCm = await tx.cashMovement.create({
        data: {
          businessId,
          cashRegisterId: openShiftId,
          userId: opUser.id,
          type: MovementType.ENTRADA,
          source: "CREDIT_PAYMENT",
          amount: new Prisma.Decimal(requestedAmount.toFixed(2)),
          concept: movementConcept,
          currency: "NIO",
          exchangeRate: new Prisma.Decimal(1),
          amountBase: new Prisma.Decimal(requestedAmount.toFixed(2)),
          createdAt: occurredAt,
        },
      });
      cashMovementId = createdCm.id;
    }

    let remainingToApply = totalToApply;
    const createdPaymentIds: string[] = [];
    const notes =
      typeof payload.notes === "string" && payload.notes.trim()
        ? payload.notes.trim()
        : null;

    for (const acc of openAccounts) {
      if (remainingToApply <= 0.005) break;
      const accBalance = Math.round(Number(acc.balance) * 100) / 100;
      if (accBalance <= 0) continue;

      const deduct =
        Math.round(Math.min(remainingToApply, accBalance) * 100) / 100;
      const isFinalPayoff = accBalance - deduct <= 0.005;

      const totalInterest = Number(acc.interestAmount || 0);
      const totalOriginal = Number(acc.originalAmount || 0);
      let interestPortion = 0;
      if (totalInterest > 0 && totalOriginal > 0) {
        const priorAgg = await tx.creditPayment.aggregate({
          where: { creditAccountId: acc.id },
          _sum: { interestPortion: true },
        });
        const priorInterest = Number(priorAgg._sum.interestPortion || 0);
        const remainingInterest = Math.max(
          0,
          Math.round((totalInterest - priorInterest) * 100) / 100,
        );
        interestPortion = isFinalPayoff
          ? remainingInterest
          : Math.min(
              remainingInterest,
              Math.round(deduct * (totalInterest / totalOriginal) * 100) / 100,
            );
      }
      const principalPortion = Math.round((deduct - interestPortion) * 100) / 100;

      const payment = await tx.creditPayment.create({
        data: {
          creditAccountId: acc.id,
          amount: new Prisma.Decimal(deduct.toFixed(2)),
          interestPortion: new Prisma.Decimal(interestPortion.toFixed(2)),
          principalPortion: new Prisma.Decimal(principalPortion.toFixed(2)),
          paymentMethod,
          receivedByUserId: opUser.id,
          cashMovementId,
          notes,
          receivedAt: occurredAt,
          createdAt: occurredAt,
        },
      });
      createdPaymentIds.push(payment.id);

      // Cascada FIFO a cuotas pendientes de esta cuenta
      const pendingInstallments = await tx.creditInstallment.findMany({
        where: {
          creditAccountId: acc.id,
          status: {
            in: [
              CreditInstallmentStatus.PENDING,
              CreditInstallmentStatus.PARTIALLY_PAID,
              CreditInstallmentStatus.OVERDUE,
            ],
          },
        },
        orderBy: { installmentNumber: "asc" },
      });

      let instRemaining = deduct;
      for (const inst of pendingInstallments) {
        if (instRemaining <= 0.005) break;
        const instAmt = Number(inst.amount);
        const instPaid = Number(inst.paidAmount);
        const instPending = Math.max(
          0,
          Math.round((instAmt - instPaid) * 100) / 100,
        );
        if (instPending <= 0) continue;

        if (instRemaining >= instPending) {
          instRemaining = Math.round((instRemaining - instPending) * 100) / 100;
          await tx.creditInstallment.update({
            where: { id: inst.id },
            data: {
              paidAmount: new Prisma.Decimal(instAmt.toFixed(2)),
              status: CreditInstallmentStatus.PAID,
              paidAt: occurredAt,
            },
          });
        } else {
          const nextPaid = Math.round((instPaid + instRemaining) * 100) / 100;
          instRemaining = 0;
          await tx.creditInstallment.update({
            where: { id: inst.id },
            data: {
              paidAmount: new Prisma.Decimal(nextPaid.toFixed(2)),
              status: CreditInstallmentStatus.PARTIALLY_PAID,
            },
          });
        }
      }

      const nextBalance = Math.max(
        0,
        Math.round((accBalance - deduct) * 100) / 100,
      );
      const nextPendingInst = await tx.creditInstallment.findFirst({
        where: {
          creditAccountId: acc.id,
          status: {
            in: [
              CreditInstallmentStatus.PENDING,
              CreditInstallmentStatus.PARTIALLY_PAID,
              CreditInstallmentStatus.OVERDUE,
            ],
          },
        },
        orderBy: { installmentNumber: "asc" },
      });
      const nextDueDate = nextPendingInst ? nextPendingInst.dueDate : acc.dueDate;
      const nextStatus =
        nextBalance <= 0.005
          ? CreditAccountStatus.PAID
          : nextDueDate < new Date()
            ? CreditAccountStatus.OVERDUE
            : nextBalance < Number(acc.originalAmount)
              ? CreditAccountStatus.PARTIALLY_PAID
              : CreditAccountStatus.PENDING;

      await tx.creditAccount.update({
        where: { id: acc.id },
        data: {
          balance: nextBalance,
          status: nextStatus,
          dueDate: nextDueDate,
        },
      });

      remainingToApply = Math.round((remainingToApply - deduct) * 100) / 100;
    }

    const primaryPaymentId = createdPaymentIds[0] || customer.id;
    const serverBalanceAfter = Math.max(
      0,
      Math.round((totalAvailableBalance - totalToApply) * 100) / 100,
    );

    await this.auditService.record(
      {
        businessId,
        userId: opUser.id,
        userRole: opUser.role,
        action: "CREDIT_PAYMENT_REGISTERED",
        entityType: "CreditPayment",
        entityId: primaryPaymentId,
        after: {
          customerId: customer.id,
          requestedAmount,
          appliedAmount: totalToApply,
          excessAmount,
          paymentMethod,
          paymentIds: createdPaymentIds,
          addToCurrentShift,
          cashRegisterId: openShiftId,
          cashMovementId,
          ...(missingShiftReason
            ? { cashMovementSkippedReason: missingShiftReason }
            : {}),
          syncedFromOfflineBatch: true,
        },
        reason: notes || "Abono de crédito registrado sin internet",
      },
      tx as any,
    );

    const creditPaymentPushEvent: OfflinePushEvent | undefined =
      totalToApply > 0
        ? {
            type: "CREDIT_PAYMENT",
            paymentId: primaryPaymentId,
            amount: totalToApply,
            actorId: opUser.id,
          }
        : undefined;

    if (excessAmount > 0.005) {
      const reviewReason = missingShiftReason
        ? `El abono superó el saldo pendiente en el servidor; se aplicó hasta cubrir el saldo. ${missingShiftReason}`
        : cashMovementId
          ? "El abono superó el saldo pendiente en el servidor; se aplicó hasta cubrir el saldo y todo el efectivo recibido quedó registrado en caja"
          : "El abono superó el saldo pendiente en el servidor; se aplicó hasta cubrir el saldo";
      const conflictData = {
        customerId: customer.id,
        customerName: customer.name,
        requestedAmount,
        appliedAmount: totalToApply,
        excessAmount,
        serverBalanceBefore: totalAvailableBalance,
        serverBalanceAfter,
        paymentIds: createdPaymentIds,
        ...(addToCurrentShift
          ? {
              cashRegisterId: openShiftId,
              cashMovementId,
              cashMovementAmount: cashMovementId ? requestedAmount : null,
              ...(missingShiftReason
                ? { cashMovementSkippedReason: missingShiftReason }
                : {}),
            }
          : {}),
      };
      await tx.posOfflineReviewItem.create({
        data: {
          businessId,
          entityType: "CREDIT_PAYMENT",
          entityId: primaryPaymentId,
          operationType: "CREDIT_PAYMENT",
          clientRequestId: op.clientRequestId.trim(),
          deviceId: device.deviceId,
          deviceName: device.name,
          userId: opUser.id,
          userName: opUser.name,
          code: "PAYMENT_EXCEEDS_BALANCE",
          reason: reviewReason,
          conflictData: conflictData as any,
        },
      });
      return {
        status: "NEEDS_REVIEW",
        serverId: primaryPaymentId,
        code: "PAYMENT_EXCEEDS_BALANCE",
        message: reviewReason,
        conflictData,
        reviewEntityType: "CREDIT_PAYMENT",
        pushEvent: creditPaymentPushEvent,
      };
    }

    if (missingShiftReason) {
      const conflictData = {
        customerId: customer.id,
        customerName: customer.name,
        requestedAmount,
        appliedAmount: totalToApply,
        excessAmount: 0,
        serverBalanceBefore: totalAvailableBalance,
        serverBalanceAfter,
        paymentIds: createdPaymentIds,
        cashRegisterId: null,
        cashMovementId: null,
        cashMovementSkippedReason: missingShiftReason,
      };
      await tx.posOfflineReviewItem.create({
        data: {
          businessId,
          entityType: "CREDIT_PAYMENT",
          entityId: primaryPaymentId,
          operationType: "CREDIT_PAYMENT",
          clientRequestId: op.clientRequestId.trim(),
          deviceId: device.deviceId,
          deviceName: device.name,
          userId: opUser.id,
          userName: opUser.name,
          code: "CASH_REGISTER_UNAVAILABLE",
          reason: missingShiftReason,
          conflictData: conflictData as any,
        },
      });
      return {
        status: "NEEDS_REVIEW",
        serverId: primaryPaymentId,
        code: "CASH_REGISTER_UNAVAILABLE",
        message: missingShiftReason,
        conflictData,
        reviewEntityType: "CREDIT_PAYMENT",
        pushEvent: creditPaymentPushEvent,
      };
    }

    return {
      status: "APPLIED",
      serverId: primaryPaymentId,
      reviewEntityType: "CREDIT_PAYMENT",
      pushEvent: creditPaymentPushEvent,
    };
  }

  // ═════════════════════════════════════════════════════════════════════════════
  // 13. EXPENSE (336a — gasto offline con descuento de caja igual que en línea)
  // ═════════════════════════════════════════════════════════════════════════════
  private async handleExpense(
    tx: Prisma.TransactionClient,
    ctx: {
      businessId: string;
      device: { id: string; deviceId: string; name: string };
      opUser: ResolvedOpUser;
      occurredAt: Date;
      hasCartera: boolean;
      op: OfflineBatchOperationDto;
      batchLocalIdToServerId: Map<string, string>;
      rejectedLocalIds: Set<string>;
      skipManagerRoleCheck?: boolean;
    },
  ): Promise<HandlerOutcome> {
    const {
      businessId,
      device,
      opUser,
      occurredAt,
      hasCartera,
      op,
      batchLocalIdToServerId,
      rejectedLocalIds,
      skipManagerRoleCheck,
    } = ctx;
    const payload = op.payload || {};

    this.assertManagerRole(opUser, "registrar gastos", skipManagerRoleCheck);

    if (!hasCartera) {
      throw new OpRejectedError(
        "FINANZAS_MODULE_REQUIRED",
        "Este negocio no tiene el módulo de Finanzas contratado para registrar gastos.",
      );
    }

    const amountNum = Number(payload.amount);
    if (!Number.isFinite(amountNum) || amountNum <= 0) {
      throw new OpRejectedError(
        "INVALID_EXPENSE_AMOUNT",
        "El monto del gasto debe ser mayor que cero.",
      );
    }

    const description = String(
      payload.description ?? payload.concept ?? "",
    ).trim();
    if (!description || description.length > 300) {
      throw new OpRejectedError(
        "REASON_REQUIRED",
        "Debés indicar el concepto o descripción del gasto (máximo 300 caracteres).",
      );
    }

    const categoryId = String(payload.categoryId || "").trim();
    if (!categoryId) {
      throw new OpRejectedError(
        "CATEGORY_REQUIRED",
        "Debés seleccionar una categoría de gasto existente.",
      );
    }

    const category = await tx.expenseCategory.findFirst({
      where: { id: categoryId, businessId, isActive: true },
      select: { id: true, name: true },
    });
    if (!category) {
      throw new OpRejectedError(
        "CATEGORY_NOT_FOUND",
        "La categoría de gasto indicada no existe o está inactiva.",
      );
    }

    const pmRaw = String(payload.paymentMethod || "EFECTIVO").toUpperCase();
    const paymentMethod = (Object.values(PosPaymentMethod).includes(
      pmRaw as PosPaymentMethod,
    )
      ? pmRaw
      : PosPaymentMethod.EFECTIVO) as PosPaymentMethod;

    const explicitShiftProvided = Boolean(
      payload.cashRegisterId || payload.cashRegisterLocalId,
    );
    const deductFromShift =
      payload.deductFromCurrentShift !== undefined
        ? Boolean(payload.deductFromCurrentShift)
        : explicitShiftProvided;

    if (deductFromShift && paymentMethod !== PosPaymentMethod.EFECTIVO) {
      throw new OpRejectedError(
        "CASH_DEDUCTION_REQUIRES_CASH_METHOD",
        "El descuento de turno de caja solo aplica cuando el método de pago es EFECTIVO.",
      );
    }

    const amountDec = new Prisma.Decimal(amountNum.toFixed(2));
    let cashRegisterId: string | null = null;
    let cashMovementId: string | null = null;

    if (deductFromShift) {
      let shiftId = await this.resolveLocalRef(
        tx,
        businessId,
        device.deviceId,
        payload.cashRegisterId,
        payload.cashRegisterLocalId,
        batchLocalIdToServerId,
        rejectedLocalIds,
        "turno de caja",
      );

      if (!shiftId) {
        const openDeviceShift = await tx.cashRegister.findFirst({
          where: { businessId, deviceId: device.deviceId, status: "OPEN" },
          orderBy: { openedAt: "desc" },
          select: { id: true },
        });
        shiftId = openDeviceShift?.id || null;
      }

      if (!shiftId) {
        throw new OpRejectedError(
          "NO_OPEN_CASH_REGISTER",
          "No hay un turno de caja abierto para descontar el gasto de la gaveta.",
        );
      }

      const shift = await tx.cashRegister.findFirst({
        where: { id: shiftId, businessId },
        select: { id: true, status: true },
      });
      if (!shift || shift.status !== "OPEN") {
        throw new OpRejectedError(
          "SHIFT_CLOSED",
          "El turno de caja indicado ya está cerrado y no admite salidas por gasto.",
        );
      }

      cashRegisterId = shift.id;
      const movement = await tx.cashMovement.create({
        data: {
          businessId,
          cashRegisterId: shift.id,
          userId: opUser.id,
          type: MovementType.SALIDA,
          amount: amountDec,
          concept: `Gasto: ${category.name} - ${description}`,
          currency: "NIO",
          exchangeRate: new Prisma.Decimal(1),
          amountBase: amountDec,
          createdAt: occurredAt,
        },
      });
      cashMovementId = movement.id;
    }

    const expense = await tx.expense.create({
      data: {
        businessId,
        categoryId: category.id,
        amount: amountDec,
        description,
        expenseDate: occurredAt,
        paymentMethod,
        receiptNumber:
          typeof payload.receiptNumber === "string" && payload.receiptNumber.trim()
            ? payload.receiptNumber.trim().slice(0, 100)
            : null,
        cashRegisterId,
        cashMovementId,
        createdById: opUser.id,
        createdAt: occurredAt,
      },
    });

    await this.auditService.record(
      {
        businessId,
        userId: opUser.id,
        userRole: opUser.role,
        action: "EXPENSE_CREATED",
        entityType: "Expense",
        entityId: expense.id,
        after: {
          categoryId: category.id,
          categoryName: category.name,
          amount: Number(amountDec),
          paymentMethod,
          cashRegisterId,
          cashMovementId,
          syncedFromOfflineBatch: true,
        },
        reason: description,
      },
      tx as any,
    );

    return {
      status: "APPLIED",
      serverId: expense.id,
      reviewEntityType: "EXPENSE",
    };
  }

  // ═════════════════════════════════════════════════════════════════════════════
  // REVISIÓN DE CONFLICTOS OFFLINE
  // ═════════════════════════════════════════════════════════════════════════════
  async getOfflineReview(
    businessId: string,
    filters?: { status?: string; entityType?: string; deviceId?: string },
  ) {
    const statusFilter = (filters?.status || "PENDING").toUpperCase();
    const where: Prisma.PosOfflineReviewItemWhereInput = {
      businessId,
      ...(statusFilter !== "ALL" ? { status: statusFilter } : {}),
      ...(filters?.entityType
        ? { entityType: filters.entityType.trim().toUpperCase() }
        : {}),
      ...(filters?.deviceId ? { deviceId: filters.deviceId.trim() } : {}),
    };

    const [items, pendingCount, resolvedCount] = await Promise.all([
      this.prisma.posOfflineReviewItem.findMany({
        where,
        orderBy: [{ createdAt: "desc" }],
        take: 200,
      }),
      this.prisma.posOfflineReviewItem.count({
        where: { businessId, status: "PENDING" },
      }),
      this.prisma.posOfflineReviewItem.count({
        where: { businessId, status: "RESOLVED" },
      }),
    ]);

    return {
      summary: {
        pending: pendingCount,
        resolved: resolvedCount,
        total: pendingCount + resolvedCount,
      },
      items,
    };
  }

  async resolveOfflineReview(
    businessId: string,
    reviewId: string,
    actor: JwtPayload,
    dto: ResolveOfflineReviewDto,
  ) {
    const note = (dto.note || "").trim();
    if (note.length < 3) {
      throw new BadRequestException({
        statusCode: 400,
        error: "Bad Request",
        code: "NOTE_REQUIRED",
        message: "La nota de resolución debe tener al menos 3 caracteres.",
      });
    }

    const existing = await this.prisma.posOfflineReviewItem.findFirst({
      where: { id: reviewId, businessId },
    });

    if (!existing) {
      throw new NotFoundException({
        statusCode: 404,
        error: "Not Found",
        code: "REVIEW_ITEM_NOT_FOUND",
        message: "No se encontró el registro pendiente de revisión.",
      });
    }

    if (existing.status === "RESOLVED") {
      return {
        ...existing,
        alreadyResolved: true,
      };
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      const resolved = await tx.posOfflineReviewItem.update({
        where: { id: existing.id },
        data: {
          status: "RESOLVED",
          resolvedAt: new Date(),
          resolvedById: actor.sub,
          resolutionNote: note,
        },
      });

      // Si no quedan otros ítems pendientes para la misma entidad, limpiar bandera needsReview
      // sin modificar ningún monto ni cifra financiera.
      const remainingPending = await tx.posOfflineReviewItem.count({
        where: {
          businessId,
          entityType: existing.entityType,
          entityId: existing.entityId,
          status: "PENDING",
        },
      });

      if (remainingPending === 0) {
        if (existing.entityType === "SHIFT") {
          await tx.cashRegister.updateMany({
            where: { id: existing.entityId, businessId },
            data: { needsReview: false },
          });
        } else if (
          existing.entityType === "SALE" ||
          existing.entityType === "CREDIT_SALE"
        ) {
          await tx.sale.updateMany({
            where: { id: existing.entityId, businessId },
            data: { needsReview: false },
          });
        }
      }

      return resolved;
    });

    await this.auditService.record({
      businessId,
      userId: actor.sub,
      userRole: actor.role,
      action: "OFFLINE_REVIEW_RESOLVED",
      entityType: existing.entityType,
      entityId: existing.entityId,
      before: { status: existing.status, code: existing.code },
      after: {
        reviewItemId: updated.id,
        status: updated.status,
        resolutionNote: note,
      },
      reason: note,
    });

    return {
      ...updated,
      alreadyResolved: false,
    };
  }

  // ═════════════════════════════════════════════════════════════════════════════
  // 424a (Etapa 1 #4): AVISOS PUSH AGRUPADOS POST-SINCRONIZACIÓN OFFLINE
  // ═════════════════════════════════════════════════════════════════════════════

  private recordOfflinePushEvent(
    collector: OfflineBatchPushCollector,
    event: OfflinePushEvent,
    occurredAt: Date,
  ): void {
    switch (event.type) {
      case "SALE": {
        if (event.total > 0) {
          collector.salesApplied.push({
            saleId: event.saleId,
            invoiceNumber: event.invoiceNumber,
            total: event.total,
            actorId: event.actorId,
            actorName: event.actorName,
            occurredAt,
          });
        }
        for (const sc of event.stockChanges) {
          const existing = collector.saleStockTouched.get(sc.productId);
          if (!existing) {
            collector.saleStockTouched.set(sc.productId, {
              firstBefore: sc.stockBefore,
              latestOccurredAt: occurredAt,
            });
          } else if (occurredAt.getTime() > existing.latestOccurredAt.getTime()) {
            existing.latestOccurredAt = occurredAt;
          }
        }
        break;
      }
      case "VOID":
      case "RETURN": {
        collector.voidsAndReturns.push({
          kind: event.type,
          entityId: event.entityId,
          saleId: event.saleId,
          invoiceNumber: event.invoiceNumber,
          amount: event.amount,
          occurredAt,
          actorId: event.actorId,
          actorName: event.actorName,
          reason: event.reason,
          approvedById: event.approvedById,
        });
        break;
      }
      case "SHIFT_CLOSE": {
        collector.shiftCloses.push({
          registerId: event.registerId,
          cashierName: event.cashierName,
          differenceNio: event.differenceNio,
          differenceUsd: event.differenceUsd,
          occurredAt,
        });
        break;
      }
      case "CREDIT_PAYMENT": {
        collector.creditPayments.push({
          paymentId: event.paymentId,
          amount: event.amount,
          occurredAt,
          actorId: event.actorId,
        });
        break;
      }
    }
  }

  private formatManaguaTime(date: Date): string {
    try {
      return new Intl.DateTimeFormat("en-US", {
        timeZone: DEFAULT_BUSINESS_TIMEZONE,
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      })
        .format(date)
        .replace(/\bAM\b/i, "a. m.")
        .replace(/\bPM\b/i, "p. m.")
        .trim();
    } catch {
      return date.toISOString().slice(11, 16);
    }
  }

  private shortDeterministicHash(raw: string): string {
    return crypto.createHash("sha256").update(raw).digest("hex").slice(0, 20);
  }

  private async dispatchOfflineBatchPushes(
    businessId: string,
    policies: any,
    collector: OfflineBatchPushCollector,
  ): Promise<void> {
    try {
      // 1) STOCK_BAJO: un solo aviso agrupado usando la existencia final de cada producto (solo minStock > 0)
      if (collector.saleStockTouched.size > 0) {
        try {
          const touchedIds = Array.from(collector.saleStockTouched.keys());
          const finalProducts = await this.prisma.product.findMany({
            where: {
              businessId,
              id: { in: touchedIds },
              isActive: true,
              trackStock: true,
            },
            select: { id: true, stock: true, minStock: true },
          });
          const crossedIds: string[] = [];
          for (const prod of finalProducts) {
            const minStock = Number(prod.minStock || 0);
            const finalStock = Number(prod.stock || 0);
            const entry = collector.saleStockTouched.get(prod.id);
            if (
              entry &&
              minStock > 0 &&
              entry.firstBefore > minStock &&
              finalStock <= minStock
            ) {
              crossedIds.push(prod.id);
            }
          }
          if (crossedIds.length > 0) {
            await this.pushService.notifyLowStockCrossed(businessId, crossedIds);
          }
        } catch (err: any) {
          this.logger.warn(
            `[dispatchOfflineBatchPushes] Error en STOCK_BAJO: ${err?.message || "desconocido"}`,
          );
        }
      }

      // 2) VENTA_ANULADA (anulaciones y devoluciones agrupadas por sincronización)
      if (collector.voidsAndReturns.length > 0) {
        try {
          const items = [...collector.voidsAndReturns].sort(
            (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime(),
          );
          const latest = items[items.length - 1];

          // Excluir solo usuarios que hicieron o autorizaron con PIN TODOS los eventos del grupo
          let commonExcluded: Set<string> | null = null;
          for (const ev of items) {
            const evUsers = new Set(
              [ev.actorId, ev.approvedById].filter(
                (uid): uid is string => Boolean(uid && uid !== "system"),
              ),
            );
            if (commonExcluded === null) {
              commonExcluded = evUsers;
            } else {
              commonExcluded = new Set(
                Array.from(commonExcluded).filter((uid) => evUsers.has(uid)),
              );
            }
          }
          const excludeUserIds =
            commonExcluded && commonExcluded.size > 0
              ? Array.from(commonExcluded)
              : undefined;

          if (items.length === 1) {
            const it = items[0];
            const amtFormatted = it.amount.toLocaleString("en-US", {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            });
            const timeStr = this.formatManaguaTime(it.occurredAt);
            const cleanReason = (it.reason || "").trim().replace(/\.+$/, "").slice(0, 70);
            const isVoid = it.kind === "VOID";
            this.pushService.sendFireAndForget({
              businessId,
              roles: [UserRole.ENCARGADO, UserRole.SUPERADMIN],
              excludeUserIds,
              category: PushCategory.VENTA_ANULADA,
              title: isVoid
                ? `${it.actorName} anuló un comprobante`
                : `${it.actorName} hizo una devolución`,
              body: isVoid
                ? cleanReason
                  ? `${it.invoiceNumber} por C$ ${amtFormatted} (${timeStr}). Motivo: ${cleanReason}.`
                  : `${it.invoiceNumber} por C$ ${amtFormatted} (${timeStr}).`
                : cleanReason
                  ? `C$ ${amtFormatted} del comprobante ${it.invoiceNumber} (${timeStr}). Motivo: ${cleanReason}.`
                  : `C$ ${amtFormatted} del comprobante ${it.invoiceNumber} (${timeStr}).`,
              data: {
                category: PushCategory.VENTA_ANULADA,
                screen: "sales_detail",
                id: it.saleId,
                occurredAt: it.occurredAt.toISOString(),
                syncedOffline: "true",
              },
              dedupeKey: isVoid
                ? `venta_anulada:${it.entityId}`
                : `venta_devolucion:${it.entityId}`,
            });
          } else {
            const voidCount = items.filter((i) => i.kind === "VOID").length;
            const returnCount = items.length - voidCount;
            const totalAmt = items.reduce((s, i) => s + Number(i.amount || 0), 0);
            const amtFormatted = totalAmt.toLocaleString("en-US", {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            });
            const lastTimeStr = this.formatManaguaTime(latest.occurredAt);
            const parts: string[] = [];
            if (voidCount > 0) {
              parts.push(
                voidCount === 1 ? "1 anulación" : `${voidCount} anulaciones`,
              );
            }
            if (returnCount > 0) {
              parts.push(
                returnCount === 1
                  ? "1 devolución"
                  : `${returnCount} devoluciones`,
              );
            }
            const title =
              returnCount === 0
                ? "Ventas anuladas"
                : voidCount === 0
                  ? "Devoluciones registradas"
                  : "Anulaciones y devoluciones";
            const sortedIds = items
              .map((i) => `${i.kind}:${i.entityId}`)
              .sort()
              .join(",");

            this.pushService.sendFireAndForget({
              businessId,
              roles: [UserRole.ENCARGADO, UserRole.SUPERADMIN],
              excludeUserIds,
              category: PushCategory.VENTA_ANULADA,
              title,
              body: `Se sincronizaron ${parts.join(" y ")} (C$ ${amtFormatted}, última a las ${lastTimeStr})`,
              data: {
                category: PushCategory.VENTA_ANULADA,
                screen: "sales_detail",
                id: latest.saleId,
                occurredAt: latest.occurredAt.toISOString(),
                syncedOffline: "true",
              },
              dedupeKey: `offline_anulaciones:${this.shortDeterministicHash(sortedIds)}`,
            });
          }
        } catch (err: any) {
          this.logger.warn(
            `[dispatchOfflineBatchPushes] Error en VENTA_ANULADA: ${err?.message || "desconocido"}`,
          );
        }
      }

      // 3) CAJA_DESCUADRE (cierres offline fuera de tolerancia en C$ o US$)
      if (collector.shiftCloses.length > 0) {
        try {
          const tolerance = new Prisma.Decimal(
            policies?.cashCloseTolerance != null
              ? policies.cashCloseTolerance.toString()
              : policies?.cashDifferenceTolerance != null
                ? policies.cashDifferenceTolerance.toString()
                : 0,
          );
          let activeRateNum = 0;
          const needsRate =
            tolerance.greaterThan(0) &&
            collector.shiftCloses.some(
              (c) => c.differenceUsd != null && Math.abs(c.differenceUsd) > 0,
            );
          if (needsRate) {
            const activeRate = await this.exchangeRateService
              .getCurrentRate(businessId)
              .catch(() => null);
            activeRateNum = Number(activeRate?.rate || 0);
          }

          const discrepant = collector.shiftCloses
            .map((c) => {
              const absNioDec = new Prisma.Decimal(Math.abs(c.differenceNio).toFixed(2));
              const nioAbove = absNioDec.greaterThan(tolerance);
              let usdAbove = false;
              const absUsdDec =
                c.differenceUsd != null
                  ? new Prisma.Decimal(Math.abs(c.differenceUsd).toFixed(2))
                  : null;
              if (absUsdDec != null && absUsdDec.greaterThan(0)) {
                if (tolerance.lte(0)) {
                  usdAbove = true;
                } else if (activeRateNum > 0) {
                  usdAbove = absUsdDec
                    .mul(new Prisma.Decimal(activeRateNum.toString()))
                    .greaterThan(tolerance);
                } else {
                  usdAbove = true;
                }
              }
              return { ...c, nioAbove, usdAbove };
            })
            .filter((c) => c.nioAbove || c.usdAbove)
            .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime());

          if (discrepant.length === 1) {
            const c = discrepant[0];
            const nioNegative = c.differenceNio < 0;
            const usdNegative = (c.differenceUsd ?? 0) < 0;
            const formattedNio = Math.abs(c.differenceNio).toLocaleString("en-US", {
              minimumFractionDigits: 2,
              maximumFractionDigits: 2,
            });
            const formattedUsd =
              c.differenceUsd != null
                ? Math.abs(c.differenceUsd).toLocaleString("en-US", {
                    minimumFractionDigits: 2,
                    maximumFractionDigits: 2,
                  })
                : "0.00";
            let title: string;
            if (c.nioAbove && c.usdAbove) {
              if (nioNegative === usdNegative) {
                title = `${nioNegative ? "Faltan" : "Sobran"} C$ ${formattedNio} y US$ ${formattedUsd} en caja`;
              } else {
                title = `Descuadre: ${nioNegative ? "faltan" : "sobran"} C$ ${formattedNio}, ${usdNegative ? "faltan" : "sobran"} US$ ${formattedUsd}`;
              }
            } else if (c.nioAbove) {
              title = `${nioNegative ? "Faltan" : "Sobran"} C$ ${formattedNio} en caja`;
            } else {
              title = `${usdNegative ? "Faltan" : "Sobran"} US$ ${formattedUsd} en caja`;
            }
            const timeStr = this.formatManaguaTime(c.occurredAt);
            const timeSuffix = timeStr.endsWith(".") ? timeStr : `${timeStr}.`;
            this.pushService.sendFireAndForget({
              businessId,
              roles: [UserRole.ENCARGADO, UserRole.SUPERADMIN],
              category: PushCategory.CAJA_DESCUADRE,
              title,
              body: `Cierre de ${c.cashierName}, ${timeSuffix}`,
              data: {
                category: PushCategory.CAJA_DESCUADRE,
                screen: "cash_register_detail",
                id: c.registerId,
                occurredAt: c.occurredAt.toISOString(),
                syncedOffline: "true",
              },
              dedupeKey: `caja_descuadre:${c.registerId}`,
            });
          } else if (discrepant.length > 1) {
            const latest = discrepant[discrepant.length - 1];
            const lastTimeStr = this.formatManaguaTime(latest.occurredAt);
            const sortedIds = discrepant
              .map((c) => c.registerId)
              .sort()
              .join(",");
            this.pushService.sendFireAndForget({
              businessId,
              roles: [UserRole.ENCARGADO, UserRole.SUPERADMIN],
              category: PushCategory.CAJA_DESCUADRE,
              title: "Descuadres en cierres de caja",
              body: `Se sincronizaron ${discrepant.length} cierres con descuadre (último a las ${lastTimeStr})`,
              data: {
                category: PushCategory.CAJA_DESCUADRE,
                screen: "cash_register_detail",
                id: latest.registerId,
                occurredAt: latest.occurredAt.toISOString(),
                syncedOffline: "true",
              },
              dedupeKey: `offline_caja_descuadre:${this.shortDeterministicHash(sortedIds)}`,
            });
          }
        } catch (err: any) {
          this.logger.warn(
            `[dispatchOfflineBatchPushes] Error en CAJA_DESCUADRE: ${err?.message || "desconocido"}`,
          );
        }
      }

      // 4) ABONO_RECIBIDO (abonos offline agrupados por sincronización, sin PII)
      if (collector.creditPayments.length > 0) {
        try {
          const payments = [...collector.creditPayments].sort(
            (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime(),
          );
          const latest = payments[payments.length - 1];
          const uniqueActors = new Set(
            payments.map((p) => p.actorId).filter(Boolean),
          );
          const excludeUserIds =
            uniqueActors.size === 1 ? Array.from(uniqueActors) : undefined;
          const totalAmt = payments.reduce(
            (s, p) => s + Number(p.amount || 0),
            0,
          );
          const amtFormatted = totalAmt.toLocaleString("en-US", {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          });
          const lastTimeStr = this.formatManaguaTime(latest.occurredAt);

          if (payments.length === 1) {
            const p = payments[0];
            this.pushService.sendFireAndForget({
              businessId,
              roles: [UserRole.ENCARGADO, UserRole.SUPERADMIN],
              excludeUserIds,
              category: PushCategory.ABONO_RECIBIDO,
              title: "Abono recibido",
              body: `Abono de C$ ${amtFormatted} registrado a las ${lastTimeStr}`,
              data: {
                category: PushCategory.ABONO_RECIBIDO,
                screen: "credit_account",
                id: p.paymentId,
                occurredAt: p.occurredAt.toISOString(),
                syncedOffline: "true",
              },
              dedupeKey: `abono_recibido:${p.paymentId}`,
            });
          } else {
            const sortedIds = payments
              .map((p) => p.paymentId)
              .sort()
              .join(",");
            this.pushService.sendFireAndForget({
              businessId,
              roles: [UserRole.ENCARGADO, UserRole.SUPERADMIN],
              excludeUserIds,
              category: PushCategory.ABONO_RECIBIDO,
              title: "Abonos recibidos",
              body: `Se sincronizaron ${payments.length} abonos por C$ ${amtFormatted} (último a las ${lastTimeStr})`,
              data: {
                category: PushCategory.ABONO_RECIBIDO,
                screen: "credit_account",
                id: latest.paymentId,
                occurredAt: latest.occurredAt.toISOString(),
                syncedOffline: "true",
              },
              dedupeKey: `offline_abonos:${this.shortDeterministicHash(sortedIds)}`,
            });
          }
        } catch (err: any) {
          this.logger.warn(
            `[dispatchOfflineBatchPushes] Error en ABONO_RECIBIDO: ${err?.message || "desconocido"}`,
          );
        }
      }
      // 5) VENTA_GRANDE offline (agrupado por sincronización usando la venta mayor del lote)
      if (collector.salesApplied.length > 0) {
        try {
          const sortedByTotal = [...collector.salesApplied].sort(
            (a, b) => b.total - a.total,
          );
          const biggest = sortedByTotal[0];
          const uniqueActors = new Set(
            collector.salesApplied.map((s) => s.actorId).filter(Boolean),
          );
          const singleActorId =
            uniqueActors.size === 1 ? Array.from(uniqueActors)[0] : null;
          const sortedSaleIds = collector.salesApplied
            .map((s) => s.saleId)
            .sort()
            .join(",");
          await this.pushService.notifyLargeSale({
            businessId,
            saleId: biggest.saleId,
            invoiceNumber: biggest.invoiceNumber,
            total: biggest.total,
            actorId: singleActorId,
            actorName: biggest.actorName,
            occurredAt: biggest.occurredAt,
            syncedOffline: true,
            salesCount: collector.salesApplied.length > 1 ? collector.salesApplied.length : 1,
            dedupeKey:
              collector.salesApplied.length === 1
                ? `venta_grande:${biggest.saleId}`
                : `offline_ventas_grandes:${this.shortDeterministicHash(sortedSaleIds)}`,
          });
        } catch (err: any) {
          this.logger.warn(
            `[dispatchOfflineBatchPushes] Error en VENTA_GRANDE: ${err?.message || "desconocido"}`,
          );
        }
      }

      // 6) 424a (Ajuste #13): guardar anulaciones, devoluciones y cierres con descuadre > 24 h
      // para que salgan UNA sola vez en el aviso de las 8:00 siguiente con su fecha real.
      if (collector.deferredEvents.length > 0) {
        try {
          const tolerance = new Prisma.Decimal(
            policies?.cashCloseTolerance != null
              ? policies.cashCloseTolerance.toString()
              : policies?.cashDifferenceTolerance != null
                ? policies.cashDifferenceTolerance.toString()
                : 0,
          );
          let activeRateNum = 0;
          const needsRate =
            tolerance.greaterThan(0) &&
            collector.deferredEvents.some(
              (ev) =>
                ev.eventType === "OFFLINE_SHIFT_DISCREPANCY" &&
                ev.differenceUsd != null &&
                Math.abs(ev.differenceUsd) > 0,
            );
          if (needsRate) {
            const activeRate = await this.exchangeRateService
              .getCurrentRate(businessId)
              .catch(() => null);
            activeRateNum = Number(activeRate?.rate || 0);
          }

          for (const ev of collector.deferredEvents) {
            if (ev.eventType === "OFFLINE_SHIFT_DISCREPANCY") {
              const absNio = new Prisma.Decimal(Math.abs(ev.differenceNio || 0).toFixed(2));
              const nioAbove = absNio.greaterThan(tolerance);
              let usdAbove = false;
              const absUsd =
                ev.differenceUsd != null
                  ? new Prisma.Decimal(Math.abs(ev.differenceUsd).toFixed(2))
                  : null;
              if (absUsd != null && absUsd.greaterThan(0)) {
                if (tolerance.lte(0)) {
                  usdAbove = true;
                } else if (activeRateNum > 0) {
                  usdAbove = absUsd
                    .mul(new Prisma.Decimal(activeRateNum.toString()))
                    .greaterThan(tolerance);
                } else {
                  usdAbove = true;
                }
              }
              if (!nioAbove && !usdAbove) continue;
            }

            const id = crypto.randomUUID();
            await this.prisma.$executeRaw`
              INSERT INTO "pos_push_deferred_offline_events" (
                "id", "businessId", "eventType", "entityId", "occurredAt",
                "actorId", "approvedById", "includedInDigestDate", "createdAt"
              ) VALUES (
                ${id}, ${businessId}, ${ev.eventType}, ${ev.entityId}, ${ev.occurredAt},
                ${ev.actorId}, ${ev.approvedById}, NULL, NOW()
              )
              ON CONFLICT ("businessId", "eventType", "entityId") DO NOTHING
            `;
          }
        } catch (err: any) {
          this.logger.warn(
            `[dispatchOfflineBatchPushes] Error guardando eventos diferidos >24h: ${err?.message || "desconocido"}`,
          );
        }
      }
    } catch (err: any) {
      this.logger.warn(
        `[dispatchOfflineBatchPushes] Error silencioso: ${err?.message || "desconocido"}`,
      );
    }
  }
}
