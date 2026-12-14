import { IsOptional, IsString, IsUUID, MaxLength, ValidateIf } from 'class-validator';

export class UpdateSaleSellerDto {
  /**
   * UUID del nuevo vendedor activo del negocio, o `null` para dejar la venta sin vendedor.
   */
  @ValidateIf((_, value) => value !== null)
  @IsUUID('4', { message: 'El identificador del vendedor debe ser un UUID válido o null.' })
  sellerId: string | null;

  @IsOptional()
  @IsString({ message: 'El motivo debe ser texto.' })
  @MaxLength(300, { message: 'El motivo no puede superar los 300 caracteres.' })
  reason?: string;
}
