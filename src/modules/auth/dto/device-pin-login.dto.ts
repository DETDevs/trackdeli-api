import { IsNotEmpty, IsString, MaxLength } from 'class-validator';

export class DevicePinLoginDto {
  @IsString({ message: 'El identificador de la computadora es obligatorio.' })
  @IsNotEmpty({ message: 'El identificador de la computadora es obligatorio.' })
  @MaxLength(100)
  deviceId: string;

  @IsString({ message: 'El secreto de la computadora es obligatorio.' })
  @IsNotEmpty({ message: 'El secreto de la computadora es obligatorio.' })
  @MaxLength(200)
  deviceSecret: string;

  @IsString({ message: 'El usuario es obligatorio.' })
  @IsNotEmpty({ message: 'El usuario es obligatorio.' })
  @MaxLength(100)
  userId: string;

  @IsString({ message: 'El PIN es obligatorio.' })
  @IsNotEmpty({ message: 'El PIN es obligatorio.' })
  @MaxLength(20)
  pin: string;
}
