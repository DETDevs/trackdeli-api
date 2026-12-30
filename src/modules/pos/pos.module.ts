import { Module } from '@nestjs/common';
import { CategoriesModule } from './categories/categories.module';
import { SuppliersModule } from './suppliers/suppliers.module';
import { ProductsModule } from './products/products.module';
import { SalesModule } from './sales/sales.module';
import { CashRegisterModule } from './cash-register/cash-register.module';
import { ReportsModule } from './reports/reports.module';
import { SettingsModule } from './settings/settings.module';
import { TablesModule } from './tables/tables.module';
import { SalonModule } from './salon/salon.module';
import { OfflineModule } from './offline/offline.module';
import { CreditModule } from './credit/credit.module';
import { WaitersModule } from './waiters/waiters.module';
import { ProductFieldsModule } from './product-fields/product-fields.module';
import { PosUsersController } from './users/pos-users.controller';
import { PosUsersService } from './users/pos-users.service';

// Foundation Modules
import { PosPermissionsModule } from './permissions/permissions.module';
import { AuditModule } from './audit/audit.module';
import { PoliciesModule } from './policies/policies.module';
import { ApprovalsModule } from './approvals/approvals.module';
import { IdempotencyModule } from './idempotency/idempotency.module';
import { ExchangeRateModule } from './exchange-rate/exchange-rate.module';
import { PurchasesModule } from './purchases/purchases.module';
import { InventoryModule } from './inventory/inventory.module';
import { PosDevicesModule } from './devices/pos-devices.module';
import { BackofficeModule } from './backoffice/backoffice.module';
import { WorkshopModule } from './workshop/workshop.module';
import { KitchenModule } from './kitchen/kitchen.module';
import { PayablesModule } from './payables/payables.module';
import { ExpensesModule } from './expenses/expenses.module';
import { PrintAuditModule } from './print-audit/print-audit.module';
import { BatchesModule } from './batches/batches.module';
import { ReceiptLinksModule } from './receipt-links/receipt-links.module';
import { PresaleTicketsModule } from './presale-tickets/presale-tickets.module';
import { BanksModule } from './banks/banks.module';
import { ChannelsModule } from './channels/channels.module';
import { PosQuotesModule } from './quotes/pos-quotes.module';
import { PosNotificationsCenterModule } from './notifications-center/pos-notifications-center.module';
import { UnitsModule } from './units/units.module';
import { PromotionsModule } from './promotions/promotions.module';
import { PushModule } from './push/push.module';
import { PreventaModule } from './preventa/preventa.module';
import { TransfersModule } from './transfers/transfers.module';
import { WarrantiesModule } from './warranties/warranties.module';
import { WarehousesModule } from './warehouses/warehouses.module';

@Module({
  imports: [
    CategoriesModule,
    SuppliersModule,
    ProductsModule,
    UnitsModule,
    ProductFieldsModule,
    SalesModule,
    CashRegisterModule,
    ReportsModule,
    SettingsModule,
    TablesModule,
    SalonModule,
    OfflineModule,
    CreditModule,
    WaitersModule,
    PurchasesModule,
    InventoryModule,
    PosPermissionsModule,
    AuditModule,
    PoliciesModule,
    ApprovalsModule,
    IdempotencyModule,
    ExchangeRateModule,
    PosDevicesModule,
    BackofficeModule,
    WorkshopModule,
    KitchenModule,
    PayablesModule,
    ExpensesModule,
    PrintAuditModule,
    BatchesModule,
    ReceiptLinksModule,
    PresaleTicketsModule,
    BanksModule,
    ChannelsModule,
    PosQuotesModule,
    PosNotificationsCenterModule,
    PromotionsModule,
    PushModule,
    PreventaModule,
    TransfersModule,
    WarrantiesModule,
    WarehousesModule,
  ],
  controllers: [PosUsersController],
  providers: [PosUsersService],
  exports: [ProductFieldsModule, UnitsModule, PosPermissionsModule, AuditModule, PoliciesModule, ApprovalsModule, IdempotencyModule, ExchangeRateModule, PosDevicesModule, WorkshopModule, KitchenModule, PayablesModule, ExpensesModule, PrintAuditModule, BatchesModule, ReceiptLinksModule, PresaleTicketsModule, BanksModule, ChannelsModule, PosQuotesModule, PromotionsModule, PushModule, PreventaModule, TransfersModule, WarrantiesModule, WarehousesModule],
})
export class PosModule {}

