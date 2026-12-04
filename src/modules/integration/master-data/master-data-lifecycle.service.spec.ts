import { StatusSource } from '../../../common/entities/status-source.enum';
import { MASTER_DATA_AUDIT_ACTION } from '../../../audit/audit.constants';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { SyncRecordAction } from '../entities/sync-record-result.entity';
import { fakeRepo } from '../sync/testing/sync-test-doubles';
import { MasterDataLifecycleService } from './master-data-lifecycle.service';

const ACTOR = { kind: 'system' } as const;
const SOURCE = { id: 4, code: 'ESTATE_DB' };

/**
 * The lifecycle step over in-memory repositories. `usage` stands in for the answers of the few raw queries that decide whether a record is IN USE (customers, open meter assignments, occupancy, active children):
 * the rules under test are the service's, not MySQL's.
 */
function setup(usage: { unit?: Record<number, { customers?: number; extra?: number; assignments?: number; occupancy?: string }>; activeUnits?: Record<number, number>; activeProperties?: Record<number, number>; duplicateUnits?: number } = {}) {
  const communities = fakeRepo<any>();
  const properties = fakeRepo<any>();
  const units = fakeRepo<any>();
  const mappings = fakeRepo<any>();
  const audit = { record: jest.fn(async () => undefined) };
  const dataSource = {
    query: jest.fn(async (sql: string, params: unknown[]) => {
      if (/FROM customers WHERE unit_id/.test(sql)) {
        const u = usage.unit?.[Number(params[0])] ?? {};
        return [{ customers: u.customers ?? 0, extra: u.extra ?? 0, assignments: u.assignments ?? 0, occupancy: u.occupancy ?? 'unknown' }];
      }
      if (/FROM units WHERE property_id/.test(sql)) return [{ n: usage.activeUnits?.[Number(params[0])] ?? 0 }];
      if (/FROM properties WHERE community_id/.test(sql)) return [{ n: usage.activeProperties?.[Number(params[0])] ?? 0 }];
      if (/JOIN units u ON u\.id = \?/.test(sql)) return [{ n: usage.duplicateUnits ?? 0 }];
      return [];
    }),
  };
  const service = new MasterDataLifecycleService(communities as never, properties as never, units as never, mappings as never, dataSource as never, audit as never);
  const seedUnit = (over: Record<string, unknown> = {}) => units.save({ unitNumber: '1204', status: 'active', statusSource: null, ...over });
  const seedMapping = (entityType: MappedEntityType, entityId: number, over: Record<string, unknown> = {}) =>
    mappings.save({ entityType, entityId, source: SOURCE, externalId: `ext-${entityId}`, sourceStatus: 'present', missingSince: null, reviewReason: null, ...over });
  return { service, communities, properties, units, mappings, audit, dataSource, seedUnit, seedMapping };
}

describe('MasterDataLifecycleService — what happens in CCB when a record leaves its source, and when it returns', () => {
  describe('a record that is not in use', () => {
    it('is ARCHIVED (never deleted) when the source no longer offers it, marked as the sync’s doing, and audited', async () => {
      const t = setup();
      const unit = await t.seedUnit();
      const mapping = await t.seedMapping(MappedEntityType.UNIT, unit.id);

      const outcome = await t.service.markGone(SOURCE, MappedEntityType.UNIT, mapping, 'missing', 'is no longer offered by the source', ACTOR);

      expect(outcome).toMatchObject({ action: SyncRecordAction.ARCHIVED, entityId: unit.id });
      expect(t.units._rows[0]).toMatchObject({ status: 'archived', statusSource: StatusSource.EXTERNAL });
      expect(t.units._rows).toHaveLength(1); // nothing deleted
      expect(t.mappings._rows[0]).toMatchObject({ sourceStatus: 'missing', reviewReason: null });
      expect(t.mappings._rows[0].missingSince).toBeInstanceOf(Date);
      expect(t.audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ moduleName: 'units', entityId: unit.id, action: MASTER_DATA_AUDIT_ACTION.ARCHIVE, oldValue: { status: 'active' }, newValue: expect.objectContaining({ status: 'archived', sourceId: 4 }) }),
        undefined,
        ACTOR,
      );
    });

    it('is made INACTIVE (not archived) when the source says it is inactive', async () => {
      const t = setup();
      const unit = await t.seedUnit();
      const mapping = await t.seedMapping(MappedEntityType.UNIT, unit.id);

      const outcome = await t.service.markGone(SOURCE, MappedEntityType.UNIT, mapping, 'inactive', 'status is "closed"', ACTOR);

      expect(outcome.action).toBe(SyncRecordAction.ARCHIVED);
      expect(t.units._rows[0].status).toBe('inactive');
      expect(t.mappings._rows[0].sourceStatus).toBe('inactive');
    });

    it('leaves a record that is already archived (or inactive for an inactive source) exactly as it is, quietly', async () => {
      const t = setup();
      const archived = await t.seedUnit({ status: 'archived', statusSource: StatusSource.MANUAL });
      const mapping = await t.seedMapping(MappedEntityType.UNIT, archived.id);
      const outcome = await t.service.markGone(SOURCE, MappedEntityType.UNIT, mapping, 'missing', 'gone', ACTOR);
      expect(outcome).toMatchObject({ action: SyncRecordAction.SKIPPED, quiet: true });
      expect(t.units._rows[0].statusSource).toBe(StatusSource.MANUAL); // a person's choice is never relabelled
      expect(t.audit.record).not.toHaveBeenCalled();

      const t2 = setup();
      const inactive = await t2.seedUnit({ status: 'archived' });
      const m2 = await t2.seedMapping(MappedEntityType.UNIT, inactive.id);
      expect((await t2.service.markGone(SOURCE, MappedEntityType.UNIT, m2, 'inactive', 'inactive', ACTOR)).action).toBe(SyncRecordAction.SKIPPED); // already beyond "inactive"
    });

    it('says so, and changes nothing, when the CCB record no longer exists at all', async () => {
      const t = setup();
      const mapping = await t.seedMapping(MappedEntityType.UNIT, 999);
      const outcome = await t.service.markGone(SOURCE, MappedEntityType.UNIT, mapping, 'missing', 'gone', ACTOR);
      expect(outcome).toMatchObject({ action: SyncRecordAction.SKIPPED, entityId: null });
      expect(t.mappings._rows[0].sourceStatus).toBe('missing');
    });
  });

  describe('a record that is IN USE is never changed — it is flagged for a person', () => {
    it.each([
      ['a customer is linked', { customers: 1 }, /1 customer link/],
      ['an additional-unit customer link exists', { extra: 2 }, /2 customer links/],
      ['a meter assignment is open', { assignments: 1 }, /open meter assignment/],
      ['a move-in was confirmed', { occupancy: 'occupied' }, /occupied \(a move-in was confirmed\)/],
    ])('a unit stays as it is when %s', async (_name, use, reason) => {
      const t = setup({ unit: { 1: use } });
      const unit = await t.seedUnit();
      const mapping = await t.seedMapping(MappedEntityType.UNIT, unit.id);

      const outcome = await t.service.markGone(SOURCE, MappedEntityType.UNIT, mapping, 'missing', 'is no longer offered by the source', ACTOR);

      expect(outcome).toMatchObject({ action: SyncRecordAction.REVIEW, entityId: unit.id });
      expect(outcome.message).toMatch(reason);
      expect(t.units._rows[0]).toMatchObject({ status: 'active', statusSource: null }); // untouched
      expect(t.mappings._rows[0]).toMatchObject({ sourceStatus: 'missing', reviewReason: expect.stringMatching(reason) });
      expect(t.audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: MASTER_DATA_AUDIT_ACTION.REVIEW_FLAG }), undefined, ACTOR);
    });

    it('is flagged once: the same reason on the next run is quiet, with no second audit row', async () => {
      const t = setup({ unit: { 1: { customers: 1 } } });
      const unit = await t.seedUnit();
      const mapping = await t.seedMapping(MappedEntityType.UNIT, unit.id);
      await t.service.markGone(SOURCE, MappedEntityType.UNIT, mapping, 'missing', 'gone', ACTOR);
      t.audit.record.mockClear();

      const again = await t.service.markGone(SOURCE, MappedEntityType.UNIT, t.mappings._rows[0], 'missing', 'gone', ACTOR);

      expect(again).toMatchObject({ action: SyncRecordAction.REVIEW, quiet: true });
      expect(t.audit.record).not.toHaveBeenCalled();
    });

    it('holds a property that still has an active unit, and a community that still has an active property', async () => {
      const t = setup({ activeUnits: { 1: 3 }, activeProperties: { 1: 1 } });
      const property = await t.properties.save({ code: 'P1', status: 'active' });
      const community = await t.communities.save({ code: 'C1', status: 'active' });
      const pm = await t.seedMapping(MappedEntityType.PROPERTY, property.id);
      const cm = await t.seedMapping(MappedEntityType.COMMUNITY, community.id);

      expect(await t.service.markGone(SOURCE, MappedEntityType.PROPERTY, pm, 'missing', 'gone', ACTOR)).toMatchObject({ action: SyncRecordAction.REVIEW, message: expect.stringContaining('still has 3 active units') });
      expect(await t.service.markGone(SOURCE, MappedEntityType.COMMUNITY, cm, 'missing', 'gone', ACTOR)).toMatchObject({ action: SyncRecordAction.REVIEW, message: expect.stringContaining('still has 1 active property') });
      expect(t.properties._rows[0].status).toBe('active');
      expect(t.communities._rows[0].status).toBe('active');
    });

    it('archives a property once its units are gone (children first, then parents)', async () => {
      const t = setup({ activeUnits: { 1: 0 } });
      const property = await t.properties.save({ code: 'P1', status: 'active' });
      const mapping = await t.seedMapping(MappedEntityType.PROPERTY, property.id);
      expect((await t.service.markGone(SOURCE, MappedEntityType.PROPERTY, mapping, 'missing', 'gone', ACTOR)).action).toBe(SyncRecordAction.ARCHIVED);
      expect(t.properties._rows[0]).toMatchObject({ status: 'archived', statusSource: StatusSource.EXTERNAL });
    });
  });

  describe('a record that comes back', () => {
    it('is reactivated when — and only when — the sync is what archived it', async () => {
      const t = setup();
      const unit = await t.seedUnit({ status: 'archived', statusSource: StatusSource.EXTERNAL });
      const mapping = await t.seedMapping(MappedEntityType.UNIT, unit.id, { sourceStatus: 'missing', missingSince: new Date(), reviewReason: 'old flag' });

      const outcome = await t.service.reactivate(SOURCE, MappedEntityType.UNIT, mapping, ACTOR);

      expect(outcome).toMatchObject({ action: SyncRecordAction.REACTIVATED });
      expect(t.units._rows[0]).toMatchObject({ status: 'active', statusSource: StatusSource.EXTERNAL });
      expect(t.mappings._rows[0]).toMatchObject({ sourceStatus: 'present', missingSince: null, reviewReason: null });
      expect(t.audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: MASTER_DATA_AUDIT_ACTION.REACTIVATE }), undefined, ACTOR);
    });

    it('leaves a record a PERSON deactivated that way, and flags it instead', async () => {
      const t = setup();
      const unit = await t.seedUnit({ status: 'inactive', statusSource: StatusSource.MANUAL });
      const mapping = await t.seedMapping(MappedEntityType.UNIT, unit.id, { sourceStatus: 'missing', missingSince: new Date() });

      const outcome = await t.service.reactivate(SOURCE, MappedEntityType.UNIT, mapping, ACTOR);

      expect(outcome).toMatchObject({ action: SyncRecordAction.REVIEW, message: expect.stringContaining('a person made it inactive') });
      expect(t.units._rows[0].status).toBe('inactive');
      expect(t.mappings._rows[0].sourceStatus).toBe('present');
    });

    it('clears the "missing" state of a record that was only ever held for review (it is still active), saying it is back', async () => {
      const t = setup();
      const unit = await t.seedUnit();
      const mapping = await t.seedMapping(MappedEntityType.UNIT, unit.id, { sourceStatus: 'missing', missingSince: new Date(), reviewReason: 'held' });
      expect(await t.service.reactivate(SOURCE, MappedEntityType.UNIT, mapping, ACTOR)).toMatchObject({ action: SyncRecordAction.REACTIVATED });
      expect(t.mappings._rows[0]).toMatchObject({ sourceStatus: 'present', reviewReason: null });
    });

    it('does nothing for a record that was never gone', async () => {
      const t = setup();
      const unit = await t.seedUnit();
      const mapping = await t.seedMapping(MappedEntityType.UNIT, unit.id);
      expect(await t.service.reactivate(SOURCE, MappedEntityType.UNIT, mapping, ACTOR)).toBeNull();
      expect(t.audit.record).not.toHaveBeenCalled();
    });
  });

  describe('reconcileMissing — judged only against a COMPLETE listing, and never in bulk', () => {
    const seedMapped = async (t: ReturnType<typeof setup>, count: number) => {
      for (let i = 1; i <= count; i++) {
        const unit = await t.seedUnit({ unitNumber: `U${i}` });
        await t.seedMapping(MappedEntityType.UNIT, unit.id, { externalId: `ext-${i}` });
      }
    };

    it('archives exactly the linked records the listing did not offer', async () => {
      const t = setup();
      await seedMapped(t, 10);
      const seen = new Set(Array.from({ length: 9 }, (_, i) => `ext-${i + 1}`)); // ext-10 is gone

      const report = await t.service.reconcileMissing(SOURCE, MappedEntityType.UNIT, seen, null, ACTOR);

      expect(report).toMatchObject({ mapped: 10, missing: 1, suppressed: null });
      expect(report.outcomes).toEqual([expect.objectContaining({ externalId: 'ext-10', action: SyncRecordAction.ARCHIVED })]);
      expect(t.units._rows.filter((u) => u.status === 'archived')).toHaveLength(1);
    });

    it('does nothing when every linked record was offered', async () => {
      const t = setup();
      await seedMapped(t, 3);
      const report = await t.service.reconcileMissing(SOURCE, MappedEntityType.UNIT, new Set(['ext-1', 'ext-2', 'ext-3']), null, ACTOR);
      expect(report).toMatchObject({ missing: 0, outcomes: [], suppressed: null });
    });

    it('NEVER archives anything when the source returned nothing at all (an empty answer is a key that cannot read the table, not an estate that was deleted)', async () => {
      const t = setup();
      await seedMapped(t, 49);

      const report = await t.service.reconcileMissing(SOURCE, MappedEntityType.UNIT, new Set(), null, ACTOR);

      expect(report.suppressed).toMatch(/returned no units at all while CCB holds 49 linked record\(s\): nothing was archived/);
      expect(report.suppressed).toMatch(/row-level security/);
      expect(report.outcomes).toEqual([]);
      expect(t.units._rows.every((u) => u.status === 'active')).toBe(true);
    });

    it('refuses to archive more than the safety limit in one run (25% by default), holding the lot for a person', async () => {
      const t = setup();
      await seedMapped(t, 20);
      const seen = new Set(Array.from({ length: 12 }, (_, i) => `ext-${i + 1}`)); // 8 of 20 vanish: 40% > 25%

      const report = await t.service.reconcileMissing(SOURCE, MappedEntityType.UNIT, seen, null, ACTOR);

      expect(report.suppressed).toMatch(/8 of 20 linked units are missing from the source, more than the 25% safety limit/);
      expect(t.units._rows.every((u) => u.status === 'active')).toBe(true);
    });

    it('lets the limit be raised by the source’s own setting, and always allows a single missing record', async () => {
      const t = setup();
      await seedMapped(t, 20);
      const seen = new Set(Array.from({ length: 12 }, (_, i) => `ext-${i + 1}`));
      const raised = await t.service.reconcileMissing(SOURCE, MappedEntityType.UNIT, seen, { lifecycle: { maxArchivePercent: 50 } }, ACTOR);
      expect(raised.suppressed).toBeNull();
      expect(raised.outcomes).toHaveLength(8);

      const small = setup();
      await seedMapped(small, 2);
      const one = await small.service.reconcileMissing(SOURCE, MappedEntityType.UNIT, new Set(['ext-1']), null, ACTOR);
      expect(one.suppressed).toBeNull();
      expect(one.outcomes).toHaveLength(1);
    });

    it('holds an in-use record and still archives the others in the same run', async () => {
      const t = setup({ unit: { 2: { customers: 1 } } });
      await seedMapped(t, 10);
      const seen = new Set(Array.from({ length: 8 }, (_, i) => `ext-${i + 1}`)); // ext-9 and ext-10 gone; unit 2 is not among them — use 9 (id 9) and 10; make 10 in use instead:
      t.dataSource.query.mockImplementation(async (sql: string, params: unknown[]) => {
        if (/FROM customers WHERE unit_id/.test(sql)) return [{ customers: Number(params[0]) === 10 ? 1 : 0, extra: 0, assignments: 0, occupancy: 'unknown' }];
        return [];
      });

      const report = await t.service.reconcileMissing(SOURCE, MappedEntityType.UNIT, seen, { lifecycle: { maxArchivePercent: 30 } }, ACTOR);

      expect(report.outcomes.map((o) => [o.externalId, o.action])).toEqual([
        ['ext-9', SyncRecordAction.ARCHIVED],
        ['ext-10', SyncRecordAction.REVIEW],
      ]);
      expect(t.units._rows.find((u) => u.unitNumber === 'U10')?.status).toBe('active');
      expect(t.units._rows.find((u) => u.unitNumber === 'U9')?.status).toBe('archived');
    });

    it('a link whose CCB record is already gone (and the source no longer offers) is only marked missing, quietly — it does not count toward the safety limit, so a real missing record is still archived', async () => {
      const t = setup();
      await seedMapped(t, 10);
      t.units._rows.splice(0, 5); // units 1-5 were deleted in CCB: their links are stale
      const seen = new Set(['ext-6', 'ext-7', 'ext-8', 'ext-9']); // the source no longer offers ext-1..5 (stale) nor ext-10 (a live unit)

      const report = await t.service.reconcileMissing(SOURCE, MappedEntityType.UNIT, seen, null, ACTOR);

      // 6 unseen of 10 would be 60% > 25% and hold everything; without the 5 phantom links it is 1 of 5 linked: allowed (a single missing record is always allowed)
      expect(report).toMatchObject({ mapped: 5, missing: 1, suppressed: null });
      expect(t.units._rows.find((u) => u.unitNumber === 'U10')?.status).toBe('archived');
      const stale = report.outcomes.filter((o) => ['ext-1', 'ext-2', 'ext-3', 'ext-4', 'ext-5'].includes(o.externalId!));
      expect(stale).toHaveLength(5);
      expect(stale.every((o) => o.quiet === true && o.action === SyncRecordAction.SKIPPED)).toBe(true);
      // the mapping rows are KEPT (never deleted), marked missing; the stale ones are no longer 'present', so a later run does not count them again
      expect(t.mappings._rows).toHaveLength(10);
      expect(t.mappings._rows.filter((m) => m.sourceStatus === 'missing')).toHaveLength(6);
    });

    it('stale links alone never trigger the safety limit: with every live record offered, nothing is archived and nothing is suppressed', async () => {
      const t = setup();
      await seedMapped(t, 4);
      t.units._rows.splice(0, 3); // units 1-3 deleted in CCB
      const report = await t.service.reconcileMissing(SOURCE, MappedEntityType.UNIT, new Set(['ext-4']), null, ACTOR);
      expect(report).toMatchObject({ mapped: 1, missing: 0, suppressed: null });
      expect(t.units._rows.every((u) => u.status === 'active')).toBe(true);
      expect(t.mappings._rows.filter((m) => m.sourceStatus === 'missing')).toHaveLength(3);
    });

    it('looks only at records still marked present (one already gone is not judged again)', async () => {
      const t = setup();
      await seedMapped(t, 4);
      t.mappings._rows[0].sourceStatus = 'missing';
      const report = await t.service.reconcileMissing(SOURCE, MappedEntityType.UNIT, new Set(['ext-2', 'ext-3', 'ext-4']), null, ACTOR);
      expect(report).toMatchObject({ mapped: 3, missing: 0 });
    });
  });

  describe('a unit following its source to another property', () => {
    it('is allowed when it is not in use and the new property has no unit with that number; properties and communities may always follow', async () => {
      const t = setup();
      await t.seedUnit();
      expect(await t.service.checkReparent(MappedEntityType.UNIT, 1, 22)).toEqual({ allowed: true });
      expect(await t.service.checkReparent(MappedEntityType.PROPERTY, 1, 2)).toEqual({ allowed: true });
    });

    it('is HELD when the unit is in use — a person moves it', async () => {
      const t = setup({ unit: { 1: { assignments: 1 } } });
      await t.seedUnit();
      expect(await t.service.checkReparent(MappedEntityType.UNIT, 1, 22)).toMatchObject({ allowed: false, hold: true, reason: expect.stringContaining('open meter assignment') });
    });

    it('is refused (not held) when the new property already has a unit with the same number', async () => {
      const t = setup({ duplicateUnits: 1 });
      await t.seedUnit();
      expect(await t.service.checkReparent(MappedEntityType.UNIT, 1, 22)).toMatchObject({ allowed: false, hold: false, reason: expect.stringContaining('already has a unit with this number') });
    });
  });

  it('flags a mapping for review once — the same reason again is not a new flag', async () => {
    const t = setup();
    const unit = await t.seedUnit();
    const mapping = await t.seedMapping(MappedEntityType.UNIT, unit.id);
    expect(await t.service.flagForReview(SOURCE, MappedEntityType.UNIT, mapping, 'Parent changed at the source: …', ACTOR)).toBe(true);
    expect(await t.service.flagForReview(SOURCE, MappedEntityType.UNIT, t.mappings._rows[0], 'Parent changed at the source: …', ACTOR)).toBe(false);
    expect(t.audit.record).toHaveBeenCalledTimes(1);
  });
});
