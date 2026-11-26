import { AllowlistEntry } from '../reading-ingestion/reading-source.constants';
import { AdapterDescriptor } from './adapters/reading-source-adapter.interface';

/**
 * The line between the two owners of a meter reading source (docs/READING_SOURCE_RESPONSIBILITIES.md):
 *
 *   - the PLATFORM administrator (SUPER_ADMIN, READING_SOURCE_CONNECTION_MANAGE) owns a source's CONNECTION — where it connects and how securely: the server address / URL,
 *     port, folder, headers, certificates, broker topics, every credential, the network allow-list and the webhook secret;
 *   - the BUSINESS administrator (READING_SOURCE_MANAGE) owns everything else — name, description, type, mapping, schedule, retry / breaker policy, expected deliveries
 *     (the communities and properties a source serves), retention, the adapter's business settings (pagination, file pattern, batch size …), the meter identifiers
 *     (DTU / meter mappings), and enabling, pausing and running the source.
 *
 * Which adapter settings are connection settings is declared once, on the adapter's own descriptor (`FieldDescriptor.connection`), so a new source type states it where
 * its fields are defined and nothing here is kept in step by hand. A setting an adapter does not declare at all is treated as a connection setting — the safe side.
 */

/** What the caller of a source route may do. Anything that does not say otherwise is business-only. */
export interface SourceAccess {
  /** True only when the caller holds READING_SOURCE_CONNECTION_MANAGE (the platform administrator): it may enter and read the connection. */
  connection: boolean;
  /** True when the caller may manage a source's BUSINESS settings (READING_SOURCE_MANAGE): registration, mapping, schedule, expectation, retention, enabling … The platform
   *  administrator does not — it completes the connection of a source the business registered, and nothing else. */
  business: boolean;
}

/** The business administrator (and any role it delegates to): business settings, never the connection. */
export const BUSINESS_ACCESS: SourceAccess = Object.freeze({ connection: false, business: true });
/** The platform administrator: the connection, never the business settings. */
export const PLATFORM_ACCESS: SourceAccess = Object.freeze({ connection: true, business: false });
/** A caller that holds both permissions (only possible for an account that is deliberately given both): everything. Also what internal callers that already did their own checks use. */
export const FULL_ACCESS: SourceAccess = Object.freeze({ connection: true, business: true });

export const BUSINESS_REFUSAL =
  'The business settings of a reading source (name, mapping, schedule, expected deliveries, retention, enabling) are managed by the business administrator; the platform administrator completes the connection only.';

/** What a caller without the connection permission is shown in place of a run's or a source's technical error text: a connection error names hosts, ports and accounts. The category of the failure
 *  (`errorKind`) and the source's health stay visible; the text is the platform administrator's. */
export const ERROR_DETAIL_HIDDEN = 'The last attempt failed. The technical detail is visible to the platform administrator.';

/** `text` for the platform administrator; the neutral sentence (or null when there is no error) for everyone else. */
export function visibleError(text: string | null | undefined, access: SourceAccess): string | null {
  if (!text) return null;
  return access.connection ? text : ERROR_DETAIL_HIDDEN;
}

export const CONNECTION_REFUSAL =
  'The connection of a reading source (server address, credentials, network allow-list, webhook secret) is set by the platform administrator.';

/** The adapter's non-secret settings that the business administrator may read and change: declared, and not marked as part of the connection. */
export function businessConfigKeys(descriptor: AdapterDescriptor | null): Set<string> {
  return new Set((descriptor?.configFields ?? []).filter((field) => !field.connection).map((field) => field.name));
}

/** The settings that are connection settings: declared as such. (Undeclared keys are not listed — see `isBusinessKey`.) */
export function connectionConfigKeys(descriptor: AdapterDescriptor | null): Set<string> {
  return new Set((descriptor?.configFields ?? []).filter((field) => field.connection).map((field) => field.name));
}

/** A key the business administrator may touch: declared by the adapter and not a connection setting. */
export function isBusinessKey(descriptor: AdapterDescriptor | null, key: string): boolean {
  return businessConfigKeys(descriptor).has(key);
}

/** Key-order-independent text of a value, for comparing a stored setting with a submitted one. */
function stable(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stable(record[key])}`).join(',')}}`;
}

export const sameValue = (a: unknown, b: unknown): boolean => stable(a) === stable(b);

/** The configuration a caller WITHOUT the connection permission may see: the business settings only (`alsoKeep` — keys that are not part of the connection although the adapter does not declare them, e.g. the legacy source's `cronEnabled`). */
export function businessConfig(config: Record<string, unknown>, descriptor: AdapterDescriptor | null, alsoKeep: readonly string[] = []): Record<string, unknown> {
  const keep = businessConfigKeys(descriptor);
  for (const key of alsoKeep) keep.add(key);
  return Object.fromEntries(Object.entries(config).filter(([key]) => keep.has(key)));
}

/** A setting with nothing in it: absent, null, blank text, an empty list or object. An empty submission over an empty stored value is not a change. */
const isBlank = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  (typeof value === 'string' && value.trim() === '') ||
  (Array.isArray(value) && value.length === 0) ||
  (typeof value === 'object' && !Array.isArray(value) && Object.keys(value as Record<string, unknown>).length === 0);

/** The connection settings a submitted `config` would CHANGE: every submitted key that is not a business setting and whose value differs from what is stored. Settings left out of the submission are not changes (see `mergeBusinessConfig`). */
export function changedConnectionKeys(stored: Record<string, unknown>, submitted: Record<string, unknown>, descriptor: AdapterDescriptor | null): string[] {
  const business = businessConfigKeys(descriptor);
  return Object.keys(submitted)
    .filter((key) => !business.has(key) && !(isBlank(stored[key]) && isBlank(submitted[key])) && !sameValue(stored[key], submitted[key]))
    .sort();
}

/** What a business-only caller's `config` becomes: the business settings it submitted, laid over the stored connection part, which it can neither change nor remove. */
export function mergeBusinessConfig(stored: Record<string, unknown>, submitted: Record<string, unknown>, descriptor: AdapterDescriptor | null): Record<string, unknown> {
  const business = businessConfigKeys(descriptor);
  const connectionPart = Object.fromEntries(Object.entries(stored).filter(([key]) => !business.has(key)));
  const businessPart = Object.fromEntries(Object.entries(submitted).filter(([key]) => business.has(key)));
  return { ...connectionPart, ...businessPart };
}

/** The BUSINESS settings a submitted `config` would CHANGE: every submitted key the adapter declares as a business setting whose value differs from what is stored. What the platform
 *  administrator (connection only) may not do. */
export function changedBusinessKeys(stored: Record<string, unknown>, submitted: Record<string, unknown>, descriptor: AdapterDescriptor | null): string[] {
  const business = businessConfigKeys(descriptor);
  return Object.keys(submitted)
    .filter((key) => business.has(key) && !(isBlank(stored[key]) && isBlank(submitted[key])) && !sameValue(stored[key], submitted[key]))
    .sort();
}

/** What a connection-only caller's `config` becomes: the connection settings it submitted, laid over the stored BUSINESS settings, which it can neither change nor remove. */
export function mergeConnectionConfig(stored: Record<string, unknown>, submitted: Record<string, unknown>, descriptor: AdapterDescriptor | null): Record<string, unknown> {
  const business = businessConfigKeys(descriptor);
  const businessPart = Object.fromEntries(Object.entries(stored).filter(([key]) => business.has(key)));
  const connectionPart = Object.fromEntries(Object.entries(submitted).filter(([key]) => !business.has(key)));
  return { ...connectionPart, ...businessPart };
}

/** Whether a validation issue belongs to the connection: a credential (`auth…`) or a connection setting. `path` is the adapter's own issue path (before the `config.` prefix is added). */
export function isConnectionIssue(path: string, descriptor: AdapterDescriptor | null): boolean {
  const first = path.split('.')[0];
  return first === 'auth' || connectionConfigKeys(descriptor).has(first);
}

/** Whether every REQUIRED connection setting of the adapter has a value (the address, host, folder, topics …) — a summary a business user may see; it says nothing about the values. */
export function connectionConfigured(config: Record<string, unknown>, descriptor: AdapterDescriptor | null): boolean {
  const required = (descriptor?.configFields ?? []).filter((field) => field.connection && field.required);
  return required.every((field) => {
    const value = config[field.name];
    if (Array.isArray(value)) return value.length > 0;
    return typeof value === 'string' ? value.trim() !== '' : value !== undefined && value !== null;
  });
}

const allowlistKey = (entry: { host: string; port?: number }) => `${entry.host.trim().toLowerCase()}:${entry.port ?? ''}`;

/** Whether a submitted network allow-list differs from the stored one (host and port only: who approved an entry and when is bookkeeping, not a setting). */
export function allowlistDiffers(stored: AllowlistEntry[] | null, submitted: ReadonlyArray<{ host: string; port?: number }> | null): boolean {
  const before = (stored ?? []).map(allowlistKey).sort().join('|');
  const after = (submitted ?? []).map(allowlistKey).sort().join('|');
  return before !== after;
}
