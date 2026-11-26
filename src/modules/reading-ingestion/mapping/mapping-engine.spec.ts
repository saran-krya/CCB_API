import * as ExcelJS from 'exceljs';
import { instantToZonedDate, isValidDateFormat, parseDateTime, zonedToInstant } from './date-parser';
import { applyTransforms, fileNameGroups, isSafeRegex, mapRecords, MappingError, pickDaily, toCoreRows } from './field-mapper';
import { MappedReading, MappingConfig } from './mapping.types';
import { standardFileMapping, validateMapping } from './mapping-validator';
import { parseCsv, parseJson, parsePayload, parseXlsx, parseXml, PayloadParseError, xmlToObject } from './payload-parser';
import { evaluatePath, getFirstByPath, isValidPath, parsePath } from './safe-path';
import { buildConversionTable, normalizeToKwh, round4 } from './unit-normalization';

const buf = (text: string) => Buffer.from(text, 'utf8');
const mapping = (over: Partial<MappingConfig> = {}): MappingConfig => ({ ...standardFileMapping({ strict: true }), ...over });
const rec = (data: Record<string, unknown>, n = 1) => ({ ref: `row ${n}`, data });

describe('safe path', () => {
  it('reads keys, indexes and wildcards', () => {
    const doc = { data: [{ id: 'A', v: 1 }, { id: 'B', v: 2 }], meta: { 'kWh total': 9 } };
    expect(evaluatePath(doc, parsePath('$.data[*].id'))).toEqual(['A', 'B']);
    expect(getFirstByPath(doc, 'data[1].v')).toBe(2);
    expect(getFirstByPath(doc, "meta['kWh total']")).toBe(9);
    expect(getFirstByPath(doc, 'data[5].id')).toBeUndefined();
  });
  it('refuses anything that is an expression, a filter or a recursion', () => {
    for (const bad of ['$..id', '$.a[?(@.b)]', '$.a[(@.length-1)]', 'a.b()', 'a b', '$.a.[0]x', 'x'.repeat(201)]) expect(isValidPath(bad)).toBe(false);
    expect(() => parsePath(`${'a.'.repeat(25)}b`)).toThrow(/more than 20 steps/);
  });
  it('never walks the prototype chain', () => {
    expect(getFirstByPath({}, 'constructor')).toBeUndefined();
    expect(getFirstByPath({}, '__proto__')).toBeUndefined();
  });
});

describe('date parsing', () => {
  const dubai = { timezone: 'Asia/Dubai' };
  it('reads a plain date and rejects impossible ones', () => {
    expect(parseDateTime('2026-11-19', { format: 'YYYY-MM-DD', ...dubai })).toEqual({ ok: true, date: '2026-11-19', instant: null, hasTime: false });
    expect(parseDateTime('19/11/2026', { format: 'DD/MM/YYYY', ...dubai })).toMatchObject({ ok: true, date: '2026-11-19' });
    expect(parseDateTime('2026-02-30', { format: 'YYYY-MM-DD', ...dubai }).ok).toBe(false);
    expect(parseDateTime('19.11.26', { format: 'DD.MM.YY', ...dubai })).toMatchObject({ ok: true, date: '2026-11-19' });
    expect(parseDateTime('not a date', { format: 'YYYY-MM-DD', ...dubai }).ok).toBe(false);
  });
  it('interprets a local timestamp in the source zone (Asia/Dubai is UTC+4) and keeps the business day', () => {
    const r = parseDateTime('19/11/2026 23:30', { format: 'DD/MM/YYYY HH:mm', ...dubai });
    expect(r).toMatchObject({ ok: true, date: '2026-11-19', hasTime: true });
    expect((r as { instant: Date }).instant.toISOString()).toBe('2026-11-19T19:30:00.000Z');
  });
  it('turns an instant with an offset / epoch into the business day of the configured zone', () => {
    const iso = parseDateTime('2026-11-19T22:30:00-05:00', { format: 'iso', ...dubai }); // 03:30Z on the 20th = 07:30 in Dubai
    expect(iso).toMatchObject({ ok: true, date: '2026-11-20' });
    expect(parseDateTime('1795127400', { format: 'epoch_s', ...dubai })).toMatchObject({ ok: true, date: instantToZonedDate(new Date(1795127400000), 'Asia/Dubai') });
    expect(parseDateTime('2026-11-19T23:30:00Z', { format: 'iso', ...dubai })).toMatchObject({ date: '2026-11-20' });
  });
  it('settles a daylight-saving zone', () => {
    expect(zonedToInstant(2026, 7, 1, 12, 0, 0, 0, 'Europe/London').toISOString()).toBe('2026-07-01T11:00:00.000Z');
    expect(zonedToInstant(2026, 1, 1, 12, 0, 0, 0, 'Europe/London').toISOString()).toBe('2026-01-01T12:00:00.000Z');
  });
  it('validates formats', () => {
    expect(isValidDateFormat('YYYY-MM-DD HH:mm:ss')).toBe(true);
    expect(isValidDateFormat('DD/MM/YYYY')).toBe(true);
    expect(isValidDateFormat('YYYY')).toBe(false);
    expect(isValidDateFormat('YYYY-MM-DD; DROP')).toBe(false);
  });
});

describe('unit normalization (D2: everything becomes kWh, nothing is assumed)', () => {
  const strict = { mode: 'strict' as const, conversions: { MWh: 1000, Wh: 0.001, 'RT·h': 3.5168525 } };
  it('keeps kWh and converts configured units', () => {
    expect(normalizeToKwh(12.5, 'kWh', strict)).toMatchObject({ ok: true, value: 12.5, unit: 'kWh', factor: 1 });
    expect(normalizeToKwh(12.5, ' KWH ', strict)).toMatchObject({ ok: true, value: 12.5 });
    expect(normalizeToKwh(12.3456, 'MWh', strict)).toMatchObject({ ok: true, value: 12345.6, unit: 'kWh' });
    expect(normalizeToKwh(1500, 'wh', strict)).toMatchObject({ ok: true, value: 1.5 });
    expect(normalizeToKwh(10, 'rt h', strict)).toMatchObject({ ok: true, value: round4(35.168525) });
  });
  it('rejects an unconfigured unit, a missing unit without a default, and an overflow', () => {
    expect(normalizeToKwh(1, 'GJ', strict)).toMatchObject({ ok: false, reason: expect.stringContaining('no conversion factor') });
    expect(normalizeToKwh(1, '', strict)).toMatchObject({ ok: false, reason: expect.stringContaining('never assumed') });
    expect(normalizeToKwh(1, null, { ...strict, defaultUnit: 'MWh' })).toMatchObject({ ok: true, value: 1000 });
    expect(normalizeToKwh(9e9, 'MWh', strict).ok).toBe(false);
  });
  it('refuses a bad conversion table', () => {
    expect(buildConversionTable({ MWh: 0 }).issues).toHaveLength(1);
    expect(buildConversionTable({ MWh: Number.NaN }).issues).toHaveLength(1);
    expect(buildConversionTable({ kWh: 2 }).issues[0]).toMatch(/can only be 1/);
    expect(buildConversionTable({ MWh: 1000 }).issues).toHaveLength(0);
  });
});

describe('payload parsers', () => {
  it('csv: delimiter, BOM, header-less files, quotes', async () => {
    const records = await parseCsv(buf('﻿meter_id;reading_value\nA1;"1,5"\nA2;2'), { delimiter: ';' });
    expect(records.map((r) => r.data)).toEqual([{ meter_id: 'A1', reading_value: '1,5' }, { meter_id: 'A2', reading_value: '2' }]);
    const headerless = await parseCsv(buf('A1,5\nA2,6'), { hasHeader: false, headers: ['id', 'v'] });
    expect(headerless).toHaveLength(2);
    await expect(parseCsv(buf('A1,5'), { hasHeader: false })).rejects.toThrow(PayloadParseError);
    await expect(parseCsv(Buffer.alloc(0))).rejects.toThrow(/empty/);
  });
  it('xlsx: named sheet, header row, date cells', async () => {
    const wb = new ExcelJS.Workbook();
    wb.addWorksheet('Other').addRow(['x']);
    const ws = wb.addWorksheet('Readings');
    ws.addRow(['skip me']);
    ws.addRow(['meter', 'date', 'value']);
    ws.addRow(['A1', new Date(Date.UTC(2026, 10, 19)), 100.5]);
    const records = await parseXlsx(Buffer.from(await wb.xlsx.writeBuffer()), { sheet: 'Readings', headerRow: 2 });
    expect(records[0].data).toEqual({ meter: 'A1', date: '2026-11-19', value: '100.5' });
    await expect(parseXlsx(buf('not a workbook'))).rejects.toThrow(PayloadParseError);
  });
  it('xlsx: a date-time cell keeps its WALL CLOCK (no zone) so the mapping zone decides the business day; a time-only cell is HH:mm:ss; a formula cell is its result', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('R');
    ws.addRow(['meter', 'at', 'time', 'value']);
    ws.addRow(["A1", new Date(Date.UTC(2026, 10, 18, 23, 30)), new Date(Date.UTC(1899, 11, 30, 6, 45, 0)), { formula: "5*2", result: 10 }]);
    const records = await parseXlsx(Buffer.from(await wb.xlsx.writeBuffer()));
    expect(records[0].data).toEqual({ meter: 'A1', at: '2026-11-18T23:30:00', time: '06:45:00', value: '10' });
    // read in the source's own zone: 23:30 on the 18th in Dubai is 19:30 UTC on the 18th — NOT the 19th
    const m = mapping({ date: { format: 'iso', timezone: 'Asia/Dubai', pick: 'only' }, fields: { meterKey: { from: 'meter' }, readingDate: { from: 'at' }, value: { from: 'value' }, unit: { const: 'kWh' } } });
    const mapped = mapRecords(records, m).readings[0];
    expect(mapped).toMatchObject({ readingDate: '2026-11-18', observedAt: '2026-11-18T19:30:00.000Z', value: '10.0000' });
  });
  it('json: a records path, a bare array, a single object, and a hostile document', () => {
    expect(parseJson(buf('{"data":[{"id":"A"},{"id":"B"}]}'), '$.data[*]').map((r) => r.data)).toEqual([{ id: 'A' }, { id: 'B' }]);
    expect(parseJson(buf('{"data":[{"id":"A"}]}'), '$.data')).toHaveLength(1);
    expect(parseJson(buf('[{"id":"A"},{"id":"B"}]'))).toHaveLength(2);
    expect(parseJson(buf('{"id":"A"}'))).toHaveLength(1);
    expect(() => parseJson(buf('{nope'))).toThrow(/not valid JSON/);
  });
  it('xml: attributes, text, repeated elements, and it does not expand entities', () => {
    const xml = '<readings><reading id="A1"><value>10</value></reading><reading id="A2"><value>20</value></reading></readings>';
    const records = parseXml(buf(xml), 'readings.reading');
    expect(records.map((r) => r.data)).toEqual([{ '@id': 'A1', value: '10' }, { '@id': 'A2', value: '20' }]);
    expect(parseXml(buf('<r><x>1</x></r>'))).toHaveLength(1);
    expect(() => xmlToObject('<!DOCTYPE a [<!ENTITY x "boom">]><a>&x;</a>')).toThrow(PayloadParseError);
    expect(() => xmlToObject('<a><b></a>')).toThrow(PayloadParseError);
    expect(() => xmlToObject('')).toThrow(PayloadParseError);
  });
  it('dispatches on the configured format', async () => {
    const records = await parsePayload(buf('{"a":1}'), { format: 'json' });
    expect(records).toHaveLength(1);
  });
});

describe('transforms and file names', () => {
  it('applies the fixed transforms in order', () => {
    expect(applyTransforms('  smt-001 ', [{ op: 'trim' }, { op: 'upper' }])).toBe('SMT-001');
    expect(applyTransforms('1,234', [{ op: 'strip', chars: ',' }])).toBe('1234');
    expect(applyTransforms('a-b', [{ op: 'replace', find: '-', with: '_' }, { op: 'prefix', value: 'X' }, { op: 'suffix', value: 'Y' }])).toBe('Xa_bY');
    expect(applyTransforms('ABCDEF', [{ op: 'substring', start: 1, end: 3 }])).toBe('BC');
    expect(applyTransforms('DTU_77_2026', [{ op: 'extract', pattern: '^DTU_(\\d+)_' }])).toBe('77');
    expect(applyTransforms('xxx', [{ op: 'extract', pattern: '(a+)+$' }])).toBe(''); // unsafe pattern: never run
  });
  it('refuses unsafe regular expressions', () => {
    expect(isSafeRegex('^DTU_(?<dtu>.+)_(?<date>\\d{8})\\.csv$')).toBe(true);
    for (const bad of ['(a+)+$', '(.*)*x', '(a)\\1', '', 'x'.repeat(121), '(']) expect(isSafeRegex(bad)).toBe(false);
  });
  it('refuses the patterns that make a backtracking engine take exponential time: a repeated group that can itself repeat or choose', () => {
    const evil = ['^(a|aa)+$', '(\\d+\\.?)+', '^MTR-((?:\\d+\\.?)+)$', '(a+|b)+', '^(([a-z])+.)+[A-Z]([a-z])+$', '^(\\w+\\.?)+\\.csv$', '(x{1,3})+y', '(?:a*)*b'];
    for (const bad of evil) expect({ [bad]: isSafeRegex(bad) }).toEqual({ [bad]: false });
    // what real mappings and file names need stays allowed: plain groups, fixed counts, classes, lookaheads, named groups, escaped and bracketed parentheses
    const fine = ['^MTR-(\\d+)$', '^(\\d{3})+$', '^([A-Z]{2,3})-(\\d+)\\.csv$', '^(?=\\d)\\d+$', '^(?<n>\\d+)_x$', '^[()]+$', '^\\(\\d+\\)$', '^(?:DTU|SMT)_(\\d+)$', '^[a-z]+(?:_[a-z]+)?$'];
    for (const ok of fine) expect({ [ok]: isSafeRegex(ok) }).toEqual({ [ok]: true });
    // a hostile value against an accepted pattern stays quick: the extract transform is bounded
    const started = Date.now();
    applyTransforms('MTR-' + '1'.repeat(150) + 'x', [{ op: 'extract', pattern: '^MTR-(\\d+)$' }]);
    expect(Date.now() - started).toBeLessThan(500);
  });
  it('reads named groups of the file name, and fails loudly when the name does not match', () => {
    const m = { fileName: { pattern: '^DTU_(?<dtu>.+)_(?<date>\\d{8})\\.csv$' } };
    expect(fileNameGroups(m, 'DTU_AZ-1_20261119.csv')).toEqual({ dtu: 'AZ-1', date: '20261119' });
    expect(() => fileNameGroups(m, 'other.csv')).toThrow(MappingError);
    expect(fileNameGroups({}, 'anything')).toEqual({});
  });
});

describe('mapRecords', () => {
  it('maps the standard file, converting nothing for kWh', () => {
    const r = mapRecords([rec({ meter_id: 'SMT-1', reading_date: '2026-11-19', reading_value: '120.5', unit: 'kWh' })], mapping());
    expect(r.readings).toEqual([{ meterKey: 'SMT-1', readingDate: '2026-11-19', observedAt: null, value: '120.5000', unit: 'kWh', rowRef: 'row 1' }]);
    expect(r.stats).toEqual({ received: 1, mapped: 1, rejected: 0, pickedAway: 0 });
  });
  it('converts MWh to kWh with the configured factor and REJECTS a unit nobody configured', () => {
    const m = mapping({ units: { mode: 'strict', conversions: { MWh: 1000 } } });
    const r = mapRecords([rec({ meter_id: 'A', reading_date: '2026-11-19', reading_value: '1.2345', unit: 'MWh' }, 1), rec({ meter_id: 'B', reading_date: '2026-11-19', reading_value: '5', unit: 'GJ' }, 2), rec({ meter_id: 'C', reading_date: '2026-11-19', reading_value: '5', unit: '' }, 3)], m);
    expect(r.readings.map((x) => [x.meterKey, x.value, x.unit])).toEqual([['A', '1234.5000', 'kWh']]);
    expect(r.rejected.map((x) => [x.rowRef, x.field])).toEqual([['row 2', 'unit'], ['row 3', 'unit']]);
  });
  it('passes unreadable meter / date / value on untouched so the core flags them for review (as an SFTP file would be)', () => {
    const r = mapRecords([rec({ meter_id: '', reading_date: '19-11-2026', reading_value: 'abc', unit: 'kWh' })], mapping());
    expect(r.readings[0]).toMatchObject({ meterKey: '', readingDate: '19-11-2026', value: 'abc' });
    expect(r.rejected).toHaveLength(0);
  });
  it('honours decimal comma and thousands separators', () => {
    const m = mapping({ value: { semantics: 'cumulative_register', decimalSeparator: ',', thousandsSeparator: '.' } });
    expect(mapRecords([rec({ meter_id: 'A', reading_date: '2026-11-19', reading_value: '1.234,5', unit: 'kWh' })], m).readings[0].value).toBe('1234.5000');
  });
  it('enforces the DECLARED number notation instead of rescaling a malformed value: only a real grouping separator is removed', () => {
    const value = (text: string, v: Partial<MappingConfig['value']>) =>
      mapRecords([rec({ meter_id: 'A', reading_date: '2026-11-19', reading_value: text, unit: 'kWh' })], mapping({ value: { semantics: 'cumulative_register', decimalSeparator: '.', ...v } as MappingConfig['value'] })).readings[0].value;
    // "," groups thousands, "." is the decimal point
    expect(value('1,234,567.89', { thousandsSeparator: ',' })).toBe('1234567.8900');
    expect(value('1234.5', { thousandsSeparator: ',' })).toBe('1234.5000');
    expect(value('12,5', { thousandsSeparator: ',' })).toBe('12,5'); // not a grouping: left as received for the core to flag, NOT read as 125
    expect(value('1,2345', { thousandsSeparator: ',' })).toBe('1,2345');
    expect(value('1,23,456', { thousandsSeparator: ',' })).toBe('1,23,456');
    // "." groups thousands, "," is the decimal comma
    expect(value('1.234,5', { decimalSeparator: ',', thousandsSeparator: '.' })).toBe('1234.5000');
    expect(value('1234,5', { decimalSeparator: ',', thousandsSeparator: '.' })).toBe('1234.5000');
    expect(value('1234.5', { decimalSeparator: ',', thousandsSeparator: '.' })).toBe('1234.5'); // 1234.5 is not "1.234,5": flagged, not 12345
    // a decimal comma and no grouping at all
    expect(value('1234,5', { decimalSeparator: ',' })).toBe('1234.5000');
    expect(value('1.234', { decimalSeparator: ',' })).toBe('1.234'); // a dot is not this notation's decimal point: flagged, not silently 1.234
    expect(value('-7,25', { decimalSeparator: ',' })).toBe('-7.2500');
  });
  it('takes fields from the file name and from nested json paths', () => {
    const m: MappingConfig = {
      ...mapping(),
      format: 'json',
      fileName: { pattern: '^(?<d>\\d{8})\\.json$' },
      fields: {
        meterKey: { from: 'device.id' },
        // 20261119 -> 2026-11-19, using only the fixed transforms
        readingDate: { fromFileName: 'd', transforms: [{ op: 'extract', pattern: '^(\\d{4})' }, { op: 'suffix', value: '-11-19' }] },
        value: { from: 'register.total' },
        unit: { const: 'kWh' },
      },
    };
    const r = mapRecords([{ ref: 'record 1', data: { device: { id: 'A9' }, register: { total: 77 } } }], m, '20261119.json');
    expect(r.readings[0]).toMatchObject({ meterKey: 'A9', readingDate: '2026-11-19', value: '77.0000', unit: 'kWh' });
  });
  it('picks ONE daily reading from timestamped values (D3) and drops the rest', () => {
    const m = mapping({ date: { format: 'YYYY-MM-DD HH:mm', timezone: 'Asia/Dubai', pick: 'last_in_day' }, fields: { ...mapping().fields, readingDate: { from: 'ts' } } });
    const data = (ts: string, v: string) => rec({ meter_id: 'A', ts, reading_value: v, unit: 'kWh' });
    const r = mapRecords([data('2026-11-19 01:00', '10'), data('2026-11-19 23:00', '30'), data('2026-11-19 12:00', '20'), data('2026-11-20 01:00', '40')], m);
    expect(r.readings.map((x) => x.value)).toEqual(['30.0000', '40.0000']);
    expect(r.stats.pickedAway).toBe(2);
    const first = pickDaily(r.readings.concat([{ ...r.readings[0], observedAt: '2026-11-19T00:10:00.000Z', value: '5.0000', rowRef: 'x' } as MappedReading]), 'first_in_day');
    expect(first.readings.some((x) => x.value === '5.0000')).toBe(true);
  });
  it('builds the canonical rows the core consumes', () => {
    const { rows, rowRefs, observedAt } = toCoreRows([{ meterKey: 'k', readingDate: '2026-11-19', observedAt: null, value: '1.0000', unit: 'kWh', rowRef: 'row 4' }], () => 'SMT-9');
    expect(rows).toEqual([{ meter_id: 'SMT-9', reading_date: '2026-11-19', reading_value: '1.0000', unit: 'kWh' }]);
    expect(rowRefs).toEqual(['row 4']);
    expect(observedAt).toEqual([null]);
  });
});

describe('validateMapping', () => {
  it('accepts the standard preset and applies defaults', () => {
    const v = validateMapping({ format: 'csv', fields: { meterKey: { from: 'meter_id' }, readingDate: { from: 'reading_date' }, value: { from: 'reading_value' }, unit: { from: 'unit' } }, date: { format: 'YYYY-MM-DD', timezone: 'Asia/Dubai' } }, { allowPassthrough: false });
    expect(v.ok).toBe(true);
    expect(v.config?.units.mode).toBe('strict');
    expect(v.config?.date.pick).toBe('only');
    expect(v.config?.frequency).toBe('daily');
  });
  it('rejects what must never be configured', () => {
    const base = standardFileMapping({ strict: true }) as unknown as Record<string, unknown>;
    const bad = (patch: Record<string, unknown>) => validateMapping({ ...base, ...patch }, { allowPassthrough: false });
    expect(bad({ evil: 1 }).issues[0].path).toBe('$.evil');
    expect(bad({ value: { semantics: 'delta' } }).issues[0].message).toMatch(/cumulative_register/);
    expect(bad({ units: { mode: 'passthrough', conversions: {} } }).issues[0].message).toMatch(/reserved for the legacy SFTP source/);
    expect(bad({ frequency: 'hourly' }).issues[0].message).toMatch(/daily/);
    expect(bad({ date: { format: 'YYYY-MM-DD', timezone: 'Mars/Base' } }).ok).toBe(false);
    expect(bad({ format: 'yaml' }).ok).toBe(false);
    expect(bad({ fileName: { pattern: '(a+)+' } }).ok).toBe(false);
    expect(bad({ units: { conversions: { MWh: -1 } } }).ok).toBe(false);
    expect(validateMapping({ ...base, fields: { ...(base.fields as object), unit: undefined }, units: { conversions: {} } }, { allowPassthrough: false }).issues[0].message).toMatch(/never assumed/);
    expect(validateMapping({ ...base, format: 'json', fields: { meterKey: { from: 'a[?(@.x)]' }, readingDate: { from: 'd' }, value: { from: 'v' }, unit: { const: 'kWh' } } }, { allowPassthrough: false }).ok).toBe(false);
  });
  it('allows passthrough for the legacy source only', () => {
    expect(validateMapping(standardFileMapping({ strict: false }), { allowPassthrough: true }).ok).toBe(true);
  });
});
