import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DevelopmentModule } from '../development/development.module';
import { Development } from '../development/entities/development.entity';
import { Property } from '../property/entities/property.entity';
import { Phase } from './entities/phase.entity';
import { PhaseController } from './phase.controller';
import { PhaseService } from './phase.service';

// Only the Property REPOSITORY is needed here (delete-safety count, findOne's property listing) —
// deliberately not importing PropertyModule itself, since PropertyModule will import PhaseModule
// (for the phase-consistency check on Property create/update) and a module-level import in the
// other direction would be circular. TypeOrmModule.forFeature([Property]) is enough and creates no
// such cycle, same convention CommunityModule already uses for its own Property repository need.
//
// Phase 4: the Development REPOSITORY is needed too, directly alongside the already-imported
// DevelopmentModule (which supplies DevelopmentService for create()/update()'s own id-based
// resolution). importPhases()'s "Development" column is resolved by name-or-code, and
// DevelopmentService's only lookup — findOneEntity(id) — takes a numeric id, not free text, so
// PhaseModule registers its own Development repository the same way it already does for Property
// above; two modules each doing their own TypeOrmModule.forFeature() for the same entity is not a
// conflict, just two independently-scoped providers for the same table.
@Module({
  imports: [TypeOrmModule.forFeature([Phase, Property, Development]), DevelopmentModule],
  controllers: [PhaseController],
  providers: [PhaseService],
  exports: [PhaseService],
})
export class PhaseModule {}
