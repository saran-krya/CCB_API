import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

/**
 * At-rest encryption for a server-held secret that must later be read back in full (an MFA TOTP seed — unlike a
 * password, which is only ever HASHED because it's never compared by decrypting it). AES-256-GCM: a fresh random
 * IV per call (never reused with the same key — that would break GCM's confidentiality guarantee) and the
 * authentication tag travels with the ciphertext, so a single bit flipped in storage fails to decrypt instead of
 * silently returning corrupted bytes.
 *
 * The key is read from `ENCRYPTION_KEY` (base64 of exactly 32 bytes — `openssl rand -base64 32`), the same
 * "operator generates it, it never ships in this repository" contract as `JWT_SECRET`. It is resolved on every
 * call rather than cached at module load, so a key rotated into the environment and the process restarted takes
 * effect without any other change.
 */
const ALGORITHM = 'aes-256-gcm';
const IV_BYTES = 12; // the size GCM is defined and optimised for; a different length still works but is non-standard
const KEY_BYTES = 32; // AES-256

function resolveKey(env: Record<string, string | undefined> = process.env): Buffer {
  const raw = (env.ENCRYPTION_KEY ?? '').trim();
  if (!raw) {
    throw new Error('ENCRYPTION_KEY is not set. Generate one with `openssl rand -base64 32` and set it in the environment file before enrolling anyone in MFA.');
  }
  let key: Buffer;
  try {
    key = Buffer.from(raw, 'base64');
  } catch {
    throw new Error('ENCRYPTION_KEY is not valid base64.');
  }
  if (key.length !== KEY_BYTES) {
    throw new Error(`ENCRYPTION_KEY must decode to exactly ${KEY_BYTES} bytes (base64 of a 256-bit key) — got ${key.length}.`);
  }
  return key;
}

/** True when `ENCRYPTION_KEY` is present and well-formed — read by preflight and by the routes that would
 *  otherwise fail confusingly deep inside an encrypt/decrypt call. Never throws. */
export function isEncryptionKeyConfigured(env: Record<string, string | undefined> = process.env): boolean {
  try {
    resolveKey(env);
    return true;
  } catch {
    return false;
  }
}

/** `iv.authTag.ciphertext`, each base64 — one self-contained string a single `text` column can hold. */
export function encryptSecret(plaintext: string, env: Record<string, string | undefined> = process.env): string {
  const key = resolveKey(env);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return [iv, authTag, ciphertext].map((buf) => buf.toString('base64')).join('.');
}

export function decryptSecret(encoded: string, env: Record<string, string | undefined> = process.env): string {
  const key = resolveKey(env);
  const parts = encoded.split('.');
  if (parts.length !== 3) throw new Error('Malformed encrypted value (expected iv.authTag.ciphertext).');
  const [ivB64, tagB64, dataB64] = parts;
  const iv = Buffer.from(ivB64, 'base64');
  const authTag = Buffer.from(tagB64, 'base64');
  const data = Buffer.from(dataB64, 'base64');
  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(data), decipher.final()]).toString('utf8');
}
