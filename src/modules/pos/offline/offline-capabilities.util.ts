import {
  INTERNAL_BARCODE_PREFIX,
  isValidEan13,
} from '../products/barcode.util';

export interface OfflineCapabilities {
  openShift: boolean;
  closeShift: boolean;
  void: boolean;
  return: boolean;
  cashMovements: boolean;
  createProduct: boolean;
  editProduct: boolean;
  purchases: boolean;
  createCustomer: boolean;
  editCustomer: boolean;
  creditSales: boolean;
  creditPayments: boolean;
  expenses: boolean;
}

export const DEFAULT_OFFLINE_CAPABILITIES: OfflineCapabilities = {
  openShift: true,
  closeShift: true,
  void: true,
  return: true,
  cashMovements: true,
  createProduct: false,
  editProduct: false,
  purchases: false,
  createCustomer: false,
  editCustomer: false,
  creditSales: false,
  creditPayments: false,
  expenses: false,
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
    createProduct: raw.createProduct !== undefined ? Boolean(raw.createProduct) : false,
    editProduct: raw.editProduct !== undefined ? Boolean(raw.editProduct) : false,
    purchases: raw.purchases !== undefined ? Boolean(raw.purchases) : false,
    createCustomer: raw.createCustomer !== undefined ? Boolean(raw.createCustomer) : false,
    editCustomer: raw.editCustomer !== undefined ? Boolean(raw.editCustomer) : false,
    creditSales: raw.creditSales !== undefined ? Boolean(raw.creditSales) : false,
    creditPayments: raw.creditPayments !== undefined ? Boolean(raw.creditPayments) : false,
    expenses: raw.expenses !== undefined ? Boolean(raw.expenses) : false,
  };
}

export function parseInternalEan13Sequence(
  raw?: string | null,
):
  | { isInternal: false }
  | { isInternal: true; valid: false }
  | { isInternal: true; valid: true; sequence: bigint } {
  if (!raw || typeof raw !== 'string') return { isInternal: false };
  const trimmed = raw.trim();
  if (!/^\d{13}$/.test(trimmed) || !trimmed.startsWith(INTERNAL_BARCODE_PREFIX)) {
    return { isInternal: false };
  }
  if (!isValidEan13(trimmed)) {
    return { isInternal: true, valid: false };
  }
  const seqStr = trimmed.slice(INTERNAL_BARCODE_PREFIX.length, 12);
  const sequence = BigInt(seqStr);
  if (sequence < 1n) {
    return { isInternal: true, valid: false };
  }
  return { isInternal: true, valid: true, sequence };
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
