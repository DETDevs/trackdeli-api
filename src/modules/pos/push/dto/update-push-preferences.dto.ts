import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Max,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import {
  ALL_PUSH_CATEGORIES,
  PushCategory,
  REMINDER_FREQUENCIES,
  ReminderFrequency,
  SCHEDULED_ALERT_FREQUENCIES,
  SCHEDULED_ALERT_KEYS,
  ScheduledAlertFrequency,
  ScheduledAlertKey,
} from '../push.constants';

const HH_MM_REGEX = /^([01]\d|2[0-3]):[0-5]\d$/;
const HALF_HOUR_REGEX = /^([01]\d|2[0-3]):(00|30)$/;

export class ScheduledAlertPreferenceDto {
  @IsIn(SCHEDULED_ALERT_KEYS, {
    message: 'La clave del aviso programado no es válida.',
  })
  key: ScheduledAlertKey;

  @IsIn(SCHEDULED_ALERT_FREQUENCIES, {
    message: 'La frecuencia debe ser DAILY, EVERY_3_DAYS, WEEKLY o NONE.',
  })
  frequency: ScheduledAlertFrequency;

  @IsOptional()
  @IsArray({ message: 'daysOfWeek debe ser una lista de días (1 a 7).' })
  @ArrayMaxSize(7, { message: 'daysOfWeek no puede tener más de 7 días.' })
  @Type(() => Number)
  @IsInt({ each: true, message: 'Cada día de la semana debe ser un entero entre 1 y 7.' })
  @Min(1, { each: true, message: 'Cada día de la semana debe estar entre 1 (lunes) y 7 (domingo).' })
  @Max(7, { each: true, message: 'Cada día de la semana debe estar entre 1 (lunes) y 7 (domingo).' })
  daysOfWeek?: number[];

  @IsOptional()
  @IsString({ message: 'timeOfDay debe tener formato HH:00 o HH:30.' })
  @Matches(HALF_HOUR_REGEX, {
    message: 'timeOfDay debe ser una hora en intervalos de 30 minutos (ej. 08:00, 14:30).',
  })
  timeOfDay?: string;
}

export class PushPreferenceItemDto {
  @IsIn(ALL_PUSH_CATEGORIES, {
    message: 'La categoría de notificación no es válida.',
  })
  category: PushCategory;

  @IsBoolean({ message: 'El campo enabled debe ser booleano.' })
  enabled: boolean;

  @IsOptional()
  @ValidateIf((_, value) => value !== null && value !== '')
  @IsString()
  @Matches(HH_MM_REGEX, {
    message: 'quietStart debe tener el formato HH:mm (ej. 22:00).',
  })
  quietStart?: string | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null && value !== '')
  @IsString()
  @Matches(HH_MM_REGEX, {
    message: 'quietEnd debe tener el formato HH:mm (ej. 07:00).',
  })
  quietEnd?: string | null;
}

export class UpdatePushPreferencesDto {
  @IsOptional()
  @IsArray({ message: 'preferences debe ser una lista.' })
  @ValidateNested({ each: true })
  @Type(() => PushPreferenceItemDto)
  preferences?: PushPreferenceItemDto[];

  @IsOptional()
  @ValidateIf((_, value) => value !== null && value !== '')
  @IsString()
  @Matches(HH_MM_REGEX, {
    message: 'quietStart debe tener el formato HH:mm (ej. 22:00).',
  })
  quietStart?: string | null;

  @IsOptional()
  @ValidateIf((_, value) => value !== null && value !== '')
  @IsString()
  @Matches(HH_MM_REGEX, {
    message: 'quietEnd debe tener el formato HH:mm (ej. 07:00).',
  })
  quietEnd?: string | null;

  @IsOptional()
  @IsIn(REMINDER_FREQUENCIES, {
    message:
      'reminderFrequency debe ser EVERY_3_DAYS, WEEKLY_MONDAY o NONE.',
  })
  reminderFrequency?: ReminderFrequency;

  @IsOptional()
  @ValidateIf((_, value) => value !== null)
  @Type(() => Number)
  @IsNumber(
    { maxDecimalPlaces: 2 },
    { message: 'largeSaleThreshold debe ser un número válido.' },
  )
  @Min(1, {
    message: 'El monto mínimo de venta grande debe ser mayor o igual a 1.',
  })
  @Max(100000000, {
    message: 'El monto mínimo de venta grande excede el máximo permitido.',
  })
  largeSaleThreshold?: number | null;

  @IsOptional()
  @IsArray({ message: 'scheduledAlerts debe ser una lista.' })
  @ValidateNested({ each: true })
  @Type(() => ScheduledAlertPreferenceDto)
  scheduledAlerts?: ScheduledAlertPreferenceDto[];
}
