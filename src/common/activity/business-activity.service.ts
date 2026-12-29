import { Injectable } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';

export const DEFAULT_ACTIVITY_THROTTLE_WINDOW_MS = 5 * 60 * 1000; // 5 minutos
const MAX_CACHE_ENTRIES = 5_000;

const mobileDeviceLastWrite = new Map<string, { ts: number; userId: string | null }>();

/**
 * 458a — Amortiguación en memoria (5 min) para lastSeenAt de dispositivos móviles
 * (usada desde PosGuard sin requerir reconfigurar DI de módulos).
 * Si cambia lastUserId, permite escritura inmediata para mantener atribución fiel.
 */
export function shouldWriteMobileDeviceLastSeen(
  deviceRowId: string,
  userId?: string | null,
  nowMs: number = Date.now(),
  windowMs: number = DEFAULT_ACTIVITY_THROTTLE_WINDOW_MS,
): boolean {
  if (!deviceRowId) return false;
  const normalizedUserId = userId?.trim() || null;
  const prev = mobileDeviceLastWrite.get(deviceRowId);
  if (
    prev !== undefined &&
    prev.userId === normalizedUserId &&
    nowMs - prev.ts < windowMs
  ) {
    return false;
  }

  if (mobileDeviceLastWrite.size >= MAX_CACHE_ENTRIES) {
    const cutoff = nowMs - windowMs * 2;
    for (const [k, v] of mobileDeviceLastWrite.entries()) {
      if (v.ts < cutoff) mobileDeviceLastWrite.delete(k);
    }
    if (mobileDeviceLastWrite.size >= MAX_CACHE_ENTRIES) {
      const toDrop = Math.floor(MAX_CACHE_ENTRIES * 0.25);
      let dropped = 0;
      for (const k of mobileDeviceLastWrite.keys()) {
        mobileDeviceLastWrite.delete(k);
        if (++dropped >= toDrop) break;
      }
    }
  }

  mobileDeviceLastWrite.set(deviceRowId, { ts: nowMs, userId: normalizedUserId });
  return true;
}

/**
 * 383b — Registro liviano de actividad por negocio y equipo DESKTOP con amortiguación en memoria.
 * lastActivityAt = última conexión autenticada, no última acción del usuario.
 * Todas las escrituras usan SQL directo ($executeRaw) para NO alterar columnas updatedAt.
 */
@Injectable()
export class BusinessActivityService {
  private readonly businessLastWrite = new Map<string, number>();
  private readonly deviceLastWrite = new Map<string, number>();
  private windowMs = DEFAULT_ACTIVITY_THROTTLE_WINDOW_MS;

  constructor(private readonly prisma: PrismaService) {}

  setWindowMsForTest(ms: number) {
    this.windowMs = ms;
  }

  private pruneIfNeeded(map: Map<string, number>, nowMs: number) {
    if (map.size < MAX_CACHE_ENTRIES) return;
    const expiryCutoff = nowMs - this.windowMs * 2;
    for (const [key, ts] of map.entries()) {
      if (ts < expiryCutoff) {
        map.delete(key);
      }
    }
    // Si aún supera el tope, eliminar las entradas más antiguas (orden de inserción)
    if (map.size >= MAX_CACHE_ENTRIES) {
      const toDrop = Math.floor(MAX_CACHE_ENTRIES * 0.25);
      let dropped = 0;
      for (const key of map.keys()) {
        map.delete(key);
        dropped++;
        if (dropped >= toDrop) break;
      }
    }
  }

  /**
   * Actualiza businesses.lastActivityAt con ventana en memoria de 5 minutos (fire-and-forget).
   * Devuelve true si disparó una escritura, false si se omitió por estar dentro de la ventana.
   */
  touchBusinessActivity(businessId: string, nowMs: number = Date.now()): boolean {
    if (!businessId) return false;
    const prev = this.businessLastWrite.get(businessId);
    if (prev !== undefined && nowMs - prev < this.windowMs) {
      return false;
    }

    this.pruneIfNeeded(this.businessLastWrite, nowMs);
    this.businessLastWrite.set(businessId, nowMs);

    const nowIso = new Date(nowMs).toISOString();
    // SQL directo en UTC explícito: solo actualiza lastActivityAt, sin tocar updatedAt ni depender del TZ de la sesión PG
    void this.prisma
      .$executeRaw`UPDATE "businesses" SET "lastActivityAt" = (CAST(${nowIso} AS TIMESTAMPTZ) AT TIME ZONE 'UTC') WHERE "id" = ${businessId}`
      .catch(() => {});

    return true;
  }

  /**
   * Actualiza lastSeenAt y appVersion de un dispositivo DESKTOP ya registrado y ACTIVE,
   * con ventana de 5 minutos por (businessId, deviceId). Nunca crea dispositivos, nunca
   * consume cupo, nunca cambia status ni toca pos_devices.updatedAt.
   */
  touchDesktopDevice(
    params: {
      businessId: string;
      deviceId: string;
      appVersion?: string | null;
      userId?: string | null;
    },
    nowMs: number = Date.now(),
  ): boolean {
    const businessId = params.businessId?.trim();
    const deviceId = params.deviceId?.trim();
    if (!businessId || !deviceId) return false;

    const key = `${businessId}:${deviceId}`;
    const prev = this.deviceLastWrite.get(key);
    if (prev !== undefined && nowMs - prev < this.windowMs) {
      return false;
    }

    this.pruneIfNeeded(this.deviceLastWrite, nowMs);
    this.deviceLastWrite.set(key, nowMs);

    const nowIso = new Date(nowMs).toISOString();
    const cleanVersion = params.appVersion?.trim().slice(0, 50) || null;
    const cleanUserId = params.userId?.trim().slice(0, 100) || null;

    // SQL directo en UTC explícito: actualiza solo equipos DESKTOP existentes y ACTIVE, sin tocar updatedAt
    if (cleanVersion) {
      void this.prisma
        .$executeRaw`
          UPDATE "pos_devices"
          SET "lastSeenAt" = (CAST(${nowIso} AS TIMESTAMPTZ) AT TIME ZONE 'UTC'),
              "appVersion" = ${cleanVersion},
              "lastUserId" = COALESCE(${cleanUserId}, "lastUserId")
          WHERE "businessId" = ${businessId}
            AND "deviceId" = ${deviceId}
            AND "category" = 'DESKTOP'
            AND "status" = 'ACTIVE'
        `
        .catch(() => {});
    } else {
      void this.prisma
        .$executeRaw`
          UPDATE "pos_devices"
          SET "lastSeenAt" = (CAST(${nowIso} AS TIMESTAMPTZ) AT TIME ZONE 'UTC'),
              "lastUserId" = COALESCE(${cleanUserId}, "lastUserId")
          WHERE "businessId" = ${businessId}
            AND "deviceId" = ${deviceId}
            AND "category" = 'DESKTOP'
            AND "status" = 'ACTIVE'
        `
        .catch(() => {});
    }

    return true;
  }

  /**
   * Actualiza users.lastLoginAt mediante SQL directo en UTC explícito (sin tocar updatedAt).
   */
  async recordUserLogin(userId: string): Promise<void> {
    if (!userId) return;
    const nowIso = new Date().toISOString();
    await this.prisma
      .$executeRaw`UPDATE "users" SET "lastLoginAt" = (CAST(${nowIso} AS TIMESTAMPTZ) AT TIME ZONE 'UTC') WHERE "id" = ${userId}`
      .catch(() => {});
  }
}
