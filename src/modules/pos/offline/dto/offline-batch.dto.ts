import {
  ArrayMinSize,
  IsArray,
  IsIn,
  IsNotEmpty,
  IsObject,
  IsOptional,
  IsString,
  MaxLength,
  ValidateNested,
} from "class-validator";
import { Type } from "class-transformer";

export const OFFLINE_OPERATION_TYPES = [
  "SHIFT_OPEN",
  "SALE",
  "VOID",
  "RETURN",
  "CASH_IN",
  "CASH_OUT",
  "SHIFT_CLOSE",
  "PRODUCT_CREATE",
  "PRODUCT_UPDATE",
  "PURCHASE",
  "CUSTOMER_CREATE",
  "CUSTOMER_UPDATE",
  "CREDIT_PAYMENT",
  "EXPENSE",
] as const;

export type OfflineOperationType = (typeof OFFLINE_OPERATION_TYPES)[number];

export class OfflineBatchOperationDto {
  @IsString()
  @IsNotEmpty({ message: "clientRequestId es obligatorio en cada operación" })
  @MaxLength(100)
  clientRequestId: string;

  @IsString()
  @IsIn(OFFLINE_OPERATION_TYPES as unknown as string[], {
    message:
      "type debe ser uno de: SHIFT_OPEN, SALE, VOID, RETURN, CASH_IN, CASH_OUT, SHIFT_CLOSE, PRODUCT_CREATE, PRODUCT_UPDATE, PURCHASE, CUSTOMER_CREATE, CUSTOMER_UPDATE, CREDIT_PAYMENT, EXPENSE",
  })
  type: OfflineOperationType;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  localId?: string;

  @IsString()
  @IsNotEmpty({ message: "createdAtLocal es obligatorio en cada operación" })
  createdAtLocal: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  offlineUserId?: string;

  @IsObject({ message: "payload debe ser un objeto JSON" })
  payload: Record<string, any>;
}

export class SyncOfflineQueueBatchDto {
  @IsOptional()
  @IsString()
  @MaxLength(100)
  deviceIdentifier?: string;

  @IsArray()
  @ArrayMinSize(1, { message: "operations debe contener al menos una operación" })
  @ValidateNested({ each: true })
  @Type(() => OfflineBatchOperationDto)
  operations: OfflineBatchOperationDto[];
}

export class ResolveOfflineReviewDto {
  @IsString()
  @IsNotEmpty({ message: "Debés indicar una nota para marcar la revisión como resuelta." })
  @MaxLength(1000)
  note: string;
}
