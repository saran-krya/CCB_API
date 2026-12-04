import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { ReadingIngestionModule } from '../reading-ingestion/reading-ingestion.module';
import { SftpModule } from '../sftp/sftp.module';
import { MqttReadingAdapter } from './adapters/mqtt.adapter';
import { READING_SOURCE_ADAPTERS } from './adapters/reading-source-adapter.interface';
import { ReadingSourceAdapterRegistry } from './adapters/reading-source-adapter.registry';
import { RestPullAdapter } from './adapters/rest-pull.adapter';
import { SftpReadingAdapter } from './adapters/sftp-reading.adapter';
import { WebhookReadingAdapter } from './adapters/webhook.adapter';
import { MeterKeyResolverService } from './meter-key-resolver.service';
import { ReadingReevaluationService } from './reading-reevaluation.service';
import { ReadingSourcePipelineService } from './reading-source-pipeline.service';
import { ReadingSourceRunnerService } from './reading-source-runner.service';
import { ReadingSourceStreamWorker } from './reading-source-stream-worker.service';
import { SourceLockService } from './source-lock.service';

/** THE list of source types. A new type is one adapter class added here — the registry, the runner, the pipeline and the ingestion core do not change. */
const ADAPTERS = [SftpReadingAdapter, RestPullAdapter, WebhookReadingAdapter, MqttReadingAdapter];

/**
 * Everything needed to RUN a reading source — the adapters and their registry, the batch pipeline, the pull runner, the stream worker — with no HTTP surface and no
 * scheduler. The web API imports it (through `ReadingSourceModule`) and so does the separate MQTT worker process (decision D7), which is why it holds no controller.
 */
@Module({
  imports: [ConfigModule, ReadingIngestionModule, SftpModule],
  providers: [
    ...ADAPTERS,
    { provide: READING_SOURCE_ADAPTERS, useFactory: (...adapters: unknown[]) => adapters, inject: ADAPTERS },
    ReadingSourceAdapterRegistry,
    MeterKeyResolverService,
    ReadingReevaluationService,
    SourceLockService,
    ReadingSourcePipelineService,
    ReadingSourceRunnerService,
    ReadingSourceStreamWorker,
  ],
  exports: [ReadingSourceAdapterRegistry, MeterKeyResolverService, ReadingReevaluationService, SourceLockService, ReadingSourcePipelineService, ReadingSourceRunnerService, ReadingSourceStreamWorker],
})
export class ReadingSourceCoreModule {}
