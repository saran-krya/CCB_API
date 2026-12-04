import * as ExcelJS from 'exceljs';
import { PropertyService } from './property.service';
import { Community } from '../community/entities/community.entity';
import { ImportFailureReason } from '../../common/utils/bulk-import.util';

/**
 * Phase 4 ("Client Data Management") — PropertyService.importProperties(), mirroring
 * community-import.spec.ts's own approach: builds a REAL .xlsx workbook in memory via `exceljs` rather
 * than mocking the parser away, so these tests exercise the actual column-mapping/row-iteration logic.
 * `create()` itself is exercised for real too (against fake repos + a fake transactional `manager`),
 * since the whole point of this importer's design is reusing `create()`'s own validation/business-code/
 * audit logic rather than re-deriving it.
 *
 * Property's own create() has a DIFFERENT shape from Community's: it resolves `communityId` via the
 * injected CommunityService (`findOneEntity`, by id) rather than a repository, and only a single entity
 * is created per call (no bulk array form). The import method's OWN job — resolving the template's
 * free-text 'Community' column into that id — reaches Community by name-or-code via
 * `dataSource.getRepository(...)` (see importProperties()'s own doc comment, property.service.ts), so
 * that is faked here too, separately from the CommunityService fake that backs create()'s own id-based
 * resolution.
 */
describe('PropertyService.importProperties', () => {
  let service: PropertyService;
  let properties: { findOne: jest.Mock };
  let units: Record<string, never>;
  let communityService: { findOneEntity: jest.Mock };
  let audit: { record: jest.Mock };
  let dataSource: { transaction: jest.Mock; getRepository: jest.Mock };
  let communityRepo: { find: jest.Mock };
  let communityRows: Array<{ id: number; communityCode: string; name: string }>;
  let rows: Array<Record<string, any>>;
  let nextId: number;

  const HEADERS = [
    'Community', 'Name', 'Code', 'Property Type', 'Number Of Floors', 'Status',
    'Description', 'Location', 'Address', 'City', 'State', 'Zip Code', 'Country',
    'Contact Person', 'Contact Email', 'Contact Phone',
  ];

  // The only Community row any test resolves by name-or-code. COMMUNITY_ROW.id (1) is what
  // communityService.findOneEntity (create()'s OWN, separate, id-based lookup) resolves back to by
  // default — see beforeEach — so a row naming this community succeeds all the way through create().
  const COMMUNITY_ROW = { id: 1, communityCode: 'AZR', name: 'Azizi Rivera' };

  async function buildWorkbookBuffer(dataRows: (string | null)[][]): Promise<Buffer> {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Properties');
    sheet.addRow(HEADERS);
    for (const row of dataRows) sheet.addRow(row);
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  /** A full 16-column row with every optional column blank, for brevity in test bodies. */
  function row(community: string | null, name: string | null, code: string | null): (string | null)[] {
    return [community, name, code, null, null, null, null, null, null, null, null, null, null, null, null, null];
  }

  beforeEach(() => {
    rows = [];
    nextId = 1;
    properties = {
      findOne: jest.fn(async ({ where }: any) => rows.find((r) => r.propertyCode === where.propertyCode) ?? null),
    };
    units = {};
    communityService = { findOneEntity: jest.fn().mockResolvedValue(COMMUNITY_ROW) };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    communityRows = [COMMUNITY_ROW];
    // Fakes `find({ where: { communityCode } | { name }, take })` as the shared parent resolver issues it.
    communityRepo = {
      find: jest.fn(async ({ where, take }: any) =>
        communityRows
          .filter((c) => (where.communityCode !== undefined && c.communityCode === where.communityCode) || (where.name !== undefined && c.name === where.name))
          .slice(0, take),
      ),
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
        throw new Error(`Unexpected getRepository call for ${entity?.name ?? entity}`);
      }),
    };
    service = new PropertyService(
      properties as never,
      units as never,
      communityService as never,
      audit as never,
      dataSource as never,
    );
  });

  it('creates a property from a valid row, going through the real create() (its own code, audit)', async () => {
    const buffer = await buildWorkbookBuffer([row('Azizi Rivera', 'Tower A', 'RIV-A')]);

    const summary = await service.importProperties(buffer, 'properties.xlsx', undefined, 42);

    expect(summary.totalRows).toBe(1);
    expect(summary.successfulRows).toBe(1);
    expect(summary.failedRows).toBe(0);
    expect(summary.importedIds).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      name: 'Tower A',
      propertyCode: 'RIV-A',
    });
    expect(rows[0]).not.toHaveProperty('businessCode'); // a property has only its own code
    // Community -> Property -> Unit: a property carries no Development / Phase any more
    expect('phase' in rows[0]).toBe(false);
    expect(rows[0].community).toMatchObject({ id: 1 });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ performedBy: 42 }), undefined, undefined);
  });

  it('throws before processing any row when a required column is missing', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Properties');
    sheet.addRow(['Community', 'Name']); // missing the required 'Code' column entirely
    sheet.addRow(['Azizi Rivera', 'Tower A']);
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

    await expect(service.importProperties(buffer, 'properties.xlsx', undefined)).rejects.toThrow(/Missing required column/);
    expect(rows).toHaveLength(0);
  });

  it('reports a row missing a required FIELD VALUE as a failed row, not a thrown exception, and keeps processing', async () => {
    const buffer = await buildWorkbookBuffer([
      row('Azizi Rivera', null, 'RIV-B'), // name missing
      row('Azizi Rivera', 'Tower C', 'RIV-C'),
    ]);

    const summary = await service.importProperties(buffer, 'properties.xlsx', undefined);

    expect(summary.totalRows).toBe(2);
    expect(summary.successfulRows).toBe(1);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].rowNumber).toBe(2); // row 1 is the header
    expect(summary.failedRecords[0].reasonType).toBe(ImportFailureReason.OTHER);
    expect(rows.map((r) => r.propertyCode)).toEqual(['RIV-C']);
  });

  it('reports a duplicate code (against an already-existing property) as DUPLICATE, never silently creating a second row', async () => {
    rows.push({ id: 99, propertyCode: 'RIV-A', name: 'Existing Tower' });
    const buffer = await buildWorkbookBuffer([row('Azizi Rivera', 'New Tower', 'RIV-A')]);

    const summary = await service.importProperties(buffer, 'properties.xlsx', undefined);

    expect(summary.successfulRows).toBe(0);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].reasonType).toBe(ImportFailureReason.DUPLICATE);
  });

  it('one bad row never blocks the others in the same file', async () => {
    const buffer = await buildWorkbookBuffer([
      row('Azizi Rivera', 'Tower A', 'RIV-A'),
      row('Azizi Rivera', null, 'BAD'), // name missing
      row('Azizi Rivera', 'Tower C', 'RIV-C'),
    ]);

    const summary = await service.importProperties(buffer, 'properties.xlsx', undefined);

    expect(summary.totalRows).toBe(3);
    expect(summary.successfulRows).toBe(2);
    expect(summary.failedRows).toBe(1);
    expect(rows.map((r) => r.propertyCode).sort()).toEqual(['RIV-A', 'RIV-C']);
  });

  it('skips entirely blank rows without counting them or failing', async () => {
    const buffer = await buildWorkbookBuffer([
      row('Azizi Rivera', 'Tower A', 'RIV-A'),
      row(null, null, null),
    ]);

    const summary = await service.importProperties(buffer, 'properties.xlsx', undefined);

    expect(summary.totalRows).toBe(1);
    expect(summary.successfulRows).toBe(1);
  });

  it('reports a Community that cannot be resolved by name or code as NOT_FOUND, without calling create()', async () => {
    const buffer = await buildWorkbookBuffer([row('Nonexistent Community', 'Tower A', 'RIV-A')]);

    const summary = await service.importProperties(buffer, 'properties.xlsx', undefined);

    expect(summary.successfulRows).toBe(0);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].reasonType).toBe(ImportFailureReason.NOT_FOUND);
    expect(communityService.findOneEntity).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
  });

  it('refuses a Community NAME shared by several communities instead of attaching the property to a guessed one', async () => {
    communityRows = [COMMUNITY_ROW, { id: 2, communityCode: 'AZR-2', name: 'Azizi Rivera' }];
    const buffer = await buildWorkbookBuffer([row('Azizi Rivera', 'Tower A', 'RIV-A')]);

    const summary = await service.importProperties(buffer, 'properties.xlsx', undefined);

    expect(summary.successfulRows).toBe(0);
    expect(summary.failedRecords[0].reason).toMatch(/matches more than one record — use its code/);
    expect(communityService.findOneEntity).not.toHaveBeenCalled();
    expect(rows).toHaveLength(0);
  });

  it('reports a blank Community cell as MISSING_REQUIRED', async () => {
    const buffer = await buildWorkbookBuffer([row(null, 'Tower A', 'RIV-A')]);

    const summary = await service.importProperties(buffer, 'properties.xlsx', undefined);

    expect(summary.failedRecords[0]).toMatchObject({ reasonType: ImportFailureReason.MISSING_REQUIRED, reason: 'Community is required' });
    expect(rows).toHaveLength(0);
  });
});
