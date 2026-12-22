import { IsNotEmpty, IsString, MaxLength, MinLength } from 'class-validator';

export class ChangePasswordDto {
  @IsString({ message: 'Ingresá tu contraseña actual.' })
  @IsNotEmpty({ message: 'Ingresá tu contraseña actual.' })
  currentPassword: string;

  @IsString({ message: 'Ingresá una nueva contraseña válida.' })
  @MinLength(6, { message: 'La nueva contraseña debe tener al menos 6 caracteres.' })
  @MaxLength(128, { message: 'La nueva contraseña no puede superar los 128 caracteres.' })
  newPassword: string;
}
