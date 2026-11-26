import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { Development } from '../development/entities/development.entity';
import { Phase } from '../phase/entities/phase.entity';

/**
 * ARCHIVE ONLY — Development and Phase no longer exist as features.
 *
 * CCB's hierarchy is Community -> Property -> Unit. The Development and Phase modules (the two optional levels that sat between
 * a Community and its Properties) were removed: their controllers, services, DTOs, bulk imports, sync handling, action codes,
 * menu entries and permissions are gone, and `/developments/*` and `/phases/*` no longer answer. Nothing in billing, meter
 * reading, SFTP, cooling-service-agreement or integration code read this data.
 *
 * What is kept, deliberately: the two entities below and therefore their tables (`developments`, `phases`) and the nullable
 * `properties.phase_id` column with its foreign key (mapped by `Property.phase`). They are the historical record of whatever was
 * entered while the levels existed, and an established database may hold rows in them; no row, column or foreign key is dropped
 * without a separate, approved data-retention decision (see docs/DEVELOPMENT_PHASE_RETIREMENT.md). Registering the entities here
 * keeps TypeORM's metadata identical to the database, so neither `synchronize` (on by default in development) nor
 * `migration:generate` can ever propose dropping those tables or that column behind anyone's back. This module has no
 * controllers and no providers — it is not a way back in.
 */
@Module({
  imports: [TypeOrmModule.forFeature([Development, Phase])],
})
export class HierarchyArchiveModule {}
