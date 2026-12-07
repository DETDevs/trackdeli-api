import { IsNotEmpty, IsString, MaxLength } from 'class-validator';
import { SanitizeText } from '../../../../common/decorators/sanitize-text.decorator';

export class CancelTransferDto {
  @SanitizeText()
  @IsString({ message: 'El motivo de anulación es obligatorio.' })
  @IsNotEmpty({ message: 'El motivo de anulación es obligatorio.' })
  @MaxLength(500, {
    message: 'El motivo de anulación no puede superar los 500 caracteres.',
  })
  cancelReason: string;
}
