import { parseEntityDefinition } from './api-definition.parser';

/** `response.aliasIdPath` in a saved entity definition: allowlisted, validated as a path like every other selector, and carried through unchanged — a definition without it parses exactly as before. */
describe('the definition parser — aliasIdPath', () => {
  const raw = (response: Record<string, unknown> = {}) => ({
    path: '',
    method: 'GET',
    params: { pageSize: { name: 'pageSize' }, entityType: { name: 'entityType' }, updatedSince: { name: 'updatedSince', format: 'iso' } },
    response: { idPath: 'id', fieldsPath: 'fields', recordsPath: 'records', parentIdPath: 'parentId', updatedAtPath: 'updatedAt', updatedAtFormat: 'iso', ...response },
    pagination: { type: 'cursor', cursorParam: { name: 'cursor' }, hasMorePath: 'hasMore', nextCursorPath: 'nextCursor' },
  });

  it('keeps a nested alias path next to the id and the parent path, never instead of them', () => {
    const parsed = parseEntityDefinition('properties', raw({ aliasIdPath: 'fields.sourcePrimaryId' }));

    expect(parsed.problems).toEqual([]);
    expect(parsed.definition?.response).toMatchObject({ idPath: 'id', parentIdPath: 'parentId', aliasIdPath: 'fields.sourcePrimaryId' });
  });

  it('leaves it out when it is absent, null or blank — a definition saved before it existed parses exactly as it did', () => {
    for (const response of [{}, { aliasIdPath: null }, { aliasIdPath: '   ' }]) {
      const parsed = parseEntityDefinition('properties', raw(response));
      expect(parsed.problems).toEqual([]);
      expect(parsed.definition?.response).not.toHaveProperty('aliasIdPath');
    }
  });

  it('refuses a path the reader cannot walk, or one that is not text, naming the entity type', () => {
    for (const aliasIdPath of ['fields..key', 'fields[0]', '__proto__.x', 42]) {
      const parsed = parseEntityDefinition('properties', raw({ aliasIdPath }));
      expect(parsed.definition).toBeNull();
      expect(parsed.problems.join(' ')).toContain('aliasIdPath');
      expect(parsed.problems.join(' ')).toContain('properties');
    }
  });

  it('still refuses a key it does not know — the alias is the only addition to what a response may say', () => {
    const parsed = parseEntityDefinition('properties', raw({ aliasIdPaths: 'fields.key' }));

    expect(parsed.definition).toBeNull();
    expect(parsed.problems.join(' ')).toContain('aliasIdPaths');
  });
});
