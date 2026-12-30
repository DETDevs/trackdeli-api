import { Injectable, NotFoundException, Logger, ForbiddenException, BadRequestException, ConflictException } from "@nestjs/common";
import { PrismaService } from "../../../prisma/prisma.service";
import { UpdatePosSettingsDto } from "./dto/update-pos-settings.dto";
import { UserRole } from "@prisma/client";
import { getSalonLabels, resolveSalonProfile } from "../salon/salon-profile.util";
import { resolveSaleUnitsForBusiness } from "../products/sale-units-by-industry.constants";
import {
  isNonBillingAccountType,
  isSubscriptionActiveForNonBilling,
} from "../../superadmin/utils/membership-billing.util";

@Injectable()
export class SettingsService {
  private readonly logger = new Logger(SettingsService.name);

  constructor(private readonly prisma: PrismaService) {}

  async getSettings(businessId: string) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        id: true, name: true, type: true, accountType: true, hasPOS: true, hasTrackDeli: true, hasCarteraCobro: true, hasCitas: true,
        posVertical: true, salonProfile: true, gridColumns: true, gridRows: true,
        industry: { select: { code: true, name: true } },
        taxRate: true, taxEnabled: true, taxIncluded: true, currency: true, invoicePrefix: true, invoiceCounter: true,
        posAddress: true, posPhone: true, posFooter: true, wholesaleEnabled: true, useListPrice: true,
        distributorFeaturesEnabled: true,
        warrantiesEnabled: true,
        warrantyReplacementPolicy: true,
        warrantyMaxReplacementsPerUnit: true,
        warrantyLimitAction: true,
        aiInvoiceScanEnabled: true,
        aiInvoiceScanDailyLimit: true,
        warehousesEnabled: true,
        deliveryChannelEnabled: true, pedidosYaChannelEnabled: true,
        deliveryDefaultFee: true, deliveryTaxable: true, deliveryRequireDriver: true,
        pedidosYaCommissionPct: true, pedidosYaTaxPct: true,
        pedidosYaPriceMode: true, pedidosYaRounding: true,
        pedidosYaCapAtListPrice: true, pedidosYaRequireOrderNumber: true,
        productSubscriptions: {
          where: { productType: { in: ['POS', 'CARTERA_COBRO', 'CITAS'] } },
          select: { productType: true, posVertical: true, status: true, deactivatedAt: true, deactivatedBy: true },
        },
      },
    });
    if (!business) throw new NotFoundException("Negocio no encontrado");

    const isNonBilling = isNonBillingAccountType((business as any).accountType);
    const posSub = business.productSubscriptions?.find((s) => s.productType === 'POS');
    const carteraSub = business.productSubscriptions?.find((s) => s.productType === 'CARTERA_COBRO');
    const resolvedPosVertical = posSub?.posVertical ?? business.posVertical;
    const isPosActive = isNonBilling
      ? posSub
        ? isSubscriptionActiveForNonBilling(posSub)
        : Boolean(business.hasPOS)
      : Boolean(business.hasPOS);
    const isCarteraCobroActive = isNonBilling
      ? carteraSub
        ? isSubscriptionActiveForNonBilling(carteraSub)
        : Boolean(business.hasCarteraCobro)
      : carteraSub
        ? carteraSub.status === 'ACTIVE'
        : Boolean(business.hasCarteraCobro);
    const citasSub = business.productSubscriptions?.find((s) => s.productType === 'CITAS');
    const isCitasActive = isNonBilling
      ? citasSub
        ? isSubscriptionActiveForNonBilling(citasSub)
        : Boolean((business as any).hasCitas)
      : citasSub
        ? citasSub.status === 'ACTIVE'
        : Boolean((business as any).hasCitas);
    const resolvedSalonProfile = resolveSalonProfile(business.salonProfile);

    const deliveryTaxable = business.deliveryTaxable !== null && business.deliveryTaxable !== undefined
      ? business.deliveryTaxable
      : Boolean(business.taxEnabled);

    const { productSubscriptions, type: businessLegacyType, accountType: _accountType, industry: businessIndustry, ...businessData } = business;
    const saleUnits = resolveSaleUnitsForBusiness({
      industryCode: businessIndustry?.code,
      industryName: businessIndustry?.name,
      businessType: businessLegacyType,
      posVertical: resolvedPosVertical,
    });
    return {
      ...businessData,
      hasPOS: isPosActive,
      hasCarteraCobro: isCarteraCobroActive,
      hasCitas: isCitasActive,
      posVertical: resolvedPosVertical,
      salonProfile: resolvedSalonProfile,
      salonLabels: getSalonLabels(resolvedSalonProfile),
      wholesale_enabled: Boolean(business.wholesaleEnabled),
      wholesaleEnabled: Boolean(business.wholesaleEnabled),
      use_list_price: Boolean(business.useListPrice),
      useListPrice: Boolean(business.useListPrice),
      distributor_features_enabled: Boolean((business as any).distributorFeaturesEnabled),
      distributorFeaturesEnabled: Boolean((business as any).distributorFeaturesEnabled),
      warranties_enabled: Boolean((business as any).warrantiesEnabled),
      warrantiesEnabled: Boolean((business as any).warrantiesEnabled),
      warranty_replacement_policy: (business as any).warrantyReplacementPolicy || 'CONTINUE_ORIGINAL',
      warrantyReplacementPolicy: (business as any).warrantyReplacementPolicy || 'CONTINUE_ORIGINAL',
      warranty_max_replacements_per_unit: (business as any).warrantyMaxReplacementsPerUnit ?? null,
      warrantyMaxReplacementsPerUnit: (business as any).warrantyMaxReplacementsPerUnit ?? null,
      warranty_limit_action: (business as any).warrantyLimitAction || 'REQUIRE_AUTHORIZATION',
      warrantyLimitAction: (business as any).warrantyLimitAction || 'REQUIRE_AUTHORIZATION',
      ai_invoice_scan_enabled: Boolean((business as any).aiInvoiceScanEnabled),
      aiInvoiceScanEnabled: Boolean((business as any).aiInvoiceScanEnabled),
      ai_invoice_scan_daily_limit: Number((business as any).aiInvoiceScanDailyLimit ?? 30),
      aiInvoiceScanDailyLimit: Number((business as any).aiInvoiceScanDailyLimit ?? 30),
      warehouses_enabled: Boolean((business as any).warehousesEnabled),
      warehousesEnabled: Boolean((business as any).warehousesEnabled),
      saleUnits,
      channels: {
        delivery: {
          enabled: Boolean(business.deliveryChannelEnabled),
          defaultFee: business.deliveryDefaultFee ?? 0,
          taxable: deliveryTaxable,
          requireDriver: Boolean(business.deliveryRequireDriver),
        },
        pedidosYa: {
          enabled: Boolean(business.pedidosYaChannelEnabled),
          commissionPct: business.pedidosYaCommissionPct ?? 27,
          taxPct: business.pedidosYaTaxPct ?? 7,
          priceMode: business.pedidosYaPriceMode || 'MANTENER_GANANCIA',
          rounding: business.pedidosYaRounding || 'REDONDEO_1',
          capAtListPrice: Boolean(business.pedidosYaCapAtListPrice),
          requireOrderNumber: business.pedidosYaRequireOrderNumber !== false,
        },
      },
    };
  }

  async updateSettings(businessId: string, dto: UpdatePosSettingsDto, role: UserRole, userId: string) {
    const business = await this.prisma.business.findUnique({ 
      where: { id: businessId }, 
      select: { id: true, taxRate: true, taxEnabled: true, taxIncluded: true, invoicePrefix: true, posAddress: true, posPhone: true, posFooter: true } 
    });
    if (!business) throw new NotFoundException("Negocio no encontrado");
    
    if (dto.taxRate !== undefined && dto.taxRate > 0 && dto.taxRate < 1) {
      throw new BadRequestException("El taxRate debe ser un porcentaje (ej. 15), no una fracción (0.15)");
    }

    this.logger.log(`[updateSettings] businessId=${businessId}, role=${role}`);

    const businessFields: (keyof UpdatePosSettingsDto)[] = [
      'taxRate', 'taxEnabled', 'taxIncluded', 'invoicePrefix', 'posAddress', 'posPhone', 'posFooter', 'posVertical', 'gridColumns', 'gridRows', 'warrantyReplacementPolicy', 'warrantyMaxReplacementsPerUnit', 'warrantyLimitAction'
    ];

    const hasBusinessFields = businessFields.some(field => dto[field] !== undefined);

    if (hasBusinessFields && role !== UserRole.ENCARGADO && role !== UserRole.SUPERADMIN) {
      throw new ForbiddenException("No tienes permisos para modificar la configuración global del negocio. Solo el Encargado puede hacerlo.");
    }

    if (Object.keys(dto).length === 0) {
      return this.getSettings(businessId);
    }

    // Actualización parcial y Auditoría
    const dataToUpdate: any = {};
    for (const field of businessFields) {
      if (dto[field] !== undefined) {
        dataToUpdate[field] = dto[field];
        
        // Audit log para campos sensibles
        if (['taxRate', 'taxEnabled', 'taxIncluded', 'invoicePrefix', 'posFooter'].includes(field)) {
          const oldVal = (business as any)[field];
          if (oldVal !== dto[field]) {
            this.logger.log(`[AUDIT] Settings cambiado por usuario ${userId}: ${field} cambió de "${oldVal}" a "${dto[field]}"`);
          }
        }
      }
    }

    if (Object.keys(dataToUpdate).length > 0) {
      dataToUpdate.catalogUpdatedAt = new Date();
      if (dataToUpdate.posVertical !== undefined) {
        await this.prisma.$transaction(async (tx) => {
          await tx.business.update({
            where: { id: businessId },
            data: dataToUpdate,
            select: { id: true },
          });

          await tx.businessProductSubscription.updateMany({
            where: { businessId, productType: 'POS' },
            data: { posVertical: dataToUpdate.posVertical },
          });
        });
        this.logger.log(`[updateSettings] posVertical actualizado en business y suscripción POS: ${dataToUpdate.posVertical}`);
      } else {
        await this.prisma.business.update({
          where: { id: businessId },
          data: dataToUpdate,
          select: { id: true },
        });
      }
    }

    return this.getSettings(businessId);
  }

  async getKitchenSettings(businessId: string) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { kitchenMode: true },
    });
    if (!business) throw new NotFoundException("Negocio no encontrado");
    return { mode: (business as any).kitchenMode || 'NONE' };
  }

  async updateKitchenSettings(businessId: string, mode?: string) {
    const validModes = ['NONE', 'PRINT'];
    const normalizedMode = (mode || '').toUpperCase().trim();
    if (!validModes.includes(normalizedMode)) {
      throw new BadRequestException("Modo de cocina no válido. Solo se permite NONE o PRINT");
    }
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true },
    });
    if (!business) throw new NotFoundException("Negocio no encontrado");

    await this.prisma.business.update({
      where: { id: businessId },
      data: { kitchenMode: normalizedMode } as any,
    });

    this.logger.log(`[updateKitchenSettings] businessId=${businessId} kitchenMode=${normalizedMode}`);
    return { mode: normalizedMode };
  }

  async getWholesaleSettings(businessId: string) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        id: true,
        posVertical: true,
        salonProfile: true,
        wholesaleEnabled: true,
        industry: { select: { code: true } },
      },
    });
    if (!business) throw new NotFoundException("Negocio no encontrado");

    const isRestaurante = business.posVertical === 'RESTAURANTE';
    const isTaller =
      business.salonProfile === 'TALLER' || business.industry?.code === 'taller';
    const available = !isRestaurante && !isTaller;

    return {
      available,
      wholesale_enabled: available ? Boolean(business.wholesaleEnabled) : false,
    };
  }

  async updateWholesaleSettings(
    businessId: string,
    dto: { wholesale_enabled?: boolean; wholesaleEnabled?: boolean; enabled?: boolean },
    role: UserRole,
    userId: string,
  ) {
    if (role !== UserRole.ENCARGADO && role !== UserRole.SUPERADMIN) {
      throw new ForbiddenException(
        "Solo el Encargado o Superadmin puede modificar la configuración de venta por mayor.",
      );
    }

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: {
        id: true,
        posVertical: true,
        salonProfile: true,
        wholesaleEnabled: true,
        industry: { select: { code: true } },
      },
    });
    if (!business) throw new NotFoundException("Negocio no encontrado");

    const isRestaurante = business.posVertical === 'RESTAURANTE';
    const isTaller =
      business.salonProfile === 'TALLER' || business.industry?.code === 'taller';
    const available = !isRestaurante && !isTaller;

    const targetEnabled =
      dto.wholesale_enabled !== undefined
        ? Boolean(dto.wholesale_enabled)
        : dto.wholesaleEnabled !== undefined
        ? Boolean(dto.wholesaleEnabled)
        : dto.enabled !== undefined
        ? Boolean(dto.enabled)
        : business.wholesaleEnabled;

    if (!available && targetEnabled) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'NOT_AVAILABLE_FOR_PROFILE',
        message:
          'La venta por mayor solo está disponible para perfiles que no sean Restaurante ni Taller',
      });
    }

    const updated = await this.prisma.business.update({
      where: { id: businessId },
      data: {
        wholesaleEnabled: available ? targetEnabled : false,
        catalogUpdatedAt: new Date(),
      },
      select: { wholesaleEnabled: true },
    });

    this.logger.log(
      `[updateWholesaleSettings] businessId=${businessId} wholesaleEnabled=${updated.wholesaleEnabled} por usuario=${userId}`,
    );

    return {
      available,
      wholesale_enabled: updated.wholesaleEnabled,
    };
  }
}

