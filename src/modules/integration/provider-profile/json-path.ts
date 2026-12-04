/**
 * Dot paths into a parsed JSON answer (`data.items`, `meta.next`, `items.0.id`) — the whole of how a provider profile says where things are in an answer. Deliberately tiny: no wildcards, no filters,
 * no expressions, nothing a provider (or a mistaken profile) could use to make the reader do more than walk down named keys and list positions.
 */

import { PROFILE_LIMITS } from './provider-profile.constants';

const SEGMENT = /^[A-Za-z0-9_$][A-Za-z0-9_$-]*$/;
/** Keys that would reach into the prototype chain rather than into the answer. */
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

/**
 * `$` is the ROOT of the answer — JSONPath's own spelling of "the answer itself": `$` alone says the answer is the list (a direct JSON array), `$.records` is the same as `records`. A path is read through this, so a
 * definition may write either spelling; an empty path still means the same. (A provider key literally named `$` cannot be addressed: `$` always means the root.)
 */
export function normalizeJsonPath(path: string): string {
  if (path === '$') return '';
  return path.startsWith('$.') && path.length > 2 ? path.slice(2) : path;
}

/** Whether `path` is a path this reader accepts. An empty path (or `$`) is valid only where `allowEmpty` (it means "the value itself"). */
export function isValidJsonPath(path: unknown, options: { allowEmpty?: boolean } = {}): boolean {
  if (typeof path !== 'string') return false;
  const normalized = normalizeJsonPath(path);
  if (normalized === '') return Boolean(options.allowEmpty);
  if (path.length > PROFILE_LIMITS.jsonPathMaxLength) return false;
  return normalized.split('.').every((segment) => SEGMENT.test(segment) && !FORBIDDEN_SEGMENTS.has(segment));
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The value at `path` in `root`, or `undefined` when any step is missing. An empty path is `root` itself. Walks own properties of objects and positions of arrays only. */
export function getByPath(root: unknown, path: string): unknown {
  const target = normalizeJsonPath(path);
  if (target === '') return root;
  let current: unknown = root;
  for (const segment of target.split('.')) {
    if (FORBIDDEN_SEGMENTS.has(segment)) return undefined;
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return undefined;
      current = current[Number(segment)];
    } else if (isObject(current) && Object.prototype.hasOwnProperty.call(current, segment)) {
      current = current[segment];
    } else {
      return undefined;
    }
  }
  return current;
}
