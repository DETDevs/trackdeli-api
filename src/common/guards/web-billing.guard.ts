import {
  Injectable,
  CanActivate,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { BusinessProductStatus, BusinessProductType } from '@prisma/client';
import { resolveBusinessId } from '../../modules/pos/pos.utils';
import {
  isNonBillingAccountType,
  isSubscriptionActiveForNonBilling,
} from '../../modules/superadmin/utils/membership-billing.util';
import {
  isWebBillingAllowedForSub,
  isWebClientPlatform,
} from '../../modules/pos/cash-register/cash-register-platform.util';

@Injectable()
export class WebBillingGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const user = request.user;
    const headers = request.headers || {};

    const platformHeader = headers['x-client-platform'] || headers['X-Client-Platform'];

    // Peticiones sin cabecera de plataforma: responden 403 DEVICE_REQUIRED
    if (!platformHeader || !String(platformHeader).trim()) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'DEVICE_REQUIRED',
        message: 'Cabecera de plataforma requerida (X-Client-Platform)',
      });
    }

    // Si no es web (ej: desktop-win, mobile), permitir el flujo normal
    if (!isWebClientPlatform(String(platformHeader))) {
      return true;
    }

    const businessId = resolveBusinessId(user, request.query?.businessId);
    if (!businessId) {
      throw new ForbiddenException('Sin negocio asociado');
    }

    // 405a: Validar cobro web habilitado y maxWebDevices (0 bloquea; >=1 o null sin límite).
    // Ya NO se exige navegador registrado (X-Device-Id / X-Device-Secret) ni bloquea un navegador revocado.
    const posSub = await this.prisma.businessProductSubscription.findUnique({
      where: {
        businessId_productType: {
          businessId,
          productType: BusinessProductType.POS,
        },
      },
      include: {
        business: { select: { accountType: true } },
      },
    });

    const isPosSubActive = isNonBillingAccountType(posSub?.business?.accountType)
      ? isSubscriptionActiveForNonBilling(posSub)
      : posSub?.status === BusinessProductStatus.ACTIVE;

    if (!isWebBillingAllowedForSub(posSub, isPosSubActive)) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'WEB_BILLING_DISABLED',
        message: 'La facturación web no está habilitada para este negocio',
      });
    }

    return true;
  }
}
