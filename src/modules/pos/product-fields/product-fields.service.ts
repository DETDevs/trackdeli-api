import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { PrismaService } from '../../../prisma/prisma.service';
import { CreateProductFieldDto } from './dto/create-product-field.dto';
import { UpdateProductFieldDto } from './dto/update-product-field.dto';
import { CreateFieldOptionDto } from './dto/create-field-option.dto';
import { UpdateFieldOptionDto } from './dto/update-field-option.dto';
import { generateFieldKey, normalizeOptionLabel, pickBestOptionLabel } from '../../../common/utils/field-key.util';
import { ProductFieldDataType } from '@prisma/client';

export const MAX_ACTIVE_PRODUCT_FIELDS = 15;

const PRODUCT_FIELDS_CACHE_TTL_MS = 60 * 1000; // 60 s
const PRODUCT_FIELDS_CACHE_MAX_ENTRIES = 2_000;

interface ProductFieldsCacheEntry {
  expiresAt: number;
  data: any[];
}

const productFieldsCache = new Map<string, ProductFieldsCacheEntry>();

/**
 * 458a — Invalida la caché corta de /pos/product-fields para un negocio
 * (llamable tanto desde ProductFieldsService como desde ProductsService,
 * ProductsImportService y SuperAdminService al crear campos/opciones al vuelo).
 */
export function invalidateProductFieldsCache(businessId: string | null | undefined): void {
  if (!businessId) return;
  productFieldsCache.delete(`${businessId}:0`);
  productFieldsCache.delete(`${businessId}:1`);
}

export const SHOW_ON_CARD_ALLOWED_TYPES = new Set<ProductFieldDataType>([
  ProductFieldDataType.LIST,
  ProductFieldDataType.SELECT,
  ProductFieldDataType.TEXT,
  ProductFieldDataType.NUMBER,
]);

/**
 * 309a: Resuelve isFilterable cuando la columna es NULL (por defecto sí para campos activos
 * de tipo lista/select o sí/no; no para texto, número y fecha).
 */
export function resolveFieldIsFilterable(field: {
  isActive?: boolean;
  dataType: ProductFieldDataType;
  isFilterable?: boolean | null;
}): boolean {
  if (field.isFilterable !== null && field.isFilterable !== undefined) {
    return Boolean(field.isFilterable);
  }
  if (field.isActive === false) {
    return false;
  }
  return (
    field.dataType === ProductFieldDataType.LIST ||
    field.dataType === ProductFieldDataType.SELECT ||
    field.dataType === ProductFieldDataType.BOOLEAN
  );
}

export function formatProductFieldDefinition<T extends {
  isActive?: boolean;
  dataType: ProductFieldDataType;
  isFilterable?: boolean | null;
  showOnCard?: boolean | null;
}>(field: T) {
  return {
    ...field,
    isFilterable: resolveFieldIsFilterable(field),
    showOnCard: Boolean(field.showOnCard),
  };
}

@Injectable()
export class ProductFieldsService {
  constructor(private readonly prisma: PrismaService) {}

  private assertValidShowOnCardType(dataType: ProductFieldDataType) {
    if (!SHOW_ON_CARD_ALLOWED_TYPES.has(dataType)) {
      throw new BadRequestException({
        statusCode: 400,
        error: 'Bad Request',
        code: 'INVALID_SHOW_ON_CARD_TYPE',
        message: 'Solo campos de tipo lista, texto o número pueden mostrarse en la tarjeta.',
      });
    }
  }

  async findAll(businessId: string, onlyActive: boolean = false) {
    const cacheKey = `${businessId}:${onlyActive ? '1' : '0'}`;
    const nowMs = Date.now();
    const cached = productFieldsCache.get(cacheKey);
    if (cached && cached.expiresAt > nowMs) {
      return cached.data;
    }

    const fields = await this.prisma.productFieldDefinition.findMany({
      where: {
        businessId,
        ...(onlyActive ? { isActive: true } : {}),
      },
      include: {
        fieldOptions: {
          orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
        },
      },
      orderBy: [{ order: 'asc' }, { createdAt: 'asc' }],
    });
    const formatted = fields.map((f) => formatProductFieldDefinition(f));

    if (productFieldsCache.size >= PRODUCT_FIELDS_CACHE_MAX_ENTRIES) {
      for (const [k, entry] of productFieldsCache.entries()) {
        if (entry.expiresAt <= nowMs) {
          productFieldsCache.delete(k);
        }
      }
      if (productFieldsCache.size >= PRODUCT_FIELDS_CACHE_MAX_ENTRIES) {
        const toDrop = Math.floor(PRODUCT_FIELDS_CACHE_MAX_ENTRIES * 0.25);
        let dropped = 0;
        for (const k of productFieldsCache.keys()) {
          productFieldsCache.delete(k);
          if (++dropped >= toDrop) break;
        }
      }
    }

    productFieldsCache.set(cacheKey, {
      expiresAt: nowMs + PRODUCT_FIELDS_CACHE_TTL_MS,
      data: formatted,
    });
    return formatted;
  }

  async findOne(businessId: string, id: string) {
    const field = await this.prisma.productFieldDefinition.findUnique({
      where: { id },
      include: {
        fieldOptions: {
          orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
        },
      },
    });
    if (!field || field.businessId !== businessId) {
      throw new NotFoundException(`Campo de producto con ID '${id}' no encontrado`);
    }
    return formatProductFieldDefinition(field);
  }

  async create(businessId: string, dto: CreateProductFieldDto) {
    const activeCount = await this.prisma.productFieldDefinition.count({
      where: { businessId, isActive: true },
    });

    if (activeCount >= MAX_ACTIVE_PRODUCT_FIELDS) {
      throw new BadRequestException(
        `Tope máximo alcanzado: un negocio puede tener hasta ${MAX_ACTIVE_PRODUCT_FIELDS} campos dinámicos activos`,
      );
    }

    const key = dto.key ? generateFieldKey(dto.key) : generateFieldKey(dto.label);
    if (!key) {
      throw new BadRequestException('No se pudo generar una clave válida a partir de la etiqueta');
    }

    if (key.endsWith('_id')) {
      throw new BadRequestException('El sufijo _id está reservado');
    }

    if (dto.dataType === ProductFieldDataType.SELECT) {
      if (!Array.isArray(dto.options) || dto.options.length === 0) {
        throw new BadRequestException('Para campos de tipo SELECT, las opciones son obligatorias');
      }
    }

    const existing = await this.prisma.productFieldDefinition.findUnique({
      where: {
        businessId_key: {
          businessId,
          key,
        },
      },
    });

    if (existing) {
      throw new ConflictException(
        `Ya existe un campo con la clave '${key}' en este negocio`,
      );
    }

    let nextOrder = dto.order;
    if (nextOrder === undefined || nextOrder === null) {
      const lastField = await this.prisma.productFieldDefinition.findFirst({
        where: { businessId },
        orderBy: { order: 'desc' },
        select: { order: true },
      });
      nextOrder = (lastField?.order ?? -1) + 1;
    }

    if (dto.showOnCard === true) {
      this.assertValidShowOnCardType(dto.dataType);
    }

    const created = await this.prisma.$transaction(async (tx) => {
      if (dto.showOnCard === true) {
        await tx.productFieldDefinition.updateMany({
          where: { businessId, showOnCard: true },
          data: { showOnCard: false },
        });
      }

      return tx.productFieldDefinition.create({
        data: {
          businessId,
          key,
          label: dto.label.trim(),
          dataType: dto.dataType,
          required: dto.required ?? false,
          options: dto.dataType === ProductFieldDataType.SELECT ? dto.options : null,
          order: nextOrder,
          searchable: dto.searchable ?? false,
          showInPos: dto.showInPos ?? false,
          allowCreateInline: dto.allowCreateInline !== undefined ? dto.allowCreateInline : true,
          isFilterable: dto.isFilterable !== undefined ? dto.isFilterable : null,
          showOnCard: dto.showOnCard ?? false,
          isActive: true,
        },
        include: {
          fieldOptions: {
            orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
          },
        },
      });
    });

    invalidateProductFieldsCache(businessId);
    return formatProductFieldDefinition(created);
  }

  async update(businessId: string, id: string, dto: UpdateProductFieldDto) {
    const field = await this.findOne(businessId, id);

    if (field.key.endsWith('_id')) {
      throw new BadRequestException('El sufijo _id está reservado');
    }

    // Validación de cambio de dataType si ya existen productos con valor guardado
    // Nota: Se permite migrar de TEXT a LIST
    if (dto.dataType !== undefined && dto.dataType !== field.dataType) {
      const isUpgradingTextToList =
        field.dataType === ProductFieldDataType.TEXT &&
        dto.dataType === ProductFieldDataType.LIST;

      if (!isUpgradingTextToList) {
        const hasProductsWithValue: any[] = await this.prisma.$queryRawUnsafe(
          `SELECT 1 FROM "pos_products"
           WHERE "businessId" = $1
             AND "attributes"->>$2 IS NOT NULL
             AND "attributes"->>$2 != ''
           LIMIT 1;`,
          businessId,
          field.key,
        );

        if (hasProductsWithValue.length > 0) {
          throw new BadRequestException(
            `No se puede cambiar el tipo de dato del campo '${field.label}' porque ya existen productos con valores guardados en él`,
          );
        }
      }
    }

    const targetDataType = dto.dataType ?? field.dataType;
    if (targetDataType === ProductFieldDataType.SELECT) {
      const options = dto.options !== undefined ? dto.options : field.options;
      if (!Array.isArray(options) || options.length === 0) {
        throw new BadRequestException('Para campos de tipo SELECT, las opciones son obligatorias');
      }
    }

    const nextShowOnCard = dto.showOnCard !== undefined ? dto.showOnCard : field.showOnCard;
    if (nextShowOnCard === true) {
      this.assertValidShowOnCardType(targetDataType);
    }

    const updated = await this.prisma.$transaction(async (tx) => {
      if (dto.showOnCard === true) {
        await tx.productFieldDefinition.updateMany({
          where: { businessId, showOnCard: true, NOT: { id } },
          data: { showOnCard: false },
        });
      }

      return tx.productFieldDefinition.update({
        where: { id },
        data: {
          ...(dto.label !== undefined && { label: dto.label.trim() }),
          ...(dto.dataType !== undefined && { dataType: dto.dataType }),
          ...(dto.required !== undefined && { required: dto.required }),
          ...(dto.options !== undefined && {
            options: targetDataType === ProductFieldDataType.SELECT ? dto.options : null,
          }),
          ...(dto.order !== undefined && { order: dto.order }),
          ...(dto.searchable !== undefined && { searchable: dto.searchable }),
          ...(dto.showInPos !== undefined && { showInPos: dto.showInPos }),
          ...(dto.allowCreateInline !== undefined && { allowCreateInline: dto.allowCreateInline }),
          ...(dto.isFilterable !== undefined && { isFilterable: dto.isFilterable }),
          ...(dto.showOnCard !== undefined && { showOnCard: dto.showOnCard }),
        },
        include: {
          fieldOptions: {
            orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
          },
        },
      });
    });

    // Si se actualizó de TEXT a LIST, migrar automáticamente textos libres a opciones
    if (field.dataType === ProductFieldDataType.TEXT && dto.dataType === ProductFieldDataType.LIST) {
      await this.migrateExistingTextValuesToOptions(businessId, id);
    }

    invalidateProductFieldsCache(businessId);
    return formatProductFieldDefinition(updated);
  }

  async deactivate(businessId: string, id: string) {
    await this.findOne(businessId, id);

    const updated = await this.prisma.productFieldDefinition.update({
      where: { id },
      data: { isActive: false, showOnCard: false },
      include: {
        fieldOptions: {
          orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
        },
      },
    });
    invalidateProductFieldsCache(businessId);
    return formatProductFieldDefinition(updated);
  }

  async activate(businessId: string, id: string) {
    const field = await this.findOne(businessId, id);
    if (field.isActive) {
      return field;
    }

    const activeCount = await this.prisma.productFieldDefinition.count({
      where: { businessId, isActive: true },
    });

    if (activeCount >= MAX_ACTIVE_PRODUCT_FIELDS) {
      throw new BadRequestException(
        `Tope máximo alcanzado: un negocio puede tener hasta ${MAX_ACTIVE_PRODUCT_FIELDS} campos dinámicos activos`,
      );
    }

    const updated = await this.prisma.productFieldDefinition.update({
      where: { id },
      data: { isActive: true },
      include: {
        fieldOptions: {
          orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
        },
      },
    });
    invalidateProductFieldsCache(businessId);
    return formatProductFieldDefinition(updated);
  }

  async reorder(businessId: string, fieldIds: string[]) {
    const fields = await this.prisma.productFieldDefinition.findMany({
      where: {
        businessId,
        id: { in: fieldIds },
      },
      select: { id: true },
    });

    if (fields.length !== fieldIds.length) {
      throw new BadRequestException('Algunos IDs de campos no pertenecen a este negocio');
    }

    await this.prisma.$transaction(
      fieldIds.map((id, index) =>
        this.prisma.productFieldDefinition.update({
          where: { id },
          data: { order: index },
        }),
      ),
    );

    invalidateProductFieldsCache(businessId);
    return this.findAll(businessId);
  }

  // ========================================================
  // CRUD de Opciones de Campos Dinámicos (tipo LIST)
  // ========================================================

  async findOptions(businessId: string, fieldId: string, onlyActive: boolean = false) {
    const field = await this.findOne(businessId, fieldId);
    if (field.dataType !== ProductFieldDataType.LIST) {
      throw new BadRequestException(`El campo '${field.label}' no es de tipo LIST`);
    }

    return this.prisma.productFieldOption.findMany({
      where: {
        businessId,
        fieldDefinitionId: fieldId,
        ...(onlyActive ? { isActive: true } : {}),
      },
      orderBy: [{ sortOrder: 'asc' }, { label: 'asc' }],
    });
  }

  async createOption(businessId: string, fieldId: string, dto: CreateFieldOptionDto) {
    const field = await this.findOne(businessId, fieldId);
    if (field.dataType !== ProductFieldDataType.LIST) {
      throw new BadRequestException(`El campo '${field.label}' no es de tipo LIST`);
    }

    const label = dto.label.trim();
    const normalizedLabel = normalizeOptionLabel(label);
    if (!normalizedLabel) {
      throw new BadRequestException('La etiqueta de la opción no puede estar vacía');
    }

    const existing = await this.prisma.productFieldOption.findUnique({
      where: {
        businessId_fieldDefinitionId_normalizedLabel: {
          businessId,
          fieldDefinitionId: fieldId,
          normalizedLabel,
        },
      },
    });

    if (existing) {
      if (existing.isActive) {
        throw new ConflictException(
          `Ya existe una opción con el nombre '${existing.label}' para el campo '${field.label}'`,
        );
      }
      // Reactivar opción existente que estaba inactiva
      const reactivated = await this.prisma.productFieldOption.update({
        where: { id: existing.id },
        data: {
          label,
          isActive: true,
          sortOrder: dto.sortOrder !== undefined ? dto.sortOrder : existing.sortOrder,
        },
      });
      invalidateProductFieldsCache(businessId);
      return reactivated;
    }

    let sortOrder = dto.sortOrder;
    if (sortOrder === undefined || sortOrder === null) {
      const last = await this.prisma.productFieldOption.findFirst({
        where: { businessId, fieldDefinitionId: fieldId },
        orderBy: { sortOrder: 'desc' },
        select: { sortOrder: true },
      });
      sortOrder = (last?.sortOrder ?? -1) + 1;
    }

    const createdOption = await this.prisma.productFieldOption.create({
      data: {
        businessId,
        fieldDefinitionId: fieldId,
        label,
        normalizedLabel,
        sortOrder,
        isActive: true,
      },
    });
    invalidateProductFieldsCache(businessId);
    return createdOption;
  }

  async updateOption(businessId: string, fieldId: string, optionId: string, dto: UpdateFieldOptionDto) {
    const field = await this.findOne(businessId, fieldId);
    if (field.dataType !== ProductFieldDataType.LIST) {
      throw new BadRequestException(`El campo '${field.label}' no es de tipo LIST`);
    }

    const option = await this.prisma.productFieldOption.findFirst({
      where: { id: optionId, fieldDefinitionId: fieldId, businessId },
    });
    if (!option) {
      throw new NotFoundException(`Opción con ID '${optionId}' no encontrada`);
    }

    let newLabel = option.label;
    let newNormalizedLabel = option.normalizedLabel;
    const isRenaming = dto.label !== undefined && dto.label.trim() !== option.label;

    if (isRenaming) {
      newLabel = dto.label!.trim();
      newNormalizedLabel = normalizeOptionLabel(newLabel);
      if (!newNormalizedLabel) {
        throw new BadRequestException('La etiqueta de la opción no puede estar vacía');
      }

      const duplicate = await this.prisma.productFieldOption.findFirst({
        where: {
          businessId,
          fieldDefinitionId: fieldId,
          normalizedLabel: newNormalizedLabel,
          id: { not: optionId },
        },
      });

      if (duplicate) {
        throw new ConflictException(
          `Ya existe otra opción con el nombre '${duplicate.label}' para el campo '${field.label}'`,
        );
      }
    }

    const updatedOption = await this.prisma.$transaction(async (tx) => {
      const updated = await tx.productFieldOption.update({
        where: { id: optionId },
        data: {
          label: newLabel,
          normalizedLabel: newNormalizedLabel,
          sortOrder: dto.sortOrder !== undefined ? dto.sortOrder : undefined,
          isActive: dto.isActive !== undefined ? dto.isActive : undefined,
        },
      });

      // Si se renombró, actualizar la etiqueta en todos los productos que la usan
      if (isRenaming) {
        await tx.$executeRawUnsafe(
          `UPDATE "pos_products"
           SET "attributes" = jsonb_set(
             "attributes"::jsonb,
             ARRAY[$1],
             to_jsonb($2::text)
           ),
           "updatedAt" = NOW()
           WHERE "businessId" = $3
             AND ("attributes"->>$1 = $4 OR "attributes"->>$5 = $6);`,
          field.key,
          newLabel,
          businessId,
          option.label,
          `${field.key}_id`,
          option.id,
        );

        await tx.productFieldDefinition.update({
          where: { id: fieldId },
          data: { updatedAt: new Date() },
        });
      }

      return updated;
    });
    invalidateProductFieldsCache(businessId);
    return updatedOption;
  }

  async deactivateOption(businessId: string, fieldId: string, optionId: string) {
    return this.updateOption(businessId, fieldId, optionId, { isActive: false });
  }

  async activateOption(businessId: string, fieldId: string, optionId: string) {
    return this.updateOption(businessId, fieldId, optionId, { isActive: true });
  }

  async deleteOption(businessId: string, fieldId: string, optionId: string) {
    const field = await this.findOne(businessId, fieldId);
    const option = await this.prisma.productFieldOption.findFirst({
      where: { id: optionId, fieldDefinitionId: fieldId, businessId },
    });
    if (!option) {
      throw new NotFoundException(`Opción con ID '${optionId}' no encontrada`);
    }

    const inUseResult = await this.prisma.$queryRawUnsafe<any[]>(
      `SELECT COUNT(*)::int AS count
       FROM "pos_products"
       WHERE "businessId" = $1
         AND ("attributes"->>$2 = $3 OR "attributes"->>$4 = $5);`,
      businessId,
      field.key,
      option.label,
      `${field.key}_id`,
      option.id,
    );

    const productCount = Number(inUseResult[0]?.count ?? 0);
    if (productCount > 0) {
      throw new ConflictException({
        statusCode: 409,
        error: 'Conflict',
        code: 'OPTION_HAS_PRODUCTS',
        message: `No se puede eliminar la opción '${option.label}' porque está asignada a ${productCount} producto(s). Puede unirla con otra opción o desactivarla.`,
        productCount,
      });
    }

    const deletedOption = await this.prisma.$transaction(async (tx) => {
      const deleted = await tx.productFieldOption.delete({
        where: { id: optionId },
      });

      // Invalidar catálogo offline tocando updatedAt en la definición del campo
      await tx.productFieldDefinition.update({
        where: { id: fieldId },
        data: { updatedAt: new Date() },
      });

      return deleted;
    });
    invalidateProductFieldsCache(businessId);
    return deletedOption;
  }

  async mergeOptions(
    businessId: string,
    fieldId: string,
    sourceOptionId: string,
    targetOptionId: string,
  ) {
    if (sourceOptionId === targetOptionId) {
      throw new BadRequestException('La opción de origen y destino no pueden ser la misma');
    }

    const field = await this.findOne(businessId, fieldId);

    const [sourceOption, targetOption] = await Promise.all([
      this.prisma.productFieldOption.findFirst({
        where: { id: sourceOptionId, fieldDefinitionId: fieldId, businessId },
      }),
      this.prisma.productFieldOption.findFirst({
        where: { id: targetOptionId, fieldDefinitionId: fieldId, businessId },
      }),
    ]);

    if (!sourceOption) {
      throw new NotFoundException(`Opción de origen con ID '${sourceOptionId}' no encontrada`);
    }
    if (!targetOption) {
      throw new NotFoundException(`Opción de destino con ID '${targetOptionId}' no encontrada`);
    }

    const mergeRes = await this.prisma.$transaction(async (tx) => {
      // 1. Actualizar atributos e ID en todos los productos que usen la opción origen
      const affectedProducts = await tx.$executeRawUnsafe(
        `UPDATE "pos_products"
         SET "attributes" = jsonb_set(
           jsonb_set(
             COALESCE("attributes", '{}'::jsonb),
             ARRAY[$1],
             to_jsonb($2::text)
           ),
           ARRAY[$3],
           to_jsonb($4::text)
         ),
         "updatedAt" = NOW()
         WHERE "businessId" = $5
           AND ("attributes"->>$1 = $6 OR "attributes"->>$3 = $7);`,
        field.key,
        targetOption.label,
        `${field.key}_id`,
        targetOption.id,
        businessId,
        sourceOption.label,
        sourceOption.id,
      );

      // 2. Eliminar la opción origen
      await tx.productFieldOption.delete({
        where: { id: sourceOptionId },
      });

      // 3. Invalidar catálogo offline tocando updatedAt en la opción destino y en el campo
      await tx.productFieldOption.update({
        where: { id: targetOptionId },
        data: { updatedAt: new Date() },
      });

      await tx.productFieldDefinition.update({
        where: { id: fieldId },
        data: { updatedAt: new Date() },
      });

      return {
        success: true,
        merged: true,
        sourceOptionId,
        sourceOptionLabel: sourceOption.label,
        targetOptionId,
        targetOptionLabel: targetOption.label,
        affectedProducts: Number(affectedProducts),
      };
    });
    invalidateProductFieldsCache(businessId);
    return mergeRes;
  }

  async reorderOptions(businessId: string, fieldId: string, optionIds: string[]) {
    await this.findOne(businessId, fieldId);
    const options = await this.prisma.productFieldOption.findMany({
      where: {
        businessId,
        fieldDefinitionId: fieldId,
        id: { in: optionIds },
      },
      select: { id: true },
    });

    if (options.length !== optionIds.length) {
      throw new BadRequestException('Algunos IDs de opciones no pertenecen a este campo');
    }

    await this.prisma.$transaction(
      optionIds.map((id, index) =>
        this.prisma.productFieldOption.update({
          where: { id },
          data: { sortOrder: index },
        }),
      ),
    );

    invalidateProductFieldsCache(businessId);
    return this.findOptions(businessId, fieldId);
  }

  // ========================================================
  // Aplicar Plantilla de Industria y Migración de Textos
  // ========================================================

  async applyIndustryTemplate(businessId: string) {
    const business = await this.prisma.business.findUnique({
      where: { id: businessId },
      include: {
        industry: {
          include: {
            fieldTemplates: { orderBy: { order: 'asc' } },
          },
        },
      },
    });

    if (!business || !business.industry) {
      throw new BadRequestException('El negocio no tiene una industria asignada');
    }

    const templates = business.industry.fieldTemplates;
    const existingFields = await this.prisma.productFieldDefinition.findMany({
      where: { businessId },
    });
    const fieldMap = new Map(existingFields.map((f) => [f.key, f]));

    const appliedFields: any[] = [];
    let totalMigratedOptions = 0;

    for (const tmpl of templates) {
      const existing = fieldMap.get(tmpl.key);
      if (existing) {
        const shouldUpgrade =
          tmpl.dataType === ProductFieldDataType.LIST &&
          existing.dataType !== ProductFieldDataType.LIST;

        await this.prisma.productFieldDefinition.update({
          where: { id: existing.id },
          data: {
            dataType: tmpl.dataType,
            allowCreateInline: tmpl.allowCreateInline ?? true,
            label: tmpl.label,
          },
        });
        appliedFields.push({ key: tmpl.key, action: shouldUpgrade ? 'UPGRADED_TO_LIST' : 'UPDATED' });

        if (shouldUpgrade) {
          const migRes = await this.migrateExistingTextValuesToOptions(businessId, existing.id);
          totalMigratedOptions += migRes.createdOptions;
        }
      } else {
        const activeCount = await this.prisma.productFieldDefinition.count({
          where: { businessId, isActive: true },
        });
        if (activeCount < MAX_ACTIVE_PRODUCT_FIELDS) {
          await this.prisma.productFieldDefinition.create({
            data: {
              businessId,
              key: tmpl.key,
              label: tmpl.label,
              dataType: tmpl.dataType,
              required: tmpl.required,
              options: tmpl.options as any,
              helpText: tmpl.helpText ?? null,
              order: tmpl.order,
              searchable: tmpl.searchable,
              showInPos: tmpl.showInPos,
              allowCreateInline: tmpl.allowCreateInline ?? true,
              isActive: true,
            },
          });
          appliedFields.push({ key: tmpl.key, action: 'CREATED' });
        }
      }
    }

    invalidateProductFieldsCache(businessId);
    return {
      businessId,
      industry: business.industry.name,
      appliedFields,
      totalMigratedOptions,
    };
  }

  async migrateExistingTextValuesToOptions(businessId: string, fieldId?: string) {
    const fields = await this.prisma.productFieldDefinition.findMany({
      where: {
        businessId,
        dataType: ProductFieldDataType.LIST,
        ...(fieldId ? { id: fieldId } : {}),
      },
    });

    let totalCreatedOptions = 0;
    let totalUpdatedProducts = 0;
    const details: any[] = [];

    for (const field of fields) {
      const products = await this.prisma.product.findMany({
        where: {
          businessId,
          NOT: { attributes: { equals: {} } },
        },
        select: { id: true, attributes: true },
      });

      const prodsWithVal = products.filter((p) => {
        const raw = (p.attributes as any)?.[field.key];
        return typeof raw === 'string' && raw.trim().length > 0;
      });

      const groups = new Map<string, { variants: Map<string, number>; productIds: string[] }>();
      for (const p of prodsWithVal) {
        const raw = String((p.attributes as any)[field.key]).trim();
        const norm = normalizeOptionLabel(raw);
        if (!norm) continue;
        if (!groups.has(norm)) {
          groups.set(norm, { variants: new Map<string, number>(), productIds: [] });
        }
        const g = groups.get(norm)!;
        g.productIds.push(p.id);
        g.variants.set(raw, (g.variants.get(raw) || 0) + 1);
      }

      let fieldCreated = 0;
      for (const [norm, g] of groups.entries()) {
        const variantList = Array.from(g.variants.entries()).map(([label, count]) => ({ label, count }));
        const bestLabel = pickBestOptionLabel(variantList);

        let opt = await this.prisma.productFieldOption.findUnique({
          where: {
            businessId_fieldDefinitionId_normalizedLabel: {
              businessId,
              fieldDefinitionId: field.id,
              normalizedLabel: norm,
            },
          },
        });

        if (!opt) {
          const last = await this.prisma.productFieldOption.findFirst({
            where: { businessId, fieldDefinitionId: field.id },
            orderBy: { sortOrder: 'desc' },
            select: { sortOrder: true },
          });
          const nextOrder = (last?.sortOrder ?? -1) + 1;

          opt = await this.prisma.productFieldOption.create({
            data: {
              businessId,
              fieldDefinitionId: field.id,
              label: bestLabel,
              normalizedLabel: norm,
              sortOrder: nextOrder,
              isActive: true,
            },
          });
          fieldCreated++;
          totalCreatedOptions++;
        } else if (opt.label !== bestLabel) {
          opt = await this.prisma.productFieldOption.update({
            where: { id: opt.id },
            data: { label: bestLabel },
          });
        }

        for (const pId of g.productIds) {
          await this.prisma.$executeRawUnsafe(
            `UPDATE "pos_products"
             SET "attributes" = jsonb_set(
               jsonb_set(
                 "attributes"::jsonb,
                 ARRAY[$1],
                 to_jsonb($2::text)
               ),
               ARRAY[$3],
               to_jsonb($4::text)
             ),
             "updatedAt" = NOW()
             WHERE "id" = $5;`,
            field.key,
            bestLabel,
            `${field.key}_id`,
            opt.id,
            pId,
          );
          totalUpdatedProducts++;
        }
      }

      details.push({
        fieldKey: field.key,
        fieldLabel: field.label,
        distinctValuesFound: groups.size,
        optionsCreated: fieldCreated,
        productsMigrated: prodsWithVal.length,
      });
    }

    invalidateProductFieldsCache(businessId);

    return {
      businessId,
      createdOptions: totalCreatedOptions,
      updatedProducts: totalUpdatedProducts,
      details,
    };
  }
}

