import { Injectable, BadRequestException, Logger } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { PrismaService } from '../../../prisma/prisma.service';
import { AuditService } from '../audit/audit.service';
import { randomBytes, createHash } from 'crypto';
import * as bcrypt from 'bcrypt';
import { CreateApprovalDto } from './dto/create-approval.dto';
import { resolveBranchAccess } from '../../../common/utils/branch-access.util';
import { resolveUsersPermissionsForBusiness } from '../../../common/utils/user-permissions.util';
import { PosAction } from '../permissions/permissions.service';
import { findUserByEmailSafe } from '../../../common/utils/user-email.util';

@Injectable()
export class ApprovalsService {
  private readonly logger = new Logger(ApprovalsService.name);
  private readonly TOKEN_EXPIRATION_MINUTES = 5;

  constructor(
    private readonly prisma: PrismaService,
    private readonly auditService: AuditService
  ) {}

  async createToken(
    businessId: string,
    dto: CreateApprovalDto,
    cashierId: string,
    cashierRole: string
  ): Promise<string> {
    // Rate limiting: 5 failed attempts in 15 mins by cashier OR by target approver
    const fifteenMinsAgo = new Date(Date.now() - 15 * 60 * 1000);
    const approverHash = createHash('sha256').update(dto.approverEmail ? dto.approverEmail.trim().toLowerCase() : '').digest('hex').substring(0, 16);

    const [userPart, domainPart] = (dto.approverEmail || '').split('@');
    const maskedEmail = userPart && domainPart 
      ? (userPart.length <= 2 ? `${userPart[0]}*@${domainPart}` : `${userPart[0]}***${userPart[userPart.length - 1]}@${domainPart}`)
      : '***';

    const recentFailures = await this.prisma.posAuditLog.count({
      where: {
        businessId,
        action: 'APPROVAL_ATTEMPT_FAILED',
        createdAt: { gte: fifteenMinsAgo },
        OR: [
          { userId: cashierId },
          { reason: { contains: approverHash } }
        ]
      }
    });

    if (recentFailures >= 5) {
      this.throwError('APPROVAL_LOCKED', 'Demasiados intentos fallidos. Intente más tarde.');
    }

    // 346c / 431a: Resolver aprobador sin distinguir mayúsculas y evitando cuentas ambiguas
    const cleanApproverEmail = (dto.approverEmail || '').trim();
    let candidate: Awaited<ReturnType<typeof findUserByEmailSafe>>['user'] = null;
    if (cleanApproverEmail) {
      const lookup = await findUserByEmailSafe(this.prisma, cleanApproverEmail);
      if (lookup.ambiguous) {
        this.logger.warn(
          `[createToken] WARN correo de aprobador ambiguo (múltiples cuentas): ${maskedEmail}`,
        );
      } else if (lookup.user && lookup.user.isActive) {
        candidate = lookup.user;
      }
    }

    let approver: typeof candidate = null;
    let approverEffectiveRole: UserRole = UserRole.ENCARGADO;
    if (candidate) {
      const access = await resolveBranchAccess(this.prisma, candidate, businessId);
      if (
        access.allowed &&
        (access.effectiveRole === UserRole.ENCARGADO ||
          access.effectiveRole === UserRole.SUPERADMIN)
      ) {
        approver = candidate;
        approverEffectiveRole = access.effectiveRole;
      }
    }

    if (approver && approverEffectiveRole !== UserRole.SUPERADMIN) {
      const resolvedBatch = await resolveUsersPermissionsForBusiness(
        this.prisma,
        businessId,
        [{ id: approver.id, role: approverEffectiveRole }],
      );
      const ctx = resolvedBatch.contextByUserId.get(approver.id);
      if (ctx?.enabled) {
        const action = dto.action;
        const flagOv = ctx.overrides.flags;
        const modOv = ctx.overrides.modules;
        const isDenied =
          ((action === PosAction.ANULAR_VENTA_COBRADA ||
            action === PosAction.DEVOLUCION) &&
            flagOv.voidOrReturn === false) ||
          (action === PosAction.APLICAR_DESCUENTO &&
            flagOv.applyDiscounts === false) ||
          (action === PosAction.AJUSTE_INVENTARIO &&
            modOv.inventory !== undefined &&
            modOv.inventory !== 'EDIT');
        if (isDenied) {
          approver = null;
        }
      }
    }

    if (!approver) {
      await this.auditService.record({
        businessId,
        userId: cashierId,
        userRole: cashierRole,
        action: 'APPROVAL_ATTEMPT_FAILED',
        entityType: 'User',
        entityId: dto.cashRegisterId,
        reason: `Usuario de aprobación no encontrado o sin permisos [target: ${maskedEmail}#${approverHash}]`,
      });
      this.throwError('APPROVAL_DENIED', 'Credenciales incorrectas o usuario no autorizado.');
    }

    const isPasswordValid = approver.passwordHash ? await bcrypt.compare(dto.approverPassword, approver.passwordHash) : false;

    if (!isPasswordValid) {
      await this.auditService.record({
        businessId,
        userId: cashierId,
        userRole: cashierRole,
        action: 'APPROVAL_ATTEMPT_FAILED',
        entityType: 'CashRegister',
        entityId: dto.cashRegisterId,
        reason: `Contraseña incorrecta para ${dto.action} [target: ${maskedEmail}#${approverHash}]`,
      });
      this.throwError('APPROVAL_DENIED', 'Credenciales incorrectas o usuario no autorizado.');
    }

    // El contador es atómico si la DB lo maneja, pero en NodeJS secuencial (o E2E)
    // los fallos ya fueron persistidos porque no hay rollback aquí.
    
    await this.auditService.record({
      businessId,
      userId: approver.id,
      userRole: approverEffectiveRole,
      action: 'APPROVAL_ATTEMPT_SUCCESS',
      entityType: 'CashRegister',
      entityId: dto.cashRegisterId,
      reason: `Aprobación concedida para ${dto.action}`,
    });

    const rawToken = randomBytes(32).toString('hex');
    const hashedToken = createHash('sha256').update(rawToken).digest('hex');
    const expiresAt = new Date();
    expiresAt.setMinutes(expiresAt.getMinutes() + this.TOKEN_EXPIRATION_MINUTES);

    await this.prisma.posApprovalToken.create({
      data: {
        businessId,
        approvedById: approver.id,
        action: dto.action,
        token: hashedToken,
        entityType: dto.entityType,
        entityId: dto.entityId,
        expiresAt
      }
    });

    return rawToken;
  }

  /**
   * Consume and validates an approval token.
   * Throws BadRequestException if invalid, expired, or already used.
   * Format requested by user:
   * { statusCode: 400, code: 'APPROVAL_INVALID', message: { code: 'APPROVAL_INVALID', message: '...' } }
   */
  async consumeToken(businessId: string, action: string, tokenString?: string, tx?: any): Promise<string> {
    if (!tokenString) {
      this.throwError('APPROVAL_REQUIRED', `La acción ${action} requiere aprobación de un encargado.`);
    }

    const db = tx || this.prisma;
    const hashedToken = createHash('sha256').update(tokenString).digest('hex');

    const token = await db.posApprovalToken.findUnique({
      where: { token: hashedToken }
    });

    if (!token) {
      this.throwError('APPROVAL_INVALID', 'Token de aprobación inválido o no encontrado.');
    }

    if (token.businessId !== businessId) {
      this.throwError('APPROVAL_INVALID', 'Token de aprobación no pertenece a este negocio.');
    }

    if (token.action !== action) {
      this.throwError('APPROVAL_INVALID', `El token provisto es para otra acción (${token.action}), no para ${action}.`);
    }

    if (token.isUsed) {
      this.throwError('APPROVAL_INVALID', 'Este token de aprobación ya fue utilizado.');
    }

    if (new Date() > token.expiresAt) {
      this.throwError('APPROVAL_INVALID', 'El token de aprobación ha expirado.');
    }

    // Mark as used
    await db.posApprovalToken.update({
      where: { id: token.id },
      data: { isUsed: true }
    });

    return token.approvedById;
  }

  private throwError(code: string, message: string): never {
    let statusCode = 400;
    let error = 'Bad Request';

    if (code === 'APPROVAL_REQUIRED' || code === 'APPROVAL_INVALID') {
      statusCode = 403;
      error = 'Forbidden';
    } else if (code === 'APPROVAL_LOCKED') {
      statusCode = 429;
      error = 'Too Many Requests';
    }

    throw new (require('@nestjs/common').HttpException)({
      statusCode,
      error,
      code: code,
      message: {
        code: code,
        message: message
      }
    }, statusCode);
  }
}
