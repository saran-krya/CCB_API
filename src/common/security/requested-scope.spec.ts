import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { LEGACY_SYSTEM_SCOPE_VALUE, RBAC_SCOPE, SYSTEM_SCOPE_STORED_VALUES } from '../constants/rbac-scope.constants';
import { RequestedScope } from '../dto/requested-scope.decorator';
import { actorFrom, parseRequestedScope, workingScope } from './actor';

// The RBAC scope of System Administration is SYSTEM (it was named PLATFORM until 2026-11-25). There are exactly TWO scopes; `platform` survives only as a deprecated spelling that MEANS SYSTEM — in the
// `?scope=` query parameter and, on READ, in a stored `rbac_scopes` row — never as a third scope. SUPER_ADMIN keeps its fixed access to both; everybody else cannot choose.
describe('the RBAC scopes: SYSTEM and BUSINESS', () => {
  it('there are exactly two scopes, SYSTEM and BUSINESS — no PLATFORM scope', () => {
    expect(Object.keys(RBAC_SCOPE).sort()).toEqual(['BUSINESS', 'SYSTEM']);
    expect(RBAC_SCOPE.SYSTEM).toBe('SYSTEM');
    expect(RBAC_SCOPE.BUSINESS).toBe('BUSINESS');
    expect(Object.values(RBAC_SCOPE)).not.toContain('PLATFORM');
    expect(RBAC_SCOPE).not.toHaveProperty('PLATFORM');
  });

  it('the legacy value is a read-compatibility spelling of SYSTEM, not a scope: it is recognised in a stored row and nowhere written', () => {
    expect(LEGACY_SYSTEM_SCOPE_VALUE).toBe('PLATFORM');
    expect([...SYSTEM_SCOPE_STORED_VALUES]).toEqual(['SYSTEM', 'PLATFORM']);
    expect(Object.values(RBAC_SCOPE)).not.toContain(LEGACY_SYSTEM_SCOPE_VALUE);
  });
});

describe('parseRequestedScope — the scope a request names', () => {
  it.each([
    ['system', RBAC_SCOPE.SYSTEM],
    ['SYSTEM', RBAC_SCOPE.SYSTEM],
    [' System ', RBAC_SCOPE.SYSTEM],
    ['business', RBAC_SCOPE.BUSINESS],
    ['BUSINESS', RBAC_SCOPE.BUSINESS],
  ])('%j names %s', (value, expected) => {
    expect(parseRequestedScope(value)).toBe(expected);
  });

  it.each(['platform', 'PLATFORM', ' Platform '])('the old spelling %j still means SYSTEM (a cached client or a bookmark keeps working)', (value) => {
    expect(parseRequestedScope(value)).toBe(RBAC_SCOPE.SYSTEM);
  });

  it.each([undefined, null, '', '   ', 'bogus', 'cross', 123, {}])('%j names no scope — never an error', (value) => {
    expect(parseRequestedScope(value)).toBeUndefined();
  });
});

describe('RequestedScope — the one declaration of a list\'s `scope` query parameter', () => {
  class ScopedQuery {
    @RequestedScope()
    scope?: string;
  }
  const check = async (scope: unknown) => {
    const query = plainToInstance(ScopedQuery, scope === undefined ? {} : { scope });
    return { query, errors: await validate(query) };
  };

  it.each([
    ['system', 'SYSTEM'],
    ['SYSTEM', 'SYSTEM'],
    ['business', 'BUSINESS'],
    [' Business ', 'BUSINESS'],
  ])('accepts %j and normalises it to %s', async (value, normalised) => {
    const { query, errors } = await check(value);
    expect(errors).toEqual([]);
    expect(query.scope).toBe(normalised);
  });

  it('accepts the old spelling `platform` and normalises it to SYSTEM — the query validation is not where an old client breaks', async () => {
    for (const value of ['platform', 'PLATFORM', ' Platform ']) {
      const { query, errors } = await check(value);
      expect(errors).toEqual([]);
      expect(query.scope).toBe('SYSTEM');
    }
  });

  it('treats a blank or missing value as "no scope chosen" and refuses anything else', async () => {
    expect((await check('')).query.scope).toBeUndefined();
    expect((await check('   ')).query.scope).toBeUndefined();
    expect((await check(undefined)).errors).toEqual([]);
    expect((await check('bogus')).errors).toHaveLength(1);
    expect((await check('cross')).errors).toHaveLength(1);
  });
});

describe('the working scope of each administrator — SUPER_ADMIN reaches both scopes, nobody else can choose', () => {
  const principal = (roleName: string, extra: Record<string, unknown> = {}) => ({ sub: 1, roleName, roleNames: [roleName], roleIds: [1], type: 'staff', ...extra }) as never;
  const superAdmin = principal('SUPER_ADMIN');
  const systemAdmin = principal('SYSTEM_ADMIN', { platformScope: true });
  const businessAdmin = principal('BUSINESS_ADMIN');

  it('SUPER_ADMIN works in SYSTEM by default and in whichever scope its request names — either of the two, through its fixed role', () => {
    expect(workingScope(actorFrom(superAdmin))).toBe(RBAC_SCOPE.SYSTEM);
    expect(workingScope(actorFrom(superAdmin, parseRequestedScope('system')))).toBe(RBAC_SCOPE.SYSTEM);
    expect(workingScope(actorFrom(superAdmin, parseRequestedScope('business')))).toBe(RBAC_SCOPE.BUSINESS);
    expect(workingScope(actorFrom(superAdmin, parseRequestedScope('platform')))).toBe(RBAC_SCOPE.SYSTEM);
  });

  it('SYSTEM_ADMIN always works in SYSTEM — whatever the request says', () => {
    for (const requested of ['system', 'business', 'platform', undefined]) {
      expect(workingScope(actorFrom(systemAdmin, parseRequestedScope(requested)))).toBe(RBAC_SCOPE.SYSTEM);
    }
  });

  it('BUSINESS_ADMIN always works in BUSINESS — whatever the request says', () => {
    for (const requested of ['system', 'business', 'platform', undefined]) {
      expect(workingScope(actorFrom(businessAdmin, parseRequestedScope(requested)))).toBe(RBAC_SCOPE.BUSINESS);
    }
  });
});
