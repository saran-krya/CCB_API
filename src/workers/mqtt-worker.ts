import './worker-env'; // FIRST: forces schema synchronisation and migrations off for this process
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { ReadingSourceStreamWorker } from '../modules/reading-source/reading-source-stream-worker.service';
import { ReadingWorkerModule } from './reading-worker.module';

/**
 * The separate MQTT worker process (decision D7). MQTT subscriptions are long-lived connections that must survive API restarts and deployments of the web
 * tier, so they never run inside the HTTP API: this process holds them, one session per enabled MQTT source, through the same adapter contract and pipeline as every
 * other source.
 *
 *   development:  npm run start:worker:mqtt:dev      production:  npm run start:worker:mqtt
 *
 * One worker is normal; more can run (a per-source database lock keeps two of them from subscribing the same source). SIGTERM / SIGINT close every session in order.
 */
async function main(): Promise<void> {
  const logger = new Logger('MqttWorker');
  const app = await NestFactory.createApplicationContext(ReadingWorkerModule);
  app.enableShutdownHooks();
  app.get(ReadingSourceStreamWorker).start();
  logger.log(`MQTT worker running (pid ${process.pid}). Stop it with Ctrl+C / SIGTERM.`);
}

main().catch((err: unknown) => {
  new Logger('MqttWorker').error(`The MQTT worker could not start: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
  process.exit(1);
});
