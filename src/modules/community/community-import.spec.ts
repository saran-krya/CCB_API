import * as ExcelJS from 'exceljs';
import { CommunityService } from './community.service';
import { ImportFailureReason } from '../../common/utils/bulk-import.util';

/**
 * Phase 4 ("Client Data Management") — CommunityService.importCommunities(), the template every other
 * hierarchy entity's own import mirrors. Builds a REAL .xlsx workbook in memory via `exceljs` (the same
 * library the real endpoint parses with) rather than mocking the parser away, so these tests exercise the
 * actual column-mapping/row-iteration logic, not a stand-in for it. `create()` itself is exercised for
 * real too (against a fake in-memory `communities` repo + a fake transactional `manager`), since the whole
 * point of this importer's design is reusing `create()`'s own validation/business-code/audit logic rather
 * than re-deriving it — a test that mocked `create()` away would not prove that reuse actually happens.
 */
describe('CommunityService.importCommunities', () => {
  let service: CommunityService;
  let communities: { find: jest.Mock };
  let audit: { record: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let rows: Array<Record<string, any>>;
  let nextId: number;

  const HEADERS = ['Name', 'Code', 'Status', 'Description', 'Location', 'Address', 'City', 'State', 'Zip Code', 'Country', 'Contact Person', 'Contact Email', 'Contact Phone'];

  async function buildWorkbookBuffer(dataRows: (string | null)[][]): Promise<Buffer> {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Communities');
    sheet.addRow(HEADERS);
    for (const row of dataRows) sheet.addRow(row);
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  beforeEach(() => {
    rows = [];
    nextId = 1;
    communities = {
      find: jest.fn(async ({ where }: any) => {
        const codes: string[] = where.communityCode.value ?? [];
        return rows.filter((r) => codes.includes(r.communityCode));
      }),
    };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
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
    };
    service = new CommunityService(communities as never, {} as never, audit as never, dataSource as never);
  });

  it('creates a community from a valid row, going through the real create() (its own code, audit)', async () => {
    const buffer = await buildWorkbookBuffer([['Azizi Rivera', 'AZR', 'active', null, 'Al Jadaf', null, 'Dubai', null, null, 'UAE', null, null, null]]);

    const summary = await service.importCommunities(buffer, 'communities.xlsx', undefined, 42);

    expect(summary.totalRows).toBe(1);
    expect(summary.successfulRows).toBe(1);
    expect(summary.failedRows).toBe(0);
    expect(summary.importedIds).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'Azizi Rivera', communityCode: 'AZR' });
    expect(rows[0]).not.toHaveProperty('businessCode'); // a community has only its own code
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ performedBy: 42 }), undefined, undefined);
  });

  it('throws before processing any row when a required column is missing', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Communities');
    sheet.addRow(['Name']); // missing the required 'Code' column entirely
    sheet.addRow(['Azizi Rivera']);
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

    await expect(service.importCommunities(buffer, 'communities.xlsx', undefined)).rejects.toThrow(/Missing required column/);
    expect(rows).toHaveLength(0);
  });

  it('reports a row missing a required FIELD VALUE as a failed row, not a thrown exception, and keeps processing', async () => {
    const buffer = await buildWorkbookBuffer([
      [null, 'AZR', null, null, null, null, null, null, null, null, null, null, null], // name missing
      ['Azizi Pearl', 'AZP', null, null, null, null, null, null, null, null, null, null, null],
    ]);

    const summary = await service.importCommunities(buffer, 'communities.xlsx', undefined);

    expect(summary.totalRows).toBe(2);
    expect(summary.successfulRows).toBe(1);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].rowNumber).toBe(2); // row 1 is the header
    expect(summary.failedRecords[0].reasonType).toBe(ImportFailureReason.OTHER);
    expect(rows.map((r) => r.communityCode)).toEqual(['AZP']);
  });

  it('reports a duplicate code (against an already-existing community) as DUPLICATE, never silently creating a second row', async () => {
    rows.push({ id: 99, communityCode: 'AZR', name: 'Existing Azizi Rivera' });
    const buffer = await buildWorkbookBuffer([['New Name', 'AZR', null, null, null, null, null, null, null, null, null, null, null]]);

    const summary = await service.importCommunities(buffer, 'communities.xlsx', undefined);

    expect(summary.successfulRows).toBe(0);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].reasonType).toBe(ImportFailureReason.DUPLICATE);
  });

  it('one bad row never blocks the others in the same file', async () => {
    const buffer = await buildWorkbookBuffer([
      ['Azizi Rivera', 'AZR', null, null, null, null, null, null, null, null, null, null, null],
      [null, 'BAD', null, null, null, null, null, null, null, null, null, null, null], // name missing
      ['Azizi Pearl', 'AZP', null, null, null, null, null, null, null, null, null, null, null],
    ]);

    const summary = await service.importCommunities(buffer, 'communities.xlsx', undefined);

    expect(summary.totalRows).toBe(3);
    expect(summary.successfulRows).toBe(2);
    expect(summary.failedRows).toBe(1);
    expect(rows.map((r) => r.communityCode).sort()).toEqual(['AZP', 'AZR']);
  });

  it('skips entirely blank rows without counting them or failing', async () => {
    const buffer = await buildWorkbookBuffer([
      ['Azizi Rivera', 'AZR', null, null, null, null, null, null, null, null, null, null, null],
      [null, null, null, null, null, null, null, null, null, null, null, null, null],
    ]);

    const summary = await service.importCommunities(buffer, 'communities.xlsx', undefined);

    expect(summary.totalRows).toBe(1);
    expect(summary.successfulRows).toBe(1);
  });
});
