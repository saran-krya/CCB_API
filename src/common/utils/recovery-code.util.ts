import { randomInt } from 'crypto';

/** Excludes 0/O and 1/I/L — the characters people most often misread or mistype when copying a code by hand
 *  from a screen (these are shown ONCE, at MFA enrollment, for exactly the moment an authenticator app is
 *  unavailable — a code that is hard to transcribe correctly defeats the point). 32 characters, so each group
 *  of 4 carries exactly 20 bits (2^5 per character × 4): a full code is 60 bits, ample for a single-use,
 *  rate-limited, server-verified secret (nothing here is ever brute-forced online at that scale, and a 61-bit
 *  code is already far beyond what every MFA recovery code scheme in common use offers). */
const ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
const GROUP_LENGTH = 4;
const GROUPS = 3;

/** One recovery code, formatted for reading and typing back (`7F3K-9XQP-2MN4`). Generate several — MfaService
 *  issues a fresh batch at enrollment and whenever they are regenerated. */
export function generateRecoveryCode(): string {
  const group = () => Array.from({ length: GROUP_LENGTH }, () => ALPHABET[randomInt(0, ALPHABET.length)]).join('');
  return Array.from({ length: GROUPS }, group).join('-');
}

/** Strips formatting and case before hashing or comparing, so `7f3k-9xqp-2mn4`, `7F3K9XQP2MN4` and the
 *  as-issued `7F3K-9XQP-2MN4` are all the same code — a user retyping one from a printed sheet should not
 *  have to match punctuation exactly. */
export function normalizeRecoveryCode(input: string): string {
  return input.trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}
