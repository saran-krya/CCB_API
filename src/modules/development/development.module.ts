import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { CommunityModule } from '../community/community.module';
import { Community } from '../community/entities/community.entity';
import { Phase } from '../phase/entities/phase.entity';
import { Development } from './entities/development.entity';
import { DevelopmentController } from './development.controller';
import { DevelopmentService } from './development.service';

@Module({
  // Community is in forFeature here (not just via CommunityModule's import) so DevelopmentService can
  // inject the raw repository directly for its own bulk-import's name-or-code parent resolution —
  // CommunityModule only exports CommunityService, not its TypeOrmModule registration, mirroring how
  // MeterModule already injects Community/Property repositories directly for the same reason.
  imports: [TypeOrmModule.forFeature([Development, Phase, Community]), CommunityModule],
  controllers: [DevelopmentController],
  providers: [DevelopmentService],
  exports: [DevelopmentService],
})
export class DevelopmentModule {}
