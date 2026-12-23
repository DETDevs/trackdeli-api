import { BusinessProductType, UserRole } from '@prisma/client';
import { ResolvedUserPermissions } from '../../../common/utils/user-permissions.util';

export class TokenResponseDto {
  accessToken: string;
  refreshToken: string;
  user: {
    id: string;
    name: string;
    email: string;
    role: UserRole;
    businessId: string;
    isOrgOwner?: boolean;
    organizationId?: string | null;
    phone?: string | null;
    vehicleType?: string | null;
    vehiclePlate?: string | null;
    vehicleColor?: string | null;
    vehiclePhotoUrl?: string | null;
    profilePhotoUrl?: string | null;
    isAvailable?: boolean;
    profileComplete: boolean;
    business?: {
      id?: string;
      name?: string;
      salonProfile?: string | null;
      salonLabels?: any;
      posVertical?: string | null;
      tracksBatches?: boolean;
      useListPrice?: boolean;
      defaultMarkupPct?: number | null;
      autoUpdatePriceOnPurchase?: boolean;
      twoStepSaleEnabled?: boolean;
      twoStepTicketTtlHours?: number;
      distributorFeaturesEnabled?: boolean;
      warrantiesEnabled?: boolean;
      warrantyReplacementPolicy?: string;
      warrantyMaxReplacementsPerUnit?: number | null;
      warrantyLimitAction?: string;
      activeProducts?: BusinessProductType[];
      cobrosEnabled?: boolean;
      cobrosVertical?: string | null;
      cobrosMultiUnitEnabled?: boolean;
      userPermissionsEnabled?: boolean;
      cobrosUnits?: Array<{
        id: string;
        code: string;
        name: string;
        verticalType: string;
        receiptPrefix: string;
        studentPrefix: string;
        isDefault: boolean;
        sortOrder: number;
      }>;
    } | null;
    salonProfile?: string | null;
    salonLabels?: any;
    permissions?: ResolvedUserPermissions;
  };
  trial?: {
    endsAt: string | null;
    serverNow: string;
    remainingSeconds: number | null;
  } | null;
  branches?: Array<{
    id: string;
    name: string;
    slug: string | null;
    role: UserRole;
    isOwner: boolean;
    isPrimary: boolean;
    organizationId: string | null;
    organizationName: string | null;
  }>;
}
