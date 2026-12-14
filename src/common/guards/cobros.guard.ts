import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import { BusinessProductType, UserRole } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { BusinessProductsService } from '../../modules/business-products/business-products.service';
import { resolveBusinessCoverage } from '../../modules/superadmin/utils/membership-billing.util';

@Injectable()
export class CobrosGuard implements CanActivate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly businessProductsService: BusinessProductsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const user = request.user;

    if (!user) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'COBROS_DISABLED',
        message: 'No autenticado.',
      });
    }

    if (user.role === UserRole.SUPERADMIN) {
      return true;
    }

    // Rol VENDEDOR (y repartidor/preventista/mesero) no ven ni acceden a NEXOL Cobros
    if (
      user.role === UserRole.REPARTIDOR ||
      user.role === UserRole.PREVENTISTA ||
      user.role === UserRole.VENDEDOR ||
      user.role === UserRole.WAITER
    ) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'COBROS_DISABLED',
        message: 'Tu rol no tiene acceso a NEXOL Cobros.',
      });
    }

    if (!user.businessId) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'COBROS_DISABLED',
        message: 'Sin negocio asociado.',
      });
    }

    const business = await this.prisma.business.findUnique({
      where: { id: user.businessId },
      select: { isActive: true },
    });

    if (!business?.isActive) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'COBROS_DISABLED',
        message: 'El negocio está inactivo.',
      });
    }

    // Cobertura de membresía NEXOL del negocio (402 igual que PosGuard y MembershipGuard)
    const coverage = await resolveBusinessCoverage(this.prisma, user.businessId);

    if (coverage.isCommercialBlocked) {
      throw new HttpException(
        {
          statusCode: HttpStatus.PAYMENT_REQUIRED,
          error: 'COMMERCIAL_PAYMENT_OVERDUE',
          code: 'COMMERCIAL_PAYMENT_OVERDUE',
          message:
            coverage.blockMessage ||
            'Tenés una cuota vencida. Contactá a NEXOL para regularizar.',
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }

    if (coverage.source && !coverage.isCovered) {
      throw new HttpException(
        {
          statusCode: HttpStatus.PAYMENT_REQUIRED,
          error: coverage.isMaintenancePlan ? 'MAINTENANCE_EXPIRED' : 'MEMBERSHIP_EXPIRED',
          ...(coverage.isMaintenancePlan ? { code: 'MAINTENANCE_OVERDUE' } : {}),
          message:
            coverage.isMaintenancePlan && coverage.blockMessage
              ? coverage.blockMessage
              : 'Mantenimiento o membresía vencida. Contactá a NEXOL para regularizar.',
        },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }

    const isCobrosActive = await this.businessProductsService.isActive(
      user.businessId,
      BusinessProductType.COBROS,
    );

    if (!isCobrosActive) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'COBROS_DISABLED',
        message: 'El módulo NEXOL Cobros no está habilitado para este negocio.',
      });
    }

    return true;
  }
}
