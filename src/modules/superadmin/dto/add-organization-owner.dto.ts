import { IsNotEmpty, IsString } from 'class-validator';

export class AddOrganizationOwnerDto {
  @IsString()
  @IsNotEmpty()
  userId: string;
}
