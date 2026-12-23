import { IsObject, IsOptional } from 'class-validator';
import {
  ModuleAccessLevel,
  UserPermissionFlagKey,
  UserPermissionModuleKey,
} from '../../../../common/utils/user-permissions.util';

export class UpdateUserPermissionsDto {
  @IsOptional()
  @IsObject({ message: 'Los permisos por módulo deben enviarse como un objeto válido.' })
  modules?: Partial<Record<UserPermissionModuleKey, ModuleAccessLevel>>;

  @IsOptional()
  @IsObject({ message: 'Los interruptores de permisos deben enviarse como un objeto válido.' })
  flags?: Partial<Record<UserPermissionFlagKey, boolean>>;
}
