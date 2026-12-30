import { Injectable, OnModuleInit, Logger } from '@nestjs/common';
import { randomUUID } from 'crypto';
import {
  PrismaClient,
  BusinessProductType,
  BusinessProductStatus,
  BusinessProductAction,
  PosVertical,
  BusinessType,
  ProductFieldDataType,
  MembershipStatus,
  Prisma,
} from '@prisma/client';
import { slugify } from '../common/utils/slug.util';
import { traceContext } from '../common/trace-context';
import { calculateDueDate } from '../modules/superadmin/utils/membership-billing.util';

const DEFAULT_STARTUP_LOCK_TIMEOUT_MS = 60_000;
const MIN_STARTUP_LOCK_TX_TIMEOUT_MS = 180_000;

class StartupAdvisoryLockTimeoutError extends Error {
  constructor(
    public readonly lockId: number,
    public readonly stepName: string,
    public readonly lockTimeoutMs: number,
    cause?: unknown,
  ) {
    const detail = cause instanceof Error ? cause.message : String(cause ?? '');
    super(
      `[PrismaService] Timeout esperando candado de arranque [lockId=${lockId}] en ${stepName} tras ${lockTimeoutMs}ms (55P03)${detail ? `: ${detail}` : ''}`,
    );
    this.name = 'StartupAdvisoryLockTimeoutError';
  }
}

@Injectable()
export class PrismaService extends PrismaClient implements OnModuleInit {
  private readonly logger = new Logger(PrismaService.name);

  constructor() {
    let dbUrl = process.env.DATABASE_URL;
    if (dbUrl && !dbUrl.includes('connection_limit')) {
      const sep = dbUrl.includes('?') ? '&' : '?';
      dbUrl = `${dbUrl}${sep}connection_limit=25&pool_timeout=10`;
    }

    super({
      datasources: dbUrl ? { db: { url: dbUrl } } : undefined,
      log: [
        { emit: 'event', level: 'query' },
        { emit: 'event', level: 'info' },
        { emit: 'event', level: 'warn' },
        { emit: 'event', level: 'error' },
      ],
    });
  }

  async onModuleInit() {
    (Prisma.Decimal.prototype as any).toJSON = function () {
      return this.toNumber();
    };
    await this.$connect();

    (this as any).$on('query', (e: any) => {
      const trace = traceContext.getStore();
      if (trace) {
        trace.queryCount++;
        trace.queryTimeMs += e.duration;
      }

      if (e.duration > 200 && process.env.TRACE_ENABLED === 'true') {
        const shortQuery = e.query.length > 200 ? e.query.substring(0, 200) + '...' : e.query;
        this.logger.warn(`[SLOW QUERY] (${e.duration}ms): ${shortQuery}`);
      } else if (e.duration > 500) {
        // Fallback original behavior if trace not enabled
        this.logger.warn(`Query lenta (${e.duration}ms): ${e.query}`);
      }
    });

    (this as any).$on('error', (e: any) => {
      this.logger.error(`Prisma Error: ${e.message}`);
    });

    try {
      await this.ensureSchemaSynced();
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) {
        this.logger.error(
          `[PrismaService] Arranque abortado por lock_timeout [lockId=${err.lockId}] en ${err.stepName}. Terminando proceso (exit 1) para conservar la versión anterior.`,
        );
        await this.$disconnect().catch(() => {});
        process.exit(1);
      }
      throw err;
    }
  }

  private resolveStartupLockTimeoutMs(overrideMs?: number): number {
    if (overrideMs !== undefined && Number.isFinite(overrideMs) && overrideMs >= 500) {
      return Math.floor(overrideMs);
    }
    const rawEnv = process.env.STARTUP_LOCK_TIMEOUT_MS;
    if (rawEnv && rawEnv.trim()) {
      const parsed = parseInt(rawEnv.trim(), 10);
      if (Number.isFinite(parsed) && parsed >= 500) {
        return parsed;
      }
    }
    return DEFAULT_STARTUP_LOCK_TIMEOUT_MS;
  }

  private isPostgresLockTimeoutError(err: any): boolean {
    const pgCode = err?.meta?.code ?? err?.code;
    if (pgCode === '55P03') return true;
    const msg = String(err?.message || '');
    return /55P03|canceling statement due to lock timeout|lock timeout/i.test(msg);
  }

  /**
   * 384a — Ejecuta un paso de arranque bajo pg_advisory_xact_lock dentro de una sola transacción.
   * PostgreSQL libera el candado automáticamente al hacer commit o rollback en la misma conexión,
   * eliminando cualquier fuga de candados en conexiones idle del pool.
   */
  private async withAdvisoryLock<T>(
    lockId: number,
    stepName: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    options: {
      critical?: boolean;
      lockTimeoutMs?: number;
      txTimeoutMs?: number;
    } = {},
  ): Promise<T | undefined> {
    const critical = options.critical ?? true;
    const lockTimeoutMs = this.resolveStartupLockTimeoutMs(options.lockTimeoutMs);
    const txTimeoutMs = Math.max(
      MIN_STARTUP_LOCK_TX_TIMEOUT_MS,
      options.txTimeoutMs ?? MIN_STARTUP_LOCK_TX_TIMEOUT_MS,
      lockTimeoutMs + 30_000,
    );
    const maxWait = Math.max(30_000, lockTimeoutMs);

    try {
      return await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '${lockTimeoutMs}ms'`);
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${lockId})`);
          return await fn(tx);
        },
        { timeout: txTimeoutMs, maxWait },
      );
    } catch (err: any) {
      if (this.isPostgresLockTimeoutError(err)) {
        if (critical) {
          const timeoutErr = new StartupAdvisoryLockTimeoutError(
            lockId,
            stepName,
            lockTimeoutMs,
            err,
          );
          this.logger.error(timeoutErr.message);
          throw timeoutErr;
        }
        this.logger.warn(
          `[PrismaService] ⚠️ Timeout esperando candado de arranque [lockId=${lockId}] en ${stepName} tras ${lockTimeoutMs}ms (55P03); paso no crítico, el arranque continúa.`,
        );
        return undefined;
      }
      throw err;
    }
  }

  /**
   * 466a — Aísla cada paso de esquema del arranque para que un fallo en un paso
   * quede registrado con su nombre y nunca salte los pasos siguientes.
   * Mantiene la política de #384a: StartupAdvisoryLockTimeoutError sigue propagándose.
   */
  private async runStartupSchemaStep(
    stepName: string,
    fn: () => Promise<void>,
  ): Promise<void> {
    try {
      await fn();
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) {
        throw err;
      }
      this.logger.error(
        `[PrismaService] ⚠️ Paso de esquema falló (${stepName}) — los pasos siguientes continuarán: ${err?.message || err}`,
      );
    }
  }

  private async ensureSchemaSynced() {
    try {
      this.logger.log('[PrismaService] Verificando y sincronizando esquema de base de datos...');

      const ddlStatements: { name: string; sql: string }[] = [

        {
          name: 'Enums base (BusinessType, DispatchStatus, CommissionStatus, StatementStatus, OrderStatus.OFERTADO)',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'BusinessType') THEN
              CREATE TYPE "BusinessType" AS ENUM ('NEGOCIO', 'EMPRESA_RIDERS');
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'DispatchStatus') THEN
              CREATE TYPE "DispatchStatus" AS ENUM ('SENT', 'ACCEPTED', 'REJECTED', 'TIMEOUT');
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'CommissionStatus') THEN
              CREATE TYPE "CommissionStatus" AS ENUM ('PENDING', 'INCLUDED', 'PAID');
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'StatementStatus') THEN
              CREATE TYPE "StatementStatus" AS ENUM ('PENDING', 'PARTIAL', 'PAID', 'OVERDUE');
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'AuthProvider') THEN
              CREATE TYPE "AuthProvider" AS ENUM ('EMAIL', 'GOOGLE', 'APPLE');
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_enum WHERE enumlabel = 'OFERTADO' AND enumtypid = (SELECT oid FROM pg_type WHERE typname = 'OrderStatus' LIMIT 1)) THEN
              ALTER TYPE "OrderStatus" ADD VALUE 'OFERTADO';
            END IF;
          END $$;`,
        },

        {
          name: 'Tabla pos_policies',
          sql: `CREATE TABLE IF NOT EXISTS "pos_policies" (
            "businessId" TEXT NOT NULL,
            "returnsEnabled" BOOLEAN NOT NULL DEFAULT true,
            "returnsRequireApproval" BOOLEAN NOT NULL DEFAULT true,
            "returnsMaxDays" INTEGER NOT NULL DEFAULT 30,
            "voidsCompletedEnabled" BOOLEAN NOT NULL DEFAULT true,
            "voidsRequireApproval" BOOLEAN NOT NULL DEFAULT true,
            "discountsEnabled" BOOLEAN NOT NULL DEFAULT true,
            "cashierMaxDiscountPercent" DOUBLE PRECISION NOT NULL DEFAULT 10,
            "priceOverrideEnabled" BOOLEAN NOT NULL DEFAULT false,
            "paymentMethodsEnabled" TEXT NOT NULL DEFAULT 'EFECTIVO,TARJETA,TRANSFERENCIA,CREDITO,OTRO',
            "requireReferenceCard" BOOLEAN NOT NULL DEFAULT true,
            "requireReferenceTransfer" BOOLEAN NOT NULL DEFAULT true,
            "requireReferenceOther" BOOLEAN NOT NULL DEFAULT false,
            "multiCurrencyEnabled" BOOLEAN NOT NULL DEFAULT false,
            "acceptedCurrencies" TEXT NOT NULL DEFAULT 'NIO',
            "blindCashClose" BOOLEAN NOT NULL DEFAULT true,
            "cashDifferenceTolerance" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "cashCloseDiscrepancyPolicy" VARCHAR(20) NOT NULL DEFAULT 'AUTORIZACION',
            "cashCloseTolerance" DECIMAL(12,2) NOT NULL DEFAULT 0,
            "cashCloseMaxRecounts" INTEGER NOT NULL DEFAULT 1,
            "noSaleDrawerOpenAllowed" BOOLEAN NOT NULL DEFAULT true,
            "allowNegativeStock" BOOLEAN NOT NULL DEFAULT false,
            "inventoryAdjustRequireApproval" BOOLEAN NOT NULL DEFAULT true,
            CONSTRAINT "pos_policies_pkey" PRIMARY KEY ("businessId"),
            CONSTRAINT "pos_policies_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Tabla pos_audit_logs',
          sql: `CREATE TABLE IF NOT EXISTS "pos_audit_logs" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "userId" TEXT NOT NULL,
            "userRole" TEXT NOT NULL,
            "action" VARCHAR(100) NOT NULL,
            "entityType" VARCHAR(100),
            "entityId" VARCHAR(100),
            "before" JSONB,
            "after" JSONB,
            "reason" VARCHAR(500),
            "terminalId" VARCHAR(100),
            "ipAddress" VARCHAR(100),
            "approvedById" VARCHAR(100),
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_audit_logs_pkey" PRIMARY KEY ("id")
          );`
        },
        {
          name: 'Indices pos_audit_logs',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'pos_audit_logs_businessId_createdAt_idx') THEN
              CREATE INDEX "pos_audit_logs_businessId_createdAt_idx" ON "pos_audit_logs"("businessId", "createdAt");
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'pos_audit_logs_userId_idx') THEN
              CREATE INDEX "pos_audit_logs_userId_idx" ON "pos_audit_logs"("userId");
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'pos_audit_logs_action_idx') THEN
              CREATE INDEX "pos_audit_logs_action_idx" ON "pos_audit_logs"("action");
            END IF;
          END $$;`
        },
        {
          name: 'Funcion inmutabilidad pos_audit_logs',
          sql: `
            CREATE OR REPLACE FUNCTION prevent_pos_audit_log_modification()
            RETURNS TRIGGER AS $$
            BEGIN
              RAISE EXCEPTION 'Updates and Deletes are not allowed on pos_audit_logs';
            END;
            $$ LANGUAGE plpgsql;
          `,
        },
        {
          name: 'Trigger inmutabilidad pos_audit_logs',
          sql: `
            DO $$ BEGIN
              IF NOT EXISTS (
                SELECT 1 FROM pg_trigger WHERE tgname = 'trg_prevent_pos_audit_log_modification'
              ) THEN
                CREATE TRIGGER trg_prevent_pos_audit_log_modification
                BEFORE UPDATE OR DELETE ON pos_audit_logs
                FOR EACH ROW
                EXECUTE FUNCTION prevent_pos_audit_log_modification();
              END IF;
            END $$;
          `,
        },
        {
          name: 'Tabla pos_approval_tokens',
          sql: `CREATE TABLE IF NOT EXISTS "pos_approval_tokens" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "token" VARCHAR(100) NOT NULL,
            "action" VARCHAR(100) NOT NULL,
            "entityType" VARCHAR(100),
            "entityId" VARCHAR(100),
            "approvedById" TEXT NOT NULL,
            "terminalId" VARCHAR(100),
            "isUsed" BOOLEAN NOT NULL DEFAULT false,
            "expiresAt" TIMESTAMP(3) NOT NULL,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_approval_tokens_pkey" PRIMARY KEY ("id")
          );`
        },
        {
          name: 'Indices pos_approval_tokens',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'pos_approval_tokens_token_key') THEN
              CREATE UNIQUE INDEX "pos_approval_tokens_token_key" ON "pos_approval_tokens"("token");
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'pos_approval_tokens_businessId_token_idx') THEN
              CREATE INDEX "pos_approval_tokens_businessId_token_idx" ON "pos_approval_tokens"("businessId", "token");
            END IF;
          END $$;`
        },
        {
          name: 'Tabla idempotency_keys',
          sql: `CREATE TABLE IF NOT EXISTS "idempotency_keys" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "key" VARCHAR(100) NOT NULL,
            "requestHash" VARCHAR(100) NOT NULL,
            "responseBody" JSONB,
            "statusCode" INTEGER NOT NULL,
            "expiresAt" TIMESTAMP(3) NOT NULL,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "idempotency_keys_pkey" PRIMARY KEY ("id")
          );`
        },
        {
          name: 'Indices idempotency_keys',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'idempotency_keys_businessId_key_key') THEN
              CREATE UNIQUE INDEX "idempotency_keys_businessId_key_key" ON "idempotency_keys"("businessId", "key");
            END IF;
          END $$;`
        },
        {
          name: 'Tabla pos_payments',
          sql: `CREATE TABLE IF NOT EXISTS "pos_payments" (
            "id" TEXT NOT NULL,
            "saleId" TEXT NOT NULL,
            "method" VARCHAR(50) NOT NULL,
            "amount" DOUBLE PRECISION NOT NULL,
            "amountTendered" DOUBLE PRECISION,
            "change" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "reference" VARCHAR(100),
            "currency" VARCHAR(10) NOT NULL DEFAULT 'NIO',
            "exchangeRate" DOUBLE PRECISION NOT NULL DEFAULT 1,
            "amountBase" DOUBLE PRECISION NOT NULL,
            "shiftId" TEXT,
            "createdById" TEXT NOT NULL,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_payments_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_payments_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "pos_sales"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_payments_shiftId_fkey" FOREIGN KEY ("shiftId") REFERENCES "pos_cash_registers"("id") ON DELETE SET NULL ON UPDATE CASCADE,
            CONSTRAINT "pos_payments_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
          );`
        },
        {
          name: 'Indices pos_payments',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'pos_payments_saleId_idx') THEN
              CREATE INDEX "pos_payments_saleId_idx" ON "pos_payments"("saleId");
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'pos_payments_shiftId_idx') THEN
              CREATE INDEX "pos_payments_shiftId_idx" ON "pos_payments"("shiftId");
            END IF;
          END $$;`
        },
        {
          name: 'Tabla pos_exchange_rates',
          sql: `CREATE TABLE IF NOT EXISTS "pos_exchange_rates" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "base" VARCHAR(10) NOT NULL DEFAULT 'NIO',
            "quote" VARCHAR(10) NOT NULL DEFAULT 'USD',
            "rate" NUMERIC(10,4) NOT NULL,
            "source" VARCHAR(20) NOT NULL DEFAULT 'MANUAL',
            "effectiveFrom" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "setById" TEXT,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_exchange_rates_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_exchange_rates_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_exchange_rates_setById_fkey" FOREIGN KEY ("setById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
          )`
        },
        {
          name: 'Indices pos_exchange_rates',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'pos_exchange_rates_businessId_quote_effectiveFrom_idx') THEN
              CREATE INDEX "pos_exchange_rates_businessId_quote_effectiveFrom_idx" ON "pos_exchange_rates"("businessId", "quote", "effectiveFrom");
            END IF;
          END $$;`
        },
        {
          name: 'Columnas 113c en cash registers y movements',
          sql: `DO $$ BEGIN
            ALTER TABLE "pos_cash_registers" ADD COLUMN IF NOT EXISTS "expectedCashUsd" NUMERIC(12,2);
            ALTER TABLE "pos_cash_registers" ADD COLUMN IF NOT EXISTS "closingCashUsd" NUMERIC(12,2);
            ALTER TABLE "pos_cash_registers" ADD COLUMN IF NOT EXISTS "differenceUsd" NUMERIC(12,2);
            ALTER TABLE "pos_cash_registers" ADD COLUMN IF NOT EXISTS "totalCashUsd" NUMERIC(12,2);

            ALTER TABLE "pos_cash_movements" ADD COLUMN IF NOT EXISTS "currency" VARCHAR(10) NOT NULL DEFAULT 'NIO';
            ALTER TABLE "pos_cash_movements" ADD COLUMN IF NOT EXISTS "exchangeRate" NUMERIC(10,4) NOT NULL DEFAULT 1;
            ALTER TABLE "pos_cash_movements" ADD COLUMN IF NOT EXISTS "amountBase" NUMERIC(12,2) NOT NULL DEFAULT 0;

            ALTER TABLE "pos_payments" ADD COLUMN IF NOT EXISTS "currency" VARCHAR(10) NOT NULL DEFAULT 'NIO';
            ALTER TABLE "pos_payments" ADD COLUMN IF NOT EXISTS "exchangeRate" NUMERIC(10,4) NOT NULL DEFAULT 1;
            ALTER TABLE "pos_payments" ADD COLUMN IF NOT EXISTS "amountBase" NUMERIC(12,2) NOT NULL DEFAULT 0;
            BEGIN
              ALTER TABLE "pos_payments" ALTER COLUMN "exchangeRate" TYPE NUMERIC(10,4);
              ALTER TABLE "pos_payments" ALTER COLUMN "amountBase" TYPE NUMERIC(12,2);
            EXCEPTION WHEN OTHERS THEN
              NULL;
            END;
          END $$;`
        },
        {
          name: '113d - Estados y columnas de anulaciones y devoluciones',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_enum WHERE enumlabel = 'VOIDED' AND enumtypid = (SELECT oid FROM pg_type WHERE typname = 'SaleStatus' LIMIT 1)) THEN
              ALTER TYPE "SaleStatus" ADD VALUE 'VOIDED';
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_enum WHERE enumlabel = 'PARTIALLY_RETURNED' AND enumtypid = (SELECT oid FROM pg_type WHERE typname = 'SaleStatus' LIMIT 1)) THEN
              ALTER TYPE "SaleStatus" ADD VALUE 'PARTIALLY_RETURNED';
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_enum WHERE enumlabel = 'RETURNED' AND enumtypid = (SELECT oid FROM pg_type WHERE typname = 'SaleStatus' LIMIT 1)) THEN
              ALTER TYPE "SaleStatus" ADD VALUE 'RETURNED';
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_enum WHERE enumlabel = 'CANCELLED' AND enumtypid = (SELECT oid FROM pg_type WHERE typname = 'CreditAccountStatus' LIMIT 1)) THEN
              ALTER TYPE "CreditAccountStatus" ADD VALUE 'CANCELLED';
            END IF;

            ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "voidedAt" TIMESTAMP(3);
            ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "voidedById" TEXT;
            ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "voidReason" VARCHAR(500);
            ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "voidApprovedById" TEXT;

            ALTER TABLE "pos_sale_items" ADD COLUMN IF NOT EXISTS "returnedQty" DOUBLE PRECISION NOT NULL DEFAULT 0;
          END $$;`
        },
        {
          name: '113d - Tabla pos_sale_returns',
          sql: `CREATE TABLE IF NOT EXISTS "pos_sale_returns" (
            "id" TEXT NOT NULL,
            "saleId" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "returnNumber" VARCHAR(30) NOT NULL,
            "reason" VARCHAR(100) NOT NULL,
            "notes" VARCHAR(500),
            "refundMethod" "PosPaymentMethod" NOT NULL,
            "refundAmount" DOUBLE PRECISION NOT NULL,
            "taxRefunded" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "createdById" TEXT NOT NULL,
            "approvedById" TEXT,
            "shiftId" TEXT,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_sale_returns_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_sale_returns_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "pos_sales"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_sale_returns_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`
        },
        {
          name: '113d - Indices pos_sale_returns',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'pos_sale_returns_saleId_idx') THEN
              CREATE INDEX "pos_sale_returns_saleId_idx" ON "pos_sale_returns"("saleId");
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'pos_sale_returns_businessId_createdAt_idx') THEN
              CREATE INDEX "pos_sale_returns_businessId_createdAt_idx" ON "pos_sale_returns"("businessId", "createdAt");
            END IF;
          END $$;`
        },
        {
          name: '113d - Tabla pos_sale_return_items',
          sql: `CREATE TABLE IF NOT EXISTS "pos_sale_return_items" (
            "id" TEXT NOT NULL,
            "returnId" TEXT NOT NULL,
            "saleItemId" TEXT NOT NULL,
            "productId" TEXT,
            "productName" VARCHAR(200) NOT NULL,
            "quantity" DOUBLE PRECISION NOT NULL,
            "unitPrice" DOUBLE PRECISION NOT NULL,
            "discountProrated" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "taxRate" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "taxIncluded" BOOLEAN NOT NULL DEFAULT false,
            "taxAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "refundAmount" DOUBLE PRECISION NOT NULL,
            "restock" BOOLEAN NOT NULL DEFAULT true,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_sale_return_items_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_sale_return_items_returnId_fkey" FOREIGN KEY ("returnId") REFERENCES "pos_sale_returns"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_sale_return_items_saleItemId_fkey" FOREIGN KEY ("saleItemId") REFERENCES "pos_sale_items"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`
        },
        {
          name: '113d - Indices pos_sale_return_items',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'pos_sale_return_items_returnId_idx') THEN
              CREATE INDEX "pos_sale_return_items_returnId_idx" ON "pos_sale_return_items"("returnId");
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'pos_sale_return_items_saleItemId_idx') THEN
              CREATE INDEX "pos_sale_return_items_saleItemId_idx" ON "pos_sale_return_items"("saleItemId");
            END IF;
          END $$;`
        },
        {
          name: '113e - Enums y columnas de stock y proveedores',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_enum WHERE enumlabel = 'INITIAL' AND enumtypid = (SELECT oid FROM pg_type WHERE typname = 'StockMovementType' LIMIT 1)) THEN
              ALTER TYPE "StockMovementType" ADD VALUE 'INITIAL';
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_enum WHERE enumlabel = 'PURCHASE' AND enumtypid = (SELECT oid FROM pg_type WHERE typname = 'StockMovementType' LIMIT 1)) THEN
              ALTER TYPE "StockMovementType" ADD VALUE 'PURCHASE';
            END IF;

            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'PurchaseStatus') THEN
              CREATE TYPE "PurchaseStatus" AS ENUM ('RECEIVED', 'VOIDED');
            END IF;

            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'InventoryAdjustmentType') THEN
              CREATE TYPE "InventoryAdjustmentType" AS ENUM ('COUNT', 'SHRINKAGE', 'DAMAGE', 'EXPIRED', 'THEFT', 'CORRECTION', 'INITIAL');
            END IF;

            ALTER TABLE "pos_suppliers" ADD COLUMN IF NOT EXISTS "taxId" VARCHAR(50);
            ALTER TABLE "pos_suppliers" ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;

            ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "hasNegativeStock" BOOLEAN NOT NULL DEFAULT false;
          END $$;`
        },
        {
          name: '113e - Tabla pos_purchases',
          sql: `CREATE TABLE IF NOT EXISTS "pos_purchases" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "supplierId" TEXT,
            "invoiceNumber" VARCHAR(100),
            "purchaseDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "notes" TEXT,
            "status" "PurchaseStatus" NOT NULL DEFAULT 'RECEIVED',
            "total" NUMERIC(12,2) NOT NULL,
            "createdById" TEXT NOT NULL,
            "voidedAt" TIMESTAMP(3),
            "voidedById" TEXT,
            "voidReason" VARCHAR(500),
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_purchases_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_purchases_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_purchases_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "pos_suppliers"("id") ON DELETE SET NULL ON UPDATE CASCADE,
            CONSTRAINT "pos_purchases_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_purchases_voidedById_fkey" FOREIGN KEY ("voidedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );`
        },
        {
          name: '113e - Indices pos_purchases',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'pos_purchases_businessId_purchaseDate_idx') THEN
              CREATE INDEX "pos_purchases_businessId_purchaseDate_idx" ON "pos_purchases"("businessId", "purchaseDate");
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'pos_purchases_businessId_supplierId_idx') THEN
              CREATE INDEX "pos_purchases_businessId_supplierId_idx" ON "pos_purchases"("businessId", "supplierId");
            END IF;
          END $$;`
        },
        {
          name: '113e - Tabla pos_purchase_items',
          sql: `CREATE TABLE IF NOT EXISTS "pos_purchase_items" (
            "id" TEXT NOT NULL,
            "purchaseId" TEXT NOT NULL,
            "productId" TEXT NOT NULL,
            "quantity" INTEGER NOT NULL,
            "unitCost" NUMERIC(12,4) NOT NULL,
            "subtotal" NUMERIC(12,2) NOT NULL,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_purchase_items_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_purchase_items_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "pos_purchases"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_purchase_items_productId_fkey" FOREIGN KEY ("productId") REFERENCES "pos_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE
          );`
        },
        {
          name: '113e - Indices pos_purchase_items',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'pos_purchase_items_purchaseId_idx') THEN
              CREATE INDEX "pos_purchase_items_purchaseId_idx" ON "pos_purchase_items"("purchaseId");
            END IF;
          END $$;`
        },
        {
          name: '113e - Tabla pos_product_cost_history',
          sql: `CREATE TABLE IF NOT EXISTS "pos_product_cost_history" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "productId" TEXT NOT NULL,
            "oldCost" NUMERIC(12,4),
            "newCost" NUMERIC(12,4) NOT NULL,
            "purchaseId" TEXT,
            "date" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "reason" VARCHAR(200),
            CONSTRAINT "pos_product_cost_history_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_product_cost_history_productId_fkey" FOREIGN KEY ("productId") REFERENCES "pos_products"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_product_cost_history_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "pos_purchases"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );`
        },
        {
          name: '113e - Indices pos_product_cost_history',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'pos_product_cost_history_productId_date_idx') THEN
              CREATE INDEX "pos_product_cost_history_productId_date_idx" ON "pos_product_cost_history"("productId", "date");
            END IF;
          END $$;`
        },
        {
          name: '113e - Tabla pos_inventory_adjustments',
          sql: `CREATE TABLE IF NOT EXISTS "pos_inventory_adjustments" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "productId" TEXT NOT NULL,
            "type" "InventoryAdjustmentType" NOT NULL,
            "qtyDelta" INTEGER NOT NULL,
            "reason" VARCHAR(500) NOT NULL,
            "notes" TEXT,
            "userId" TEXT NOT NULL,
            "approvedById" TEXT,
            "costAtTime" NUMERIC(12,4),
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_inventory_adjustments_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_inventory_adjustments_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_inventory_adjustments_productId_fkey" FOREIGN KEY ("productId") REFERENCES "pos_products"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_inventory_adjustments_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_inventory_adjustments_approvedById_fkey" FOREIGN KEY ("approvedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );`
        },
        {
          name: '113e - Indices pos_inventory_adjustments',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'pos_inventory_adjustments_businessId_productId_idx') THEN
              CREATE INDEX "pos_inventory_adjustments_businessId_productId_idx" ON "pos_inventory_adjustments"("businessId", "productId");
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_class WHERE relname = 'pos_inventory_adjustments_businessId_createdAt_idx') THEN
              CREATE INDEX "pos_inventory_adjustments_businessId_createdAt_idx" ON "pos_inventory_adjustments"("businessId", "createdAt");
            END IF;
          END $$;`
        },
        {
          name: '113f - Conversion de costos a NUMERIC(12,4)',
          sql: `DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'pos_purchase_items' AND column_name = 'unitCost') THEN
              ALTER TABLE "pos_purchase_items" ALTER COLUMN "unitCost" TYPE NUMERIC(12,4);
            END IF;
            IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'pos_product_cost_history' AND column_name = 'oldCost') THEN
              ALTER TABLE "pos_product_cost_history" ALTER COLUMN "oldCost" TYPE NUMERIC(12,4);
            END IF;
            IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'pos_product_cost_history' AND column_name = 'newCost') THEN
              ALTER TABLE "pos_product_cost_history" ALTER COLUMN "newCost" TYPE NUMERIC(12,4);
            END IF;
            IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'pos_inventory_adjustments' AND column_name = 'costAtTime') THEN
              ALTER TABLE "pos_inventory_adjustments" ALTER COLUMN "costAtTime" TYPE NUMERIC(12,4);
            END IF;
            IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'pos_stock_movements' AND column_name = 'cost') THEN
              ALTER TABLE "pos_stock_movements" ALTER COLUMN "cost" TYPE NUMERIC(12,4);
            END IF;
          END $$;`
        },
        {
          name: '113h - Ajuste de payments amount y default pos_policies.paymentMethodsEnabled',
          sql: `DO $$ BEGIN
            -- 1. Alinear DDL para pos_policies.paymentMethodsEnabled default
            IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'pos_policies' AND column_name = 'paymentMethodsEnabled') THEN
              ALTER TABLE "pos_policies" ALTER COLUMN "paymentMethodsEnabled" SET DEFAULT 'EFECTIVO,TARJETA,TRANSFERENCIA,CREDITO,OTRO';
            END IF;

            -- 2. Corregir pagos existentes donde suma de amount <> total y el pago en efectivo tiene change > 0
            -- Dejar amount = amount - change (y amountBase = amountBase - change)
            UPDATE pos_payments p
            SET 
              amount = p.amount - p.change,
              "amountBase" = p."amountBase" - p.change
            FROM pos_sales s
            WHERE p."saleId" = s.id
              AND s.status NOT IN ('CANCELLED', 'VOIDED', 'RETURNED')
              AND p.method = 'EFECTIVO'
              AND p.change > 0
              AND p.amount > p.change
              AND (
                SELECT SUM(p2.amount) 
                FROM pos_payments p2 
                WHERE p2."saleId" = s.id
              ) <> s.total;

            -- 3. Para ventas de un solo pago sin change registrado donde amount <> total, amount = total
            UPDATE pos_payments p
            SET 
              amount = s.total,
              "amountBase" = s.total
            FROM pos_sales s
            WHERE p."saleId" = s.id
              AND s.status NOT IN ('CANCELLED', 'VOIDED', 'RETURNED')
              AND (
                SELECT COUNT(*) 
                FROM pos_payments p2 
                WHERE p2."saleId" = s.id
              ) = 1
              AND (p.change IS NULL OR p.change = 0)
              AND p.amount <> s.total;
          END $$;`
        },
        {
          name: '116a - Cuentas de empresa (convenios) en Cartera de Cobro y cortes',
          sql: `DO $$ BEGIN
            -- 1. Tabla de empresas (convenios)
            CREATE TABLE IF NOT EXISTS "pos_credit_groups" (
              "id" TEXT NOT NULL PRIMARY KEY,
              "businessId" TEXT NOT NULL REFERENCES "businesses"("id") ON DELETE CASCADE,
              "name" VARCHAR(150) NOT NULL,
              "taxId" VARCHAR(50),
              "contactName" VARCHAR(150),
              "contactPhone" VARCHAR(50),
              "contactEmail" VARCHAR(255),
              "billingCycle" VARCHAR(30) NOT NULL DEFAULT 'BIWEEKLY',
              "cutDay1" INTEGER,
              "cutDay2" INTEGER,
              "payDayOffset" INTEGER DEFAULT 0,
              "creditLimit" DECIMAL(12, 2),
              "isActive" BOOLEAN NOT NULL DEFAULT true,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS "pos_credit_groups_businessId_idx" ON "pos_credit_groups"("businessId");
            CREATE INDEX IF NOT EXISTS "pos_credit_groups_businessId_isActive_idx" ON "pos_credit_groups"("businessId", "isActive");

            -- 2. Tabla de cortes congelados
            CREATE TABLE IF NOT EXISTS "pos_credit_statements" (
              "id" TEXT NOT NULL PRIMARY KEY,
              "businessId" TEXT NOT NULL REFERENCES "businesses"("id") ON DELETE CASCADE,
              "groupId" TEXT NOT NULL REFERENCES "pos_credit_groups"("id") ON DELETE RESTRICT,
              "statementNumber" VARCHAR(50),
              "periodFrom" TIMESTAMP(3) NOT NULL,
              "periodTo" TIMESTAMP(3) NOT NULL,
              "cutDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "payDueDate" TIMESTAMP(3),
              "status" VARCHAR(30) NOT NULL DEFAULT 'OPEN',
              "totalAmount" DECIMAL(12, 2) NOT NULL DEFAULT 0,
              "settledAmount" DECIMAL(12, 2) NOT NULL DEFAULT 0,
              "notes" TEXT,
              "createdById" TEXT NOT NULL,
              "settledById" TEXT,
              "settledAt" TIMESTAMP(3),
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS "pos_credit_statements_businessId_groupId_idx" ON "pos_credit_statements"("businessId", "groupId");
            CREATE INDEX IF NOT EXISTS "pos_credit_statements_groupId_status_idx" ON "pos_credit_statements"("groupId", "status");

            -- 3. Tabla de ítems de cortes
            CREATE TABLE IF NOT EXISTS "pos_credit_statement_items" (
              "id" TEXT NOT NULL PRIMARY KEY,
              "statementId" TEXT NOT NULL REFERENCES "pos_credit_statements"("id") ON DELETE CASCADE,
              "saleId" TEXT NOT NULL UNIQUE REFERENCES "pos_sales"("id") ON DELETE RESTRICT,
              "customerId" TEXT NOT NULL REFERENCES "customers"("id") ON DELETE RESTRICT,
              "amount" DECIMAL(12, 2) NOT NULL DEFAULT 0,
              "settledAmount" DECIMAL(12, 2) NOT NULL DEFAULT 0,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
            );
            CREATE INDEX IF NOT EXISTS "pos_credit_statement_items_statementId_idx" ON "pos_credit_statement_items"("statementId");
            CREATE INDEX IF NOT EXISTS "pos_credit_statement_items_customerId_idx" ON "pos_credit_statement_items"("customerId");

            -- 4. Columnas en customers
            IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'customers' AND column_name = 'groupId') THEN
              ALTER TABLE "customers" ADD COLUMN "groupId" TEXT REFERENCES "pos_credit_groups"("id") ON DELETE SET NULL;
            END IF;

            IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'customers' AND column_name = 'externalCode') THEN
              ALTER TABLE "customers" ADD COLUMN "externalCode" VARCHAR(50);
            END IF;

            CREATE UNIQUE INDEX IF NOT EXISTS "customers_businessId_externalCode_key" ON "customers" ("businessId", "externalCode") WHERE "externalCode" IS NOT NULL;
            CREATE INDEX IF NOT EXISTS "customers_businessId_groupId_idx" ON "customers"("businessId", "groupId");

            -- 5. Columna en pos_policies
            IF NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'pos_policies' AND column_name = 'creditLimitOverrideRequiresApproval') THEN
              ALTER TABLE "pos_policies" ADD COLUMN "creditLimitOverrideRequiresApproval" BOOLEAN NOT NULL DEFAULT true;
            END IF;
          END $$;`,
        },
        {
          name: 'Clientes phone nullable y limpieza de phone = externalCode (116d)',
          sql: `DO $$ BEGIN
            ALTER TABLE "customers" ALTER COLUMN "phone" DROP NOT NULL;
            UPDATE "customers" SET "phone" = NULL WHERE "phone" = "externalCode" AND "externalCode" IS NOT NULL;
          END $$;`,
        },
        {
          name: 'Modificaciones en users para Social Login',
          sql: `DO $$ BEGIN
            ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "authProvider" "AuthProvider" NOT NULL DEFAULT 'EMAIL';
            ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "profileComplete" BOOLEAN NOT NULL DEFAULT false;
            ALTER TABLE "users" ALTER COLUMN "passwordHash" DROP NOT NULL;
          END $$;`,
        },

        {
          name: 'Columna businesses.businessType',
          sql: `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "businessType" "BusinessType" NOT NULL DEFAULT 'NEGOCIO';`,
        },
        {
          name: 'Columna businesses.commissionRate',
          sql: `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "commissionRate" DOUBLE PRECISION NOT NULL DEFAULT 0.15;`,
        },
        {
          name: 'Columna businesses.altCommissionRate',
          sql: `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "altCommissionRate" DOUBLE PRECISION NOT NULL DEFAULT 0.12;`,
        },
        {
          name: 'Columna businesses.altCommissionDistanceKm',
          sql: `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "altCommissionDistanceKm" DOUBLE PRECISION NOT NULL DEFAULT 40;`,
        },
        {
          name: 'Columna businesses.dispatchTimeoutMin',
          sql: `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "dispatchTimeoutMin" INTEGER NOT NULL DEFAULT 3;`,
        },
        {
          name: 'Columna businesses.customerLocationMaxDays',
          sql: `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "customerLocationMaxDays" INTEGER NOT NULL DEFAULT 30;`,
        },

        {
          name: 'Columna orders.originBusinessName',
          sql: `ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "originBusinessName" VARCHAR(150);`,
        },
        {
          name: 'Columna orders.originBusinessClientId',
          sql: `ALTER TABLE "orders" ADD COLUMN IF NOT EXISTS "originBusinessClientId" TEXT;`,
        },

        {
          name: 'Tabla business_clients',
          sql: `CREATE TABLE IF NOT EXISTS "business_clients" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "name" VARCHAR(150) NOT NULL,
            "phone" VARCHAR(30),
            "address" VARCHAR(300),
            "isActive" BOOLEAN NOT NULL DEFAULT true,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "business_clients_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "business_clients_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Columna business_clients.latitude',
          sql: `ALTER TABLE "business_clients" ADD COLUMN IF NOT EXISTS "latitude" DOUBLE PRECISION;`,
        },
        {
          name: 'Columna business_clients.longitude',
          sql: `ALTER TABLE "business_clients" ADD COLUMN IF NOT EXISTS "longitude" DOUBLE PRECISION;`,
        },

        {
          name: 'Tabla monthly_statements',
          sql: `CREATE TABLE IF NOT EXISTS "monthly_statements" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "month" INTEGER NOT NULL,
            "year" INTEGER NOT NULL,
            "totalDeliveries" INTEGER NOT NULL,
            "totalDeliveryFee" DOUBLE PRECISION NOT NULL,
            "totalCommission" DOUBLE PRECISION NOT NULL,
            "status" "StatementStatus" NOT NULL DEFAULT 'PENDING',
            "dueDate" TIMESTAMP(3) NOT NULL,
            "paidAt" TIMESTAMP(3),
            "paidAmount" DOUBLE PRECISION,
            "notes" TEXT,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "monthly_statements_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "monthly_statements_businessId_month_year_key" UNIQUE ("businessId", "month", "year"),
            CONSTRAINT "monthly_statements_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE
          );`,
        },

        {
          name: 'Tabla order_commissions',
          sql: `CREATE TABLE IF NOT EXISTS "order_commissions" (
            "id" TEXT NOT NULL,
            "orderId" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "deliveryFee" DOUBLE PRECISION NOT NULL,
            "distanceKm" DOUBLE PRECISION NOT NULL,
            "commissionRate" DOUBLE PRECISION NOT NULL,
            "commissionAmount" DOUBLE PRECISION NOT NULL,
            "status" "CommissionStatus" NOT NULL DEFAULT 'PENDING',
            "statementId" TEXT,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "order_commissions_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "order_commissions_orderId_key" UNIQUE ("orderId"),
            CONSTRAINT "order_commissions_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "order_commissions_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "order_commissions_statementId_fkey" FOREIGN KEY ("statementId") REFERENCES "monthly_statements"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );`,
        },

        {
          name: 'Tabla order_dispatches',
          sql: `CREATE TABLE IF NOT EXISTS "order_dispatches" (
            "id" TEXT NOT NULL,
            "orderId" TEXT NOT NULL,
            "riderId" TEXT NOT NULL,
            "attempt" INTEGER NOT NULL,
            "status" "DispatchStatus" NOT NULL DEFAULT 'SENT',
            "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "respondedAt" TIMESTAMP(3),
            "timeoutAt" TIMESTAMP(3) NOT NULL,
            CONSTRAINT "order_dispatches_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "order_dispatches_orderId_fkey" FOREIGN KEY ("orderId") REFERENCES "orders"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "order_dispatches_riderId_fkey" FOREIGN KEY ("riderId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Índice order_dispatches.orderId_attempt',
          sql: `CREATE INDEX IF NOT EXISTS "order_dispatches_orderId_attempt_idx" ON "order_dispatches"("orderId", "attempt");`,
        },

        {
          name: 'Tabla invite_codes',
          sql: `CREATE TABLE IF NOT EXISTS "invite_codes" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "code" VARCHAR(50) NOT NULL,
            "description" VARCHAR(100),
            "maxUses" INTEGER,
            "usedCount" INTEGER NOT NULL DEFAULT 0,
            "isActive" BOOLEAN NOT NULL DEFAULT true,
            "expiresAt" TIMESTAMP(3),
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "invite_codes_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "invite_codes_code_key" UNIQUE ("code"),
            CONSTRAINT "invite_codes_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Tabla invite_code_usages',
          sql: `CREATE TABLE IF NOT EXISTS "invite_code_usages" (
            "id" TEXT NOT NULL,
            "inviteCodeId" TEXT NOT NULL,
            "riderId" TEXT NOT NULL,
            "usedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "invite_code_usages_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "invite_code_usages_riderId_key" UNIQUE ("riderId"),
            CONSTRAINT "invite_code_usages_inviteCodeId_fkey" FOREIGN KEY ("inviteCodeId") REFERENCES "invite_codes"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "invite_code_usages_riderId_fkey" FOREIGN KEY ("riderId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
          );`,
        },

        {
          name: 'Tabla customers',
          sql: `CREATE TABLE IF NOT EXISTS "customers" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "phone" VARCHAR(30) NOT NULL,
            "name" VARCHAR(100) NOT NULL,
            "lastLatitude" DOUBLE PRECISION,
            "lastLongitude" DOUBLE PRECISION,
            "lastAddressText" VARCHAR(300),
            "lastConfirmedAt" TIMESTAMP(3),
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "customers_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "customers_businessId_phone_key" UNIQUE ("businessId", "phone"),
            CONSTRAINT "customers_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Índice customers.businessId_phone',
          sql: `CREATE INDEX IF NOT EXISTS "customers_businessId_phone_idx" ON "customers"("businessId", "phone");`,
        },
        {
          name: 'Índice customers.businessId_name',
          sql: `CREATE INDEX IF NOT EXISTS "customers_businessId_name_idx" ON "customers"("businessId", "name");`,
        },
        {
          name: 'Columna customers.email',
          sql: `ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "email" VARCHAR(255);`,
        },
        {
          name: 'Columna customers.notes',
          sql: `ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "notes" TEXT;`,
        },
        {
          name: 'Columna customers.isActive (207a)',
          sql: `ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "isActive" BOOLEAN NOT NULL DEFAULT true;`,
        },
        {
          name: 'Columna pos_categories.description (214a)',
          sql: `ALTER TABLE "pos_categories" ADD COLUMN IF NOT EXISTS "description" TEXT;`,
        },
        {
          name: 'Columna pos_categories.sortOrder (214a)',
          sql: `ALTER TABLE "pos_categories" ADD COLUMN IF NOT EXISTS "sortOrder" INTEGER NOT NULL DEFAULT 0;`,
        },
        {
          name: 'Tabla customer_location_sessions',
          sql: `CREATE TABLE IF NOT EXISTS "customer_location_sessions" (
            "id" TEXT NOT NULL,
            "customerId" TEXT NOT NULL,
            "token" VARCHAR(64) NOT NULL,
            "isActive" BOOLEAN NOT NULL DEFAULT true,
            "status" VARCHAR(20) NOT NULL DEFAULT 'PENDING',
            "respondedAt" TIMESTAMP(3),
            "expiresAt" TIMESTAMP(3) NOT NULL,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "customer_location_sessions_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "customer_location_sessions_token_key" UNIQUE ("token"),
            CONSTRAINT "customer_location_sessions_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Columna customer_location_sessions.status',
          sql: `ALTER TABLE "customer_location_sessions" ADD COLUMN IF NOT EXISTS "status" VARCHAR(20) NOT NULL DEFAULT 'PENDING';`,
        },
        {
          name: 'Columna customer_location_sessions.respondedAt',
          sql: `ALTER TABLE "customer_location_sessions" ADD COLUMN IF NOT EXISTS "respondedAt" TIMESTAMP(3);`,
        },

        {
          name: 'Enums POS y Subscripciones (PosVertical, TableShape, TableOrderStatus, BusinessProductType, BusinessProductStatus, BusinessProductAction)',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'PosVertical') THEN
              CREATE TYPE "PosVertical" AS ENUM ('RETAIL', 'RESTAURANTE');
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'TableShape') THEN
              CREATE TYPE "TableShape" AS ENUM ('ROUND', 'SQUARE');
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'TableOrderStatus') THEN
              CREATE TYPE "TableOrderStatus" AS ENUM ('OPEN', 'CLOSED');
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'BusinessProductType') THEN
              CREATE TYPE "BusinessProductType" AS ENUM ('DELIVERY', 'POS', 'CARTERA_COBRO');
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'BusinessProductStatus') THEN
              CREATE TYPE "BusinessProductStatus" AS ENUM ('ACTIVE', 'INACTIVE');
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'BusinessProductAction') THEN
              CREATE TYPE "BusinessProductAction" AS ENUM ('ACTIVATED', 'DEACTIVATED', 'DEACTIVATION_BLOCKED', 'DEACTIVATION_FORCED', 'CONFIG_UPDATED');
            END IF;
          END $$;`,
        },

        {
          name: 'Columna businesses.posVertical',
          sql: `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "posVertical" "PosVertical" NOT NULL DEFAULT 'RETAIL';`,
        },
        {
          name: 'Columna businesses.gridColumns',
          sql: `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "gridColumns" INTEGER NOT NULL DEFAULT 10;`,
        },
        {
          name: 'Columna businesses.gridRows',
          sql: `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "gridRows" INTEGER NOT NULL DEFAULT 10;`,
        },
        {
          name: 'Columna businesses.posAddress',
          sql: `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "posAddress" VARCHAR(300);`,
        },
        {
          name: 'Columna businesses.posPhone',
          sql: `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "posPhone" VARCHAR(30);`,
        },
        {
          name: 'Columna businesses.posFooter',
          sql: `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "posFooter" VARCHAR(200);`,
        },
        {
          name: 'Columna businesses.taxId (200a)',
          sql: `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "taxId" VARCHAR(30);`,
        },

        {
          name: 'Tabla pos_restaurant_tables',
          sql: `CREATE TABLE IF NOT EXISTS "pos_restaurant_tables" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "number" VARCHAR(50) NOT NULL,
            "capacity" INTEGER NOT NULL DEFAULT 4,
            "shape" "TableShape" NOT NULL DEFAULT 'SQUARE',
            "gridX" INTEGER NOT NULL,
            "gridY" INTEGER NOT NULL,
            "isActive" BOOLEAN NOT NULL DEFAULT true,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_restaurant_tables_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_restaurant_tables_businessId_number_key" UNIQUE ("businessId", "number"),
            CONSTRAINT "pos_restaurant_tables_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Índice pos_restaurant_tables.businessId',
          sql: `CREATE INDEX IF NOT EXISTS "pos_restaurant_tables_businessId_idx" ON "pos_restaurant_tables"("businessId");`,
        },
        {
          name: 'Tabla pos_table_orders',
          sql: `CREATE TABLE IF NOT EXISTS "pos_table_orders" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "tableId" TEXT NOT NULL,
            "status" "TableOrderStatus" NOT NULL DEFAULT 'OPEN',
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "closedAt" TIMESTAMP(3),
            "saleId" TEXT,
            "notes" TEXT,
            CONSTRAINT "pos_table_orders_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_table_orders_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_table_orders_tableId_fkey" FOREIGN KEY ("tableId") REFERENCES "pos_restaurant_tables"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Índice pos_table_orders.businessId_status',
          sql: `CREATE INDEX IF NOT EXISTS "pos_table_orders_businessId_status_idx" ON "pos_table_orders"("businessId", "status");`,
        },
        {
          name: 'Índice pos_table_orders.tableId_status',
          sql: `CREATE INDEX IF NOT EXISTS "pos_table_orders_tableId_status_idx" ON "pos_table_orders"("tableId", "status");`,
        },
        {
          name: 'Tabla pos_table_order_items',
          sql: `CREATE TABLE IF NOT EXISTS "pos_table_order_items" (
            "id" TEXT NOT NULL,
            "tableOrderId" TEXT NOT NULL,
            "productId" TEXT NOT NULL,
            "productName" VARCHAR(200) NOT NULL,
            "quantity" INTEGER NOT NULL,
            "unitPrice" DOUBLE PRECISION NOT NULL,
            "notes" TEXT,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_table_order_items_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_table_order_items_tableOrderId_fkey" FOREIGN KEY ("tableOrderId") REFERENCES "pos_table_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_table_order_items_productId_fkey" FOREIGN KEY ("productId") REFERENCES "pos_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE
          );`,
        },

        {
          name: 'Tabla business_product_subscriptions',
          sql: `CREATE TABLE IF NOT EXISTS "business_product_subscriptions" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "productType" "BusinessProductType" NOT NULL,
            "status" "BusinessProductStatus" NOT NULL DEFAULT 'INACTIVE',
            "commissionRate" DECIMAL(10, 4),
            "altCommissionRate" DECIMAL(10, 4),
            "altCommissionDistanceKm" DECIMAL(10, 2),
            "dispatchTimeoutMin" INTEGER,
            "posVertical" "PosVertical",
            "posMonthlyFee" DECIMAL(10, 2),
            "deliveryMonthlyFee" DECIMAL(10, 2),
            "autoRenew" BOOLEAN NOT NULL DEFAULT true,
            "renewalCanceledAt" TIMESTAMP(3),
            "activatedAt" TIMESTAMP(3),
            "activatedBy" TEXT,
            "deactivatedAt" TIMESTAMP(3),
            "deactivatedBy" TEXT,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "business_product_subscriptions_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "business_product_subscriptions_businessId_productType_key" UNIQUE ("businessId", "productType"),
            CONSTRAINT "business_product_subscriptions_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Índice business_product_subscriptions.businessId',
          sql: `CREATE INDEX IF NOT EXISTS "business_product_subscriptions_businessId_idx" ON "business_product_subscriptions"("businessId");`,
        },
        {
          name: 'Tabla business_product_audit_logs',
          sql: `CREATE TABLE IF NOT EXISTS "business_product_audit_logs" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "productType" "BusinessProductType" NOT NULL,
            "action" "BusinessProductAction" NOT NULL,
            "performedBy" TEXT NOT NULL,
            "reason" TEXT,
            "metadata" JSONB,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "business_product_audit_logs_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "business_product_audit_logs_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Índice business_product_audit_logs.businessId_productType',
          sql: `CREATE INDEX IF NOT EXISTS "business_product_audit_logs_businessId_productType_idx" ON "business_product_audit_logs"("businessId", "productType");`,
        },

        {
          name: 'Columna pos_products.trackStock',
          sql: `ALTER TABLE "pos_products" ADD COLUMN IF NOT EXISTS "trackStock" BOOLEAN NOT NULL DEFAULT true;`,
        },

        {
          name: 'Tabla pos_terminals',
          sql: `CREATE TABLE IF NOT EXISTS "pos_terminals" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "deviceIdentifier" VARCHAR(100) NOT NULL,
            "name" VARCHAR(100) NOT NULL,
            "isActive" BOOLEAN NOT NULL DEFAULT true,
            "hasPendingOfflineSales" BOOLEAN NOT NULL DEFAULT false,
            "pendingSalesCount" INTEGER NOT NULL DEFAULT 0,
            "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_terminals_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_terminals_businessId_deviceIdentifier_key" UNIQUE ("businessId", "deviceIdentifier"),
            CONSTRAINT "pos_terminals_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Columna pos_sales.clientGeneratedId',
          sql: `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "clientGeneratedId" VARCHAR(100);`,
        },
        {
          name: 'Columna pos_sales.occurredAt',
          sql: `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "occurredAt" TIMESTAMP(3);`,
        },
        {
          name: 'Columna pos_sales.syncedAt',
          sql: `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "syncedAt" TIMESTAMP(3);`,
        },
        {
          name: 'Columna pos_sales.isOffline',
          sql: `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "isOffline" BOOLEAN NOT NULL DEFAULT false;`,
        },
        {
          name: 'Columna pos_sales.posTerminalId',
          sql: `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "posTerminalId" TEXT;`,
        },
        {
          name: 'Índice único pos_sales.clientGeneratedId',
          sql: `CREATE UNIQUE INDEX IF NOT EXISTS "pos_sales_clientGeneratedId_key" ON "pos_sales"("clientGeneratedId") WHERE "clientGeneratedId" IS NOT NULL;`,
        },
        {
          name: 'Foreign key pos_sales.posTerminalId',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_sales_posTerminalId_fkey') THEN
              ALTER TABLE "pos_sales" ADD CONSTRAINT "pos_sales_posTerminalId_fkey" FOREIGN KEY ("posTerminalId") REFERENCES "pos_terminals"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
          END $$;`,
        },
        {
          name: 'Tabla pos_inventory_discrepancies',
          sql: `CREATE TABLE IF NOT EXISTS "pos_inventory_discrepancies" (
            "id" TEXT NOT NULL,
            "productId" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "saleId" TEXT NOT NULL,
            "expectedStock" INTEGER NOT NULL,
            "resultingStock" INTEGER NOT NULL,
            "resolved" BOOLEAN NOT NULL DEFAULT false,
            "resolvedAt" TIMESTAMP(3),
            "resolvedBy" TEXT,
            "notes" TEXT,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_inventory_discrepancies_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_inventory_discrepancies_productId_fkey" FOREIGN KEY ("productId") REFERENCES "pos_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_inventory_discrepancies_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_inventory_discrepancies_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "pos_sales"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Índice pos_inventory_discrepancies.businessId_resolved',
          sql: `CREATE INDEX IF NOT EXISTS "pos_inventory_discrepancies_businessId_resolved_idx" ON "pos_inventory_discrepancies"("businessId", "resolved");`,
        },
        {
          name: 'Enum UserRole valor CAJERO',
          sql: `ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'CAJERO';`,
        },
        {
          name: 'Tabla password_change_logs',
          sql: `CREATE TABLE IF NOT EXISTS "password_change_logs" (
            "id" TEXT NOT NULL,
            "targetUserId" TEXT NOT NULL,
            "changedByUserId" TEXT NOT NULL,
            "changedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "password_change_logs_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "password_change_logs_targetUserId_fkey" FOREIGN KEY ("targetUserId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "password_change_logs_changedByUserId_fkey" FOREIGN KEY ("changedByUserId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Índice password_change_logs.targetUserId',
          sql: `CREATE INDEX IF NOT EXISTS "password_change_logs_targetUserId_idx" ON "password_change_logs"("targetUserId");`,
        },
        {
          name: 'Índice password_change_logs.changedByUserId',
          sql: `CREATE INDEX IF NOT EXISTS "password_change_logs_changedByUserId_idx" ON "password_change_logs"("changedByUserId");`,
        },
        {
          name: 'Columna pos_sales.soldWithoutOpenShift',
          sql: `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "soldWithoutOpenShift" BOOLEAN NOT NULL DEFAULT false;`,
        },
        {
          name: 'Enum CreditAccountStatus',
          sql: `DO $$ BEGIN CREATE TYPE "CreditAccountStatus" AS ENUM ('PENDING', 'PARTIALLY_PAID', 'PAID', 'OVERDUE'); EXCEPTION WHEN duplicate_object THEN null; END $$;`,
        },
        {
          name: 'Columnas customers.creditLimit y ruc',
          sql: `ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "creditLimit" DOUBLE PRECISION, ADD COLUMN IF NOT EXISTS "ruc" VARCHAR(30);`,
        },
        {
          name: 'Columna pos_sales.customerId',
          sql: `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "customerId" TEXT REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE;`,
        },
        {
          name: 'Índice pos_sales.customerId',
          sql: `CREATE INDEX IF NOT EXISTS "pos_sales_customerId_idx" ON "pos_sales"("customerId");`,
        },
        {
          name: 'Tabla pos_credit_accounts',
          sql: `CREATE TABLE IF NOT EXISTS "pos_credit_accounts" (
            "id" TEXT NOT NULL,
            "saleId" TEXT NOT NULL,
            "customerId" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "originalAmount" DOUBLE PRECISION NOT NULL,
            "balance" DOUBLE PRECISION NOT NULL,
            "status" "CreditAccountStatus" NOT NULL DEFAULT 'PENDING',
            "dueDate" TIMESTAMP(3) NOT NULL,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_credit_accounts_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_credit_accounts_saleId_key" UNIQUE ("saleId"),
            CONSTRAINT "pos_credit_accounts_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "pos_sales"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_credit_accounts_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_credit_accounts_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Índice pos_credit_accounts.businessId_status_dueDate',
          sql: `CREATE INDEX IF NOT EXISTS "pos_credit_accounts_businessId_status_dueDate_idx" ON "pos_credit_accounts"("businessId", "status", "dueDate");`,
        },
        {
          name: 'Índice pos_credit_accounts.businessId_customerId',
          sql: `CREATE INDEX IF NOT EXISTS "pos_credit_accounts_businessId_customerId_idx" ON "pos_credit_accounts"("businessId", "customerId");`,
        },
        {
          name: 'Tabla pos_credit_payments',
          sql: `CREATE TABLE IF NOT EXISTS "pos_credit_payments" (
            "id" TEXT NOT NULL,
            "creditAccountId" TEXT NOT NULL,
            "amount" DOUBLE PRECISION NOT NULL,
            "paymentMethod" "PosPaymentMethod" NOT NULL DEFAULT 'EFECTIVO',
            "receivedByUserId" TEXT NOT NULL,
            "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "notes" TEXT,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_credit_payments_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_credit_payments_creditAccountId_fkey" FOREIGN KEY ("creditAccountId") REFERENCES "pos_credit_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_credit_payments_receivedByUserId_fkey" FOREIGN KEY ("receivedByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Índice pos_credit_payments.creditAccountId',
          sql: `CREATE INDEX IF NOT EXISTS "pos_credit_payments_creditAccountId_idx" ON "pos_credit_payments"("creditAccountId");`,
        },
        {
          name: 'Enum BusinessProductType - Agregar CARTERA_COBRO',
          sql: `ALTER TYPE "BusinessProductType" ADD VALUE IF NOT EXISTS 'CARTERA_COBRO';`,
        },
        {
          name: 'Columna businesses.hasCarteraCobro',
          sql: `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "hasCarteraCobro" BOOLEAN NOT NULL DEFAULT false;`,
        },
        {
          name: 'Columna business_product_subscriptions.carteraMonthlyFee',
          sql: `ALTER TABLE "business_product_subscriptions" ADD COLUMN IF NOT EXISTS "carteraMonthlyFee" DECIMAL(10, 2);`,
        },
        {
          name: 'Tabla membership_payment_products',
          sql: `CREATE TABLE IF NOT EXISTS "membership_payment_products" (
            "id" TEXT NOT NULL,
            "membershipPaymentId" TEXT NOT NULL,
            "businessProductSubscriptionId" TEXT NOT NULL,
            "amountAttributed" DECIMAL(10, 2),
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "membership_payment_products_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "membership_payment_products_membershipPaymentId_businessProductSubscriptionId_key" UNIQUE ("membershipPaymentId", "businessProductSubscriptionId"),
            CONSTRAINT "membership_payment_products_membershipPaymentId_fkey" FOREIGN KEY ("membershipPaymentId") REFERENCES "memberships"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "membership_payment_products_businessProductSubscriptionId_fkey" FOREIGN KEY ("businessProductSubscriptionId") REFERENCES "business_product_subscriptions"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Índice membership_payment_products.membershipPaymentId',
          sql: `CREATE INDEX IF NOT EXISTS "membership_payment_products_membershipPaymentId_idx" ON "membership_payment_products"("membershipPaymentId");`,
        },
        {
          name: 'Índice membership_payment_products.businessProductSubscriptionId',
          sql: `CREATE INDEX IF NOT EXISTS "membership_payment_products_businessProductSubscriptionId_idx" ON "membership_payment_products"("businessProductSubscriptionId");`,
        },
        {
          name: 'Enum BusinessProductType - Agregar CITAS',
          sql: `ALTER TYPE "BusinessProductType" ADD VALUE IF NOT EXISTS 'CITAS';`,
        },
        {
          name: 'Enum AppointmentStatus',
          sql: `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'AppointmentStatus') THEN CREATE TYPE "AppointmentStatus" AS ENUM ('PENDING', 'CONFIRMED', 'CANCELLED', 'COMPLETED', 'NO_SHOW'); END IF; END $$;`,
        },
        {
          name: 'Columna businesses.hasCitas',
          sql: `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "hasCitas" BOOLEAN NOT NULL DEFAULT false;`,
        },
        {
          name: 'Columna business_product_subscriptions.citasMonthlyFee',
          sql: `ALTER TABLE "business_product_subscriptions" ADD COLUMN IF NOT EXISTS "citasMonthlyFee" DECIMAL(10, 2);`,
        },
        {
          name: 'Columna business_product_subscriptions.deliveryMonthlyFee',
          sql: `ALTER TABLE "business_product_subscriptions" ADD COLUMN IF NOT EXISTS "deliveryMonthlyFee" DECIMAL(10, 2);`,
        },
        {
          name: 'Enum BusinessProductAction: RENEWAL_CANCELED',
          sql: `ALTER TYPE "BusinessProductAction" ADD VALUE IF NOT EXISTS 'RENEWAL_CANCELED';`,
        },
        {
          name: 'Columna business_product_subscriptions.autoRenew',
          sql: `ALTER TABLE "business_product_subscriptions" ADD COLUMN IF NOT EXISTS "autoRenew" BOOLEAN NOT NULL DEFAULT true;`,
        },
        {
          name: 'Columna business_product_subscriptions.renewalCanceledAt',
          sql: `ALTER TABLE "business_product_subscriptions" ADD COLUMN IF NOT EXISTS "renewalCanceledAt" TIMESTAMP(3);`,
        },
        {
          name: 'Backfill deliveryMonthlyFee para negocios Comercio Común con Delivery activo',
          sql: `UPDATE "business_product_subscriptions" bps
                SET "deliveryMonthlyFee" = 35.00
                FROM "businesses" b
                WHERE bps."businessId" = b."id"
                  AND bps."productType" = 'DELIVERY'
                  AND bps."status" = 'ACTIVE'
                  AND b."businessType" = 'NEGOCIO'
                  AND bps."deliveryMonthlyFee" IS NULL;`,
        },
        {
          name: 'Columna customers.isBlocked',
          sql: `ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "isBlocked" BOOLEAN NOT NULL DEFAULT false;`,
        },
        {
          name: 'Columna customers.consecutiveNoShows',
          sql: `ALTER TABLE "customers" ADD COLUMN IF NOT EXISTS "consecutiveNoShows" INTEGER NOT NULL DEFAULT 0;`,
        },
        {
          name: 'Tabla booking_services',
          sql: `CREATE TABLE IF NOT EXISTS "booking_services" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "name" VARCHAR(100) NOT NULL,
            "description" VARCHAR(500),
            "durationMinutes" INTEGER NOT NULL,
            "price" DOUBLE PRECISION NOT NULL,
            "isActive" BOOLEAN NOT NULL DEFAULT true,
            "hasCustomSchedule" BOOLEAN NOT NULL DEFAULT false,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "booking_services_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "booking_services_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Índice booking_services.businessId_isActive',
          sql: `CREATE INDEX IF NOT EXISTS "booking_services_businessId_isActive_idx" ON "booking_services"("businessId", "isActive");`,
        },
        {
          name: 'Tabla availability_schedules',
          sql: `CREATE TABLE IF NOT EXISTS "availability_schedules" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "serviceId" TEXT,
            "dayOfWeek" INTEGER NOT NULL,
            "startTime" VARCHAR(10) NOT NULL,
            "endTime" VARCHAR(10) NOT NULL,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "availability_schedules_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "availability_schedules_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "availability_schedules_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "booking_services"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Índice availability_schedules.businessId_serviceId_dayOfWeek',
          sql: `CREATE INDEX IF NOT EXISTS "availability_schedules_businessId_serviceId_dayOfWeek_idx" ON "availability_schedules"("businessId", "serviceId", "dayOfWeek");`,
        },
        {
          name: 'Tabla business_booking_settings',
          sql: `CREATE TABLE IF NOT EXISTS "business_booking_settings" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "minCancellationHours" INTEGER NOT NULL DEFAULT 2,
            "trackNoShows" BOOLEAN NOT NULL DEFAULT false,
            "autoBlockAfterNoShows" BOOLEAN NOT NULL DEFAULT false,
            "noShowThreshold" INTEGER NOT NULL DEFAULT 3,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "business_booking_settings_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "business_booking_settings_businessId_key" UNIQUE ("businessId"),
            CONSTRAINT "business_booking_settings_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Tabla appointments',
          sql: `CREATE TABLE IF NOT EXISTS "appointments" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "serviceId" TEXT NOT NULL,
            "customerId" TEXT NOT NULL,
            "scheduledAt" TIMESTAMP(3) NOT NULL,
            "durationMinutes" INTEGER NOT NULL,
            "capacity" INTEGER NOT NULL DEFAULT 1,
            "status" "AppointmentStatus" NOT NULL DEFAULT 'PENDING',
            "price" DOUBLE PRECISION NOT NULL,
            "customerEmail" VARCHAR(255),
            "manageToken" VARCHAR(100) NOT NULL,
            "rescheduleCount" INTEGER NOT NULL DEFAULT 0,
            "cancellationReason" VARCHAR(500),
            "confirmedAt" TIMESTAMP(3),
            "confirmationEmailSentAt" TIMESTAMP(3),
            "cancelledAt" TIMESTAMP(3),
            "completedAt" TIMESTAMP(3),
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "appointments_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "appointments_manageToken_key" UNIQUE ("manageToken"),
            CONSTRAINT "appointments_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "appointments_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "booking_services"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "appointments_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Columna appointments.confirmationEmailSentAt',
          sql: `ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "confirmationEmailSentAt" TIMESTAMP(3);`,
        },
        {
          name: 'Índice appointments.businessId_status_scheduledAt',
          sql: `CREATE INDEX IF NOT EXISTS "appointments_businessId_status_scheduledAt_idx" ON "appointments"("businessId", "status", "scheduledAt");`,
        },
        {
          name: 'Índice appointments.manageToken',
          sql: `CREATE INDEX IF NOT EXISTS "appointments_manageToken_idx" ON "appointments"("manageToken");`,
        },
        {
          name: 'Tabla appointment_holds',
          sql: `CREATE TABLE IF NOT EXISTS "appointment_holds" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "serviceId" TEXT NOT NULL,
            "specialistId" TEXT NOT NULL,
            "startAt" TIMESTAMP(3) NOT NULL,
            "endAt" TIMESTAMP(3) NOT NULL,
            "holderToken" TEXT NOT NULL,
            "expiresAt" TIMESTAMP(3) NOT NULL,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "appointment_holds_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "appointment_holds_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Índice appointment_holds.businessId_specialistId_startAt',
          sql: `CREATE INDEX IF NOT EXISTS "appointment_holds_businessId_specialistId_startAt_idx" ON "appointment_holds"("businessId", "specialistId", "startAt");`,
        },
        {
          name: 'Índice appointment_holds.expiresAt',
          sql: `CREATE INDEX IF NOT EXISTS "appointment_holds_expiresAt_idx" ON "appointment_holds"("expiresAt");`,
        },
        {
          name: 'Tabla specialists',
          sql: `CREATE TABLE IF NOT EXISTS "specialists" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "name" VARCHAR(150) NOT NULL,
            "specialty" VARCHAR(150) NOT NULL,
            "active" BOOLEAN NOT NULL DEFAULT true,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "specialists_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "specialists_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Índice specialists.businessId',
          sql: `CREATE INDEX IF NOT EXISTS "specialists_businessId_idx" ON "specialists"("businessId");`,
        },
        {
          name: 'Columna booking_services.specialistId',
          sql: `ALTER TABLE "booking_services" ADD COLUMN IF NOT EXISTS "specialistId" TEXT;`,
        },
        {
          name: 'Constraint booking_services.specialistId foreign key',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (
              SELECT 1 FROM pg_constraint WHERE conname = 'booking_services_specialistId_fkey'
            ) THEN
              ALTER TABLE "booking_services"
                ADD CONSTRAINT "booking_services_specialistId_fkey"
                FOREIGN KEY ("specialistId") REFERENCES "specialists"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
          END $$;`,
        },
        {
          name: 'Índice booking_services.specialistId',
          sql: `CREATE INDEX IF NOT EXISTS "booking_services_specialistId_idx" ON "booking_services"("specialistId");`,
        },
        {
          name: 'Columna businesses.slug',
          sql: `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "slug" VARCHAR(100);`,
        },
        {
          name: 'Índice único businesses.slug',
          sql: `CREATE UNIQUE INDEX IF NOT EXISTS "businesses_slug_key" ON "businesses"("slug");`,
        },
        {
          name: 'Tabla services',
          sql: `CREATE TABLE IF NOT EXISTS "services" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "name" VARCHAR(100) NOT NULL,
            "description" VARCHAR(500),
            "durationMinutes" INTEGER NOT NULL,
            "price" DOUBLE PRECISION NOT NULL,
            "active" BOOLEAN NOT NULL DEFAULT true,
            "hasCustomSchedule" BOOLEAN NOT NULL DEFAULT false,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "services_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "services_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Índice services.businessId_active',
          sql: `CREATE INDEX IF NOT EXISTS "services_businessId_active_idx" ON "services"("businessId", "active");`,
        },
        {
          name: 'Tabla service_specialists',
          sql: `CREATE TABLE IF NOT EXISTS "service_specialists" (
            "id" TEXT NOT NULL,
            "serviceId" TEXT NOT NULL,
            "specialistId" TEXT NOT NULL,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "service_specialists_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "service_specialists_serviceId_fkey" FOREIGN KEY ("serviceId") REFERENCES "services"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "service_specialists_specialistId_fkey" FOREIGN KEY ("specialistId") REFERENCES "specialists"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "service_specialists_serviceId_specialistId_key" UNIQUE ("serviceId", "specialistId")
          );`,
        },
        {
          name: 'Índice service_specialists.serviceId',
          sql: `CREATE INDEX IF NOT EXISTS "service_specialists_serviceId_idx" ON "service_specialists"("serviceId");`,
        },
        {
          name: 'Índice service_specialists.specialistId',
          sql: `CREATE INDEX IF NOT EXISTS "service_specialists_specialistId_idx" ON "service_specialists"("specialistId");`,
        },
        {
          name: 'Columna appointments.specialistId',
          sql: `ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "specialistId" TEXT;`,
        },
        {
          name: 'Constraint appointments.specialistId foreign key',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (
              SELECT 1 FROM pg_constraint WHERE conname = 'appointments_specialistId_fkey'
            ) THEN
              ALTER TABLE "appointments"
                ADD CONSTRAINT "appointments_specialistId_fkey"
                FOREIGN KEY ("specialistId") REFERENCES "specialists"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
          END $$;`,
        },
        {
          name: 'Índice appointments.specialistId',
          sql: `CREATE INDEX IF NOT EXISTS "appointments_specialistId_idx" ON "appointments"("specialistId");`,
        },
        {
          name: 'Tabla professions',
          sql: `CREATE TABLE IF NOT EXISTS "professions" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "name" VARCHAR(60) NOT NULL,
            "active" BOOLEAN NOT NULL DEFAULT true,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "professions_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "professions_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "professions_businessId_name_key" UNIQUE ("businessId", "name")
          );`,
        },
        {
          name: 'Índice professions.businessId',
          sql: `CREATE INDEX IF NOT EXISTS "professions_businessId_idx" ON "professions"("businessId");`,
        },
        {
          name: 'Columna specialists.professionId',
          sql: `ALTER TABLE "specialists" ADD COLUMN IF NOT EXISTS "professionId" TEXT;`,
        },
        {
          name: 'Constraint specialists.professionId foreign key',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (
              SELECT 1 FROM pg_constraint WHERE conname = 'specialists_professionId_fkey'
            ) THEN
              ALTER TABLE "specialists"
                ADD CONSTRAINT "specialists_professionId_fkey"
                FOREIGN KEY ("professionId") REFERENCES "professions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
          END $$;`,
        },
        {
          name: 'Índice specialists.professionId',
          sql: `CREATE INDEX IF NOT EXISTS "specialists_professionId_idx" ON "specialists"("professionId");`,
        },
        {
          name: 'Columna specialists.specialty nullable',
          sql: `ALTER TABLE "specialists" ALTER COLUMN "specialty" DROP NOT NULL;`,
        },

        // 75a: Snapshot inmutable de nombre y teléfono en Appointment
        {
          name: 'Columna appointments.customerName',
          sql: `ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "customerName" VARCHAR(100) NOT NULL DEFAULT '';`,
        },
        {
          name: 'Columna appointments.customerPhone',
          sql: `ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "customerPhone" VARCHAR(30);`,
        },
        {
          name: 'Backfill appointments.customerName y customerPhone desde customers',
          sql: `UPDATE "appointments" a
SET "customerName" = COALESCE(NULLIF(TRIM(c."name"), ''), 'Cliente'),
    "customerPhone" = COALESCE(a."customerPhone", c."phone")
FROM "customers" c
WHERE a."customerId" = c."id"
  AND (a."customerName" IS NULL OR a."customerName" = '');`,
        },
        {
          name: 'Backfill fallback appointments.customerName para registros huérfanos',
          sql: `UPDATE "appointments" SET "customerName" = 'Cliente' WHERE "customerName" IS NULL OR "customerName" = '';`,
        },

        // 78a: Modelo Waiter y snapshots en TableOrder / TableOrderItem
        {
          name: 'Enum UserRole - Agregar WAITER',
          sql: `ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'WAITER';`,
        },
        {
          name: 'Tabla pos_waiters',
          sql: `CREATE TABLE IF NOT EXISTS "pos_waiters" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "name" VARCHAR(100) NOT NULL,
            "pinHash" VARCHAR(100) NOT NULL,
            "active" BOOLEAN NOT NULL DEFAULT true,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_waiters_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_waiters_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Índice pos_waiters.businessId',
          sql: `CREATE INDEX IF NOT EXISTS "pos_waiters_businessId_idx" ON "pos_waiters"("businessId");`,
        },
        {
          name: 'Columna pos_table_orders.openedByWaiterId',
          sql: `ALTER TABLE "pos_table_orders" ADD COLUMN IF NOT EXISTS "openedByWaiterId" VARCHAR(100);`,
        },
        {
          name: 'Columna pos_table_orders.openedByWaiterName',
          sql: `ALTER TABLE "pos_table_orders" ADD COLUMN IF NOT EXISTS "openedByWaiterName" VARCHAR(100);`,
        },
        {
          name: 'Columna pos_table_order_items.waiterId',
          sql: `ALTER TABLE "pos_table_order_items" ADD COLUMN IF NOT EXISTS "waiterId" VARCHAR(100);`,
        },
        {
          name: 'Columna pos_table_order_items.waiterName',
          sql: `ALTER TABLE "pos_table_order_items" ADD COLUMN IF NOT EXISTS "waiterName" VARCHAR(100);`,
        },
        {
          name: 'Enum TableOrderStatus valor CANCELLED',
          sql: `ALTER TYPE "TableOrderStatus" ADD VALUE IF NOT EXISTS 'CANCELLED';`,
        },
        {
          name: 'Columna pos_table_orders.cancelledAt',
          sql: `ALTER TABLE "pos_table_orders" ADD COLUMN IF NOT EXISTS "cancelledAt" TIMESTAMP(3);`,
        },
        {
          name: 'Columna pos_table_orders.cancelledByUserId',
          sql: `ALTER TABLE "pos_table_orders" ADD COLUMN IF NOT EXISTS "cancelledByUserId" VARCHAR(100);`,
        },
        {
          name: 'Columna pos_table_orders.cancelledByUserName',
          sql: `ALTER TABLE "pos_table_orders" ADD COLUMN IF NOT EXISTS "cancelledByUserName" VARCHAR(100);`,
        },
        {
          name: 'Columna pos_table_orders.cancellationReason',
          sql: `ALTER TABLE "pos_table_orders" ADD COLUMN IF NOT EXISTS "cancellationReason" VARCHAR(500);`,
        },
        {
          name: 'Columna service_specialists.commissionPercent',
          sql: `ALTER TABLE "service_specialists" ADD COLUMN IF NOT EXISTS "commissionPercent" DOUBLE PRECISION;`,
        },
        {
          name: 'Columna appointments.saleId',
          sql: `ALTER TABLE "appointments" ADD COLUMN IF NOT EXISTS "saleId" VARCHAR(100);`,
        },
        {
          name: 'Columna appointments.serviceId nullable',
          sql: `ALTER TABLE "appointments" ALTER COLUMN "serviceId" DROP NOT NULL;`,
        },
        {
          name: 'Tabla appointment_service_items',
          sql: `CREATE TABLE IF NOT EXISTS "appointment_service_items" (
            "id" TEXT NOT NULL,
            "appointmentId" TEXT NOT NULL,
            "serviceId" TEXT NOT NULL,
            "serviceName" VARCHAR(150) NOT NULL,
            "price" DOUBLE PRECISION NOT NULL,
            "durationMinutes" INTEGER NOT NULL,
            "orderIndex" INTEGER NOT NULL DEFAULT 0,
            CONSTRAINT "appointment_service_items_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "appointment_service_items_appointmentId_fkey" FOREIGN KEY ("appointmentId") REFERENCES "appointments"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Índice appointment_service_items.appointmentId',
          sql: `CREATE INDEX IF NOT EXISTS "appointment_service_items_appointmentId_idx" ON "appointment_service_items"("appointmentId");`,
        },
        {
          name: 'Columna appointment_holds.serviceIds',
          sql: `ALTER TABLE "appointment_holds" ADD COLUMN IF NOT EXISTS "serviceIds" TEXT[] NOT NULL DEFAULT '{}';`,
        },
        {
          name: 'Migración appointment_holds.serviceIds desde serviceId',
          sql: `DO $$ BEGIN
            IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name = 'appointment_holds' AND column_name = 'serviceId') THEN
              UPDATE "appointment_holds" SET "serviceIds" = ARRAY["serviceId"] WHERE ("serviceIds" IS NULL OR "serviceIds" = '{}') AND "serviceId" IS NOT NULL;
              ALTER TABLE "appointment_holds" ALTER COLUMN "serviceId" DROP NOT NULL;
            END IF;
          END $$;`,
        },
        {
          name: 'Enums NotificationChannel y NotificationLogStatus',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'NotificationChannel') THEN
              CREATE TYPE "NotificationChannel" AS ENUM ('EMAIL', 'WHATSAPP');
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'NotificationLogStatus') THEN
              CREATE TYPE "NotificationLogStatus" AS ENUM ('PENDING', 'SENT', 'FAILED', 'SIMULATED');
            END IF;
          END $$;`,
        },
        {
          name: 'Tabla notification_logs',
          sql: `CREATE TABLE IF NOT EXISTS "notification_logs" (
            "id" TEXT NOT NULL,
            "businessId" TEXT,
            "channel" "NotificationChannel" NOT NULL,
            "event" VARCHAR(100) NOT NULL,
            "recipientContact" VARCHAR(255) NOT NULL,
            "status" "NotificationLogStatus" NOT NULL DEFAULT 'PENDING',
            "sentAt" TIMESTAMP(3),
            "errorMessage" TEXT,
            "relatedEntityType" VARCHAR(100),
            "relatedEntityId" VARCHAR(100),
            "metadata" JSONB,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "notification_logs_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "notification_logs_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Columna businesses.extraUserSlots',
          sql: `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "extraUserSlots" INTEGER NOT NULL DEFAULT 0;`,
        },
        {
          name: 'Índice notification_logs.businessId',
          sql: `CREATE INDEX IF NOT EXISTS "notification_logs_businessId_idx" ON "notification_logs"("businessId");`,
        },
        {
          name: 'Índice notification_logs.channel_event',
          sql: `CREATE INDEX IF NOT EXISTS "notification_logs_channel_event_idx" ON "notification_logs"("channel", "event");`,
        },
        {
          name: 'Índice notification_logs.relatedEntityType_relatedEntityId',
          sql: `CREATE INDEX IF NOT EXISTS "notification_logs_relatedEntityType_relatedEntityId_idx" ON "notification_logs"("relatedEntityType", "relatedEntityId");`,
        },
        {
          name: 'Índice notification_logs.recipientContact',
          sql: `CREATE INDEX IF NOT EXISTS "notification_logs_recipientContact_idx" ON "notification_logs"("recipientContact");`,
        },
        {
          name: 'Índice notification_logs.status',
          sql: `CREATE INDEX IF NOT EXISTS "notification_logs_status_idx" ON "notification_logs"("status");`,
        },
        // ==========================================
        // MÓDULO 103a: Industrias y Campos Dinámicos
        // ==========================================
        {
          name: 'Enum ProductFieldDataType',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'ProductFieldDataType') THEN
              CREATE TYPE "ProductFieldDataType" AS ENUM ('TEXT', 'NUMBER', 'SELECT', 'BOOLEAN', 'DATE');
            END IF;
          END $$;`,
        },
        {
          name: 'Tabla industries',
          sql: `CREATE TABLE IF NOT EXISTS "industries" (
            "id" TEXT NOT NULL,
            "code" VARCHAR(50) NOT NULL,
            "name" VARCHAR(100) NOT NULL,
            "posVertical" "PosVertical" NOT NULL DEFAULT 'RETAIL',
            "usesVariants" BOOLEAN NOT NULL DEFAULT false,
            "tracksBatches" BOOLEAN NOT NULL DEFAULT false,
            "isActive" BOOLEAN NOT NULL DEFAULT true,
            "order" INTEGER NOT NULL DEFAULT 0,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "industries_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "industries_code_key" UNIQUE ("code")
          );`,
        },
        {
          name: 'Tabla industry_field_templates',
          sql: `CREATE TABLE IF NOT EXISTS "industry_field_templates" (
            "id" TEXT NOT NULL,
            "industryId" TEXT NOT NULL,
            "key" VARCHAR(50) NOT NULL,
            "label" VARCHAR(100) NOT NULL,
            "dataType" "ProductFieldDataType" NOT NULL,
            "required" BOOLEAN NOT NULL DEFAULT false,
            "options" JSONB,
            "order" INTEGER NOT NULL DEFAULT 0,
            "searchable" BOOLEAN NOT NULL DEFAULT false,
            "showInPos" BOOLEAN NOT NULL DEFAULT false,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "industry_field_templates_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "industry_field_templates_industryId_key_key" UNIQUE ("industryId", "key"),
            CONSTRAINT "industry_field_templates_industryId_fkey" FOREIGN KEY ("industryId") REFERENCES "industries"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Tabla product_field_definitions',
          sql: `CREATE TABLE IF NOT EXISTS "product_field_definitions" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "key" VARCHAR(50) NOT NULL,
            "label" VARCHAR(100) NOT NULL,
            "dataType" "ProductFieldDataType" NOT NULL,
            "required" BOOLEAN NOT NULL DEFAULT false,
            "options" JSONB,
            "order" INTEGER NOT NULL DEFAULT 0,
            "searchable" BOOLEAN NOT NULL DEFAULT false,
            "showInPos" BOOLEAN NOT NULL DEFAULT false,
            "isActive" BOOLEAN NOT NULL DEFAULT true,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "product_field_definitions_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "product_field_definitions_businessId_key_key" UNIQUE ("businessId", "key"),
            CONSTRAINT "product_field_definitions_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Índice product_field_definitions.businessId_isActive',
          sql: `CREATE INDEX IF NOT EXISTS "product_field_definitions_businessId_isActive_idx" ON "product_field_definitions"("businessId", "isActive");`,
        },
        // ==========================================
        // 208a: Campos dinámicos de tipo Lista (catálogo de opciones)
        // ==========================================
        {
          name: 'Enum ProductFieldDataType - Agregar LIST',
          sql: `ALTER TYPE "ProductFieldDataType" ADD VALUE IF NOT EXISTS 'LIST';`,
        },
        {
          name: 'Columna industry_field_templates.allowCreateInline',
          sql: `ALTER TABLE "industry_field_templates" ADD COLUMN IF NOT EXISTS "allowCreateInline" BOOLEAN NOT NULL DEFAULT true;`,
        },
        {
          name: 'Columna product_field_definitions.allowCreateInline',
          sql: `ALTER TABLE "product_field_definitions" ADD COLUMN IF NOT EXISTS "allowCreateInline" BOOLEAN NOT NULL DEFAULT true;`,
        },
        {
          name: 'Tabla pos_product_field_options',
          sql: `CREATE TABLE IF NOT EXISTS "pos_product_field_options" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "fieldDefinitionId" TEXT NOT NULL,
            "label" VARCHAR(120) NOT NULL,
            "normalizedLabel" VARCHAR(120) NOT NULL,
            "sortOrder" INTEGER NOT NULL DEFAULT 0,
            "isActive" BOOLEAN NOT NULL DEFAULT true,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL,
            CONSTRAINT "pos_product_field_options_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_product_field_options_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_product_field_options_fieldDefinitionId_fkey" FOREIGN KEY ("fieldDefinitionId") REFERENCES "product_field_definitions"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: 'Índices pos_product_field_options',
          sql: `DO $$ BEGIN
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_product_field_options_businessId_fieldDefinitionId_norm_key" ON "pos_product_field_options"("businessId", "fieldDefinitionId", "normalizedLabel");
            CREATE INDEX IF NOT EXISTS "pos_product_field_options_businessId_fieldDefinitionId_isAc_idx" ON "pos_product_field_options"("businessId", "fieldDefinitionId", "isActive");
          END $$;`,
        },
        {
          name: 'Columnas businesses.industryId, usesVariants, tracksBatches',
          sql: `DO $$ BEGIN
            ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "industryId" TEXT;
            ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "usesVariants" BOOLEAN NOT NULL DEFAULT false;
            ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "tracksBatches" BOOLEAN NOT NULL DEFAULT false;
            IF NOT EXISTS (
              SELECT 1 FROM information_schema.table_constraints
              WHERE constraint_name = 'businesses_industryId_fkey'
            ) THEN
              ALTER TABLE "businesses" ADD CONSTRAINT "businesses_industryId_fkey" FOREIGN KEY ("industryId") REFERENCES "industries"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
          END $$;`,
        },
        {
          name: 'Columnas de configuración de impuestos en businesses y pos_sales',
          sql: `DO $$ BEGIN
            ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "taxConfiguredAt" TIMESTAMP(3);
            ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "taxEnabled" BOOLEAN NOT NULL DEFAULT false;
            ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "taxIncluded" BOOLEAN NOT NULL DEFAULT false;
            ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "taxRate" DOUBLE PRECISION NOT NULL DEFAULT 0;
            ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "taxEnabled" BOOLEAN NOT NULL DEFAULT false;
            ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "taxIncluded" BOOLEAN NOT NULL DEFAULT false;
          END $$;`,
        },
        {
          name: 'Columna pos_products.attributes e índice GIN',
          sql: `DO $$ BEGIN
            ALTER TABLE "pos_products" ADD COLUMN IF NOT EXISTS "attributes" JSONB NOT NULL DEFAULT '{}';
            CREATE INDEX IF NOT EXISTS "idx_pos_products_attributes" ON "pos_products" USING GIN ("attributes");
          END $$;`,
        },
        {
          name: 'Tabla platform_settings',
          sql: `CREATE TABLE IF NOT EXISTS "platform_settings" (
            "key" VARCHAR(100) NOT NULL,
            "value" TEXT NOT NULL,
            "description" VARCHAR(255),
            "updatedByUserId" VARCHAR(100),
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "platform_settings_pkey" PRIMARY KEY ("key")
          );`,
        },
        {
          name: '125a - Tabla pos_salon_zones',
          sql: `CREATE TABLE IF NOT EXISTS "pos_salon_zones" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "name" VARCHAR(50) NOT NULL,
            "sortOrder" INTEGER NOT NULL DEFAULT 0,
            "isActive" BOOLEAN NOT NULL DEFAULT true,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_salon_zones_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_salon_zones_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: '125a - Índice pos_salon_zones.businessId_isActive',
          sql: `CREATE INDEX IF NOT EXISTS "pos_salon_zones_businessId_isActive_idx" ON "pos_salon_zones"("businessId", "isActive");`,
        },
        {
          name: '125a - Índice único pos_salon_zones por businessId y name en minúsculas',
          sql: `CREATE UNIQUE INDEX IF NOT EXISTS "pos_salon_zones_business_name_lower_idx" ON "pos_salon_zones" ("businessId", LOWER("name")) WHERE "isActive" = true;`,
        },
        {
          name: '125a - Columna pos_restaurant_tables.zoneId',
          sql: `ALTER TABLE "pos_restaurant_tables" ADD COLUMN IF NOT EXISTS "zoneId" TEXT;`,
        },
        {
          name: '125a - Constraint pos_restaurant_tables.zoneId foreign key',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (
              SELECT 1 FROM pg_constraint WHERE conname = 'pos_restaurant_tables_zoneId_fkey'
            ) THEN
              ALTER TABLE "pos_restaurant_tables"
                ADD CONSTRAINT "pos_restaurant_tables_zoneId_fkey"
                FOREIGN KEY ("zoneId") REFERENCES "pos_salon_zones"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
          END $$;`,
        },
        {
          name: '125a - Índice pos_restaurant_tables.zoneId',
          sql: `CREATE INDEX IF NOT EXISTS "pos_restaurant_tables_zoneId_idx" ON "pos_restaurant_tables"("zoneId");`,
        },
        {
          name: '132a - Enum PosDeviceStatus',
          sql: `DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'PosDeviceStatus') THEN
              CREATE TYPE "PosDeviceStatus" AS ENUM ('ACTIVE', 'REVOKED');
            END IF;
          END $$;`,
        },
        {
          name: '132a - Tabla pos_devices',
          sql: `CREATE TABLE IF NOT EXISTS "pos_devices" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "deviceId" VARCHAR(100) NOT NULL,
            "name" VARCHAR(100),
            "platform" VARCHAR(50),
            "appVersion" VARCHAR(50),
            "status" "PosDeviceStatus" NOT NULL DEFAULT 'ACTIVE',
            "firstSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "lastUserId" VARCHAR(100),
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_devices_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_devices_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: '132a - Índice único pos_devices.businessId_deviceId',
          sql: `CREATE UNIQUE INDEX IF NOT EXISTS "pos_devices_businessId_deviceId_key" ON "pos_devices"("businessId", "deviceId");`,
        },
        {
          name: '132a - Índice pos_devices.businessId_status',
          sql: `CREATE INDEX IF NOT EXISTS "pos_devices_businessId_status_idx" ON "pos_devices"("businessId", "status");`,
        },
        {
          name: '132a - Columna business_product_subscriptions.maxDevices',
          sql: `ALTER TABLE "business_product_subscriptions" ADD COLUMN IF NOT EXISTS "maxDevices" INTEGER;`,
        },
        {
          name: '136a - Columna unit en pos_products',
          sql: `ALTER TABLE "pos_products" ADD COLUMN IF NOT EXISTS "unit" VARCHAR(10) NOT NULL DEFAULT 'UND';`,
        },
        {
          name: '136a - pos_products.stock DECIMAL(12,3)',
          sql: `ALTER TABLE "pos_products" ALTER COLUMN "stock" TYPE DECIMAL(12,3) USING "stock"::DECIMAL(12,3), ALTER COLUMN "stock" SET DEFAULT 0;`,
        },
        {
          name: '136a - pos_products.minStock DECIMAL(12,3)',
          sql: `ALTER TABLE "pos_products" ALTER COLUMN "minStock" TYPE DECIMAL(12,3) USING "minStock"::DECIMAL(12,3), ALTER COLUMN "minStock" SET DEFAULT 5;`,
        },
        {
          name: '136a - pos_products.maxStock DECIMAL(12,3)',
          sql: `ALTER TABLE "pos_products" ALTER COLUMN "maxStock" TYPE DECIMAL(12,3) USING "maxStock"::DECIMAL(12,3);`,
        },
        {
          name: '136a - pos_stock_movements decimales',
          sql: `ALTER TABLE "pos_stock_movements" 
            ALTER COLUMN "quantity" TYPE DECIMAL(12,3) USING "quantity"::DECIMAL(12,3),
            ALTER COLUMN "stockBefore" TYPE DECIMAL(12,3) USING "stockBefore"::DECIMAL(12,3),
            ALTER COLUMN "stockAfter" TYPE DECIMAL(12,3) USING "stockAfter"::DECIMAL(12,3);`,
        },
        {
          name: '136a - pos_table_order_items.quantity DECIMAL(12,3)',
          sql: `ALTER TABLE "pos_table_order_items" ALTER COLUMN "quantity" TYPE DECIMAL(12,3) USING "quantity"::DECIMAL(12,3);`,
        },
        {
          name: '136a - pos_purchase_items.quantity DECIMAL(12,3)',
          sql: `ALTER TABLE "pos_purchase_items" ALTER COLUMN "quantity" TYPE DECIMAL(12,3) USING "quantity"::DECIMAL(12,3);`,
        },
        {
          name: '136a - pos_inventory_adjustments.qtyDelta DECIMAL(12,3)',
          sql: `ALTER TABLE "pos_inventory_adjustments" ALTER COLUMN "qtyDelta" TYPE DECIMAL(12,3) USING "qtyDelta"::DECIMAL(12,3);`,
        },
        {
          name: '136a - pos_inventory_discrepancies decimales',
          sql: `ALTER TABLE "pos_inventory_discrepancies" 
            ALTER COLUMN "expectedStock" TYPE DECIMAL(12,3) USING "expectedStock"::DECIMAL(12,3),
            ALTER COLUMN "resultingStock" TYPE DECIMAL(12,3) USING "resultingStock"::DECIMAL(12,3);`,
        },
        {
          name: '137a - Columna isRecipe en pos_products',
          sql: `ALTER TABLE "pos_products" ADD COLUMN IF NOT EXISTS "isRecipe" BOOLEAN NOT NULL DEFAULT false;`,
        },
        {
          name: '137a - Tabla pos_product_components',
          sql: `CREATE TABLE IF NOT EXISTS "pos_product_components" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "parentProductId" TEXT NOT NULL,
            "componentProductId" TEXT NOT NULL,
            "quantity" DECIMAL(12,3) NOT NULL,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_product_components_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_product_components_parentProductId_fkey" FOREIGN KEY ("parentProductId") REFERENCES "pos_products"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_product_components_componentProductId_fkey" FOREIGN KEY ("componentProductId") REFERENCES "pos_products"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_product_components_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );`,
        },
        {
          name: '137a - Índice pos_product_components.parent_component',
          sql: `CREATE UNIQUE INDEX IF NOT EXISTS "pos_product_components_parentProductId_componentProductId_key" ON "pos_product_components"("parentProductId", "componentProductId");`,
        },
        {
          name: '137a - Índice pos_product_components.businessId',
          sql: `CREATE INDEX IF NOT EXISTS "pos_product_components_businessId_idx" ON "pos_product_components"("businessId");`,
        },
        {
          name: '137a - Índice pos_product_components.parentProductId',
          sql: `CREATE INDEX IF NOT EXISTS "pos_product_components_parentProductId_idx" ON "pos_product_components"("parentProductId");`,
        },
        {
          name: '137a - Índice pos_product_components.componentProductId',
          sql: `CREATE INDEX IF NOT EXISTS "pos_product_components_componentProductId_idx" ON "pos_product_components"("componentProductId");`,
        },
        {
          name: '138a - Columna businesses.salonProfile',
          sql: `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "salonProfile" VARCHAR(50) DEFAULT 'RESTAURANTE';`,
        },
        {
          name: '138a - Default salonProfile en businesses',
          sql: `UPDATE "businesses" SET "salonProfile" = 'RESTAURANTE' WHERE "salonProfile" IS NULL;`,
        },
        {
          name: '138a - pos_restaurant_tables.gridX DROP NOT NULL',
          sql: `ALTER TABLE "pos_restaurant_tables" ALTER COLUMN "gridX" DROP NOT NULL;`,
        },
        {
          name: '138a - pos_restaurant_tables.gridY DROP NOT NULL',
          sql: `ALTER TABLE "pos_restaurant_tables" ALTER COLUMN "gridY" DROP NOT NULL;`,
        },
        {
          name: '142a - pos_table_orders.customerName',
          sql: `ALTER TABLE "pos_table_orders" ADD COLUMN IF NOT EXISTS "customerName" VARCHAR(120);`,
        },
        {
          name: '142a - pos_table_orders.customerPhone',
          sql: `ALTER TABLE "pos_table_orders" ADD COLUMN IF NOT EXISTS "customerPhone" VARCHAR(30);`,
        },
        {
          name: '142a - pos_table_orders.vehicleInfo',
          sql: `ALTER TABLE "pos_table_orders" ADD COLUMN IF NOT EXISTS "vehicleInfo" VARCHAR(120);`,
        },
        {
          name: '142a - pos_table_orders.assignedWaiterId',
          sql: `ALTER TABLE "pos_table_orders" ADD COLUMN IF NOT EXISTS "assignedWaiterId" TEXT;`,
        },
        {
          name: '142a - pos_table_orders.assignedWaiterId FK',
          sql: `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_table_orders_assignedWaiterId_fkey') THEN ALTER TABLE "pos_table_orders" ADD CONSTRAINT "pos_table_orders_assignedWaiterId_fkey" FOREIGN KEY ("assignedWaiterId") REFERENCES "pos_waiters"("id") ON DELETE SET NULL ON UPDATE CASCADE; END IF; END $$;`,
        },
        {
          name: '142a - pos_table_orders.assignedWaiterId IDX',
          sql: `CREATE INDEX IF NOT EXISTS "pos_table_orders_assignedWaiterId_idx" ON "pos_table_orders"("assignedWaiterId");`,
        },
        {
          name: '142a - pos_sales.tableNumber',
          sql: `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "tableNumber" VARCHAR(50);`,
        },
        {
          name: '142a - pos_sales.zoneName',
          sql: `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "zoneName" VARCHAR(100);`,
        },
        {
          name: '142a - pos_sales.waiterName',
          sql: `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "waiterName" VARCHAR(100);`,
        },
        {
          name: '142a - pos_sales.vehicleInfo',
          sql: `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "vehicleInfo" VARCHAR(120);`,
        },
        {
          name: '142a - pos_sales.customerName VARCHAR(120)',
          sql: `ALTER TABLE "pos_sales" ALTER COLUMN "customerName" TYPE VARCHAR(120);`,
        },
        {
          name: '143a - Seed industria Taller / Servicios automotrices',
          sql: `INSERT INTO "industries" ("id", "code", "name", "posVertical", "usesVariants", "tracksBatches", "isActive", "order", "createdAt", "updatedAt") VALUES (gen_random_uuid(), 'taller', 'Taller / Servicios automotrices (POS: Taller)', 'RETAIL', false, false, true, 8, NOW(), NOW()) ON CONFLICT ("code") DO UPDATE SET "name" = EXCLUDED."name", "posVertical" = EXCLUDED."posVertical";`,
        },
        {
          name: '144a - business_product_subscriptions.backofficeTier VARCHAR(20) DEFAULT BASIC',
          sql: `ALTER TABLE "business_product_subscriptions" ADD COLUMN IF NOT EXISTS "backofficeTier" VARCHAR(20) DEFAULT 'BASIC';`,
        },
        {
          name: '147a - business_product_subscriptions.trialHours INTEGER',
          sql: `ALTER TABLE "business_product_subscriptions" ADD COLUMN IF NOT EXISTS "trialHours" INTEGER;`,
        },
        {
          name: '147a - business_product_subscriptions.trialStartedAt TIMESTAMPTZ',
          sql: `ALTER TABLE "business_product_subscriptions" ADD COLUMN IF NOT EXISTS "trialStartedAt" TIMESTAMPTZ;`,
        },
        {
          name: '147a - business_product_subscriptions.trialEndsAt TIMESTAMPTZ',
          sql: `ALTER TABLE "business_product_subscriptions" ADD COLUMN IF NOT EXISTS "trialEndsAt" TIMESTAMPTZ;`,
        },
        {
          name: '155a - CREATE TABLE workshop_vehicles',
          sql: `CREATE TABLE IF NOT EXISTS "workshop_vehicles" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "plate" VARCHAR(50) NOT NULL,
            "normalizedPlate" VARCHAR(50) NOT NULL,
            "description" VARCHAR(200),
            "customerId" TEXT,
            "lastMileage" INTEGER,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "workshop_vehicles_pkey" PRIMARY KEY ("id")
          );`,
        },
        {
          name: '155a - UNIQUE INDEX workshop_vehicles businessId normalizedPlate',
          sql: `CREATE UNIQUE INDEX IF NOT EXISTS "workshop_vehicles_businessId_normalizedPlate_key" ON "workshop_vehicles" ("businessId", "normalizedPlate");`,
        },
        {
          name: '155a - INDEX workshop_vehicles businessId customerId',
          sql: `CREATE INDEX IF NOT EXISTS "workshop_vehicles_businessId_customerId_idx" ON "workshop_vehicles" ("businessId", "customerId");`,
        },
        {
          name: '155a - INDEX workshop_vehicles businessId normalizedPlate',
          sql: `CREATE INDEX IF NOT EXISTS "workshop_vehicles_businessId_normalizedPlate_idx" ON "workshop_vehicles" ("businessId", "normalizedPlate");`,
        },
        {
          name: '155a - ALTER TABLE pos_table_orders ADD workshopVehicleId',
          sql: `ALTER TABLE "pos_table_orders" ADD COLUMN IF NOT EXISTS "workshopVehicleId" TEXT;`,
        },
        {
          name: '155a - ALTER TABLE pos_table_orders ADD customerId',
          sql: `ALTER TABLE "pos_table_orders" ADD COLUMN IF NOT EXISTS "customerId" TEXT;`,
        },
        {
          name: '155a - ALTER TABLE pos_table_orders ADD mileage',
          sql: `ALTER TABLE "pos_table_orders" ADD COLUMN IF NOT EXISTS "mileage" INTEGER;`,
        },
        {
          name: '155a - INDEX pos_table_orders workshopVehicleId',
          sql: `CREATE INDEX IF NOT EXISTS "pos_table_orders_workshopVehicleId_idx" ON "pos_table_orders" ("workshopVehicleId");`,
        },
        {
          name: '155a - INDEX pos_table_orders customerId',
          sql: `CREATE INDEX IF NOT EXISTS "pos_table_orders_customerId_idx" ON "pos_table_orders" ("customerId");`,
        },
        {
          name: '155a - ALTER TABLE pos_sales ADD workshopVehicleId',
          sql: `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "workshopVehicleId" TEXT;`,
        },
        {
          name: '155a - INDEX pos_sales workshopVehicleId',
          sql: `CREATE INDEX IF NOT EXISTS "pos_sales_workshopVehicleId_idx" ON "pos_sales" ("workshopVehicleId");`,
        },
        {
          name: '157a - INDEX pos_table_orders businessId customerId',
          sql: `CREATE INDEX IF NOT EXISTS "pos_table_orders_businessId_customerId_idx" ON "pos_table_orders" ("businessId", "customerId");`,
        },
        {
          name: '157a - INDEX pos_sales businessId customerId',
          sql: `CREATE INDEX IF NOT EXISTS "pos_sales_businessId_customerId_idx" ON "pos_sales" ("businessId", "customerId");`,
        },
        {
          name: '158a - INDEX pos_sales businessId status createdAt',
          sql: `CREATE INDEX IF NOT EXISTS "pos_sales_businessId_status_createdAt_idx" ON "pos_sales" ("businessId", "status", "createdAt");`,
        },
        {
          name: '158a - INDEX pos_sale_items saleId',
          sql: `CREATE INDEX IF NOT EXISTS "pos_sale_items_saleId_idx" ON "pos_sale_items" ("saleId");`,
        },
        {
          name: '158a - INDEX pos_cash_registers businessId status closedAt',
          sql: `CREATE INDEX IF NOT EXISTS "pos_cash_registers_businessId_status_closedAt_idx" ON "pos_cash_registers" ("businessId", "status", "closedAt");`,
        },
      ];

      for (const step of ddlStatements) {
        try {
          await this.$executeRawUnsafe(step.sql);
          this.logger.log(`[PrismaService] ✓ Sincronizado: ${step.name}`);
        } catch (stepErr: any) {
          if (
            stepErr.message &&
            stepErr.message.includes('cannot insert multiple commands into a prepared statement')
          ) {
            try {
              const subQueries = step.sql
                .split(';')
                .map((q) => q.trim())
                .filter((q) => q.length > 0);
              for (const subQ of subQueries) {
                await this.$executeRawUnsafe(subQ);
              }
              this.logger.log(`[PrismaService] ✓ Sincronizado (sub-queries): ${step.name}`);
              continue;
            } catch (subErr: any) {
              this.logger.warn(`[PrismaService] ⚠ Advertencia en ${step.name} (sub-queries): ${subErr.message}`);
              continue;
            }
          }
          this.logger.warn(`[PrismaService] ⚠ Advertencia en ${step.name}: ${stepErr.message}`);
        }
      }

      this.logger.log('[PrismaService] Esquema de base de datos verificado y listo.');

      const startupSteps: Array<[string, () => Promise<void>]> = [
        ['160d · ensureProductTypeColumn', () => this.ensureProductTypeColumn()],
        ['ensureWebBillingColumns', () => this.ensureWebBillingColumns()],
        ['ensureWebAdminColumns', () => this.ensureWebAdminColumns()],
        ['ensureKitchenModuleSchema', () => this.ensureKitchenModuleSchema()],
        ['ensureSplitOrderSchema', () => this.ensureSplitOrderSchema()],
        ['ensureMembershipBillingSchema', () => this.ensureMembershipBillingSchema()],
        ['ensureWholesaleSchema', () => this.ensureWholesaleSchema()],
        ['ensureFinancesSchema', () => this.ensureFinancesSchema()],
        ['ensurePrintAuditAndReceiptSchema', () => this.ensurePrintAuditAndReceiptSchema()],
        ['ensureBatchesSchema', () => this.ensureBatchesSchema()],
        ['ensureCreditInstallmentsSchema', () => this.ensureCreditInstallmentsSchema()],
        ['ensureReceiptLinksSchema', () => this.ensureReceiptLinksSchema()],
        ['ensureProductTaxAndMarkupSchema', () => this.ensureProductTaxAndMarkupSchema()],
        ['213a · ensureTwoStepSaleSchema', () => this.ensureTwoStepSaleSchema()],
        ['218a · ensureBankPaymentsSchema', () => this.ensureBankPaymentsSchema()],
        ['ensureSalesChannelsSchema', () => this.ensureSalesChannelsSchema()],
        ['ensureCashCloseAuthSchema', () => this.ensureCashCloseAuthSchema()],
        ['ensureDeviceCashRegisterSchema', () => this.ensureDeviceCashRegisterSchema()],
        ['ensureMultiBranchSchema', () => this.ensureMultiBranchSchema()],
        ['ensureMultiBranchPhase1Schema', () => this.ensureMultiBranchPhase1Schema()],
        ['ensureDeviceBranchSeriesSchema', () => this.ensureDeviceBranchSeriesSchema()],
        ['ensureSharedCatalogSchema', () => this.ensureSharedCatalogSchema()],
        ['ensureInventoryTrackingBatchSchema', () => this.ensureInventoryTrackingBatchSchema()],
        ['ensureStockTransfersSchema', () => this.ensureStockTransfersSchema()],
        ['ensureOrganizationIndustrySchema', () => this.ensureOrganizationIndustrySchema()],
        ['ensureCommercialAgreementsSchema', () => this.ensureCommercialAgreementsSchema()],
        ['302a · ensureCommercial302aSchema', () => this.ensureCommercial302aSchema()],
        ['ensureBarcodeSequenceSchema', () => this.ensureBarcodeSequenceSchema()],
        ['ensureProductBaseUnitNameSchema', () => this.ensureProductBaseUnitNameSchema()],
        ['ensureBusinessAccountAndContactSchema', () => this.ensureBusinessAccountAndContactSchema()],
        ['ensureProductFieldCatalogFlagsSchema', () => this.ensureProductFieldCatalogFlagsSchema()],
        ['ensureSaleItemCostSchema', () => this.ensureSaleItemCostSchema()],
        ['ensurePosPoliciesRequireShiftSchema', () => this.ensurePosPoliciesRequireShiftSchema()],
        ['ensureMembershipTypeSchema', () => this.ensureMembershipTypeSchema()],
        ['ensureTipsSchema', () => this.ensureTipsSchema()],
        ['ensureTipsControlSchema', () => this.ensureTipsControlSchema()],
        ['ensurePreventaBaseSchema', () => this.ensurePreventaBaseSchema()],
        ['ensurePreventaRoutesAndVisitsSchema', () => this.ensurePreventaRoutesAndVisitsSchema()],
        ['ensurePreordersSchema', () => this.ensurePreordersSchema()],
        ['ensurePreorderDeliverySchema', () => this.ensurePreorderDeliverySchema()],
        ['ensureOfflineLoginSettingsSchema', () => this.ensureOfflineLoginSettingsSchema()],
        ['ensureOfflinePhase2Schema', () => this.ensureOfflinePhase2Schema()],
        ['ensureOfflinePhase3Schema', () => this.ensureOfflinePhase3Schema()],
        ['ensureOfflinePhase4Schema', () => this.ensureOfflinePhase4Schema()],
        ['ensureProductOwnBillingSchema', () => this.ensureProductOwnBillingSchema()],
        ['ensureProductTrialAndFirstActivatedSchema', () => this.ensureProductTrialAndFirstActivatedSchema()],
        ['ensureCustomerDeliveryReferenceSchema', () => this.ensureCustomerDeliveryReferenceSchema()],
        ['ensureQuotesSchema', () => this.ensureQuotesSchema()],
        ['ensureQuoteReceiptLinksSchema', () => this.ensureQuoteReceiptLinksSchema()],
        ['ensureWebUserCashRegisterSchema', () => this.ensureWebUserCashRegisterSchema()],
        ['ensureProductDiscountSchema', () => this.ensureProductDiscountSchema()],
        ['ensureTableOrderBillsSchema', () => this.ensureTableOrderBillsSchema()],
        ['ensurePosUnitsAndSaleItemUnitSchema', () => this.ensurePosUnitsAndSaleItemUnitSchema()],
        ['ensureProductPresentationsSchema', () => this.ensureProductPresentationsSchema()],
        ['ensureProductVariantsSchema', () => this.ensureProductVariantsSchema()],
        ['ensurePromotionsSchema', () => this.ensurePromotionsSchema()],
        ['ensureMobileDevicesSchema', () => this.ensureMobileDevicesSchema()],
        ['ensureDeviceArchiveSchema', () => this.ensureDeviceArchiveSchema()],
        ['ensurePushNotificationsSchema', () => this.ensurePushNotificationsSchema()],
        ['ensureComboRecipeAndPresaleReservationsSchema', () => this.ensureComboRecipeAndPresaleReservationsSchema()],
        ['ensureDistributorFeaturesSchema', () => this.ensureDistributorFeaturesSchema()],
        ['ensureWarrantiesSchema', () => this.ensureWarrantiesSchema()],
        ['ensureWarrantiesClaimsSchema', () => this.ensureWarrantiesClaimsSchema()],
        ['ensureCobrosBaseSchema', () => this.ensureCobrosBaseSchema()],
        ['ensureCobrosStructureSchema', () => this.ensureCobrosStructureSchema()],
        ['ensureCobrosChargesSchema', () => this.ensureCobrosChargesSchema()],
        ['ensureCobrosCashAndPaymentsSchema', () => this.ensureCobrosCashAndPaymentsSchema()],
        ['ensureCobrosOperationsAndRolloverSchema', () => this.ensureCobrosOperationsAndRolloverSchema()],
        ['ensureSalesSellerTrackingSchema', () => this.ensureSalesSellerTrackingSchema()],
        ['ensureBusinessProductsBackfilled', () => this.ensureBusinessProductsBackfilled()],
        ['reconcileProductTrackStock', () => this.reconcileProductTrackStock()],
        ['ensureBusinessSlugsBackfilled', () => this.ensureBusinessSlugsBackfilled()],
        ['ensureServicesMigrated', () => this.ensureServicesMigrated()],
        ['ensureProfessionsMigrated', () => this.ensureProfessionsMigrated()],
        ['ensureFieldHelpTextColumn', () => this.ensureFieldHelpTextColumn()],
        ['ensureIndustriesAndFieldTemplatesSeeded', () => this.ensureIndustriesAndFieldTemplatesSeeded()],
        ['ensureRepuestosMotosIndustrySeeded', () => this.ensureRepuestosMotosIndustrySeeded()],
        ['ensureColegioIndustrySchema', () => this.ensureColegioIndustrySchema()],
        ['ensureBusinessesMigratedToIndustries', () => this.ensureBusinessesMigratedToIndustries()],
        ['372a · ensurePharmacyItemTypeSchema', () => this.ensurePharmacyItemTypeSchema()],
        ['375a · ensureWarrantyReplacementPolicySchema', () => this.ensureWarrantyReplacementPolicySchema()],
        ['378a · ensureWarrantyReportsSchema', () => this.ensureWarrantyReportsSchema()],
        ['380a · ensureServiceComboSchema', () => this.ensureServiceComboSchema()],
        ['381a · ensurePurchaseCorrectionSchema', () => this.ensurePurchaseCorrectionSchema()],
        ['382a · ensureAiInvoiceScanSchema', () => this.ensureAiInvoiceScanSchema()],
        ['382i · ensureAiInvoiceScanTelemetrySchema', () => this.ensureAiInvoiceScanTelemetrySchema()],
        ['383b · ensureBusinessActivitySchema', () => this.ensureBusinessActivitySchema()],
        ['388d · ensureCobrosUnitsSchema', () => this.ensureCobrosUnitsSchema()],
        ['390c · ensurePurchasePackagingLevelsSchema', () => this.ensurePurchasePackagingLevelsSchema()],
        ['391a · ensureSupplierInvoiceTaxMemorySchema', () => this.ensureSupplierInvoiceTaxMemorySchema()],
        ['398a · ensureUserTokenVersionSchema', () => this.ensureUserTokenVersionSchema()],
        ['400a · ensureUserModulePermissionsSchema', () => this.ensureUserModulePermissionsSchema()],
        ['424a · ensurePushUsefulAlertsSchema', () => this.ensurePushUsefulAlertsSchema()],
        ['430a · ensurePushUserSchedulesSchema', () => this.ensurePushUserSchedulesSchema()],
        ['443a · ensureSupplierReturnsSchema', () => this.ensureSupplierReturnsSchema()],
        ['447b · ensurePreorderReceiptLinksConstraintSchema', () => this.ensurePreorderReceiptLinksConstraintSchema()],
        ['452a · ensurePurchaseFinancialsSchema', () => this.ensurePurchaseFinancialsSchema()],
        ['458a · ensurePerformanceAndSnapshotSchema', () => this.ensurePerformanceAndSnapshotSchema()],
        ['462a · ensurePreventaOverDispatchSchema', () => this.ensurePreventaOverDispatchSchema()],
        ['463a · ensureCreditPaymentCashRegisterSchema', () => this.ensureCreditPaymentCashRegisterSchema()],
        ['469a · ensurePreventaMobileDevicesSchema', () => this.ensurePreventaMobileDevicesSchema()],
        ['468b · ensureWarehousesSchema', () => this.ensureWarehousesSchema()],
        ['474a · ensureCobrosDisbursementsSchema', () => this.ensureCobrosDisbursementsSchema()],
        ['ensureTaxConfigurationBackfilled', () => this.ensureTaxConfigurationBackfilled()],
        ['ensurePosPoliciesBackfilled', () => this.ensurePosPoliciesBackfilled()],
        ['ensurePosPaymentsBackfilled', () => this.ensurePosPaymentsBackfilled()],
        ['ensureSalonZonesBackfilled', () => this.ensureSalonZonesBackfilled()],
      ];

      for (const [stepName, stepFn] of startupSteps) {
        await this.runStartupSchemaStep(stepName, stepFn);
      }
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) {
        throw err;
      }
      this.logger.warn(`[PrismaService] Advertencia general en auto-sincronización de esquema: ${err.message}`);
    }
  }

  /**
   * 160d - Columna pos_products."type" ('PRODUCT' | 'SERVICE').
   * Se crea una sola vez. El backfill corre SOLO en la misma transacción que crea la columna:
   * si la columna ya existe no se toca ningún dato (no pisa cambios manuales).
   * DDL transaccional de Postgres: si el backfill falla, la columna tampoco queda creada y se reintenta
   * en el próximo arranque. El advisory lock evita que dos instancias lo hagan en paralelo.
   * Backfill: SERVICE solo si trackStock = false Y sku empieza con 'SRV-'. Nada más.
   */
  private async ensureProductTypeColumn(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(1600400)`);
          const existing: any[] = await tx.$queryRawUnsafe(
            `SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'pos_products' AND column_name = 'type'`,
          );
          if (existing.length > 0) {
            this.logger.log('[PrismaService] ✓ 160d - pos_products.type ya existe; sin backfill.');
            return;
          }
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_products" ADD COLUMN IF NOT EXISTS "type" VARCHAR(10) NOT NULL DEFAULT 'PRODUCT'`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_products" ADD CONSTRAINT "pos_products_type_check" CHECK ("type" IN ('PRODUCT', 'SERVICE'))`,
          );
          const marked = await tx.$executeRawUnsafe(
            `UPDATE "pos_products" SET "type" = 'SERVICE' WHERE "trackStock" = false AND "sku" LIKE 'SRV-%'`,
          );
          this.logger.log(
            `[PrismaService] ✓ 160d - Columna pos_products.type creada. Backfill: ${marked} producto(s) marcados SERVICE (trackStock=false y sku 'SRV-%').`,
          );
        },
        { timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ 160d - Advertencia creando pos_products.type: ${err.message}`);
    }
  }

  /**
   * 165a - Columnas para facturación web, límite de dispositivos web y canal de venta:
   * - business_product_subscriptions: webBillingEnabled (boolean default false), maxWebDevices (int default 2)
   * - pos_devices: category (varchar(20) default 'DESKTOP'), userId (varchar(100)), userAgent (varchar(500)), ipAddress (varchar(100)), secretHash (varchar(100))
   * - pos_sales: channel (varchar(20)), deviceId (varchar(100))
   * DDL idempotente (ADD COLUMN IF NOT EXISTS) con advisory lock.
   */
  private async ensureWebBillingColumns(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(1650100)`);

          // 1. business_product_subscriptions
          await tx.$executeRawUnsafe(
            `ALTER TABLE "business_product_subscriptions" ADD COLUMN IF NOT EXISTS "webBillingEnabled" BOOLEAN NOT NULL DEFAULT false`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "business_product_subscriptions" ADD COLUMN IF NOT EXISTS "maxWebDevices" INTEGER DEFAULT 2`,
          );

          // 2. pos_devices
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_devices" ADD COLUMN IF NOT EXISTS "category" VARCHAR(20) NOT NULL DEFAULT 'DESKTOP'`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_devices" ADD COLUMN IF NOT EXISTS "userId" VARCHAR(100)`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_devices" ADD COLUMN IF NOT EXISTS "userAgent" VARCHAR(500)`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_devices" ADD COLUMN IF NOT EXISTS "ipAddress" VARCHAR(100)`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_devices" ADD COLUMN IF NOT EXISTS "secretHash" VARCHAR(100)`,
          );
          await tx.$executeRawUnsafe(
            `CREATE INDEX IF NOT EXISTS "pos_devices_businessId_category_status_idx" ON "pos_devices"("businessId", "category", "status")`,
          );

          // 3. pos_sales
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "channel" VARCHAR(20)`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "deviceId" VARCHAR(100)`,
          );
          await tx.$executeRawUnsafe(
            `CREATE INDEX IF NOT EXISTS "pos_sales_businessId_channel_idx" ON "pos_sales"("businessId", "channel")`,
          );

          this.logger.log(
            `[PrismaService] ✓ 165a - Columnas de facturación web sincronizadas (business_product_subscriptions, pos_devices, pos_sales).`,
          );
        },
        { timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ 165a - Advertencia creando columnas de facturación web: ${err.message}`);
    }
  }

  /**
   * 166a - Columnas para acceso a la web admin por niveles (básico / con facturación):
   * - business_product_subscriptions: webAdminEnabled (boolean default true), webBillingMonthlyUsd (numeric(10,2) null)
   * DDL idempotente (ADD COLUMN IF NOT EXISTS) con advisory lock 1660100.
   */
  private async ensureWebAdminColumns(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(1660100)`);

          await tx.$executeRawUnsafe(
            `ALTER TABLE "business_product_subscriptions" ADD COLUMN IF NOT EXISTS "webAdminEnabled" BOOLEAN NOT NULL DEFAULT true`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "business_product_subscriptions" ADD COLUMN IF NOT EXISTS "webBillingMonthlyUsd" NUMERIC(10, 2)`,
          );

          await tx.$executeRawUnsafe(
            `UPDATE "business_product_subscriptions" SET "webAdminEnabled" = true WHERE "webAdminEnabled" IS NULL`,
          );

          this.logger.log(
            `[PrismaService] ✓ 166a - Columnas de web admin por niveles sincronizadas (webAdminEnabled, webBillingMonthlyUsd).`,
          );
        },
        { timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ 166a - Advertencia creando columnas de web admin: ${err.message}`);
    }
  }

  /**
   * 170a - Tablas y columnas para rondas de cocina ("Enviar a cocina"), cola de impresión de comandas y bitácora de anulaciones:
   * - pos_products: send_to_kitchen (boolean not null default true)
   * - businesses: kitchen_mode (varchar(20) not null default 'NONE')
   * - users: pin_hash (varchar(100) null)
   * - kitchen_rounds: tabla y sus índices
   * - pos_table_order_items: kitchen_round_id (fk kitchen_rounds), sent_at (timestamp)
   * - order_item_voids: tabla de auditoría de anulaciones
   * DDL idempotente con advisory lock 1700100.
   */
  private async ensureKitchenModuleSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(1700100)`);

          // 1. Columnas en tablas existentes
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_products" ADD COLUMN IF NOT EXISTS "send_to_kitchen" BOOLEAN NOT NULL DEFAULT true`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "kitchen_mode" VARCHAR(20) NOT NULL DEFAULT 'NONE'`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "users" ADD COLUMN IF NOT EXISTS "pin_hash" VARCHAR(100)`,
          );

          // 2. Tabla kitchen_rounds
          await tx.$executeRawUnsafe(
            `CREATE TABLE IF NOT EXISTS "kitchen_rounds" (
              "id" TEXT NOT NULL,
              "business_id" TEXT NOT NULL,
              "table_order_id" TEXT NOT NULL,
              "table_id" TEXT NOT NULL,
              "number" INTEGER NOT NULL,
              "type" VARCHAR(20) NOT NULL DEFAULT 'SEND',
              "status" VARCHAR(20) NOT NULL DEFAULT 'SENT',
              "print_status" VARCHAR(20) NOT NULL DEFAULT 'NOT_REQUIRED',
              "print_attempts" INTEGER NOT NULL DEFAULT 0,
              "printed_at" TIMESTAMP(3),
              "claimed_by" VARCHAR(100),
              "claimed_at" TIMESTAMP(3),
              "created_by" VARCHAR(100),
              "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "client_request_id" VARCHAR(100),
              "items" JSONB NOT NULL DEFAULT '[]'::jsonb,
              "reason" TEXT,
              "authorized_by" VARCHAR(100),
              CONSTRAINT "kitchen_rounds_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "kitchen_rounds_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "kitchen_rounds_table_order_id_fkey" FOREIGN KEY ("table_order_id") REFERENCES "pos_table_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "kitchen_rounds_table_id_fkey" FOREIGN KEY ("table_id") REFERENCES "pos_restaurant_tables"("id") ON DELETE CASCADE ON UPDATE CASCADE
            )`,
          );

          // Índices para kitchen_rounds
          await tx.$executeRawUnsafe(
            `CREATE INDEX IF NOT EXISTS "kitchen_rounds_pending_print_idx" ON "kitchen_rounds" ("business_id", "print_status", "created_at")`,
          );
          await tx.$executeRawUnsafe(
            `CREATE INDEX IF NOT EXISTS "kitchen_rounds_table_order_idx" ON "kitchen_rounds" ("table_order_id", "number")`,
          );
          await tx.$executeRawUnsafe(
            `CREATE UNIQUE INDEX IF NOT EXISTS "kitchen_rounds_biz_client_req_idx" ON "kitchen_rounds" ("business_id", "client_request_id") WHERE "client_request_id" IS NOT NULL`,
          );

          // 3. Columnas y FK en pos_table_order_items
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_table_order_items" ADD COLUMN IF NOT EXISTS "kitchen_round_id" TEXT`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_table_order_items" ADD COLUMN IF NOT EXISTS "sent_at" TIMESTAMP(3)`,
          );
          await tx.$executeRawUnsafe(
            `DO $$ BEGIN
              IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_table_order_items_kitchen_round_id_fkey') THEN
                ALTER TABLE "pos_table_order_items" ADD CONSTRAINT "pos_table_order_items_kitchen_round_id_fkey" FOREIGN KEY ("kitchen_round_id") REFERENCES "kitchen_rounds"("id") ON DELETE SET NULL ON UPDATE CASCADE;
              END IF;
            END $$;`,
          );

          // 4. Tabla order_item_voids
          await tx.$executeRawUnsafe(
            `CREATE TABLE IF NOT EXISTS "order_item_voids" (
              "id" TEXT NOT NULL,
              "business_id" TEXT NOT NULL,
              "order_id" TEXT NOT NULL,
              "table_id" TEXT,
              "product_id" TEXT,
              "product_name" VARCHAR(200) NOT NULL,
              "quantity" DECIMAL(12, 3) NOT NULL,
              "unit_price" DOUBLE PRECISION NOT NULL,
              "was_sent" BOOLEAN NOT NULL,
              "reason" TEXT NOT NULL,
              "requested_by" VARCHAR(100) NOT NULL,
              "authorized_by" VARCHAR(100),
              "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "order_item_voids_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "order_item_voids_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "order_item_voids_order_id_fkey" FOREIGN KEY ("order_id") REFERENCES "pos_table_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE
            )`,
          );

          await tx.$executeRawUnsafe(
            `CREATE INDEX IF NOT EXISTS "order_item_voids_business_id_order_id_idx" ON "order_item_voids" ("business_id", "order_id")`,
          );

          this.logger.log(
            `[PrismaService] ✓ 170a - Esquema de rondas de cocina sincronizado (pos_products, businesses, kitchen_rounds, pos_table_order_items, order_item_voids).`,
          );
        },
        { timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ 170a - Advertencia sincronizando esquema de rondas de cocina: ${err.message}`);
    }
  }

  /**
   * 171a - Tablas y columnas para división de cuentas de mesas (por productos o en partes iguales),
   * cobro por subcuenta y deshacer ("rebobinar") división:
   * - pos_table_orders: split_version (int not null default 0), split_mode (varchar(20) null),
   *   discount_percent (decimal(5,2) default 0), discount_amount (decimal(12,2) default 0)
   * - order_sub_accounts: id, business_id, table_order_id, label, status, sale_id, fixed_amount, created_by, created_at
   * - pos_table_order_items: sub_account_id (fk order_sub_accounts)
   * - order_split_log: id, business_id, table_order_id, action, user_id, details, created_at
   * DDL idempotente con advisory lock 1710100.
   */
  private async ensureSplitOrderSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(1710100)`);

          // 1. Columnas en pos_table_orders
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_table_orders" ADD COLUMN IF NOT EXISTS "split_version" INTEGER NOT NULL DEFAULT 0`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_table_orders" ADD COLUMN IF NOT EXISTS "split_mode" VARCHAR(20)`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_table_orders" ADD COLUMN IF NOT EXISTS "discount_percent" DECIMAL(5, 2) DEFAULT 0`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_table_orders" ADD COLUMN IF NOT EXISTS "discount_amount" DECIMAL(12, 2) DEFAULT 0`,
          );

          // 2. Tabla order_sub_accounts
          await tx.$executeRawUnsafe(
            `CREATE TABLE IF NOT EXISTS "order_sub_accounts" (
              "id" TEXT NOT NULL,
              "business_id" TEXT NOT NULL,
              "table_order_id" TEXT NOT NULL,
              "label" VARCHAR(100) NOT NULL,
              "status" VARCHAR(20) NOT NULL DEFAULT 'OPEN',
              "sale_id" TEXT,
              "fixed_amount" DECIMAL(12, 2),
              "created_by" VARCHAR(100) NOT NULL,
              "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "order_sub_accounts_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "order_sub_accounts_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "order_sub_accounts_table_order_id_fkey" FOREIGN KEY ("table_order_id") REFERENCES "pos_table_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "order_sub_accounts_sale_id_fkey" FOREIGN KEY ("sale_id") REFERENCES "pos_sales"("id") ON DELETE SET NULL ON UPDATE CASCADE
            )`,
          );

          await tx.$executeRawUnsafe(
            `CREATE INDEX IF NOT EXISTS "order_sub_accounts_business_id_idx" ON "order_sub_accounts"("business_id")`,
          );
          await tx.$executeRawUnsafe(
            `CREATE INDEX IF NOT EXISTS "order_sub_accounts_table_order_id_idx" ON "order_sub_accounts"("table_order_id")`,
          );

          // 3. Columna sub_account_id en pos_table_order_items
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_table_order_items" ADD COLUMN IF NOT EXISTS "sub_account_id" TEXT`,
          );
          await tx.$executeRawUnsafe(
            `DO $$ BEGIN
              IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_table_order_items_sub_account_id_fkey') THEN
                ALTER TABLE "pos_table_order_items" ADD CONSTRAINT "pos_table_order_items_sub_account_id_fkey" FOREIGN KEY ("sub_account_id") REFERENCES "order_sub_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
              END IF;
            END $$;`,
          );
          await tx.$executeRawUnsafe(
            `CREATE INDEX IF NOT EXISTS "pos_table_order_items_sub_account_id_idx" ON "pos_table_order_items"("sub_account_id")`,
          );

          // 4. Tabla order_split_log
          await tx.$executeRawUnsafe(
            `CREATE TABLE IF NOT EXISTS "order_split_log" (
              "id" TEXT NOT NULL,
              "business_id" TEXT NOT NULL,
              "table_order_id" TEXT NOT NULL,
              "action" VARCHAR(50) NOT NULL,
              "user_id" VARCHAR(100) NOT NULL,
              "details" TEXT,
              "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "order_split_log_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "order_split_log_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "order_split_log_table_order_id_fkey" FOREIGN KEY ("table_order_id") REFERENCES "pos_table_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE
            )`,
          );

          await tx.$executeRawUnsafe(
            `CREATE INDEX IF NOT EXISTS "order_split_log_business_id_idx" ON "order_split_log"("business_id")`,
          );
          await tx.$executeRawUnsafe(
            `CREATE INDEX IF NOT EXISTS "order_split_log_table_order_id_idx" ON "order_split_log"("table_order_id")`,
          );

          this.logger.log(
            `[PrismaService] ✓ 171a - Esquema de división de cuentas sincronizado (pos_table_orders, order_sub_accounts, pos_table_order_items, order_split_log).`,
          );
        },
        { timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ 171a - Advertencia sincronizando esquema de división de cuentas: ${err.message}`);
    }
  }

  /**
   * 175a / 175c / 175d - Membresía con día de cobro fijo (ancla) y gracia de 3 días:
   * - businesses: billing_anchor_day (integer null)
   * Reglas de seguridad:
   * 1. billing_anchor_day: llenar únicamente donde es NULL (nunca sobreescribir valores existentes).
   * 2. endDate: corrección única de la membresía mensual vigente (la última activa por negocio),
   *    controlada por el marcador de migración '_system_migrations' para no volver a correr ni pisar
   *    ajustes manuales posteriores. No toca membresías anuales, canceladas ni historial cerrado.
   */
  private async ensureMembershipBillingSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(1750100)`);

          await tx.$executeRawUnsafe(
            `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "billing_anchor_day" INTEGER`,
          );

          // 175d-api: Llenar ancla únicamente donde es NULL (nunca sobreescribir un valor existente).
          // Deriva el ancla en America/Managua convirtiendo correctamente desde UTC:
          // ((timestamp AT TIME ZONE 'UTC') AT TIME ZONE 'America/Managua')
          // El pago registrado (paidAt) tiene prioridad sobre startDate y createdAt.
          await tx.$executeRawUnsafe(`
            UPDATE "businesses" b
            SET "billing_anchor_day" = EXTRACT(DAY FROM (
              ((
                COALESCE(
                  (SELECT m."paidAt" FROM "memberships" m WHERE m."businessId" = b.id AND m."paidAt" IS NOT NULL ORDER BY m."startDate" ASC LIMIT 1),
                  (SELECT m."startDate" FROM "memberships" m WHERE m."businessId" = b.id ORDER BY m."startDate" ASC LIMIT 1),
                  b."createdAt"
                ) AT TIME ZONE 'UTC') AT TIME ZONE 'America/Managua'
              )
            ))::INTEGER
            WHERE b."billing_anchor_day" IS NULL
          `);

          // 175d-api: Marcador de migración de control para corrección única de endDate
          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "_system_migrations" (
              "id" VARCHAR(100) PRIMARY KEY,
              "executed_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
            )
          `);

          // 175e-api: Migración única para corregir anclas mal calculadas en producción
          const migration175eRun: any[] = await tx.$queryRawUnsafe(
            `SELECT 1 FROM "_system_migrations" WHERE "id" = '175e_recompute_billing_anchors'`,
          );

          if (migration175eRun.length === 0) {
            // 2.a Para todos los negocios con membresías: recalcular billing_anchor_day con la derivación UTC -> Managua
            // y actualizar solo donde el valor guardado difiere del correcto.
            const updatedBusinesses: any[] = await tx.$queryRawUnsafe(`
              UPDATE "businesses" b
              SET "billing_anchor_day" = EXTRACT(DAY FROM (
                ((
                  COALESCE(
                    (SELECT m."paidAt" FROM "memberships" m WHERE m."businessId" = b.id AND m."paidAt" IS NOT NULL ORDER BY m."startDate" ASC LIMIT 1),
                    (SELECT m."startDate" FROM "memberships" m WHERE m."businessId" = b.id ORDER BY m."startDate" ASC LIMIT 1),
                    b."createdAt"
                  ) AT TIME ZONE 'UTC') AT TIME ZONE 'America/Managua'
                )
              ))::INTEGER
              WHERE EXISTS (SELECT 1 FROM "memberships" m WHERE m."businessId" = b.id)
                AND (
                  b."billing_anchor_day" IS NULL
                  OR b."billing_anchor_day" != EXTRACT(DAY FROM (
                    ((
                      COALESCE(
                        (SELECT m."paidAt" FROM "memberships" m WHERE m."businessId" = b.id AND m."paidAt" IS NOT NULL ORDER BY m."startDate" ASC LIMIT 1),
                        (SELECT m."startDate" FROM "memberships" m WHERE m."businessId" = b.id ORDER BY m."startDate" ASC LIMIT 1),
                        b."createdAt"
                      ) AT TIME ZONE 'UTC') AT TIME ZONE 'America/Managua'
                    )
                  ))::INTEGER
                )
              RETURNING b.id, b.name, b."billing_anchor_day";
            `);

            // 2.b Para cada negocio: recalcular endDate de la última membresía ACTIVE mensual
            // con duración entre 25 y 35 días, usando calculateDueDate(startDate, billing_anchor_day), solo donde difiere.
            const businessesWithActiveMem = await tx.business.findMany({
              where: {
                billingAnchorDay: { not: null },
                memberships: { some: { status: MembershipStatus.ACTIVE } },
              },
              select: {
                id: true,
                name: true,
                billingAnchorDay: true,
              },
            });

            const updatedMembershipsList: Array<{ businessName: string; membershipId: string; newEndDate: Date }> = [];

            for (const b of businessesWithActiveMem) {
              if (!b.billingAnchorDay) continue;

              const latestMembership = await tx.membership.findFirst({
                where: {
                  businessId: b.id,
                  status: MembershipStatus.ACTIVE,
                },
                orderBy: { startDate: 'desc' },
              });

              if (!latestMembership) continue;

              const durationDays =
                (latestMembership.endDate.getTime() - latestMembership.startDate.getTime()) /
                (1000 * 60 * 60 * 24);

              // Solo membresías mensuales (~1 mes). No toca anuales, canceladas ni historial.
              if (durationDays >= 25 && durationDays <= 35) {
                const expected = calculateDueDate(latestMembership.startDate, b.billingAnchorDay);
                if (latestMembership.endDate.getTime() !== expected.getTime()) {
                  await tx.membership.update({
                    where: { id: latestMembership.id },
                    data: { endDate: expected },
                  });
                  updatedMembershipsList.push({
                    businessName: b.name,
                    membershipId: latestMembership.id,
                    newEndDate: expected,
                  });
                }
              }
            }

            // 2.d Registrar el marcador
            await tx.$executeRawUnsafe(`
              INSERT INTO "_system_migrations" ("id")
              VALUES ('175e_recompute_billing_anchors')
              ON CONFLICT DO NOTHING
            `);

            this.logger.log(
              `[PrismaService] ✓ 175e - Migración única ejecutada: ${updatedBusinesses.length} negocio(s) y ${updatedMembershipsList.length} membresía(s) corregidos.`,
            );
            if (updatedBusinesses.length > 0) {
              const bizSummary = updatedBusinesses
                .map((b: any) => `${b.name} (ancla -> ${b.billing_anchor_day})`)
                .join(', ');
              this.logger.log(`[PrismaService] 175e - Negocios con ancla corregida: ${bizSummary}`);
            }
          }

          this.logger.log(
            `[PrismaService] ✓ 175e - Esquema de membresías con ancla y gracia sincronizado.`,
          );
        },
        { timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ 175d - Advertencia sincronizando esquema de membresías: ${err.message}`);
    }
  }

  /**
   * 176a - Venta por mayor (precio por mayor según cantidad mínima, activable por negocio):
   * - businesses: wholesale_enabled (boolean not null default false)
   * - pos_products: wholesale_price (decimal null), wholesale_min_qty (decimal null)
   * - pos_sale_items: price_tier (varchar(20) not null default 'RETAIL')
   */
  private async ensureWholesaleSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(1760100)`);

          await tx.$executeRawUnsafe(
            `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "wholesale_enabled" BOOLEAN NOT NULL DEFAULT false`,
          );

          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_products" ADD COLUMN IF NOT EXISTS "wholesale_price" DECIMAL(12, 2)`,
          );

          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_products" ADD COLUMN IF NOT EXISTS "wholesale_min_qty" DECIMAL(12, 3)`,
          );

          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_sale_items" ADD COLUMN IF NOT EXISTS "price_tier" VARCHAR(20) NOT NULL DEFAULT 'RETAIL'`,
          );

          this.logger.log(
            `[PrismaService] ✓ 176a - Esquema de venta por mayor sincronizado (businesses.wholesale_enabled, pos_products.wholesale_*, pos_sale_items.price_tier).`,
          );
        },
        { timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ 176a - Advertencia sincronizando esquema de venta por mayor: ${err.message}`);
    }
  }

  /**
   * 183a - Módulo de Finanzas (cuentas por pagar, abonos a proveedores, gastos operativos por categoría):
   * - Enum PayableAccountStatus (PENDING, PARTIALLY_PAID, PAID, CANCELLED)
   * - pos_payable_accounts: id, businessId, purchaseId (unique), supplierId, originalAmount, balance, status, dueDate, notes, createdAt, updatedAt
   * - pos_supplier_payments: id, payableAccountId, amount, paymentMethod, paidAt, notes, paidByUserId, cashMovementId, isVoided, voidedAt, voidedById, voidReason, createdAt
   * - pos_expense_categories: id, businessId, name, description, color, isDefault, isActive, createdAt, updatedAt
   * - pos_expenses: id, businessId, categoryId, amount, description, expenseDate, paymentMethod, receiptNumber, cashRegisterId, cashMovementId, createdById, isVoided, voidedAt, voidedById, voidReason, createdAt, updatedAt
   * DDL idempotente con advisory lock 1830100.
   */
  private async ensureFinancesSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(1830100)`);

          // 1. Enum PayableAccountStatus
          await tx.$executeRawUnsafe(`
            DO $$ BEGIN
              IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'PayableAccountStatus') THEN
                CREATE TYPE "PayableAccountStatus" AS ENUM ('PENDING', 'PARTIALLY_PAID', 'PAID', 'CANCELLED');
              END IF;
            END $$;
          `);

          // 2. Tabla pos_payable_accounts
          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_payable_accounts" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "purchaseId" TEXT NOT NULL,
              "supplierId" TEXT NOT NULL,
              "originalAmount" DECIMAL(12, 2) NOT NULL,
              "balance" DECIMAL(12, 2) NOT NULL,
              "status" "PayableAccountStatus" NOT NULL DEFAULT 'PENDING',
              "dueDate" TIMESTAMP(3) NOT NULL,
              "notes" TEXT,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_payable_accounts_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_payable_accounts_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_payable_accounts_purchaseId_fkey" FOREIGN KEY ("purchaseId") REFERENCES "pos_purchases"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_payable_accounts_supplierId_fkey" FOREIGN KEY ("supplierId") REFERENCES "pos_suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_payable_accounts_purchaseId_key" ON "pos_payable_accounts"("purchaseId");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_payable_accounts_businessId_status_dueDate_idx" ON "pos_payable_accounts"("businessId", "status", "dueDate");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_payable_accounts_businessId_supplierId_idx" ON "pos_payable_accounts"("businessId", "supplierId");
          `);

          // 3. Tabla pos_supplier_payments
          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_supplier_payments" (
              "id" TEXT NOT NULL,
              "payableAccountId" TEXT NOT NULL,
              "amount" DECIMAL(12, 2) NOT NULL,
              "paymentMethod" "PosPaymentMethod" NOT NULL DEFAULT 'EFECTIVO',
              "paidAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "notes" TEXT,
              "paidByUserId" TEXT NOT NULL,
              "cashMovementId" TEXT,
              "isVoided" BOOLEAN NOT NULL DEFAULT false,
              "voidedAt" TIMESTAMP(3),
              "voidedById" TEXT,
              "voidReason" VARCHAR(300),
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_supplier_payments_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_supplier_payments_payableAccountId_fkey" FOREIGN KEY ("payableAccountId") REFERENCES "pos_payable_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
              CONSTRAINT "pos_supplier_payments_paidByUserId_fkey" FOREIGN KEY ("paidByUserId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
              CONSTRAINT "pos_supplier_payments_voidedById_fkey" FOREIGN KEY ("voidedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
              CONSTRAINT "pos_supplier_payments_cashMovementId_fkey" FOREIGN KEY ("cashMovementId") REFERENCES "pos_cash_movements"("id") ON DELETE SET NULL ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_supplier_payments_cashMovementId_key" ON "pos_supplier_payments"("cashMovementId");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_supplier_payments_payableAccountId_idx" ON "pos_supplier_payments"("payableAccountId");
          `);

          // 4. Tabla pos_expense_categories
          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_expense_categories" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "name" VARCHAR(100) NOT NULL,
              "description" VARCHAR(255),
              "color" VARCHAR(20),
              "isDefault" BOOLEAN NOT NULL DEFAULT false,
              "isActive" BOOLEAN NOT NULL DEFAULT true,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_expense_categories_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_expense_categories_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_expense_categories_businessId_name_key" ON "pos_expense_categories"("businessId", "name");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_expense_categories_businessId_isActive_idx" ON "pos_expense_categories"("businessId", "isActive");
          `);

          // 5. Tabla pos_expenses
          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_expenses" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "categoryId" TEXT NOT NULL,
              "amount" DECIMAL(12, 2) NOT NULL,
              "description" VARCHAR(300) NOT NULL,
              "expenseDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "paymentMethod" "PosPaymentMethod" NOT NULL DEFAULT 'EFECTIVO',
              "receiptNumber" VARCHAR(100),
              "cashRegisterId" TEXT,
              "cashMovementId" TEXT,
              "createdById" TEXT NOT NULL,
              "isVoided" BOOLEAN NOT NULL DEFAULT false,
              "voidedAt" TIMESTAMP(3),
              "voidedById" TEXT,
              "voidReason" VARCHAR(300),
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_expenses_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_expenses_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_expenses_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "pos_expense_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
              CONSTRAINT "pos_expenses_cashRegisterId_fkey" FOREIGN KEY ("cashRegisterId") REFERENCES "pos_cash_registers"("id") ON DELETE SET NULL ON UPDATE CASCADE,
              CONSTRAINT "pos_expenses_cashMovementId_fkey" FOREIGN KEY ("cashMovementId") REFERENCES "pos_cash_movements"("id") ON DELETE SET NULL ON UPDATE CASCADE,
              CONSTRAINT "pos_expenses_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
              CONSTRAINT "pos_expenses_voidedById_fkey" FOREIGN KEY ("voidedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_expenses_cashMovementId_key" ON "pos_expenses"("cashMovementId");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_expenses_businessId_expenseDate_idx" ON "pos_expenses"("businessId", "expenseDate");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_expenses_businessId_categoryId_idx" ON "pos_expenses"("businessId", "categoryId");
          `);

          this.logger.log(
            `[PrismaService] ✓ 183a - Esquema de Finanzas sincronizado (pos_payable_accounts, pos_supplier_payments, pos_expense_categories, pos_expenses).`,
          );
        },
        { timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ 183a - Advertencia sincronizando esquema de Finanzas: ${err.message}`);
    }
  }

  /**
   * 184a - Auditoría de impresiones y configuración del ticket por negocio
   * - pos_print_events: id, businessId, documentType, documentId, eventType, copies, status, sequence, isReprint, userId, deviceId, stationName, cashRegisterId, reason, clientEventId, occurredAt, createdAt
   * - pos_receipt_settings: id, businessId, logoImage, showLogo, headerLines, footerLines, showBusinessName, showAddress, showPhone, showTaxId, showCashier, showCustomer, showTaxBreakdown, paperWidthMm, updatedAt, updatedById
   * DDL idempotente con advisory lock 1840100.
   */
  private async ensurePrintAuditAndReceiptSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(1840100)`);

          // 1. Tabla pos_print_events
          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_print_events" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "documentType" VARCHAR(50) NOT NULL,
              "documentId" VARCHAR(100) NOT NULL,
              "eventType" VARCHAR(20) NOT NULL,
              "copies" TEXT[] NOT NULL DEFAULT '{}',
              "status" VARCHAR(20) NOT NULL,
              "sequence" INTEGER NOT NULL DEFAULT 1,
              "isReprint" BOOLEAN NOT NULL DEFAULT false,
              "userId" TEXT NOT NULL,
              "deviceId" VARCHAR(100),
              "stationName" VARCHAR(100),
              "cashRegisterId" VARCHAR(100),
              "reason" VARCHAR(300),
              "clientEventId" VARCHAR(100) NOT NULL,
              "occurredAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_print_events_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_print_events_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_print_events_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_print_events_businessId_clientEventId_key" ON "pos_print_events"("businessId", "clientEventId");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_print_events_businessId_documentType_documentId_idx" ON "pos_print_events"("businessId", "documentType", "documentId");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_print_events_businessId_occurredAt_idx" ON "pos_print_events"("businessId", "occurredAt");
          `);

          // 2. Tabla pos_receipt_settings
          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_receipt_settings" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "logoImage" TEXT,
              "showLogo" BOOLEAN NOT NULL DEFAULT false,
              "headerLines" TEXT[] NOT NULL DEFAULT '{}',
              "footerLines" TEXT[] NOT NULL DEFAULT '{}',
              "showBusinessName" BOOLEAN NOT NULL DEFAULT true,
              "showAddress" BOOLEAN NOT NULL DEFAULT true,
              "showPhone" BOOLEAN NOT NULL DEFAULT true,
              "showTaxId" BOOLEAN NOT NULL DEFAULT true,
              "showCashier" BOOLEAN NOT NULL DEFAULT true,
              "showCustomer" BOOLEAN NOT NULL DEFAULT true,
              "showTaxBreakdown" BOOLEAN NOT NULL DEFAULT true,
              "showBatches" BOOLEAN NOT NULL DEFAULT false,
              "paperWidthMm" INTEGER NOT NULL DEFAULT 80,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedById" TEXT,
              CONSTRAINT "pos_receipt_settings_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_receipt_settings_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_receipt_settings_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_receipt_settings_businessId_key" ON "pos_receipt_settings"("businessId");
          `);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_receipt_settings" ADD COLUMN IF NOT EXISTS "showBatches" BOOLEAN NOT NULL DEFAULT false;
          `);

          this.logger.log(
            `[PrismaService] ✓ 184a - Esquema de Auditoría de Impresiones y Configuración de Ticket sincronizado (pos_print_events, pos_receipt_settings).`,
          );
        },
        { timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ 184a - Advertencia sincronizando esquema de Auditoría de Impresiones: ${err.message}`);
    }
  }

  /**
   * 186a: DDL idempotente para Control de Lotes y Vencimientos (pos_product_batches, pos_sale_item_batches).
   * DDL con advisory lock 1860100.
   */
  private async ensureBatchesSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(1860100)`);

          // 1. pos_products.tracksBatches
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_products" ADD COLUMN IF NOT EXISTS "tracksBatches" BOOLEAN NOT NULL DEFAULT false;
          `);

          // 2. pos_purchase_items.lotNumber and expiryDate
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_purchase_items" ADD COLUMN IF NOT EXISTS "lotNumber" VARCHAR(100);
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_purchase_items" ADD COLUMN IF NOT EXISTS "expiryDate" DATE;
          `);

          // 3. pos_product_batches
          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_product_batches" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "productId" TEXT NOT NULL,
              "batchNumber" VARCHAR(100) NOT NULL,
              "expiryDate" DATE,
              "quantity" NUMERIC(12, 3) NOT NULL DEFAULT 0,
              "cost" NUMERIC(12, 4),
              "purchaseItemId" TEXT,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_product_batches_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_product_batches_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_product_batches_productId_fkey" FOREIGN KEY ("productId") REFERENCES "pos_products"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_product_batches_purchaseItemId_fkey" FOREIGN KEY ("purchaseItemId") REFERENCES "pos_purchase_items"("id") ON DELETE SET NULL ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_product_batches_businessId_productId_batchNumber_key"
              ON "pos_product_batches"("businessId", "productId", "batchNumber");
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_product_batches_businessId_expiryDate_idx"
              ON "pos_product_batches"("businessId", "expiryDate");
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_product_batches_businessId_productId_quantity_idx"
              ON "pos_product_batches"("businessId", "productId", "quantity");
          `);

          // 4. pos_sale_item_batches
          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_sale_item_batches" (
              "id" TEXT NOT NULL,
              "saleItemId" TEXT NOT NULL,
              "batchId" TEXT NOT NULL,
              "quantity" NUMERIC(12, 3) NOT NULL,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_sale_item_batches_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_sale_item_batches_saleItemId_fkey" FOREIGN KEY ("saleItemId") REFERENCES "pos_sale_items"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_sale_item_batches_batchId_fkey" FOREIGN KEY ("batchId") REFERENCES "pos_product_batches"("id") ON DELETE RESTRICT ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_sale_item_batches_saleItemId_idx"
              ON "pos_sale_item_batches"("saleItemId");
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_sale_item_batches_batchId_idx"
              ON "pos_sale_item_batches"("batchId");
          `);

          // 5. pos_stock_movements.batchId
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_stock_movements" ADD COLUMN IF NOT EXISTS "batchId" TEXT;
          `);
          await tx.$executeRawUnsafe(`
            DO $$
            BEGIN
              IF NOT EXISTS (
                SELECT 1 FROM pg_constraint WHERE conname = 'pos_stock_movements_batchId_fkey'
              ) THEN
                ALTER TABLE "pos_stock_movements" ADD CONSTRAINT "pos_stock_movements_batchId_fkey"
                  FOREIGN KEY ("batchId") REFERENCES "pos_product_batches"("id") ON DELETE SET NULL ON UPDATE CASCADE;
              END IF;
            END $$;
          `);

          this.logger.log(
            `[PrismaService] ✓ 186a - Esquema de Lotes y Vencimientos sincronizado`,
          );
        },
        { timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ 186a - Advertencia sincronizando esquema de Lotes y Vencimientos: ${err.message}`);
    }
  }

  private async ensureCreditInstallmentsSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(1890100)`);

          // 1. pos_policies credit fields
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_policies" ADD COLUMN IF NOT EXISTS "creditInterestEnabled" BOOLEAN NOT NULL DEFAULT false;
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_policies" ADD COLUMN IF NOT EXISTS "creditInterestType" VARCHAR(20) NOT NULL DEFAULT 'FLAT';
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_policies" ADD COLUMN IF NOT EXISTS "creditInterestRate" NUMERIC(5, 2) NOT NULL DEFAULT 0;
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_policies" ADD COLUMN IF NOT EXISTS "creditMaxInstallments" INTEGER NOT NULL DEFAULT 12;
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_policies" ADD COLUMN IF NOT EXISTS "creditAllowedFrequencies" TEXT NOT NULL DEFAULT 'SEMANAL,QUINCENAL,MENSUAL';
          `);

          // 2. pos_credit_accounts snapshot fields
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_credit_accounts" ADD COLUMN IF NOT EXISTS "interestType" VARCHAR(20);
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_credit_accounts" ADD COLUMN IF NOT EXISTS "interestRate" NUMERIC(5, 2);
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_credit_accounts" ADD COLUMN IF NOT EXISTS "interestAmount" NUMERIC(12, 2) NOT NULL DEFAULT 0;
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_credit_accounts" ADD COLUMN IF NOT EXISTS "principalAmount" NUMERIC(12, 2);
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_credit_accounts" ADD COLUMN IF NOT EXISTS "downPaymentAmount" NUMERIC(12, 2) NOT NULL DEFAULT 0;
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_credit_accounts" ADD COLUMN IF NOT EXISTS "installmentsCount" INTEGER NOT NULL DEFAULT 1;
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_credit_accounts" ADD COLUMN IF NOT EXISTS "frequency" VARCHAR(20);
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_credit_accounts" ADD COLUMN IF NOT EXISTS "finalDueDate" TIMESTAMP(3);
          `);

          // 3. pos_credit_payments interest portion
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_credit_payments" ADD COLUMN IF NOT EXISTS "interestPortion" NUMERIC(12, 2) NOT NULL DEFAULT 0;
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_credit_payments" ADD COLUMN IF NOT EXISTS "principalPortion" NUMERIC(12, 2);
          `);

          // 4. Enum CreditInstallmentStatus
          await tx.$executeRawUnsafe(`
            DO $$ BEGIN
              IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'CreditInstallmentStatus') THEN
                CREATE TYPE "CreditInstallmentStatus" AS ENUM ('PENDING', 'PARTIALLY_PAID', 'PAID', 'OVERDUE', 'CANCELLED');
              END IF;
            END $$;
          `);

          // 5. Tabla pos_credit_installments
          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_credit_installments" (
              "id" TEXT NOT NULL,
              "creditAccountId" TEXT NOT NULL,
              "installmentNumber" INTEGER NOT NULL,
              "dueDate" TIMESTAMP(3) NOT NULL,
              "amount" NUMERIC(12, 2) NOT NULL,
              "paidAmount" NUMERIC(12, 2) NOT NULL DEFAULT 0,
              "status" "CreditInstallmentStatus" NOT NULL DEFAULT 'PENDING',
              "paidAt" TIMESTAMP(3),
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_credit_installments_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_credit_installments_creditAccountId_fkey" FOREIGN KEY ("creditAccountId") REFERENCES "pos_credit_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_credit_installments_creditAccountId_installmentNumber_key"
              ON "pos_credit_installments"("creditAccountId", "installmentNumber");
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_credit_installments_creditAccountId_status_dueDate_idx"
              ON "pos_credit_installments"("creditAccountId", "status", "dueDate");
          `);

          this.logger.log('189a - Esquema de Crédito con Cuotas sincronizado');
        },
        { timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ 189a - Advertencia sincronizando esquema de Crédito con Cuotas: ${err.message}`);
    }
  }

  private async ensureReceiptLinksSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(1900100)`);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_receipt_links" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "saleId" TEXT NOT NULL,
              "token" VARCHAR(32) NOT NULL,
              "objectKey" VARCHAR(500) NOT NULL DEFAULT '',
              "fileSize" INTEGER NOT NULL,
              "businessName" VARCHAR(120) NOT NULL,
              "folio" VARCHAR(50) NOT NULL,
              "saleDate" TIMESTAMP(3) NOT NULL,
              "total" DOUBLE PRECISION NOT NULL,
              "currency" VARCHAR(10) NOT NULL,
              "expiresAt" TIMESTAMP(3) NOT NULL,
              "revokedAt" TIMESTAMP(3),
              "viewCount" INTEGER NOT NULL DEFAULT 0,
              "lastViewedAt" TIMESTAMP(3),
              "createdById" TEXT,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_receipt_links_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_receipt_links_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_receipt_links_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "pos_sales"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_receipt_links_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_receipt_links_saleId_key"
              ON "pos_receipt_links"("saleId");
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_receipt_links_token_key"
              ON "pos_receipt_links"("token");
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_receipt_links_businessId_idx"
              ON "pos_receipt_links"("businessId");
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_receipt_links_expiresAt_idx"
              ON "pos_receipt_links"("expiresAt");
          `);

          this.logger.log('190a - Esquema de Comprobantes Digitales sincronizado');
        },
        { timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ 190a - Advertencia sincronizando esquema de Comprobantes Digitales: ${err.message}`);
    }
  }

  /**
   * 206a - Precio de etiqueta, margen sobre costo e IVA por producto
   * - businesses: useListPrice (boolean default false), defaultMarkupPct (double precision null), autoUpdatePriceOnPurchase (boolean default false)
   * - pos_products: listPrice (double precision null), markupPct (double precision null), taxable (boolean default false)
   * - pos_sales: listPriceTotal (double precision default 0), listDiscountTotal (double precision default 0), taxModel (varchar(20) default 'LEGACY')
   * - pos_sale_items: listPrice (double precision null), listPriceDiscount (double precision default 0), manualDiscountShare (double precision default 0), taxable (boolean default false), taxRate (double precision default 0), taxAmount (double precision default 0)
   * DDL idempotente con advisory lock 2060100.
   */
  private async ensureProductTaxAndMarkupSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(2060100)`);

          // 1. businesses
          await tx.$executeRawUnsafe(
            `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "useListPrice" BOOLEAN NOT NULL DEFAULT false`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "defaultMarkupPct" DOUBLE PRECISION`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "autoUpdatePriceOnPurchase" BOOLEAN NOT NULL DEFAULT false`,
          );

          // 2. pos_products
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_products" ADD COLUMN IF NOT EXISTS "listPrice" DOUBLE PRECISION`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_products" ADD COLUMN IF NOT EXISTS "markupPct" DOUBLE PRECISION`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_products" ADD COLUMN IF NOT EXISTS "taxable" BOOLEAN NOT NULL DEFAULT false`,
          );

          // 3. pos_sales
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "listPriceTotal" DOUBLE PRECISION NOT NULL DEFAULT 0`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "listDiscountTotal" DOUBLE PRECISION NOT NULL DEFAULT 0`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "taxModel" VARCHAR(20) NOT NULL DEFAULT 'LEGACY'`,
          );

          // 4. pos_sale_items
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_sale_items" ADD COLUMN IF NOT EXISTS "listPrice" DOUBLE PRECISION`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_sale_items" ADD COLUMN IF NOT EXISTS "listPriceDiscount" DOUBLE PRECISION NOT NULL DEFAULT 0`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_sale_items" ADD COLUMN IF NOT EXISTS "manualDiscountShare" DOUBLE PRECISION NOT NULL DEFAULT 0`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_sale_items" ADD COLUMN IF NOT EXISTS "taxable" BOOLEAN NOT NULL DEFAULT false`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_sale_items" ADD COLUMN IF NOT EXISTS "taxRate" DOUBLE PRECISION NOT NULL DEFAULT 0`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_sale_items" ADD COLUMN IF NOT EXISTS "taxAmount" DOUBLE PRECISION NOT NULL DEFAULT 0`,
          );

          this.logger.log('[PrismaService] ✓ 206a - Esquema de Precio de Etiqueta, Margen e IVA por Producto sincronizado');
        },
        { timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ 206a - Advertencia sincronizando esquema de precio e impuesto: ${err.message}`);
    }
  }

  /**
   * 213a - Venta en dos pasos (rol Vendedor, ticket por cobrar, reserva de stock):
   * - UserRole enum: VENDEDOR
   * - businesses: twoStepSaleEnabled (boolean default false), twoStepTicketTtlHours (int default 4)
   * - pos_products: reservedStock (numeric(12, 3) default 0)
   * - pos_terminals: terminalType (varchar(20) default 'CAJA')
   * - pos_sales: sellerId, sellerName, presaleTicketId, needsReview, reviewReason
   * - pos_sale_items: origin (varchar(20) default 'SELLER')
   * - pos_presale_counters, pos_presale_tickets, pos_presale_ticket_items, pos_presale_ticket_events
   * DDL idempotente con advisory lock 2130100.
   */
  private async ensureTwoStepSaleSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(2130100)`);

          // 1. Enum UserRole
          await tx.$executeRawUnsafe(`ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'VENDEDOR'`);

          // 2. businesses
          await tx.$executeRawUnsafe(
            `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "twoStepSaleEnabled" BOOLEAN NOT NULL DEFAULT false`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "twoStepTicketTtlHours" INTEGER NOT NULL DEFAULT 4`,
          );

          // 3. pos_products
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_products" ADD COLUMN IF NOT EXISTS "reservedStock" NUMERIC(12, 3) NOT NULL DEFAULT 0`,
          );

          // 4. pos_terminals
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_terminals" ADD COLUMN IF NOT EXISTS "terminalType" VARCHAR(20) NOT NULL DEFAULT 'CAJA'`,
          );
          await tx.$executeRawUnsafe(
            `UPDATE "pos_terminals" SET "terminalType" = 'CAJA' WHERE "terminalType" IS NULL`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_terminals" ALTER COLUMN "terminalType" SET DEFAULT 'CAJA'`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_terminals" ALTER COLUMN "terminalType" SET NOT NULL`,
          );

          // 5. pos_sale_items
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_sale_items" ADD COLUMN IF NOT EXISTS "origin" VARCHAR(20) NOT NULL DEFAULT 'SELLER'`,
          );

          // 6. pos_presale_counters
          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_presale_counters" (
              "businessId" TEXT NOT NULL,
              "businessDate" DATE NOT NULL,
              "lastNumber" INTEGER NOT NULL DEFAULT 0,
              CONSTRAINT "pos_presale_counters_pkey" PRIMARY KEY ("businessId", "businessDate"),
              CONSTRAINT "pos_presale_counters_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
            )
          `);

          // 7. pos_presale_tickets
          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_presale_tickets" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "number" INTEGER NOT NULL,
              "businessDate" DATE NOT NULL,
              "displayNumber" VARCHAR(20) NOT NULL,
              "scanCode" VARCHAR(50) NOT NULL,
              "status" VARCHAR(20) NOT NULL DEFAULT 'PENDING',
              "sellerId" TEXT NOT NULL,
              "sellerName" VARCHAR(100) NOT NULL,
              "sellerDeviceId" VARCHAR(100),
              "customerId" TEXT,
              "customerName" VARCHAR(100),
              "notes" TEXT,
              "subtotal" NUMERIC(12, 2) NOT NULL DEFAULT 0,
              "discountAmount" NUMERIC(12, 2) NOT NULL DEFAULT 0,
              "taxAmount" NUMERIC(12, 2) NOT NULL DEFAULT 0,
              "total" NUMERIC(12, 2) NOT NULL DEFAULT 0,
              "listPriceTotal" NUMERIC(12, 2) DEFAULT 0,
              "sentAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "expiresAt" TIMESTAMP(3) NOT NULL,
              "claimedById" TEXT,
              "claimedAt" TIMESTAMP(3),
              "chargedAt" TIMESTAMP(3),
              "chargedById" TEXT,
              "saleId" TEXT,
              "cancelledAt" TIMESTAMP(3),
              "cancelledById" TEXT,
              "cancelReason" TEXT,
              "version" INTEGER NOT NULL DEFAULT 1,
              "clientRequestId" VARCHAR(100),
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_presale_tickets_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_presale_tickets_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_presale_tickets_sellerId_fkey" FOREIGN KEY ("sellerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
              CONSTRAINT "pos_presale_tickets_claimedById_fkey" FOREIGN KEY ("claimedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
              CONSTRAINT "pos_presale_tickets_chargedById_fkey" FOREIGN KEY ("chargedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
              CONSTRAINT "pos_presale_tickets_cancelledById_fkey" FOREIGN KEY ("cancelledById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
              CONSTRAINT "pos_presale_tickets_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE
            )
          `);

          await tx.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "pos_presale_tickets_scanCode_key" ON "pos_presale_tickets"("scanCode")`);
          await tx.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "pos_presale_tickets_businessId_businessDate_number_key" ON "pos_presale_tickets"("businessId", "businessDate", "number")`);
          await tx.$executeRawUnsafe(`CREATE UNIQUE INDEX IF NOT EXISTS "pos_presale_tickets_businessId_clientRequestId_key" ON "pos_presale_tickets"("businessId", "clientRequestId")`);
          await tx.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "pos_presale_tickets_businessId_status_idx" ON "pos_presale_tickets"("businessId", "status")`);
          await tx.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "pos_presale_tickets_businessId_sellerId_idx" ON "pos_presale_tickets"("businessId", "sellerId")`);
          await tx.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "pos_presale_tickets_businessId_businessDate_idx" ON "pos_presale_tickets"("businessId", "businessDate")`);

          // 8. pos_presale_ticket_items
          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_presale_ticket_items" (
              "id" TEXT NOT NULL,
              "ticketId" TEXT NOT NULL,
              "productId" TEXT,
              "productName" VARCHAR(200) NOT NULL,
              "barcode" VARCHAR(100),
              "quantity" NUMERIC(12, 3) NOT NULL,
              "reservedQty" NUMERIC(12, 3) NOT NULL DEFAULT 0,
              "unitPrice" NUMERIC(12, 2) NOT NULL,
              "priceTier" VARCHAR(30) NOT NULL DEFAULT 'RETAIL',
              "listPrice" NUMERIC(12, 2),
              "listPriceDiscount" NUMERIC(12, 2) DEFAULT 0,
              "taxable" BOOLEAN NOT NULL DEFAULT false,
              "taxRate" NUMERIC(5, 2) NOT NULL DEFAULT 0,
              "discount" NUMERIC(12, 2) NOT NULL DEFAULT 0,
              "subtotal" NUMERIC(12, 2) NOT NULL,
              "origin" VARCHAR(20) NOT NULL DEFAULT 'SELLER',
              "removedAt" TIMESTAMP(3),
              "removedById" TEXT,
              "removedReason" TEXT,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_presale_ticket_items_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_presale_ticket_items_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "pos_presale_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_presale_ticket_items_productId_fkey" FOREIGN KEY ("productId") REFERENCES "pos_products"("id") ON DELETE SET NULL ON UPDATE CASCADE,
              CONSTRAINT "pos_presale_ticket_items_removedById_fkey" FOREIGN KEY ("removedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
            )
          `);

          await tx.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "pos_presale_ticket_items_ticketId_idx" ON "pos_presale_ticket_items"("ticketId")`);
          await tx.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "pos_presale_ticket_items_productId_idx" ON "pos_presale_ticket_items"("productId")`);

          // 9. pos_presale_ticket_events
          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_presale_ticket_events" (
              "id" TEXT NOT NULL,
              "ticketId" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "eventType" VARCHAR(30) NOT NULL,
              "userId" TEXT,
              "userRole" VARCHAR(30),
              "details" JSONB,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_presale_ticket_events_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_presale_ticket_events_ticketId_fkey" FOREIGN KEY ("ticketId") REFERENCES "pos_presale_tickets"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_presale_ticket_events_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
            )
          `);

          await tx.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "pos_presale_ticket_events_ticketId_idx" ON "pos_presale_ticket_events"("ticketId")`);
          await tx.$executeRawUnsafe(`CREATE INDEX IF NOT EXISTS "pos_presale_ticket_events_businessId_eventType_idx" ON "pos_presale_ticket_events"("businessId", "eventType")`);

          // 10. pos_sales columns
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "sellerId" TEXT`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "sellerName" VARCHAR(100)`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "presaleTicketId" TEXT`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "needsReview" BOOLEAN NOT NULL DEFAULT false`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "reviewReason" TEXT`,
          );
          await tx.$executeRawUnsafe(
            `CREATE UNIQUE INDEX IF NOT EXISTS "pos_sales_presaleTicketId_key" ON "pos_sales"("presaleTicketId")`,
          );

          // 11. Recalcular reservedStock = suma de líneas activas de tickets de dos pasos + pedidos de preventa (322a)
          await tx.$executeRawUnsafe(`
            DO $$
            BEGIN
              IF to_regclass('public.pos_preorder_items') IS NOT NULL AND to_regclass('public.pos_preorders') IS NOT NULL THEN
                UPDATE pos_products p
                SET "reservedStock" = COALESCE((
                  SELECT SUM(ti."reservedQty")
                  FROM pos_presale_ticket_items ti
                  JOIN pos_presale_tickets t ON t.id = ti."ticketId"
                  WHERE ti."productId" = p.id
                    AND t.status = 'PENDING'
                    AND ti."removedAt" IS NULL
                ), 0) + COALESCE((
                  SELECT SUM(pi."reservedBaseQty")
                  FROM pos_preorder_items pi
                  JOIN pos_preorders po ON po.id = pi."preorderId"
                  WHERE pi."productId" = p.id
                    AND po.status IN ('RAISED', 'PREPARING', 'READY')
                ), 0);
              ELSE
                UPDATE pos_products p
                SET "reservedStock" = COALESCE((
                  SELECT SUM(ti."reservedQty")
                  FROM pos_presale_ticket_items ti
                  JOIN pos_presale_tickets t ON t.id = ti."ticketId"
                  WHERE ti."productId" = p.id
                    AND t.status = 'PENDING'
                    AND ti."removedAt" IS NULL
                ), 0);
              END IF;
            END $$;
          `);

          this.logger.log('[PrismaService] ✓ 213a - Esquema de Venta en dos pasos (tickets, items, reservas, eventos) sincronizado');
        },
        { timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ 213a - Advertencia sincronizando esquema de venta en dos pasos: ${err.message}`);
    }
  }

  /**
   * 218a - Banco en los pagos con tarjeta y transferencia, y control por banco en el cierre:
   * - pos_policies: requireBankCardTransfer (boolean default false)
   * - pos_banks: tabla para bancos por negocio
   * - pos_payments: bankId, bankName
   * - pos_cash_registers: closingBreakdown (JSONB)
   */
  private async ensureBankPaymentsSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(2180100)`);

          // 1. pos_policies.requireBankCardTransfer
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_policies" ADD COLUMN IF NOT EXISTS "requireBankCardTransfer" BOOLEAN NOT NULL DEFAULT false`,
          );

          // 2. pos_banks
          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_banks" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "name" VARCHAR(100) NOT NULL,
              "code" VARCHAR(50),
              "order" INTEGER NOT NULL DEFAULT 0,
              "isActive" BOOLEAN NOT NULL DEFAULT true,
              "isDefault" BOOLEAN NOT NULL DEFAULT false,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_banks_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_banks_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);
          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_banks_businessId_name_key" ON "pos_banks"("businessId", "name");
          `);
          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_banks_businessId_code_key" ON "pos_banks"("businessId", "code") WHERE "code" IS NOT NULL;
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_banks_businessId_isActive_order_idx" ON "pos_banks"("businessId", "isActive", "order");
          `);

          // 3. pos_payments.bankId, bankName
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_payments" ADD COLUMN IF NOT EXISTS "bankId" TEXT`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_payments" ADD COLUMN IF NOT EXISTS "bankName" VARCHAR(100)`,
          );
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_payments_bankId_idx" ON "pos_payments"("bankId");
          `);
          await tx.$executeRawUnsafe(`
            DO $$ BEGIN
              IF NOT EXISTS (
                SELECT 1 FROM pg_constraint WHERE conname = 'pos_payments_bankId_fkey'
              ) THEN
                ALTER TABLE "pos_payments"
                  ADD CONSTRAINT "pos_payments_bankId_fkey"
                  FOREIGN KEY ("bankId") REFERENCES "pos_banks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
              END IF;
            END $$;
          `);

          // 4. pos_credit_payments.bankId, bankName
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_credit_payments" ADD COLUMN IF NOT EXISTS "bankId" TEXT`,
          );
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_credit_payments" ADD COLUMN IF NOT EXISTS "bankName" VARCHAR(100)`,
          );
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_credit_payments_bankId_idx" ON "pos_credit_payments"("bankId");
          `);
          await tx.$executeRawUnsafe(`
            DO $$ BEGIN
              IF NOT EXISTS (
                SELECT 1 FROM pg_constraint WHERE conname = 'pos_credit_payments_bankId_fkey'
              ) THEN
                ALTER TABLE "pos_credit_payments"
                  ADD CONSTRAINT "pos_credit_payments_bankId_fkey"
                  FOREIGN KEY ("bankId") REFERENCES "pos_banks"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
              END IF;
            END $$;
          `);

          // 5. pos_cash_registers.closingBreakdown
          await tx.$executeRawUnsafe(
            `ALTER TABLE "pos_cash_registers" ADD COLUMN IF NOT EXISTS "closingBreakdown" JSONB`,
          );

          this.logger.log('[PrismaService] ✓ 218a - Esquema de bancos en pagos y cierre sincronizado');
        },
        { timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ 218a - Advertencia sincronizando esquema de bancos: ${err.message}`);
    }
  }

  /**
   * 221a - Canales de venta "A domicilio" y "PedidosYa":
   * - PosPaymentMethod enum: PEDIDOSYA_APP
   * - businesses: deliveryChannelEnabled, pedidosYaChannelEnabled, deliveryDefaultFee, deliveryTaxable, deliveryRequireDriver,
   *               pedidosYaCommissionPct, pedidosYaTaxPct, pedidosYaPriceMode, pedidosYaRounding, pedidosYaCapAtListPrice, pedidosYaRequireOrderNumber
   * - pos_sales: deliveryFee, deliveryAddress, deliveryPhone, deliveryReference, deliveryDriverId, deliveryDriverName,
   *              pedidosYaOrderNumber, pedidosYaPaymentMode, pedidosYaCommissionPct, pedidosYaTaxPct, pedidosYaCommissionAmount,
   *              pedidosYaTaxAmount, pedidosYaNetPayout, pedidosYaSettlementStatus, pedidosYaSettlementId
   * - pos_pedidosya_settlements: tabla para registrar depósitos de liquidación de PedidosYa
   */
  private async ensureSalesChannelsSchema(): Promise<void> {
    try {
      // 1. Candado de asesoría PostgreSQL (221001) para arranque concurrente seguro
      await this.withAdvisoryLock(
        221001,
        'ensureSalesChannelsSchema',
        async (tx) => {
        // PosPaymentMethod enum - fuera de multi-transacción para compatibilidad Postgres
        await tx.$executeRawUnsafe(`ALTER TYPE "PosPaymentMethod" ADD VALUE IF NOT EXISTS 'PEDIDOSYA_APP'`);

        // 2. Columnas en businesses
        await tx.$executeRawUnsafe(
          `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "deliveryChannelEnabled" BOOLEAN NOT NULL DEFAULT false`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "pedidosYaChannelEnabled" BOOLEAN NOT NULL DEFAULT false`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "deliveryDefaultFee" DOUBLE PRECISION NOT NULL DEFAULT 0`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "deliveryTaxable" BOOLEAN`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "deliveryRequireDriver" BOOLEAN NOT NULL DEFAULT false`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "pedidosYaCommissionPct" DOUBLE PRECISION NOT NULL DEFAULT 27`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "pedidosYaTaxPct" DOUBLE PRECISION NOT NULL DEFAULT 7`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "pedidosYaPriceMode" VARCHAR(30) NOT NULL DEFAULT 'MANTENER_GANANCIA'`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "pedidosYaRounding" VARCHAR(30) NOT NULL DEFAULT 'REDONDEO_1'`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "pedidosYaCapAtListPrice" BOOLEAN NOT NULL DEFAULT false`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "pedidosYaRequireOrderNumber" BOOLEAN NOT NULL DEFAULT true`,
        );

        // 3. Tabla pos_pedidosya_settlements
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_pedidosya_settlements" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "depositDate" TIMESTAMP(3) NOT NULL,
            "depositAmount" DOUBLE PRECISION NOT NULL,
            "expectedAmount" DOUBLE PRECISION NOT NULL,
            "difference" DOUBLE PRECISION NOT NULL,
            "bankId" TEXT,
            "bankName" VARCHAR(100),
            "reference" VARCHAR(100),
            "notes" TEXT,
            "ordersCount" INTEGER NOT NULL DEFAULT 0,
            "createdById" TEXT,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_pedidosya_settlements_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_pedidosya_settlements_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_pedidosya_settlements_bankId_fkey" FOREIGN KEY ("bankId") REFERENCES "pos_banks"("id") ON DELETE SET NULL ON UPDATE CASCADE
          )
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_pedidosya_settlements_businessId_depositDate_idx"
          ON "pos_pedidosya_settlements"("businessId", "depositDate");
        `);

        // 4. Columnas en pos_sales
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "deliveryFee" DOUBLE PRECISION NOT NULL DEFAULT 0`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "deliveryAddress" VARCHAR(300)`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "deliveryPhone" VARCHAR(30)`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "deliveryReference" VARCHAR(300)`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "deliveryDriverId" TEXT`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "deliveryDriverName" VARCHAR(100)`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "pedidosYaOrderNumber" VARCHAR(50)`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "pedidosYaPaymentMode" VARCHAR(20)`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "pedidosYaCommissionPct" DOUBLE PRECISION`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "pedidosYaTaxPct" DOUBLE PRECISION`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "pedidosYaCommissionAmount" DOUBLE PRECISION`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "pedidosYaTaxAmount" DOUBLE PRECISION`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "pedidosYaNetPayout" DOUBLE PRECISION`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "pedidosYaSettlementStatus" VARCHAR(20) DEFAULT 'PENDIENTE'`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "pedidosYaSettlementId" TEXT`,
        );

        await tx.$executeRawUnsafe(`
          DO $$ BEGIN
            IF NOT EXISTS (
              SELECT 1 FROM pg_constraint WHERE conname = 'pos_sales_pedidosYaSettlementId_fkey'
            ) THEN
              ALTER TABLE "pos_sales"
                ADD CONSTRAINT "pos_sales_pedidosYaSettlementId_fkey"
                FOREIGN KEY ("pedidosYaSettlementId") REFERENCES "pos_pedidosya_settlements"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
          END $$;
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_sales_businessId_pedidosYaSettlementStatus_idx"
          ON "pos_sales"("businessId", "pedidosYaSettlementStatus");
        `);

        // Recrear índice único liberando órdenes canceladas, anuladas o devueltas
        try {
          await tx.$executeRawUnsafe(`
            DROP INDEX IF EXISTS "pos_sales_business_pedidosya_order_idx";
          `);
          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_sales_business_pedidosya_order_idx"
            ON "pos_sales"("businessId", "pedidosYaOrderNumber")
            WHERE "pedidosYaOrderNumber" IS NOT NULL AND "status" NOT IN ('CANCELLED', 'VOIDED', 'RETURNED');
          `);
        } catch (idxErr: any) {
          this.logger.warn(`[PrismaService] ⚠ 221a - Error creando índice pos_sales_business_pedidosya_order_idx: ${idxErr.message}`);
          throw idxErr;
        }

        this.logger.log('[PrismaService] ✓ 221a - Esquema de canales de venta (Domicilio, PedidosYa y Liquidaciones) sincronizado');
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠ 221a - Advertencia sincronizando esquema de canales de venta: ${err.message}`);
    }
  }

  /**
   * 230a - Cierre de caja con descuadre: autorización de encargado y ocultamiento de datos falsos al cajero.
   * - pos_policies:
   *   - cashCloseDiscrepancyPolicy (varchar(20) not null default 'AUTORIZACION')
   *   - cashCloseTolerance (decimal(12,2) not null default 0)
   *   - cashCloseMaxRecounts (integer not null default 1)
   * - pos_cash_registers:
   *   - recountAttempts (integer not null default 0)
   *   - discrepancyReason (varchar(100) null)
   *   - discrepancyNote (text null)
   *   - discrepancyAuthorizedById (text null)
   *   - discrepancyAuthorizedAt (timestamp(3) null)
   * DDL idempotente con advisory lock 230001.
   */
  private async ensureCashCloseAuthSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        230001,
        'ensureCashCloseAuthSchema',
        async (tx) => {
        // 1. Columnas en pos_policies
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_policies" ADD COLUMN IF NOT EXISTS "cashCloseDiscrepancyPolicy" VARCHAR(20) NOT NULL DEFAULT 'AUTORIZACION'`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_policies" ADD COLUMN IF NOT EXISTS "cashCloseTolerance" DECIMAL(12,2) NOT NULL DEFAULT 0`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_policies" ADD COLUMN IF NOT EXISTS "cashCloseMaxRecounts" INTEGER NOT NULL DEFAULT 1`,
        );

        // 2. Columnas en pos_cash_registers
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_cash_registers" ADD COLUMN IF NOT EXISTS "recountAttempts" INTEGER NOT NULL DEFAULT 0`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_cash_registers" ADD COLUMN IF NOT EXISTS "discrepancyReason" VARCHAR(100)`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_cash_registers" ADD COLUMN IF NOT EXISTS "discrepancyNote" TEXT`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_cash_registers" ADD COLUMN IF NOT EXISTS "discrepancyAuthorizedById" TEXT`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_cash_registers" ADD COLUMN IF NOT EXISTS "discrepancyAuthorizedAt" TIMESTAMP(3)`,
        );

        // 3. FK a users si no existe (limpiando primero referencias huérfanas de bases existentes)
        await tx.$executeRawUnsafe(`
          DO $$ BEGIN
            IF NOT EXISTS (
              SELECT 1 FROM pg_constraint WHERE conname = 'pos_cash_registers_discrepancyAuthorizedById_fkey'
            ) THEN
              UPDATE "pos_cash_registers" r
              SET "discrepancyAuthorizedById" = NULL
              WHERE r."discrepancyAuthorizedById" IS NOT NULL
                AND NOT EXISTS (SELECT 1 FROM "users" u WHERE u."id" = r."discrepancyAuthorizedById");

              ALTER TABLE "pos_cash_registers"
                ADD CONSTRAINT "pos_cash_registers_discrepancyAuthorizedById_fkey"
                FOREIGN KEY ("discrepancyAuthorizedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
          END $$;
        `);

        // 4. Índice
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_cash_registers_discrepancyAuthorizedById_idx"
          ON "pos_cash_registers"("discrepancyAuthorizedById");
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠ 230a - Advertencia sincronizando esquema de autorización de cierre de caja: ${err.message}`);
    }
  }

  /**
   * 231a - El turno de caja pertenece a la computadora:
   * - pos_cash_registers:
   *   - deviceId (varchar(100) null)
   *   - deviceName (varchar(150) null)
   *   - Índice único parcial: un solo turno OPEN por (businessId, deviceId) cuando deviceId is not null.
   * DDL idempotente con advisory lock 231001.
   */
  private async ensureDeviceCashRegisterSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        231001,
        'ensureDeviceCashRegisterSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_cash_registers" ADD COLUMN IF NOT EXISTS "deviceId" VARCHAR(100)`,
        );
        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_cash_registers" ADD COLUMN IF NOT EXISTS "deviceName" VARCHAR(150)`,
        );

        // Índice único parcial para garantizar un único turno OPEN por computadora
        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_cash_registers_business_device_open_idx"
          ON "pos_cash_registers"("businessId", "deviceId")
          WHERE "deviceId" IS NOT NULL AND "status" = 'OPEN';
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_cash_registers_businessId_deviceId_idx"
          ON "pos_cash_registers"("businessId", "deviceId");
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠ 231a - Advertencia sincronizando esquema de turnos por computadora: ${err.message}`);
    }
  }

  /**
   * 240a - Sucursales (Fase 1) - Empresa y acceso multi-sucursal:
   * - organizations: id, name, created_at, updated_at
   * - businesses: organization_id (nullable, FK a organizations)
   * - user_business_access: id, user_id, business_id, created_by_id, created_at, unique(user_id, business_id)
   * DDL idempotente con advisory lock 240001.
   */
  private async ensureMultiBranchSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        240001,
        'ensureMultiBranchSchema',
        async (tx) => {
        // 1. Tabla organizations
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "organizations" (
            "id" TEXT NOT NULL,
            "name" VARCHAR(150) NOT NULL,
            "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "organizations_pkey" PRIMARY KEY ("id")
          );
        `);

        // 2. Columna organization_id en businesses
        await tx.$executeRawUnsafe(`
          ALTER TABLE "businesses" ADD COLUMN IF NOT EXISTS "organization_id" TEXT;
        `);

        // Constraint FK businesses -> organizations
        await tx.$executeRawUnsafe(`
          DO $$ BEGIN
            IF NOT EXISTS (
              SELECT 1 FROM pg_constraint WHERE conname = 'businesses_organization_id_fkey'
            ) THEN
              ALTER TABLE "businesses"
              ADD CONSTRAINT "businesses_organization_id_fkey"
              FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
          END $$;
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "businesses_organization_id_idx" ON "businesses"("organization_id");
        `);

        // 3. Tabla user_business_access
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "user_business_access" (
            "id" TEXT NOT NULL,
            "user_id" TEXT NOT NULL,
            "business_id" TEXT NOT NULL,
            "created_by_id" TEXT,
            "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "user_business_access_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "user_business_access_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "user_business_access_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "user_business_access_user_id_business_id_key" UNIQUE ("user_id", "business_id")
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "user_business_access_user_id_idx" ON "user_business_access"("user_id");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "user_business_access_business_id_idx" ON "user_business_access"("business_id");
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 240a - Advertencia sincronizando esquema multi-sucursal: ${err.message}`);
    }
  }

  /**
   * 341a - Sucursales Fase 1 (dueño del grupo y rol por sucursal):
   * - user_business_access: columna role ("UserRole" nullable; nulo = hereda user.role)
   * - organization_owners: id, organization_id, user_id, created_by_id, created_at, unique(organization_id, user_id)
   * DDL idempotente con advisory lock 340001.
   */
  private async ensureMultiBranchPhase1Schema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        340001,
        'ensureMultiBranchPhase1Schema',
        async (tx) => {
        // 1. Columna role opcional en user_business_access
        await tx.$executeRawUnsafe(`
          ALTER TABLE "user_business_access" ADD COLUMN IF NOT EXISTS "role" "UserRole";
        `);

        // 2. Tabla organization_owners
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "organization_owners" (
            "id" TEXT NOT NULL,
            "organization_id" TEXT NOT NULL,
            "user_id" TEXT NOT NULL,
            "created_by_id" TEXT,
            "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "organization_owners_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "organization_owners_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "organization_owners_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "organization_owners_organization_id_user_id_key" UNIQUE ("organization_id", "user_id")
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "organization_owners_organization_id_idx" ON "organization_owners"("organization_id");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "organization_owners_user_id_idx" ON "organization_owners"("user_id");
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 341a - Advertencia sincronizando esquema sucursales fase 1: ${err.message}`);
    }
  }

  /**
   * 341g - Serie offline propia (V1, V2, ...) para equipos registrados en otra sucursal del grupo:
   * - Tabla pos_device_branch_series con UNIQUE(businessId, deviceId) y UNIQUE(businessId, offlineSeriesPrefix)
   * DDL idempotente con advisory lock 340007.
   */
  private async ensureDeviceBranchSeriesSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        340007,
        'ensureDeviceBranchSeriesSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_device_branch_series" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "deviceId" VARCHAR(100) NOT NULL,
            "homeBusinessId" TEXT NOT NULL,
            "offlineSeriesPrefix" VARCHAR(16) NOT NULL,
            "offlineInvoiceCounter" INTEGER NOT NULL DEFAULT 1,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_device_branch_series_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_device_branch_series_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_device_branch_series_homeBusinessId_fkey" FOREIGN KEY ("homeBusinessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_device_branch_series_businessId_deviceId_key" UNIQUE ("businessId", "deviceId"),
            CONSTRAINT "pos_device_branch_series_businessId_offlineSeriesPrefix_key" UNIQUE ("businessId", "offlineSeriesPrefix")
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_device_branch_series_businessId_idx" ON "pos_device_branch_series"("businessId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_device_branch_series_homeBusinessId_idx" ON "pos_device_branch_series"("homeBusinessId");
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 341g - Advertencia sincronizando esquema pos_device_branch_series: ${err.message}`);
    }
  }

  /**
   * 342a - Sucursales Fase 2 (Catálogo compartido — Opción A réplica):
   * - organizations.shared_catalog_enabled (BOOLEAN DEFAULT false)
   * - pos_products.shared_product_id (TEXT), price_overridden (BOOLEAN DEFAULT false)
   * - pos_categories.shared_category_id (TEXT)
   * - pos_product_presentations.shared_presentation_id (TEXT), price_overridden (BOOLEAN DEFAULT false)
   * - Índices únicos parciales por (businessId, shared_product_id), (businessId, shared_category_id), (productId, shared_presentation_id)
   * DDL idempotente con advisory lock 340002.
   */
  private async ensureSharedCatalogSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        340002,
        'ensureSharedCatalogSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "organizations"
          ADD COLUMN IF NOT EXISTS "shared_catalog_enabled" BOOLEAN NOT NULL DEFAULT false;
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_products"
          ADD COLUMN IF NOT EXISTS "shared_product_id" TEXT,
          ADD COLUMN IF NOT EXISTS "price_overridden" BOOLEAN NOT NULL DEFAULT false;
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_categories"
          ADD COLUMN IF NOT EXISTS "shared_category_id" TEXT;
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_product_presentations"
          ADD COLUMN IF NOT EXISTS "shared_presentation_id" TEXT,
          ADD COLUMN IF NOT EXISTS "price_overridden" BOOLEAN NOT NULL DEFAULT false;
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_products_business_shared_product_uq"
          ON "pos_products"("businessId", "shared_product_id")
          WHERE "shared_product_id" IS NOT NULL;
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_categories_business_shared_category_uq"
          ON "pos_categories"("businessId", "shared_category_id")
          WHERE "shared_category_id" IS NOT NULL;
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_product_presentations_product_shared_pres_uq"
          ON "pos_product_presentations"("productId", "shared_presentation_id")
          WHERE "shared_presentation_id" IS NOT NULL;
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_products_shared_product_id_idx"
          ON "pos_products"("shared_product_id")
          WHERE "shared_product_id" IS NOT NULL;
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 342a - Advertencia sincronizando esquema catálogo compartido: ${err.message}`);
    }
  }

  /**
   * 344b - Rastreo de inventario y cuadre de lotes:
   * - Agrega valor REGULARIZACION al enum StockMovementType.
   * DDL idempotente con advisory lock 340008.
   */
  private async ensureInventoryTrackingBatchSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        340008,
        'ensureInventoryTrackingBatchSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'REGULARIZACION';
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 344b - Advertencia sincronizando enum StockMovementType.REGULARIZACION: ${err.message}`);
    }
  }

  /**
   * 343a - Sucursales Fase 3 (Traslados entre sucursales en dos pasos):
   * - Enum StockTransferStatus ('IN_TRANSIT', 'RECEIVED', 'RECEIVED_WITH_DIFF', 'CANCELLED')
   * - organizations.transfer_counter (INTEGER NOT NULL DEFAULT 0)
   * - pos_stock_transfers
   * - pos_stock_transfer_items
   * DDL aditivo e idempotente con advisory lock 340003.
   */
  private async ensureStockTransfersSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        340003,
        'ensureStockTransfersSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'StockTransferStatus') THEN
              CREATE TYPE "StockTransferStatus" AS ENUM ('IN_TRANSIT', 'RECEIVED', 'RECEIVED_WITH_DIFF', 'CANCELLED');
            END IF;
          END $$;
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "organizations"
          ADD COLUMN IF NOT EXISTS "transfer_counter" INTEGER NOT NULL DEFAULT 0;
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_stock_transfers" (
            "id" TEXT NOT NULL,
            "organization_id" TEXT NOT NULL,
            "transfer_number" VARCHAR(30) NOT NULL,
            "from_business_id" TEXT NOT NULL,
            "to_business_id" TEXT NOT NULL,
            "status" "StockTransferStatus" NOT NULL DEFAULT 'IN_TRANSIT',
            "notes" TEXT,
            "receive_notes" TEXT,
            "sent_by_id" TEXT NOT NULL,
            "sent_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "received_by_id" TEXT,
            "received_at" TIMESTAMP(3),
            "cancelled_by_id" TEXT,
            "cancelled_at" TIMESTAMP(3),
            "cancel_reason" TEXT,
            "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_stock_transfers_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_stock_transfers_organization_id_fkey" FOREIGN KEY ("organization_id") REFERENCES "organizations"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_stock_transfers_from_business_id_fkey" FOREIGN KEY ("from_business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_stock_transfers_to_business_id_fkey" FOREIGN KEY ("to_business_id") REFERENCES "businesses"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_stock_transfers_sent_by_id_fkey" FOREIGN KEY ("sent_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_stock_transfers_received_by_id_fkey" FOREIGN KEY ("received_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_stock_transfers_cancelled_by_id_fkey" FOREIGN KEY ("cancelled_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_stock_transfers_organization_id_transfer_number_key"
          ON "pos_stock_transfers"("organization_id", "transfer_number");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_stock_transfers_from_business_id_status_created_at_idx"
          ON "pos_stock_transfers"("from_business_id", "status", "created_at");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_stock_transfers_to_business_id_status_created_at_idx"
          ON "pos_stock_transfers"("to_business_id", "status", "created_at");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_stock_transfers_organization_id_created_at_idx"
          ON "pos_stock_transfers"("organization_id", "created_at");
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_stock_transfer_items" (
            "id" TEXT NOT NULL,
            "transfer_id" TEXT NOT NULL,
            "shared_product_id" TEXT,
            "from_product_id" TEXT NOT NULL,
            "to_product_id" TEXT,
            "product_name_snapshot" VARCHAR(200) NOT NULL,
            "unit_snapshot" VARCHAR(20) NOT NULL,
            "presentation_id" TEXT,
            "presentation_factor" DECIMAL(12,3) NOT NULL DEFAULT 1,
            "qty_sent" DECIMAL(12,3) NOT NULL,
            "qty_received" DECIMAL(12,3),
            "qty_diff" DECIMAL(12,3),
            "diff_reason" TEXT,
            "unit_cost" DECIMAL(12,4),
            CONSTRAINT "pos_stock_transfer_items_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_stock_transfer_items_transfer_id_fkey" FOREIGN KEY ("transfer_id") REFERENCES "pos_stock_transfers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_stock_transfer_items_from_product_id_fkey" FOREIGN KEY ("from_product_id") REFERENCES "pos_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_stock_transfer_items_to_product_id_fkey" FOREIGN KEY ("to_product_id") REFERENCES "pos_products"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_stock_transfer_items_transfer_id_from_product_id_key"
          ON "pos_stock_transfer_items"("transfer_id", "from_product_id");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_stock_transfer_items_transfer_id_idx"
          ON "pos_stock_transfer_items"("transfer_id");
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 343a - Advertencia sincronizando esquema de traslados: ${err.message}`);
    }
  }

  /**
   * 345a - Alta de sucursales desde el asistente de negocio:
   * - organizations.industry_id (TEXT, FK opcional a industries.id)
   * DDL aditivo e idempotente con advisory lock 340009.
   */
  private async ensureOrganizationIndustrySchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        340009,
        'ensureOrganizationIndustrySchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "organizations"
          ADD COLUMN IF NOT EXISTS "industry_id" TEXT;
        `);

        await tx.$executeRawUnsafe(`
          DO $$ BEGIN
            IF NOT EXISTS (
              SELECT 1 FROM pg_constraint WHERE conname = 'organizations_industry_id_fkey'
            ) THEN
              ALTER TABLE "organizations"
              ADD CONSTRAINT "organizations_industry_id_fkey"
              FOREIGN KEY ("industry_id") REFERENCES "industries"("id")
              ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
          END $$;
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "organizations_industry_id_idx"
          ON "organizations"("industry_id");
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 345a - Advertencia sincronizando organizations.industry_id: ${err.message}`);
    }
  }

  /**
   * 244a - Acuerdo comercial por negocio:
   * - Enums: CommercialSaleModality, CommercialPaymentType, CommercialAgreementStatus, CommercialPaymentKind, CommercialEquipmentType, CommercialEquipmentStatus
   * - Tablas: business_commercial_agreements, commercial_installments, commercial_payments, commercial_equipment
   * DDL idempotente con advisory lock 244001.
   */
  private async ensureCommercialAgreementsSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        244001,
        'ensureCommercialAgreementsSchema',
        async (tx) => {
        // 1. Enums
        await tx.$executeRawUnsafe(`
          DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'CommercialSaleModality') THEN
              CREATE TYPE "CommercialSaleModality" AS ENUM ('MEMBRESIA_MENSUAL', 'PAGO_UNICO_SISTEMA', 'COMBO_COMPLETO', 'COMBO_PARCIAL');
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'CommercialPaymentType') THEN
              CREATE TYPE "CommercialPaymentType" AS ENUM ('CONTADO', 'CREDITO');
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'CommercialAgreementStatus') THEN
              CREATE TYPE "CommercialAgreementStatus" AS ENUM ('VIGENTE', 'LIQUIDADO', 'CANCELADO');
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'CommercialPaymentKind') THEN
              CREATE TYPE "CommercialPaymentKind" AS ENUM ('ADELANTO', 'CUOTA', 'PAGO');
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'CommercialEquipmentType') THEN
              CREATE TYPE "CommercialEquipmentType" AS ENUM ('COMPUTADORA', 'MONITOR', 'TECLADO', 'MOUSE', 'IMPRESORA_TERMICA', 'GAVETA_DINERO', 'LECTOR_BARRA', 'IMPRESORA_COCINA', 'TABLET', 'OTRO');
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'CommercialEquipmentStatus') THEN
              CREATE TYPE "CommercialEquipmentStatus" AS ENUM ('PENDIENTE', 'ENTREGADO', 'RETIRADO');
            END IF;
          END $$;
        `);

        // 2. Tabla business_commercial_agreements
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "business_commercial_agreements" (
            "id" TEXT NOT NULL,
            "business_id" TEXT NOT NULL,
            "sale_modality" "CommercialSaleModality" NOT NULL,
            "payment_type" "CommercialPaymentType" NOT NULL DEFAULT 'CONTADO',
            "status" "CommercialAgreementStatus" NOT NULL DEFAULT 'VIGENTE',
            "total_price" DECIMAL(12, 2) NOT NULL,
            "currency" VARCHAR(10) NOT NULL DEFAULT 'USD',
            "down_payment" DECIMAL(12, 2) NOT NULL DEFAULT 0,
            "financed_balance" DECIMAL(12, 2) NOT NULL DEFAULT 0,
            "installments_count" INTEGER NOT NULL DEFAULT 0,
            "first_installment_date" TIMESTAMP(3),
            "grace_days" INTEGER NOT NULL DEFAULT 3,
            "activated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "maintenance_free_months" INTEGER NOT NULL DEFAULT 12,
            "maintenance_free_ends_at" TIMESTAMP(3),
            "maintenance_fee_nio" DECIMAL(10, 2) NOT NULL DEFAULT 550,
            "installation_done_at" TIMESTAMP(3),
            "training_done_at" TIMESTAMP(3),
            "notes" TEXT,
            "created_by" TEXT NOT NULL,
            "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "business_commercial_agreements_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "business_commercial_agreements_business_id_key" UNIQUE ("business_id"),
            CONSTRAINT "business_commercial_agreements_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "business_commercial_agreements_business_id_idx" ON "business_commercial_agreements"("business_id");
        `);

        // 3. Tabla commercial_installments
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "commercial_installments" (
            "id" TEXT NOT NULL,
            "agreement_id" TEXT NOT NULL,
            "installment_number" INTEGER NOT NULL,
            "due_date" TIMESTAMP(3) NOT NULL,
            "amount" DECIMAL(12, 2) NOT NULL,
            "paid_amount" DECIMAL(12, 2) NOT NULL DEFAULT 0,
            "paid_at" TIMESTAMP(3),
            "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "commercial_installments_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "commercial_installments_agreement_id_installment_number_key" UNIQUE ("agreement_id", "installment_number"),
            CONSTRAINT "commercial_installments_agreement_id_fkey" FOREIGN KEY ("agreement_id") REFERENCES "business_commercial_agreements"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "commercial_installments_agreement_id_idx" ON "commercial_installments"("agreement_id");
        `);

        // 4. Tabla commercial_payments
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "commercial_payments" (
            "id" TEXT NOT NULL,
            "agreement_id" TEXT NOT NULL,
            "kind" "CommercialPaymentKind" NOT NULL,
            "amount" DECIMAL(12, 2) NOT NULL,
            "payment_method" "PaymentMethod" NOT NULL DEFAULT 'TRANSFERENCIA',
            "reference_number" VARCHAR(100),
            "payment_proof_url" VARCHAR(500),
            "paid_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "paid_amount_nio" DECIMAL(12, 2),
            "exchange_rate" DECIMAL(10, 4),
            "notes" TEXT,
            "registered_by" TEXT NOT NULL,
            "voided_at" TIMESTAMP(3),
            "voided_by" TEXT,
            "void_reason" VARCHAR(500),
            "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "commercial_payments_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "commercial_payments_agreement_id_fkey" FOREIGN KEY ("agreement_id") REFERENCES "business_commercial_agreements"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "commercial_payments_agreement_id_idx" ON "commercial_payments"("agreement_id");
        `);

        // 5. Tabla commercial_equipment
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "commercial_equipment" (
            "id" TEXT NOT NULL,
            "agreement_id" TEXT NOT NULL,
            "business_id" TEXT NOT NULL,
            "equipment_type" "CommercialEquipmentType" NOT NULL,
            "description" VARCHAR(255),
            "brand" VARCHAR(100) NOT NULL,
            "model" VARCHAR(100) NOT NULL,
            "serial_number" VARCHAR(100) NOT NULL,
            "price" DECIMAL(12, 2),
            "status" "CommercialEquipmentStatus" NOT NULL DEFAULT 'PENDIENTE',
            "delivered_at" TIMESTAMP(3),
            "warranty_ends_at" TIMESTAMP(3),
            "notes" TEXT,
            "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "commercial_equipment_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "commercial_equipment_agreement_id_fkey" FOREIGN KEY ("agreement_id") REFERENCES "business_commercial_agreements"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "commercial_equipment_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "commercial_equipment_agreement_id_idx" ON "commercial_equipment"("agreement_id");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "commercial_equipment_business_id_idx" ON "commercial_equipment"("business_id");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "commercial_equipment_serial_number_idx" ON "commercial_equipment"("serial_number");
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 244a - Advertencia sincronizando esquema de acuerdos comerciales: ${err.message}`);
    }
  }

    /**
   * 247c - Guardar costo histórico por línea de venta:
   * - Columnas: pos_sale_items.unit_cost (NUMERIC), pos_sale_items.cost_source (VARCHAR(20))
   * DDL idempotente con advisory lock 247002.
   */
  private async ensureSaleItemCostSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        247002,
        'ensureSaleItemCostSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_sale_items"
            ADD COLUMN IF NOT EXISTS "unit_cost" NUMERIC,
            ADD COLUMN IF NOT EXISTS "cost_source" VARCHAR(20);
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 247c - Advertencia sincronizando esquema de costo histórico en pos_sale_items: ${err.message}`);
    }
  }

  /**
   * 251a - Caja opcional: requireOpenShiftToSell en pos_policies (booleano, default true)
   * DDL idempotente con advisory lock 251001.
   */
  private async ensurePosPoliciesRequireShiftSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        251001,
        'ensurePosPoliciesRequireShiftSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_policies"
            ADD COLUMN IF NOT EXISTS "requireOpenShiftToSell" BOOLEAN NOT NULL DEFAULT true;
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 251a - Advertencia sincronizando requireOpenShiftToSell en pos_policies: ${err.message}`);
    }
  }

  /**
   * 292a - Descuento en producto y bloqueo de descuento manual por producto en pos_products.
   * DDL idempotente con advisory lock 292001.
   */
  private async ensureProductDiscountSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        292001,
        'ensureProductDiscountSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_products"
            ADD COLUMN IF NOT EXISTS "allow_discount" BOOLEAN NOT NULL DEFAULT true,
            ADD COLUMN IF NOT EXISTS "promo_discount_pct" DOUBLE PRECISION;
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 292a - Advertencia sincronizando descuentos en pos_products: ${err.message}`);
    }
  }


  /**
   * 252b - Membresías: enum MembershipType (PAID, TRIAL) y columna type en memberships
   * DDL idempotente con advisory lock 252002.
   */
  private async ensureMembershipTypeSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        252002,
        'ensureMembershipTypeSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_type WHERE typname = 'MembershipType') THEN
              CREATE TYPE "MembershipType" AS ENUM ('PAID', 'TRIAL');
            END IF;
          END $$;
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "memberships"
            ADD COLUMN IF NOT EXISTS "type" "MembershipType" NOT NULL DEFAULT 'PAID';
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 252b - Advertencia sincronizando type en memberships: ${err.message}`);
    }
  }

  /**
   * 263a - Propina opcional en políticas, ventas, órdenes de mesa, subcuentas y tabla pos_sale_tips
   * DDL idempotente con advisory lock 263001.
   */
  private async ensureTipsSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        263001,
        'ensureTipsSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_policies"
            ADD COLUMN IF NOT EXISTS "tipEnabled" BOOLEAN NOT NULL DEFAULT false,
            ADD COLUMN IF NOT EXISTS "tipDefaultPercent" DECIMAL(5,2) NOT NULL DEFAULT 10;
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_sales"
            ADD COLUMN IF NOT EXISTS "waiterId" TEXT;
        `);
        await tx.$executeRawUnsafe(`
          DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_sales_waiterId_fkey') THEN
              ALTER TABLE "pos_sales"
                ADD CONSTRAINT "pos_sales_waiterId_fkey"
                FOREIGN KEY ("waiterId") REFERENCES "pos_waiters"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
          END $$;
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_sales_waiterId_idx" ON "pos_sales"("waiterId");
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_table_orders"
            ADD COLUMN IF NOT EXISTS "tipMode" VARCHAR(20),
            ADD COLUMN IF NOT EXISTS "tipPercent" DECIMAL(5,2),
            ADD COLUMN IF NOT EXISTS "tipAmount" DECIMAL(12,2),
            ADD COLUMN IF NOT EXISTS "tipCurrency" VARCHAR(10);
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "order_sub_accounts"
            ADD COLUMN IF NOT EXISTS "tipMode" VARCHAR(20),
            ADD COLUMN IF NOT EXISTS "tipPercent" DECIMAL(5,2),
            ADD COLUMN IF NOT EXISTS "tipAmount" DECIMAL(12,2),
            ADD COLUMN IF NOT EXISTS "tipCurrency" VARCHAR(10);
        `);
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_sale_tips" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "saleId" TEXT NOT NULL,
            "cashRegisterId" TEXT,
            "waiterId" TEXT,
            "waiterName" VARCHAR(100),
            "amount" DECIMAL(12,2) NOT NULL,
            "currency" VARCHAR(10) NOT NULL DEFAULT 'NIO',
            "exchangeRate" DECIMAL(10,4),
            "amountBase" DECIMAL(12,2) NOT NULL,
            "paymentMethod" VARCHAR(20) NOT NULL,
            "bankId" TEXT,
            "bankName" VARCHAR(100),
            "reference" VARCHAR(100),
            "status" VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_sale_tips_pkey" PRIMARY KEY ("id")
          );
        `);
        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_sale_tips_saleId_key" ON "pos_sale_tips"("saleId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_sale_tips_businessId_createdAt_idx" ON "pos_sale_tips"("businessId", "createdAt");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_sale_tips_businessId_waiterId_idx" ON "pos_sale_tips"("businessId", "waiterId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_sale_tips_cashRegisterId_idx" ON "pos_sale_tips"("cashRegisterId");
        `);
        await tx.$executeRawUnsafe(`
          DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_sale_tips_businessId_fkey') THEN
              ALTER TABLE "pos_sale_tips" ADD CONSTRAINT "pos_sale_tips_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_sale_tips_saleId_fkey') THEN
              ALTER TABLE "pos_sale_tips" ADD CONSTRAINT "pos_sale_tips_saleId_fkey" FOREIGN KEY ("saleId") REFERENCES "pos_sales"("id") ON DELETE CASCADE ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_sale_tips_cashRegisterId_fkey') THEN
              ALTER TABLE "pos_sale_tips" ADD CONSTRAINT "pos_sale_tips_cashRegisterId_fkey" FOREIGN KEY ("cashRegisterId") REFERENCES "pos_cash_registers"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_sale_tips_waiterId_fkey') THEN
              ALTER TABLE "pos_sale_tips" ADD CONSTRAINT "pos_sale_tips_waiterId_fkey" FOREIGN KEY ("waiterId") REFERENCES "pos_waiters"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_sale_tips_bankId_fkey') THEN
              ALTER TABLE "pos_sale_tips" ADD CONSTRAINT "pos_sale_tips_bankId_fkey" FOREIGN KEY ("bankId") REFERENCES "pos_banks"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
          END $$;
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 263a - Advertencia sincronizando esquema de propinas: ${err.message}`);
    }
  }

  /**
   * 319a - Control de propinas: auditoría/edición/entrega en pos_sale_tips y tabla pos_tip_payouts
   * DDL idempotente con advisory lock 319001.
   */
  private async ensureTipsControlSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        319001,
        'ensureTipsControlSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_tip_payouts" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "cashRegisterId" TEXT NOT NULL,
            "waiterId" TEXT,
            "waiterName" VARCHAR(100) NOT NULL,
            "amountNio" DECIMAL(12,2) NOT NULL DEFAULT 0,
            "amountUsd" DECIMAL(12,2) NOT NULL DEFAULT 0,
            "cashMovementIds" JSONB NOT NULL DEFAULT '[]'::jsonb,
            "createdById" TEXT NOT NULL,
            "clientRequestId" VARCHAR(100) NOT NULL,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_tip_payouts_pkey" PRIMARY KEY ("id")
          );
        `);
        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_tip_payouts_businessId_clientRequestId_key"
            ON "pos_tip_payouts"("businessId", "clientRequestId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_tip_payouts_businessId_waiterId_idx"
            ON "pos_tip_payouts"("businessId", "waiterId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_tip_payouts_cashRegisterId_idx"
            ON "pos_tip_payouts"("cashRegisterId");
        `);
        await tx.$executeRawUnsafe(`
          DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_tip_payouts_businessId_fkey') THEN
              ALTER TABLE "pos_tip_payouts"
                ADD CONSTRAINT "pos_tip_payouts_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_tip_payouts_cashRegisterId_fkey') THEN
              ALTER TABLE "pos_tip_payouts"
                ADD CONSTRAINT "pos_tip_payouts_cashRegisterId_fkey"
                FOREIGN KEY ("cashRegisterId") REFERENCES "pos_cash_registers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_tip_payouts_waiterId_fkey') THEN
              ALTER TABLE "pos_tip_payouts"
                ADD CONSTRAINT "pos_tip_payouts_waiterId_fkey"
                FOREIGN KEY ("waiterId") REFERENCES "pos_waiters"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
          END $$;
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_sale_tips"
            ADD COLUMN IF NOT EXISTS "createdById" TEXT,
            ADD COLUMN IF NOT EXISTS "updatedAt" TIMESTAMP(3),
            ADD COLUMN IF NOT EXISTS "updatedById" TEXT,
            ADD COLUMN IF NOT EXISTS "paidAt" TIMESTAMP(3),
            ADD COLUMN IF NOT EXISTS "paidById" TEXT,
            ADD COLUMN IF NOT EXISTS "payoutId" TEXT;
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_sale_tips_payoutId_idx"
            ON "pos_sale_tips"("payoutId");
        `);
        await tx.$executeRawUnsafe(`
          DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_sale_tips_payoutId_fkey') THEN
              ALTER TABLE "pos_sale_tips"
                ADD CONSTRAINT "pos_sale_tips_payoutId_fkey"
                FOREIGN KEY ("payoutId") REFERENCES "pos_tip_payouts"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
          END $$;
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 319a - Advertencia sincronizando esquema de control de propinas: ${err.message}`);
    }
  }

  /**
   * 320a - Base de Preventa: enum BusinessProductType.PREVENTA, UserRole.PREVENTISTA,
   * columnas preventaMonthlyFee/maxRouteSellers en business_product_subscriptions y tabla pos_preventa_settings.
   * DDL idempotente con advisory lock 320001 (cada ALTER TYPE corre fuera de transacción).
   */
  private async ensurePreventaBaseSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        320001,
        'ensurePreventaBaseSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`ALTER TYPE "BusinessProductType" ADD VALUE IF NOT EXISTS 'PREVENTA'`);
        await tx.$executeRawUnsafe(`ALTER TYPE "UserRole" ADD VALUE IF NOT EXISTS 'PREVENTISTA'`);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "business_product_subscriptions"
            ADD COLUMN IF NOT EXISTS "preventaMonthlyFee" DECIMAL(10,2) DEFAULT 30,
            ADD COLUMN IF NOT EXISTS "maxRouteSellers" INTEGER DEFAULT 4;
        `);
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_preventa_settings" (
            "businessId" TEXT NOT NULL,
            "defaultDeliveryDaysOffset" INTEGER NOT NULL DEFAULT 2,
            "allowSellerPriceEdit" BOOLEAN NOT NULL DEFAULT false,
            "allowSellerDiscounts" BOOLEAN NOT NULL DEFAULT false,
            "creditPolicyOnOverdue" VARCHAR(10) NOT NULL DEFAULT 'WARN',
            "creditPolicyOnLimitExceeded" VARCHAR(10) NOT NULL DEFAULT 'WARN',
            "allowSellerCreditPayments" BOOLEAN NOT NULL DEFAULT false,
            "allowSellerCreateCustomers" BOOLEAN NOT NULL DEFAULT true,
            "requireGpsOnVisit" BOOLEAN NOT NULL DEFAULT false,
            "allowCreditDeliveryWithoutShift" BOOLEAN NOT NULL DEFAULT true,
            "preorderNumberPrefix" VARCHAR(10) NOT NULL DEFAULT 'PV',
            "reservationExpireDays" INTEGER,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_preventa_settings_pkey" PRIMARY KEY ("businessId")
          );
        `);
        await tx.$executeRawUnsafe(`
          DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_preventa_settings_businessId_fkey') THEN
              ALTER TABLE "pos_preventa_settings"
                ADD CONSTRAINT "pos_preventa_settings_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
            END IF;
          END $$;
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 320a - Advertencia sincronizando esquema base de preventa: ${err.message}`);
    }
  }

  /**
   * 321a - Preventa parte 2: tabla pos_routes, columnas de ruta/preventa en customers y tabla pos_route_visits.
   * DDL idempotente con advisory lock 321001.
   */
  private async ensurePreventaRoutesAndVisitsSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        321001,
        'ensurePreventaRoutesAndVisitsSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_routes" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "name" VARCHAR(120) NOT NULL,
            "sellerId" TEXT NOT NULL,
            "visitDays" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
            "visitFrequency" VARCHAR(20) NOT NULL DEFAULT 'WEEKLY',
            "biweeklyAnchorDate" VARCHAR(10),
            "isActive" BOOLEAN NOT NULL DEFAULT true,
            "notes" TEXT,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_routes_pkey" PRIMARY KEY ("id")
          );
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_routes_businessId_isActive_idx" ON "pos_routes"("businessId", "isActive");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_routes_businessId_sellerId_idx" ON "pos_routes"("businessId", "sellerId");
        `);
        await tx.$executeRawUnsafe(`
          DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_routes_businessId_fkey') THEN
              ALTER TABLE "pos_routes"
                ADD CONSTRAINT "pos_routes_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_routes_sellerId_fkey') THEN
              ALTER TABLE "pos_routes"
                ADD CONSTRAINT "pos_routes_sellerId_fkey"
                FOREIGN KEY ("sellerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
            END IF;
          END $$;
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "customers"
            ADD COLUMN IF NOT EXISTS "contactName" VARCHAR(120),
            ADD COLUMN IF NOT EXISTS "whatsapp" VARCHAR(30),
            ADD COLUMN IF NOT EXISTS "municipality" VARCHAR(100),
            ADD COLUMN IF NOT EXISTS "department" VARCHAR(100),
            ADD COLUMN IF NOT EXISTS "routeId" TEXT,
            ADD COLUMN IF NOT EXISTS "visitOrder" INTEGER,
            ADD COLUMN IF NOT EXISTS "assignedSellerId" TEXT,
            ADD COLUMN IF NOT EXISTS "priceTier" VARCHAR(20) NOT NULL DEFAULT 'RETAIL',
            ADD COLUMN IF NOT EXISTS "paymentCondition" VARCHAR(20) NOT NULL DEFAULT 'CONTADO',
            ADD COLUMN IF NOT EXISTS "creditTermDays" INTEGER,
            ADD COLUMN IF NOT EXISTS "isPendingReview" BOOLEAN NOT NULL DEFAULT false,
            ADD COLUMN IF NOT EXISTS "createdById" TEXT;
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "customers_businessId_routeId_idx" ON "customers"("businessId", "routeId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "customers_businessId_assignedSellerId_idx" ON "customers"("businessId", "assignedSellerId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "customers_businessId_isPendingReview_idx" ON "customers"("businessId", "isPendingReview");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "customers_businessId_ruc_idx" ON "customers"("businessId", "ruc");
        `);
        await tx.$executeRawUnsafe(`
          DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'customers_routeId_fkey') THEN
              ALTER TABLE "customers"
                ADD CONSTRAINT "customers_routeId_fkey"
                FOREIGN KEY ("routeId") REFERENCES "pos_routes"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'customers_assignedSellerId_fkey') THEN
              ALTER TABLE "customers"
                ADD CONSTRAINT "customers_assignedSellerId_fkey"
                FOREIGN KEY ("assignedSellerId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
          END $$;
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_route_visits" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "routeId" TEXT,
            "customerId" TEXT NOT NULL,
            "sellerId" TEXT NOT NULL,
            "visitDate" VARCHAR(10) NOT NULL,
            "outcome" VARCHAR(20) NOT NULL DEFAULT 'NO_ORDER',
            "noOrderReason" VARCHAR(30),
            "noOrderNotes" VARCHAR(500),
            "latitude" DOUBLE PRECISION,
            "longitude" DOUBLE PRECISION,
            "visitedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "clientRequestId" VARCHAR(100) NOT NULL,
            CONSTRAINT "pos_route_visits_pkey" PRIMARY KEY ("id")
          );
        `);
        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_route_visits_businessId_clientRequestId_key"
            ON "pos_route_visits"("businessId", "clientRequestId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_route_visits_businessId_sellerId_visitDate_idx"
            ON "pos_route_visits"("businessId", "sellerId", "visitDate");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_route_visits_businessId_customerId_visitDate_idx"
            ON "pos_route_visits"("businessId", "customerId", "visitDate");
        `);
        await tx.$executeRawUnsafe(`
          DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_route_visits_businessId_fkey') THEN
              ALTER TABLE "pos_route_visits"
                ADD CONSTRAINT "pos_route_visits_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_route_visits_routeId_fkey') THEN
              ALTER TABLE "pos_route_visits"
                ADD CONSTRAINT "pos_route_visits_routeId_fkey"
                FOREIGN KEY ("routeId") REFERENCES "pos_routes"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_route_visits_customerId_fkey') THEN
              ALTER TABLE "pos_route_visits"
                ADD CONSTRAINT "pos_route_visits_customerId_fkey"
                FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE CASCADE ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_route_visits_sellerId_fkey') THEN
              ALTER TABLE "pos_route_visits"
                ADD CONSTRAINT "pos_route_visits_sellerId_fkey"
                FOREIGN KEY ("sellerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
            END IF;
          END $$;
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 321a - Advertencia sincronizando esquema de rutas/visitas de preventa: ${err.message}`);
    }
  }

  /**
   * 322a - Preventa parte 3: pos_preorder_counters, pos_preorders, pos_preorder_items, pos_preorder_events,
   * preorderId en pos_route_visits y pos_receipt_links, y recálculo combinado de reservedStock.
   * DDL idempotente con advisory lock 322001.
   */
  private async ensurePreordersSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        322001,
        'ensurePreordersSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_preorder_counters" (
            "businessId" TEXT NOT NULL,
            "lastNumber" INTEGER NOT NULL DEFAULT 0,
            CONSTRAINT "pos_preorder_counters_pkey" PRIMARY KEY ("businessId")
          );
        `);
        await tx.$executeRawUnsafe(`
          DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_preorder_counters_businessId_fkey') THEN
              ALTER TABLE "pos_preorder_counters"
                ADD CONSTRAINT "pos_preorder_counters_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
            END IF;
          END $$;
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_preorders" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "orderNumber" VARCHAR(30) NOT NULL,
            "clientRequestId" VARCHAR(100),
            "customerId" TEXT NOT NULL,
            "routeId" TEXT,
            "sellerId" TEXT NOT NULL,
            "sellerNameSnapshot" VARCHAR(100) NOT NULL,
            "status" VARCHAR(30) NOT NULL DEFAULT 'RAISED',
            "paymentCondition" VARCHAR(20) NOT NULL DEFAULT 'CONTADO',
            "creditTermDays" INTEGER,
            "deliveryDate" VARCHAR(10) NOT NULL,
            "notes" TEXT,
            "subtotal" DECIMAL(12,2) NOT NULL DEFAULT 0,
            "total" DECIMAL(12,2) NOT NULL DEFAULT 0,
            "deliveredTotal" DECIMAL(12,2),
            "saleId" TEXT,
            "notDeliveredReason" VARCHAR(500),
            "cancelReason" VARCHAR(500),
            "creditWarningSnapshot" JSONB,
            "latitude" DOUBLE PRECISION,
            "longitude" DOUBLE PRECISION,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_preorders_pkey" PRIMARY KEY ("id")
          );
        `);
        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_preorders_businessId_orderNumber_key"
            ON "pos_preorders"("businessId", "orderNumber");
        `);
        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_preorders_businessId_clientRequestId_key"
            ON "pos_preorders"("businessId", "clientRequestId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_preorders_businessId_deliveryDate_status_idx"
            ON "pos_preorders"("businessId", "deliveryDate", "status");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_preorders_businessId_sellerId_createdAt_idx"
            ON "pos_preorders"("businessId", "sellerId", "createdAt");
        `);
        await tx.$executeRawUnsafe(`
          DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_preorders_businessId_fkey') THEN
              ALTER TABLE "pos_preorders"
                ADD CONSTRAINT "pos_preorders_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_preorders_customerId_fkey') THEN
              ALTER TABLE "pos_preorders"
                ADD CONSTRAINT "pos_preorders_customerId_fkey"
                FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_preorders_routeId_fkey') THEN
              ALTER TABLE "pos_preorders"
                ADD CONSTRAINT "pos_preorders_routeId_fkey"
                FOREIGN KEY ("routeId") REFERENCES "pos_routes"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_preorders_sellerId_fkey') THEN
              ALTER TABLE "pos_preorders"
                ADD CONSTRAINT "pos_preorders_sellerId_fkey"
                FOREIGN KEY ("sellerId") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
            END IF;
          END $$;
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_preorder_items" (
            "id" TEXT NOT NULL,
            "preorderId" TEXT NOT NULL,
            "productId" TEXT NOT NULL,
            "presentationId" TEXT,
            "productNameSnapshot" VARCHAR(200) NOT NULL,
            "unitNameSnapshot" VARCHAR(60) NOT NULL,
            "unitsPerPresentation" DECIMAL(12,3) NOT NULL DEFAULT 1,
            "orderedQty" DECIMAL(12,3) NOT NULL,
            "preparedQty" DECIMAL(12,3) NOT NULL,
            "deliveredQty" DECIMAL(12,3),
            "bonusQty" DECIMAL(12,3) NOT NULL DEFAULT 0,
            "reservedBaseQty" DECIMAL(12,3) NOT NULL DEFAULT 0,
            "unitPrice" DECIMAL(12,2) NOT NULL,
            "priceTierApplied" VARCHAR(20) NOT NULL DEFAULT 'RETAIL',
            "discountAmount" DECIMAL(12,2) NOT NULL DEFAULT 0,
            "lineTotal" DECIMAL(12,2) NOT NULL,
            "shortageReason" VARCHAR(300),
            "shortageByUserId" TEXT,
            "shortageAt" TIMESTAMP(3),
            CONSTRAINT "pos_preorder_items_pkey" PRIMARY KEY ("id")
          );
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_preorder_items_preorderId_idx" ON "pos_preorder_items"("preorderId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_preorder_items_productId_idx" ON "pos_preorder_items"("productId");
        `);
        await tx.$executeRawUnsafe(`
          DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_preorder_items_preorderId_fkey') THEN
              ALTER TABLE "pos_preorder_items"
                ADD CONSTRAINT "pos_preorder_items_preorderId_fkey"
                FOREIGN KEY ("preorderId") REFERENCES "pos_preorders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_preorder_items_productId_fkey') THEN
              ALTER TABLE "pos_preorder_items"
                ADD CONSTRAINT "pos_preorder_items_productId_fkey"
                FOREIGN KEY ("productId") REFERENCES "pos_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
            END IF;
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_preorder_items_presentationId_fkey') THEN
              ALTER TABLE "pos_preorder_items"
                ADD CONSTRAINT "pos_preorder_items_presentationId_fkey"
                FOREIGN KEY ("presentationId") REFERENCES "pos_product_presentations"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
          END $$;
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_preorder_events" (
            "id" TEXT NOT NULL,
            "preorderId" TEXT NOT NULL,
            "fromStatus" VARCHAR(30),
            "toStatus" VARCHAR(30) NOT NULL,
            "actorId" TEXT NOT NULL,
            "actorName" VARCHAR(100) NOT NULL,
            "actorRole" VARCHAR(30) NOT NULL,
            "note" VARCHAR(500),
            "metadata" JSONB,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_preorder_events_pkey" PRIMARY KEY ("id")
          );
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_preorder_events_preorderId_createdAt_idx"
            ON "pos_preorder_events"("preorderId", "createdAt");
        `);
        await tx.$executeRawUnsafe(`
          DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_preorder_events_preorderId_fkey') THEN
              ALTER TABLE "pos_preorder_events"
                ADD CONSTRAINT "pos_preorder_events_preorderId_fkey"
                FOREIGN KEY ("preorderId") REFERENCES "pos_preorders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
            END IF;
          END $$;
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_route_visits"
            ADD COLUMN IF NOT EXISTS "preorderId" TEXT;
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_receipt_links"
            ADD COLUMN IF NOT EXISTS "preorderId" TEXT;
        `);
        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_receipt_links_preorderId_key"
            ON "pos_receipt_links"("preorderId");
        `);
        await tx.$executeRawUnsafe(`
          DO $$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_receipt_links_preorderId_fkey') THEN
              ALTER TABLE "pos_receipt_links"
                ADD CONSTRAINT "pos_receipt_links_preorderId_fkey"
                FOREIGN KEY ("preorderId") REFERENCES "pos_preorders"("id") ON DELETE CASCADE ON UPDATE CASCADE;
            END IF;
          END $$;
        `);

        // Recálculo combinado al arrancar (PresaleTicket PENDING + PosPreorder RAISED/PREPARING/READY)
        await tx.$executeRawUnsafe(`
          UPDATE pos_products p
          SET "reservedStock" = COALESCE((
            SELECT SUM(ti."reservedQty")
            FROM pos_presale_ticket_items ti
            JOIN pos_presale_tickets t ON t.id = ti."ticketId"
            WHERE ti."productId" = p.id
              AND t.status = 'PENDING'
              AND ti."removedAt" IS NULL
          ), 0) + COALESCE((
            SELECT SUM(pi."reservedBaseQty")
            FROM pos_preorder_items pi
            JOIN pos_preorders po ON po.id = pi."preorderId"
            WHERE pi."productId" = p.id
              AND po.status IN ('RAISED', 'PREPARING', 'READY')
          ), 0);
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 322a - Advertencia sincronizando esquema de pedidos de preventa: ${err.message}`);
    }
  }

  /**
   * 323a - Preventa parte 4: idempotencia de entrega (deliveryClientRequestId en pos_preorders).
   * DDL idempotente con advisory lock 323001.
   */
  private async ensurePreorderDeliverySchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        323001,
        'ensurePreorderDeliverySchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_preorders"
          ADD COLUMN IF NOT EXISTS "deliveryClientRequestId" VARCHAR(100);
        `);
        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_preorders_businessId_deliveryClientRequestId_key"
          ON "pos_preorders"("businessId", "deliveryClientRequestId");
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 323a - Advertencia sincronizando esquema de entrega de preventa: ${err.message}`);
    }
  }

  /**
   * 326a - Offline fase 1: configuración por negocio en business_product_subscriptions
   * (offlineLoginEnabled default true, maxOfflineDays default 3).
   * DDL idempotente con advisory lock 326001.
   */
  private async ensureOfflineLoginSettingsSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        326001,
        'ensureOfflineLoginSettingsSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "business_product_subscriptions"
          ADD COLUMN IF NOT EXISTS "offlineLoginEnabled" BOOLEAN NOT NULL DEFAULT true;
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "business_product_subscriptions"
          ADD COLUMN IF NOT EXISTS "maxOfflineDays" INTEGER NOT NULL DEFAULT 3;
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 326a - Advertencia sincronizando esquema offline fase 1: ${err.message}`);
    }
  }

  /**
   * 332a - Offline fase 2: serie de comprobantes por computadora, capacidades offline,
   * turnos offline (openedOffline/closedOffline/desktopExpectedCash/needsReview),
   * cola única idempotente (pos_offline_operations) y cola de revisión (pos_offline_review_items).
   * DDL idempotente con advisory lock 332001.
   */
  private async ensureOfflinePhase2Schema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        332001,
        'ensureOfflinePhase2Schema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_devices"
          ADD COLUMN IF NOT EXISTS "offlineSeriesPrefix" VARCHAR(16),
          ADD COLUMN IF NOT EXISTS "offlineInvoiceCounter" INTEGER NOT NULL DEFAULT 1;
        `);
        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_devices_business_offline_series_prefix_uq"
          ON "pos_devices"("businessId", "offlineSeriesPrefix")
          WHERE "offlineSeriesPrefix" IS NOT NULL;
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "business_product_subscriptions"
          ADD COLUMN IF NOT EXISTS "offlineCapabilities" JSONB;
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_sales"
          ADD COLUMN IF NOT EXISTS "offlineSeriesPrefix" VARCHAR(16),
          ADD COLUMN IF NOT EXISTS "offlineInvoiceSeq" INTEGER;
        `);
        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_sales_business_offline_series_seq_uq"
          ON "pos_sales"("businessId", "offlineSeriesPrefix", "offlineInvoiceSeq")
          WHERE "offlineSeriesPrefix" IS NOT NULL AND "offlineInvoiceSeq" IS NOT NULL;
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_cash_registers"
          ADD COLUMN IF NOT EXISTS "openedOffline" BOOLEAN NOT NULL DEFAULT false,
          ADD COLUMN IF NOT EXISTS "closedOffline" BOOLEAN NOT NULL DEFAULT false,
          ADD COLUMN IF NOT EXISTS "desktopExpectedCash" DECIMAL(12,2),
          ADD COLUMN IF NOT EXISTS "desktopExpectedCashUsd" DECIMAL(12,2),
          ADD COLUMN IF NOT EXISTS "needsReview" BOOLEAN NOT NULL DEFAULT false,
          ADD COLUMN IF NOT EXISTS "reviewReason" TEXT;
        `);
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_offline_operations" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "deviceId" VARCHAR(100) NOT NULL,
            "clientRequestId" VARCHAR(100) NOT NULL,
            "type" VARCHAR(20) NOT NULL,
            "localId" VARCHAR(100),
            "serverId" VARCHAR(100),
            "status" VARCHAR(20) NOT NULL,
            "code" VARCHAR(60),
            "message" TEXT,
            "offlineUserId" VARCHAR(100),
            "createdAtLocal" TIMESTAMP(3),
            "payloadSummary" JSONB,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_offline_operations_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_offline_operations_businessId_fkey"
              FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );
        `);
        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_offline_operations_businessId_clientRequestId_key"
          ON "pos_offline_operations"("businessId", "clientRequestId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_offline_operations_businessId_deviceId_localId_idx"
          ON "pos_offline_operations"("businessId", "deviceId", "localId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_offline_operations_businessId_deviceId_createdAt_idx"
          ON "pos_offline_operations"("businessId", "deviceId", "createdAt");
        `);
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_offline_review_items" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "entityType" VARCHAR(20) NOT NULL,
            "entityId" VARCHAR(100) NOT NULL,
            "operationType" VARCHAR(20) NOT NULL,
            "clientRequestId" VARCHAR(100),
            "deviceId" VARCHAR(100),
            "deviceName" VARCHAR(100),
            "userId" VARCHAR(100),
            "userName" VARCHAR(120),
            "code" VARCHAR(60) NOT NULL,
            "reason" TEXT NOT NULL,
            "conflictData" JSONB,
            "status" VARCHAR(20) NOT NULL DEFAULT 'PENDING',
            "resolvedAt" TIMESTAMP(3),
            "resolvedById" VARCHAR(100),
            "resolutionNote" TEXT,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_offline_review_items_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_offline_review_items_businessId_fkey"
              FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_offline_review_items_businessId_status_createdAt_idx"
          ON "pos_offline_review_items"("businessId", "status", "createdAt");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_offline_review_items_businessId_entityType_entityId_idx"
          ON "pos_offline_review_items"("businessId", "entityType", "entityId");
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 332a - Advertencia sincronizando esquema offline fase 2: ${err.message}`);
    }
  }

  /**
   * 335a - Offline fase 3: tabla pos_device_barcode_blocks para bloques de códigos
   * de barras EAN-13 internos (prefijo 20) asignados por computadora sin solapamiento.
   * DDL 100% aditivo e idempotente con advisory lock 335001.
   */
  private async ensureOfflinePhase3Schema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        335001,
        'ensureOfflinePhase3Schema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_device_barcode_blocks" (
            "id" TEXT NOT NULL,
            "business_id" TEXT NOT NULL,
            "device_id" VARCHAR(100) NOT NULL,
            "range_start" BIGINT NOT NULL,
            "range_end" BIGINT NOT NULL,
            "next_number" BIGINT NOT NULL,
            "status" VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
            "request_id" VARCHAR(100),
            "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_device_barcode_blocks_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_device_barcode_blocks_business_id_fkey"
              FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );
        `);
        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_device_barcode_blocks_biz_range_uq"
          ON "pos_device_barcode_blocks"("business_id", "range_start", "range_end");
        `);
        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_device_barcode_blocks_biz_dev_req_uq"
          ON "pos_device_barcode_blocks"("business_id", "device_id", "request_id")
          WHERE "request_id" IS NOT NULL;
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_device_barcode_blocks_biz_dev_status_idx"
          ON "pos_device_barcode_blocks"("business_id", "device_id", "status");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_device_barcode_blocks_biz_dev_range_idx"
          ON "pos_device_barcode_blocks"("business_id", "device_id", "range_start", "range_end");
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 335a - Advertencia sincronizando esquema offline fase 3: ${err.message}`);
    }
  }

  /**
   * 336a - Offline fase 4: índice compuesto en pos_credit_accounts para consultas rápidas de saldo
   * y distribución FIFO de abonos offline por cliente.
   * DDL 100% aditivo e idempotente con advisory lock 336001.
   */
  private async ensureOfflinePhase4Schema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        336001,
        'ensureOfflinePhase4Schema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_credit_accounts_biz_cust_status_idx"
          ON "pos_credit_accounts"("businessId", "customerId", "status");
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 336a - Advertencia sincronizando esquema offline fase 4: ${err.message}`);
    }
  }

  /**
   * 328a - Cobro con fecha propia (OWN_PERIOD) por producto agregado en
   * business_product_subscriptions y productType opcional en memberships.
   * DDL idempotente con advisory lock 328001.
   */
  private async ensureProductOwnBillingSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        328001,
        'ensureProductOwnBillingSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "business_product_subscriptions"
          ADD COLUMN IF NOT EXISTS "billingMode" VARCHAR(20) NOT NULL DEFAULT 'WITH_MEMBERSHIP';
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "business_product_subscriptions"
          ADD COLUMN IF NOT EXISTS "ownBillingAnchorDay" INTEGER;
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "business_product_subscriptions"
          ADD COLUMN IF NOT EXISTS "ownPeriodStart" TIMESTAMP(3);
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "business_product_subscriptions"
          ADD COLUMN IF NOT EXISTS "ownPeriodEnd" TIMESTAMP(3);
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "memberships"
          ADD COLUMN IF NOT EXISTS "productType" "BusinessProductType";
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "memberships_businessId_productType_idx"
          ON "memberships"("businessId", "productType");
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 328a - Advertencia sincronizando esquema de cobro propio por producto: ${err.message}`);
    }
  }

  /**
   * 331a - Primera activación real (firstActivatedAt) + prueba gratis por producto
   * (isProductTrial, productTrialEndsAt, postTrialBillingMode, trialUsedAt) en
   * business_product_subscriptions. DDL idempotente con advisory lock 331001.
   */
  private async ensureProductTrialAndFirstActivatedSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        331001,
        'ensureProductTrialAndFirstActivatedSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "business_product_subscriptions"
          ADD COLUMN IF NOT EXISTS "firstActivatedAt" TIMESTAMP(3);
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "business_product_subscriptions"
          ADD COLUMN IF NOT EXISTS "isProductTrial" BOOLEAN NOT NULL DEFAULT false;
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "business_product_subscriptions"
          ADD COLUMN IF NOT EXISTS "productTrialEndsAt" TIMESTAMP(3);
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "business_product_subscriptions"
          ADD COLUMN IF NOT EXISTS "postTrialBillingMode" VARCHAR(20);
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "business_product_subscriptions"
          ADD COLUMN IF NOT EXISTS "trialUsedAt" TIMESTAMP(3);
        `);
        // Backfill idempotente solo donde firstActivatedAt es NULL:
        // usa el primer pago válido que incluya ese producto o, si no existe, activatedAt actual.
        await tx.$executeRawUnsafe(`
          UPDATE "business_product_subscriptions" s
          SET "firstActivatedAt" = COALESCE(
            (
              SELECT MIN(m."startDate")
              FROM "membership_payment_products" mpp
              JOIN "memberships" m ON m."id" = mpp."membershipPaymentId"
              WHERE mpp."businessProductSubscriptionId" = s."id"
                AND m."status" <> 'CANCELLED'
            ),
            s."activatedAt"
          )
          WHERE s."firstActivatedAt" IS NULL
            AND (
              s."activatedAt" IS NOT NULL
              OR EXISTS (
                SELECT 1
                FROM "membership_payment_products" mpp
                WHERE mpp."businessProductSubscriptionId" = s."id"
              )
            );
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[PrismaService] ⚠️ 331a - Advertencia sincronizando esquema de detalle y prueba por producto: ${err.message}`);
    }
  }

  /**
   * 265a - Punto de referencia de entrega propio en customers ("deliveryReference")
   * DDL idempotente con advisory lock 265001.
   */
  private async ensureCustomerDeliveryReferenceSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        265001,
        'ensureCustomerDeliveryReferenceSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "customers"
            ADD COLUMN IF NOT EXISTS "deliveryReference" VARCHAR(300);
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(
        `[PrismaService] ⚠️ 265a - Advertencia sincronizando deliveryReference en customers: ${err.message}`,
      );
    }
  }

  /**
   * 266a - Proformas (cotizaciones) en el POS:
   * - pos_quote_counters
   * - pos_quotes
   * - pos_quote_items
   * - pos_sales."quoteId"
   * DDL idempotente con advisory lock 266001.
   */
  private async ensureQuotesSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        266001,
        'ensureQuotesSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_quote_counters" (
            "businessId" TEXT NOT NULL,
            "lastNumber" INTEGER NOT NULL DEFAULT 0,
            CONSTRAINT "pos_quote_counters_pkey" PRIMARY KEY ("businessId"),
            CONSTRAINT "pos_quote_counters_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_quotes" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "number" INTEGER NOT NULL,
            "quoteNumber" VARCHAR(20) NOT NULL,
            "status" VARCHAR(20) NOT NULL DEFAULT 'DRAFT',
            "createdById" TEXT NOT NULL,
            "createdByName" VARCHAR(100) NOT NULL,
            "customerId" TEXT,
            "customerName" VARCHAR(120),
            "customerPhone" VARCHAR(30),
            "customerRuc" VARCHAR(30),
            "customerAddress" VARCHAR(300),
            "vehicleInfo" VARCHAR(120),
            "validityDays" INTEGER NOT NULL DEFAULT 15,
            "expiresAt" TIMESTAMP(3) NOT NULL,
            "notes" TEXT,
            "conditions" TEXT,
            "subtotal" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "discountAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "listPriceTotal" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "listDiscountTotal" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "taxModel" VARCHAR(20) NOT NULL DEFAULT 'PER_LINE',
            "taxRate" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "taxEnabled" BOOLEAN NOT NULL DEFAULT false,
            "taxIncluded" BOOLEAN NOT NULL DEFAULT false,
            "taxAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "total" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "currency" VARCHAR(10) NOT NULL DEFAULT 'NIO',
            "sentAt" TIMESTAMP(3),
            "acceptedAt" TIMESTAMP(3),
            "convertedAt" TIMESTAMP(3),
            "convertedById" TEXT,
            "convertedSaleId" TEXT,
            "cancelledAt" TIMESTAMP(3),
            "cancelledById" TEXT,
            "cancelReason" VARCHAR(500),
            "expiredAt" TIMESTAMP(3),
            "clientRequestId" VARCHAR(100),
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_quotes_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_quotes_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_quotes_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_quotes_customerId_fkey" FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE,
            CONSTRAINT "pos_quotes_convertedById_fkey" FOREIGN KEY ("convertedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
            CONSTRAINT "pos_quotes_cancelledById_fkey" FOREIGN KEY ("cancelledById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(
          `CREATE UNIQUE INDEX IF NOT EXISTS "pos_quotes_businessId_quoteNumber_key" ON "pos_quotes"("businessId", "quoteNumber");`,
        );
        await tx.$executeRawUnsafe(
          `CREATE UNIQUE INDEX IF NOT EXISTS "pos_quotes_businessId_clientRequestId_key" ON "pos_quotes"("businessId", "clientRequestId");`,
        );
        await tx.$executeRawUnsafe(
          `CREATE UNIQUE INDEX IF NOT EXISTS "pos_quotes_convertedSaleId_key" ON "pos_quotes"("convertedSaleId");`,
        );
        await tx.$executeRawUnsafe(
          `CREATE INDEX IF NOT EXISTS "pos_quotes_businessId_status_expiresAt_idx" ON "pos_quotes"("businessId", "status", "expiresAt");`,
        );
        await tx.$executeRawUnsafe(
          `CREATE INDEX IF NOT EXISTS "pos_quotes_businessId_createdById_idx" ON "pos_quotes"("businessId", "createdById");`,
        );
        await tx.$executeRawUnsafe(
          `CREATE INDEX IF NOT EXISTS "pos_quotes_businessId_customerId_idx" ON "pos_quotes"("businessId", "customerId");`,
        );

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_quote_items" (
            "id" TEXT NOT NULL,
            "quoteId" TEXT NOT NULL,
            "sortOrder" INTEGER NOT NULL DEFAULT 0,
            "productId" TEXT,
            "productName" VARCHAR(200) NOT NULL,
            "barcode" VARCHAR(50),
            "unit" VARCHAR(10) NOT NULL DEFAULT 'UND',
            "itemType" VARCHAR(20) NOT NULL DEFAULT 'PRODUCT',
            "quantity" DECIMAL(12,3) NOT NULL,
            "unitPrice" DOUBLE PRECISION NOT NULL,
            "priceTier" VARCHAR(20) NOT NULL DEFAULT 'RETAIL',
            "priceOverride" BOOLEAN NOT NULL DEFAULT false,
            "discount" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "subtotal" DOUBLE PRECISION NOT NULL,
            "listPrice" DOUBLE PRECISION,
            "listPriceDiscount" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "manualDiscountShare" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "taxable" BOOLEAN NOT NULL DEFAULT false,
            "taxRate" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "taxAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "total" DOUBLE PRECISION NOT NULL DEFAULT 0,
            "notes" VARCHAR(500),
            CONSTRAINT "pos_quote_items_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_quote_items_quoteId_fkey" FOREIGN KEY ("quoteId") REFERENCES "pos_quotes"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_quote_items_productId_fkey" FOREIGN KEY ("productId") REFERENCES "pos_products"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(
          `CREATE INDEX IF NOT EXISTS "pos_quote_items_quoteId_sortOrder_idx" ON "pos_quote_items"("quoteId", "sortOrder");`,
        );
        await tx.$executeRawUnsafe(
          `CREATE INDEX IF NOT EXISTS "pos_quote_items_productId_idx" ON "pos_quote_items"("productId");`,
        );

        await tx.$executeRawUnsafe(
          `ALTER TABLE "pos_sales" ADD COLUMN IF NOT EXISTS "quoteId" TEXT;`,
        );
        await tx.$executeRawUnsafe(
          `CREATE UNIQUE INDEX IF NOT EXISTS "pos_sales_quoteId_key" ON "pos_sales"("quoteId");`,
        );
        await tx.$executeRawUnsafe(`
          DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_sales_quoteId_fkey') THEN
              ALTER TABLE "pos_sales"
                ADD CONSTRAINT "pos_sales_quoteId_fkey"
                FOREIGN KEY ("quoteId") REFERENCES "pos_quotes"("id") ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
          END $$;
        `);

        this.logger.log('[PrismaService] ✓ 266a - Esquema de proformas POS sincronizado');
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(
        `[PrismaService] ⚠ 266a - Advertencia sincronizando esquema de proformas POS: ${err.message}`,
      );
    }
  }

  private async ensureQuoteReceiptLinksSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        266002,
        'ensureQuoteReceiptLinksSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_receipt_links"
            ALTER COLUMN "saleId" DROP NOT NULL;
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_receipt_links"
            ADD COLUMN IF NOT EXISTS "quoteId" TEXT;
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_receipt_links"
            ADD COLUMN IF NOT EXISTS "documentKind" VARCHAR(10) NOT NULL DEFAULT 'SALE';
        `);
        await tx.$executeRawUnsafe(`
          UPDATE "pos_receipt_links"
            SET "documentKind" = 'SALE'
            WHERE "saleId" IS NOT NULL AND ("documentKind" IS NULL OR "documentKind" = '');
        `);
        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_receipt_links_quoteId_key"
            ON "pos_receipt_links"("quoteId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_receipt_links_documentKind_idx"
            ON "pos_receipt_links"("documentKind");
        `);
        await tx.$executeRawUnsafe(`
          DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_receipt_links_quoteId_fkey') THEN
              ALTER TABLE "pos_receipt_links"
                ADD CONSTRAINT "pos_receipt_links_quoteId_fkey"
                FOREIGN KEY ("quoteId") REFERENCES "pos_quotes"("id") ON DELETE CASCADE ON UPDATE CASCADE;
            END IF;
          END $$;
        `);
        await tx.$executeRawUnsafe(`
          DO $$ BEGIN
            IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'pos_receipt_links_document_target_check') THEN
              ALTER TABLE "pos_receipt_links"
                ADD CONSTRAINT "pos_receipt_links_document_target_check"
                CHECK (
                  ("documentKind" = 'SALE' AND "saleId" IS NOT NULL AND "quoteId" IS NULL)
                  OR
                  ("documentKind" = 'QUOTE' AND "quoteId" IS NOT NULL AND "saleId" IS NULL)
                );
            END IF;
          END $$;
        `);

        this.logger.log('[PrismaService] ✓ 266b - Esquema de enlaces públicos para proformas sincronizado');
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(
        `[PrismaService] ⚠ 266b - Advertencia sincronizando enlaces públicos para proformas: ${err.message}`,
      );
    }
  }

  /**
   * 270a - Turnos web por usuario (registerSource: DESKTOP | WEB | MOBILE).
   * DDL idempotente con advisory lock 270001.
   */
  private async ensureWebUserCashRegisterSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        270001,
        'ensureWebUserCashRegisterSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_cash_registers"
            ADD COLUMN IF NOT EXISTS "registerSource" VARCHAR(20) NOT NULL DEFAULT 'DESKTOP';
        `);

        // Backfill idempotente para turnos existentes a partir de pos_devices y deviceName
        await tx.$executeRawUnsafe(`
          UPDATE "pos_cash_registers" r
          SET "registerSource" = 'WEB'
          WHERE r."registerSource" = 'DESKTOP'
            AND (
              EXISTS (
                SELECT 1
                FROM "pos_devices" d
                WHERE d."businessId" = r."businessId"
                  AND d."deviceId" = r."deviceId"
                  AND (UPPER(COALESCE(d."category", '')) = 'WEB' OR LOWER(COALESCE(d."platform", '')) LIKE 'web%')
              )
              OR r."deviceName" IN ('Móvil Web', 'Navegador Web')
              OR r."deviceName" ILIKE 'Caja web · %'
            );
        `);

        await tx.$executeRawUnsafe(`
          UPDATE "pos_cash_registers" r
          SET "registerSource" = 'MOBILE'
          WHERE r."registerSource" = 'DESKTOP'
            AND EXISTS (
              SELECT 1
              FROM "pos_devices" d
              WHERE d."businessId" = r."businessId"
                AND d."deviceId" = r."deviceId"
                AND (UPPER(COALESCE(d."category", '')) = 'MOBILE' OR LOWER(COALESCE(d."platform", '')) LIKE 'mobile%')
            );
        `);

        // Ajustar índice único por dispositivo para que aplique solo a equipos físicos (DESKTOP / MOBILE)
        const devIdxRows: Array<{ indexdef: string }> = await tx.$queryRawUnsafe(`
          SELECT indexdef
          FROM pg_indexes
          WHERE schemaname = current_schema()
            AND indexname = 'pos_cash_registers_business_device_open_idx'
        `);
        if (!devIdxRows.length || !devIdxRows[0].indexdef.includes('registerSource')) {
          await tx.$executeRawUnsafe(`
            DROP INDEX IF EXISTS "pos_cash_registers_business_device_open_idx";
          `);
          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_cash_registers_business_device_open_idx"
            ON "pos_cash_registers"("businessId", "deviceId")
            WHERE "deviceId" IS NOT NULL AND "status" = 'OPEN' AND "registerSource" <> 'WEB';
          `);
        }

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_cash_registers_business_cashier_source_status_idx"
          ON "pos_cash_registers"("businessId", "cashierId", "registerSource", "status");
        `);

        // Verificar si existen turnos web abiertos duplicados del mismo usuario antes de crear el índice único
        const dupWebShifts: Array<{ businessId: string; cashierId: string; cnt: number }> =
          await tx.$queryRawUnsafe(`
            SELECT "businessId", "cashierId", COUNT(*)::int AS cnt
            FROM "pos_cash_registers"
            WHERE "status" = 'OPEN' AND "registerSource" = 'WEB'
            GROUP BY "businessId", "cashierId"
            HAVING COUNT(*) > 1
            LIMIT 1
          `);

        if (dupWebShifts.length === 0) {
          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_cash_registers_business_cashier_web_open_idx"
            ON "pos_cash_registers"("businessId", "cashierId")
            WHERE "status" = 'OPEN' AND "registerSource" = 'WEB';
          `);
        } else {
          this.logger.warn(
            '[PrismaService] ⚠ 270a - Se detectaron turnos web abiertos duplicados (huérfanos); se omite índice único en BD para no bloquear el arranque y se aplica la regla en código.',
          );
        }

        this.logger.log('[PrismaService] ✓ 270a - Esquema de turnos web por usuario sincronizado');
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(
        `[PrismaService] ⚠ 270a - Advertencia sincronizando esquema de turnos web por usuario: ${err.message}`,
      );
    }
  }

  /**
   * 277a - Tablas y columnas para app móvil:
   * - business_product_subscriptions.maxMobileDevices (int not null default 0)
   * - pos_mobile_pairing_codes (tabla de códigos de vinculación)
   * DDL idempotente con advisory lock 2770100.
   */
  private async ensureMobileDevicesSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        2770100,
        'ensureMobileDevicesSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "business_product_subscriptions"
            ADD COLUMN IF NOT EXISTS "maxMobileDevices" INTEGER NOT NULL DEFAULT 0;
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_mobile_pairing_codes" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "codeHash" VARCHAR(100) NOT NULL,
            "expiresAt" TIMESTAMP(3) NOT NULL,
            "createdBy" VARCHAR(100) NOT NULL,
            "isUsed" BOOLEAN NOT NULL DEFAULT false,
            "usedAt" TIMESTAMP(3),
            "usedByDeviceId" VARCHAR(100),
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_mobile_pairing_codes_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_mobile_pairing_codes_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_mobile_pairing_codes_businessId_isUsed_idx"
            ON "pos_mobile_pairing_codes"("businessId", "isUsed");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_mobile_pairing_codes_codeHash_idx"
            ON "pos_mobile_pairing_codes"("codeHash");
        `);

        this.logger.log(
          '[PrismaService] ✓ 277a - Columnas y tablas para app móvil sincronizadas (maxMobileDevices, pos_mobile_pairing_codes).',
        );
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(
        `[PrismaService] ⚠ 277a - Advertencia sincronizando esquema de app móvil: ${err.message}`,
      );
    }
  }

  /**
   * 297a - Archivar equipos revocados (pos_devices.archivedAt).
   * DDL idempotente con advisory lock 2970100.
   */
  private async ensureDeviceArchiveSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        2970100,
        'ensureDeviceArchiveSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_devices"
            ADD COLUMN IF NOT EXISTS "archivedAt" TIMESTAMP(3);
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_devices_businessId_archivedAt_idx"
            ON "pos_devices"("businessId", "archivedAt");
        `);

        this.logger.log(
          '[PrismaService] ✓ 297a - Columna archivedAt e índice de pos_devices sincronizados.',
        );
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(
        `[PrismaService] ⚠ 297a - Advertencia sincronizando esquema de archivado de equipos: ${err.message}`,
      );
    }
  }

  /**
   * 300a - Base de notificaciones push para app móvil (tablas nuevas:
   * pos_push_tokens, pos_push_preferences, pos_push_log).
   * DDL idempotente con advisory lock 3000100, sin tocar tablas existentes.
   */
  private async ensurePushNotificationsSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        3000100,
        'ensurePushNotificationsSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_push_tokens" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "userId" TEXT NOT NULL,
            "deviceId" VARCHAR(100) NOT NULL,
            "token" TEXT NOT NULL,
            "platform" VARCHAR(30) NOT NULL DEFAULT 'android',
            "appVersion" VARCHAR(50),
            "isActive" BOOLEAN NOT NULL DEFAULT true,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "lastSeenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "lastErrorAt" TIMESTAMP(3),
            "lastErrorCode" VARCHAR(100),
            CONSTRAINT "pos_push_tokens_pkey" PRIMARY KEY ("id")
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_push_tokens_deviceId_key"
            ON "pos_push_tokens"("deviceId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_push_tokens_token_key"
            ON "pos_push_tokens"("token");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_push_tokens_businessId_idx"
            ON "pos_push_tokens"("businessId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_push_tokens_userId_idx"
            ON "pos_push_tokens"("userId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_push_tokens_businessId_isActive_idx"
            ON "pos_push_tokens"("businessId", "isActive");
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_push_preferences" (
            "id" TEXT NOT NULL,
            "userId" TEXT NOT NULL,
            "category" VARCHAR(50) NOT NULL,
            "enabled" BOOLEAN NOT NULL DEFAULT true,
            "quietStart" VARCHAR(5),
            "quietEnd" VARCHAR(5),
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_push_preferences_pkey" PRIMARY KEY ("id")
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_push_preferences_userId_category_key"
            ON "pos_push_preferences"("userId", "category");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_push_preferences_userId_idx"
            ON "pos_push_preferences"("userId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_push_log" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "userId" TEXT,
            "deviceId" VARCHAR(100),
            "category" VARCHAR(50) NOT NULL,
            "dedupeKey" VARCHAR(200),
            "status" VARCHAR(20) NOT NULL,
            "errorCode" VARCHAR(100),
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_push_log_pkey" PRIMARY KEY ("id")
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_push_log_businessId_createdAt_idx"
            ON "pos_push_log"("businessId", "createdAt");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_push_log_businessId_dedupeKey_createdAt_idx"
            ON "pos_push_log"("businessId", "dedupeKey", "createdAt");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_push_log_createdAt_idx"
            ON "pos_push_log"("createdAt");
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_user_notifications" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "userId" TEXT NOT NULL,
            "category" VARCHAR(50) NOT NULL,
            "title" VARCHAR(120) NOT NULL,
            "body" VARCHAR(250) NOT NULL,
            "data" JSONB NOT NULL DEFAULT '{}'::jsonb,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "readAt" TIMESTAMP(3),
            CONSTRAINT "pos_user_notifications_pkey" PRIMARY KEY ("id")
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_user_notifications_biz_user_created_idx"
            ON "pos_user_notifications"("businessId", "userId", "createdAt" DESC, "id" DESC);
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_user_notifications_biz_user_unread_idx"
            ON "pos_user_notifications"("businessId", "userId")
            WHERE "readAt" IS NULL;
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_user_notifications_createdAt_idx"
            ON "pos_user_notifications"("createdAt");
        `);

        this.logger.log(
          '[PrismaService] ✓ 300a/300f - Tablas e índices de notificaciones push sincronizados (pos_push_tokens, pos_push_preferences, pos_push_log, pos_user_notifications).',
        );
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(
        `[PrismaService] ⚠ 300a - Advertencia sincronizando esquema de notificaciones push: ${err.message}`,
      );
    }
  }

  /**
   * 267a - "Cuenta pedida" y registro de cuentas de mesa (table_order_bills).
   * DDL idempotente con advisory lock 267001.
   */
  private async ensureTableOrderBillsSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        267001,
        'ensureTableOrderBillsSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_table_orders"
            ADD COLUMN IF NOT EXISTS "bill_status" VARCHAR(20) NOT NULL DEFAULT 'NONE',
            ADD COLUMN IF NOT EXISTS "bill_requested_at" TIMESTAMP(3),
            ADD COLUMN IF NOT EXISTS "bill_requested_by_name" VARCHAR(100),
            ADD COLUMN IF NOT EXISTS "bill_version" INTEGER NOT NULL DEFAULT 0;
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "table_order_bills" (
            "id" TEXT NOT NULL,
            "business_id" TEXT NOT NULL,
            "table_order_id" TEXT NOT NULL,
            "table_id" TEXT NOT NULL,
            "sub_account_id" TEXT,
            "sequence" INTEGER NOT NULL DEFAULT 1,
            "status" VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
            "superseded_reason" VARCHAR(50),
            "superseded_at" TIMESTAMP(3),
            "requested_by_id" VARCHAR(100) NOT NULL,
            "requested_by_role" VARCHAR(30) NOT NULL,
            "requested_by_name" VARCHAR(100) NOT NULL,
            "snapshot" JSONB NOT NULL,
            "client_request_id" VARCHAR(100),
            "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "table_order_bills_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "table_order_bills_business_id_fkey" FOREIGN KEY ("business_id") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "table_order_bills_table_order_id_fkey" FOREIGN KEY ("table_order_id") REFERENCES "pos_table_orders"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "table_order_bills_table_id_fkey" FOREIGN KEY ("table_id") REFERENCES "pos_restaurant_tables"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "table_order_bills_sub_account_id_fkey" FOREIGN KEY ("sub_account_id") REFERENCES "order_sub_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "table_order_bills_business_id_client_request_id_key"
            ON "table_order_bills"("business_id", "client_request_id");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "table_order_bills_table_order_id_created_at_idx"
            ON "table_order_bills"("table_order_id", "created_at" DESC);
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "table_order_bills_business_id_table_order_id_idx"
            ON "table_order_bills"("business_id", "table_order_id");
        `);

        this.logger.log('[PrismaService] ✓ 267a - Esquema de cuentas de mesa (table_order_bills) sincronizado');
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(
        `[PrismaService] ⚠ 267a - Advertencia sincronizando esquema de cuentas de mesa: ${err.message}`,
      );
    }
  }

  private async ensureBusinessProductsBackfilled() {
    try {
      this.logger.log('[PrismaService] Verificando backfill de BusinessProductSubscription...');
      const businesses = await this.business.findMany({
        include: {
          productSubscriptions: true,
        },
      });

      let deliveryCreated = 0;
      let posCreated = 0;
      let carteraCreated = 0;
      let citasCreated = 0;
      let skipped = 0;

      for (const b of businesses) {

        const existingDelivery = b.productSubscriptions.find(
          (s) => s.productType === BusinessProductType.DELIVERY,
        );

        if (!existingDelivery) {
          await this.businessProductSubscription.create({
            data: {
              businessId: b.id,
              productType: BusinessProductType.DELIVERY,
              status: BusinessProductStatus.ACTIVE,
              commissionRate: b.commissionRate,
              altCommissionRate: b.altCommissionRate,
              altCommissionDistanceKm: b.altCommissionDistanceKm,
              dispatchTimeoutMin: b.dispatchTimeoutMin,
              deliveryMonthlyFee: b.businessType === BusinessType.NEGOCIO ? new Prisma.Decimal(35.00) : null,
              activatedAt: b.createdAt,
              activatedBy: 'system-migration',
            },
          });

          await this.businessProductAuditLog.create({
            data: {
              businessId: b.id,
              productType: BusinessProductType.DELIVERY,
              action: BusinessProductAction.ACTIVATED,
              performedBy: 'system-migration',
              reason: 'Backfill inicial automático por migración a productos independientes',
              metadata: {
                initialCommissionRate: b.commissionRate,
                initialAltCommissionRate: b.altCommissionRate,
                initialAltCommissionDistanceKm: b.altCommissionDistanceKm,
                initialDispatchTimeoutMin: b.dispatchTimeoutMin,
              },
            },
          });
          deliveryCreated++;
        }

        const existingPos = b.productSubscriptions.find(
          (s) => s.productType === BusinessProductType.POS,
        );

        if (!existingPos) {
          const isPosActive = b.hasPOS === true;
          await this.businessProductSubscription.create({
            data: {
              businessId: b.id,
              productType: BusinessProductType.POS,
              status: isPosActive ? BusinessProductStatus.ACTIVE : BusinessProductStatus.INACTIVE,
              posVertical: b.posVertical,
              posMonthlyFee: null,
              activatedAt: isPosActive ? b.createdAt : null,
              activatedBy: isPosActive ? 'system-migration' : null,
            },
          });

          if (isPosActive) {
            await this.businessProductAuditLog.create({
              data: {
                businessId: b.id,
                productType: BusinessProductType.POS,
                action: BusinessProductAction.ACTIVATED,
                performedBy: 'system-migration',
                reason: 'Backfill inicial automático por migración a productos independientes (hasPOS activo)',
                metadata: {
                  posVertical: b.posVertical,
                },
              },
            });
          }
          posCreated++;
        }

        const existingCartera = b.productSubscriptions.find(
          (s) => s.productType === BusinessProductType.CARTERA_COBRO,
        );

        if (!existingCartera) {
          const isCarteraActive = (b as any).hasCarteraCobro === true;
          await this.businessProductSubscription.create({
            data: {
              businessId: b.id,
              productType: BusinessProductType.CARTERA_COBRO,
              status: isCarteraActive ? BusinessProductStatus.ACTIVE : BusinessProductStatus.INACTIVE,
              carteraMonthlyFee: null,
              activatedAt: isCarteraActive ? b.createdAt : null,
              activatedBy: isCarteraActive ? 'system-migration' : null,
            },
          });

          if (isCarteraActive) {
            await this.businessProductAuditLog.create({
              data: {
                businessId: b.id,
                productType: BusinessProductType.CARTERA_COBRO,
                action: BusinessProductAction.ACTIVATED,
                performedBy: 'system-migration',
                reason: 'Backfill inicial automático por migración a productos independientes (hasCarteraCobro activo)',
                metadata: {},
              },
            });
          }
          carteraCreated++;
        }

        const existingCitas = b.productSubscriptions.find(
          (s) => s.productType === BusinessProductType.CITAS,
        );

        if (!existingCitas) {
          const isCitasActive = (b as any).hasCitas === true;
          await this.businessProductSubscription.create({
            data: {
              businessId: b.id,
              productType: BusinessProductType.CITAS,
              status: isCitasActive ? BusinessProductStatus.ACTIVE : BusinessProductStatus.INACTIVE,
              citasMonthlyFee: null,
              activatedAt: isCitasActive ? b.createdAt : null,
              activatedBy: isCitasActive ? 'system-migration' : null,
            },
          });

          if (isCitasActive) {
            await this.businessProductAuditLog.create({
              data: {
                businessId: b.id,
                productType: BusinessProductType.CITAS,
                action: BusinessProductAction.ACTIVATED,
                performedBy: 'system-migration',
                reason: 'Backfill inicial automático por migración a productos independientes (hasCitas activo)',
                metadata: {},
              },
            });
          }
          citasCreated++;
        } else {
          skipped++;
        }
      }

      if (deliveryCreated > 0 || posCreated > 0 || carteraCreated > 0 || citasCreated > 0) {
        this.logger.log(
          `[PrismaService] ✓ Backfill completado: ${deliveryCreated} DELIVERY, ${posCreated} POS, ${carteraCreated} CARTERA_COBRO, ${citasCreated} CITAS (${skipped} ya existían).`,
        );
      } else {
        this.logger.log('[PrismaService] ✓ Suscripciones de productos ya estaban sincronizadas para todos los negocios.');
      }

      await this.reconcilePosVertical(businesses);
    } catch (backfillErr: any) {
      this.logger.warn(`[PrismaService] ⚠ Advertencia en backfill automático de productos: ${backfillErr.message}`);
    }
  }

  private async reconcilePosVertical(businesses: any[]) {
    try {
      let reconciled = 0;
      for (const b of businesses) {

        if (!b.posVertical || b.posVertical === 'RETAIL') continue;

        const posSub = b.productSubscriptions.find(
          (s: any) => s.productType === BusinessProductType.POS,
        );

        if (posSub && posSub.posVertical === b.posVertical) continue;

        const previousValue = posSub?.posVertical ?? null;

        await this.businessProductSubscription.updateMany({
          where: { businessId: b.id, productType: BusinessProductType.POS },
          data: { posVertical: b.posVertical },
        });

        this.logger.log(
          `[PrismaService] ✓ posVertical reconciliado: negocio="${b.name}" (${b.id}) ` +
          `suscripción: ${previousValue ?? 'null'} → ${b.posVertical}`,
        );
        reconciled++;
      }

      if (reconciled === 0) {
        this.logger.log('[PrismaService] ✓ posVertical ya sincronizado en todas las suscripciones POS.');
      } else {
        this.logger.log(`[PrismaService] ✓ posVertical reconciliado en ${reconciled} negocio(s).`);
      }
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ Advertencia en reconciliación de posVertical: ${err.message}`);
    }
  }

  private async reconcileProductTrackStock() {
    try {
      this.logger.log('[PrismaService] Verificando backfill de trackStock para productos...');
      const businesses = await this.business.findMany({
        select: {
          id: true,
          name: true,
          posVertical: true,
          productSubscriptions: {
            where: { productType: BusinessProductType.POS },
            select: { posVertical: true },
          },
        },
      });

      let updatedCount = 0;

      for (const b of businesses) {
        const vertical = b.productSubscriptions[0]?.posVertical || b.posVertical || PosVertical.RETAIL;

        if (vertical === PosVertical.RESTAURANTE) {

          const res = await this.product.updateMany({
            where: {
              businessId: b.id,
              stock: { lte: 0 },
              trackStock: true,
            },
            data: {
              trackStock: false,
            },
          });
          if (res.count > 0) {
            this.logger.log(
              `[PrismaService] ✓ Actualizados ${res.count} producto(s) a trackStock=false para el restaurante "${b.name}" (${b.id})`,
            );
            updatedCount += res.count;
          }
        }
      }

      if (updatedCount === 0) {
        this.logger.log('[PrismaService] ✓ trackStock ya sincronizado para todos los productos.');
      } else {
        this.logger.log(`[PrismaService] ✓ Backfill de trackStock completado: ${updatedCount} producto(s) actualizados.`);
      }
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ Advertencia en backfill de trackStock: ${err.message}`);
    }
  }

  private async ensureBusinessSlugsBackfilled() {
    try {
      this.logger.log('[PrismaService] Verificando backfill de slug para businesses...');
      const businessesWithoutSlug = await this.business.findMany({
        where: { slug: null },
        select: { id: true, name: true },
        orderBy: { createdAt: 'asc' },
      });

      if (businessesWithoutSlug.length === 0) {
        this.logger.log('[PrismaService] ✓ Todos los negocios ya tienen slug asignado.');
        return;
      }

      let updatedCount = 0;
      for (const b of businessesWithoutSlug) {
        const uniqueSlug = await this.generateUniqueSlug(b.name, b.id);
        await this.business.update({
          where: { id: b.id },
          data: { slug: uniqueSlug },
        });
        updatedCount++;
      }

      this.logger.log(`[PrismaService] ✓ Backfill de slug completado: ${updatedCount} negocio(s) actualizados.`);
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ Advertencia en backfill de slug: ${err.message}`);
    }
  }

  private async generateUniqueSlug(name: string, businessId: string): Promise<string> {
    const baseSlug = slugify(name);
    let candidate = baseSlug;
    let suffix = 2;

    while (true) {
      const existing = await this.business.findFirst({
        where: {
          slug: candidate,
          id: { not: businessId },
        },
        select: { id: true },
      });

      if (!existing) {
        return candidate;
      }

      candidate = `${baseSlug}-${suffix}`;
      suffix++;
    }
  }

  private async ensureServicesMigrated() {
    try {
      this.logger.log('[PrismaService] Verificando migración de BookingService a Service/ServiceSpecialist...');

      const tableCheck: any = await this.$queryRawUnsafe(`
        SELECT 1 FROM information_schema.tables WHERE table_name = 'booking_services'
      `);
      if (!tableCheck || tableCheck.length === 0) {
        this.logger.log('[PrismaService] Tabla booking_services no existe, nada que migrar.');
        return;
      }

      const totalAppointmentsBefore = await this.appointment.count();

      const legacyServices: any[] = await this.$queryRawUnsafe(`
        SELECT * FROM "booking_services" ORDER BY "createdAt" ASC
      `);

      if (legacyServices.length === 0) {
        this.logger.log('[PrismaService] No hay servicios legacy en booking_services.');
        return;
      }

      const byBiz = new Map<string, Map<string, any[]>>();
      for (const s of legacyServices) {
        let bizMap = byBiz.get(s.businessId);
        if (!bizMap) {
          bizMap = new Map<string, any[]>();
          byBiz.set(s.businessId, bizMap);
        }
        const normName = s.name.trim().toLowerCase();
        const list = bizMap.get(normName) || [];
        list.push(s);
        bizMap.set(normName, list);
      }

      let servicesCreated = 0;
      let servicesMerged = 0;
      let specialistLinksCreated = 0;

      for (const [bizId, bizMap] of byBiz.entries()) {
        for (const [normName, group] of bizMap.entries()) {
          const primaryLegacy = group[0];
          const targetServiceId = primaryLegacy.id;

          const existingService = await this.service.findUnique({
            where: { id: targetServiceId },
          });

          if (!existingService) {
            await this.service.create({
              data: {
                id: targetServiceId,
                businessId: bizId,
                name: primaryLegacy.name,
                description: primaryLegacy.description,
                durationMinutes: primaryLegacy.durationMinutes,
                price: Number(primaryLegacy.price),
                active: primaryLegacy.isActive !== undefined ? primaryLegacy.isActive : true,
                hasCustomSchedule: primaryLegacy.hasCustomSchedule || false,
                createdAt: primaryLegacy.createdAt,
                updatedAt: primaryLegacy.updatedAt,
              },
            });
            servicesCreated++;
          }

          if (group.length > 1) {
            servicesMerged += (group.length - 1);
            this.logger.log(`[PrismaService] Fusión de ${group.length} servicios con nombre "${normName}" en servicio ${targetServiceId}`);
          }

          for (const s of group) {
            if (s.specialistId) {
              const existingLink = await this.serviceSpecialist.findUnique({
                where: {
                  serviceId_specialistId: {
                    serviceId: targetServiceId,
                    specialistId: s.specialistId,
                  },
                },
              });
              if (!existingLink) {
                await this.serviceSpecialist.create({
                  data: {
                    serviceId: targetServiceId,
                    specialistId: s.specialistId,
                  },
                });
                specialistLinksCreated++;
              }
            }

            if (s.specialistId) {
              await this.$executeRawUnsafe(`
                UPDATE "appointments"
                SET "specialistId" = COALESCE("specialistId", '${s.specialistId}'),
                    "serviceId" = '${targetServiceId}'
                WHERE "serviceId" = '${s.id}'
              `);
            } else {
              await this.$executeRawUnsafe(`
                UPDATE "appointments"
                SET "serviceId" = '${targetServiceId}'
                WHERE "serviceId" = '${s.id}'
              `);
            }

            if (s.id !== targetServiceId) {
              await this.$executeRawUnsafe(`
                UPDATE "availability_schedules"
                SET "serviceId" = '${targetServiceId}'
                WHERE "serviceId" = '${s.id}'
              `);
            }
          }
        }
      }

      await this.$executeRawUnsafe(`
        DO $$ BEGIN
          IF EXISTS (
            SELECT 1 FROM pg_constraint c
            JOIN pg_class t ON c.conrelid = t.oid
            WHERE c.conname = 'appointments_serviceId_fkey'
              AND c.confrelid = (SELECT oid FROM pg_class WHERE relname = 'booking_services')
          ) THEN
            ALTER TABLE "appointments" DROP CONSTRAINT "appointments_serviceId_fkey";
          END IF;

          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint WHERE conname = 'appointments_serviceId_fkey'
          ) THEN
            ALTER TABLE "appointments"
              ADD CONSTRAINT "appointments_serviceId_fkey"
              FOREIGN KEY ("serviceId") REFERENCES "services"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
          END IF;

          IF EXISTS (
            SELECT 1 FROM pg_constraint c
            JOIN pg_class t ON c.conrelid = t.oid
            WHERE c.conname = 'availability_schedules_serviceId_fkey'
              AND c.confrelid = (SELECT oid FROM pg_class WHERE relname = 'booking_services')
          ) THEN
            ALTER TABLE "availability_schedules" DROP CONSTRAINT "availability_schedules_serviceId_fkey";
          END IF;

          IF NOT EXISTS (
            SELECT 1 FROM pg_constraint WHERE conname = 'availability_schedules_serviceId_fkey'
          ) THEN
            ALTER TABLE "availability_schedules"
              ADD CONSTRAINT "availability_schedules_serviceId_fkey"
              FOREIGN KEY ("serviceId") REFERENCES "services"("id") ON DELETE CASCADE ON UPDATE CASCADE;
          END IF;
        END $$;
      `);

      const totalAppointmentsAfter = await this.appointment.count();
      if (totalAppointmentsBefore !== totalAppointmentsAfter) {
        throw new Error(
          `¡ALERTA DE INTEGRIDAD! Total de citas antes (${totalAppointmentsBefore}) no coincide con después (${totalAppointmentsAfter})`
        );
      }

      this.logger.log(
        `[PrismaService] ✓ Migración a Service/ServiceSpecialist completada exitosamente. ` +
        `Servicios: ${servicesCreated} creados, ${servicesMerged} fusionados. ` +
        `Especialistas asociados: ${specialistLinksCreated}. Total citas verificadas: ${totalAppointmentsAfter}/${totalAppointmentsBefore}.`
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ Advertencia en migración de servicios: ${err.message}`);
    }
  }

  async ensureProfessionsMigrated() {
    try {
      this.logger.log('[PrismaService] Verificando migración de especialidades de texto libre a Profession...');

      const specialistsWithoutProfession = await this.specialist.findMany({
        where: {
          professionId: null,
          specialty: {
            not: null,
          },
        },
      });

      if (specialistsWithoutProfession.length === 0) {
        this.logger.log('[PrismaService] ✓ Todas las profesiones ya están sincronizadas.');
        return;
      }

      let professionsCreated = 0;
      let specialistsLinked = 0;

      for (const spec of specialistsWithoutProfession) {
        const rawSpecialty = (spec.specialty || '').trim();
        if (!rawSpecialty) continue;

        const professionName = rawSpecialty.length > 60 ? rawSpecialty.slice(0, 60).trim() : rawSpecialty;

        let profession = await this.profession.findFirst({
          where: {
            businessId: spec.businessId,
            name: {
              equals: professionName,
              mode: 'insensitive',
            },
          },
        });

        if (!profession) {
          profession = await this.profession.create({
            data: {
              businessId: spec.businessId,
              name: professionName,
              active: true,
            },
          });
          professionsCreated++;
        }

        await this.specialist.update({
          where: { id: spec.id },
          data: { professionId: profession.id },
        });
        specialistsLinked++;
      }

      this.logger.log(
        `[PrismaService] ✓ Migración a Profession completada. Profesiones creadas: ${professionsCreated}, Especialistas vinculados: ${specialistsLinked}.`
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ Advertencia en migración de profesiones: ${err.message}`);
    }
  }

  private async ensureIndustriesAndFieldTemplatesSeeded() {
    try {
      this.logger.log('[103a Seed] Verificando seed de Industrias y Plantillas de Campos...');

      const industriesSeed = [
        {
          code: 'general',
          name: 'General',
          posVertical: PosVertical.RETAIL,
          order: 1,
          fields: [] as any[],
        },
        {
          code: 'restaurante',
          name: 'Restaurante / Cafetería',
          posVertical: PosVertical.RESTAURANTE,
          order: 2,
          fields: [] as any[],
        },
        {
          code: 'abarrotes',
          name: 'Abarrotería / Pulpería',
          posVertical: PosVertical.RETAIL,
          order: 3,
          fields: [
            { key: 'marca', label: 'Marca', dataType: ProductFieldDataType.TEXT, order: 1 },
            { key: 'contenido', label: 'Contenido', dataType: ProductFieldDataType.TEXT, order: 2 },
            {
              key: 'unidad',
              label: 'Unidad',
              dataType: ProductFieldDataType.SELECT,
              options: ['unidad', 'libra', 'kg', 'caja', 'docena', 'metro', 'litro'],
              order: 3,
            },
          ],
        },
        {
          code: 'farmacia',
          name: 'Farmacia',
          posVertical: PosVertical.RETAIL,
          tracksBatches: true,
          order: 4,
          fields: [
            { key: 'laboratorio', label: 'Laboratorio', dataType: ProductFieldDataType.LIST, allowCreateInline: true, order: 1 },
            { key: 'principio_activo', label: 'Principio activo', dataType: ProductFieldDataType.TEXT, searchable: true, order: 2 },
            { key: 'presentacion', label: 'Presentación', dataType: ProductFieldDataType.LIST, allowCreateInline: true, order: 3 },
            { key: 'requiere_receta', label: 'Requiere receta', dataType: ProductFieldDataType.BOOLEAN, showInPos: true, order: 4 },
          ],
        },
        {
          code: 'ferreteria',
          name: 'Ferretería',
          posVertical: PosVertical.RETAIL,
          order: 5,
          fields: [
            { key: 'marca', label: 'Marca', dataType: ProductFieldDataType.TEXT, order: 1 },
            { key: 'medida', label: 'Medida', dataType: ProductFieldDataType.TEXT, order: 2 },
            {
              key: 'unidad',
              label: 'Unidad',
              dataType: ProductFieldDataType.SELECT,
              options: ['unidad', 'libra', 'kg', 'caja', 'docena', 'metro', 'litro'],
              order: 3,
            },
          ],
        },
        {
          code: 'cosmetica',
          name: 'Cosmetiquería',
          posVertical: PosVertical.RETAIL,
          order: 6,
          fields: [
            { key: 'marca', label: 'Marca', dataType: ProductFieldDataType.TEXT, order: 1 },
            { key: 'linea', label: 'Línea', dataType: ProductFieldDataType.TEXT, order: 2 },
            { key: 'tono_color', label: 'Tono / Color', dataType: ProductFieldDataType.TEXT, order: 3 },
            { key: 'contenido', label: 'Contenido', dataType: ProductFieldDataType.TEXT, order: 4 },
          ],
        },
        {
          code: 'ropa_calzado',
          name: 'Ropa y calzado',
          posVertical: PosVertical.RETAIL,
          order: 7,
          fields: [
            { key: 'marca', label: 'Marca', dataType: ProductFieldDataType.TEXT, order: 1 },
            {
              key: 'talla',
              label: 'Talla',
              dataType: ProductFieldDataType.SELECT,
              options: ['XS', 'S', 'M', 'L', 'XL', 'XXL'],
              order: 2,
            },
            { key: 'color', label: 'Color', dataType: ProductFieldDataType.TEXT, order: 3 },
            {
              key: 'genero',
              label: 'Género',
              dataType: ProductFieldDataType.SELECT,
              options: ['Hombre', 'Mujer', 'Unisex', 'Niño', 'Niña'],
              order: 4,
            },
            { key: 'temporada', label: 'Temporada', dataType: ProductFieldDataType.TEXT, order: 5 },
          ],
        },
        {
          code: 'taller',
          name: 'Taller / Servicios automotrices (POS: Taller)',
          posVertical: PosVertical.RETAIL,
          order: 8,
          fields: [] as any[],
        },
      ];

      for (const item of industriesSeed) {
        const industry = await (this as any).industry.upsert({
          where: { code: item.code },
          update: {
            name: item.name,
            posVertical: item.posVertical,
            order: item.order,
            ...((item as any).tracksBatches !== undefined ? { tracksBatches: (item as any).tracksBatches } : {}),
          },
          create: {
            code: item.code,
            name: item.name,
            posVertical: item.posVertical,
            order: item.order,
            tracksBatches: (item as any).tracksBatches ?? false,
          },
        });

        for (const field of item.fields) {
          await (this as any).industryFieldTemplate.upsert({
            where: {
              industryId_key: {
                industryId: industry.id,
                key: field.key,
              },
            },
            update: {
              label: field.label,
              dataType: field.dataType,
              required: field.required ?? false,
              options: field.options ?? null,
              order: field.order ?? 0,
              searchable: field.searchable ?? false,
              showInPos: field.showInPos ?? false,
              allowCreateInline: (field as any).allowCreateInline ?? true,
            },
            create: {
              industryId: industry.id,
              key: field.key,
              label: field.label,
              dataType: field.dataType,
              required: field.required ?? false,
              options: field.options ?? null,
              order: field.order ?? 0,
              searchable: field.searchable ?? false,
              showInPos: field.showInPos ?? false,
              allowCreateInline: (field as any).allowCreateInline ?? true,
            },
          });
        }
      }

      this.logger.log('[103a Seed] ✓ Seed de Industrias y Plantillas de Campos verificado y sincronizado.');
    } catch (err: any) {
      this.logger.warn(`[103a Seed] ⚠ Advertencia en seed de industrias: ${err.message}`);
    }
  }

  /**
   * 301a - Columna opcional helpText en plantillas y definiciones de campos dinámicos.
   * DDL idempotente con advisory lock 3010100; no modifica datos existentes.
   */
  private async ensureFieldHelpTextColumn(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        3010100,
        'ensureFieldHelpTextColumn',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "industry_field_templates"
            ADD COLUMN IF NOT EXISTS "helpText" VARCHAR(255);
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "product_field_definitions"
            ADD COLUMN IF NOT EXISTS "helpText" VARCHAR(255);
        `);
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[301a DDL] ⚠ Advertencia al verificar columna helpText: ${err.message}`);
    }
  }

  /**
   * 301a - Seed idempotente del tipo de negocio "Repuestos de motos" (Retail) y sus 6 campos.
   * Usa advisory lock 3010101. No modifica industrias ni negocios existentes.
   */
  private async ensureRepuestosMotosIndustrySeeded(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        3010101,
        'ensureRepuestosMotosIndustrySeeded',
        async (tx) => {
        const industry = await (tx as any).industry.upsert({
          where: { code: 'repuestos_motos' },
          update: {
            name: 'Repuestos de motos',
            posVertical: PosVertical.RETAIL,
            order: 7,
            tracksBatches: false,
            usesVariants: false,
          },
          create: {
            code: 'repuestos_motos',
            name: 'Repuestos de motos',
            posVertical: PosVertical.RETAIL,
            order: 7,
            tracksBatches: false,
            usesVariants: false,
          },
        });

        const motoPartsFields = [
          {
            key: 'marca_moto',
            label: 'Marca de moto',
            dataType: ProductFieldDataType.SELECT,
            required: false,
            options: [
              'Honda',
              'Yamaha',
              'Suzuki',
              'Bajaj',
              'Genesis',
              'Serpento',
              'Italika',
              'TVS',
              'Kawasaki',
              'Otra',
            ],
            helpText: null,
            order: 1,
            searchable: false,
            showInPos: true,
            allowCreateInline: false,
          },
          {
            key: 'modelo_compatible',
            label: 'Modelo compatible',
            dataType: ProductFieldDataType.TEXT,
            required: false,
            options: null,
            helpText: 'Ej. CG 125, XR150. Separá varios con coma.',
            order: 2,
            searchable: true,
            showInPos: true,
            allowCreateInline: true,
          },
          {
            key: 'anio',
            label: 'Año',
            dataType: ProductFieldDataType.TEXT,
            required: false,
            options: null,
            helpText: 'Ej. 2015–2020',
            order: 3,
            searchable: false,
            showInPos: false,
            allowCreateInline: true,
          },
          {
            key: 'numero_parte',
            label: 'Número de parte',
            dataType: ProductFieldDataType.TEXT,
            required: false,
            options: null,
            helpText: null,
            order: 4,
            searchable: true,
            showInPos: false,
            allowCreateInline: true,
          },
          {
            key: 'calidad',
            label: 'Calidad',
            dataType: ProductFieldDataType.SELECT,
            required: false,
            options: ['Original', 'Genérico', 'Alternativo'],
            helpText: null,
            order: 5,
            searchable: false,
            showInPos: false,
            allowCreateInline: false,
          },
          {
            key: 'ubicacion',
            label: 'Ubicación',
            dataType: ProductFieldDataType.TEXT,
            required: false,
            options: null,
            helpText: 'Ej. Estante 3, gaveta B',
            order: 6,
            searchable: false,
            showInPos: false,
            allowCreateInline: true,
          },
        ];

        for (const field of motoPartsFields) {
          await (tx as any).industryFieldTemplate.upsert({
            where: {
              industryId_key: {
                industryId: industry.id,
                key: field.key,
              },
            },
            update: {
              label: field.label,
              dataType: field.dataType,
              required: field.required,
              options: field.options,
              helpText: field.helpText,
              order: field.order,
              searchable: field.searchable,
              showInPos: field.showInPos,
              allowCreateInline: field.allowCreateInline,
            },
            create: {
              industryId: industry.id,
              key: field.key,
              label: field.label,
              dataType: field.dataType,
              required: field.required,
              options: field.options,
              helpText: field.helpText,
              order: field.order,
              searchable: field.searchable,
              showInPos: field.showInPos,
              allowCreateInline: field.allowCreateInline,
            },
          });
        }

        this.logger.log('[301a Seed] ✓ Industria "Repuestos de motos" y sus 6 campos verificados.');
        }, { critical: false },
      );
    } catch (err: any) {
      this.logger.warn(`[301a Seed] ⚠ Advertencia en seed de Repuestos de motos: ${err.message}`);
    }
  }

  /**
   * 302a - Extensiones comerciales:
   * - Columna payment_id (opcional) en commercial_installments con FK ON DELETE SET NULL
   * - Columna currency (default USD) en commercial_payments
   * - Columna name (opcional) en commercial_equipment
   * - Default maintenance_fee_nio = 555 en business_commercial_agreements (solo nuevos registros)
   * - Configuración centralizada commercial_pricing_config en platform_settings (ON CONFLICT DO NOTHING)
   * DDL idempotente con advisory lock 3020100; no toca negocios ni registros existentes.
   */
  private async ensureCommercial302aSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        3020100,
        'ensureCommercial302aSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "business_commercial_agreements"
            ALTER COLUMN "maintenance_fee_nio" SET DEFAULT 555;
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "commercial_installments"
            ADD COLUMN IF NOT EXISTS "payment_id" TEXT;
        `);

        await tx.$executeRawUnsafe(`
          DO $$ BEGIN
            IF NOT EXISTS (
              SELECT 1 FROM pg_constraint
              WHERE conname = 'commercial_installments_payment_id_fkey'
            ) THEN
              ALTER TABLE "commercial_installments"
                ADD CONSTRAINT "commercial_installments_payment_id_fkey"
                FOREIGN KEY ("payment_id") REFERENCES "commercial_payments"("id")
                ON DELETE SET NULL ON UPDATE CASCADE;
            END IF;
          END $$;
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "commercial_payments"
            ADD COLUMN IF NOT EXISTS "currency" VARCHAR(10) NOT NULL DEFAULT 'USD';
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "commercial_equipment"
            ADD COLUMN IF NOT EXISTS "name" VARCHAR(150);
        `);

        const defaultPricingJson = JSON.stringify({
          soloSistemaPriceUsd: 380,
          comboCompletoPriceUsd: 800,
          maintenanceMonthlyNio: 555,
          maintenanceFreeMonths: 12,
          defaultCreditDownPaymentPct: 50,
          maxCreditInstallments: 4,
          defaultGraceDays: 3,
        });

        await tx.$executeRawUnsafe(
          `
          INSERT INTO "platform_settings" ("key", "value", "description", "updatedAt")
          VALUES ($1, $2, $3, NOW())
          ON CONFLICT ("key") DO NOTHING;
          `,
          'commercial_pricing_config',
          defaultPricingJson,
          'Precios de referencia comerciales y mantenimiento mensual (302a)',
        );

        this.logger.log('[302a Schema] ✓ Esquema comercial 302a y precios de referencia verificados.');
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[302a Schema] ⚠ Advertencia al verificar esquema comercial 302a: ${err.message}`);
    }
  }

  /**
   * 303a - Tabla pos_barcode_sequences para contador concurrente de códigos EAN-13 internos por negocio.
   * DDL idempotente con advisory lock 3030100; no modifica datos existentes.
   */
  private async ensureBarcodeSequenceSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        3030100,
        'ensureBarcodeSequenceSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_barcode_sequences" (
            "business_id" TEXT NOT NULL,
            "last_number" BIGINT NOT NULL DEFAULT 0,
            "updated_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_barcode_sequences_pkey" PRIMARY KEY ("business_id"),
            CONSTRAINT "pos_barcode_sequences_business_id_fkey"
              FOREIGN KEY ("business_id") REFERENCES "businesses"("id")
              ON DELETE CASCADE ON UPDATE CASCADE
          );
        `);

        this.logger.log('[303a Schema] ✓ Tabla pos_barcode_sequences verificada.');
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[303a Schema] ⚠ Advertencia al verificar pos_barcode_sequences: ${err.message}`);
    }
  }

  /**
   * 306a - Columna opcional base_unit_name en pos_products (ej. "Tableta"; sin valor = "Unidad").
   * DDL idempotente con advisory lock 3060100; no modifica productos existentes.
   */
  private async ensureProductBaseUnitNameSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        3060100,
        'ensureProductBaseUnitNameSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_products"
            ADD COLUMN IF NOT EXISTS "base_unit_name" VARCHAR(50);
        `);
        this.logger.log('[306a Schema] ✓ Columna pos_products.base_unit_name verificada.');
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(`[306a Schema] ⚠ Advertencia al verificar base_unit_name: ${err.message}`);
    }
  }

  private async ensureBusinessesMigratedToIndustries() {
    try {
      this.logger.log('[103a Migration] Verificando asignación de Industry a negocios existentes...');

      // Reportar los valores distintos de la columna libre businesses.type
      const typesResult: any[] = await this.$queryRawUnsafe(`SELECT DISTINCT "type" FROM "businesses";`);
      const distinctTypes = typesResult.map((r: any) => r.type);
      this.logger.log(`[103a Migration] Valores distintos en columna businesses.type: ${JSON.stringify(distinctTypes)}`);

      const generalIndustry = await (this as any).industry.findUnique({ where: { code: 'general' } });
      const restauranteIndustry = await (this as any).industry.findUnique({ where: { code: 'restaurante' } });

      if (!generalIndustry || !restauranteIndustry) {
        this.logger.warn('[103a Migration] Industrias base general/restaurante no encontradas para migración.');
        return;
      }

      const unassigned = await (this as any).business.findMany({
        where: { industryId: null },
        select: { id: true, name: true, posVertical: true },
      });

      for (const b of unassigned) {
        const targetIndustryId = b.posVertical === PosVertical.RESTAURANTE ? restauranteIndustry.id : generalIndustry.id;
        await (this as any).business.update({
          where: { id: b.id },
          data: { industryId: targetIndustryId },
        });
        this.logger.log(
          `[103a Migration] Negocio '${b.name}' (${b.id}) vinculado a industria '${b.posVertical === PosVertical.RESTAURANTE ? 'restaurante' : 'general'}'.`,
        );
      }

      // Asegurar que attributes en pos_products no sea NULL
      await this.$executeRawUnsafe(`UPDATE "pos_products" SET "attributes" = '{}' WHERE "attributes" IS NULL;`);
      this.logger.log('[103a Migration] ✓ Migración de negocios existentes a industrias completada.');
    } catch (err: any) {
      this.logger.warn(`[103a Migration] ⚠ Advertencia en migración de negocios a industrias: ${err.message}`);
    }
  }

  private async ensureTaxConfigurationBackfilled() {
    try {
      this.logger.log('[PrismaService] Verificando backfill de configuración de impuestos en negocios...');
      
      const unconfiguredBusinesses = await this.business.findMany({
        where: { taxConfiguredAt: null },
        select: { id: true, name: true, taxRate: true, taxEnabled: true, taxIncluded: true }
      });

      if (unconfiguredBusinesses.length === 0) {
        this.logger.log('[PrismaService] ✓ Todos los negocios ya tienen su configuración de impuestos definida explícitamente.');
        return;
      }

      let updatedCount = 0;
      for (const b of unconfiguredBusinesses) {
        // Regla: si taxRate > 0, entonces taxEnabled = true; si taxRate = 0, taxEnabled = false
        // taxIncluded debe ser false para preservar compatibilidad con como funcionaba antes (sumaba encima).
        const shouldBeEnabled = b.taxRate > 0;
        
        await this.business.update({
          where: { id: b.id },
          data: {
            taxEnabled: shouldBeEnabled,
            taxIncluded: false,
            taxConfiguredAt: new Date()
          }
        });
        
        this.logger.log(
          `[PrismaService] ✓ Backfill impuestos: Negocio "${b.name}" (${b.id}) -> Rate: ${b.taxRate}%, Enabled: ${shouldBeEnabled}, Included: false`
        );
        updatedCount++;
      }
      this.logger.log(`[PrismaService] ✓ Backfill de configuración de impuestos completado: ${updatedCount} negocio(s) actualizados.`);
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ Advertencia en backfill de impuestos: ${err.message}`);
    }
  }

  private async ensurePosPoliciesBackfilled() {
    this.logger.log(`[PrismaService] Verificando backfill de políticas POS en negocios...`);
    try {
      const businessesWithoutPolicies = await this.business.findMany({
        where: {
          posPolicies: {
            is: null
          }
        },
        select: { id: true }
      });

      if (businessesWithoutPolicies.length === 0) {
        this.logger.log(`[PrismaService] ✓ Todos los negocios ya tienen sus políticas POS definidas.`);
        return;
      }

      let updatedCount = 0;
      for (const b of businessesWithoutPolicies) {
        try {
          await this.posPolicies.create({
            data: {
              businessId: b.id,
              returnsEnabled: true,
              returnsRequireApproval: true,
              returnsMaxDays: 30,
              voidsCompletedEnabled: true,
              voidsRequireApproval: true,
              discountsEnabled: true,
              cashierMaxDiscountPercent: 10,
              priceOverrideEnabled: false,
              paymentMethodsEnabled: "EFECTIVO,TARJETA,TRANSFERENCIA,CREDITO,OTRO",
              requireReferenceCard: true,
              requireReferenceTransfer: true,
              requireReferenceOther: false,
              multiCurrencyEnabled: false,
              acceptedCurrencies: "NIO",
              blindCashClose: true,
              cashDifferenceTolerance: 0,
              cashCloseDiscrepancyPolicy: 'AUTORIZACION',
              cashCloseTolerance: 0,
              cashCloseMaxRecounts: 1,
              noSaleDrawerOpenAllowed: true,
              allowNegativeStock: false,
              inventoryAdjustRequireApproval: true
            }
          });
          updatedCount++;
        } catch (e) {
          this.logger.warn(`[PrismaService] No se pudo crear posPolicies para ${b.id}: ${e.message}`);
        }
      }
      this.logger.log(`[PrismaService] ✓ Backfill de políticas POS completado: ${updatedCount} negocio(s) actualizados.`);
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ Advertencia en backfill de políticas POS: ${err.message}`);
    }
  }

  private async ensurePosPaymentsBackfilled() {
    this.logger.log(`[PrismaService] Verificando backfill de pagos POS en ventas existentes...`);
    try {
      // Find sales without payments
      const salesWithoutPayments = await this.sale.findMany({
        where: { payments: { none: {} } },
        select: {
          id: true,
          amountPaid: true,
          change: true,
          paymentMethod: true,
          reference: true,
          cashRegisterId: true,
          cashierId: true,
          business: { select: { currency: true } }
        }
      });

      if (salesWithoutPayments.length === 0) {
        this.logger.log(`[PrismaService] ✓ Todas las ventas existentes ya tienen sus pagos migrados a pos_payments.`);
        return;
      }

      let updatedCount = 0;
      for (const sale of salesWithoutPayments) {
        try {
          const amountPaid = Number(sale.amountPaid);
          const change = Number(sale.change);
          await this.posPayment.create({
            data: {
              saleId: sale.id,
              method: sale.paymentMethod,
              amount: amountPaid - change,
              amountTendered: amountPaid,
              change: change,
              reference: sale.reference,
              currency: sale.business?.currency || 'NIO',
              exchangeRate: 1,
              amountBase: amountPaid - change,
              shiftId: sale.cashRegisterId,
              createdById: sale.cashierId
            }
          });
          updatedCount++;
        } catch (e) {
          this.logger.warn(`[PrismaService] No se pudo crear posPayment para la venta ${sale.id}: ${e.message}`);
        }
      }
      this.logger.log(`[PrismaService] ✓ Backfill de pagos POS completado: ${updatedCount} venta(s) actualizadas.`);
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ Advertencia en backfill de pagos POS: ${err.message}`);
    }
  }

  private async ensureSalonZonesBackfilled(): Promise<void> {
    try {
      const businessesWithTablesWithoutZone = await this.$queryRaw<Array<{ businessId: string }>>`
        SELECT DISTINCT "businessId"
        FROM "pos_restaurant_tables"
        WHERE "zoneId" IS NULL
      `;

      if (!businessesWithTablesWithoutZone || businessesWithTablesWithoutZone.length === 0) {
        return;
      }

      this.logger.log(
        `[PrismaService] Migrando mesas existentes a 'Salón principal' para ${businessesWithTablesWithoutZone.length} negocio(s)...`,
      );

      for (const row of businessesWithTablesWithoutZone) {
        const businessId = row.businessId;

        const mainZone = await this.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "pos_salon_zones"
          WHERE "businessId" = ${businessId} AND LOWER("name") = LOWER('Salón principal') AND "isActive" = true
          LIMIT 1
        `;

        let zoneId: string;
        if (mainZone && mainZone.length > 0) {
          zoneId = mainZone[0].id;
        } else {
          const newZoneId = randomUUID();
          await this.$executeRawUnsafe(
            `INSERT INTO "pos_salon_zones" ("id", "businessId", "name", "sortOrder", "isActive", "createdAt", "updatedAt")
             VALUES ($1, $2, $3, $4, true, NOW(), NOW())`,
            newZoneId,
            businessId,
            'Salón principal',
            0,
          );
          zoneId = newZoneId;
        }

        const updated = await this.$executeRawUnsafe(
          `UPDATE "pos_restaurant_tables"
           SET "zoneId" = $1, "updatedAt" = NOW()
           WHERE "businessId" = $2 AND "zoneId" IS NULL`,
          zoneId,
          businessId,
        );

        this.logger.log(
          `[PrismaService] Negocio ${businessId}: ${updated} mesa(s) asignadas a zona 'Salón principal' (${zoneId}).`,
        );
      }
    } catch (err: any) {
      this.logger.warn(`[PrismaService] Advertencia en ensureSalonZonesBackfilled: ${err.message}`);
    }
  }

  /**
   * 294a - Unidades de medida personalizables por negocio (pos_units) y unidad histórica en pos_sale_items (unit).
   * DDL idempotente y backfill de las 10 unidades por defecto + unidades legacy en productos existentes.
   * Advisory lock: 2940100.
   */
  private async ensurePosUnitsAndSaleItemUnitSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(2940100)`);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_units" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "code" VARCHAR(10) NOT NULL,
              "name" VARCHAR(100) NOT NULL,
              "allowsDecimals" BOOLEAN NOT NULL DEFAULT true,
              "isSystem" BOOLEAN NOT NULL DEFAULT false,
              "isActive" BOOLEAN NOT NULL DEFAULT true,
              "sortOrder" INTEGER NOT NULL DEFAULT 0,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_units_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_units_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_units_businessId_code_key" ON "pos_units"("businessId", "code");
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_units_businessId_isActive_sortOrder_idx" ON "pos_units"("businessId", "isActive", "sortOrder");
          `);

          // Columna unit en pos_sale_items: las filas existentes quedan en NULL para caer al fallback product.unit,
          // y las nuevas filas llevan la unidad guardada al momento de la venta (default 'UND').
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_sale_items" ADD COLUMN IF NOT EXISTS "unit" VARCHAR(10);
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_sale_items" ALTER COLUMN "unit" SET DEFAULT 'UND';
          `);

          await tx.$executeRawUnsafe(`
            INSERT INTO "pos_units" ("id", "businessId", "code", "name", "allowsDecimals", "isSystem", "isActive", "sortOrder", "createdAt", "updatedAt")
            SELECT
              md5(b."id" || ':' || v.code),
              b."id",
              v.code,
              v.name,
              v.allows_decimals,
              true,
              true,
              v.sort_order,
              NOW(),
              NOW()
            FROM "businesses" b
            CROSS JOIN (
              VALUES
                ('UND', 'Unidad', false, 1),
                ('LB', 'Libra', true, 2),
                ('KG', 'Kilo', true, 3),
                ('ONZ', 'Onza', true, 4),
                ('GR', 'Gramo', true, 5),
                ('LT', 'Litro', true, 6),
                ('ML', 'Mililitro', true, 7),
                ('GAL', 'Galón', true, 8),
                ('MT', 'Metro', true, 9),
                ('YD', 'Yarda', true, 10)
            ) AS v(code, name, allows_decimals, sort_order)
            ON CONFLICT ("businessId", "code") DO NOTHING;
          `);

          // Revisar si algún producto existente tiene una unidad distinta de las 10 sembradas
          const customProductUnits = await tx.$queryRawUnsafe<Array<{ businessId: string; code: string }>>(`
            SELECT DISTINCT p."businessId", UPPER(TRIM(p."unit")) AS "code"
            FROM "pos_products" p
            WHERE p."unit" IS NOT NULL
              AND TRIM(p."unit") <> ''
              AND NOT EXISTS (
                SELECT 1 FROM "pos_units" u
                WHERE u."businessId" = p."businessId"
                  AND u."code" = UPPER(TRIM(p."unit"))
              )
          `);

          if (customProductUnits.length > 0) {
            for (const row of customProductUnits) {
              const code = (row.code || '').slice(0, 10);
              if (!code) continue;
              const allowsDecimals = code !== 'UND';
              await tx.$executeRawUnsafe(
                `INSERT INTO "pos_units" ("id", "businessId", "code", "name", "allowsDecimals", "isSystem", "isActive", "sortOrder", "createdAt", "updatedAt")
                 VALUES ($1, $2, $3, $4, $5, false, true, 99, NOW(), NOW())
                 ON CONFLICT ("businessId", "code") DO NOTHING`,
                randomUUID(),
                row.businessId,
                code,
                code,
                allowsDecimals,
              );
              this.logger.log(
                `[PrismaService] 294a - Unidad legacy "${code}" creada automáticamente para el negocio ${row.businessId}.`,
              );
            }
          }

          this.logger.log(
            `[PrismaService] ✓ 294a - Esquema pos_units y pos_sale_items.unit sincronizado y unidades base sembradas.`,
          );
        },
        { timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ 294a - Advertencia sincronizando pos_units y pos_sale_items.unit: ${err.message}`);
    }
  }

  /**
   * 294b - Presentaciones de producto (pos_product_presentations) y trazabilidad en pos_sale_items y pos_purchase_items.
   * DDL idempotente con advisory lock 2940200.
   */
  public async ensureProductPresentationsSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(2940200)`);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_product_presentations" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "productId" TEXT NOT NULL,
              "name" VARCHAR(100) NOT NULL,
              "factor" DECIMAL(12, 3) NOT NULL CHECK ("factor" > 0),
              "price" DECIMAL(12, 2) NOT NULL,
              "listPrice" DECIMAL(12, 2),
              "wholesalePrice" DECIMAL(12, 2),
              "wholesaleMinQty" DECIMAL(12, 3),
              "barcode" VARCHAR(50),
              "sku" VARCHAR(50),
              "cost" DECIMAL(12, 4),
              "isDefaultPurchase" BOOLEAN NOT NULL DEFAULT false,
              "sortOrder" INTEGER NOT NULL DEFAULT 0,
              "isActive" BOOLEAN NOT NULL DEFAULT true,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_product_presentations_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_product_presentations_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_product_presentations_productId_fkey" FOREIGN KEY ("productId") REFERENCES "pos_products"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_product_presentations_businessId_barcode_key"
            ON "pos_product_presentations"("businessId", "barcode");
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_product_presentations_businessId_productId_isActive_sort_idx"
            ON "pos_product_presentations"("businessId", "productId", "isActive", "sortOrder");
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_product_presentations_productId_idx"
            ON "pos_product_presentations"("productId");
          `);

          // Columnas nuevas en pos_sale_items
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_sale_items" ADD COLUMN IF NOT EXISTS "presentationId" TEXT;
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_sale_items" ADD COLUMN IF NOT EXISTS "presentationName" VARCHAR(100);
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_sale_items" ADD COLUMN IF NOT EXISTS "conversionFactor" DECIMAL(12, 3) NOT NULL DEFAULT 1;
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_sale_items_presentationId_idx"
            ON "pos_sale_items"("presentationId");
          `);
          await tx.$executeRawUnsafe(`
            DO $$ BEGIN
              IF NOT EXISTS (
                SELECT 1 FROM pg_constraint WHERE conname = 'pos_sale_items_presentationId_fkey'
              ) THEN
                ALTER TABLE "pos_sale_items"
                  ADD CONSTRAINT "pos_sale_items_presentationId_fkey"
                  FOREIGN KEY ("presentationId") REFERENCES "pos_product_presentations"("id")
                  ON DELETE SET NULL ON UPDATE CASCADE;
              END IF;
            END $$;
          `);

          // Columnas nuevas en pos_purchase_items
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_purchase_items" ADD COLUMN IF NOT EXISTS "presentationId" TEXT;
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_purchase_items" ADD COLUMN IF NOT EXISTS "presentationName" VARCHAR(100);
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_purchase_items" ADD COLUMN IF NOT EXISTS "conversionFactor" DECIMAL(12, 3) NOT NULL DEFAULT 1;
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_purchase_items_presentationId_idx"
            ON "pos_purchase_items"("presentationId");
          `);
          await tx.$executeRawUnsafe(`
            DO $$ BEGIN
              IF NOT EXISTS (
                SELECT 1 FROM pg_constraint WHERE conname = 'pos_purchase_items_presentationId_fkey'
              ) THEN
                ALTER TABLE "pos_purchase_items"
                  ADD CONSTRAINT "pos_purchase_items_presentationId_fkey"
                  FOREIGN KEY ("presentationId") REFERENCES "pos_product_presentations"("id")
                  ON DELETE SET NULL ON UPDATE CASCADE;
              END IF;
            END $$;
          `);

          this.logger.log(
            `[PrismaService] ✓ 294b - Esquema de presentaciones (pos_product_presentations, pos_sale_items, pos_purchase_items) sincronizado.`,
          );
        },
        { timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ 294b - Advertencia sincronizando presentaciones: ${err.message}`);
      throw err;
    }
  }

  /**
   * 294c: Asegura las columnas e índice de variantes de producto en pos_products.
   * DDL idempotente con advisory lock 2940300.
   */
  public async ensureProductVariantsSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(2940300)`);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_products" ADD COLUMN IF NOT EXISTS "parentProductId" TEXT;
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_products" ADD COLUMN IF NOT EXISTS "isVariantParent" BOOLEAN NOT NULL DEFAULT false;
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_products" ADD COLUMN IF NOT EXISTS "variantAxes" JSONB;
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_products" ADD COLUMN IF NOT EXISTS "variantValues" JSONB;
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_products_businessId_parentProductId_idx"
            ON "pos_products"("businessId", "parentProductId");
          `);
          await tx.$executeRawUnsafe(`
            DO $$ BEGIN
              IF NOT EXISTS (
                SELECT 1 FROM pg_constraint WHERE conname = 'pos_products_parentProductId_fkey'
              ) THEN
                ALTER TABLE "pos_products"
                  ADD CONSTRAINT "pos_products_parentProductId_fkey"
                  FOREIGN KEY ("parentProductId") REFERENCES "pos_products"("id")
                  ON DELETE CASCADE ON UPDATE CASCADE;
              END IF;
            END $$;
          `);

          this.logger.log(
            `[PrismaService] ✓ 294c - Esquema de variantes de producto en pos_products sincronizado.`,
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ 294c - Advertencia sincronizando variantes: ${err?.message || err}`);
      throw err;
    }
  }

  /**
   * 294d: Asegura la tabla pos_promotions y las columnas de promoción aplicada en pos_sale_items.
   * DDL idempotente con advisory lock 2940400.
   */
  public async ensurePromotionsSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(2940400)`);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_promotions" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "name" VARCHAR(150) NOT NULL,
              "type" VARCHAR(30) NOT NULL,
              "scope" VARCHAR(20) NOT NULL,
              "productIds" JSONB NOT NULL DEFAULT '[]'::jsonb,
              "categoryIds" JSONB NOT NULL DEFAULT '[]'::jsonb,
              "discountPct" DECIMAL(5, 2),
              "discountAmount" DECIMAL(12, 2),
              "buyQty" INTEGER,
              "payQty" INTEGER,
              "minQty" DECIMAL(12, 3),
              "tierUnitPrice" DECIMAL(12, 2),
              "startsAt" TIMESTAMP(3),
              "endsAt" TIMESTAMP(3),
              "daysOfWeek" JSONB NOT NULL DEFAULT '[]'::jsonb,
              "startTime" VARCHAR(5),
              "endTime" VARCHAR(5),
              "channels" JSONB NOT NULL DEFAULT '[]'::jsonb,
              "priority" INTEGER NOT NULL DEFAULT 0,
              "isActive" BOOLEAN NOT NULL DEFAULT true,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_promotions_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_promotions_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_promotions_businessId_isActive_idx"
            ON "pos_promotions"("businessId", "isActive");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_promotions_businessId_isActive_priority_idx"
            ON "pos_promotions"("businessId", "isActive", "priority");
          `);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_sale_items" ADD COLUMN IF NOT EXISTS "promotionId" TEXT;
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_sale_items" ADD COLUMN IF NOT EXISTS "promotionName" VARCHAR(150);
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_sale_items" ADD COLUMN IF NOT EXISTS "promoDiscount" DECIMAL(12, 2) NOT NULL DEFAULT 0;
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_sale_items_promotionId_idx"
            ON "pos_sale_items"("promotionId");
          `);
          await tx.$executeRawUnsafe(`
            DO $$ BEGIN
              IF NOT EXISTS (
                SELECT 1 FROM pg_constraint WHERE conname = 'pos_sale_items_promotionId_fkey'
              ) THEN
                ALTER TABLE "pos_sale_items"
                  ADD CONSTRAINT "pos_sale_items_promotionId_fkey"
                  FOREIGN KEY ("promotionId") REFERENCES "pos_promotions"("id")
                  ON DELETE SET NULL ON UPDATE CASCADE;
              END IF;
            END $$;
          `);

          this.logger.log(
            `[PrismaService] ✓ 294d - Esquema de promociones (pos_promotions, pos_sale_items) sincronizado.`,
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(`[PrismaService] ⚠ 294d - Advertencia sincronizando promociones: ${err?.message || err}`);
      throw err;
    }
  }

  /**
   * 307a — Tipo de cuenta del negocio (CLIENTE | DEMO | INTERNO) y datos de contacto del cliente para NEXOL.
   * Idempotente con advisory lock, sin carpeta de migraciones.
   */
  private async ensureBusinessAccountAndContactSchema(): Promise<void> {
    const lockId = 3070100;
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${lockId});`);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "businesses"
            ADD COLUMN IF NOT EXISTS "account_type" VARCHAR(20) NOT NULL DEFAULT 'CLIENTE';
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "businesses"
            ADD COLUMN IF NOT EXISTS "contact_name" VARCHAR(150);
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "businesses"
            ADD COLUMN IF NOT EXISTS "contact_role" VARCHAR(80);
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "businesses"
            ADD COLUMN IF NOT EXISTS "contact_phone" VARCHAR(30);
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "businesses"
            ADD COLUMN IF NOT EXISTS "contact_whatsapp" VARCHAR(30);
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "businesses"
            ADD COLUMN IF NOT EXISTS "contact_email" VARCHAR(150);
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "businesses"
            ADD COLUMN IF NOT EXISTS "contact_address" VARCHAR(300);
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "businesses"
            ADD COLUMN IF NOT EXISTS "contact_municipality" VARCHAR(100);
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "businesses"
            ADD COLUMN IF NOT EXISTS "contact_department" VARCHAR(100);
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "businesses"
            ADD COLUMN IF NOT EXISTS "contact_tax_id" VARCHAR(40);
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "businesses"
            ADD COLUMN IF NOT EXISTS "contact_notes" TEXT;
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "idx_businesses_account_type"
            ON "businesses" ("account_type");
          `);
          this.logger.log(
            '[PrismaService] ✓ 307a - Columnas account_type y datos de contacto verificadas en businesses.',
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(
        `[PrismaService] ⚠ 307a - Advertencia sincronizando account_type y contacto: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 309a — Banderas de catálogo en product_field_definitions: is_filterable (nullable) y show_on_card (default false).
   * Idempotente con advisory lock, sin carpeta de migraciones.
   */
  private async ensureProductFieldCatalogFlagsSchema(): Promise<void> {
    const lockId = 3090100;
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(${lockId});`);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "product_field_definitions"
            ADD COLUMN IF NOT EXISTS "is_filterable" BOOLEAN;
          `);
          await tx.$executeRawUnsafe(`
            ALTER TABLE "product_field_definitions"
            ADD COLUMN IF NOT EXISTS "show_on_card" BOOLEAN NOT NULL DEFAULT false;
          `);
          this.logger.log(
            '[PrismaService] ✓ 309a - Columnas is_filterable y show_on_card verificadas en product_field_definitions.',
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(
        `[PrismaService] ⚠ 309a - Advertencia sincronizando banderas de campos del catálogo: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 356a — Desglose de combos en pos_sale_items ("recipeBreakdown" JSONB)
   * y reservas de componentes de combos en pos_presale_ticket_items ("reservedComponents" JSONB),
   * más recálculo idempotente de pos_products."reservedStock" incluyendo tickets simples,
   * componentes de combos en tickets pendientes y pedidos activos de preventa.
   * DDL aditivo e idempotente con advisory lock 340010.
   */
  private async ensureComboRecipeAndPresaleReservationsSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        340010,
        'ensureComboRecipeAndPresaleReservationsSchema',
        async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_sale_items"
          ADD COLUMN IF NOT EXISTS "recipeBreakdown" JSONB;
        `);
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_presale_ticket_items"
          ADD COLUMN IF NOT EXISTS "reservedComponents" JSONB;
        `);
        await tx.$executeRawUnsafe(`
          DO $$
          BEGIN
            IF to_regclass('public.pos_preorder_items') IS NOT NULL AND to_regclass('public.pos_preorders') IS NOT NULL THEN
              UPDATE "pos_products" p
              SET "reservedStock" = COALESCE((
                SELECT SUM(ti."reservedQty")
                FROM "pos_presale_ticket_items" ti
                JOIN "pos_presale_tickets" t ON t."id" = ti."ticketId"
                WHERE ti."productId" = p."id"
                  AND t."status" = 'PENDING'
                  AND ti."removedAt" IS NULL
              ), 0) + COALESCE((
                SELECT SUM((rc->>'reservedQty')::numeric)
                FROM "pos_presale_ticket_items" ti
                JOIN "pos_presale_tickets" t ON t."id" = ti."ticketId"
                CROSS JOIN LATERAL jsonb_array_elements(ti."reservedComponents") AS rc
                WHERE (rc->>'productId') = p."id"
                  AND t."status" = 'PENDING'
                  AND ti."removedAt" IS NULL
                  AND ti."reservedComponents" IS NOT NULL
                  AND jsonb_typeof(ti."reservedComponents") = 'array'
              ), 0) + COALESCE((
                SELECT SUM(pi."reservedBaseQty")
                FROM "pos_preorder_items" pi
                JOIN "pos_preorders" po ON po."id" = pi."preorderId"
                WHERE pi."productId" = p."id"
                  AND po."status" IN ('RAISED', 'PREPARING', 'READY')
              ), 0);
            ELSE
              UPDATE "pos_products" p
              SET "reservedStock" = COALESCE((
                SELECT SUM(ti."reservedQty")
                FROM "pos_presale_ticket_items" ti
                JOIN "pos_presale_tickets" t ON t."id" = ti."ticketId"
                WHERE ti."productId" = p."id"
                  AND t."status" = 'PENDING'
                  AND ti."removedAt" IS NULL
              ), 0) + COALESCE((
                SELECT SUM((rc->>'reservedQty')::numeric)
                FROM "pos_presale_ticket_items" ti
                JOIN "pos_presale_tickets" t ON t."id" = ti."ticketId"
                CROSS JOIN LATERAL jsonb_array_elements(ti."reservedComponents") AS rc
                WHERE (rc->>'productId') = p."id"
                  AND t."status" = 'PENDING'
                  AND ti."removedAt" IS NULL
                  AND ti."reservedComponents" IS NOT NULL
                  AND jsonb_typeof(ti."reservedComponents") = 'array'
              ), 0);
            END IF;
          END $$;
        `);
        this.logger.log(
          '[PrismaService] ✓ 356a - recipeBreakdown, reservedComponents y reconciliación de reservedStock sincronizados',
        );
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) throw err;
      this.logger.warn(
        `[PrismaService] ⚠ 356a - Advertencia sincronizando recipeBreakdown y reservedComponents: ${err?.message || err}`,
      );
    }
  }

  /**
   * 357a — Interruptor "Funciones de distribuidor" por negocio (businesses."distributorFeaturesEnabled").
   * DDL aditivo e idempotente con backfill inicial único dentro de la misma transacción
   * bajo pg_advisory_xact_lock(340011). Si la columna ya existe en arranques siguientes,
   * no se vuelve a ejecutar el UPDATE para no pisar ajustes del Superadmin.
   */
  private async ensureDistributorFeaturesSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(340011);`);

          const colCheck = await tx.$queryRaw<Array<{ exists: boolean }>>`
            SELECT EXISTS (
              SELECT 1
              FROM information_schema.columns
              WHERE table_schema = 'public'
                AND table_name = 'businesses'
                AND column_name = 'distributorFeaturesEnabled'
            ) AS "exists";
          `;

          const alreadyExists = Boolean(colCheck[0]?.exists);
          if (!alreadyExists) {
            await tx.$executeRawUnsafe(`
              ALTER TABLE "businesses"
              ADD COLUMN "distributorFeaturesEnabled" BOOLEAN NOT NULL DEFAULT false;
            `);

            await tx.$executeRawUnsafe(`
              UPDATE "businesses" b
              SET "distributorFeaturesEnabled" = true
              WHERE EXISTS (
                SELECT 1
                FROM "business_product_subscriptions" s
                WHERE s."businessId" = b."id"
                  AND s."productType" = 'PREVENTA'
                  AND s."status" = 'ACTIVE'
              )
              OR EXISTS (
                SELECT 1
                FROM "industries" i
                WHERE i."id" = b."industryId"
                  AND (
                    LOWER(COALESCE(i."code", '')) LIKE '%distribuidor%'
                    OR LOWER(COALESCE(i."name", '')) LIKE '%distribuidor%'
                  )
              );
            `);

            this.logger.log(
              '[PrismaService] ✓ 357a - Columna distributorFeaturesEnabled creada e inicializada en businesses',
            );
          } else {
            this.logger.log(
              '[PrismaService] ✓ 357a - Columna distributorFeaturesEnabled ya existe en businesses (sin cambios)',
            );
          }
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(
        `[PrismaService] ⚠ 357a - Advertencia sincronizando distributorFeaturesEnabled: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 358a — Módulo Garantías (parte 1):
   * - businesses."warrantiesEnabled" y "warrantyReplacementPolicy"
   * - pos_categories."warranty*" y pos_products."warranty*"
   * - pos_warranty_counters y pos_warranties
   * DDL aditivo e idempotente dentro de una transacción con pg_advisory_xact_lock(340012).
   */
  private async ensureWarrantiesSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(340012);`);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "businesses"
            ADD COLUMN IF NOT EXISTS "warrantiesEnabled" BOOLEAN NOT NULL DEFAULT false,
            ADD COLUMN IF NOT EXISTS "warrantyReplacementPolicy" VARCHAR(30) NOT NULL DEFAULT 'CONTINUE_ORIGINAL';
          `);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_categories"
            ADD COLUMN IF NOT EXISTS "warrantyEnabled" BOOLEAN NOT NULL DEFAULT false,
            ADD COLUMN IF NOT EXISTS "warrantyDuration" INTEGER,
            ADD COLUMN IF NOT EXISTS "warrantyUnit" VARCHAR(10),
            ADD COLUMN IF NOT EXISTS "warrantyTerms" TEXT,
            ADD COLUMN IF NOT EXISTS "warrantyRequiresSerial" BOOLEAN NOT NULL DEFAULT false;
          `);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_products"
            ADD COLUMN IF NOT EXISTS "warrantyEnabled" BOOLEAN,
            ADD COLUMN IF NOT EXISTS "warrantyDuration" INTEGER,
            ADD COLUMN IF NOT EXISTS "warrantyUnit" VARCHAR(10),
            ADD COLUMN IF NOT EXISTS "warrantyTerms" TEXT,
            ADD COLUMN IF NOT EXISTS "warrantyRequiresSerial" BOOLEAN;
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_warranty_counters" (
              "businessId" TEXT NOT NULL,
              "lastNumber" INTEGER NOT NULL DEFAULT 0,
              CONSTRAINT "pos_warranty_counters_pkey" PRIMARY KEY ("businessId"),
              CONSTRAINT "pos_warranty_counters_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_warranties" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "number" INTEGER NOT NULL,
              "warrantyNumber" VARCHAR(20) NOT NULL,
              "saleId" TEXT NOT NULL,
              "saleItemId" TEXT NOT NULL,
              "productId" TEXT,
              "productNameSnapshot" VARCHAR(200) NOT NULL,
              "productCodeSnapshot" VARCHAR(100),
              "unitPriceSnapshot" DOUBLE PRECISION NOT NULL,
              "warrantyDuration" INTEGER NOT NULL,
              "warrantyUnit" VARCHAR(10) NOT NULL,
              "warrantyTermsSnapshot" TEXT,
              "serialNumber" VARCHAR(100),
              "customerId" TEXT,
              "customerName" VARCHAR(120),
              "customerIdNumber" VARCHAR(40),
              "customerPhone" VARCHAR(30),
              "sellerId" TEXT,
              "sellerName" VARCHAR(120),
              "startsAt" TIMESTAMP(3) NOT NULL,
              "endsAt" TIMESTAMP(3) NOT NULL,
              "status" VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
              "voidedAt" TIMESTAMP(3),
              "voidReason" VARCHAR(500),
              "parentWarrantyId" TEXT,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_warranties_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_warranties_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_warranties_saleId_fkey"
                FOREIGN KEY ("saleId") REFERENCES "pos_sales"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
              CONSTRAINT "pos_warranties_saleItemId_fkey"
                FOREIGN KEY ("saleItemId") REFERENCES "pos_sale_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
              CONSTRAINT "pos_warranties_productId_fkey"
                FOREIGN KEY ("productId") REFERENCES "pos_products"("id") ON DELETE SET NULL ON UPDATE CASCADE,
              CONSTRAINT "pos_warranties_customerId_fkey"
                FOREIGN KEY ("customerId") REFERENCES "customers"("id") ON DELETE SET NULL ON UPDATE CASCADE,
              CONSTRAINT "pos_warranties_sellerId_fkey"
                FOREIGN KEY ("sellerId") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
              CONSTRAINT "pos_warranties_parentWarrantyId_fkey"
                FOREIGN KEY ("parentWarrantyId") REFERENCES "pos_warranties"("id") ON DELETE SET NULL ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_warranties_businessId_warrantyNumber_key"
            ON "pos_warranties"("businessId", "warrantyNumber");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_warranties_businessId_status_endsAt_idx"
            ON "pos_warranties"("businessId", "status", "endsAt");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_warranties_businessId_saleId_idx"
            ON "pos_warranties"("businessId", "saleId");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_warranties_businessId_saleItemId_idx"
            ON "pos_warranties"("businessId", "saleItemId");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_warranties_businessId_serialNumber_idx"
            ON "pos_warranties"("businessId", "serialNumber");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_warranties_businessId_createdAt_idx"
            ON "pos_warranties"("businessId", "createdAt");
          `);

          this.logger.log(
            '[PrismaService] ✓ 358a - Esquema de Garantías (businesses, categorías, productos, contadores y pos_warranties) sincronizado',
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(
        `[PrismaService] ⚠ 358a - Advertencia sincronizando esquema de Garantías: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 358b — Módulo Garantías (parte 2: reclamos, reemplazo, unidades dañadas y devolución al proveedor):
   * - Enum StockMovementType: GARANTIA y REPOSICION_GARANTIA
   * - pos_warranty_claim_counters, pos_warranty_claims y pos_warranty_damaged_units
   * DDL aditivo e idempotente con advisory lock 340013.
   */
  private async ensureWarrantiesClaimsSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        340013,
        'ensureWarrantiesClaimsSchema',
        async (tx) => {
          await tx.$executeRawUnsafe(`
            ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'GARANTIA';
          `);
          await tx.$executeRawUnsafe(`
            ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'REPOSICION_GARANTIA';
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_warranty_claim_counters" (
              "businessId" TEXT NOT NULL,
              "lastNumber" INTEGER NOT NULL DEFAULT 0,
              CONSTRAINT "pos_warranty_claim_counters_pkey" PRIMARY KEY ("businessId"),
              CONSTRAINT "pos_warranty_claim_counters_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_warranty_claims" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "number" INTEGER NOT NULL,
              "claimNumber" VARCHAR(20) NOT NULL,
              "warrantyId" TEXT NOT NULL,
              "reportedIssue" TEXT NOT NULL,
              "diagnosis" TEXT,
              "isOutOfWarranty" BOOLEAN NOT NULL DEFAULT false,
              "decision" VARCHAR(20) NOT NULL DEFAULT 'PENDING',
              "rejectionReason" TEXT,
              "registeredById" TEXT,
              "registeredByName" VARCHAR(120),
              "decidedById" TEXT,
              "decidedByName" VARCHAR(120),
              "decidedAt" TIMESTAMP(3),
              "replacementProductId" TEXT,
              "replacementProductName" VARCHAR(200),
              "replacementSerialNumber" VARCHAR(100),
              "replacementWarrantyId" TEXT,
              "brandSnapshot" VARCHAR(120),
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_warranty_claims_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_warranty_claims_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_warranty_claims_warrantyId_fkey"
                FOREIGN KEY ("warrantyId") REFERENCES "pos_warranties"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_warranty_claims_registeredById_fkey"
                FOREIGN KEY ("registeredById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
              CONSTRAINT "pos_warranty_claims_decidedById_fkey"
                FOREIGN KEY ("decidedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE,
              CONSTRAINT "pos_warranty_claims_replacementProductId_fkey"
                FOREIGN KEY ("replacementProductId") REFERENCES "pos_products"("id") ON DELETE SET NULL ON UPDATE CASCADE,
              CONSTRAINT "pos_warranty_claims_replacementWarrantyId_fkey"
                FOREIGN KEY ("replacementWarrantyId") REFERENCES "pos_warranties"("id") ON DELETE SET NULL ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_warranty_claims_businessId_claimNumber_key"
            ON "pos_warranty_claims"("businessId", "claimNumber");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_warranty_claims_businessId_warrantyId_idx"
            ON "pos_warranty_claims"("businessId", "warrantyId");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_warranty_claims_businessId_decision_idx"
            ON "pos_warranty_claims"("businessId", "decision");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_warranty_claims_businessId_createdAt_idx"
            ON "pos_warranty_claims"("businessId", "createdAt");
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_warranty_damaged_units" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "claimId" TEXT NOT NULL,
              "warrantyId" TEXT NOT NULL,
              "productId" TEXT,
              "productNameSnapshot" VARCHAR(200) NOT NULL,
              "productCodeSnapshot" VARCHAR(100),
              "brandSnapshot" VARCHAR(120),
              "serialNumber" VARCHAR(100),
              "unitCost" DOUBLE PRECISION NOT NULL DEFAULT 0,
              "supplierId" TEXT,
              "supplierNameSnapshot" VARCHAR(200),
              "status" VARCHAR(30) NOT NULL DEFAULT 'PENDING_SUPPLIER',
              "sentToSupplierAt" TIMESTAMP(3),
              "sentReference" VARCHAR(120),
              "sentNotes" TEXT,
              "resolvedAt" TIMESTAMP(3),
              "resolvedById" TEXT,
              "resolvedByName" VARCHAR(120),
              "resolvedNotes" TEXT,
              "creditAmount" DOUBLE PRECISION,
              "creditReference" VARCHAR(120),
              "lossAmount" DOUBLE PRECISION NOT NULL DEFAULT 0,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_warranty_damaged_units_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_warranty_damaged_units_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_warranty_damaged_units_claimId_fkey"
                FOREIGN KEY ("claimId") REFERENCES "pos_warranty_claims"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_warranty_damaged_units_warrantyId_fkey"
                FOREIGN KEY ("warrantyId") REFERENCES "pos_warranties"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_warranty_damaged_units_productId_fkey"
                FOREIGN KEY ("productId") REFERENCES "pos_products"("id") ON DELETE SET NULL ON UPDATE CASCADE,
              CONSTRAINT "pos_warranty_damaged_units_supplierId_fkey"
                FOREIGN KEY ("supplierId") REFERENCES "pos_suppliers"("id") ON DELETE SET NULL ON UPDATE CASCADE,
              CONSTRAINT "pos_warranty_damaged_units_resolvedById_fkey"
                FOREIGN KEY ("resolvedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_warranty_damaged_units_claimId_key"
            ON "pos_warranty_damaged_units"("claimId");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_warranty_damaged_units_businessId_status_idx"
            ON "pos_warranty_damaged_units"("businessId", "status");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_warranty_damaged_units_businessId_supplierId_idx"
            ON "pos_warranty_damaged_units"("businessId", "supplierId");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_warranty_damaged_units_businessId_createdAt_idx"
            ON "pos_warranty_damaged_units"("businessId", "createdAt");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_warranty_damaged_units_businessId_resolvedAt_idx"
            ON "pos_warranty_damaged_units"("businessId", "resolvedAt");
          `);

          this.logger.log(
            '[PrismaService] ✓ 358b - Esquema de Reclamos y Unidades Dañadas de Garantías (enum + tablas) sincronizado',
          );
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) {
        throw err;
      }
      this.logger.warn(
        `[PrismaService] ⚠ 358b - Advertencia sincronizando esquema de Reclamos de Garantías: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 360a — NEXOL Cobros: producto COBROS, vertical y tabla de Políticas (cobros_settings).
   * DDL aditivo e idempotente con advisory lock 340014.
   */
  private async ensureCobrosBaseSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        340014,
        'ensureCobrosBaseSchema',
        async (tx) => {
          await tx.$executeRawUnsafe(`
            ALTER TYPE "BusinessProductType" ADD VALUE IF NOT EXISTS 'COBROS';
          `);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "business_product_subscriptions"
              ADD COLUMN IF NOT EXISTS "cobrosVertical" VARCHAR(20),
              ADD COLUMN IF NOT EXISTS "cobrosMonthlyFee" DECIMAL(10, 2);
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "cobros_settings" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "lateFeeEnabled" BOOLEAN NOT NULL DEFAULT true,
              "graceDays" INTEGER NOT NULL DEFAULT 10,
              "lateFeeType" VARCHAR(20) NOT NULL DEFAULT 'FIXED',
              "lateFeeValue" DECIMAL(12, 2) NOT NULL DEFAULT 50.00,
              "lateFeeMode" VARCHAR(30) NOT NULL DEFAULT 'MONTHLY_ACCUMULATIVE',
              "lateFeeMaxAmount" DECIMAL(12, 2),
              "lateFeeAppliesTo" VARCHAR(30) NOT NULL DEFAULT 'TUITION_ONLY',
              "allowLateFeeWaiver" BOOLEAN NOT NULL DEFAULT true,
              "allowPartialPayments" BOOLEAN NOT NULL DEFAULT false,
              "partialPaymentOrder" VARCHAR(20) NOT NULL DEFAULT 'LATE_FEE_FIRST',
              "chargeSelection" VARCHAR(20) NOT NULL DEFAULT 'OLDEST_FIRST',
              "acceptCashNio" BOOLEAN NOT NULL DEFAULT true,
              "acceptCashUsd" BOOLEAN NOT NULL DEFAULT true,
              "acceptTransfer" BOOLEAN NOT NULL DEFAULT false,
              "allowMixedCurrency" BOOLEAN NOT NULL DEFAULT true,
              "discountsEnabled" BOOLEAN NOT NULL DEFAULT false,
              "siblingDiscountEnabled" BOOLEAN NOT NULL DEFAULT false,
              "siblingDiscountType" VARCHAR(20) NOT NULL DEFAULT 'PERCENT',
              "siblingDiscountValue" DECIMAL(12, 2) NOT NULL DEFAULT 0,
              "siblingDiscountAppliesFrom" INTEGER NOT NULL DEFAULT 2,
              "receiptPrefix" VARCHAR(10) NOT NULL DEFAULT 'REC',
              "receiptFooter" TEXT,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "cobros_settings_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "cobros_settings_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "cobros_settings_businessId_key"
            ON "cobros_settings"("businessId");
          `);

          this.logger.log(
            '[PrismaService] ✓ 360a - Esquema base de NEXOL Cobros (enum COBROS, cobrosVertical y cobros_settings) sincronizado',
          );
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) {
        throw err;
      }
      this.logger.warn(
        `[PrismaService] ⚠ 360a - Advertencia sincronizando esquema base de NEXOL Cobros: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 360e — Rubro Colegio y campo defaultProduct en industries.
   * DDL y semilla aditivos e idempotentes dentro de una transacción con advisory lock 340015.
   */
  private async ensureColegioIndustrySchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(340015);`);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "industries"
              ADD COLUMN IF NOT EXISTS "defaultProduct" VARCHAR(20);
          `);

          await tx.$executeRawUnsafe(`
            INSERT INTO "industries" (
              "id", "code", "name", "posVertical", "defaultProduct",
              "usesVariants", "tracksBatches", "isActive", "order",
              "createdAt", "updatedAt"
            )
            SELECT
              gen_random_uuid()::text,
              'colegio',
              'Colegio / centro educativo',
              'RETAIL'::"PosVertical",
              'COBROS',
              false,
              false,
              true,
              COALESCE((SELECT MAX("order") FROM "industries"), 0) + 1,
              NOW(),
              NOW()
            WHERE NOT EXISTS (
              SELECT 1 FROM "industries" WHERE "code" = 'colegio'
            );
          `);

          await tx.$executeRawUnsafe(`
            UPDATE "industries"
            SET "defaultProduct" = 'COBROS',
                "updatedAt" = NOW()
            WHERE "code" = 'colegio'
              AND ("defaultProduct" IS NULL OR "defaultProduct" = '');
          `);

          this.logger.log(
            '[PrismaService] ✓ 360e - Columna industries.defaultProduct y rubro Colegio sincronizados',
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(
        `[PrismaService] ⚠ 360e - Advertencia sincronizando rubro Colegio: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 361a — NEXOL Cobros: grados, planes de cobro, familias, contador de códigos y alumnos.
   * DDL aditivo e idempotente dentro de una transacción con advisory lock 340016.
   */
  private async ensureCobrosStructureSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(340016);`);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "cobros_groups" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "name" VARCHAR(100) NOT NULL,
              "level" VARCHAR(60) NOT NULL,
              "sortOrder" INTEGER NOT NULL DEFAULT 0,
              "isActive" BOOLEAN NOT NULL DEFAULT true,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "cobros_groups_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "cobros_groups_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);
          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "cobros_groups_businessId_name_key"
            ON "cobros_groups"("businessId", "name");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_groups_businessId_isActive_sortOrder_idx"
            ON "cobros_groups"("businessId", "isActive", "sortOrder");
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "cobros_plans" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "name" VARCHAR(150) NOT NULL,
              "academicYear" INTEGER NOT NULL,
              "category" VARCHAR(20) NOT NULL,
              "amount" DECIMAL(12, 2) NOT NULL,
              "frequency" VARCHAR(20) NOT NULL,
              "dueDay" INTEGER,
              "activeMonths" INTEGER[] NOT NULL DEFAULT ARRAY[]::INTEGER[],
              "dueDate" TIMESTAMP(3),
              "groupIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
              "isActive" BOOLEAN NOT NULL DEFAULT true,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "cobros_plans_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "cobros_plans_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_plans_businessId_academicYear_isActive_idx"
            ON "cobros_plans"("businessId", "academicYear", "isActive");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_plans_businessId_category_idx"
            ON "cobros_plans"("businessId", "category");
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "cobros_families" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "tutorName" VARCHAR(150) NOT NULL,
              "tutorPhone" VARCHAR(40) NOT NULL,
              "tutorIdNumber" VARCHAR(40),
              "notes" TEXT,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "cobros_families_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "cobros_families_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_families_businessId_tutorPhone_idx"
            ON "cobros_families"("businessId", "tutorPhone");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_families_businessId_tutorName_idx"
            ON "cobros_families"("businessId", "tutorName");
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "cobros_student_counters" (
              "businessId" TEXT NOT NULL,
              "lastNumber" INTEGER NOT NULL DEFAULT 0,
              CONSTRAINT "cobros_student_counters_pkey" PRIMARY KEY ("businessId"),
              CONSTRAINT "cobros_student_counters_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "cobros_students" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "code" VARCHAR(32) NOT NULL,
              "fullName" VARCHAR(160) NOT NULL,
              "groupId" TEXT NOT NULL,
              "section" VARCHAR(20),
              "familyId" TEXT NOT NULL,
              "status" VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
              "enrolledAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "withdrawnAt" TIMESTAMP(3),
              "scholarshipType" VARCHAR(20),
              "scholarshipValue" DECIMAL(12, 2),
              "scholarshipNote" TEXT,
              "creditBalance" DECIMAL(12, 2) NOT NULL DEFAULT 0,
              "notes" TEXT,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "cobros_students_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "cobros_students_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "cobros_students_groupId_fkey"
                FOREIGN KEY ("groupId") REFERENCES "cobros_groups"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
              CONSTRAINT "cobros_students_familyId_fkey"
                FOREIGN KEY ("familyId") REFERENCES "cobros_families"("id") ON DELETE RESTRICT ON UPDATE CASCADE
            );
          `);
          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "cobros_students_businessId_code_key"
            ON "cobros_students"("businessId", "code");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_students_businessId_fullName_idx"
            ON "cobros_students"("businessId", "fullName");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_students_businessId_familyId_idx"
            ON "cobros_students"("businessId", "familyId");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_students_businessId_groupId_status_idx"
            ON "cobros_students"("businessId", "groupId", "status");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_students_businessId_status_idx"
            ON "cobros_students"("businessId", "status");
          `);

          this.logger.log(
            '[PrismaService] ✓ 361a - Esquema de NEXOL Cobros (grados, planes, familias, contadores y alumnos) sincronizado',
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(
        `[PrismaService] ⚠ 361a - Advertencia sincronizando esquema de estructura de NEXOL Cobros: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 362a — NEXOL Cobros: tabla cobros_charges con regla de mora congelada e índice único parcial.
   * DDL aditivo e idempotente dentro de una transacción con advisory lock 340017.
   */
  private async ensureCobrosChargesSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(340017);`);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "cobros_charges" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "studentId" TEXT NOT NULL,
              "planId" TEXT,
              "kind" VARCHAR(20) NOT NULL,
              "category" VARCHAR(20) NOT NULL,
              "periodKey" VARCHAR(64) NOT NULL,
              "concept" VARCHAR(200) NOT NULL,
              "principalAmount" DECIMAL(12, 2) NOT NULL,
              "discountAmount" DECIMAL(12, 2) NOT NULL DEFAULT 0,
              "discountNote" TEXT,
              "dueDate" TIMESTAMP(3) NOT NULL,
              "graceEndsAt" TIMESTAMP(3) NOT NULL,
              "lateFeeEnabled" BOOLEAN NOT NULL DEFAULT false,
              "graceDays" INTEGER NOT NULL DEFAULT 10,
              "lateFeeType" VARCHAR(20) NOT NULL DEFAULT 'FIXED',
              "lateFeeValue" DECIMAL(12, 2) NOT NULL DEFAULT 0,
              "lateFeeMode" VARCHAR(30) NOT NULL DEFAULT 'MONTHLY_ACCUMULATIVE',
              "lateFeeMaxAmount" DECIMAL(12, 2),
              "lateFeeAppliesTo" VARCHAR(30) NOT NULL DEFAULT 'TUITION_ONLY',
              "lateFeeApplies" BOOLEAN NOT NULL DEFAULT false,
              "paidPrincipal" DECIMAL(12, 2) NOT NULL DEFAULT 0,
              "paidLateFee" DECIMAL(12, 2) NOT NULL DEFAULT 0,
              "waivedLateFee" DECIMAL(12, 2) NOT NULL DEFAULT 0,
              "principalPaidAt" TIMESTAMP(3),
              "status" VARCHAR(20) NOT NULL DEFAULT 'PENDING',
              "notes" TEXT,
              "voidReason" TEXT,
              "voidedById" VARCHAR(100),
              "createdById" VARCHAR(100),
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "cobros_charges_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "cobros_charges_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "cobros_charges_studentId_fkey"
                FOREIGN KEY ("studentId") REFERENCES "cobros_students"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
              CONSTRAINT "cobros_charges_planId_fkey"
                FOREIGN KEY ("planId") REFERENCES "cobros_plans"("id") ON DELETE SET NULL ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "cobros_charges_active_plan_unique"
            ON "cobros_charges"("studentId", "planId", "periodKey")
            WHERE "planId" IS NOT NULL AND "status" <> 'VOIDED';
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_charges_businessId_status_dueDate_idx"
            ON "cobros_charges"("businessId", "status", "dueDate");
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_charges_businessId_studentId_status_idx"
            ON "cobros_charges"("businessId", "studentId", "status");
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_charges_businessId_periodKey_idx"
            ON "cobros_charges"("businessId", "periodKey");
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_charges_businessId_category_idx"
            ON "cobros_charges"("businessId", "category");
          `);

          this.logger.log(
            '[PrismaService] ✓ 362a - Tabla cobros_charges e índice único parcial sincronizados',
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(
        `[PrismaService] ⚠ 362a - Advertencia sincronizando esquema cobros_charges: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 363a — NEXOL Cobros: caja propia, movimientos, pagos, tenders, aplicaciones y solvencia.
   * DDL aditivo e idempotente dentro de una transacción con advisory lock 340019.
   */
  private async ensureCobrosCashAndPaymentsSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(340019);`);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "cobros_cash_registers" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "status" VARCHAR(20) NOT NULL DEFAULT 'OPEN',
              "openedById" VARCHAR(100) NOT NULL,
              "openedByName" VARCHAR(120),
              "openedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "openingCashNio" DECIMAL(12, 2) NOT NULL DEFAULT 0,
              "openingCashUsd" DECIMAL(12, 2) NOT NULL DEFAULT 0,
              "closedById" VARCHAR(100),
              "closedByName" VARCHAR(120),
              "closedAt" TIMESTAMP(3),
              "closingCashNio" DECIMAL(12, 2),
              "closingCashUsd" DECIMAL(12, 2),
              "expectedCashNio" DECIMAL(12, 2),
              "expectedCashUsd" DECIMAL(12, 2),
              "differenceNio" DECIMAL(12, 2),
              "differenceUsd" DECIMAL(12, 2),
              "closingNotes" TEXT,
              "deviceName" VARCHAR(120),
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "cobros_cash_registers_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "cobros_cash_registers_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);
          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "cobros_cash_registers_one_open_per_business"
            ON "cobros_cash_registers"("businessId")
            WHERE "status" = 'OPEN';
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_cash_registers_businessId_status_idx"
            ON "cobros_cash_registers"("businessId", "status");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_cash_registers_businessId_openedAt_idx"
            ON "cobros_cash_registers"("businessId", "openedAt");
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "cobros_cash_movements" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "registerId" TEXT NOT NULL,
              "type" VARCHAR(10) NOT NULL,
              "currency" VARCHAR(10) NOT NULL,
              "amount" DECIMAL(12, 2) NOT NULL,
              "reason" TEXT NOT NULL,
              "createdById" VARCHAR(100) NOT NULL,
              "createdByName" VARCHAR(120),
              "paymentId" VARCHAR(100),
              "expenseId" VARCHAR(100),
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "cobros_cash_movements_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "cobros_cash_movements_registerId_fkey"
                FOREIGN KEY ("registerId") REFERENCES "cobros_cash_registers"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_cash_movements_registerId_createdAt_idx"
            ON "cobros_cash_movements"("registerId", "createdAt");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_cash_movements_businessId_createdAt_idx"
            ON "cobros_cash_movements"("businessId", "createdAt");
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "cobros_payment_counters" (
              "businessId" TEXT NOT NULL,
              "lastNumber" INTEGER NOT NULL DEFAULT 0,
              CONSTRAINT "cobros_payment_counters_pkey" PRIMARY KEY ("businessId"),
              CONSTRAINT "cobros_payment_counters_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "cobros_payments" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "studentId" TEXT NOT NULL,
              "registerId" TEXT NOT NULL,
              "receiptNumber" VARCHAR(40) NOT NULL,
              "clientRequestId" VARCHAR(120) NOT NULL,
              "collectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "receivedById" VARCHAR(100) NOT NULL,
              "receivedByName" VARCHAR(120),
              "exchangeRate" DECIMAL(12, 4) NOT NULL,
              "totalAppliedNio" DECIMAL(12, 2) NOT NULL,
              "creditBalanceUsedNio" DECIMAL(12, 2) NOT NULL DEFAULT 0,
              "changeNio" DECIMAL(12, 2) NOT NULL DEFAULT 0,
              "toCreditBalanceNio" DECIMAL(12, 2) NOT NULL DEFAULT 0,
              "notes" TEXT,
              "status" VARCHAR(20) NOT NULL DEFAULT 'COMPLETED',
              "voidReason" TEXT,
              "voidedById" VARCHAR(100),
              "voidedAt" TIMESTAMP(3),
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "cobros_payments_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "cobros_payments_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "cobros_payments_studentId_fkey"
                FOREIGN KEY ("studentId") REFERENCES "cobros_students"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
              CONSTRAINT "cobros_payments_registerId_fkey"
                FOREIGN KEY ("registerId") REFERENCES "cobros_cash_registers"("id") ON DELETE RESTRICT ON UPDATE CASCADE
            );
          `);
          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "cobros_payments_businessId_clientRequestId_key"
            ON "cobros_payments"("businessId", "clientRequestId");
          `);
          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "cobros_payments_businessId_receiptNumber_key"
            ON "cobros_payments"("businessId", "receiptNumber");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_payments_businessId_collectedAt_idx"
            ON "cobros_payments"("businessId", "collectedAt");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_payments_businessId_studentId_collectedAt_idx"
            ON "cobros_payments"("businessId", "studentId", "collectedAt");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_payments_registerId_status_idx"
            ON "cobros_payments"("registerId", "status");
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "cobros_payment_tenders" (
              "id" TEXT NOT NULL,
              "paymentId" TEXT NOT NULL,
              "method" VARCHAR(20) NOT NULL,
              "amount" DECIMAL(12, 2) NOT NULL,
              "amountNio" DECIMAL(12, 2) NOT NULL,
              "reference" VARCHAR(120),
              CONSTRAINT "cobros_payment_tenders_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "cobros_payment_tenders_paymentId_fkey"
                FOREIGN KEY ("paymentId") REFERENCES "cobros_payments"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_payment_tenders_paymentId_idx"
            ON "cobros_payment_tenders"("paymentId");
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "cobros_payment_allocations" (
              "id" TEXT NOT NULL,
              "paymentId" TEXT NOT NULL,
              "chargeId" TEXT NOT NULL,
              "principalApplied" DECIMAL(12, 2) NOT NULL DEFAULT 0,
              "lateFeeApplied" DECIMAL(12, 2) NOT NULL DEFAULT 0,
              "lateFeeQuoted" DECIMAL(12, 2) NOT NULL DEFAULT 0,
              CONSTRAINT "cobros_payment_allocations_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "cobros_payment_allocations_paymentId_fkey"
                FOREIGN KEY ("paymentId") REFERENCES "cobros_payments"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "cobros_payment_allocations_chargeId_fkey"
                FOREIGN KEY ("chargeId") REFERENCES "cobros_charges"("id") ON DELETE RESTRICT ON UPDATE CASCADE
            );
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_payment_allocations_paymentId_idx"
            ON "cobros_payment_allocations"("paymentId");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_payment_allocations_chargeId_idx"
            ON "cobros_payment_allocations"("chargeId");
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "cobros_solvency_counters" (
              "businessId" TEXT NOT NULL,
              "lastNumber" INTEGER NOT NULL DEFAULT 0,
              CONSTRAINT "cobros_solvency_counters_pkey" PRIMARY KEY ("businessId"),
              CONSTRAINT "cobros_solvency_counters_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "cobros_solvency_certificates" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "studentId" TEXT NOT NULL,
              "number" VARCHAR(40) NOT NULL,
              "issuedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "issuedById" VARCHAR(100) NOT NULL,
              "issuedByName" VARCHAR(120),
              "validUntil" TIMESTAMP(3) NOT NULL,
              "purpose" VARCHAR(200),
              "businessName" VARCHAR(180) NOT NULL,
              "studentName" VARCHAR(160) NOT NULL,
              "studentCode" VARCHAR(32) NOT NULL,
              "groupName" VARCHAR(100) NOT NULL,
              "section" VARCHAR(20),
              "tutorName" VARCHAR(150) NOT NULL,
              "tutorPhone" VARCHAR(40) NOT NULL,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "cobros_solvency_certificates_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "cobros_solvency_certificates_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "cobros_solvency_certificates_studentId_fkey"
                FOREIGN KEY ("studentId") REFERENCES "cobros_students"("id") ON DELETE RESTRICT ON UPDATE CASCADE
            );
          `);
          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "cobros_solvency_certificates_businessId_number_key"
            ON "cobros_solvency_certificates"("businessId", "number");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_solvency_certificates_businessId_studentId_issuedAt_idx"
            ON "cobros_solvency_certificates"("businessId", "studentId", "issuedAt");
          `);

          this.logger.log(
            '[PrismaService] ✓ 363a - Tablas de caja, pagos, recibos y solvencia de NEXOL Cobros sincronizadas',
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(
        `[PrismaService] ⚠ 363a - Advertencia sincronizando esquema caja/pagos/solvencia: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 364a — NEXOL Cobros: avisos descartados, categorías de gastos, gastos y reinscripción anual.
   * DDL aditivo e idempotente dentro de una transacción con advisory lock 340020.
   */
  private async ensureCobrosOperationsAndRolloverSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(340020);`);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "cobros_notice_dismissals" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "userId" VARCHAR(100) NOT NULL,
              "noticeType" VARCHAR(60) NOT NULL,
              "dismissedDate" VARCHAR(10) NOT NULL,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "cobros_notice_dismissals_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "cobros_notice_dismissals_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);
          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "cobros_notice_dismissals_unique_day"
            ON "cobros_notice_dismissals"("businessId", "userId", "noticeType", "dismissedDate");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_notice_dismissals_lookup_idx"
            ON "cobros_notice_dismissals"("businessId", "userId", "dismissedDate");
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "cobros_expense_categories" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "name" VARCHAR(100) NOT NULL,
              "isActive" BOOLEAN NOT NULL DEFAULT true,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "cobros_expense_categories_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "cobros_expense_categories_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);
          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "cobros_expense_categories_businessId_name_key"
            ON "cobros_expense_categories"("businessId", "name");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_expense_categories_businessId_isActive_idx"
            ON "cobros_expense_categories"("businessId", "isActive");
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "cobros_expenses" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "date" TIMESTAMP(3) NOT NULL,
              "categoryId" TEXT NOT NULL,
              "description" VARCHAR(300) NOT NULL,
              "amount" DECIMAL(12, 2) NOT NULL,
              "currency" VARCHAR(10) NOT NULL DEFAULT 'NIO',
              "exchangeRate" DECIMAL(12, 4) NOT NULL DEFAULT 1,
              "amountNio" DECIMAL(12, 2) NOT NULL,
              "method" VARCHAR(20) NOT NULL,
              "reference" VARCHAR(120),
              "fromCashRegister" BOOLEAN NOT NULL DEFAULT false,
              "registerId" TEXT,
              "createdById" VARCHAR(100) NOT NULL,
              "createdByName" VARCHAR(120),
              "status" VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
              "voidReason" TEXT,
              "voidedById" VARCHAR(100),
              "voidedAt" TIMESTAMP(3),
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "cobros_expenses_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "cobros_expenses_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "cobros_expenses_categoryId_fkey"
                FOREIGN KEY ("categoryId") REFERENCES "cobros_expense_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
              CONSTRAINT "cobros_expenses_registerId_fkey"
                FOREIGN KEY ("registerId") REFERENCES "cobros_cash_registers"("id") ON DELETE SET NULL ON UPDATE CASCADE
            );
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_expenses_businessId_date_status_idx"
            ON "cobros_expenses"("businessId", "date", "status");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_expenses_businessId_categoryId_status_idx"
            ON "cobros_expenses"("businessId", "categoryId", "status");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_expenses_registerId_idx"
            ON "cobros_expenses"("registerId");
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "cobros_school_year_rollovers" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "fromYear" INTEGER NOT NULL,
              "toYear" INTEGER NOT NULL,
              "mapping" JSONB NOT NULL,
              "movedCount" INTEGER NOT NULL DEFAULT 0,
              "graduatedCount" INTEGER NOT NULL DEFAULT 0,
              "enrollmentCreatedCount" INTEGER NOT NULL DEFAULT 0,
              "appliedById" VARCHAR(100) NOT NULL,
              "appliedByName" VARCHAR(120),
              "appliedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "cobros_school_year_rollovers_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "cobros_school_year_rollovers_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);
          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "cobros_school_year_rollovers_businessId_toYear_key"
            ON "cobros_school_year_rollovers"("businessId", "toYear");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_school_year_rollovers_businessId_appliedAt_idx"
            ON "cobros_school_year_rollovers"("businessId", "appliedAt");
          `);

          this.logger.log(
            '[PrismaService] ✓ 364a - Tablas de avisos, gastos y reinscripción de NEXOL Cobros sincronizadas',
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(
        `[PrismaService] ⚠ 364a - Advertencia sincronizando esquema avisos/gastos/reinscripción: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 371a — Seguimiento de cambio de vendedor en ventas (`sellerChangedAt`) e índices de consulta.
   * DDL aditivo e idempotente dentro de una transacción con advisory lock 340022.
   */
  private async ensureSalesSellerTrackingSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(340022);`);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_sales"
            ADD COLUMN IF NOT EXISTS "sellerChangedAt" TIMESTAMP(3);
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_sales_businessId_sellerId_idx"
            ON "pos_sales"("businessId", "sellerId");
          `);
          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_preorders_businessId_saleId_idx"
            ON "pos_preorders"("businessId", "saleId")
            WHERE "saleId" IS NOT NULL;
          `);

          this.logger.log(
            '[PrismaService] ✓ 371a - Columna sellerChangedAt e índices de ventas por vendedor sincronizados',
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(
        `[PrismaService] ⚠ 371a - Advertencia sincronizando esquema sellerChangedAt: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 373a — Farmacia: tipo de producto (MEDICINE | SUPPLY) e indicador de categoría de medicamentos.
   * DDL aditivo e idempotente dentro de una sola transacción con advisory lock 340023.
   * - Siembra de categorías no-medicamento: corre solo al crear la columna (no pisa ediciones manuales).
   * - Backfill de productos existentes en farmacias: solo filas con pharmacyItemType IS NULL (idempotente),
   *   sin modificar ni borrar ningún atributo existente:
   *     MEDICINE si tiene principio_activo, laboratorio o requiere_receta = true;
   *     SUPPLY solo si no tiene ninguno de esos tres.
   */
  private async ensurePharmacyItemTypeSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(340023);`);

          const catColExists: Array<{ exists: number }> = await tx.$queryRawUnsafe(`
            SELECT 1 AS exists
            FROM information_schema.columns
            WHERE table_schema = current_schema()
              AND table_name = 'pos_categories'
              AND column_name = 'isMedicineCategory';
          `);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_categories"
            ADD COLUMN IF NOT EXISTS "isMedicineCategory" BOOLEAN NOT NULL DEFAULT true;
          `);

          if (catColExists.length === 0) {
            await tx.$executeRawUnsafe(`
              UPDATE "pos_categories" c
              SET "isMedicineCategory" = false
              FROM "businesses" b
              JOIN "industries" i ON i.id = b."industryId"
              WHERE c."businessId" = b.id
                AND LOWER(i.code) = 'farmacia'
                AND (
                  translate(lower(c.name), 'áéíóúüñàèìòùâêîôûäëïö', 'aeiouunaeiouaeiouaeio') LIKE '%insumo%'
                  OR translate(lower(c.name), 'áéíóúüñàèìòùâêîôûäëïö', 'aeiouunaeiouaeiouaeio') LIKE '%material%'
                  OR translate(lower(c.name), 'áéíóúüñàèìòùâêîôûäëïö', 'aeiouunaeiouaeiouaeio') LIKE '%curacion%'
                  OR translate(lower(c.name), 'áéíóúüñàèìòùâêîôûäëïö', 'aeiouunaeiouaeiouaeio') LIKE '%higiene%'
                  OR translate(lower(c.name), 'áéíóúüñàèìòùâêîôûäëïö', 'aeiouunaeiouaeiouaeio') LIKE '%cuidado personal%'
                  OR translate(lower(c.name), 'áéíóúüñàèìòùâêîôûäëïö', 'aeiouunaeiouaeiouaeio') LIKE '%cosmetico%'
                  OR translate(lower(c.name), 'áéíóúüñàèìòùâêîôûäëïö', 'aeiouunaeiouaeiouaeio') LIKE '%bebe%'
                  OR translate(lower(c.name), 'áéíóúüñàèìòùâêîôûäëïö', 'aeiouunaeiouaeiouaeio') LIKE '%panal%'
                  OR translate(lower(c.name), 'áéíóúüñàèìòùâêîôûäëïö', 'aeiouunaeiouaeiouaeio') LIKE '%equipo%'
                  OR translate(lower(c.name), 'áéíóúüñàèìòùâêîôûäëïö', 'aeiouunaeiouaeiouaeio') LIKE '%accesorio%'
                );
            `);
          }

          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_products"
            ADD COLUMN IF NOT EXISTS "pharmacyItemType" VARCHAR(20);
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_products_businessId_pharmacyItemType_idx"
            ON "pos_products"("businessId", "pharmacyItemType")
            WHERE "pharmacyItemType" IS NOT NULL;
          `);

          await tx.$executeRawUnsafe(`
            UPDATE "pos_products" p
            SET "pharmacyItemType" = CASE
              WHEN NULLIF(TRIM(COALESCE(p.attributes->>'principio_activo', '')), '') IS NOT NULL
                OR NULLIF(TRIM(COALESCE(p.attributes->>'laboratorio', '')), '') IS NOT NULL
                OR LOWER(TRIM(COALESCE(p.attributes->>'requiere_receta', ''))) IN ('true', '1', 'si', 'sí')
              THEN 'MEDICINE'
              ELSE 'SUPPLY'
            END
            FROM "businesses" b
            JOIN "industries" i ON i.id = b."industryId"
            WHERE p."businessId" = b.id
              AND LOWER(i.code) = 'farmacia'
              AND UPPER(COALESCE(p.type, 'PRODUCT')) = 'PRODUCT'
              AND p."pharmacyItemType" IS NULL;
          `);

          this.logger.log(
            '[PrismaService] ✓ 373a - Columnas pharmacyItemType e isMedicineCategory (farmacia) sincronizadas',
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(
        `[PrismaService] ⚠ 373a - Advertencia sincronizando esquema pharmacyItemType: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 375a — Garantías: límite de reemplazos por unidad, acción al alcanzar el límite
   * y congelación de política/autorización en pos_warranty_claims.
   * DDL aditivo e idempotente dentro de una transacción con advisory lock 340025.
   * Negocios existentes quedan con warrantyMaxReplacementsPerUnit = NULL (sin límite).
   */
  private async ensureWarrantyReplacementPolicySchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(340025);`);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "businesses"
            ADD COLUMN IF NOT EXISTS "warrantyMaxReplacementsPerUnit" INTEGER,
            ADD COLUMN IF NOT EXISTS "warrantyLimitAction" VARCHAR(30) NOT NULL DEFAULT 'REQUIRE_AUTHORIZATION';
          `);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_warranty_claims"
            ADD COLUMN IF NOT EXISTS "replacementPolicyApplied" VARCHAR(30),
            ADD COLUMN IF NOT EXISTS "limitOverrideAuthorizedById" TEXT,
            ADD COLUMN IF NOT EXISTS "limitOverrideAuthorizedByName" VARCHAR(120),
            ADD COLUMN IF NOT EXISTS "limitOverrideReason" TEXT;
          `);

          this.logger.log(
            '[PrismaService] ✓ 375a - Columnas de política y límite de reemplazos de garantías sincronizadas',
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(
        `[PrismaService] ⚠ 375a - Advertencia sincronizando esquema política de reemplazos: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 378a — Garantías: trazabilidad de quién envió la unidad dañada al proveedor
   * (sentById, sentByName) e índice por fecha de envío al proveedor.
   * DDL aditivo e idempotente dentro de una transacción con advisory lock 340026.
   */
  private async ensureWarrantyReportsSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(340026);`);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_warranty_damaged_units"
            ADD COLUMN IF NOT EXISTS "sentById" TEXT,
            ADD COLUMN IF NOT EXISTS "sentByName" VARCHAR(120);
          `);

          await tx.$executeRawUnsafe(`
            DO $$ BEGIN
              IF NOT EXISTS (
                SELECT 1 FROM information_schema.table_constraints
                WHERE constraint_name = 'pos_warranty_damaged_units_sentById_fkey'
              ) THEN
                ALTER TABLE "pos_warranty_damaged_units"
                ADD CONSTRAINT "pos_warranty_damaged_units_sentById_fkey"
                FOREIGN KEY ("sentById") REFERENCES "users"("id")
                ON DELETE SET NULL ON UPDATE CASCADE;
              END IF;
            END $$;
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_warranty_damaged_units_businessId_sentToSupplierAt_idx"
            ON "pos_warranty_damaged_units"("businessId", "sentToSupplierAt");
          `);

          this.logger.log(
            '[PrismaService] ✓ 378a - Columnas sentById/sentByName e índice de envío al proveedor sincronizados',
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(
        `[PrismaService] ⚠ 378a - Advertencia sincronizando esquema reportes de garantías: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 380a — Servicios y combos separados:
   * Agrega serviceKind ('SERVICE' | 'COMBO'), componentsPricing ('INCLUDED' | 'CHARGED'),
   * comboPricingMode ('FIXED' | 'SUM') y laborPrice DECIMAL(12,2) en pos_products.
   * Migración conservadora (sin cambiar ningún price):
   * - type = 'SERVICE' sin componentes → SERVICE / INCLUDED, laborPrice = price
   * - type = 'SERVICE' con componentes → COMBO / FIXED, price intacto
   * - type = 'PRODUCT' con isRecipe = true → no se tocan (serviceKind queda NULL)
   * DDL aditivo e idempotente dentro de una transacción con advisory lock 340027.
   */
  private async ensureServiceComboSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(340027);`);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_products"
            ADD COLUMN IF NOT EXISTS "serviceKind" VARCHAR(20),
            ADD COLUMN IF NOT EXISTS "componentsPricing" VARCHAR(20),
            ADD COLUMN IF NOT EXISTS "comboPricingMode" VARCHAR(20),
            ADD COLUMN IF NOT EXISTS "laborPrice" DECIMAL(12, 2);
          `);

          await tx.$executeRawUnsafe(`
            UPDATE "pos_products" p
            SET
              "serviceKind" = 'SERVICE',
              "componentsPricing" = 'INCLUDED',
              "comboPricingMode" = NULL,
              "laborPrice" = ROUND(COALESCE(p.price, 0)::numeric, 2)
            WHERE p."type" = 'SERVICE'
              AND p."serviceKind" IS NULL
              AND p."isRecipe" = false
              AND NOT EXISTS (
                SELECT 1 FROM "pos_product_components" c WHERE c."parentProductId" = p.id
              );
          `);

          await tx.$executeRawUnsafe(`
            UPDATE "pos_products" p
            SET
              "serviceKind" = 'COMBO',
              "componentsPricing" = NULL,
              "comboPricingMode" = 'FIXED',
              "laborPrice" = NULL
            WHERE p."type" = 'SERVICE'
              AND p."serviceKind" IS NULL
              AND (
                p."isRecipe" = true
                OR EXISTS (
                  SELECT 1 FROM "pos_product_components" c WHERE c."parentProductId" = p.id
                )
              );
          `);

          this.logger.log(
            '[PrismaService] ✓ 380a - Columnas serviceKind/componentsPricing/comboPricingMode/laborPrice sincronizadas',
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(
        `[PrismaService] ⚠ 380a - Advertencia sincronizando esquema servicios y combos: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 381a — Corrección de compras:
   * Paso 1 (fuera de transacción que use el valor): agrega CORRECCION_COMPRA al enum StockMovementType.
   * Paso 2 (transacción con advisory lock 340028): agrega columnas revision/correctedAt/correctedById/
   * lastCorrectionReason en pos_purchases y crea tabla pos_purchase_revisions.
   */
  private async ensurePurchaseCorrectionSchema(): Promise<void> {
    try {
      await this.withAdvisoryLock(
        340028,
        'ensurePurchaseCorrectionSchema',
        async (tx) => {
          await tx.$executeRawUnsafe(`
            ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'CORRECCION_COMPRA';
          `);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_purchases"
            ADD COLUMN IF NOT EXISTS "revision" INTEGER NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS "correctedAt" TIMESTAMP(3),
            ADD COLUMN IF NOT EXISTS "correctedById" TEXT,
            ADD COLUMN IF NOT EXISTS "lastCorrectionReason" VARCHAR(300);
          `);

          await tx.$executeRawUnsafe(`
            DO $$ BEGIN
              IF NOT EXISTS (
                SELECT 1 FROM information_schema.table_constraints
                WHERE constraint_name = 'pos_purchases_correctedById_fkey'
              ) THEN
                ALTER TABLE "pos_purchases"
                ADD CONSTRAINT "pos_purchases_correctedById_fkey"
                FOREIGN KEY ("correctedById") REFERENCES "users"("id")
                ON DELETE SET NULL ON UPDATE CASCADE;
              END IF;
            END $$;
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_purchase_revisions" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "purchaseId" TEXT NOT NULL,
              "revisionNumber" INTEGER NOT NULL,
              "reason" VARCHAR(300) NOT NULL,
              "correctedById" TEXT,
              "correctedByName" VARCHAR(120) NOT NULL,
              "previousSnapshot" JSONB NOT NULL,
              "changesSummary" JSONB NOT NULL,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_purchase_revisions_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_purchase_revisions_purchaseId_fkey"
                FOREIGN KEY ("purchaseId") REFERENCES "pos_purchases"("id")
                ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_purchase_revisions_correctedById_fkey"
                FOREIGN KEY ("correctedById") REFERENCES "users"("id")
                ON DELETE SET NULL ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_purchase_revisions_purchaseId_revisionNumber_key"
            ON "pos_purchase_revisions"("purchaseId", "revisionNumber");
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_purchase_revisions_businessId_purchaseId_idx"
            ON "pos_purchase_revisions"("businessId", "purchaseId");
          `);

          this.logger.log(
            '[PrismaService] ✓ 381a - Enum CORRECCION_COMPRA, columnas de revisión en pos_purchases y tabla pos_purchase_revisions sincronizados',
          );
        },
      );
    } catch (err: any) {
      if (err instanceof StartupAdvisoryLockTimeoutError) {
        throw err;
      }
      this.logger.warn(
        `[PrismaService] ⚠ 381a - Advertencia sincronizando esquema corrección de compras: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 382a — Lectura de facturas de compra con IA:
   * Transacción idempotente con advisory lock 340029:
   * - businesses: aiInvoiceScanEnabled (boolean default false), aiInvoiceScanDailyLimit (int default 30)
   * - pos_supplier_product_codes: códigos aprendidos por (businessId, supplierId, supplierCode)
   * - pos_ai_invoice_scans: registro de uso, tokens y costo estimado (sin contenido de factura)
   */
  private async ensureAiInvoiceScanSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(340029);`);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "businesses"
            ADD COLUMN IF NOT EXISTS "aiInvoiceScanEnabled" BOOLEAN NOT NULL DEFAULT false,
            ADD COLUMN IF NOT EXISTS "aiInvoiceScanDailyLimit" INTEGER NOT NULL DEFAULT 30;
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_supplier_product_codes" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "supplierId" TEXT NOT NULL,
              "supplierCode" VARCHAR(100) NOT NULL,
              "productId" TEXT NOT NULL,
              "presentationId" TEXT,
              "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_supplier_product_codes_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_supplier_product_codes_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id")
                ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_supplier_product_codes_supplierId_fkey"
                FOREIGN KEY ("supplierId") REFERENCES "pos_suppliers"("id")
                ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_supplier_product_codes_productId_fkey"
                FOREIGN KEY ("productId") REFERENCES "pos_products"("id")
                ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_supplier_product_codes_presentationId_fkey"
                FOREIGN KEY ("presentationId") REFERENCES "pos_product_presentations"("id")
                ON DELETE SET NULL ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_supplier_product_codes_businessId_supplierId_supplierCode_key"
            ON "pos_supplier_product_codes"("businessId", "supplierId", "supplierCode");
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_supplier_product_codes_businessId_supplierId_idx"
            ON "pos_supplier_product_codes"("businessId", "supplierId");
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_supplier_product_codes_productId_idx"
            ON "pos_supplier_product_codes"("productId");
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_ai_invoice_scans" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "userId" TEXT,
              "provider" VARCHAR(30) NOT NULL,
              "model" VARCHAR(80) NOT NULL,
              "pages" INTEGER NOT NULL DEFAULT 1,
              "inputTokens" INTEGER NOT NULL DEFAULT 0,
              "outputTokens" INTEGER NOT NULL DEFAULT 0,
              "estimatedCostUsd" NUMERIC(12, 6) NOT NULL DEFAULT 0,
              "durationMs" INTEGER NOT NULL DEFAULT 0,
              "status" VARCHAR(20) NOT NULL,
              "errorCode" VARCHAR(60),
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_ai_invoice_scans_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_ai_invoice_scans_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id")
                ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_ai_invoice_scans_userId_fkey"
                FOREIGN KEY ("userId") REFERENCES "users"("id")
                ON DELETE SET NULL ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_ai_invoice_scans_businessId_createdAt_idx"
            ON "pos_ai_invoice_scans"("businessId", "createdAt");
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_ai_invoice_scans_businessId_status_createdAt_idx"
            ON "pos_ai_invoice_scans"("businessId", "status", "createdAt");
          `);

          this.logger.log(
            '[PrismaService] ✓ 382a - Columnas IA en businesses y tablas pos_supplier_product_codes / pos_ai_invoice_scans sincronizadas',
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(
        `[PrismaService] ⚠ 382a - Advertencia sincronizando esquema de lectura de facturas con IA: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 382i — Telemetría de costo y errores de la lectura de facturas con IA:
   * Transacción idempotente con advisory lock 340030:
   * - pos_ai_invoice_scans: agrega columnas nullable thoughtsTokens, totalTokens,
   *   attempts, providerStatus, providerMessage (y garantiza model, durationMs, errorCode).
   * - Relaja NOT NULL en inputTokens, outputTokens y estimatedCostUsd sin tocar filas existentes.
   * - Garantiza índice (businessId, createdAt).
   */
  private async ensureAiInvoiceScanTelemetrySchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(340030);`);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_ai_invoice_scans"
            ADD COLUMN IF NOT EXISTS "model" VARCHAR(80),
            ADD COLUMN IF NOT EXISTS "thoughtsTokens" INTEGER,
            ADD COLUMN IF NOT EXISTS "totalTokens" INTEGER,
            ADD COLUMN IF NOT EXISTS "durationMs" INTEGER NOT NULL DEFAULT 0,
            ADD COLUMN IF NOT EXISTS "attempts" INTEGER,
            ADD COLUMN IF NOT EXISTS "providerStatus" INTEGER,
            ADD COLUMN IF NOT EXISTS "providerMessage" VARCHAR(300),
            ADD COLUMN IF NOT EXISTS "errorCode" VARCHAR(60);
          `);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_ai_invoice_scans"
            ALTER COLUMN "inputTokens" DROP NOT NULL,
            ALTER COLUMN "inputTokens" DROP DEFAULT,
            ALTER COLUMN "outputTokens" DROP NOT NULL,
            ALTER COLUMN "outputTokens" DROP DEFAULT,
            ALTER COLUMN "estimatedCostUsd" DROP NOT NULL,
            ALTER COLUMN "estimatedCostUsd" DROP DEFAULT;
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_ai_invoice_scans_businessId_createdAt_idx"
            ON "pos_ai_invoice_scans"("businessId", "createdAt");
          `);

          this.logger.log(
            '[PrismaService] ✓ 382i - Columnas de telemetría (thoughtsTokens, totalTokens, attempts, providerStatus, providerMessage) y nulabilidad en pos_ai_invoice_scans sincronizadas',
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(
        `[PrismaService] ⚠ 382i - Advertencia sincronizando telemetría de facturas IA: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 383b — Actividad de los negocios y último login:
   * Transacción idempotente con advisory lock 340031:
   * - businesses: columna nullable lastActivityAt + índice businesses_lastActivityAt_idx
   * - users: columna nullable lastLoginAt
   */
  private async ensureBusinessActivitySchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(340031);`);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "businesses"
            ADD COLUMN IF NOT EXISTS "lastActivityAt" TIMESTAMP(3);
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "businesses_lastActivityAt_idx"
            ON "businesses"("lastActivityAt");
          `);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "users"
            ADD COLUMN IF NOT EXISTS "lastLoginAt" TIMESTAMP(3);
          `);

          this.logger.log(
            '[PrismaService] ✓ 383b - Columnas businesses.lastActivityAt (con índice) y users.lastLoginAt sincronizadas',
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(
        `[PrismaService] ⚠ 383b - Advertencia sincronizando actividad de negocios: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 388d — NEXOL Cobros multi-unidad (opt-in por negocio):
   * Transacción idempotente con advisory lock 340032:
   * - businesses.cobrosMultiUnitEnabled BOOLEAN NOT NULL DEFAULT false
   * - tabla cobros_units + índices (incluido único parcial por prefijo activo)
   * - columna nullable unitId + FK ON DELETE RESTRICT + índices en las 10 tablas de Cobros
   */
  private async ensureCobrosUnitsSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(340032);`);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "businesses"
            ADD COLUMN IF NOT EXISTS "cobrosMultiUnitEnabled" BOOLEAN NOT NULL DEFAULT false;
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "cobros_units" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "code" VARCHAR(32) NOT NULL,
              "name" VARCHAR(120) NOT NULL,
              "verticalType" VARCHAR(20) NOT NULL DEFAULT 'COLEGIO',
              "receiptTitle" VARCHAR(180),
              "receiptAddress" TEXT,
              "receiptPhone" VARCHAR(40),
              "receiptTaxId" VARCHAR(60),
              "receiptPrefix" VARCHAR(10) NOT NULL,
              "receiptFooter" TEXT,
              "lastReceiptNumber" INTEGER NOT NULL DEFAULT 0,
              "lastStudentNumber" INTEGER NOT NULL DEFAULT 0,
              "studentPrefix" VARCHAR(10) NOT NULL DEFAULT 'A',
              "policyOverrides" JSONB,
              "isDefault" BOOLEAN NOT NULL DEFAULT false,
              "sortOrder" INTEGER NOT NULL DEFAULT 0,
              "isActive" BOOLEAN NOT NULL DEFAULT true,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "cobros_units_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "cobros_units_businessId_fkey" FOREIGN KEY ("businessId")
                REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "cobros_units_businessId_code_key"
            ON "cobros_units"("businessId", "code");
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "cobros_units_active_receipt_prefix_key"
            ON "cobros_units"("businessId", "receiptPrefix")
            WHERE "isActive" = true;
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "cobros_units_businessId_isActive_sortOrder_idx"
            ON "cobros_units"("businessId", "isActive", "sortOrder");
          `);

          const unitTables: Array<{ table: string; fk: string; idxName: string; idxCols: string }> = [
            {
              table: 'cobros_groups',
              fk: 'cobros_groups_unitId_fkey',
              idxName: 'cobros_groups_businessId_unitId_isActive_idx',
              idxCols: '"businessId", "unitId", "isActive"',
            },
            {
              table: 'cobros_plans',
              fk: 'cobros_plans_unitId_fkey',
              idxName: 'cobros_plans_businessId_unitId_academicYear_idx',
              idxCols: '"businessId", "unitId", "academicYear"',
            },
            {
              table: 'cobros_families',
              fk: 'cobros_families_unitId_fkey',
              idxName: 'cobros_families_businessId_unitId_idx',
              idxCols: '"businessId", "unitId"',
            },
            {
              table: 'cobros_students',
              fk: 'cobros_students_unitId_fkey',
              idxName: 'cobros_students_businessId_unitId_status_idx',
              idxCols: '"businessId", "unitId", "status"',
            },
            {
              table: 'cobros_charges',
              fk: 'cobros_charges_unitId_fkey',
              idxName: 'cobros_charges_businessId_unitId_status_dueDate_idx',
              idxCols: '"businessId", "unitId", "status", "dueDate"',
            },
            {
              table: 'cobros_payments',
              fk: 'cobros_payments_unitId_fkey',
              idxName: 'cobros_payments_businessId_unitId_collectedAt_idx',
              idxCols: '"businessId", "unitId", "collectedAt"',
            },
            {
              table: 'cobros_cash_movements',
              fk: 'cobros_cash_movements_unitId_fkey',
              idxName: 'cobros_cash_movements_businessId_unitId_idx',
              idxCols: '"businessId", "unitId"',
            },
            {
              table: 'cobros_expenses',
              fk: 'cobros_expenses_unitId_fkey',
              idxName: 'cobros_expenses_businessId_unitId_date_idx',
              idxCols: '"businessId", "unitId", "date"',
            },
            {
              table: 'cobros_solvency_certificates',
              fk: 'cobros_solvency_certificates_unitId_fkey',
              idxName: 'cobros_solvency_certificates_businessId_unitId_idx',
              idxCols: '"businessId", "unitId"',
            },
            {
              table: 'cobros_school_year_rollovers',
              fk: 'cobros_school_year_rollovers_unitId_fkey',
              idxName: 'cobros_school_year_rollovers_businessId_unitId_idx',
              idxCols: '"businessId", "unitId"',
            },
          ];

          for (const spec of unitTables) {
            await tx.$executeRawUnsafe(`
              ALTER TABLE "${spec.table}"
              ADD COLUMN IF NOT EXISTS "unitId" TEXT;
            `);
            await tx.$executeRawUnsafe(`
              DO $$
              BEGIN
                IF NOT EXISTS (
                  SELECT 1 FROM pg_constraint WHERE conname = '${spec.fk}'
                ) THEN
                  ALTER TABLE "${spec.table}"
                  ADD CONSTRAINT "${spec.fk}"
                  FOREIGN KEY ("unitId") REFERENCES "cobros_units"("id")
                  ON DELETE RESTRICT ON UPDATE CASCADE;
                END IF;
              END $$;
            `);
            await tx.$executeRawUnsafe(`
              CREATE INDEX IF NOT EXISTS "${spec.idxName}"
              ON "${spec.table}"(${spec.idxCols});
            `);
          }

          this.logger.log(
            '[PrismaService] ✓ 388d - Esquema NEXOL Cobros multi-unidad (cobros_units y unitId en 10 tablas) sincronizado',
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(
        `[PrismaService] ⚠ 388d - Advertencia sincronizando unidades de Cobros: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 390c — Presentaciones multinivel al registrar compras y memoria por proveedor:
   * Transacción idempotente con advisory lock 340033:
   * - pos_product_presentations: sellEnabled (DEFAULT true), childPresentationId (FK), unitsPerParent
   * - pos_purchase_items: packagingLevels JSONB
   * - pos_supplier_product_codes: packagingName, conversionFactor, packagingLevels
   * - tabla pos_supplier_product_packagings con único (businessId, supplierId, productId)
   */
  private async ensurePurchasePackagingLevelsSchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(340033);`);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_product_presentations"
            ADD COLUMN IF NOT EXISTS "sellEnabled" BOOLEAN NOT NULL DEFAULT true,
            ADD COLUMN IF NOT EXISTS "childPresentationId" TEXT,
            ADD COLUMN IF NOT EXISTS "unitsPerParent" DECIMAL(12, 3);
          `);

          await tx.$executeRawUnsafe(`
            DO $$
            BEGIN
              IF NOT EXISTS (
                SELECT 1 FROM pg_constraint
                WHERE conname = 'pos_product_presentations_childPresentationId_fkey'
              ) THEN
                ALTER TABLE "pos_product_presentations"
                ADD CONSTRAINT "pos_product_presentations_childPresentationId_fkey"
                FOREIGN KEY ("childPresentationId") REFERENCES "pos_product_presentations"("id")
                ON DELETE SET NULL ON UPDATE CASCADE;
              END IF;
            END $$;
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_product_presentations_biz_prod_active_sell_idx"
            ON "pos_product_presentations"("businessId", "productId", "isActive", "sellEnabled", "sortOrder");
          `);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_purchase_items"
            ADD COLUMN IF NOT EXISTS "packagingLevels" JSONB;
          `);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_supplier_product_codes"
            ADD COLUMN IF NOT EXISTS "packagingName" VARCHAR(100),
            ADD COLUMN IF NOT EXISTS "conversionFactor" DECIMAL(12, 3),
            ADD COLUMN IF NOT EXISTS "packagingLevels" JSONB;
          `);

          await tx.$executeRawUnsafe(`
            CREATE TABLE IF NOT EXISTS "pos_supplier_product_packagings" (
              "id" TEXT NOT NULL,
              "businessId" TEXT NOT NULL,
              "supplierId" TEXT NOT NULL,
              "productId" TEXT NOT NULL,
              "presentationId" TEXT,
              "packagingName" VARCHAR(100),
              "conversionFactor" DECIMAL(12, 3) NOT NULL DEFAULT 1,
              "packagingLevels" JSONB,
              "lastUnitCost" DECIMAL(12, 4),
              "lastBaseUnitCost" DECIMAL(12, 4),
              "lastUsedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
              CONSTRAINT "pos_supplier_product_packagings_pkey" PRIMARY KEY ("id"),
              CONSTRAINT "pos_supplier_product_packagings_businessId_fkey"
                FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_supplier_product_packagings_supplierId_fkey"
                FOREIGN KEY ("supplierId") REFERENCES "pos_suppliers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_supplier_product_packagings_productId_fkey"
                FOREIGN KEY ("productId") REFERENCES "pos_products"("id") ON DELETE CASCADE ON UPDATE CASCADE,
              CONSTRAINT "pos_supplier_product_packagings_presentationId_fkey"
                FOREIGN KEY ("presentationId") REFERENCES "pos_product_presentations"("id") ON DELETE SET NULL ON UPDATE CASCADE
            );
          `);

          await tx.$executeRawUnsafe(`
            CREATE UNIQUE INDEX IF NOT EXISTS "pos_supplier_product_packagings_biz_sup_prod_key"
            ON "pos_supplier_product_packagings"("businessId", "supplierId", "productId");
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_supplier_product_packagings_biz_sup_idx"
            ON "pos_supplier_product_packagings"("businessId", "supplierId");
          `);

          await tx.$executeRawUnsafe(`
            CREATE INDEX IF NOT EXISTS "pos_supplier_product_packagings_productId_idx"
            ON "pos_supplier_product_packagings"("productId");
          `);

          this.logger.log(
            '[PrismaService] ✓ 390c - Esquema de presentaciones multinivel y memoria de empaque por proveedor sincronizado',
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(
        `[PrismaService] ⚠ 390c - Advertencia sincronizando presentaciones multinivel: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 391a — Detección de IVA incluido en precios de factura y memoria por proveedor:
   * Transacción idempotente con advisory lock 340034:
   * - pos_suppliers."invoicePricesIncludeTax" BOOLEAN (nullable)
   */
  private async ensureSupplierInvoiceTaxMemorySchema(): Promise<void> {
    try {
      await this.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SELECT pg_advisory_xact_lock(340034);`);

          await tx.$executeRawUnsafe(`
            ALTER TABLE "pos_suppliers"
            ADD COLUMN IF NOT EXISTS "invoicePricesIncludeTax" BOOLEAN;
          `);

          this.logger.log(
            '[PrismaService] ✓ 391a - Columna pos_suppliers.invoicePricesIncludeTax sincronizada',
          );
        },
        { maxWait: 10000, timeout: 60000 },
      );
    } catch (err: any) {
      this.logger.warn(
        `[PrismaService] ⚠ 391a - Advertencia sincronizando memoria de IVA por proveedor: ${err?.message || err}`,
      );
      throw err;
    }
  }

  /**
   * 398a — Versión de sesión y fecha de cambio de contraseña en usuarios:
   * DDL idempotente con withAdvisoryLock(340035):
   * - users."tokenVersion" INTEGER NOT NULL DEFAULT 1
   * - users."passwordChangedAt" TIMESTAMPTZ
   */
  private async ensureUserTokenVersionSchema(): Promise<void> {
    await this.withAdvisoryLock(
      340035,
      'ensureUserTokenVersionSchema',
      async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "users"
          ADD COLUMN IF NOT EXISTS "tokenVersion" INTEGER NOT NULL DEFAULT 1;
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "users"
          ADD COLUMN IF NOT EXISTS "passwordChangedAt" TIMESTAMPTZ;
        `);

        this.logger.log(
          '[PrismaService] ✓ 398a - Columnas users.tokenVersion y users.passwordChangedAt sincronizadas',
        );
      },
    );
  }

  /**
   * 400a — Permisos por usuario (opt-in por negocio) y tabla de excepciones por usuario/sucursal:
   * DDL idempotente con withAdvisoryLock(340036):
   * - businesses."userPermissionsEnabled" BOOLEAN NOT NULL DEFAULT false
   * - user_module_permissions (única por userId + businessId)
   */
  private async ensureUserModulePermissionsSchema(): Promise<void> {
    await this.withAdvisoryLock(
      340036,
      'ensureUserModulePermissionsSchema',
      async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "businesses"
          ADD COLUMN IF NOT EXISTS "userPermissionsEnabled" BOOLEAN NOT NULL DEFAULT false;
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "user_module_permissions" (
            "id" TEXT NOT NULL,
            "userId" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "moduleOverrides" JSONB NOT NULL DEFAULT '{}'::jsonb,
            "flagOverrides" JSONB NOT NULL DEFAULT '{}'::jsonb,
            "permissionsVersion" INTEGER NOT NULL DEFAULT 1,
            "updatedById" TEXT,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            CONSTRAINT "user_module_permissions_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "user_module_permissions_userId_fkey" FOREIGN KEY ("userId") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "user_module_permissions_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "user_module_permissions_updatedById_fkey" FOREIGN KEY ("updatedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "user_module_permissions_userId_businessId_key"
          ON "user_module_permissions"("userId", "businessId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "user_module_permissions_businessId_idx"
          ON "user_module_permissions"("businessId");
        `);

        this.logger.log(
          '[PrismaService] ✓ 400a - Columna businesses.userPermissionsEnabled y tabla user_module_permissions sincronizadas',
        );
      },
    );
  }

  /**
   * 424a (Etapa 2) - Avisos push más útiles: versión de canales, preferencias por usuario,
   * estado persistente de recordatorios, historial de entregas por persona y eventos offline >24h diferidos.
   * DDL idempotente con withAdvisoryLock(340037).
   */
  private async ensurePushUsefulAlertsSchema(): Promise<void> {
    await this.withAdvisoryLock(
      340037,
      'ensurePushUsefulAlertsSchema',
      async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_push_tokens"
          ADD COLUMN IF NOT EXISTS "channelVersion" INTEGER;
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_push_user_settings" (
            "userId" TEXT NOT NULL,
            "reminderFrequency" VARCHAR(20) NOT NULL DEFAULT 'EVERY_3_DAYS',
            "largeSaleThreshold" DECIMAL(12, 2),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            CONSTRAINT "pos_push_user_settings_pkey" PRIMARY KEY ("userId")
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_push_reminder_state" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "itemType" VARCHAR(30) NOT NULL,
            "entityId" TEXT NOT NULL,
            "firstDetectedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "lastMilestone" INTEGER,
            "resolvedAt" TIMESTAMPTZ,
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            CONSTRAINT "pos_push_reminder_state_pkey" PRIMARY KEY ("id")
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_push_reminder_state_biz_type_entity_key"
          ON "pos_push_reminder_state"("businessId", "itemType", "entityId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_push_reminder_state_biz_resolved_idx"
          ON "pos_push_reminder_state"("businessId", "resolvedAt");
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_push_reminder_deliveries" (
            "id" TEXT NOT NULL,
            "userId" TEXT NOT NULL,
            "dateManagua" VARCHAR(10) NOT NULL,
            "sentAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            "summaryJson" JSONB,
            CONSTRAINT "pos_push_reminder_deliveries_pkey" PRIMARY KEY ("id")
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_push_reminder_deliveries_user_date_key"
          ON "pos_push_reminder_deliveries"("userId", "dateManagua");
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_push_deferred_offline_events" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "eventType" VARCHAR(30) NOT NULL,
            "entityId" TEXT NOT NULL,
            "occurredAt" TIMESTAMPTZ NOT NULL,
            "actorId" TEXT,
            "approvedById" TEXT,
            "includedInDigestDate" VARCHAR(10),
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            CONSTRAINT "pos_push_deferred_offline_events_pkey" PRIMARY KEY ("id")
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_push_deferred_offline_events_biz_type_entity_key"
          ON "pos_push_deferred_offline_events"("businessId", "eventType", "entityId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_push_deferred_offline_events_pending_idx"
          ON "pos_push_deferred_offline_events"("businessId", "includedInDigestDate");
        `);

        this.logger.log(
          '[PrismaService] ✓ 424a - Esquema de avisos push útiles sincronizado (channelVersion, pos_push_user_settings, pos_push_reminder_state, pos_push_reminder_deliveries, pos_push_deferred_offline_events).',
        );
      },
    );
  }

  /**
   * 430a - Horario y frecuencia propia por cada aviso programado.
   * DDL idempotente con withAdvisoryLock(340038).
   */
  private async ensurePushUserSchedulesSchema(): Promise<void> {
    await this.withAdvisoryLock(
      340038,
      'ensurePushUserSchedulesSchema',
      async (tx) => {
        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_push_user_schedules" (
            "id" TEXT NOT NULL,
            "userId" TEXT NOT NULL,
            "scheduleKey" VARCHAR(40) NOT NULL,
            "frequency" VARCHAR(20) NOT NULL,
            "daysOfWeek" INTEGER[] NOT NULL DEFAULT ARRAY[1,2,3,4,5,6,7],
            "timeOfDay" VARCHAR(5) NOT NULL DEFAULT '08:00',
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            CONSTRAINT "pos_push_user_schedules_pkey" PRIMARY KEY ("id")
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_push_user_schedules_userId_scheduleKey_key"
          ON "pos_push_user_schedules"("userId", "scheduleKey");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_push_user_schedules_timeOfDay_idx"
          ON "pos_push_user_schedules"("timeOfDay");
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_push_schedule_deliveries" (
            "id" TEXT NOT NULL,
            "userId" TEXT NOT NULL,
            "scheduleKey" VARCHAR(40) NOT NULL,
            "dateManagua" VARCHAR(10) NOT NULL,
            "slotTime" VARCHAR(5) NOT NULL,
            "sentAt" TIMESTAMPTZ NOT NULL DEFAULT now(),
            CONSTRAINT "pos_push_schedule_deliveries_pkey" PRIMARY KEY ("id")
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_push_schedule_deliveries_user_key_date_key"
          ON "pos_push_schedule_deliveries"("userId", "scheduleKey", "dateManagua");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_push_schedule_deliveries_user_key_sent_idx"
          ON "pos_push_schedule_deliveries"("userId", "scheduleKey", "dateManagua" DESC);
        `);

        this.logger.log(
          '[PrismaService] ✓ 430a - Tablas de horarios por aviso programado sincronizadas (pos_push_user_schedules, pos_push_schedule_deliveries).',
        );
      },
    );
  }

  /**
   * 443a - Devoluciones a proveedor:
   * - Enum StockMovementType += DEVOLUCION_PROVEEDOR
   * - pos_payable_accounts.returnedAmount DECIMAL(12,2) NOT NULL DEFAULT 0
   * - Tablas: pos_supplier_return_counters, pos_supplier_returns, pos_supplier_return_items,
   *   pos_supplier_return_replacements, pos_supplier_return_replacement_items, pos_supplier_credit_applications.
   * DDL idempotente con withAdvisoryLock(340039).
   */
  private async ensureSupplierReturnsSchema(): Promise<void> {
    await this.withAdvisoryLock(
      340039,
      'ensureSupplierReturnsSchema',
      async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TYPE "StockMovementType" ADD VALUE IF NOT EXISTS 'DEVOLUCION_PROVEEDOR';
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_payable_accounts"
          ADD COLUMN IF NOT EXISTS "returnedAmount" DECIMAL(12, 2) NOT NULL DEFAULT 0;
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_supplier_return_counters" (
            "businessId" TEXT NOT NULL,
            "lastNumber" INTEGER NOT NULL DEFAULT 0,
            CONSTRAINT "pos_supplier_return_counters_pkey" PRIMARY KEY ("businessId")
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_supplier_returns" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "returnNumber" VARCHAR(30) NOT NULL,
            "purchaseId" TEXT,
            "supplierId" TEXT NOT NULL,
            "reason" VARCHAR(30) NOT NULL,
            "notes" TEXT,
            "resolution" VARCHAR(30) NOT NULL,
            "excessResolution" VARCHAR(30),
            "totalAmount" DECIMAL(12, 2) NOT NULL,
            "appliedToPayableAmount" DECIMAL(12, 2) NOT NULL DEFAULT 0,
            "payableAccountId" TEXT,
            "supplierCreditAmount" DECIMAL(12, 2) NOT NULL DEFAULT 0,
            "supplierCreditRemaining" DECIMAL(12, 2) NOT NULL DEFAULT 0,
            "refundAmount" DECIMAL(12, 2) NOT NULL DEFAULT 0,
            "refundMethod" "PosPaymentMethod",
            "cashMovementId" TEXT,
            "replacementStatus" VARCHAR(20),
            "status" VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
            "returnDate" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "createdById" TEXT NOT NULL,
            "voidedAt" TIMESTAMP(3),
            "voidedById" TEXT,
            "voidReason" VARCHAR(500),
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_supplier_returns_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_supplier_returns_businessId_fkey"
              FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_supplier_returns_purchaseId_fkey"
              FOREIGN KEY ("purchaseId") REFERENCES "pos_purchases"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_supplier_returns_supplierId_fkey"
              FOREIGN KEY ("supplierId") REFERENCES "pos_suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_supplier_returns_payableAccountId_fkey"
              FOREIGN KEY ("payableAccountId") REFERENCES "pos_payable_accounts"("id") ON DELETE SET NULL ON UPDATE CASCADE,
            CONSTRAINT "pos_supplier_returns_cashMovementId_fkey"
              FOREIGN KEY ("cashMovementId") REFERENCES "pos_cash_movements"("id") ON DELETE SET NULL ON UPDATE CASCADE,
            CONSTRAINT "pos_supplier_returns_createdById_fkey"
              FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_supplier_returns_voidedById_fkey"
              FOREIGN KEY ("voidedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_supplier_returns_businessId_returnNumber_key"
          ON "pos_supplier_returns"("businessId", "returnNumber");
        `);
        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_supplier_returns_cashMovementId_key"
          ON "pos_supplier_returns"("cashMovementId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_supplier_returns_businessId_returnDate_idx"
          ON "pos_supplier_returns"("businessId", "returnDate");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_supplier_returns_businessId_supplierId_idx"
          ON "pos_supplier_returns"("businessId", "supplierId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_supplier_returns_businessId_purchaseId_idx"
          ON "pos_supplier_returns"("businessId", "purchaseId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_supplier_returns_businessId_status_idx"
          ON "pos_supplier_returns"("businessId", "status");
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_supplier_return_items" (
            "id" TEXT NOT NULL,
            "supplierReturnId" TEXT NOT NULL,
            "purchaseItemId" TEXT,
            "productId" TEXT NOT NULL,
            "batchId" TEXT,
            "batchNumber" VARCHAR(100),
            "presentationId" TEXT,
            "presentationName" VARCHAR(100),
            "conversionFactor" DECIMAL(12, 3) NOT NULL DEFAULT 1,
            "quantity" DECIMAL(12, 3) NOT NULL,
            "baseQuantity" DECIMAL(12, 3) NOT NULL,
            "unitCost" DECIMAL(12, 4) NOT NULL,
            "baseUnitCost" DECIMAL(12, 4) NOT NULL,
            "subtotal" DECIMAL(12, 2) NOT NULL,
            "reason" VARCHAR(30),
            "notes" VARCHAR(300),
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_supplier_return_items_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_supplier_return_items_supplierReturnId_fkey"
              FOREIGN KEY ("supplierReturnId") REFERENCES "pos_supplier_returns"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_supplier_return_items_purchaseItemId_fkey"
              FOREIGN KEY ("purchaseItemId") REFERENCES "pos_purchase_items"("id") ON DELETE SET NULL ON UPDATE CASCADE,
            CONSTRAINT "pos_supplier_return_items_productId_fkey"
              FOREIGN KEY ("productId") REFERENCES "pos_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_supplier_return_items_batchId_fkey"
              FOREIGN KEY ("batchId") REFERENCES "pos_product_batches"("id") ON DELETE SET NULL ON UPDATE CASCADE,
            CONSTRAINT "pos_supplier_return_items_presentationId_fkey"
              FOREIGN KEY ("presentationId") REFERENCES "pos_product_presentations"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_supplier_return_items_supplierReturnId_idx"
          ON "pos_supplier_return_items"("supplierReturnId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_supplier_return_items_purchaseItemId_idx"
          ON "pos_supplier_return_items"("purchaseItemId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_supplier_return_items_productId_idx"
          ON "pos_supplier_return_items"("productId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_supplier_return_replacements" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "supplierReturnId" TEXT NOT NULL,
            "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "notes" VARCHAR(500),
            "status" VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
            "receivedById" TEXT NOT NULL,
            "voidedAt" TIMESTAMP(3),
            "voidedById" TEXT,
            "voidReason" VARCHAR(500),
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_supplier_return_replacements_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_supplier_return_replacements_supplierReturnId_fkey"
              FOREIGN KEY ("supplierReturnId") REFERENCES "pos_supplier_returns"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_supplier_return_replacements_receivedById_fkey"
              FOREIGN KEY ("receivedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_supplier_return_replacements_voidedById_fkey"
              FOREIGN KEY ("voidedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_supplier_return_replacements_supplierReturnId_idx"
          ON "pos_supplier_return_replacements"("supplierReturnId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_supplier_return_replacements_businessId_receivedAt_idx"
          ON "pos_supplier_return_replacements"("businessId", "receivedAt");
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_supplier_return_replacement_items" (
            "id" TEXT NOT NULL,
            "replacementId" TEXT NOT NULL,
            "returnItemId" TEXT NOT NULL,
            "productId" TEXT NOT NULL,
            "batchId" TEXT,
            "batchNumber" VARCHAR(100),
            "expiryDate" DATE,
            "conversionFactor" DECIMAL(12, 3) NOT NULL DEFAULT 1,
            "quantity" DECIMAL(12, 3) NOT NULL,
            "baseQuantity" DECIMAL(12, 3) NOT NULL,
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_supplier_return_replacement_items_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_supplier_return_replacement_items_replacementId_fkey"
              FOREIGN KEY ("replacementId") REFERENCES "pos_supplier_return_replacements"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_supplier_return_replacement_items_returnItemId_fkey"
              FOREIGN KEY ("returnItemId") REFERENCES "pos_supplier_return_items"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_supplier_return_replacement_items_productId_fkey"
              FOREIGN KEY ("productId") REFERENCES "pos_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_supplier_return_replacement_items_batchId_fkey"
              FOREIGN KEY ("batchId") REFERENCES "pos_product_batches"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_supplier_return_replacement_items_replacementId_idx"
          ON "pos_supplier_return_replacement_items"("replacementId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_supplier_return_replacement_items_returnItemId_idx"
          ON "pos_supplier_return_replacement_items"("returnItemId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_supplier_credit_applications" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "supplierReturnId" TEXT NOT NULL,
            "payableAccountId" TEXT NOT NULL,
            "supplierId" TEXT NOT NULL,
            "amount" DECIMAL(12, 2) NOT NULL,
            "notes" VARCHAR(500),
            "status" VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
            "appliedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            "appliedById" TEXT NOT NULL,
            "voidedAt" TIMESTAMP(3),
            "voidedById" TEXT,
            "voidReason" VARCHAR(500),
            "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
            CONSTRAINT "pos_supplier_credit_applications_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_supplier_credit_applications_businessId_fkey"
              FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_supplier_credit_applications_supplierReturnId_fkey"
              FOREIGN KEY ("supplierReturnId") REFERENCES "pos_supplier_returns"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_supplier_credit_applications_payableAccountId_fkey"
              FOREIGN KEY ("payableAccountId") REFERENCES "pos_payable_accounts"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_supplier_credit_applications_supplierId_fkey"
              FOREIGN KEY ("supplierId") REFERENCES "pos_suppliers"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_supplier_credit_applications_appliedById_fkey"
              FOREIGN KEY ("appliedById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_supplier_credit_applications_voidedById_fkey"
              FOREIGN KEY ("voidedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_supplier_credit_applications_supplierReturnId_idx"
          ON "pos_supplier_credit_applications"("supplierReturnId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_supplier_credit_applications_payableAccountId_idx"
          ON "pos_supplier_credit_applications"("payableAccountId");
        `);
        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_supplier_credit_applications_businessId_supplierId_idx"
          ON "pos_supplier_credit_applications"("businessId", "supplierId");
        `);

        this.logger.log(
          '[PrismaService] ✓ 443a - Esquema de devoluciones a proveedor sincronizado (DEVOLUCION_PROVEEDOR, returnedAmount y tablas pos_supplier_returns*).',
        );
      },
    );
  }

  /**
   * 447b - Actualizar constraint pos_receipt_links_document_target_check para aceptar PREORDER
   * (preorderId NOT NULL, saleId NULL y quoteId NULL), preservando exactamente las ramas SALE y QUOTE.
   * Si la definición actual ya incluye PREORDER, no hace nada; si no, hace DROP + ADD en la misma transacción.
   * DDL idempotente con withAdvisoryLock(340040).
   */
  private async ensurePreorderReceiptLinksConstraintSchema(): Promise<void> {
    await this.withAdvisoryLock(
      340040,
      'ensurePreorderReceiptLinksConstraintSchema',
      async (tx) => {
        const rows = await tx.$queryRaw<Array<{ def: string }>>`
          SELECT pg_get_constraintdef(c.oid) AS def
          FROM pg_constraint c
          JOIN pg_class t ON t.oid = c.conrelid
          JOIN pg_namespace n ON n.oid = t.relnamespace
          WHERE n.nspname = current_schema()
            AND t.relname = 'pos_receipt_links'
            AND c.conname = 'pos_receipt_links_document_target_check'
          LIMIT 1
        `;

        const currentDef = rows[0]?.def || '';
        if (currentDef.includes('PREORDER')) {
          return;
        }

        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_receipt_links"
            DROP CONSTRAINT IF EXISTS "pos_receipt_links_document_target_check";
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_receipt_links"
            ADD CONSTRAINT "pos_receipt_links_document_target_check"
            CHECK (
              ("documentKind" = 'SALE' AND "saleId" IS NOT NULL AND "quoteId" IS NULL)
              OR
              ("documentKind" = 'QUOTE' AND "quoteId" IS NOT NULL AND "saleId" IS NULL)
              OR
              ("documentKind" = 'PREORDER' AND "preorderId" IS NOT NULL AND "saleId" IS NULL AND "quoteId" IS NULL)
            );
        `);

        this.logger.log(
          '[PrismaService] ✓ 447b - Constraint pos_receipt_links_document_target_check actualizado para aceptar PREORDER.',
        );
      },
    );
  }

  /**
   * 452a - Desglose financiero real en compras (subtotal y descuento siempre sin IVA,
   * IVA total/por línea, exento y bandera costIncludesTax). Todas nullable para no tocar
   * compras históricas. DDL idempotente con withAdvisoryLock(340041).
   */
  private async ensurePurchaseFinancialsSchema(): Promise<void> {
    await this.withAdvisoryLock(
      340041,
      'ensurePurchaseFinancialsSchema',
      async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_purchases"
            ADD COLUMN IF NOT EXISTS "subtotal" DECIMAL(12, 2),
            ADD COLUMN IF NOT EXISTS "discountAmount" DECIMAL(12, 2),
            ADD COLUMN IF NOT EXISTS "discountPct" DECIMAL(7, 4),
            ADD COLUMN IF NOT EXISTS "taxAmount" DECIMAL(12, 2),
            ADD COLUMN IF NOT EXISTS "taxRate" DECIMAL(5, 4),
            ADD COLUMN IF NOT EXISTS "costIncludesTax" BOOLEAN;
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_purchase_items"
            ADD COLUMN IF NOT EXISTS "grossUnitCost" DECIMAL(12, 4),
            ADD COLUMN IF NOT EXISTS "lineDiscountPct" DECIMAL(7, 4),
            ADD COLUMN IF NOT EXISTS "lineDiscountAmount" DECIMAL(12, 2),
            ADD COLUMN IF NOT EXISTS "taxExempt" BOOLEAN,
            ADD COLUMN IF NOT EXISTS "taxAmount" DECIMAL(12, 2);
        `);

        this.logger.log(
          '[PrismaService] ✓ 452a - Columnas financieras de compras (pos_purchases y pos_purchase_items) sincronizadas.',
        );
      },
    );
  }

  /**
   * 458a - Optimización de consumo (Railway/Postgres):
   * - Columna nullable businesses.catalogUpdatedAt para sellar borrados físicos y cambios de configuración/módulos.
   * - Índices aditivos e idempotentes en tablas de mayor tráfico (/catalog-snapshot, /cash-register/current,
   *   cron de despachos y guard móvil).
   * DDL idempotente con withAdvisoryLock(340042).
   */
  private async ensurePerformanceAndSnapshotSchema(): Promise<void> {
    await this.withAdvisoryLock(
      340042,
      'ensurePerformanceAndSnapshotSchema',
      async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "businesses"
            ADD COLUMN IF NOT EXISTS "catalogUpdatedAt" TIMESTAMP(3);
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_sales_cashRegisterId_createdAt_idx"
          ON "pos_sales"("cashRegisterId", "createdAt" DESC)
          WHERE "cashRegisterId" IS NOT NULL;
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_cash_movements_cashRegisterId_idx"
          ON "pos_cash_movements"("cashRegisterId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "order_dispatches_sent_timeout_idx"
          ON "order_dispatches"("timeoutAt")
          WHERE "status" = 'SENT';
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_products_businessId_updatedAt_idx"
          ON "pos_products"("businessId", "updatedAt" DESC);
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_products_businessId_isActive_isVariantParent_idx"
          ON "pos_products"("businessId", "isActive", "isVariantParent");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_product_batches_businessId_updatedAt_idx"
          ON "pos_product_batches"("businessId", "updatedAt" DESC);
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_credit_accounts_businessId_updatedAt_idx"
          ON "pos_credit_accounts"("businessId", "updatedAt" DESC);
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "customers_businessId_updatedAt_idx"
          ON "customers"("businessId", "updatedAt" DESC);
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_devices_deviceId_idx"
          ON "pos_devices"("deviceId");
        `);

        this.logger.log(
          '[PrismaService] ✓ 458a - businesses.catalogUpdatedAt e índices de rendimiento sincronizados.',
        );
      },
    );
  }

  /**
   * 462a - Despachar más de lo pedido (cobradas y/o regalía) en preventa:
   * - pos_preventa_settings."allowOverDispatch" (apagado por defecto)
   * - pos_preorder_items."deliveredBonusQty" (regalía efectivamente entregada)
   * - pos_sale_items."isBonus" (marca explícita de líneas de regalía en ventas/comprobantes/devoluciones)
   * DDL idempotente con withAdvisoryLock(340043).
   */
  private async ensurePreventaOverDispatchSchema(): Promise<void> {
    await this.withAdvisoryLock(
      340043,
      'ensurePreventaOverDispatchSchema',
      async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_preventa_settings"
            ADD COLUMN IF NOT EXISTS "allowOverDispatch" BOOLEAN NOT NULL DEFAULT false;
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_preorder_items"
            ADD COLUMN IF NOT EXISTS "deliveredBonusQty" DECIMAL(12, 3);
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_sale_items"
            ADD COLUMN IF NOT EXISTS "isBonus" BOOLEAN NOT NULL DEFAULT false;
        `);

        this.logger.log(
          '[PrismaService] ✓ 462a - Columnas allowOverDispatch, deliveredBonusQty e isBonus sincronizadas.',
        );
      },
    );
  }

  /**
   * 463a - Abonos de clientes en efectivo ligados al cierre de caja:
   * - pos_cash_movements."source" VARCHAR(40) para separar "Abonos de clientes" de otras entradas
   * - pos_credit_payments."cashMovementId" (N:1, sin UNIQUE, para permitir 1 movimiento por corte/abono FIFO)
   * DDL idempotente con withAdvisoryLock(340044).
   */
  private async ensureCreditPaymentCashRegisterSchema(): Promise<void> {
    await this.withAdvisoryLock(
      340044,
      'ensureCreditPaymentCashRegisterSchema',
      async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_cash_movements"
            ADD COLUMN IF NOT EXISTS "source" VARCHAR(40);
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_credit_payments"
            ADD COLUMN IF NOT EXISTS "cashMovementId" TEXT;
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_credit_payments_cashMovementId_idx"
            ON "pos_credit_payments"("cashMovementId");
        `);

        await tx.$executeRawUnsafe(`
          DO $$
          BEGIN
            IF NOT EXISTS (
              SELECT 1 FROM pg_constraint WHERE conname = 'pos_credit_payments_cashMovementId_fkey'
            ) THEN
              ALTER TABLE "pos_credit_payments"
                ADD CONSTRAINT "pos_credit_payments_cashMovementId_fkey"
                FOREIGN KEY ("cashMovementId")
                REFERENCES "pos_cash_movements"("id")
                ON DELETE SET NULL
                ON UPDATE CASCADE;
            END IF;
          END $$;
        `);

        this.logger.log(
          '[PrismaService] ✓ 463a - Columnas pos_cash_movements.source y pos_credit_payments.cashMovementId sincronizadas.',
        );
      },
    );
  }

  /**
   * 469a - Teléfonos de vendedor de preventa:
   * - pos_devices."deviceScope" VARCHAR(20) NOT NULL DEFAULT 'POS' ('POS' | 'PREVENTA')
   * - pos_mobile_pairing_codes."deviceScope" VARCHAR(20) NOT NULL DEFAULT 'POS'
   * - Índice compuesto (businessId, category, deviceScope, status) en pos_devices
   * DDL idempotente con withAdvisoryLock(340045).
   */
  private async ensurePreventaMobileDevicesSchema(): Promise<void> {
    await this.withAdvisoryLock(
      340045,
      'ensurePreventaMobileDevicesSchema',
      async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_devices"
            ADD COLUMN IF NOT EXISTS "deviceScope" VARCHAR(20) NOT NULL DEFAULT 'POS';
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_mobile_pairing_codes"
            ADD COLUMN IF NOT EXISTS "deviceScope" VARCHAR(20) NOT NULL DEFAULT 'POS';
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_devices_businessId_category_deviceScope_status_idx"
            ON "pos_devices"("businessId", "category", "deviceScope", "status");
        `);

        this.logger.log(
          '[PrismaService] ✓ 469a - Columnas deviceScope e índice de teléfonos POS/Preventa sincronizados.',
        );
      },
    );
  }

  /**
   * 468b - Bodegas dentro de una sucursal (opt-in por negocio):
   * - businesses."warehousesEnabled" BOOLEAN NOT NULL DEFAULT false
   * - pos_warehouses, pos_warehouse_stocks, pos_warehouse_transfer_counters,
   *   pos_warehouse_transfers, pos_warehouse_transfer_items
   * - warehouseId opcional en pos_stock_movements, pos_purchases, pos_inventory_adjustments
   * DDL idempotente con withAdvisoryLock(340046). Una sentencia por llamada.
   */
  private async ensureWarehousesSchema(): Promise<void> {
    await this.withAdvisoryLock(
      340046,
      'ensureWarehousesSchema',
      async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "businesses"
            ADD COLUMN IF NOT EXISTS "warehousesEnabled" BOOLEAN NOT NULL DEFAULT false;
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_warehouses" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "name" VARCHAR(100) NOT NULL,
            "code" VARCHAR(30),
            "isMain" BOOLEAN NOT NULL DEFAULT false,
            "isActive" BOOLEAN NOT NULL DEFAULT true,
            "notes" TEXT,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT "pos_warehouses_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_warehouses_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_warehouses_businessId_isActive_idx"
            ON "pos_warehouses"("businessId", "isActive");
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_warehouses_businessId_name_lower_uidx"
            ON "pos_warehouses"("businessId", LOWER(BTRIM("name")));
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_warehouses_businessId_main_uidx"
            ON "pos_warehouses"("businessId")
            WHERE "isMain" = true;
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_warehouse_stocks" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "warehouseId" TEXT NOT NULL,
            "productId" TEXT NOT NULL,
            "quantity" DECIMAL(12, 3) NOT NULL DEFAULT 0,
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT "pos_warehouse_stocks_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_warehouse_stocks_quantity_nonneg" CHECK ("quantity" >= 0),
            CONSTRAINT "pos_warehouse_stocks_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_warehouse_stocks_warehouseId_fkey" FOREIGN KEY ("warehouseId") REFERENCES "pos_warehouses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_warehouse_stocks_productId_fkey" FOREIGN KEY ("productId") REFERENCES "pos_products"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_warehouse_stocks_warehouseId_productId_key"
            ON "pos_warehouse_stocks"("warehouseId", "productId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_warehouse_stocks_businessId_productId_idx"
            ON "pos_warehouse_stocks"("businessId", "productId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_warehouse_stocks_businessId_warehouseId_idx"
            ON "pos_warehouse_stocks"("businessId", "warehouseId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_warehouse_transfer_counters" (
            "businessId" TEXT NOT NULL,
            "lastNumber" INTEGER NOT NULL DEFAULT 0,
            CONSTRAINT "pos_warehouse_transfer_counters_pkey" PRIMARY KEY ("businessId"),
            CONSTRAINT "pos_warehouse_transfer_counters_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_warehouse_transfers" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "transferNumber" VARCHAR(30) NOT NULL,
            "fromWarehouseId" TEXT NOT NULL,
            "toWarehouseId" TEXT NOT NULL,
            "status" VARCHAR(20) NOT NULL DEFAULT 'COMPLETED',
            "notes" TEXT,
            "clientRequestId" VARCHAR(100),
            "createdById" TEXT NOT NULL,
            "voidedAt" TIMESTAMPTZ,
            "voidedById" TEXT,
            "voidReason" TEXT,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT "pos_warehouse_transfers_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_warehouse_transfers_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_warehouse_transfers_fromWarehouseId_fkey" FOREIGN KEY ("fromWarehouseId") REFERENCES "pos_warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_warehouse_transfers_toWarehouseId_fkey" FOREIGN KEY ("toWarehouseId") REFERENCES "pos_warehouses"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_warehouse_transfers_createdById_fkey" FOREIGN KEY ("createdById") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_warehouse_transfers_voidedById_fkey" FOREIGN KEY ("voidedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_warehouse_transfers_businessId_transferNumber_key"
            ON "pos_warehouse_transfers"("businessId", "transferNumber");
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "pos_warehouse_transfers_businessId_clientRequestId_key"
            ON "pos_warehouse_transfers"("businessId", "clientRequestId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_warehouse_transfers_businessId_createdAt_idx"
            ON "pos_warehouse_transfers"("businessId", "createdAt");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_warehouse_transfers_businessId_fromWarehouseId_idx"
            ON "pos_warehouse_transfers"("businessId", "fromWarehouseId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_warehouse_transfers_businessId_toWarehouseId_idx"
            ON "pos_warehouse_transfers"("businessId", "toWarehouseId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "pos_warehouse_transfer_items" (
            "id" TEXT NOT NULL,
            "transferId" TEXT NOT NULL,
            "productId" TEXT NOT NULL,
            "productNameSnapshot" VARCHAR(200) NOT NULL,
            "unitSnapshot" VARCHAR(20) NOT NULL DEFAULT 'UND',
            "presentationId" TEXT,
            "presentationName" VARCHAR(80),
            "conversionFactor" DECIMAL(12, 3) NOT NULL DEFAULT 1,
            "quantity" DECIMAL(12, 3) NOT NULL,
            "baseQuantity" DECIMAL(12, 3) NOT NULL,
            "fromStockBefore" DECIMAL(12, 3) NOT NULL,
            "fromStockAfter" DECIMAL(12, 3) NOT NULL,
            "toStockBefore" DECIMAL(12, 3) NOT NULL,
            "toStockAfter" DECIMAL(12, 3) NOT NULL,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT "pos_warehouse_transfer_items_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "pos_warehouse_transfer_items_transferId_fkey" FOREIGN KEY ("transferId") REFERENCES "pos_warehouse_transfers"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "pos_warehouse_transfer_items_productId_fkey" FOREIGN KEY ("productId") REFERENCES "pos_products"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "pos_warehouse_transfer_items_presentationId_fkey" FOREIGN KEY ("presentationId") REFERENCES "pos_product_presentations"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_warehouse_transfer_items_transferId_idx"
            ON "pos_warehouse_transfer_items"("transferId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_warehouse_transfer_items_productId_idx"
            ON "pos_warehouse_transfer_items"("productId");
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_stock_movements"
            ADD COLUMN IF NOT EXISTS "warehouseId" TEXT;
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_stock_movements_businessId_warehouseId_createdAt_idx"
            ON "pos_stock_movements"("businessId", "warehouseId", "createdAt");
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_purchases"
            ADD COLUMN IF NOT EXISTS "warehouseId" TEXT;
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_purchases_businessId_warehouseId_idx"
            ON "pos_purchases"("businessId", "warehouseId");
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "pos_inventory_adjustments"
            ADD COLUMN IF NOT EXISTS "warehouseId" TEXT;
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "pos_inventory_adjustments_businessId_warehouseId_createdAt_idx"
            ON "pos_inventory_adjustments"("businessId", "warehouseId", "createdAt");
        `);

        // 468c: Asegurar llaves foráneas a pos_warehouses con ON DELETE NO ACTION (sin duplicados).
        // Si existía una llave vieja con ON DELETE SET NULL (confdeltype = 'n'), se reemplaza por NO ACTION ('a').
        const warehouseFkSpecs = [
          {
            table: 'pos_stock_movements',
            constraint: 'pos_stock_movements_warehouseId_fkey',
          },
          {
            table: 'pos_purchases',
            constraint: 'pos_purchases_warehouseId_fkey',
          },
          {
            table: 'pos_inventory_adjustments',
            constraint: 'pos_inventory_adjustments_warehouseId_fkey',
          },
        ];

        for (const spec of warehouseFkSpecs) {
          const existingFks = await tx.$queryRawUnsafe<
            Array<{ conname: string; confdeltype: string }>
          >(
            `SELECT c.conname, c.confdeltype::text AS confdeltype
             FROM pg_constraint c
             JOIN pg_class rel ON rel.oid = c.conrelid
             JOIN pg_namespace nsp ON nsp.oid = rel.relnamespace
             JOIN pg_attribute att ON att.attrelid = rel.oid AND att.attnum = ANY(c.conkey)
             WHERE nsp.nspname = 'public'
               AND rel.relname = $1
               AND c.contype = 'f'
               AND att.attname = 'warehouseId'`,
            spec.table,
          );

          let hasValidNoActionFk = false;
          for (const fk of existingFks) {
            if (fk.conname === spec.constraint && fk.confdeltype === 'a') {
              hasValidNoActionFk = true;
            } else {
              await tx.$executeRawUnsafe(
                `ALTER TABLE "${spec.table}" DROP CONSTRAINT IF EXISTS "${fk.conname}";`,
              );
            }
          }

          if (!hasValidNoActionFk) {
            await tx.$executeRawUnsafe(
              `ALTER TABLE "${spec.table}" ADD CONSTRAINT "${spec.constraint}" FOREIGN KEY ("warehouseId") REFERENCES "pos_warehouses"("id") ON DELETE NO ACTION ON UPDATE CASCADE;`,
            );
          }
        }

        this.logger.log(
          '[PrismaService] ✓ 468b - Tablas de bodegas, saldos, traspasos y columnas warehouseId sincronizadas.',
        );
      },
    );
  }

  /**
   * 474a - NEXOL Cobros: Módulo "Egresos y retenciones" (opt-in por negocio):
   * - businesses."cobrosDisbursementsEnabled" BOOLEAN NOT NULL DEFAULT false
   * - Tablas: cobros_disbursement_configs, cobros_disbursement_sequences,
   *   cobros_withholding_types, cobros_beneficiaries, cobros_recurring_disbursements,
   *   cobros_disbursements, cobros_withholding_remittances, cobros_disbursement_withholdings
   * - Columnas aditivas: cobros_expenses."disbursementId", cobros_cash_movements."withholdingRemittanceId"
   * DDL idempotente con withAdvisoryLock(340047). Una sentencia por llamada.
   */
  private async ensureCobrosDisbursementsSchema(): Promise<void> {
    await this.withAdvisoryLock(
      340047,
      'ensureCobrosDisbursementsSchema',
      async (tx) => {
        await tx.$executeRawUnsafe(`
          ALTER TABLE "businesses"
            ADD COLUMN IF NOT EXISTS "cobrosDisbursementsEnabled" BOOLEAN NOT NULL DEFAULT false;
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "cobros_disbursement_configs" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "requireAuthorization" BOOLEAN NOT NULL DEFAULT true,
            "requireFundsReceived" BOOLEAN NOT NULL DEFAULT false,
            "allowSelfAuthorize" BOOLEAN NOT NULL DEFAULT false,
            "signatures" JSONB NOT NULL DEFAULT '[]'::jsonb,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT "cobros_disbursement_configs_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "cobros_disbursement_configs_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "cobros_disbursement_configs_businessId_key"
            ON "cobros_disbursement_configs"("businessId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "cobros_disbursement_sequences" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "unitId" TEXT,
            "unitScopeKey" VARCHAR(80) NOT NULL,
            "docType" VARCHAR(30) NOT NULL,
            "prefix" VARCHAR(20) NOT NULL,
            "nextNumber" INTEGER NOT NULL DEFAULT 1,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT "cobros_disbursement_sequences_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "cobros_disbursement_sequences_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "cobros_disbursement_sequences_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "cobros_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "cobros_disbursement_sequences_businessId_unitScopeKey_docType_key"
            ON "cobros_disbursement_sequences"("businessId", "unitScopeKey", "docType");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "cobros_disbursement_sequences_businessId_unitId_idx"
            ON "cobros_disbursement_sequences"("businessId", "unitId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "cobros_withholding_types" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "name" VARCHAR(120) NOT NULL,
            "ratePct" DECIMAL(7, 4) NOT NULL,
            "entityName" VARCHAR(120) NOT NULL,
            "minAmount" DECIMAL(12, 2),
            "isActive" BOOLEAN NOT NULL DEFAULT true,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT "cobros_withholding_types_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "cobros_withholding_types_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "cobros_withholding_types_businessId_isActive_idx"
            ON "cobros_withholding_types"("businessId", "isActive");
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "cobros_withholding_types_businessId_name_lower_uidx"
            ON "cobros_withholding_types"("businessId", LOWER(BTRIM("name")));
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "cobros_beneficiaries" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "name" VARCHAR(160) NOT NULL,
            "taxId" VARCHAR(40),
            "phone" VARCHAR(40),
            "defaultCategoryId" TEXT,
            "defaultWithholdingTypeIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
            "notes" TEXT,
            "isActive" BOOLEAN NOT NULL DEFAULT true,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT "cobros_beneficiaries_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "cobros_beneficiaries_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "cobros_beneficiaries_defaultCategoryId_fkey" FOREIGN KEY ("defaultCategoryId") REFERENCES "cobros_expense_categories"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "cobros_beneficiaries_businessId_isActive_idx"
            ON "cobros_beneficiaries"("businessId", "isActive");
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "cobros_beneficiaries_businessId_name_lower_uidx"
            ON "cobros_beneficiaries"("businessId", LOWER(BTRIM("name")));
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "cobros_recurring_disbursements" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "unitId" TEXT,
            "beneficiaryId" TEXT,
            "beneficiaryName" VARCHAR(160) NOT NULL,
            "categoryId" TEXT NOT NULL,
            "concept" VARCHAR(300) NOT NULL,
            "currency" VARCHAR(10) NOT NULL DEFAULT 'NIO',
            "grossAmount" DECIMAL(12, 2) NOT NULL,
            "withholdingBase" DECIMAL(12, 2),
            "withholdingTypeIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
            "method" VARCHAR(20) NOT NULL DEFAULT 'CASH',
            "fromCashRegister" BOOLEAN NOT NULL DEFAULT false,
            "frequency" VARCHAR(20) NOT NULL,
            "dayOfMonth" INTEGER NOT NULL DEFAULT 1,
            "secondDayOfMonth" INTEGER,
            "isActive" BOOLEAN NOT NULL DEFAULT true,
            "lastGeneratedPeriod" VARCHAR(20),
            "createdById" VARCHAR(100) NOT NULL,
            "createdByName" VARCHAR(120),
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT "cobros_recurring_disbursements_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "cobros_recurring_disbursements_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "cobros_recurring_disbursements_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "cobros_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "cobros_recurring_disbursements_beneficiaryId_fkey" FOREIGN KEY ("beneficiaryId") REFERENCES "cobros_beneficiaries"("id") ON DELETE SET NULL ON UPDATE CASCADE,
            CONSTRAINT "cobros_recurring_disbursements_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "cobros_expense_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "cobros_recurring_disbursements_businessId_isActive_idx"
            ON "cobros_recurring_disbursements"("businessId", "isActive");
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "cobros_disbursements" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "unitId" TEXT,
            "status" VARCHAR(25) NOT NULL DEFAULT 'DRAFT',
            "authorizationNumber" VARCHAR(40),
            "voucherNumber" VARCHAR(40),
            "beneficiaryId" TEXT,
            "beneficiaryName" VARCHAR(160) NOT NULL,
            "beneficiaryTaxId" VARCHAR(40),
            "categoryId" TEXT NOT NULL,
            "concept" VARCHAR(300) NOT NULL,
            "date" TIMESTAMPTZ NOT NULL,
            "currency" VARCHAR(10) NOT NULL DEFAULT 'NIO',
            "exchangeRate" DECIMAL(12, 4) NOT NULL DEFAULT 1,
            "grossAmount" DECIMAL(12, 2) NOT NULL,
            "grossAmountNio" DECIMAL(12, 2) NOT NULL,
            "withholdingBase" DECIMAL(12, 2) NOT NULL,
            "totalWithholdings" DECIMAL(12, 2) NOT NULL DEFAULT 0,
            "totalWithholdingsNio" DECIMAL(12, 2) NOT NULL DEFAULT 0,
            "netAmount" DECIMAL(12, 2) NOT NULL,
            "netAmountNio" DECIMAL(12, 2) NOT NULL,
            "method" VARCHAR(20) NOT NULL DEFAULT 'CASH',
            "reference" VARCHAR(120),
            "fromCashRegister" BOOLEAN NOT NULL DEFAULT false,
            "registerId" TEXT,
            "expenseId" VARCHAR(100),
            "notes" TEXT,
            "clientRequestId" VARCHAR(100),
            "isHistorical" BOOLEAN NOT NULL DEFAULT false,
            "importHash" VARCHAR(64),
            "recurringId" TEXT,
            "recurringPeriodKey" VARCHAR(20),
            "requestedById" VARCHAR(100) NOT NULL,
            "requestedByName" VARCHAR(120),
            "requestedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            "authorizedById" VARCHAR(100),
            "authorizedByName" VARCHAR(120),
            "authorizedAt" TIMESTAMPTZ,
            "fundsReceivedById" VARCHAR(100),
            "fundsReceivedByName" VARCHAR(120),
            "fundsReceivedAt" TIMESTAMPTZ,
            "fundsReceivedNote" TEXT,
            "paidById" VARCHAR(100),
            "paidByName" VARCHAR(120),
            "paidAt" TIMESTAMPTZ,
            "voidedById" VARCHAR(100),
            "voidedByName" VARCHAR(120),
            "voidedAt" TIMESTAMPTZ,
            "voidReason" TEXT,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT "cobros_disbursements_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "cobros_disbursements_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "cobros_disbursements_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "cobros_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "cobros_disbursements_beneficiaryId_fkey" FOREIGN KEY ("beneficiaryId") REFERENCES "cobros_beneficiaries"("id") ON DELETE SET NULL ON UPDATE CASCADE,
            CONSTRAINT "cobros_disbursements_categoryId_fkey" FOREIGN KEY ("categoryId") REFERENCES "cobros_expense_categories"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "cobros_disbursements_registerId_fkey" FOREIGN KEY ("registerId") REFERENCES "cobros_cash_registers"("id") ON DELETE SET NULL ON UPDATE CASCADE,
            CONSTRAINT "cobros_disbursements_recurringId_fkey" FOREIGN KEY ("recurringId") REFERENCES "cobros_recurring_disbursements"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "cobros_disbursements_businessId_clientRequestId_key"
            ON "cobros_disbursements"("businessId", "clientRequestId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "cobros_disbursements_businessId_importHash_key"
            ON "cobros_disbursements"("businessId", "importHash");
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "cobros_disbursements_recurringId_recurringPeriodKey_key"
            ON "cobros_disbursements"("recurringId", "recurringPeriodKey");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "cobros_disbursements_businessId_status_date_idx"
            ON "cobros_disbursements"("businessId", "status", "date");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "cobros_disbursements_businessId_unitId_date_idx"
            ON "cobros_disbursements"("businessId", "unitId", "date");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "cobros_disbursements_businessId_categoryId_date_idx"
            ON "cobros_disbursements"("businessId", "categoryId", "date");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "cobros_disbursements_businessId_beneficiaryId_idx"
            ON "cobros_disbursements"("businessId", "beneficiaryId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "cobros_withholding_remittances" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "unitId" TEXT,
            "entityName" VARCHAR(120) NOT NULL,
            "date" TIMESTAMPTZ NOT NULL,
            "currency" VARCHAR(10) NOT NULL DEFAULT 'NIO',
            "exchangeRate" DECIMAL(12, 4) NOT NULL DEFAULT 1,
            "totalAmount" DECIMAL(12, 2) NOT NULL,
            "totalAmountNio" DECIMAL(12, 2) NOT NULL,
            "method" VARCHAR(20) NOT NULL,
            "reference" VARCHAR(120),
            "fromCashRegister" BOOLEAN NOT NULL DEFAULT false,
            "registerId" TEXT,
            "notes" TEXT,
            "status" VARCHAR(20) NOT NULL DEFAULT 'ACTIVE',
            "createdById" VARCHAR(100) NOT NULL,
            "createdByName" VARCHAR(120),
            "voidedById" VARCHAR(100),
            "voidedByName" VARCHAR(120),
            "voidedAt" TIMESTAMPTZ,
            "voidReason" TEXT,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT "cobros_withholding_remittances_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "cobros_withholding_remittances_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "cobros_withholding_remittances_unitId_fkey" FOREIGN KEY ("unitId") REFERENCES "cobros_units"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "cobros_withholding_remittances_registerId_fkey" FOREIGN KEY ("registerId") REFERENCES "cobros_cash_registers"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "cobros_withholding_remittances_businessId_entityName_date_idx"
            ON "cobros_withholding_remittances"("businessId", "entityName", "date");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "cobros_withholding_remittances_businessId_status_date_idx"
            ON "cobros_withholding_remittances"("businessId", "status", "date");
        `);

        await tx.$executeRawUnsafe(`
          CREATE TABLE IF NOT EXISTS "cobros_disbursement_withholdings" (
            "id" TEXT NOT NULL,
            "businessId" TEXT NOT NULL,
            "disbursementId" TEXT NOT NULL,
            "withholdingTypeId" TEXT NOT NULL,
            "nameSnapshot" VARCHAR(120) NOT NULL,
            "entityNameSnapshot" VARCHAR(120) NOT NULL,
            "ratePctSnapshot" DECIMAL(7, 4) NOT NULL,
            "minAmountSnapshot" DECIMAL(12, 2),
            "baseAmount" DECIMAL(12, 2) NOT NULL,
            "amount" DECIMAL(12, 2) NOT NULL,
            "amountNio" DECIMAL(12, 2) NOT NULL,
            "certificateNumber" VARCHAR(40),
            "status" VARCHAR(20) NOT NULL DEFAULT 'DRAFT',
            "remittanceId" TEXT,
            "createdAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            "updatedAt" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            CONSTRAINT "cobros_disbursement_withholdings_pkey" PRIMARY KEY ("id"),
            CONSTRAINT "cobros_disbursement_withholdings_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "businesses"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "cobros_disbursement_withholdings_disbursementId_fkey" FOREIGN KEY ("disbursementId") REFERENCES "cobros_disbursements"("id") ON DELETE CASCADE ON UPDATE CASCADE,
            CONSTRAINT "cobros_disbursement_withholdings_withholdingTypeId_fkey" FOREIGN KEY ("withholdingTypeId") REFERENCES "cobros_withholding_types"("id") ON DELETE RESTRICT ON UPDATE CASCADE,
            CONSTRAINT "cobros_disbursement_withholdings_remittanceId_fkey" FOREIGN KEY ("remittanceId") REFERENCES "cobros_withholding_remittances"("id") ON DELETE SET NULL ON UPDATE CASCADE
          );
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "cobros_disbursement_withholdings_businessId_status_entity_idx"
            ON "cobros_disbursement_withholdings"("businessId", "status", "entityNameSnapshot");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "cobros_disbursement_withholdings_disbursementId_idx"
            ON "cobros_disbursement_withholdings"("disbursementId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "cobros_disbursement_withholdings_withholdingTypeId_idx"
            ON "cobros_disbursement_withholdings"("withholdingTypeId");
        `);

        await tx.$executeRawUnsafe(`
          CREATE INDEX IF NOT EXISTS "cobros_disbursement_withholdings_remittanceId_idx"
            ON "cobros_disbursement_withholdings"("remittanceId");
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "cobros_expenses"
            ADD COLUMN IF NOT EXISTS "disbursementId" VARCHAR(100);
        `);

        await tx.$executeRawUnsafe(`
          CREATE UNIQUE INDEX IF NOT EXISTS "cobros_expenses_disbursementId_key"
            ON "cobros_expenses"("disbursementId");
        `);

        await tx.$executeRawUnsafe(`
          ALTER TABLE "cobros_cash_movements"
            ADD COLUMN IF NOT EXISTS "withholdingRemittanceId" VARCHAR(100);
        `);

        this.logger.log(
          '[PrismaService] ✓ 474a - Tablas de Egresos y retenciones (NEXOL Cobros) sincronizadas.',
        );
      },
    );
  }
}
