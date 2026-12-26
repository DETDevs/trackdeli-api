import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException, Logger } from '@nestjs/common';
import { PrismaService } from '../../prisma/prisma.service';
import { CreateUserDto } from './dto/create-user.dto';
import { UpdateUserDto } from './dto/update-user.dto';
import { UpdateRiderProfileDto } from './dto/update-rider-profile.dto';
import { CompleteVehicleProfileDto } from './dto/complete-vehicle-profile.dto';
import { UserResponseDto } from './dto/user-response.dto';
import * as bcrypt from 'bcrypt';
import { User, UserRole } from '@prisma/client';
import { UploadService } from '../upload/upload.service';
import { PushService } from '../pos/push/push.service';
import { JwtPayload } from '../../common/types/jwt-payload.interface';
import { assertCanManageUser } from '../../common/utils/user-hierarchy.util';
import {
  findConflictingUserByEmail,
  normalizeUserEmail,
} from '../../common/utils/user-email.util';

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly uploadService: UploadService,
    private readonly pushService: PushService,
  ) { }

  private toResponseDto(user: User): UserResponseDto {
    const { passwordHash, ...rest } = user;
    return rest as UserResponseDto;
  }

  async findAllByBusiness(businessId: string): Promise<UserResponseDto[]> {
    const users = await this.prisma.user.findMany({
      where: {
        businessId,
        role: UserRole.REPARTIDOR,
      },
      orderBy: {
        name: 'asc',
      },
    });

    return users.map(this.toResponseDto);
  }

  async findOne(id: string, businessId: string): Promise<UserResponseDto> {
    const user = await this.prisma.user.findUnique({
      where: { id },
    });

    if (!user || user.businessId !== businessId) {
      throw new NotFoundException('Usuario no encontrado');
    }

    return this.toResponseDto(user);
  }

  async create(dto: CreateUserDto, businessId: string): Promise<UserResponseDto> {
    const normalizedEmail = normalizeUserEmail(dto.email);
    const existingUser = await findConflictingUserByEmail(this.prisma, normalizedEmail);

    if (existingUser) {
      throw new ConflictException('Email ya registrado');
    }

    const passwordHash = await bcrypt.hash(dto.password, 10);

    const user = await this.prisma.user.create({
      data: {
        name: dto.name,
        email: normalizedEmail,
        phone: dto.phone,
        passwordHash,
        role: UserRole.REPARTIDOR,
        businessId,
      },
    });

    this.logger.log(`[create] OK userId=${user.id}, email=${user.email}, rol=${user.role}, businessId=${businessId}`);
    return this.toResponseDto(user);
  }

  async update(id: string, dto: UpdateUserDto, businessId: string, actor: JwtPayload): Promise<UserResponseDto> {
    const user = await this.prisma.user.findUnique({
      where: { id },
    });

    if (!user) {
      throw new NotFoundException('Usuario no encontrado');
    }
    if (id === actor.sub && dto.isActive === false) {
      throw new BadRequestException('No podés desactivar tu propio usuario.');
    }
    if (actor.role === UserRole.SUPERADMIN && businessId && user.businessId !== businessId) {
      throw new ForbiddenException('No puedes modificar usuarios de otra sucursal');
    }
    await assertCanManageUser(this.prisma, actor, user, businessId);

    const updatedUser = await this.prisma.user.update({
      where: { id },
      data: {
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.phone !== undefined && { phone: dto.phone }),
        ...(dto.isActive !== undefined && { isActive: dto.isActive }),
        ...(dto.isActive === false && { tokenVersion: { increment: 1 } }),
      },
    });

    if (dto.isActive === false) {
      try {
        await this.pushService.deactivateTokensByUser(id);
      } catch (err: any) {
        this.logger.warn(
          `[update] No se pudieron desactivar tokens push del usuario ${id}: ${err?.message || 'desconocido'}`,
        );
      }
    }

    this.logger.log(`[update] OK userId=${id}, camposModificados=${Object.keys(dto).join(',')}`);
    return this.toResponseDto(updatedUser);
  }

  async deactivate(id: string, businessId: string, actor: JwtPayload): Promise<UserResponseDto> {
    if (id === actor.sub) {
      throw new BadRequestException('No podés desactivar tu propio usuario.');
    }

    const user = await this.prisma.user.findUnique({
      where: { id },
    });

    if (!user) {
      throw new NotFoundException('Usuario no encontrado');
    }
    if (actor.role === UserRole.SUPERADMIN && businessId && user.businessId !== businessId) {
      throw new ForbiddenException('No puedes desactivar usuarios de otra sucursal');
    }
    await assertCanManageUser(this.prisma, actor, user, businessId);

    const updatedUser = await this.prisma.user.update({
      where: { id },
      data: {
        isActive: false,
        tokenVersion: { increment: 1 },
      },
    });

    try {
      await this.pushService.deactivateTokensByUser(id);
    } catch (err: any) {
      this.logger.warn(
        `[deactivate] No se pudieron desactivar tokens push del usuario ${id}: ${err?.message || 'desconocido'}`,
      );
    }

    this.logger.log(`[deactivate] OK userId=${id} desactivado por requesterId=${actor.sub}`);
    return this.toResponseDto(updatedUser);
  }

  async updateProfile(userId: string, dto: UpdateRiderProfileDto): Promise<UserResponseDto> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('Usuario no encontrado');
    }

    if (user.role !== 'REPARTIDOR') {
      throw new BadRequestException('Solo los repartidores pueden actualizar este perfil');
    }

    const updatedUser = await this.prisma.user.update({
      where: { id: userId },
      data: {
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.phone !== undefined && { phone: dto.phone }),
        ...(dto.vehicleType !== undefined && { vehicleType: dto.vehicleType }),
        ...(dto.vehiclePlate !== undefined && { vehiclePlate: dto.vehiclePlate }),
        ...(dto.vehicleColor !== undefined && { vehicleColor: dto.vehicleColor }),
        ...(dto.isAvailable !== undefined && { isAvailable: dto.isAvailable }),
      },
    });

    this.logger.log(`[updateProfile] OK userId=${userId}`);
    return this.toResponseDto(updatedUser);
  }

  async completeVehicleProfile(userId: string, dto: CompleteVehicleProfileDto): Promise<UserResponseDto> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
    });

    if (!user) {
      throw new NotFoundException('Usuario no encontrado');
    }

    if (user.role !== 'REPARTIDOR') {
      throw new BadRequestException('Solo los repartidores pueden actualizar este perfil');
    }

    const updatedUser = await this.prisma.user.update({
      where: { id: userId },
      data: {
        vehicleType: dto.vehicleType,
        vehiclePlate: dto.vehiclePlate,
        vehicleColor: dto.vehicleColor,
        ...(dto.name !== undefined && { name: dto.name }),
        ...(dto.phone !== undefined && { phone: dto.phone }),
        profileComplete: true,
      },
    });

    this.logger.log(`[completeVehicleProfile] OK userId=${userId}, profileComplete=true`);
    return this.toResponseDto(updatedUser);
  }

  async uploadVehiclePhoto(userId: string, file: Express.Multer.File): Promise<{ url: string }> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.role !== 'REPARTIDOR') {
      throw new NotFoundException('Repartidor no encontrado');
    }

    if (user.vehiclePhotoUrl) {
      try {
        await this.uploadService.deletePhoto(user.vehiclePhotoUrl);
      } catch (e) {

      }
    }

    const url = await this.uploadService.uploadPhoto(file, 'users/vehicles');

    await this.prisma.user.update({
      where: { id: userId },
      data: { vehiclePhotoUrl: url },
    });

    return { url };
  }

  async uploadProfilePhoto(userId: string, file: Express.Multer.File): Promise<{ url: string }> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.role !== 'REPARTIDOR') {
      throw new NotFoundException('Repartidor no encontrado');
    }

    if (user.profilePhotoUrl) {
      try {
        await this.uploadService.deletePhoto(user.profilePhotoUrl);
      } catch (e) {

      }
    }

    const url = await this.uploadService.uploadPhoto(file, 'users/profiles');

    await this.prisma.user.update({
      where: { id: userId },
      data: { profilePhotoUrl: url },
    });

    return { url };
  }

  async joinBusiness(userId: string, code: string) {
    const formattedCode = code.trim();

    const inviteCode = await this.prisma.inviteCode.findUnique({
      where: { code: formattedCode },
      include: {
        business: {
          select: { id: true, name: true },
        },
      },
    });

    if (!inviteCode) {
      throw new NotFoundException('Código inválido');
    }
    if (!inviteCode.isActive) {
      throw new BadRequestException('Este código ya no está activo');
    }
    if (inviteCode.expiresAt && new Date() > inviteCode.expiresAt) {
      throw new BadRequestException('Este código ha expirado');
    }
    if (inviteCode.maxUses && inviteCode.usedCount >= inviteCode.maxUses) {
      throw new BadRequestException('Este código ha alcanzado el límite de usos');
    }

    const rider = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { id: true, businessId: true },
    });

    if (rider?.businessId === inviteCode.businessId) {
      throw new ConflictException('Ya pertenecés a esta empresa');
    }

    return this.prisma.$transaction(async (tx) => {

      const updatedUser = await tx.user.update({
        where: { id: userId },
        data: { businessId: inviteCode.businessId },
        select: {
          id: true,
          name: true,
          businessId: true,
          business: { select: { id: true, name: true } },
        },
      });

      await tx.inviteCodeUsage.upsert({
        where: { riderId: userId },
        create: {
          inviteCodeId: inviteCode.id,
          riderId: userId,
        },
        update: {
          inviteCodeId: inviteCode.id,
          usedAt: new Date(),
        },
      });

      await tx.inviteCode.update({
        where: { id: inviteCode.id },
        data: { usedCount: { increment: 1 } },
      });

      this.logger.log(
        `[joinBusiness] riderId=${userId} → businessId=${inviteCode.businessId} (${inviteCode.business.name})`,
      );

      return {
        success: true,
        business: {
          id: updatedUser.business?.id,
          name: updatedUser.business?.name,
        },
      };
    });
  }
}

