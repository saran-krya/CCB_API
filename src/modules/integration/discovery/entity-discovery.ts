import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { SYNC_ORDER } from '../integration.constants';

/**
 * ENTITY DISCOVERY — which data an API offers, asked of the API itself. A system that answers ONE address for everything (the Generic REST API and Custom API Contract styles, api-styles.ts) lists the
 * entity types it supports when that address is asked without one: `{ "status": "ok", "supportedEntities": ["communities", "properties", …] }`. This file is the pure half: it reads such an answer and says what
 * it states — nothing is fetched here, nothing is stored, nothing is applied to a source.
 *
 * What it will and will not claim, by design:
 *  - The list is the API's own. An entity type is offered only when the API named it AND it is one CCB synchronizes (`MappedEntityType`); a name the API lists that CCB does not synchronize is reported by name
 *    (`other`, sanitized) and never offered. Nothing is added to the list from CCB's side — an API that lists nothing CCB can import is a failure, not an empty success.
 *  - The answer is untrusted input: only strings of a plain name shape are read, the list is bounded, and no other part of the answer is ever returned.
 *  - A `status` the API states that is not "ok" is not discovery — an API that reports it is not ready is said to be so.
 */

export const ENTITY_DISCOVERY_LIMITS = { maxListed: 50, maxNameLength: 64, maxOtherShown: 20 } as const;

/** Why an API could not say which data it offers — each one a different thing to fix, so each is its own code. */
export type EntityDiscoveryFailure =
  | 'unsupported' //       the API style has no single address to ask (a table-based API): nothing was sent
  | 'configuration' //     the address or the credentials as entered are not usable: nothing was sent
  | 'unreachable' //       the request could not be made (host, certificate, timeout, the address is not allowed)
  | 'authentication' //    the API refused the credentials (HTTP 401 / 403)
  | 'not_found' //         nothing at the address (HTTP 404)
  | 'unexpected_status' // any other HTTP answer that is not a success
  | 'not_json' //          a success that is not a JSON object
  | 'not_ready' //         the API's own `status` says it is not ready
  | 'no_list' //           a JSON object that does not list the data it offers
  | 'none_supported'; //   a list in which nothing is an entity type CCB imports

export type EntityDiscoveryResult =
  | {
      found: true;
      /** The entity types the API offers that CCB synchronizes, in the order a run processes them. */
      entities: MappedEntityType[];
      /** Names the API listed that CCB does not synchronize (sanitized, bounded) — said to the person, never offered. */
      other: string[];
    }
  | { found: false; reason: EntityDiscoveryFailure; message: string };

const NAME = /^[A-Za-z][A-Za-z0-9_]*$/;
const KNOWN = new Set<string>(Object.values(MappedEntityType));
const isPlainObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

const fail = (reason: EntityDiscoveryFailure, message: string): EntityDiscoveryResult => ({ found: false, reason, message });

/** The words for each failure that is the same wherever it comes from (the service adds the ones that need the HTTP answer). */
export const ENTITY_DISCOVERY_MESSAGE = {
  unsupported: 'This API style does not list the data it offers, so the data types are added by hand.',
  notJson: 'Your API answered, but not with a list of data CCB can read.',
  notReady: 'Your API reported that it is not ready yet. Try again in a moment.',
  noList: 'Your API answered, but it does not list the data it offers.',
  noneSupported: 'Your API lists no data that CCB can import.',
} as const;

/**
 * What an API's answer says it offers. `entitiesField` is the name the API style gives the list (`supportedEntities`). Never throws, for any input.
 */
export function readSupportedEntities(body: unknown, entitiesField: string): EntityDiscoveryResult {
  if (!isPlainObject(body)) return fail('not_json', ENTITY_DISCOVERY_MESSAGE.notJson);

  const status = body.status;
  if (typeof status === 'string' && status.trim().toLowerCase() !== 'ok') return fail('not_ready', ENTITY_DISCOVERY_MESSAGE.notReady);

  const listed = Object.prototype.hasOwnProperty.call(body, entitiesField) ? body[entitiesField] : undefined;
  if (!Array.isArray(listed)) return fail('no_list', ENTITY_DISCOVERY_MESSAGE.noList);

  const offered = new Set<string>();
  const other: string[] = [];
  for (const item of listed.slice(0, ENTITY_DISCOVERY_LIMITS.maxListed)) {
    if (typeof item !== 'string') continue;
    const name = item.trim();
    if (name.length === 0 || name.length > ENTITY_DISCOVERY_LIMITS.maxNameLength || !NAME.test(name)) continue;
    if (KNOWN.has(name)) offered.add(name);
    else if (!other.includes(name) && other.length < ENTITY_DISCOVERY_LIMITS.maxOtherShown) other.push(name);
  }

  const entities = SYNC_ORDER.filter((type) => offered.has(type));
  if (entities.length === 0) return fail('none_supported', ENTITY_DISCOVERY_MESSAGE.noneSupported);
  return { found: true, entities: [...entities], other };
}
