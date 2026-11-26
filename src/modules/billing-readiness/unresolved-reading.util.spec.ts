import { ACCEPTED_READING_SQL, UNAPPROVED_CLEAN_READING_SQL, UNRESOLVED_READING_SQL, UNRESOLVED_SEVERITY_SQL, unresolvedReadingSql } from './unresolved-reading.util';

/**
 * The one definition of "a reading that still holds a property back", shared by the property count and the per-unit explanation. These tests pin the text of the
 * fragments (so the property and the unit can never be given different definitions by accident). What the fragments SELECT on real rows is exercised against MySQL by
 * the throw-away-database check, as for every SQL in this module.
 *
 * Documented rules behind them (BILLING_READINESS_BUSINESS_RULES_CONFIRMATION.md): item 1 and item 2 — a property is READY only when all expected readings for its
 * billable units are approved; item 3 — unresolved CRITICAL/HIGH anomalies stop it, unresolved MEDIUM/LOW anomalies put it on hold, an approved reading never blocks.
 */
describe('unresolved reading SQL fragments', () => {
  it('UNRESOLVED_READING_SQL is unchanged: a pending or rejected reading that is an anomaly, or any rejected reading (property-wide, item 3)', () => {
    expect(UNRESOLVED_READING_SQL).toBe("(r.approval_status IN ('pending', 'rejected') AND (r.validation_status = 'anomaly' OR r.approval_status = 'rejected'))");
  });

  it('a reading with no severity (a clean reading that is not approved) counts as HIGH, as a rejected clean reading always did', () => {
    expect(UNRESOLVED_SEVERITY_SQL).toBe("COALESCE(r.anomaly_severity, 'high')");
  });

  it('ACCEPTED_READING_SQL is unchanged: approved, with a value, linked to a unit', () => {
    expect(ACCEPTED_READING_SQL).toBe("(r.approval_status = 'approved' AND r.reading_value IS NOT NULL AND r.unit_id IS NOT NULL)");
  });

  it('UNAPPROVED_CLEAN_READING_SQL (items 1 and 2): a CLEAN reading that is pending (sent back by a reviewer), of a billable unit only', () => {
    expect(UNAPPROVED_CLEAN_READING_SQL).toBe("(r.approval_status = 'pending' AND r.validation_status = 'clean' AND r.unit_id IN (:...billableUnitIds))");
  });

  describe('unresolvedReadingSql — the fragment both services use', () => {
    it('with no billable unit there is nothing to scope to: it is exactly the unchanged anomaly / rejected definition (no empty IN list is ever produced)', () => {
      expect(unresolvedReadingSql([])).toBe(UNRESOLVED_READING_SQL);
    });

    it('with billable units it adds the pending clean readings of those units, and nothing else', () => {
      expect(unresolvedReadingSql([4, 5])).toBe(`(${UNRESOLVED_READING_SQL} OR ${UNAPPROVED_CLEAN_READING_SQL})`);
    });
  });
});
