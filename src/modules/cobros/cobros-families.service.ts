import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { CobrosUnitsService } from './cobros-units.service';
import {
  escapeLikePattern,
  PG_ACCENT_DST,
  PG_ACCENT_SRC,
} from '../../common/utils/cobros.util';
import {
  CreateCobrosFamilyDto,
  ListCobrosFamiliesQueryDto,
  UpdateCobrosFamilyDto,
} from './dto/cobros-families.dto';

export function formatCobrosFamily(f: any) {
  if (!f) return f;
  const students = Array.isArray(f.students)
    ? f.students.map((s: any) => ({
        id: s.id,
        code: s.code,
        fullName: s.fullName,
        status: s.status,
        groupId: s.groupId,
        groupName: s.group?.name ?? null,
        section: s.section ?? null,
      }))
    : undefined;

  const activeStudentsCount = Array.isArray(f.students)
    ? f.students.filter((s: any) => s.status === 'ACTIVE').length
    : f._count?.students;

  return {
    id: f.id,
    businessId: f.businessId,
    ...(f.unitId ? { unitId: f.unitId } : {}),
    tutorName: f.tutorName,
    tutorPhone: f.tutorPhone,
    tutorIdNumber: f.tutorIdNumber ?? null,
    notes: f.notes ?? null,
    activeStudentsCount: activeStudentsCount ?? 0,
    ...(students !== undefined ? { students } : {}),
    createdAt: f.createdAt,
    updatedAt: f.updatedAt,
  };
}

@Injectable()
export class CobrosFamiliesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly unitsService: CobrosUnitsService,
  ) {}

  async findAll(businessId: string, query: ListCobrosFamiliesQueryDto) {
    const page = Math.max(1, Number(query.page ?? 1));
    const limit = Math.min(100, Math.max(1, Number(query.limit ?? 25)));
    const skip = (page - 1) * limit;
    const trimmedQ = query.q?.trim() ?? '';

    if (query.unitId) {
      await this.unitsService.validateUnitBelongsToBusiness(businessId, query.unitId);
    }
    const unitSqlFilter = query.unitId
      ? Prisma.sql`AND f."unitId" = ${query.unitId}`
      : Prisma.empty;

    const studentInclude = {
      students: {
        select: {
          id: true,
          code: true,
          fullName: true,
          status: true,
          groupId: true,
          section: true,
          enrolledAt: true,
          createdAt: true,
          group: { select: { id: true, name: true } },
        },
        orderBy: [
          { enrolledAt: 'asc' as const },
          { createdAt: 'asc' as const },
          { id: 'asc' as const },
        ],
      },
    };

    if (trimmedQ.length >= 1) {
      const likePattern = `%${escapeLikePattern(trimmedQ)}%`;

      const countRows = await this.prisma.$queryRaw<Array<{ total: bigint }>>(Prisma.sql`
        SELECT COUNT(*)::bigint AS total
        FROM cobros_families f
        WHERE f."businessId" = ${businessId}
          ${unitSqlFilter}
          AND (
            translate(lower(f."tutorName"), ${PG_ACCENT_SRC}, ${PG_ACCENT_DST})
              LIKE translate(lower(${likePattern}), ${PG_ACCENT_SRC}, ${PG_ACCENT_DST}) ESCAPE '\\'
            OR translate(lower(f."tutorPhone"), ${PG_ACCENT_SRC}, ${PG_ACCENT_DST})
              LIKE translate(lower(${likePattern}), ${PG_ACCENT_SRC}, ${PG_ACCENT_DST}) ESCAPE '\\'
            OR translate(lower(COALESCE(f."tutorIdNumber", '')), ${PG_ACCENT_SRC}, ${PG_ACCENT_DST})
              LIKE translate(lower(${likePattern}), ${PG_ACCENT_SRC}, ${PG_ACCENT_DST}) ESCAPE '\\'
          )
      `);

      const total = Number(countRows[0]?.total ?? 0);
      if (total === 0) {
        return {
          data: [],
          total: 0,
          page,
          limit,
          totalPages: 0,
        };
      }

      const idRows = await this.prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT f.id
        FROM cobros_families f
        WHERE f."businessId" = ${businessId}
          ${unitSqlFilter}
          AND (
            translate(lower(f."tutorName"), ${PG_ACCENT_SRC}, ${PG_ACCENT_DST})
              LIKE translate(lower(${likePattern}), ${PG_ACCENT_SRC}, ${PG_ACCENT_DST}) ESCAPE '\\'
            OR translate(lower(f."tutorPhone"), ${PG_ACCENT_SRC}, ${PG_ACCENT_DST})
              LIKE translate(lower(${likePattern}), ${PG_ACCENT_SRC}, ${PG_ACCENT_DST}) ESCAPE '\\'
            OR translate(lower(COALESCE(f."tutorIdNumber", '')), ${PG_ACCENT_SRC}, ${PG_ACCENT_DST})
              LIKE translate(lower(${likePattern}), ${PG_ACCENT_SRC}, ${PG_ACCENT_DST}) ESCAPE '\\'
          )
        ORDER BY f."tutorName" ASC, f."createdAt" ASC
        LIMIT ${limit} OFFSET ${skip}
      `);

      const ids = idRows.map((r) => r.id);
      const rows = await this.prisma.cobrosFamily.findMany({
        where: { businessId, id: { in: ids } },
        include: studentInclude,
      });

      const byId = new Map(rows.map((r) => [r.id, r]));
      const ordered = ids.map((id) => byId.get(id)).filter(Boolean);

      return {
        data: ordered.map((f) => formatCobrosFamily(f)),
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      };
    }

    const where: Prisma.CobrosFamilyWhereInput = {
      businessId,
      ...(query.unitId ? { unitId: query.unitId } : {}),
    };
    const [total, rows] = await Promise.all([
      this.prisma.cobrosFamily.count({ where }),
      this.prisma.cobrosFamily.findMany({
        where,
        include: studentInclude,
        orderBy: [{ tutorName: 'asc' }, { createdAt: 'asc' }],
        skip,
        take: limit,
      }),
    ]);

    return {
      data: rows.map((f) => formatCobrosFamily(f)),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    };
  }

  async create(businessId: string, dto: CreateCobrosFamilyDto) {
    const tutorName = dto.tutorName.trim();
    const tutorPhone = dto.tutorPhone.trim();
    if (!tutorName) {
      throw new BadRequestException('El nombre del tutor es obligatorio.');
    }
    if (!tutorPhone) {
      throw new BadRequestException('El teléfono del tutor es obligatorio.');
    }

    const targetUnit = await this.unitsService.resolveTargetUnit(
      businessId,
      dto.unitId,
      this.prisma,
      { requireActive: true },
    );

    const created = await this.prisma.cobrosFamily.create({
      data: {
        businessId,
        unitId: targetUnit?.id ?? null,
        tutorName,
        tutorPhone,
        tutorIdNumber: dto.tutorIdNumber ? dto.tutorIdNumber.trim() || null : null,
        notes: dto.notes ? dto.notes.trim() || null : null,
      },
      include: {
        students: {
          select: {
            id: true,
            code: true,
            fullName: true,
            status: true,
            groupId: true,
            section: true,
            group: { select: { id: true, name: true } },
          },
        },
      },
    });

    return formatCobrosFamily(created);
  }

  async update(businessId: string, id: string, dto: UpdateCobrosFamilyDto) {
    const existing = await this.prisma.cobrosFamily.findFirst({
      where: { id, businessId },
    });
    if (!existing) {
      throw new NotFoundException('La familia indicada no existe en este negocio.');
    }

    const updateData: Prisma.CobrosFamilyUncheckedUpdateInput = {};

    if (dto.tutorName !== undefined) {
      const tutorName = dto.tutorName.trim();
      if (!tutorName) {
        throw new BadRequestException('El nombre del tutor no puede estar vacío.');
      }
      updateData.tutorName = tutorName;
    }

    if (dto.tutorPhone !== undefined) {
      const tutorPhone = dto.tutorPhone.trim();
      if (!tutorPhone) {
        throw new BadRequestException('El teléfono del tutor no puede estar vacío.');
      }
      updateData.tutorPhone = tutorPhone;
    }

    if (dto.tutorIdNumber !== undefined) {
      updateData.tutorIdNumber =
        dto.tutorIdNumber === null ? null : dto.tutorIdNumber.trim() || null;
    }

    if (dto.notes !== undefined) {
      updateData.notes = dto.notes === null ? null : dto.notes.trim() || null;
    }

    const updated = await this.prisma.cobrosFamily.update({
      where: { id: existing.id },
      data: updateData,
      include: {
        students: {
          select: {
            id: true,
            code: true,
            fullName: true,
            status: true,
            groupId: true,
            section: true,
            enrolledAt: true,
            createdAt: true,
            group: { select: { id: true, name: true } },
          },
          orderBy: [{ enrolledAt: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        },
      },
    });

    return formatCobrosFamily(updated);
  }
}
