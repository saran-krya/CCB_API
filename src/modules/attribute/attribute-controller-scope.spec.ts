import 'reflect-metadata';
import { ExecutionContext, ForbiddenException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { AttributeController } from './attribute.controller';
import { AttributeQueryDto } from './dto/attribute.dto';
import { CONTEXT_FROM_HEADER_ONLY_KEY, ROUTE_SCOPE, ROUTE_SCOPE_KEY } from '../../common/decorators/route-scope.decorator';
import { RouteScopeGuard } from '../../common/guards/route-scope.guard';
import { ROLES } from '../../common/constants/global';
import { ROUTE_SCOPE_DENIAL } from '../../common/security/route-scope';

// GET /attributes?scope=module|system — `scope` there is the ATTRIBUTE's scope (the table's `scope` column), NOT an administration area. RouteScopeGuard reads `?scope=` as the second carrier of the
// SUPER_ADMIN's active context on every route, so before the controller said otherwise the SUPER_ADMIN's `?scope=module` was refused as "not a valid administration area" (403
// ROUTE_SCOPE_CONTEXT_INVALID) and its `?scope=system` clashed with a `business` header. These tests run the REAL guard against the REAL controller, so dropping the marker fails here.

const HANDLERS = ['findAll', 'findOne', 'update'] as const;

function contextOf(handler: (typeof HANDLERS)[number], request: object): ExecutionContext {
  return {
    getHandler: () => AttributeController.prototype[handler],
    getClass: () => AttributeController,
    switchToHttp: () => ({ getRequest: () => request }),
  } as unknown as ExecutionContext;
}

const staff = (roleName: string) => ({ type: 'staff', sub: 1, email: 'a@b.c', roleId: 1, roleName, roleNames: [roleName] });
const SUPER_ADMIN = staff(ROLES.SUPER_ADMIN);

describe('GET /attributes — its own ?scope= is the attribute scope, not an administration area', () => {
  const guard = new RouteScopeGuard(new Reflector());
  const call = (handler: (typeof HANDLERS)[number], user: unknown, headers: Record<string, unknown>, query: Record<string, unknown>) =>
    guard.canActivate(contextOf(handler, { user, headers, query }));
  const refusal = (fn: () => unknown): unknown => {
    try {
      fn();
    } catch (error) {
      expect(error).toBeInstanceOf(ForbiddenException);
      return (error as ForbiddenException).getResponse();
    }
    throw new Error('expected a 403');
  };

  it('the controller is shared by both areas and reads its context from the header alone', () => {
    expect(Reflect.getMetadata(ROUTE_SCOPE_KEY, AttributeController)).toBe(ROUTE_SCOPE.SHARED);
    expect(Reflect.getMetadata(CONTEXT_FROM_HEADER_ONLY_KEY, AttributeController)).toBe(true);
  });

  it('the attribute filter keeps its own vocabulary — system | module — and an administration area is not one of its values', () => {
    const errorsFor = (scope: string) => validateSync(plainToInstance(AttributeQueryDto, { scope })).map((error) => error.property);
    expect(errorsFor('module')).toEqual([]);
    expect(errorsFor('system')).toEqual([]);
    expect(errorsFor('business')).toEqual(['scope']);
  });

  it('the SUPER_ADMIN reads module and system attributes in the System AND the Business context — the screens that were refused with "administration area ... is not valid"', () => {
    for (const area of ['system', 'business']) {
      for (const scope of ['module', 'system']) {
        expect(call('findAll', SUPER_ADMIN, { 'x-ccb-scope': area }, { scope, key: 'OCR_DATA_ENTRY_ENABLED' })).toBe(true);
        expect(call('findAll', SUPER_ADMIN, { 'x-ccb-scope': area }, { scope, module: 'billing-cycle' })).toBe(true);
      }
    }
  });

  it('the same holds for every handler of the controller (the marker is on the class)', () => {
    for (const handler of HANDLERS) expect(call(handler, SUPER_ADMIN, { 'x-ccb-scope': 'business' }, { scope: 'module' })).toBe(true);
  });

  it('the SUPER_ADMIN must still name its area in the header — a ?scope= is not read as one — and an invalid header is refused', () => {
    expect(refusal(() => call('findAll', SUPER_ADMIN, {}, { scope: 'system' }))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.CONTEXT_REQUIRED });
    expect(refusal(() => call('findAll', SUPER_ADMIN, {}, { scope: 'module' }))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.CONTEXT_REQUIRED });
    expect(refusal(() => call('findAll', SUPER_ADMIN, { 'x-ccb-scope': 'module' }, { scope: 'module' }))).toMatchObject({ code: ROUTE_SCOPE_DENIAL.CONTEXT_INVALID });
  });

  it('every other staff caller is unchanged — admitted with no header, whatever ?scope= says', () => {
    for (const user of [staff(ROLES.SYSTEM_ADMIN), staff(ROLES.BUSINESS_ADMIN), staff('Billing Manager')]) {
      for (const scope of ['module', 'system']) expect(call('findAll', user, {}, { scope })).toBe(true);
    }
  });
});
