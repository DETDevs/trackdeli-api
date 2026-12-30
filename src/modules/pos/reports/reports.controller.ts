import { BadRequestException, Controller, Get, Query, Req, Res, UseGuards } from "@nestjs/common";
import { Response } from "express";
import { JwtAuthGuard } from "../../../common/guards/jwt-auth.guard";
import { PosGuard } from "../../../common/guards/pos.guard";
import { RolesGuard } from "../../../common/guards/roles.guard";
import { CarteraCobroGuard } from "../../../common/guards/cartera-cobro.guard";
import { SkipMembershipCheck } from '../../../common/decorators/skip-membership.decorator';
import { CurrentUser } from "../../../common/decorators/current-user.decorator";
import { JwtPayload } from "../../../common/types/jwt-payload.interface";
import { Roles } from "../../../common/decorators/roles.decorator";
import { RequirePermission } from "../../../common/decorators/require-permission.decorator";
import { canUserViewCosts } from "../../../common/utils/user-permissions.util";
import { UserRole } from "@prisma/client";
import { resolveBusinessId } from "../pos.utils";
import { ReportsService } from "./reports.service";
import { BatchesService } from "../batches/batches.service";

@SkipMembershipCheck()
@Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
@RequirePermission("reports", "VIEW")
@UseGuards(JwtAuthGuard, PosGuard, RolesGuard)
@Controller(["pos/reports", "reports"])
export class ReportsController {
  constructor(
    private readonly service: ReportsService,
    private readonly batchesService: BatchesService,
  ) {}

  @Get()
  overview(
    @CurrentUser() user: JwtPayload,
    @Query("period") period?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.getOverview(resolveBusinessId(user, qBid), period, from, to);
  }

  @Get("sales-summary")
  async salesSummary(
    @CurrentUser() user: JwtPayload,
    @Query("period") period?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("bankId") bankId?: string,
    @Query("channel") channel?: string,
    @Query("format") format?: string,
    @Res({ passthrough: true }) res?: any,
    @Query("businessId") qBid?: string,
  ) {
    const businessId = resolveBusinessId(user, qBid);
    if (format === 'csv') {
      const csvResult = await this.service.exportSalesSummaryCsv(businessId, period, from, to, bankId, channel);
      if (res) {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${csvResult.filename}"`);
      }
      return csvResult.csvData;
    }
    return this.service.getSalesSummary(businessId, period, from, to, bankId, channel);
  }

  @Get("products")
  topProducts(
    @CurrentUser() user: JwtPayload,
    @Query("period") period?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("limit") limit?: string,
    @Query("channel") channel?: string,
    @Query("businessId") qBid?: string,
    @Req() req?: any,
  ) {
    return this.service.getTopProducts(
      resolveBusinessId(user, qBid),
      period,
      from,
      to,
      limit ? +limit : 10,
      channel,
      !canUserViewCosts(req?.userPermissions, user.role),
    );
  }

  /**
   * 371a — Reporte de productos vendidos (ENCARGADO y SUPERADMIN).
   * Soporta from/to (máx. 400 días, Managua), categoryId, sellerId (o "none"),
   * branchId, sortBy (quantity|revenue|name), groupBy (product|category) y format (json|csv|xlsx).
   */
  @Get("products-sold")
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  async productsSold(
    @CurrentUser() user: JwtPayload,
    @Res() res: Response,
    @Query("period") period?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("categoryId") categoryId?: string,
    @Query("sellerId") sellerId?: string,
    @Query("branchId") branchId?: string,
    @Query("sortBy") sortBy?: string,
    @Query("groupBy") groupBy?: string,
    @Query("format") format?: string,
    @Query("businessId") qBid?: string,
    @Req() req?: any,
  ) {
    const baseBusinessId = resolveBusinessId(user, qBid);
    const targetBusinessId = await this.service.resolveProductsSoldBusinessId(
      user,
      baseBusinessId,
      branchId,
    );

    const fmt = (format || "json").trim().toLowerCase();
    if (fmt !== "json" && fmt !== "csv" && fmt !== "xlsx") {
      throw new BadRequestException({
        statusCode: 400,
        error: "Bad Request",
        code: "INVALID_FORMAT",
        message: "Formato no válido. Usá json, csv o xlsx.",
      });
    }

    const hideCosts = !canUserViewCosts(req?.userPermissions, user.role);
    const queryParams = { period, from, to, categoryId, sellerId, sortBy, groupBy, hideCosts };

    const buildContentDisposition = (fname: string) => {
      const ascii = fname
        .normalize("NFD")
        .replace(/[\u0300-\u036f]/g, "")
        .replace(/[^\x20-\x7E]/g, "")
        .replace(/["\\]/g, "_");
      return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fname)}`;
    };

    if (fmt === "csv") {
      const { filename, csvData } = await this.service.exportProductsSoldCsv(
        targetBusinessId,
        queryParams,
      );
      res.setHeader("Content-Type", "text/csv; charset=utf-8");
      res.setHeader("Content-Disposition", buildContentDisposition(filename));
      res.send(csvData);
      return;
    }

    if (fmt === "xlsx") {
      const { filename, buffer } = await this.service.exportProductsSoldXlsx(
        targetBusinessId,
        queryParams,
      );
      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
      res.setHeader("Content-Disposition", buildContentDisposition(filename));
      res.send(buffer);
      return;
    }

    const report = await this.service.getProductsSoldReport(targetBusinessId, queryParams);
    res.json(report);
  }

  @Get("daily")
  daily(@CurrentUser() user: JwtPayload, @Query("businessId") qBid?: string) {
    return this.service.getDaily(resolveBusinessId(user, qBid));
  }

  @Get("stock-alerts")
  stockAlerts(@CurrentUser() user: JwtPayload, @Query("businessId") qBid?: string) {
    return this.service.getStockAlerts(resolveBusinessId(user, qBid));
  }

  /**
   * 333a — Reporte "Valor del inventario" (solo lectura; ENCARGADO y SUPERADMIN).
   * Soporta filtros opcionales categoryId, search y format=json|xlsx.
   */
  @Get("inventory-value")
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  @RequirePermission({
    anyOf: [{ module: "reports", level: "VIEW" }],
    requireFlag: "viewCosts",
  })
  async inventoryValue(
    @CurrentUser() user: JwtPayload,
    @Res() res: Response,
    @Query("categoryId") categoryId?: string,
    @Query("search") search?: string,
    @Query("warehouseId") warehouseId?: string,
    @Query("format") format?: string,
    @Query("businessId") qBid?: string,
  ) {
    const businessId = resolveBusinessId(user, qBid);
    const fmt = (format || "json").trim().toLowerCase();
    if (fmt !== "json" && fmt !== "xlsx") {
      throw new BadRequestException({
        statusCode: 400,
        error: "Bad Request",
        code: "INVALID_FORMAT",
        message: "Formato no válido. Usá json o xlsx.",
      });
    }

    if (fmt === "xlsx") {
      const { filename, buffer } = await this.service.exportInventoryValueXlsx(businessId, {
        categoryId,
        search,
        warehouseId,
      });
      res.setHeader(
        "Content-Type",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      );
      res.setHeader("Content-Disposition", `attachment; filename="${filename}"`);
      res.send(buffer);
      return;
    }

    const report = await this.service.getInventoryValueReport(businessId, {
      categoryId,
      search,
      warehouseId,
    });
    res.json(report);
  }

  @Get("cash-registers")
  cashRegisters(
    @CurrentUser() user: JwtPayload,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.getCashRegisters(resolveBusinessId(user, qBid), from, to);
  }

  @Get("movements")
  movements(
    @CurrentUser() user: JwtPayload,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.getCashMovements(resolveBusinessId(user, qBid), from, to);
  }

  @UseGuards(CarteraCobroGuard)
  @Get("credit-overdue")
  creditOverdue(
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.getCreditOverdue(resolveBusinessId(user, qBid));
  }

  @UseGuards(CarteraCobroGuard)
  @Get("credit-summary")
  creditSummary(
    @CurrentUser() user: JwtPayload,
    @Query("businessId") qBid?: string,
    @Query("q") q?: string,
    @Query("onlyOverdue") onlyOverdue?: string | boolean,
    @Query("status") status?: string,
    @Query("sortBy") sortBy?: string,
    @Query("sortOrder") sortOrder?: 'asc' | 'desc',
    @Query("page") page?: number,
    @Query("limit") limit?: number,
  ) {
    return this.service.getCreditSummary(resolveBusinessId(user, qBid), {
      q,
      onlyOverdue: onlyOverdue === 'true' || onlyOverdue === true || status === 'OVERDUE',
      status,
      sortBy: sortBy as any,
      sortOrder,
      page: page ? Number(page) : undefined,
      limit: limit ? Number(limit) : undefined,
    });
  }

  @UseGuards(CarteraCobroGuard)
  @Get("credit-sales-by-product")
  creditSalesByProduct(
    @CurrentUser() user: JwtPayload,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.getCreditSalesByProduct(
      resolveBusinessId(user, qBid),
      from,
      to,
    );
  }

  @Get("profit/summary")
  @RequirePermission({
    anyOf: [{ module: "reports", level: "VIEW" }],
    requireFlag: "viewCosts",
  })
  profitSummary(
    @CurrentUser() user: JwtPayload,
    @Query("period") period?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("businessId") qBid?: string,
    @Query("staffId") staffId?: string,
  ) {
    return this.service.getProfitSummary(
      resolveBusinessId(user, qBid),
      period,
      from,
      to,
      staffId?.trim() || undefined,
    );
  }

  @Get("profit/products")
  @RequirePermission({
    anyOf: [{ module: "reports", level: "VIEW" }],
    requireFlag: "viewCosts",
  })
  profitProducts(
    @CurrentUser() user: JwtPayload,
    @Query("period") period?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("businessId") qBid?: string,
    @Query("staffId") staffId?: string,
    @Query("page") page?: number,
    @Query("pageSize") pageSize?: number,
    @Query("sort") sort?: string,
    @Query("dir") dir?: string,
    @Query("search") search?: string,
    @Query("categoryId") categoryId?: string,
    @Query("filter") filter?: string,
  ) {
    return this.service.getProfitProducts(resolveBusinessId(user, qBid), {
      period,
      from,
      to,
      staffId: staffId?.trim() || undefined,
      page: page ? Number(page) : 1,
      pageSize: pageSize ? Number(pageSize) : 50,
      sort,
      dir,
      search,
      categoryId,
      filter,
    });
  }

  @Get("profit")
  @RequirePermission({
    anyOf: [{ module: "reports", level: "VIEW" }],
    requireFlag: "viewCosts",
  })
  profit(
    @CurrentUser() user: JwtPayload,
    @Query("period") period?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("businessId") qBid?: string,
    @Query("staffId") staffId?: string,
  ) {
    return this.service.getProfit(
      resolveBusinessId(user, qBid),
      period,
      from,
      to,
      staffId?.trim() || undefined,
    );
  }

  @UseGuards(CarteraCobroGuard)
  @Get("income-statement")
  @RequirePermission({
    anyOf: [{ module: "reports", level: "VIEW" }],
    requireFlag: "viewCosts",
  })
  incomeStatement(
    @CurrentUser() user: JwtPayload,
    @Query("period") period?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.getIncomeStatement(resolveBusinessId(user, qBid), period, from, to);
  }

  @Get("sales-by-time")
  salesByTime(
    @CurrentUser() user: JwtPayload,
    @Query("period") period?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("channel") channel?: string,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.getSalesByTime(resolveBusinessId(user, qBid), period, from, to, channel);
  }

  @Get("sales-by-category")
  salesByCategory(
    @CurrentUser() user: JwtPayload,
    @Query("period") period?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.getSalesByCategory(resolveBusinessId(user, qBid), period, from, to);
  }

  @Get("control")
  control(
    @CurrentUser() user: JwtPayload,
    @Query("period") period?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.getControl(resolveBusinessId(user, qBid), period, from, to);
  }

  @Get("sales-by-cashier")
  salesByCashier(
    @CurrentUser() user: JwtPayload,
    @Query("period") period?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("channel") channel?: string,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.getSalesByCashier(resolveBusinessId(user, qBid), period, from, to, channel);
  }

  @Get("workshop")
  workshop(
    @CurrentUser() user: JwtPayload,
    @Query("period") period?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.getWorkshopReport(resolveBusinessId(user, qBid), period, from, to);
  }

  /**
   * GET /pos/reports/batch-traceability?batchId=... o ?productId=...&batchNumber=...
   * Trazabilidad completa de un lote (recibido, ventas, devoluciones, mermas, saldo).
   */
  @Get("batch-traceability")
  batchTraceability(
    @CurrentUser() user: JwtPayload,
    @Query("batchId") batchId?: string,
    @Query("productId") productId?: string,
    @Query("batchNumber") batchNumber?: string,
    @Query("businessId") qBid?: string,
  ) {
    return this.batchesService.getBatchTraceability(resolveBusinessId(user, qBid), {
      batchId,
      productId,
      batchNumber,
    });
  }

  /**
   * GET /pos/reports/sales-by-batch?from=...&to=...&productId=...
   * Ventas del periodo agrupadas por producto y lote.
   */
  @Get("sales-by-batch")
  salesByBatch(
    @CurrentUser() user: JwtPayload,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("productId") productId?: string,
    @Query("page") page?: string,
    @Query("limit") limit?: string,
    @Query("businessId") qBid?: string,
  ) {
    return this.batchesService.getSalesByBatch(resolveBusinessId(user, qBid), {
      from,
      to,
      productId,
      page: page ? Number(page) : 1,
      limit: limit ? Number(limit) : 20,
    });
  }

  /**
   * GET /pos/reports/expired-loss?from=...&to=...
   * Mermas por vencimiento del periodo con cálculo de pérdida.
   */
  @Get("expired-loss")
  @RequirePermission({
    anyOf: [{ module: "reports", level: "VIEW" }],
    requireFlag: "viewCosts",
  })
  expiredLoss(
    @CurrentUser() user: JwtPayload,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("businessId") qBid?: string,
  ) {
    return this.batchesService.getExpiredLoss(resolveBusinessId(user, qBid), { from, to });
  }

  @Get("sales-by-seller")
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN, UserRole.VENDEDOR)
  @RequirePermission({
    anyOf: [
      { module: "reports", level: "VIEW" },
      { module: "pos", level: "VIEW", allowRoles: [UserRole.VENDEDOR] },
    ],
  })
  async salesBySeller(
    @CurrentUser() user: JwtPayload,
    @Query("period") period?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("sellerId") sellerId?: string,
    @Query("channel") channel?: string,
    @Query("topLimit") topLimit?: string,
    @Query("format") format?: string,
    @Res({ passthrough: true }) res?: any,
    @Query("businessId") qBid?: string,
  ) {
    const businessId = resolveBusinessId(user, qBid);
    const parsedLimit = topLimit ? parseInt(topLimit, 10) : 10;
    const effectiveLimit = isNaN(parsedLimit) ? 10 : Math.max(1, Math.min(50, parsedLimit));

    if (format === 'csv') {
      const csvResult = await this.service.exportSalesBySellerCsv(businessId, user, period, from, to, sellerId, channel);
      if (res) {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${csvResult.filename}"`);
      }
      return csvResult.csvData;
    }

    return this.service.getSalesBySeller(businessId, user, period, from, to, sellerId, channel, effectiveLimit);
  }

  @Get("sales-by-channel")
  async salesByChannel(
    @CurrentUser() user: JwtPayload,
    @Query("period") period?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("format") format?: string,
    @Res({ passthrough: true }) res?: any,
    @Query("businessId") qBid?: string,
  ) {
    const businessId = resolveBusinessId(user, qBid);
    if (format === 'csv') {
      const csvResult = await this.service.exportSalesByChannelCsv(businessId, period, from, to);
      if (res) {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${csvResult.filename}"`);
      }
      return csvResult.csvData;
    }
    return this.service.getSalesByChannelReport(businessId, period, from, to);
  }

  @Get("domicilio")
  async domicilio(
    @CurrentUser() user: JwtPayload,
    @Query("period") period?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("driverId") driverId?: string,
    @Query("format") format?: string,
    @Res({ passthrough: true }) res?: any,
    @Query("businessId") qBid?: string,
  ) {
    const businessId = resolveBusinessId(user, qBid);
    if (format === 'csv') {
      const csvResult = await this.service.exportDomicilioReportCsv(businessId, period, from, to, driverId);
      if (res) {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${csvResult.filename}"`);
      }
      return csvResult.csvData;
    }
    return this.service.getDomicilioReport(businessId, period, from, to, driverId);
  }

  @Get("tips")
  tips(
    @CurrentUser() user: JwtPayload,
    @Query("period") period?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("waiterId") waiterId?: string,
    @Query("paymentMethod") paymentMethod?: string,
    @Query("cashRegisterId") cashRegisterId?: string,
    @Query("businessId") qBid?: string,
  ) {
    return this.service.getTipsReport(resolveBusinessId(user, qBid), {
      period,
      from,
      to,
      waiterId,
      paymentMethod,
      cashRegisterId,
    });
  }

  @Get("pedidosya")
  async pedidosYa(
    @CurrentUser() user: JwtPayload,
    @Query("period") period?: string,
    @Query("from") from?: string,
    @Query("to") to?: string,
    @Query("status") status?: string,
    @Query("paymentMode") paymentMode?: string,
    @Query("format") format?: string,
    @Res({ passthrough: true }) res?: any,
    @Query("businessId") qBid?: string,
  ) {
    const businessId = resolveBusinessId(user, qBid);
    if (format === 'csv') {
      const csvResult = await this.service.exportPedidosYaReportCsv(businessId, period, from, to, status, paymentMode);
      if (res) {
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', `attachment; filename="${csvResult.filename}"`);
      }
      return csvResult.csvData;
    }
    return this.service.getPedidosYaReport(businessId, period, from, to, status, paymentMode);
  }

  /**
   * 413c — Resumen del día de todas las sucursales activas del grupo para el dueño.
   * No acepta ?businessId= para evitar acceso a negocios ajenos; valida dueño en DB.
   */
  @Get("branches-summary")
  @Roles(UserRole.ENCARGADO, UserRole.SUPERADMIN)
  branchesSummary(@CurrentUser() user: JwtPayload) {
    return this.service.getBranchesSummary(user);
  }
}
