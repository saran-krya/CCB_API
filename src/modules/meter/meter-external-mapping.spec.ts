import { buildExternalMappingSummary, externalMappingState, ExternalMappingRow, loadExternalMappingSummary } from './meter-external-mapping';

const TODAY = '2026-11-20';

const row = (over: Partial<ExternalMappingRow> = {}): ExternalMappingRow => ({
  id: 1,
  externalId: 'EXT-1',
  status: 'verified',
  validFrom: '2026-01-01',
  validTo: null,
  sourceName: 'Provider A',
  ...over,
});

describe('a meter\'s external mapping, as a business user sees it (read-only, three facts)', () => {
  describe('externalMappingState', () => {
    it('is verified while it applies, closed once its last valid day has passed, revoked when an administrator withdrew it', () => {
      expect(externalMappingState({ status: 'verified', validTo: null }, TODAY)).toBe('verified');
      expect(externalMappingState({ status: 'verified', validTo: '2026-11-19' }, TODAY)).toBe('closed');
      expect(externalMappingState({ status: 'revoked', validTo: null }, TODAY)).toBe('revoked');
    });

    it('the last valid day is INCLUSIVE: a mapping valid through today still applies today', () => {
      expect(externalMappingState({ status: 'verified', validTo: TODAY }, TODAY)).toBe('verified');
      expect(externalMappingState({ status: 'verified', validTo: '2026-12-31' }, TODAY)).toBe('verified');
    });

    it('a revoked mapping stays revoked whatever its dates say', () => {
      expect(externalMappingState({ status: 'revoked', validTo: '2020-01-01' }, TODAY)).toBe('revoked');
    });
  });

  describe('buildExternalMappingSummary', () => {
    it('mapped = at least one verified mapping applies today', () => {
      const summary = buildExternalMappingSummary([row()], TODAY);
      expect(summary.status).toBe('mapped');
      expect(summary.mappings).toEqual([{ sourceName: 'Provider A', externalId: 'EXT-1', state: 'verified' }]);
    });

    it('no mapping = not mapped', () => {
      expect(buildExternalMappingSummary([], TODAY)).toEqual({ status: 'not_mapped', mappings: [] });
    });

    it('closed or revoked history alone is not a mapping that applies: not mapped, the history still listed', () => {
      const summary = buildExternalMappingSummary([row({ id: 1, validTo: '2026-11-10' }), row({ id: 2, status: 'revoked' })], TODAY);
      expect(summary.status).toBe('not_mapped');
      expect(summary.mappings.map((m) => m.state)).toEqual(['closed', 'revoked']);
    });

    it('lists the mapping that applies first, then closed history (newest first), then revoked', () => {
      const summary = buildExternalMappingSummary(
        [
          row({ id: 1, externalId: 'OLD-1', validFrom: '2025-01-01', validTo: '2026-03-01' }),
          row({ id: 2, externalId: 'REVOKED', status: 'revoked', validFrom: '2026-05-01' }),
          row({ id: 3, externalId: 'NOW', validFrom: '2026-06-01' }),
          row({ id: 4, externalId: 'OLD-2', validFrom: '2026-03-02', validTo: '2026-05-31' }),
        ],
        TODAY,
      );
      expect(summary.mappings.map((m) => m.externalId)).toEqual(['NOW', 'OLD-2', 'OLD-1', 'REVOKED']);
      expect(summary.mappings.map((m) => m.state)).toEqual(['verified', 'closed', 'closed', 'revoked']);
    });

    it('ONLY the approved facts leave it: provider name, identifier and status — no ids, dates, method, source code or counts', () => {
      const summary = buildExternalMappingSummary([row({ id: 9, validFrom: '2026-01-01', validTo: '2026-02-01' })], TODAY);
      expect(Object.keys(summary).sort()).toEqual(['mappings', 'status']);
      for (const item of summary.mappings) expect(Object.keys(item).sort()).toEqual(['externalId', 'sourceName', 'state']);
      expect(JSON.stringify(summary)).not.toMatch(/pendingReview|"method"|validFrom|validTo|verifiedAt|sourceCode|"id"/);
    });

    it('copes with ids that arrive as strings', () => {
      const summary = buildExternalMappingSummary([row({ id: '7', externalId: 'A' }), row({ id: '8', externalId: 'B' })], TODAY);
      expect(summary.mappings.map((m) => m.externalId)).toEqual(['B', 'A']);
    });
  });

  describe('loadExternalMappingSummary', () => {
    it('asks for the meter\'s mappings — and nothing else (not the provider records that wait for a decision, not the import tables) — and builds the summary', async () => {
      const query = jest.fn().mockResolvedValueOnce([row()]);
      const summary = await loadExternalMappingSummary({ query } as never, 42);
      expect(query).toHaveBeenCalledTimes(1);
      expect(query.mock.calls[0][1]).toEqual([42]);
      const sql = String(query.mock.calls[0][0]);
      // a pure read of the meter's own mappings and the provider's name
      expect(sql.trim()).toMatch(/^SELECT/i);
      expect(sql).toMatch(/FROM meter_external_ids/);
      expect(sql).toMatch(/JOIN reading_sources/);
      expect(sql).not.toMatch(/meter_master|import|raw|payload|config|secret|credential|auth/i);
      expect(summary?.status).toBe('mapped');
    });

    it('answers null — never throws — when the tables cannot be read (a database the external-meter-import migration has not reached), so the meter\'s own details still load', async () => {
      const query = jest.fn().mockRejectedValue(new Error("Table 'ccb.meter_external_ids' doesn't exist"));
      await expect(loadExternalMappingSummary({ query } as never, 42)).resolves.toBeNull();
    });
  });
});
