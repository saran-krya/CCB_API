import { Injectable } from '@nestjs/common';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { RolePermissionsService } from '../role-permissions/role-permissions.service';
import { IntegrationAccess, MeterReviewAccess, NO_METER_REVIEW_ACCESS } from './integration-source-access';

/**
 * Works out what a caller may do to an integration source, once per request, from the LIVE roles and inline policies of the principal (a role revoked a moment ago stops counting on the next
 * request; nothing is cached). `platform` is the platform administrator's PLATFORM_INTEGRATION_MANAGE, `business` is INTEGRATION_SOURCE_MANAGE, `connection` is either of those two (whoever
 * has full access to the integration part also works with the connection), and `businessRead` is any of the three business codes — see IntegrationAccess (integration-source-access.ts) for
 * what each one allows.
 */
@Injectable()
export class IntegrationAccessService {
  constructor(private readonly rolePermissions: RolePermissionsService) {}

  async of(user?: AuthenticatedUser): Promise<IntegrationAccess> {
    const roleIds = user ? (user.roleIds ?? [user.roleId]) : [];
    if (roleIds.length === 0) return { connection: false, platform: false, business: false, businessRead: false };
    const [platform, business, businessRead] = await Promise.all([
      this.rolePermissions.rolesHaveAction(roleIds, ACTION_CODES.PLATFORM_INTEGRATION_MANAGE, user?.sub),
      this.rolePermissions.rolesHaveAction(roleIds, ACTION_CODES.INTEGRATION_SOURCE_MANAGE, user?.sub),
      this.rolePermissions.rolesHaveAnyAction(
        roleIds,
        [ACTION_CODES.INTEGRATION_SOURCE_VIEW, ACTION_CODES.INTEGRATION_SOURCE_MANAGE, ACTION_CODES.INTEGRATION_SOURCE_SYNC],
        user?.sub,
      ),
    ]);
    return { connection: platform || business, platform, business, businessRead };
  }

  /** What the caller may do to a held external meter beyond running a sync (see MeterReviewAccess): from the same live permission set, so a role revoked a moment ago stops counting at once. */
  async meterReview(user?: AuthenticatedUser): Promise<MeterReviewAccess> {
    const roleIds = user ? (user.roleIds ?? [user.roleId]) : [];
    if (roleIds.length === 0) return NO_METER_REVIEW_ACCESS;
    const [createMeter, mapMeter] = await Promise.all([
      this.rolePermissions.rolesHaveAction(roleIds, ACTION_CODES.METER_INVENTORY_CREATE, user?.sub),
      this.rolePermissions.rolesHaveAction(roleIds, ACTION_CODES.METER_MAPPING, user?.sub),
    ]);
    return { createMeter, mapMeter };
  }
}
