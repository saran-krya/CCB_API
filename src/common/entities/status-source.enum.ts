/**
 * Who last set an entity's `status` — shared by the Community/Property/Unit `status_source`
 * column (Phase 1 of the source/status architecture, see docs/SOURCE_REGISTRY_FOUNDATION.md) rather than one
 * copy per module, since all of them mean exactly the same thing. `MANUAL` for every row set through that entity's
 * own dedicated status-update path (today, the only path that exists); `null` on a row written before this
 * column existed — functionally identical to `MANUAL`, since no non-manual write path exists yet for any of
 * these entities (verified; Development and Phase, which also carried the column, are archived). `EXTERNAL` is unused until Phase 2's sync framework exists; a future sync's
 * conflict logic checks this before applying an incoming status change, so a human's manual correction is
 * never silently reverted by the next sync.
 */
export enum StatusSource {
  MANUAL = 'manual',
  EXTERNAL = 'external',
}
