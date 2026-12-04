import 'reflect-metadata';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { PERMISSION_KEY } from '../../common/decorators/permission.decorator';
import { ROUTE_SCOPE, ROUTE_SCOPE_KEY } from '../../common/decorators/route-scope.decorator';
import { IntegrationMonitoringController } from './integration-monitoring.controller';

const { INTEGRATION_MONITOR_VIEW, INTEGRATION_MONITOR_MANAGE } = ACTION_CODES;
const proto = IntegrationMonitoringController.prototype as unknown as Record<string, object>;
const routes = Object.getOwnPropertyNames(IntegrationMonitoringController.prototype).filter((name) => name !== 'constructor');
const need = (name: string) => Reflect.getMetadata(PERMISSION_KEY, proto[name]) as string[] | undefined;
const verb = (name: string): string => {
  // Nest stores the HTTP method of a route as a number on the handler (0 GET, 1 POST …)
  const method = Reflect.getMetadata('method', proto[name]) as number;
  return ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'][method];
};

describe('IntegrationMonitoringController authorization', () => {
  it('is a business-scope controller (the business side monitors its integrations)', () => {
    expect(Reflect.getMetadata(ROUTE_SCOPE_KEY, IntegrationMonitoringController)).toBe(ROUTE_SCOPE.BUSINESS);
  });

  it('every route names exactly one permission: reading needs VIEW, changing anything needs MANAGE', () => {
    expect(routes.length).toBeGreaterThanOrEqual(14);
    for (const name of routes) {
      const codes = need(name);
      expect({ [name]: codes?.length }).toEqual({ [name]: 1 });
      expect({ [name]: codes }).toEqual({ [name]: [verb(name) === 'GET' ? INTEGRATION_MONITOR_VIEW : INTEGRATION_MONITOR_MANAGE] });
    }
  });

  it('exposes the dashboard, batches, alerts and the exception queue with their actions', () => {
    expect([...routes].sort()).toEqual(
      [
        'acknowledge', 'alertSummary', 'assign', 'batches', 'dismiss', 'exceptionSummary', 'getException', 'listAlerts', 'listExceptions', 'overview', 'reopen', 'resolve', 'retry', 'runSweep',
      ].sort(),
    );
  });

  it('the work behind an exception is never reachable with the monitor permission alone: the service asks for the owning permission as well', () => {
    // pinned here so that nobody "simplifies" the controller into a pass-through: retry / dismiss delegate to services that check their own permission
    expect(need('retry')).toEqual([INTEGRATION_MONITOR_MANAGE]);
  });
});
