import 'reflect-metadata';
import * as fs from 'fs';
import * as path from 'path';
import { IS_PUBLIC_KEY } from '../decorators/public.decorator';
import { PERMISSION_KEY } from '../decorators/permission.decorator';
import { ROUTE_SCOPE, ROUTE_SCOPE_KEY, RouteScopeKind } from '../decorators/route-scope.decorator';
import { ADMINISTRATION_ACTION_CODES, COMMON_ACTION_CODES } from '../../modules/iam/administration-permissions';

/**
 * The route-scope inventory: EVERY controller route of the application is classified, and a route guarded by @Permission is classified CONSISTENTLY with the codes it asks for.
 *
 *   - a staff route (not @Public) with no @RouteScope fails here, long before RouteScopeGuard would close it at run time;
 *   - a route whose codes are all System-administration codes is SYSTEM; one whose codes are all business codes is BUSINESS; one that lists a common code, or both kinds, is SHARED — or SELF when it
 *     is the caller's own account/session (a SELF route needs no administration area, so it may only stand for what is SHARED by its codes, never for a System-only or Business-only route).
 *
 * Adding a controller or a route without a declaration, or declaring one that contradicts its permission codes, fails this spec.
 */

const SRC = path.resolve(__dirname, '..', '..');

function controllerFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) controllerFiles(full, out);
    else if (entry.name.endsWith('.controller.ts')) out.push(full);
  }
  return out.sort();
}

const HTTP_METHODS = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'ALL', 'OPTIONS', 'HEAD'];

interface RouteRow {
  id: string;
  isPublic: boolean;
  scope: RouteScopeKind | undefined;
  codes: string[] | undefined;
}

function routesOf(): RouteRow[] {
  const rows: RouteRow[] = [];
  for (const file of controllerFiles(SRC)) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const mod = require(file) as Record<string, unknown>;
    for (const exportName of Object.keys(mod)) {
      const exported = mod[exportName];
      if (typeof exported !== 'function' || Reflect.getMetadata('path', exported) === undefined) continue;
      const klass = exported as unknown as { prototype: Record<string, unknown> };
      const base = String(Reflect.getMetadata('path', exported));
      const read = <T>(key: string, handler: object): T | undefined => (Reflect.getMetadata(key, handler) ?? Reflect.getMetadata(key, exported)) as T | undefined;
      for (const name of Object.getOwnPropertyNames(klass.prototype)) {
        const handler = klass.prototype[name];
        if (name === 'constructor' || typeof handler !== 'function') continue;
        const method = Reflect.getMetadata('method', handler) as number | undefined;
        if (method === undefined) continue;
        rows.push({
          id: `${exportName}.${name} (${HTTP_METHODS[method]} /${base}/${String(Reflect.getMetadata('path', handler))})`.replace(/\/+/g, '/'),
          isPublic: read<boolean>(IS_PUBLIC_KEY, handler) === true,
          scope: read<RouteScopeKind>(ROUTE_SCOPE_KEY, handler),
          codes: read<string[]>(PERMISSION_KEY, handler),
        });
      }
    }
  }
  return rows;
}

const derived = (codes: string[]): 'SYSTEM' | 'BUSINESS' | 'SHARED' => {
  const system = codes.some((code) => ADMINISTRATION_ACTION_CODES.has(code));
  const common = codes.some((code) => COMMON_ACTION_CODES.has(code));
  const business = codes.some((code) => !ADMINISTRATION_ACTION_CODES.has(code) && !COMMON_ACTION_CODES.has(code));
  if (system && !common && !business) return ROUTE_SCOPE.SYSTEM;
  if (business && !system && !common) return ROUTE_SCOPE.BUSINESS;
  return ROUTE_SCOPE.SHARED;
};

describe('route scope classification', () => {
  const routes = routesOf();

  it('finds the application routes (the walk itself works)', () => {
    expect(routes.length).toBeGreaterThan(300);
  });

  it('every staff route (not @Public) declares its administration area', () => {
    const missing = routes.filter((route) => !route.isPublic && route.scope === undefined).map((route) => route.id);
    expect(missing).toEqual([]);
  });

  it('a @Permission route is classified by the codes it asks for', () => {
    const wrong: string[] = [];
    for (const route of routes) {
      if (route.isPublic || route.scope === undefined || !route.codes?.length) continue;
      const wanted = derived(route.codes);
      const ok = route.scope === wanted || (wanted === ROUTE_SCOPE.SHARED && route.scope === ROUTE_SCOPE.SELF);
      if (!ok) wrong.push(`${route.id}: declared ${route.scope}, its codes say ${wanted}`);
    }
    expect(wrong).toEqual([]);
  });
});
