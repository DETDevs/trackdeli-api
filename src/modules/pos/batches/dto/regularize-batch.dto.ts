import {
  IsEnum,
  IsNotEmpty,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
} from 'class-validator';
import { SanitizeText } from '../../../../common/decorators/sanitize-text.decorator';
import { IsValidExpiryDate } from '../../../../common/utils/expiry-date.util';

export enum RegularizeBatchMode {
  CREATE_BATCH = 'CREATE_BATCH',
  ASSIGN_TO_BATCH = 'ASSIGN_TO_BATCH',
  MATCH_BATCHES = 'MATCH_BATCHES',
  REDUCE_BATCH = 'REDUCE_BATCH',
}

export class RegularizeBatchDto {
  @IsEnum(RegularizeBatchMode, {
    message:
      'El modo de regularización debe ser CREATE_BATCH, ASSIGN_TO_BATCH, MATCH_BATCHES o REDUCE_BATCH',
  })
  mode: RegularizeBatchMode;

  @IsOptional()
  @SanitizeText()
  @IsString()
  @MaxLength(100, {
    message: 'El número de lote no puede superar los 100 caracteres',
  })
  batchNumber?: string;

  @IsOptional()
  @IsString()
  @Matches(/^\d{4}-\d{2}-\d{2}$/, {
    message: 'La fecha de vencimiento debe tener formato YYYY-MM-DD',
  })
  @IsValidExpiryDate()
  expiryDate?: string | null;

  @IsOptional()
  @IsString()
  batchId?: string;

  @SanitizeText()
  @IsString({ message: 'El motivo es obligatorio' })
  @IsNotEmpty({ message: 'El motivo es obligatorio' })
  @MaxLength(500, {
    message: 'El motivo no puede superar los 500 caracteres',
  })
  reason: string;
}
