import * as ExcelJS from 'exceljs';
import { DevelopmentService } from './development.service';
import { ImportFailureReason } from '../../common/utils/bulk-import.util';

/**
 * Phase 4 ("Client Data Management") — DevelopmentService.importDevelopments(), mirroring
 * CommunityService.importCommunities()'s own test suite (community-import.spec.ts) exactly, plus one
 * Development-specific case: a row whose Community column names a Community that doesn't exist fails
 * with reasonType NOT_FOUND. Builds a REAL .xlsx workbook in memory via `exceljs` (the same library the
 * real endpoint parses with) rather than mocking the parser away, so these tests exercise the actual
 * column-mapping/row-iteration logic, not a stand-in for it. `create()` itself is exercised for real too
 * (against a fake in-memory `developments` repo + a fake transactional `manager`), since the whole point
 * of this importer's design is reusing `create()`'s own validation/business-code/audit logic rather than
 * re-deriving it — a test that mocked `create()` away would not prove that reuse actually happens. The
 * Community-resolution query builder (`c.name = :name OR c.code = :name`) is faked against an in-memory
 * seeded list rather than stubbed to always succeed, so the name-or-code resolution itself is exercised
 * for real too.
 */
describe('DevelopmentService.importDevelopments', () => {
  let service: DevelopmentService;
  let developments: { findOne: jest.Mock };
  let communityRepository: { createQueryBuilder: jest.Mock };
  let communityService: { findOneEntity: jest.Mock };
  let audit: { record: jest.Mock };
  let dataSource: { transaction: jest.Mock };
  let rows: Array<Record<string, any>>;
  let seededCommunities: Array<{ id: number; name: string; code: string }>;
  let nextId: number;

  const HEADERS = ['Community', 'Name', 'Code', 'Status', 'Description', 'Location', 'Contact Person', 'Contact Email', 'Contact Phone'];

  async function buildWorkbookBuffer(dataRows: (string | null)[][]): Promise<Buffer> {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Developments');
    sheet.addRow(HEADERS);
    for (const row of dataRows) sheet.addRow(row);
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  beforeEach(() => {
    rows = [];
    nextId = 1;
    seededCommunities = [{ id: 7, name: 'Azizi Rivera', code: 'AZR' }];

    developments = {
      findOne: jest.fn(async ({ where }: any) => rows.find((r) => r.code === where.code) ?? null),
    };
    // Fakes the real `this.communityRepository.createQueryBuilder('c').where('c.name = :name OR c.code
    // = :name', { name }).getOne()` call shape against an in-memory seeded list, so the name-or-code
    // resolution logic itself is exercised rather than stubbed to always succeed.
    communityRepository = {
      createQueryBuilder: jest.fn(() => {
        let capturedName: string | undefined;
        const qb: any = {
          where: jest.fn((_sql: string, params: { name: string }) => {
            capturedName = params.name;
            return qb;
          }),
          getOne: jest.fn(async () => seededCommunities.find((c) => c.name === capturedName || c.code === capturedName) ?? null),
        };
        return qb;
      }),
    };
    communityService = {
      findOneEntity: jest.fn(async (id: number) => seededCommunities.find((c) => c.id === id)),
    };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    dataSource = {
      transaction: jest.fn(async (cb: any) => {
        const manager = {
          create: (_entity: any, payload: any) => payload,
          save: async (_entity: any, payload: any) => {
            if (payload.id === undefined) {
              payload.id = nextId++;
              rows.push(payload);
            }
            return payload;
          },
        };
        return cb(manager);
      }),
    };
    service = new DevelopmentService(
      developments as never,
      {} as never,
      communityRepository as never,
      communityService as never,
      audit as never,
      dataSource as never,
    );
  });

  it('creates a development from a valid row, going through the real create() (business code, audit)', async () => {
    const buffer = await buildWorkbookBuffer([['Azizi Rivera', 'North Development', 'AZR-N', 'active', null, 'Al Jadaf', null, null, null]]);

    const summary = await service.importDevelopments(buffer, 'developments.xlsx', undefined, 42);

    expect(summary.totalRows).toBe(1);
    expect(summary.successfulRows).toBe(1);
    expect(summary.failedRows).toBe(0);
    expect(summary.importedIds).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: 'North Development', code: 'AZR-N', businessCode: expect.stringMatching(/^DEV-/) });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ performedBy: 42 }), undefined, undefined);
  });

  it('throws before processing any row when a required column is missing', async () => {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Developments');
    sheet.addRow(['Community', 'Name']); // missing the required 'Code' column entirely
    sheet.addRow(['Azizi Rivera', 'North Development']);
    const buffer = Buffer.from(await workbook.xlsx.writeBuffer());

    await expect(service.importDevelopments(buffer, 'developments.xlsx', undefined)).rejects.toThrow(/Missing required column/);
    expect(rows).toHaveLength(0);
  });

  it('reports a row missing a required FIELD VALUE as a failed row, not a thrown exception, and keeps processing', async () => {
    const buffer = await buildWorkbookBuffer([
      ['Azizi Rivera', null, 'AZR-N', null, null, null, null, null, null], // name missing
      ['Azizi Rivera', 'South Development', 'AZR-S', null, null, null, null, null, null],
    ]);

    const summary = await service.importDevelopments(buffer, 'developments.xlsx', undefined);

    expect(summary.totalRows).toBe(2);
    expect(summary.successfulRows).toBe(1);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].rowNumber).toBe(2); // row 1 is the header
    expect(summary.failedRecords[0].reasonType).toBe(ImportFailureReason.OTHER);
    expect(rows.map((r) => r.code)).toEqual(['AZR-S']);
  });

  it('reports a duplicate code (against an already-existing development) as DUPLICATE, never silently creating a second row', async () => {
    rows.push({ id: 99, code: 'AZR-N', name: 'Existing North Development' });
    const buffer = await buildWorkbookBuffer([['Azizi Rivera', 'New Name', 'AZR-N', null, null, null, null, null, null]]);

    const summary = await service.importDevelopments(buffer, 'developments.xlsx', undefined);

    expect(summary.successfulRows).toBe(0);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].reasonType).toBe(ImportFailureReason.DUPLICATE);
  });

  it('one bad row never blocks the others in the same file', async () => {
    const buffer = await buildWorkbookBuffer([
      ['Azizi Rivera', 'North Development', 'AZR-N', null, null, null, null, null, null],
      ['Azizi Rivera', null, 'BAD', null, null, null, null, null, null], // name missing
      ['Azizi Rivera', 'South Development', 'AZR-S', null, null, null, null, null, null],
    ]);

    const summary = await service.importDevelopments(buffer, 'developments.xlsx', undefined);

    expect(summary.totalRows).toBe(3);
    expect(summary.successfulRows).toBe(2);
    expect(summary.failedRows).toBe(1);
    expect(rows.map((r) => r.code).sort()).toEqual(['AZR-N', 'AZR-S']);
  });

  it('skips entirely blank rows without counting them or failing', async () => {
    const buffer = await buildWorkbookBuffer([
      ['Azizi Rivera', 'North Development', 'AZR-N', null, null, null, null, null, null],
      [null, null, null, null, null, null, null, null, null],
    ]);

    const summary = await service.importDevelopments(buffer, 'developments.xlsx', undefined);

    expect(summary.totalRows).toBe(1);
    expect(summary.successfulRows).toBe(1);
  });

  it('reports a row referencing a Community that does not exist as NOT_FOUND, never creating a development for it', async () => {
    const buffer = await buildWorkbookBuffer([['No Such Community', 'North Development', 'AZR-N', null, null, null, null, null, null]]);

    const summary = await service.importDevelopments(buffer, 'developments.xlsx', undefined);

    expect(summary.successfulRows).toBe(0);
    expect(summary.failedRows).toBe(1);
    expect(summary.failedRecords[0].reasonType).toBe(ImportFailureReason.NOT_FOUND);
    expect(rows).toHaveLength(0);
    expect(communityService.findOneEntity).not.toHaveBeenCalled();
  });

  it('resolves the Community by its code as well as its name', async () => {
    const buffer = await buildWorkbookBuffer([['AZR', 'North Development', 'AZR-N', null, null, null, null, null, null]]);

    const summary = await service.importDevelopments(buffer, 'developments.xlsx', undefined);

    expect(summary.successfulRows).toBe(1);
    expect(summary.failedRows).toBe(0);
  });
});
