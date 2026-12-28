import { Prisma } from '@prisma/client';

/**
 * 405a — Determina si una petición proviene de la web únicamente por X-Client-Platform.
 * Si falta la cabecera o corresponde a desktop/mobile, devuelve false para mantener
 * compatibilidad con desktops viejos que no siempre envían la cabecera.
 */
export function isWebClientPlatform(clientPlatform?: string | null): boolean {
  if (!clientPlatform) return false;
  return clientPlatform.trim().toLowerCase().startsWith('web');
}

/**
 * 405a (Corrección #6) — Filtro Prisma para cajas NO web (DESKTOP / MOBILE / filas legadas con NULL).
 * En SQL, `registerSource <> 'WEB'` excluye filas NULL; el OR garantiza que ningún desktop
 * con filas viejas pierda su caja abierta.
 */
export const NON_WEB_REGISTER_SOURCE_WHERE: Prisma.CashRegisterWhereInput = {
  OR: [{ registerSource: null }, { registerSource: { not: 'WEB' } }],
};

/**
 * 405a — Regla unificada de habilitación de cobro web por suscripción POS.
 * - `webBillingEnabled === false` o `webAdminEnabled === false` -> bloqueado.
 * - `maxWebDevices <= 0` -> bloqueado (no bloquea el panel admin, solo el cobro web).
 * - `maxWebDevices === null` o `maxWebDevices >= 1` -> permitido sin límite de navegadores.
 */
export function isWebBillingAllowedForSub(
  posSub:
    | {
        webBillingEnabled?: boolean | null;
        webAdminEnabled?: boolean | null;
        maxWebDevices?: number | null;
      }
    | null
    | undefined,
  isPosSubActive: boolean,
): boolean {
  if (!posSub || !isPosSubActive) return false;
  if (!posSub.webBillingEnabled) return false;
  if (posSub.webAdminEnabled === false) return false;
  if (
    posSub.maxWebDevices !== null &&
    posSub.maxWebDevices !== undefined &&
    posSub.maxWebDevices <= 0
  ) {
    return false;
  }
  return true;
}

export const STALE_CASH_REGISTER_HOURS = 24;
export const STALE_CASH_REGISTER_MS = STALE_CASH_REGISTER_HOURS * 60 * 60 * 1000;

/**
 * 449a (#4) — Regla única de antigüedad de un turno abierto (compartida entre API de caja y avisos push):
 * - `openHours`: horas completas abierto (entero hacia abajo, >= 0).
 * - `isStale`: true cuando lleva estrictamente más de 24 horas abierto.
 * Para turnos cerrados devuelve `{ openHours: 0, isStale: false }`.
 */
export function computeCashRegisterStaleInfo(
  openedAt: Date | string | null | undefined,
  options?: {
    status?: string | null;
    closedAt?: Date | string | null;
    now?: Date;
  },
): { openHours: number; isStale: boolean } {
  const isClosed = options?.status === 'CLOSED' || Boolean(options?.closedAt);
  if (isClosed || !openedAt) {
    return { openHours: 0, isStale: false };
  }
  const openedDate = openedAt instanceof Date ? openedAt : new Date(openedAt);
  if (Number.isNaN(openedDate.getTime())) {
    return { openHours: 0, isStale: false };
  }
  const nowMs = (options?.now ?? new Date()).getTime();
  const elapsedMs = Math.max(0, nowMs - openedDate.getTime());
  return {
    openHours: Math.floor(elapsedMs / (60 * 60 * 1000)),
    isStale: elapsedMs > STALE_CASH_REGISTER_MS,
  };
}
