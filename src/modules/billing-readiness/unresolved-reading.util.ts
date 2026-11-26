/**
 * The definitions every readiness query shares, written ONCE as SQL fragments over the alias `r` (meter_readings), so the property-level count
 * (BillingReadinessService.getUnresolvedAnomalyCounts) and the per-unit explanation (UnitReadinessService) can never drift apart.
 *
 * UNRESOLVED — BILLING_READINESS_BUSINESS_RULES_CONFIRMATION.md item 3: an anomaly whose reading has not been approved. Approving IS what resolves it.
 * A reviewer's REJECTION is not a resolution (it says "this reading is wrong"), so a rejected reading stays unresolved until it is corrected and approved —
 * whether it was flagged as an anomaly on arrival or was a clean reading rejected later. A rejected reading that arrived clean carries no severity, so it
 * counts as HIGH: it must stop the property, never pass silently.
 *
 * UNAPPROVED CLEAN — items 1 and 2 of the same document: a property is READY only when ALL expected readings for its billable units are approved (100%). The system
 * approves a clean reading the moment it arrives, so a clean reading is pending only when a reviewer sent an approved one back (revoke) or changed its value (correct
 * returns it to pending as well). It is judged for the property's BILLABLE units only — those are the units whose readings are "expected" — and, like a rejected clean
 * reading, it carries no severity, so it counts as HIGH: it stops the property until it is approved again. An approved reading never blocks (item 3).
 *
 * ACCEPTED — a reading billing can rely on: approved, with a value, linked to a unit.
 */
export const UNRESOLVED_READING_SQL = "(r.approval_status IN ('pending', 'rejected') AND (r.validation_status = 'anomaly' OR r.approval_status = 'rejected'))";

/** A CLEAN reading that is pending (sent back by a reviewer), of a billable unit. The caller binds :billableUnitIds. */
export const UNAPPROVED_CLEAN_READING_SQL = "(r.approval_status = 'pending' AND r.validation_status = 'clean' AND r.unit_id IN (:...billableUnitIds))";

/**
 * What a readiness query filters on: the anomaly / rejected definition (property-wide, as documented), plus the pending clean readings of the billable units.
 * The caller passes `{ billableUnitIds }` as the query parameters. With no billable unit there is nothing to add (and no empty IN list is ever produced).
 */
export function unresolvedReadingSql(billableUnitIds: readonly number[]): string {
  return billableUnitIds.length > 0 ? `(${UNRESOLVED_READING_SQL} OR ${UNAPPROVED_CLEAN_READING_SQL})` : UNRESOLVED_READING_SQL;
}

/** The severity bucket of an unresolved reading (NULL severity = a clean reading that was rejected later, or one that is pending again). */
export const UNRESOLVED_SEVERITY_SQL = "COALESCE(r.anomaly_severity, 'high')";

/** ACCEPTED over any alias of meter_readings (D6 also needs it for the "previous reading" side of a query that already uses `r`). */
export function acceptedReadingSql(alias: string): string {
  return `(${alias}.approval_status = 'approved' AND ${alias}.reading_value IS NOT NULL AND ${alias}.unit_id IS NOT NULL)`;
}

export const ACCEPTED_READING_SQL = acceptedReadingSql('r');
