/**
 * A deliberately tiny path language for reading values out of JSON / XML records. It exists so a mapping can say "the meter id is at `device.id`"
 * without any expression engine: only keys, numeric indexes and `[*]` are understood. No filters, no recursion (`..`), no functions, nothing that
 * could execute — a path that uses anything else is rejected when the mapping is saved.
 *
 *   $.data[*]            every element of `data` (the leading `$` is optional)
 *   device.id            key access
 *   readings[0].value    index access
 *   ['kWh total']        a key that is not a plain word
 *   @id, #text           XML attribute / text keys (see xml.parser)
 */

export class PathError extends Error {}

export type PathStep = { kind: 'key'; key: string } | { kind: 'index'; index: number } | { kind: 'wildcard' };

export const MAX_PATH_LENGTH = 200;
export const MAX_PATH_STEPS = 20;
/** Upper bound on the values one path may expand to, so a hostile payload cannot make a wildcard path explode. */
export const MAX_PATH_RESULTS = 1_000_000;

const PLAIN_KEY = /^[A-Za-z0-9_@#:-]+$/;

export function parsePath(path: string): PathStep[] {
  if (typeof path !== 'string' || path.length === 0) throw new PathError('The path is empty.');
  if (path.length > MAX_PATH_LENGTH) throw new PathError(`The path is longer than ${MAX_PATH_LENGTH} characters.`);
  let rest = path.trim();
  if (rest.startsWith('$')) rest = rest.slice(1);
  const steps: PathStep[] = [];
  let i = 0;
  const push = (step: PathStep) => {
    steps.push(step);
    if (steps.length > MAX_PATH_STEPS) throw new PathError(`The path has more than ${MAX_PATH_STEPS} steps.`);
  };
  while (i < rest.length) {
    const ch = rest[i];
    if (ch === '.') {
      i += 1;
      if (rest[i] === '.') throw new PathError('Recursive descent (..) is not supported.');
      const start = i;
      while (i < rest.length && rest[i] !== '.' && rest[i] !== '[') i += 1;
      const key = rest.slice(start, i);
      if (!PLAIN_KEY.test(key)) throw new PathError(`"${key}" is not a plain key (letters, digits, _ - : @ #). Use ['…'] for other keys.`);
      push({ kind: 'key', key });
    } else if (ch === '[') {
      const close = rest.indexOf(']', i);
      if (close === -1) throw new PathError('A "[" is never closed.');
      const inner = rest.slice(i + 1, close).trim();
      i = close + 1;
      if (inner === '*') push({ kind: 'wildcard' });
      else if (/^\d+$/.test(inner)) push({ kind: 'index', index: Number(inner) });
      else if ((inner.startsWith("'") && inner.endsWith("'") && inner.length >= 2) || (inner.startsWith('"') && inner.endsWith('"') && inner.length >= 2)) {
        const key = inner.slice(1, -1);
        if (key.length === 0 || key.length > 100 || /[\r\n]/.test(key)) throw new PathError('A quoted key must be 1-100 characters on one line.');
        push({ kind: 'key', key });
      } else throw new PathError(`"[${inner}]" is not supported: only [n], [*] and ['key'] are (no filters or expressions).`);
    } else {
      // a leading bare key ("device.id" has no leading dot)
      if (steps.length > 0) throw new PathError(`Unexpected "${ch}" in the path.`);
      const start = i;
      while (i < rest.length && rest[i] !== '.' && rest[i] !== '[') i += 1;
      const key = rest.slice(start, i);
      if (!PLAIN_KEY.test(key)) throw new PathError(`"${key}" is not a plain key (letters, digits, _ - : @ #). Use ['…'] for other keys.`);
      push({ kind: 'key', key });
    }
  }
  return steps;
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** Every value the path reaches (a wildcard fans out; a missing key yields nothing). Own properties only — never the prototype chain. */
export function evaluatePath(root: unknown, steps: readonly PathStep[]): unknown[] {
  let current: unknown[] = [root];
  for (const step of steps) {
    const next: unknown[] = [];
    for (const node of current) {
      if (step.kind === 'key') {
        if (isObject(node) && Object.prototype.hasOwnProperty.call(node, step.key)) next.push(node[step.key]);
      } else if (step.kind === 'index') {
        if (Array.isArray(node) && step.index < node.length) next.push(node[step.index]);
      } else if (Array.isArray(node)) {
        next.push(...node);
      } else if (isObject(node)) {
        next.push(...Object.values(node));
      }
      if (next.length > MAX_PATH_RESULTS) throw new PathError('The path matches too many values.');
    }
    current = next;
    if (current.length === 0) break;
  }
  return current;
}

/** The first value the path reaches, or undefined. */
export function getFirstByPath(root: unknown, path: string | readonly PathStep[]): unknown {
  const steps = typeof path === 'string' ? parsePath(path) : path;
  return evaluatePath(root, steps)[0];
}

/** True when `path` is accepted by `parsePath` (used by the mapping validator). */
export function isValidPath(path: string): boolean {
  try {
    parsePath(path);
    return true;
  } catch {
    return false;
  }
}
