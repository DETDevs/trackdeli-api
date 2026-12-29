import { Injectable, NotFoundException, ConflictException, BadRequestException, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { UpdateBusinessDto } from './dto/update-business.dto';
import { BusinessResponseDto } from './dto/business-response.dto';
import { Business } from '@prisma/client';
import { ClientVersionService } from '../client-version/client-version.service';

@Injectable()
export class BusinessesService {
  private readonly logger = new Logger(BusinessesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly clientVersionService: ClientVersionService,
  ) {}

  private toResponseDto(business: Business, twoStepMinVersion?: string | null): BusinessResponseDto {
    return {
      id: business.id,
      name: business.name,
      slug: business.slug ?? null,
      type: business.type,
      logoUrl: business.logoUrl,
      defaultGeofenceRadiusM: business.defaultGeofenceRadiusM,
      latitude: business.latitude,
      longitude: business.longitude,
      isActive: business.isActive,
      businessType: business.businessType,
      commissionRate: business.commissionRate,
      altCommissionRate: business.altCommissionRate,
      altCommissionDistanceKm: business.altCommissionDistanceKm,
      dispatchTimeoutMin: business.dispatchTimeoutMin,
      hasTrackDeli: business.hasTrackDeli,
      hasPOS: business.hasPOS,
      hasCarteraCobro: business.hasCarteraCobro,
      posVertical: business.posVertical,
      salonProfile: business.salonProfile ?? 'RESTAURANTE',
      gridColumns: business.gridColumns,
      gridRows: business.gridRows,
      pricingModel: business.pricingModel,
      baseRate: business.baseRate,
      ratePerKm: business.ratePerKm,
      freeZoneKm: business.freeZoneKm,
      minRate: business.minRate,
      maxRate: business.maxRate,
      pricingZones: (business as any).pricingZones ?? null,
      whatsappNumber: business.whatsappNumber ?? null,
      whatsappDisplay: business.whatsappDisplay ?? null,
      taxRate: business.taxRate,
      currency: business.currency,
      invoicePrefix: business.invoicePrefix,
      invoiceCounter: business.invoiceCounter,
      posAddress: business.posAddress ?? null,
      posPhone: business.posPhone ?? null,
      posFooter: business.posFooter ?? null,
      tracksBatches: (business as any).tracksBatches ?? false,
      sharedCatalogEnabled: Boolean((business as any).organization?.sharedCatalogEnabled),
      useListPrice: (business as any).useListPrice ?? false,
      twoStepSaleEnabled: (business as any).twoStepSaleEnabled ?? false,
      twoStepTicketTtlHours: (business as any).twoStepTicketTtlHours ?? 4,
      distributorFeaturesEnabled: Boolean((business as any).distributorFeaturesEnabled),
      warrantiesEnabled: Boolean((business as any).warrantiesEnabled),
      warrantyReplacementPolicy: (business as any).warrantyReplacementPolicy || 'CONTINUE_ORIGINAL',
      warrantyMaxReplacementsPerUnit: (business as any).warrantyMaxReplacementsPerUnit ?? null,
      warrantyLimitAction: (business as any).warrantyLimitAction || 'REQUIRE_AUTHORIZATION',
      aiInvoiceScanEnabled: Boolean((business as any).aiInvoiceScanEnabled),
      aiInvoiceScanDailyLimit: Number((business as any).aiInvoiceScanDailyLimit ?? 30),
      userPermissionsEnabled: Boolean((business as any).userPermissionsEnabled),
      twoStepMinVersion: twoStepMinVersion ?? null,
      taxEnabled: Boolean((business as any).taxEnabled),
      taxIncluded: Boolean((business as any).taxIncluded),
      defaultMarkupPct: (business as any).defaultMarkupPct != null ? Number((business as any).defaultMarkupPct) : null,
      autoUpdatePriceOnPurchase: (business as any).autoUpdatePriceOnPurchase ?? false,
      taxId: business.taxId ?? null,
      createdAt: business.createdAt,
    };
  }

  async findOne(id: string): Promise<BusinessResponseDto> {
    const business = await this.prisma.business.findUnique({
      where: { id },
      include: { organization: { select: { sharedCatalogEnabled: true } } },
    });

    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }

    const twoStepMinVersion = await this.clientVersionService.getTwoStepMinVersion();
    return this.toResponseDto(business, twoStepMinVersion);
  }

  async update(id: string, dto: UpdateBusinessDto): Promise<BusinessResponseDto> {
    const business = await this.prisma.business.findUnique({
      where: { id },
    });

    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }

    if (dto.tracksBatches === false) {
      const activeBatchesCount = await this.prisma.productBatch.count({
        where: { businessId: id, quantity: { gt: 0 } },
      });
      if (activeBatchesCount > 0 && dto.confirm !== true) {
        throw new BadRequestException(
          'El negocio tiene lotes con existencias activas. Para desactivar el control de lotes confirme la acción.',
        );
      }
    }

    const updated = await this.prisma.business.update({
      where: { id },
      data: {
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.type !== undefined && { type: dto.type }),
        ...(dto.logoUrl !== undefined && { logoUrl: dto.logoUrl }),
        ...(dto.defaultGeofenceRadiusM !== undefined && { defaultGeofenceRadiusM: dto.defaultGeofenceRadiusM }),
        ...(dto.latitude !== undefined && { latitude: dto.latitude }),
        ...(dto.longitude !== undefined && { longitude: dto.longitude }),
        ...(dto.pricingModel !== undefined && { pricingModel: dto.pricingModel }),
        ...(dto.baseRate !== undefined && { baseRate: dto.baseRate }),
        ...(dto.ratePerKm !== undefined && { ratePerKm: dto.ratePerKm }),
        ...(dto.freeZoneKm !== undefined && { freeZoneKm: dto.freeZoneKm }),
        ...(dto.minRate !== undefined && { minRate: dto.minRate }),
        ...(dto.maxRate !== undefined && { maxRate: dto.maxRate }),
        ...(dto.pricingZones !== undefined && { pricingZones: dto.pricingZones as any }),
        ...(dto.whatsappNumber !== undefined && { whatsappNumber: dto.whatsappNumber }),
        ...(dto.whatsappDisplay !== undefined && { whatsappDisplay: dto.whatsappDisplay }),
        ...(dto.businessType !== undefined && { businessType: dto.businessType }),
        ...(dto.commissionRate !== undefined && { commissionRate: dto.commissionRate }),
        ...(dto.altCommissionRate !== undefined && { altCommissionRate: dto.altCommissionRate }),
        ...(dto.altCommissionDistanceKm !== undefined && { altCommissionDistanceKm: dto.altCommissionDistanceKm }),
        ...(dto.dispatchTimeoutMin !== undefined && { dispatchTimeoutMin: dto.dispatchTimeoutMin }),
        ...(dto.posVertical !== undefined && { posVertical: dto.posVertical }),
        ...(dto.gridColumns !== undefined && { gridColumns: dto.gridColumns }),
        ...(dto.gridRows !== undefined && { gridRows: dto.gridRows }),
        ...(dto.tracksBatches !== undefined && { tracksBatches: dto.tracksBatches }),
        ...(dto.defaultMarkupPct !== undefined && { defaultMarkupPct: dto.defaultMarkupPct }),
        ...(dto.autoUpdatePriceOnPurchase !== undefined && { autoUpdatePriceOnPurchase: dto.autoUpdatePriceOnPurchase }),
        ...(dto.taxId !== undefined && { taxId: dto.taxId }),
        ...((dto.type !== undefined ||
          dto.posVertical !== undefined ||
          dto.tracksBatches !== undefined ||
          dto.defaultMarkupPct !== undefined ||
          dto.autoUpdatePriceOnPurchase !== undefined) && {
          catalogUpdatedAt: new Date(),
        }),
      },
      include: { organization: { select: { sharedCatalogEnabled: true } } },
    });

    if (dto.latitude !== undefined || dto.longitude !== undefined) {
      this.logger.log(`[update] OK businessId=${id} ubicación actualizada a lat=${dto.latitude}, lng=${dto.longitude}`);
    } else {
      this.logger.log(`[update] OK businessId=${id}`);
    }

    const twoStepMinVersion = await this.clientVersionService.getTwoStepMinVersion();
    return this.toResponseDto(updated, twoStepMinVersion);
  }

  async updateSlug(businessId: string, rawSlug: string): Promise<BusinessResponseDto> {
    const slug = rawSlug.trim().toLowerCase();

    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      include: { organization: { select: { sharedCatalogEnabled: true } } },
    });

    if (!business) {
      throw new NotFoundException('Negocio no encontrado');
    }

    const twoStepMinVersion = await this.clientVersionService.getTwoStepMinVersion();

    if (business.slug === slug) {
      return this.toResponseDto(business, twoStepMinVersion);
    }

    const existing = await this.prisma.business.findUnique({
      where: { slug },
    });

    if (existing && existing.id !== businessId) {
      throw new ConflictException('Este slug ya está en uso por otro negocio');
    }

    const updated = await this.prisma.business.update({
      where: { id: businessId },
      data: { slug },
      include: { organization: { select: { sharedCatalogEnabled: true } } },
    });

    this.logger.log(`[updateSlug] OK businessId=${businessId} slug=${slug}`);
    return this.toResponseDto(updated, twoStepMinVersion);
  }
}
