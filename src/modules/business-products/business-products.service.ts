import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  BusinessProductAction,
  BusinessProductStatus,
  BusinessProductType,
  BusinessType,
  CashStatus,
  CreditAccountStatus,
  DispatchStatus,
  MembershipStatus,
  MembershipType,
  PaymentMethod,
  Prisma,
  UserRole,
} from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { PushService } from '../pos/push/push.service';
import { PushCategory } from '../pos/push/push.constants';
import {
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
} from '../../common/utils/date.util';
import { ACTIVE_ORDER_STATUSES } from '../../common/constants/orders.constants';
import { ActivateProductDto } from './dto/activate-product.dto';
import { AddProductDto } from './dto/add-product.dto';
import { UpdateProductConfigDto } from './dto/update-product-config.dto';
import { DeactivateProductDto } from './dto/deactivate-product.dto';
import { CancelRenewalDto } from './dto/cancel-renewal.dto';
import { DeactivateNowProductDto } from './dto/deactivate-now-product.dto';
import {
  calculateDueDate,
  calculateGraceEndsAt,
  computeBusinessMembershipBilling,
  computeOwnPeriodProductBilling,
  computeProductBillingSummary,
  createManaguaDate,
  getManaguaDateParts,
  getProductDisplayName,
  getProductMonthlyFee,
  isNonBillingAccountType,
  isSubscriptionActiveForNonBilling,
  normalizeProductBillingMode,
  parseManaguaDate,
  resolveBusinessCoverage,
  toManaguaDateString,
} from '../superadmin/utils/membership-billing.util';

@Injectable()
export class BusinessProductsService {
  private readonly logger = new Logger(BusinessProductsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pushService: PushService,
  ) {}

  isMembershipProduct(productType: BusinessProductType, businessType?: BusinessType): boolean {
    if (productType === BusinessProductType.DELIVERY) {
      return businessType === BusinessType.NEGOCIO;
    }
    return true;
  }

  async hasActiveMembershipCoverage(
    businessId: string,
    productType: BusinessProductType,
    now: Date = new Date(),
    tx?: Prisma.TransactionClient,
  ): Promise<boolean> {
    const db = tx || this.prisma;
    const coverage = await resolveBusinessCoverage(db, businessId, now);

    if (coverage.isCommercialBlocked) {
      return false;
    }

    if (coverage.isCovered) {
      return true;
    }

    const coverages = await db.membershipPaymentProduct.findMany({
      where: {
        membershipPayment: {
          businessId,
          productType: null,
          status: { in: [MembershipStatus.ACTIVE, MembershipStatus.EXPIRED] },
          startDate: { lte: now },
        },
        businessProductSubscription: {
          businessId,
          productType,
        },
      },
      include: {
        membershipPayment: {
          include: {
            business: {
              select: {
                id: true,
                createdAt: true,
                billingAnchorDay: true,
              },
            },
          },
        },
      },
      orderBy: {
        membershipPayment: {
          endDate: 'desc',
        },
      },
    });

    for (const c of coverages) {
      const m = c.membershipPayment;
      if (m.status === MembershipStatus.CANCELLED) continue;
      const anchor =
        m.business.billingAnchorDay ?? getManaguaDateParts(m.startDate).day;
      const dueDate = calculateDueDate(m.startDate, anchor);
      const graceEndsAt = calculateGraceEndsAt(dueDate);

      if (now < graceEndsAt) {
        return true;
      }
    }

    return false;
  }

  async isActive(
    businessId: string,
    productType: BusinessProductType,
    now: Date = new Date(),
    tx?: Prisma.TransactionClient,
  ): Promise<boolean> {
    if (!businessId) return false;

    const db = tx || this.prisma;
    const subscription = await db.businessProductSubscription.findUnique({
      where: {
        businessId_productType: { businessId, productType },
      },
      select: {
        productType: true,
        status: true,
        billingMode: true,
        ownBillingAnchorDay: true,
        ownPeriodStart: true,
        ownPeriodEnd: true,
        isProductTrial: true,
        productTrialEndsAt: true,
        postTrialBillingMode: true,
        autoRenew: true,
        trialEndsAt: true,
        deactivatedAt: true,
        deactivatedBy: true,
        business: {
          select: { isActive: true, businessType: true, accountType: true },
        },
      },
    });

    if (!subscription || !subscription.business?.isActive) {
      return false;
    }

    if (isNonBillingAccountType(subscription.business.accountType)) {
      return isSubscriptionActiveForNonBilling(subscription);
    }

    if (subscription.status !== BusinessProductStatus.ACTIVE) {
      return false;
    }

    // 328a / 331a: Si el producto tiene fecha de cobro propia (OWN_PERIOD) o está en prueba gratis
    if (
      normalizeProductBillingMode(subscription.billingMode) === 'OWN_PERIOD' ||
      Boolean((subscription as any).isProductTrial)
    ) {
      // Si el negocio entero está bloqueado (cuota vencida o membresía del negocio vencida),
      // todo sigue bloqueado como hoy.
      const coverage = await resolveBusinessCoverage(db, businessId, now);
      if (coverage.isCommercialBlocked || !coverage.isCovered) {
        return false;
      }

      if (subscription.trialEndsAt && now < subscription.trialEndsAt) {
        return true;
      }

      const ownBilling = computeOwnPeriodProductBilling(subscription, now);
      return ownBilling.isActive;
    }

    if (subscription.trialEndsAt && now < subscription.trialEndsAt) {
      return true;
    }

    const isMembership = this.isMembershipProduct(productType, subscription.business?.businessType);
    if (!isMembership) {
      return true;
    }

    return this.hasActiveMembershipCoverage(businessId, productType, now, tx);
  }

  async getProducts(businessId: string) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      include: {
        productSubscriptions: true,
      },
    });

    if (!business) {
      throw new NotFoundException(`Negocio con ID "${businessId}" no encontrado`);
    }

    const deliverySub = business.productSubscriptions.find(
      (s) => s.productType === BusinessProductType.DELIVERY,
    );
    const posSub = business.productSubscriptions.find(
      (s) => s.productType === BusinessProductType.POS,
    );
    const carteraSub = business.productSubscriptions.find(
      (s) => s.productType === BusinessProductType.CARTERA_COBRO,
    );
    const citasSub = business.productSubscriptions.find(
      (s) => s.productType === BusinessProductType.CITAS,
    );
    const preventaSub = business.productSubscriptions.find(
      (s) => s.productType === BusinessProductType.PREVENTA,
    );
    const cobrosSub = business.productSubscriptions.find(
      (s) => s.productType === BusinessProductType.COBROS,
    );

    const now = new Date();
    const coverages = await this.prisma.membershipPaymentProduct.findMany({
      where: {
        membershipPayment: {
          businessId,
          productType: null,
          status: { in: [MembershipStatus.ACTIVE, MembershipStatus.EXPIRED] },
          startDate: { lte: now },
        },
        businessProductSubscription: {
          businessId,
        },
      },
      include: {
        membershipPayment: {
          include: {
            business: {
              select: {
                id: true,
                createdAt: true,
                billingAnchorDay: true,
              },
            },
          },
        },
        businessProductSubscription: {
          select: { productType: true },
        },
      },
      orderBy: {
        membershipPayment: {
          endDate: 'desc',
        },
      },
    });

    const coveredProductTypes = new Set<BusinessProductType>();
    for (const c of coverages) {
      const m = c.membershipPayment;
      if (m.status === MembershipStatus.CANCELLED) continue;
      const anchor =
        m.business.billingAnchorDay ?? getManaguaDateParts(m.startDate).day;
      const dueDate = calculateDueDate(m.startDate, anchor);
      const graceEndsAt = calculateGraceEndsAt(dueDate);

      if (now < graceEndsAt && c.businessProductSubscription?.productType) {
        coveredProductTypes.add(c.businessProductSubscription.productType);
      }
    }

    const coverage = await resolveBusinessCoverage(this.prisma, businessId, now);
    const isNonBilling = isNonBillingAccountType((business as any).accountType);

    if (coverage.isCovered && coverage.source === 'MAINTENANCE_FREE') {
      coveredProductTypes.add(BusinessProductType.POS);
      coveredProductTypes.add(BusinessProductType.DELIVERY);
      coveredProductTypes.add(BusinessProductType.CARTERA_COBRO);
      coveredProductTypes.add(BusinessProductType.CITAS);
      coveredProductTypes.add(BusinessProductType.PREVENTA);
      coveredProductTypes.add(BusinessProductType.COBROS);
    }

    const isBusinessOperationallyCovered = !coverage.isCommercialBlocked && coverage.isCovered;
    const isSubEffectivelyActive = (
      sub: any,
      productType: BusinessProductType,
      requiresMembership: boolean,
    ): boolean => {
      if (isNonBilling) {
        return isSubscriptionActiveForNonBilling(sub);
      }
      if (!sub || sub.status !== BusinessProductStatus.ACTIVE) {
        return false;
      }
      if (
        normalizeProductBillingMode(sub.billingMode) === 'OWN_PERIOD' ||
        Boolean(sub.isProductTrial)
      ) {
        if (!isBusinessOperationallyCovered) return false;
        return computeOwnPeriodProductBilling(sub, now).isActive;
      }
      return !requiresMembership || coveredProductTypes.has(productType);
    };

    const isDeliveryMembership = business.businessType === BusinessType.NEGOCIO;
    const isDeliveryActive = isSubEffectivelyActive(
      deliverySub,
      BusinessProductType.DELIVERY,
      isDeliveryMembership,
    );
    const isPosActive = isSubEffectivelyActive(posSub, BusinessProductType.POS, true);
    const isCarteraActive = isSubEffectivelyActive(
      carteraSub,
      BusinessProductType.CARTERA_COBRO,
      true,
    );
    const isCitasActive = isSubEffectivelyActive(citasSub, BusinessProductType.CITAS, true);
    const isPreventaActive = isSubEffectivelyActive(
      preventaSub,
      BusinessProductType.PREVENTA,
      true,
    );
    const isCobrosActive = isSubEffectivelyActive(
      cobrosSub,
      BusinessProductType.COBROS,
      true,
    );

    const routeSellersUsed = await this.prisma.user.count({
      where: {
        businessId,
        role: UserRole.PREVENTISTA,
        isActive: true,
      },
    });

    const allMemberships = await this.prisma.membership.findMany({
      where: {
        businessId,
        productType: null,
        status: { not: MembershipStatus.CANCELLED },
      },
      include: { paymentProducts: true },
      orderBy: { endDate: 'desc' },
    });
    const billing = computeBusinessMembershipBilling(business, allMemberships, now);

    if (isNonBilling) {
      billing.membership_status = 'VIGENTE';
      billing.due_date = null;
      billing.grace_ends_at = null;
      billing.days_until_due = null;
      billing.due_date_date = null;
      billing.is_active = true;
      billing.is_in_grace = false;
    } else if (coverage.source === 'MAINTENANCE_FREE') {
      billing.membership_status = coverage.status;
      billing.due_date = coverage.coveredUntilStr;
      billing.grace_ends_at = coverage.graceEndsAtStr;
      billing.days_until_due = coverage.daysUntilDue;
      billing.due_date_date = coverage.coveredUntil;
      billing.is_active = coverage.isCovered;
      billing.is_in_grace = coverage.isInGrace;
    }

    const buildOwnBillingFields = (sub: any, effectiveActive: boolean) => {
      if (!sub) return {};
      const mode = normalizeProductBillingMode(sub.billingMode);
      const summary = computeProductBillingSummary(sub, billing, isNonBilling, effectiveActive, now);
      const firstActivatedAt = sub.firstActivatedAt ?? sub.activatedAt ?? null;
      const baseTrialFields = {
        firstActivatedAt,
        isTrial: summary.isTrial,
        trialEndsAt: summary.trialEndsAt,
        trialDaysLeft: summary.trialDaysLeft,
        postTrialBillingMode: summary.postTrialBillingMode,
        trialUsedAt: sub.trialUsedAt ?? null,
      };
      if (mode !== 'OWN_PERIOD' && !sub.isProductTrial) {
        return {
          billingMode: 'WITH_MEMBERSHIP' as const,
          ...baseTrialFields,
        };
      }
      return {
        billingMode: 'OWN_PERIOD' as const,
        ownBillingAnchorDay: summary.billingAnchorDay,
        ownPeriodStart: summary.periodStart,
        ownPeriodEnd: summary.periodEnd,
        billing: summary,
        ...baseTrialFields,
      };
    };

    return {
      businessId: business.id,
      businessName: business.name,
      billing_anchor_day: billing.billing_anchor_day,
      current_period_start: billing.current_period_start,
      due_date: billing.due_date,
      grace_ends_at: billing.grace_ends_at,
      membership_status: billing.membership_status,
      days_until_due: billing.days_until_due,
      membership: {
        status: billing.membership_status,
        billing_anchor_day: billing.billing_anchor_day,
        current_period_start: billing.current_period_start,
        due_date: billing.due_date,
        grace_ends_at: billing.grace_ends_at,
        days_until_due: billing.days_until_due,
        daysLeft: billing.days_until_due,
        endDate: billing.due_date_date,
      },
      products: {
        DELIVERY: deliverySub
          ? {
              id: deliverySub.id,
              productType: deliverySub.productType,
              status: isDeliveryActive ? BusinessProductStatus.ACTIVE : BusinessProductStatus.INACTIVE,
              commissionRate: deliverySub.commissionRate
                ? Number(deliverySub.commissionRate)
                : business.commissionRate,
              altCommissionRate: deliverySub.altCommissionRate
                ? Number(deliverySub.altCommissionRate)
                : business.altCommissionRate,
              altCommissionDistanceKm: deliverySub.altCommissionDistanceKm
                ? Number(deliverySub.altCommissionDistanceKm)
                : business.altCommissionDistanceKm,
              dispatchTimeoutMin:
                deliverySub.dispatchTimeoutMin ?? business.dispatchTimeoutMin,
              deliveryMonthlyFee: deliverySub.deliveryMonthlyFee
                ? Number(deliverySub.deliveryMonthlyFee)
                : null,
              autoRenew: deliverySub.autoRenew ?? true,
              renewalCanceledAt: deliverySub.renewalCanceledAt ?? null,
              activatedAt: deliverySub.activatedAt,
              activatedBy: deliverySub.activatedBy,
              deactivatedAt: deliverySub.deactivatedAt,
              deactivatedBy: deliverySub.deactivatedBy,
              createdAt: deliverySub.createdAt,
              updatedAt: deliverySub.updatedAt,
              ...buildOwnBillingFields(deliverySub, isDeliveryActive),
            }
          : {
              productType: BusinessProductType.DELIVERY,
              status: BusinessProductStatus.INACTIVE,
              commissionRate: business.commissionRate,
              altCommissionRate: business.altCommissionRate,
              altCommissionDistanceKm: business.altCommissionDistanceKm,
              dispatchTimeoutMin: business.dispatchTimeoutMin,
              deliveryMonthlyFee: null,
              autoRenew: true,
              renewalCanceledAt: null,
              activatedAt: null,
              activatedBy: null,
              deactivatedAt: null,
              deactivatedBy: null,
            },
        POS: posSub
          ? {
              id: posSub.id,
              productType: posSub.productType,
              status: isPosActive ? BusinessProductStatus.ACTIVE : BusinessProductStatus.INACTIVE,
              posVertical: posSub.posVertical ?? business.posVertical,
              maxMobileDevices: (posSub as any)?.maxMobileDevices ?? 0,
              posMonthlyFee: posSub.posMonthlyFee ? Number(posSub.posMonthlyFee) : null,
              autoRenew: posSub.autoRenew ?? true,
              renewalCanceledAt: posSub.renewalCanceledAt ?? null,
              activatedAt: posSub.activatedAt,
              firstActivatedAt: (posSub as any).firstActivatedAt ?? posSub.activatedAt,
              activatedBy: posSub.activatedBy,
              deactivatedAt: posSub.deactivatedAt,
              deactivatedBy: posSub.deactivatedBy,
              createdAt: posSub.createdAt,
              updatedAt: posSub.updatedAt,
              billingMode: 'WITH_MEMBERSHIP' as const,
              isTrial: false,
              trialEndsAt: null,
              trialDaysLeft: null,
            }
          : {
              productType: BusinessProductType.POS,
              status: business.hasPOS
                ? BusinessProductStatus.ACTIVE
                : BusinessProductStatus.INACTIVE,
              posVertical: business.posVertical,
              maxMobileDevices: 0,
              posMonthlyFee: null,
              autoRenew: true,
              renewalCanceledAt: null,
              activatedAt: null,
              activatedBy: null,
              deactivatedAt: null,
              deactivatedBy: null,
            },
        CARTERA_COBRO: carteraSub
          ? {
              id: carteraSub.id,
              productType: carteraSub.productType,
              status: isCarteraActive ? BusinessProductStatus.ACTIVE : BusinessProductStatus.INACTIVE,
              carteraMonthlyFee: carteraSub.carteraMonthlyFee
                ? Number(carteraSub.carteraMonthlyFee)
                : null,
              autoRenew: carteraSub.autoRenew ?? true,
              renewalCanceledAt: carteraSub.renewalCanceledAt ?? null,
              activatedAt: carteraSub.activatedAt,
              activatedBy: carteraSub.activatedBy,
              deactivatedAt: carteraSub.deactivatedAt,
              deactivatedBy: carteraSub.deactivatedBy,
              createdAt: carteraSub.createdAt,
              updatedAt: carteraSub.updatedAt,
              ...buildOwnBillingFields(carteraSub, isCarteraActive),
            }
          : {
              productType: BusinessProductType.CARTERA_COBRO,
              status: (business as any).hasCarteraCobro
                ? BusinessProductStatus.ACTIVE
                : BusinessProductStatus.INACTIVE,
              carteraMonthlyFee: null,
              autoRenew: true,
              renewalCanceledAt: null,
              activatedAt: null,
              activatedBy: null,
              deactivatedAt: null,
              deactivatedBy: null,
            },
        CITAS: citasSub
          ? {
              id: citasSub.id,
              productType: citasSub.productType,
              status: isCitasActive ? BusinessProductStatus.ACTIVE : BusinessProductStatus.INACTIVE,
              citasMonthlyFee: (citasSub as any).citasMonthlyFee
                ? Number((citasSub as any).citasMonthlyFee)
                : null,
              autoRenew: (citasSub as any).autoRenew ?? true,
              renewalCanceledAt: (citasSub as any).renewalCanceledAt ?? null,
              activatedAt: citasSub.activatedAt,
              activatedBy: citasSub.activatedBy,
              deactivatedAt: citasSub.deactivatedAt,
              deactivatedBy: citasSub.deactivatedBy,
              createdAt: citasSub.createdAt,
              updatedAt: citasSub.updatedAt,
              ...buildOwnBillingFields(citasSub, isCitasActive),
            }
          : {
              productType: BusinessProductType.CITAS,
              status: (business as any).hasCitas
                ? BusinessProductStatus.ACTIVE
                : BusinessProductStatus.INACTIVE,
              citasMonthlyFee: null,
              autoRenew: true,
              renewalCanceledAt: null,
              activatedAt: null,
              activatedBy: null,
              deactivatedAt: null,
              deactivatedBy: null,
            },
        PREVENTA: preventaSub
          ? {
              id: preventaSub.id,
              productType: preventaSub.productType,
              status: isPreventaActive ? BusinessProductStatus.ACTIVE : BusinessProductStatus.INACTIVE,
              preventaMonthlyFee: (preventaSub as any).preventaMonthlyFee != null
                ? Number((preventaSub as any).preventaMonthlyFee)
                : 30,
              maxRouteSellers: (preventaSub as any).maxRouteSellers ?? 4,
              routeSellersUsed,
              autoRenew: (preventaSub as any).autoRenew ?? true,
              renewalCanceledAt: (preventaSub as any).renewalCanceledAt ?? null,
              activatedAt: preventaSub.activatedAt,
              activatedBy: preventaSub.activatedBy,
              deactivatedAt: preventaSub.deactivatedAt,
              deactivatedBy: preventaSub.deactivatedBy,
              createdAt: preventaSub.createdAt,
              updatedAt: preventaSub.updatedAt,
              readOnly: !isPreventaActive && Boolean(preventaSub.activatedAt),
              ...buildOwnBillingFields(preventaSub, isPreventaActive),
            }
          : {
              productType: BusinessProductType.PREVENTA,
              status: BusinessProductStatus.INACTIVE,
              preventaMonthlyFee: 30,
              maxRouteSellers: 4,
              routeSellersUsed,
              autoRenew: true,
              renewalCanceledAt: null,
              activatedAt: null,
              activatedBy: null,
              deactivatedAt: null,
              deactivatedBy: null,
            },
        COBROS: cobrosSub
          ? {
              id: cobrosSub.id,
              productType: cobrosSub.productType,
              status: isCobrosActive ? BusinessProductStatus.ACTIVE : BusinessProductStatus.INACTIVE,
              cobrosVertical: (cobrosSub as any).cobrosVertical ?? null,
              cobrosMonthlyFee: (cobrosSub as any).cobrosMonthlyFee != null
                ? Number((cobrosSub as any).cobrosMonthlyFee)
                : null,
              maxDevices: cobrosSub.maxDevices ?? null,
              offlineLoginEnabled: cobrosSub.offlineLoginEnabled ?? true,
              maxOfflineDays: cobrosSub.maxOfflineDays ?? 3,
              autoRenew: (cobrosSub as any).autoRenew ?? true,
              renewalCanceledAt: (cobrosSub as any).renewalCanceledAt ?? null,
              activatedAt: cobrosSub.activatedAt,
              activatedBy: cobrosSub.activatedBy,
              deactivatedAt: cobrosSub.deactivatedAt,
              deactivatedBy: cobrosSub.deactivatedBy,
              createdAt: cobrosSub.createdAt,
              updatedAt: cobrosSub.updatedAt,
              ...buildOwnBillingFields(cobrosSub, isCobrosActive),
            }
          : {
              productType: BusinessProductType.COBROS,
              status: BusinessProductStatus.INACTIVE,
              cobrosVertical: null,
              cobrosMonthlyFee: null,
              maxDevices: null,
              offlineLoginEnabled: true,
              maxOfflineDays: 3,
              autoRenew: true,
              renewalCanceledAt: null,
              activatedAt: null,
              activatedBy: null,
              deactivatedAt: null,
              deactivatedBy: null,
            },
      },
    };
  }

  async getAuditLog(businessId: string, productType: BusinessProductType) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true },
    });

    if (!business) {
      throw new NotFoundException(`Negocio con ID "${businessId}" no encontrado`);
    }

    return this.prisma.businessProductAuditLog.findMany({
      where: { businessId, productType },
      orderBy: { createdAt: 'desc' },
    });
  }

  private buildFeeUpdatePayload(
    productType: BusinessProductType,
    monthlyPrice: number | undefined,
    existingSub: any,
    overrides?: {
      deliveryMonthlyFee?: number;
      posMonthlyFee?: number;
      carteraMonthlyFee?: number;
      carteraCobroMonthlyFee?: number;
      citasMonthlyFee?: number;
      preventaMonthlyFee?: number;
      maxRouteSellers?: number;
      cobrosMonthlyFee?: number;
      cobrosVertical?: string;
      maxDevices?: number | null;
      offlineLoginEnabled?: boolean;
      maxOfflineDays?: number;
    },
  ): Record<string, any> {
    if (productType === BusinessProductType.COBROS) {
      const feeVal = overrides?.cobrosMonthlyFee ?? monthlyPrice;
      return {
        cobrosMonthlyFee:
          feeVal !== undefined
            ? new Prisma.Decimal(feeVal)
            : ((existingSub as any)?.cobrosMonthlyFee ?? null),
        ...(overrides?.cobrosVertical !== undefined
          ? { cobrosVertical: overrides.cobrosVertical }
          : {}),
        ...(overrides?.maxDevices !== undefined ? { maxDevices: overrides.maxDevices } : {}),
        ...(overrides?.offlineLoginEnabled !== undefined
          ? { offlineLoginEnabled: overrides.offlineLoginEnabled }
          : {}),
        ...(overrides?.maxOfflineDays !== undefined
          ? { maxOfflineDays: overrides.maxOfflineDays }
          : {}),
      };
    }
    if (productType === BusinessProductType.PREVENTA) {
      const feeVal =
        overrides?.preventaMonthlyFee !== undefined
          ? overrides.preventaMonthlyFee
          : monthlyPrice;
      return {
        preventaMonthlyFee:
          feeVal !== undefined
            ? new Prisma.Decimal(feeVal)
            : (existingSub?.preventaMonthlyFee ?? new Prisma.Decimal(30)),
        maxRouteSellers:
          overrides?.maxRouteSellers !== undefined
            ? overrides.maxRouteSellers
            : (existingSub?.maxRouteSellers ?? 4),
      };
    }
    if (productType === BusinessProductType.CARTERA_COBRO) {
      const feeVal =
        overrides?.carteraMonthlyFee ??
        overrides?.carteraCobroMonthlyFee ??
        monthlyPrice;
      return {
        carteraMonthlyFee:
          feeVal !== undefined
            ? new Prisma.Decimal(feeVal)
            : (existingSub?.carteraMonthlyFee ?? null),
      };
    }
    if (productType === BusinessProductType.CITAS) {
      const feeVal = overrides?.citasMonthlyFee ?? monthlyPrice;
      return {
        citasMonthlyFee:
          feeVal !== undefined
            ? new Prisma.Decimal(feeVal)
            : (existingSub?.citasMonthlyFee ?? null),
      };
    }
    if (productType === BusinessProductType.DELIVERY) {
      const feeVal = overrides?.deliveryMonthlyFee ?? monthlyPrice;
      return {
        deliveryMonthlyFee:
          feeVal !== undefined
            ? new Prisma.Decimal(feeVal)
            : (existingSub?.deliveryMonthlyFee ?? null),
      };
    }
    if (productType === BusinessProductType.POS) {
      const feeVal = overrides?.posMonthlyFee ?? monthlyPrice;
      return {
        posMonthlyFee:
          feeVal !== undefined
            ? new Prisma.Decimal(feeVal)
            : (existingSub?.posMonthlyFee ?? null),
      };
    }
    return {};
  }

  /**
   * 328a — Agrega un producto al negocio (con fecha propia OWN_PERIOD o junto con la membresía WITH_MEMBERSHIP).
   * - OWN_PERIOD: primer período desde startsAt hasta un mes después; día de cobro = día de startsAt.
   *   No toca la vigencia ni el día de cobro del negocio.
   * - WITH_MEMBERSHIP: se suma a la membresía vigente del negocio sin cambiar su fecha.
   * - Duplicado (ya activo): 409 PRODUCT_ALREADY_ACTIVE.
   */
  async addProduct(
    businessId: string,
    dto: AddProductDto,
    superAdminId: string,
  ) {
    const productType = dto.productType;
    if (!Object.values(BusinessProductType).includes(productType)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_PRODUCT_TYPE',
        message: 'Tipo de producto no válido.',
      });
    }

    const requestedBillingMode = normalizeProductBillingMode(dto.billingMode);
    const isTrialRequest = dto.trialDays !== undefined && dto.trialDays !== null;

    if (productType === BusinessProductType.POS && requestedBillingMode === 'OWN_PERIOD') {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_BILLING_MODE',
        message: 'POS siempre se cobra junto con la membresía del negocio.',
      });
    }

    if (isTrialRequest) {
      if (productType === BusinessProductType.POS) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'POS_TRIAL_NOT_SUPPORTED',
          message: 'El POS usa la prueba gratis general del negocio.',
        });
      }
      const days = Number(dto.trialDays);
      if (!Number.isInteger(days) || days < 1 || days > 30) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_TRIAL_DAYS',
          message: 'Los días de prueba deben estar entre 1 y 30.',
        });
      }
    }

    if (productType === BusinessProductType.PREVENTA && dto.maxRouteSellers !== undefined) {
      const sellers = Number(dto.maxRouteSellers);
      if (!Number.isInteger(sellers) || sellers < 1 || sellers > 4) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_MAX_ROUTE_SELLERS',
          message: 'El cupo de vendedores debe estar entre 1 y 4.',
        });
      }
    }

    if (dto.monthlyPrice !== undefined && Number(dto.monthlyPrice) < 0) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_MONTHLY_PRICE',
        message: 'La tarifa mensual no puede ser negativa.',
      });
    }

    const now = new Date();
    const nowParts = getManaguaDateParts(now);
    const todayStart = createManaguaDate(nowParts.year, nowParts.month, nowParts.day, 0, 0, 0, 0);

    let startDateDate = todayStart;
    if (dto.startsAt) {
      const parsed = parseManaguaDate(dto.startsAt);
      if (!parsed) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_START_DATE',
          message: 'La fecha de inicio no es válida (usá formato YYYY-MM-DD).',
        });
      }
      const p = getManaguaDateParts(parsed);
      startDateDate = createManaguaDate(p.year, p.month, p.day, 0, 0, 0, 0);
    }

    return this.runWithSerializableRetry(
      'addProduct',
      businessId,
      productType,
      async (tx) => {
        const business = await tx.business.findUnique({
          where: { id: businessId },
        });
        if (!business) {
          throw new NotFoundException({
            statusCode: 404,
            error: 'Not Found',
            code: 'BUSINESS_NOT_FOUND',
            message: 'Negocio no encontrado.',
          });
        }

        const isRiders = business.businessType === BusinessType.EMPRESA_RIDERS;
        if (isTrialRequest && productType === BusinessProductType.DELIVERY && isRiders) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'TRIAL_NOT_APPLICABLE',
            message: 'Delivery para empresas de riders no usa prueba gratis por período.',
          });
        }

        const existingSub = await tx.businessProductSubscription.findUnique({
          where: {
            businessId_productType: { businessId, productType },
          },
        });

        const isNonBillingBusiness = isNonBillingAccountType((business as any).accountType);

        // 331a (B4): Validar "una sola prueba por producto y negocio" antes de evaluar duplicado
        let forcedTrial = false;
        if (isTrialRequest) {
          const priorTrialMembership = await tx.membership.findFirst({
            where: {
              businessId,
              productType,
              type: MembershipType.TRIAL,
            },
            select: { id: true },
          });
          const trialAlreadyUsed = Boolean(
            (existingSub as any)?.trialUsedAt || priorTrialMembership,
          );
          if (trialAlreadyUsed) {
            if (!dto.force) {
              throw new ConflictException({
                statusCode: 409,
                error: 'Conflict',
                code: 'PRODUCT_TRIAL_ALREADY_USED',
                message: `El producto ${getProductDisplayName(productType)} ya usó su prueba gratis en este negocio.`,
              });
            }
            if (!dto.reason || !dto.reason.trim()) {
              throw new BadRequestException({
                statusCode: 400,
                error: 'Bad Request',
                code: 'FORCE_REASON_REQUIRED',
                message: 'Indicá un motivo para otorgar una nueva prueba gratis.',
              });
            }
            forcedTrial = true;
          }
        }

        const alreadyActivePaidOrRunning = isNonBillingBusiness
          ? isSubscriptionActiveForNonBilling(existingSub)
          : existingSub?.status === BusinessProductStatus.ACTIVE &&
            !(
              isTrialRequest &&
              forcedTrial &&
              (existingSub as any)?.isProductTrial
            );

        if (alreadyActivePaidOrRunning) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'PRODUCT_ALREADY_ACTIVE',
            message: `El producto ${getProductDisplayName(productType)} ya está activo en este negocio.`,
          });
        }

        const isMembershipProduct = productType !== BusinessProductType.DELIVERY || !isRiders;
        const effectiveBillingMode: 'WITH_MEMBERSHIP' | 'OWN_PERIOD' = isTrialRequest
          ? 'OWN_PERIOD'
          : requestedBillingMode;

        let ownPeriodData: {
          billingMode: 'WITH_MEMBERSHIP' | 'OWN_PERIOD';
          ownBillingAnchorDay: number | null;
          ownPeriodStart: Date | null;
          ownPeriodEnd: Date | null;
          isProductTrial: boolean;
          productTrialEndsAt: Date | null;
          postTrialBillingMode: string | null;
          trialUsedAt?: Date | null;
        };

        if (isTrialRequest) {
          const days = Number(dto.trialDays);
          const rawEnd = new Date(startDateDate.getTime() + days * 24 * 60 * 60 * 1000);
          const endParts = getManaguaDateParts(rawEnd);
          const trialEndDate = createManaguaDate(
            endParts.year,
            endParts.month,
            endParts.day,
            0,
            0,
            0,
            0,
          );
          ownPeriodData = {
            billingMode: 'OWN_PERIOD',
            ownBillingAnchorDay: null,
            ownPeriodStart: startDateDate,
            ownPeriodEnd: trialEndDate,
            isProductTrial: true,
            productTrialEndsAt: trialEndDate,
            postTrialBillingMode: requestedBillingMode,
            trialUsedAt: (existingSub as any)?.trialUsedAt ?? now,
          };
        } else if (requestedBillingMode === 'OWN_PERIOD') {
          const anchorDay = getManaguaDateParts(startDateDate).day;
          const endDateDate = calculateDueDate(startDateDate, anchorDay);
          ownPeriodData = {
            billingMode: 'OWN_PERIOD',
            ownBillingAnchorDay: anchorDay,
            ownPeriodStart: startDateDate,
            ownPeriodEnd: endDateDate,
            isProductTrial: false,
            productTrialEndsAt: null,
            postTrialBillingMode: null,
          };
        } else {
          if (isMembershipProduct && !isNonBillingBusiness) {
            const coverage = await resolveBusinessCoverage(tx, businessId, now);
            if (!coverage.isCovered) {
              throw new BadRequestException({
                statusCode: 400,
                error: 'Bad Request',
                code: 'NO_ACTIVE_MEMBERSHIP',
                message:
                  'El negocio no tiene una membresía vigente. Registrá primero el pago de la membresía o agregá el producto con su propia fecha de cobro.',
              });
            }
          }
          ownPeriodData = {
            billingMode: 'WITH_MEMBERSHIP',
            ownBillingAnchorDay: null,
            ownPeriodStart: null,
            ownPeriodEnd: null,
            isProductTrial: false,
            productTrialEndsAt: null,
            postTrialBillingMode: null,
          };
        }

        const feeAndQuotaData = this.buildFeeUpdatePayload(productType, dto.monthlyPrice, existingSub, {
          maxRouteSellers:
            productType === BusinessProductType.PREVENTA
              ? (dto.maxRouteSellers ?? (existingSub as any)?.maxRouteSellers ?? 4)
              : undefined,
          cobrosMonthlyFee:
            productType === BusinessProductType.COBROS ? dto.cobrosMonthlyFee : undefined,
          cobrosVertical:
            productType === BusinessProductType.COBROS ? dto.cobrosVertical : undefined,
          maxDevices: productType === BusinessProductType.COBROS ? dto.maxDevices : undefined,
          offlineLoginEnabled:
            productType === BusinessProductType.COBROS ? dto.offlineLoginEnabled : undefined,
          maxOfflineDays:
            productType === BusinessProductType.COBROS ? dto.maxOfflineDays : undefined,
        });

        const preservedFirstActivatedAt =
          (existingSub as any)?.firstActivatedAt ?? existingSub?.activatedAt ?? now;
        const preservedActivatedAt = existingSub?.activatedAt ?? now;

        const upsertedSub = await tx.businessProductSubscription.upsert({
          where: {
            businessId_productType: { businessId, productType },
          },
          update: {
            status: BusinessProductStatus.ACTIVE,
            firstActivatedAt: preservedFirstActivatedAt,
            activatedAt: preservedActivatedAt,
            activatedBy: existingSub?.activatedBy ?? superAdminId,
            deactivatedAt: null,
            deactivatedBy: null,
            autoRenew: true,
            renewalCanceledAt: null,
            ...ownPeriodData,
            ...feeAndQuotaData,
          },
          create: {
            businessId,
            productType,
            status: BusinessProductStatus.ACTIVE,
            firstActivatedAt: now,
            activatedAt: now,
            activatedBy: superAdminId,
            deactivatedAt: null,
            deactivatedBy: null,
            autoRenew: true,
            renewalCanceledAt: null,
            ...ownPeriodData,
            ...feeAndQuotaData,
          },
        });

        // 331a (B1): Si es prueba gratis por producto, registrar membresía TRIAL de ese producto (monto 0, no ingreso)
        let trialMembershipId: string | null = null;
        if (isTrialRequest && ownPeriodData.ownPeriodStart && ownPeriodData.productTrialEndsAt) {
          const trialMem = await tx.membership.create({
            data: {
              businessId,
              productType,
              type: MembershipType.TRIAL,
              startDate: ownPeriodData.ownPeriodStart,
              endDate: ownPeriodData.productTrialEndsAt,
              amount: new Prisma.Decimal(0),
              currency: 'USD',
              paymentMethod: PaymentMethod.OTRO,
              paidAt: null,
              notes:
                dto.reason?.trim() ||
                `Prueba gratis de ${getProductDisplayName(productType)} (${dto.trialDays} días)`,
              status: MembershipStatus.ACTIVE,
              createdBy: superAdminId,
              paymentProducts: {
                create: [
                  {
                    businessProductSubscriptionId: upsertedSub.id,
                    amountAttributed: new Prisma.Decimal(0),
                  },
                ],
              },
            },
            select: { id: true },
          });
          trialMembershipId = trialMem.id;
        }

        // Si se suma a la membresía del negocio (WITH_MEMBERSHIP y no es prueba), enlazarlo a la membresía vigente
        // sin modificar su monto, fechas ni día de cobro del negocio.
        if (
          !isTrialRequest &&
          requestedBillingMode === 'WITH_MEMBERSHIP' &&
          isMembershipProduct &&
          !isNonBillingBusiness
        ) {
          const activeBusinessMembership = await tx.membership.findFirst({
            where: {
              businessId,
              productType: null,
              status: MembershipStatus.ACTIVE,
            },
            orderBy: { endDate: 'desc' },
            select: { id: true },
          });

          if (activeBusinessMembership) {
            await tx.membershipPaymentProduct.upsert({
              where: {
                membershipPaymentId_businessProductSubscriptionId: {
                  membershipPaymentId: activeBusinessMembership.id,
                  businessProductSubscriptionId: upsertedSub.id,
                },
              },
              create: {
                membershipPaymentId: activeBusinessMembership.id,
                businessProductSubscriptionId: upsertedSub.id,
                amountAttributed: new Prisma.Decimal(0),
              },
              update: {},
            });
          }
        }

        if (productType === BusinessProductType.PREVENTA) {
          await tx.posPreventaSettings.upsert({
            where: { businessId },
            create: { businessId },
            update: {},
          });
        }

        const effectiveMonthlyPrice = getProductMonthlyFee(upsertedSub);
        await tx.businessProductAuditLog.create({
          data: {
            businessId,
            productType,
            action: BusinessProductAction.ACTIVATED,
            performedBy: superAdminId,
            reason:
              dto.reason?.trim() ||
              (isTrialRequest
                ? `Prueba gratis de ${dto.trialDays} días para ${getProductDisplayName(productType)}`
                : requestedBillingMode === 'OWN_PERIOD'
                  ? 'Producto agregado con su propia fecha de cobro'
                  : 'Producto agregado junto con la membresía del negocio'),
            metadata: {
              event: isTrialRequest ? 'PRODUCT_TRIAL_STARTED' : 'PRODUCT_ADDED',
              billingMode: effectiveBillingMode,
              postTrialBillingMode: ownPeriodData.postTrialBillingMode,
              isTrial: isTrialRequest,
              trialDays: isTrialRequest ? Number(dto.trialDays) : null,
              trialEndsAt: ownPeriodData.productTrialEndsAt
                ? toManaguaDateString(ownPeriodData.productTrialEndsAt)
                : null,
              trialMembershipId,
              forcedTrial,
              monthlyPrice: effectiveMonthlyPrice,
              maxRouteSellers:
                productType === BusinessProductType.PREVENTA
                  ? (upsertedSub as any).maxRouteSellers ?? 4
                  : undefined,
              ownBillingAnchorDay: ownPeriodData.ownBillingAnchorDay,
              ownPeriodStart: ownPeriodData.ownPeriodStart
                ? toManaguaDateString(ownPeriodData.ownPeriodStart)
                : null,
              ownPeriodEnd: ownPeriodData.ownPeriodEnd
                ? toManaguaDateString(ownPeriodData.ownPeriodEnd)
                : null,
            },
          },
        });

        await this.syncLegacyBusinessFields(tx, businessId, productType, true);

        const productBilling =
          effectiveBillingMode === 'OWN_PERIOD'
            ? computeOwnPeriodProductBilling(upsertedSub, now)
            : null;

        this.logger.log(
          `[BusinessProductsService] [addProduct] businessId=${businessId} productType=${productType} billingMode=${effectiveBillingMode} isTrial=${isTrialRequest} forced=${forcedTrial} by=${superAdminId} result=OK`,
        );

        return {
          status: 'ACTIVE',
          billingMode: effectiveBillingMode,
          isTrial: isTrialRequest,
          trialEndsAt: productBilling?.trialEndsAt ?? null,
          trialDaysLeft: productBilling?.trialDaysLeft ?? null,
          postTrialBillingMode: ownPeriodData.postTrialBillingMode,
          message: isTrialRequest
            ? `Prueba gratis de ${getProductDisplayName(productType)} activada por ${dto.trialDays} días.`
            : `Producto ${getProductDisplayName(productType)} agregado correctamente.`,
          subscription: {
            ...upsertedSub,
            firstActivatedAt: (upsertedSub as any).firstActivatedAt ?? upsertedSub.activatedAt,
            monthlyPrice: effectiveMonthlyPrice,
            preventaMonthlyFee:
              (upsertedSub as any).preventaMonthlyFee != null
                ? Number((upsertedSub as any).preventaMonthlyFee)
                : null,
            ownPeriodStart: ownPeriodData.ownPeriodStart
              ? toManaguaDateString(ownPeriodData.ownPeriodStart)
              : null,
            ownPeriodEnd: ownPeriodData.ownPeriodEnd
              ? toManaguaDateString(ownPeriodData.ownPeriodEnd)
              : null,
            trialEndsAt: productBilling?.trialEndsAt ?? null,
            trialDaysLeft: productBilling?.trialDaysLeft ?? null,
          },
          billing: productBilling,
        };
      },
    );
  }

  /**
   * 328a — Actualiza tarifa o cupo de vendedores de un producto, respetando OWN_PERIOD y dejando auditoría.
   */
  async updateProductConfig(
    businessId: string,
    productType: BusinessProductType,
    dto: UpdateProductConfigDto,
    superAdminId: string,
  ) {
    if (!Object.values(BusinessProductType).includes(productType)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_PRODUCT_TYPE',
        message: 'Tipo de producto no válido.',
      });
    }

    if (productType === BusinessProductType.PREVENTA && dto.maxRouteSellers !== undefined) {
      const sellers = Number(dto.maxRouteSellers);
      if (!Number.isInteger(sellers) || sellers < 1 || sellers > 4) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_MAX_ROUTE_SELLERS',
          message: 'El cupo de vendedores debe estar entre 1 y 4.',
        });
      }
    }

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true },
    });
    if (!business) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'BUSINESS_NOT_FOUND',
        message: 'Negocio no encontrado.',
      });
    }

    const existingSub = await this.prisma.businessProductSubscription.findUnique({
      where: { businessId_productType: { businessId, productType } },
    });
    if (!existingSub) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'PRODUCT_NOT_FOUND',
        message: `El producto ${getProductDisplayName(productType)} no está agregado en este negocio.`,
      });
    }

    const feeAndQuotaData = this.buildFeeUpdatePayload(productType, dto.monthlyPrice, existingSub, {
      deliveryMonthlyFee: dto.deliveryMonthlyFee,
      carteraMonthlyFee: dto.carteraMonthlyFee,
      citasMonthlyFee: dto.citasMonthlyFee,
      preventaMonthlyFee: dto.preventaMonthlyFee,
      maxRouteSellers:
        productType === BusinessProductType.PREVENTA ? dto.maxRouteSellers : undefined,
      cobrosMonthlyFee:
        productType === BusinessProductType.COBROS ? dto.cobrosMonthlyFee : undefined,
      cobrosVertical:
        productType === BusinessProductType.COBROS ? dto.cobrosVertical : undefined,
      maxDevices: productType === BusinessProductType.COBROS ? dto.maxDevices : undefined,
      offlineLoginEnabled:
        productType === BusinessProductType.COBROS ? dto.offlineLoginEnabled : undefined,
      maxOfflineDays:
        productType === BusinessProductType.COBROS ? dto.maxOfflineDays : undefined,
    });

    const previousMonthlyFee = getProductMonthlyFee(existingSub);
    const previousMaxRouteSellers = (existingSub as any).maxRouteSellers ?? null;

    const updatedSub = await this.prisma.businessProductSubscription.update({
      where: { id: existingSub.id },
      data: feeAndQuotaData,
    });

    const newMonthlyFee = getProductMonthlyFee(updatedSub);
    const newMaxRouteSellers = (updatedSub as any).maxRouteSellers ?? null;

    await this.prisma.businessProductAuditLog.create({
      data: {
        businessId,
        productType,
        action: BusinessProductAction.CONFIG_UPDATED,
        performedBy: superAdminId,
        reason: dto.reason || 'Actualización de tarifa o cupo del producto',
        metadata: {
          billingMode: normalizeProductBillingMode((updatedSub as any).billingMode),
          previousConfig: {
            monthlyPrice: previousMonthlyFee,
            maxRouteSellers: previousMaxRouteSellers,
          },
          newConfig: {
            monthlyPrice: newMonthlyFee,
            maxRouteSellers: newMaxRouteSellers,
          },
        },
      },
    });

    const now = new Date();
    const billingMode = normalizeProductBillingMode((updatedSub as any).billingMode);

    return {
      status: updatedSub.status,
      billingMode,
      message: `Configuración de ${getProductDisplayName(productType)} actualizada.`,
      subscription: {
        ...updatedSub,
        monthlyPrice: newMonthlyFee,
        ownPeriodStart: (updatedSub as any).ownPeriodStart
          ? toManaguaDateString(new Date((updatedSub as any).ownPeriodStart))
          : null,
        ownPeriodEnd: (updatedSub as any).ownPeriodEnd
          ? toManaguaDateString(new Date((updatedSub as any).ownPeriodEnd))
          : null,
      },
      billing:
        billingMode === 'OWN_PERIOD'
          ? computeOwnPeriodProductBilling(updatedSub, now)
          : null,
    };
  }

  async activateProduct(
    businessId: string,
    productType: BusinessProductType,
    dto: ActivateProductDto,
    superAdminId: string,
  ) {
    // 328a: Si se envía modo de cobro, startsAt o monthlyPrice, usar el flujo unificado addProduct
    if (
      dto.billingMode !== undefined ||
      dto.startsAt !== undefined ||
      dto.monthlyPrice !== undefined
    ) {
      const resolvedMonthlyPrice =
        dto.monthlyPrice ??
        (productType === BusinessProductType.PREVENTA
          ? dto.preventaMonthlyFee
          : productType === BusinessProductType.CARTERA_COBRO
          ? (dto.carteraMonthlyFee ?? dto.carteraCobroMonthlyFee)
          : productType === BusinessProductType.CITAS
          ? dto.citasMonthlyFee
          : productType === BusinessProductType.COBROS
          ? dto.cobrosMonthlyFee
          : productType === BusinessProductType.DELIVERY
          ? dto.deliveryMonthlyFee
          : dto.posMonthlyFee);

      return this.addProduct(
        businessId,
        {
          productType,
          monthlyPrice: resolvedMonthlyPrice,
          maxRouteSellers: dto.maxRouteSellers,
          billingMode: dto.billingMode,
          startsAt: dto.startsAt,
          reason: dto.reason,
          cobrosVertical: dto.cobrosVertical,
          cobrosMonthlyFee: dto.cobrosMonthlyFee,
          maxDevices: dto.maxDevices,
          offlineLoginEnabled: dto.offlineLoginEnabled,
          maxOfflineDays: dto.maxOfflineDays,
        },
        superAdminId,
      );
    }

    return this.runWithSerializableRetry(
      'activate',
      businessId,
      productType,
      async (tx) => {
        const business = await tx.business.findUnique({
          where: { id: businessId },
        });
        if (!business) {
          throw new NotFoundException(`Negocio con ID "${businessId}" no encontrado`);
        }

        const existingSub = await tx.businessProductSubscription.findUnique({
          where: {
            businessId_productType: { businessId, productType },
          },
        });

        const isRiders = business.businessType === BusinessType.EMPRESA_RIDERS;
        const isMembershipProduct = productType !== BusinessProductType.DELIVERY || !isRiders;
        const isNonBillingBusiness = isNonBillingAccountType((business as any).accountType);

        if (isMembershipProduct && !isNonBillingBusiness) {
          const now = new Date();
          const hasDirectCoverage = await tx.membershipPaymentProduct.findFirst({
            where: {
              membershipPayment: {
                businessId,
                productType: null,
                status: MembershipStatus.ACTIVE,
                startDate: { lte: now },
                endDate: { gte: now },
              },
              businessProductSubscription: {
                businessId,
                productType,
              },
            },
            select: { id: true },
          });

          if (!hasDirectCoverage) {
            const coverage = await resolveBusinessCoverage(tx, businessId, now);
            if (!coverage.isCovered) {
              throw new BadRequestException({
                statusCode: 400,
                error: 'Bad Request',
                code: 'NO_ACTIVE_MEMBERSHIP',
                message: `El producto ${productType} requiere un pago de membresía vigente para activarse. Por favor registre un nuevo pago en el módulo de Membresías.`,
              });
            }
          }
        }

        const isAlreadyActive = existingSub?.status === BusinessProductStatus.ACTIVE;

        const deliveryConfig =
          productType === BusinessProductType.DELIVERY
            ? {
                commissionRate:
                  dto.commissionRate !== undefined
                    ? new Prisma.Decimal(dto.commissionRate)
                    : (existingSub?.commissionRate ?? new Prisma.Decimal(business.commissionRate)),
                altCommissionRate:
                  dto.altCommissionRate !== undefined
                    ? new Prisma.Decimal(dto.altCommissionRate)
                    : (existingSub?.altCommissionRate ??
                      new Prisma.Decimal(business.altCommissionRate)),
                altCommissionDistanceKm:
                  dto.altCommissionDistanceKm !== undefined
                    ? new Prisma.Decimal(dto.altCommissionDistanceKm)
                    : (existingSub?.altCommissionDistanceKm ??
                      new Prisma.Decimal(business.altCommissionDistanceKm)),
                dispatchTimeoutMin:
                  dto.dispatchTimeoutMin !== undefined
                    ? dto.dispatchTimeoutMin
                    : (existingSub?.dispatchTimeoutMin ?? business.dispatchTimeoutMin),
                deliveryMonthlyFee:
                  dto.deliveryMonthlyFee !== undefined
                    ? (dto.deliveryMonthlyFee !== null ? new Prisma.Decimal(dto.deliveryMonthlyFee) : null)
                    : (existingSub?.deliveryMonthlyFee ?? null),
              }
            : {};

        const posConfig =
          productType === BusinessProductType.POS
            ? {
                posVertical:
                  dto.posVertical !== undefined
                    ? dto.posVertical
                    : (existingSub?.posVertical ?? business.posVertical),
                posMonthlyFee:
                  dto.posMonthlyFee !== undefined
                    ? new Prisma.Decimal(dto.posMonthlyFee)
                    : (existingSub?.posMonthlyFee ?? null),
              }
            : {};

        const carteraFee =
          dto.carteraMonthlyFee !== undefined
            ? dto.carteraMonthlyFee
            : dto.carteraCobroMonthlyFee;
        const carteraConfig =
          productType === BusinessProductType.CARTERA_COBRO
            ? {
                carteraMonthlyFee:
                  carteraFee !== undefined
                    ? new Prisma.Decimal(carteraFee)
                    : (existingSub?.carteraMonthlyFee ?? null),
              }
            : {};

        const citasConfig =
          productType === BusinessProductType.CITAS
            ? {
                citasMonthlyFee:
                  dto.citasMonthlyFee !== undefined
                    ? new Prisma.Decimal(dto.citasMonthlyFee)
                    : ((existingSub as any)?.citasMonthlyFee ?? null),
              }
            : {};

        const preventaConfig =
          productType === BusinessProductType.PREVENTA
            ? {
                preventaMonthlyFee:
                  dto.preventaMonthlyFee !== undefined
                    ? new Prisma.Decimal(dto.preventaMonthlyFee)
                    : ((existingSub as any)?.preventaMonthlyFee ?? new Prisma.Decimal(30)),
                maxRouteSellers:
                  dto.maxRouteSellers !== undefined
                    ? dto.maxRouteSellers
                    : ((existingSub as any)?.maxRouteSellers ?? 4),
              }
            : {};

        const cobrosConfig =
          productType === BusinessProductType.COBROS
            ? {
                cobrosVertical:
                  dto.cobrosVertical !== undefined
                    ? dto.cobrosVertical
                    : ((existingSub as any)?.cobrosVertical ?? null),
                cobrosMonthlyFee:
                  dto.cobrosMonthlyFee !== undefined
                    ? new Prisma.Decimal(dto.cobrosMonthlyFee)
                    : ((existingSub as any)?.cobrosMonthlyFee ?? null),
                ...(dto.maxDevices !== undefined ? { maxDevices: dto.maxDevices } : {}),
                ...(dto.offlineLoginEnabled !== undefined
                  ? { offlineLoginEnabled: dto.offlineLoginEnabled }
                  : {}),
                ...(dto.maxOfflineDays !== undefined
                  ? { maxOfflineDays: dto.maxOfflineDays }
                  : {}),
              }
            : {};

        if (isAlreadyActive) {

          const updatedSub = await tx.businessProductSubscription.update({
            where: { id: existingSub.id },
            data: {
              ...deliveryConfig,
              ...posConfig,
              ...carteraConfig,
              ...citasConfig,
              ...preventaConfig,
              ...cobrosConfig,
            },
          });

          if (productType === BusinessProductType.PREVENTA) {
            await tx.posPreventaSettings.upsert({
              where: { businessId },
              create: { businessId },
              update: {},
            });
          }

          await tx.businessProductAuditLog.create({
            data: {
              businessId,
              productType,
              action: BusinessProductAction.CONFIG_UPDATED,
              performedBy: superAdminId,
              reason: dto.reason || 'Actualización de configuración en producto activo',
              metadata: {
                previousConfig: {
                  commissionRate: existingSub.commissionRate
                    ? Number(existingSub.commissionRate)
                    : null,
                  deliveryMonthlyFee: existingSub.deliveryMonthlyFee
                    ? Number(existingSub.deliveryMonthlyFee)
                    : null,
                  posVertical: existingSub.posVertical,
                  posMonthlyFee: existingSub.posMonthlyFee
                    ? Number(existingSub.posMonthlyFee)
                    : null,
                  carteraMonthlyFee: existingSub.carteraMonthlyFee
                    ? Number(existingSub.carteraMonthlyFee)
                    : null,
                  citasMonthlyFee: (existingSub as any).citasMonthlyFee
                    ? Number((existingSub as any).citasMonthlyFee)
                    : null,
                  preventaMonthlyFee: (existingSub as any).preventaMonthlyFee != null
                    ? Number((existingSub as any).preventaMonthlyFee)
                    : null,
                  maxRouteSellers: (existingSub as any).maxRouteSellers ?? null,
                },
                newConfig: {
                  ...dto,
                },
              },
            },
          });

          await this.syncLegacyBusinessFields(tx, businessId, productType, true, dto);

          this.logger.log(
            `[BusinessProductsService] [activate] businessId=${businessId} productType=${productType} by=${superAdminId} result=IDEMPOTENT`,
          );

          return {
            status: 'ACTIVE',
            isIdempotent: true,
            message: `El producto ${productType} ya estaba activo. Configuración confirmada y actualizada.`,
            subscription: updatedSub,
          };
        }

        const activationTime = new Date();
        const upsertedSub = await tx.businessProductSubscription.upsert({
          where: {
            businessId_productType: { businessId, productType },
          },
          update: {
            status: BusinessProductStatus.ACTIVE,
            firstActivatedAt:
              (existingSub as any)?.firstActivatedAt ??
              existingSub?.activatedAt ??
              activationTime,
            activatedAt: existingSub?.activatedAt ?? activationTime,
            activatedBy: existingSub?.activatedBy ?? superAdminId,
            deactivatedAt: null,
            deactivatedBy: null,
            ...deliveryConfig,
            ...posConfig,
            ...carteraConfig,
            ...citasConfig,
            ...preventaConfig,
            ...cobrosConfig,
          },
          create: {
            businessId,
            productType,
            status: BusinessProductStatus.ACTIVE,
            firstActivatedAt: activationTime,
            activatedAt: activationTime,
            activatedBy: superAdminId,
            deactivatedAt: null,
            deactivatedBy: null,
            ...deliveryConfig,
            ...posConfig,
            ...carteraConfig,
            ...citasConfig,
            ...preventaConfig,
            ...cobrosConfig,
          },
        });

        if (isMembershipProduct && !isNonBillingBusiness) {
          const activeBusinessMembership = await tx.membership.findFirst({
            where: {
              businessId,
              productType: null,
              status: MembershipStatus.ACTIVE,
            },
            orderBy: { endDate: 'desc' },
            select: { id: true },
          });
          if (activeBusinessMembership) {
            await tx.membershipPaymentProduct.upsert({
              where: {
                membershipPaymentId_businessProductSubscriptionId: {
                  membershipPaymentId: activeBusinessMembership.id,
                  businessProductSubscriptionId: upsertedSub.id,
                },
              },
              create: {
                membershipPaymentId: activeBusinessMembership.id,
                businessProductSubscriptionId: upsertedSub.id,
                amountAttributed: new Prisma.Decimal(0),
              },
              update: {},
            });
          }
        }

        if (productType === BusinessProductType.PREVENTA) {
          await tx.posPreventaSettings.upsert({
            where: { businessId },
            create: { businessId },
            update: {},
          });
        }

        await tx.businessProductAuditLog.create({
          data: {
            businessId,
            productType,
            action: BusinessProductAction.ACTIVATED,
            performedBy: superAdminId,
            reason: dto.reason || 'Activación de producto',
            metadata: {
              config: {
                ...dto,
              },
            },
          },
        });

        await this.syncLegacyBusinessFields(tx, businessId, productType, true, dto);

        this.logger.log(
          `[BusinessProductsService] [activate] businessId=${businessId} productType=${productType} by=${superAdminId} result=OK`,
        );

        return {
          status: 'ACTIVE',
          isIdempotent: false,
          message: `Producto ${productType} activado exitosamente`,
          subscription: upsertedSub,
        };
      },
    );
  }


  async cancelRenewal(
    businessId: string,
    productType: BusinessProductType,
    dto: CancelRenewalDto,
    superAdminId: string,
  ) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true, businessType: true },
    });

    if (!business) {
      throw new NotFoundException(`Negocio con ID "${businessId}" no encontrado`);
    }

    if (!this.isMembershipProduct(productType, business.businessType)) {
      throw new BadRequestException(
        `La cancelación de renovación solo aplica a productos de membresía. ${productType} no requiere renovación periódica.`,
      );
    }

    const sub = await this.prisma.businessProductSubscription.findUnique({
      where: { businessId_productType: { businessId, productType } },
    });

    const now = new Date();
    const currentlyActive = await this.isActive(businessId, productType, now);

    if (!sub || sub.status !== BusinessProductStatus.ACTIVE || !currentlyActive) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'PRODUCT_NOT_ACTIVE',
        message: `El producto ${productType} no se encuentra actualmente activo con vigencia para cancelar su renovación.`,
      });
    }

    const updatedSub = await this.prisma.businessProductSubscription.update({
      where: { id: sub.id },
      data: {
        autoRenew: false,
        renewalCanceledAt: now,
      },
    });

    await this.prisma.businessProductAuditLog.create({
      data: {
        businessId,
        productType,
        action: BusinessProductAction.RENEWAL_CANCELED,
        performedBy: superAdminId,
        reason: dto.reason || 'Cancelación de renovación programada al término del período actual',
        metadata: {
          autoRenew: false,
          renewalCanceledAt: now,
        },
      },
    });

    this.logger.log(
      `[BusinessProductsService] [cancelRenewal] OK businessId=${businessId} productType=${productType} by=${superAdminId}`,
    );

    return {
      status: 'ACTIVE',
      autoRenew: false,
      renewalCanceledAt: now,
      message: `Renovación cancelada para ${productType}. El producto permanecerá activo hasta el fin del período actual.`,
      subscription: updatedSub,
    };
  }

  async deactivateNow(
    businessId: string,
    productType: BusinessProductType,
    dto: DeactivateNowProductDto,
    superAdminId: string,
  ) {
    if (!dto.reason || !dto.reason.trim()) {
      throw new BadRequestException('El motivo de la desactivación inmediata es obligatorio.');
    }

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
    });

    if (!business) {
      throw new NotFoundException(`Negocio con ID "${businessId}" no encontrado`);
    }

    const sub = await this.prisma.businessProductSubscription.findUnique({
      where: { businessId_productType: { businessId, productType } },
    });

    const subIsEffectivelyActive = isNonBillingAccountType((business as any).accountType)
      ? isSubscriptionActiveForNonBilling(sub)
      : sub?.status === BusinessProductStatus.ACTIVE;

    if (!sub || !subIsEffectivelyActive) {
      throw new BadRequestException(`El producto ${productType} ya se encuentra inactivo.`);
    }

    const now = new Date();
    const deactivatedSub = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.businessProductSubscription.update({
        where: { id: sub.id },
        data: {
          status: BusinessProductStatus.INACTIVE,
          deactivatedAt: now,
          deactivatedBy: superAdminId,
          autoRenew: false,
        },
      });

        await tx.businessProductAuditLog.create({
        data: {
          businessId,
          productType,
          action: BusinessProductAction.DEACTIVATED,
          performedBy: superAdminId,
          reason: dto.reason.trim(),
          metadata: {
            immediateCut: true,
            deactivatedAt: now,
            billingMode: normalizeProductBillingMode((sub as any).billingMode),
          },
        },
      });

      await this.syncLegacyBusinessFields(tx, businessId, productType, false);

      return updated;
    });

    this.logger.warn(
      `[BusinessProductsService] [deactivateNow] CORTE INMEDIATO businessId=${businessId} productType=${productType} by=${superAdminId} reason="${dto.reason}"`,
    );

    // 300b (#11 CUENTA_DISPOSITIVO): aviso después del commit, sin bloquear
    try {
      const todayManagua = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
      void Promise.resolve(
        this.pushService.sendFireAndForget({
          businessId,
          roles: [UserRole.ENCARGADO, UserRole.SUPERADMIN],
          category: PushCategory.CUENTA_DISPOSITIVO,
          title: 'Módulo suspendido',
          body: `El módulo ${productType} fue suspendido. Contactá a NEXOL para más información.`,
          data: {
            category: PushCategory.CUENTA_DISPOSITIVO,
            screen: 'subscription',
            id: productType,
          },
          dedupeKey: `module_suspended:${businessId}:${productType}:${todayManagua}`,
          dedupeWindowMinutes: 1440,
        }),
      ).catch(() => {});
    } catch {}

    return {
      status: 'INACTIVE',
      message: `Producto ${productType} desactivado de forma inmediata.`,
      subscription: deactivatedSub,
    };
  }

  async deactivateProduct(
    businessId: string,
    productType: BusinessProductType,
    dto: DeactivateProductDto,
    force: boolean,
    superAdminId: string,
  ) {
    const res = await this.runWithSerializableRetry(
      'deactivate',
      businessId,
      productType,
      async (tx) => {
        const business = await tx.business.findUnique({
          where: { id: businessId },
        });
        if (!business) {
          throw new NotFoundException(`Negocio con ID "${businessId}" no encontrado`);
        }

        const existingSub = await tx.businessProductSubscription.findUnique({
          where: {
            businessId_productType: { businessId, productType },
          },
        });

        const existingIsEffectivelyActive = isNonBillingAccountType((business as any).accountType)
          ? isSubscriptionActiveForNonBilling(existingSub)
          : existingSub?.status === BusinessProductStatus.ACTIVE;

        if (!existingSub || !existingIsEffectivelyActive) {
          return {
            status: 'INACTIVE',
            isIdempotent: true,
            message: `El producto ${productType} ya se encuentra inactivo`,
            subscription: existingSub,
          };
        }

        let hasPendingOperations = false;
        const details: any = { productType };

        if (productType === BusinessProductType.DELIVERY) {
          const activeOrdersCount = await tx.order.count({
            where: {
              businessId,
              status: { in: ACTIVE_ORDER_STATUSES },
            },
          });

          const activeDispatchesCount = await tx.orderDispatch.count({
            where: {
              order: { businessId },
              status: DispatchStatus.SENT,
              timeoutAt: { gt: new Date() },
            },
          });

          details.activeOrders = activeOrdersCount;
          details.activeDispatches = activeDispatchesCount;

          if (activeOrdersCount > 0 || activeDispatchesCount > 0) {
            hasPendingOperations = true;
          }
        } else if (productType === BusinessProductType.POS) {
          const openCashRegistersCount = await tx.cashRegister.count({
            where: {
              businessId,
              status: CashStatus.OPEN,
            },
          });

          details.openCashRegisters = openCashRegistersCount;

          if (openCashRegistersCount > 0) {
            hasPendingOperations = true;
          }
        } else if (productType === BusinessProductType.CARTERA_COBRO) {
          const pendingCreditAccountsCount = await tx.creditAccount.count({
            where: {
              businessId,
              status: { notIn: [CreditAccountStatus.PAID, CreditAccountStatus.CANCELLED] },
            },
          });

          details.pendingCreditAccounts = pendingCreditAccountsCount;

          if (pendingCreditAccountsCount > 0) {
            hasPendingOperations = true;
          }
        } else if (productType === BusinessProductType.CITAS) {
          const pendingAppointmentsCount = await (tx as any).appointment.count({
            where: {
              businessId,
              status: { in: ['PENDING', 'CONFIRMED'] },
              scheduledAt: { gte: new Date() },
            },
          });

          details.pendingAppointments = pendingAppointmentsCount;

          if (pendingAppointmentsCount > 0) {
            hasPendingOperations = true;
          }
        }

        if (hasPendingOperations && !force) {
          const reasonMsg =
            productType === BusinessProductType.DELIVERY
              ? `${details.activeOrders} pedidos activos, ${details.activeDispatches} despachos en curso`
              : productType === BusinessProductType.POS
              ? `${details.openCashRegisters} caja(s) registradora(s) abierta(s)`
              : productType === BusinessProductType.CARTERA_COBRO
              ? `${details.pendingCreditAccounts} cuenta(s) por cobrar pendiente(s)`
              : `${details.pendingAppointments} cita(s) pendiente(s) o confirmada(s) futuras`;

          await this.prisma.businessProductAuditLog.create({
            data: {
              businessId,
              productType,
              action: BusinessProductAction.DEACTIVATION_BLOCKED,
              performedBy: superAdminId,
              reason: dto.reason || 'Desactivación bloqueada por operaciones en curso',
              metadata: details,
            },
          });

          this.logger.warn(
            `[BusinessProductsService] [deactivate] BLOCKED businessId=${businessId} productType=${productType} reason="${reasonMsg}"`,
          );

          throw new ConflictException({
            statusCode: 409,
            message: `No se puede desactivar ${productType} porque tiene operaciones en curso (${reasonMsg}). Requiere confirmación con ?force=true`,
            error: 'Conflict',
            details,
          });
        }

        if (hasPendingOperations && force) {
          const deactivatedSub = await tx.businessProductSubscription.update({
            where: { id: existingSub.id },
            data: {
              status: BusinessProductStatus.INACTIVE,
              deactivatedAt: new Date(),
              deactivatedBy: superAdminId,
            },
          });

          await tx.businessProductAuditLog.create({
            data: {
              businessId,
              productType,
              action: BusinessProductAction.DEACTIVATION_FORCED,
              performedBy: superAdminId,
              reason: dto.reason || 'Desactivación forzada por SuperAdmin',
              metadata: {
                forcedWithPendingOperations: true,
                ...details,
              },
            },
          });

          await this.syncLegacyBusinessFields(tx, businessId, productType, false);

          this.logger.warn(
            `[BusinessProductsService] [deactivate] FORCED businessId=${businessId} productType=${productType} by=${superAdminId} details="${JSON.stringify(details)}"`,
          );

          return {
            status: 'INACTIVE',
            forced: true,
            message: `Producto ${productType} desactivado de forma forzada por SuperAdmin.`,
            warning:
              productType === BusinessProductType.DELIVERY
                ? 'Los pedidos en curso continuarán normalmente su entrega, pero no se podrán crear nuevos pedidos.'
                : productType === BusinessProductType.POS
                ? 'Las cajas registradoras abiertas no fueron cerradas automáticamente y deberán cerrarse de forma manual.'
                : 'Existen cuentas por cobrar pendientes que no han sido liquidadas.',
            details,
            subscription: deactivatedSub,
          };
        }

        const deactivatedSub = await tx.businessProductSubscription.update({
          where: { id: existingSub.id },
          data: {
            status: BusinessProductStatus.INACTIVE,
            deactivatedAt: new Date(),
            deactivatedBy: superAdminId,
          },
        });

        await tx.businessProductAuditLog.create({
          data: {
            businessId,
            productType,
            action: BusinessProductAction.DEACTIVATED,
            performedBy: superAdminId,
            reason: dto.reason || 'Desactivación estándar de producto',
            metadata: {
              ...details,
              billingMode: normalizeProductBillingMode((existingSub as any).billingMode),
            },
          },
        });

        await this.syncLegacyBusinessFields(tx, businessId, productType, false);

        this.logger.log(
          `[BusinessProductsService] [deactivate] OK businessId=${businessId} productType=${productType} by=${superAdminId}`,
        );

        return {
          status: 'INACTIVE',
          forced: false,
          message: `Producto ${productType} desactivado exitosamente`,
          subscription: deactivatedSub,
        };
      },
    );

    // 300b (#11 CUENTA_DISPOSITIVO): aviso después del commit, sin bloquear
    if (res?.status === 'INACTIVE') {
      try {
        const todayManagua = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
        void Promise.resolve(
          this.pushService.sendFireAndForget({
            businessId,
            roles: [UserRole.ENCARGADO, UserRole.SUPERADMIN],
            category: PushCategory.CUENTA_DISPOSITIVO,
            title: 'Módulo suspendido',
            body: `El módulo ${productType} fue suspendido. Contactá a NEXOL para más información.`,
            data: {
              category: PushCategory.CUENTA_DISPOSITIVO,
              screen: 'subscription',
              id: productType,
            },
            dedupeKey: `module_suspended:${businessId}:${productType}:${todayManagua}`,
            dedupeWindowMinutes: 1440,
          }),
        ).catch(() => {});
      } catch {}
    }

    return res;
  }

  private async runWithSerializableRetry<T>(
    operationName: string,
    businessId: string,
    productType: BusinessProductType,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T> {
    const maxRetries = 3;
    const backoffs = [100, 300, 600];

    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        return await this.prisma.$transaction(fn, {
          isolationLevel: Prisma.TransactionIsolationLevel.Serializable,
        });
      } catch (error: any) {
        if (error?.code === 'P2034' && attempt < maxRetries) {
          this.logger.warn(
            `[BusinessProductsService] Write conflict detected, retrying... businessId=${businessId} productType=${productType} attempt=${attempt}`,
          );
          await new Promise((resolve) => setTimeout(resolve, backoffs[attempt - 1]));
          continue;
        }
        throw error;
      }
    }

    throw new ConflictException(
      `Conflicto de concurrencia al procesar ${operationName} en ${productType}. Por favor reintente.`,
    );
  }

  private async syncLegacyBusinessFields(
    tx: Prisma.TransactionClient,
    businessId: string,
    productType: BusinessProductType,
    isActive: boolean,
    dto?: ActivateProductDto,
  ) {
    if (productType === BusinessProductType.POS) {
      await tx.business.update({
        where: { id: businessId },
        data: {
          hasPOS: isActive,
          catalogUpdatedAt: new Date(),
          ...(isActive && dto?.posVertical && { posVertical: dto.posVertical }),
        },
      });
    } else if (productType === BusinessProductType.DELIVERY) {
      await tx.business.update({
        where: { id: businessId },
        data: {
          hasTrackDeli: isActive,
          ...(isActive &&
            dto?.commissionRate !== undefined && { commissionRate: dto.commissionRate }),
          ...(isActive &&
            dto?.altCommissionRate !== undefined && {
              altCommissionRate: dto.altCommissionRate,
            }),
          ...(isActive &&
            dto?.altCommissionDistanceKm !== undefined && {
              altCommissionDistanceKm: dto.altCommissionDistanceKm,
            }),
          ...(isActive &&
            dto?.dispatchTimeoutMin !== undefined && {
              dispatchTimeoutMin: dto.dispatchTimeoutMin,
            }),
        },
      });
    } else if (productType === BusinessProductType.CARTERA_COBRO) {
      await tx.business.update({
        where: { id: businessId },
        data: {
          hasCarteraCobro: isActive,
          catalogUpdatedAt: new Date(),
        },
      });
    } else if (productType === BusinessProductType.CITAS) {
      await tx.business.update({
        where: { id: businessId },
        data: {
          hasCitas: isActive,
        },
      });
    } else if (productType === BusinessProductType.PREVENTA) {
      await tx.business.update({
        where: { id: businessId },
        data: {
          ...(isActive ? { distributorFeaturesEnabled: true } : {}),
          catalogUpdatedAt: new Date(),
        },
      });
    }
  }
}

