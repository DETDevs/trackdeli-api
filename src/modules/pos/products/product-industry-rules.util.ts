import { BadRequestException } from '@nestjs/common';

export type PharmacyItemType = 'MEDICINE' | 'SUPPLY';
export const PHARMACY_ITEM_TYPES: readonly PharmacyItemType[] = ['MEDICINE', 'SUPPLY'] as const;

export const PHARMACY_CLINICAL_FIELD_KEYS = new Set<string>([
  'laboratorio',
  'principio_activo',
  'presentacion',
]);

export const NON_MEDICINE_CATEGORY_KEYWORDS = [
  'insumo',
  'material',
  'curacion',
  'higiene',
  'cuidado personal',
  'cosmetico',
  'bebe',
  'panal',
  'equipo',
  'accesorio',
] as const;

export function isPharmacyIndustry(industryCode: string | undefined | null): boolean {
  return (industryCode || '').trim().toLowerCase() === 'farmacia';
}

export function normalizeTextForMatch(raw: string | undefined | null): string {
  if (!raw) return '';
  return String(raw)
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '');
}

export function inferIsMedicineCategoryFromName(name: string | undefined | null): boolean {
  const norm = normalizeTextForMatch(name);
  if (!norm) return true;
  return !NON_MEDICINE_CATEGORY_KEYWORDS.some((kw) => norm.includes(kw));
}

export function resolvePharmacyItemTypeForCategory(
  category?: { isMedicineCategory?: boolean | null } | null,
): PharmacyItemType {
  return category?.isMedicineCategory === false ? 'SUPPLY' : 'MEDICINE';
}

export function parsePharmacyItemType(
  raw: unknown,
): { provided: boolean; value: PharmacyItemType | null; valid: boolean } {
  if (raw === undefined || raw === null) {
    return { provided: false, value: null, valid: true };
  }
  const str = String(raw).trim();
  if (!str) {
    return { provided: false, value: null, valid: true };
  }
  const norm = normalizeTextForMatch(str);
  if (norm === 'medicine' || norm === 'medicamento' || norm === 'medicamentos') {
    return { provided: true, value: 'MEDICINE', valid: true };
  }
  if (
    norm === 'supply' ||
    norm === 'insumo' ||
    norm === 'insumos' ||
    norm === 'insumo o articulo' ||
    norm === 'articulo' ||
    norm === 'articulos'
  ) {
    return { provided: true, value: 'SUPPLY', valid: true };
  }
  return { provided: true, value: null, valid: false };
}

export function parsePharmacyItemTypeOrThrow(raw: unknown): PharmacyItemType | null {
  const parsed = parsePharmacyItemType(raw);
  if (!parsed.valid) {
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      code: 'INVALID_PHARMACY_ITEM_TYPE',
      message: 'El tipo de producto de farmacia debe ser MEDICINE (Medicamento) o SUPPLY (Insumo).',
    });
  }
  return parsed.value;
}

/**
 * Para insumos de farmacia (SUPPLY): principio_activo se guarda vacío y requiere_receta siempre en false.
 * No toca laboratorio ni presentacion (son opcionales).
 */
export function applySupplyAttributesSanitization(
  attrs: Record<string, any> | undefined | null,
): Record<string, any> {
  const next: Record<string, any> =
    attrs && typeof attrs === 'object' && !Array.isArray(attrs) ? { ...attrs } : {};
  next.principio_activo = '';
  next.requiere_receta = false;
  delete next.activeIngredient;
  delete next.active_ingredient;
  return next;
}

export interface RequiredFieldDef {
  key: string;
  aliases?: string[];
  label: string;
  source: 'core' | 'attributes';
  type: 'text' | 'number_gt_zero' | 'number_gte_zero' | 'supplier';
}

export const REQUIRED_PRODUCT_FIELDS_BY_INDUSTRY: Record<string, RequiredFieldDef[]> = {
  farmacia: [
    { key: 'name', label: 'Nombre del producto', source: 'core', type: 'text' },
    { key: 'laboratorio', aliases: ['laboratory'], label: 'Laboratorio', source: 'attributes', type: 'text' },
    { key: 'presentacion', aliases: ['presentation'], label: 'Presentación', source: 'attributes', type: 'text' },
    { key: 'principio_activo', aliases: ['activeIngredient', 'active_ingredient'], label: 'Principio activo', source: 'attributes', type: 'text' },
    { key: 'listPrice', aliases: ['list_price'], label: 'Precio de etiqueta', source: 'core', type: 'number_gt_zero' },
    { key: 'cost', label: 'Costo', source: 'core', type: 'number_gt_zero' },
    { key: 'price', label: 'Precio de venta', source: 'core', type: 'number_gt_zero' },
    { key: 'stock', aliases: ['currentStock'], label: 'Stock actual', source: 'core', type: 'number_gte_zero' },
    { key: 'minStock', aliases: ['min_stock'], label: 'Stock mínimo', source: 'core', type: 'number_gte_zero' },
    { key: 'supplierId', aliases: ['supplier_id'], label: 'Proveedor', source: 'core', type: 'supplier' },
  ],
};

/**
 * Normaliza los campos de farmacia enviados en la raíz del DTO hacia attributes
 */
export function normalizePharmacyAttributes(dto: any): void {
  if (!dto || typeof dto !== 'object') return;
  dto.attributes = dto.attributes && typeof dto.attributes === 'object' && !Array.isArray(dto.attributes)
    ? { ...dto.attributes }
    : {};

  if (dto.laboratorio && !dto.attributes.laboratorio) dto.attributes.laboratorio = dto.laboratorio;
  if (dto.laboratory && !dto.attributes.laboratorio) dto.attributes.laboratorio = dto.laboratory;
  if (dto.presentacion && !dto.attributes.presentacion) dto.attributes.presentacion = dto.presentacion;
  if (dto.presentation && !dto.attributes.presentacion) dto.attributes.presentacion = dto.presentation;
  if (dto.principio_activo && !dto.attributes.principio_activo) dto.attributes.principio_activo = dto.principio_activo;
  if (dto.activeIngredient && !dto.attributes.principio_activo) dto.attributes.principio_activo = dto.activeIngredient;
  if (dto.active_ingredient && !dto.attributes.principio_activo) dto.attributes.principio_activo = dto.active_ingredient;
}

/**
 * Extrae el valor de un campo ya sea de core o de attributes
 */
export function getFieldValue(dto: any, rule: RequiredFieldDef): any {
  if (rule.source === 'attributes') {
    const attrs = dto.attributes && typeof dto.attributes === 'object' ? dto.attributes : {};
    let val = attrs[rule.key];
    if (val !== undefined && val !== null && val !== '') return val;
    if (rule.aliases) {
      for (const alias of rule.aliases) {
        val = attrs[alias];
        if (val !== undefined && val !== null && val !== '') return val;
      }
    }
    // Revisar también si vino en la raíz
    val = dto[rule.key];
    if (val !== undefined && val !== null && val !== '') return val;
    if (rule.aliases) {
      for (const alias of rule.aliases) {
        val = dto[alias];
        if (val !== undefined && val !== null && val !== '') return val;
      }
    }
    return undefined;
  }

  // source === 'core'
  let val = dto[rule.key];
  if (val !== undefined && val !== null && val !== '') return val;
  if (rule.aliases) {
    for (const alias of rule.aliases) {
      val = dto[alias];
      if (val !== undefined && val !== null && val !== '') return val;
    }
  }
  return val;
}

/**
 * Valida un valor individual según su tipo de regla
 */
export function isFieldValueValid(val: any, rule: RequiredFieldDef, supplierValid = true): boolean {
  if (val === undefined || val === null) return false;

  switch (rule.type) {
    case 'text':
      if (typeof val === 'string') return val.trim().length > 0;
      if (typeof val === 'object' && val !== null) {
        return Boolean(val.label || val.id || val.name);
      }
      return false;

    case 'number_gt_zero': {
      const num = typeof val === 'number' ? val : Number(val);
      return !isNaN(num) && num > 0;
    }

    case 'number_gte_zero': {
      const num = typeof val === 'number' ? val : Number(val);
      return !isNaN(num) && num >= 0;
    }

    case 'supplier': {
      const str = String(val).trim();
      return str.length > 0 && supplierValid;
    }

    default:
      return true;
  }
}

export interface IndustryValidationOptions {
  useListPrice?: boolean;
  pharmacyItemType?: PharmacyItemType | null;
  existingProduct?: any;
  switchedToMedicine?: boolean;
}

/**
 * Valida creación de producto según rubro de negocio.
 * Arroja BadRequestException con { code: 'PRODUCT_REQUIRED_FIELDS', fields: [...] } si falta alguno.
 */
export function validateProductCreationForIndustry(
  industryCode: string | undefined | null,
  productType: string | undefined | null,
  dto: any,
  supplierValid = true,
  options?: IndustryValidationOptions,
): void {
  const normIndustry = (industryCode || '').trim().toLowerCase();
  const rules = REQUIRED_PRODUCT_FIELDS_BY_INDUSTRY[normIndustry];
  if (!rules || rules.length === 0) return;

  const normType = (productType || dto.type || 'PRODUCT').trim().toUpperCase();
  if (normType !== 'PRODUCT') {
    // Servicios y combos no llevan laboratorio, presentación, principio activo, stock, proveedor ni costo obligatorios
    return;
  }

  normalizePharmacyAttributes(dto);

  const useListPrice = Boolean(options?.useListPrice);
  const isSupply = normIndustry === 'farmacia' && options?.pharmacyItemType === 'SUPPLY';
  const missingFields: string[] = [];
  const missingLabels: string[] = [];

  for (const rule of rules) {
    if (rule.key === 'listPrice' && !useListPrice) {
      continue;
    }
    if (isSupply && PHARMACY_CLINICAL_FIELD_KEYS.has(rule.key)) {
      continue;
    }
    const val = getFieldValue(dto, rule);
    const isValid = isFieldValueValid(val, rule, supplierValid);
    if (!isValid) {
      missingFields.push(rule.key);
      missingLabels.push(rule.label);
    }
  }

  if (missingFields.length > 0) {
    const scopeLabel =
      normIndustry === 'farmacia' && !isSupply
        ? 'medicamentos'
        : `el rubro ${normIndustry}`;
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      code: 'PRODUCT_REQUIRED_FIELDS',
      message: `Faltan campos obligatorios para ${scopeLabel}: ${missingLabels.join(', ')}.`,
      fields: missingFields,
    });
  }
}

/**
 * Valida edición de producto según rubro de negocio.
 * - En farmacia SUPPLY: relaja laboratorio, presentacion y principio_activo.
 * - En farmacia MEDICINE: valida campos enviados y, si cambia a MEDICINE (o edita atributos),
 *   valida que el estado resultante tenga los 3 campos clínicos completos.
 */
export function validateProductUpdateForIndustry(
  industryCode: string | undefined | null,
  productType: string | undefined | null,
  dto: any,
  supplierValid = true,
  options?: IndustryValidationOptions,
): void {
  const normIndustry = (industryCode || '').trim().toLowerCase();
  const rules = REQUIRED_PRODUCT_FIELDS_BY_INDUSTRY[normIndustry];
  if (!rules || rules.length === 0) return;

  const normType = (productType || dto.type || 'PRODUCT').trim().toUpperCase();
  if (normType !== 'PRODUCT') return;

  normalizePharmacyAttributes(dto);

  const useListPrice = Boolean(options?.useListPrice);
  const isSupply = normIndustry === 'farmacia' && options?.pharmacyItemType === 'SUPPLY';
  const isMedicine = normIndustry === 'farmacia' && !isSupply;
  const switchedToMedicine = Boolean(options?.switchedToMedicine);
  const existingAttrs =
    options?.existingProduct?.attributes &&
    typeof options.existingProduct.attributes === 'object' &&
    !Array.isArray(options.existingProduct.attributes)
      ? options.existingProduct.attributes
      : {};

  const invalidFields: string[] = [];
  const invalidLabels: string[] = [];

  for (const rule of rules) {
    if (rule.key === 'listPrice' && !useListPrice) {
      continue;
    }
    if (isSupply && PHARMACY_CLINICAL_FIELD_KEYS.has(rule.key)) {
      continue;
    }

    // Verificar si el campo fue enviado en la petición
    let isProvided = false;
    let val: any = undefined;

    if (rule.source === 'attributes') {
      const attrs = dto.attributes;
      if (attrs && typeof attrs === 'object' && !Array.isArray(attrs)) {
        if (attrs[rule.key] !== undefined) {
          isProvided = true;
          val = attrs[rule.key];
        } else if (rule.aliases) {
          for (const alias of rule.aliases) {
            if (attrs[alias] !== undefined) {
              isProvided = true;
              val = attrs[alias];
              break;
            }
          }
        }
      }
      if (!isProvided) {
        if (dto[rule.key] !== undefined) {
          isProvided = true;
          val = dto[rule.key];
        } else if (rule.aliases) {
          for (const alias of rule.aliases) {
            if (dto[alias] !== undefined) {
              isProvided = true;
              val = dto[alias];
              break;
            }
          }
        }
      }
    } else {
      // core
      if (dto[rule.key] !== undefined) {
        isProvided = true;
        val = dto[rule.key];
      } else if (rule.aliases) {
        for (const alias of rule.aliases) {
          if (dto[alias] !== undefined) {
            isProvided = true;
            val = dto[alias];
            break;
          }
        }
      }
    }

    if (isProvided) {
      const isValid = isFieldValueValid(val, rule, supplierValid);
      if (!isValid) {
        invalidFields.push(rule.key);
        invalidLabels.push(rule.label);
      }
    } else if (
      isMedicine &&
      switchedToMedicine &&
      PHARMACY_CLINICAL_FIELD_KEYS.has(rule.key)
    ) {
      // Al pasar de SUPPLY a MEDICINE, validar el estado resultante combinando con atributos existentes
      const existingVal = getFieldValue({ attributes: existingAttrs }, rule);
      const isValid = isFieldValueValid(existingVal, rule, supplierValid);
      if (!isValid) {
        invalidFields.push(rule.key);
        invalidLabels.push(rule.label);
      }
    }
  }

  if (invalidFields.length > 0) {
    const scopeLabel = isMedicine ? 'medicamentos' : `el rubro ${normIndustry}`;
    throw new BadRequestException({
      statusCode: 400,
      error: 'Bad Request',
      code: 'PRODUCT_REQUIRED_FIELDS',
      message: `Faltan o no son válidos campos obligatorios para ${scopeLabel}: ${invalidLabels.join(', ')}.`,
      fields: invalidFields,
    });
  }
}

