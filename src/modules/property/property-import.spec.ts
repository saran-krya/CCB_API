import * as ExcelJS from 'exceljs';
import { PropertyService } from './property.service';
import { Community } from '../community/entities/community.entity';
import { Phase } from '../phase/entities/phase.entity';
import { ImportFailureReason } from '../../common/utils/bulk-import.util';

/**
 * Phase 4 ("Client Data Management") — PropertyService.importProperties(), mirroring
 * community-import.spec.ts's own approach: builds a REAL .xlsx workbook in memory via `exceljs` rather
 * than mocking the parser away, so these tests exercise the actual column-mapping/row-iteration logic.
 * `create()` itself is exercised for real too (against fake repos + a fake transactional `manager`),
 * since the whole point of this importer's design is reusing `create()`'s own validation/business-code/
 * audit/phase-consistency logic rather than re-deriving it.
 *
 * Property's own create() has a DIFFERENT shape from Community's: it resolves `communityId`/`phaseId`
 * via the injected CommunityService/PhaseService (`findOneEntity`, by id) rather than a repository, and
 * only a single entity is created per call (no bulk array form). The import method's OWN job — resolving
 * the template's free-text 'Community'/'Phase' columns into those ids — reaches Community/Phase by
 * name-or-code via `dataSource.getRepository(...)` (see importProperties()'s own doc comment,
 * property.service.ts), so that is faked here too, separately from the CommunityService/PhaseService
 * fakes that back create()'s own id-based resolution and its phase/community consistency check.
 */
describe('PropertyService.importProperties', () => {
  let service: PropertyService;
  let properties: { findOne: jest.Mock };
  let units: Record<string, never>;
  let communityService: { findOneEntity: jest.Mock };
  let phaseService: { findOneEntity: jest.Mock };
  let audit: { record: jest.Mock };
  let dataSource: { transaction: jest.Mock; getRepository: jest.Mock };
  let communityRepo: { findOne: jest.Mock };
  let phaseRepo: { findOne: jest.Mock };
  let rows: Array<Record<string, any>>;
  let nextId: number;

  const HEADERS = [
    'Community', 'Phase', 'Name', 'Code', 'Property Type', 'Number Of Floors', 'Status',
    'Description', 'Location', 'Address', 'City', 'State', 'Zip Code', 'Country',
    'Contact Person', 'Contact Email', 'Contact Phone',
  ];

  // The only Community/Phase rows any test resolves by name-or-code. COMMUNITY_ROW.id (1) is what
  // communityService.findOneEntity (create()'s OWN, separate, id-based lookup) resolves back to by
  // default — see beforeEach — so a row naming this community succeeds all the way through create().
  const COMMUNITY_ROW = { id: 1, code: 'AZR', name: 'Azizi Rivera' };
  const PHASE_ROW = { id: 8, code: 'PH-8', name: 'Phase Two' };

  async function buildWorkbookBuffer(dataRows: (string | null)[][]): Promise<Buffer> {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Properties');
    sheet.addRow(HEADERS);
    for (const row of dataRows) sheet.addRow(row);
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  /** A full 17-column row with every optional column blank, for brevity in test bodies. */
  function row(community: string | null, phase: string | null, name: string | null, code: string | null): (string | null)[] {
    return [community, phase, name, code, null, null, null, null, null, null, null, null, null, null, null, null, null];
  }

  beforeEach(() => {
    rows = [];
    nextId = 1;
    properties = {
      findOne: jest.fn(async ({ where }: any) => rows.find((r) => r.code === where.code) ?? null),
    };
    units = {};
    communityService = { findOneEntity: jest.fn().mockResolvedValue(COMMUNITY_ROW) };
    phaseService = { findOneEntity: jest.fn() };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    communityRepo = {
      findOne: jest.fn(async ({ where }: any) => {
        const conds: any[] = Array.isArray(where) ? where : [where];
        const match = conds.some((c) => c.code === COMMUNITY_ROW.code || c.name === COMMUNITY_ROW.name);
        return match ? COMMUNITY_ROW : null;
      }),
    };
    phaseRepo = {
      findOne: jest.fn(async ({ where }: any) => {
        const conds: any[] = Array.isArray(where) ? where : [where];
        const match = conds.some((c) => c.code === PHASE_ROW.code || c.name === PHASE_ROW.name);
        return match ? PHASE_ROW : null;
      }),
    };
    dataSource = {
      transaction: jest.fn(async (cb: any) => {
        const manager = {
          create: (_entity: any, payload: any) => payload,
          save: async (_entity: any, payload: any) => {
            const arr = Array.isArray(payload) ? payload : [payload];
            for (const item of arr) {
              if (item.id === undefined) {
                item.id = nextId++;
                rows.push(item);
              }
            }
            return payload;
          },
        };
        return cb(manager);
      }),
      getRepository: jest.fn((entity: any) => {
        if (entity === Community) return communityRepo;
        if (entity === Phase) return phaseRepo;
        throw new Error(`Unexpected getRepository call for ${entity?.name ?? entity}`);
      }),
    };
    service = new PropertyService(
      properties as never,
      units as never,
      communityService as never,
      phaseService as never,
      audit as never,
      dataSource as never,
    );
  });

  it('creates a property from a valid row, going through the real create() (business code, audit, no phase)', async () => {
    const buffer = await buildWorkbookBuffer([row('Azizi Rivera', null, 'Tower A', 'RIV-A')]);

    const summary = await service.importProperties(buffer, 'properties.xlsx', undefined, 42);

    expect(summary.totalRows).toBe(1);
    expect(summary.successfulRows).toBe(1);
    expect(summary.failedRows).toBe(0);
    expect(summary.importedIds).toHaveLength(1);
    expect(phaseService.findOneEntity).not.toHaveBeenCalled();
    expect(rows[0]).toMatchObject({
      name: 'Tower A',
      code: 'RIV-A',
      businessCode: expect.stringMatching(/^PRP-/),
      phase: null,
    });
    expect(rows[0].community).toMatchObject({ id: 1 });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ performedBy: 42 }), undefined, undefined);
  });

  it('throws before processing any row when a required column is missing', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Properties');
    sheet.addRow(['Community', 'Phase', 'Name']); // missing the required 'Code' column entirely
    sheet.addRow(['Azizi Rivera', null, 'Tower A']);
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

    await expect(service.importProperties(buffer, 'properties.xlsx', undefined)).rejects.toThrow(/Missing required column/);
    expect(rows).toHaveLength(0);
  });

  it('reports a row missing a required FIELD VALUE as a failed row, not a thrown exception, and keeps processing', async () => {
    const buffer = await buildWorkbookBuffer([
      row('Azizi Rivera', null, null, 'RIV-B'), // name missing
      row('Azizi Rivera', null, 'Tower C', 'RIV-C'),
    ]);

    const summary = await service.importProperties(buffer, 'properties.xlsx', undefined);

    expect(summary.totalRows).toBe(2);
    expect(summary.successfulRows).toBe(1);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].rowNumber).toBe(2); // row 1 is the header
    expect(summary.failedRecords[0].reasonType).toBe(ImportFailureReason.OTHER);
    expect(rows.map((r) => r.code)).toEqual(['RIV-C']);
  });

  it('reports a duplicate code (against an already-existing property) as DUPLICATE, never silently creating a second row', async () => {
    rows.push({ id: 99, code: 'RIV-A', name: 'Existing Tower' });
    const buffer = await buildWorkbookBuffer([row('Azizi Rivera', null, 'New Tower', 'RIV-A')]);

    const summary = await service.importProperties(buffer, 'properties.xlsx', undefined);

    expect(summary.successfulRows).toBe(0);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].reasonType).toBe(ImportFailureReason.DUPLICATE);
  });

  it('one bad row never blocks the others in the same file', async () => {
    const buffer = await buildWorkbookBuffer([
      row('Azizi Rivera', null, 'Tower A', 'RIV-A'),
      row('Azizi Rivera', null, null, 'BAD'), // name missing
      row('Azizi Rivera', null, 'Tower C', 'RIV-C'),
    ]);

    const summary = await service.importProperties(buffer, 'properties.xlsx', undefined);

    expect(summary.totalRows).toBe(3);
    expect(summary.successfulRows).toBe(2);
    expect(summary.failedRows).toBe(1);
    expect(rows.map((r) => r.code).sort()).toEqual(['RIV-A', 'RIV-C']);
  });

  it('skips entirely blank rows without counting them or failing', async () => {
    const buffer = await buildWorkbookBuffer([
      row('Azizi Rivera', null, 'Tower A', 'RIV-A'),
      row(null, null, null, null),
    ]);

    const summary = await service.importProperties(buffer, 'properties.xlsx', undefined);

    expect(summary.totalRows).toBe(1);
    expect(summary.successfulRows).toBe(1);
  });

  it('reports a Community that cannot be resolved by name or code as NOT_FOUND, without calling create()', async () => {
    const buffer = await buildWorkbookBuffer([row('Nonexistent Community', null, 'Tower A', 'RIV-A')]);

    const summary = await service.importProperties(buffer, 'properties.xlsx', undefined);

    expect(summary.successfulRows).toBe(0);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].reasonType).toBe(ImportFailureReason.NOT_FOUND);
    expect(communityService.findOneEntity).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
  });

  it('reports a non-empty Phase cell that cannot be resolved by name or code as NOT_FOUND, without calling create()', async () => {
    const buffer = await buildWorkbookBuffer([row('Azizi Rivera', 'Nonexistent Phase', 'Tower A', 'RIV-A')]);

    const summary = await service.importProperties(buffer, 'properties.xlsx', undefined);

    expect(summary.successfulRows).toBe(0);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].reasonType).toBe(ImportFailureReason.NOT_FOUND);
    expect(phaseService.findOneEntity).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
  });

  it('reports create()\'s own phase/community mismatch (resolvePhase) as MISMATCH, not a generic failure', async () => {
    // The Phase resolves fine by name-or-code (our own lookup only finds the row — it doesn't check
    // community). create()'s OWN resolvePhase (via phaseService.findOneEntity) is what discovers this
    // phase's development belongs to a DIFFERENT community (2) than the one resolved for this row (1).
    phaseService.findOneEntity.mockResolvedValue({ id: 8, development: { community: { id: 2 } } });
    const buffer = await buildWorkbookBuffer([row('Azizi Rivera', 'Phase Two', 'Tower A', 'RIV-A')]);

    const summary = await service.importProperties(buffer, 'properties.xlsx', undefined);

    expect(summary.successfulRows).toBe(0);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].reasonType).toBe(ImportFailureReason.MISMATCH);
    expect(phaseService.findOneEntity).toHaveBeenCalledWith(8);
    expect(rows).toHaveLength(0);
  });
});
