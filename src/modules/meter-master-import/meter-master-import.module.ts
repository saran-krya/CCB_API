import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { MeterAssignment } from '../meter/entities/meter-assignment.entity';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import { Property } from '../property/entities/property.entity';
import { MeterExternalId } from '../reading-ingestion/entities/meter-external-id.entity';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { ReadingIngestionModule } from '../reading-ingestion/reading-ingestion.module';
import { ReadingSourceCoreModule } from '../reading-source/reading-source-core.module';
import { Unit } from '../unit/entities/unit.entity';
import { MeterMasterImport } from './entities/meter-master-import.entity';
import { MeterMasterRecord } from './entities/meter-master-record.entity';
import { MeterMasterImportController } from './meter-master-import.controller';
import { MeterMasterImportService } from './meter-master-import.service';
import { MeterMasterQueryService } from './meter-master-query.service';
import { MeterMasterResolutionService } from './meter-master-resolution.service';
import { MeterMappingService } from './meter-mapping.service';
import { MeterMatchingService } from './meter-matching.service';

/**
 * External meter master import and automatic mapping (Meter Reading Sources, business side: BUSINESS_ADMIN and the roles it delegates to). Built on what already exists: the source registry and raw payload storage
 * (Engine 3), the identifier table `meter_external_ids`, and Engine 2's meters and assignment history — which it only READS. It adds the import, the matching engine,
 * the exception queue and their screens; it adds no second mapping table and no second assignment mechanism.
 */
@Module({
  imports: [
    ReadingIngestionModule,
    ReadingSourceCoreModule,
    TypeOrmModule.forFeature([MeterMasterImport, MeterMasterRecord, MeterExternalId, ReadingSource, SubMeter, MeterAssignment, Property, Unit]),
  ],
  controllers: [MeterMasterImportController],
  providers: [MeterMatchingService, MeterMappingService, MeterMasterImportService, MeterMasterQueryService, MeterMasterResolutionService],
  exports: [MeterMappingService, MeterMatchingService],
})
export class MeterMasterImportModule {}
