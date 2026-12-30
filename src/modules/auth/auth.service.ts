import { Injectable, UnauthorizedException, Logger, NotFoundException, ConflictException, BadRequestException, ForbiddenException, HttpException, HttpStatus } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import { LoginDto } from './dto/login.dto';
import { DevicePinLoginDto } from './dto/device-pin-login.dto';
import { TokenResponseDto } from './dto/token-response.dto';
import { RegisterRiderDto } from './dto/register-rider.dto';
import { SocialLoginDto } from './dto/social-login.dto';
import { ChangePasswordDto } from './dto/change-password.dto';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import { User, AuthProvider, BusinessProductStatus, BusinessProductType, PosDeviceStatus, UserRole } from '@prisma/client';
import { FirebaseService } from '../notifications/firebase.service';
import { PosDevicesService } from '../pos/devices/pos-devices.service';
import { resolveAuthorizedMobileDevice } from '../pos/devices/mobile-device-access.util';
import { BusinessProductsService } from '../business-products/business-products.service';
import { AuditService } from '../pos/audit/audit.service';
import { hashDeviceSecret, timingSafeHexEqual } from '../pos/devices/offline-pin-crypto.util';
import { getSalonLabels, resolveSalonProfile } from '../pos/salon/salon-profile.util';
import { computeBusinessMembershipBilling, computeBusinessCoverage, resolveBusinessCoverage, isNonBillingAccountType } from '../superadmin/utils/membership-billing.util';
import {
  resolveBranchAccess as resolveBranchAccessHelper,
  ResolvedBranchAccess,
} from '../../common/utils/branch-access.util';
import { resolveUserPermissions } from '../../common/utils/user-permissions.util';
import {
  findConflictingUserByEmail,
  findUserByEmailSafe,
  normalizeUserEmail,
} from '../../common/utils/user-email.util';

export type { ResolvedBranchAccess };

const DEVICE_PIN_MAX_ATTEMPTS = 5;
const DEVICE_PIN_LOCK_MS = 5 * 60 * 1000; // 5 minutos

export interface UserBranchInfo {
  id: string;
  name: string;
  slug: string | null;
  role: UserRole;
  isOwner: boolean;
  isPrimary: boolean;
  organizationId: string | null;
  organizationName: string | null;
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);
  private readonly devicePinAttempts = new Map<
    string,
    { count: number; firstAt: number; lockedUntil: number }
  >();

  constructor(
    private prisma: PrismaService,
    private jwtService: JwtService,
    private configService: ConfigService,
    private firebaseService: FirebaseService,
    private posDevicesService: PosDevicesService,
    private businessProductsService: BusinessProductsService,
    private auditService: AuditService,
  ) {}

  private checkDevicePinLock(keys: string[]) {
    const now = Date.now();
    for (const key of keys) {
      const entry = this.devicePinAttempts.get(key);
      if (!entry) continue;
      if (entry.lockedUntil > now) {
        throw new HttpException(
          {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            error: 'Too Many Requests',
            code: 'PIN_LOCKED',
            message: 'Demasiados intentos. Esperá 5 minutos.',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      if (now - entry.firstAt > DEVICE_PIN_LOCK_MS) {
        this.devicePinAttempts.delete(key);
      }
    }
  }

  private recordDevicePinFailure(keys: string[]): boolean {
    const now = Date.now();
    let triggeredLock = false;

    if (this.devicePinAttempts.size > 5000) {
      for (const [k, v] of this.devicePinAttempts.entries()) {
        if (v.lockedUntil <= now && now - v.firstAt > DEVICE_PIN_LOCK_MS) {
          this.devicePinAttempts.delete(k);
        }
      }
    }

    for (const key of keys) {
      const existing = this.devicePinAttempts.get(key);
      if (!existing || now - existing.firstAt > DEVICE_PIN_LOCK_MS) {
        this.devicePinAttempts.set(key, { count: 1, firstAt: now, lockedUntil: 0 });
      } else {
        existing.count += 1;
        if (existing.count >= DEVICE_PIN_MAX_ATTEMPTS) {
          existing.lockedUntil = now + DEVICE_PIN_LOCK_MS;
          triggeredLock = true;
        }
        this.devicePinAttempts.set(key, existing);
      }
    }
    return triggeredLock;
  }

  private clearDevicePinFailures(keys: string[]) {
    for (const key of keys) {
      this.devicePinAttempts.delete(key);
    }
  }

  async validateUser(email: string, password: string): Promise<User | null> {
    const trimmedEmail = (email || '').trim();
    const { user, ambiguous } = await findUserByEmailSafe(this.prisma, email);

    if (ambiguous) {
      this.logger.warn(`[validateUser] WARN correo ambiguo (múltiples cuentas con distintas mayúsculas): ${trimmedEmail}`);
      return null;
    }

    if (!user) {
      this.logger.warn(`[validateUser] WARN usuario no encontrado: ${trimmedEmail}`);
      return null;
    }

    if (user.authProvider !== AuthProvider.EMAIL && !user.passwordHash) {
      this.logger.warn(`[validateUser] WARN intento de login con contraseña en cuenta social: ${email}`);
      throw new UnauthorizedException('Esta cuenta fue creada con redes sociales. Por favor, inicia sesión con Google o Apple.');
    }

    const isPasswordValid = await bcrypt.compare(password, user.passwordHash || '');
    if (!isPasswordValid) {
      this.logger.warn(`[validateUser] WARN password incorrecta: ${email}`);
      return null;
    }

    if (!user.isActive) {
      throw new UnauthorizedException('Usuario inactivo');
    }

    return user;
  }

  /**
   * 341a: Resolución unificada de acceso multi-sucursal, dueño de grupo y rol efectivo.
   * Usada por JwtStrategy.validate, switchBranch, refresh, login y devicePinLogin.
   */
  async resolveBranchAccess(
    user: { id: string; role: UserRole; businessId?: string | null; isActive?: boolean },
    targetBusinessId: string,
  ): Promise<ResolvedBranchAccess> {
    return resolveBranchAccessHelper(this.prisma, user, targetBusinessId);
  }

  async canAccessBusiness(
    user: { id: string; role: UserRole; businessId?: string | null; isActive?: boolean },
    targetBusinessId: string,
  ): Promise<boolean> {
    const resolved = await this.resolveBranchAccess(user, targetBusinessId);
    return resolved.allowed;
  }

  async getUserBranches(user: { id: string; role: UserRole; businessId?: string | null }): Promise<UserBranchInfo[]> {
    // Si es un usuario sin sucursal principal (ej. SUPERADMIN) pero asignado como dueño de organizaciones
    if (!user.businessId) {
      const owned = await this.prisma.organizationOwner.findMany({
        where: { userId: user.id },
        include: {
          organization: {
            select: {
              id: true,
              name: true,
              businesses: {
                where: { isActive: true },
                select: { id: true, name: true, slug: true },
                orderBy: { name: 'asc' },
              },
            },
          },
        },
      });
      const result: UserBranchInfo[] = [];
      for (const item of owned) {
        for (const biz of item.organization.businesses) {
          result.push({
            id: biz.id,
            name: biz.name,
            slug: biz.slug,
            role: user.role === UserRole.SUPERADMIN ? UserRole.SUPERADMIN : UserRole.ENCARGADO,
            isOwner: true,
            isPrimary: false,
            organizationId: item.organization.id,
            organizationName: item.organization.name,
          });
        }
      }
      return result;
    }

    const primaryBiz = await this.prisma.business.findUnique({
      where: { id: user.businessId },
      select: {
        id: true,
        name: true,
        slug: true,
        isActive: true,
        organizationId: true,
        organization: { select: { id: true, name: true } },
      },
    });

    if (!primaryBiz || !primaryBiz.isActive) {
      return [];
    }

    const orgId = primaryBiz.organizationId ?? null;
    const orgName = primaryBiz.organization?.name ?? null;

    // Sin grupo -> solo su negocio, igual que hoy
    if (!orgId) {
      return [
        {
          id: primaryBiz.id,
          name: primaryBiz.name,
          slug: primaryBiz.slug,
          role: user.role,
          isOwner: false,
          isPrimary: true,
          organizationId: null,
          organizationName: null,
        },
      ];
    }

    // Verificar si es dueño del grupo
    const ownerRow = await this.prisma.organizationOwner.findUnique({
      where: {
        organizationId_userId: {
          organizationId: orgId,
          userId: user.id,
        },
      },
      select: { id: true },
    });

    if (ownerRow) {
      const orgBusinesses = await this.prisma.business.findMany({
        where: { organizationId: orgId, isActive: true },
        select: { id: true, name: true, slug: true },
        orderBy: { name: 'asc' },
      });

      const ownerRole = user.role === UserRole.SUPERADMIN ? UserRole.SUPERADMIN : UserRole.ENCARGADO;
      const branches: UserBranchInfo[] = orgBusinesses.map((biz) => ({
        id: biz.id,
        name: biz.name,
        slug: biz.slug,
        role: ownerRole,
        isOwner: true,
        isPrimary: biz.id === primaryBiz.id,
        organizationId: orgId,
        organizationName: orgName,
      }));

      // Sucursal principal primero
      branches.sort((a, b) => (a.isPrimary === b.isPrimary ? a.name.localeCompare(b.name) : a.isPrimary ? -1 : 1));
      return branches;
    }

    const branches: UserBranchInfo[] = [
      {
        id: primaryBiz.id,
        name: primaryBiz.name,
        slug: primaryBiz.slug,
        role: user.role,
        isOwner: false,
        isPrimary: true,
        organizationId: orgId,
        organizationName: orgName,
      },
    ];

    if (user.role === UserRole.ENCARGADO) {
      const accesses = await this.prisma.userBusinessAccess.findMany({
        where: {
          userId: user.id,
          business: {
            organizationId: orgId,
            isActive: true,
          },
        },
        include: {
          business: {
            select: { id: true, name: true, slug: true },
          },
        },
      });

      for (const acc of accesses) {
        if (acc.business && acc.business.id !== primaryBiz.id) {
          branches.push({
            id: acc.business.id,
            name: acc.business.name,
            slug: acc.business.slug,
            role: acc.role ?? user.role,
            isOwner: false,
            isPrimary: false,
            organizationId: orgId,
            organizationName: orgName,
          });
        }
      }
    }

    return branches;
  }

  async getUserBranchesByUserId(userId: string): Promise<UserBranchInfo[]> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, role: true, businessId: true },
    });
    if (!user) return [];
    return this.getUserBranches(user);
  }

  private async buildBusinessData(businessId: string, effectiveRole?: UserRole) {
    const b = await this.prisma.business.findUnique({
      where: { id: businessId },
      include: {
        organization: {
          select: { id: true, sharedCatalogEnabled: true },
        },
        memberships: {
          include: { paymentProducts: true },
          orderBy: { endDate: 'desc' },
        },
      },
    });
    if (!b) return null;
    const salonProfile = resolveSalonProfile(b.salonProfile);
    const salonLabels = getSalonLabels(salonProfile);
    const billing = computeBusinessMembershipBilling(b, b.memberships);
    const coverage = await resolveBusinessCoverage(this.prisma, b.id);
    if (coverage.exemptFromBilling) {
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

    // 360a: Exponer productos activos y datos de NEXOL Cobros sin alterar campos existentes del POS
    const productsInfo = await this.businessProductsService.getProducts(b.id).catch(() => null);
    const productsMap = (productsInfo?.products || {}) as Record<string, any>;
    const rawActiveProducts = (Object.values(BusinessProductType) as BusinessProductType[]).filter(
      (pt) => productsMap[pt]?.status === BusinessProductStatus.ACTIVE,
    );
    const hideCobros = effectiveRole === UserRole.VENDEDOR;
    const activeProducts = hideCobros
      ? rawActiveProducts.filter((pt) => pt !== BusinessProductType.COBROS)
      : rawActiveProducts;
    const cobrosEnabled = activeProducts.includes(BusinessProductType.COBROS);
    const cobrosVertical = cobrosEnabled
      ? (productsMap.COBROS?.cobrosVertical ?? null)
      : null;
    const cobrosMultiUnitEnabled = Boolean((b as any).cobrosMultiUnitEnabled);
    const cobrosUnits =
      cobrosEnabled && cobrosMultiUnitEnabled
        ? (
            await this.prisma.cobrosUnit.findMany({
              where: { businessId: b.id, isActive: true },
              orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
              select: {
                id: true,
                code: true,
                name: true,
                verticalType: true,
                receiptPrefix: true,
                studentPrefix: true,
                isDefault: true,
                sortOrder: true,
              },
            })
          ).map((u) => ({
            id: u.id,
            code: u.code,
            name: u.name,
            verticalType: u.verticalType,
            receiptPrefix: u.receiptPrefix,
            studentPrefix: u.studentPrefix || 'A',
            isDefault: Boolean(u.isDefault),
            sortOrder: Number(u.sortOrder ?? 0),
          }))
        : [];

    return {
      businessData: {
        id: b.id,
        name: b.name,
        salonProfile,
        salonLabels,
        posVertical: b.posVertical,
        tracksBatches: b.tracksBatches ?? false,
        sharedCatalogEnabled: Boolean(b.organization?.sharedCatalogEnabled),
        useListPrice: b.useListPrice ?? false,
        defaultMarkupPct: b.defaultMarkupPct != null ? Number(b.defaultMarkupPct) : null,
        autoUpdatePriceOnPurchase: b.autoUpdatePriceOnPurchase ?? false,
        twoStepSaleEnabled: b.twoStepSaleEnabled ?? false,
        twoStepTicketTtlHours: b.twoStepTicketTtlHours ?? 4,
        distributorFeaturesEnabled: Boolean((b as any).distributorFeaturesEnabled),
        warrantiesEnabled: Boolean((b as any).warrantiesEnabled),
        warrantyReplacementPolicy: (b as any).warrantyReplacementPolicy || 'CONTINUE_ORIGINAL',
        warrantyMaxReplacementsPerUnit: (b as any).warrantyMaxReplacementsPerUnit ?? null,
        warrantyLimitAction: (b as any).warrantyLimitAction || 'REQUIRE_AUTHORIZATION',
        activeProducts,
        cobrosEnabled,
        cobrosVertical,
        cobrosMultiUnitEnabled,
        cobrosUnits,
        userPermissionsEnabled: Boolean((b as any).userPermissionsEnabled),
        taxId: b.taxId ?? null,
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
      },
      salonProfile,
      salonLabels,
    };
  }

  async login(dto: LoginDto, req?: any): Promise<TokenResponseDto> {
    const user = await this.validateUser(dto.email, dto.password);

    if (!user) {
      throw new UnauthorizedException('Credenciales inválidas');
    }

    let activeBusinessId: string | null = user.businessId;

    if (dto.businessId) {
      const allowed = await this.canAccessBusiness(user, dto.businessId);
      if (!allowed) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'BRANCH_ACCESS_DENIED',
          message: 'No tenés acceso a esta sucursal.',
        });
      }
      activeBusinessId = dto.businessId;
    }

    // 320a: Si es PREVENTISTA, validar que el módulo PREVENTA esté activo en el negocio
    if (user.role === UserRole.PREVENTISTA) {
      const isPreventaActive = activeBusinessId
        ? await this.businessProductsService.isActive(activeBusinessId, BusinessProductType.PREVENTA)
        : false;
      if (!isPreventaActive) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'PREVENTA_INACTIVE',
          message: 'El módulo de preventa no está activo en este negocio. Hablá con tu encargado.',
        });
      }
    }

    let posSub: any = null;
    let trialData: { endsAt: string | null; serverNow: string; remainingSeconds: number | null } | null = null;
    let maxExpiresAt: Date | null = null;

    if (activeBusinessId && user.role !== UserRole.SUPERADMIN && user.role !== UserRole.PREVENTISTA) {
      posSub = await this.prisma.businessProductSubscription.findUnique({
        where: {
          businessId_productType: {
            businessId: activeBusinessId,
            productType: BusinessProductType.POS,
          },
        },
        include: {
          business: { select: { accountType: true } },
        },
      });

      const isNonBillingLogin = isNonBillingAccountType(posSub?.business?.accountType);
      if (!isNonBillingLogin && posSub && posSub.trialHours !== null && posSub.trialHours >= 1) {
        const now = new Date();

        if (posSub.trialEndsAt && now >= posSub.trialEndsAt) {
          const coverage = await resolveBusinessCoverage(this.prisma, activeBusinessId, now);
          if (!coverage.isCovered) {
            this.logger.warn(`[login] Rechazado por prueba vencida: businessId=${activeBusinessId}, email=${dto.email}`);
            throw new ForbiddenException({
              statusCode: 403,
              error: 'Forbidden',
              code: 'TRIAL_EXPIRED',
              message: 'La prueba de este negocio terminó. Contactá a NEXOL para continuar.',
            });
          }
        }

        const headers = req?.headers || {};
        const platformRaw = headers['x-client-platform'] || headers['X-Client-Platform'];
        const isDesktopWin = String(platformRaw || '').trim().toLowerCase() === 'desktop-win';

        if (isDesktopWin && !posSub.trialStartedAt) {
          const trialStartedAt = now;
          const trialEndsAt = new Date(now.getTime() + posSub.trialHours * 60 * 60 * 1000);
          posSub = await this.prisma.businessProductSubscription.update({
            where: { id: posSub.id },
            data: {
              trialStartedAt,
              trialEndsAt,
            },
          });
          this.logger.log(
            `[login] Reloj de prueba iniciado para businessId=${activeBusinessId}: ${posSub.trialHours}h hasta ${trialEndsAt.toISOString()}`,
          );
        }

        if (posSub.trialEndsAt) {
          maxExpiresAt = posSub.trialEndsAt;
        }

        const serverNow = new Date();
        const remainingSeconds = posSub.trialEndsAt
          ? Math.max(0, Math.floor((posSub.trialEndsAt.getTime() - serverNow.getTime()) / 1000))
          : posSub.trialHours * 3600;

        trialData = {
          endsAt: posSub.trialEndsAt ? posSub.trialEndsAt.toISOString() : null,
          serverNow: serverNow.toISOString(),
          remainingSeconds,
        };
      }
    }

    // 132a — Control de dispositivos POS
    await this.posDevicesService.validateAndRegisterOnLogin({ ...user, businessId: activeBusinessId }, req);

    // 383b — Registrar último login en UTC explícito sin tocar updatedAt
    const loginNowIso = new Date().toISOString();
    await this.prisma
      .$executeRaw`UPDATE "users" SET "lastLoginAt" = (CAST(${loginNowIso} AS TIMESTAMPTZ) AT TIME ZONE 'UTC') WHERE "id" = ${user.id}`
      .catch(() => {});

    const loginAccess = activeBusinessId
      ? await this.resolveBranchAccess(user, activeBusinessId)
      : { allowed: true, effectiveRole: user.role, isOrgOwner: false, organizationId: null };

    this.logger.log(`[login] OK email=${dto.email}, rol=${loginAccess.effectiveRole}, businessId=${activeBusinessId}`);

    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      name: user.name,
      role: loginAccess.effectiveRole,
      businessId: activeBusinessId || undefined,
      isOrgOwner: loginAccess.isOrgOwner,
      organizationId: loginAccess.organizationId,
      phone: user.phone,
      vehicleType: user.vehicleType,
      vehiclePlate: user.vehiclePlate,
      vehicleColor: user.vehicleColor,
      vehiclePhotoUrl: user.vehiclePhotoUrl,
      profilePhotoUrl: user.profilePhotoUrl,
      isAvailable: user.isAvailable,
      profileComplete: user.profileComplete,
      tv: user.tokenVersion ?? 1,
    };

    const tokens = this.generateTokens(payload, maxExpiresAt);

    let businessData: any = null;
    let salonProfile = 'RESTAURANTE';
    let salonLabels = getSalonLabels('RESTAURANTE');
    if (activeBusinessId) {
      const bRes = await this.buildBusinessData(activeBusinessId, loginAccess.effectiveRole);
      if (bRes) {
        if (loginAccess.effectiveRole === UserRole.PREVENTISTA) {
          const { defaultMarkupPct, useListPrice, autoUpdatePriceOnPurchase, ...safeBizData } = bRes.businessData;
          businessData = safeBizData;
        } else {
          businessData = bRes.businessData;
        }
        salonProfile = bRes.salonProfile;
        salonLabels = bRes.salonLabels;
      }
    }

    const [branches, permissions] = await Promise.all([
      this.getUserBranches(user),
      resolveUserPermissions(this.prisma, {
        userId: user.id,
        role: loginAccess.effectiveRole,
        businessId: activeBusinessId || user.businessId,
        isOrgOwner: loginAccess.isOrgOwner,
        businessEnabled:
          businessData != null ? Boolean(businessData.userPermissionsEnabled) : undefined,
      }),
    ]);

    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: loginAccess.effectiveRole,
        businessId: activeBusinessId || user.businessId,
        isOrgOwner: loginAccess.isOrgOwner,
        organizationId: loginAccess.organizationId,
        phone: user.phone,
        vehicleType: user.vehicleType,
        vehiclePlate: user.vehiclePlate,
        vehicleColor: user.vehicleColor,
        vehiclePhotoUrl: user.vehiclePhotoUrl,
        profilePhotoUrl: user.profilePhotoUrl,
        isAvailable: user.isAvailable,
        profileComplete: user.profileComplete,
        business: businessData,
        salonProfile,
        salonLabels,
        permissions,
      },
      branches,
      trial: trialData,
    };
  }

  /**
   * 326a — Inicio de sesión con PIN en una computadora DESKTOP vinculada.
   * Valida dispositivo activo + secreto + usuario activo + membresía/prueba + PIN,
   * con límite de 5 intentos / bloqueo de 5 minutos y auditoría LOGIN_PIN (sin registrar PIN ni secreto).
   */
  async devicePinLogin(dto: DevicePinLoginDto, req?: any): Promise<TokenResponseDto> {
    const cleanDeviceId = (dto.deviceId || '').trim();
    const cleanDeviceSecret = (dto.deviceSecret || '').trim();
    const cleanUserId = (dto.userId || '').trim();
    const cleanPin = (dto.pin || '').trim();
    const ipAddress = req?.ip || req?.connection?.remoteAddress || undefined;

    const limiterKeys = [`user:${cleanUserId}`, `device:${cleanDeviceId}`];
    this.checkDevicePinLock(limiterKeys);

    const user = await this.prisma.user.findUnique({
      where: { id: cleanUserId },
    });

    if (!user) {
      const locked = this.recordDevicePinFailure(limiterKeys);
      if (locked) {
        throw new HttpException(
          {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            error: 'Too Many Requests',
            code: 'PIN_LOCKED',
            message: 'Demasiados intentos. Esperá 5 minutos.',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw new UnauthorizedException({
        statusCode: 401,
        error: 'Unauthorized',
        code: 'INVALID_PIN',
        message: 'PIN incorrecto.',
      });
    }

    if (!user.isActive) {
      throw new UnauthorizedException('Usuario inactivo');
    }

    if (
      user.role !== UserRole.ENCARGADO &&
      user.role !== UserRole.CAJERO &&
      user.role !== UserRole.VENDEDOR
    ) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'ROLE_NOT_ALLOWED_OFFLINE',
        message: 'Tu rol no tiene acceso de entrada con PIN en computadora.',
      });
    }

    const candidateDevices = await this.prisma.posDevice.findMany({
      where: {
        deviceId: cleanDeviceId,
        category: 'DESKTOP',
      },
    });

    let matchedDevice: (typeof candidateDevices)[number] | null = null;
    for (const dev of candidateDevices) {
      if (await this.canAccessBusiness(user, dev.businessId)) {
        matchedDevice = dev;
        break;
      }
    }

    if (!matchedDevice) {
      const locked = this.recordDevicePinFailure(limiterKeys);
      if (locked) {
        throw new HttpException(
          {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            error: 'Too Many Requests',
            code: 'PIN_LOCKED',
            message: 'Demasiados intentos. Esperá 5 minutos.',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'DEVICE_NOT_REGISTERED',
        message: 'Esta computadora no está registrada en este negocio.',
      });
    }

    if (matchedDevice.status !== PosDeviceStatus.ACTIVE) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'DEVICE_REVOKED',
        message: 'Este dispositivo ha sido revocado. Contacta al administrador para reactivarlo.',
      });
    }

    const providedSecretHash = hashDeviceSecret(cleanDeviceSecret);
    if (!matchedDevice.secretHash || !timingSafeHexEqual(providedSecretHash, matchedDevice.secretHash)) {
      const locked = this.recordDevicePinFailure(limiterKeys);
      if (locked) {
        throw new HttpException(
          {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            error: 'Too Many Requests',
            code: 'PIN_LOCKED',
            message: 'Demasiados intentos. Esperá 5 minutos.',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'INVALID_DEVICE_SECRET',
        message: 'Las credenciales de esta computadora no son válidas.',
      });
    }

    const activeBusinessId = matchedDevice.businessId;

    const business = await this.prisma.business.findUnique({
      where: { id: activeBusinessId },
      select: { id: true, isActive: true, accountType: true },
    });
    if (!business?.isActive) {
      throw new ForbiddenException('Negocio inactivo');
    }

    // Mismas validaciones de membresía / cobertura que el flujo normal de POS
    const coverage = await resolveBusinessCoverage(this.prisma, activeBusinessId);
    if (coverage.isCommercialBlocked) {
      throw new HttpException(
        {
          statusCode: HttpStatus.PAYMENT_REQUIRED,
          error: 'COMMERCIAL_PAYMENT_OVERDUE',
          code: 'COMMERCIAL_PAYMENT_OVERDUE',
          message:
            coverage.blockMessage ||
            'Tenés una cuota vencida. Contactá a NEXOL para regularizar.',
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }

    if (coverage.source && !coverage.isCovered) {
      throw new HttpException(
        {
          statusCode: HttpStatus.PAYMENT_REQUIRED,
          error: coverage.isMaintenancePlan ? 'MAINTENANCE_EXPIRED' : 'MEMBERSHIP_EXPIRED',
          ...(coverage.isMaintenancePlan ? { code: 'MAINTENANCE_OVERDUE' } : {}),
          message:
            coverage.isMaintenancePlan && coverage.blockMessage
              ? coverage.blockMessage
              : 'Mantenimiento o membresía vencida. Contactá a NEXOL para regularizar.',
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }

    // 360a: Aceptar POS o COBROS (si hay POS activo, comportamiento idéntico a hoy)
    const desktopSubs = await this.prisma.businessProductSubscription.findMany({
      where: {
        businessId: activeBusinessId,
        productType: { in: [BusinessProductType.POS, BusinessProductType.COBROS] },
        status: BusinessProductStatus.ACTIVE,
      },
    });
    const posSub = desktopSubs.find((s) => s.productType === BusinessProductType.POS) || null;
    const cobrosSub = desktopSubs.find((s) => s.productType === BusinessProductType.COBROS) || null;
    const activeDesktopSub = posSub || cobrosSub;

    if (!activeDesktopSub) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'MODULE_NOT_ENABLED',
        message: 'El módulo POS o NEXOL Cobros no está habilitado para este negocio.',
      });
    }

    if (activeDesktopSub.offlineLoginEnabled === false) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'OFFLINE_LOGIN_DISABLED',
        message: 'El inicio de sesión sin internet está deshabilitado para este negocio.',
      });
    }

    let trialData: { endsAt: string | null; serverNow: string; remainingSeconds: number | null } | null = null;
    let maxExpiresAt: Date | null = null;
    const isNonBilling = isNonBillingAccountType(business.accountType);

    if (!isNonBilling && posSub && posSub.trialHours !== null && posSub.trialHours >= 1) {
      const now = new Date();
      if (posSub.trialEndsAt && now >= posSub.trialEndsAt && !coverage.isCovered) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'TRIAL_EXPIRED',
          message: 'La prueba de este negocio terminó. Contactá a NEXOL para continuar.',
        });
      }
      if (posSub.trialEndsAt) {
        maxExpiresAt = posSub.trialEndsAt;
      }
      const remainingSeconds = posSub.trialEndsAt
        ? Math.max(0, Math.floor((posSub.trialEndsAt.getTime() - now.getTime()) / 1000))
        : posSub.trialHours * 3600;
      trialData = {
        endsAt: posSub.trialEndsAt ? posSub.trialEndsAt.toISOString() : null,
        serverNow: now.toISOString(),
        remainingSeconds,
      };
    }

    // Verificar PIN personal del usuario (nunca loguear el PIN)
    const isPinValid = Boolean(user.pinHash) && (await bcrypt.compare(cleanPin, user.pinHash!));
    if (!isPinValid) {
      const locked = this.recordDevicePinFailure(limiterKeys);
      this.logger.warn(
        `[devicePinLogin] PIN inválido para userId=${user.id} deviceId=${matchedDevice.deviceId} businessId=${activeBusinessId}`,
      );
      if (locked) {
        throw new HttpException(
          {
            statusCode: HttpStatus.TOO_MANY_REQUESTS,
            error: 'Too Many Requests',
            code: 'PIN_LOCKED',
            message: 'Demasiados intentos. Esperá 5 minutos.',
          },
          HttpStatus.TOO_MANY_REQUESTS,
        );
      }
      throw new UnauthorizedException({
        statusCode: 401,
        error: 'Unauthorized',
        code: 'INVALID_PIN',
        message: 'PIN incorrecto.',
      });
    }

    // Éxito: limpiar intentos fallidos, actualizar dispositivo y registrar auditoría LOGIN_PIN
    this.clearDevicePinFailures(limiterKeys);

    // 383b — Registrar último login por PIN en UTC explícito sin tocar updatedAt
    const pinLoginNowIso = new Date().toISOString();
    await this.prisma
      .$executeRaw`UPDATE "users" SET "lastLoginAt" = (CAST(${pinLoginNowIso} AS TIMESTAMPTZ) AT TIME ZONE 'UTC') WHERE "id" = ${user.id}`
      .catch(() => {});

    await this.prisma.posDevice.update({
      where: { id: matchedDevice.id },
      data: {
        lastSeenAt: new Date(),
        lastUserId: user.id,
      },
    });

    await this.auditService.record({
      businessId: activeBusinessId,
      userId: user.id,
      userRole: user.role,
      action: 'LOGIN_PIN',
      entityType: 'PosDevice',
      entityId: matchedDevice.id,
      terminalId: matchedDevice.deviceId,
      reason: 'Inicio de sesión con PIN en computadora vinculada',
      ipAddress,
    });

    const pinAccess = await this.resolveBranchAccess(user, activeBusinessId);
    if (!posSub && cobrosSub && pinAccess.effectiveRole === UserRole.VENDEDOR) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'COBROS_DISABLED',
        message: 'Tu rol no tiene acceso a NEXOL Cobros.',
      });
    }

    this.logger.log(
      `[devicePinLogin] OK userId=${user.id} role=${pinAccess.effectiveRole} businessId=${activeBusinessId} deviceId=${matchedDevice.deviceId}`,
    );

    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      name: user.name,
      role: pinAccess.effectiveRole,
      businessId: activeBusinessId,
      isOrgOwner: pinAccess.isOrgOwner,
      organizationId: pinAccess.organizationId,
      phone: user.phone,
      vehicleType: user.vehicleType,
      vehiclePlate: user.vehiclePlate,
      vehicleColor: user.vehicleColor,
      vehiclePhotoUrl: user.vehiclePhotoUrl,
      profilePhotoUrl: user.profilePhotoUrl,
      isAvailable: user.isAvailable,
      profileComplete: user.profileComplete,
      tv: user.tokenVersion ?? 1,
    };

    const tokens = this.generateTokens(payload, maxExpiresAt);

    let businessData: any = null;
    let salonProfile = 'RESTAURANTE';
    let salonLabels = getSalonLabels('RESTAURANTE');
    const bRes = await this.buildBusinessData(activeBusinessId, pinAccess.effectiveRole);
    if (bRes) {
      businessData = bRes.businessData;
      salonProfile = bRes.salonProfile;
      salonLabels = bRes.salonLabels;
    }

    const [branches, permissions] = await Promise.all([
      this.getUserBranches(user),
      resolveUserPermissions(this.prisma, {
        userId: user.id,
        role: pinAccess.effectiveRole,
        businessId: activeBusinessId,
        isOrgOwner: pinAccess.isOrgOwner,
        businessEnabled:
          businessData != null ? Boolean(businessData.userPermissionsEnabled) : undefined,
      }),
    ]);

    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: pinAccess.effectiveRole,
        businessId: activeBusinessId,
        isOrgOwner: pinAccess.isOrgOwner,
        organizationId: pinAccess.organizationId,
        phone: user.phone,
        vehicleType: user.vehicleType,
        vehiclePlate: user.vehiclePlate,
        vehicleColor: user.vehicleColor,
        vehiclePhotoUrl: user.vehiclePhotoUrl,
        profilePhotoUrl: user.profilePhotoUrl,
        isAvailable: user.isAvailable,
        profileComplete: user.profileComplete,
        business: businessData,
        salonProfile,
        salonLabels,
        permissions,
      },
      branches,
      trial: trialData,
    };
  }

  async switchBranch(
    userId: string,
    targetBusinessId: string,
    req?: any,
    fromBusinessId?: string | null,
  ): Promise<TokenResponseDto> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user || !user.isActive) {
      throw new UnauthorizedException('Usuario no válido o inactivo');
    }

    const access = await this.resolveBranchAccess(user, targetBusinessId);
    if (!access.allowed) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'BRANCH_ACCESS_DENIED',
        message: 'No tenés acceso a esta sucursal.',
      });
    }

    let posSub: any = null;
    let trialData: { endsAt: string | null; serverNow: string; remainingSeconds: number | null } | null = null;
    let maxExpiresAt: Date | null = null;

    if (user.role !== UserRole.SUPERADMIN) {
      posSub = await this.prisma.businessProductSubscription.findUnique({
        where: {
          businessId_productType: {
            businessId: targetBusinessId,
            productType: BusinessProductType.POS,
          },
        },
        include: {
          business: { select: { accountType: true } },
        },
      });

      const isNonBillingSwitch = isNonBillingAccountType(posSub?.business?.accountType);
      if (!isNonBillingSwitch && posSub && posSub.trialHours !== null && posSub.trialHours >= 1) {
        const now = new Date();
        if (posSub.trialEndsAt && now >= posSub.trialEndsAt) {
          const coverage = await resolveBusinessCoverage(this.prisma, targetBusinessId, now);
          if (!coverage.isCovered) {
            throw new ForbiddenException({
              statusCode: 403,
              error: 'Forbidden',
              code: 'TRIAL_EXPIRED',
              message: 'La prueba de este negocio terminó. Contactá a NEXOL para continuar.',
            });
          }
        }
        if (posSub.trialEndsAt) {
          maxExpiresAt = posSub.trialEndsAt;
        }
        const serverNow = new Date();
        const remainingSeconds = posSub.trialEndsAt
          ? Math.max(0, Math.floor((posSub.trialEndsAt.getTime() - serverNow.getTime()) / 1000))
          : posSub.trialHours * 3600;

        trialData = {
          endsAt: posSub.trialEndsAt ? posSub.trialEndsAt.toISOString() : null,
          serverNow: serverNow.toISOString(),
          remainingSeconds,
        };
      }
    }

    // 341a: NO registrar ni consumir cupo de equipos en la sucursal destino; solo validar que el equipo no esté revocado
    await this.posDevicesService.validateNotRevokedOnSwitch(
      {
        id: user.id,
        role: access.effectiveRole,
        primaryBusinessId: user.businessId,
        targetBusinessId,
      },
      req,
    );

    const ipAddress = req?.ip || req?.connection?.remoteAddress || undefined;
    const originBusinessId = fromBusinessId || user.businessId || null;

    await this.auditService.record({
      businessId: targetBusinessId,
      userId: user.id,
      userRole: access.effectiveRole,
      action: 'BRANCH_SWITCHED',
      entityType: 'Business',
      entityId: targetBusinessId,
      before: {
        businessId: originBusinessId,
      },
      after: {
        businessId: targetBusinessId,
        effectiveRole: access.effectiveRole,
        isOrgOwner: access.isOrgOwner,
        organizationId: access.organizationId,
      },
      ipAddress,
    });

    this.logger.log(
      `[switchBranch] OK userId=${user.id}, from=${originBusinessId}, targetBusinessId=${targetBusinessId}, role=${access.effectiveRole}, isOrgOwner=${access.isOrgOwner}`,
    );

    const payload: JwtPayload = {
      sub: user.id,
      email: user.email,
      name: user.name,
      role: access.effectiveRole,
      businessId: targetBusinessId,
      isOrgOwner: access.isOrgOwner,
      organizationId: access.organizationId,
      phone: user.phone,
      vehicleType: user.vehicleType,
      vehiclePlate: user.vehiclePlate,
      vehicleColor: user.vehicleColor,
      vehiclePhotoUrl: user.vehiclePhotoUrl,
      profilePhotoUrl: user.profilePhotoUrl,
      isAvailable: user.isAvailable,
      profileComplete: user.profileComplete,
      tv: user.tokenVersion ?? 1,
    };

    const tokens = this.generateTokens(payload, maxExpiresAt);

    let businessData: any = null;
    let salonProfile = 'RESTAURANTE';
    let salonLabels = getSalonLabels('RESTAURANTE');
    const bRes = await this.buildBusinessData(targetBusinessId, access.effectiveRole);
    if (bRes) {
      businessData = bRes.businessData;
      salonProfile = bRes.salonProfile;
      salonLabels = bRes.salonLabels;
    }

    const [branches, permissions] = await Promise.all([
      this.getUserBranches(user),
      resolveUserPermissions(this.prisma, {
        userId: user.id,
        role: access.effectiveRole,
        businessId: targetBusinessId,
        isOrgOwner: access.isOrgOwner,
        businessEnabled:
          businessData != null ? Boolean(businessData.userPermissionsEnabled) : undefined,
      }),
    ]);

    return {
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: access.effectiveRole,
        businessId: targetBusinessId,
        isOrgOwner: access.isOrgOwner,
        organizationId: access.organizationId,
        phone: user.phone,
        vehicleType: user.vehicleType,
        vehiclePlate: user.vehiclePlate,
        vehicleColor: user.vehicleColor,
        vehiclePhotoUrl: user.vehiclePhotoUrl,
        profilePhotoUrl: user.profilePhotoUrl,
        isAvailable: user.isAvailable,
        profileComplete: user.profileComplete,
        business: businessData,
        salonProfile,
        salonLabels,
        permissions,
      },
      branches,
      trial: trialData,
    };
  }

  async socialLogin(dto: SocialLoginDto): Promise<TokenResponseDto> {
    try {
      const decodedToken = await this.firebaseService.verifyIdToken(dto.idToken);
      const rawEmail = decodedToken.email?.trim();
      const name = decodedToken.name || 'Usuario';

      if (!rawEmail) {
        throw new BadRequestException('El token de autenticación no contiene un correo electrónico');
      }

      const lookup = await findUserByEmailSafe(this.prisma, rawEmail);
      if (lookup.ambiguous) {
        this.logger.warn(`[socialLogin] WARN correo ambiguo (múltiples cuentas con distintas mayúsculas): ${rawEmail}`);
        throw new UnauthorizedException('No se pudo identificar la cuenta de forma única.');
      }

      let user = lookup.user;

      if (!user) {
        const normalizedEmail = normalizeUserEmail(rawEmail);
        // Create new user
        user = await this.prisma.user.create({
          data: {
            email: normalizedEmail,
            name,
            authProvider: AuthProvider[dto.provider],
            role: 'REPARTIDOR',
            profileComplete: false,
            isAvailable: true,
          },
        });
        this.logger.log(`[socialLogin] OK nuevo usuario: ${normalizedEmail} via ${dto.provider}`);
      } else {
        // Update provider if it was email (implicit link) or just allow login
        this.logger.log(`[socialLogin] OK usuario existente: ${user.email} via ${dto.provider}`);
      }

      const payload: JwtPayload = {
        sub: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        businessId: user.businessId,
        phone: user.phone,
        vehicleType: user.vehicleType,
        vehiclePlate: user.vehiclePlate,
        vehicleColor: user.vehicleColor,
        vehiclePhotoUrl: user.vehiclePhotoUrl,
        profilePhotoUrl: user.profilePhotoUrl,
        isAvailable: user.isAvailable,
        profileComplete: user.profileComplete,
        tv: user.tokenVersion ?? 1,
      };

      const tokens = this.generateTokens(payload);

      return {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          businessId: user.businessId,
          phone: user.phone,
          vehicleType: user.vehicleType,
          vehiclePlate: user.vehiclePlate,
          vehicleColor: user.vehicleColor,
          vehiclePhotoUrl: user.vehiclePhotoUrl,
          profilePhotoUrl: user.profilePhotoUrl,
          isAvailable: user.isAvailable,
          profileComplete: user.profileComplete,
        },
      };

    } catch (error: any) {
      this.logger.error(`[socialLogin] ERROR verificando token: ${error.message}`);
      throw new UnauthorizedException('Token de autenticación inválido');
    }
  }

  async registerRider(dto: RegisterRiderDto): Promise<TokenResponseDto> {
    try {
      let businessId: string | null = null;
      let inviteCodeRecord: any = null;

      if (dto.inviteCode) {
        inviteCodeRecord = await this.prisma.inviteCode.findUnique({
          where: { code: dto.inviteCode.trim().toUpperCase() },
        });

        if (!inviteCodeRecord || !inviteCodeRecord.isActive) {
          throw new BadRequestException('Código de invitación inválido o inactivo');
        }

        if (inviteCodeRecord.expiresAt && new Date() > inviteCodeRecord.expiresAt) {
          throw new BadRequestException('El código de invitación ha expirado');
        }

        if (
          inviteCodeRecord.maxUses &&
          inviteCodeRecord.usedCount >= inviteCodeRecord.maxUses
        ) {
          throw new BadRequestException('El código ha alcanzado el límite de usos');
        }

        businessId = inviteCodeRecord.businessId;
      }

      const normalizedEmail = normalizeUserEmail(dto.email);
      const existingByEmail = await findConflictingUserByEmail(this.prisma, normalizedEmail);
      if (existingByEmail) {
        this.logger.warn(`[register] WARN email ya existe: ${normalizedEmail}`);
        throw new ConflictException('El correo electrónico ya está en uso');
      }

      const passwordHash = await bcrypt.hash(dto.password, 10);

      const user = await this.prisma.$transaction(async (tx) => {
        const newUser = await tx.user.create({
          data: {
            email: normalizedEmail,
            passwordHash,
            name: dto.name,
            phone: dto.phone,
            role: 'REPARTIDOR',
            businessId,
            isAvailable: true,
            vehicleType: dto.vehicleType,
            vehiclePlate: dto.vehiclePlate,
            vehicleColor: dto.vehicleColor,
          },
        });

        if (inviteCodeRecord) {
          await tx.inviteCodeUsage.create({
            data: {
              inviteCodeId: inviteCodeRecord.id,
              riderId: newUser.id,
            },
          });

          await tx.inviteCode.update({
            where: { id: inviteCodeRecord.id },
            data: { usedCount: { increment: 1 } },
          });
        }

        return newUser;
      });

      this.logger.log(
        `[register] OK nuevo repartidor: ${dto.email} → empresa: ${businessId ?? 'independiente'}`,
      );

      const payload: JwtPayload = {
        sub: user.id,
        email: user.email,
        name: user.name,
        role: user.role,
        businessId: user.businessId,
        phone: user.phone,
        vehicleType: user.vehicleType,
        vehiclePlate: user.vehiclePlate,
        vehicleColor: user.vehicleColor,
        vehiclePhotoUrl: user.vehiclePhotoUrl,
        profilePhotoUrl: user.profilePhotoUrl,
        isAvailable: user.isAvailable,
        profileComplete: user.profileComplete,
        tv: user.tokenVersion ?? 1,
      };

      const tokens = this.generateTokens(payload);

      return {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          businessId: user.businessId,
          phone: user.phone,
          vehicleType: user.vehicleType,
          vehiclePlate: user.vehiclePlate,
          vehicleColor: user.vehicleColor,
          vehiclePhotoUrl: user.vehiclePhotoUrl,
          profilePhotoUrl: user.profilePhotoUrl,
          isAvailable: user.isAvailable,
          profileComplete: user.profileComplete,
        },
      };
    } catch (error: any) {
      if (error instanceof BadRequestException || error instanceof ConflictException) {
        throw error;
      }
      if (error.code === 'P2002') {
        this.logger.warn(`[register] WARN email ya existe: ${dto.email}`);
        throw new ConflictException('El correo electrónico ya está en uso');
      }
      this.logger.error(`[register] ERROR: ${error.message}`, error.stack);
      throw error;
    }
  }

  async refresh(refreshToken: string, req?: any): Promise<TokenResponseDto> {
    try {
      const decoded = this.jwtService.verify(refreshToken, {
        secret: this.configService.get<string>('JWT_REFRESH_SECRET'),
      });

      this.logger.log(`[refresh] Intento de refresh — userId=${decoded?.sub}`);

      const user = await this.prisma.user.findUnique({
        where: { id: decoded.sub },
      });

      if (!user || !user.isActive) {
        throw new UnauthorizedException('Usuario no válido o inactivo');
      }

      // 398a: Validar versión de sesión (tokens previos al deploy sin tv equivalen a 1)
      const refreshTv = decoded.tv ?? 1;
      if (refreshTv !== user.tokenVersion) {
        this.logger.warn(
          `[refresh] Sesión revocada por cambio de contraseña: userId=${user.id}, payloadTv=${refreshTv}, dbTv=${user.tokenVersion}`,
        );
        throw new UnauthorizedException({
          statusCode: 401,
          error: 'Unauthorized',
          code: 'SESSION_REVOKED',
          message: 'Tu sesión se cerró porque se cambió la contraseña. Iniciá sesión nuevamente.',
        });
      }

      const activeBusinessId = decoded.businessId || user.businessId;
      let refreshAccess: ResolvedBranchAccess = {
        allowed: true,
        effectiveRole: user.role,
        isOrgOwner: false,
        organizationId: null,
      };

      if (activeBusinessId) {
        refreshAccess = await this.resolveBranchAccess(user, activeBusinessId);
        if (!refreshAccess.allowed) {
          throw new UnauthorizedException({
            statusCode: 401,
            error: 'Unauthorized',
            code: 'BRANCH_ACCESS_REVOKED',
            message: 'El acceso a la sucursal ha sido revocado. Por favor iniciá sesión nuevamente.',
          });
        }
      }

      // 321a / 469a: Si es PREVENTISTA, validar que el módulo PREVENTA siga activo al refrescar
      // y, si viene desde app móvil (X-Client-Platform: mobile*), validar teléfono activo de scope PREVENTA.
      const refreshHeaders = req?.headers || {};
      const refreshPlatformRaw =
        refreshHeaders['x-client-platform'] || refreshHeaders['X-Client-Platform'];
      const refreshPlatform = String(refreshPlatformRaw || '').trim().toLowerCase();
      const isMobileRefresh = refreshPlatform.startsWith('mobile');
      const refreshDeviceId = String(
        refreshHeaders['x-device-id'] || refreshHeaders['X-Device-Id'] || '',
      ).trim();
      const refreshDeviceSecret = String(
        refreshHeaders['x-device-secret'] || refreshHeaders['X-Device-Secret'] || '',
      ).trim();

      if (user.role === UserRole.PREVENTISTA) {
        const isPreventaActive = activeBusinessId
          ? await this.businessProductsService.isActive(activeBusinessId, BusinessProductType.PREVENTA)
          : false;
        if (!isPreventaActive) {
          throw new ForbiddenException({
            statusCode: 403,
            error: 'Forbidden',
            code: 'PREVENTA_INACTIVE',
            message: 'El módulo de preventa no está activo en este negocio. Hablá con tu encargado.',
          });
        }

        if (isMobileRefresh && activeBusinessId) {
          await resolveAuthorizedMobileDevice(this.prisma, {
            activeBusinessId,
            deviceId: refreshDeviceId || null,
            deviceSecret: refreshDeviceSecret || null,
            platform: refreshPlatform,
            expectedScope: 'PREVENTA',
          });
        }
      } else if (
        isMobileRefresh &&
        activeBusinessId &&
        user.role !== UserRole.SUPERADMIN &&
        user.role !== UserRole.REPARTIDOR &&
        refreshDeviceId &&
        refreshDeviceSecret
      ) {
        await resolveAuthorizedMobileDevice(this.prisma, {
          activeBusinessId,
          deviceId: refreshDeviceId,
          deviceSecret: refreshDeviceSecret,
          platform: refreshPlatform,
          expectedScope: 'POS',
        });
      }

      let posSub: any = null;
      let trialData: { endsAt: string | null; serverNow: string; remainingSeconds: number | null } | null = null;
      let maxExpiresAt: Date | null = null;

      if (activeBusinessId && user.role !== UserRole.SUPERADMIN && user.role !== UserRole.PREVENTISTA) {
        posSub = await this.prisma.businessProductSubscription.findUnique({
          where: {
            businessId_productType: {
              businessId: activeBusinessId,
              productType: BusinessProductType.POS,
            },
          },
          include: {
            business: { select: { accountType: true } },
          },
        });

        const isNonBillingRefresh = isNonBillingAccountType(posSub?.business?.accountType);
        if (!isNonBillingRefresh && posSub && posSub.trialHours !== null && posSub.trialHours >= 1) {
          const now = new Date();

          if (posSub.trialEndsAt && now >= posSub.trialEndsAt) {
            const coverage = await resolveBusinessCoverage(this.prisma, activeBusinessId, now);
            if (!coverage.isCovered) {
              this.logger.warn(`[refresh] Rechazado por prueba vencida: businessId=${activeBusinessId}, userId=${user.id}`);
              throw new ForbiddenException({
                statusCode: 403,
                error: 'Forbidden',
                code: 'TRIAL_EXPIRED',
                message: 'La prueba de este negocio terminó. Contactá a NEXOL para continuar.',
              });
            }
          }

          if (posSub.trialEndsAt) {
            maxExpiresAt = posSub.trialEndsAt;
          }

          const serverNow = new Date();
          const remainingSeconds = posSub.trialEndsAt
            ? Math.max(0, Math.floor((posSub.trialEndsAt.getTime() - serverNow.getTime()) / 1000))
            : posSub.trialHours * 3600;

          trialData = {
            endsAt: posSub.trialEndsAt ? posSub.trialEndsAt.toISOString() : null,
            serverNow: serverNow.toISOString(),
            remainingSeconds,
          };
        }
      }

      const payload: JwtPayload = {
        sub: user.id,
        email: user.email,
        name: user.name,
        role: refreshAccess.effectiveRole,
        businessId: activeBusinessId || undefined,
        isOrgOwner: refreshAccess.isOrgOwner,
        organizationId: refreshAccess.organizationId,
        phone: user.phone,
        vehicleType: user.vehicleType,
        vehiclePlate: user.vehiclePlate,
        vehicleColor: user.vehicleColor,
        vehiclePhotoUrl: user.vehiclePhotoUrl,
        profilePhotoUrl: user.profilePhotoUrl,
        isAvailable: user.isAvailable,
        profileComplete: user.profileComplete,
        tv: user.tokenVersion ?? 1,
      };

      const tokens = this.generateTokens(payload, maxExpiresAt);

      this.logger.log(`[refresh] OK — userId=${user.id}, businessId=${activeBusinessId}, role=${refreshAccess.effectiveRole}, nuevos tokens generados`);

      let businessData: any = null;
      let salonProfile = 'RESTAURANTE';
      let salonLabels = getSalonLabels('RESTAURANTE');
      if (activeBusinessId) {
        const bRes = await this.buildBusinessData(activeBusinessId, refreshAccess.effectiveRole);
        if (bRes) {
          if (refreshAccess.effectiveRole === UserRole.PREVENTISTA) {
            const { defaultMarkupPct, useListPrice, autoUpdatePriceOnPurchase, ...safeBizData } = bRes.businessData;
            businessData = safeBizData;
          } else {
            businessData = bRes.businessData;
          }
          salonProfile = bRes.salonProfile;
          salonLabels = bRes.salonLabels;
        }
      }

      const [branches, permissions] = await Promise.all([
        this.getUserBranches(user),
        resolveUserPermissions(this.prisma, {
          userId: user.id,
          role: refreshAccess.effectiveRole,
          businessId: activeBusinessId || user.businessId,
          isOrgOwner: refreshAccess.isOrgOwner,
          businessEnabled:
            businessData != null ? Boolean(businessData.userPermissionsEnabled) : undefined,
        }),
      ]);

      return {
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: refreshAccess.effectiveRole,
          businessId: activeBusinessId || user.businessId,
          isOrgOwner: refreshAccess.isOrgOwner,
          organizationId: refreshAccess.organizationId,
          phone: user.phone,
          vehicleType: user.vehicleType,
          vehiclePlate: user.vehiclePlate,
          vehicleColor: user.vehicleColor,
          vehiclePhotoUrl: user.vehiclePhotoUrl,
          profilePhotoUrl: user.profilePhotoUrl,
          isAvailable: user.isAvailable,
          profileComplete: user.profileComplete,
          business: businessData,
          salonProfile,
          salonLabels,
          permissions,
        },
        branches,
        trial: trialData,
      };
    } catch (error) {
      if (error instanceof ForbiddenException || error instanceof UnauthorizedException) {
        throw error;
      }
      this.logger.warn(`[refresh] WARN — token inválido: ${error.message}`);
      throw new UnauthorizedException('Refresh token inválido o expirado');
    }
  }

  /**
   * 398a — Cambiar mi propia contraseña y cerrar las demás sesiones.
   * - Contraseña actual incorrecta devuelve 400 CURRENT_PASSWORD_INVALID (nunca 401).
   * - Sube tokenVersion, guarda passwordChangedAt, audita en password_change_logs
   *   y emite tokens nuevos con el nuevo tv para mantener viva la sesión actual.
   */
  async changePassword(
    actor: JwtPayload,
    dto: ChangePasswordDto,
  ): Promise<TokenResponseDto & { message: string }> {
    if (actor.role === UserRole.WAITER) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'PASSWORD_NOT_APPLICABLE',
        message: 'Tu cuenta inicia sesión con PIN y no tiene contraseña para cambiar.',
      });
    }

    const user = await this.prisma.user.findUnique({
      where: { id: actor.sub },
    });

    if (!user || !user.isActive) {
      throw new UnauthorizedException('Usuario no válido o inactivo');
    }

    if (!user.passwordHash) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'CURRENT_PASSWORD_INVALID',
        message: 'Tu cuenta no tiene una contraseña configurada.',
      });
    }

    const isCurrentValid = await bcrypt.compare(dto.currentPassword, user.passwordHash);
    if (!isCurrentValid) {
      this.logger.warn(`[changePassword] Contraseña actual incorrecta para userId=${user.id}`);
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'CURRENT_PASSWORD_INVALID',
        message: 'La contraseña actual es incorrecta.',
      });
    }

    if (dto.newPassword === dto.currentPassword) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'SAME_PASSWORD',
        message: 'La nueva contraseña debe ser distinta a la actual.',
      });
    }

    const newPasswordHash = await bcrypt.hash(dto.newPassword, 10);
    const now = new Date();

    const [updatedUser] = await this.prisma.$transaction([
      this.prisma.user.update({
        where: { id: user.id },
        data: {
          passwordHash: newPasswordHash,
          tokenVersion: { increment: 1 },
          passwordChangedAt: now,
        },
      }),
      this.prisma.passwordChangeLog.create({
        data: {
          targetUserId: user.id,
          changedByUserId: user.id,
        },
      }),
    ]);

    const activeBusinessId = actor.businessId || updatedUser.businessId || null;
    let access: ResolvedBranchAccess = {
      allowed: true,
      effectiveRole: updatedUser.role,
      isOrgOwner: false,
      organizationId: null,
    };

    if (activeBusinessId) {
      const resolved = await this.resolveBranchAccess(updatedUser, activeBusinessId);
      if (resolved.allowed) {
        access = resolved;
      }
    }

    let trialData: { endsAt: string | null; serverNow: string; remainingSeconds: number | null } | null = null;
    let maxExpiresAt: Date | null = null;

    if (activeBusinessId && updatedUser.role !== UserRole.SUPERADMIN && updatedUser.role !== UserRole.PREVENTISTA) {
      const posSub = await this.prisma.businessProductSubscription.findUnique({
        where: {
          businessId_productType: {
            businessId: activeBusinessId,
            productType: BusinessProductType.POS,
          },
        },
        include: {
          business: { select: { accountType: true } },
        },
      });

      const isNonBilling = isNonBillingAccountType(posSub?.business?.accountType);
      if (!isNonBilling && posSub && posSub.trialHours !== null && posSub.trialHours >= 1) {
        if (posSub.trialEndsAt) {
          maxExpiresAt = posSub.trialEndsAt;
        }
        const serverNow = new Date();
        const remainingSeconds = posSub.trialEndsAt
          ? Math.max(0, Math.floor((posSub.trialEndsAt.getTime() - serverNow.getTime()) / 1000))
          : posSub.trialHours * 3600;
        trialData = {
          endsAt: posSub.trialEndsAt ? posSub.trialEndsAt.toISOString() : null,
          serverNow: serverNow.toISOString(),
          remainingSeconds,
        };
      }
    }

    const payload: JwtPayload = {
      sub: updatedUser.id,
      email: updatedUser.email,
      name: updatedUser.name,
      role: access.effectiveRole,
      businessId: activeBusinessId || undefined,
      isOrgOwner: access.isOrgOwner,
      organizationId: access.organizationId,
      phone: updatedUser.phone,
      vehicleType: updatedUser.vehicleType,
      vehiclePlate: updatedUser.vehiclePlate,
      vehicleColor: updatedUser.vehicleColor,
      vehiclePhotoUrl: updatedUser.vehiclePhotoUrl,
      profilePhotoUrl: updatedUser.profilePhotoUrl,
      isAvailable: updatedUser.isAvailable,
      profileComplete: updatedUser.profileComplete,
      tv: updatedUser.tokenVersion,
    };

    const tokens = this.generateTokens(payload, maxExpiresAt);

    let businessData: any = null;
    let salonProfile = 'RESTAURANTE';
    let salonLabels = getSalonLabels('RESTAURANTE');
    if (activeBusinessId) {
      const bRes = await this.buildBusinessData(activeBusinessId, access.effectiveRole);
      if (bRes) {
        if (access.effectiveRole === UserRole.PREVENTISTA) {
          const { defaultMarkupPct, useListPrice, autoUpdatePriceOnPurchase, ...safeBizData } = bRes.businessData;
          businessData = safeBizData;
        } else {
          businessData = bRes.businessData;
        }
        salonProfile = bRes.salonProfile;
        salonLabels = bRes.salonLabels;
      }
    }

    const [branches, permissions] = await Promise.all([
      this.getUserBranches(updatedUser),
      resolveUserPermissions(this.prisma, {
        userId: updatedUser.id,
        role: access.effectiveRole,
        businessId: activeBusinessId || updatedUser.businessId,
        isOrgOwner: access.isOrgOwner,
        businessEnabled:
          businessData != null ? Boolean(businessData.userPermissionsEnabled) : undefined,
      }),
    ]);

    this.logger.log(
      `[changePassword] OK userId=${updatedUser.id} tokenVersion=${updatedUser.tokenVersion}`,
    );

    return {
      message: 'Contraseña actualizada correctamente.',
      accessToken: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      user: {
        id: updatedUser.id,
        name: updatedUser.name,
        email: updatedUser.email,
        role: access.effectiveRole,
        businessId: activeBusinessId || updatedUser.businessId,
        isOrgOwner: access.isOrgOwner,
        organizationId: access.organizationId,
        phone: updatedUser.phone,
        vehicleType: updatedUser.vehicleType,
        vehiclePlate: updatedUser.vehiclePlate,
        vehicleColor: updatedUser.vehicleColor,
        vehiclePhotoUrl: updatedUser.vehiclePhotoUrl,
        profilePhotoUrl: updatedUser.profilePhotoUrl,
        isAvailable: updatedUser.isAvailable,
        profileComplete: updatedUser.profileComplete,
        business: businessData,
        salonProfile,
        salonLabels,
        permissions,
      },
      branches,
      trial: trialData,
    };
  }

  async logout(userId: string) {
    this.logger.log(`[logout] OK — userId=${userId}`);
    return {
      ok: true,
      message: 'Sesión cerrada correctamente.',
    };
  }

  async getProfile(userId: string, activeBusinessId?: string) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        businessId: true,
        vehicleType: true,
        vehiclePlate: true,
        vehicleColor: true,
        vehiclePhotoUrl: true,
        profilePhotoUrl: true,
        isAvailable: true,
        profileComplete: true,
        currentLatitude: true,
        currentLongitude: true,
      },
    });

    if (!user) {
      throw new NotFoundException('Usuario no encontrado');
    }

    let targetBid = user.businessId;
    let profileAccess: ResolvedBranchAccess = {
      allowed: true,
      effectiveRole: user.role,
      isOrgOwner: false,
      organizationId: null,
    };

    if (activeBusinessId) {
      const resolved = await this.resolveBranchAccess(user, activeBusinessId);
      if (resolved.allowed) {
        targetBid = activeBusinessId;
        profileAccess = resolved;
      }
    } else if (targetBid) {
      const resolved = await this.resolveBranchAccess(user, targetBid);
      if (resolved.allowed) {
        profileAccess = resolved;
      }
    }

    let businessData: any = null;
    let salonProfile = 'RESTAURANTE';
    let salonLabels = getSalonLabels('RESTAURANTE');

    if (targetBid) {
      const bRes = await this.buildBusinessData(targetBid, profileAccess.effectiveRole);
      if (bRes) {
        if (profileAccess.effectiveRole === UserRole.PREVENTISTA) {
          const { defaultMarkupPct, useListPrice, autoUpdatePriceOnPurchase, ...safeBizData } = bRes.businessData;
          businessData = safeBizData;
        } else {
          businessData = bRes.businessData;
        }
        salonProfile = bRes.salonProfile;
        salonLabels = bRes.salonLabels;
      }
    }

    const [branches, permissions] = await Promise.all([
      this.getUserBranches(user),
      resolveUserPermissions(this.prisma, {
        userId: user.id,
        role: profileAccess.effectiveRole,
        businessId: targetBid || user.businessId,
        isOrgOwner: profileAccess.isOrgOwner,
        businessEnabled:
          businessData != null ? Boolean(businessData.userPermissionsEnabled) : undefined,
      }),
    ]);

    return {
      ...user,
      role: profileAccess.effectiveRole,
      businessId: targetBid || user.businessId,
      isOrgOwner: profileAccess.isOrgOwner,
      organizationId: profileAccess.organizationId,
      salonProfile,
      salonLabels,
      business: businessData,
      branches,
      permissions,
    };
  }

  private parseDurationToSeconds(duration?: string | null): number {
    if (!duration) return 86400;
    if (/^\d+$/.test(duration)) return parseInt(duration, 10);
    const match = duration.match(/^(\d+)([smhd])$/);
    if (!match) return 86400;
    const val = parseInt(match[1], 10);
    const unit = match[2];
    if (unit === 's') return val;
    if (unit === 'm') return val * 60;
    if (unit === 'h') return val * 3600;
    if (unit === 'd') return val * 86400;
    return 86400;
  }

  private generateTokens(payload: JwtPayload, maxExpiresAt?: Date | null): { accessToken: string; refreshToken: string } {
    let accessExpiresIn: number | string | undefined = undefined;
    let refreshExpiresIn: number | string | undefined = this.configService.get<string>('JWT_REFRESH_EXPIRATION');

    if (maxExpiresAt) {
      const nowMs = Date.now();
      const remainingSec = Math.max(1, Math.floor((maxExpiresAt.getTime() - nowMs) / 1000));

      const defaultAccessExp = this.configService.get<string>('JWT_EXPIRATION') || '1d';
      const defaultAccessSec = this.parseDurationToSeconds(defaultAccessExp);
      accessExpiresIn = Math.min(defaultAccessSec, remainingSec);

      const defaultRefreshExp = this.configService.get<string>('JWT_REFRESH_EXPIRATION') || '7d';
      const defaultRefreshSec = this.parseDurationToSeconds(defaultRefreshExp);
      refreshExpiresIn = Math.min(defaultRefreshSec, remainingSec);
    }

    const accessToken = this.jwtService.sign(payload, accessExpiresIn ? { expiresIn: accessExpiresIn } : undefined);

    const refreshToken = this.jwtService.sign(payload, {
      secret: this.configService.get<string>('JWT_REFRESH_SECRET'),
      expiresIn: refreshExpiresIn,
    });

    return { accessToken, refreshToken };
  }
}

