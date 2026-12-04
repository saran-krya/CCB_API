import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { MeterSyncReview } from '../entities/meter-sync-review.entity';
import { MeterReviewAccess } from '../integration-source-access';
import { MeterSyncReviewService, describeCandidates, diffOwnedFields } from './meter-sync-review.service';
import { fakeValueMappings } from './testing/sync-test-doubles';

const ACTOR = { kind: 'user', id: 7, roleNames: [] } as never;
const SOURCE = { id: 1, name: 'Acme PMS' };
const FULL: MeterReviewAccess = { createMeter: true, mapMeter: true };

const candidate = (over: Record<string, unknown> = {}) => ({
  kind: 'master', id: 99, code: 'MMT-000099', serialNumber: 'SN-1', status: 'active', origin: 'CCB', propertyName: 'Tower A', evidence: ['serial_number'], blocksCreate: true, ...over,
});

function setup(reviewOver: Record<string, unknown> = {}) {
  const events: string[] = [];
  const review: any = {
    id: 5, source: { ...SOURCE }, entityType: 'master_meters', externalId: 'EXT-1', externalUpdatedAt: new Date('2026-11-01T00:00:00Z'), executionId: 3,
    payload: { serialNumber: 'SN-1', meterMake: 'Kamstrup' }, context: { unitRef: 'U-12' }, payloadHash: 'hash-1', parentEntityId: 11,
    candidates: [candidate()], status: 'pending', resolvedEntityId: null, resolvedBy: null, resolvedAt: null, resolutionNote: null,
    createdAt: new Date('2026-11-01T00:00:00Z'), updatedAt: new Date('2026-11-01T00:00:00Z'), ...reviewOver,
  };
  const mappingRows: any[] = [];
  const mappings = {
    findOne: jest.fn(async ({ where }: any) => mappingRows.find((m) => (where.externalId ? m.externalId === where.externalId : m.entityId === where.entityId)) ?? null),
    create: jest.fn((partial: any) => ({ ...partial })),
    save: jest.fn(async (row: any) => { events.push('mapping'); mappingRows.push(row); return row; }),
    delete: jest.fn(async ({ id }: any) => { events.push('mapping-deleted'); const at = mappingRows.findIndex((m) => m.id === id); if (at >= 0) mappingRows.splice(at, 1); }),
  };
  const manager: any = {
    getRepository: jest.fn(() => mappings),
    save: jest.fn(async (_entity: unknown, row: any) => { events.push('review-saved'); Object.assign(review, row); return review; }),
  };
  const reviews = {
    createQueryBuilder: () => { const qb: any = { leftJoin: () => qb, addSelect: (cols: string[]) => { qb.cols = cols; return qb; }, where: () => qb, getOne: async () => review }; return qb; },
    findOne: jest.fn(async () => null),
    create: jest.fn((partial: any) => ({ ...partial })),
    save: jest.fn(async (row: any) => { events.push('review-saved'); Object.assign(review, row); return review; }),
    count: jest.fn(async () => 2),
    manager: { transaction: jest.fn(async (work: (m: typeof manager) => unknown) => { events.push('begin'); const result = await work(manager); events.push('commit'); return result; }) },
  };
  const handler = () => ({
    findOneEntity: jest.fn(async (id: number) => ({ id })),
    exists: jest.fn(async (_id: number) => true),
    findDuplicateCandidates: jest.fn(async () => [] as any[]),
    // the real handler writes the meter, then runs the caller's step inside the SAME transaction
    create: jest.fn(async (_dto: unknown, _actorId?: number, _actor?: unknown, options?: { afterCreate?: (m: unknown, row: { id: number }) => Promise<void> }) => {
      events.push('begin-meter');
      if (options?.afterCreate) await options.afterCreate(manager, { id: 500 });
      events.push('commit-meter');
      return { id: 500 };
    }),
    update: jest.fn(),
    preview: jest.fn(async (dto: Record<string, unknown>) => ({ values: { ...dto }, errors: [] as string[] })),
    currentValues: jest.fn(async (_id: number): Promise<Record<string, unknown> | null> => ({ serialNumber: 'SN-1', meterMake: 'Old make', meterModel: null })),
  });
  const master = handler();
  const sub = handler();
  const audit = { record: jest.fn(async () => undefined) };
  // the value-mapping resolver: every list value passes through as sent unless a test names a word that has no mapping
  const valueMappings = fakeValueMappings();
  const service = new MeterSyncReviewService(reviews as never, mappings as never, master as never, sub as never, audit as never, valueMappings as never);
  return { service, review, reviews, manager, mappings, mappingRows, master, sub, audit, events, valueMappings };
}

describe('MeterSyncReviewService (an administrator decides what to do with a held external meter)', () => {
  describe('who may decide what', () => {
    it('creating a meter needs METER_INVENTORY_CREATE: running a sync is not enough, and nothing is created', async () => {
      const ctx = setup();
      await expect(ctx.service.resolve(5, { resolution: 'create' }, ACTOR, { createMeter: false, mapMeter: true })).rejects.toThrow(ForbiddenException);
      await expect(ctx.service.resolve(5, { resolution: 'create' }, ACTOR, { createMeter: false, mapMeter: true })).rejects.toThrow(/METER_INVENTORY_CREATE/);
      expect(ctx.master.create).not.toHaveBeenCalled();
      expect(ctx.mappings.save).not.toHaveBeenCalled();
      expect(ctx.review.status).toBe('pending');
    });

    it('linking needs METER_MAPPING: running a sync is not enough, and nothing is mapped', async () => {
      const ctx = setup();
      await expect(ctx.service.resolve(5, { resolution: 'link', candidateId: 99 }, ACTOR, { createMeter: true, mapMeter: false })).rejects.toThrow(/METER_MAPPING/);
      expect(ctx.mappings.save).not.toHaveBeenCalled();
      expect(ctx.reviews.manager.transaction).not.toHaveBeenCalled();
      expect(ctx.review.status).toBe('pending');
    });

    it('rejecting keeps a record OUT of the inventory, so it needs neither meter permission', async () => {
      const ctx = setup();
      const result = await ctx.service.resolve(5, { resolution: 'reject' }, ACTOR, { createMeter: false, mapMeter: false });
      expect(result.status).toBe('rejected');
    });

    it('is checked before anything is looked up or written', async () => {
      const ctx = setup({ candidates: [candidate()] });
      await expect(ctx.service.resolve(5, { resolution: 'create' }, ACTOR, { createMeter: false, mapMeter: false })).rejects.toThrow(ForbiddenException);
      expect(ctx.master.findDuplicateCandidates).not.toHaveBeenCalled();
    });
  });

  describe('link', () => {
    it('maps the external record to the chosen CCB meter and writes NOTHING to that meter', async () => {
      const ctx = setup();

      const result = await ctx.service.resolve(5, { resolution: 'link', candidateId: 99, note: ' same device ' }, ACTOR, FULL);

      expect(ctx.mappings.save).toHaveBeenCalledWith(expect.objectContaining({ entityType: 'master_meters', entityId: 99, externalId: 'EXT-1', syncHash: 'hash-1', externalContext: { unitRef: 'U-12' } }));
      expect(ctx.master.update).not.toHaveBeenCalled();
      expect(ctx.master.create).not.toHaveBeenCalled();
      expect(result).toMatchObject({ status: 'linked', resolvedEntityId: 99, resolutionNote: 'same device' });
      expect(ctx.review).toMatchObject({ status: 'linked', resolvedBy: 7 });
    });

    it('writes the mapping and the decision in ONE transaction', async () => {
      const ctx = setup();
      await ctx.service.resolve(5, { resolution: 'link', candidateId: 99 }, ACTOR, FULL);
      expect(ctx.events.slice(0, 4)).toEqual(['begin', 'mapping', 'review-saved', 'commit']);
    });

    it('records the source version to the microsecond the review kept, so the next sync compares exactly', async () => {
      const ctx = setup({ externalUpdatedAt: new Date('2026-11-30T05:41:23.532Z') });
      await ctx.service.resolve(5, { resolution: 'link', candidateId: 99 }, ACTOR, FULL);
      expect(ctx.mappings.save).toHaveBeenCalledWith(expect.objectContaining({ externalUpdatedAt: new Date('2026-11-30T05:41:23.532Z') }));
    });

    it('audits the decision on the source and on the meter, as the administrator', async () => {
      const ctx = setup();
      await ctx.service.resolve(5, { resolution: 'link', candidateId: 99 }, ACTOR, FULL);

      expect(ctx.audit.record).toHaveBeenCalledTimes(2);
      expect(ctx.audit.record).toHaveBeenCalledWith(expect.objectContaining({ moduleName: 'integration_sources', entityId: 1, newValue: { meterReview: expect.objectContaining({ id: 5, resolution: 'link', meterId: 99 }) } }), undefined, ACTOR);
      expect(ctx.audit.record).toHaveBeenCalledWith(expect.objectContaining({ moduleName: 'Meter', entityId: 99 }), undefined, ACTOR);
    });

    it('only links to a meter that was listed for this record, of the same kind', async () => {
      const ctx = setup({ candidates: [candidate({ id: 99 }), candidate({ kind: 'sub', id: 200 })] });
      await expect(ctx.service.resolve(5, { resolution: 'link', candidateId: 12345 }, ACTOR, FULL)).rejects.toThrow(BadRequestException);
      await expect(ctx.service.resolve(5, { resolution: 'link', candidateId: 200 }, ACTOR, FULL)).rejects.toThrow(BadRequestException);
      await expect(ctx.service.resolve(5, { resolution: 'link' }, ACTOR, FULL)).rejects.toThrow(BadRequestException);
      expect(ctx.mappings.save).not.toHaveBeenCalled();
      expect(ctx.review.status).toBe('pending');
    });

    it('refuses when the record or the meter is already mapped for this source', async () => {
      const ctx = setup();
      ctx.mappingRows.push({ id: 1, externalId: 'EXT-1', entityId: 1 });
      await expect(ctx.service.resolve(5, { resolution: 'link', candidateId: 99 }, ACTOR, FULL)).rejects.toThrow(/already mapped/);
      expect(ctx.mappings.delete).not.toHaveBeenCalled(); // a live link is never replaced

      const other = setup();
      other.mappingRows.push({ id: 2, externalId: 'OTHER', entityId: 99 });
      await expect(other.service.resolve(5, { resolution: 'link', candidateId: 99 }, ACTOR, FULL)).rejects.toThrow(/already linked to this source as "OTHER"/);
    });

    it('replaces a STALE link — the record was linked to a CCB meter that no longer exists — with this decision, in the same transaction', async () => {
      const ctx = setup({ candidates: [candidate({ kind: 'master', id: 1, evidence: ['linked_meter_deleted'], blocksCreate: false, status: 'deleted', code: null }), candidate({ id: 99, evidence: ['serial_number'] })] });
      ctx.mappingRows.push({ id: 7, externalId: 'EXT-1', entityId: 1 });
      ctx.master.exists.mockImplementation(async (id: number) => id !== 1);

      await ctx.service.resolve(5, { resolution: 'link', candidateId: 99 }, ACTOR, FULL);

      expect(ctx.mappings.delete).toHaveBeenCalledWith({ id: 7 });
      expect(ctx.mappings.save).toHaveBeenCalledWith(expect.objectContaining({ entityId: 99, externalId: 'EXT-1' }));
      expect(ctx.events.slice(0, 5)).toEqual(['begin', 'mapping-deleted', 'mapping', 'review-saved', 'commit']);
    });

    it('cannot link to the deleted meter itself: it reports that it is gone', async () => {
      const ctx = setup({ candidates: [candidate({ id: 1, evidence: ['linked_meter_deleted'], blocksCreate: false })] });
      ctx.master.findOneEntity.mockRejectedValueOnce(new NotFoundException('Master meter not found'));
      await expect(ctx.service.resolve(5, { resolution: 'link', candidateId: 1 }, ACTOR, FULL)).rejects.toThrow(NotFoundException);
      expect(ctx.mappings.save).not.toHaveBeenCalled();
    });

    it('reports a candidate that no longer exists instead of linking to it', async () => {
      const ctx = setup();
      ctx.master.findOneEntity.mockRejectedValueOnce(new NotFoundException('Master meter not found'));
      await expect(ctx.service.resolve(5, { resolution: 'link', candidateId: 99 }, ACTOR, FULL)).rejects.toThrow(NotFoundException);
      expect(ctx.mappings.save).not.toHaveBeenCalled();
    });
  });

  describe('create as a separate meter', () => {
    it('is refused while a unique identifier — a serial number on EITHER kind of meter included — still collides with a listed meter, and creates nothing', async () => {
      const ctx = setup();
      ctx.master.findDuplicateCandidates.mockResolvedValueOnce([candidate({ kind: 'sub', evidence: ['serial_number_other_category'], blocksCreate: true })]);

      await expect(ctx.service.resolve(5, { resolution: 'create' }, ACTOR, FULL)).rejects.toThrow(ConflictException);

      expect(ctx.master.create).not.toHaveBeenCalled();
      expect(ctx.review.status).toBe('pending');
    });

    it('creates it unplaced (a master meter has no property from a sync), naming the source, and maps it', async () => {
      const ctx = setup({ candidates: [candidate({ evidence: ['linked_meter_deleted'], blocksCreate: false })] });
      ctx.master.findDuplicateCandidates.mockResolvedValueOnce([candidate({ evidence: ['linked_meter_deleted'], blocksCreate: false })]);

      const result = await ctx.service.resolve(5, { resolution: 'create' }, ACTOR, FULL);

      expect(ctx.master.create).toHaveBeenCalledWith({ serialNumber: 'SN-1', meterMake: 'Kamstrup', originSourceId: 1 }, 7, ACTOR, { afterCreate: expect.any(Function) });
      expect(ctx.mappings.save).toHaveBeenCalledWith(expect.objectContaining({ entityId: 500, externalId: 'EXT-1' }));
      expect(result).toMatchObject({ status: 'created', resolvedEntityId: 500 });
    });

    it('writes the meter, its mapping and the decision together: the mapping and the decision happen INSIDE the meter\'s own transaction', async () => {
      const ctx = setup();
      await ctx.service.resolve(5, { resolution: 'create' }, ACTOR, FULL);
      expect(ctx.events.slice(0, 4)).toEqual(['begin-meter', 'mapping', 'review-saved', 'commit-meter']);
    });

    it('leaves the review pending when the mapping cannot be written (the meter is then rolled back by its own transaction)', async () => {
      const ctx = setup();
      ctx.mappingRows.push({ id: 3, externalId: 'EXT-1', entityId: 7 }); // a live link already exists for this external id
      const error = await ctx.service.resolve(5, { resolution: 'create' }, ACTOR, FULL).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConflictException);
      expect(ctx.review.status).toBe('pending');
      expect(ctx.events).not.toContain('review-saved');
    });

    it('a sub meter is created under its master meter', async () => {
      const ctx = setup({ entityType: 'sub_meters', parentEntityId: 21, candidates: [candidate({ kind: 'sub', evidence: ['linked_meter_deleted'], blocksCreate: false })] });
      ctx.sub.findDuplicateCandidates.mockResolvedValueOnce([]);

      await ctx.service.resolve(5, { resolution: 'create' }, ACTOR, FULL);

      expect(ctx.sub.create).toHaveBeenCalledWith(expect.objectContaining({ masterMeterId: 21, originSourceId: 1 }), 7, ACTOR, expect.any(Object));
      expect(ctx.master.create).not.toHaveBeenCalled();
    });
  });

  describe('reject', () => {
    it('keeps the record out of the inventory: no meter, no mapping, and the decision is on file', async () => {
      const ctx = setup();

      const result = await ctx.service.resolve(5, { resolution: 'reject', note: 'a test meter' }, ACTOR, FULL);

      expect(result).toMatchObject({ status: 'rejected', resolvedEntityId: null, resolutionNote: 'a test meter' });
      expect(ctx.master.create).not.toHaveBeenCalled();
      expect(ctx.mappings.save).not.toHaveBeenCalled();
      expect(ctx.audit.record).toHaveBeenCalledTimes(1);
    });
  });

  it('never decides a review twice', async () => {
    for (const status of ['linked', 'created', 'rejected']) {
      await expect(setup({ status }).service.resolve(5, { resolution: 'reject' }, ACTOR, FULL)).rejects.toThrow(/already resolved/);
    }
  });

  describe('the decision screen shows what a link leaves as it is and what the source may overwrite later', () => {
    it('lists the fields the source owns, and for each linkable meter how they compare — only the fields the source SENT', async () => {
      const ctx = setup();
      const response = await ctx.service.getOne(5);

      expect(response.ownedFields).toEqual(['masterMeterCode', 'serialNumber', 'dtuId', 'mBusAddress', 'meterMake', 'meterModel', 'meterType', 'meterSize', 'communicationType', 'unitOfMeasure', 'technicalDetails']);
      expect(response.candidates[0].fieldDiffs).toEqual([
        { field: 'serialNumber', label: 'Serial number', ccbValue: 'SN-1', sourceValue: 'SN-1', differs: false },
        { field: 'meterMake', label: 'Make', ccbValue: 'Old make', sourceValue: 'Kamstrup', differs: true },
      ]);
      expect(ctx.master.currentValues).toHaveBeenCalledWith(99);
    });

    it('applies the source\'s ownership rules: a field it does not own is neither listed nor compared', async () => {
      const ctx = setup({ source: { ...SOURCE, ownershipRules: { master_meters: ['serialNumber'] } } });
      const response = await ctx.service.getOne(5);
      expect(response.ownedFields).toEqual(['serialNumber']); // a code is an ordinary ownable field: a saved list that does not tick it does not own it
      expect(response.candidates[0].fieldDiffs?.map((d) => d.field)).toEqual(['serialNumber']);
    });

    it('does not compare a meter of the other kind or the meter a stale link pointed at, and never reads them', async () => {
      const ctx = setup({ candidates: [candidate({ kind: 'sub', id: 8, evidence: ['serial_number_other_category'] }), candidate({ id: 1, evidence: ['linked_meter_deleted'], blocksCreate: false }), candidate({ id: 99 })] });
      const response = await ctx.service.getOne(5);
      expect(response.candidates.map((c) => [c.id, c.fieldDiffs !== undefined])).toEqual([[8, false], [1, false], [99, true]]);
      expect(ctx.master.currentValues).toHaveBeenCalledTimes(1);
    });

    it('says why the source\'s values could not be applied as sent', async () => {
      const ctx = setup();
      ctx.master.preview.mockResolvedValueOnce({ values: {}, errors: ['Make must be text, not an object.'] });
      const response = await ctx.service.getOne(5);
      expect(response.sourceProblems).toEqual(['Make must be text, not an object.']);
    });

    it('has nothing to compare once the review is decided', async () => {
      const response = await setup({ status: 'linked' }).service.getOne(5);
      expect(response.ownedFields).toBeUndefined();
      expect(response.candidates[0].fieldDiffs).toBeUndefined();
    });

    it('asks for the source\'s ownership rules only on the decision screen', async () => {
      const ctx = setup();
      const seen: string[][] = [];
      const original = ctx.reviews.createQueryBuilder;
      ctx.reviews.createQueryBuilder = () => { const qb: any = original(); const add = qb.addSelect; qb.addSelect = (cols: string[]) => { seen.push(cols); return add(cols); }; return qb; };
      await ctx.service.getOne(5);
      expect(seen[0]).toContain('s.ownershipRules');
    });
  });

  describe('diffOwnedFields', () => {
    it('compares values the way they would be stored: a number and its digits are the same, null and undefined are the same', () => {
      const diffs = diffOwnedFields(['serialNumber', 'meterMake', 'meterModel'], { serialNumber: '123', meterMake: null }, { serialNumber: 123, meterMake: undefined, meterModel: 'X' });
      expect(diffs.map((d) => [d.field, d.differs])).toEqual([['serialNumber', false], ['meterMake', false], ['meterModel', true]]);
    });

    it('leaves out an owned field the source did not send', () => {
      expect(diffOwnedFields(['serialNumber', 'meterMake'], { serialNumber: 'A', meterMake: 'B' }, { serialNumber: 'A' }).map((d) => d.field)).toEqual(['serialNumber']);
    });
  });

  describe('hold and the pending count', () => {
    it('creates a pending review with everything needed to decide later, and refreshes it when the record arrives again', async () => {
      const ctx = setup();
      const input = { source: SOURCE as never, entityType: 'master_meters' as never, externalId: 'NEW-1', payload: { serialNumber: 'S' }, context: null, payloadHash: 'h', parentEntityId: 11, candidates: [candidate() as never], executionId: 9 };

      const first: any = await ctx.service.hold(input);
      expect(first).toMatchObject({ entityType: 'master_meters', externalId: 'NEW-1', status: 'pending', payloadHash: 'h', parentEntityId: 11, executionId: 9 });

      ctx.reviews.findOne.mockResolvedValueOnce({ ...first, status: 'linked', resolvedEntityId: 4, resolutionNote: 'x' });
      const again: any = await ctx.service.hold({ ...input, payloadHash: 'h2' });
      expect(again).toMatchObject({ status: 'pending', payloadHash: 'h2', resolvedEntityId: null, resolutionNote: null });
    });

    it('counts what waits for a decision', async () => {
      expect(await setup().service.countPending(1)).toBe(2);
    });
  });

  describe('describeCandidates', () => {
    it('says what it may duplicate and why, and that nothing was done', () => {
      expect(describeCandidates([candidate() as never])).toBe('Possible duplicate of master meter MMT-000099: same serial number. Held for review; nothing was created or changed.');
      expect(describeCandidates([candidate({ kind: 'sub', code: null, id: 4, evidence: ['serial_number_other_category', 'master_mbus'] }) as never, candidate() as never]))
        .toMatch(/^Possible duplicate of sub meter #4 \(and 1 more\): same serial number on a meter of the other kind, same M-Bus address under the master meter\./);
    });

    it('says that a link points at a meter that was deleted, instead of calling it a duplicate', () => {
      expect(describeCandidates([candidate({ id: 12, code: null, evidence: ['linked_meter_deleted'], blocksCreate: false }) as never]))
        .toBe('The CCB master meter #12 this external record was linked to no longer exists. Held for review; nothing was created or changed.');
    });
  });

  it('keeps the entity name the review is saved under', () => {
    expect(MeterSyncReview.name).toBe('MeterSyncReview');
  });

  describe('bulkResolve — one decision for many held meters, preview first', () => {
    /** Two pending reviews of this source: 5 (one meter to link to) and 6 (made by `second`). */
    const pair = (second: Record<string, unknown> = {}) => {
      const ctx = setup();
      const other = { ...ctx.review, id: 6, externalId: 'EXT-2', candidates: [candidate({ id: 98 }), candidate({ id: 97 })], ...second };
      (ctx.reviews as any).find = jest.fn(async () => [ctx.review, other]);
      const resolve = jest.spyOn(ctx.service, 'resolve').mockResolvedValue({ status: 'linked' } as never);
      return { ctx, other, resolve };
    };

    it('a PREVIEW writes nothing: it says which reviews would be decided and which are left for a person, and why', async () => {
      const { ctx, resolve } = pair();

      const result = await ctx.service.bulkResolve(1, { reviewIds: [5, 6], resolution: 'link' }, ACTOR, FULL);

      expect(result.confirmed).toBe(false);
      expect(result.items).toEqual([
        { reviewId: 5, externalId: 'EXT-1', outcome: 'would_apply', candidateId: 99 },
        { reviewId: 6, externalId: 'EXT-2', outcome: 'skipped', reason: '2 CCB meters could be linked: choose one by hand.' },
      ]);
      expect(result.counts).toEqual({ applicable: 1, applied: 0, skipped: 1, failed: 0 });
      expect(resolve).not.toHaveBeenCalled();
      expect(ctx.mappings.save).not.toHaveBeenCalled();
    });

    it('checks the permission ONCE, up front: no creating without METER_INVENTORY_CREATE, no linking without METER_MAPPING, rejecting needs neither', async () => {
      const { ctx, resolve } = pair();

      await expect(ctx.service.bulkResolve(1, { reviewIds: [5], resolution: 'create' }, ACTOR, { createMeter: false, mapMeter: true })).rejects.toThrow(/METER_INVENTORY_CREATE/);
      await expect(ctx.service.bulkResolve(1, { reviewIds: [5], resolution: 'link' }, ACTOR, { createMeter: true, mapMeter: false })).rejects.toThrow(/METER_MAPPING/);
      const rejected = await ctx.service.bulkResolve(1, { reviewIds: [5, 6], resolution: 'reject' }, ACTOR, { createMeter: false, mapMeter: false });

      expect(rejected.counts.applicable).toBe(2);
      expect(resolve).not.toHaveBeenCalled();
    });

    it('a create is applied only where nothing blocks it', async () => {
      const { ctx } = pair();
      ctx.master.findDuplicateCandidates.mockResolvedValueOnce([]).mockResolvedValueOnce([candidate({ id: 98, code: 'MMT-000098' }) as never]);

      const result = await ctx.service.bulkResolve(1, { reviewIds: [5, 6], resolution: 'create' }, ACTOR, FULL);

      expect(result.items.map((i) => [i.reviewId, i.outcome])).toEqual([[5, 'would_apply'], [6, 'skipped']]);
      expect(result.items[1].reason).toMatch(/MMT-000098/);
    });

    it('with confirm each applicable review goes through the SINGLE decision path (same permissions, same audit), and one that fails does not stop the others', async () => {
      const { ctx, resolve } = pair({ candidates: [candidate({ id: 98 })] });
      resolve.mockResolvedValueOnce({ status: 'linked' } as never).mockRejectedValueOnce(new ConflictException('This review was already resolved.'));

      const result = await ctx.service.bulkResolve(1, { reviewIds: [5, 6], resolution: 'link', note: 'bulk', confirm: true }, ACTOR, FULL);

      expect(resolve).toHaveBeenCalledWith(5, { resolution: 'link', candidateId: 99, note: 'bulk' }, ACTOR, FULL);
      expect(resolve).toHaveBeenCalledWith(6, { resolution: 'link', candidateId: 98, note: 'bulk' }, ACTOR, FULL);
      expect(result.confirmed).toBe(true);
      expect(result.items.map((i) => i.outcome)).toEqual(['applied', 'failed']);
      expect(result.items[1].reason).toBe('This review was already resolved.');
      expect(result.counts).toEqual({ applicable: 1, applied: 1, skipped: 0, failed: 1 });
    });

    it('leaves alone what is not a pending review of this source: another source, a missing id, one already decided', async () => {
      const { ctx, resolve } = pair({ status: 'created' });

      const result = await ctx.service.bulkResolve(1, { reviewIds: [5, 6, 77], resolution: 'reject', confirm: true }, ACTOR, FULL);

      expect(result.items).toEqual([
        { reviewId: 5, externalId: 'EXT-1', outcome: 'applied' },
        { reviewId: 6, externalId: 'EXT-2', outcome: 'skipped', reason: 'Already decided.' },
        { reviewId: 77, externalId: null, outcome: 'skipped', reason: 'Not a review of this source.' },
      ]);
      expect(resolve).toHaveBeenCalledTimes(1);
    });

    it('a link to a CCB meter that no longer exists is left for a person', async () => {
      const { ctx } = pair();
      ctx.master.findOneEntity.mockRejectedValueOnce(new NotFoundException('gone'));

      const result = await ctx.service.bulkResolve(1, { reviewIds: [5], resolution: 'link' }, ACTOR, FULL);

      expect(result.items[0]).toMatchObject({ outcome: 'skipped', reason: 'The CCB meter it would be linked to no longer exists.' });
    });
  });
});
