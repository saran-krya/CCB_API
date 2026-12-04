import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { TypeOrmModule } from '@nestjs/typeorm';
import { AttributeModule } from '../attribute/attribute.module';
import { MeterAssignment } from '../meter/entities/meter-assignment.entity';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import { MasterMeter } from '../meter/entities/master-meter.entity';
import { MeterReading } from '../sftp/entities/meter-reading.entity';
import { MeterHierarchyResolverService } from '../sftp/meter-hierarchy-resolver.service';
import { ReadingCheckContextService } from '../sftp/reading-check-context.service';
import { ValidationService } from '../sftp/validation.service';
import { MeterEvent } from '../meter/entities/meter-event.entity';
import { MeterExternalId } from './entities/meter-external-id.entity';
import { MeterReadingFinding } from './entities/meter-reading-finding.entity';
import { MeterReplacementMapping } from './entities/meter-replacement-mapping.entity';
import { ReadingConflict } from './entities/reading-conflict.entity';
import { ReadingGap } from './entities/reading-gap.entity';
import { ReadingRawPayload } from './entities/reading-raw-payload.entity';
import { ReadingSource } from './entities/reading-source.entity';
import { ReadingSourceRun } from './entities/reading-source-run.entity';
import { LegacySourceService } from './legacy-source.service';
import { FileSystemRawPayloadStorage, RAW_PAYLOAD_STORAGE } from './raw-payload-storage.service';
import { RawPayloadService } from './raw-payload.service';
import { ReadingIngestionCoreService } from './reading-ingestion-core.service';

/**
 * The source-independent base of meter reading ingestion: the reusable core (validation verdicts, meter resolution, checks, duplicate / conflict handling,
 * persistence), the registry entities, raw payload storage and the legacy SFTP source. The SFTP module and the reading source module both build on it, and
 * neither depends on the other — which is what lets a new source type be added without touching the core.
 */
@Module({
  imports: [
    ConfigModule,
    AttributeModule,
    TypeOrmModule.forFeature([
      ReadingSource, ReadingSourceRun, ReadingRawPayload, ReadingConflict, MeterExternalId, MeterReading, SubMeter, MasterMeter, MeterAssignment,
      MeterReadingFinding, MeterEvent, ReadingGap, MeterReplacementMapping,
    ]),
  ],
  providers: [
    ValidationService,
    MeterHierarchyResolverService,
    ReadingCheckContextService,
    ReadingIngestionCoreService,
    RawPayloadService,
    LegacySourceService,
    { provide: RAW_PAYLOAD_STORAGE, useClass: FileSystemRawPayloadStorage },
  ],
  exports: [
    TypeOrmModule,
    ValidationService,
    MeterHierarchyResolverService,
    ReadingCheckContextService,
    ReadingIngestionCoreService,
    RawPayloadService,
    LegacySourceService,
    RAW_PAYLOAD_STORAGE,
  ],
})
export class ReadingIngestionModule {}
