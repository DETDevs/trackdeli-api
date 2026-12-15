import { IsNumber, Min, Max, IsOptional, IsString, MaxLength, Length, IsEnum, IsInt, IsIn, ValidateIf } from 'class-validator';
import { PosVertical } from '@prisma/client';
import {
  WARRANTY_LIMIT_ACTIONS,
  WARRANTY_MAX_REPLACEMENTS_MAX,
  WARRANTY_MAX_REPLACEMENTS_MIN,
  WARRANTY_REPLACEMENT_POLICIES,
  WarrantyLimitAction,
  WarrantyReplacementPolicy,
} from '../../../../common/utils/warranty.util';

export class UpdatePosSettingsDto {
  @IsOptional()
  @IsEnum(PosVertical)
  posVertical?: PosVertical;

  @IsOptional()
  @IsInt()
  @Min(2)
  @Max(50)
  gridColumns?: number;

  @IsOptional()
  @IsInt()
  @Min(2)
  @Max(50)
  gridRows?: number;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(100)
  taxRate?: number;

  @IsOptional()
  taxEnabled?: boolean;

  @IsOptional()
  taxIncluded?: boolean;

  @IsOptional()
  wholesale_enabled?: boolean;

  @IsOptional()
  wholesaleEnabled?: boolean;

  @IsOptional()
  @IsString()
  @Length(1, 10)
  invoicePrefix?: string;

  @IsOptional()
  @IsString()
  @MaxLength(300)
  posAddress?: string;

  @IsOptional()
  @IsString()
  @MaxLength(30)
  posPhone?: string;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  posFooter?: string;

  @IsOptional()
  @IsIn(WARRANTY_REPLACEMENT_POLICIES, {
    message:
      'La política de reemplazo de garantía debe ser CONTINUE_ORIGINAL, RESTART o NONE.',
  })
  warrantyReplacementPolicy?: WarrantyReplacementPolicy;

  @IsOptional()
  @ValidateIf((_, v) => v !== null && v !== undefined)
  @IsInt({ message: 'El límite de reemplazos por unidad debe ser un número entero.' })
  @Min(WARRANTY_MAX_REPLACEMENTS_MIN, {
    message: 'El límite de reemplazos por unidad debe estar entre 1 y 10.',
  })
  @Max(WARRANTY_MAX_REPLACEMENTS_MAX, {
    message: 'El límite de reemplazos por unidad debe estar entre 1 y 10.',
  })
  warrantyMaxReplacementsPerUnit?: number | null;

  @IsOptional()
  @IsIn(WARRANTY_LIMIT_ACTIONS, {
    message: 'La acción al alcanzar el límite debe ser BLOCK o REQUIRE_AUTHORIZATION.',
  })
  warrantyLimitAction?: WarrantyLimitAction;

  /**
   * DEPRECATED: Configuración de estación (impresora)
   * Estos campos ahora viven localmente en cada caja.
   * Se mantienen temporalmente por compatibilidad con clientes viejos.
   */
  @IsOptional()
  printerIp?: string;

  @IsOptional()
  printerPort?: string | number;

  @IsOptional()
  printerCopies?: number;

  @IsOptional()
  openDrawer?: boolean;

  @IsOptional()
  autoPrint?: boolean;

  @IsOptional()
  paperWidth?: string | number;
}

