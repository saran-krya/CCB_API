import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { buildParentResolutionService } from './testing/parent-resolution-test-doubles';

const COMMUNITY = MappedEntityType.COMMUNITY;
const PROPERTY = MappedEntityType.PROPERTY;
const UNIT = MappedEntityType.UNIT;
const MASTER = MappedEntityType.MASTER_METER;
const SUB = MappedEntityType.SUB_METER;

/**
 * Parent resolution is SAME-SOURCE: a record's parent reference is an external id (or the alias of a record) of the RUNNING source's own mappings, and nothing else. Company A's units find their property
 * among Company A's properties; Company B's sub meters find their master meter among Company B's master meters; a master meter has no parent at all. Over in-memory stores; no database, no network.
 */
describe('ParentResolutionService (same source only)', () => {
  const COMPANY_A = { id: 4, name: 'Company A' };
  const COMPANY_B = { id: 8, name: 'Company B' };
  let ctx: ReturnType<typeof buildParentResolutionService>;

  const map = (sourceId: number, entityType: MappedEntityType, externalId: string, entityId: number, alias: string | null = null) =>
    ctx.mappings.save({ entityType, entityId, source: { id: sourceId }, externalId, externalAlias: alias, sourceStatus: 'present' });

  beforeEach(() => {
    ctx = buildParentResolutionService({
      seedSources: [
        { id: 4, name: 'Company A', supportedEntities: ['communities', 'properties', 'units'] },
        { id: 8, name: 'Company B', supportedEntities: ['master_meters', 'sub_meters'] },
      ],
    });
  });

  describe('which records have a parent', () => {
    it('a community and a master meter have none: whatever reference they carry is not looked up', async () => {
      expect(await ctx.service.resolve(COMPANY_A, COMMUNITY, undefined)).toEqual({ ok: true, fields: {}, parent: null });
      expect(await ctx.service.resolve(COMPANY_B, MASTER, 'P-7')).toEqual({ ok: true, fields: {}, parent: null });
      expect(ctx.mappings.findOne).not.toHaveBeenCalled();
    });

    it('a property, a unit and a sub meter must name one: a record that names none is a data problem, not a sequencing one', async () => {
      for (const [source, type] of [[COMPANY_A, PROPERTY], [COMPANY_A, UNIT], [COMPANY_B, SUB]] as const) {
        for (const reference of [undefined, '', '   ']) {
          expect(await ctx.service.resolve(source, type, reference)).toMatchObject({ ok: false, kind: 'missing_reference' });
        }
      }
    });
  });

  describe('the source\'s own records', () => {
    it('Property -> Community and Unit -> Property resolve to the CCB record the source\'s mapping says', async () => {
      await map(4, COMMUNITY, 'C-1', 11);
      await map(4, PROPERTY, 'P-1', 21);
      expect(await ctx.service.resolve(COMPANY_A, PROPERTY, 'C-1')).toEqual({ ok: true, fields: { communityId: 11 }, parent: { entityId: 11, externalId: 'C-1' } });
      expect(await ctx.service.resolve(COMPANY_A, UNIT, 'P-1')).toEqual({ ok: true, fields: { propertyId: 21 }, parent: { entityId: 21, externalId: 'P-1' } });
    });

    it('Sub meter -> Master meter resolves inside Company B', async () => {
      await map(8, MASTER, 'MM-1', 55);
      expect(await ctx.service.resolve(COMPANY_B, SUB, 'MM-1')).toEqual({ ok: true, fields: { masterMeterId: 55 }, parent: { entityId: 55, externalId: 'MM-1' } });
    });

    it('only mappings of the PARENT type count: a unit that shares the external id is not a property', async () => {
      await map(4, UNIT, 'X-9', 301);
      expect(await ctx.service.resolve(COMPANY_A, UNIT, 'X-9')).toMatchObject({ ok: false, kind: 'parent_not_synced' });
    });

    it('a reference is never read as a CCB primary key', async () => {
      await map(4, PROPERTY, 'P-1', 102);
      expect(await ctx.service.resolve(COMPANY_A, UNIT, '102')).toMatchObject({ ok: false, kind: 'parent_not_synced' });
    });
  });

  describe('source isolation: another source is never consulted', () => {
    it('a master meter of ANOTHER source with the same external id is not Company B\'s parent', async () => {
      await map(4, MASTER, 'MM-1', 900); // Company A happens to hold a master meter with that id
      const resolution = await ctx.service.resolve(COMPANY_B, SUB, 'MM-1');
      expect(resolution).toMatchObject({ ok: false, kind: 'parent_not_synced', parentExternalId: 'MM-1' });
    });

    it('a property of Company B (it should not have any) never resolves a Company A unit, and the answer names the source that was searched', async () => {
      await map(8, PROPERTY, 'P-1', 999);
      const resolution = await ctx.service.resolve(COMPANY_A, UNIT, 'P-1');
      expect(resolution).toMatchObject({ ok: false, kind: 'parent_not_synced' });
      expect((resolution as { message: string }).message).toContain('"Company A"');
      expect((resolution as { message: string }).message).toContain('same source');
    });

    it('when both sources know the id, each resolves its own record — they never meet', async () => {
      await map(4, PROPERTY, '24', 102);
      await map(8, PROPERTY, '24', 301);
      expect(await ctx.service.resolve(COMPANY_A, UNIT, '24')).toMatchObject({ ok: true, fields: { propertyId: 102 } });
      expect(await ctx.service.resolve({ id: 8, name: 'Company B' }, UNIT, '24')).toMatchObject({ ok: true, fields: { propertyId: 301 } });
    });

    it('the source list is never read (there is nothing to look in but the running source\'s own records)', async () => {
      await map(4, PROPERTY, 'P-1', 21);
      await ctx.service.resolve(COMPANY_A, UNIT, 'P-1');
      expect(ctx.sources.find).not.toHaveBeenCalled();
    });

    it('resolves on the next attempt once the source itself maps the parent — nothing else needs to change', async () => {
      expect(await ctx.service.resolve(COMPANY_B, SUB, 'MM-5')).toMatchObject({ ok: false, kind: 'parent_not_synced' });
      await map(8, MASTER, 'MM-5', 70);
      expect(await ctx.service.resolve(COMPANY_B, SUB, 'MM-5')).toMatchObject({ ok: true, fields: { masterMeterId: 70 } });
    });
  });

  describe('a record\'s alias (its second identifier at the SAME source)', () => {
    it('resolves by the external id and says nothing of an alias', async () => {
      await map(4, PROPERTY, 'P-1', 21, '105');
      expect(await ctx.service.resolve(COMPANY_A, UNIT, 'P-1')).toEqual({ ok: true, fields: { propertyId: 21 }, parent: { entityId: 21, externalId: 'P-1' } });
    });

    it('resolves by the alias, flagged as an alias match', async () => {
      await map(4, PROPERTY, 'P-1', 21, '105');
      expect(await ctx.service.resolve(COMPANY_A, UNIT, '105')).toEqual({ ok: true, fields: { propertyId: 21 }, parent: { entityId: 21, externalId: '105', viaAlias: true } });
    });

    it('a record with no alias is simply not found by one: the reference waits', async () => {
      await map(4, PROPERTY, 'P-1', 21);
      expect(await ctx.service.resolve(COMPANY_A, UNIT, '105')).toMatchObject({ ok: false, kind: 'parent_not_synced' });
    });

    it('another source\'s alias never answers', async () => {
      await map(8, PROPERTY, 'P-1', 21, '105');
      expect(await ctx.service.resolve(COMPANY_A, UNIT, '105')).toMatchObject({ ok: false, kind: 'parent_not_synced' });
    });

    it('one reference that is a record\'s id and ANOTHER record\'s alias is an ambiguity: CCB does not choose', async () => {
      await map(4, PROPERTY, '23', 21);
      await map(4, PROPERTY, 'P-2', 22, '23');
      const resolution = await ctx.service.resolve(COMPANY_A, UNIT, '23');
      expect(resolution).toMatchObject({ ok: false, kind: 'parent_ambiguous' });
      expect((resolution as { message: string }).message).toContain('"Company A"');
    });
  });

  describe('a stale link', () => {
    it('is reported with its own sentence, and never falls through to a guess', async () => {
      await map(4, PROPERTY, 'P-1', 102, 'ALT-1');
      ctx.live.markGone('properties', 102);
      for (const reference of ['P-1', 'ALT-1']) {
        const resolution = await ctx.service.resolve(COMPANY_A, UNIT, reference);
        expect(resolution).toMatchObject({ ok: false, kind: 'parent_gone' });
        expect((resolution as { message: string }).message).toContain('no longer exists');
      }
    });

    it('a deleted record of another source does not count against a live one of this source', async () => {
      await map(4, PROPERTY, 'P-1', 102);
      await map(8, PROPERTY, 'P-1', 301);
      ctx.live.markGone('properties', 301);
      expect(await ctx.service.resolve(COMPANY_A, UNIT, 'P-1')).toMatchObject({ ok: true, fields: { propertyId: 102 } });
    });
  });
});
