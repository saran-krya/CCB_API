import { DURATION_UNIT_MS } from '../common/constants/time.constants';
import { APP_ENVIRONMENT } from '../common/constants/env.constants';

/**
 * Pure helpers that turn the process environment into runtime behaviour — kept free of Nest/TypeORM so
 * every rule is unit-testable and shared by main.ts, typeorm.config.ts, env.validation.ts and the auth
 * controller (refresh cookie). The one idea running through all of them is FAIL SAFE: anything that is
 * not explicitly a local developer machine (NODE_ENV=development) or a test run is treated as
 * production-like, so a missing or mistyped NODE_ENV can only ever make the app stricter.
 */
export type AppEnvironment = (typeof APP_ENVIRONMENT)[keyof typeof APP_ENVIRONMENT];

type Env = Record<string, string | undefined>;

/** `NODE_ENV` normalised. Only exactly "development" or "test" are relaxed; "production", "uat",
 *  "staging", a typo, or no value at all are all production-like. */
export function resolveAppEnvironment(nodeEnv: string | undefined): AppEnvironment {
  const value = (nodeEnv ?? '').trim().toLowerCase();
  return value === APP_ENVIRONMENT.DEVELOPMENT || value === APP_ENVIRONMENT.TEST ? value : APP_ENVIRONMENT.PRODUCTION;
}

/** "1/true/yes/on" (any case) is true, any other non-blank value is false, blank/absent is `fallback`. */
export function readBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

/** "30s" / "15m" / "1h" / "7d" -> milliseconds. The same format JWT_EXPIRES_IN and
 *  REFRESH_TOKEN_EXPIRES_IN already use. */
export function durationToMs(value: string): number {
  const match = value.trim().match(/^(\d+)([smhd])$/);
  if (!match) throw new Error(`Invalid duration "${value}" (expected e.g. 30s, 15m, 1h or 7d)`);
  return Number(match[1]) * DURATION_UNIT_MS[match[2]];
}

/**
 * The refresh-token lifetime a session gets, as the compact duration string that is applied ("7d", "30d"). A normal
 * sign-in gets `standard` (REFRESH_TOKEN_EXPIRES_IN); a "Remember me" sign-in gets `remembered`
 * (REFRESH_TOKEN_REMEMBER_ME_EXPIRES_IN) — but never less than `standard`, so ticking the box can only ever lengthen a
 * session, whatever the two settings say. Both must be valid durations (durationToMs throws otherwise).
 */
export function refreshTokenLifetime(rememberMe: boolean, standard: string, remembered: string): string {
  if (!rememberMe) return standard;
  return durationToMs(remembered) >= durationToMs(standard) ? remembered : standard;
}

/** True for obvious "fill me in" values (`__SET_UAT_VALUE__`, `CHANGE_ME`, `your-secret`, `changeme`, ...)
 *  so a template that was never completed can never be mistaken for a real secret. */
export function isPlaceholderSecret(value: string): boolean {
  const v = value.trim();
  return (
    /^_*(set|replace|change|todo|example|your)[-_a-z0-9]*_*$/i.test(v) ||
    /^(changeme|secret|password|jwt[-_]?secret|admin|test|dev)$/i.test(v)
  );
}

export interface DatabaseBehaviour {
  synchronize: boolean;
  logging: boolean;
  migrationsRun: boolean;
}


export function resolveDatabaseBehaviour(env: Env): DatabaseBehaviour {
  const appEnv = resolveAppEnvironment(env.NODE_ENV);
  if (appEnv !== APP_ENVIRONMENT.DEVELOPMENT && readBoolean(env.DB_SYNCHRONIZE, false)) {
    throw new Error('DB_SYNCHRONIZE=true is only allowed on a local developer machine (NODE_ENV=development).');
  }
  return {
    synchronize: appEnv === APP_ENVIRONMENT.DEVELOPMENT && readBoolean(env.DB_SYNCHRONIZE, true),
    logging: appEnv === APP_ENVIRONMENT.DEVELOPMENT && readBoolean(env.DB_LOGGING, true),
    migrationsRun: readBoolean(env.DB_MIGRATIONS_RUN, true),
  };
}

export interface DatabaseBehaviourReport {
  /** One boot-log line: the env file, the database, and each setting with its value and where that value came from. */
  summary: string;
  /** What an operator should be told at start instead of finding out from a crash. */
  warnings: string[];
}

const LOCAL_DATABASE_HOSTS = ['localhost', '127.0.0.1', '::1'];

/**
 * Where one setting's effective value came from. The process environment (shell, pm2, systemd, a Windows variable) is merged OVER
 * the env file, so an edit to the file silently does nothing while the process carries its own value — the case this tells apart
 * from "the file says so". `effective` is what ConfigService returns; `fileValues` is the env file read on its own.
 */
function settingOrigin(key: string, effective: Env, fileValues: Env, envFileName: string): string {
  const value = effective[key]?.trim();
  if (value === undefined || value === '') return 'not set, the default applies';
  const fromFile = fileValues[key]?.trim();
  if (fromFile === undefined) return 'from the process environment';
  if (fromFile === value) return `from ${envFileName}`;
  return `from the process environment, overriding "${fromFile}" in ${envFileName}`;
}

/**
 * Describes, for the boot log, the database behaviour THIS process resolved — so "is DB_SYNCHRONIZE=false actually in force?"
 * is answered by reading one line instead of guessing (a crash on `typeorm_metadata` while the env file said false was a
 * process-environment value of true). Pure: only `NODE_ENV`, the two DB switches, and the (non-secret) host and database name
 * are read; no credential ever reaches the line.
 */
export function describeDatabaseBehaviour(
  effective: Env,
  fileValues: Env,
  envFileName: string,
  behaviour: DatabaseBehaviour,
): DatabaseBehaviourReport {
  const shown = (key: string): string => effective[key]?.trim() || '(unset)';
  const setting = (key: string, outcome = ''): string =>
    `${key}=${shown(key)} [${settingOrigin(key, effective, fileValues, envFileName)}]${outcome}`;
  const host = shown('DB_HOST');
  const database = shown('DB_DATABASE');

  const summary = [
    `env file ${envFileName}`,
    `database ${host}/${database}`,
    setting('NODE_ENV'),
    setting('DB_SYNCHRONIZE', ` => schema sync ${behaviour.synchronize ? 'ON' : 'OFF'}`),
    setting('DB_MIGRATIONS_RUN', ` => migrations at start ${behaviour.migrationsRun ? 'ON' : 'OFF'}`),
  ].join(' | ');

  const warnings: string[] = [];
  if (behaviour.synchronize) {
    const where = LOCAL_DATABASE_HOSTS.includes(host.toLowerCase()) ? 'the local database' : 'a NON-LOCAL database';
    warnings.push(
      `Schema sync is ON against ${where} ${host}/${database}: every start compares the entity classes with the tables and rewrites ` +
        'indexes, foreign keys and columns to match. Set DB_SYNCHRONIZE=false (and check the process environment, which overrides the env file) to turn it off.',
    );
  }
  return { summary, warnings };
}

/** The origin (scheme + host + port) of a configured web-app URL, or null when it is blank or not a URL. */
function originOf(url: string | undefined): string | null {
  if (!url?.trim()) return null;
  try {
    return new URL(url.trim()).origin;
  } catch {
    return null;
  }
}

/** The browser origins allowed to call the API: CORS_ORIGINS (comma-separated, no wildcard) plus the origin of the
 *  web app's own configured address (STAFF_PORTAL_URL / CUSTOMER_PORTAL_URL) — the app the API serves is always a
 *  legitimate caller, so leaving it out of CORS_ORIGINS cannot lock everybody out of sign-in. Nothing else is
 *  allowed unless configured — except on a developer machine, where the local web app's two usual origins are too. */
export function resolveCorsOrigins(env: Env): string[] {
  const configured = (env.CORS_ORIGINS ?? '')
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter((origin) => origin !== '' && origin !== '*');
  const portals = [originOf(env.STAFF_PORTAL_URL), originOf(env.CUSTOMER_PORTAL_URL)].filter((origin): origin is string => origin !== null);
  const developerDefaults =
    configured.length === 0 && resolveAppEnvironment(env.NODE_ENV) === APP_ENVIRONMENT.DEVELOPMENT
      ? ['http://localhost:3000', 'http://127.0.0.1:3000']
      : [];
  return [...new Set([...configured, ...portals, ...developerDefaults])];
}

/** Swagger UI and the OpenAPI JSON list every route, so they are on by default only for a developer
 *  machine; elsewhere they need an explicit SWAGGER_ENABLED=true. */
export function resolveSwaggerEnabled(env: Env): boolean {
  return readBoolean(env.SWAGGER_ENABLED, resolveAppEnvironment(env.NODE_ENV) === APP_ENVIRONMENT.DEVELOPMENT);
}

/** Express "trust proxy": how many reverse-proxy hops to believe X-Forwarded-For from, so `req.ip` (used
 *  by rate limiting and login history) is the real client. Unset = trust nobody, which is correct when
 *  the API is reached directly. A number means that many hops; any other value is passed through
 *  (e.g. "loopback" or a CIDR list). */
export function resolveTrustProxy(env: Env): boolean | number | string {
  const raw = (env.TRUST_PROXY ?? '').trim();
  if (raw === '' || raw.toLowerCase() === 'false') return false;
  if (/^\d+$/.test(raw)) return Number(raw);
  return raw;
}

export interface RefreshCookieSettings {
  name: string;
  path: string;
  secure: boolean;
  sameSite: 'lax' | 'strict' | 'none';
  domain?: string;
}

/**
 * The refresh-token cookie: HttpOnly always; Secure by default in production-like environments (a
 * SameSite=None cookie is always Secure, browsers refuse it otherwise); scoped to the auth routes only,
 * so it is never attached to ordinary API calls. Its lifetime is NOT a setting here: it belongs to the
 * session — a "Remember me" session gets a persistent cookie as long as its refresh token, every other
 * session a browser-session cookie (see setRefreshCookie in auth/refresh-cookie.ts).
 */
export function resolveRefreshCookieSettings(env: Env): RefreshCookieSettings {
  const sameSiteRaw = (env.COOKIE_SAMESITE ?? 'lax').trim().toLowerCase();
  if (sameSiteRaw !== 'lax' && sameSiteRaw !== 'strict' && sameSiteRaw !== 'none') {
    throw new Error('COOKIE_SAMESITE must be one of: lax, strict, none.');
  }
  const prefix = (env.API_PREFIX ?? 'api').trim().replace(/^\/+|\/+$/g, '');
  return {
    name: env.REFRESH_COOKIE_NAME?.trim() || 'ccb_rt',
    path: `/${prefix}/v1/auth`,
    secure: sameSiteRaw === 'none' ? true : readBoolean(env.COOKIE_SECURE, resolveAppEnvironment(env.NODE_ENV) === APP_ENVIRONMENT.PRODUCTION),
    sameSite: sameSiteRaw,
    domain: env.COOKIE_DOMAIN?.trim() || undefined,
  };
}
