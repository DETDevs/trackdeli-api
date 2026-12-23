import { Injectable } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  PolicyFlagsContext,
  ResolvedUserPermissionsContext,
  resolveUserPermissionsContextFromRow,
  UserModulePermissionRowLike,
} from '../utils/user-permissions.util';

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

/**
 * 400b — Caché en memoria liviana (TTL 30 s) para `ModulePermissionsGuard`.
 * Se invalida de inmediato al cambiar el interruptor del negocio o los permisos de un usuario.
 */
@Injectable()
export class UserPermissionsCacheService {
  private readonly TTL_MS = 30 * 1000;
  private readonly businessEnabledCache = new Map<string, CacheEntry<boolean>>();
  private readonly policiesCache = new Map<string, CacheEntry<PolicyFlagsContext | null>>();
  private readonly userRowCache = new Map<string, CacheEntry<UserModulePermissionRowLike | null>>();

  constructor(private readonly prisma: PrismaService) {}

  private rowKey(businessId: string, userId: string): string {
    return `${businessId}:${userId}`;
  }

  async isBusinessEnabled(businessId: string): Promise<boolean> {
    const now = Date.now();
    const cached = this.businessEnabledCache.get(businessId);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }

    const biz = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { userPermissionsEnabled: true },
    });
    const enabled = Boolean(biz?.userPermissionsEnabled);
    this.businessEnabledCache.set(businessId, {
      value: enabled,
      expiresAt: now + this.TTL_MS,
    });
    return enabled;
  }

  private async getPoliciesFlags(businessId: string): Promise<PolicyFlagsContext | null> {
    const now = Date.now();
    const cached = this.policiesCache.get(businessId);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }

    const policies = await this.prisma.posPolicies
      .findUnique({
        where: { businessId },
        select: {
          discountsEnabled: true,
          voidsCompletedEnabled: true,
          voidsRequireApproval: true,
          returnsEnabled: true,
          returnsRequireApproval: true,
        },
      })
      .catch(() => null);

    this.policiesCache.set(businessId, {
      value: policies,
      expiresAt: now + this.TTL_MS,
    });
    return policies;
  }

  private async getUserRow(
    businessId: string,
    userId: string,
  ): Promise<UserModulePermissionRowLike | null> {
    const now = Date.now();
    const key = this.rowKey(businessId, userId);
    const cached = this.userRowCache.get(key);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }

    const row = await this.prisma.userModulePermission.findUnique({
      where: {
        userId_businessId: {
          userId,
          businessId,
        },
      },
      select: {
        userId: true,
        businessId: true,
        moduleOverrides: true,
        flagOverrides: true,
        permissionsVersion: true,
      },
    });

    this.userRowCache.set(key, {
      value: row,
      expiresAt: now + this.TTL_MS,
    });
    return row;
  }

  async resolveForRequest(params: {
    businessId: string;
    userId: string;
    role: UserRole;
    isOrgOwner?: boolean;
  }): Promise<ResolvedUserPermissionsContext> {
    const { businessId, userId, role, isOrgOwner = false } = params;
    const enabled = await this.isBusinessEnabled(businessId);
    if (!enabled) {
      return resolveUserPermissionsContextFromRow({
        role,
        isOrgOwner,
        businessEnabled: false,
        row: null,
        policies: null,
      });
    }

    const [row, policies] = await Promise.all([
      this.getUserRow(businessId, userId),
      this.getPoliciesFlags(businessId),
    ]);

    return resolveUserPermissionsContextFromRow({
      role,
      isOrgOwner,
      businessEnabled: true,
      row,
      policies,
    });
  }

  invalidateBusiness(businessId: string): void {
    this.businessEnabledCache.delete(businessId);
    this.policiesCache.delete(businessId);
    const prefix = `${businessId}:`;
    for (const key of this.userRowCache.keys()) {
      if (key.startsWith(prefix)) {
        this.userRowCache.delete(key);
      }
    }
  }

  invalidatePolicies(businessId: string): void {
    this.policiesCache.delete(businessId);
  }

  invalidateUser(businessId: string, userId: string): void {
    this.userRowCache.delete(this.rowKey(businessId, userId));
  }
}
