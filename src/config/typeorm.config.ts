import { Logger } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { TypeOrmModuleAsyncOptions } from '@nestjs/typeorm';
import { basename } from 'path';
import { readEnvFileValues, resolveEnvFilePath } from './env-file';
import { describeDatabaseBehaviour, resolveDatabaseBehaviour } from './runtime-config';
import { ENV_KEY } from '../common/constants/env.constants';
import { DEFAULT_DB_PORT } from '../common/constants/database.constants';

const logger = new Logger('Database');

export const typeOrmConfig: TypeOrmModuleAsyncOptions = {
  imports: [ConfigModule],
  inject: [ConfigService],
  useFactory: (config: ConfigService) => {
    // Schema auto-sync and SQL logging are developer-machine conveniences only — see
    // resolveDatabaseBehaviour for the exact rules (and why enabling sync elsewhere is a startup error).
    const effective = {
      NODE_ENV: config.get<string>('NODE_ENV'),
      DB_SYNCHRONIZE: config.get<string>('DB_SYNCHRONIZE'),
      DB_LOGGING: config.get<string>('DB_LOGGING'),
      DB_MIGRATIONS_RUN: config.get<string>('DB_MIGRATIONS_RUN'),
    };
    const behaviour = resolveDatabaseBehaviour(effective);
    const { synchronize, logging, migrationsRun } = behaviour;

    // State what THIS process resolved and where each value came from (env file vs process environment), so a schema-sync
    // crash is never a guess about which value was loaded. Non-secret settings only.
    const envFile = resolveEnvFilePath();
    const report = describeDatabaseBehaviour(
      { ...effective, DB_HOST: config.get<string>('DB_HOST'), DB_DATABASE: config.get<string>('DB_DATABASE') },
      readEnvFileValues(envFile),
      basename(envFile),
      behaviour,
    );
    logger.log(report.summary);
    report.warnings.forEach((warning) => logger.warn(warning));
    return {
      type: 'mysql' as const,
      host: config.get<string>('DB_HOST'),
      port: config.get<number>('DB_PORT', DEFAULT_DB_PORT),
      username: config.get<string>('DB_USERNAME'),
      password: config.get<string>(ENV_KEY.DB_PASSWORD),
      database: config.get<string>('DB_DATABASE'),
      autoLoadEntities: true,
      synchronize,
      migrations: [__dirname + '/../migrations/*{.ts,.js}'],
      migrationsRun,
      logging,
      charset: 'utf8mb4',
    };
  },
};
