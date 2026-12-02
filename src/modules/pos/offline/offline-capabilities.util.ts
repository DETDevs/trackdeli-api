export interface OfflineCapabilities {
  openShift: boolean;
  closeShift: boolean;
  void: boolean;
  return: boolean;
  cashMovements: boolean;
}

export const DEFAULT_OFFLINE_CAPABILITIES: OfflineCapabilities = {
  openShift: true,
  closeShift: true,
  void: true,
  return: true,
  cashMovements: true,
};

export function normalizeOfflineCapabilities(raw?: any): OfflineCapabilities {
  if (!raw || typeof raw !== 'object') {
    return { ...DEFAULT_OFFLINE_CAPABILITIES };
  }
  return {
    openShift: raw.openShift !== undefined ? Boolean(raw.openShift) : true,
    closeShift: raw.closeShift !== undefined ? Boolean(raw.closeShift) : true,
    void: raw.void !== undefined ? Boolean(raw.void) : true,
    return: raw.return !== undefined ? Boolean(raw.return) : true,
    cashMovements: raw.cashMovements !== undefined ? Boolean(raw.cashMovements) : true,
  };
}

export function formatOfflineInvoiceNumber(prefix: string, seq: number): string {
  const cleanPrefix = String(prefix || 'C1').trim().toUpperCase();
  const safeSeq = Math.max(1, Math.floor(Number(seq) || 1));
  return `${cleanPrefix}-${String(safeSeq).padStart(6, '0')}`;
}

export function parseOfflineInvoiceNumber(
  raw?: string | null,
): { prefix: string; seq: number } | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim().toUpperCase();
  const match = /^([A-Z0-9]{1,12})-(\d{1,9})$/.exec(trimmed);
  if (!match) return null;
  const seq = parseInt(match[2], 10);
  if (!Number.isFinite(seq) || seq < 1) return null;
  return { prefix: match[1], seq };
}

export function normalizeSeriesPrefix(raw?: string | null): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = String(raw).trim().toUpperCase();
  if (!trimmed) return null;
  if (!/^[A-Z0-9]{1,12}$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}
