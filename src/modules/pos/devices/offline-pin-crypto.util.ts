import * as crypto from 'crypto';

function scryptAsync(
  password: crypto.BinaryLike,
  salt: crypto.BinaryLike,
  keylen: number,
  options: crypto.ScryptOptions,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

export const OFFLINE_PIN_VERIFIER_ALG = 'bcrypt-scrypt-v1';
export const OFFLINE_PIN_SCRYPT_PARAMS = {
  N: 16384,
  r: 8,
  p: 1,
  keyLen: 32,
} as const;

export interface DevicePinVerifierPayload {
  alg: typeof OFFLINE_PIN_VERIFIER_ALG;
  kdf: 'scrypt';
  params: {
    N: number;
    r: number;
    p: number;
    keyLen: number;
  };
  /**
   * Prefijo bcrypt de 29 caracteres ("$2b$10$<sal22>"), sin el digest de 31 caracteres.
   * Nunca se envía el hash guardado en base de datos.
   */
  bcryptSalt: string;
  verifier: string;
}

/**
 * Comparación en tiempo constante para hashes hexadecimales (SHA-256).
 */
export function timingSafeHexEqual(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b || a.length !== b.length) return false;
  try {
    const bufA = Buffer.from(a, 'utf8');
    const bufB = Buffer.from(b, 'utf8');
    if (bufA.length !== bufB.length) return false;
    return crypto.timingSafeEqual(bufA, bufB);
  } catch {
    return false;
  }
}

export function hashDeviceSecret(deviceSecret: string): string {
  return crypto.createHash('sha256').update(deviceSecret).digest('hex');
}

export function generateDeviceSecret(): { secret: string; secretHash: string } {
  const secret = crypto.randomBytes(32).toString('hex');
  return { secret, secretHash: hashDeviceSecret(secret) };
}

/**
 * Deriva una sal única por computadora y usuario a partir de:
 * - businessId, deviceId, userId y sha256(deviceSecret) (secretHash de esa computadora).
 * El desktop la deriva localmente usando su propio deviceSecret cifrado.
 */
export function deriveDeviceUserSalt(params: {
  businessId: string;
  deviceId: string;
  userId: string;
  deviceSecretHash: string;
}): Buffer {
  const material = `nexol-offline-pin-v1:${params.businessId}:${params.deviceId}:${params.userId}:${params.deviceSecretHash}`;
  return crypto.createHash('sha256').update(material).digest();
}

/**
 * Genera el verificador de PIN por computadora usando scrypt(N=16384, r=8, p=1, dkLen=32)
 * sobre el hash bcrypt del usuario y la sal única de (negocio, computadora, usuario, secreto).
 *
 * Propiedades de seguridad:
 * - El resultado NO coincide con users.pin_hash (el digest bcrypt nunca sale del servidor).
 * - Copiar el archivo a otra computadora no sirve (otro deviceId y otro deviceSecret).
 * - No puede usarse para autenticarse contra el servidor.
 */
export async function deriveDevicePinVerifier(params: {
  userPinHash: string;
  businessId: string;
  deviceId: string;
  userId: string;
  deviceSecretHash: string;
}): Promise<DevicePinVerifierPayload | null> {
  const rawHash = (params.userPinHash || '').trim();
  if (!/^\$2[aby]\$\d{2}\$[./A-Za-z0-9]{53}$/.test(rawHash)) {
    return null;
  }

  // Solo los primeros 29 caracteres ("$2b$10$" + 22 chars de sal), nunca los 31 chars del digest
  const bcryptSalt = rawHash.slice(0, 29);
  const salt = deriveDeviceUserSalt({
    businessId: params.businessId,
    deviceId: params.deviceId,
    userId: params.userId,
    deviceSecretHash: params.deviceSecretHash,
  });

  const derived = (await scryptAsync(
    rawHash,
    salt,
    OFFLINE_PIN_SCRYPT_PARAMS.keyLen,
    {
      N: OFFLINE_PIN_SCRYPT_PARAMS.N,
      r: OFFLINE_PIN_SCRYPT_PARAMS.r,
      p: OFFLINE_PIN_SCRYPT_PARAMS.p,
    },
  )) as Buffer;

  return {
    alg: OFFLINE_PIN_VERIFIER_ALG,
    kdf: 'scrypt',
    params: { ...OFFLINE_PIN_SCRYPT_PARAMS },
    bcryptSalt,
    verifier: derived.toString('base64'),
  };
}

/**
 * Firma HMAC-SHA256 del servidor sobre el paquete canónico de credenciales offline.
 */
export function signOfflineCredentialsBundle(
  bundlePayload: Record<string, any>,
  signingSecret: string,
): { signatureAlg: 'HMAC-SHA256'; signature: string } {
  const derivedKey = crypto
    .createHash('sha256')
    .update(`nexol-offline-credentials-sig-v1:${signingSecret}`)
    .digest();
  const canonical = JSON.stringify(bundlePayload);
  const signature = crypto
    .createHmac('sha256', derivedKey)
    .update(canonical)
    .digest('hex');

  return {
    signatureAlg: 'HMAC-SHA256',
    signature,
  };
}
