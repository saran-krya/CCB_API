/**
 * Whether a record the source offers is OLDER than the version CCB already applied (a late or replayed delivery, which must never overwrite newer data).
 *
 * The source's version is read to the MILLISECOND (JavaScript's own precision). It used to be stored in `datetime` columns with no fractional seconds, which MySQL ROUNDS: a source version of
 * 11:11:23.532 was kept as 11:11:24, so the very record that had just been applied looked "older than the version CCB already holds" on every later run (and a change made within the same second
 * was lost). The columns are now `datetime(6)` (migration 1799950000000) and the comparison is exact.
 *
 * A row written BEFORE that migration still holds a whole-second value, possibly rounded UP. A stored version that lies exactly on a second is therefore given the second's slack: a record within
 * that second is the same version, not an older one. The slack is only ever applied to such a value — a stored version with milliseconds is compared exactly.
 */
export function isOlderVersion(incoming: Date | null | undefined, stored: Date | null | undefined): boolean {
  if (!incoming || !stored) return false;
  const offered = incoming.getTime();
  const held = stored.getTime();
  if (offered >= held) return false;
  const slack = held % 1000 === 0 ? 999 : 0;
  return offered < held - slack;
}
