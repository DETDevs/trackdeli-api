import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class RegisterPushTokenDto {
  @IsNotEmpty({ message: 'El token FCM es requerido.' })
  @IsString({ message: 'El token FCM debe ser un texto válido.' })
  @MaxLength(512, { message: 'El token FCM excede la longitud permitida.' })
  token: string;

  @IsOptional()
  @IsString()
  @MaxLength(50)
  appVersion?: string;

  @IsOptional()
  @IsIn(['android', 'ios'], {
    message: 'La plataforma debe ser android o ios.',
  })
  platform?: 'android' | 'ios';

  @IsOptional()
  @Type(() => Number)
  @IsInt({ message: 'channelVersion debe ser un número entero.' })
  @Min(1, { message: 'channelVersion debe ser al menos 1.' })
  @Max(99, { message: 'channelVersion no es válido.' })
  channelVersion?: number;
}
