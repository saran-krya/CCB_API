import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { SETUP_TOKEN_DEFAULT_TTL_HOURS, SETUP_TOKEN_ENV_KEY, SETUP_TOKEN_MAX_TTL_HOURS, SETUP_TOKEN_MIN_LENGTH, SETUP_TOKEN_TTL_ENV_KEY } from './setup.constants';

const digest = (value: string): Buffer => createHash('sha256').update(value, 'utf8').digest();
const HOUR_MS = 60 * 60 * 1000;

/**
 * THE ONE-TIME SETUP TOKEN — what lets a person with access to the SERVER (and nobody else) create the first SUPER_ADMIN of an installation that has none, through the public setup page.
 *
 * STATELESS BY DESIGN. The token is not stored anywhere and not held in a process's memory: it is DERIVED — an HMAC-SHA-256 of the current time window under the installation's JWT_SECRET
 * (the one secret every API process of an installation already shares and that never leaves the server). So:
 *   - every API process of the installation (a cluster, a second instance behind a load balancer) computes the SAME token and accepts it, whichever one printed it and whichever one the
 *     setup page happens to reach;
 *   - a restart does not invalidate it and does not lose it: the first request that finds the installation without a SUPER_ADMIN prints the current token to the API's own log again;
 *   - it expires on its own — a window is SETUP_TOKEN_TTL_HOURS long (default 24, at most 168) and the previous window is accepted too, so a printed token works for at least one full window
 *     and for at most two, then is replaced by a new one the next start / status request prints;
 *   - nothing sensitive is written to the database, the audit log or any response, and rotating JWT_SECRET rotates every token at once.
 * For an unattended install the deployment engineer may FIX the token with INITIAL_SETUP_TOKEN (at least 16 characters); a fixed token does not expire by time, is compared in constant time,
 * and is never printed.
 *
 * The token is only the KEY to the setup page. What closes it is the database: the transaction that creates the first SUPER_ADMIN refuses (and the page is refused up front) the moment
 * the installation has one, whatever token is presented, on every process alike (SetupService). `consume()` is kept so that the process that created the account stops accepting at once.
 */
@Injectable()
export class SetupTokenService {
  private readonly logger = new Logger(SetupTokenService.name);
  private announced = false;
  private warnedShort = false;
  private consumed = false;

  constructor(private readonly config: ConfigService) {}

  private fixedToken(): string | null {
    const fromEnv = (this.config.get<string>(SETUP_TOKEN_ENV_KEY) ?? '').trim();
    if (fromEnv.length >= SETUP_TOKEN_MIN_LENGTH) return fromEnv;
    if (fromEnv.length > 0 && !this.warnedShort) {
      this.warnedShort = true;
      this.logger.warn(`${SETUP_TOKEN_ENV_KEY} is shorter than ${SETUP_TOKEN_MIN_LENGTH} characters and was ignored; a derived token is used instead.`);
    }
    return null;
  }

  /** The length of one window, in milliseconds (SETUP_TOKEN_TTL_HOURS, default 24, between 1 and 168). */
  private windowMs(): number {
    const raw = Number(this.config.get<string>(SETUP_TOKEN_TTL_ENV_KEY));
    const hours = Number.isFinite(raw) && raw >= 1 ? Math.min(Math.floor(raw), SETUP_TOKEN_MAX_TTL_HOURS) : SETUP_TOKEN_DEFAULT_TTL_HOURS;
    return hours * HOUR_MS;
  }

  /** The token of one window: HMAC(JWT_SECRET, "ccb-initial-setup:v1:<window>"). Domain-separated, so it can never be used as, or confused with, anything else derived from the secret. */
  private derived(window: number): string {
    const secret = this.config.get<string>('JWT_SECRET');
    if (!secret) throw new Error('JWT_SECRET is not set: the setup token cannot be derived.');
    return createHmac('sha256', secret).update(`ccb-initial-setup:v1:${window}`, 'utf8').digest('base64url').slice(0, 32);
  }

  /** The tokens that open the page right now: a fixed one, or the derived ones of this and the previous window. */
  private accepted(now: number): string[] {
    const fixed = this.fixedToken();
    if (fixed) return [fixed];
    const window = Math.floor(now / this.windowMs());
    return [this.derived(window), this.derived(window - 1)];
  }

  /** Called when the installation is found to have no SUPER_ADMIN: tells the operator, once per process start, where to find the token. */
  announce(now = Date.now()): void {
    if (this.consumed || this.announced) return;
    const fixed = this.fixedToken();
    this.announced = true;
    if (fixed) {
      this.logger.warn(`This installation has no SUPER_ADMIN yet. Open the sign-in page and create the first administrator with the setup token from ${SETUP_TOKEN_ENV_KEY}.`);
      return;
    }
    const hours = this.windowMs() / HOUR_MS;
    this.logger.warn(
      `This installation has no SUPER_ADMIN yet. Open the sign-in page and create the first administrator with this one-time setup token: ${this.accepted(now)[0]} ` +
        `(valid for at least ${hours} hour(s); a restart or the next window prints a fresh one). Every API process of this installation accepts the same token.`,
    );
  }

  /** Constant-time comparison against every token in force. False after the process has seen the first SUPER_ADMIN created. */
  verify(candidate: string | undefined, now = Date.now()): boolean {
    if (this.consumed || typeof candidate !== 'string' || candidate.length === 0) return false;
    const candidateDigest = digest(candidate);
    // every accepted token is compared (no early exit), so the time taken says nothing about which one matched
    let match = false;
    for (const token of this.accepted(now)) match = timingSafeEqual(candidateDigest, digest(token)) || match;
    return match;
  }

  /** The first SUPER_ADMIN exists: this process stops accepting a token at once (the others learn it from the database — SetupService checks it on every attempt). */
  consume(): void {
    this.consumed = true;
  }
}
