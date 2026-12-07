import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  BusinessProductStatus,
  BusinessProductType,
  PosDeviceStatus,
  UserRole,
} from '@prisma/client';
import * as crypto from 'crypto';
import { ConfigService } from '@nestjs/config';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { JwtPayload } from '../../../common/types/jwt-payload.interface';
import { UpdateDeviceDto } from './dto/update-device.dto';
import { UpdatePosSubscriptionDto } from './dto/update-pos-subscription.dto';
import { RegisterWebDeviceDto } from './dto/register-web-device.dto';
import { PairMobileDeviceDto } from './dto/pair-mobile-device.dto';
import { PushService } from '../push/push.service';
import { PushCategory } from '../push/push.constants';
import { PosAction, PosPermissionsService } from '../permissions/permissions.service';
import { PoliciesService } from '../policies/policies.service';
import {
  deriveDevicePinVerifier,
  generateDeviceSecret,
  hashDeviceSecret,
  signOfflineCredentialsBundle,
  timingSafeHexEqual,
} from './offline-pin-crypto.util';
import {
  formatOfflineInvoiceNumber,
  normalizeOfflineCapabilities,
  normalizeSeriesPrefix,
} from '../offline/offline-capabilities.util';
import {
  INTERNAL_BARCODE_PREFIX,
  MAX_INTERNAL_BARCODE_SEQUENCE,
} from '../products/barcode.util';

export const OFFLINE_BARCODE_BLOCK_SIZE = 200n;
export const OFFLINE_BARCODE_REFILL_THRESHOLD = 20n;

@Injectable()
export class PosDevicesService {
  private readonly logger = new Logger(PosDevicesService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService,
    private readonly pushService: PushService,
    private readonly configService: ConfigService,
    private readonly permissionsService: PosPermissionsService,
    private readonly policiesService: PoliciesService,
  ) {}

  /**
   * Valida y registra o actualiza el dispositivo que hace login en el POS.
   * Si no se envía X-Device-Id, se permite el acceso sin registrar dispositivo (versiones viejas).
   */
  async validateAndRegisterOnLogin(
    user: { id: string; email: string; role: UserRole; businessId?: string | null },
    req?: any,
  ): Promise<void> {
    if (!user.businessId) {
      return;
    }

    if (
      user.role === UserRole.SUPERADMIN ||
      user.role === UserRole.REPARTIDOR ||
      user.role === UserRole.PREVENTISTA
    ) {
      return;
    }

    // 7. Solo para negocios con el tipo de producto POS
    const posSub = await this.prisma.businessProductSubscription.findUnique({
      where: {
        businessId_productType: {
          businessId: user.businessId,
          productType: BusinessProductType.POS,
        },
      },
    });

    if (!posSub || posSub.status !== BusinessProductStatus.ACTIVE) {
      return;
    }

    const headers = req?.headers || {};
    const deviceIdRaw = headers['x-device-id'] || headers['X-Device-Id'];
    const deviceId = deviceIdRaw ? String(deviceIdRaw).trim() : null;

    const deviceNameRaw = headers['x-device-name'] || headers['X-Device-Name'];
    const deviceName = deviceNameRaw ? String(deviceNameRaw).trim() : null;

    const platformRaw = headers['x-client-platform'] || headers['X-Client-Platform'];
    const platform = platformRaw ? String(platformRaw).trim().toLowerCase() : null;
    const isDesktopWin = platform === 'desktop-win';

    const versionRaw = headers['x-client-version'] || headers['X-Client-Version'];
    const appVersion = versionRaw ? String(versionRaw).trim() : null;

    const ipAddress = req?.ip || req?.connection?.remoteAddress || undefined;

    // 165a: Los dispositivos web solo se registran al cobrar, no al iniciar sesión
    if (platform && platform.startsWith('web')) {
      return;
    }

    // 277a: Los teléfonos móviles solo se registran mediante código, nunca en el login.
    const isMobile = Boolean(platform && platform.startsWith('mobile'));
    if (isMobile) {
      const secretRaw = headers['x-device-secret'] || headers['X-Device-Secret'];
      const deviceSecret = secretRaw ? String(secretRaw).trim() : null;

      if (!deviceId || !deviceSecret) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'MOBILE_DEVICE_NOT_PAIRED',
          message:
            'Este teléfono no está vinculado a tu negocio. Pedile al encargado un código de vinculación.',
        });
      }

      const maxMobileDevices = (posSub as any).maxMobileDevices ?? 0;
      if (maxMobileDevices <= 0) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'MOBILE_APP_NOT_ENABLED',
          message: 'La app móvil no está activa para este negocio. Contactá a NEXOL.',
        });
      }

      const mobileDevice = await this.prisma.posDevice.findFirst({
        where: {
          businessId: user.businessId,
          deviceId,
          category: 'MOBILE',
        },
      });

      if (!mobileDevice || mobileDevice.status !== PosDeviceStatus.ACTIVE) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'MOBILE_DEVICE_NOT_PAIRED',
          message:
            'Este teléfono no está vinculado a tu negocio. Pedile al encargado un código de vinculación.',
        });
      }

      const secretHash = crypto
        .createHash('sha256')
        .update(deviceSecret)
        .digest('hex');

      if (!mobileDevice.secretHash || secretHash !== mobileDevice.secretHash) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'MOBILE_DEVICE_NOT_PAIRED',
          message:
            'Este teléfono no está vinculado a tu negocio. Pedile al encargado un código de vinculación.',
        });
      }

      // Actualizar lastSeenAt, lastUserId y metadata del teléfono
      await this.prisma.posDevice.update({
        where: { id: mobileDevice.id },
        data: {
          lastSeenAt: new Date(),
          lastUserId: user.id,
          ...(appVersion && { appVersion }),
          ...(platform && { platform }),
          ...(deviceName && !mobileDevice.name && { name: deviceName }),
        },
      });

      return;
    }

    // Si el header X-Device-Id no viene:
    if (!deviceId) {
      // 132c: Si el negocio tiene límite (maxDevices !== null) y es desktop-win, exigir el header
      if (isDesktopWin && posSub.maxDevices !== null) {
        this.logger.warn(
          `[validateAndRegisterOnLogin] Login rechazado sin X-Device-Id en desktop-win para businessId=${user.businessId} (maxDevices=${posSub.maxDevices})`,
        );

        await this.auditService.record({
          businessId: user.businessId,
          userId: user.id,
          userRole: user.role,
          action: 'DEVICE_ID_REQUIRED',
          entityType: 'PosDevice',
          reason: 'Intento de login desde desktop-win sin X-Device-Id en negocio con límite de dispositivos',
          ipAddress,
        });

        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'DEVICE_ID_REQUIRED',
          message:
            'Esta versión del POS ya no es compatible con tu plan. Actualiza a la última versión desde el instalador de NEXOL.',
        });
      }

      // Si maxDevices es null o es otra plataforma (web, comandero, etc.): se permite sin bloquear
      this.logger.log(
        `[validateAndRegisterOnLogin] Login sin X-Device-Id permitido para businessId=${user.businessId}, user=${user.email} (platform=${platform || 'desconocida'}, maxDevices=${posSub.maxDevices})`,
      );
      return;
    }

    const existingDevice = await this.prisma.posDevice.findUnique({
      where: {
        businessId_deviceId: {
          businessId: user.businessId,
          deviceId,
        },
      },
    });

    if (existingDevice) {
      if (existingDevice.status === PosDeviceStatus.REVOKED) {
        this.logger.warn(
          `[validateAndRegisterOnLogin] Intento de login con dispositivo revocado: ${deviceId} en businessId=${user.businessId}`,
        );

        await this.auditService.record({
          businessId: user.businessId,
          userId: user.id,
          userRole: user.role,
          action: 'DEVICE_BLOCKED_REVOKED',
          entityType: 'PosDevice',
          entityId: existingDevice.id,
          reason: `Intento de login con dispositivo revocado (deviceId: ${deviceId})`,
          ipAddress,
        });

        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'DEVICE_REVOKED',
          message: 'Este dispositivo ha sido revocado. Contacta al administrador para reactivarlo.',
        });
      }

      // Si existe y está ACTIVE: actualizar lastSeenAt, appVersion y lastUserId
      await this.prisma.posDevice.update({
        where: { id: existingDevice.id },
        data: {
          lastSeenAt: new Date(),
          lastUserId: user.id,
          ...(appVersion && { appVersion }),
          ...(platform && { platform }),
          ...(deviceName && !existingDevice.name && { name: deviceName }),
        },
      });

      return;
    }

    // Si no existe: verificar límite maxDevices (solo para DESKTOP)
    const activeDevicesCount = await this.prisma.posDevice.count({
      where: {
        businessId: user.businessId,
        status: PosDeviceStatus.ACTIVE,
        category: 'DESKTOP',
      },
    });

    if (posSub.maxDevices !== null && activeDevicesCount >= posSub.maxDevices) {
      this.logger.warn(
        `[validateAndRegisterOnLogin] Límite de dispositivos alcanzado para businessId=${user.businessId}: ${activeDevicesCount}/${posSub.maxDevices}`,
      );

      await this.auditService.record({
        businessId: user.businessId,
        userId: user.id,
        userRole: user.role,
        action: 'DEVICE_LIMIT_EXCEEDED',
        entityType: 'PosDevice',
        reason: `Intento de registrar dispositivo '${deviceId}' excediendo límite (${activeDevicesCount}/${posSub.maxDevices})`,
        before: { activeDevices: activeDevicesCount, maxDevices: posSub.maxDevices },
        ipAddress,
      });

      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'DEVICE_LIMIT_REACHED',
        message: `Límite de dispositivos alcanzado (${activeDevicesCount}/${posSub.maxDevices}). No es posible registrar una nueva computadora.`,
        maxDevices: posSub.maxDevices,
        activeDevices: activeDevicesCount,
      });
    }

    // Dentro del límite o sin límite: crearlo
    const newDevice = await this.prisma.posDevice.create({
      data: {
        businessId: user.businessId,
        deviceId,
        name: deviceName || `Caja ${activeDevicesCount + 1}`,
        platform,
        appVersion,
        category: 'DESKTOP',
        status: PosDeviceStatus.ACTIVE,
        firstSeenAt: new Date(),
        lastSeenAt: new Date(),
        lastUserId: user.id,
      },
    });

    // 332a: asignar serie de comprobantes por computadora (C1, C2, ...)
    const assignedSeries = await this.ensureDesktopSeriesPrefix(user.businessId, newDevice.id);

    await this.auditService.record({
      businessId: user.businessId,
      userId: user.id,
      userRole: user.role,
      action: 'DEVICE_REGISTERED',
      entityType: 'PosDevice',
      entityId: newDevice.id,
      after: {
        deviceId: newDevice.deviceId,
        name: newDevice.name,
        platform: newDevice.platform,
        appVersion: newDevice.appVersion,
        status: newDevice.status,
        offlineSeriesPrefix: assignedSeries.offlineSeriesPrefix,
      },
      ipAddress,
    });

    this.logger.log(
      `[validateAndRegisterOnLogin] Dispositivo registrado: id=${newDevice.id} deviceId=${deviceId} en businessId=${user.businessId}`,
    );
  }

  /**
   * 341a: Al cambiar de sucursal, NO registra ni consume cupo de equipos en el destino.
   * Únicamente verifica que el equipo enviado en X-Device-Id no esté revocado.
   */
  async validateNotRevokedOnSwitch(
    user: { id: string; role: UserRole; primaryBusinessId?: string | null; targetBusinessId: string },
    req?: any,
  ): Promise<void> {
    if (
      user.role === UserRole.SUPERADMIN ||
      user.role === UserRole.REPARTIDOR ||
      user.role === UserRole.PREVENTISTA
    ) {
      return;
    }

    const headers = req?.headers || {};
    const deviceIdRaw = headers['x-device-id'] || headers['X-Device-Id'];
    const deviceId = deviceIdRaw ? String(deviceIdRaw).trim() : null;
    if (!deviceId) {
      return;
    }

    const ipAddress = req?.ip || req?.connection?.remoteAddress || undefined;
    const businessIdsToCheck = Array.from(
      new Set([user.primaryBusinessId, user.targetBusinessId].filter((id): id is string => Boolean(id))),
    );
    if (businessIdsToCheck.length === 0) {
      return;
    }

    const revokedDevice = await this.prisma.posDevice.findFirst({
      where: {
        deviceId,
        businessId: { in: businessIdsToCheck },
        status: PosDeviceStatus.REVOKED,
      },
      select: { id: true, businessId: true, deviceId: true },
    });

    if (revokedDevice) {
      this.logger.warn(
        `[validateNotRevokedOnSwitch] Cambio de sucursal bloqueado por dispositivo revocado: deviceId=${deviceId}, businessId=${revokedDevice.businessId}`,
      );

      await this.auditService.record({
        businessId: revokedDevice.businessId,
        userId: user.id,
        userRole: user.role,
        action: 'DEVICE_BLOCKED_REVOKED',
        entityType: 'PosDevice',
        entityId: revokedDevice.id,
        reason: `Intento de cambio de sucursal con dispositivo revocado (deviceId: ${deviceId})`,
        ipAddress,
      });

      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'DEVICE_REVOKED',
        message: 'Este dispositivo ha sido revocado. Contactá al administrador para reactivarlo.',
      });
    }
  }

  /**
   * 332a: Garantiza que la computadora de escritorio tenga serie propia de comprobantes (C1, C2, ...)
   * por orden de registro dentro del negocio.
   */
  async ensureDesktopSeriesPrefix(
    businessId: string,
    deviceDbId: string,
  ): Promise<{ offlineSeriesPrefix: string; offlineInvoiceCounter: number }> {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${businessId}:device_series`}))`;

      const target = await tx.posDevice.findFirst({
        where: { id: deviceDbId, businessId },
        select: {
          id: true,
          category: true,
          offlineSeriesPrefix: true,
          offlineInvoiceCounter: true,
        },
      });
      if (!target) {
        throw new NotFoundException('Dispositivo no encontrado');
      }

      if (target.offlineSeriesPrefix) {
        return {
          offlineSeriesPrefix: target.offlineSeriesPrefix,
          offlineInvoiceCounter: Math.max(1, Number(target.offlineInvoiceCounter || 1)),
        };
      }

      const desktopDevices = await tx.posDevice.findMany({
        where: { businessId, category: 'DESKTOP' },
        orderBy: [{ firstSeenAt: 'asc' }, { createdAt: 'asc' }],
        select: {
          id: true,
          offlineSeriesPrefix: true,
          offlineInvoiceCounter: true,
        },
      });

      const used = new Set<string>();
      for (const d of desktopDevices) {
        if (d.offlineSeriesPrefix) {
          used.add(d.offlineSeriesPrefix.trim().toUpperCase());
        }
      }

      let nextNum = 1;
      let targetPrefix = '';
      let targetCounter = Math.max(1, Number(target.offlineInvoiceCounter || 1));

      for (const d of desktopDevices) {
        if (d.offlineSeriesPrefix) continue;
        while (used.has(`C${nextNum}`)) {
          nextNum += 1;
        }
        const assigned = `C${nextNum}`;
        used.add(assigned);
        const counter = Math.max(1, Number(d.offlineInvoiceCounter || 1));

        await tx.posDevice.update({
          where: { id: d.id },
          data: {
            offlineSeriesPrefix: assigned,
            offlineInvoiceCounter: counter,
          },
        });

        if (d.id === target.id) {
          targetPrefix = assigned;
          targetCounter = counter;
        }
      }

      if (!targetPrefix) {
        while (used.has(`C${nextNum}`)) {
          nextNum += 1;
        }
        targetPrefix = `C${nextNum}`;
        await tx.posDevice.update({
          where: { id: target.id },
          data: {
            offlineSeriesPrefix: targetPrefix,
            offlineInvoiceCounter: targetCounter,
          },
        });
      }

      return {
        offlineSeriesPrefix: targetPrefix,
        offlineInvoiceCounter: targetCounter,
      };
    });
  }

  /**
   * 341g: Garantiza una serie offline propia (V1, V2, ...) para un equipo registrado
   * en otra sucursal del grupo cuando opera en `businessId`, sin crear fila en `pos_devices`
   * ni consumir cupo de equipos. Usa el mismo advisory lock de serie del negocio destino.
   */
  async ensureVisitorBranchSeries(
    businessId: string,
    deviceId: string,
    homeBusinessId: string,
    actor: JwtPayload,
  ): Promise<{
    id: string;
    offlineSeriesPrefix: string;
    offlineInvoiceCounter: number;
  }> {
    const res = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${businessId}:device_series`}))`;

      const existing = await tx.posDeviceBranchSeries.findUnique({
        where: {
          businessId_deviceId: {
            businessId,
            deviceId,
          },
        },
      });

      if (existing) {
        const maxSeqRow = await tx.sale.aggregate({
          where: {
            businessId,
            offlineSeriesPrefix: existing.offlineSeriesPrefix,
          },
          _max: { offlineInvoiceSeq: true },
        });
        const nextCounter = Math.max(
          1,
          Number(existing.offlineInvoiceCounter || 1),
          Number(maxSeqRow._max.offlineInvoiceSeq || 0) + 1,
        );
        if (
          nextCounter !== existing.offlineInvoiceCounter ||
          existing.homeBusinessId !== homeBusinessId
        ) {
          await tx.posDeviceBranchSeries.update({
            where: { id: existing.id },
            data: {
              offlineInvoiceCounter: nextCounter,
              homeBusinessId,
            },
          });
        }
        return {
          id: existing.id,
          offlineSeriesPrefix: existing.offlineSeriesPrefix,
          offlineInvoiceCounter: nextCounter,
          created: false,
        };
      }

      const [localPrefixes, visitorPrefixes] = await Promise.all([
        tx.posDevice.findMany({
          where: { businessId, offlineSeriesPrefix: { not: null } },
          select: { offlineSeriesPrefix: true },
        }),
        tx.posDeviceBranchSeries.findMany({
          where: { businessId },
          select: { offlineSeriesPrefix: true },
        }),
      ]);

      const used = new Set<string>();
      for (const row of localPrefixes) {
        if (row.offlineSeriesPrefix) {
          used.add(row.offlineSeriesPrefix.trim().toUpperCase());
        }
      }
      for (const row of visitorPrefixes) {
        if (row.offlineSeriesPrefix) {
          used.add(row.offlineSeriesPrefix.trim().toUpperCase());
        }
      }

      let nextNum = 1;
      while (used.has(`V${nextNum}`)) {
        nextNum += 1;
      }
      const assigned = `V${nextNum}`;

      const maxSeqRow = await tx.sale.aggregate({
        where: { businessId, offlineSeriesPrefix: assigned },
        _max: { offlineInvoiceSeq: true },
      });
      const initialCounter = Math.max(1, Number(maxSeqRow._max.offlineInvoiceSeq || 0) + 1);

      const created = await tx.posDeviceBranchSeries.create({
        data: {
          businessId,
          deviceId,
          homeBusinessId,
          offlineSeriesPrefix: assigned,
          offlineInvoiceCounter: initialCounter,
        },
      });

      return {
        id: created.id,
        offlineSeriesPrefix: created.offlineSeriesPrefix,
        offlineInvoiceCounter: created.offlineInvoiceCounter,
        created: true,
      };
    });

    if (res.created) {
      await this.auditService.record({
        businessId,
        userId: actor.sub,
        userRole: actor.role,
        action: 'VISITOR_DEVICE_SERIES_ASSIGNED',
        entityType: 'PosDeviceBranchSeries',
        entityId: res.id,
        terminalId: deviceId,
        after: {
          deviceId,
          homeBusinessId,
          targetBusinessId: businessId,
          offlineSeriesPrefix: res.offlineSeriesPrefix,
          offlineInvoiceCounter: res.offlineInvoiceCounter,
        },
        reason: `Serie visitante ${res.offlineSeriesPrefix} asignada para equipo registrado en otra sucursal del grupo`,
      });
    }

    return {
      id: res.id,
      offlineSeriesPrefix: res.offlineSeriesPrefix,
      offlineInvoiceCounter: res.offlineInvoiceCounter,
    };
  }

  /**
   * 341g: Resuelve y valida un equipo DESKTOP para sync/operaciones offline en `businessId`.
   * - Si está en `pos_devices` de `businessId`: flujo habitual (serie C...).
   * - Si no está en `pos_devices` de `businessId`: se acepta solo si existe su fila en
   *   `pos_device_branch_series` para `businessId`, sigue activo (y no revocado en ninguna
   *   sucursal del grupo) en su `homeBusinessId`, ambas sucursales siguen en el mismo grupo
   *   y la sesión tiene acceso válido a `businessId`.
   */
  async resolveOfflineSyncDevice(
    businessId: string,
    actor: JwtPayload,
    rawDeviceId: string,
    rawDeviceSecret?: string,
  ): Promise<{
    device: {
      id: string;
      businessId: string;
      deviceId: string;
      name: string;
      status: PosDeviceStatus;
      secretHash: string | null;
    };
    isVisitor: boolean;
    branchSeriesId: string | null;
    offlineSeriesPrefix: string;
    offlineInvoiceCounter: number;
  }> {
    const cleanDeviceId = (rawDeviceId || '').trim();
    if (!cleanDeviceId) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'DEVICE_ID_REQUIRED',
        message: 'Se requiere identificar la computadora para sincronizar.',
      });
    }

    const businessInfo = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true, isActive: true, organizationId: true },
    });

    if (!businessInfo || !(await this.canActorAccessBusiness(actor, businessInfo))) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'BRANCH_ACCESS_DENIED',
        message: 'No tenés acceso a esta sucursal.',
      });
    }

    // Un equipo revocado en cualquier sucursal del grupo queda bloqueado
    if (businessInfo.organizationId) {
      const revokedInOrg = await this.prisma.posDevice.findFirst({
        where: {
          deviceId: cleanDeviceId,
          status: PosDeviceStatus.REVOKED,
          business: { organizationId: businessInfo.organizationId },
        },
        select: { id: true },
      });
      if (revokedInOrg) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'DEVICE_REVOKED',
          message: 'Este dispositivo ha sido revocado. Contactá al administrador para reactivarlo.',
        });
      }
    }

    const localDevice = await this.prisma.posDevice.findUnique({
      where: {
        businessId_deviceId: {
          businessId,
          deviceId: cleanDeviceId,
        },
      },
    });

    const cleanSecret = (rawDeviceSecret || '').trim();

    if (localDevice) {
      if (localDevice.category !== 'DESKTOP') {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'DEVICE_NOT_REGISTERED',
          message: 'Esta computadora no está registrada en este negocio.',
        });
      }
      if (localDevice.status !== PosDeviceStatus.ACTIVE) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'DEVICE_REVOKED',
          message: 'Este dispositivo ha sido revocado. Contactá al administrador para reactivarlo.',
        });
      }
      if (cleanSecret && localDevice.secretHash) {
        const providedHash = hashDeviceSecret(cleanSecret);
        if (!timingSafeHexEqual(providedHash, localDevice.secretHash)) {
          throw new ForbiddenException({
            statusCode: 403,
            error: 'Forbidden',
            code: 'INVALID_DEVICE_SECRET',
            message: 'Las credenciales de esta computadora no son válidas.',
          });
        }
      }

      const series = await this.ensureDesktopSeriesPrefix(businessId, localDevice.id);
      return {
        device: localDevice,
        isVisitor: false,
        branchSeriesId: null,
        offlineSeriesPrefix: series.offlineSeriesPrefix,
        offlineInvoiceCounter: series.offlineInvoiceCounter,
      };
    }

    // Equipo visitante: exige fila en pos_device_branch_series + mismo grupo + equipo activo en homeBusinessId
    if (!businessInfo.organizationId) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'DEVICE_NOT_REGISTERED',
        message: 'Esta computadora no está registrada en este negocio.',
      });
    }

    const branchSeries = await this.prisma.posDeviceBranchSeries.findUnique({
      where: {
        businessId_deviceId: {
          businessId,
          deviceId: cleanDeviceId,
        },
      },
    });

    if (!branchSeries) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'DEVICE_NOT_REGISTERED',
        message: 'Esta computadora no está registrada en este negocio.',
      });
    }

    const homeBusiness = await this.prisma.business.findUnique({
      where: { id: branchSeries.homeBusinessId },
      select: { id: true, isActive: true, organizationId: true },
    });

    if (
      !homeBusiness ||
      !homeBusiness.organizationId ||
      homeBusiness.organizationId !== businessInfo.organizationId
    ) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'DEVICE_NOT_REGISTERED',
        message: 'Esta computadora no está registrada en este negocio.',
      });
    }

    const homeDevice = await this.prisma.posDevice.findUnique({
      where: {
        businessId_deviceId: {
          businessId: branchSeries.homeBusinessId,
          deviceId: cleanDeviceId,
        },
      },
    });

    if (!homeDevice || homeDevice.category !== 'DESKTOP') {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'DEVICE_NOT_REGISTERED',
        message: 'Esta computadora no está registrada en este negocio.',
      });
    }

    if (homeDevice.status !== PosDeviceStatus.ACTIVE) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'DEVICE_REVOKED',
        message: 'Este dispositivo ha sido revocado. Contactá al administrador para reactivarlo.',
      });
    }

    if (cleanSecret && homeDevice.secretHash) {
      const providedHash = hashDeviceSecret(cleanSecret);
      if (!timingSafeHexEqual(providedHash, homeDevice.secretHash)) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'INVALID_DEVICE_SECRET',
          message: 'Las credenciales de esta computadora no son válidas.',
        });
      }
    }

    return {
      device: homeDevice,
      isVisitor: true,
      branchSeriesId: branchSeries.id,
      offlineSeriesPrefix: branchSeries.offlineSeriesPrefix,
      offlineInvoiceCounter: Math.max(1, Number(branchSeries.offlineInvoiceCounter || 1)),
    };
  }

  async getBusinessDevices(businessId: string) {
    const devices = await this.prisma.posDevice.findMany({
      where: { businessId, archivedAt: null },
      orderBy: [{ lastSeenAt: 'desc' }, { createdAt: 'desc' }],
    });
    return devices.map(({ secretHash, ...d }) => d);
  }

  async updateDevice(
    businessId: string,
    deviceIdOrId: string,
    dto: UpdateDeviceDto,
    actorUser?: JwtPayload,
  ) {
    const device = await this.prisma.posDevice.findFirst({
      where: {
        businessId,
        OR: [{ id: deviceIdOrId }, { deviceId: deviceIdOrId }],
      },
    });

    if (!device) {
      throw new NotFoundException('Dispositivo no encontrado');
    }

    const isRevokingMobile =
      device.category === 'MOBILE' && dto.status === PosDeviceStatus.REVOKED;

    let normalizedSeriesPrefix: string | undefined;
    if (dto.offlineSeriesPrefix !== undefined) {
      const cleaned = normalizeSeriesPrefix(dto.offlineSeriesPrefix);
      if (!cleaned) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          code: 'INVALID_SERIES_PREFIX',
          message: 'La serie de comprobantes debe tener entre 1 y 12 letras o números (por ejemplo, C1 o CAJA1).',
        });
      }
      const [existingPrefix, existingVisitorPrefix] = await Promise.all([
        this.prisma.posDevice.findFirst({
          where: {
            businessId,
            id: { not: device.id },
            offlineSeriesPrefix: cleaned,
          },
          select: { id: true, name: true },
        }),
        this.prisma.posDeviceBranchSeries.findFirst({
          where: {
            businessId,
            offlineSeriesPrefix: cleaned,
          },
          select: { id: true },
        }),
      ]);
      if (existingPrefix || existingVisitorPrefix) {
        throw new ConflictException({
          statusCode: 409,
          error: 'Conflict',
          code: 'SERIES_PREFIX_TAKEN',
          message: `Otra computadora del negocio ya usa la serie "${cleaned}".`,
        });
      }
      normalizedSeriesPrefix = cleaned;
    }

    const updated = await this.prisma.posDevice.update({
      where: { id: device.id },
      data: {
        ...(dto.status !== undefined && { status: dto.status }),
        ...(dto.name !== undefined && { name: dto.name.trim() }),
        ...(normalizedSeriesPrefix !== undefined && {
          offlineSeriesPrefix: normalizedSeriesPrefix,
        }),
        ...(isRevokingMobile && { secretHash: null }),
        ...(dto.status === PosDeviceStatus.ACTIVE && { archivedAt: null }),
      },
    });

    if (dto.status === PosDeviceStatus.REVOKED) {
      try {
        void Promise.resolve()
          .then(async () => {
            try {
              if (device.category === 'MOBILE') {
                await this.pushService.send({
                  businessId,
                  deviceId: device.deviceId,
                  allowRevokedDevice: true,
                  category: PushCategory.CUENTA_DISPOSITIVO,
                  title: 'Dispositivo revocado',
                  body: 'Este equipo fue desconectado de tu negocio. Contactá al encargado.',
                  data: {
                    category: PushCategory.CUENTA_DISPOSITIVO,
                    screen: 'device_revoked',
                    id: device.id,
                  },
                  dedupeKey: `device_revoked:${device.id}:${Math.floor(Date.now() / 60000)}`,
                });
              }
              await this.pushService.deactivateTokensByDevice(businessId, device.deviceId);
            } catch (err: any) {
              try {
                this.logger.warn(
                  `[updateDevice] No se pudo notificar/desactivar tokens push del dispositivo ${device.deviceId}: ${err?.message || 'desconocido'}`,
                );
              } catch {}
            }
          })
          .catch(() => {});
      } catch (err: any) {
        this.logger.warn(
          `[updateDevice] No se pudieron desactivar tokens push del dispositivo ${device.deviceId}: ${err?.message || 'desconocido'}`,
        );
      }
    }

    let action = 'DEVICE_UPDATED';
    if (dto.status && dto.status !== device.status) {
      action = dto.status === PosDeviceStatus.REVOKED ? 'DEVICE_REVOKED' : 'DEVICE_ACTIVATED';
    }

    await this.auditService.record({
      businessId,
      userId: actorUser?.sub || 'system',
      userRole: actorUser?.role || 'SUPERADMIN',
      action,
      entityType: 'PosDevice',
      entityId: device.id,
      before: {
        status: device.status,
        name: device.name,
        offlineSeriesPrefix: device.offlineSeriesPrefix,
      },
      after: {
        status: updated.status,
        name: updated.name,
        offlineSeriesPrefix: updated.offlineSeriesPrefix,
      },
    });

    this.logger.log(
      `[updateDevice] Dispositivo ${device.id} (${device.deviceId}) actualizado: status=${updated.status}, name="${updated.name}" por ${actorUser?.sub || 'system'}`,
    );

    const { secretHash, ...safe } = updated;
    return safe;
  }

  /**
   * 297a - Archivar equipo revocado (solo SUPERADMIN).
   * Solo para equipos con estado REVOKED. Si está activo -> 409 DEVICE_NOT_REVOKED.
   * Idempotente.
   */
  async archiveDevice(id: string, actorUser?: JwtPayload) {
    const device = await this.prisma.posDevice.findUnique({
      where: { id },
    });

    if (!device) {
      throw new NotFoundException('Dispositivo no encontrado');
    }

    if (device.status !== PosDeviceStatus.REVOKED) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'DEVICE_NOT_REVOKED',
        message: 'Revocá el equipo antes de archivarlo.',
      });
    }

    const updated = await this.prisma.posDevice.update({
      where: { id: device.id },
      data: {
        archivedAt: device.archivedAt || new Date(),
      },
    });

    await this.auditService.record({
      businessId: device.businessId,
      userId: actorUser?.sub || 'system-superadmin',
      userRole: actorUser?.role || 'SUPERADMIN',
      action: 'DEVICE_ARCHIVED',
      entityType: 'PosDevice',
      entityId: device.id,
      before: { archivedAt: device.archivedAt },
      after: { archivedAt: updated.archivedAt },
    });

    this.logger.log(
      `[archiveDevice] Dispositivo ${device.id} (${device.deviceId}) archivado en ${updated.archivedAt}`,
    );

    const { secretHash, ...safe } = updated;
    return safe;
  }

  /**
   * 297a - Desarchivar equipo (solo SUPERADMIN).
   * Vuelve a dejarlo visible con status REVOKED y archivedAt = null.
   * Idempotente.
   */
  async unarchiveDevice(id: string, actorUser?: JwtPayload) {
    const device = await this.prisma.posDevice.findUnique({
      where: { id },
    });

    if (!device) {
      throw new NotFoundException('Dispositivo no encontrado');
    }

    const updated = await this.prisma.posDevice.update({
      where: { id: device.id },
      data: {
        archivedAt: null,
      },
    });

    await this.auditService.record({
      businessId: device.businessId,
      userId: actorUser?.sub || 'system-superadmin',
      userRole: actorUser?.role || 'SUPERADMIN',
      action: 'DEVICE_UNARCHIVED',
      entityType: 'PosDevice',
      entityId: device.id,
      before: { archivedAt: device.archivedAt },
      after: { archivedAt: null },
    });

    this.logger.log(
      `[unarchiveDevice] Dispositivo ${device.id} (${device.deviceId}) desarchivado`,
    );

    const { secretHash, ...safe } = updated;
    return safe;
  }

  async updatePosSubscription(
    businessId: string,
    dto: UpdatePosSubscriptionDto,
    actorUser?: JwtPayload,
  ) {
    const sub = await this.prisma.businessProductSubscription.findUnique({
      where: {
        businessId_productType: {
          businessId,
          productType: BusinessProductType.POS,
        },
      },
    });

    if (!sub) {
      throw new NotFoundException('Suscripción POS no encontrada para este negocio');
    }

    const updated = await this.prisma.businessProductSubscription.update({
      where: { id: sub.id },
      data: {
        ...(dto.maxDevices !== undefined && { maxDevices: dto.maxDevices }),
        ...(dto.webBillingEnabled !== undefined && { webBillingEnabled: dto.webBillingEnabled }),
        ...(dto.maxWebDevices !== undefined && { maxWebDevices: dto.maxWebDevices }),
        ...(dto.maxMobileDevices !== undefined && { maxMobileDevices: dto.maxMobileDevices }),
      },
    });

    await this.auditService.record({
      businessId,
      userId: actorUser?.sub || 'system',
      userRole: actorUser?.role || 'SUPERADMIN',
      action: 'DEVICE_LIMIT_CHANGED',
      entityType: 'BusinessProductSubscription',
      entityId: sub.id,
      before: { maxDevices: sub.maxDevices, webBillingEnabled: sub.webBillingEnabled, maxWebDevices: sub.maxWebDevices },
      after: { maxDevices: updated.maxDevices, webBillingEnabled: updated.webBillingEnabled, maxWebDevices: updated.maxWebDevices },
    });

    this.logger.log(
      `[updatePosSubscription] Límite maxDevices de businessId=${businessId} cambiado de ${sub.maxDevices} a ${updated.maxDevices} por ${actorUser?.sub || 'system'}`,
    );

    return updated;
  }

  /**
   * 165a - Registro de dispositivo web (roles CAJERO, ENCARGADO, SUPERADMIN).
   */
  async registerWebDevice(
    dto: RegisterWebDeviceDto,
    businessId: string,
    user: { id: string; email: string; role: UserRole },
    req?: any,
  ): Promise<{ success: boolean; device: any; secret?: string }> {
    const posSub = await this.prisma.businessProductSubscription.findUnique({
      where: {
        businessId_productType: {
          businessId,
          productType: BusinessProductType.POS,
        },
      },
    });

    if (!posSub || posSub.status !== BusinessProductStatus.ACTIVE || !posSub.webBillingEnabled) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'WEB_BILLING_DISABLED',
        message: 'La facturación web no está habilitada para este negocio',
      });
    }

    const headers = req?.headers || {};
    const secretHeader = headers['x-device-secret'] || headers['X-Device-Secret'];
    const ipAddress = req?.ip || req?.connection?.remoteAddress || undefined;
    const userAgent = dto.userAgent || headers['user-agent'] || undefined;

    const existingDevice = await this.prisma.posDevice.findUnique({
      where: {
        businessId_deviceId: {
          businessId,
          deviceId: dto.deviceId,
        },
      },
    });

    if (existingDevice) {
      if (existingDevice.status === PosDeviceStatus.REVOKED) {
        this.logger.warn(`[registerWebDevice] Dispositivo web revocado: ${dto.deviceId} en businessId=${businessId}`);
        await this.auditService.record({
          businessId,
          userId: user.id,
          userRole: user.role,
          action: 'WEB_DEVICE_BLOCKED_REVOKED',
          entityType: 'PosDevice',
          entityId: existingDevice.id,
          reason: `Intento de registro con dispositivo web revocado (${dto.deviceId})`,
          ipAddress,
        });

        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'DEVICE_REVOKED',
          message: 'Este dispositivo ha sido revocado. Contacta al administrador para reactivarlo.',
        });
      }

      // Dispositivo existente ACTIVE: exigir el secreto
      if (!secretHeader) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'DEVICE_INVALID',
          message: 'Secreto del dispositivo requerido para actualizar dispositivo existente',
        });
      }

      const providedHash = crypto.createHash('sha256').update(String(secretHeader).trim()).digest('hex');
      if (!existingDevice.secretHash || providedHash !== existingDevice.secretHash) {
        this.logger.warn(`[registerWebDevice] Secreto incorrecto para deviceId: ${dto.deviceId}`);
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'DEVICE_INVALID',
          message: 'El secreto del dispositivo es inválido o no coincide',
        });
      }

      // Si coincide: actualizar lastSeenAt, userAgent, ipAddress y userId (sin gastar un lugar nuevo)
      const updated = await this.prisma.posDevice.update({
        where: { id: existingDevice.id },
        data: {
          lastSeenAt: new Date(),
          userId: user.id,
          lastUserId: user.id,
          category: 'WEB',
          ...(dto.name && { name: dto.name.trim() }),
          ...(userAgent && { userAgent }),
          ...(ipAddress && { ipAddress }),
        },
      });

      await this.auditService.record({
        businessId,
        userId: user.id,
        userRole: user.role,
        action: 'WEB_DEVICE_UPDATED',
        entityType: 'PosDevice',
        entityId: updated.id,
        reason: 'Dispositivo web reactivado/actualizado con secreto válido',
        ipAddress,
      });

      const { secretHash: _, ...safeDevice } = updated;
      return { success: true, device: safeDevice };
    }

    // Dispositivo nuevo: verificar límite maxWebDevices
    const activeWebDevices = await this.prisma.posDevice.count({
      where: {
        businessId,
        status: PosDeviceStatus.ACTIVE,
        category: 'WEB',
      },
    });

    if (posSub.maxWebDevices !== null && activeWebDevices >= posSub.maxWebDevices) {
      this.logger.warn(
        `[registerWebDevice] Límite de dispositivos web alcanzado para businessId=${businessId}: ${activeWebDevices}/${posSub.maxWebDevices}`,
      );

      await this.auditService.record({
        businessId,
        userId: user.id,
        userRole: user.role,
        action: 'WEB_DEVICE_LIMIT_EXCEEDED',
        entityType: 'PosDevice',
        reason: `Intento de registrar dispositivo web '${dto.deviceId}' excediendo límite (${activeWebDevices}/${posSub.maxWebDevices})`,
        before: { activeWebDevices, maxWebDevices: posSub.maxWebDevices },
        ipAddress,
      });

      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'WEB_DEVICE_LIMIT_REACHED',
        message: `Límite de dispositivos web alcanzado (${activeWebDevices}/${posSub.maxWebDevices}).`,
        maxWebDevices: posSub.maxWebDevices,
        activeWebDevices,
      });
    }

    // Generar secreto aleatorio de 256 bits y guardar solo su hash SHA-256
    const secret = crypto.randomBytes(32).toString('hex');
    const secretHash = crypto.createHash('sha256').update(secret).digest('hex');

    const newDevice = await this.prisma.posDevice.create({
      data: {
        businessId,
        deviceId: dto.deviceId,
        name: dto.name.trim(),
        category: 'WEB',
        platform: 'web',
        status: PosDeviceStatus.ACTIVE,
        userId: user.id,
        lastUserId: user.id,
        userAgent: userAgent || null,
        ipAddress: ipAddress || null,
        secretHash,
        firstSeenAt: new Date(),
        lastSeenAt: new Date(),
      },
    });

    await this.auditService.record({
      businessId,
      userId: user.id,
      userRole: user.role,
      action: 'WEB_DEVICE_REGISTERED',
      entityType: 'PosDevice',
      entityId: newDevice.id,
      after: {
        deviceId: newDevice.deviceId,
        name: newDevice.name,
        category: newDevice.category,
        status: newDevice.status,
      },
      ipAddress,
    });

    this.logger.log(
      `[registerWebDevice] Dispositivo web registrado: id=${newDevice.id} deviceId=${dto.deviceId} en businessId=${businessId}`,
    );

    const { secretHash: _, ...safeDevice } = newDevice;
    return { success: true, device: safeDevice, secret };
  }

  /**
   * 165a - Listar dispositivos web del negocio (solo ENCARGADO y SUPERADMIN).
   */
  async getWebDevices(businessId: string) {
    const devices = await this.prisma.posDevice.findMany({
      where: {
        businessId,
        category: 'WEB',
        archivedAt: null,
      },
      orderBy: [{ lastSeenAt: 'desc' }, { createdAt: 'desc' }],
    });

    const userIds = Array.from(new Set(devices.map((d) => d.userId).filter(Boolean))) as string[];
    const users = userIds.length > 0 ? await this.prisma.user.findMany({
      where: { id: { in: userIds } },
      select: { id: true, name: true, email: true },
    }) : [];
    const userMap = new Map(users.map((u) => [u.id, u]));

    return devices.map(({ secretHash, ...d }) => ({
      ...d,
      user: d.userId ? userMap.get(d.userId) || null : null,
    }));
  }

  /**
   * 165a - Revocar dispositivo web (solo ENCARGADO y SUPERADMIN).
   */
  async revokeWebDevice(
    businessId: string,
    deviceIdOrId: string,
    actorUser?: JwtPayload,
    ipAddress?: string,
  ) {
    const device = await this.prisma.posDevice.findFirst({
      where: {
        businessId,
        category: 'WEB',
        OR: [{ id: deviceIdOrId }, { deviceId: deviceIdOrId }],
      },
    });

    if (!device) {
      throw new NotFoundException('Dispositivo web no encontrado');
    }

    const updated = await this.prisma.posDevice.update({
      where: { id: device.id },
      data: { status: PosDeviceStatus.REVOKED },
    });

    await this.auditService.record({
      businessId,
      userId: actorUser?.sub || 'system',
      userRole: actorUser?.role || 'ENCARGADO',
      action: 'WEB_DEVICE_REVOKED',
      entityType: 'PosDevice',
      entityId: device.id,
      before: { status: device.status },
      after: { status: updated.status },
      ipAddress,
    });

    this.logger.log(
      `[revokeWebDevice] Dispositivo web ${device.id} (${device.deviceId}) revocado por ${actorUser?.sub || 'system'}`,
    );

    const { secretHash, ...safe } = updated;
    return safe;
  }

  /**
   * 165a - Estado de facturación web para UI.
   */
  async getWebBillingStatus(businessId: string, userId: string) {
    const posSub = await this.prisma.businessProductSubscription.findUnique({
      where: {
        businessId_productType: {
          businessId,
          productType: BusinessProductType.POS,
        },
      },
    });

    const enabled = !!(posSub && posSub.status === BusinessProductStatus.ACTIVE && posSub.webBillingEnabled);
    const maxWebDevices = posSub?.maxWebDevices ?? null;

    const activeWebDevices = await this.prisma.posDevice.count({
      where: {
        businessId,
        category: 'WEB',
        status: PosDeviceStatus.ACTIVE,
      },
    });

    const openShift = await this.prisma.cashRegister.findFirst({
      where: { businessId, cashierId: userId, status: 'OPEN' },
    }) || await this.prisma.cashRegister.findFirst({
      where: { businessId, status: 'OPEN' },
    });

    const webAdminEnabled = (posSub as any)?.webAdminEnabled ?? true;

    return {
      webAdminEnabled,
      enabled,
      maxWebDevices,
      activeWebDevices,
      hasOpenShift: !!openShift,
    };
  }

  private pairFailedAttempts = new Map<string, { count: number; resetAt: number }>();

  private checkPairRateLimit(keys: string[]) {
    const now = Date.now();
    for (const key of keys) {
      if (!key) continue;
      const record = this.pairFailedAttempts.get(key);
      if (record && record.resetAt > now) {
        if (record.count >= 5) {
          throw new HttpException(
            {
              statusCode: HttpStatus.TOO_MANY_REQUESTS,
              error: 'Too Many Requests',
              code: 'TOO_MANY_ATTEMPTS',
              message:
                'Demasiados intentos fallidos de vinculación. Esperá 10 minutos para reintentar.',
            },
            HttpStatus.TOO_MANY_REQUESTS,
          );
        }
      }
    }
  }

  private recordPairFailure(keys: string[]) {
    const now = Date.now();
    for (const key of keys) {
      if (!key) continue;
      const record = this.pairFailedAttempts.get(key);
      if (!record || record.resetAt <= now) {
        this.pairFailedAttempts.set(key, { count: 1, resetAt: now + 10 * 60 * 1000 });
      } else {
        record.count += 1;
      }
    }
  }

  private clearPairFailures(keys: string[]) {
    for (const key of keys) {
      if (key) this.pairFailedAttempts.delete(key);
    }
  }

  /**
   * 277a - Genera un código de vinculación para app móvil (8 caracteres).
   * Solo ENCARGADO y SUPERADMIN.
   * Vence a los 10 minutos. Anula los anteriores sin usar de este negocio.
   */
  async createMobilePairingCode(businessId: string, userId: string) {
    const posSub = await this.prisma.businessProductSubscription.findUnique({
      where: {
        businessId_productType: {
          businessId,
          productType: BusinessProductType.POS,
        },
      },
    });

    const maxMobileDevices = (posSub as any)?.maxMobileDevices ?? 0;
    if (
      !posSub ||
      posSub.status !== BusinessProductStatus.ACTIVE ||
      maxMobileDevices <= 0
    ) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'MOBILE_APP_NOT_ENABLED',
        message: 'La app móvil no está activa para este negocio. Contactá a NEXOL.',
      });
    }

    const activeMobileDevices = await this.prisma.posDevice.count({
      where: {
        businessId,
        category: 'MOBILE',
        status: PosDeviceStatus.ACTIVE,
      },
    });

    if (activeMobileDevices >= maxMobileDevices) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'MOBILE_DEVICE_LIMIT',
        message: `Límite de teléfonos alcanzado (${activeMobileDevices}/${maxMobileDevices}). Pedile al encargado que libere un equipo o contactá a NEXOL para ampliar el cupo.`,
        maxMobileDevices,
        activeMobileDevices,
      });
    }

    // Anular códigos anteriores sin usar de este negocio
    await (this.prisma as any).posMobilePairingCode.updateMany({
      where: {
        businessId,
        isUsed: false,
      },
      data: {
        isUsed: true,
      },
    });

    // 8 caracteres: números y letras mayúsculas sin caracteres ambiguos (0/O, 1/I)
    const CHARSET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
    let code = '';
    for (let i = 0; i < 8; i++) {
      code += CHARSET[crypto.randomInt(0, CHARSET.length)];
    }

    const codeHash = crypto.createHash('sha256').update(code).digest('hex');
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000); // 10 minutos

    await (this.prisma as any).posMobilePairingCode.create({
      data: {
        businessId,
        codeHash,
        expiresAt,
        createdBy: userId,
        isUsed: false,
      },
    });

    await this.auditService.record({
      businessId,
      userId,
      userRole: 'ENCARGADO',
      action: 'MOBILE_PAIRING_CODE_GENERATED',
      entityType: 'PosMobilePairingCode',
      reason: 'Código de vinculación generado para app móvil',
    });

    return { code, expiresAt };
  }

  /**
   * 277a - Vinculación de teléfono con código (sin sesión previa).
   * Valida código, cupo, registra/reactiva teléfono y genera secreto del teléfono.
   * Idempotente por deviceId + businessId.
   */
  async pairMobileDevice(dto: PairMobileDeviceDto, ipAddress?: string) {
    const cleanDeviceId = (dto.deviceId || '').trim();
    const cleanCode = (dto.code || '').trim().toUpperCase();
    const cleanName = (dto.deviceName || '').trim() || 'Móvil POS';
    const cleanPlatform = (dto.platform || '').trim().toLowerCase() || 'mobile-android';

    const limiterKeys: string[] = [];
    if (ipAddress) limiterKeys.push(`pair:ip:${ipAddress}`);
    if (cleanDeviceId) limiterKeys.push(`pair:device:${cleanDeviceId}`);

    this.checkPairRateLimit(limiterKeys);

    if (!cleanCode || !cleanDeviceId) {
      this.recordPairFailure(limiterKeys);
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'PAIRING_CODE_INVALID',
        message: 'El código no es válido o ya venció. Pedile uno nuevo al encargado.',
      });
    }

    const codeHash = crypto.createHash('sha256').update(cleanCode).digest('hex');

    const pairingRecord = await (this.prisma as any).posMobilePairingCode.findFirst({
      where: {
        codeHash,
        isUsed: false,
        expiresAt: { gt: new Date() },
      },
    });

    if (!pairingRecord) {
      this.recordPairFailure(limiterKeys);
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'PAIRING_CODE_INVALID',
        message: 'El código no es válido o ya venció. Pedile uno nuevo al encargado.',
      });
    }

    const businessId = pairingRecord.businessId;

    const result = await this.prisma.$transaction(
      async (tx: any) => {
        // 1. Marcar código como usado atómicamente
        const updatedCode = await tx.posMobilePairingCode.updateMany({
          where: {
            id: pairingRecord.id,
            isUsed: false,
            expiresAt: { gt: new Date() },
          },
          data: {
            isUsed: true,
            usedAt: new Date(),
            usedByDeviceId: cleanDeviceId,
          },
        });

        if (updatedCode.count === 0) {
          throw new BadRequestException({
            statusCode: 400,
            error: 'Bad Request',
            code: 'PAIRING_CODE_INVALID',
            message: 'El código no es válido o ya venció. Pedile uno nuevo al encargado.',
          });
        }

        // 2. Validar suscripción POS y cupo móvil
        const posSub = await tx.businessProductSubscription.findUnique({
          where: {
            businessId_productType: {
              businessId,
              productType: BusinessProductType.POS,
            },
          },
        });

        const maxMobile = (posSub as any)?.maxMobileDevices ?? 0;
        if (
          !posSub ||
          posSub.status !== BusinessProductStatus.ACTIVE ||
          maxMobile <= 0
        ) {
          throw new ForbiddenException({
            statusCode: 403,
            error: 'Forbidden',
            code: 'MOBILE_APP_NOT_ENABLED',
            message: 'La app móvil no está activa para este negocio. Contactá a NEXOL.',
          });
        }

        // 3. Verificar si el teléfono ya está registrado y activo en este negocio
        const existingDevice = await tx.posDevice.findUnique({
          where: {
            businessId_deviceId: {
              businessId,
              deviceId: cleanDeviceId,
            },
          },
        });

        const isCurrentlyActiveMobile =
          existingDevice &&
          existingDevice.category === 'MOBILE' &&
          existingDevice.status === PosDeviceStatus.ACTIVE;

        if (!isCurrentlyActiveMobile) {
          const activeMobileDevices = await tx.posDevice.count({
            where: {
              businessId,
              category: 'MOBILE',
              status: PosDeviceStatus.ACTIVE,
            },
          });

          if (activeMobileDevices >= maxMobile) {
            throw new ForbiddenException({
              statusCode: 403,
              error: 'Forbidden',
              code: 'MOBILE_DEVICE_LIMIT',
              message: `Límite de teléfonos alcanzado (${activeMobileDevices}/${maxMobile}). Pedile al encargado que libere un equipo o contactá a NEXOL para ampliar el cupo.`,
            });
          }
        }

        // 4. Generar secreto de 256 bits y guardar solo su hash SHA-256
        const deviceSecret = crypto.randomBytes(32).toString('hex');
        const secretHash = crypto.createHash('sha256').update(deviceSecret).digest('hex');

        // 5. Upsert atómico del dispositivo móvil
        const device = await tx.posDevice.upsert({
          where: {
            businessId_deviceId: {
              businessId,
              deviceId: cleanDeviceId,
            },
          },
          update: {
            name: cleanName,
            category: 'MOBILE',
            platform: cleanPlatform,
            status: PosDeviceStatus.ACTIVE,
            secretHash,
            lastSeenAt: new Date(),
            archivedAt: null,
          },
          create: {
            businessId,
            deviceId: cleanDeviceId,
            name: cleanName,
            category: 'MOBILE',
            platform: cleanPlatform,
            status: PosDeviceStatus.ACTIVE,
            secretHash,
            firstSeenAt: new Date(),
            lastSeenAt: new Date(),
          },
        });

        const business = await tx.business.findUnique({
          where: { id: businessId },
          select: { name: true },
        });

        return {
          businessId,
          businessName: business?.name || '',
          deviceSecret,
          deviceId: device.id,
        };
      },
      { timeout: 15000 },
    );

    this.clearPairFailures(limiterKeys);

    await this.auditService.record({
      businessId,
      userId: pairingRecord.createdBy,
      userRole: 'SYSTEM',
      action: 'MOBILE_DEVICE_PAIRED',
      entityType: 'PosDevice',
      entityId: result.deviceId,
      reason: `Teléfono vinculado con código: deviceId=${cleanDeviceId}`,
      ipAddress,
    });

    return {
      businessId: result.businessId,
      businessName: result.businessName,
      deviceSecret: result.deviceSecret,
    };
  }

  /**
   * 341d: Misma regla de acceso a sucursal que AuthService.resolveBranchAccess (341a).
   */
  private async canActorAccessBusiness(
    actor: JwtPayload,
    targetBiz: { id: string; isActive: boolean; organizationId: string | null },
  ): Promise<boolean> {
    if (!targetBiz.isActive) {
      return false;
    }

    const actorUser = await this.prisma.user.findUnique({
      where: { id: actor.sub },
      select: {
        id: true,
        role: true,
        businessId: true,
        isActive: true,
        business: { select: { organizationId: true } },
      },
    });

    if (!actorUser || !actorUser.isActive) {
      return false;
    }

    if (actorUser.role === UserRole.SUPERADMIN) {
      return true;
    }

    if (targetBiz.organizationId) {
      const ownerRow = await this.prisma.organizationOwner.findUnique({
        where: {
          organizationId_userId: {
            organizationId: targetBiz.organizationId,
            userId: actorUser.id,
          },
        },
        select: { id: true },
      });
      if (ownerRow) {
        return true;
      }
    }

    if (actorUser.businessId === targetBiz.id) {
      return true;
    }

    if (
      actorUser.role === UserRole.ENCARGADO &&
      targetBiz.organizationId &&
      actorUser.business?.organizationId === targetBiz.organizationId
    ) {
      const access = await this.prisma.userBusinessAccess.findUnique({
        where: {
          userId_businessId: {
            userId: actorUser.id,
            businessId: targetBiz.id,
          },
        },
        select: { id: true },
      });
      if (access) {
        return true;
      }
    }

    return false;
  }

  /**
   * 326a / 341d — Emite el paquete firmado de credenciales offline para una computadora
   * DESKTOP registrada y activa del negocio (o de otra sucursal del mismo grupo sin consumir cupo).
   */
  async getOfflineCredentials(
    businessId: string,
    actor: JwtPayload,
    rawDeviceId?: string,
    rawDeviceSecret?: string,
  ) {
    const cleanDeviceId = (rawDeviceId || '').trim();
    if (!cleanDeviceId) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'DEVICE_ID_REQUIRED',
        message: 'Se requiere identificar la computadora para obtener credenciales sin conexión.',
      });
    }

    const businessInfo = await this.prisma.business.findUnique({
      where: { id: businessId },
      select: { id: true, name: true, isActive: true, organizationId: true },
    });

    if (!businessInfo || !(await this.canActorAccessBusiness(actor, businessInfo))) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'BRANCH_ACCESS_DENIED',
        message: 'No tenés acceso a esta sucursal.',
      });
    }

    const posSub = await this.prisma.businessProductSubscription.findUnique({
      where: {
        businessId_productType: {
          businessId,
          productType: BusinessProductType.POS,
        },
      },
      select: {
        id: true,
        status: true,
        offlineLoginEnabled: true,
        maxOfflineDays: true,
        offlineCapabilities: true,
      },
    });

    if (!posSub || posSub.status !== BusinessProductStatus.ACTIVE) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'MODULE_NOT_ENABLED',
        message: 'El módulo POS no está habilitado para este negocio.',
      });
    }

    if (posSub.offlineLoginEnabled === false) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'OFFLINE_LOGIN_DISABLED',
        message: 'El inicio de sesión sin internet está deshabilitado para este negocio.',
      });
    }

    // 341d: Si el negocio pertenece a un grupo, un equipo revocado en cualquier sucursal del grupo queda bloqueado
    if (businessInfo.organizationId) {
      const revokedInOrg = await this.prisma.posDevice.findFirst({
        where: {
          deviceId: cleanDeviceId,
          status: PosDeviceStatus.REVOKED,
          business: { organizationId: businessInfo.organizationId },
        },
        select: { id: true, businessId: true },
      });

      if (revokedInOrg) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'DEVICE_REVOKED',
          message: 'Este dispositivo ha sido revocado. Contactá al administrador para reactivarlo.',
        });
      }
    }

    const localDevice = await this.prisma.posDevice.findUnique({
      where: {
        businessId_deviceId: {
          businessId,
          deviceId: cleanDeviceId,
        },
      },
    });

    let device = localDevice;
    let isCrossBranchDevice = false;

    if (localDevice) {
      if (localDevice.category !== 'DESKTOP') {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'DEVICE_NOT_REGISTERED',
          message: 'Esta computadora no está registrada en este negocio.',
        });
      }
      if (localDevice.status !== PosDeviceStatus.ACTIVE) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'DEVICE_REVOKED',
          message: 'Este dispositivo ha sido revocado. Contactá al administrador para reactivarlo.',
        });
      }
    } else if (businessInfo.organizationId) {
      // 341d: Aceptar equipo DESKTOP activo registrado en otra sucursal del mismo grupo sin crear registro ni consumir cupo en destino
      const groupDevice = await this.prisma.posDevice.findFirst({
        where: {
          deviceId: cleanDeviceId,
          category: 'DESKTOP',
          status: PosDeviceStatus.ACTIVE,
          business: { organizationId: businessInfo.organizationId },
        },
        orderBy: [{ firstSeenAt: 'asc' }, { createdAt: 'asc' }],
      });

      if (groupDevice) {
        device = groupDevice;
        isCrossBranchDevice = true;
      }
    }

    if (!device) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'DEVICE_NOT_REGISTERED',
        message: 'Esta computadora no está registrada en este negocio.',
      });
    }

    // Validar o aprovisionar el secreto único de la computadora de escritorio
    const cleanHeaderSecret = (rawDeviceSecret || '').trim();
    let effectiveSecretHash = device.secretHash || null;
    let provisionedSecret: string | null = null;

    if (effectiveSecretHash && cleanHeaderSecret) {
      const providedHash = hashDeviceSecret(cleanHeaderSecret);
      if (!timingSafeHexEqual(providedHash, effectiveSecretHash)) {
        throw new ForbiddenException({
          statusCode: 403,
          error: 'Forbidden',
          code: 'INVALID_DEVICE_SECRET',
          message: 'Las credenciales de esta computadora no son válidas.',
        });
      }
      await this.prisma.posDevice.update({
        where: { id: device.id },
        data: { lastSeenAt: new Date(), lastUserId: actor.sub },
      });
    } else {
      const generated = generateDeviceSecret();
      effectiveSecretHash = generated.secretHash;
      provisionedSecret = generated.secret;
      await this.prisma.posDevice.update({
        where: { id: device.id },
        data: {
          secretHash: effectiveSecretHash,
          lastSeenAt: new Date(),
          lastUserId: actor.sub,
        },
      });
    }

    const desktopRoles: UserRole[] = [
      UserRole.ENCARGADO,
      UserRole.CAJERO,
      UserRole.VENDEDOR,
    ];

    const [localUsers, policies] = await Promise.all([
      this.prisma.user.findMany({
        where: {
          businessId,
          isActive: true,
          role: { in: desktopRoles },
        },
        select: {
          id: true,
          name: true,
          email: true,
          role: true,
          pinHash: true,
        },
        orderBy: [{ role: 'asc' }, { name: 'asc' }],
      }),
      this.policiesService.get(businessId),
    ]);

    // Incluir usuarios locales, dueños del grupo (rol efectivo ENCARGADO) y usuarios con acceso por user_business_access (con su rol efectivo)
    const usersById = new Map<
      string,
      { id: string; name: string; email: string; role: UserRole; pinHash: string | null }
    >();
    for (const u of localUsers) {
      usersById.set(u.id, u);
    }

    if (businessInfo.organizationId) {
      const [orgOwners, accesses] = await Promise.all([
        this.prisma.organizationOwner.findMany({
          where: {
            organizationId: businessInfo.organizationId,
            user: { isActive: true },
          },
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                role: true,
                pinHash: true,
              },
            },
          },
        }),
        this.prisma.userBusinessAccess.findMany({
          where: {
            businessId,
            user: {
              isActive: true,
              role: UserRole.ENCARGADO,
              business: { organizationId: businessInfo.organizationId },
            },
          },
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                role: true,
                pinHash: true,
              },
            },
          },
        }),
      ]);

      // Dueños del grupo siempre operan con rol efectivo ENCARGADO
      for (const owner of orgOwners) {
        if (owner.user) {
          usersById.set(owner.user.id, {
            ...owner.user,
            role: UserRole.ENCARGADO,
          });
        }
      }

      // Usuarios con acceso por user_business_access usando su rol efectivo (sin sobreescribir dueño ni usuario local)
      for (const acc of accesses) {
        if (acc.user && !usersById.has(acc.user.id)) {
          const effectiveRole = acc.role ?? acc.user.role;
          if (desktopRoles.includes(effectiveRole)) {
            usersById.set(acc.user.id, {
              ...acc.user,
              role: effectiveRole,
            });
          }
        }
      }
    }

    const allActions = Object.values(PosAction);
    const credentialUsers = await Promise.all(
      Array.from(usersById.values()).map(async (u) => {
        const permissions: Record<string, boolean> = {};
        const allowedActions: string[] = [];
        for (const action of allActions) {
          const allowed = this.permissionsService.can(u.role, action, policies);
          permissions[action] = allowed;
          if (allowed) allowedActions.push(action);
        }

        const pinVerifier = u.pinHash
          ? await deriveDevicePinVerifier({
              userPinHash: u.pinHash,
              businessId,
              deviceId: device.deviceId,
              userId: u.id,
              deviceSecretHash: effectiveSecretHash!,
            })
          : null;

        return {
          userId: u.id,
          name: u.name,
          email: u.email,
          role: u.role,
          hasPin: Boolean(pinVerifier),
          pinVerifier,
          allowedActions,
          permissions,
        };
      }),
    );

    const maxOfflineDays = Math.min(15, Math.max(1, Number(posSub.maxOfflineDays ?? 3)));
    const offlineCapabilities = normalizeOfflineCapabilities(posSub.offlineCapabilities);
    let series: { offlineSeriesPrefix: string; offlineInvoiceCounter: number };
    if (isCrossBranchDevice) {
      series = await this.ensureVisitorBranchSeries(
        businessId,
        device.deviceId,
        device.businessId,
        actor,
      );
    } else {
      series = await this.ensureDesktopSeriesPrefix(businessId, device.id);
    }
    const barcodeBlock = await this.ensureActiveBarcodeBlock(businessId, device.deviceId);
    const issuedAtDate = new Date();
    const expiresAtDate = new Date(issuedAtDate.getTime() + maxOfflineDays * 24 * 60 * 60 * 1000);
    const issuedAt = issuedAtDate.toISOString();
    const expiresAt = expiresAtDate.toISOString();

    const signedPayload = {
      version: 1,
      businessId,
      deviceId: device.deviceId,
      offlineSeriesPrefix: series.offlineSeriesPrefix,
      nextOfflineInvoiceNumber: series.offlineInvoiceCounter,
      nextOfflineInvoiceFormatted: formatOfflineInvoiceNumber(
        series.offlineSeriesPrefix,
        series.offlineInvoiceCounter,
      ),
      barcodeBlock,
      offlineCapabilities,
      issuedAt,
      expiresAt,
      maxOfflineDays,
      users: credentialUsers,
    };

    const signingSecret =
      this.configService.get<string>('OFFLINE_CREDENTIALS_SECRET') ||
      this.configService.get<string>('JWT_SECRET') ||
      'trackdeli-offline-fallback-key';
    const { signatureAlg, signature } = signOfflineCredentialsBundle(signedPayload, signingSecret);

    if (isCrossBranchDevice) {
      await this.auditService.record({
        businessId,
        userId: actor.sub,
        userRole: actor.role,
        action: 'OFFLINE_CREDENTIALS_CROSS_BRANCH',
        entityType: 'PosDevice',
        entityId: device.id,
        terminalId: device.deviceId,
        after: {
          targetBusinessId: businessId,
          deviceHomeBusinessId: device.businessId,
          organizationId: businessInfo.organizationId,
          usersCount: credentialUsers.length,
        },
        reason: 'Credenciales sin conexión entregadas a un equipo registrado en otra sucursal del mismo grupo',
      });
    }

    this.logger.log(
      `[getOfflineCredentials] Credenciales emitidas para businessId=${businessId} deviceId=${device.deviceId} crossBranch=${isCrossBranchDevice} users=${credentialUsers.length} maxOfflineDays=${maxOfflineDays}`,
    );

    return {
      ...signedPayload,
      ...(provisionedSecret ? { deviceSecret: provisionedSecret } : {}),
      signatureAlg,
      signature,
    };
  }

  private formatBarcodeBlock(row: {
    id: string;
    rangeStart: bigint;
    rangeEnd: bigint;
    nextNumber: bigint;
  }) {
    const remaining = row.rangeEnd >= row.nextNumber ? Number(row.rangeEnd - row.nextNumber + 1n) : 0;
    return {
      id: row.id,
      start: Number(row.rangeStart),
      end: Number(row.rangeEnd),
      next: Number(row.nextNumber),
      remaining,
      prefix: INTERNAL_BARCODE_PREFIX,
      format: 'EAN13_INTERNAL',
    };
  }

  /**
   * 335a: Garantiza que la computadora tenga un bloque ACTIVE de códigos de barras EAN-13 internos (prefijo 20).
   * Idempotente: si ya tiene un bloque ACTIVE con códigos disponibles, devuelve ese mismo bloque.
   * Si no tiene o ya está agotado, reserva un rango nuevo de 200 códigos coordinado con pos_barcode_sequences.
   */
  async ensureActiveBarcodeBlock(businessId: string, deviceId: string) {
    return this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${businessId}:barcode_block`}))`;

      const active = await tx.posDeviceBarcodeBlock.findFirst({
        where: { businessId, deviceId, status: 'ACTIVE' },
        orderBy: { createdAt: 'desc' },
      });

      if (active && active.nextNumber <= active.rangeEnd) {
        return this.formatBarcodeBlock(active);
      }

      if (active && active.nextNumber > active.rangeEnd) {
        await tx.posDeviceBarcodeBlock.update({
          where: { id: active.id },
          data: { status: 'EXHAUSTED' },
        });
      }

      const created = await this.allocateNewBarcodeBlockTx(tx, businessId, deviceId, null);
      return this.formatBarcodeBlock(created);
    });
  }

  /**
   * 335a: POST /pos/devices/offline-barcode-block
   * Entrega un nuevo bloque de 200 códigos EAN-13 internos para la computadora cuando le quedan pocos.
   * Idempotente por (deviceId, clientRequestId) y también si se informa currentNext con códigos suficientes.
   */
  async requestOfflineBarcodeBlock(
    businessId: string,
    actor: JwtPayload,
    rawDeviceId?: string,
    rawDeviceSecret?: string,
    body?: { currentNext?: number; clientRequestId?: string; forceNew?: boolean },
  ) {
    const cleanDeviceId = (rawDeviceId || '').trim();
    if (!cleanDeviceId) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'DEVICE_ID_REQUIRED',
        message: 'Se requiere identificar la computadora para solicitar un bloque de códigos de barras.',
      });
    }

    const posSub = await this.prisma.businessProductSubscription.findUnique({
      where: {
        businessId_productType: {
          businessId,
          productType: BusinessProductType.POS,
        },
      },
      select: { id: true, status: true },
    });

    if (!posSub || posSub.status !== BusinessProductStatus.ACTIVE) {
      throw new ForbiddenException({
        statusCode: 403,
        error: 'Forbidden',
        code: 'MODULE_NOT_ENABLED',
        message: 'El módulo POS no está habilitado para este negocio.',
      });
    }

    const resolved = await this.resolveOfflineSyncDevice(
      businessId,
      actor,
      cleanDeviceId,
      rawDeviceSecret,
    );
    const device = resolved.device;

    const cleanReqId =
      typeof body?.clientRequestId === 'string' && body.clientRequestId.trim()
        ? body.clientRequestId.trim().slice(0, 100)
        : null;

    const txResult = await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${businessId}:barcode_block`}))`;

      if (cleanReqId) {
        const byReq = await tx.posDeviceBarcodeBlock.findFirst({
          where: { businessId, deviceId: cleanDeviceId, requestId: cleanReqId },
        });
        if (byReq) {
          return {
            block: this.formatBarcodeBlock(byReq),
            newBlockAllocated: false,
          };
        }
      }

      const active = await tx.posDeviceBarcodeBlock.findFirst({
        where: { businessId, deviceId: cleanDeviceId, status: 'ACTIVE' },
        orderBy: { createdAt: 'desc' },
      });

      if (active) {
        let effectiveNext = active.nextNumber;
        if (body?.currentNext !== undefined && body?.currentNext !== null) {
          const parsedNext = Number(body.currentNext);
          if (Number.isInteger(parsedNext) && parsedNext >= Number(active.rangeStart)) {
            const nextBig = BigInt(parsedNext);
            if (nextBig > effectiveNext) {
              effectiveNext = nextBig;
              await tx.posDeviceBarcodeBlock.update({
                where: { id: active.id },
                data: { nextNumber: effectiveNext },
              });
            }
          }
        }

        const remaining = active.rangeEnd >= effectiveNext ? active.rangeEnd - effectiveNext + 1n : 0n;
        if (
          body?.currentNext !== undefined &&
          body?.currentNext !== null &&
          !body?.forceNew &&
          remaining > OFFLINE_BARCODE_REFILL_THRESHOLD
        ) {
          return {
            block: this.formatBarcodeBlock({ ...active, nextNumber: effectiveNext }),
            newBlockAllocated: false,
          };
        }

        await tx.posDeviceBarcodeBlock.update({
          where: { id: active.id },
          data: { status: remaining === 0n ? 'EXHAUSTED' : 'REPLACED' },
        });
      }

      const created = await this.allocateNewBarcodeBlockTx(
        tx,
        businessId,
        cleanDeviceId,
        cleanReqId,
      );
      return {
        block: this.formatBarcodeBlock(created),
        newBlockAllocated: true,
      };
    });

    if (txResult.newBlockAllocated) {
      await this.auditService.record({
        businessId,
        userId: actor.sub,
        userRole: actor.role,
        action: 'OFFLINE_BARCODE_BLOCK_ISSUED',
        entityType: 'PosDevice',
        entityId: device.id,
        after: {
          deviceId: device.deviceId,
          start: txResult.block.start,
          end: txResult.block.end,
        },
      });
    }

    return {
      deviceId: device.deviceId,
      newBlockAllocated: txResult.newBlockAllocated,
      barcodeBlock: txResult.block,
    };
  }

  private async allocateNewBarcodeBlockTx(
    tx: any,
    businessId: string,
    deviceId: string,
    requestId: string | null,
  ) {
    await tx.$executeRawUnsafe(
      `INSERT INTO "pos_barcode_sequences" ("business_id", "last_number", "updated_at")
       VALUES ($1, 0, NOW())
       ON CONFLICT ("business_id") DO NOTHING`,
      businessId,
    );

    const seqRows: Array<{ last_number: bigint | string | number }> = await tx.$queryRawUnsafe(
      `SELECT "last_number"
       FROM "pos_barcode_sequences"
       WHERE "business_id" = $1
       FOR UPDATE`,
      businessId,
    );
    const seqLast = BigInt(seqRows[0]?.last_number ?? 0);

    const maxBlock = await tx.posDeviceBarcodeBlock.aggregate({
      where: { businessId },
      _max: { rangeEnd: true },
    });
    const maxRangeEnd = maxBlock._max.rangeEnd ?? 0n;
    const base = seqLast > maxRangeEnd ? seqLast : maxRangeEnd;

    const rangeStart = base + 1n;
    const rangeEnd = base + OFFLINE_BARCODE_BLOCK_SIZE;

    if (rangeEnd > MAX_INTERNAL_BARCODE_SEQUENCE) {
      throw new HttpException(
        {
          statusCode: HttpStatus.UNPROCESSABLE_ENTITY,
          error: 'Unprocessable Entity',
          code: 'BARCODE_SEQUENCE_EXHAUSTED',
          message: 'Se alcanzó el límite máximo de códigos de barras internos para este negocio.',
        },
        HttpStatus.UNPROCESSABLE_ENTITY,
      );
    }

    await tx.$executeRawUnsafe(
      `UPDATE "pos_barcode_sequences"
       SET "last_number" = $2, "updated_at" = NOW()
       WHERE "business_id" = $1`,
      businessId,
      rangeEnd,
    );

    return tx.posDeviceBarcodeBlock.create({
      data: {
        businessId,
        deviceId,
        rangeStart,
        rangeEnd,
        nextNumber: rangeStart,
        status: 'ACTIVE',
        requestId,
      },
    });
  }
}
