import * as ExcelJS from 'exceljs';
import {
  createImportParentResolver,
  ImportFailureReason,
  ImportParentLookup,
  importCellToString,
  parseImportWorkbook,
} from './bulk-import.util';

describe('importCellToString', () => {
  it('returns null for empty and whitespace-only cells, and trims everything else', () => {
    expect(importCellToString(null)).toBeNull();
    expect(importCellToString(undefined)).toBeNull();
    expect(importCellToString('')).toBeNull();
    expect(importCellToString('   ')).toBeNull();
    expect(importCellToString('  Tower A ')).toBe('Tower A');
  });

  it('stringifies numbers and booleans', () => {
    expect(importCellToString(971501234567)).toBe('971501234567');
    expect(importCellToString(12)).toBe('12');
    expect(importCellToString(true)).toBe('true');
  });

  it('turns a date-only (midnight UTC) cell into YYYY-MM-DD and keeps a date-time in full ISO form', () => {
    expect(importCellToString(new Date(Date.UTC(2024, 0, 15)))).toBe('2024-01-15');
    expect(importCellToString(new Date(Date.UTC(2024, 0, 15, 9, 30)))).toBe('2024-01-15T09:30:00.000Z');
  });

  it('keeps an invalid date visible so a validated field rejects it', () => {
    expect(importCellToString(new Date('not a date'))).toBe('Invalid Date');
  });

  it('flattens a rich-text cell into the text a person sees', () => {
    expect(importCellToString({ richText: [{ text: 'Tower ' }, { text: 'A', font: { bold: true } }] })).toBe('Tower A');
  });

  it('reads the DISPLAYED text of a hyperlink cell (Excel turns a typed e-mail address into one)', () => {
    expect(importCellToString({ text: 'owner@example.com', hyperlink: 'mailto:owner@example.com' })).toBe('owner@example.com');
    expect(importCellToString({ text: { richText: [{ text: 'owner@example.com' }] }, hyperlink: 'mailto:owner@example.com' })).toBe(
      'owner@example.com',
    );
  });

  it('falls back to the link target (minus "mailto:") when a hyperlink cell displays nothing', () => {
    expect(importCellToString({ text: '', hyperlink: 'mailto:owner@example.com' })).toBe('owner@example.com');
  });

  it('uses the cached RESULT of a formula cell, and null when there is none', () => {
    expect(importCellToString({ formula: 'A1+1', result: 5 })).toBe('5');
    expect(importCellToString({ sharedFormula: 'A1', result: 'TWR-A' })).toBe('TWR-A');
    expect(importCellToString({ formula: 'A1+1' })).toBeNull();
  });

  it('surfaces an error cell as its error text so validation fails visibly', () => {
    expect(importCellToString({ error: '#N/A' })).toBe('#N/A');
  });
});

describe('parseImportWorkbook — cell handling through a real workbook', () => {
  interface Row {
    name: string;
    email: string;
    handover: string;
  }
  const COLUMNS = [
    { header: 'Name', field: 'name' as const, required: true },
    { header: 'Email', field: 'email' as const },
    { header: 'Handover', field: 'handover' as const },
  ];

  async function build(fill: (sheet: ExcelJS.Worksheet) => void): Promise<Buffer> {
    const workbook = new ExcelJS.Workbook();
    const sheet = workbook.addWorksheet('Sheet1');
    sheet.addRow(['Name', 'Email', 'Handover']);
    fill(sheet);
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  it('reads a hyperlinked e-mail cell and a date-formatted cell as the text/ISO date a person typed', async () => {
    const buffer = await build((sheet) => {
      sheet.addRow(['Tower A', null, null]);
      sheet.getCell('B2').value = { text: 'owner@example.com', hyperlink: 'mailto:owner@example.com' };
      sheet.getCell('C2').value = new Date(Date.UTC(2024, 0, 15));
      sheet.getCell('C2').numFmt = 'yyyy-mm-dd';
    });

    const rows = await parseImportWorkbook<Row>(buffer, 'x.xlsx', undefined, COLUMNS);

    expect(rows).toHaveLength(1);
    expect(rows[0].values).toEqual({ name: 'Tower A', email: 'owner@example.com', handover: '2024-01-15' });
  });

  it('skips a row whose cells are all empty or whitespace-only instead of reporting it as a failed row', async () => {
    const buffer = await build((sheet) => {
      sheet.addRow(['Tower A', null, null]);
      sheet.addRow(['   ', ' ', null]); // looks blank to the person who typed it
      sheet.addRow(['Tower B', null, null]);
    });

    const rows = await parseImportWorkbook<Row>(buffer, 'x.xlsx', undefined, COLUMNS);

    expect(rows.map((r) => ({ rowNumber: r.rowNumber, name: r.values.name }))).toEqual([
      { rowNumber: 2, name: 'Tower A' },
      { rowNumber: 4, name: 'Tower B' },
    ]);
  });

  it('gives a cell that is present but whitespace-only the value null, not an empty string', async () => {
    const buffer = await build((sheet) => {
      sheet.addRow(['Tower A', '  ', null]);
    });

    const rows = await parseImportWorkbook<Row>(buffer, 'x.xlsx', undefined, COLUMNS);

    expect(rows[0].values.email).toBeNull();
  });
});

describe('createImportParentResolver', () => {
  interface Parent {
    id: number;
    code: string;
    name: string;
    scope: number;
  }

  function makeLookup(parents: Parent[]) {
    const byCode = jest.fn(async (ref: string) => parents.filter((p) => p.code === ref).slice(0, 2));
    const byName = jest.fn(async (ref: string, scopeId?: number) =>
      parents.filter((p) => p.name === ref && (scopeId === undefined || p.scope === scopeId)).slice(0, 2),
    );
    const lookup: ImportParentLookup<Parent> = { label: 'Property', byCode, byName, scopeLabel: 'Community' };
    return { lookup, byCode, byName };
  }

  const TOWER_A_1: Parent = { id: 1, code: 'T-A1', name: 'Tower A', scope: 10 };
  const TOWER_A_2: Parent = { id: 2, code: 'T-A2', name: 'Tower A', scope: 20 };
  const TOWER_B: Parent = { id: 3, code: 'T-B', name: 'Tower B', scope: 10 };

  it('resolves by CODE, even when it equals another record\'s NAME', async () => {
    const decoy: Parent = { id: 4, code: 'DECOY', name: 'T-B', scope: 10 }; // its NAME is TOWER_B's code
    const { lookup, byName } = makeLookup([TOWER_B, decoy]);
    const resolve = createImportParentResolver(lookup);

    expect(await resolve('T-B')).toEqual({ entity: TOWER_B });
    expect(byName).not.toHaveBeenCalled(); // a code hit never falls through to the name search
  });

  it('resolves by NAME when exactly one record carries it', async () => {
    const { lookup } = makeLookup([TOWER_A_1, TOWER_B]);

    expect(await createImportParentResolver(lookup)('Tower B')).toEqual({ entity: TOWER_B });
  });

  it('REFUSES a name that several records share, telling the uploader to use the code', async () => {
    const { lookup } = makeLookup([TOWER_A_1, TOWER_A_2]);

    const result = await createImportParentResolver(lookup)('Tower A');

    expect(result).toEqual({
      failure: { reason: 'Property "Tower A" matches more than one record — use its code instead', reasonType: ImportFailureReason.OTHER },
    });
  });

  it('narrows a name search to the given scope, so a same-named record elsewhere is neither picked nor counted as a clash', async () => {
    const { lookup } = makeLookup([TOWER_A_1, TOWER_A_2]);
    const resolve = createImportParentResolver(lookup);

    expect(await resolve('Tower A', 20)).toEqual({ entity: TOWER_A_2 });
    expect(await resolve('Tower A', 10)).toEqual({ entity: TOWER_A_1 });
  });

  it('reports NOT_FOUND, naming the scope when one was applied', async () => {
    const { lookup } = makeLookup([TOWER_A_1]);
    const resolve = createImportParentResolver(lookup);

    expect(await resolve('Nope')).toEqual({
      failure: { reason: 'Property "Nope" was not found (checked by code and by name)', reasonType: ImportFailureReason.NOT_FOUND },
    });
    expect(await resolve('Tower A', 99)).toEqual({
      failure: {
        reason: 'Property "Tower A" was not found (checked by code and by name, within the same Community)',
        reasonType: ImportFailureReason.NOT_FOUND,
      },
    });
  });

  it('reports a blank reference as MISSING_REQUIRED without querying anything', async () => {
    const { lookup, byCode, byName } = makeLookup([TOWER_A_1]);
    const resolve = createImportParentResolver(lookup);

    for (const blank of [null, undefined, '']) {
      expect(await resolve(blank)).toEqual({
        failure: { reason: 'Property is required', reasonType: ImportFailureReason.MISSING_REQUIRED },
      });
    }
    expect(byCode).not.toHaveBeenCalled();
    expect(byName).not.toHaveBeenCalled();
  });

  it('looks a distinct (reference, scope) up once and reuses the answer', async () => {
    const { lookup, byCode, byName } = makeLookup([TOWER_B]);
    const resolve = createImportParentResolver(lookup);

    await Promise.all([resolve('Tower B'), resolve('Tower B'), resolve('Tower B')]);
    await resolve('Tower B');

    expect(byCode).toHaveBeenCalledTimes(1);
    expect(byName).toHaveBeenCalledTimes(1);
  });

  it('turns a failed lookup into that row\'s failure and does NOT remember it, so a later row retries', async () => {
    const { lookup, byCode } = makeLookup([TOWER_B]);
    byCode.mockRejectedValueOnce(new Error('connection lost'));
    const resolve = createImportParentResolver(lookup);

    const first = await resolve('T-B');
    const second = await resolve('T-B');

    expect(first).toEqual({
      failure: { reason: 'Property "T-B" could not be looked up — try again', reasonType: ImportFailureReason.OTHER },
    });
    expect(second).toEqual({ entity: TOWER_B });
  });
});
