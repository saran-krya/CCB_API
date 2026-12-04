import { getByPath, isValidJsonPath } from './json-path';

describe('isValidJsonPath', () => {
  it.each(['records', 'data.items', 'meta.next_cursor', 'items.0.id', 'a-b.c_d', '$id', 'x'.repeat(10)])('accepts %j', (path) => {
    expect(isValidJsonPath(path)).toBe(true);
  });

  it.each(['', '.', 'a.', '.a', 'a..b', 'a b', 'a[0]', 'a/b', '__proto__', 'a.constructor', 'prototype.x', 'x'.repeat(201), 'a.*', 'a?.b'])('refuses %j', (path) => {
    expect(isValidJsonPath(path)).toBe(false);
  });

  it('accepts an empty path only where it means "the value itself"', () => {
    expect(isValidJsonPath('', { allowEmpty: true })).toBe(true);
    expect(isValidJsonPath('', {})).toBe(false);
  });

  it('refuses what is not text', () => {
    for (const value of [undefined, null, 3, {}, []]) expect(isValidJsonPath(value, { allowEmpty: true })).toBe(false);
  });
});

describe('getByPath', () => {
  const answer = { data: { items: [{ id: 1, tags: ['a', 'b'] }, { id: 2 }] }, flag: false, none: null, zero: 0, text: 'x' };

  it('walks named keys and list positions', () => {
    expect(getByPath(answer, 'data.items')).toBe(answer.data.items);
    expect(getByPath(answer, 'data.items.0.id')).toBe(1);
    expect(getByPath(answer, 'data.items.0.tags.1')).toBe('b');
  });

  it('returns the value itself for an empty path', () => {
    expect(getByPath(answer, '')).toBe(answer);
    expect(getByPath([1, 2], '')).toEqual([1, 2]);
  });

  it('returns falsy values as they are, and undefined only for a path that is missing', () => {
    expect(getByPath(answer, 'flag')).toBe(false);
    expect(getByPath(answer, 'none')).toBeNull();
    expect(getByPath(answer, 'zero')).toBe(0);
    expect(getByPath(answer, 'missing')).toBeUndefined();
    expect(getByPath(answer, 'data.items.5.id')).toBeUndefined();
    expect(getByPath(answer, 'text.length')).toBeUndefined();
  });

  it('is not led astray by a list position that is not a number, or by stepping through a value that is not a container', () => {
    expect(getByPath(answer, 'data.items.first')).toBeUndefined();
    expect(getByPath(answer, 'zero.x')).toBeUndefined();
    expect(getByPath(null, 'a')).toBeUndefined();
  });

  it('never reaches the prototype chain: only a value’s OWN properties are read', () => {
    expect(getByPath(answer, '__proto__')).toBeUndefined();
    expect(getByPath(answer, 'constructor')).toBeUndefined();
    expect(getByPath(answer, 'data.constructor.name')).toBeUndefined();
    expect(getByPath(answer, 'toString')).toBeUndefined();
    expect(getByPath([1], 'length')).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});
