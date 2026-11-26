import { CanActivate, ExecutionContext, ForbiddenException, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';

/** Metadata key written by @SourceOnlyMasterData: the plural name of the entity the route would have created
 *  (for example 'Communities'), used only to word the refusal. */
export const SOURCE_ONLY_MASTER_DATA_KEY = 'sourceOnlyMasterData';

/** Machine-readable code of the 403 this guard raises, so a client can tell this policy block from a missing permission. */
export const MASTER_DATA_SOURCE_ONLY_CODE = 'MASTER_DATA_SOURCE_ONLY';

export const masterDataSourceOnlyMessage = (entityPlural: string): string =>
  `${entityPlural} are created only by the approved external source integration. Manual creation and Excel/CSV import are disabled.`;

/**
 * Refuses every request to a route it guards, whoever sends it. Community, Property and
 * Unit records come from the approved external source integration only, so the HTTP routes that create one
 * (POST /<entity>) or bulk-create many (POST /<entity>/import) answer 403 MASTER_DATA_SOURCE_ONLY — for a
 * SUPER_ADMIN as much as for anyone else, with no setting that switches it off and no provisional or manual
 * fallback. The check lives on the server because hiding the buttons in the web app is not a restriction.
 *
 * It runs after the global guard chain (sign-in, roles, permissions) and before interceptors, so a blocked
 * import never reaches the file upload. The sync engine is not affected: it creates records by calling the
 * entity services directly (SyncOrchestratorService), never through these routes. Edit, status change and
 * delete are not covered — this guard is for creation only.
 *
 * Apply it with @SourceOnlyMasterData('<Entities>'), which also records the refusal in the OpenAPI document.
 */
@Injectable()
export class SourceOnlyMasterDataGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(context: ExecutionContext): boolean {
    const entityPlural = this.reflector.getAllAndOverride<string | undefined>(SOURCE_ONLY_MASTER_DATA_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    throw new ForbiddenException({
      code: MASTER_DATA_SOURCE_ONLY_CODE,
      message: masterDataSourceOnlyMessage(entityPlural ?? 'Master data records'),
    });
  }
}
