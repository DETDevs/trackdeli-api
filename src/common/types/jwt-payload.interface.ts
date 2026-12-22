import { UserRole } from '@prisma/client';

export interface JwtPayload {
  sub: string;
  email: string;
  name?: string | null;
  role: UserRole;
  businessId: string | null;
  isOrgOwner?: boolean;
  organizationId?: string | null;
  waiterName?: string | null;
  phone?: string | null;
  vehicleType?: string | null;
  vehiclePlate?: string | null;
  vehicleColor?: string | null;
  vehiclePhotoUrl?: string | null;
  profilePhotoUrl?: string | null;
  isAvailable?: boolean;
  profileComplete: boolean;
  /** 398a — Versión de sesión del usuario (users.tokenVersion); ausente en tokens previos equivale a 1 */
  tv?: number;
  iat?: number;
  exp?: number;
}

