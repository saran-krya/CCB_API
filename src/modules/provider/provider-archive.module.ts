import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Provider } from './entities/provider.entity';
import { ProviderRoleAssignment } from './entities/provider-role.entity';
import { ProviderAssignment } from './entities/provider-assignment.entity';
import { CspAssignmentSettings } from './entities/csp-assignment-settings.entity';

/**
 * ARCHIVE ONLY — Provider Management no longer exists as a feature.
 *
 * The Provider Management module (a CSP/BSP provider master, Community/Property provider assignments and a runtime
 * CSP-assignment policy) was removed on 2026-11-16: CCB manages meter readings and billing without a CSP, a BSP or any
 * provider module. Nothing in the billing, meter-reading, SFTP, cooling-service-agreement or integration code ever read this
 * data (checked before removal), so the controllers, services, DTOs, action codes, menu entries and permissions are gone and
 * `/providers/*` no longer answers.
 *
 * What is kept, deliberately: the four entities below and therefore their tables (`providers`, `provider_roles`,
 * `provider_assignments`, `csp_assignment_settings`). They are the historical record of what was configured while the module
 * existed, and `provider_assignments` holds foreign keys to `communities` and `properties`; no row, column or foreign key is
 * dropped without a separate, approved data-retention decision (see docs/PROVIDER_MANAGEMENT_RETIREMENT.md). Registering the
 * entities here keeps TypeORM's metadata identical to the database, so neither `synchronize` nor `migration:generate` ever
 * proposes dropping those tables behind anyone's back. This module has no controllers and no providers — it is not a way back in.
 */
@Module({
  imports: [TypeOrmModule.forFeature([Provider, ProviderRoleAssignment, ProviderAssignment, CspAssignmentSettings])],
})
export class ProviderArchiveModule {}
