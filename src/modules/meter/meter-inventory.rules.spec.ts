import {
  buildInventorySummary,
  COMMISSIONED_OPEN_ASSIGNMENT_SQL,
  SUB_METER_MAPPING_FILTERS,
  subMeterMappingCondition,
  unitHasSubMeterCondition,
} from './meter-inventory.rules';

describe('meter inventory rules', () => {
  describe('subMeterMappingCondition (the sub meter list filter, in SQL against the alias `s`)', () => {
    it('unmapped = the current pointer holds no unit; mapped = it holds one', () => {
      expect(subMeterMappingCondition('unmapped')).toBe('s.unit_id IS NULL');
      expect(subMeterMappingCondition('mapped')).toBe('s.unit_id IS NOT NULL');
    });

    it('commissioned / not_commissioned are exact complements over the mapped meters, decided by the OPEN assignment', () => {
      const commissioned = subMeterMappingCondition('commissioned');
      const notCommissioned = subMeterMappingCondition('not_commissioned');
      expect(commissioned).toBe(`s.unit_id IS NOT NULL AND ${COMMISSIONED_OPEN_ASSIGNMENT_SQL}`);
      expect(notCommissioned).toBe(`s.unit_id IS NOT NULL AND NOT ${COMMISSIONED_OPEN_ASSIGNMENT_SQL}`);
      // the open assignment, not a closed one, and not a soft-deleted one
      expect(COMMISSIONED_OPEN_ASSIGNMENT_SQL).toContain('ma.effective_to IS NULL');
      expect(COMMISSIONED_OPEN_ASSIGNMENT_SQL).toContain('ma.deleted_at IS NULL');
      expect(COMMISSIONED_OPEN_ASSIGNMENT_SQL).toContain('ma.commissioned_on IS NOT NULL');
    });

    it('has a condition for every value the API accepts, and the statements are fixed text (nothing a caller sends is ever put in them)', () => {
      for (const filter of SUB_METER_MAPPING_FILTERS) {
        const sql = subMeterMappingCondition(filter);
        expect(sql).toMatch(/^s\.unit_id IS (NOT )?NULL/);
        expect(sql).not.toMatch(/[:?$'"]/);
      }
    });
  });

  describe('unitHasSubMeterCondition (the units a meter can still be mapped to)', () => {
    it('a unit "has" a meter when a live sub meter points at it; "has none" is the exact complement', () => {
      const has = unitHasSubMeterCondition(true);
      const hasNone = unitHasSubMeterCondition(false);
      expect(has).toBe('EXISTS (SELECT 1 FROM sub_meters sm WHERE sm.unit_id = u.id AND sm.deleted_at IS NULL)');
      expect(hasNone).toBe(`NOT ${has}`);
    });
  });

  describe('buildInventorySummary', () => {
    it('reads the counts MySQL returns as strings', () => {
      const summary = buildInventorySummary(
        { total: '4', active: '3', inactive: '1' },
        { total: '100', active: '90', inactive: '10', mapped: '70', unmapped: '30', commissioned: '60', awaitingInstallation: '25' },
      );
      expect(summary.master).toEqual({ total: 4, active: 3, inactive: 1 });
      expect(summary.sub).toEqual({ total: 100, active: 90, inactive: 10, mapped: 70, unmapped: 30, commissioned: 60, notCommissioned: 10, awaitingInstallation: 25 });
    });

    it('is all zeros for an empty table (MySQL answers a SUM over no rows with NULL, and nothing at all for no row)', () => {
      const empty = buildInventorySummary({ total: '0', active: null, inactive: null }, { total: 0, active: null, mapped: null, commissioned: null, unmapped: null });
      expect(empty.master).toEqual({ total: 0, active: 0, inactive: 0 });
      expect(empty.sub).toEqual({ total: 0, active: 0, inactive: 0, mapped: 0, unmapped: 0, commissioned: 0, notCommissioned: 0, awaitingInstallation: 0 });
      expect(buildInventorySummary(undefined, undefined).sub.total).toBe(0);
    });

    it('says who created the records: CCB or an external source (the rest of the summary is unchanged)', () => {
      const summary = buildInventorySummary({ total: '68', active: '68', inactive: '0', external: '3' }, { total: '1832', active: '1830', inactive: '2', external: '40' });
      expect(summary.origin).toEqual({ master: { ccb: 65, external: 3 }, sub: { ccb: 1792, external: 40 } });
      expect(summary.master).toEqual({ total: 68, active: 68, inactive: 0 });
    });

    it('counts every meter as CCB-created while nothing is external (a database that never synced meters)', () => {
      expect(buildInventorySummary({ total: 4 }, { total: 9 }).origin).toEqual({ master: { ccb: 4, external: 0 }, sub: { ccb: 9, external: 0 } });
      expect(buildInventorySummary(undefined, undefined).origin).toEqual({ master: { ccb: 0, external: 0 }, sub: { ccb: 0, external: 0 } });
    });

    it('never reports a negative "not commissioned"', () => {
      expect(buildInventorySummary({}, { mapped: 3, commissioned: 5 }).sub.notCommissioned).toBe(0);
    });
  });
});
