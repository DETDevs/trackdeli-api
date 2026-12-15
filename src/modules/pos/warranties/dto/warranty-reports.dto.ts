import { IsIn, IsInt, IsOptional, IsString, Max, Min } from 'class-validator';
import { Type } from 'class-transformer';
import {
  WARRANTY_CLAIM_DECISIONS,
  WARRANTY_DAMAGED_UNIT_STATUSES,
} from '../../../../common/utils/warranty.util';

export const WARRANTY_CASES_DATE_BASES = ['claim', 'resolution', 'open'] as const;
export type WarrantyCasesDateBasis = (typeof WARRANTY_CASES_DATE_BASES)[number];

export const WARRANTY_REPORT_FORMATS = ['json', 'csv', 'xlsx'] as const;
export type WarrantyReportFormat = (typeof WARRANTY_REPORT_FORMATS)[number];

export const WARRANTY_EXPORT_VIEWS = [
  'expiringSoon',
  'supplierRejections',
  'supplierResponseTime',
  'topClaimCustomers',
] as const;
export type WarrantyExportView = (typeof WARRANTY_EXPORT_VIEWS)[number];

export class WarrantyCasesReportQueryDto {
  @IsOptional()
  @IsString()
  businessId?: string;

  @IsOptional()
  @IsString()
  from?: string;

  @IsOptional()
  @IsString()
  to?: string;

  @IsOptional()
  @IsString()
  @IsIn(WARRANTY_CASES_DATE_BASES, {
    message: 'El parámetro "dateBasis" debe ser "claim", "resolution" u "open".',
  })
  dateBasis?: WarrantyCasesDateBasis;

  @IsOptional()
  @IsString()
  @IsIn(WARRANTY_CLAIM_DECISIONS, {
    message: 'El estado del reclamo debe ser PENDING, APPROVED o REJECTED.',
  })
  status?: 'PENDING' | 'APPROVED' | 'REJECTED';

  @IsOptional()
  @IsString()
  @IsIn(WARRANTY_DAMAGED_UNIT_STATUSES, {
    message:
      'El estado del proveedor debe ser PENDING_SUPPLIER, SENT_TO_SUPPLIER, RESOLVED_REPLACED, RESOLVED_CREDIT o RESOLVED_REJECTED.',
  })
  supplierStatus?:
    | 'PENDING_SUPPLIER'
    | 'SENT_TO_SUPPLIER'
    | 'RESOLVED_REPLACED'
    | 'RESOLVED_CREDIT'
    | 'RESOLVED_REJECTED';

  @IsOptional()
  @IsString()
  supplierId?: string;

  @IsOptional()
  @IsString()
  productId?: string;

  @IsOptional()
  @IsString()
  customer?: string;

  @IsOptional()
  @IsString()
  q?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;

  @IsOptional()
  @IsString()
  @IsIn(WARRANTY_REPORT_FORMATS, {
    message: 'El formato debe ser json, csv o xlsx.',
  })
  format?: WarrantyReportFormat;
}

export class WarrantyReportViewExportQueryDto {
  @IsOptional()
  @IsString()
  businessId?: string;

  @IsString({ message: 'Debés indicar la vista a exportar.' })
  @IsIn(WARRANTY_EXPORT_VIEWS, {
    message:
      'La vista debe ser expiringSoon, supplierRejections, supplierResponseTime o topClaimCustomers.',
  })
  view: WarrantyExportView;

  @IsOptional()
  @IsString()
  @IsIn(['csv', 'xlsx'], {
    message: 'El formato de exportación debe ser csv o xlsx.',
  })
  format?: 'csv' | 'xlsx';

  @IsOptional()
  @IsString()
  from?: string;

  @IsOptional()
  @IsString()
  to?: string;
}
