import { SERIAL_KEY_EXPRESSION, canonicalSerial, describeValueKind, readTextField, serialKeySql } from './meter-serial.util';

describe('meter serial numbers (one definition for every writer and every comparison)', () => {
  describe('canonicalSerial — how a serial number is stored', () => {
    it('is null when there is no serial number: null, undefined, blank, only whitespace of any kind', () => {
      for (const value of [null, undefined, '', '   ', '\t\n', '   ']) expect(canonicalSerial(value)).toBeNull();
    });

    it('removes surrounding whitespace and collapses every run of whitespace inside to one space, keeping the case', () => {
      expect(canonicalSerial('  Sn 001  ')).toBe('Sn 001');
      expect(canonicalSerial('SN\t\t001')).toBe('SN 001');
      expect(canonicalSerial('SN  001')).toBe('SN 001'); // no-break spaces are whitespace too
      expect(canonicalSerial('a \n b   c')).toBe('a b c');
    });

    it('changes nothing else: dashes, zeros and letters are the vendor\'s', () => {
      expect(canonicalSerial('SN-001')).toBe('SN-001');
      expect(canonicalSerial('SN001')).toBe('SN001');
      expect(canonicalSerial('0012345')).toBe('0012345');
    });
  });

  describe('the SQL the database computes the same key with', () => {
    it('is one expression over `serial_number`, and the column-reference form says the same thing', () => {
      expect(SERIAL_KEY_EXPRESSION).toBe(serialKeySql('`serial_number`'));
      expect(SERIAL_KEY_EXPRESSION).toContain("REGEXP_REPLACE(`serial_number`, '[[:space:]]+', ' ')");
      expect(serialKeySql('m.serial_number')).toContain('m.serial_number');
    });
  });

  describe('readTextField — what a provider may send for a text field', () => {
    it('accepts text and a whole number as its digits', () => {
      expect(readTextField('Serial number', 'SN-1')).toEqual({ value: 'SN-1' });
      expect(readTextField('Serial number', 12345678)).toEqual({ value: '12345678' });
      expect(readTextField('Serial number', null)).toEqual({ value: null });
      expect(readTextField('Serial number', undefined)).toEqual({ value: null });
    });

    it.each([
      [{ a: 1 }, 'an object'],
      [['x'], 'a list'],
      [true, 'true/false'],
      [false, 'true/false'],
      [2 ** 60, 'a number that cannot be kept exactly'],
      [12.5, 'a number that cannot be kept exactly'],
    ])('refuses %p, naming the field and what it was', (value, kind) => {
      expect(readTextField('Make', value)).toEqual({ error: `Make must be text, not ${kind}.` });
    });

    it('describes the kinds of value in words', () => {
      expect(describeValueKind([])).toBe('a list');
      expect(describeValueKind({})).toBe('an object');
      expect(describeValueKind(true)).toBe('true/false');
    });
  });
});
