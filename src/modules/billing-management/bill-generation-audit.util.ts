/**
 * What a bill-generation run writes to the audit trail, and how it is read back.
 *
 * Until now the trail kept only the COUNTS of a run (generated / failed / skipped): a unit that could not be billed left no trace of who or why, and the
 * list returned by `generateBillsForBillRun` was thrown away by the approval that called it. The entry now carries each failed unit with its reason, so the
 * people who run "Generate missing bills" (and anyone reading the trail) can see exactly what held a unit back. Pure functions: no database.
 *
 * `audit_logs.new_value` is a TEXT column (64 KB), so the list is bounded: at most `MAX_AUDITED_FAILURES` units, each reason cut to `MAX_AUDITED_REASON_LENGTH`
 * characters, and the whole value kept under `MAX_AUDIT_VALUE_LENGTH`. The counts are always exact; `failedTruncated` says when units were left off the list.
 */

/** Who started the run: the approval that just flipped the bill run to APPROVED, or a person pressing "Generate missing bills". */
export type GenerationTrigger = 'approval' | 'generate_missing';

export interface FailedUnitEntry {
  unitId: number;
  unitNumber: string | null;
  reason: string;
}

export interface GenerationAuditValue {
  trigger: GenerationTrigger;
  generatedCount: number;
  failedCount: number;
  skippedAlreadyBilled: number;
  failed: FailedUnitEntry[];
  /** True when `failedCount` is larger than the list (the list is bounded; the count is not). */
  failedTruncated?: true;
}

export const MAX_AUDITED_FAILURES = 100;
export const MAX_AUDITED_REASON_LENGTH = 400;
/** Under the 65,535 BYTES a TEXT column holds (measured in UTF-8 bytes, not characters: a reason may carry multi-byte characters). */
export const MAX_AUDIT_VALUE_BYTES = 60_000;

const clip = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export function generationAuditValue(input: {
  trigger: GenerationTrigger;
  generatedCount: number;
  failed: ReadonlyArray<{ unitId: number; reason: string }>;
  skippedAlreadyBilled: number;
  unitNumbers: ReadonlyMap<number, string>;
}): GenerationAuditValue {
  const entries: FailedUnitEntry[] = input.failed
    .slice(0, MAX_AUDITED_FAILURES)
    .map((f) => ({ unitId: f.unitId, unitNumber: input.unitNumbers.get(f.unitId) ?? null, reason: clip(f.reason, MAX_AUDITED_REASON_LENGTH) }));
  const value: GenerationAuditValue = {
    trigger: input.trigger,
    generatedCount: input.generatedCount,
    failedCount: input.failed.length,
    skippedAlreadyBilled: input.skippedAlreadyBilled,
    failed: entries,
  };
  // belt and braces: whatever the reasons look like, the stored value must fit its column
  while (value.failed.length > 0 && Buffer.byteLength(JSON.stringify(value), 'utf8') > MAX_AUDIT_VALUE_BYTES) value.failed.pop();
  if (value.failed.length < input.failed.length) value.failedTruncated = true;
  return value;
}

/** The entry as read back from `audit_logs.new_value` (a JSON string). Anything that is not shaped like a generation entry yields null — an old entry with counts only, a damaged one. */
export function parseGenerationAudit(raw: string | null | undefined): GenerationAuditValue | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const v = parsed as Record<string, unknown>;
  if (typeof v.generatedCount !== 'number' || typeof v.failedCount !== 'number') return null;
  const failed = Array.isArray(v.failed)
    ? v.failed.filter(
        (f): f is FailedUnitEntry => typeof f === 'object' && f !== null && typeof (f as FailedUnitEntry).unitId === 'number' && typeof (f as FailedUnitEntry).reason === 'string',
      )
    : [];
  return {
    trigger: v.trigger === 'generate_missing' ? 'generate_missing' : 'approval',
    generatedCount: v.generatedCount,
    failedCount: v.failedCount,
    skippedAlreadyBilled: typeof v.skippedAlreadyBilled === 'number' ? v.skippedAlreadyBilled : 0,
    failed: failed.map((f) => ({ unitId: f.unitId, unitNumber: typeof f.unitNumber === 'string' ? f.unitNumber : null, reason: f.reason })),
    ...(v.failedTruncated === true ? { failedTruncated: true as const } : {}),
  };
}
