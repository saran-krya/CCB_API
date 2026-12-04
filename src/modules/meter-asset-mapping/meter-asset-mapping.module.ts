import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { EntitySourceMapping } from '../integration/entities/entity-source-mapping.entity';
import { IntegrationSource } from '../integration/entities/integration-source.entity';
import { MasterMeter } from '../meter/entities/master-meter.entity';
import { MeterAssignment } from '../meter/entities/meter-assignment.entity';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import { MeterModule } from '../meter/meter.module';
import { Property } from '../property/entities/property.entity';
import { Unit } from '../unit/entities/unit.entity';
import { User } from '../user/entities/user.entity';
import { MeterMappingImport } from './entities/meter-mapping-import.entity';
import { MeterMappingRecord } from './entities/meter-mapping-record.entity';
import { MeterAssetMappingApplyService } from './meter-asset-mapping-apply.service';
import { MeterAssetMappingImportService } from './meter-asset-mapping-import.service';
import { MeterAssetMappingQueryService } from './meter-asset-mapping-query.service';
import { MeterAssetMappingReviewService } from './meter-asset-mapping-review.service';
import { MeterAssetMappingController } from './meter-asset-mapping.controller';
import { MeterAssetResolverService } from './meter-asset-resolver.service';

/**
 * Meter asset mapping (Meter Management, business side). A provider's installation / asset mapping file is matched to CCB's records through the identity table every synchronization keeps
 * (`entity_source_mappings`), the mappings that resolve uniquely are made through `MeterAssignmentService` — the only writer of a meter's place on a unit — and everything else is held in an exception
 * queue for an authorized person. Built on what exists: it adds the matching engine, two tables (the mappings, which are also the exception queue, and the import history) and the screens; it adds no
 * second assignment mechanism and no second audit trail (`audit_logs`). Master meter → property is CCB's own fact (a master meter cannot exist without a property) that a row confirms or contradicts;
 * sub meter → master meter is the provider's relationship, which a row has to agree with. See docs/METER_ASSET_MAPPING.md.
 */
@Module({
  imports: [
    MeterModule,
    TypeOrmModule.forFeature([MeterMappingImport, MeterMappingRecord, EntitySourceMapping, IntegrationSource, MasterMeter, SubMeter, MeterAssignment, Property, Unit, User]),
  ],
  controllers: [MeterAssetMappingController],
  providers: [MeterAssetResolverService, MeterAssetMappingApplyService, MeterAssetMappingImportService, MeterAssetMappingReviewService, MeterAssetMappingQueryService],
  exports: [MeterAssetResolverService],
})
export class MeterAssetMappingModule {}
