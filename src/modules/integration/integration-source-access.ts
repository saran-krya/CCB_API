import { IntegrationSource, IntegrationSourceType } from './entities/integration-source.entity';
import { INTEGRATION_ACCESS_MESSAGE } from './integration.constants';

/**
 * The line between the two owners of an integration source (EPMS / PMS / ERP / CRM — docs/INTEGRATION_RESPONSIBILITIES.md), drawn the way the meter reading sources draw it
 * (reading-source-connection.ts):
 *
 *   - the PLATFORM administrator (PLATFORM_INTEGRATION_MANAGE) owns the CONNECTION — where the source connects and how securely: the base URL and credentials (`authConfig`, one encrypted
 *     blob), the webhook secret, connection tests, connection health and the technical error text. It can also switch a source OFF (a security stop), never on;
 *   - the BUSINESS administrator (INTEGRATION_SOURCE_VIEW / _MANAGE / _SYNC) owns everything else — registration, name / type, supported entities, field mapping, ownership rules, direction,
 *     schedule, enabling, sync runs, history and the reconciliation of conflicts;
 *   - whoever holds INTEGRATION_SOURCE_MANAGE ("full access to the integration part") ALSO works with the connection of the sources it registers, so the Connection step is never hidden from it —
 *     only the test source stays the platform's alone.
 *
 * The caller's access is worked out ONCE per request from the LIVE permission set (a role revoked a moment ago stops counting on the next request — `IntegrationAccessService`, in its own file so
 * these pure helpers stay free of the permission engine) and passed to the service, which enforces the field rules — so the rule holds below the route, not only on it.
 */
export interface IntegrationAccess {
  /** PLATFORM_INTEGRATION_MANAGE or INTEGRATION_SOURCE_MANAGE: may enter the connection, run a connection test, generate the webhook secret, and read the technical error text. */
  connection: boolean;
  /** PLATFORM_INTEGRATION_MANAGE itself, whatever else is held: the platform administrator's own authority — the test source, which only it may register or select. */
  platform: boolean;
  /** INTEGRATION_SOURCE_MANAGE: may register a source and change its business settings, switch it on, delete it. */
  business: boolean;
  /** Any INTEGRATION_SOURCE_* code: may SEE the business settings and the sync history. The platform administrator holds none of them, so it is shown the registered list only. */
  businessRead: boolean;
}

/** The business settings WITHOUT the connection: what a caller that is not allowed to see technical detail gets (sync history for a read-only role, and the fixtures that pin the rules). */
export const BUSINESS_ACCESS: IntegrationAccess = Object.freeze({ connection: false, platform: false, business: true, businessRead: true });
/** The platform administrator: the connection, never the business settings. */
export const PLATFORM_ACCESS: IntegrationAccess = Object.freeze({ connection: true, platform: true, business: false, businessRead: false });
/** The business administrator with full access to the integration part (INTEGRATION_SOURCE_MANAGE): the business settings and the connection, but not the platform's own authority. */
export const BUSINESS_FULL_ACCESS: IntegrationAccess = Object.freeze({ connection: true, platform: false, business: true, businessRead: true });
/** A caller that holds both kinds of permission (only possible for an account that is deliberately given both), and what internal callers that already did their own checks use. */
export const FULL_ACCESS: IntegrationAccess = Object.freeze({ connection: true, platform: true, business: true, businessRead: true });

/** The settings a platform-only caller may NOT change. Everything a source carries except the connection is a business setting. */
export const BUSINESS_FIELDS = [
  'name',
  'code',
  'sourceType',
  'providerKey',
  'ingestionMethod',
  'enabled',
  'supportedEntities',
  'fieldMapping',
  'connectorSettings',
  'ownershipRules',
  'syncDirection',
  'syncFrequency',
] as const;
export type BusinessField = (typeof BUSINESS_FIELDS)[number];

/** The built-in Manual source and the test source have no external system to connect to, so there is no connection to complete before they can be on. Every other type needs one. */
export const requiresConnection = (sourceType: IntegrationSourceType): boolean =>
  sourceType !== IntegrationSourceType.INTERNAL_MANUAL && sourceType !== IntegrationSourceType.TEST_MOCK;

/** Key-order-independent text of a value, to compare a stored setting with a submitted one. */
function stable(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stable(record[key])}`).join(',')}}`;
}

/** A setting with nothing in it: absent, null, blank text, an empty list or object. An empty submission over an empty stored value is not a change. */
const isBlank = (value: unknown): boolean =>
  value === undefined ||
  value === null ||
  (typeof value === 'string' && value.trim() === '') ||
  (Array.isArray(value) && value.length === 0) ||
  (typeof value === 'object' && !Array.isArray(value) && Object.keys(value as Record<string, unknown>).length === 0);

/** The business settings a submitted update would CHANGE: every submitted business field whose value differs from what is stored. A field left out is not a change, and neither is
 *  resending the stored value or a blank over a blank — so a form that sends everything it was shown does not trip the rule. */
export function changedBusinessFields(stored: Partial<IntegrationSource>, submitted: Record<string, unknown>): BusinessField[] {
  return BUSINESS_FIELDS.filter((field) => {
    if (!(field in submitted) || submitted[field] === undefined) return false;
    const before = (stored as Record<string, unknown>)[field];
    const after = submitted[field];
    if (isBlank(before) && isBlank(after)) return false;
    return stable(before) !== stable(after);
  });
}

/** Whether a stored connection (the decrypted `authConfig`) has what a pulled source cannot work without: a base URL. Says nothing about the value. */
export function hasBaseUrl(config: unknown): boolean {
  if (typeof config !== 'object' || config === null) return false;
  const baseUrl = (config as Record<string, unknown>).baseUrl;
  return typeof baseUrl === 'string' && baseUrl.trim() !== '';
}

/** `text` for the platform administrator; the neutral sentence (or null when there is no error) for everyone else. */
export function visibleError(text: string | null | undefined, access: IntegrationAccess): string | null {
  if (!text) return null;
  return access.connection ? text : INTEGRATION_ACCESS_MESSAGE.ERROR_DETAIL_HIDDEN;
}

/**
 * What the caller may do beyond running a sync when it decides on a held external meter. The right to run a sync (INTEGRATION_SOURCE_SYNC) does NOT carry the meter permissions: creating a meter in the
 * inventory is METER_INVENTORY_CREATE, and mapping a provider's meter to an existing CCB meter is METER_MAPPING — each worked out per request from the live permission set, and enforced by the
 * review service itself (below the route, not only on it).
 */
export interface MeterReviewAccess {
  /** METER_INVENTORY_CREATE: may create the held record as a new meter in the inventory. */
  createMeter: boolean;
  /** METER_MAPPING: may map the held record to an existing CCB meter. */
  mapMeter: boolean;
}

export const NO_METER_REVIEW_ACCESS: MeterReviewAccess = Object.freeze({ createMeter: false, mapMeter: false });
