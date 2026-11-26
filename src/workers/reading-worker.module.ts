import { Module } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { TypeOrmModule, TypeOrmModuleAsyncOptions, TypeOrmModuleOptions } from '@nestjs/typeorm';
import { join } from 'path';
import { AuditModule } from '../audit/audit.module';
import { resolveEnvFilePath } from '../config/env-file';
import { validateEnv } from '../config/env.validation';
import { typeOrmConfig } from '../config/typeorm.config';
import { ReadingSourceCoreModule } from '../modules/reading-source/reading-source-core.module';
import { RedisModule } from '../redis/redis.module';
import { TaskRunLogModule } from '../task-run-log/task-run-log.module';

/**
 * The worker loads a SMALL module graph, so `autoLoadEntities` alone would register only the entities of the modules it imports — and an entity that is registered
 * while one it relates to is not (MasterMeter -> Property) makes TypeORM refuse to build its metadata: the worker would never get a database connection. The worker
 * therefore registers every entity, exactly as the migration CLI does (`config/data-source.ts`).
 */
const workerTypeOrm: TypeOrmModuleAsyncOptions = {
  ...typeOrmConfig,
  useFactory: async (config: ConfigService) => ({
    ...(await (typeOrmConfig.useFactory as (config: ConfigService) => TypeOrmModuleOptions | Promise<TypeOrmModuleOptions>)(config)),
    entities: [join(__dirname, '..', '**', '*.entity{.ts,.js}')],
  }),
};

/**
 * The module graph of the separate MQTT worker process (decision D7): the same configuration, database connection and reading-source core the API uses — and
 * nothing else. No controllers are mounted (it is an application context, not an HTTP server), no scheduler is registered, and `worker-env` has already forced the
 * schema synchronisation and migrations off, so the worker only ever reads sources and writes readings.
 */
@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true, envFilePath: resolveEnvFilePath(), validate: validateEnv }),
    EventEmitterModule.forRoot(),
    TypeOrmModule.forRootAsync(workerTypeOrm),
    AuditModule,
    TaskRunLogModule,
    RedisModule,
    ReadingSourceCoreModule,
  ],
})
export class ReadingWorkerModule {}
