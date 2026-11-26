import { ROUTE_SCOPE, RouteScope } from '../../common/decorators/route-scope.decorator';
import { Controller, Get } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Permission } from '../../common/decorators/permission.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { RBAC_SCOPE } from '../../common/constants/rbac-scope.constants';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { actorFrom, workingScope } from '../../common/security/actor';
import { IamService } from './iam.service';

/**
 * Read-mostly — Resources are a curated catalog (resource-catalog.ts), not a freely-authored CRUD
 * surface, mirroring how PModule/Screen work today.
 *
 * The catalogue itself (`GET /`) is the SYSTEM PERMISSION CATALOGUE: System Administration's. It needs the POLICY view permission AND a System-scope caller (SYSTEM_ADMIN, any other platform role,
 * or SUPER_ADMIN) — IamService.findAllResources refuses a Business administrator whatever it holds, so the business can neither browse nor extend it. The one read the Policy editors need to
 * offer their resource picker (`GET /with-actions`) is open to whoever may author policies — it lists the resources of the editor's WORKING scope (a System administrator's editor is offered the
 * platform and common resources, a Business administrator's the business and common ones, and the super administrator's the scope it names with `?scope=` — System's when it names none; the
 * platform ones flagged as reserved) and carries no authority of its own: what a policy may actually grant is decided where the policy is written (IamService.validateStatements,
 * PolicyAccessService).
 */
@ApiBearerAuth()
@ApiTags('IAM Resources')
@RouteScope(ROUTE_SCOPE.SHARED)
@Controller({ path: 'iam/resources', version: '1' })
export class ResourceController {
  constructor(private readonly iam: IamService) {}

  @Get()
  @Permission(ACTION_CODES.VIEW_POLICY)
  findAll(@CurrentUser() user: AuthenticatedUser) {
    // System-scope callers only (SYSTEM_ADMIN, any other platform role, SUPER_ADMIN): IamService refuses a Business administrator whatever permission it holds.
    return this.iam.findAllResources(actorFrom(user));
  }

  // A distinct literal path, not a query param on GET /, so findAll's existing response shape
  // never changes for any existing caller.
  @Get('with-actions')
  @Permission(
    ACTION_CODES.VIEW_POLICY,
    ACTION_CODES.CREATE_POLICY,
    ACTION_CODES.EDIT_POLICY,
  )
  findAllWithActions(@CurrentUser() user: AuthenticatedUser) {
    // the resources of the editor's WORKING scope: System's for a System administrator, Business's for a Business one, and for the SUPER_ADMIN the scope its request names (`?scope=`)
    return this.iam.findAllResourcesWithActions(workingScope(actorFrom(user)) ?? RBAC_SCOPE.BUSINESS);
  }
}
