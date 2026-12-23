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
