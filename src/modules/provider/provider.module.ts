import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Provider } from './entities/provider.entity';
import { ProviderRoleAssignment } from './entities/provider-role.entity';
import { ProviderAssignment } from './entities/provider-assignment.entity';
import { CspAssignmentSettings } from './entities/csp-assignment-settings.entity';
import { ProviderController } from './provider.controller';
import { ProviderAssignmentController } from './provider-assignment.controller';
import { ProviderService } from './provider.service';
import { ProviderAssignmentService } from './provider-assignment.service';
import { CspAssignmentSettingsService } from './csp-assignment-settings.service';

// Community/Property are reached only via `manager.getRepository()`/`this.dataSource.getRepository()`
// inside ProviderAssignmentService (for locking + the community-mismatch check) — never
// `@InjectRepository()` — so they don't need (and shouldn't duplicate) a TypeOrmModule.forFeature
// entry here; CommunityModule/PropertyModule already registered that metadata with the DataSource.
@Module({
  imports: [
    TypeOrmModule.forFeature([
      Provider,
      ProviderRoleAssignment,
      ProviderAssignment,
      CspAssignmentSettings,
    ]),
  ],
  controllers: [ProviderController, ProviderAssignmentController],
  providers: [ProviderService, ProviderAssignmentService, CspAssignmentSettingsService],
  exports: [ProviderService, ProviderAssignmentService, CspAssignmentSettingsService],
})
export class ProviderModule {}
