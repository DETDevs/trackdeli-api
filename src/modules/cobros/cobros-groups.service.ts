import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CobrosUnitsService } from './cobros-units.service';
import {
  CreateCobrosGroupDto,
  ListCobrosGroupsQueryDto,
  UpdateCobrosGroupDto,
} from './dto/cobros-groups.dto';

export function formatCobrosGroup(g: any) {
  if (!g) return g;
  return {
    id: g.id,
    businessId: g.businessId,
    ...(g.unitId ? { unitId: g.unitId } : {}),
    name: g.name,
    level: g.level,
    sortOrder: Number(g.sortOrder ?? 0),
    isActive: Boolean(g.isActive),
    studentsCount: g._count?.students ?? undefined,
    createdAt: g.createdAt,
    updatedAt: g.updatedAt,
  };
}

@Injectable()
export class CobrosGroupsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly unitsService: CobrosUnitsService,
  ) {}

  async findAll(businessId: string, query: ListCobrosGroupsQueryDto) {
    const where: Prisma.CobrosGroupWhereInput = { businessId };
    if (query.unitId) {
      await this.unitsService.validateUnitBelongsToBusiness(businessId, query.unitId);
      where.unitId = query.unitId;
    }
    if (query.isActive === 'true') where.isActive = true;
    else if (query.isActive === 'false') where.isActive = false;

    if (query.level && query.level.trim()) {
      where.level = { equals: query.level.trim(), mode: 'insensitive' };
    }

    const groups = await this.prisma.cobrosGroup.findMany({
      where,
      include: {
        _count: {
          select: {
            students: { where: { status: 'ACTIVE' } },
          },
        },
      },
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });

    return {
      data: groups.map((g) => formatCobrosGroup(g)),
      total: groups.length,
    };
  }

  async create(businessId: string, dto: CreateCobrosGroupDto) {
    const name = dto.name.trim();
    const level = dto.level.trim();
    if (!name) throw new BadRequestException('El nombre del grado es obligatorio.');
    if (!level) throw new BadRequestException('El nivel del grado es obligatorio.');

    const existing = await this.prisma.cobrosGroup.findFirst({
      where: {
        businessId,
        name: { equals: name, mode: 'insensitive' },
      },
      select: { id: true },
    });
    if (existing) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'COBROS_GROUP_DUPLICATE',
        message: `Ya existe un grado llamado "${name}" en este negocio.`,
      });
    }

    let sortOrder = dto.sortOrder;
    if (sortOrder === undefined) {
      const maxRow = await this.prisma.cobrosGroup.aggregate({
        where: { businessId },
        _max: { sortOrder: true },
      });
      sortOrder = (maxRow._max.sortOrder ?? -1) + 1;
    }

    const targetUnit = await this.unitsService.resolveTargetUnit(
      businessId,
      dto.unitId,
      this.prisma,
      { requireActive: true },
    );

    const created = await this.prisma.cobrosGroup.create({
      data: {
        businessId,
        unitId: targetUnit?.id ?? null,
        name,
        level,
        sortOrder,
        isActive: true,
      },
      include: {
        _count: { select: { students: { where: { status: 'ACTIVE' } } } },
      },
    });

    return formatCobrosGroup(created);
  }

  async update(businessId: string, id: string, dto: UpdateCobrosGroupDto) {
    const existing = await this.prisma.cobrosGroup.findFirst({
      where: { id, businessId },
    });
    if (!existing) {
      throw new NotFoundException('El grado indicado no existe en este negocio.');
    }

    const updateData: Prisma.CobrosGroupUncheckedUpdateInput = {};

    if (dto.name !== undefined) {
      const name = dto.name.trim();
      if (!name) throw new BadRequestException('El nombre del grado no puede estar vacío.');
      if (name.toLowerCase() !== existing.name.toLowerCase()) {
        const dup = await this.prisma.cobrosGroup.findFirst({
          where: {
            businessId,
            id: { not: id },
            name: { equals: name, mode: 'insensitive' },
          },
          select: { id: true },
        });
        if (dup) {
          throw new ConflictException({
            statusCode: 409,
            error: 'Conflict',
            code: 'COBROS_GROUP_DUPLICATE',
            message: `Ya existe un grado llamado "${name}" en este negocio.`,
          });
        }
      }
      updateData.name = name;
    }

    if (dto.level !== undefined) {
      const level = dto.level.trim();
      if (!level) throw new BadRequestException('El nivel del grado no puede estar vacío.');
      updateData.level = level;
    }

    if (dto.sortOrder !== undefined) {
      updateData.sortOrder = dto.sortOrder;
    }

    // Desactivación lógica únicamente: nunca borra ni modifica alumnos existentes
    if (dto.isActive !== undefined) {
      updateData.isActive = dto.isActive;
    }

    const updated = await this.prisma.cobrosGroup.update({
      where: { id: existing.id },
      data: updateData,
      include: {
        _count: { select: { students: { where: { status: 'ACTIVE' } } } },
      },
    });

    return formatCobrosGroup(updated);
  }
}
