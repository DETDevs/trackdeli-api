import { ForbiddenException } from '@nestjs/common';
import {
  BusinessProductType,
  PosDeviceStatus,
} from '@prisma/client';
import * as crypto from 'crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { timingSafeHexEqual } from './offline-pin-crypto.util';

export interface ResolvedMobileDevice {
  id: string;
  deviceId: string;
  pairedBusinessId: string;
  activeBusinessId: string;
  platform: string;
  name: string | null;
  isCrossBranch: boolean;
}

export interface ResolveMobileDeviceInput {
  activeBusinessId: string;
  deviceId: string | null | undefined;
  deviceSecret: string | null | undefined;
  platform: string;
  /** Si el llamador ya leyó `maxMobileDevices` de la suscripción POS, pasarlo para evitar consulta duplicada. */
  maxMobileDevices?: number | null;
}

const NOT_PAIRED_MESSAGE =
  'Este teléfono no está vinculado a tu negocio. Pedile al encargado un código de vinculación.';

const MOBILE_APP_DISABLED_MESSAGE =
  'La app móvil no está activa para este negocio. Contactá a NEXOL.';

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

/**
 * 413c — Valida y resuelve un teléfono vinculado en la sucursal activa o en otra sucursal
 * del MISMO grupo (`organizationId`), siguiendo el patrón del 341d para desktop:
 * - La sucursal activa debe tener la app móvil habilitada (`maxMobileDevices > 0`).
 *   Si no la tiene, responde `403 MOBILE_APP_NOT_ENABLED` (distinto de `MOBILE_DEVICE_NOT_PAIRED`
 *   para que la app no se desvincule).
 * - Si el teléfono está `REVOKED` en cualquier sucursal del grupo -> `403 MOBILE_DEVICE_NOT_PAIRED`.
 * - Si existen vinculaciones activas del mismo `deviceId` en varias sucursales del grupo,
 *   elige la que coincida con el secreto recibido (priorizando la sucursal activa, luego `firstSeenAt ASC`).
 * - Nunca cruza grupos, nunca crea filas en destino ni consume cupo.
 * - Un negocio sin grupo (`organizationId == null`) se comporta exactamente igual que antes.
 */
export async function resolveAuthorizedMobileDevice(
  prisma: PrismaService,
  input: ResolveMobileDeviceInput,
): Promise<ResolvedMobileDevice> {
  const cleanDeviceId = (input.deviceId || '').trim();
  const cleanDeviceSecret = (input.deviceSecret || '').trim();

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

  if (!cleanDeviceId || !cleanDeviceSecret) {
    throwNotPaired();
  }

  const providedSecretHash = crypto
    .createHash('sha256')
    .update(cleanDeviceSecret)
    .digest('hex');

  const activeBiz = await prisma.business.findUnique({
    where: { id: input.activeBusinessId },
    select: { id: true, organizationId: true },
  });

  if (!activeBiz) {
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

    return {
      id: localDevice.id,
      deviceId: localDevice.deviceId,
      pairedBusinessId: localDevice.businessId,
      activeBusinessId: input.activeBusinessId,
      platform: localDevice.platform || input.platform,
      name: localDevice.name,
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
      secretHash: true,
      firstSeenAt: true,
      createdAt: true,
    },
    orderBy: [{ firstSeenAt: 'asc' }, { createdAt: 'asc' }],
  });

  if (groupDevices.some((d) => d.status === PosDeviceStatus.REVOKED)) {
    throwNotPaired();
  }

  // Elegir la vinculación activa que coincida con el secreto recibido
  // (priorizando la sucursal activa si existiera, luego firstSeenAt ASC).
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

  return {
    id: matched.id,
    deviceId: matched.deviceId,
    pairedBusinessId: matched.businessId,
    activeBusinessId: input.activeBusinessId,
    platform: matched.platform || input.platform,
    name: matched.name,
    isCrossBranch: matched.businessId !== input.activeBusinessId,
  };
}
