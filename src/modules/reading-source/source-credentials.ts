import { decryptSecret, encryptSecret } from '../../common/utils/encryption.util';
import { AdapterDescriptor } from './adapters/reading-source-adapter.interface';

/** Source credentials are one JSON object stored as AES-256-GCM ciphertext (the same recipe as every other stored secret). They are decrypted for the single
 *  call that needs them and are never part of any response or log line. */
export const encryptAuth = (auth: Record<string, unknown>): string => encryptSecret(JSON.stringify(auth));

export function decryptAuth(encrypted: string | null | undefined): Record<string, unknown> {
  if (!encrypted) return {};
  try {
    const parsed = JSON.parse(decryptSecret(encrypted));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    throw new Error('The stored credentials of this source could not be decrypted (check ENCRYPTION_KEY).');
  }
}

/** What a response may say about stored credentials: whether any are set and WHICH settings are set — never a value. */
export function authSummary(descriptor: AdapterDescriptor | null, encrypted: string | null | undefined): { configured: boolean; fields: string[] } {
  if (!encrypted) return { configured: false, fields: [] };
  try {
    const auth = decryptAuth(encrypted);
    const known = new Set((descriptor?.secretFields ?? []).map((f) => f.name));
    const fields = Object.keys(auth).filter((key) => auth[key] !== undefined && auth[key] !== null && auth[key] !== '' && (known.size === 0 || known.has(key)));
    return { configured: fields.length > 0, fields };
  } catch {
    return { configured: true, fields: [] };
  }
}

/** Keeps stored secrets the caller did not resend: an edit form never shows secrets, so a submitted `auth` only replaces the settings it names. */
export function mergeAuth(existing: Record<string, unknown>, submitted: Record<string, unknown>): Record<string, unknown> {
  const merged = { ...existing };
  for (const [key, value] of Object.entries(submitted)) {
    if (value === null || value === '') delete merged[key];
    else merged[key] = value;
  }
  return merged;
}
