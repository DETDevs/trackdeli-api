import { ForbiddenException } from '@nestjs/common';
import {
  BusinessProductType,
  PosDeviceStatus,
} from '@prisma/client';
import * as crypto from 'crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { timingSafeHexEqual } from './offline-pin-crypto.util';

export const MOBILE_DEVICE_SCOPES = ['POS', 'PREVENTA'] as const;
export type MobileDeviceScope = (typeof MOBILE_DEVICE_SCOPES)[number];

export function normalizeMobileDeviceScope(
  raw?: string | null,
): MobileDeviceScope {
  return String(raw || '').trim().toUpperCase() === 'PREVENTA'
    ? 'PREVENTA'
    : 'POS';
}

export interface ResolvedMobileDevice {
  id: string;
  deviceId: string;
  pairedBusinessId: string;
  activeBusinessId: string;
  platform: string;
  name: string | null;
  deviceScope: MobileDeviceScope;
  isCrossBranch: boolean;
}

export interface ResolveMobileDeviceInput {
  activeBusinessId: string;
  deviceId: string | null | undefined;
  deviceSecret: string | null | undefined;
  platform: string;
  /** Si el llamador ya leyó `maxMobileDevices` de la suscripción POS, pasarlo para evitar consulta duplicada. */
  maxMobileDevices?: number | null;
  /** 469a: Tipo de teléfono esperado según el rol ('POS' por defecto; 'PREVENTA' para PREVENTISTA). */
  expectedScope?: MobileDeviceScope;
}

const NOT_PAIRED_MESSAGE =
  'Este teléfono no está vinculado a tu negocio. Pedile al encargado un código de vinculación.';

const MOBILE_APP_DISABLED_MESSAGE =
  'La app móvil no está activa para este negocio. Contactá a NEXOL.';

const PREVENTA_ONLY_DEVICE_MESSAGE =
  'Este teléfono está vinculado solo para vendedores de preventa. Para entrar con tu usuario, vinculalo con un código de POS.';

const REQUIRES_PREVENTA_DEVICE_MESSAGE =
  'Este teléfono está vinculado para POS. Para entrar como vendedor de preventa, pedile a tu encargado un código de vendedor.';

function throwNotPaired(): never {
  throw new ForbiddenException({
    statusCode: 403,
    error: 'Forbidden',
    code: 'MOBILE_DEVICE_NOT_PAIRED',
    message: NOT_PAIRED_MESSAGE,
  });
}

function throwMobileAppNotEnabled(): never {
  throw new ForbiddenException({
    statusCode: 403,
    error: 'Forbidden',
    code: 'MOBILE_APP_NOT_ENABLED',
    message: MOBILE_APP_DISABLED_MESSAGE,
  });
}

function throwPreventaOnlyDevice(): never {
  throw new ForbiddenException({
    statusCode: 403,
    error: 'Forbidden',
    code: 'MOBILE_DEVICE_PREVENTA_ONLY',
    message: PREVENTA_ONLY_DEVICE_MESSAGE,
  });
}

function throwRequiresPreventaDevice(): never {
  throw new ForbiddenException({
    statusCode: 403,
    error: 'Forbidden',
    code: 'PREVENTA_REQUIRES_PREVENTA_DEVICE',
    message: REQUIRES_PREVENTA_DEVICE_MESSAGE,
  });
}

/**
 * 413c / 469a — Valida y resuelve un teléfono vinculado:
 * - expectedScope = 'PREVENTA' (PREVENTISTA):
 *   - No exige `maxMobileDevices > 0` (su cupo es `maxRouteSellers` de PREVENTA).
 *   - Busca en la sucursal activa (`businessId`, `deviceId`, `category = 'MOBILE'`).
 *   - Si no existe, está `REVOKED` o el secreto no coincide -> `403 MOBILE_DEVICE_NOT_PAIRED`.
 *   - Si el teléfono activo pertenece a `deviceScope = 'POS'` -> `403 PREVENTA_REQUIRES_PREVENTA_DEVICE`.
 * - expectedScope = 'POS' (roles POS):
 *   - Si el teléfono activo en el negocio/grupo con ese secreto tiene `deviceScope = 'PREVENTA'` ->
 *     `403 MOBILE_DEVICE_PREVENTA_ONLY` (incluso si `maxMobileDevices = 0`, para dar mensaje claro).
 *   - La sucursal activa debe tener `maxMobileDevices > 0` (`403 MOBILE_APP_NOT_ENABLED`).
 *   - Soporta sucursales del mismo grupo (`organizationId`) como en #413c, sin cruzar scopes.
 */
export async function resolveAuthorizedMobileDevice(
  prisma: PrismaService,
  input: ResolveMobileDeviceInput,
): Promise<ResolvedMobileDevice> {
  const expectedScope: MobileDeviceScope = input.expectedScope || 'POS';
  const cleanDeviceId = (input.deviceId || '').trim();
  const cleanDeviceSecret = (input.deviceSecret || '').trim();

  // ── Flujo PREVENTA (PREVENTISTA) ───────────────────────────────────────────
  if (expectedScope === 'PREVENTA') {
    if (!cleanDeviceId || !cleanDeviceSecret) {
      throwNotPaired();
    }

    const providedSecretHash = crypto
      .createHash('sha256')
      .update(cleanDeviceSecret)
      .digest('hex');

    const localDevice = await prisma.posDevice.findFirst({
      where: {
        businessId: input.activeBusinessId,
        deviceId: cleanDeviceId,
        category: 'MOBILE',
      },
      select: {
        id: true,
        deviceId: true,
        businessId: true,
        platform: true,
        name: true,
        status: true,
        deviceScope: true,
        secretHash: true,
      },
    });

    if (
      !localDevice ||
      localDevice.status !== PosDeviceStatus.ACTIVE ||
      !localDevice.secretHash ||
      !timingSafeHexEqual(providedSecretHash, localDevice.secretHash)
    ) {
      throwNotPaired();
    }

    const actualScope = normalizeMobileDeviceScope(localDevice.deviceScope);
    if (actualScope !== 'PREVENTA') {
      throwRequiresPreventaDevice();
    }

    return {
      id: localDevice.id,
      deviceId: localDevice.deviceId,
      pairedBusinessId: localDevice.businessId,
      activeBusinessId: input.activeBusinessId,
      platform: localDevice.platform || input.platform,
      name: localDevice.name,
      deviceScope: 'PREVENTA',
      isCrossBranch: false,
    };
  }

  // ── Flujo POS (CAJERO, ENCARGADO, VENDEDOR, WAITER, etc.) ──────────────────
  const providedSecretHash = cleanDeviceSecret
    ? crypto.createHash('sha256').update(cleanDeviceSecret).digest('hex')
    : null;

  const activeBiz = await prisma.business.findUnique({
    where: { id: input.activeBusinessId },
    select: { id: true, organizationId: true },
  });

  if (!activeBiz) {
    throwNotPaired();
  }

  // Detectar primero si un rol POS intenta entrar desde un teléfono vinculado solo para PREVENTA
  // (incluso cuando maxMobileDevices = 0 en ese negocio, para responder MOBILE_DEVICE_PREVENTA_ONLY).
  if (cleanDeviceId && providedSecretHash) {
    const scopeCheckDevices = activeBiz.organizationId
      ? await prisma.posDevice.findMany({
          where: {
            deviceId: cleanDeviceId,
            category: 'MOBILE',
            status: PosDeviceStatus.ACTIVE,
            business: { organizationId: activeBiz.organizationId },
          },
          select: {
            businessId: true,
            deviceScope: true,
            secretHash: true,
          },
        })
      : await prisma.posDevice.findMany({
          where: {
            businessId: input.activeBusinessId,
            deviceId: cleanDeviceId,
            category: 'MOBILE',
            status: PosDeviceStatus.ACTIVE,
          },
          select: {
            businessId: true,
            deviceScope: true,
            secretHash: true,
          },
        });

    const matchingBySecret = scopeCheckDevices.filter(
      (d) => Boolean(d.secretHash) && timingSafeHexEqual(providedSecretHash, d.secretHash!),
    );
    const matchedForCheck =
      matchingBySecret.find((d) => d.businessId === input.activeBusinessId) ||
      matchingBySecret[0];
    if (
      matchedForCheck &&
      normalizeMobileDeviceScope(matchedForCheck.deviceScope) === 'PREVENTA'
    ) {
      throwPreventaOnlyDevice();
    }
  }

  let maxMobileDevices = input.maxMobileDevices;
  if (maxMobileDevices === undefined) {
    const posSub = await prisma.businessProductSubscription.findUnique({
      where: {
        businessId_productType: {
          businessId: input.activeBusinessId,
          productType: BusinessProductType.POS,
        },
      },
      select: { maxMobileDevices: true },
    });
    maxMobileDevices = posSub?.maxMobileDevices ?? 0;
  }

  if ((maxMobileDevices ?? 0) <= 0) {
    throwMobileAppNotEnabled();
  }

  if (!cleanDeviceId || !providedSecretHash) {
    throwNotPaired();
  }

  // Negocio sin grupo: comportamiento idéntico al original (búsqueda estrictamente local)
  if (!activeBiz.organizationId) {
    const localDevice = await prisma.posDevice.findFirst({
      where: {
        businessId: input.activeBusinessId,
        deviceId: cleanDeviceId,
        category: 'MOBILE',
      },
      select: {
        id: true,
        deviceId: true,
        businessId: true,
        platform: true,
        name: true,
        status: true,
        deviceScope: true,
        secretHash: true,
      },
    });

    if (
      !localDevice ||
      localDevice.status !== PosDeviceStatus.ACTIVE ||
      !localDevice.secretHash ||
      !timingSafeHexEqual(providedSecretHash, localDevice.secretHash)
    ) {
      throwNotPaired();
    }

    const actualScope = normalizeMobileDeviceScope(localDevice.deviceScope);
    if (actualScope !== 'POS') {
      throwPreventaOnlyDevice();
    }

    return {
      id: localDevice.id,
      deviceId: localDevice.deviceId,
      pairedBusinessId: localDevice.businessId,
      activeBusinessId: input.activeBusinessId,
      platform: localDevice.platform || input.platform,
      name: localDevice.name,
      deviceScope: 'POS',
      isCrossBranch: false,
    };
  }

  // Negocio con grupo: revocado en cualquier sucursal del grupo -> rechazado
  const groupDevices = await prisma.posDevice.findMany({
    where: {
      deviceId: cleanDeviceId,
      category: 'MOBILE',
      business: { organizationId: activeBiz.organizationId },
    },
    select: {
      id: true,
      deviceId: true,
      businessId: true,
      platform: true,
      name: true,
      status: true,
      deviceScope: true,
      secretHash: true,
      firstSeenAt: true,
      createdAt: true,
    },
    orderBy: [{ firstSeenAt: 'asc' }, { createdAt: 'asc' }],
  });

  if (groupDevices.some((d) => d.status === PosDeviceStatus.REVOKED)) {
    throwNotPaired();
  }

  const activeMatching = groupDevices.filter(
    (d) =>
      d.status === PosDeviceStatus.ACTIVE &&
      Boolean(d.secretHash) &&
      timingSafeHexEqual(providedSecretHash, d.secretHash!),
  );

  if (activeMatching.length === 0) {
    throwNotPaired();
  }

  const matched =
    activeMatching.find((d) => d.businessId === input.activeBusinessId) ||
    activeMatching[0];

  if (normalizeMobileDeviceScope(matched.deviceScope) !== 'POS') {
    throwPreventaOnlyDevice();
  }

  return {
    id: matched.id,
    deviceId: matched.deviceId,
    pairedBusinessId: matched.businessId,
    activeBusinessId: input.activeBusinessId,
    platform: matched.platform || input.platform,
    name: matched.name,
    deviceScope: 'POS',
    isCrossBranch: matched.businessId !== input.activeBusinessId,
  };
}
