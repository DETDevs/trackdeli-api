import { ExtractJwt, Strategy } from 'passport-jwt';
import { PassportStrategy } from '@nestjs/passport';
import { Injectable, UnauthorizedException, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { UserRole } from '@prisma/client';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuthService } from '../auth.service';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  private readonly logger = new Logger(JwtStrategy.name);

  constructor(
    private configService: ConfigService,
    private prisma: PrismaService,
    private authService: AuthService,
  ) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: configService.get<string>('JWT_SECRET'),
    });
  }

  async validate(payload: JwtPayload): Promise<JwtPayload> {
    if (payload.role === UserRole.WAITER) {
      const waiter = await this.prisma.waiter.findUnique({
        where: { id: payload.sub },
        select: {
          id: true,
          name: true,
          businessId: true,
          active: true,
        },
      });

      if (!waiter) {
        this.logger.warn(`[validate] Token válido pero mesero inexistente en DB: sub=${payload.sub}`);
        throw new UnauthorizedException('Mesero no encontrado');
      }

      if (!waiter.active) {
        this.logger.warn(`[validate] Intento de acceso de mesero inactivo: id=${waiter.id}`);
        throw new UnauthorizedException('Mesero inactivo');
      }

      return {
        sub: waiter.id,
        email: `${waiter.id}@waiter.trackdeli.com`,
        role: UserRole.WAITER,
        businessId: waiter.businessId,
        waiterName: waiter.name,
        profileComplete: true,
      };
    }

    const user = await this.prisma.user.findUnique({
      where: { id: payload.sub },
      select: {
        id: true,
        email: true,
        role: true,
        businessId: true,
        isActive: true,
        phone: true,
        vehicleType: true,
        vehiclePlate: true,
        vehicleColor: true,
        vehiclePhotoUrl: true,
        profilePhotoUrl: true,
        isAvailable: true,
        profileComplete: true,
        tokenVersion: true,
      },
    });

    if (!user) {
      this.logger.warn(`[validate] Token válido pero usuario inexistente en DB: sub=${payload.sub}`);
      throw new UnauthorizedException('Usuario no encontrado');
    }

    if (!user.isActive) {
      this.logger.warn(`[validate] Intento de acceso de usuario inactivo: id=${user.id}`);
      throw new UnauthorizedException('Usuario inactivo');
    }

    // 398a: Validar versión de sesión (tokens previos al deploy sin tv equivalen a 1)
    const tokenVersion = payload.tv ?? 1;
    if (tokenVersion !== user.tokenVersion) {
      this.logger.warn(
        `[validate] Sesión revocada por cambio de contraseña: userId=${user.id}, payloadTv=${tokenVersion}, dbTv=${user.tokenVersion}`,
      );
      throw new UnauthorizedException({
        statusCode: 401,
        error: 'Unauthorized',
        code: 'SESSION_REVOKED',
        message: 'Tu sesión se cerró porque se cambió la contraseña. Iniciá sesión nuevamente.',
      });
    }

    const targetBusinessId = payload.businessId || user.businessId || null;
    let activeBusinessId: string | null = targetBusinessId;
    let effectiveRole: UserRole = user.role;
    let isOrgOwner = false;
    let organizationId: string | null = null;

    if (targetBusinessId) {
      // 341a: Resolución unificada de acceso multi-sucursal, dueño de grupo y rol efectivo
      const resolved = await this.authService.resolveBranchAccess(user, targetBusinessId);
      if (!resolved.allowed) {
        this.logger.warn(
          `[validate] Acceso a sucursal revocado o inválido en JWT: sub=${user.id}, target=${targetBusinessId}`,
        );
        throw new UnauthorizedException({
          statusCode: 401,
          error: 'Unauthorized',
          code: 'BRANCH_ACCESS_REVOKED',
          message: 'El acceso a la sucursal ha sido revocado. Por favor iniciá sesión nuevamente.',
        });
      }
      activeBusinessId = targetBusinessId;
      effectiveRole = resolved.effectiveRole;
      isOrgOwner = resolved.isOrgOwner;
      organizationId = resolved.organizationId;
    }

    return {
      sub: user.id,
      email: user.email,
      role: effectiveRole,
      businessId: activeBusinessId || undefined,
      isOrgOwner,
      organizationId,
      phone: user.phone,
      vehicleType: user.vehicleType,
      vehiclePlate: user.vehiclePlate,
      vehicleColor: user.vehicleColor,
      vehiclePhotoUrl: user.vehiclePhotoUrl,
      profilePhotoUrl: user.profilePhotoUrl,
      isAvailable: user.isAvailable,
      profileComplete: user.profileComplete,
      tv: user.tokenVersion,
    };
  }
}

