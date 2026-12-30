import { Cron, CronExpression } from '@nestjs/schedule';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { invalidateProductFieldsCache } from '../pos/product-fields/product-fields.service';
import { UploadService } from '../upload/upload.service';
import { CreateBusinessSuperAdminDto } from './dto/create-business-superadmin.dto';
import { OrdersMetricsQueryDto } from './dto/orders-metrics-query.dto';
import { CreateMembershipDto } from './dto/create-membership.dto';
import { UpdateMembershipDto } from './dto/update-membership.dto';
import { VoidMembershipDto } from './dto/void-membership.dto';
import { MembershipsQueryDto } from './dto/memberships-query.dto';
import { SuperAdminUpdateBusinessDto } from './dto/update-business-superadmin.dto';
import { DeleteBusinessDto } from './dto/delete-business.dto';
import { CreateOrganizationDto } from './dto/create-organization.dto';
import { UpdateBusinessOrganizationDto } from './dto/update-business-organization.dto';
import { GrantBranchAccessDto } from './dto/grant-branch-access.dto';
import { AddOrganizationOwnerDto } from './dto/add-organization-owner.dto';
import { BusinessType, CommercialSaleModality, MembershipStatus, MembershipType, OrderStatus, Prisma, UserRole, BusinessProductType, BusinessProductStatus, BusinessProductAction, PosVertical, PaymentMethod, PosDeviceStatus } from '@prisma/client';
import { CommercialService, normalizeSaleModality } from './commercial/commercial.service';
import { AuditService } from '../pos/audit/audit.service';
import { SharedCatalogService } from '../pos/shared-catalog/shared-catalog.service';
import { UpdateDeviceDto } from '../pos/devices/dto/update-device.dto';
import { UpdatePosSubscriptionDto } from '../pos/devices/dto/update-pos-subscription.dto';
import { getSalonLabels } from '../pos/salon/salon-profile.util';
import { normalizeCobrosVertical } from '../../common/utils/cobros.util';
import {
  findConflictingUserByEmail,
  normalizeUserEmail,
} from '../../common/utils/user-email.util';
import {
  normalizeOfflineCapabilities,
  normalizeSeriesPrefix,
} from '../pos/offline/offline-capabilities.util';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import * as bcrypt from 'bcrypt';
import {
  calculateDueDate,
  calculateGraceEndsAt,
  computeBusinessMembershipBilling,
  computeBusinessCoverage,
  computeOwnPeriodProductBilling,
  computeProductBillingSummary,
  doPeriodsOverlap,
  formatShortSpanishDate,
  resolveBusinessCoverage,
  createManaguaDate,
  getManaguaDateParts,
  getProductDisplayName,
  getProductMonthlyFee,
  normalizeProductBillingMode,
  parseManaguaDate,
  toManaguaDateString,
  isOperationallyActive,
  DerivedMembershipStatus,
  BusinessAccountType,
  normalizeAccountType,
  isNonBillingAccountType,
  isSubscriptionActiveForNonBilling,
  normalizeContactPhone,
  formatBusinessContact,
} from './utils/membership-billing.util';
import { BusinessesQueryDto } from './dto/businesses-query.dto';

function generateBusinessCredentials(businessName: string): {
  email: string;
  password: string;
} {
  const cleanName = businessName
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 15);

  const randomNum = Math.floor(Math.random() * 900) + 100;
  const email = `${cleanName}@trackdeli.com`;
  const password = `${cleanName.charAt(0).toUpperCase()}${cleanName.slice(1)}#${randomNum}`;

  return { email, password };
}

export const DEFAULT_POS_MONTHLY_FEE = 40.00;

const ACTIVE_ORDER_STATUSES: OrderStatus[] = [
  OrderStatus.PENDIENTE,
  OrderStatus.ACEPTADO,
  OrderStatus.EN_CAMINO_AL_NEGOCIO,
  OrderStatus.EN_EL_NEGOCIO,
  OrderStatus.EN_CAMINO,
  OrderStatus.CERCA_DEL_DESTINO,
  OrderStatus.VERIFICANDO_ENTREGA,
  OrderStatus.INCIDENCIA,
];

import { UserQuotaService, BASE_USER_LIMIT } from '../users/user-quota.service';
import { ClientVersionService } from '../client-version/client-version.service';
import { PushService } from '../pos/push/push.service';
import { PushCategory } from '../pos/push/push.constants';
import { BroadcastPushDto } from '../pos/push/dto/broadcast-push.dto';
import { CobrosUnitsService } from '../cobros/cobros-units.service';
import { UserPermissionsCacheService } from '../../common/permissions/user-permissions-cache.service';
import {
  DEFAULT_BUSINESS_TIMEZONE,
  formatDateInTimezone,
  getEndOfDayInTimezone,
  getStartOfDayInTimezone,
} from '../../common/utils/date.util';

@Injectable()
export class SuperAdminService {
  private readonly logger = new Logger(SuperAdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly uploadService: UploadService,
    private readonly userQuotaService: UserQuotaService,
    private readonly auditService: AuditService,
    private readonly clientVersionService: ClientVersionService,
    private readonly pushService: PushService,
    private readonly commercialService: CommercialService,
    private readonly sharedCatalogService: SharedCatalogService,
    private readonly cobrosUnitsService: CobrosUnitsService,
    private readonly permissionsCache: UserPermissionsCacheService,
  ) { }

  private async fetchEnrichedBusinesses(now: Date = new Date()) {
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const [businesses, deviceStats, desktopVersionStats, userStats, saleStats] = await Promise.all([
      this.prisma.business.findMany({
        include: {
          _count: {
            select: {
              orders: true,
              users: {
                where: { role: UserRole.ENCARGADO },
              },
            },
          },
          orders: {
            select: {
              id: true,
              status: true,
              createdAt: true,
            },
          },
          memberships: {
            where: {
              status: { not: MembershipStatus.CANCELLED },
            },
            orderBy: [{ endDate: 'desc' }, { startDate: 'desc' }],
          },
          commercialAgreement: {
            include: {
              installments: {
                orderBy: { installmentNumber: 'asc' },
              },
            },
          },
          productSubscriptions: {
            select: {
              id: true,
              productType: true,
              status: true,
              posVertical: true,
              posMonthlyFee: true,
              maxDevices: true,
              maxMobileDevices: true,
              carteraMonthlyFee: true,
              citasMonthlyFee: true,
              preventaMonthlyFee: true,
              maxRouteSellers: true,
              billingMode: true,
              ownBillingAnchorDay: true,
              ownPeriodStart: true,
              ownPeriodEnd: true,
              firstActivatedAt: true,
              activatedAt: true,
              isProductTrial: true,
              productTrialEndsAt: true,
              postTrialBillingMode: true,
              trialUsedAt: true,
              deliveryMonthlyFee: true,
              autoRenew: true,
              renewalCanceledAt: true,
              backofficeTier: true,
              trialHours: true,
              trialStartedAt: true,
              trialEndsAt: true,
              webBillingEnabled: true,
              webBillingMonthlyUsd: true,
              deactivatedAt: true,
              deactivatedBy: true,
            },
          },
          industry: {
            select: { id: true, code: true, name: true },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.$queryRawUnsafe<Array<{
        businessId: string;
        lastSeenAt: Date | null;
        activeDesktopDevices: number;
        activeMobileDevices: number;
        activePreventaMobileDevices: number;
        activeDevices: number;
      }>>(`
        SELECT "businessId",
               MAX("lastSeenAt") as "lastSeenAt",
               COUNT(CASE WHEN "status" = 'ACTIVE' AND "category" = 'DESKTOP' THEN 1 END)::INTEGER as "activeDesktopDevices",
               COUNT(CASE WHEN "status" = 'ACTIVE' AND "category" = 'MOBILE' AND COALESCE("deviceScope", 'POS') = 'POS' THEN 1 END)::INTEGER as "activeMobileDevices",
               COUNT(CASE WHEN "status" = 'ACTIVE' AND "category" = 'MOBILE' AND "deviceScope" = 'PREVENTA' THEN 1 END)::INTEGER as "activePreventaMobileDevices",
               COUNT(CASE WHEN "status" = 'ACTIVE' THEN 1 END)::INTEGER as "activeDevices"
        FROM "pos_devices"
        GROUP BY "businessId"
      `),
      this.prisma.$queryRawUnsafe<Array<{
        businessId: string;
        appVersion: string | null;
      }>>(`
        SELECT DISTINCT ON ("businessId") "businessId", "appVersion"
        FROM "pos_devices"
        WHERE "category" = 'DESKTOP' AND "status" = 'ACTIVE' AND "appVersion" IS NOT NULL
        ORDER BY "businessId", "lastSeenAt" DESC
      `),
      this.prisma.$queryRawUnsafe<Array<{
        businessId: string;
        activeUsers: number;
      }>>(`
        SELECT "businessId",
               COUNT(*)::INTEGER as "activeUsers"
        FROM "users"
        WHERE "isActive" = true
        GROUP BY "businessId"
      `),
      this.prisma.$queryRawUnsafe<Array<{
        businessId: string;
        lastSaleAt: Date | null;
      }>>(`
        SELECT "businessId",
               MAX(COALESCE("occurredAt", "createdAt")) as "lastSaleAt"
        FROM "pos_sales"
        WHERE "status" = 'COMPLETED'
        GROUP BY "businessId"
      `),
    ]);

    const twoStepMinVersion = (await this.clientVersionService.getTwoStepMinVersion()) || null;

    const deviceMap = new Map<string, any>(deviceStats.map((d) => [d.businessId, d]));
    const desktopVersionMap = new Map<string, string | null>(
      desktopVersionStats.map((d) => [d.businessId, d.appVersion ?? null]),
    );
    const userMap = new Map<string, number>(userStats.map((u) => [u.businessId, u.activeUsers]));
    const saleMap = new Map<string, Date | null>(saleStats.map((s) => [s.businessId, s.lastSaleAt]));

    return businesses.map((b) => {
      const ordersToday = b.orders.filter((o) => o.createdAt >= startOfDay).length;
      const ordersThisMonth = b.orders.filter((o) => o.createdAt >= startOfMonth).length;
      const activeOrders = b.orders.filter((o) =>
        ACTIVE_ORDER_STATUSES.includes(o.status),
      ).length;

      const accountType = normalizeAccountType((b as any).accountType);
      const isNonBilling = isNonBillingAccountType(accountType);
      const contact = formatBusinessContact(b as any);

      const agreement = (b as any).commercialAgreement;
      const businessMemberships = (b.memberships || []).filter((m: any) => !m.productType);
      const coverage = computeBusinessCoverage(b, agreement, businessMemberships, now);

      const billing = computeBusinessMembershipBilling(b, businessMemberships, now);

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

      const deliverySub = (b.productSubscriptions as any[])?.find(
        (s: any) => s.productType === 'DELIVERY',
      );
      const hasDeliveryContracted = deliverySub?.status === 'ACTIVE';

      const posSub = (b.productSubscriptions as any[])?.find(
        (s: any) => s.productType === 'POS',
      );

      const hasActivePaidMembership = businessMemberships.some(
        (m) => (m as any).type !== 'TRIAL' && m.status === MembershipStatus.ACTIVE && Number(m.amount) > 0,
      );
      const hasActiveTrialMembership = businessMemberships.some(
        (m) => (m as any).type === 'TRIAL' && m.status === MembershipStatus.ACTIVE && new Date(m.endDate) > now,
      );
      const isPosInTrial = Boolean(
        posSub &&
          (
            (posSub.trialHours !== null && posSub.trialStartedAt === null) ||
            (posSub.trialEndsAt !== null && new Date(posSub.trialEndsAt) > now)
          ),
      );

      const isTrial = isNonBilling
        ? false
        : Boolean(
            !(agreement && coverage.isCovered) &&
            !hasActivePaidMembership &&
            (hasActiveTrialMembership || isPosInTrial),
          );

      let membershipMonthlyAmount = 0;
      let monthlyAmountNio = 0;

      if (isNonBilling || (coverage.source === 'MAINTENANCE_FREE' && coverage.isCovered)) {
        membershipMonthlyAmount = 0;
        monthlyAmountNio = 0;
      } else {
        const activeMem = businessMemberships.find(
          (m) => (m as any).type !== 'TRIAL' && m.status === MembershipStatus.ACTIVE && Number(m.amount) > 0,
        );
        if (activeMem) {
          const isNio = (activeMem.currency || '').toUpperCase() === 'NIO';
          const durationDays =
            (activeMem.endDate.getTime() - activeMem.startDate.getTime()) /
            (1000 * 60 * 60 * 24);
          const rawAmt = durationDays > 300
            ? Math.round((Number(activeMem.amount) / 12) * 100) / 100
            : Number(activeMem.amount);

          if (isNio) {
            monthlyAmountNio = rawAmt;
            membershipMonthlyAmount = 0;
          } else {
            membershipMonthlyAmount = rawAmt;
            monthlyAmountNio = 0;
          }
        } else {
          for (const sub of b.productSubscriptions as any[]) {
            if (
              sub.status === 'ACTIVE' &&
              normalizeProductBillingMode(sub.billingMode) === 'WITH_MEMBERSHIP'
            ) {
              membershipMonthlyAmount += getProductMonthlyFee(sub);
            }
          }
        }
      }
      membershipMonthlyAmount = Math.round(membershipMonthlyAmount * 100) / 100;
      monthlyAmountNio = Math.round(monthlyAmountNio * 100) / 100;

      let ownPeriodMonthlyUsd = 0;
      const products = (b.productSubscriptions as any[]).map((s) => {
        const fee = getProductMonthlyFee(s);
        const name = getProductDisplayName(s.productType);
        const mode = normalizeProductBillingMode(s.billingMode);
        const isProdTrial = Boolean(s.isProductTrial);

        let effectiveActive = false;
        if (isNonBilling) {
          effectiveActive = isSubscriptionActiveForNonBilling(s);
        } else if (mode === 'OWN_PERIOD' || isProdTrial) {
          effectiveActive =
            s.status === BusinessProductStatus.ACTIVE &&
            !coverage.isCommercialBlocked &&
            coverage.isCovered &&
            computeOwnPeriodProductBilling(s, now).isActive;
        } else {
          effectiveActive = s.status === BusinessProductStatus.ACTIVE;
        }

        const productBilling = computeProductBillingSummary(
          s,
          billing,
          isNonBilling,
          effectiveActive,
          now,
        );

        // 331a (B): Las pruebas gratis por producto NO cuentan como ingreso (MRR)
        if (
          !isNonBilling &&
          mode === 'OWN_PERIOD' &&
          !productBilling.isTrial &&
          s.status === BusinessProductStatus.ACTIVE &&
          isOperationallyActive(productBilling.status)
        ) {
          ownPeriodMonthlyUsd += fee;
        }

        const resolvedStatus = effectiveActive
          ? BusinessProductStatus.ACTIVE
          : BusinessProductStatus.INACTIVE;

        return {
          id: s.id,
          type: s.productType,
          status: resolvedStatus,
          name,
          fee,
          firstActivatedAt: s.firstActivatedAt ?? s.activatedAt ?? null,
          billingMode: mode,
          isTrial: productBilling.isTrial,
          trialEndsAt: productBilling.trialEndsAt,
          trialDaysLeft: productBilling.trialDaysLeft,
          postTrialBillingMode: productBilling.postTrialBillingMode,
          trialUsedAt: s.trialUsedAt ?? null,
          billing: productBilling,
        };
      });

      ownPeriodMonthlyUsd = Math.round(ownPeriodMonthlyUsd * 100) / 100;
      const hasProductTrial = products.some(
        (p) => p.status === BusinessProductStatus.ACTIVE && p.isTrial,
      );

      // 331a (B3): Para el próximo cobro de membresía USD, sumar tarifas de productos WITH_MEMBERSHIP activos
      // (ej. POS $40 + Finanzas $30 = $70) si existen; si no tienen tarifa, caer al monto del último pago.
      let membershipUpcomingAmount = membershipMonthlyAmount;
      if (!isNonBilling && !isTrial && monthlyAmountNio === 0) {
        const sumWithMemUsd = products
          .filter(
            (p) =>
              p.status === BusinessProductStatus.ACTIVE &&
              p.billingMode === 'WITH_MEMBERSHIP' &&
              !p.isTrial,
          )
          .reduce((acc, p) => acc + (p.fee || 0), 0);
        if (sumWithMemUsd > 0) {
          membershipUpcomingAmount = Math.round(sumWithMemUsd * 100) / 100;
        }
      }

      const monthlyAmount = Math.round((membershipMonthlyAmount + ownPeriodMonthlyUsd) * 100) / 100;

      // 328a / 331a: Lista unificada de próximos cobros (membresía del negocio + productos OWN_PERIOD activos no prueba)
      const upcomingCharges: Array<{
        scope: 'MEMBERSHIP' | 'PRODUCT';
        productType: string | null;
        label: string;
        amount: number;
        currency: 'USD' | 'NIO';
        dueDate: string;
        daysUntilDue: number | null;
        billingAnchorDay: number | null;
        status: DerivedMembershipStatus;
      }> = [];

      if (!isNonBilling && !isTrial && billing.due_date && (membershipUpcomingAmount > 0 || monthlyAmountNio > 0)) {
        const withMembershipNames = products
          .filter(
            (p) =>
              p.status === BusinessProductStatus.ACTIVE &&
              p.billingMode === 'WITH_MEMBERSHIP' &&
              !p.isTrial,
          )
          .map((p) => p.name);
        upcomingCharges.push({
          scope: 'MEMBERSHIP',
          productType: null,
          label: withMembershipNames.length > 0 ? withMembershipNames.join(' + ') : 'Membresía del negocio',
          amount: membershipUpcomingAmount > 0 ? membershipUpcomingAmount : monthlyAmountNio,
          currency: membershipUpcomingAmount > 0 ? 'USD' : 'NIO',
          dueDate: billing.due_date,
          daysUntilDue: billing.days_until_due,
          billingAnchorDay: billing.billing_anchor_day,
          status: billing.membership_status,
        });
      }

      if (!isNonBilling) {
        for (const p of products) {
          if (
            p.billingMode === 'OWN_PERIOD' &&
            !p.isTrial &&
            p.billing.nextChargeDate &&
            p.billing.nextChargeAmount !== null
          ) {
            upcomingCharges.push({
              scope: 'PRODUCT',
              productType: p.type,
              label: p.name,
              amount: p.billing.nextChargeAmount,
              currency: 'USD',
              dueDate: p.billing.nextChargeDate,
              daysUntilDue: p.billing.daysUntilDue,
              billingAnchorDay: p.billing.billingAnchorDay,
              status: p.billing.status,
            });
          }
        }
      }

      upcomingCharges.sort((a, b) => a.dueDate.localeCompare(b.dueDate));

      const dev = deviceMap.get(b.id);
      const devices = {
        active: dev?.activeDesktopDevices || dev?.activeDevices || 0,
        allowed: posSub?.maxDevices ?? null,
      };
      const mobileDevices = {
        active: dev?.activeMobileDevices || 0,
        allowed: (posSub as any)?.maxMobileDevices ?? 0,
      };
      const preventaSubForList = b.productSubscriptions?.find(
        (s: any) => s.productType === BusinessProductType.PREVENTA && s.status === BusinessProductStatus.ACTIVE,
      );
      const preventaMobileDevices = {
        active: dev?.activePreventaMobileDevices || 0,
        allowed: preventaSubForList ? ((preventaSubForList as any).maxRouteSellers ?? 4) : 0,
      };

      const users = {
        active: userMap.get(b.id) || 0,
        limit: BASE_USER_LIMIT + (b.extraUserSlots || 0),
      };

      const lastSeenAt = dev?.lastSeenAt ? new Date(dev.lastSeenAt).toISOString() : null;
      const rawLastSale = saleMap.get(b.id);
      const lastSaleAt = rawLastSale ? new Date(rawLastSale).toISOString() : null;

      return {
        id: b.id,
        name: b.name,
        slug: b.slug,
        accountType,
        contactName: contact.name,
        contactPhone: contact.phone,
        contactWhatsapp: contact.whatsapp,
        contact,
        type: b.type,
        logoUrl: b.logoUrl,
        latitude: b.latitude,
        longitude: b.longitude,
        isActive: b.isActive,
        posAddress: b.posAddress,
        posPhone: b.posPhone,
        currency: b.currency,
        businessType: b.businessType,
        commissionRate: b.commissionRate,
        altCommissionRate: b.altCommissionRate,
        altCommissionDistanceKm: b.altCommissionDistanceKm,
        dispatchTimeoutMin: b.dispatchTimeoutMin,
        pricingModel: b.pricingModel,
        baseRate: b.baseRate,
        ratePerKm: b.ratePerKm,
        freeZoneKm: b.freeZoneKm,
        minRate: b.minRate,
        maxRate: b.maxRate,
        pricingZones: (b as any).pricingZones ?? null,
        whatsappNumber: (b as any).whatsappNumber ?? null,
        whatsappDisplay: (b as any).whatsappDisplay ?? null,
        industryId: b.industryId,
        industry: b.industry,
        organizationId: b.organizationId ?? null,
        usesVariants: b.usesVariants,
        tracksBatches: b.tracksBatches,
        useListPrice: b.useListPrice,
        defaultMarkupPct: b.defaultMarkupPct,
        autoUpdatePriceOnPurchase: b.autoUpdatePriceOnPurchase,
        twoStepSaleEnabled: b.twoStepSaleEnabled,
        twoStepTicketTtlHours: b.twoStepTicketTtlHours,
        distributorFeaturesEnabled: Boolean((b as any).distributorFeaturesEnabled),
        warrantiesEnabled: Boolean((b as any).warrantiesEnabled),
        warrantyReplacementPolicy: (b as any).warrantyReplacementPolicy || 'CONTINUE_ORIGINAL',
        warrantyMaxReplacementsPerUnit: (b as any).warrantyMaxReplacementsPerUnit ?? null,
        warrantyLimitAction: (b as any).warrantyLimitAction || 'REQUIRE_AUTHORIZATION',
        aiInvoiceScanEnabled: Boolean((b as any).aiInvoiceScanEnabled),
        cobrosMultiUnitEnabled: Boolean((b as any).cobrosMultiUnitEnabled),
        cobrosDisbursementsEnabled: Boolean((b as any).cobrosDisbursementsEnabled),
        userPermissionsEnabled: Boolean((b as any).userPermissionsEnabled),
        warehousesEnabled: Boolean((b as any).warehousesEnabled),
        aiInvoiceScanDailyLimit: Number((b as any).aiInvoiceScanDailyLimit ?? 30),
        deliveryChannelEnabled: b.deliveryChannelEnabled,
        pedidosYaChannelEnabled: b.pedidosYaChannelEnabled,
        twoStepMinVersion: twoStepMinVersion || null,
        posVertical: b.posVertical,
        salonProfile: b.salonProfile,
        maxDevices: posSub?.maxDevices ?? null,
        maxMobileDevices: (posSub as any)?.maxMobileDevices ?? 0,
        activeMobileDevices: dev?.activeMobileDevices || 0,
        mobileDevices,
        activePreventaMobileDevices: dev?.activePreventaMobileDevices || 0,
        preventaMobileDevices,
        trialHours: posSub?.trialHours ?? null,
        trialStartedAt: posSub?.trialStartedAt ?? null,
        trialEndsAt: posSub?.trialEndsAt ?? null,
        createdAt: b.createdAt,
        _count: {
          orders: b._count.orders,
          users: b._count.users,
        },
        ordersToday,
        ordersThisMonth,
        activeOrders,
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
        productSubscriptions: b.productSubscriptions,
        hasPOS: b.hasPOS,
        hasTrackDeli: hasDeliveryContracted,
        hasCarteraCobro: b.hasCarteraCobro,
        hasCitas: b.hasCitas,

        // Nuevos campos 178a / 244a / 328a
        monthly_amount: monthlyAmount,
        monthly_amount_nio: monthlyAmountNio,
        membership_monthly_amount: membershipMonthlyAmount,
        own_period_monthly_amount: ownPeriodMonthlyUsd,
        upcomingCharges,
        coverage_source: coverage.source,
        maintenance_free_ends_at: agreement?.maintenanceFreeEndsAt
          ? toManaguaDateString(new Date(agreement.maintenanceFreeEndsAt))
          : null,
        commercial_overdue: coverage.commercialOverdue,
        is_trial: isTrial,
        has_product_trial: hasProductTrial,
        products,
        devices,
        users,
        last_seen_at: lastSeenAt,
        last_sale_at: lastSaleAt,
        lastActivityAt: (b as any).lastActivityAt
          ? new Date((b as any).lastActivityAt).toISOString()
          : null,
        desktopVersion: desktopVersionMap.get(b.id) ?? null,
      };
    });
  }

  private computeClientsSummary(enriched: Array<any>) {
    const clients = enriched.filter((b) => b.accountType === 'CLIENTE');
    const demosCount = enriched.filter((b) => b.accountType === 'DEMO').length;
    const internosCount = enriched.filter((b) => b.accountType === 'INTERNO').length;

    let monthlyRevenueUsd = 0;
    let maintenanceMonthlyNio = 0;
    let payingClientsCount = 0;

    for (const b of clients) {
      const isPayingStatus =
        b.isActive &&
        !b.is_trial &&
        b.membership_status !== 'VENCIDO' &&
        b.membership_status !== 'NOT_CONTRACTED';

      if (isPayingStatus) {
        monthlyRevenueUsd += b.monthly_amount;
        maintenanceMonthlyNio += b.monthly_amount_nio || 0;
        if (b.monthly_amount > 0 || (b.monthly_amount_nio || 0) > 0) {
          payingClientsCount++;
        }
      }
    }

    monthlyRevenueUsd = Math.round(monthlyRevenueUsd * 100) / 100;
    maintenanceMonthlyNio = Math.round(maintenanceMonthlyNio * 100) / 100;

    // Próximo cobro entre clientes activos con vencimiento futuro o hoy (membresía o producto OWN_PERIOD)
    const upcomingItems: Array<{
      businessId: string;
      businessName: string;
      dueDate: string;
      daysUntilDue: number;
      amount: number;
      currency: 'USD' | 'NIO';
      productType: string | null;
      billingScope: 'MEMBERSHIP' | 'PRODUCT';
      conceptLabel: string;
    }> = [];

    for (const b of clients) {
      if (!b.isActive) continue;
      for (const ch of (b.upcomingCharges || []) as any[]) {
        if (ch.dueDate && ch.daysUntilDue !== null && ch.daysUntilDue >= 0 && ch.amount > 0) {
          upcomingItems.push({
            businessId: b.id,
            businessName: b.name,
            dueDate: ch.dueDate,
            daysUntilDue: ch.daysUntilDue,
            amount: ch.amount,
            currency: ch.currency,
            productType: ch.productType ?? null,
            billingScope: ch.scope,
            conceptLabel: ch.label,
          });
        }
      }
    }

    upcomingItems.sort((a, b) => {
      const diff = a.daysUntilDue - b.daysUntilDue;
      if (diff !== 0) return diff;
      return (a.businessName || '').localeCompare(b.businessName || '');
    });

    const nextCollection = upcomingItems[0] || null;

    // 331a (B6): Pruebas gratis por producto activas y que vencen en los próximos 7 días
    const productTrialItems: Array<{
      businessId: string;
      businessName: string;
      productType: string;
      label: string;
      trialEndsAt: string;
      trialDaysLeft: number;
      postTrialBillingMode: string | null;
    }> = [];
    for (const b of clients) {
      if (!b.isActive) continue;
      for (const p of (b.products || []) as any[]) {
        if (p.status === BusinessProductStatus.ACTIVE && p.isTrial && p.trialEndsAt) {
          productTrialItems.push({
            businessId: b.id,
            businessName: b.name,
            productType: p.type,
            label: p.name,
            trialEndsAt: p.trialEndsAt,
            trialDaysLeft: p.trialDaysLeft ?? 0,
            postTrialBillingMode: p.postTrialBillingMode ?? null,
          });
        }
      }
    }
    productTrialItems.sort((a, b) => a.trialDaysLeft - b.trialDaysLeft);
    const productTrialsExpiring7Days = productTrialItems.filter(
      (t) => t.trialDaysLeft >= 0 && t.trialDaysLeft <= 7,
    );

    const counts = {
      clientes: clients.length,
      activos: clients.filter(
        (b) => b.isActive && (isOperationallyActive(b.membership_status) || b.is_trial),
      ).length,
      porVencer: clients.filter((b) => b.isActive && b.membership_status === 'POR_VENCER').length,
      enGracia: clients.filter((b) => b.isActive && b.membership_status === 'EN_GRACIA').length,
      vencidos: clients.filter((b) => b.isActive && b.membership_status === 'VENCIDO').length,
      enPrueba: clients.filter((b) => b.isActive && b.is_trial).length,
      productosEnPrueba: clients.filter((b) => b.isActive && b.has_product_trial).length,
      inactivos: clients.filter((b) => !b.isActive).length,
      demos: demosCount,
      internos: internosCount,
    };

    const productTrials = {
      activeCount: productTrialItems.length,
      expiringNext7DaysCount: productTrialsExpiring7Days.length,
      items: productTrialItems,
    };

    return {
      clients,
      monthlyRevenueUsd,
      maintenanceMonthlyNio,
      payingClientsCount,
      nextCollection,
      counts,
      productTrials,
    };
  }

  async getBusinessesSummary() {
    this.logger.log('[getBusinessesSummary] Calculando resumen de clientes reales para Superadmin');
    const now = new Date();
    const enriched = await this.fetchEnrichedBusinesses(now);
    const {
      monthlyRevenueUsd,
      maintenanceMonthlyNio,
      payingClientsCount,
      nextCollection,
      counts,
      productTrials,
    } = this.computeClientsSummary(enriched);

    return {
      monthlyRevenueUsd,
      maintenanceMonthlyNio,
      payingClientsCount,
      nextCollection,
      counts,
      product_trials: productTrials,
      mrr: monthlyRevenueUsd,
      mrr_nio: maintenanceMonthlyNio,
    };
  }

  async getSummary() {
    this.logger.log('[getSummary] Calculando resumen de cobros y negocios (solo clientes)');

    const now = new Date();
    const nowParts = getManaguaDateParts(now);
    const startOfMonthManagua = createManaguaDate(
      nowParts.year,
      nowParts.month,
      1,
      0,
      0,
      0,
      0,
    );

    const enriched = await this.fetchEnrichedBusinesses(now);
    const {
      clients,
      monthlyRevenueUsd: mrr,
      maintenanceMonthlyNio: mrrNio,
      payingClientsCount,
      nextCollection,
      counts,
      productTrials,
    } = this.computeClientsSummary(enriched);

    // due_next_7_days: membresías y productos OWN_PERIOD de clientes que vencen en los próximos 7 días (0..7)
    let dueNext7DaysCount = 0;
    let dueNext7DaysAmount = 0;
    for (const b of clients) {
      if (!b.isActive) continue;
      if (
        !b.is_trial &&
        b.days_until_due !== null &&
        b.days_until_due >= 0 &&
        b.days_until_due <= 7
      ) {
        dueNext7DaysCount++;
        dueNext7DaysAmount += b.membership_monthly_amount ?? b.monthly_amount;
      }
      for (const p of (b.products || []) as any[]) {
        if (
          p.billingMode === 'OWN_PERIOD' &&
          p.billing?.nextChargeDate &&
          p.billing.daysUntilDue !== null &&
          p.billing.daysUntilDue >= 0 &&
          p.billing.daysUntilDue <= 7
        ) {
          dueNext7DaysCount++;
          dueNext7DaysAmount += p.billing.nextChargeAmount || 0;
        }
      }
    }
    dueNext7DaysAmount = Math.round(dueNext7DaysAmount * 100) / 100;

    // in_grace: cantidad y monto de clientes y productos OWN_PERIOD EN_GRACIA
    let inGraceCount = 0;
    let inGraceAmount = 0;
    for (const b of clients) {
      if (!b.isActive) continue;
      if (b.membership_status === 'EN_GRACIA') {
        inGraceCount++;
        inGraceAmount += b.membership_monthly_amount ?? b.monthly_amount;
      }
      for (const p of (b.products || []) as any[]) {
        if (p.billingMode === 'OWN_PERIOD' && p.billing?.status === 'EN_GRACIA') {
          inGraceCount++;
          inGraceAmount += p.fee || 0;
        }
      }
    }
    inGraceAmount = Math.round(inGraceAmount * 100) / 100;

    // overdue: cantidad y monto de clientes y productos OWN_PERIOD VENCIDO
    let overdueCount = 0;
    let overdueAmount = 0;
    for (const b of clients) {
      if (!b.isActive) continue;
      if (b.membership_status === 'VENCIDO') {
        overdueCount++;
        overdueAmount += b.membership_monthly_amount ?? b.monthly_amount;
      }
      for (const p of (b.products || []) as any[]) {
        if (p.billingMode === 'OWN_PERIOD' && p.billing?.status === 'VENCIDO') {
          overdueCount++;
          overdueAmount += p.fee || 0;
        }
      }
    }
    overdueAmount = Math.round(overdueAmount * 100) / 100;

    // active_businesses: total clientes activos y new_this_month
    const activeBiz = clients.filter((b) => b.isActive);
    const newThisMonth = activeBiz.filter((b) => b.createdAt >= startOfMonthManagua).length;

    // trials: cantidad de clientes en prueba
    const trialsCount = clients.filter((b) => b.isActive && b.is_trial).length;

    // by_type: cantidad de clientes activos por tipo de negocio/vertical
    const byType: Record<string, number> = {};
    for (const b of activeBiz) {
      const key = b.posVertical || b.type || (b.industry as any)?.name || 'OTROS';
      byType[key] = (byType[key] || 0) + 1;
    }

    // pending_collections: lista ordenada por urgencia (solo clientes)
    const priorityMap: Record<string, number> = {
      VENCIDO: 1,
      EN_GRACIA: 2,
      POR_VENCER: 3,
      NOT_CONTRACTED: 4,
      VIGENTE: 5,
    };
    const pendingCollectionItems: Array<{
      id: string;
      name: string;
      status: string;
      due_date: string | null;
      days_until_due: number | null;
      amount: number;
      product_type: string | null;
      billing_scope: 'MEMBERSHIP' | 'PRODUCT';
      concept_label: string;
    }> = [];

    for (const b of clients) {
      if (!b.isActive) continue;
      if (['VENCIDO', 'EN_GRACIA', 'POR_VENCER'].includes(b.membership_status)) {
        pendingCollectionItems.push({
          id: b.id,
          name: b.name,
          status: b.membership_status,
          due_date: b.due_date,
          days_until_due: b.days_until_due,
          amount: b.membership_monthly_amount ?? b.monthly_amount,
          product_type: null,
          billing_scope: 'MEMBERSHIP',
          concept_label: 'Membresía del negocio',
        });
      }
      for (const p of (b.products || []) as any[]) {
        if (
          p.billingMode === 'OWN_PERIOD' &&
          ['VENCIDO', 'EN_GRACIA', 'POR_VENCER'].includes(p.billing?.status)
        ) {
          pendingCollectionItems.push({
            id: b.id,
            name: b.name,
            status: p.billing.status,
            due_date: p.billing.dueDate,
            days_until_due: p.billing.daysUntilDue,
            amount: p.fee || 0,
            product_type: p.type,
            billing_scope: 'PRODUCT',
            concept_label: p.name,
          });
        }
      }
    }

    const pendingCollections = pendingCollectionItems.sort((a, b) => {
      const diff = (priorityMap[a.status] || 9) - (priorityMap[b.status] || 9);
      if (diff !== 0) return diff;
      return (a.days_until_due ?? 0) - (b.days_until_due ?? 0);
    });

    // recent_payments: últimos 10 pagos registrados de clientes (excluye TRIAL, CANCELLED, DEMO e INTERNO)
    const recentMemberships = await this.prisma.membership.findMany({
      where: {
        status: { not: MembershipStatus.CANCELLED },
        type: { not: MembershipType.TRIAL },
        business: { accountType: 'CLIENTE' },
      },
      orderBy: [{ paidAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
      take: 10,
      include: {
        business: {
          select: { id: true, name: true },
        },
      },
    });

    const recentPayments = recentMemberships.map((m) => ({
      id: m.id,
      business_id: m.businessId,
      business_name: m.business?.name || 'Desconocido',
      amount: Number(m.amount),
      currency: m.currency,
      payment_method: m.paymentMethod,
      payment_proof_url: m.paymentProofUrl || null,
      paid_at: m.paidAt ? m.paidAt.toISOString() : m.createdAt.toISOString(),
      period: `${toManaguaDateString(m.startDate)} — ${toManaguaDateString(m.endDate)}`,
      product_type: m.productType ?? null,
      billing_scope: m.productType ? ('PRODUCT' as const) : ('MEMBERSHIP' as const),
      concept_label: m.productType
        ? getProductDisplayName(m.productType)
        : 'Membresía del negocio',
    }));

    // inactive_adoption: negocios activos sin actividad en 7 días según señal real (last_sale)
    const inactiveAdoptionList: Array<{
      id: string;
      name: string;
      signal: 'last_sale';
      last_activity_at: string | null;
      days_inactive: number;
    }> = [];
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);

    for (const b of activeBiz) {
      if (b.membership_status === 'VENCIDO') continue;
      if (b.last_sale_at) {
        const saleDate = new Date(b.last_sale_at);
        if (saleDate < sevenDaysAgo) {
          const daysInactive = Math.max(0, Math.floor((now.getTime() - saleDate.getTime()) / (1000 * 60 * 60 * 24)));
          inactiveAdoptionList.push({
            id: b.id,
            name: b.name,
            signal: 'last_sale',
            last_activity_at: b.last_sale_at,
            days_inactive: daysInactive,
          });
        }
      } else {
        const createdDaysAgo = Math.max(0, Math.floor((now.getTime() - b.createdAt.getTime()) / (1000 * 60 * 60 * 24)));
        if (createdDaysAgo >= 7) {
          inactiveAdoptionList.push({
            id: b.id,
            name: b.name,
            signal: 'last_sale',
            last_activity_at: null,
            days_inactive: createdDaysAgo,
          });
        }
      }
    }
    inactiveAdoptionList.sort((a, b) => b.days_inactive - a.days_inactive);

    // delivery: opcional si existe al menos un negocio con Delivery activo
    const deliveryBizCount = activeBiz.filter((b) =>
      b.productSubscriptions.some(
        (s: any) => s.productType === 'DELIVERY' && s.status === 'ACTIVE',
      ),
    ).length;

    let deliverySummary = null;
    if (deliveryBizCount > 0) {
      const ridersActive = await this.prisma.user.count({
        where: { role: UserRole.REPARTIDOR, isActive: true, isAvailable: true },
      });
      const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
      const ordersToday = await this.prisma.order.count({
        where: { createdAt: { gte: startOfDay } },
      });
      const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
      const [created30, delivered30] = await Promise.all([
        this.prisma.order.count({ where: { createdAt: { gte: thirtyDaysAgo } } }),
        this.prisma.order.count({
          where: { status: OrderStatus.ENTREGADO, createdAt: { gte: thirtyDaysAgo } },
        }),
      ]);
      const deliveryRate30 = created30 > 0 ? Number(((delivered30 / created30) * 100).toFixed(1)) : 0;

      deliverySummary = {
        active_businesses_count: deliveryBizCount,
        active_riders: ridersActive,
        orders_today: ordersToday,
        delivery_rate_30d: deliveryRate30,
      };
    }

    return {
      mrr,
      mrr_nio: mrrNio,
      monthlyRevenueUsd: mrr,
      maintenanceMonthlyNio: mrrNio,
      payingClientsCount,
      nextCollection,
      counts,
      due_next_7_days: {
        count: dueNext7DaysCount,
        amount: dueNext7DaysAmount,
      },
      in_grace: {
        count: inGraceCount,
        amount: inGraceAmount,
      },
      overdue: {
        count: overdueCount,
        amount: overdueAmount,
      },
      active_businesses: {
        total: activeBiz.length,
        new_this_month: newThisMonth,
      },
      trials: trialsCount,
      product_trials: productTrials,
      by_type: byType,
      pending_collections: pendingCollections,
      recent_payments: recentPayments,
      inactive_adoption: {
        signal: 'last_sale' as const,
        businesses: inactiveAdoptionList,
      },
      delivery: deliverySummary,
    };
  }

  async getBusinesses(queryOrDate?: BusinessesQueryDto | Date) {
    this.logger.log('[getBusinesses] Obteniendo lista de negocios con métricas');

    let query: BusinessesQueryDto | undefined;
    let simulatedDate: Date | undefined;
    if (queryOrDate instanceof Date) {
      simulatedDate = queryOrDate;
    } else if (queryOrDate) {
      query = queryOrDate;
    }

    const now = simulatedDate ? new Date(simulatedDate) : new Date();
    const all = await this.fetchEnrichedBusinesses(now);

    const clientsOnly = all.filter((b) => b.accountType === 'CLIENTE');
    const counters = {
      all: all.length,
      clientes: clientsOnly.length,
      demos: all.filter((b) => b.accountType === 'DEMO').length,
      internos: all.filter((b) => b.accountType === 'INTERNO').length,
      activo: clientsOnly.filter(
        (b) => b.isActive && (isOperationallyActive(b.membership_status) || b.is_trial),
      ).length,
      por_vencer: clientsOnly.filter((b) => b.isActive && b.membership_status === 'POR_VENCER').length,
      en_gracia: clientsOnly.filter((b) => b.isActive && b.membership_status === 'EN_GRACIA').length,
      vencido: clientsOnly.filter((b) => b.isActive && b.membership_status === 'VENCIDO').length,
      prueba: clientsOnly.filter((b) => b.isActive && b.is_trial).length,
      productos_en_prueba: clientsOnly.filter((b) => b.isActive && b.has_product_trial).length,
      inactivo: clientsOnly.filter((b) => !b.isActive).length,
    };

    let filtered = [...all];

    // Filtro por tipo de cuenta (CLIENTE | DEMO | INTERNO)
    if (query?.accountType) {
      const acct = query.accountType.trim().toUpperCase();
      if (acct === 'CLIENTE' || acct === 'DEMO' || acct === 'INTERNO') {
        filtered = filtered.filter((b) => b.accountType === acct);
      }
    }

    // 331a (B6): Filtro directo hasProductTrial=true
    if (query?.hasProductTrial === 'true') {
      filtered = filtered.filter((b) => b.isActive && b.has_product_trial);
    }

    // Filtro por status (aplica a clientes; demos e internos no se mezclan con estados de cobro)
    if (query?.status) {
      const s = query.status.toLowerCase().trim();
      if (s === 'por_vencer') {
        filtered = filtered.filter(
          (b) => b.accountType === 'CLIENTE' && b.isActive && b.membership_status === 'POR_VENCER',
        );
      } else if (s === 'en_gracia') {
        filtered = filtered.filter(
          (b) => b.accountType === 'CLIENTE' && b.isActive && b.membership_status === 'EN_GRACIA',
        );
      } else if (s === 'vencido') {
        filtered = filtered.filter(
          (b) => b.accountType === 'CLIENTE' && b.isActive && b.membership_status === 'VENCIDO',
        );
      } else if (s === 'prueba') {
        filtered = filtered.filter((b) => b.accountType === 'CLIENTE' && b.isActive && b.is_trial);
      } else if (s === 'productos_en_prueba') {
        filtered = filtered.filter(
          (b) => b.accountType === 'CLIENTE' && b.isActive && b.has_product_trial,
        );
      } else if (s === 'inactivo') {
        filtered = filtered.filter((b) => b.accountType === 'CLIENTE' && !b.isActive);
      } else if (s === 'activo') {
        filtered = filtered.filter(
          (b) =>
            b.accountType === 'CLIENTE' &&
            b.isActive &&
            (isOperationallyActive(b.membership_status) || b.is_trial),
        );
      }
    }

    // Filtro por búsqueda (incluye datos de contacto y búsqueda flexible por teléfono)
    if (query?.search) {
      const q = query.search.toLowerCase().trim();
      const qDigits = q.replace(/\D/g, '');
      filtered = filtered.filter((b) => {
        const name = (b.name || '').toLowerCase();
        const slug = (b.slug || '').toLowerCase();
        const phone = (b.posPhone || '').toLowerCase();
        const address = (b.posAddress || '').toLowerCase();
        const id = (b.id || '').toLowerCase();
        const cName = (b.contactName || '').toLowerCase();
        const cPhone = (b.contactPhone || '').toLowerCase();
        const cWa = (b.contactWhatsapp || '').toLowerCase();
        const cEmail = (b.contact?.email || '').toLowerCase();
        const cTax = (b.contact?.taxId || '').toLowerCase();

        if (
          name.includes(q) ||
          slug.includes(q) ||
          phone.includes(q) ||
          address.includes(q) ||
          id.includes(q) ||
          cName.includes(q) ||
          cPhone.includes(q) ||
          cWa.includes(q) ||
          cEmail.includes(q) ||
          cTax.includes(q)
        ) {
          return true;
        }

        if (qDigits.length >= 4) {
          const digitsPool = [b.posPhone, b.contactPhone, b.contactWhatsapp]
            .filter(Boolean)
            .map((v) => String(v).replace(/\D/g, ''));
          if (digitsPool.some((d) => d.includes(qDigits))) {
            return true;
          }
        }
        return false;
      });
    }

    // Filtro por tipo/vertical
    if (query?.type) {
      const t = query.type.toLowerCase().trim();
      filtered = filtered.filter((b) => {
        const bType = (b.type || '').toLowerCase();
        const bVertical = (b.posVertical || '').toLowerCase();
        const indCode = ((b.industry as any)?.code || '').toLowerCase();
        const indName = ((b.industry as any)?.name || '').toLowerCase();
        return (
          bType.includes(t) ||
          bVertical.includes(t) ||
          indCode.includes(t) ||
          indName.includes(t)
        );
      });
    }

    // Ordenamiento (por defecto due_date asc)
    const sortBy = query?.sortBy || 'due_date';
    const isDesc = query?.order?.toLowerCase() === 'desc';

    filtered.sort((a, b) => {
      let cmp = 0;
      if (sortBy === 'due_date') {
        if (!a.due_date && !b.due_date) cmp = 0;
        else if (!a.due_date) cmp = 1;
        else if (!b.due_date) cmp = -1;
        else cmp = a.due_date.localeCompare(b.due_date);
      } else if (sortBy === 'name') {
        cmp = (a.name || '').localeCompare(b.name || '');
      } else if (sortBy === 'createdAt') {
        cmp = a.createdAt.getTime() - b.createdAt.getTime();
      } else if (sortBy === 'monthly_amount') {
        cmp = a.monthly_amount - b.monthly_amount;
      } else if (sortBy === 'last_seen_at') {
        if (!a.last_seen_at && !b.last_seen_at) cmp = 0;
        else if (!a.last_seen_at) cmp = 1;
        else if (!b.last_seen_at) cmp = -1;
        else cmp = a.last_seen_at.localeCompare(b.last_seen_at);
      } else if (sortBy === 'last_sale_at') {
        if (!a.last_sale_at && !b.last_sale_at) cmp = 0;
        else if (!a.last_sale_at) cmp = 1;
        else if (!b.last_sale_at) cmp = -1;
        else cmp = a.last_sale_at.localeCompare(b.last_sale_at);
      }

      if (cmp === 0) {
        cmp = (a.name || '').localeCompare(b.name || '');
      }

      return isDesc ? -cmp : cmp;
    });

    if (query?.format === 'array') {
      return filtered;
    }

    return {
      data: filtered,
      counters,
    };
  }

  async getBusinessById(id: string) {
    this.logger.log(`[getBusinessById] Obteniendo detalle de negocio id=${id}`);

    const business = await this.prisma.business.findUnique({
      where: { id },
      include: {
        users: {
          where: { role: UserRole.ENCARGADO },
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            isActive: true,
            createdAt: true,
          },
        },
        orders: {
          take: 10,
          orderBy: { createdAt: 'desc' },
          include: {
            deliveryUser: {
              select: {
                id: true,
                name: true,
                phone: true,
                vehicleType: true,
              },
            },
          },
        },
        memberships: {
          include: { paymentProducts: true },
          orderBy: { endDate: 'desc' },
        },
        commercialAgreement: {
          include: {
            installments: { orderBy: { installmentNumber: 'asc' } },
            payments: { orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }] },
            equipment: { orderBy: { createdAt: 'asc' } },
          },
        },
        productSubscriptions: true,
        industry: {
          select: { id: true, code: true, name: true },
        },
        organization: {
          select: { id: true, name: true },
        },
      },
    });

    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }

    const ordersWithRiders = await this.prisma.order.findMany({
      where: {
        businessId: id,
        deliveryUserId: { not: null },
      },
      select: {
        deliveryUser: {
          select: {
            id: true,
            name: true,
            email: true,
            phone: true,
            vehicleType: true,
            vehiclePlate: true,
            profilePhotoUrl: true,
          },
        },
      },
      distinct: ['deliveryUserId'],
    });

    const riders = ordersWithRiders
      .map((o) => o.deliveryUser)
      .filter((u): u is NonNullable<typeof u> => u !== null);

    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);

    const monthlyOrders = await this.prisma.order.findMany({
      where: {
        businessId: id,
        createdAt: { gte: startOfMonth },
      },
      select: {
        status: true,
        deliveryFee: true,
      },
    });

    const ordersCreatedMonth = monthlyOrders.length;
    const ordersDeliveredMonth = monthlyOrders.filter(
      (o) => o.status === OrderStatus.ENTREGADO,
    ).length;
    const ordersCancelledMonth = monthlyOrders.filter(
      (o) => o.status === OrderStatus.CANCELADO,
    ).length;
    const deliveryRateMonth =
      ordersCreatedMonth > 0
        ? Number(((ordersDeliveredMonth / ordersCreatedMonth) * 100).toFixed(1))
        : 0;

    const businessMemberships = ((business as any).memberships || []).filter(
      (m: any) => !m.productType,
    );

    const activeCoveredSubIds = new Set<string>();
    for (const m of businessMemberships) {
      if (m.status === MembershipStatus.CANCELLED) continue;
      const anchor =
        business.billingAnchorDay ?? getManaguaDateParts(m.startDate).day;
      const dueDate = calculateDueDate(m.startDate, anchor);
      const graceEndsAt = calculateGraceEndsAt(dueDate);
      if (now < graceEndsAt) {
        for (const pp of m.paymentProducts || []) {
          activeCoveredSubIds.add(pp.businessProductSubscriptionId);
        }
      }
    }

    const accountType = normalizeAccountType((business as any).accountType);
    const isNonBilling = isNonBillingAccountType(accountType);
    const contact = formatBusinessContact(business as any);
    const primaryEncargado = (business.users || [])[0] || null;
    const suggestedContact = {
      name: primaryEncargado?.name || null,
      role: primaryEncargado ? 'Encargado' : null,
      phone: normalizeContactPhone(business.posPhone || primaryEncargado?.phone || null),
      whatsapp: normalizeContactPhone(
        (business as any).whatsappNumber || business.posPhone || primaryEncargado?.phone || null,
      ),
      email: primaryEncargado?.email || null,
      address: business.posAddress || null,
      taxId: (business as any).taxId || null,
    };

    const agreement = (business as any).commercialAgreement;
    const coverage = computeBusinessCoverage(
      business,
      agreement,
      businessMemberships,
      now,
    );

    if (isNonBilling || (coverage.source === 'MAINTENANCE_FREE' && coverage.isCovered)) {
      for (const sub of business.productSubscriptions) {
        activeCoveredSubIds.add(sub.id);
      }
    }

    const billing = computeBusinessMembershipBilling(
      business,
      businessMemberships,
      now,
    );

    (billing as any).coverage_source = coverage.source;
    (billing as any).commercial_overdue = coverage.commercialOverdue;
    (billing as any).is_commercial_blocked = coverage.isCommercialBlocked;
    if (isNonBilling) {
      billing.membership_status = 'VIGENTE';
      billing.due_date = null;
      billing.grace_ends_at = null;
      billing.days_until_due = null;
      billing.due_date_date = null;
      billing.is_active = true;
      billing.is_in_grace = false;
      billing.monthly_amount = 0;
    } else if (coverage.source === 'MAINTENANCE_FREE') {
      billing.membership_status = coverage.status;
      billing.due_date = coverage.coveredUntilStr;
      billing.grace_ends_at = coverage.graceEndsAtStr;
      billing.days_until_due = coverage.daysUntilDue;
      billing.due_date_date = coverage.coveredUntil;
      billing.is_active = coverage.isCovered;
      billing.is_in_grace = coverage.isInGrace;
      billing.monthly_amount = 0;
    }

    const isBusinessOperationallyCovered = !coverage.isCommercialBlocked && coverage.isCovered;
    const resolvedProductSubscriptions = business.productSubscriptions.map((sub) => {
      if (isNonBilling) {
        return {
          ...sub,
          status: isSubscriptionActiveForNonBilling(sub)
            ? BusinessProductStatus.ACTIVE
            : BusinessProductStatus.INACTIVE,
        };
      }
      const mode = normalizeProductBillingMode((sub as any).billingMode);
      if (mode === 'OWN_PERIOD' || Boolean((sub as any).isProductTrial)) {
        const own = computeOwnPeriodProductBilling(sub, now);
        const effectiveActive =
          sub.status === BusinessProductStatus.ACTIVE &&
          isBusinessOperationallyCovered &&
          own.isActive;
        return {
          ...sub,
          status: effectiveActive ? BusinessProductStatus.ACTIVE : BusinessProductStatus.INACTIVE,
        };
      }
      const isRiders = business.businessType === BusinessType.EMPRESA_RIDERS;
      const isMembership = sub.productType !== BusinessProductType.DELIVERY || !isRiders;
      if (isMembership && sub.status === BusinessProductStatus.ACTIVE && !activeCoveredSubIds.has(sub.id)) {
        return {
          ...sub,
          status: BusinessProductStatus.INACTIVE,
        };
      }
      return sub;
    });

    const hasPOSActive = resolvedProductSubscriptions.some(
      (s) => s.productType === BusinessProductType.POS && s.status === BusinessProductStatus.ACTIVE,
    );
    const hasTrackDeliActive = resolvedProductSubscriptions.some(
      (s) => s.productType === BusinessProductType.DELIVERY && s.status === BusinessProductStatus.ACTIVE,
    );
    const hasCarteraActive = resolvedProductSubscriptions.some(
      (s) => s.productType === BusinessProductType.CARTERA_COBRO && s.status === BusinessProductStatus.ACTIVE,
    );
    const hasCitasActive = resolvedProductSubscriptions.some(
      (s) => s.productType === BusinessProductType.CITAS && s.status === BusinessProductStatus.ACTIVE,
    );
    const hasPreventaActive = resolvedProductSubscriptions.some(
      (s) => s.productType === BusinessProductType.PREVENTA && s.status === BusinessProductStatus.ACTIVE,
    );

    const posSub = resolvedProductSubscriptions.find(
      (s) => s.productType === BusinessProductType.POS,
    );
    const preventaSub = resolvedProductSubscriptions.find(
      (s) => s.productType === BusinessProductType.PREVENTA,
    );
    const maxRouteSellers = (preventaSub as any)?.maxRouteSellers ?? 4;
    const preventaMonthlyFee = (preventaSub as any)?.preventaMonthlyFee != null
      ? Number((preventaSub as any).preventaMonthlyFee)
      : 30;
    const routeSellersUsed = await this.prisma.user.count({
      where: {
        businessId: id,
        role: UserRole.PREVENTISTA,
        isActive: true,
      },
    });
    const rawSubMap = new Map(business.productSubscriptions.map((s) => [s.id, s]));
    const enrichedProductSubscriptions = resolvedProductSubscriptions.map((sub) => {
      const rawSub = rawSubMap.get(sub.id) || sub;
      const effectiveActive = sub.status === BusinessProductStatus.ACTIVE;
      const productBilling = computeProductBillingSummary(
        rawSub,
        billing,
        isNonBilling,
        effectiveActive,
        now,
      );
      const firstActivatedAt =
        (rawSub as any).firstActivatedAt ?? rawSub.activatedAt ?? null;
      const baseEnriched = {
        ...sub,
        firstActivatedAt,
        since: firstActivatedAt,
        billingMode: productBilling.billingMode,
        monthlyFee: getProductMonthlyFee(rawSub),
        ownBillingAnchorDay: (rawSub as any).ownBillingAnchorDay ?? null,
        ownPeriodStart: (rawSub as any).ownPeriodStart
          ? toManaguaDateString(new Date((rawSub as any).ownPeriodStart))
          : null,
        ownPeriodEnd: (rawSub as any).ownPeriodEnd
          ? toManaguaDateString(new Date((rawSub as any).ownPeriodEnd))
          : null,
        isTrial: productBilling.isTrial,
        trialEndsAt: productBilling.trialEndsAt,
        trialDaysLeft: productBilling.trialDaysLeft,
        postTrialBillingMode: productBilling.postTrialBillingMode,
        trialUsedAt: (rawSub as any).trialUsedAt ?? null,
        billing: productBilling,
      };
      return sub.productType === BusinessProductType.PREVENTA
        ? {
            ...baseEnriched,
            preventaMonthlyFee: (sub as any).preventaMonthlyFee != null
              ? Number((sub as any).preventaMonthlyFee)
              : 30,
            maxRouteSellers: (sub as any).maxRouteSellers ?? 4,
            routeSellersUsed,
          }
        : baseEnriched;
    });

    // 328a / 331a: Lista de próximos cobros del negocio (membresía general + productos OWN_PERIOD no prueba)
    const upcomingCharges: Array<{
      scope: 'MEMBERSHIP' | 'PRODUCT';
      productType: string | null;
      label: string;
      amount: number;
      currency: 'USD' | 'NIO';
      dueDate: string;
      daysUntilDue: number | null;
      billingAnchorDay: number | null;
      status: DerivedMembershipStatus;
    }> = [];

    if (!isNonBilling && !(coverage.source === 'MAINTENANCE_FREE' && coverage.isCovered) && billing.due_date) {
      let membershipChargeAmount = 0;
      let membershipCurrency: 'USD' | 'NIO' = 'USD';
      const activeBizMem = businessMemberships.find(
        (m: any) => m.type !== 'TRIAL' && m.status === MembershipStatus.ACTIVE && Number(m.amount) > 0,
      );
      const sumWithMemUsd = Math.round(
        enrichedProductSubscriptions
          .filter(
            (s) =>
              s.status === BusinessProductStatus.ACTIVE &&
              s.billingMode === 'WITH_MEMBERSHIP' &&
              !s.isTrial,
          )
          .reduce((acc, s) => acc + (s.monthlyFee || 0), 0) * 100,
      ) / 100;

      if (activeBizMem && (activeBizMem.currency || '').toUpperCase() === 'NIO') {
        membershipCurrency = 'NIO';
        const durationDays =
          (new Date(activeBizMem.endDate).getTime() - new Date(activeBizMem.startDate).getTime()) /
          (1000 * 60 * 60 * 24);
        membershipChargeAmount =
          durationDays > 300
            ? Math.round((Number(activeBizMem.amount) / 12) * 100) / 100
            : Math.round(Number(activeBizMem.amount) * 100) / 100;
      } else if (sumWithMemUsd > 0) {
        membershipCurrency = 'USD';
        membershipChargeAmount = sumWithMemUsd;
      } else if (activeBizMem) {
        membershipCurrency = 'USD';
        const durationDays =
          (new Date(activeBizMem.endDate).getTime() - new Date(activeBizMem.startDate).getTime()) /
          (1000 * 60 * 60 * 24);
        membershipChargeAmount =
          durationDays > 300
            ? Math.round((Number(activeBizMem.amount) / 12) * 100) / 100
            : Math.round(Number(activeBizMem.amount) * 100) / 100;
      }

      if (membershipChargeAmount > 0) {
        const withMembershipNames = enrichedProductSubscriptions
          .filter(
            (s) =>
              s.status === BusinessProductStatus.ACTIVE &&
              s.billingMode === 'WITH_MEMBERSHIP' &&
              !s.isTrial,
          )
          .map((s) => getProductDisplayName(s.productType));
        upcomingCharges.push({
          scope: 'MEMBERSHIP',
          productType: null,
          label: withMembershipNames.length > 0 ? withMembershipNames.join(' + ') : 'Membresía del negocio',
          amount: membershipChargeAmount,
          currency: membershipCurrency,
          dueDate: billing.due_date,
          daysUntilDue: billing.days_until_due,
          billingAnchorDay: billing.billing_anchor_day,
          status: billing.membership_status,
        });
      }
    }

    if (!isNonBilling) {
      for (const s of enrichedProductSubscriptions) {
        if (
          s.billingMode === 'OWN_PERIOD' &&
          !s.isTrial &&
          s.billing.nextChargeDate &&
          s.billing.nextChargeAmount !== null
        ) {
          upcomingCharges.push({
            scope: 'PRODUCT',
            productType: s.productType,
            label: getProductDisplayName(s.productType),
            amount: s.billing.nextChargeAmount,
            currency: 'USD',
            dueDate: s.billing.nextChargeDate,
            daysUntilDue: s.billing.daysUntilDue,
            billingAnchorDay: s.billing.billingAnchorDay,
            status: s.billing.status,
          });
        }
      }
    }

    // 331a (A3 + A5): Resumen de cuenta separado por concepto + detección de pagos solapados
    const accountSummary = this.buildAccountPaymentSummary(
      (business as any).memberships || [],
      enrichedProductSubscriptions,
    );

    upcomingCharges.sort((a, b) => a.dueDate.localeCompare(b.dueDate));
    const maxDevices = posSub?.maxDevices ?? null;
    const maxMobileDevices = (posSub as any)?.maxMobileDevices ?? 0;
    const activeDevices = await this.prisma.posDevice.count({
      where: { businessId: id, status: PosDeviceStatus.ACTIVE, category: 'DESKTOP' },
    });
    const activeMobileDevices = await this.prisma.posDevice.count({
      where: {
        businessId: id,
        status: PosDeviceStatus.ACTIVE,
        category: 'MOBILE',
        deviceScope: 'POS',
      },
    });
    const activePreventaMobileDevices = await this.prisma.posDevice.count({
      where: {
        businessId: id,
        status: PosDeviceStatus.ACTIVE,
        category: 'MOBILE',
        deviceScope: 'PREVENTA',
      },
    });

    const userUsage = await this.userQuotaService.getUsage(id);

    return {
      id: business.id,
      name: business.name,
      accountType,
      contact,
      suggestedContact,
      contactName: contact.name,
      contactRole: contact.role,
      contactPhone: contact.phone,
      contactWhatsapp: contact.whatsapp,
      contactEmail: contact.email,
      contactAddress: contact.address,
      contactMunicipality: contact.municipality,
      contactDepartment: contact.department,
      contactTaxId: contact.taxId,
      contactNotes: contact.notes,
      type: business.type,
      logoUrl: business.logoUrl,
      latitude: business.latitude,
      longitude: business.longitude,
      defaultGeofenceRadiusM: business.defaultGeofenceRadiusM,
      isActive: business.isActive,
      posAddress: business.posAddress,
      posPhone: business.posPhone,
      currency: business.currency,
      businessType: business.businessType,
      commissionRate: business.commissionRate,
      altCommissionRate: business.altCommissionRate,
      altCommissionDistanceKm: business.altCommissionDistanceKm,
      dispatchTimeoutMin: business.dispatchTimeoutMin,
      pricingModel: business.pricingModel,
      baseRate: business.baseRate,
      ratePerKm: business.ratePerKm,
      freeZoneKm: business.freeZoneKm,
      minRate: business.minRate,
      maxRate: business.maxRate,
      pricingZones: (business as any).pricingZones ?? null,
      whatsappNumber: (business as any).whatsappNumber ?? null,
      whatsappDisplay: (business as any).whatsappDisplay ?? null,
      industryId: business.industryId,
      industry: business.industry,
      organizationId: business.organizationId ?? null,
      organization: (business as any).organization ?? null,
      usesVariants: business.usesVariants,
      tracksBatches: business.tracksBatches,
      useListPrice: business.useListPrice,
      defaultMarkupPct: business.defaultMarkupPct,
      autoUpdatePriceOnPurchase: business.autoUpdatePriceOnPurchase,
      twoStepSaleEnabled: business.twoStepSaleEnabled,
      twoStepTicketTtlHours: business.twoStepTicketTtlHours,
      distributorFeaturesEnabled: Boolean((business as any).distributorFeaturesEnabled),
      warrantiesEnabled: Boolean((business as any).warrantiesEnabled),
      warrantyReplacementPolicy: (business as any).warrantyReplacementPolicy || 'CONTINUE_ORIGINAL',
      warrantyMaxReplacementsPerUnit: (business as any).warrantyMaxReplacementsPerUnit ?? null,
      warrantyLimitAction: (business as any).warrantyLimitAction || 'REQUIRE_AUTHORIZATION',
      aiInvoiceScanEnabled: Boolean((business as any).aiInvoiceScanEnabled),
      cobrosMultiUnitEnabled: Boolean((business as any).cobrosMultiUnitEnabled),
      cobrosDisbursementsEnabled: Boolean((business as any).cobrosDisbursementsEnabled),
      userPermissionsEnabled: Boolean((business as any).userPermissionsEnabled),
      warehousesEnabled: Boolean((business as any).warehousesEnabled),
      aiInvoiceScanDailyLimit: Number((business as any).aiInvoiceScanDailyLimit ?? 30),
      deliveryChannelEnabled: business.deliveryChannelEnabled,
      pedidosYaChannelEnabled: business.pedidosYaChannelEnabled,
      twoStepMinVersion: (await this.clientVersionService.getTwoStepMinVersion()) || null,
      posVertical: business.posVertical,
      salonProfile: business.salonProfile,
      createdAt: business.createdAt,
      encargados: business.users,
      riders,
      recentOrders: business.orders,
      monthlyMetrics: {
        ordersCreated: ordersCreatedMonth,
        ordersDelivered: ordersDeliveredMonth,
        ordersCancelled: ordersCancelledMonth,
        deliveryRate: deliveryRateMonth,
      },
      productSubscriptions: enrichedProductSubscriptions,
      hasPOS: hasPOSActive,
      hasTrackDeli: hasTrackDeliActive,
      hasCarteraCobro: hasCarteraActive,
      hasCitas: hasCitasActive,
      hasPreventa: hasPreventaActive,
      preventaMonthlyFee,
      maxRouteSellers,
      routeSellersUsed,
      maxDevices,
      maxMobileDevices,
      activeMobileDevices,
      activePreventaMobileDevices,
      preventaMobileDevices: {
        active: activePreventaMobileDevices,
        allowed: hasPreventaActive ? (maxRouteSellers ?? 4) : 0,
      },
      backofficeTier: (posSub as any)?.backofficeTier ?? 'BASIC',
      trialHours: (posSub as any)?.trialHours ?? null,
      trialStartedAt: (posSub as any)?.trialStartedAt ?? null,
      trialEndsAt: (posSub as any)?.trialEndsAt ?? null,
      activeDevices,
      userUsage,
      billing_anchor_day: billing.billing_anchor_day,
      current_period_start: billing.current_period_start,
      due_date: billing.due_date,
      grace_ends_at: billing.grace_ends_at,
      membership_status: billing.membership_status,
      days_until_due: billing.days_until_due,
      coverage_source: coverage.source,
      maintenance_free_ends_at: agreement?.maintenanceFreeEndsAt
        ? toManaguaDateString(new Date(agreement.maintenanceFreeEndsAt))
        : null,
      commercial_overdue: coverage.commercialOverdue,
      commercialAgreement: (business as any).commercialAgreement ?? null,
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
      upcomingCharges,
      accountSummary: {
        membership: accountSummary.membership,
        products: accountSummary.products,
        totalPaidByCurrency: accountSummary.totalPaidByCurrency,
      },
      overlappingPayments: accountSummary.overlappingPayments,
    };
  }

  async toggleBusiness(id: string) {
    this.logger.log(`[toggleBusiness] Cambiando estado de negocio id=${id}`);

    const business = await this.prisma.business.findUnique({
      where: { id },
    });

    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }

    const newStatus = !business.isActive;

    const updated = await this.prisma.business.update({
      where: { id },
      data: { isActive: newStatus },
    });

    if (!newStatus) {
      this.logger.warn(
        `[toggleBusiness] Negocio id=${id} desactivado. Verificando pedidos activos...`,
      );
      const activeOrdersCount = await this.prisma.order.count({
        where: {
          businessId: id,
          status: { in: ACTIVE_ORDER_STATUSES },
        },
      });
      if (activeOrdersCount > 0) {
        this.logger.warn(
          `[toggleBusiness] Negocio id=${id} tiene ${activeOrdersCount} pedidos activos en curso.`,
        );
      }
    }

    this.logger.log(
      `[toggleBusiness] OK businessId=${id}, isActive=${updated.isActive}`,
    );

    return {
      id: updated.id,
      name: updated.name,
      isActive: updated.isActive,
    };
  }

  async createBusiness(dto: CreateBusinessSuperAdminDto, createdBy: string = 'system-superadmin') {
    this.logger.log(`[createBusiness] Creando negocio '${dto.name}'`);

    const cleanOrgId = dto.organizationId?.trim() || null;
    const cleanSourceBusinessId = dto.sourceBusinessId?.trim() || null;
    const cleanManagerUserId = dto.managerUserId?.trim() || null;
    const cleanOwnerUserId = dto.ownerUserId?.trim() || null;
    const cleanGroupName = dto.groupName?.trim() || null;

    const effectiveBranchMode: 'SINGLE' | 'NEW_GROUP' | 'EXISTING_GROUP' =
      dto.branchMode ||
      (cleanOrgId || cleanSourceBusinessId ? 'EXISTING_GROUP' : 'SINGLE');

    if (effectiveBranchMode === 'EXISTING_GROUP' && !cleanOrgId && !cleanSourceBusinessId) {
      throw new BadRequestException(
        'Para agregar una sucursal a un grupo existente debés indicar organizationId o sourceBusinessId.',
      );
    }

    if (effectiveBranchMode === 'NEW_GROUP' && dto.managerMode === 'EXISTING') {
      throw new BadRequestException(
        'Al crear un grupo nuevo el encargado debe ser un usuario nuevo (managerMode: NEW).',
      );
    }

    if (dto.managerMode === 'EXISTING' && !cleanManagerUserId) {
      throw new BadRequestException(
        'Debés indicar managerUserId cuando managerMode es EXISTING.',
      );
    }

    const hasExplicitEncargado = Boolean(
      dto.encargado && (dto.encargado.email || dto.encargado.password || dto.encargado.name),
    );

    const isExistingManagerMode =
      effectiveBranchMode === 'EXISTING_GROUP' &&
      (dto.managerMode === 'EXISTING' || (!dto.managerMode && Boolean(cleanManagerUserId)));

    // SINGLE y NEW_GROUP siempre crean encargado; en EXISTING_GROUP depende de managerMode (o compatibilidad 341d)
    const shouldCreateEncargado =
      effectiveBranchMode === 'SINGLE' || effectiveBranchMode === 'NEW_GROUP'
        ? true
        : isExistingManagerMode
          ? false
          : dto.managerMode === 'NEW'
            ? true
            : hasExplicitEncargado;

    const effectiveProductsMode: 'SHARED' | 'COPY_ONCE' | 'EMPTY' =
      effectiveBranchMode === 'EXISTING_GROUP'
        ? dto.productsMode || (dto.branchMode === 'EXISTING_GROUP' ? 'SHARED' : 'EMPTY')
        : 'EMPTY';

    let email: string | null = dto.encargado?.email
      ? normalizeUserEmail(dto.encargado.email)
      : null;
    let plainPassword: string | null = dto.encargado?.password || null;
    let encargadoName: string | null = dto.encargado?.name || `Encargado ${dto.name}`;
    let passwordHash: string | null = null;

    if (shouldCreateEncargado) {
      if (!email || !plainPassword) {
        const generated = generateBusinessCredentials(dto.name);
        email = email || normalizeUserEmail(generated.email);
        plainPassword = plainPassword || generated.password;
      } else {
        email = normalizeUserEmail(email);
      }

      const existingUser = await findConflictingUserByEmail(this.prisma, email);

      if (existingUser) {
        throw new ConflictException(`El correo '${email}' ya está registrado`);
      }

      passwordHash = await bcrypt.hash(plainPassword, 10);
    } else {
      email = null;
      plainPassword = null;
      encargadoName = null;
    }
    const now = new Date();
    const isRiders = dto.businessType === BusinessType.EMPRESA_RIDERS;
    const hasDelivery = dto.hasDelivery ?? false;
    const hasPOS = dto.hasPOS ?? false;
    const hasCarteraCobro = dto.hasCarteraCobro ?? false;
    const hasCitas = dto.hasCitas ?? false;
    const hasCobros = dto.hasCobros ?? false;

    const productConfigTypes = new Set(
      Array.isArray(dto.productConfigs)
        ? dto.productConfigs.map((pc) => pc?.productType).filter(Boolean)
        : [],
    );
    const hasCobrosEffective = hasCobros || productConfigTypes.has(BusinessProductType.COBROS);
    const resolvedCobrosVertical = hasCobrosEffective
      ? normalizeCobrosVertical(dto.cobrosVertical)
      : null;
    if (hasCobrosEffective && !resolvedCobrosVertical) {
      throw new BadRequestException(
        'Debés indicar una vertical válida para NEXOL Cobros (COLEGIO, AGUA o GENERICO).',
      );
    }
    const isCobrosOnly =
      hasCobrosEffective &&
      !hasDelivery &&
      !productConfigTypes.has(BusinessProductType.DELIVERY) &&
      !hasPOS &&
      !productConfigTypes.has(BusinessProductType.POS) &&
      !hasCarteraCobro &&
      !productConfigTypes.has(BusinessProductType.CARTERA_COBRO) &&
      !hasCitas &&
      !productConfigTypes.has(BusinessProductType.CITAS) &&
      !Boolean(dto.hasPreventa) &&
      !productConfigTypes.has(BusinessProductType.PREVENTA);

    const webAdminEnabled = dto.webAdminEnabled !== undefined ? dto.webAdminEnabled : true;
    let webBillingEnabled = dto.webBillingEnabled !== undefined ? dto.webBillingEnabled : false;
    const maxWebDevices = dto.maxWebDevices !== undefined ? dto.maxWebDevices : 2;
    const webBillingMonthlyUsd =
      dto.webBillingMonthlyUsd !== undefined && dto.webBillingMonthlyUsd !== null
        ? Number(dto.webBillingMonthlyUsd)
        : null;

    if (hasPOS) {
      if (webBillingEnabled && !webAdminEnabled) {
        throw new BadRequestException(
          'La emisión de comprobantes web requiere que el acceso a la web admin esté habilitado',
        );
      }
      if (!webAdminEnabled) {
        webBillingEnabled = false;
      }
      if (webBillingMonthlyUsd !== null && webBillingMonthlyUsd < 0) {
        throw new BadRequestException(
          'La tarifa mensual de comprobantes web no puede ser negativa',
        );
      }
      if (maxWebDevices !== null && maxWebDevices < 0) {
        throw new BadRequestException('maxWebDevices no puede ser negativo');
      }
    }

    const result = await this.prisma.$transaction(
      async (tx) => {
        // 341d / 345a: Resolver o crear grupo y validar rubro dentro de la misma transacción
        let resolvedOrgId: string | null = null;
        let resolvedOrgName: string | null = null;
        let resolvedOrgIndustryId: string | null = null;
        let orgSharedCatalogEnabled = false;
        let orgWasCreated = false;
        let orgIndustry: { id: string; name: string } | null = null;
        let resolvedSourceBusinessId: string | null = cleanSourceBusinessId;

        if (effectiveBranchMode === 'EXISTING_GROUP') {
          let sourceBiz: {
            id: string;
            name: string;
            organizationId: string | null;
            industryId: string | null;
            industry: { id: string; name: string } | null;
          } | null = null;

          if (cleanSourceBusinessId) {
            sourceBiz = await tx.business.findUnique({
              where: { id: cleanSourceBusinessId },
              select: {
                id: true,
                name: true,
                organizationId: true,
                industryId: true,
                industry: { select: { id: true, name: true } },
              },
            });
            if (!sourceBiz) {
              throw new NotFoundException({
                statusCode: 404,
                error: 'Not Found',
                code: 'SOURCE_BUSINESS_NOT_FOUND',
                message: 'La sucursal de origen indicada no existe.',
              });
            }
          }

          if (sourceBiz && !sourceBiz.organizationId && !cleanOrgId) {
            // 345a (#4): Negocio existente sin grupo -> crear grupo y vincular negocio origen + dueño
            let ownerUser: { id: string; name: string; email: string } | null = null;
            if (cleanOwnerUserId) {
              const candidate = await tx.user.findFirst({
                where: {
                  id: cleanOwnerUserId,
                  businessId: sourceBiz.id,
                  isActive: true,
                },
                select: { id: true, name: true, email: true },
              });
              if (!candidate) {
                throw new BadRequestException(
                  'El ownerUserId indicado debe ser un usuario activo del negocio de origen.',
                );
              }
              ownerUser = candidate;
            } else {
              ownerUser = await tx.user.findFirst({
                where: {
                  businessId: sourceBiz.id,
                  role: UserRole.ENCARGADO,
                  isActive: true,
                },
                orderBy: { createdAt: 'asc' },
                select: { id: true, name: true, email: true },
              });
              if (!ownerUser) {
                throw new BadRequestException(
                  'Debés indicar ownerUserId (un usuario activo del negocio de origen) para crear el grupo.',
                );
              }
            }

            const createdGroup = await tx.organization.create({
              data: {
                name: cleanGroupName || sourceBiz.name,
                industryId: sourceBiz.industryId || null,
                sharedCatalogEnabled: false,
              },
            });

            await tx.business.update({
              where: { id: sourceBiz.id },
              data: { organizationId: createdGroup.id },
            });

            await tx.organizationOwner.create({
              data: {
                organizationId: createdGroup.id,
                userId: ownerUser.id,
                createdById: createdBy,
              },
            });

            resolvedOrgId = createdGroup.id;
            resolvedOrgName = createdGroup.name;
            resolvedOrgIndustryId = createdGroup.industryId;
            orgSharedCatalogEnabled = false;
            orgWasCreated = true;
            orgIndustry = sourceBiz.industry || null;
            resolvedSourceBusinessId = sourceBiz.id;
          } else {
            const targetOrgId = cleanOrgId || sourceBiz?.organizationId || null;
            if (!targetOrgId) {
              throw new BadRequestException('Debés indicar un grupo válido.');
            }
            if (sourceBiz && sourceBiz.organizationId !== targetOrgId) {
              throw new BadRequestException(
                'La sucursal de origen indicada no pertenece al grupo seleccionado.',
              );
            }

            const org = await tx.organization.findUnique({
              where: { id: targetOrgId },
              include: {
                industry: { select: { id: true, name: true } },
                businesses: {
                  where: { isActive: true },
                  orderBy: { createdAt: 'asc' },
                  include: {
                    industry: { select: { id: true, name: true } },
                  },
                },
              },
            });
            if (!org) {
              throw new NotFoundException({
                statusCode: 404,
                error: 'Not Found',
                code: 'ORGANIZATION_NOT_FOUND',
                message: 'El grupo indicado no existe.',
              });
            }

            resolvedOrgId = org.id;
            resolvedOrgName = org.name;
            resolvedOrgIndustryId = org.industryId ?? null;
            orgSharedCatalogEnabled = Boolean(org.sharedCatalogEnabled);
            orgIndustry =
              org.industry || org.businesses.find((b) => b.industry)?.industry || null;
            if (!resolvedSourceBusinessId && org.businesses.length > 0) {
              resolvedSourceBusinessId = org.businesses[0].id;
            }
          }
        }

        let targetIndustry: any = null;
        if (dto.industryId) {
          targetIndustry = await tx.industry.findUnique({
            where: { id: dto.industryId },
            include: { fieldTemplates: { orderBy: { order: 'asc' } } },
          });
          if (!targetIndustry) {
            throw new NotFoundException(`La industria con ID '${dto.industryId}' no existe`);
          }
        } else if (orgIndustry) {
          targetIndustry = await tx.industry.findUnique({
            where: { id: orgIndustry.id },
            include: { fieldTemplates: { orderBy: { order: 'asc' } } },
          });
        } else {
          targetIndustry = await tx.industry.findUnique({
            where: { code: 'general' },
            include: { fieldTemplates: { orderBy: { order: 'asc' } } },
          });
        }

        if (effectiveBranchMode === 'EXISTING_GROUP') {
          if (!targetIndustry) {
            throw new ConflictException({
              statusCode: 409,
              error: 'Conflict',
              code: 'ORGANIZATION_INDUSTRY_MISMATCH',
              message: 'El negocio debe tener un rubro definido para vincularlo a un grupo.',
              organizationIndustry: orgIndustry,
              businessIndustry: null,
            });
          }
          if (orgIndustry && orgIndustry.id !== targetIndustry.id) {
            throw new ConflictException({
              statusCode: 409,
              error: 'Conflict',
              code: 'ORGANIZATION_INDUSTRY_MISMATCH',
              message: `Este grupo agrupa negocios de rubro ${orgIndustry.name}; este negocio es de rubro ${targetIndustry.name}.`,
              organizationIndustry: {
                id: orgIndustry.id,
                name: orgIndustry.name,
              },
              businessIndustry: {
                id: targetIndustry.id,
                name: targetIndustry.name,
              },
            });
          }
          if (resolvedOrgId && !resolvedOrgIndustryId && targetIndustry) {
            await tx.organization.update({
              where: { id: resolvedOrgId },
              data: { industryId: targetIndustry.id },
            });
            resolvedOrgIndustryId = targetIndustry.id;
          }
        } else if (effectiveBranchMode === 'NEW_GROUP') {
          const createdGroup = await tx.organization.create({
            data: {
              name: cleanGroupName || dto.name.trim(),
              industryId: targetIndustry?.id || null,
              sharedCatalogEnabled: Boolean(dto.enableSharedCatalog),
            },
          });
          resolvedOrgId = createdGroup.id;
          resolvedOrgName = createdGroup.name;
          resolvedOrgIndustryId = createdGroup.industryId;
          orgSharedCatalogEnabled = Boolean(createdGroup.sharedCatalogEnabled);
          orgWasCreated = true;
        }

        const resolvedPosVertical = dto.posVertical || targetIndustry?.posVertical || PosVertical.RESTAURANTE;

        const isTallerIndustry =
          targetIndustry?.code === 'taller' ||
          targetIndustry?.name?.toLowerCase().includes('taller') ||
          dto.type?.toLowerCase().includes('taller');

        const resolvedSalonProfile =
          dto.salonProfile || (isTallerIndustry ? 'TALLER' : 'RESTAURANTE');

        const isDistributorIndustry =
          Boolean(targetIndustry?.code?.toLowerCase().includes('distribuidor')) ||
          Boolean(targetIndustry?.name?.toLowerCase().includes('distribuidor'));

        const business = await tx.business.create({
          data: {
            name: dto.name,
            type: dto.type || null,
            industryId: targetIndustry?.id || null,
            organizationId: resolvedOrgId,
            usesVariants: targetIndustry?.usesVariants ?? false,
            tracksBatches: dto.tracksBatches !== undefined ? dto.tracksBatches : (targetIndustry?.tracksBatches || targetIndustry?.code === 'farmacia' || false),
            useListPrice: dto.useListPrice !== undefined ? dto.useListPrice : (targetIndustry?.code === 'farmacia' || false),
            defaultMarkupPct: dto.defaultMarkupPct !== undefined ? dto.defaultMarkupPct : null,
            autoUpdatePriceOnPurchase: dto.autoUpdatePriceOnPurchase !== undefined ? dto.autoUpdatePriceOnPurchase : false,
            twoStepSaleEnabled: dto.twoStepSaleEnabled !== undefined ? dto.twoStepSaleEnabled : false,
            twoStepTicketTtlHours: dto.twoStepTicketTtlHours !== undefined ? dto.twoStepTicketTtlHours : 4,
            distributorFeaturesEnabled:
              dto.distributorFeaturesEnabled !== undefined
                ? dto.distributorFeaturesEnabled
                : isDistributorIndustry,
            warrantiesEnabled:
              dto.warrantiesEnabled !== undefined ? dto.warrantiesEnabled : false,
            userPermissionsEnabled:
              dto.userPermissionsEnabled !== undefined ? dto.userPermissionsEnabled : false,
            warrantyReplacementPolicy:
              dto.warrantyReplacementPolicy || 'CONTINUE_ORIGINAL',
            warrantyMaxReplacementsPerUnit:
              dto.warrantyMaxReplacementsPerUnit !== undefined
                ? dto.warrantyMaxReplacementsPerUnit
                : 1,
            warrantyLimitAction:
              dto.warrantyLimitAction || 'REQUIRE_AUTHORIZATION',
            deliveryChannelEnabled: dto.deliveryChannelEnabled !== undefined ? dto.deliveryChannelEnabled : false,
            pedidosYaChannelEnabled: dto.pedidosYaChannelEnabled !== undefined ? dto.pedidosYaChannelEnabled : false,
            businessType: dto.businessType || BusinessType.NEGOCIO,
            commissionRate: dto.commissionRate ?? 0.15,
            altCommissionRate: dto.altCommissionRate ?? 0.12,
            altCommissionDistanceKm: dto.altCommissionDistanceKm ?? 40,
            dispatchTimeoutMin: dto.dispatchTimeoutMin ?? 3,
            whatsappNumber: dto.whatsappNumber || null,
            whatsappDisplay: dto.whatsappDisplay || null,
            isActive: true,
            hasTrackDeli: hasDelivery,
            hasPOS: hasPOS,
            hasCarteraCobro: hasCarteraCobro,
            hasCitas: hasCitas,
            posVertical: resolvedPosVertical,
            salonProfile: resolvedSalonProfile,
          },
        });

      if (!isCobrosOnly) {
        if (targetIndustry?.fieldTemplates && targetIndustry.fieldTemplates.length > 0) {
          for (const tmpl of targetIndustry.fieldTemplates) {
            await tx.productFieldDefinition.create({
              data: {
                businessId: business.id,
                key: tmpl.key,
                label: tmpl.label,
                dataType: tmpl.dataType,
                required: tmpl.required,
                options: tmpl.options as any,
                helpText: tmpl.helpText ?? null,
                order: tmpl.order,
                searchable: tmpl.searchable,
                showInPos: tmpl.showInPos,
                allowCreateInline: tmpl.allowCreateInline ?? true,
                isActive: true,
              },
            });
          }
        }

        // 294a: Sembrar las 10 unidades de medida por defecto del sistema para el nuevo negocio
        await tx.posUnit.createMany({
          data: [
            { businessId: business.id, code: 'UND', name: 'Unidad', allowsDecimals: false, isSystem: true, isActive: true, sortOrder: 1 },
            { businessId: business.id, code: 'LB', name: 'Libra', allowsDecimals: true, isSystem: true, isActive: true, sortOrder: 2 },
            { businessId: business.id, code: 'KG', name: 'Kilo', allowsDecimals: true, isSystem: true, isActive: true, sortOrder: 3 },
            { businessId: business.id, code: 'ONZ', name: 'Onza', allowsDecimals: true, isSystem: true, isActive: true, sortOrder: 4 },
            { businessId: business.id, code: 'GR', name: 'Gramo', allowsDecimals: true, isSystem: true, isActive: true, sortOrder: 5 },
            { businessId: business.id, code: 'LT', name: 'Litro', allowsDecimals: true, isSystem: true, isActive: true, sortOrder: 6 },
            { businessId: business.id, code: 'ML', name: 'Mililitro', allowsDecimals: true, isSystem: true, isActive: true, sortOrder: 7 },
            { businessId: business.id, code: 'GAL', name: 'Galón', allowsDecimals: true, isSystem: true, isActive: true, sortOrder: 8 },
            { businessId: business.id, code: 'MT', name: 'Metro', allowsDecimals: true, isSystem: true, isActive: true, sortOrder: 9 },
            { businessId: business.id, code: 'YD', name: 'Yarda', allowsDecimals: true, isSystem: true, isActive: true, sortOrder: 10 },
          ],
          skipDuplicates: true,
        });
      }

      const encargado = shouldCreateEncargado
        ? await tx.user.create({
            data: {
              name: encargadoName!,
              email: email!,
              passwordHash: passwordHash!,
              role: UserRole.ENCARGADO,
              businessId: business.id,
              isActive: true,
            },
          })
        : null;

      // 345a (#1): Si es NEW_GROUP, el dueño/encargado del negocio queda automáticamente como dueño del grupo
      if (effectiveBranchMode === 'NEW_GROUP' && resolvedOrgId && encargado) {
        await tx.organizationOwner.create({
          data: {
            organizationId: resolvedOrgId,
            userId: encargado.id,
            createdById: createdBy,
          },
        });
      }

      // 345a (#3): Si managerMode = EXISTING, dar acceso ENCARGADO a un usuario existente del grupo
      let managerAccess: {
        userId: string;
        name: string;
        email: string;
        role: UserRole;
        businessId: string;
      } | null = null;
      if (isExistingManagerMode && cleanManagerUserId && resolvedOrgId) {
        const candidate = await tx.user.findUnique({
          where: { id: cleanManagerUserId },
          include: {
            business: { select: { id: true, organizationId: true } },
            ownedOrganizations: {
              where: { organizationId: resolvedOrgId },
              select: { id: true },
            },
            businessAccesses: {
              where: { business: { organizationId: resolvedOrgId } },
              select: { id: true },
            },
          },
        });

        const belongsToGroup = Boolean(
          candidate &&
            candidate.isActive &&
            (candidate.business?.organizationId === resolvedOrgId ||
              candidate.ownedOrganizations.length > 0 ||
              candidate.businessAccesses.length > 0),
        );

        if (!belongsToGroup || !candidate) {
          throw new BadRequestException(
            'El encargado seleccionado debe ser un usuario activo perteneciente al mismo grupo.',
          );
        }

        if (candidate.role !== UserRole.ENCARGADO) {
          throw new BadRequestException(
            'El usuario seleccionado como encargado existente debe tener rol ENCARGADO.',
          );
        }

        await tx.userBusinessAccess.upsert({
          where: {
            userId_businessId: {
              userId: candidate.id,
              businessId: business.id,
            },
          },
          create: {
            userId: candidate.id,
            businessId: business.id,
            role: UserRole.ENCARGADO,
            createdById: createdBy,
          },
          update: {
            role: UserRole.ENCARGADO,
            createdById: createdBy,
          },
        });

        managerAccess = {
          userId: candidate.id,
          name: candidate.name,
          email: candidate.email,
          role: UserRole.ENCARGADO,
          businessId: business.id,
        };
      }

      // 1. Activar subscripciones seleccionadas y registrar items para Membresía
      // 331a (B5): Permitir configuración por producto (billingMode, trialDays, tarifa, maxRouteSellers)
      const nowPartsForInit = getManaguaDateParts(now);
      const todayMidnightInit = createManaguaDate(
        nowPartsForInit.year,
        nowPartsForInit.month,
        nowPartsForInit.day,
        0,
        0,
        0,
        0,
      );
      const productConfigMap = new Map<
        BusinessProductType,
        {
          monthlyPrice?: number;
          maxRouteSellers?: number;
          billingMode?: 'WITH_MEMBERSHIP' | 'OWN_PERIOD';
          trialDays?: number;
        }
      >();
      if (Array.isArray(dto.productConfigs)) {
        for (const pc of dto.productConfigs) {
          if (pc?.productType) {
            productConfigMap.set(pc.productType, pc);
          }
        }
      }

      const resolveAddonBillingInit = (
        pType: BusinessProductType,
        flatMode?: 'WITH_MEMBERSHIP' | 'OWN_PERIOD',
        flatTrialDays?: number,
      ) => {
        const cfg = productConfigMap.get(pType);
        const requestedMode = normalizeProductBillingMode(cfg?.billingMode ?? flatMode);
        const rawTrialDays = cfg?.trialDays ?? flatTrialDays;
        const hasTrial = rawTrialDays !== undefined && rawTrialDays !== null;

        if (hasTrial) {
          const days = Number(rawTrialDays);
          if (!Number.isInteger(days) || days < 1 || days > 30) {
            throw new BadRequestException({
              statusCode: 400,
              error: 'Bad Request',
              code: 'INVALID_TRIAL_DAYS',
              message: 'Los días de prueba deben estar entre 1 y 30.',
            });
          }
          const rawEnd = new Date(todayMidnightInit.getTime() + days * 24 * 60 * 60 * 1000);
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
          return {
            isTrial: true,
            trialDays: days,
            trialEndDate,
            requestedMode,
            subFields: {
              billingMode: 'OWN_PERIOD',
              ownBillingAnchorDay: null,
              ownPeriodStart: todayMidnightInit,
              ownPeriodEnd: trialEndDate,
              isProductTrial: true,
              productTrialEndsAt: trialEndDate,
              postTrialBillingMode: requestedMode,
              trialUsedAt: now,
            },
            includeInBusinessMembership: false,
          };
        }

        if (requestedMode === 'OWN_PERIOD') {
          const anchorDay = nowPartsForInit.day;
          const endDate = calculateDueDate(todayMidnightInit, anchorDay);
          return {
            isTrial: false,
            trialDays: null,
            trialEndDate: null,
            requestedMode,
            subFields: {
              billingMode: 'OWN_PERIOD',
              ownBillingAnchorDay: anchorDay,
              ownPeriodStart: todayMidnightInit,
              ownPeriodEnd: endDate,
              isProductTrial: false,
              productTrialEndsAt: null,
              postTrialBillingMode: null,
            },
            includeInBusinessMembership: false,
          };
        }

        return {
          isTrial: false,
          trialDays: null,
          trialEndDate: null,
          requestedMode: 'WITH_MEMBERSHIP' as const,
          subFields: {
            billingMode: 'WITH_MEMBERSHIP',
            ownBillingAnchorDay: null,
            ownPeriodStart: null,
            ownPeriodEnd: null,
            isProductTrial: false,
            productTrialEndsAt: null,
            postTrialBillingMode: null,
          },
          includeInBusinessMembership: true,
        };
      };

      const createProductTrialMembership = async (
        subId: string,
        pType: BusinessProductType,
        trialDays: number,
        trialEndDate: Date,
      ) => {
        await tx.membership.create({
          data: {
            businessId: business.id,
            productType: pType,
            type: MembershipType.TRIAL,
            startDate: todayMidnightInit,
            endDate: trialEndDate,
            amount: new Prisma.Decimal(0),
            currency: 'USD',
            paymentMethod: PaymentMethod.OTRO,
            paidAt: null,
            notes: `Prueba gratis inicial de ${getProductDisplayName(pType)} (${trialDays} días)`,
            status: MembershipStatus.ACTIVE,
            createdBy,
            paymentProducts: {
              create: [
                {
                  businessProductSubscriptionId: subId,
                  amountAttributed: new Prisma.Decimal(0),
                },
              ],
            },
          },
        });
      };

      const membershipPaymentProducts: Array<{
        businessProductSubscriptionId: string;
        amountAttributed: number | null;
        productType: BusinessProductType;
      }> = [];

      // A) DELIVERY
      const hasDeliveryEffective =
        hasDelivery || productConfigMap.has(BusinessProductType.DELIVERY);
      if (hasDeliveryEffective) {
        const delCfg = productConfigMap.get(BusinessProductType.DELIVERY);
        const deliveryFee = !isRiders
          ? (delCfg?.monthlyPrice !== undefined
              ? Number(delCfg.monthlyPrice)
              : dto.deliveryMonthlyFee !== undefined && dto.deliveryMonthlyFee !== null
                ? Number(dto.deliveryMonthlyFee)
                : 35.00)
          : null;
        const delBilling = !isRiders
          ? resolveAddonBillingInit(
              BusinessProductType.DELIVERY,
              dto.deliveryBillingMode,
              dto.deliveryTrialDays,
            )
          : null;

        const deliverySub = await tx.businessProductSubscription.create({
          data: {
            businessId: business.id,
            productType: BusinessProductType.DELIVERY,
            status: BusinessProductStatus.ACTIVE,
            commissionRate: isRiders ? new Prisma.Decimal(dto.commissionRate ?? 0.15) : null,
            altCommissionRate: isRiders ? new Prisma.Decimal(dto.altCommissionRate ?? 0.12) : null,
            altCommissionDistanceKm: isRiders ? new Prisma.Decimal(dto.altCommissionDistanceKm ?? 40) : null,
            dispatchTimeoutMin: isRiders ? (dto.dispatchTimeoutMin ?? 3) : null,
            deliveryMonthlyFee: deliveryFee !== null ? new Prisma.Decimal(deliveryFee) : null,
            ...(delBilling ? delBilling.subFields : {}),
            firstActivatedAt: now,
            activatedAt: now,
            activatedBy: createdBy,
          },
        });

        if (delBilling?.isTrial && delBilling.trialDays && delBilling.trialEndDate) {
          await createProductTrialMembership(
            deliverySub.id,
            BusinessProductType.DELIVERY,
            delBilling.trialDays,
            delBilling.trialEndDate,
          );
        }

        await tx.businessProductAuditLog.create({
          data: {
            businessId: business.id,
            productType: BusinessProductType.DELIVERY,
            action: BusinessProductAction.ACTIVATED,
            performedBy: createdBy,
            reason: delBilling?.isTrial
              ? `Prueba gratis inicial de Delivery (${delBilling.trialDays} días)`
              : 'Activación inicial al crear negocio',
            metadata: {
              deliveryMonthlyFee: deliveryFee,
              businessType: business.businessType,
              billingMode: delBilling?.subFields.billingMode ?? 'WITH_MEMBERSHIP',
              isTrial: delBilling?.isTrial ?? false,
              trialDays: delBilling?.trialDays ?? null,
              postTrialBillingMode: delBilling?.subFields.postTrialBillingMode ?? null,
            },
          },
        });

        if (!isRiders && delBilling?.includeInBusinessMembership) {
          membershipPaymentProducts.push({
            businessProductSubscriptionId: deliverySub.id,
            amountAttributed: deliveryFee,
            productType: BusinessProductType.DELIVERY,
          });
        }
      }

      // B) POS
      if (hasPOS) {
        const posFee = dto.posMonthlyFee !== undefined && dto.posMonthlyFee !== null
          ? Number(dto.posMonthlyFee)
          : DEFAULT_POS_MONTHLY_FEE;
        const posVertical = resolvedPosVertical;

        const maxDevices = dto.maxDevices !== undefined ? dto.maxDevices : 1;
        const maxMobileDevices = dto.maxMobileDevices !== undefined ? dto.maxMobileDevices : 0;

        const posSub = await tx.businessProductSubscription.create({
          data: {
            businessId: business.id,
            productType: BusinessProductType.POS,
            status: BusinessProductStatus.ACTIVE,
            posVertical,
            posMonthlyFee: new Prisma.Decimal(posFee),
            maxDevices,
            maxMobileDevices,
            webAdminEnabled,
            webBillingEnabled,
            maxWebDevices,
            webBillingMonthlyUsd: webBillingMonthlyUsd !== null ? new Prisma.Decimal(webBillingMonthlyUsd) : null,
            backofficeTier: 'BASIC',
            trialHours: dto.trialHours !== undefined ? dto.trialHours : null,
            firstActivatedAt: now,
            activatedAt: now,
            activatedBy: createdBy,
          } as any,
        });

        await tx.businessProductAuditLog.create({
          data: {
            businessId: business.id,
            productType: BusinessProductType.POS,
            action: BusinessProductAction.ACTIVATED,
            performedBy: createdBy,
            reason: 'Activación inicial al crear negocio',
            metadata: {
              posVertical,
              posMonthlyFee: posFee,
              maxDevices,
              maxMobileDevices,
              webAdminEnabled,
              webBillingEnabled,
              maxWebDevices,
              webBillingMonthlyUsd,
            },
          },
        });

        membershipPaymentProducts.push({
          businessProductSubscriptionId: posSub.id,
          amountAttributed: posFee,
          productType: BusinessProductType.POS,
        });
      }

      // C) CARTERA_COBRO
      const hasCarteraEffective =
        hasCarteraCobro || productConfigMap.has(BusinessProductType.CARTERA_COBRO);
      if (hasCarteraEffective) {
        const cartCfg = productConfigMap.get(BusinessProductType.CARTERA_COBRO);
        const carteraFee =
          cartCfg?.monthlyPrice !== undefined
            ? Number(cartCfg.monthlyPrice)
            : dto.carteraMonthlyFee !== undefined && dto.carteraMonthlyFee !== null
              ? Number(dto.carteraMonthlyFee)
              : 30;
        const cartBilling = resolveAddonBillingInit(
          BusinessProductType.CARTERA_COBRO,
          dto.carteraBillingMode,
          dto.carteraTrialDays,
        );

        const carteraSub = await tx.businessProductSubscription.create({
          data: {
            businessId: business.id,
            productType: BusinessProductType.CARTERA_COBRO,
            status: BusinessProductStatus.ACTIVE,
            carteraMonthlyFee: new Prisma.Decimal(carteraFee),
            ...cartBilling.subFields,
            firstActivatedAt: now,
            activatedAt: now,
            activatedBy: createdBy,
          },
        });

        if (cartBilling.isTrial && cartBilling.trialDays && cartBilling.trialEndDate) {
          await createProductTrialMembership(
            carteraSub.id,
            BusinessProductType.CARTERA_COBRO,
            cartBilling.trialDays,
            cartBilling.trialEndDate,
          );
        }

        await tx.businessProductAuditLog.create({
          data: {
            businessId: business.id,
            productType: BusinessProductType.CARTERA_COBRO,
            action: BusinessProductAction.ACTIVATED,
            performedBy: createdBy,
            reason: cartBilling.isTrial
              ? `Prueba gratis inicial de Cartera de Cobro (${cartBilling.trialDays} días)`
              : 'Activación inicial al crear negocio',
            metadata: {
              carteraMonthlyFee: carteraFee,
              billingMode: cartBilling.subFields.billingMode,
              isTrial: cartBilling.isTrial,
              trialDays: cartBilling.trialDays,
              postTrialBillingMode: cartBilling.subFields.postTrialBillingMode,
            },
          },
        });

        if (cartBilling.includeInBusinessMembership) {
          membershipPaymentProducts.push({
            businessProductSubscriptionId: carteraSub.id,
            amountAttributed: carteraFee,
            productType: BusinessProductType.CARTERA_COBRO,
          });
        }
      }

      // D) CITAS
      const hasCitasEffective =
        hasCitas || productConfigMap.has(BusinessProductType.CITAS);
      if (hasCitasEffective) {
        const citasCfg = productConfigMap.get(BusinessProductType.CITAS);
        const citasFee =
          citasCfg?.monthlyPrice !== undefined
            ? Number(citasCfg.monthlyPrice)
            : dto.citasMonthlyFee !== undefined && dto.citasMonthlyFee !== null
              ? Number(dto.citasMonthlyFee)
              : 25.00;
        const citasBilling = resolveAddonBillingInit(
          BusinessProductType.CITAS,
          dto.citasBillingMode,
          dto.citasTrialDays,
        );

        const citasSub = await tx.businessProductSubscription.create({
          data: {
            businessId: business.id,
            productType: BusinessProductType.CITAS,
            status: BusinessProductStatus.ACTIVE,
            citasMonthlyFee: new Prisma.Decimal(citasFee),
            ...citasBilling.subFields,
            firstActivatedAt: now,
            activatedAt: now,
            activatedBy: createdBy,
          },
        });

        if (citasBilling.isTrial && citasBilling.trialDays && citasBilling.trialEndDate) {
          await createProductTrialMembership(
            citasSub.id,
            BusinessProductType.CITAS,
            citasBilling.trialDays,
            citasBilling.trialEndDate,
          );
        }

        await tx.businessProductAuditLog.create({
          data: {
            businessId: business.id,
            productType: BusinessProductType.CITAS,
            action: BusinessProductAction.ACTIVATED,
            performedBy: createdBy,
            reason: citasBilling.isTrial
              ? `Prueba gratis inicial de Citas (${citasBilling.trialDays} días)`
              : 'Activación inicial al crear negocio',
            metadata: {
              citasMonthlyFee: citasFee,
              billingMode: citasBilling.subFields.billingMode,
              isTrial: citasBilling.isTrial,
              trialDays: citasBilling.trialDays,
              postTrialBillingMode: citasBilling.subFields.postTrialBillingMode,
            },
          },
        });

        if (citasBilling.includeInBusinessMembership) {
          membershipPaymentProducts.push({
            businessProductSubscriptionId: citasSub.id,
            amountAttributed: citasFee,
            productType: BusinessProductType.CITAS,
          });
        }
      }

      // E) PREVENTA (320a / 331a)
      const hasPreventaEffective =
        Boolean(dto.hasPreventa) || productConfigMap.has(BusinessProductType.PREVENTA);
      if (hasPreventaEffective) {
        const prevCfg = productConfigMap.get(BusinessProductType.PREVENTA);
        const preventaFee =
          prevCfg?.monthlyPrice !== undefined
            ? Number(prevCfg.monthlyPrice)
            : dto.preventaMonthlyFee !== undefined && dto.preventaMonthlyFee !== null
              ? Number(dto.preventaMonthlyFee)
              : 30.00;
        const maxRouteSellers =
          prevCfg?.maxRouteSellers !== undefined
            ? Number(prevCfg.maxRouteSellers)
            : dto.maxRouteSellers !== undefined && dto.maxRouteSellers !== null
              ? Number(dto.maxRouteSellers)
              : 4;
        if (!Number.isInteger(maxRouteSellers) || maxRouteSellers < 1 || maxRouteSellers > 4) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'INVALID_MAX_ROUTE_SELLERS',
            message: 'El cupo de vendedores debe estar entre 1 y 4.',
          });
        }
        const prevBilling = resolveAddonBillingInit(
          BusinessProductType.PREVENTA,
          dto.preventaBillingMode,
          dto.preventaTrialDays,
        );

        const preventaSub = await tx.businessProductSubscription.create({
          data: {
            businessId: business.id,
            productType: BusinessProductType.PREVENTA,
            status: BusinessProductStatus.ACTIVE,
            preventaMonthlyFee: new Prisma.Decimal(preventaFee),
            maxRouteSellers,
            ...prevBilling.subFields,
            firstActivatedAt: now,
            activatedAt: now,
            activatedBy: createdBy,
          },
        });

        if (prevBilling.isTrial && prevBilling.trialDays && prevBilling.trialEndDate) {
          await createProductTrialMembership(
            preventaSub.id,
            BusinessProductType.PREVENTA,
            prevBilling.trialDays,
            prevBilling.trialEndDate,
          );
        }

        await tx.posPreventaSettings.upsert({
          where: { businessId: business.id },
          create: { businessId: business.id },
          update: {},
        });

        await tx.businessProductAuditLog.create({
          data: {
            businessId: business.id,
            productType: BusinessProductType.PREVENTA,
            action: BusinessProductAction.ACTIVATED,
            performedBy: createdBy,
            reason: prevBilling.isTrial
              ? `Prueba gratis inicial de Preventa (${prevBilling.trialDays} días)`
              : 'Activación inicial al crear negocio',
            metadata: {
              preventaMonthlyFee: preventaFee,
              maxRouteSellers,
              billingMode: prevBilling.subFields.billingMode,
              isTrial: prevBilling.isTrial,
              trialDays: prevBilling.trialDays,
              postTrialBillingMode: prevBilling.subFields.postTrialBillingMode,
            },
          },
        });

        if (prevBilling.includeInBusinessMembership) {
          membershipPaymentProducts.push({
            businessProductSubscriptionId: preventaSub.id,
            amountAttributed: preventaFee,
            productType: BusinessProductType.PREVENTA,
          });
        }
      }

      // F) COBROS (360e): solo se crea fila cuando hasCobros es true (negocios POS quedan idénticos)
      if (hasCobrosEffective) {
        const cobrosCfg = productConfigMap.get(BusinessProductType.COBROS);
        const cobrosFee =
          cobrosCfg?.monthlyPrice !== undefined
            ? Number(cobrosCfg.monthlyPrice)
            : dto.cobrosMonthlyFee !== undefined && dto.cobrosMonthlyFee !== null
              ? Number(dto.cobrosMonthlyFee)
              : null;
        const cobrosMaxDevices = dto.maxDevices !== undefined ? dto.maxDevices : 1;
        const cobrosOfflineLoginEnabled =
          dto.cobrosOfflineLoginEnabled !== undefined ? dto.cobrosOfflineLoginEnabled : true;
        const cobrosMaxOfflineDays =
          dto.cobrosMaxOfflineDays !== undefined ? dto.cobrosMaxOfflineDays : 3;

        const cobrosSub = await tx.businessProductSubscription.create({
          data: {
            businessId: business.id,
            productType: BusinessProductType.COBROS,
            status: BusinessProductStatus.ACTIVE,
            cobrosVertical: resolvedCobrosVertical,
            cobrosMonthlyFee: cobrosFee !== null ? new Prisma.Decimal(cobrosFee) : null,
            maxDevices: cobrosMaxDevices,
            offlineLoginEnabled: cobrosOfflineLoginEnabled,
            maxOfflineDays: cobrosMaxOfflineDays,
            firstActivatedAt: now,
            activatedAt: now,
            activatedBy: createdBy,
          } as any,
        });

        await tx.cobrosSettings.upsert({
          where: { businessId: business.id },
          create: { businessId: business.id },
          update: {},
        });

        await tx.businessProductAuditLog.create({
          data: {
            businessId: business.id,
            productType: BusinessProductType.COBROS,
            action: BusinessProductAction.ACTIVATED,
            performedBy: createdBy,
            reason: 'Activación inicial al crear negocio',
            metadata: {
              cobrosVertical: resolvedCobrosVertical,
              cobrosMonthlyFee: cobrosFee,
              maxDevices: cobrosMaxDevices,
              offlineLoginEnabled: cobrosOfflineLoginEnabled,
              maxOfflineDays: cobrosMaxOfflineDays,
            },
          },
        });

        membershipPaymentProducts.push({
          businessProductSubscriptionId: cobrosSub.id,
          amountAttributed: cobrosFee ?? 0,
          productType: BusinessProductType.COBROS,
        });
      }

      // Asegurar que existan los registros de suscripción para el negocio (INACTIVE si no se seleccionaron)
      for (const prodType of [BusinessProductType.DELIVERY, BusinessProductType.POS, BusinessProductType.CARTERA_COBRO, BusinessProductType.CITAS, BusinessProductType.PREVENTA]) {
        const exists = await tx.businessProductSubscription.findUnique({
          where: { businessId_productType: { businessId: business.id, productType: prodType } },
        });
        if (!exists) {
          await tx.businessProductSubscription.create({
            data: {
              businessId: business.id,
              productType: prodType,
              status: BusinessProductStatus.INACTIVE,
              posVertical: prodType === BusinessProductType.POS ? PosVertical.RESTAURANTE : null,
              maxDevices: prodType === BusinessProductType.POS ? (dto.maxDevices !== undefined ? dto.maxDevices : 1) : null,
            },
          });
        }
      }

      // 2. Acuerdo comercial (302a) o Membresía mensual inicial (PAID vs TRIAL)
      const rawSaleModality = dto.commercial?.saleModality || dto.saleModality;
      const normalizedSaleModality = normalizeSaleModality(rawSaleModality);
      const isOneTimeCommercialSale =
        normalizedSaleModality !== CommercialSaleModality.MEMBRESIA_MENSUAL;

      let membership = null;
      let commercialAgreementCreated = null;

      if (isOneTimeCommercialSale) {
        commercialAgreementCreated =
          await this.commercialService.createAgreementInTransaction(
            tx,
            business.id,
            business.billingAnchorDay,
            {
              ...(dto.commercial || {}),
              saleModality: normalizedSaleModality,
            },
            { sub: createdBy, role: UserRole.SUPERADMIN },
          );
      } else if (membershipPaymentProducts.length > 0) {
        const totalAmount = membershipPaymentProducts.reduce(
          (acc, p) => acc + (p.amountAttributed || 0),
          0,
        );

        const nowParts = getManaguaDateParts(now);
        const startDate = createManaguaDate(nowParts.year, nowParts.month, nowParts.day, 0, 0, 0, 0);
        const isPaidInitial = (dto as any).startType === 'PAID' || Boolean((dto as any).firstPayment);

        if (isPaidInitial) {
          const anchorDay = business.billingAnchorDay ?? nowParts.day;
          const endDate = calculateDueDate(startDate, anchorDay);
          const firstPay = (dto as any).firstPayment;
          const paidAmount = firstPay?.amount !== undefined ? Number(firstPay.amount) : totalAmount;
          const paymentMethod = firstPay?.paymentMethod || PaymentMethod.OTRO;
          const paidAt = parseManaguaDate(firstPay?.paidAt) || now;

          membership = await tx.membership.create({
            data: {
              businessId: business.id,
              type: MembershipType.PAID,
              startDate,
              endDate,
              amount: new Prisma.Decimal(paidAmount),
              currency: 'USD',
              paymentMethod,
              paymentProofUrl: firstPay?.paymentProofUrl || null,
              paidAt,
              notes: firstPay?.notes || 'Alta inicial del negocio: primer pago registrado',
              status: MembershipStatus.ACTIVE,
              createdBy,
              paymentProducts: {
                create: membershipPaymentProducts.map((item) => ({
                  businessProductSubscriptionId: item.businessProductSubscriptionId,
                  amountAttributed:
                    item.amountAttributed !== null
                      ? new Prisma.Decimal(item.amountAttributed)
                      : null,
                })),
              },
            },
            include: {
              paymentProducts: {
                include: {
                  businessProductSubscription: {
                    select: { id: true, productType: true, status: true },
                  },
                },
              },
            },
          });

          await tx.business.update({
            where: { id: business.id },
            data: { billingAnchorDay: anchorDay },
          });

          this.logger.log(
            `[createBusiness] Membresía PAID inicial creada id=${membership.id}, monto=${paidAmount}, anchorDay=${anchorDay}`,
          );
        } else {
          // Prueba gratis inicial (TRIAL): monto 0, sin cobro, sin ancla de facturación
          const trialDays = (dto as any).trialDays || ((dto as any).trialHours ? Math.ceil((dto as any).trialHours / 24) : 15);
          const rawEndDate = new Date(startDate.getTime() + trialDays * 24 * 60 * 60 * 1000);
          const endParts = getManaguaDateParts(rawEndDate);
          const resolvedEndDate = createManaguaDate(endParts.year, endParts.month, endParts.day, 0, 0, 0, 0);

          membership = await tx.membership.create({
            data: {
              businessId: business.id,
              type: MembershipType.TRIAL,
              startDate,
              endDate: resolvedEndDate,
              amount: new Prisma.Decimal(0),
              currency: 'USD',
              paymentMethod: PaymentMethod.OTRO,
              paymentProofUrl: null,
              paidAt: null,
              notes: `Alta inicial del negocio: prueba gratis de ${trialDays} días`,
              status: MembershipStatus.ACTIVE,
              createdBy,
              paymentProducts: {
                create: membershipPaymentProducts.map((item) => ({
                  businessProductSubscriptionId: item.businessProductSubscriptionId,
                  amountAttributed: null,
                })),
              },
            },
            include: {
              paymentProducts: {
                include: {
                  businessProductSubscription: {
                    select: { id: true, productType: true, status: true },
                  },
                },
              },
            },
          });

          this.logger.log(
            `[createBusiness] Membresía TRIAL inicial creada id=${membership.id}, días=${trialDays}, sin fijar ancla de facturación`,
          );
        }
      }

      // 345a (#2): Origen de productos en EXISTING_GROUP (SHARED | COPY_ONCE | EMPTY) dentro de la misma transacción
      let catalogSync: {
        mode: 'SHARED' | 'COPY_ONCE' | 'EMPTY';
        sourceBusinessId: string | null;
        synced: boolean;
        categoriesCopied: number;
        productsCopied: number;
        presentationsCopied: number;
      } | null = null;
      const warnings: string[] = [];

      if (effectiveBranchMode === 'EXISTING_GROUP' && resolvedOrgId) {
        if (effectiveProductsMode === 'COPY_ONCE') {
          if (!resolvedSourceBusinessId) {
            throw new BadRequestException(
              'Debés indicar sourceBusinessId (sucursal del grupo) para copiar productos.',
            );
          }
          const copyRes = await this.sharedCatalogService.cloneCatalogOnceTx(
            tx,
            resolvedSourceBusinessId,
            business.id,
          );
          catalogSync = {
            mode: 'COPY_ONCE',
            sourceBusinessId: resolvedSourceBusinessId,
            synced: true,
            ...copyRes,
          };
        } else if (effectiveProductsMode === 'SHARED') {
          if (!resolvedSourceBusinessId) {
            if (!orgSharedCatalogEnabled && dto.enableSharedCatalog) {
              await tx.organization.update({
                where: { id: resolvedOrgId },
                data: { sharedCatalogEnabled: true },
              });
              orgSharedCatalogEnabled = true;
            } else if (!orgSharedCatalogEnabled) {
              warnings.push(
                'El grupo no tiene el catálogo compartido activo. Activá el catálogo compartido o enviá enableSharedCatalog: true.',
              );
            }
            catalogSync = {
              mode: 'SHARED',
              sourceBusinessId: null,
              synced: orgSharedCatalogEnabled,
              categoriesCopied: 0,
              productsCopied: 0,
              presentationsCopied: 0,
            };
          } else {
            const syncRes = await this.sharedCatalogService.syncBranchCatalogInTx(
              tx,
              resolvedOrgId,
              resolvedSourceBusinessId,
              business.id,
              Boolean(dto.enableSharedCatalog),
              { userId: createdBy, userRole: UserRole.SUPERADMIN },
            );
            orgSharedCatalogEnabled = syncRes.sharedCatalogEnabled;
            if (syncRes.warning) {
              warnings.push(syncRes.warning);
            }
            catalogSync = {
              mode: 'SHARED',
              sourceBusinessId: resolvedSourceBusinessId,
              synced: syncRes.synced,
              categoriesCopied: syncRes.categoriesCopied,
              productsCopied: syncRes.productsCopied,
              presentationsCopied: syncRes.presentationsCopied,
            };
          }
        } else {
          catalogSync = {
            mode: 'EMPTY',
            sourceBusinessId: null,
            synced: false,
            categoriesCopied: 0,
            productsCopied: 0,
            presentationsCopied: 0,
          };
        }
      }

      if (resolvedOrgId) {
        await this.auditService.record(
          {
            businessId: business.id,
            userId: createdBy,
            userRole: UserRole.SUPERADMIN,
            action: 'BUSINESS_ORGANIZATION_UPDATED',
            entityType: 'Business',
            entityId: business.id,
            before: { organizationId: null },
            after: {
              organizationId: resolvedOrgId,
              branchMode: effectiveBranchMode,
              orgWasCreated,
              productsMode: effectiveProductsMode,
              managerMode: isExistingManagerMode ? 'EXISTING' : shouldCreateEncargado ? 'NEW' : 'NONE',
            },
          },
          tx as any,
        );
      }

      return {
        business,
        encargado,
        managerAccess,
        membership,
        commercialAgreementCreated,
        organization: resolvedOrgId
          ? {
              id: resolvedOrgId,
              name: resolvedOrgName || business.name,
              industryId: resolvedOrgIndustryId,
              sharedCatalogEnabled: orgSharedCatalogEnabled,
              created: orgWasCreated,
            }
          : null,
        catalogSync,
        warnings,
      };
    }, { timeout: 30000 });

    this.logger.log(
      `[createBusiness] OK negocio creado id=${result.business.id}${result.business.organizationId ? `, org=${result.business.organizationId}` : ''}${result.encargado ? `, encargado=${result.encargado.id}` : ', sin encargado'}`,
    );

    const commercialAgreement = result.commercialAgreementCreated
      ? await this.commercialService.getCommercialAgreement(result.business.id)
      : null;
    const accountStatement = result.commercialAgreementCreated
      ? await this.commercialService.getAccountStatement(result.business.id)
      : null;

    return {
      business: {
        id: result.business.id,
        name: result.business.name,
        type: result.business.type,
        industryId: result.business.industryId ?? null,
        organizationId: result.business.organizationId ?? null,
        businessType: result.business.businessType,
        commissionRate: result.business.commissionRate,
        altCommissionRate: result.business.altCommissionRate,
        altCommissionDistanceKm: result.business.altCommissionDistanceKm,
        dispatchTimeoutMin: result.business.dispatchTimeoutMin,
        isActive: result.business.isActive,
        createdAt: result.business.createdAt,
        salonProfile: result.business.salonProfile,
        maxDevices: dto.maxDevices !== undefined ? dto.maxDevices : 1,
        webAdminEnabled: hasPOS ? webAdminEnabled : false,
        webBillingEnabled: hasPOS ? webBillingEnabled : false,
        maxWebDevices: hasPOS ? maxWebDevices : null,
        webBillingMonthlyUsd: hasPOS ? webBillingMonthlyUsd : null,
        trialHours: dto.trialHours !== undefined ? dto.trialHours : null,
      },
      encargado: result.encargado
        ? {
            id: result.encargado.id,
            name: result.encargado.name,
            email: result.encargado.email,
            temporaryPassword: plainPassword,
            role: result.encargado.role,
            isActive: result.encargado.isActive,
          }
        : null,
      membership: result.membership ? this.formatMembershipWithProducts(result.membership, result.business.billingAnchorDay ?? undefined) : null,
      ...(commercialAgreement ? { commercialAgreement, accountStatement } : {}),
      ...(result.organization ? { organization: result.organization } : {}),
      ...(result.managerAccess ? { managerAccess: result.managerAccess } : {}),
      ...(result.catalogSync ? { catalogSync: result.catalogSync } : {}),
      ...(result.warnings.length > 0 ? { warnings: result.warnings } : {}),
    };
  }

  async updateBusiness(
    id: string,
    dto: SuperAdminUpdateBusinessDto,
    performedBy?: string,
  ) {
    this.logger.log(`[updateBusiness] Actualizando negocio id=${id}`);
    const business = await this.prisma.business.findUnique({
      where: { id },
    });
    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }

    const previousAccountType = normalizeAccountType((business as any).accountType);
    const nextAccountType =
      dto.accountType !== undefined ? normalizeAccountType(dto.accountType) : undefined;

    const pickContactField = <T>(nested: T | undefined, flat: T | undefined) =>
      nested !== undefined ? nested : flat;

    const rawContactName = pickContactField(dto.contact?.name, dto.contactName);
    const rawContactRole = pickContactField(dto.contact?.role, dto.contactRole);
    const rawContactPhone = pickContactField(dto.contact?.phone, dto.contactPhone);
    const rawContactWhatsapp = pickContactField(dto.contact?.whatsapp, dto.contactWhatsapp);
    const rawContactEmail = pickContactField(dto.contact?.email, dto.contactEmail);
    const rawContactAddress = pickContactField(dto.contact?.address, dto.contactAddress);
    const rawContactMunicipality = pickContactField(
      dto.contact?.municipality,
      dto.contactMunicipality,
    );
    const rawContactDepartment = pickContactField(
      dto.contact?.department,
      dto.contactDepartment,
    );
    const rawContactTaxId = pickContactField(dto.contact?.taxId, dto.contactTaxId);
    const rawContactNotes = pickContactField(dto.contact?.notes, dto.contactNotes);

    const normalizedContactPhone =
      rawContactPhone !== undefined ? normalizeContactPhone(rawContactPhone) : undefined;
    const normalizedContactWhatsapp =
      rawContactWhatsapp !== undefined ? normalizeContactPhone(rawContactWhatsapp) : undefined;

    let targetIndustry: any = null;
    let updatePosVertical = dto.posVertical;

    if (dto.industryId !== undefined && dto.industryId !== business.industryId) {
      if (dto.industryId !== null) {
        targetIndustry = await this.prisma.industry.findUnique({
          where: { id: dto.industryId },
          include: { fieldTemplates: { orderBy: { order: 'asc' } } },
        });
        if (!targetIndustry) {
          throw new NotFoundException(`La industria '${dto.industryId}' no existe`);
        }
      }

      // 240a ajuste 3: Si el negocio pertenece a una empresa, verificar que el cambio no mezcle rubros
      if (business.organizationId) {
        const siblingBusinesses = await this.prisma.business.findMany({
          where: {
            organizationId: business.organizationId,
            id: { not: id },
          },
          include: {
            industry: { select: { id: true, name: true } },
          },
        });

        if (siblingBusinesses.length > 0) {
          const siblingIndustry = siblingBusinesses.find((b) => b.industry)?.industry || null;
          if (siblingIndustry && siblingIndustry.id !== dto.industryId) {
            throw new ConflictException({
              statusCode: 409,
              error: 'Conflict',
              code: 'ORGANIZATION_INDUSTRY_MISMATCH',
              message: `Esta empresa agrupa negocios de rubro ${siblingIndustry.name}; no se puede cambiar este negocio a un rubro distinto.`,
              organizationIndustry: {
                id: siblingIndustry.id,
                name: siblingIndustry.name,
              },
              businessIndustry: targetIndustry
                ? { id: targetIndustry.id, name: targetIndustry.name }
                : null,
            });
          }
        }
      }

      if (dto.industryId !== null && targetIndustry) {
        // Si no se proporcionó posVertical explícitamente, tomamos el de la industria
        if (updatePosVertical === undefined) {
          updatePosVertical = targetIndustry.posVertical;
        }

        const activeCount = await this.prisma.productFieldDefinition.count({
          where: { businessId: id, isActive: true },
        });
        const existingKeys = (
          await this.prisma.productFieldDefinition.findMany({
            where: { businessId: id },
            select: { key: true },
          })
        ).map((f) => f.key);

        let remainingSlots = 15 - activeCount;
        for (const tmpl of targetIndustry.fieldTemplates) {
          if (!existingKeys.includes(tmpl.key) && remainingSlots > 0) {
            await this.prisma.productFieldDefinition.create({
              data: {
                businessId: id,
                key: tmpl.key,
                label: tmpl.label,
                dataType: tmpl.dataType,
                required: tmpl.required,
                options: tmpl.options as any,
                order: tmpl.order,
                searchable: tmpl.searchable,
                showInPos: tmpl.showInPos,
                allowCreateInline: tmpl.allowCreateInline ?? true,
                isActive: true,
              },
            });
            remainingSlots--;
          }
        }
        invalidateProductFieldsCache(id);
      } else {
        // Si se quita la industria, se podría opcionalmente resetear usesVariants/tracksBatches
        // pero por ahora lo dejamos intacto.
      }
    }

    const addressToUpdate = dto.posAddress !== undefined ? dto.posAddress : dto.address;
    const phoneToUpdate = dto.posPhone !== undefined ? dto.posPhone : dto.phone;
    const logoToUpdate = dto.logoUrl !== undefined ? dto.logoUrl : dto.logo;

    if (dto.tracksBatches === false) {
      const activeBatchesCount = await this.prisma.productBatch.count({
        where: { businessId: id, quantity: { gt: 0 } },
      });
      if (activeBatchesCount > 0 && dto.confirm !== true) {
        throw new BadRequestException(
          'El negocio tiene lotes con existencias activas. Para desactivar el control de lotes confirme la acción.',
        );
      }
    }

    const previousCobrosMultiUnit = Boolean((business as any).cobrosMultiUnitEnabled);
    const cobrosMultiUnitChanged =
      dto.cobrosMultiUnitEnabled !== undefined &&
      dto.cobrosMultiUnitEnabled !== previousCobrosMultiUnit;

    const previousCobrosDisbursements = Boolean((business as any).cobrosDisbursementsEnabled);
    const cobrosDisbursementsChanged =
      dto.cobrosDisbursementsEnabled !== undefined &&
      dto.cobrosDisbursementsEnabled !== previousCobrosDisbursements;

    const previousWarehousesEnabled = Boolean((business as any).warehousesEnabled);
    const warehousesEnabledChanged =
      dto.warehousesEnabled !== undefined &&
      dto.warehousesEnabled !== previousWarehousesEnabled;

    const updateBusinessData = {
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.type !== undefined && { type: dto.type }),
        ...(dto.industryId !== undefined && { industryId: dto.industryId }),
        ...(logoToUpdate !== undefined && { logoUrl: logoToUpdate }),
        ...(dto.latitude !== undefined && { latitude: dto.latitude }),
        ...(dto.longitude !== undefined && { longitude: dto.longitude }),
        ...(dto.defaultGeofenceRadiusM !== undefined && { defaultGeofenceRadiusM: dto.defaultGeofenceRadiusM }),
        ...(dto.pricingModel !== undefined && { pricingModel: dto.pricingModel }),
        ...(dto.baseRate !== undefined && { baseRate: dto.baseRate }),
        ...(dto.ratePerKm !== undefined && { ratePerKm: dto.ratePerKm }),
        ...(dto.freeZoneKm !== undefined && { freeZoneKm: dto.freeZoneKm }),
        ...(dto.minRate !== undefined && { minRate: dto.minRate }),
        ...(dto.maxRate !== undefined && { maxRate: dto.maxRate }),
        ...(dto.whatsappNumber !== undefined && { whatsappNumber: dto.whatsappNumber }),
        ...(dto.whatsappDisplay !== undefined && { whatsappDisplay: dto.whatsappDisplay }),
        ...(dto.businessType !== undefined && { businessType: dto.businessType }),
        ...(dto.commissionRate !== undefined && { commissionRate: dto.commissionRate }),
        ...(dto.altCommissionRate !== undefined && { altCommissionRate: dto.altCommissionRate }),
        ...(dto.altCommissionDistanceKm !== undefined && { altCommissionDistanceKm: dto.altCommissionDistanceKm }),
        ...(dto.dispatchTimeoutMin !== undefined && { dispatchTimeoutMin: dto.dispatchTimeoutMin }),
        ...(updatePosVertical !== undefined && { posVertical: updatePosVertical }),
        ...(targetIndustry !== null && { usesVariants: targetIndustry.usesVariants }),
        ...(targetIndustry !== null && { tracksBatches: targetIndustry.tracksBatches }),
        ...(dto.tracksBatches !== undefined && { tracksBatches: dto.tracksBatches }),
        ...(dto.useListPrice !== undefined && { useListPrice: dto.useListPrice }),
        ...(dto.defaultMarkupPct !== undefined && { defaultMarkupPct: dto.defaultMarkupPct }),
        ...(dto.autoUpdatePriceOnPurchase !== undefined && { autoUpdatePriceOnPurchase: dto.autoUpdatePriceOnPurchase }),
        ...(dto.twoStepSaleEnabled !== undefined && { twoStepSaleEnabled: dto.twoStepSaleEnabled }),
        ...(dto.twoStepTicketTtlHours !== undefined && { twoStepTicketTtlHours: dto.twoStepTicketTtlHours }),
        ...(dto.distributorFeaturesEnabled !== undefined && {
          distributorFeaturesEnabled: dto.distributorFeaturesEnabled,
        }),
        ...(dto.warrantiesEnabled !== undefined && {
          warrantiesEnabled: dto.warrantiesEnabled,
        }),
        ...(dto.warrantyReplacementPolicy !== undefined && {
          warrantyReplacementPolicy: dto.warrantyReplacementPolicy,
        }),
        ...(dto.warrantyMaxReplacementsPerUnit !== undefined && {
          warrantyMaxReplacementsPerUnit: dto.warrantyMaxReplacementsPerUnit,
        }),
        ...(dto.warrantyLimitAction !== undefined && {
          warrantyLimitAction: dto.warrantyLimitAction,
        }),
        ...((dto.type !== undefined ||
          dto.industryId !== undefined ||
          updatePosVertical !== undefined ||
          targetIndustry !== null ||
          dto.tracksBatches !== undefined ||
          dto.useListPrice !== undefined ||
          dto.defaultMarkupPct !== undefined ||
          dto.autoUpdatePriceOnPurchase !== undefined ||
          dto.twoStepSaleEnabled !== undefined ||
          dto.twoStepTicketTtlHours !== undefined ||
          dto.distributorFeaturesEnabled !== undefined ||
          dto.warrantiesEnabled !== undefined ||
          dto.warrantyReplacementPolicy !== undefined ||
          dto.warrantyMaxReplacementsPerUnit !== undefined ||
          dto.warrantyLimitAction !== undefined) && {
          catalogUpdatedAt: new Date(),
        }),
        ...(dto.aiInvoiceScanEnabled !== undefined && {
          aiInvoiceScanEnabled: dto.aiInvoiceScanEnabled,
        }),
        ...(dto.aiInvoiceScanDailyLimit !== undefined && {
          aiInvoiceScanDailyLimit: dto.aiInvoiceScanDailyLimit,
        }),
        ...(dto.cobrosMultiUnitEnabled !== undefined && {
          cobrosMultiUnitEnabled: dto.cobrosMultiUnitEnabled,
        }),
        ...(dto.cobrosDisbursementsEnabled !== undefined && {
          cobrosDisbursementsEnabled: dto.cobrosDisbursementsEnabled,
        }),
        ...(dto.userPermissionsEnabled !== undefined && {
          userPermissionsEnabled: dto.userPermissionsEnabled,
        }),
        ...(dto.warehousesEnabled !== undefined && {
          warehousesEnabled: dto.warehousesEnabled,
        }),
        ...(dto.deliveryChannelEnabled !== undefined && { deliveryChannelEnabled: dto.deliveryChannelEnabled }),
        ...(dto.pedidosYaChannelEnabled !== undefined && { pedidosYaChannelEnabled: dto.pedidosYaChannelEnabled }),
        ...(addressToUpdate !== undefined && { posAddress: addressToUpdate }),
        ...(phoneToUpdate !== undefined && { posPhone: phoneToUpdate }),
        ...(dto.currency !== undefined && { currency: dto.currency }),
        ...(dto.isActive !== undefined && { isActive: dto.isActive }),
        ...(nextAccountType !== undefined && { accountType: nextAccountType }),
        ...(rawContactName !== undefined && { contactName: rawContactName }),
        ...(rawContactRole !== undefined && { contactRole: rawContactRole }),
        ...(normalizedContactPhone !== undefined && { contactPhone: normalizedContactPhone }),
        ...(normalizedContactWhatsapp !== undefined && {
          contactWhatsapp: normalizedContactWhatsapp,
        }),
        ...(rawContactEmail !== undefined && { contactEmail: rawContactEmail }),
        ...(rawContactAddress !== undefined && { contactAddress: rawContactAddress }),
        ...(rawContactMunicipality !== undefined && {
          contactMunicipality: rawContactMunicipality,
        }),
        ...(rawContactDepartment !== undefined && {
          contactDepartment: rawContactDepartment,
        }),
        ...(rawContactTaxId !== undefined && { contactTaxId: rawContactTaxId }),
        ...(rawContactNotes !== undefined && { contactNotes: rawContactNotes }),
    };

    const updated =
      cobrosMultiUnitChanged || cobrosDisbursementsChanged || warehousesEnabledChanged
        ? await this.prisma.$transaction(async (tx) => {
            if (cobrosMultiUnitChanged && dto.cobrosMultiUnitEnabled === false) {
              await this.cobrosUnitsService.assertCanDeactivateMultiUnitInTx(tx, id);
            }
            if (warehousesEnabledChanged && dto.warehousesEnabled === false) {
              const nonMainWithStock = await tx.posWarehouseStock.findFirst({
                where: {
                  businessId: id,
                  quantity: { gt: 0 },
                  warehouse: { isMain: false },
                },
                include: {
                  warehouse: { select: { name: true } },
                  product: { select: { name: true } },
                },
              });
              if (nonMainWithStock) {
                throw new ConflictException({
                  statusCode: 409,
                  error: 'Conflict',
                  code: 'WAREHOUSES_HAVE_STOCK',
                  message: `No podés desactivar bodegas porque "${nonMainWithStock.warehouse.name}" todavía tiene existencia (ej. "${nonMainWithStock.product.name}"). Traspasá todo a la bodega principal primero.`,
                });
              }
            }
            const updatedRow = await tx.business.update({
              where: { id },
              data: updateBusinessData,
            });
            if (cobrosMultiUnitChanged && dto.cobrosMultiUnitEnabled === true) {
              await this.cobrosUnitsService.activateMultiUnitInTx(tx, id);
            }
            if (warehousesEnabledChanged && dto.warehousesEnabled === true) {
              const existingMain = await tx.posWarehouse.findFirst({
                where: { businessId: id, isMain: true },
                select: { id: true },
              });
              if (!existingMain) {
                await tx.posWarehouse.create({
                  data: {
                    businessId: id,
                    name: 'Principal',
                    code: 'PRIN',
                    isMain: true,
                    isActive: true,
                  },
                });
              }
            }
            if (cobrosMultiUnitChanged) {
              await this.auditService.record(
                {
                  businessId: id,
                  userId: performedBy || 'system-superadmin',
                  userRole: UserRole.SUPERADMIN,
                  action: 'BUSINESS_COBROS_MULTI_UNIT_CHANGED',
                  entityType: 'Business',
                  entityId: id,
                  before: { cobrosMultiUnitEnabled: previousCobrosMultiUnit },
                  after: { cobrosMultiUnitEnabled: dto.cobrosMultiUnitEnabled },
                  reason: dto.cobrosMultiUnitEnabled
                    ? 'Activación de múltiples unidades de cobro (NEXOL Cobros)'
                    : 'Desactivación de múltiples unidades de cobro (NEXOL Cobros)',
                },
                tx,
              );
            }
            if (cobrosDisbursementsChanged) {
              await this.auditService.record(
                {
                  businessId: id,
                  userId: performedBy || 'system-superadmin',
                  userRole: UserRole.SUPERADMIN,
                  action: 'BUSINESS_COBROS_DISBURSEMENTS_CHANGED',
                  entityType: 'Business',
                  entityId: id,
                  before: { cobrosDisbursementsEnabled: previousCobrosDisbursements },
                  after: { cobrosDisbursementsEnabled: dto.cobrosDisbursementsEnabled },
                  reason: dto.cobrosDisbursementsEnabled
                    ? 'Activación de Egresos y retenciones (NEXOL Cobros)'
                    : 'Desactivación de Egresos y retenciones (NEXOL Cobros)',
                },
                tx,
              );
            }
            if (warehousesEnabledChanged) {
              await this.auditService.record(
                {
                  businessId: id,
                  userId: performedBy || 'system-superadmin',
                  userRole: UserRole.SUPERADMIN,
                  action: 'BUSINESS_WAREHOUSES_CHANGED',
                  entityType: 'Business',
                  entityId: id,
                  before: { warehousesEnabled: previousWarehousesEnabled },
                  after: { warehousesEnabled: dto.warehousesEnabled },
                  reason: dto.warehousesEnabled
                    ? 'Activación de bodegas dentro de la sucursal'
                    : 'Desactivación de bodegas dentro de la sucursal',
                },
                tx,
              );
            }
            return updatedRow;
          })
        : await this.prisma.business.update({
            where: { id },
            data: updateBusinessData,
          });

    if (dto.userPermissionsEnabled !== undefined) {
      this.permissionsCache.invalidateBusiness(id);
    }

    if (nextAccountType !== undefined && nextAccountType !== previousAccountType) {
      await this.auditService.record({
        businessId: id,
        userId: performedBy || 'system-superadmin',
        userRole: UserRole.SUPERADMIN,
        action: 'BUSINESS_ACCOUNT_TYPE_CHANGED',
        entityType: 'Business',
        entityId: id,
        before: { accountType: previousAccountType },
        after: { accountType: nextAccountType },
        reason:
          dto.accountTypeReason ||
          `Cambio de tipo de cuenta: ${previousAccountType} → ${nextAccountType}`,
      });
    }

    if (updatePosVertical !== undefined) {
      await this.prisma.businessProductSubscription.updateMany({
        where: { businessId: id, productType: BusinessProductType.POS },
        data: { posVertical: updatePosVertical },
      });
    }

    if (dto.maxMobileDevices !== undefined) {
      await this.prisma.businessProductSubscription.updateMany({
        where: { businessId: id, productType: BusinessProductType.POS },
        data: { maxMobileDevices: dto.maxMobileDevices ?? 0 },
      });
    }

    const updatedContact = formatBusinessContact(updated as any);
    this.logger.log(
      `[updateBusiness] OK negocio actualizado id=${id}, businessType=${updated.businessType}, accountType=${(updated as any).accountType}`,
    );
    const twoStepMinVersion = (await this.clientVersionService.getTwoStepMinVersion()) || null;
    return {
      ...updated,
      accountType: normalizeAccountType((updated as any).accountType),
      contact: updatedContact,
      contactWhatsapp: updatedContact.whatsapp,
      twoStepMinVersion,
    };
  }

  async getRiders() {
    this.logger.log('[getRiders] Obteniendo lista de repartidores independientes');

    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());

    const riders = await this.prisma.user.findMany({
      where: {
        role: UserRole.REPARTIDOR,
        businessId: null,
      },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        vehicleType: true,
        vehiclePlate: true,
        vehicleColor: true,
        profilePhotoUrl: true,
        isAvailable: true,
        isActive: true,
        createdAt: true,
        currentLatitude: true,
        currentLongitude: true,
        lastLocationAt: true,
        deliveredOrders: {
          where: { status: OrderStatus.ENTREGADO },
          select: {
            id: true,
            deliveredAt: true,
            rating: {
              select: { stars: true },
            },
          },
          orderBy: { deliveredAt: 'desc' },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return riders.map((r) => {
      const totalDeliveries = r.deliveredOrders.length;
      const deliveriesToday = r.deliveredOrders.filter(
        (o) => o.deliveredAt && o.deliveredAt >= startOfDay,
      ).length;

      const ratings = r.deliveredOrders
        .map((o) => o.rating?.stars)
        .filter((s): s is number => typeof s === 'number');

      const averageRating =
        ratings.length > 0
          ? Number(
            (ratings.reduce((acc, curr) => acc + curr, 0) / ratings.length).toFixed(
              1,
            ),
          )
          : null;

      const lastDeliveryAt = r.deliveredOrders[0]?.deliveredAt || null;

      const { deliveredOrders, ...riderData } = r;

      return {
        ...riderData,
        totalDeliveries,
        deliveriesToday,
        averageRating,
        lastDeliveryAt,
      };
    });
  }

  async toggleRider(id: string) {
    this.logger.log(`[toggleRider] Cambiando estado de repartidor id=${id}`);

    const rider = await this.prisma.user.findUnique({
      where: { id },
    });

    if (!rider || rider.role !== UserRole.REPARTIDOR) {
      throw new NotFoundException('Repartidor no encontrado');
    }

    const newStatus = !rider.isActive;

    if (!newStatus) {

      const activeOrder = await this.prisma.order.findFirst({
        where: {
          deliveryUserId: id,
          status: { in: ACTIVE_ORDER_STATUSES },
        },
      });

      if (activeOrder) {
        throw new ConflictException(
          'No se puede desactivar el repartidor porque tiene pedidos activos en curso',
        );
      }
    }

    const updated = await this.prisma.user.update({
      where: { id },
      data: { isActive: newStatus },
    });

    this.logger.log(`[toggleRider] OK riderId=${id}, isActive=${updated.isActive}`);

    return {
      id: updated.id,
      name: updated.name,
      isActive: updated.isActive,
    };
  }

  async getActiveRiders() {
    this.logger.log('[getActiveRiders] Obteniendo repartidores activos en tiempo real');

    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000);

    const riders = await this.prisma.user.findMany({
      where: {
        role: UserRole.REPARTIDOR,
        isActive: true,
        isAvailable: true,
        lastLocationAt: { gte: fiveMinutesAgo },
      },
      select: {
        id: true,
        name: true,
        vehicleType: true,
        currentLatitude: true,
        currentLongitude: true,
        lastLocationAt: true,
        deliveredOrders: {
          where: {
            status: { in: ACTIVE_ORDER_STATUSES },
          },
          select: {
            id: true,
            status: true,
            customerName: true,
            business: {
              select: { name: true },
            },
          },
          take: 1,
        },
      },
    });

    return riders.map((r) => ({
      id: r.id,
      name: r.name,
      vehicleType: r.vehicleType,
      currentLatitude: r.currentLatitude,
      currentLongitude: r.currentLongitude,
      lastLocationAt: r.lastLocationAt,
      currentOrder: r.deliveredOrders[0]
        ? {
          id: r.deliveredOrders[0].id,
          status: r.deliveredOrders[0].status,
          customerName: r.deliveredOrders[0].customerName,
          businessName: r.deliveredOrders[0].business.name,
        }
        : null,
    }));
  }

  async getGlobalMetrics() {
    this.logger.log('[getGlobalMetrics] Calculando dashboard de métricas globales');

    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);

    const [
      businessesTotal,
      businessesActive,
      ridersTotal,
      ridersActive,
      ordersAllTime,
    ] = await Promise.all([
      this.prisma.business.count(),
      this.prisma.business.count({ where: { isActive: true } }),
      this.prisma.user.count({ where: { role: UserRole.REPARTIDOR } }),
      this.prisma.user.count({
        where: {
          role: UserRole.REPARTIDOR,
          isActive: true,
          isAvailable: true,
        },
      }),
      this.prisma.order.count(),
    ]);

    const [
      ordersCreatedToday,
      ordersDeliveredToday,
      ordersCancelledToday,
      ordersActiveToday,
      newRidersToday,
    ] = await Promise.all([
      this.prisma.order.count({ where: { createdAt: { gte: startOfDay } } }),
      this.prisma.order.count({
        where: {
          status: OrderStatus.ENTREGADO,
          deliveredAt: { gte: startOfDay },
        },
      }),
      this.prisma.order.count({
        where: {
          status: OrderStatus.CANCELADO,
          createdAt: { gte: startOfDay },
        },
      }),
      this.prisma.order.count({
        where: { status: { in: ACTIVE_ORDER_STATUSES } },
      }),
      this.prisma.user.count({
        where: {
          role: UserRole.REPARTIDOR,
          createdAt: { gte: startOfDay },
        },
      }),
    ]);

    const last30DaysOrders = await this.prisma.order.findMany({
      where: { createdAt: { gte: thirtyDaysAgo } },
      select: {
        id: true,
        status: true,
        createdAt: true,
        takenAt: true,
        deliveredAt: true,
        businessId: true,
        business: { select: { name: true } },
        deliveryUserId: true,
        deliveryUser: {
          select: {
            id: true,
            name: true,
          },
        },
      },
    });

    const ordersCreated30 = last30DaysOrders.length;
    const ordersDelivered30 = last30DaysOrders.filter(
      (o) => o.status === OrderStatus.ENTREGADO,
    ).length;
    const ordersCancelled30 = last30DaysOrders.filter(
      (o) => o.status === OrderStatus.CANCELADO,
    ).length;

    const deliveryRate30 =
      ordersCreated30 > 0
        ? Number(((ordersDelivered30 / ordersCreated30) * 100).toFixed(1))
        : 0;

    const deliveredWithTimes = last30DaysOrders.filter(
      (o) => o.status === OrderStatus.ENTREGADO && o.deliveredAt,
    );

    let avgDeliveryTimeMinutes = 0;
    if (deliveredWithTimes.length > 0) {
      const totalMinutes = deliveredWithTimes.reduce((sum, o) => {
        const startTime = o.takenAt ? o.takenAt.getTime() : o.createdAt.getTime();
        const diffMs = o.deliveredAt!.getTime() - startTime;
        return sum + Math.max(0, diffMs / (1000 * 60));
      }, 0);
      avgDeliveryTimeMinutes = Math.round(totalMinutes / deliveredWithTimes.length);
    }

    const businessOrderCountMap: Record<
      string,
      { id: string; name: string; ordersCount: number }
    > = {};
    for (const o of last30DaysOrders) {
      if (!businessOrderCountMap[o.businessId]) {
        businessOrderCountMap[o.businessId] = {
          id: o.businessId,
          name: o.business.name,
          ordersCount: 0,
        };
      }
      businessOrderCountMap[o.businessId].ordersCount++;
    }
    const topBusinesses = Object.values(businessOrderCountMap)
      .sort((a, b) => b.ordersCount - a.ordersCount)
      .slice(0, 5);

    const riderDeliveriesMap: Record<
      string,
      { id: string; name: string; deliveriesCount: number }
    > = {};
    for (const o of last30DaysOrders) {
      if (o.status === OrderStatus.ENTREGADO && o.deliveryUserId && o.deliveryUser) {
        if (!riderDeliveriesMap[o.deliveryUserId]) {
          riderDeliveriesMap[o.deliveryUserId] = {
            id: o.deliveryUserId,
            name: o.deliveryUser.name,
            deliveriesCount: 0,
          };
        }
        riderDeliveriesMap[o.deliveryUserId].deliveriesCount++;
      }
    }

    const topRidersList = Object.values(riderDeliveriesMap)
      .sort((a, b) => b.deliveriesCount - a.deliveriesCount)
      .slice(0, 5);

    const topRiders = await Promise.all(
      topRidersList.map(async (r) => {
        const ratingAgg = await this.prisma.rating.aggregate({
          where: { order: { deliveryUserId: r.id } },
          _avg: { stars: true },
        });
        return {
          ...r,
          averageRating: ratingAgg._avg.stars
            ? Number(ratingAgg._avg.stars.toFixed(1))
            : null,
        };
      }),
    );

    const ordersPerDayMap: Record<string, { created: number; delivered: number }> = {};
    for (let i = 29; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000);
      const dateStr = d.toISOString().split('T')[0];
      ordersPerDayMap[dateStr] = { created: 0, delivered: 0 };
    }

    for (const o of last30DaysOrders) {
      const createdDateStr = o.createdAt.toISOString().split('T')[0];
      if (ordersPerDayMap[createdDateStr]) {
        ordersPerDayMap[createdDateStr].created++;
      }
      if (o.status === OrderStatus.ENTREGADO && o.deliveredAt) {
        const deliveredDateStr = o.deliveredAt.toISOString().split('T')[0];
        if (ordersPerDayMap[deliveredDateStr]) {
          ordersPerDayMap[deliveredDateStr].delivered++;
        }
      }
    }

    const ordersPerDay = Object.entries(ordersPerDayMap).map(([date, counts]) => ({
      date,
      created: counts.created,
      delivered: counts.delivered,
    }));

    return {
      totals: {
        businesses: businessesTotal,
        businessesActive,
        riders: ridersTotal,
        ridersActive,
        ordersAllTime,
      },
      today: {
        ordersCreated: ordersCreatedToday,
        ordersDelivered: ordersDeliveredToday,
        ordersCancelled: ordersCancelledToday,
        ordersActive: ordersActiveToday,
        newRiders: newRidersToday,
      },
      last30Days: {
        ordersCreated: ordersCreated30,
        ordersDelivered: ordersDelivered30,
        ordersCancelled: ordersCancelled30,
        deliveryRate: deliveryRate30,
        avgDeliveryTimeMinutes,
      },
      topBusinesses,
      topRiders,
      ordersPerDay,
    };
  }

  async getOrdersMetrics(query: OrdersMetricsQueryDto) {
    this.logger.log(`[getOrdersMetrics] Filtros: ${JSON.stringify(query)}`);

    const where: any = {};

    if (query.businessId) {
      where.businessId = query.businessId;
    }

    if (query.riderId) {
      where.deliveryUserId = query.riderId;
    }

    if (query.status) {
      where.status = query.status;
    }

    if (query.from || query.to) {
      where.createdAt = {};
      if (query.from) {
        where.createdAt.gte = new Date(query.from);
      }
      if (query.to) {
        const toDate = new Date(query.to);
        toDate.setHours(23, 59, 59, 999);
        where.createdAt.lte = toDate;
      }
    }

    const [total, orders] = await Promise.all([
      this.prisma.order.count({ where }),
      this.prisma.order.findMany({
        where,
        include: {
          business: { select: { id: true, name: true } },
          deliveryUser: { select: { id: true, name: true, phone: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: 200,
      }),
    ]);

    const statusCounts: Record<string, number> = {};
    let totalDeliveryFees = 0;

    for (const o of orders) {
      statusCounts[o.status] = (statusCounts[o.status] || 0) + 1;
      totalDeliveryFees += Number(o.deliveryFee || 0);
    }

    return {
      total,
      statusCounts,
      totalDeliveryFees: Number(totalDeliveryFees.toFixed(2)),
      orders: orders.map((o) => ({
        id: o.id,
        status: o.status,
        customerName: o.customerName,
        customerPhone: o.customerPhone,
        destinationAddress: o.destinationAddress,
        deliveryFee: Number(o.deliveryFee),
        businessId: o.businessId,
        businessName: o.business.name,
        deliveryUserId: o.deliveryUserId,
        riderName: o.deliveryUser?.name || null,
        createdAt: o.createdAt,
        takenAt: o.takenAt,
        deliveredAt: o.deliveredAt,
      })),
    };
  }

  async getRecentLogs() {
    this.logger.log('[getRecentLogs] Obteniendo últimas 100 actividades del sistema');

    const recentOrders = await this.prisma.order.findMany({
      take: 60,
      orderBy: { createdAt: 'desc' },
      include: {
        business: { select: { name: true } },
        deliveryUser: { select: { name: true } },
      },
    });

    const recentRiders = await this.prisma.user.findMany({
      where: { role: UserRole.REPARTIDOR },
      take: 20,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        createdAt: true,
      },
    });

    const recentBusinesses = await this.prisma.business.findMany({
      take: 20,
      orderBy: { createdAt: 'desc' },
      select: {
        id: true,
        name: true,
        createdAt: true,
      },
    });

    const logs: Array<{
      id: string;
      type:
      | 'ORDER_CREATED'
      | 'ORDER_DELIVERED'
      | 'ORDER_CANCELLED'
      | 'RIDER_REGISTERED'
      | 'BUSINESS_CREATED'
      | 'INCIDENCIA';
      description: string;
      businessName: string | null;
      riderName: string | null;
      orderId: string | null;
      createdAt: Date;
    }> = [];

    for (const o of recentOrders) {
      if (o.status === OrderStatus.ENTREGADO && o.deliveredAt) {
        logs.push({
          id: `log-delivered-${o.id}`,
          type: 'ORDER_DELIVERED',
          description: `${o.deliveryUser?.name || 'Repartidor'} entregó pedido de ${o.customerName} en ${o.business.name}`,
          businessName: o.business.name,
          riderName: o.deliveryUser?.name || null,
          orderId: o.id,
          createdAt: o.deliveredAt,
        });
      } else if (o.status === OrderStatus.CANCELADO) {
        logs.push({
          id: `log-cancelled-${o.id}`,
          type: 'ORDER_CANCELLED',
          description: `Pedido de ${o.customerName} en ${o.business.name} fue cancelado`,
          businessName: o.business.name,
          riderName: o.deliveryUser?.name || null,
          orderId: o.id,
          createdAt: o.createdAt,
        });
      } else if (o.status === OrderStatus.INCIDENCIA) {
        logs.push({
          id: `log-incidencia-${o.id}`,
          type: 'INCIDENCIA',
          description: `Incidencia reportada en pedido de ${o.customerName} (${o.business.name})`,
          businessName: o.business.name,
          riderName: o.deliveryUser?.name || null,
          orderId: o.id,
          createdAt: o.createdAt,
        });
      } else {
        logs.push({
          id: `log-created-${o.id}`,
          type: 'ORDER_CREATED',
          description: `Nuevo pedido creado para ${o.customerName} en ${o.business.name}`,
          businessName: o.business.name,
          riderName: o.deliveryUser?.name || null,
          orderId: o.id,
          createdAt: o.createdAt,
        });
      }
    }

    for (const r of recentRiders) {
      logs.push({
        id: `log-rider-${r.id}`,
        type: 'RIDER_REGISTERED',
        description: `Nuevo repartidor registrado: ${r.name}`,
        businessName: null,
        riderName: r.name,
        orderId: null,
        createdAt: r.createdAt,
      });
    }

    for (const b of recentBusinesses) {
      logs.push({
        id: `log-biz-${b.id}`,
        type: 'BUSINESS_CREATED',
        description: `Nuevo negocio registrado: ${b.name}`,
        businessName: b.name,
        riderName: null,
        orderId: null,
        createdAt: b.createdAt,
      });
    }

    logs.sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());

    return logs.slice(0, 100);
  }

  private formatMembershipWithProducts(membership: any, anchorDay?: number) {
    const paymentProducts = membership.paymentProducts || [];
    const products = paymentProducts.map((pp: any) => {
      const type = pp.businessProductSubscription?.productType;
      const name = getProductDisplayName(type);

      return {
        id: pp.id,
        businessProductSubscriptionId: pp.businessProductSubscriptionId,
        productType: type,
        name,
        amountAttributed:
          pp.amountAttributed !== null && pp.amountAttributed !== undefined
            ? Number(pp.amountAttributed)
            : null,
      };
    });

    const isTrial = membership.type === 'TRIAL';
    const isProductScope = Boolean(membership.productType);
    const anchor = isTrial
      ? null
      : isProductScope
      ? (anchorDay ??
        (membership.startDate
          ? getManaguaDateParts(new Date(membership.startDate)).day
          : 1))
      : (anchorDay ??
        membership.business?.billingAnchorDay ??
        (membership.paidAt
          ? getManaguaDateParts(new Date(membership.paidAt)).day
          : membership.startDate
          ? getManaguaDateParts(new Date(membership.startDate)).day
          : 1));

    const startDate = membership.startDate
      ? new Date(membership.startDate)
      : new Date();
    const dueDate =
      isTrial || !anchor
        ? membership.endDate
          ? new Date(membership.endDate)
          : startDate
        : isProductScope && membership.endDate
        ? new Date(membership.endDate)
        : calculateDueDate(startDate, anchor);
    const graceEndsAt = calculateGraceEndsAt(dueDate);

    return {
      ...membership,
      type: membership.type || 'PAID',
      productType: membership.productType ?? null,
      billingScope: isProductScope ? ('PRODUCT' as const) : ('MEMBERSHIP' as const),
      conceptLabel: isProductScope
        ? getProductDisplayName(membership.productType)
        : 'Membresía del negocio',
      isUnitemized: products.length === 0,
      products,
      billing_anchor_day: anchor,
      current_period_start: toManaguaDateString(startDate),
      due_date: toManaguaDateString(dueDate),
      grace_ends_at: graceEndsAt.toISOString(),
    };
  }

  calculateMembershipPeriodDetails(
    business: {
      id: string;
      billingAnchorDay?: number | null;
      commercialAgreement?: { maintenanceFreeEndsAt?: Date | null } | null;
    },
    validMemberships: Array<{
      id: string;
      startDate: Date;
      endDate: Date;
      status: string;
      type?: string;
      paidAt?: Date | null;
    }>,
    options: {
      type?: 'PAID' | 'TRIAL';
      startMode?: 'CONTINUE' | 'TODAY' | 'CUSTOM';
      startDate?: string;
      trialDays?: number;
    },
  ) {
    const type: 'PAID' | 'TRIAL' = options.type === 'TRIAL' ? 'TRIAL' : 'PAID';
    const paidMemberships = (validMemberships || []).filter(
      (m) => (m as any).type !== 'TRIAL',
    );
    const hasActivePaid = paidMemberships.length > 0;
    const latestPaid = paidMemberships[0]; // ordenado por endDate desc

    // Modo sugerido: si hay un pago registrado previo, CONTINUE; de lo contrario TODAY
    const suggestedMode: 'CONTINUE' | 'TODAY' = hasActivePaid ? 'CONTINUE' : 'TODAY';
    const startMode: 'CONTINUE' | 'TODAY' | 'CUSTOM' = options.startMode || suggestedMode;

    const now = new Date();
    const nowParts = getManaguaDateParts(now);
    const todayStart = createManaguaDate(nowParts.year, nowParts.month, nowParts.day, 0, 0, 0, 0);

    const currentAnchor =
      business.billingAnchorDay ??
      (latestPaid
        ? getManaguaDateParts(latestPaid.paidAt ?? latestPaid.startDate).day
        : null);

    let startDateDate: Date;
    let endDateDate: Date;
    let anchorDay: number | null = currentAnchor;
    let willChangeAnchor = false;
    const warnings: string[] = [];

    if (type === 'TRIAL') {
      const days = Number(options.trialDays) > 0 ? Math.floor(Number(options.trialDays)) : 15;
      if (startMode === 'CUSTOM' && options.startDate) {
        startDateDate = parseManaguaDate(options.startDate) || todayStart;
      } else if (startMode === 'CONTINUE' && validMemberships.length > 0) {
        const lParts = getManaguaDateParts(validMemberships[0].endDate);
        startDateDate = createManaguaDate(lParts.year, lParts.month, lParts.day, 0, 0, 0, 0);
      } else {
        startDateDate = todayStart;
      }
      const rawEnd = new Date(startDateDate.getTime() + days * 24 * 60 * 60 * 1000);
      const eParts = getManaguaDateParts(rawEnd);
      endDateDate = createManaguaDate(eParts.year, eParts.month, eParts.day, 0, 0, 0, 0);

      anchorDay = currentAnchor ?? null;
      willChangeAnchor = false;

      const diffDays = Math.round((startDateDate.getTime() - todayStart.getTime()) / (1000 * 60 * 60 * 24));
      if (diffDays > 30) {
        const latestEndStr = validMemberships[0] ? toManaguaDateString(validMemberships[0].endDate) : toManaguaDateString(startDateDate);
        warnings.push(`El periodo empieza en más de 30 días: ya hay coberturas hasta ${latestEndStr}`);
      }
    } else {
      // PAID
      if (startMode === 'CONTINUE') {
        if (latestPaid) {
          const lParts = getManaguaDateParts(latestPaid.endDate);
          startDateDate = createManaguaDate(lParts.year, lParts.month, lParts.day, 0, 0, 0, 0);
          anchorDay = currentAnchor ?? lParts.day;
          endDateDate = calculateDueDate(startDateDate, anchorDay);
        } else if (business.commercialAgreement?.maintenanceFreeEndsAt) {
          const mParts = getManaguaDateParts(new Date(business.commercialAgreement.maintenanceFreeEndsAt));
          startDateDate = createManaguaDate(mParts.year, mParts.month, mParts.day, 0, 0, 0, 0);
          anchorDay = currentAnchor ?? mParts.day;
          endDateDate = calculateDueDate(startDateDate, anchorDay);
        } else {
          startDateDate = todayStart;
          anchorDay = currentAnchor ?? nowParts.day;
          endDateDate = calculateDueDate(startDateDate, anchorDay);
        }
      } else if (startMode === 'TODAY') {
        startDateDate = todayStart;
        anchorDay = nowParts.day;
        endDateDate = calculateDueDate(startDateDate, anchorDay);
      } else {
        // CUSTOM
        startDateDate = parseManaguaDate(options.startDate) || todayStart;
        const customParts = getManaguaDateParts(startDateDate);
        anchorDay = customParts.day;
        endDateDate = calculateDueDate(startDateDate, anchorDay);
      }

      if (currentAnchor !== null && currentAnchor !== undefined && anchorDay !== currentAnchor) {
        willChangeAnchor = true;
        warnings.push(`Vas a cambiar el día de cobro del ${currentAnchor} al ${anchorDay}`);
      }

      const diffDays = Math.round((startDateDate.getTime() - todayStart.getTime()) / (1000 * 60 * 60 * 24));
      if (diffDays > 30) {
        const latestEndStr = latestPaid ? toManaguaDateString(latestPaid.endDate) : toManaguaDateString(startDateDate);
        warnings.push(`El periodo empieza en más de 30 días: ya hay pagos cubriendo hasta ${latestEndStr}`);
      }
    }

    return {
      startDate: toManaguaDateString(startDateDate),
      endDate: toManaguaDateString(endDateDate),
      startDateDate,
      endDateDate,
      anchorDay,
      currentAnchorDay: currentAnchor,
      willChangeAnchor,
      startMode,
      type,
      warnings,
      suggestedMode,
      hasActivePaid,
    };
  }

  /**
   * 331a (A3 + A5): Calcula solapamientos entre pagos PAID válidos del mismo ámbito
   * y el resumen de "Último pago" y "Pagado" separado por concepto (Membresía y cada producto OWN_PERIOD).
   */
  private buildAccountPaymentSummary(
    memberships: Array<any>,
    productSubscriptions: Array<any> = [],
  ) {
    const paidValid = (memberships || []).filter(
      (m) => m.status !== MembershipStatus.CANCELLED && (m as any).type !== MembershipType.TRIAL,
    );

    // Mapa id -> ids de otros pagos PAID válidos del mismo concepto cuyo período se solapa
    const overlapMap = new Map<string, string[]>();
    for (let i = 0; i < paidValid.length; i++) {
      const a = paidValid[i];
      const scopeA = a.productType ?? 'MEMBERSHIP';
      for (let j = i + 1; j < paidValid.length; j++) {
        const b = paidValid[j];
        const scopeB = b.productType ?? 'MEMBERSHIP';
        if (scopeA !== scopeB) continue;
        if (doPeriodsOverlap(a.startDate, a.endDate, b.startDate, b.endDate)) {
          overlapMap.set(a.id, [...(overlapMap.get(a.id) || []), b.id]);
          overlapMap.set(b.id, [...(overlapMap.get(b.id) || []), a.id]);
        }
      }
    }

    const overlappingPayments = paidValid
      .filter((m) => (overlapMap.get(m.id) || []).length > 0)
      .map((m) => ({
        paymentId: m.id,
        scope: m.productType ? ('PRODUCT' as const) : ('MEMBERSHIP' as const),
        productType: m.productType ?? null,
        label: m.productType ? getProductDisplayName(m.productType) : 'Membresía del negocio',
        amount: Math.round(Number(m.amount || 0) * 100) / 100,
        currency: (m.currency || 'USD').toUpperCase(),
        period: {
          start: toManaguaDateString(new Date(m.startDate)),
          end: toManaguaDateString(new Date(m.endDate)),
        },
        overlapsWith: overlapMap.get(m.id) || [],
      }));

    const summarizeGroup = (
      items: Array<any>,
      meta: { label: string; productType: string | null; billingMode?: string },
    ) => {
      let totalPaidUsd = 0;
      let totalPaidNio = 0;
      let overlappingCount = 0;
      for (const m of items) {
        const cur = (m.currency || 'USD').toUpperCase();
        const amt = Number(m.amount || 0);
        if (cur === 'NIO') totalPaidNio += amt;
        else totalPaidUsd += amt;
        if ((overlapMap.get(m.id) || []).length > 0) overlappingCount++;
      }
      const sortedLatest = [...items].sort((a, b) => {
        const aP = new Date(a.paidAt || a.startDate || a.createdAt).getTime();
        const bP = new Date(b.paidAt || b.startDate || b.createdAt).getTime();
        return bP - aP;
      });
      const last = sortedLatest[0] || null;
      return {
        label: meta.label,
        productType: meta.productType,
        ...(meta.billingMode ? { billingMode: meta.billingMode } : {}),
        totalPaidUsd: Math.round(totalPaidUsd * 100) / 100,
        totalPaidNio: Math.round(totalPaidNio * 100) / 100,
        validPaymentsCount: items.length,
        overlappingPaymentsCount: overlappingCount,
        lastPayment: last
          ? {
              id: last.id,
              paidAt: toManaguaDateString(new Date(last.paidAt || last.startDate || last.createdAt)),
              amount: Math.round(Number(last.amount || 0) * 100) / 100,
              currency: (last.currency || 'USD').toUpperCase(),
              period: {
                start: toManaguaDateString(new Date(last.startDate)),
                end: toManaguaDateString(new Date(last.endDate)),
              },
            }
          : null,
      };
    };

    const bizPaid = paidValid.filter((m) => !m.productType);
    const membershipSummary = summarizeGroup(bizPaid, {
      label: 'Membresía del negocio',
      productType: null,
    });

    const productTypesSet = new Set<string>();
    for (const s of productSubscriptions || []) {
      if (
        normalizeProductBillingMode((s as any).billingMode) === 'OWN_PERIOD' ||
        Boolean((s as any).isProductTrial)
      ) {
        productTypesSet.add(s.productType);
      }
    }
    for (const m of paidValid) {
      if (m.productType) productTypesSet.add(m.productType);
    }

    const productsSummary = Array.from(productTypesSet).map((pt) => {
      const sub = (productSubscriptions || []).find((s) => s.productType === pt);
      const items = paidValid.filter((m) => m.productType === pt);
      return summarizeGroup(items, {
        label: getProductDisplayName(pt),
        productType: pt,
        billingMode: normalizeProductBillingMode((sub as any)?.billingMode),
      });
    });

    const totalPaidByCurrency: Record<string, number> = { USD: 0, NIO: 0 };
    for (const m of paidValid) {
      const cur = (m.currency || 'USD').toUpperCase();
      totalPaidByCurrency[cur] =
        Math.round(((totalPaidByCurrency[cur] || 0) + Number(m.amount || 0)) * 100) / 100;
    }

    return {
      membership: membershipSummary,
      products: productsSummary,
      totalPaidByCurrency,
      overlapMap,
      overlappingPayments,
    };
  }

  private async resolveOwnPeriodSubscriptionForPayment(
    businessId: string,
    productType: BusinessProductType,
  ) {
    const sub = await this.prisma.businessProductSubscription.findUnique({
      where: {
        businessId_productType: { businessId, productType },
      },
    });
    if (!sub) {
      throw new NotFoundException({
        statusCode: 404,
        error: 'Not Found',
        code: 'PRODUCT_NOT_FOUND',
        message: `El producto ${getProductDisplayName(productType)} no está agregado en este negocio.`,
      });
    }
    if (
      normalizeProductBillingMode((sub as any).billingMode) !== 'OWN_PERIOD' &&
      !Boolean((sub as any).isProductTrial)
    ) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'PRODUCT_NOT_OWN_PERIOD',
        message: `El producto ${getProductDisplayName(productType)} se cobra junto con la membresía del negocio. Registrá el pago en la membresía general.`,
      });
    }
    return sub;
  }

  private buildOwnPeriodEffectiveMemberships(
    sub: any,
    productMemberships: Array<{
      id: string;
      startDate: Date;
      endDate: Date;
      status: string;
      type?: string;
      paidAt?: Date | null;
    }>,
  ) {
    const list = [...(productMemberships || [])];
    // Si el producto está en prueba gratis, NO inyectar una membresía PAID sintética
    // (solo el vencimiento de la prueba se usa si el usuario elige CONTINUE/"Renovar").
    if (Boolean(sub?.isProductTrial)) {
      return list;
    }
    if (sub.ownPeriodStart && sub.ownPeriodEnd) {
      const ownEnd = new Date(sub.ownPeriodEnd);
      const ownStart = new Date(sub.ownPeriodStart);
      const latestEnd = list[0]?.endDate ? new Date(list[0].endDate).getTime() : 0;
      if (ownEnd.getTime() > latestEnd) {
        list.unshift({
          id: `own-period-${sub.id}`,
          startDate: ownStart,
          endDate: ownEnd,
          status: MembershipStatus.ACTIVE,
          type: MembershipType.PAID,
          paidAt: ownStart,
        });
      }
    }
    return list;
  }

  private attachPeriodOverlapWarning(
    details: any,
    existingMemberships: Array<{
      id: string;
      startDate: Date;
      endDate: Date;
      status: string;
      type?: string;
    }>,
  ) {
    const warningCodes: string[] = [];
    const warningMessages: string[] = [];
    let overlapWarning: {
      code: 'PERIOD_ALREADY_COVERED';
      message: string;
      suggestedStartDate: string;
      overlappingPaymentIds: string[];
    } | null = null;

    if (details.type !== 'TRIAL') {
      const validPaid = (existingMemberships || []).filter(
        (m) =>
          m.status !== MembershipStatus.CANCELLED &&
          (m as any).type !== MembershipType.TRIAL &&
          !String(m.id).startsWith('own-period-'),
      );
      const overlapping = validPaid.filter((m) =>
        doPeriodsOverlap(details.startDateDate, details.endDateDate, m.startDate, m.endDate),
      );
      if (overlapping.length > 0) {
        const latestEndDate = validPaid.reduce(
          (max, m) => (m.endDate.getTime() > max.getTime() ? m.endDate : max),
          overlapping[0].endDate,
        );
        const latestEndStr = toManaguaDateString(latestEndDate);
        const msg = `Ya hay un pago válido para este período. ¿Querés renovar desde el ${formatShortSpanishDate(latestEndStr)}?`;
        warningCodes.push('PERIOD_ALREADY_COVERED');
        warningMessages.push(msg);
        overlapWarning = {
          code: 'PERIOD_ALREADY_COVERED',
          message: msg,
          suggestedStartDate: latestEndStr,
          overlappingPaymentIds: overlapping.map((m) => m.id),
        };
        if (!details.warnings.includes('PERIOD_ALREADY_COVERED')) {
          details.warnings = [...details.warnings, 'PERIOD_ALREADY_COVERED'];
        }
      }
    }

    return {
      ...details,
      warningCodes,
      warningMessages,
      overlapWarning,
    };
  }

  async previewMembershipPeriod(businessId: string, query: any) {
    this.logger.log(`[previewMembershipPeriod] businessId=${businessId}, query=${JSON.stringify(query)}`);

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      include: {
        commercialAgreement: {
          select: { maintenanceFreeEndsAt: true },
        },
      },
    });

    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }

    // 328a / 331a: Si se envía productType, calcular la vista previa sobre la vigencia propia del producto
    if (query?.productType) {
      const productType = String(query.productType).toUpperCase() as BusinessProductType;
      if (!Object.values(BusinessProductType).includes(productType)) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_PRODUCT_TYPE',
          message: 'Tipo de producto no válido.',
        });
      }
      const sub = await this.resolveOwnPeriodSubscriptionForPayment(businessId, productType);
      const isSubTrial = Boolean((sub as any).isProductTrial);
      const postTrialMode = isSubTrial
        ? normalizeProductBillingMode((sub as any).postTrialBillingMode)
        : 'OWN_PERIOD';

      // 331a (B3): Producto en prueba con cobro posterior WITH_MEMBERSHIP
      if (isSubTrial && postTrialMode === 'WITH_MEMBERSHIP') {
        const bizMemberships = await this.prisma.membership.findMany({
          where: {
            businessId,
            productType: null,
            status: { not: MembershipStatus.CANCELLED },
          },
          orderBy: { endDate: 'desc' },
        });
        const bizBilling = computeBusinessMembershipBilling(business, bizMemberships, new Date());
        const nowParts = getManaguaDateParts(new Date());
        const todayStr = toManaguaDateString(
          createManaguaDate(nowParts.year, nowParts.month, nowParts.day, 0, 0, 0, 0),
        );
        return {
          startDate: todayStr,
          endDate: bizBilling.due_date ?? todayStr,
          anchorDay: bizBilling.billing_anchor_day,
          currentAnchorDay: bizBilling.billing_anchor_day,
          willChangeAnchor: false,
          startMode: 'TODAY' as const,
          type: 'PAID' as const,
          warnings: [],
          warningCodes: [],
          warningMessages: [],
          overlapWarning: null,
          suggestedMode: 'TODAY' as const,
          hasActivePaid: false,
          productType,
          billingScope: 'PRODUCT' as const,
          conceptLabel: getProductDisplayName(productType),
          isTrialConversion: true,
          postTrialBillingMode: 'WITH_MEMBERSHIP' as const,
          suggestedAmount: 0,
          monthlyFee: getProductMonthlyFee(sub),
        };
      }

      const productMemberships = await this.prisma.membership.findMany({
        where: {
          businessId,
          productType,
          status: { not: MembershipStatus.CANCELLED },
        },
        orderBy: { endDate: 'desc' },
      });

      const effectiveMemberships = this.buildOwnPeriodEffectiveMemberships(sub, productMemberships);
      const virtualTarget = {
        id: business.id,
        billingAnchorDay: (sub as any).ownBillingAnchorDay ?? null,
        commercialAgreement: null,
      };

      // 331a (B3): Si está en prueba OWN_PERIOD y elige CONTINUE ("Renovar"), el primer período pagado arranca al terminar la prueba
      let details: any;
      if (
        isSubTrial &&
        (query.type || 'PAID') !== 'TRIAL' &&
        query.startMode === 'CONTINUE' &&
        ((sub as any).productTrialEndsAt || (sub as any).ownPeriodEnd)
      ) {
        const rawTrialEnd = new Date((sub as any).productTrialEndsAt ?? (sub as any).ownPeriodEnd);
        const endParts = getManaguaDateParts(rawTrialEnd);
        const startDateDate = createManaguaDate(endParts.year, endParts.month, endParts.day, 0, 0, 0, 0);
        const anchorDay = endParts.day;
        const endDateDate = calculateDueDate(startDateDate, anchorDay);
        details = {
          startDate: toManaguaDateString(startDateDate),
          endDate: toManaguaDateString(endDateDate),
          startDateDate,
          endDateDate,
          anchorDay,
          currentAnchorDay: null,
          willChangeAnchor: false,
          startMode: 'CONTINUE' as const,
          type: 'PAID' as const,
          warnings: [],
          suggestedMode: 'TODAY' as const,
          hasActivePaid: false,
        };
      } else {
        details = this.calculateMembershipPeriodDetails(virtualTarget, effectiveMemberships, {
          type: query.type,
          startMode: query.startMode,
          startDate: query.startDate,
          trialDays: query.trialDays,
        });
      }

      const withOverlap = this.attachPeriodOverlapWarning(details, productMemberships);

      return {
        ...withOverlap,
        productType,
        billingScope: 'PRODUCT' as const,
        conceptLabel: getProductDisplayName(productType),
        isTrialConversion: isSubTrial,
        postTrialBillingMode: isSubTrial ? postTrialMode : null,
        suggestedAmount: getProductMonthlyFee(sub),
      };
    }

    const memberships = await this.prisma.membership.findMany({
      where: {
        businessId,
        productType: null,
        status: { not: MembershipStatus.CANCELLED },
      },
      orderBy: { endDate: 'desc' },
    });

    const details = this.calculateMembershipPeriodDetails(business, memberships, {
      type: query.type,
      startMode: query.startMode,
      startDate: query.startDate,
      trialDays: query.trialDays,
    });

    return this.attachPeriodOverlapWarning(details, memberships);
  }

  async createMembership(dto: CreateMembershipDto, createdBy: string) {
    this.logger.log(
      `[createMembership] Registrando membresía para negocio=${dto.businessId}, productType=${dto.productType || 'MEMBERSHIP'}, tipo=${dto.type || 'PAID'}, monto=${dto.amount} ${dto.currency || 'USD'}`,
    );

    const business = await this.prisma.business.findUnique({
      where: { id: dto.businessId },
      include: {
        commercialAgreement: {
          select: { maintenanceFreeEndsAt: true },
        },
      },
    });

    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }

    if (isNonBillingAccountType((business as any).accountType)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'ACCOUNT_TYPE_NO_BILLING',
        message: 'Las cuentas demo e internas no reciben pagos.',
      });
    }

    const isTrial = (dto.type || 'PAID') === 'TRIAL';

    // 328a / 331a: Flujo exclusivo para pagos de un producto OWN_PERIOD o conversión desde prueba por producto
    if (dto.productType) {
      const productType = dto.productType;
      const sub = await this.resolveOwnPeriodSubscriptionForPayment(dto.businessId, productType);
      const isSubTrial = Boolean((sub as any).isProductTrial);
      const postTrialMode = isSubTrial
        ? normalizeProductBillingMode((sub as any).postTrialBillingMode)
        : 'OWN_PERIOD';
      const now = new Date();

      // 331a (B3): Conversión de producto en prueba hacia WITH_MEMBERSHIP (sin cambiar fecha del negocio)
      if (!isTrial && isSubTrial && postTrialMode === 'WITH_MEMBERSHIP') {
        const coverage = await resolveBusinessCoverage(this.prisma, dto.businessId, now);
        if (!coverage.isCovered) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'NO_ACTIVE_MEMBERSHIP',
            message:
              'El negocio no tiene una membresía vigente para sumar este producto. Registrá primero el pago de la membresía.',
          });
        }

        const bizMemberships = await this.prisma.membership.findMany({
          where: {
            businessId: dto.businessId,
            productType: null,
            status: { not: MembershipStatus.CANCELLED },
          },
          orderBy: { endDate: 'desc' },
        });
        const bizBilling = computeBusinessMembershipBilling(business, bizMemberships, now);
        const nowParts = getManaguaDateParts(now);
        const todayStart = createManaguaDate(nowParts.year, nowParts.month, nowParts.day, 0, 0, 0, 0);
        const bizDueDate = bizBilling.due_date_date ?? todayStart;

        const converted = await this.prisma.$transaction(async (tx) => {
          // Cerrar la membresía TRIAL previa de ese producto
          await tx.membership.updateMany({
            where: {
              businessId: dto.businessId,
              productType,
              type: MembershipType.TRIAL,
              status: MembershipStatus.ACTIVE,
            },
            data: { status: MembershipStatus.EXPIRED },
          });

          const updatedSub = await tx.businessProductSubscription.update({
            where: { id: sub.id },
            data: {
              status: BusinessProductStatus.ACTIVE,
              billingMode: 'WITH_MEMBERSHIP',
              ownBillingAnchorDay: null,
              ownPeriodStart: null,
              ownPeriodEnd: null,
              isProductTrial: false,
              productTrialEndsAt: null,
              postTrialBillingMode: null,
              firstActivatedAt: (sub as any).firstActivatedAt ?? sub.activatedAt ?? now,
              activatedAt: sub.activatedAt ?? now,
              deactivatedAt: null,
              deactivatedBy: null,
              autoRenew: true,
              renewalCanceledAt: null,
            },
          });

          // Enlazar a la membresía vigente del negocio sin tocar monto ni fechas del negocio
          const activeBizMem = await tx.membership.findFirst({
            where: {
              businessId: dto.businessId,
              productType: null,
              status: MembershipStatus.ACTIVE,
            },
            orderBy: { endDate: 'desc' },
            select: { id: true },
          });

          if (activeBizMem) {
            await tx.membershipPaymentProduct.upsert({
              where: {
                membershipPaymentId_businessProductSubscriptionId: {
                  membershipPaymentId: activeBizMem.id,
                  businessProductSubscriptionId: sub.id,
                },
              },
              create: {
                membershipPaymentId: activeBizMem.id,
                businessProductSubscriptionId: sub.id,
                amountAttributed: new Prisma.Decimal(0),
              },
              update: {},
            });
          }

          let createdPayment: any = null;
          if (Number(dto.amount || 0) > 0) {
            createdPayment = await tx.membership.create({
              data: {
                businessId: dto.businessId,
                productType,
                type: MembershipType.PAID,
                startDate: todayStart,
                endDate: bizDueDate,
                amount: dto.amount,
                currency: dto.currency || 'USD',
                paymentMethod: dto.paymentMethod || PaymentMethod.TRANSFERENCIA,
                paidAt: parseManaguaDate(dto.paidAt) || now,
                notes:
                  dto.notes ||
                  `Conversión de prueba de ${getProductDisplayName(productType)} a membresía del negocio`,
                status: MembershipStatus.ACTIVE,
                createdBy,
                paymentProducts: {
                  create: [
                    {
                      businessProductSubscriptionId: sub.id,
                      amountAttributed: new Prisma.Decimal(dto.amount),
                    },
                  ],
                },
              },
              include: {
                business: {
                  select: { id: true, name: true, logoUrl: true, billingAnchorDay: true },
                },
                paymentProducts: {
                  include: {
                    businessProductSubscription: {
                      select: { id: true, productType: true, status: true },
                    },
                  },
                },
              },
            });
          }

          await tx.businessProductAuditLog.create({
            data: {
              businessId: dto.businessId,
              productType,
              action: BusinessProductAction.CONFIG_UPDATED,
              performedBy: createdBy,
              reason:
                dto.notes ||
                `Conversión de prueba de ${getProductDisplayName(productType)} a cobro junto con la membresía`,
              metadata: {
                event: 'PRODUCT_TRIAL_CONVERTED_TO_WITH_MEMBERSHIP',
                previousBillingMode: 'OWN_PERIOD',
                newBillingMode: 'WITH_MEMBERSHIP',
                proratedAmount: Number(dto.amount || 0),
                paymentId: createdPayment?.id ?? null,
                businessDueDate: bizBilling.due_date,
              },
            },
          });

          return { updatedSub, createdPayment };
        });

        if (converted.createdPayment) {
          return {
            ...this.formatMembershipWithProducts(converted.createdPayment),
            convertedToBillingMode: 'WITH_MEMBERSHIP' as const,
            businessDueDate: bizBilling.due_date,
          };
        }

        return {
          id: null,
          businessId: dto.businessId,
          productType,
          billingScope: 'PRODUCT' as const,
          conceptLabel: getProductDisplayName(productType),
          convertedToBillingMode: 'WITH_MEMBERSHIP' as const,
          businessDueDate: bizBilling.due_date,
          amount: 0,
          message: `${getProductDisplayName(productType)} pasó a cobrarse junto con la membresía del negocio (próximo cobro ${bizBilling.due_date ?? 'sin fecha'}).`,
          subscription: converted.updatedSub,
        };
      }

      const validProductMemberships = await this.prisma.membership.findMany({
        where: {
          businessId: dto.businessId,
          productType,
          status: { not: MembershipStatus.CANCELLED },
        },
        orderBy: { endDate: 'desc' },
      });

      const effectiveMemberships = this.buildOwnPeriodEffectiveMemberships(
        sub,
        validProductMemberships,
      );
      const virtualTarget = {
        id: business.id,
        billingAnchorDay: (sub as any).ownBillingAnchorDay ?? null,
        commercialAgreement: null,
      };

      let periodDetails: any;
      if (
        !isTrial &&
        isSubTrial &&
        dto.startMode === 'CONTINUE' &&
        ((sub as any).productTrialEndsAt || (sub as any).ownPeriodEnd)
      ) {
        const rawTrialEnd = new Date((sub as any).productTrialEndsAt ?? (sub as any).ownPeriodEnd);
        const endParts = getManaguaDateParts(rawTrialEnd);
        const startDateDate = createManaguaDate(endParts.year, endParts.month, endParts.day, 0, 0, 0, 0);
        const anchorDay = endParts.day;
        const endDateDate = calculateDueDate(startDateDate, anchorDay);
        periodDetails = {
          startDate: toManaguaDateString(startDateDate),
          endDate: toManaguaDateString(endDateDate),
          startDateDate,
          endDateDate,
          anchorDay,
          currentAnchorDay: null,
          willChangeAnchor: false,
          startMode: 'CONTINUE' as const,
          type: 'PAID' as const,
          warnings: [],
          suggestedMode: 'TODAY' as const,
          hasActivePaid: false,
        };
      } else {
        periodDetails = this.calculateMembershipPeriodDetails(
          virtualTarget,
          effectiveMemberships,
          {
            type: isTrial ? 'TRIAL' : 'PAID',
            startMode: dto.startMode,
            startDate: dto.startDate,
            trialDays: dto.trialDays,
          },
        );
      }

      const newStartDate = periodDetails.startDateDate;
      const newEndDate = periodDetails.endDateDate;
      const productAnchorDay = periodDetails.anchorDay;

      const result = await this.prisma.$transaction(async (tx) => {
        if (!isTrial && isSubTrial) {
          await tx.membership.updateMany({
            where: {
              businessId: dto.businessId,
              productType,
              type: MembershipType.TRIAL,
              status: MembershipStatus.ACTIVE,
            },
            data: { status: MembershipStatus.EXPIRED },
          });
        }

        const membership = await tx.membership.create({
          data: {
            businessId: dto.businessId,
            productType,
            type: isTrial ? MembershipType.TRIAL : MembershipType.PAID,
            startDate: newStartDate,
            endDate: newEndDate,
            amount: isTrial ? new Prisma.Decimal(0) : dto.amount,
            currency: isTrial ? 'USD' : (dto.currency || 'USD'),
            paymentMethod: isTrial
              ? PaymentMethod.OTRO
              : (dto.paymentMethod || PaymentMethod.TRANSFERENCIA),
            paidAt: isTrial ? null : (parseManaguaDate(dto.paidAt) || now),
            notes: dto.notes,
            status: dto.status || MembershipStatus.ACTIVE,
            createdBy,
            paymentProducts: {
              create: [
                {
                  businessProductSubscriptionId: sub.id,
                  amountAttributed: isTrial
                    ? new Prisma.Decimal(0)
                    : new Prisma.Decimal(dto.amount),
                },
              ],
            },
          },
          include: {
            business: {
              select: { id: true, name: true, logoUrl: true, billingAnchorDay: true },
            },
            paymentProducts: {
              include: {
                businessProductSubscription: {
                  select: { id: true, productType: true, status: true },
                },
              },
            },
          },
        });

        await tx.businessProductSubscription.update({
          where: { id: sub.id },
          data: {
            status: BusinessProductStatus.ACTIVE,
            firstActivatedAt: (sub as any).firstActivatedAt ?? sub.activatedAt ?? now,
            activatedAt: sub.activatedAt ?? now,
            deactivatedAt: null,
            deactivatedBy: null,
            autoRenew: true,
            renewalCanceledAt: null,
            billingMode: 'OWN_PERIOD',
            ownPeriodStart: newStartDate,
            ownPeriodEnd: newEndDate,
            ...(isTrial
              ? {
                  isProductTrial: true,
                  productTrialEndsAt: newEndDate,
                  trialUsedAt: (sub as any).trialUsedAt ?? now,
                }
              : {
                  isProductTrial: false,
                  productTrialEndsAt: null,
                  postTrialBillingMode: null,
                  ...(productAnchorDay ? { ownBillingAnchorDay: productAnchorDay } : {}),
                }),
          },
        });

        if (productType === BusinessProductType.PREVENTA) {
          await tx.posPreventaSettings.upsert({
            where: { businessId: dto.businessId },
            create: { businessId: dto.businessId },
            update: {},
          });
        }

        await tx.businessProductAuditLog.create({
          data: {
            businessId: dto.businessId,
            productType,
            action: BusinessProductAction.ACTIVATED,
            performedBy: createdBy,
            reason: isTrial
              ? `Prueba gratis registrada para ${getProductDisplayName(productType)}`
              : isSubTrial
                ? `Conversión de prueba a pago para ${getProductDisplayName(productType)} (fecha propia)`
                : `Pago registrado para ${getProductDisplayName(productType)} (fecha propia)`,
            metadata: {
              event: isSubTrial && !isTrial ? 'PRODUCT_TRIAL_CONVERTED_TO_OWN_PERIOD' : 'PRODUCT_PAYMENT_REGISTERED',
              membershipId: membership.id,
              billingMode: 'OWN_PERIOD',
              type: isTrial ? 'TRIAL' : 'PAID',
              startMode: periodDetails.startMode,
              amount: isTrial ? 0 : Number(dto.amount),
              currency: isTrial ? 'USD' : (dto.currency || 'USD'),
              ownPeriodStart: toManaguaDateString(newStartDate),
              ownPeriodEnd: toManaguaDateString(newEndDate),
              ownBillingAnchorDay: !isTrial
                ? (productAnchorDay ?? (sub as any).ownBillingAnchorDay ?? null)
                : ((sub as any).ownBillingAnchorDay ?? null),
            },
          },
        });

        return membership;
      });

      this.logger.log(
        `[createMembership] OK pago de producto OWN_PERIOD creado id=${result.id} productType=${productType} (${toManaguaDateString(newStartDate)} -> ${toManaguaDateString(newEndDate)})`,
      );
      return this.formatMembershipWithProducts(
        result,
        isTrial ? undefined : (productAnchorDay ?? undefined),
      );
    }

    const validMemberships = await this.prisma.membership.findMany({
      where: {
        businessId: dto.businessId,
        productType: null,
        status: { not: MembershipStatus.CANCELLED },
      },
      orderBy: { endDate: 'desc' },
    });

    const periodDetails = this.calculateMembershipPeriodDetails(business, validMemberships, {
      type: isTrial ? 'TRIAL' : 'PAID',
      startMode: dto.startMode,
      startDate: dto.startDate,
      trialDays: dto.trialDays,
    });

    const newStartDate = periodDetails.startDateDate;
    const newEndDate = periodDetails.endDateDate;
    const anchorDay = periodDetails.anchorDay;

    // Normalizar lista de productos
    const productItems: Array<{ businessProductSubscriptionId: string; amountAttributed?: number }> = [];

    if (Array.isArray(dto.products) && dto.products.length > 0) {
      for (const p of dto.products) {
        if (p.businessProductSubscriptionId) {
          productItems.push({
            businessProductSubscriptionId: p.businessProductSubscriptionId,
            amountAttributed: p.amountAttributed !== undefined ? p.amountAttributed : undefined,
          });
        }
      }
    } else {
      const rawIds = dto.businessProductSubscriptionIds || dto.businessProductSubscriptionId || [];
      for (const id of rawIds) {
        if (id && !productItems.some((item) => item.businessProductSubscriptionId === id)) {
          productItems.push({ businessProductSubscriptionId: id });
        }
      }
    }

    // Validar que todas las suscripciones pertenezcan al negocio
    if (productItems.length > 0) {
      const subIds = productItems.map((p) => p.businessProductSubscriptionId);
      const validSubs = await this.prisma.businessProductSubscription.findMany({
        where: {
          id: { in: subIds },
          businessId: dto.businessId,
        },
      });

      if (validSubs.length !== subIds.length) {
        throw new BadRequestException(
          'Una o más suscripciones de producto no existen o no pertenecen a este negocio.',
        );
      }
    }

    const result = await this.prisma.$transaction(async (tx) => {
      const membership = await tx.membership.create({
        data: {
          businessId: dto.businessId,
          type: isTrial ? MembershipType.TRIAL : MembershipType.PAID,
          startDate: newStartDate,
          endDate: newEndDate,
          amount: isTrial ? new Prisma.Decimal(0) : dto.amount,
          currency: isTrial ? 'USD' : (dto.currency || 'USD'),
          paymentMethod: isTrial ? PaymentMethod.OTRO : (dto.paymentMethod || PaymentMethod.TRANSFERENCIA),
          paidAt: isTrial ? null : (parseManaguaDate(dto.paidAt) || new Date()),
          notes: dto.notes,
          status: dto.status || MembershipStatus.ACTIVE,
          createdBy,
          paymentProducts: !isTrial && productItems.length > 0
            ? {
                create: productItems.map((item) => ({
                  businessProductSubscriptionId: item.businessProductSubscriptionId,
                  amountAttributed:
                    item.amountAttributed !== undefined && item.amountAttributed !== null
                      ? new Prisma.Decimal(item.amountAttributed)
                      : null,
                })),
              }
            : undefined,
        },
        include: {
          business: {
            select: { id: true, name: true, logoUrl: true, billingAnchorDay: true },
          },
          paymentProducts: {
            include: {
              businessProductSubscription: {
                select: { id: true, productType: true, status: true },
              },
            },
          },
        },
      });

      if (!isTrial && anchorDay) {
        await tx.business.update({
          where: { id: dto.businessId },
          data: { billingAnchorDay: anchorDay },
        });
      }

      // Si la membresía está ACTIVE y no ha vencido su período de gracia, activar productos
      const now = new Date();
      const dueDate = isTrial || !anchorDay ? newEndDate : calculateDueDate(membership.startDate, anchorDay);
      const graceEndsAt = calculateGraceEndsAt(dueDate);

      if (membership.status === MembershipStatus.ACTIVE && now < graceEndsAt) {
        const subsToActivate = productItems.length > 0
          ? productItems.map((p) => p.businessProductSubscriptionId)
          : (isTrial
              ? (await tx.businessProductSubscription.findMany({
                  where: { businessId: dto.businessId, billingMode: 'WITH_MEMBERSHIP' },
                  select: { id: true },
                })).map((s) => s.id)
              : []);

        for (const subId of subsToActivate) {
          const sub = await tx.businessProductSubscription.findUnique({
            where: { id: subId },
          });

          if (sub) {
            await tx.businessProductSubscription.update({
              where: { id: sub.id },
              data: {
                status: BusinessProductStatus.ACTIVE,
                firstActivatedAt: (sub as any).firstActivatedAt ?? sub.activatedAt ?? now,
                activatedAt: sub.activatedAt ?? now,
                deactivatedAt: null,
                deactivatedBy: null,
                autoRenew: true,
                renewalCanceledAt: null,
              },
            });

            await tx.businessProductAuditLog.create({
              data: {
                businessId: dto.businessId,
                productType: sub.productType,
                action: BusinessProductAction.ACTIVATED,
                performedBy: createdBy,
                reason: isTrial
                  ? 'Activación por prueba gratis de membresía'
                  : 'Activación automática por registro de pago de membresía',
                metadata: {
                  membershipId: membership.id,
                  amountAttributed: productItems.find((p) => p.businessProductSubscriptionId === subId)?.amountAttributed,
                },
              },
            });

            if (sub.productType === BusinessProductType.POS) {
              await tx.business.update({ where: { id: dto.businessId }, data: { hasPOS: true } });
            } else if (sub.productType === BusinessProductType.CARTERA_COBRO) {
              await tx.business.update({ where: { id: dto.businessId }, data: { hasCarteraCobro: true } });
            } else if (sub.productType === BusinessProductType.CITAS) {
              await tx.business.update({ where: { id: dto.businessId }, data: { hasCitas: true } });
            } else if (sub.productType === BusinessProductType.DELIVERY) {
              await tx.business.update({ where: { id: dto.businessId }, data: { hasTrackDeli: true } });
            } else if (sub.productType === BusinessProductType.PREVENTA) {
              await tx.posPreventaSettings.upsert({
                where: { businessId: dto.businessId },
                create: { businessId: dto.businessId },
                update: {},
              });
            }
          }
        }
      }

      return membership;
    });

    this.logger.log(`[createMembership] OK membresía creada id=${result.id} (tipo=${result.type}, productos: ${productItems.length})`);
    return this.formatMembershipWithProducts(result, isTrial ? undefined : (anchorDay ?? undefined));
  }

  async uploadPaymentProof(id: string, file: Express.Multer.File) {
    this.logger.log(`[uploadPaymentProof] Subiendo comprobante para membresía id=${id}`);

    const membership = await this.prisma.membership.findUnique({
      where: { id },
    });

    if (!membership) {
      throw new NotFoundException('Membresía no encontrada');
    }

    if (!file) {
      throw new BadRequestException('Archivo de comprobante no proporcionado');
    }

    const proofUrl = await this.uploadService.uploadDocument(file, `memberships/${id}`);

    const updated = await this.prisma.membership.update({
      where: { id },
      data: { paymentProofUrl: proofUrl },
      include: {
        business: {
          select: { id: true, name: true, logoUrl: true },
        },
        paymentProducts: {
          include: {
            businessProductSubscription: {
              select: { id: true, productType: true, status: true },
            },
          },
        },
      },
    });

    this.logger.log(`[uploadPaymentProof] OK comprobante subido: ${proofUrl}`);

    return {
      url: proofUrl,
      membership: this.formatMembershipWithProducts(updated),
    };
  }

  async getMemberships(query: MembershipsQueryDto) {
    this.logger.log(`[getMemberships] Filtros: ${JSON.stringify(query)}`);

    const where: any = {};

    if (query.businessId) {
      where.businessId = query.businessId;
    }

    if (query.status) {
      where.status = query.status;
    }

    if (query.expiringSoon === 'true' || query.expiringSoon === (true as any)) {
      const now = new Date();
      const inFiveDays = new Date(now.getTime() + 5 * 24 * 60 * 60 * 1000);
      where.status = MembershipStatus.ACTIVE;
      where.endDate = {
        gte: now,
        lte: inFiveDays,
      };
    }

    const memberships = await this.prisma.membership.findMany({
      where,
      include: {
        business: {
          select: { id: true, name: true, logoUrl: true },
        },
        paymentProducts: {
          include: {
            businessProductSubscription: {
              select: { id: true, productType: true, status: true },
            },
          },
        },
      },
      orderBy: { endDate: 'desc' },
    });

    return memberships.map((m) => this.formatMembershipWithProducts(m));
  }

  async getExpiringMemberships() {
    this.logger.log('[getExpiringMemberships] Obteniendo membresías que vencen en 7 días');

    const now = new Date();
    const inSevenDays = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

    const expiring = await this.prisma.membership.findMany({
      where: {
        status: MembershipStatus.ACTIVE,
        business: { accountType: 'CLIENTE' },
        endDate: {
          gte: now,
          lte: inSevenDays,
        },
      },
      include: {
        business: {
          select: { id: true, name: true, logoUrl: true },
        },
        paymentProducts: {
          include: {
            businessProductSubscription: {
              select: { id: true, productType: true, status: true },
            },
          },
        },
      },
      orderBy: { endDate: 'asc' },
    });

    return expiring.map((m) => {
      const daysLeft = Math.max(
        0,
        Math.ceil((m.endDate.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)),
      );
      const formatted = this.formatMembershipWithProducts(m);
      return {
        ...formatted,
        daysLeft,
      };
    });
  }

  async updateMembership(id: string, dto: UpdateMembershipDto) {
    this.logger.log(`[updateMembership] Actualizando membresía id=${id}`);

    const membership = await this.prisma.membership.findUnique({
      where: { id },
    });

    if (!membership) {
      throw new NotFoundException('Membresía no encontrada');
    }

    const updated = await this.prisma.membership.update({
      where: { id },
      data: {
        ...(dto.startDate !== undefined && { startDate: new Date(dto.startDate) }),
        ...(dto.endDate !== undefined && { endDate: new Date(dto.endDate) }),
        ...(dto.amount !== undefined && { amount: dto.amount }),
        ...(dto.currency !== undefined && { currency: dto.currency }),
        ...(dto.paymentMethod !== undefined && { paymentMethod: dto.paymentMethod }),
        ...(dto.paidAt !== undefined && { paidAt: new Date(dto.paidAt) }),
        ...(dto.notes !== undefined && { notes: dto.notes }),
        ...(dto.status !== undefined && { status: dto.status }),
      },
      include: {
        business: {
          select: { id: true, name: true, logoUrl: true, billingAnchorDay: true },
        },
        paymentProducts: {
          include: {
            businessProductSubscription: {
              select: { id: true, productType: true, status: true },
            },
          },
        },
      },
    });

    if (dto.startDate) {
      const parsedStart = new Date(dto.startDate);
      const anchorDay = getManaguaDateParts(parsedStart).day;
      if (membership.productType) {
        await this.prisma.businessProductSubscription
          .update({
            where: {
              businessId_productType: {
                businessId: membership.businessId,
                productType: membership.productType,
              },
            },
            data: {
              ownBillingAnchorDay: anchorDay,
              ownPeriodStart: parsedStart,
              ...(dto.endDate ? { ownPeriodEnd: new Date(dto.endDate) } : {}),
            },
          })
          .catch((e) =>
            this.logger.warn(`[updateMembership] No se pudo actualizar período OWN_PERIOD: ${e.message}`),
          );
      } else {
        await this.prisma.business.update({
          where: { id: membership.businessId },
          data: { billingAnchorDay: anchorDay },
        }).catch((e) => this.logger.warn(`[updateMembership] No se pudo actualizar billingAnchorDay: ${e.message}`));
        if (updated.business) {
          updated.business.billingAnchorDay = anchorDay;
        }
      }
    } else if (dto.endDate && membership.productType) {
      await this.prisma.businessProductSubscription
        .update({
          where: {
            businessId_productType: {
              businessId: membership.businessId,
              productType: membership.productType,
            },
          },
          data: {
            ownPeriodEnd: new Date(dto.endDate),
          },
        })
        .catch((e) =>
          this.logger.warn(`[updateMembership] No se pudo actualizar ownPeriodEnd: ${e.message}`),
        );
    }

    this.logger.log(`[updateMembership] OK membresía actualizada id=${id}`);
    return this.formatMembershipWithProducts(updated);
  }

  async voidMembership(id: string, dto: VoidMembershipDto, currentUserId: string) {
    this.logger.log(`[voidMembership] Anulando membresía id=${id}, userId=${currentUserId}, motivo=${dto.reason}`);

    const membership = await this.prisma.membership.findUnique({
      where: { id },
      include: {
        business: {
          select: { id: true, name: true, logoUrl: true, billingAnchorDay: true },
        },
        paymentProducts: {
          include: {
            businessProductSubscription: {
              select: { id: true, productType: true, status: true },
            },
          },
        },
      },
    });

    if (!membership) {
      throw new NotFoundException('Membresía no encontrada');
    }

    if (membership.status === MembershipStatus.CANCELLED) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'MEMBERSHIP_ALREADY_VOIDED',
        message: 'Esta membresía ya se encuentra anulada',
      });
    }

    // Verificar si era la única membresía activa del mismo ámbito (negocio o producto OWN_PERIOD)
    const otherActiveMemberships = await this.prisma.membership.count({
      where: {
        businessId: membership.businessId,
        productType: membership.productType ?? null,
        id: { not: id },
        status: MembershipStatus.ACTIVE,
      },
    });
    const isOnlyActive = otherActiveMemberships === 0;

    const voidNote = `[ANULADA el ${new Date().toISOString()} por ${currentUserId}]: ${dto.reason.trim()}`;
    const newNotes = membership.notes ? `${membership.notes}\n${voidNote}` : voidNote;

    const updated = await this.prisma.membership.update({
      where: { id },
      data: {
        status: MembershipStatus.CANCELLED,
        notes: newNotes,
      },
      include: {
        business: {
          select: { id: true, name: true, logoUrl: true, billingAnchorDay: true },
        },
        paymentProducts: {
          include: {
            businessProductSubscription: {
              select: { id: true, productType: true, status: true },
            },
          },
        },
      },
    });

    await this.prisma.businessProductAuditLog.create({
      data: {
        businessId: membership.businessId,
        productType: membership.productType ?? BusinessProductType.POS,
        action: BusinessProductAction.DEACTIVATED,
        performedBy: currentUserId,
        reason: membership.productType
          ? `Anulación de pago de ${getProductDisplayName(membership.productType)}: ${dto.reason.trim()}`
          : `Anulación de membresía: ${dto.reason.trim()}`,
        metadata: {
          membershipId: membership.id,
          productType: membership.productType ?? null,
          voidedAt: new Date().toISOString(),
          voidReason: dto.reason.trim(),
          isOnlyActive,
        },
      },
    });

    this.logger.log(`[voidMembership] OK membresía anulada id=${id}, isOnlyActive=${isOnlyActive}`);

    return {
      membership: this.formatMembershipWithProducts(updated),
      warning: isOnlyActive
        ? 'Esta era la única membresía activa del negocio. El negocio pasa a su estado real según vigencia.'
        : null,
    };
  }

  async getBusinessMemberships(businessId: string) {
    this.logger.log(`[getBusinessMemberships] Obteniendo historial para businessId=${businessId}`);

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
    });

    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }

    const memberships = await this.prisma.membership.findMany({
      where: { businessId },
      include: {
        business: {
          select: { id: true, name: true, logoUrl: true, billingAnchorDay: true, createdAt: true },
        },
        paymentProducts: {
          include: {
            businessProductSubscription: {
              select: { id: true, productType: true, status: true },
            },
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    });

    return memberships.map((m) =>
      this.formatMembershipWithProducts(m, business.billingAnchorDay ?? undefined),
    );
  }

  /**
   * 307a — Lista unificada de pagos del negocio (membresías, prima, cuotas, mantenimiento, pagos únicos)
   * sin duplicados, con los IDs para editar, anular y adjuntar comprobante en los endpoints existentes.
   */
  async getBusinessUnifiedPayments(
    businessId: string,
    filters?: {
      scope?: string;
      productType?: string;
      includeVoided?: string;
    },
  ) {
    this.logger.log(`[getBusinessUnifiedPayments] businessId=${businessId}, filters=${JSON.stringify(filters || {})}`);

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      include: {
        productSubscriptions: true,
        memberships: {
          where: { type: { not: MembershipType.TRIAL } },
          include: {
            paymentProducts: {
              include: {
                businessProductSubscription: {
                  select: { id: true, productType: true, status: true },
                },
              },
            },
          },
          orderBy: [{ paidAt: { sort: 'desc', nulls: 'last' } }, { createdAt: 'desc' }],
        },
        commercialAgreement: {
          include: {
            payments: {
              orderBy: [{ paidAt: 'desc' }, { createdAt: 'desc' }],
            },
          },
        },
      },
    });

    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }

    const accountSummary = this.buildAccountPaymentSummary(
      business.memberships || [],
      business.productSubscriptions || [],
    );

    const agreement = (business as any).commercialAgreement;
    const isOneTimePlan = Boolean(
      agreement && agreement.saleModality !== CommercialSaleModality.MEMBRESIA_MENSUAL,
    );

    const seenKeys = new Set<string>();
    const payments: Array<{
      id: string;
      source: 'MEMBERSHIP' | 'COMMERCIAL';
      paidAt: string;
      paidAtIso: string;
      type: 'MEMBRESIA' | 'MANTENIMIENTO' | 'PRIMA' | 'CUOTA' | 'PAGO_UNICO';
      concept: string;
      productType: string | null;
      billingScope: 'MEMBERSHIP' | 'PRODUCT' | 'COMMERCIAL';
      period: { start: string; end: string } | null;
      overlapsWith: string[];
      products: Array<{
        id: string;
        subscriptionId: string;
        productType: string;
        name: string;
        amountAttributed: number | null;
      }>;
      paymentMethod: string;
      referenceNumber: string | null;
      amount: number;
      currency: string;
      paymentProofUrl: string | null;
      status: 'VIGENTE' | 'VENCIDO' | 'ANULADO';
      notes: string | null;
      voidedAt: string | null;
      voidReason: string | null;
      createdAt: string;
      actions: {
        membershipId: string | null;
        commercialPaymentId: string | null;
        agreementId: string | null;
        canEdit: boolean;
        canVoid: boolean;
        canAttachProof: boolean;
      };
    }> = [];

    for (const m of business.memberships || []) {
      const key = `MEMBERSHIP:${m.id}`;
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);

      const isMaintenance = isOneTimePlan && (m.currency || '').toUpperCase() === 'NIO';
      const paidDateObj = new Date(m.paidAt || m.startDate || m.createdAt);
      const isCancelled = m.status === MembershipStatus.CANCELLED;
      const status: 'VIGENTE' | 'VENCIDO' | 'ANULADO' = isCancelled
        ? 'ANULADO'
        : m.status === MembershipStatus.EXPIRED
          ? 'VENCIDO'
          : 'VIGENTE';

      const products = (m.paymentProducts || []).map((pp: any) => {
        const pType = pp.businessProductSubscription?.productType || 'DESCONOCIDO';
        const pName = getProductDisplayName(pType);
        return {
          id: pp.id,
          subscriptionId: pp.businessProductSubscriptionId,
          productType: pType,
          name: pName,
          amountAttributed:
            pp.amountAttributed !== null && pp.amountAttributed !== undefined
              ? Number(pp.amountAttributed)
              : null,
        };
      });

      const isProductPayment = Boolean(m.productType);
      const conceptLabel = isProductPayment
        ? `Producto: ${getProductDisplayName(m.productType)}`
        : isMaintenance
          ? 'Mantenimiento mensual'
          : 'Membresía mensual';

      payments.push({
        id: m.id,
        source: 'MEMBERSHIP',
        paidAt: toManaguaDateString(paidDateObj),
        paidAtIso: paidDateObj.toISOString(),
        type: isMaintenance ? 'MANTENIMIENTO' : 'MEMBRESIA',
        concept: conceptLabel,
        productType: m.productType ?? null,
        billingScope: isProductPayment ? 'PRODUCT' : 'MEMBERSHIP',
        period: {
          start: toManaguaDateString(new Date(m.startDate)),
          end: toManaguaDateString(new Date(m.endDate)),
        },
        overlapsWith: isCancelled ? [] : (accountSummary.overlapMap.get(m.id) || []),
        products,
        paymentMethod: m.paymentMethod,
        referenceNumber: null,
        amount: Math.round(Number(m.amount) * 100) / 100,
        currency: (m.currency || 'USD').toUpperCase(),
        paymentProofUrl: m.paymentProofUrl || null,
        status,
        notes: m.notes || null,
        voidedAt: isCancelled && (m as any).voidedAt ? new Date((m as any).voidedAt).toISOString() : null,
        voidReason: (m as any).voidReason || null,
        createdAt: m.createdAt.toISOString(),
        actions: {
          membershipId: m.id,
          commercialPaymentId: null,
          agreementId: null,
          canEdit: !isCancelled,
          canVoid: !isCancelled,
          canAttachProof: true,
        },
      });
    }

    if (agreement && Array.isArray(agreement.payments)) {
      for (const p of agreement.payments) {
        const key = `COMMERCIAL:${p.id}`;
        if (seenKeys.has(key)) continue;
        seenKeys.add(key);

        const rawKind = String(p.kind || 'PAGO').toUpperCase();
        const type: 'PRIMA' | 'CUOTA' | 'PAGO_UNICO' =
          rawKind === 'ADELANTO' || rawKind === 'PRIMA'
            ? 'PRIMA'
            : rawKind === 'CUOTA'
              ? 'CUOTA'
              : 'PAGO_UNICO';
        const concept =
          type === 'PRIMA'
            ? 'Prima / adelanto'
            : type === 'CUOTA'
              ? 'Cuota de crédito'
              : 'Pago único';

        const paidDateObj = new Date(p.paidAt || p.createdAt);
        const isVoided = Boolean(p.voidedAt);

        payments.push({
          id: p.id,
          source: 'COMMERCIAL',
          paidAt: toManaguaDateString(paidDateObj),
          paidAtIso: paidDateObj.toISOString(),
          type,
          concept,
          productType: null,
          billingScope: 'COMMERCIAL',
          period: null,
          overlapsWith: [],
          products: [],
          paymentMethod: p.paymentMethod,
          referenceNumber: p.referenceNumber || null,
          amount: Math.round(Number(p.amount) * 100) / 100,
          currency: (p.currency || agreement.currency || 'USD').toUpperCase(),
          paymentProofUrl: p.paymentProofUrl || null,
          status: isVoided ? 'ANULADO' : 'VIGENTE',
          notes: p.notes || null,
          voidedAt: p.voidedAt ? new Date(p.voidedAt).toISOString() : null,
          voidReason: p.voidReason || null,
          createdAt: p.createdAt.toISOString(),
          actions: {
            membershipId: null,
            commercialPaymentId: p.id,
            agreementId: agreement.id,
            canEdit: false,
            canVoid: !isVoided,
            canAttachProof: true,
          },
        });
      }
    }

    // 331a (A4): Ordenar por inicio del período descendente y, dentro del mismo período, por fecha de pago descendente
    payments.sort((a, b) => {
      const aPeriodStart = a.period?.start || a.paidAt || '';
      const bPeriodStart = b.period?.start || b.paidAt || '';
      const periodDiff = bPeriodStart.localeCompare(aPeriodStart);
      if (periodDiff !== 0) return periodDiff;
      const paidDiff = new Date(b.paidAtIso).getTime() - new Date(a.paidAtIso).getTime();
      if (paidDiff !== 0) return paidDiff;
      return new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime();
    });

    // 331a (A4): Filtros opcionales scope, productType e includeVoided (default true)
    let filteredPayments = [...payments];
    if (filters?.scope) {
      const sc = filters.scope.trim().toUpperCase();
      if (sc === 'MEMBERSHIP' || sc === 'PRODUCT' || sc === 'COMMERCIAL') {
        filteredPayments = filteredPayments.filter((p) => p.billingScope === sc);
      }
    }
    if (filters?.productType) {
      const pt = filters.productType.trim().toUpperCase();
      filteredPayments = filteredPayments.filter((p) => p.productType === pt);
    }
    const includeVoided =
      filters?.includeVoided === undefined
        ? true
        : String(filters.includeVoided).trim().toLowerCase() !== 'false';
    if (!includeVoided) {
      filteredPayments = filteredPayments.filter((p) => p.status !== 'ANULADO');
    }

    const totalsByCurrency: Record<string, number> = { USD: 0, NIO: 0 };
    for (const p of filteredPayments) {
      if (p.status === 'ANULADO') continue;
      const cur = p.currency || 'USD';
      totalsByCurrency[cur] = Math.round(((totalsByCurrency[cur] || 0) + p.amount) * 100) / 100;
    }

    return {
      businessId: business.id,
      businessName: business.name,
      accountType: normalizeAccountType((business as any).accountType),
      totalCount: filteredPayments.length,
      totalsByCurrency,
      summaryByConcept: {
        membership: accountSummary.membership,
        products: accountSummary.products,
        totalPaidByCurrency: accountSummary.totalPaidByCurrency,
      },
      overlappingPayments: accountSummary.overlappingPayments,
      payments: filteredPayments,
    };
  }

  @Cron(CronExpression.EVERY_HOUR)
  async handleExpiredMembershipsCron() {
    await this.reconcileExpiredMemberships();
  }

  async reconcileExpiredMemberships(targetDate: Date = new Date()): Promise<{ expiredMembershipsCount: number; deactivatedProductsCount: number }> {
    this.logger.log(`[reconcileExpiredMemberships] Verificando membresías vencidas a las ${targetDate.toISOString()}`);

    const activeMemberships = await this.prisma.membership.findMany({
      where: {
        status: MembershipStatus.ACTIVE,
        business: { accountType: 'CLIENTE' },
      },
      include: {
        paymentProducts: true,
        business: {
          select: {
            id: true,
            accountType: true,
            createdAt: true,
            billingAnchorDay: true,
          },
        },
      },
    });

    const expiredMemberships = activeMemberships.filter((m) => {
      if (m.productType) {
        const endParts = getManaguaDateParts(m.endDate);
        const dueDate = createManaguaDate(endParts.year, endParts.month, endParts.day, 0, 0, 0, 0);
        const graceEndsAt = calculateGraceEndsAt(dueDate);
        return targetDate >= graceEndsAt;
      }
      const anchor =
        m.business?.billingAnchorDay ?? getManaguaDateParts(m.startDate).day;
      const dueDate = calculateDueDate(m.startDate, anchor);
      const graceEndsAt = calculateGraceEndsAt(dueDate);
      return targetDate >= graceEndsAt;
    });

    if (expiredMemberships.length === 0) {
      return { expiredMembershipsCount: 0, deactivatedProductsCount: 0 };
    }

    const expiredIds = expiredMemberships.map((m) => m.id);
    await this.prisma.membership.updateMany({
      where: { id: { in: expiredIds } },
      data: { status: MembershipStatus.EXPIRED },
    });

    let deactivatedProductsCount = 0;
    const affectedSubscriptionIds = new Set<string>();
    for (const m of expiredMemberships) {
      if (m.productType) continue; // Productos OWN_PERIOD evalúan vencimiento en tiempo real sin perder su estado de contratado
      for (const p of m.paymentProducts) {
        affectedSubscriptionIds.add(p.businessProductSubscriptionId);
      }
    }

    for (const subId of affectedSubscriptionIds) {
      const sub = await this.prisma.businessProductSubscription.findUnique({
        where: { id: subId },
        include: { business: { select: { id: true, businessType: true } } },
      });

      if (!sub || sub.status !== BusinessProductStatus.ACTIVE) continue;
      if (normalizeProductBillingMode((sub as any).billingMode) === 'OWN_PERIOD') continue;

      if (sub.productType === BusinessProductType.DELIVERY && sub.business.businessType === BusinessType.EMPRESA_RIDERS) {
        continue;
      }

      const hasOtherCoverage = await this.prisma.membershipPaymentProduct.findFirst({
        where: {
          businessProductSubscriptionId: subId,
          membershipPayment: {
            status: MembershipStatus.ACTIVE,
            startDate: { lte: targetDate },
            endDate: { gte: targetDate },
          },
        },
      });

      if (!hasOtherCoverage) {
        // 244a: Comprobar si el negocio está cubierto por mantenimiento gratis
        const coverage = await resolveBusinessCoverage(this.prisma, sub.businessId, targetDate);
        if (coverage.isCovered && coverage.source === 'MAINTENANCE_FREE') {
          continue;
        }

        await this.prisma.businessProductSubscription.update({
          where: { id: subId },
          data: {
            status: BusinessProductStatus.INACTIVE,
            deactivatedAt: targetDate,
          },
        });

        await this.prisma.businessProductAuditLog.create({
          data: {
            businessId: sub.businessId,
            productType: sub.productType,
            action: BusinessProductAction.DEACTIVATED,
            performedBy: 'system-auto-expiration',
            reason: 'Expiración automática por membresía vencida',
            metadata: {
              expiredAt: targetDate,
              subId,
            },
          },
        });

        if (sub.productType === BusinessProductType.POS) {
          await this.prisma.business.update({ where: { id: sub.businessId }, data: { hasPOS: false } });
        } else if (sub.productType === BusinessProductType.CARTERA_COBRO) {
          await this.prisma.business.update({ where: { id: sub.businessId }, data: { hasCarteraCobro: false } });
        } else if (sub.productType === BusinessProductType.CITAS) {
          await this.prisma.business.update({ where: { id: sub.businessId }, data: { hasCitas: false } });
        } else if (sub.productType === BusinessProductType.DELIVERY) {
          await this.prisma.business.update({ where: { id: sub.businessId }, data: { hasTrackDeli: false } });
        }

        // 300b (#11 CUENTA_DISPOSITIVO): aviso por módulo vencido después del commit
        try {
          const todayManagua = formatDateInTimezone(targetDate, DEFAULT_BUSINESS_TIMEZONE);
          void Promise.resolve(
            this.pushService.sendFireAndForget({
              businessId: sub.businessId,
              roles: [UserRole.ENCARGADO, UserRole.SUPERADMIN],
              category: PushCategory.CUENTA_DISPOSITIVO,
              title: 'Módulo vencido',
              body: `Tu módulo ${sub.productType} venció. Contactá a NEXOL para renovarlo.`,
              data: {
                category: PushCategory.CUENTA_DISPOSITIVO,
                screen: 'subscription',
                id: sub.productType,
              },
              dedupeKey: `module_expired:${sub.businessId}:${sub.productType}:${todayManagua}`,
              dedupeWindowMinutes: 1440,
            }),
          ).catch(() => {});
        } catch {}

        deactivatedProductsCount++;
      }
    }

    this.logger.log(`[reconcileExpiredMemberships] Completado: ${expiredMemberships.length} membresías expiradas, ${deactivatedProductsCount} productos desactivados.`);
    return {
      expiredMembershipsCount: expiredMemberships.length,
      deactivatedProductsCount,
    };
  }
  async updateUserQuota(id: string, extraUserSlots: number) {
    if (typeof extraUserSlots !== 'number' || extraUserSlots < 0) {
      throw new BadRequestException('El número de cupos extra debe ser un entero positivo o cero');
    }
    
    await this.prisma.business.update({
      where: { id },
      data: { extraUserSlots },
    });
    
    this.logger.log(`[updateUserQuota] Se actualizaron los cupos extra del negocio ${id} a ${extraUserSlots}`);
    return this.userQuotaService.getUsage(id);
  }

  async getBusinessDevices(businessId: string, includeArchived = false) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true },
    });
    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }

    const where: Prisma.PosDeviceWhereInput = { businessId };
    if (!includeArchived) {
      where.archivedAt = null;
    }

    const devices = await this.prisma.posDevice.findMany({
      where,
      orderBy: [{ lastSeenAt: 'desc' }, { createdAt: 'desc' }],
    });

    return devices.map(({ secretHash, ...d }) => d);
  }

  async getBusinessDevicesSummary(businessId: string) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true },
    });
    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }

    const [
      active,
      revoked,
      archived,
      activeMobilePos,
      activeMobilePreventa,
      posSub,
      preventaSub,
    ] = await Promise.all([
      this.prisma.posDevice.count({
        where: { businessId, status: PosDeviceStatus.ACTIVE, archivedAt: null },
      }),
      this.prisma.posDevice.count({
        where: { businessId, status: PosDeviceStatus.REVOKED, archivedAt: null },
      }),
      this.prisma.posDevice.count({
        where: { businessId, archivedAt: { not: null } },
      }),
      this.prisma.posDevice.count({
        where: {
          businessId,
          category: 'MOBILE',
          deviceScope: 'POS',
          status: PosDeviceStatus.ACTIVE,
          archivedAt: null,
        },
      }),
      this.prisma.posDevice.count({
        where: {
          businessId,
          category: 'MOBILE',
          deviceScope: 'PREVENTA',
          status: PosDeviceStatus.ACTIVE,
          archivedAt: null,
        },
      }),
      this.prisma.businessProductSubscription.findUnique({
        where: {
          businessId_productType: {
            businessId,
            productType: BusinessProductType.POS,
          },
        },
        select: { status: true, maxMobileDevices: true },
      }),
      this.prisma.businessProductSubscription.findUnique({
        where: {
          businessId_productType: {
            businessId,
            productType: BusinessProductType.PREVENTA,
          },
        },
        select: { status: true, maxRouteSellers: true },
      }),
    ]);

    return {
      active,
      revoked,
      archived,
      mobileQuotas: {
        pos: {
          active: activeMobilePos,
          max:
            posSub && posSub.status === BusinessProductStatus.ACTIVE
              ? (posSub.maxMobileDevices ?? 0)
              : 0,
        },
        preventa: {
          active: activeMobilePreventa,
          max:
            preventaSub && preventaSub.status === BusinessProductStatus.ACTIVE
              ? (preventaSub.maxRouteSellers ?? 4)
              : 0,
        },
      },
    };
  }

  async updateBusinessDevice(
    businessId: string,
    deviceIdOrId: string,
    dto: UpdateDeviceDto,
    actorUser?: JwtPayload,
  ) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true },
    });
    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }

    const device = await this.prisma.posDevice.findFirst({
      where: {
        businessId,
        OR: [{ id: deviceIdOrId }, { deviceId: deviceIdOrId }],
      },
    });

    if (!device) {
      throw new NotFoundException('Dispositivo no encontrado');
    }

    const isRevokingMobile =
      device.category === 'MOBILE' && dto.status === PosDeviceStatus.REVOKED;

    let normalizedSeriesPrefix: string | undefined;
    if (dto.offlineSeriesPrefix !== undefined) {
      const cleaned = normalizeSeriesPrefix(dto.offlineSeriesPrefix);
      if (!cleaned) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_SERIES_PREFIX',
          message:
            'La serie de comprobantes debe tener entre 1 y 12 letras o números (por ejemplo, C1 o CAJA1).',
        });
      }
      const existingPrefix = await this.prisma.posDevice.findFirst({
        where: {
          businessId,
          id: { not: device.id },
          offlineSeriesPrefix: cleaned,
        },
        select: { id: true },
      });
      if (existingPrefix) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'SERIES_PREFIX_TAKEN',
          message: `Otra computadora del negocio ya usa la serie "${cleaned}".`,
        });
      }
      normalizedSeriesPrefix = cleaned;
    }

    const updated = await this.prisma.posDevice.update({
      where: { id: device.id },
      data: {
        ...(dto.status !== undefined && { status: dto.status }),
        ...(dto.name !== undefined && { name: dto.name.trim() }),
        ...(normalizedSeriesPrefix !== undefined && {
          offlineSeriesPrefix: normalizedSeriesPrefix,
        }),
        ...(isRevokingMobile && { secretHash: null }),
        ...(dto.status === PosDeviceStatus.ACTIVE && { archivedAt: null }),
      },
    });

    if (dto.status === PosDeviceStatus.REVOKED) {
      // 300b (#10 CUENTA_DISPOSITIVO): enviar aviso al propio dispositivo revocado y luego desactivar su token (después del commit, sin bloquear)
      try {
        void Promise.resolve()
          .then(async () => {
            try {
              if (device.category === 'MOBILE') {
                await this.pushService.send({
                  businessId,
                  deviceId: device.deviceId,
                  allowRevokedDevice: true,
                  category: PushCategory.CUENTA_DISPOSITIVO,
                  title: 'Dispositivo revocado',
                  body: 'Este equipo fue desconectado de tu negocio. Contactá al encargado.',
                  data: {
                    category: PushCategory.CUENTA_DISPOSITIVO,
                    screen: 'device_revoked',
                    id: device.id,
                  },
                  dedupeKey: `device_revoked:${device.id}:${Math.floor(Date.now() / 60000)}`,
                });
              }
              await this.pushService.deactivateTokensByDevice(businessId, device.deviceId);
            } catch (err: any) {
              try {
                this.logger.warn(
                  `[updateBusinessDevice] No se pudo notificar/desactivar tokens push del dispositivo ${device.deviceId}: ${err?.message || 'desconocido'}`,
                );
              } catch {}
            }
          })
          .catch(() => {});
      } catch (err: any) {
        this.logger.warn(
          `[updateBusinessDevice] No se pudieron desactivar tokens push del dispositivo ${device.deviceId}: ${err?.message || 'desconocido'}`,
        );
      }
    }

    let action = 'DEVICE_UPDATED';
    if (dto.status && dto.status !== device.status) {
      action = dto.status === PosDeviceStatus.REVOKED ? 'DEVICE_REVOKED' : 'DEVICE_ACTIVATED';
    }

    await this.auditService.record({
      businessId,
      userId: actorUser?.sub || 'system-superadmin',
      userRole: actorUser?.role || 'SUPERADMIN',
      action,
      entityType: 'PosDevice',
      entityId: device.id,
      before: {
        status: device.status,
        name: device.name,
        offlineSeriesPrefix: device.offlineSeriesPrefix,
      },
      after: {
        status: updated.status,
        name: updated.name,
        offlineSeriesPrefix: updated.offlineSeriesPrefix,
      },
    });

    this.logger.log(
      `[updateBusinessDevice] Dispositivo ${device.id} (${device.deviceId}) actualizado: status=${updated.status}, name="${updated.name}"`,
    );

    const { secretHash, ...safe } = updated;
    return safe;
  }

  async getBusinessWebDevices(businessId: string) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true },
    });
    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }
    const devices = await this.prisma.posDevice.findMany({
      where: { businessId, category: 'WEB', archivedAt: null },
      orderBy: [{ lastSeenAt: 'desc' }, { createdAt: 'desc' }],
    });
    const userIds = Array.from(new Set(devices.map((d) => d.userId).filter(Boolean))) as string[];
    const users = userIds.length > 0 ? await this.prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, name: true, email: true },
    }) : [];
    const userMap = new Map(users.map((u) => [u.id, u]));

    return devices.map(({ secretHash, ...d }) => ({
      ...d,
      user: d.userId ? userMap.get(d.userId) || null : null,
    }));
  }

  async updateBusinessWebDevice(
    businessId: string,
    deviceIdOrId: string,
    dto: UpdateDeviceDto,
    actorUser?: JwtPayload,
  ) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true },
    });
    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }

    const device = await this.prisma.posDevice.findFirst({
      where: {
        businessId,
        category: 'WEB',
        OR: [{ id: deviceIdOrId }, { deviceId: deviceIdOrId }],
      },
    });

    if (!device) {
      throw new NotFoundException('Dispositivo web no encontrado');
    }

    const isRevokingMobile =
      device.category === 'MOBILE' && dto.status === PosDeviceStatus.REVOKED;

    let normalizedSeriesPrefix: string | undefined;
    if (dto.offlineSeriesPrefix !== undefined) {
      const cleaned = normalizeSeriesPrefix(dto.offlineSeriesPrefix);
      if (!cleaned) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_SERIES_PREFIX',
          message:
            'La serie de comprobantes debe tener entre 1 y 12 letras o números (por ejemplo, C1 o CAJA1).',
        });
      }
      const existingPrefix = await this.prisma.posDevice.findFirst({
        where: {
          businessId,
          id: { not: device.id },
          offlineSeriesPrefix: cleaned,
        },
        select: { id: true },
      });
      if (existingPrefix) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'SERIES_PREFIX_TAKEN',
          message: `Otra computadora del negocio ya usa la serie "${cleaned}".`,
        });
      }
      normalizedSeriesPrefix = cleaned;
    }

    const updated = await this.prisma.posDevice.update({
      where: { id: device.id },
      data: {
        ...(dto.status !== undefined && { status: dto.status }),
        ...(dto.name !== undefined && { name: dto.name.trim() }),
        ...(normalizedSeriesPrefix !== undefined && {
          offlineSeriesPrefix: normalizedSeriesPrefix,
        }),
        ...(isRevokingMobile && { secretHash: null }),
        ...(dto.status === PosDeviceStatus.ACTIVE && { archivedAt: null }),
      },
    });

    let action = 'WEB_DEVICE_UPDATED';
    if (dto.status && dto.status !== device.status) {
      action = dto.status === PosDeviceStatus.REVOKED ? 'WEB_DEVICE_REVOKED' : 'WEB_DEVICE_ACTIVATED';
    }

    await this.auditService.record({
      businessId,
      userId: actorUser?.sub || 'system-superadmin',
      userRole: actorUser?.role || 'SUPERADMIN',
      action,
      entityType: 'PosDevice',
      entityId: device.id,
      before: {
        status: device.status,
        name: device.name,
        offlineSeriesPrefix: device.offlineSeriesPrefix,
      },
      after: {
        status: updated.status,
        name: updated.name,
        offlineSeriesPrefix: updated.offlineSeriesPrefix,
      },
    });

    this.logger.log(
      `[updateBusinessWebDevice] Dispositivo web ${device.id} (${device.deviceId}) actualizado: status=${updated.status}, name="${updated.name}"`,
    );

    const { secretHash, ...safe } = updated;
    return safe;
  }

  /**
   * 297a - Archivar todos los dispositivos revocados de un negocio (solo SUPERADMIN).
   */
  async archiveRevokedDevices(businessId: string, actorUser?: JwtPayload) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true },
    });
    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }

    const now = new Date();
    const result = await this.prisma.posDevice.updateMany({
      where: {
        businessId,
        status: PosDeviceStatus.REVOKED,
        archivedAt: null,
      },
      data: {
        archivedAt: now,
      },
    });

    if (result.count > 0) {
      await this.auditService.record({
        businessId,
        userId: actorUser?.sub || 'system-superadmin',
        userRole: actorUser?.role || 'SUPERADMIN',
        action: 'DEVICES_BULK_ARCHIVED',
        entityType: 'PosDevice',
        reason: `Se archivaron ${result.count} equipos revocados`,
      });
    }

    this.logger.log(
      `[archiveRevokedDevices] ${result.count} dispositivos revocados archivados para businessId=${businessId}`,
    );

    return { archived: result.count };
  }

  /**
   * 300b (#12 AVISO_NEXOL): Broadcast push solo para SUPERADMIN.
   */
  async broadcastPush(dto: BroadcastPushDto, actorUser: JwtPayload) {
    return this.pushService.broadcast({
      title: dto.title,
      body: dto.body,
      businessIds: dto.businessIds,
      actorUserId: actorUser.sub,
      actorRole: actorUser.role,
    });
  }

  async updatePosSubscription(
    businessId: string,
    dto: UpdatePosSubscriptionDto,
    actorUser?: JwtPayload,
  ) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true, salonProfile: true },
    });
    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }

    const sub = await this.prisma.businessProductSubscription.findUnique({
      where: {
        businessId_productType: {
          businessId,
          productType: BusinessProductType.POS,
        },
      },
    });

    if (!sub) {
      throw new NotFoundException('Suscripción POS no encontrada para este negocio');
    }

    let updatedSub = sub;
    if (dto.maxDevices !== undefined) {
      updatedSub = await this.prisma.businessProductSubscription.update({
        where: { id: sub.id },
        data: {
          maxDevices: dto.maxDevices,
        },
      });

      await this.auditService.record({
        businessId,
        userId: actorUser?.sub || 'system-superadmin',
        userRole: actorUser?.role || 'SUPERADMIN',
        action: 'DEVICE_LIMIT_CHANGED',
        entityType: 'BusinessProductSubscription',
        entityId: sub.id,
        before: { maxDevices: sub.maxDevices },
        after: { maxDevices: updatedSub.maxDevices },
      });

      this.logger.log(
        `[updatePosSubscription] Límite maxDevices de businessId=${businessId} cambiado de ${sub.maxDevices} a ${updatedSub.maxDevices}`,
      );
    }

    if (dto.maxMobileDevices !== undefined) {
      if (
        dto.maxMobileDevices !== null &&
        (dto.maxMobileDevices < 0 || dto.maxMobileDevices > 50)
      ) {
        throw new BadRequestException('maxMobileDevices debe estar entre 0 y 50');
      }

      const prevMaxMobileDevices = (updatedSub as any).maxMobileDevices ?? 0;
      updatedSub = await this.prisma.businessProductSubscription.update({
        where: { id: sub.id },
        data: {
          maxMobileDevices: dto.maxMobileDevices ?? 0,
        },
      });

      await this.auditService.record({
        businessId,
        userId: actorUser?.sub || 'system-superadmin',
        userRole: actorUser?.role || 'SUPERADMIN',
        action: 'MOBILE_DEVICE_LIMIT_CHANGED',
        entityType: 'BusinessProductSubscription',
        entityId: sub.id,
        before: { maxMobileDevices: prevMaxMobileDevices },
        after: { maxMobileDevices: (updatedSub as any).maxMobileDevices },
      });

      this.logger.log(
        `[updatePosSubscription] Límite maxMobileDevices de businessId=${businessId} cambiado de ${prevMaxMobileDevices} a ${(updatedSub as any).maxMobileDevices} por ${actorUser?.sub || 'system'}`,
      );
    }

    // 326a / 332a: Configuración de inicio de sesión y capacidades sin internet por negocio
    if (
      dto.offlineLoginEnabled !== undefined ||
      dto.maxOfflineDays !== undefined ||
      dto.offlineCapabilities !== undefined
    ) {
      if (
        dto.maxOfflineDays !== undefined &&
        (!Number.isInteger(dto.maxOfflineDays) || dto.maxOfflineDays < 1 || dto.maxOfflineDays > 15)
      ) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_MAX_OFFLINE_DAYS',
          message: 'El límite de días sin conexión debe estar entre 1 y 15.',
        });
      }

      const prevOfflineLoginEnabled = (updatedSub as any).offlineLoginEnabled ?? true;
      const prevMaxOfflineDays = (updatedSub as any).maxOfflineDays ?? 3;
      const prevOfflineCapabilities = normalizeOfflineCapabilities(
        (updatedSub as any).offlineCapabilities,
      );
      const nextOfflineLoginEnabled =
        dto.offlineLoginEnabled !== undefined ? dto.offlineLoginEnabled : prevOfflineLoginEnabled;
      const nextMaxOfflineDays =
        dto.maxOfflineDays !== undefined ? dto.maxOfflineDays : prevMaxOfflineDays;
      const nextOfflineCapabilities =
        dto.offlineCapabilities !== undefined
          ? normalizeOfflineCapabilities({
              ...prevOfflineCapabilities,
              ...dto.offlineCapabilities,
            })
          : prevOfflineCapabilities;

      updatedSub = await this.prisma.businessProductSubscription.update({
        where: { id: sub.id },
        data: {
          offlineLoginEnabled: nextOfflineLoginEnabled,
          maxOfflineDays: nextMaxOfflineDays,
          ...(dto.offlineCapabilities !== undefined && {
            offlineCapabilities: nextOfflineCapabilities as any,
          }),
        },
      });

      await this.auditService.record({
        businessId,
        userId: actorUser?.sub || 'system-superadmin',
        userRole: actorUser?.role || 'SUPERADMIN',
        action: 'OFFLINE_LOGIN_SETTINGS_CHANGED',
        entityType: 'BusinessProductSubscription',
        entityId: sub.id,
        before: {
          offlineLoginEnabled: prevOfflineLoginEnabled,
          maxOfflineDays: prevMaxOfflineDays,
          offlineCapabilities: prevOfflineCapabilities,
        },
        after: {
          offlineLoginEnabled: nextOfflineLoginEnabled,
          maxOfflineDays: nextMaxOfflineDays,
          offlineCapabilities: nextOfflineCapabilities,
        },
      });

      this.logger.log(
        `[updatePosSubscription] Configuración offline de businessId=${businessId} cambiada: offlineLoginEnabled=${nextOfflineLoginEnabled}, maxOfflineDays=${nextMaxOfflineDays}`,
      );
    }

    if (
      dto.webAdminEnabled !== undefined ||
      dto.webBillingEnabled !== undefined ||
      dto.maxWebDevices !== undefined ||
      dto.webBillingMonthlyUsd !== undefined
    ) {
      if (
        dto.webBillingMonthlyUsd !== undefined &&
        dto.webBillingMonthlyUsd !== null &&
        Number(dto.webBillingMonthlyUsd) < 0
      ) {
        throw new BadRequestException(
          'La tarifa mensual de facturación web no puede ser negativa',
        );
      }
      if (
        dto.maxWebDevices !== undefined &&
        dto.maxWebDevices !== null &&
        dto.maxWebDevices < 0
      ) {
        throw new BadRequestException('maxWebDevices no puede ser negativo');
      }

      const prevWebAdmin = (updatedSub as any).webAdminEnabled ?? true;
      const prevWebBilling = updatedSub.webBillingEnabled;
      const prevMaxWebDevices = updatedSub.maxWebDevices;
      const prevWebBillingMonthlyUsd =
        (updatedSub as any).webBillingMonthlyUsd !== null &&
        (updatedSub as any).webBillingMonthlyUsd !== undefined
          ? Number((updatedSub as any).webBillingMonthlyUsd)
          : null;

      const targetWebAdmin =
        dto.webAdminEnabled !== undefined ? dto.webAdminEnabled : prevWebAdmin;
      let targetWebBilling =
        dto.webBillingEnabled !== undefined ? dto.webBillingEnabled : prevWebBilling;

      // Regla: webBillingEnabled = true exige webAdminEnabled = true
      if (dto.webBillingEnabled === true && !targetWebAdmin) {
        throw new BadRequestException(
          'La facturación web requiere que el acceso a la web admin esté habilitado',
        );
      }

      // Si se apaga webAdminEnabled, también queda apagado webBillingEnabled
      if (!targetWebAdmin) {
        targetWebBilling = false;
      }

      const dataToUpdate: any = {};
      if (dto.webAdminEnabled !== undefined) dataToUpdate.webAdminEnabled = targetWebAdmin;
      if (targetWebBilling !== prevWebBilling || dto.webBillingEnabled !== undefined) {
        dataToUpdate.webBillingEnabled = targetWebBilling;
      }
      if (dto.maxWebDevices !== undefined) dataToUpdate.maxWebDevices = dto.maxWebDevices;
      if (dto.webBillingMonthlyUsd !== undefined) {
        dataToUpdate.webBillingMonthlyUsd =
          dto.webBillingMonthlyUsd !== null
            ? new Prisma.Decimal(dto.webBillingMonthlyUsd)
            : null;
      }

      updatedSub = await this.prisma.businessProductSubscription.update({
        where: { id: sub.id },
        data: dataToUpdate,
      });

      const nextWebBillingMonthlyUsd =
        (updatedSub as any).webBillingMonthlyUsd !== null &&
        (updatedSub as any).webBillingMonthlyUsd !== undefined
          ? Number((updatedSub as any).webBillingMonthlyUsd)
          : null;

      await this.auditService.record({
        businessId,
        userId: actorUser?.sub || 'system-superadmin',
        userRole: actorUser?.role || 'SUPERADMIN',
        action: 'WEB_BILLING_SETTINGS_CHANGED',
        entityType: 'BusinessProductSubscription',
        entityId: sub.id,
        before: {
          webAdminEnabled: prevWebAdmin,
          webBillingEnabled: prevWebBilling,
          maxWebDevices: prevMaxWebDevices,
          webBillingMonthlyUsd: prevWebBillingMonthlyUsd,
        },
        after: {
          webAdminEnabled: updatedSub.webAdminEnabled,
          webBillingEnabled: updatedSub.webBillingEnabled,
          maxWebDevices: updatedSub.maxWebDevices,
          webBillingMonthlyUsd: nextWebBillingMonthlyUsd,
        },
      });

      this.logger.log(
        `[updatePosSubscription] Configuración web admin/billing de businessId=${businessId} cambiada: webAdminEnabled=${updatedSub.webAdminEnabled}, webBillingEnabled=${updatedSub.webBillingEnabled}, maxWebDevices=${updatedSub.maxWebDevices}, webBillingMonthlyUsd=${nextWebBillingMonthlyUsd}`,
      );
    }

    let updatedSalonProfile = business.salonProfile;
    if (dto.salonProfile !== undefined) {
      const newProfile = dto.salonProfile || 'RESTAURANTE';
      const updatedBusiness = await this.prisma.business.update({
        where: { id: businessId },
        data: { salonProfile: newProfile },
        select: { salonProfile: true },
      });
      updatedSalonProfile = updatedBusiness.salonProfile;

      await this.auditService.record({
        businessId,
        userId: actorUser?.sub || 'system-superadmin',
        userRole: actorUser?.role || 'SUPERADMIN',
        action: 'SALON_PROFILE_CHANGED',
        entityType: 'Business',
        entityId: businessId,
        before: { salonProfile: business.salonProfile },
        after: { salonProfile: updatedSalonProfile },
        reason: `Perfil de Salón actualizado a ${updatedSalonProfile}`,
      });

      this.logger.log(
        `[updatePosSubscription] salonProfile de businessId=${businessId} cambiado de ${business.salonProfile} a ${updatedSalonProfile}`,
      );
    }

    if (dto.backofficeTier !== undefined) {
      const newTier = dto.backofficeTier || 'BASIC';
      const beforeTier = (sub as any).backofficeTier || 'BASIC';
      updatedSub = await this.prisma.businessProductSubscription.update({
        where: { id: sub.id },
        data: {
          backofficeTier: newTier,
        } as any,
      });

      await this.auditService.record({
        businessId,
        userId: actorUser?.sub || 'system-superadmin',
        userRole: actorUser?.role || 'SUPERADMIN',
        action: 'BACKOFFICE_TIER_CHANGED',
        entityType: 'BusinessProductSubscription',
        entityId: sub.id,
        before: { backofficeTier: beforeTier },
        after: { backofficeTier: newTier },
        reason: `Nivel de Backoffice actualizado a ${newTier}`,
      });

      this.logger.log(
        `[updatePosSubscription] backofficeTier de businessId=${businessId} cambiado de ${beforeTier} a ${newTier}`,
      );
    }

    if (dto.trialHours !== undefined) {
      if (dto.trialHours === null) {
        const prevHours = (updatedSub as any).trialHours;
        const prevStarted = (updatedSub as any).trialStartedAt;
        const prevEnds = (updatedSub as any).trialEndsAt;

        updatedSub = await this.prisma.businessProductSubscription.update({
          where: { id: sub.id },
          data: {
            trialHours: null,
            trialStartedAt: null,
            trialEndsAt: null,
          } as any,
        });

        await this.auditService.record({
          businessId,
          userId: actorUser?.sub || 'system-superadmin',
          userRole: actorUser?.role || 'SUPERADMIN',
          action: 'TRIAL_REMOVED',
          entityType: 'BusinessProductSubscription',
          entityId: sub.id,
          before: { trialHours: prevHours, trialStartedAt: prevStarted, trialEndsAt: prevEnds },
          after: { trialHours: null, trialStartedAt: null, trialEndsAt: null },
          reason: 'Prueba POS desactivada para el negocio',
        });

        this.logger.log(`[updatePosSubscription] trial removido para businessId=${businessId}`);
      } else {
        const prevHours = (updatedSub as any).trialHours;
        const newHours = dto.trialHours;

        updatedSub = await this.prisma.businessProductSubscription.update({
          where: { id: sub.id },
          data: {
            trialHours: newHours,
          } as any,
        });

        await this.auditService.record({
          businessId,
          userId: actorUser?.sub || 'system-superadmin',
          userRole: actorUser?.role || 'SUPERADMIN',
          action: 'TRIAL_HOURS_CHANGED',
          entityType: 'BusinessProductSubscription',
          entityId: sub.id,
          before: { trialHours: prevHours },
          after: { trialHours: newHours },
          reason: `Horas de prueba POS actualizadas a ${newHours}h`,
        });

        this.logger.log(
          `[updatePosSubscription] trialHours de businessId=${businessId} cambiado de ${prevHours} a ${newHours}`,
        );
      }
    }

    if (dto.trialAction) {
      const now = new Date();

      if (dto.trialAction === 'extend') {
        const hoursToAdd = dto.extendHours && dto.extendHours >= 1 ? dto.extendHours : ((updatedSub as any).trialHours || 6);
        let baseTime: Date;
        if ((updatedSub as any).trialEndsAt) {
          const currentEnd = new Date((updatedSub as any).trialEndsAt);
          baseTime = currentEnd > now ? currentEnd : now;
        } else {
          baseTime = now;
        }
        const newEndsAt = new Date(baseTime.getTime() + hoursToAdd * 60 * 60 * 1000);
        const prevEndsAt = (updatedSub as any).trialEndsAt;

        updatedSub = await this.prisma.businessProductSubscription.update({
          where: { id: sub.id },
          data: {
            trialEndsAt: newEndsAt,
            trialStartedAt: (updatedSub as any).trialStartedAt || now,
          } as any,
        });

        await this.auditService.record({
          businessId,
          userId: actorUser?.sub || 'system-superadmin',
          userRole: actorUser?.role || 'SUPERADMIN',
          action: 'TRIAL_EXTENDED',
          entityType: 'BusinessProductSubscription',
          entityId: sub.id,
          before: { trialEndsAt: prevEndsAt },
          after: { trialEndsAt: newEndsAt, hoursAdded: hoursToAdd },
          reason: `Prueba POS extendida en ${hoursToAdd}h adicionales`,
        });

        this.logger.log(
          `[updatePosSubscription] trial de businessId=${businessId} extendido +${hoursToAdd}h hasta ${newEndsAt.toISOString()}`,
        );
      } else if (dto.trialAction === 'reset') {
        const prevStarted = (updatedSub as any).trialStartedAt;
        const prevEnds = (updatedSub as any).trialEndsAt;

        updatedSub = await this.prisma.businessProductSubscription.update({
          where: { id: sub.id },
          data: {
            trialStartedAt: null,
            trialEndsAt: null,
          } as any,
        });

        await this.auditService.record({
          businessId,
          userId: actorUser?.sub || 'system-superadmin',
          userRole: actorUser?.role || 'SUPERADMIN',
          action: 'TRIAL_RESET',
          entityType: 'BusinessProductSubscription',
          entityId: sub.id,
          before: { trialStartedAt: prevStarted, trialEndsAt: prevEnds },
          after: { trialStartedAt: null, trialEndsAt: null },
          reason: 'Reloj de prueba POS reiniciado (arrancará en el próximo login en desktop-win)',
        });

        this.logger.log(`[updatePosSubscription] trial reiniciado para businessId=${businessId}`);
      } else if (dto.trialAction === 'terminate') {
        const prevEnds = (updatedSub as any).trialEndsAt;
        const terminatedAt = now;

        updatedSub = await this.prisma.businessProductSubscription.update({
          where: { id: sub.id },
          data: {
            trialEndsAt: terminatedAt,
          } as any,
        });

        await this.auditService.record({
          businessId,
          userId: actorUser?.sub || 'system-superadmin',
          userRole: actorUser?.role || 'SUPERADMIN',
          action: 'TRIAL_TERMINATED',
          entityType: 'BusinessProductSubscription',
          entityId: sub.id,
          before: { trialEndsAt: prevEnds },
          after: { trialEndsAt: terminatedAt },
          reason: 'Prueba POS terminada inmediatamente por el SuperAdmin',
        });

        this.logger.log(`[updatePosSubscription] trial terminado inmediatamente para businessId=${businessId}`);
      }
    }

    // 320a / 328a: Permitir al Superadmin editar tarifa y cupo de vendedores de PREVENTA (respeta OWN_PERIOD)
    let updatedPreventaSub: any = null;
    if (dto.preventaMonthlyFee !== undefined || dto.maxRouteSellers !== undefined) {
      if (
        dto.maxRouteSellers !== undefined &&
        dto.maxRouteSellers !== null &&
        (!Number.isInteger(dto.maxRouteSellers) ||
          dto.maxRouteSellers < 1 ||
          dto.maxRouteSellers > 4)
      ) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_MAX_ROUTE_SELLERS',
          message: 'El cupo de vendedores debe estar entre 1 y 4.',
        });
      }
      const existingPreventa = await this.prisma.businessProductSubscription.findUnique({
        where: {
          businessId_productType: {
            businessId,
            productType: BusinessProductType.PREVENTA,
          },
        },
      });
      const nextFee =
        dto.preventaMonthlyFee !== undefined && dto.preventaMonthlyFee !== null
          ? new Prisma.Decimal(dto.preventaMonthlyFee)
          : (existingPreventa?.preventaMonthlyFee ?? new Prisma.Decimal(30));
      const nextMaxSellers =
        dto.maxRouteSellers !== undefined && dto.maxRouteSellers !== null
          ? dto.maxRouteSellers
          : (existingPreventa?.maxRouteSellers ?? 4);

      updatedPreventaSub = await this.prisma.businessProductSubscription.upsert({
        where: {
          businessId_productType: {
            businessId,
            productType: BusinessProductType.PREVENTA,
          },
        },
        update: {
          preventaMonthlyFee: nextFee,
          maxRouteSellers: nextMaxSellers,
        },
        create: {
          businessId,
          productType: BusinessProductType.PREVENTA,
          status: BusinessProductStatus.INACTIVE,
          preventaMonthlyFee: nextFee,
          maxRouteSellers: nextMaxSellers,
        },
      });

      await this.prisma.businessProductAuditLog.create({
        data: {
          businessId,
          productType: BusinessProductType.PREVENTA,
          action: BusinessProductAction.CONFIG_UPDATED,
          performedBy: actorUser?.sub || 'system-superadmin',
          reason: 'Actualización de tarifa o cupo de vendedores de preventa',
          metadata: {
            previousConfig: {
              preventaMonthlyFee: existingPreventa?.preventaMonthlyFee != null ? Number(existingPreventa.preventaMonthlyFee) : null,
              maxRouteSellers: existingPreventa?.maxRouteSellers ?? null,
            },
            newConfig: {
              preventaMonthlyFee: Number(nextFee),
              maxRouteSellers: nextMaxSellers,
            },
          },
        },
      });

      await this.auditService.record({
        businessId,
        userId: actorUser?.sub || 'system-superadmin',
        userRole: actorUser?.role || 'SUPERADMIN',
        action: 'PREVENTA_CONFIG_UPDATED',
        entityType: 'BusinessProductSubscription',
        entityId: updatedPreventaSub.id,
        before: {
          preventaMonthlyFee: existingPreventa?.preventaMonthlyFee != null ? Number(existingPreventa.preventaMonthlyFee) : null,
          maxRouteSellers: existingPreventa?.maxRouteSellers ?? null,
        },
        after: {
          preventaMonthlyFee: Number(nextFee),
          maxRouteSellers: nextMaxSellers,
        },
      });
    }

    return {
      ...updatedSub,
      salonProfile: updatedSalonProfile,
      salonLabels: getSalonLabels(updatedSalonProfile),
      backofficeTier: (updatedSub as any).backofficeTier ?? 'BASIC',
      offlineCapabilities: normalizeOfflineCapabilities((updatedSub as any).offlineCapabilities),
      trialHours: (updatedSub as any).trialHours ?? null,
      trialStartedAt: (updatedSub as any).trialStartedAt ?? null,
      trialEndsAt: (updatedSub as any).trialEndsAt ?? null,
      ...(updatedPreventaSub
        ? {
            preventaMonthlyFee: Number(updatedPreventaSub.preventaMonthlyFee ?? 30),
            maxRouteSellers: updatedPreventaSub.maxRouteSellers ?? 4,
          }
        : {}),
    };
  }

  /**
   * 168a - Inspección dinámica del grafo de foreign keys y columnas de negocio.
   * Recorre la estructura real de Postgres de hijos a padres con ordenamiento topológico.
   */
  private async getDynamicSchemaInfo(client: Prisma.TransactionClient | PrismaService) {
    const bizCols = await client.$queryRawUnsafe<
      Array<{ table_name: string; column_name: string }>
    >(`
      SELECT table_name, column_name
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND (lower(column_name) = 'businessid' OR lower(column_name) = 'business_id')
    `);
    const bizColMap = new Map<string, string>();
    for (const row of bizCols) {
      bizColMap.set(row.table_name, row.column_name);
    }

    const fks = await client.$queryRawUnsafe<
      Array<{
        child_table: string;
        child_col: string;
        parent_table: string;
        parent_col: string;
      }>
    >(`
      SELECT DISTINCT
        tc.table_name AS child_table,
        kcu.column_name AS child_col,
        ccu.table_name AS parent_table,
        ccu.column_name AS parent_col
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu
        ON tc.constraint_name = kcu.constraint_name AND tc.table_schema = kcu.table_schema
      JOIN information_schema.constraint_column_usage ccu
        ON tc.constraint_name = ccu.constraint_name AND tc.table_schema = ccu.table_schema
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_schema = 'public'
    `);

    const parentToChildren = new Map<string, typeof fks>();
    const childToParents = new Map<string, typeof fks>();

    for (const fk of fks) {
      if (!parentToChildren.has(fk.parent_table)) parentToChildren.set(fk.parent_table, []);
      parentToChildren.get(fk.parent_table)!.push(fk);

      if (!childToParents.has(fk.child_table)) childToParents.set(fk.child_table, []);
      childToParents.get(fk.child_table)!.push(fk);
    }

    const descendants = new Set<string>();
    const maxDepth = 15;

    const traverse = (table: string, depth: number, currentPath: string[]) => {
      if (depth > maxDepth) return;
      if (currentPath.includes(table)) {
        this.logger.warn(
          `[getDynamicSchemaInfo] Ciclo detectado en FK: ${[...currentPath, table].join(' -> ')}`,
        );
        return;
      }
      const children = parentToChildren.get(table) || [];
      for (const edge of children) {
        descendants.add(edge.child_table);
        traverse(edge.child_table, depth + 1, [...currentPath, table]);
      }
    };

    traverse('businesses', 1, []);

    // Tablas con business_id / businessId sin FK
    for (const [table] of bizColMap.entries()) {
      if (table !== 'businesses') {
        descendants.add(table);
      }
    }

    // Ordenamiento topológico: hijos antes que padres para evitar violaciones de FK
    const inDegree = new Map<string, number>();
    const adj = new Map<string, Set<string>>();

    for (const t of descendants) {
      inDegree.set(t, 0);
      adj.set(t, new Set());
    }

    for (const fk of fks) {
      const child = fk.child_table;
      const parent = fk.parent_table;
      if (descendants.has(child) && descendants.has(parent) && child !== parent) {
        if (!adj.get(child)!.has(parent)) {
          adj.get(child)!.add(parent);
        }
      }
    }

    for (const [, parents] of adj.entries()) {
      for (const p of parents) {
        inDegree.set(p, (inDegree.get(p) || 0) + 1);
      }
    }

    const queue: string[] = [];
    for (const [t, deg] of inDegree.entries()) {
      if (deg === 0) queue.push(t);
    }

    const deleteOrder: string[] = [];
    while (queue.length > 0) {
      const node = queue.shift()!;
      deleteOrder.push(node);

      for (const parent of adj.get(node) || []) {
        const newDeg = inDegree.get(parent)! - 1;
        inDegree.set(parent, newDeg);
        if (newDeg === 0) queue.push(parent);
      }
    }

    for (const t of descendants) {
      if (!deleteOrder.includes(t)) {
        deleteOrder.push(t);
      }
    }

    return { bizColMap, childToParents, deleteOrder };
  }

  /**
   * 168a - Generador dinámico de cláusula WHERE parametrizada ($1 = businessId)
   */
  private buildDynamicWhereClause(
    table: string,
    bizColMap: Map<string, string>,
    childToParents: Map<string, any[]>,
    depth = 0,
    visited = new Set<string>(),
  ): string | null {
    if (depth > 15 || visited.has(table)) return null;
    visited.add(table);

    if (bizColMap.has(table) && table !== 'businesses') {
      const col = bizColMap.get(table)!;
      return `"${col}" = $1`;
    }

    const outgoingFks = childToParents.get(table) || [];
    const conditions: string[] = [];

    for (const fk of outgoingFks) {
      if (fk.parent_table === 'businesses') {
        conditions.push(`"${fk.child_col}" = $1`);
      } else {
        const parentCondition = this.buildDynamicWhereClause(
          fk.parent_table,
          bizColMap,
          childToParents,
          depth + 1,
          new Set(visited),
        );
        if (parentCondition) {
          conditions.push(
            `"${fk.child_col}" IN (SELECT "${fk.parent_col}" FROM "${fk.parent_table}" WHERE ${parentCondition})`,
          );
        }
      }
    }

    if (conditions.length === 0) return null;
    return conditions.join(' OR ');
  }

  /**
   * 168a - Vista previa de borrado (sin borrar nada).
   * GET /superadmin/businesses/:id/deletion-preview
   */
  async getBusinessDeletionPreview(id: string) {
    this.logger.log(`[getBusinessDeletionPreview] Obteniendo vista previa de borrado para id=${id}`);
    const business = await this.prisma.business.findUnique({
      where: { id },
      select: {
        id: true,
        name: true,
        type: true,
        isActive: true,
      },
    });

    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }

    // Verificar si algún usuario tiene rol SUPERADMIN
    const superAdminUser = await this.prisma.user.findFirst({
      where: { businessId: id, role: UserRole.SUPERADMIN },
      select: { id: true, email: true },
    });

    const blockedReason = superAdminUser
      ? 'El negocio contiene usuarios con rol SUPERADMIN y está protegido contra eliminación'
      : null;

    // Suscripciones y membresías
    const subs = await this.prisma.businessProductSubscription.findMany({
      where: { businessId: id },
      select: { productType: true, status: true },
    });

    const activeMembership = await this.prisma.membership.findFirst({
      where: { businessId: id, status: MembershipStatus.ACTIVE },
      select: { id: true },
    });

    const hasActiveSubscription =
      subs.some((s) => s.status === BusinessProductStatus.ACTIVE) || !!activeMembership;

    const subscriptions = subs.map((s) => ({
      product: s.productType,
      status: s.status,
    }));

    // Conteos dinámicos en exactamente el mismo orden que el borrado real
    const { bizColMap, childToParents, deleteOrder } = await this.getDynamicSchemaInfo(this.prisma);
    const counts: Record<string, number> = {};

    for (const table of deleteOrder) {
      const where = this.buildDynamicWhereClause(table, bizColMap, childToParents);
      if (!where) continue;

      const res = await this.prisma.$queryRawUnsafe<Array<{ count: number }>>(
        `SELECT COUNT(*)::int AS count FROM "${table}" WHERE ${where}`,
        id,
      );
      const rowCount = res[0]?.count || 0;
      if (rowCount > 0) {
        counts[table] = rowCount;
        if (table === 'pos_sales') counts['sales'] = rowCount;
        if (table === 'pos_products') counts['products'] = rowCount;
      }
    }

    return {
      business: {
        id: business.id,
        name: business.name,
        type: business.type,
        isActive: business.isActive,
      },
      counts,
      hasActiveSubscription,
      subscriptions,
      blockedReason,
    };
  }

  /**
   * 168a - Eliminar definitivamente un negocio.
   * DELETE /superadmin/businesses/:id
   */
  async deleteBusiness(id: string, dto: DeleteBusinessDto, adminUserId: string) {
    this.logger.log(`[deleteBusiness] Solicitud de eliminación definitiva para negocio id=${id}`);

    const business = await this.prisma.business.findUnique({
      where: { id },
    });

    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }

    // 1. Confirmación de nombre exacta (ignorando mayúsculas y espacios extremos)
    const expectedName = business.name.trim().toLowerCase();
    const providedName = dto?.confirmName?.trim()?.toLowerCase() || '';

    if (providedName !== expectedName) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        message: 'El nombre de confirmación no coincide con el nombre del negocio',
        code: 'CONFIRMATION_MISMATCH',
      });
    }

    // 2. Proteger si algún usuario del negocio tiene rol SUPERADMIN
    const superAdminUser = await this.prisma.user.findFirst({
      where: { businessId: id, role: UserRole.SUPERADMIN },
      select: { id: true, email: true },
    });

    if (superAdminUser) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        message: 'El negocio contiene usuarios con rol SUPERADMIN y no puede ser eliminado',
        code: 'BUSINESS_PROTECTED',
      });
    }

    // 3. Recolectar URLs de archivos externos antes de eliminarlos
    const externalFileUrls: string[] = [];
    if (business.logoUrl) externalFileUrls.push(business.logoUrl);

    try {
      const productImgs = await this.prisma.product.findMany({
        where: { businessId: id, imageUrl: { not: null } },
        select: { imageUrl: true },
      });
      for (const p of productImgs) {
        if (p.imageUrl) externalFileUrls.push(p.imageUrl);
      }

      const membershipProofs = await this.prisma.membership.findMany({
        where: { businessId: id, paymentProofUrl: { not: null } },
        select: { paymentProofUrl: true },
      });
      for (const m of membershipProofs) {
        if (m.paymentProofUrl) externalFileUrls.push(m.paymentProofUrl);
      }

      const userPhotos = await this.prisma.user.findMany({
        where: { businessId: id },
        select: { profilePhotoUrl: true, vehiclePhotoUrl: true },
      });
      for (const u of userPhotos) {
        if (u.profilePhotoUrl) externalFileUrls.push(u.profilePhotoUrl);
        if (u.vehiclePhotoUrl) externalFileUrls.push(u.vehiclePhotoUrl);
      }

      const orderFiles = await this.prisma.order.findMany({
        where: { businessId: id },
        select: {
          deliveryConfirmationUrl: true,
          signatureUrl: true,
          photos: { select: { photoUrl: true } },
        },
      });
      for (const o of orderFiles) {
        if (o.deliveryConfirmationUrl) externalFileUrls.push(o.deliveryConfirmationUrl);
        if (o.signatureUrl) externalFileUrls.push(o.signatureUrl);
        for (const ph of o.photos) {
          if (ph.photoUrl) externalFileUrls.push(ph.photoUrl);
        }
      }
    } catch (err: any) {
      this.logger.warn(
        `[deleteBusiness] Error recolectando URLs de archivos externos: ${err.message}`,
      );
    }

    // 4. Borrado atómico en una sola transacción
    const counts: Record<string, number> = {};

    await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL session_replication_role = replica`);

        const { bizColMap, childToParents, deleteOrder } = await this.getDynamicSchemaInfo(tx);

        for (const table of deleteOrder) {
          const where = this.buildDynamicWhereClause(table, bizColMap, childToParents);
          if (!where) continue;

          const countRes = await tx.$queryRawUnsafe<Array<{ count: number }>>(
            `SELECT COUNT(*)::int AS count FROM "${table}" WHERE ${where}`,
            id,
          );
          const rowCount = countRes[0]?.count || 0;
          if (rowCount > 0) {
            counts[table] = rowCount;
            if (table === 'pos_sales') counts['sales'] = rowCount;
            if (table === 'pos_products') counts['products'] = rowCount;
            await tx.$executeRawUnsafe(`DELETE FROM "${table}" WHERE ${where}`, id);
          }
        }

        await tx.$executeRawUnsafe(`DELETE FROM "businesses" WHERE id = $1`, id);
        counts['businesses'] = 1;
      },
      { timeout: 60000 },
    );

    // 5. Borrado de archivos externos post-transacción (un fallo no revierte el borrado)
    for (const fileUrl of externalFileUrls) {
      try {
        await this.uploadService.deletePhoto(fileUrl);
      } catch (fileErr: any) {
        this.logger.warn(
          `[deleteBusiness] No se pudo borrar archivo externo ${fileUrl}: ${fileErr.message}`,
        );
      }
    }

    // 6. Bitácora estructurada
    this.logger.warn(
      `[deleteBusiness] Negocio eliminado definitivamente: ${JSON.stringify({
        businessId: business.id,
        businessName: business.name,
        deletedBySuperadminId: adminUserId,
        counts,
        timestamp: new Date().toISOString(),
      })}`,
    );

    return {
      deleted: true,
      counts,
    };
  }

  // 240a — Gestión de Empresas y Sucursales (Superadmin)

  async listOrganizations() {
    const orgs = await this.prisma.organization.findMany({
      orderBy: { name: 'asc' },
      include: {
        industry: {
          select: { id: true, name: true },
        },
        _count: {
          select: { businesses: true },
        },
        businesses: {
          select: {
            industry: {
              select: { id: true, name: true },
            },
          },
          take: 5,
        },
        owners: {
          include: {
            user: {
              select: { id: true, name: true, email: true },
            },
          },
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    return orgs.map((org) => {
      const firstIndustry = org.industry || org.businesses.find((b) => b.industry)?.industry || null;
      return {
        id: org.id,
        name: org.name,
        industryId: org.industryId ?? firstIndustry?.id ?? null,
        sharedCatalogEnabled: Boolean(org.sharedCatalogEnabled),
        businessCount: org._count.businesses,
        industry: firstIndustry ? { id: firstIndustry.id, name: firstIndustry.name } : null,
        owners: org.owners.map((o) => ({
          userId: o.userId,
          name: o.user?.name ?? '',
          email: o.user?.email ?? '',
        })),
        createdAt: org.createdAt,
      };
    });
  }

  async deleteOrganization(id: string, actorUser?: JwtPayload) {
    const org = await this.prisma.organization.findUnique({
      where: { id },
      include: {
        _count: {
          select: { businesses: true },
        },
        owners: {
          select: { userId: true },
        },
      },
    });

    if (!org) {
      throw new NotFoundException('Grupo no encontrado.');
    }

    if (org._count.businesses > 0) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'ORGANIZATION_NOT_EMPTY',
        message: 'Quitá las sucursales del grupo antes de eliminarlo.',
      });
    }

    await this.prisma.$transaction(async (tx) => {
      await tx.organizationOwner.deleteMany({
        where: { organizationId: id },
      });
      await tx.organization.delete({
        where: { id },
      });
    });

    await this.auditService.record({
      businessId: id,
      userId: actorUser?.sub || 'system-superadmin',
      userRole: actorUser?.role || 'SUPERADMIN',
      action: 'ORGANIZATION_DELETED',
      entityType: 'Organization',
      entityId: id,
      before: {
        name: org.name,
        ownerUserIds: org.owners.map((o) => o.userId),
      },
    });

    this.logger.log(
      `[deleteOrganization] Grupo eliminado: id=${id}, name="${org.name}" por ${actorUser?.email || 'superadmin'}`,
    );

    return {
      success: true,
      id,
      message: 'Grupo eliminado exitosamente.',
    };
  }

  async createOrganization(dto: CreateOrganizationDto, actorUser?: JwtPayload) {
    const name = dto.name.trim();
    if (!name) {
      throw new BadRequestException('El nombre de la empresa es requerido');
    }
    const org = await this.prisma.organization.create({
      data: { name },
    });
    this.logger.log(`[createOrganization] Empresa creada: id=${org.id}, name="${org.name}" por ${actorUser?.email || 'superadmin'}`);
    return {
      ...org,
      industry: null,
    };
  }

  async getOrganization(id: string) {
    const org = await this.prisma.organization.findUnique({
      where: { id },
      include: {
        industry: {
          select: { id: true, name: true },
        },
        businesses: {
          orderBy: { createdAt: 'asc' },
          select: {
            id: true,
            name: true,
            slug: true,
            isActive: true,
            type: true,
            accountType: true,
            billingAnchorDay: true,
            createdAt: true,
            industryId: true,
            industry: {
              select: {
                id: true,
                name: true,
              },
            },
            productSubscriptions: {
              select: {
                id: true,
                productType: true,
                status: true,
                posMonthlyFee: true,
                deliveryMonthlyFee: true,
                carteraMonthlyFee: true,
                citasMonthlyFee: true,
                preventaMonthlyFee: true,
                maxDevices: true,
                maxWebDevices: true,
                maxMobileDevices: true,
                webAdminEnabled: true,
                webBillingEnabled: true,
                webBillingMonthlyUsd: true,
                billingMode: true,
                isProductTrial: true,
                productTrialEndsAt: true,
              },
            },
            memberships: {
              include: { paymentProducts: true },
              orderBy: { endDate: 'desc' },
            },
            commercialAgreement: {
              select: {
                id: true,
                saleModality: true,
                paymentType: true,
                status: true,
                totalPrice: true,
                currency: true,
                maintenanceFeeNio: true,
                maintenanceFreeEndsAt: true,
              },
            },
          },
        },
      },
    });

    if (!org) {
      throw new NotFoundException('Empresa no encontrada');
    }

    const businessIds = org.businesses.map((b) => b.id);
    const [accesses, owners, coverages] = await Promise.all([
      this.prisma.userBusinessAccess.findMany({
        where: {
          businessId: { in: businessIds },
        },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              role: true,
              businessId: true,
            },
          },
          business: {
            select: {
              id: true,
              name: true,
              slug: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
      }),
      this.prisma.organizationOwner.findMany({
        where: { organizationId: id },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              role: true,
              businessId: true,
              isActive: true,
            },
          },
        },
        orderBy: { createdAt: 'asc' },
      }),
      Promise.all(
        org.businesses.map(async (b) => ({
          businessId: b.id,
          coverage: await resolveBusinessCoverage(this.prisma, b.id),
        })),
      ),
    ]);

    const coverageByBiz = new Map(coverages.map((c) => [c.businessId, c.coverage]));

    const enrichedBusinesses = org.businesses.map((b) => {
      const billing = computeBusinessMembershipBilling(b as any, b.memberships as any);
      const coverage = coverageByBiz.get(b.id);
      const posSub = b.productSubscriptions.find(
        (s) => s.productType === BusinessProductType.POS,
      );
      const activeSubs = b.productSubscriptions.filter(
        (s) => s.status === BusinessProductStatus.ACTIVE,
      );

      let monthlyAmountUsd = 0;
      for (const s of activeSubs) {
        monthlyAmountUsd += getProductMonthlyFee(s);
      }
      monthlyAmountUsd = Math.round(monthlyAmountUsd * 100) / 100;

      const latestMembership = b.memberships[0] || null;
      const isTrial =
        !b.commercialAgreement &&
        latestMembership?.type === MembershipType.TRIAL &&
        latestMembership?.status === MembershipStatus.ACTIVE;

      let billingStatus: string = billing.membership_status;
      let dueDate: string | null = billing.due_date;
      let daysUntilDue: number | null = billing.days_until_due;

      if (coverage?.exemptFromBilling) {
        billingStatus = 'VIGENTE';
        dueDate = null;
        daysUntilDue = null;
      } else if (coverage?.source === 'MAINTENANCE_FREE') {
        billingStatus = coverage.status;
        dueDate = coverage.coveredUntilStr;
        daysUntilDue = coverage.daysUntilDue;
      }

      const saleModality =
        b.commercialAgreement?.saleModality || CommercialSaleModality.MEMBRESIA_MENSUAL;

      return {
        id: b.id,
        name: b.name,
        slug: b.slug,
        isActive: b.isActive,
        type: b.type,
        accountType: b.accountType,
        industryId: b.industryId,
        industry: b.industry,
        plan: {
          saleModality,
          paymentType: b.commercialAgreement?.paymentType ?? null,
          agreementStatus: b.commercialAgreement?.status ?? null,
          totalAmount:
            b.commercialAgreement?.totalPrice != null
              ? Number(b.commercialAgreement.totalPrice)
              : null,
          currency: b.commercialAgreement?.currency ?? 'USD',
          monthlyAmountUsd,
          activeProducts: activeSubs.map((s) => s.productType),
          maxDevices: posSub?.maxDevices ?? null,
          maxWebDevices: posSub?.maxWebDevices ?? null,
          maxMobileDevices: posSub?.maxMobileDevices ?? null,
        },
        billing: {
          status: billingStatus,
          dueDate,
          daysUntilDue,
          coverageSource: coverage?.source ?? null,
          isTrial,
          commercialOverdue: Boolean(coverage?.commercialOverdue),
          isCommercialBlocked: Boolean(coverage?.isCommercialBlocked),
        },
      };
    });

    const firstIndustry =
      org.industry || org.businesses.find((b) => b.industry)?.industry || null;

    return {
      id: org.id,
      name: org.name,
      industryId: org.industryId ?? firstIndustry?.id ?? null,
      sharedCatalogEnabled: Boolean(org.sharedCatalogEnabled),
      createdAt: org.createdAt,
      updatedAt: org.updatedAt,
      industry: firstIndustry ? { id: firstIndustry.id, name: firstIndustry.name } : null,
      businesses: enrichedBusinesses,
      owners,
      accesses,
    };
  }

  async updateBusinessOrganization(
    businessId: string,
    dto: UpdateBusinessOrganizationDto,
    actorUser?: JwtPayload,
  ) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      include: {
        industry: { select: { id: true, name: true } },
      },
    });
    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }

    if (dto.organizationId) {
      const org = await this.prisma.organization.findUnique({
        where: { id: dto.organizationId },
        include: {
          businesses: {
            where: { id: { not: businessId } },
            include: {
              industry: { select: { id: true, name: true } },
            },
          },
        },
      });
      if (!org) {
        throw new NotFoundException('Empresa no encontrada');
      }

      // 240a ajuste 3: El negocio debe tener un rubro definido
      if (!business.industryId || !business.industry) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'ORGANIZATION_INDUSTRY_MISMATCH',
          message: 'El negocio no tiene un rubro definido. Debe asignarle un rubro antes de vincularlo a una empresa.',
          organizationIndustry: null,
          businessIndustry: null,
        });
      }

      // 240a ajuste 3: Si la empresa ya tiene sucursales, verificar que pertenezcan al mismo rubro
      if (org.businesses.length > 0) {
        const orgIndustry = org.businesses.find((b) => b.industry)?.industry || null;
        if (orgIndustry && orgIndustry.id !== business.industryId) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'ORGANIZATION_INDUSTRY_MISMATCH',
            message: `Esta empresa agrupa negocios de rubro ${orgIndustry.name}; este negocio es de rubro ${business.industry.name}.`,
            organizationIndustry: {
              id: orgIndustry.id,
              name: orgIndustry.name,
            },
            businessIndustry: {
              id: business.industry.id,
              name: business.industry.name,
            },
          });
        }
      }
    }

    const beforeOrgId = business.organizationId;
    const afterOrgId = dto.organizationId ?? null;

    if (beforeOrgId && beforeOrgId !== afterOrgId) {
      await this.prisma.userBusinessAccess.deleteMany({
        where: { businessId },
      });
      await this.prisma.organizationOwner.deleteMany({
        where: {
          organizationId: beforeOrgId,
          user: { businessId },
        },
      });
    }

    const updated = await this.prisma.business.update({
      where: { id: businessId },
      data: { organizationId: afterOrgId },
      select: {
        id: true,
        name: true,
        slug: true,
        organizationId: true,
      },
    });

    await this.auditService.record({
      businessId,
      userId: actorUser?.sub || 'system-superadmin',
      userRole: actorUser?.role || 'SUPERADMIN',
      action: 'BUSINESS_ORGANIZATION_UPDATED',
      entityType: 'Business',
      entityId: businessId,
      before: { organizationId: beforeOrgId },
      after: { organizationId: afterOrgId },
    });

    this.logger.log(
      `[updateBusinessOrganization] Negocio ${businessId} asignado a empresa ${afterOrgId} por ${actorUser?.email || 'superadmin'}`,
    );

    return updated;
  }

  async grantBranchAccess(
    organizationId: string,
    dto: GrantBranchAccessDto,
    actorUser?: JwtPayload,
  ) {
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
    });
    if (!org) {
      throw new NotFoundException('Empresa no encontrada');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: dto.userId },
      include: {
        business: { select: { id: true, organizationId: true } },
      },
    });

    if (!user || !user.isActive) {
      throw new NotFoundException('Usuario no encontrado o inactivo');
    }

    if (user.role !== UserRole.ENCARGADO) {
      throw new BadRequestException('Solo los usuarios con rol ENCARGADO pueden tener acceso a múltiples sucursales.');
    }

    if (!user.businessId || user.business?.organizationId !== organizationId) {
      throw new BadRequestException('El usuario no pertenece a una sucursal principal de esta empresa.');
    }

    const targetBusiness = await this.prisma.business.findUnique({
      where: { id: dto.businessId },
    });

    if (!targetBusiness || targetBusiness.organizationId !== organizationId) {
      throw new BadRequestException('La sucursal destino no pertenece a esta empresa.');
    }

    if (dto.businessId === user.businessId) {
      throw new BadRequestException('El negocio destino no puede ser la sucursal principal del usuario.');
    }

    const existing = await this.prisma.userBusinessAccess.findUnique({
      where: {
        userId_businessId: {
          userId: dto.userId,
          businessId: dto.businessId,
        },
      },
    });

    if (existing) {
      throw new ConflictException('El usuario ya tiene acceso a esta sucursal.');
    }

    if (dto.role === UserRole.SUPERADMIN) {
      throw new BadRequestException('No se puede asignar el rol SUPERADMIN en un acceso de sucursal.');
    }

    const access = await this.prisma.userBusinessAccess.create({
      data: {
        userId: dto.userId,
        businessId: dto.businessId,
        role: dto.role ?? null,
        createdById: actorUser?.sub || null,
      },
      include: {
        user: { select: { id: true, name: true, email: true, role: true } },
        business: { select: { id: true, name: true, slug: true } },
      },
    });

    await this.auditService.record({
      businessId: dto.businessId,
      userId: actorUser?.sub || 'system-superadmin',
      userRole: actorUser?.role || 'SUPERADMIN',
      action: 'BRANCH_ACCESS_GRANTED',
      entityType: 'UserBusinessAccess',
      entityId: access.id,
      after: {
        userId: dto.userId,
        businessId: dto.businessId,
        role: access.role,
        organizationId,
      },
    });

    this.logger.log(
      `[grantBranchAccess] Acceso otorgado a user ${dto.userId} (${user.email}) para business ${dto.businessId} en org ${organizationId}`,
    );

    return access;
  }

  async revokeBranchAccess(
    organizationId: string,
    accessId: string,
    actorUser?: JwtPayload,
  ) {
    const access = await this.prisma.userBusinessAccess.findUnique({
      where: { id: accessId },
      include: {
        business: { select: { id: true, organizationId: true } },
        user: { select: { id: true, email: true } },
      },
    });

    if (!access) {
      throw new NotFoundException('Acceso no encontrado');
    }

    if (access.business.organizationId !== organizationId) {
      throw new BadRequestException('El acceso no pertenece a esta empresa.');
    }

    await this.prisma.userBusinessAccess.delete({
      where: { id: accessId },
    });

    await this.auditService.record({
      businessId: access.businessId,
      userId: actorUser?.sub || 'system-superadmin',
      userRole: actorUser?.role || 'SUPERADMIN',
      action: 'BRANCH_ACCESS_REVOKED',
      entityType: 'UserBusinessAccess',
      entityId: accessId,
      before: {
        userId: access.userId,
        businessId: access.businessId,
        organizationId,
      },
    });

    this.logger.log(
      `[revokeBranchAccess] Acceso ${accessId} revocado a user ${access.userId} para business ${access.businessId}`,
    );

    return { success: true, message: 'Acceso retirado exitosamente' };
  }

  // 341a — Dueños del grupo (OrganizationOwner)

  async addOrganizationOwner(
    organizationId: string,
    dto: AddOrganizationOwnerDto,
    actorUser?: JwtPayload,
  ) {
    const org = await this.prisma.organization.findUnique({
      where: { id: organizationId },
      include: {
        businesses: { select: { id: true }, take: 1 },
      },
    });
    if (!org) {
      throw new NotFoundException('Grupo no encontrado.');
    }

    const user = await this.prisma.user.findUnique({
      where: { id: dto.userId },
      include: {
        business: { select: { id: true, organizationId: true } },
      },
    });

    if (!user || !user.isActive) {
      throw new NotFoundException('Usuario no encontrado o inactivo.');
    }

    if (user.role !== UserRole.ENCARGADO && user.role !== UserRole.SUPERADMIN) {
      throw new BadRequestException(
        'Solo un usuario con rol ENCARGADO o SUPERADMIN puede ser asignado como dueño del grupo.',
      );
    }

    if (!user.businessId || user.business?.organizationId !== organizationId) {
      throw new BadRequestException(
        'El usuario debe pertenecer a una sucursal de este grupo para ser asignado como dueño.',
      );
    }

    const existing = await this.prisma.organizationOwner.findUnique({
      where: {
        organizationId_userId: {
          organizationId,
          userId: dto.userId,
        },
      },
    });

    if (existing) {
      throw new ConflictException('Este usuario ya es dueño del grupo.');
    }

    const owner = await this.prisma.organizationOwner.create({
      data: {
        organizationId,
        userId: dto.userId,
        createdById: actorUser?.sub || null,
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            role: true,
            businessId: true,
            isActive: true,
          },
        },
      },
    });

    await this.auditService.record({
      businessId: user.businessId || org.businesses[0]?.id || organizationId,
      userId: actorUser?.sub || 'system-superadmin',
      userRole: actorUser?.role || 'SUPERADMIN',
      action: 'ORGANIZATION_OWNER_ASSIGNED',
      entityType: 'OrganizationOwner',
      entityId: owner.id,
      after: {
        organizationId,
        userId: dto.userId,
        userRole: user.role,
      },
    });

    this.logger.log(
      `[addOrganizationOwner] Dueño asignado: user=${dto.userId} en org=${organizationId} por ${actorUser?.email || 'superadmin'}`,
    );

    return owner;
  }

  async removeOrganizationOwner(
    organizationId: string,
    userId: string,
    actorUser?: JwtPayload,
  ) {
    const owner = await this.prisma.organizationOwner.findUnique({
      where: {
        organizationId_userId: {
          organizationId,
          userId,
        },
      },
      include: {
        user: { select: { id: true, email: true, businessId: true } },
        organization: {
          include: {
            businesses: { select: { id: true }, take: 1 },
          },
        },
      },
    });

    if (!owner) {
      throw new NotFoundException('Dueño no encontrado en este grupo.');
    }

    await this.prisma.organizationOwner.delete({
      where: { id: owner.id },
    });

    await this.auditService.record({
      businessId: owner.user.businessId || owner.organization.businesses[0]?.id || organizationId,
      userId: actorUser?.sub || 'system-superadmin',
      userRole: actorUser?.role || 'SUPERADMIN',
      action: 'ORGANIZATION_OWNER_REMOVED',
      entityType: 'OrganizationOwner',
      entityId: owner.id,
      before: {
        organizationId,
        userId,
      },
    });

    this.logger.log(
      `[removeOrganizationOwner] Dueño retirado: user=${userId} de org=${organizationId} por ${actorUser?.email || 'superadmin'}`,
    );

    return { success: true, message: 'Dueño retirado del grupo exitosamente.' };
  }

  // 342a — Activar o previsualizar catálogo compartido del grupo
  async activateOrganizationSharedCatalog(
    organizationId: string,
    dryRun: boolean,
    actorUser?: JwtPayload,
  ) {
    return this.sharedCatalogService.activateSharedCatalog(organizationId, dryRun, {
      userId: actorUser?.sub || 'system-superadmin',
      userRole: actorUser?.role || UserRole.SUPERADMIN,
    });
  }

  private parsePositiveThresholdEnv(envName: string, fallback: number): number {
    const raw = process.env[envName];
    if (raw === undefined || raw === null) return fallback;
    const trimmed = String(raw).trim();
    if (!trimmed) return fallback;
    const n = Number(trimmed);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  }

  // 382a / 382i — Resumen mensual de uso, costo estimado, errores y alertas de lectura de facturas con IA
  async getAiInvoiceScansUsage(query: { month?: string; businessId?: string }) {
    const todayManagua = formatDateInTimezone(new Date(), DEFAULT_BUSINESS_TIMEZONE);
    const targetMonth = (query.month || todayManagua.slice(0, 7)).trim();

    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(targetMonth)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_MONTH_FORMAT',
        message: 'El parámetro month debe tener el formato YYYY-MM (por ejemplo 2026-12).',
      });
    }

    const monthlyThresholdUsd = this.parsePositiveThresholdEnv(
      'INVOICE_AI_MONTHLY_ALERT_USD',
      20,
    );
    const businessThresholdUsd = this.parsePositiveThresholdEnv(
      'INVOICE_AI_BUSINESS_MONTHLY_ALERT_USD',
      10,
    );

    const [yearNum, monthNum] = targetMonth.split('-').map(Number);
    const lastDayOfMonth = new Date(Date.UTC(yearNum, monthNum, 0)).getUTCDate();
    const startDateStr = `${targetMonth}-01`;
    const endDateStr = `${targetMonth}-${String(lastDayOfMonth).padStart(2, '0')}`;

    const rangeStartUtc = getStartOfDayInTimezone(startDateStr, DEFAULT_BUSINESS_TIMEZONE);
    const rangeEndUtc = getEndOfDayInTimezone(endDateStr, DEFAULT_BUSINESS_TIMEZONE);

    const filterBusinessId = query.businessId?.trim() || undefined;

    const scans = await this.prisma.aiInvoiceScan.findMany({
      where: {
        ...(filterBusinessId ? { businessId: filterBusinessId } : {}),
        createdAt: {
          gte: rangeStartUtc,
          lte: rangeEndUtc,
        },
      },
      select: {
        businessId: true,
        pages: true,
        inputTokens: true,
        outputTokens: true,
        thoughtsTokens: true,
        totalTokens: true,
        estimatedCostUsd: true,
        durationMs: true,
        status: true,
        errorCode: true,
      },
    });

    const businessIds = Array.from(
      new Set([
        ...scans.map((s) => s.businessId),
        ...(filterBusinessId ? [filterBusinessId] : []),
      ]),
    );

    const businessRows =
      businessIds.length > 0
        ? await this.prisma.business.findMany({
            where: { id: { in: businessIds } },
            select: {
              id: true,
              name: true,
              aiInvoiceScanEnabled: true,
              aiInvoiceScanDailyLimit: true,
            },
          })
        : [];

    const businessMap = new Map(businessRows.map((b) => [b.id, b]));
    interface UsageBucket {
      businessId: string;
      businessName: string;
      aiInvoiceScanEnabled: boolean;
      aiInvoiceScanDailyLimit: number;
      totalScans: number;
      okScans: number;
      errorScans: number;
      totalPages: number;
      inputTokens: number;
      outputTokens: number;
      totalTokens: number;
      estimatedCostUsd: number;
      durationSumMs: number;
      durationCount: number;
      errorsByCode: Record<string, number>;
    }

    const byBusiness = new Map<string, UsageBucket>();

    for (const b of businessRows) {
      byBusiness.set(b.id, {
        businessId: b.id,
        businessName: b.name,
        aiInvoiceScanEnabled: Boolean(b.aiInvoiceScanEnabled),
        aiInvoiceScanDailyLimit: Number(b.aiInvoiceScanDailyLimit ?? 30),
        totalScans: 0,
        okScans: 0,
        errorScans: 0,
        totalPages: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        estimatedCostUsd: 0,
        durationSumMs: 0,
        durationCount: 0,
        errorsByCode: {},
      });
    }

    const totalErrorsByCode: Record<string, number> = {};
    let totalDurationSumMs = 0;
    let totalDurationCount = 0;

    const totals = {
      totalScans: 0,
      okScans: 0,
      errorScans: 0,
      totalPages: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalTokens: 0,
      estimatedCostUsd: 0,
      avgDurationMs: 0,
      errorsByCode: totalErrorsByCode,
    };

    for (const scan of scans) {
      const bInfo = businessMap.get(scan.businessId);
      let entry = byBusiness.get(scan.businessId);
      if (!entry) {
        entry = {
          businessId: scan.businessId,
          businessName: bInfo?.name || 'Negocio',
          aiInvoiceScanEnabled: Boolean(bInfo?.aiInvoiceScanEnabled),
          aiInvoiceScanDailyLimit: Number(bInfo?.aiInvoiceScanDailyLimit ?? 30),
          totalScans: 0,
          okScans: 0,
          errorScans: 0,
          totalPages: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          estimatedCostUsd: 0,
          durationSumMs: 0,
          durationCount: 0,
          errorsByCode: {},
        };
        byBusiness.set(scan.businessId, entry);
      }

      const inTok = Number(scan.inputTokens ?? 0);
      const outTok = Number(scan.outputTokens ?? 0);
      const thTok = Number(scan.thoughtsTokens ?? 0);
      const rowTotalTokens =
        scan.totalTokens != null
          ? Number(scan.totalTokens)
          : inTok + outTok + thTok;
      const cost = Number(scan.estimatedCostUsd ?? 0);
      const isOk = scan.status === 'OK';
      const pages = Number(scan.pages ?? 0);

      entry.totalScans += 1;
      entry.okScans += isOk ? 1 : 0;
      entry.errorScans += isOk ? 0 : 1;
      entry.totalPages += pages;
      entry.inputTokens += inTok;
      entry.outputTokens += outTok;
      entry.totalTokens += rowTotalTokens;
      entry.estimatedCostUsd =
        Math.round((entry.estimatedCostUsd + cost) * 1_000_000) / 1_000_000;

      if (scan.durationMs != null && Number.isFinite(scan.durationMs)) {
        entry.durationSumMs += Number(scan.durationMs);
        entry.durationCount += 1;
        totalDurationSumMs += Number(scan.durationMs);
        totalDurationCount += 1;
      }

      if (!isOk) {
        const errKey = scan.errorCode?.trim() || 'UNKNOWN_ERROR';
        entry.errorsByCode[errKey] = (entry.errorsByCode[errKey] || 0) + 1;
        totalErrorsByCode[errKey] = (totalErrorsByCode[errKey] || 0) + 1;
      }

      totals.totalScans += 1;
      totals.okScans += isOk ? 1 : 0;
      totals.errorScans += isOk ? 0 : 1;
      totals.totalPages += pages;
      totals.inputTokens += inTok;
      totals.outputTokens += outTok;
      totals.totalTokens += rowTotalTokens;
      totals.estimatedCostUsd =
        Math.round((totals.estimatedCostUsd + cost) * 1_000_000) / 1_000_000;
    }

    totals.avgDurationMs =
      totalDurationCount > 0
        ? Math.round(totalDurationSumMs / totalDurationCount)
        : 0;

    const businesses = Array.from(byBusiness.values())
      .map((entry) => ({
        businessId: entry.businessId,
        businessName: entry.businessName,
        aiInvoiceScanEnabled: entry.aiInvoiceScanEnabled,
        aiInvoiceScanDailyLimit: entry.aiInvoiceScanDailyLimit,
        totalScans: entry.totalScans,
        okScans: entry.okScans,
        errorScans: entry.errorScans,
        totalPages: entry.totalPages,
        inputTokens: entry.inputTokens,
        outputTokens: entry.outputTokens,
        totalTokens: entry.totalTokens,
        estimatedCostUsd: entry.estimatedCostUsd,
        avgDurationMs:
          entry.durationCount > 0
            ? Math.round(entry.durationSumMs / entry.durationCount)
            : 0,
        errorsByCode: entry.errorsByCode,
        overThreshold: entry.estimatedCostUsd >= businessThresholdUsd,
      }))
      .sort(
        (a, b) =>
          b.totalScans - a.totalScans || a.businessName.localeCompare(b.businessName),
      );

    return {
      month: targetMonth,
      timezone: DEFAULT_BUSINESS_TIMEZONE,
      alerts: {
        monthlyThresholdUsd,
        businessThresholdUsd,
      },
      totals,
      businesses,
    };
  }

  // 382i / 382k — Últimos eventos de lectura de facturas con IA (sin contenido ni datos personales)
  async getAiInvoiceScansRecent(query: {
    businessId?: string;
    status?: string;
    limit?: string;
    id?: string;
  }) {
    const filterBusinessId = query.businessId?.trim() || undefined;
    const rawStatus = query.status?.trim().toUpperCase() || undefined;
    const rawId = query.id?.trim() || undefined;

    if (rawStatus && rawStatus !== 'OK' && rawStatus !== 'ERROR') {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_STATUS_FILTER',
        message: 'El parámetro status debe ser OK o ERROR.',
      });
    }

    let limit = 50;
    if (query.limit !== undefined && String(query.limit).trim() !== '') {
      const parsedLimit = parseInt(String(query.limit), 10);
      if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_LIMIT',
          message: 'El parámetro limit debe ser un número entero entre 1 y 200.',
        });
      }
      limit = Math.min(200, parsedLimit);
    }

    // 382k: Permitir búsqueda por UUID completo o prefijo de al menos 6 caracteres (hex + guiones).
    if (rawId && !/^[0-9a-f-]{6,36}$/i.test(rawId)) {
      return {
        limit,
        count: 0,
        items: [],
      };
    }

    const rows = await this.prisma.aiInvoiceScan.findMany({
      where: {
        ...(filterBusinessId ? { businessId: filterBusinessId } : {}),
        ...(rawStatus ? { status: rawStatus } : {}),
        ...(rawId ? { id: { startsWith: rawId.toLowerCase(), mode: 'insensitive' } } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take: limit,
      select: {
        id: true,
        createdAt: true,
        businessId: true,
        business: { select: { name: true } },
        user: { select: { role: true } },
        model: true,
        status: true,
        errorCode: true,
        providerStatus: true,
        providerMessage: true,
        durationMs: true,
        pages: true,
        inputTokens: true,
        outputTokens: true,
        thoughtsTokens: true,
        totalTokens: true,
        estimatedCostUsd: true,
        attempts: true,
      },
    });

    const items = rows.map((row) => {
      const resolvedTotalTokens =
        row.totalTokens != null
          ? row.totalTokens
          : row.inputTokens != null && row.outputTokens != null
            ? row.inputTokens + row.outputTokens + (row.thoughtsTokens ?? 0)
            : null;

      return {
        id: row.id,
        createdAt: row.createdAt,
        businessId: row.businessId,
        businessName: row.business?.name || 'Negocio',
        userRole: row.user?.role ?? null,
        model: row.model ?? null,
        status: row.status,
        errorCode: row.errorCode ?? null,
        providerStatus: row.providerStatus ?? null,
        providerMessage: row.providerMessage ?? null,
        durationMs: row.durationMs ?? null,
        pages: row.pages ?? null,
        inputTokens: row.inputTokens ?? null,
        outputTokens: row.outputTokens ?? null,
        thoughtsTokens: row.thoughtsTokens ?? null,
        totalTokens: resolvedTotalTokens,
        estimatedCostUsd:
          row.estimatedCostUsd != null ? Number(row.estimatedCostUsd) : null,
        attempts: row.attempts ?? null,
      };
    });

    return {
      limit,
      count: items.length,
      items,
    };
  }

  // 383b — Resumen de salud y actividad de los negocios activos (consultas agrupadas, sin N+1)
  async getBusinessesHealth() {
    const now = new Date();
    const todayManagua = formatDateInTimezone(now, DEFAULT_BUSINESS_TIMEZONE);
    const fifteenMinAgoMs = now.getTime() - 15 * 60 * 1000;
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    const twentyFourHoursAgo = new Date(now.getTime() - 24 * 60 * 60 * 1000);

    const [
      activeBusinesses,
      deviceLastSeenRows,
      desktopVersionRows,
      lastSaleRows,
      openPosShiftRows,
      openCobrosShiftRows,
      offlineRejectedRows,
      offlineReviewRows,
      aiErrorRows,
    ] = await Promise.all([
      this.prisma.business.findMany({
        where: { isActive: true },
        select: {
          id: true,
          name: true,
          accountType: true,
          lastActivityAt: true,
        },
        orderBy: { name: 'asc' },
      }),
      this.prisma.$queryRawUnsafe<Array<{ businessId: string; lastSeenAt: Date | null }>>(`
        SELECT "businessId", MAX("lastSeenAt") as "lastSeenAt"
        FROM "pos_devices"
        GROUP BY "businessId"
      `),
      this.prisma.$queryRawUnsafe<Array<{ businessId: string; appVersion: string | null }>>(`
        SELECT DISTINCT ON ("businessId") "businessId", "appVersion"
        FROM "pos_devices"
        WHERE "category" = 'DESKTOP' AND "status" = 'ACTIVE' AND "appVersion" IS NOT NULL
        ORDER BY "businessId", "lastSeenAt" DESC
      `),
      this.prisma.$queryRawUnsafe<Array<{ businessId: string; lastSaleAt: Date | null }>>(`
        SELECT "businessId", MAX(COALESCE("occurredAt", "createdAt")) as "lastSaleAt"
        FROM "pos_sales"
        WHERE "status" = 'COMPLETED'
        GROUP BY "businessId"
      `),
      this.prisma.$queryRawUnsafe<Array<{ businessId: string }>>(`
        SELECT DISTINCT "businessId"
        FROM "pos_cash_registers"
        WHERE "status" = 'OPEN'
      `),
      this.prisma.$queryRawUnsafe<Array<{ businessId: string }>>(`
        SELECT DISTINCT "businessId"
        FROM "cobros_cash_registers"
        WHERE "status" = 'OPEN'
      `),
      this.prisma.$queryRaw<Array<{ businessId: string; cnt: number }>>(Prisma.sql`
        SELECT "businessId", COUNT(*)::INTEGER as "cnt"
        FROM "pos_offline_operations"
        WHERE "status" = 'REJECTED'
          AND "createdAt" >= (CAST(${sevenDaysAgo.toISOString()} AS TIMESTAMPTZ) AT TIME ZONE 'UTC')
        GROUP BY "businessId"
      `),
      this.prisma.$queryRawUnsafe<Array<{ businessId: string; cnt: number }>>(`
        SELECT "businessId", COUNT(*)::INTEGER as "cnt"
        FROM "pos_offline_review_items"
        WHERE "status" = 'PENDING'
        GROUP BY "businessId"
      `),
      this.prisma.$queryRaw<Array<{ businessId: string; cnt: number }>>(Prisma.sql`
        SELECT "businessId", COUNT(*)::INTEGER as "cnt"
        FROM "pos_ai_invoice_scans"
        WHERE "status" = 'ERROR'
          AND "createdAt" >= (CAST(${twentyFourHoursAgo.toISOString()} AS TIMESTAMPTZ) AT TIME ZONE 'UTC')
        GROUP BY "businessId"
      `),
    ]);

    const deviceSeenMap = new Map<string, Date | null>(
      deviceLastSeenRows.map((r) => [r.businessId, r.lastSeenAt ? new Date(r.lastSeenAt) : null]),
    );
    const desktopVersionMap = new Map<string, string | null>(
      desktopVersionRows.map((r) => [r.businessId, r.appVersion ?? null]),
    );
    const lastSaleMap = new Map<string, Date | null>(
      lastSaleRows.map((r) => [r.businessId, r.lastSaleAt ? new Date(r.lastSaleAt) : null]),
    );
    const openShiftSet = new Set<string>([
      ...openPosShiftRows.map((r) => r.businessId),
      ...openCobrosShiftRows.map((r) => r.businessId),
    ]);
    const offlineRejectedMap = new Map<string, number>(
      offlineRejectedRows.map((r) => [r.businessId, Number(r.cnt || 0)]),
    );
    const offlineReviewMap = new Map<string, number>(
      offlineReviewRows.map((r) => [r.businessId, Number(r.cnt || 0)]),
    );
    const aiErrorsMap = new Map<string, number>(
      aiErrorRows.map((r) => [r.businessId, Number(r.cnt || 0)]),
    );

    const todayUtcMs = Date.parse(`${todayManagua}T00:00:00Z`);

    const summary = {
      total: activeBusinesses.length,
      activeNow: 0,
      activeToday: 0,
      inactive: 0,
      neverUsed: 0,
      withIssues: 0,
    };

    const businesses = activeBusinesses.map((b) => {
      const candidates: Date[] = [];
      if (b.lastActivityAt) candidates.push(new Date(b.lastActivityAt));
      const devSeen = deviceSeenMap.get(b.id);
      if (devSeen) candidates.push(devSeen);
      const lastSale = lastSaleMap.get(b.id) ?? null;
      if (lastSale) candidates.push(lastSale);

      let effectiveActivity: Date | null = null;
      for (const dt of candidates) {
        if (!effectiveActivity || dt.getTime() > effectiveActivity.getTime()) {
          effectiveActivity = dt;
        }
      }

      let status: 'ACTIVE_NOW' | 'ACTIVE_TODAY' | 'INACTIVE' | 'NEVER_USED';
      let daysInactive: number | null;

      if (!effectiveActivity) {
        status = 'NEVER_USED';
        daysInactive = null;
        summary.neverUsed += 1;
      } else if (effectiveActivity.getTime() >= fifteenMinAgoMs) {
        status = 'ACTIVE_NOW';
        daysInactive = 0;
        summary.activeNow += 1;
      } else {
        const actDayManagua = formatDateInTimezone(
          effectiveActivity,
          DEFAULT_BUSINESS_TIMEZONE,
        );
        if (actDayManagua === todayManagua) {
          status = 'ACTIVE_TODAY';
          daysInactive = 0;
          summary.activeToday += 1;
        } else {
          status = 'INACTIVE';
          const actUtcMs = Date.parse(`${actDayManagua}T00:00:00Z`);
          daysInactive = Math.max(1, Math.round((todayUtcMs - actUtcMs) / 86_400_000));
          summary.inactive += 1;
        }
      }

      const offlineIssuesCount =
        (offlineRejectedMap.get(b.id) || 0) + (offlineReviewMap.get(b.id) || 0);
      const aiErrors24h = aiErrorsMap.get(b.id) || 0;
      if (offlineIssuesCount > 0 || aiErrors24h > 0) {
        summary.withIssues += 1;
      }

      return {
        businessId: b.id,
        businessName: b.name,
        accountType: normalizeAccountType((b as any).accountType),
        status,
        daysInactive,
        lastActivityAt: effectiveActivity ? effectiveActivity.toISOString() : null,
        lastSaleAt: lastSale ? lastSale.toISOString() : null,
        desktopVersion: desktopVersionMap.get(b.id) ?? null,
        hasOpenShift: openShiftSet.has(b.id),
        offlineIssuesCount,
        aiErrors24h,
      };
    });

    const statusOrder: Record<string, number> = {
      ACTIVE_NOW: 0,
      ACTIVE_TODAY: 1,
      INACTIVE: 2,
      NEVER_USED: 3,
    };
    businesses.sort(
      (a, b) =>
        statusOrder[a.status] - statusOrder[b.status] ||
        (b.offlineIssuesCount + b.aiErrors24h) - (a.offlineIssuesCount + a.aiErrors24h) ||
        a.businessName.localeCompare(b.businessName),
    );

    return {
      generatedAt: now.toISOString(),
      timezone: DEFAULT_BUSINESS_TIMEZONE,
      summary,
      businesses,
    };
  }
}
