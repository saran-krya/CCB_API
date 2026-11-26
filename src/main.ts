import { Logger, RequestMethod, ValidationPipe, VersioningType } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NestFactory } from '@nestjs/core';
import { NestExpressApplication } from '@nestjs/platform-express';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { AppModule } from './app.module';
import { AccessDeniedAuditService } from './common/security/access-denied-audit';
import { configureHttpSecurity } from './common/security/configure-http-security';
import { createProxyHeaderWarning } from './common/security/proxy-warning';
import { RequestContextService } from './common/context/request-context';
import { StructuredLoggerService } from './common/logging/structured-logger.service';
import { GlobalExceptionFilter } from './common/filters/global-exception.filter';
import { ResponseInterceptor } from './common/interceptors/response.interceptor';
import { HttpMetricsMiddleware } from './metrics/http-metrics.middleware';
import { judgeNodeRuntime } from './config/node-support';
import { resolveAppEnvironment, resolveSwaggerEnabled } from './config/runtime-config';
import { APP_ENVIRONMENT } from './common/constants/env.constants';
import { INGEST_ROUTE, readingIngestBodyReader } from './modules/reading-source/reading-ingest-body';
import { ReadingPushService } from './modules/reading-source/reading-push.service';

async function bootstrap() {
  const logger = new Logger('Bootstrap');

  // The runtime comes first: running on a Node.js past its end of life is said at every start (and refused with ENFORCE_SUPPORTED_NODE=true) before
  // anything is initialised. See src/config/node-support.ts and docs/OPERATIONS.md ("Node.js").
  const runtime = judgeNodeRuntime(process.version, new Date().toISOString().slice(0, 10), process.env);
  if (runtime.message) (runtime.refuse ? logger.error : logger.warn).call(logger, runtime.message);
  if (runtime.refuse) process.exit(1);

  // rawBody: true -- purely additive (every existing route is unaffected and never reads it); Phase 2's
  // webhook signature verification (src/modules/integration/sync/sync-webhook.controller.ts) needs the
  // EXACT bytes a delivery was signed over, which a JSON-parsed-then-re-serialized body can silently differ
  // from (whitespace, key order).
  const app = await NestFactory.create<NestExpressApplication>(AppModule, { rawBody: true });
  const config = app.get(ConfigService);
  const apiPrefix = config.get<string>('API_PREFIX', 'api');

  // Every `new Logger(ClassName.name)` call site in this codebase (there are many; none were touched —
  // see the service's own doc comment) is rendered by this one instance from here on: one JSON object per
  // line in a real/production environment, a single readable line on a local developer machine
  // (NODE_ENV=development). Resolved from Nest's DI container the same way RequestContextService/
  // AccessDeniedAuditService are below — RequestContextService is what lets it attach the active request's
  // `X-Request-Id` to every line written while that request is in flight. Installed as early as practical
  // (right after the app/ConfigService exist) so the rest of bootstrap — Swagger's production warning, the
  // proxy-header warning, Nest's own "routes mapped"/"application successfully started" lines — is
  // structured too; anything logged before this line (NestFactory.create's own module-initialisation logs,
  // and the Node-runtime check at the top of this function, which runs before any app exists at all) is
  // necessarily still plain text — there is no app, and so no DI container, for a custom logger to come from
  // any earlier than this.
  app.useLogger(new StructuredLoggerService(app.get(RequestContextService), process.env));

  // Liveness / readiness (HealthController) and /metrics (MetricsController) live outside the API prefix and its version, so a load balancer, uptime
  // monitor or Prometheus-compatible scraper is configured once, independent of the API's own version.
  app.setGlobalPrefix(apiPrefix, {
    exclude: [
      { path: 'health/live', method: RequestMethod.GET },
      { path: 'health/ready', method: RequestMethod.GET },
      { path: 'metrics', method: RequestMethod.GET },
    ],
  });
  app.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
  // SIGTERM / SIGINT close the application in order — readiness flips to 503 first (HealthService), then the HTTP server stops accepting, scheduled jobs
  // stop, and the database pool and Redis connection are closed (OnModuleDestroy). Without this a restart dropped in-flight requests and left sockets open.
  app.enableShutdownHooks();
  // The very first middleware in the chain, so ccb_http_request_duration_seconds (Phase 6, "metrics") covers as much of the
  // request's real processing time as this application controls — before security headers, body parsing or anything else.
  app.use(app.get(HttpMetricsMiddleware).middleware());
  // ConfigModule has already loaded the selected env file into process.env by the time the app exists.
  configureHttpSecurity(app, process.env);
  app.use(createProxyHeaderWarning(process.env, (message) => logger.warn(message)));
  // Makes this request's client IP/user-agent available ambiently to AuditService/SecurityEventService
  // wherever they are called from (RequestContextService's own doc comment). Resolved from Nest's DI
  // container the same way AccessDeniedAuditService is below, and mounted EARLY — before the validation
  // pipe, filters and interceptors — so the whole rest of the request's processing (every controller,
  // service and the AccessDeniedAuditService middleware further down, whose res.on('finish') listener
  // must be registered while this context is active to see it) runs inside its async context.
  app.use(app.get(RequestContextService).middleware());
  // The public meter-reading webhook needs its body as the exact RAW bytes (the signature is an HMAC over them) and at the size a batch of readings really is:
  // this reader is mounted on that one path BEFORE the application's JSON parser (which would refuse anything over 100 KB and keeps raw bytes only for JSON).
  // Every other route keeps the parser and limits it had. Before the sender has proved itself the reader buffers only what the named source allows, and only
  // for a source that exists. See src/modules/reading-source/reading-ingest-body.ts.
  app.use(`/${apiPrefix}/v1/${INGEST_ROUTE}`, readingIngestBodyReader({ limitFor: (code) => app.get(ReadingPushService, { strict: false }).bodyLimitFor(code) }));
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      forbidNonWhitelisted: true,
      transform: true,
      transformOptions: { enableImplicitConversion: true },
    }),
  );
  app.useGlobalFilters(new GlobalExceptionFilter());
  app.useGlobalInterceptors(
    new ResponseInterceptor(),
  );
  // Writes `security` / ACCESS_DENIED audit rows for a signed-in staff request refused with 403 (see the service's own
  // doc comment). Resolved from Nest's DI container (AuditModule is @Global) so it gets a real SecurityEventService,
  // then mounted as plain Express middleware — after the filters/interceptors above, so it only ever reads a response
  // that is already final and never changes it.
  app.use(app.get(AccessDeniedAuditService).middleware());

  // Swagger UI and /docs-json describe every route, so they exist only where they are wanted: on by
  // default for a developer machine, off everywhere else unless SWAGGER_ENABLED=true is set explicitly.
  if (resolveSwaggerEnabled(process.env)) {
    const swaggerConfig = new DocumentBuilder()
      .setTitle('HVAC/BTU Metering Platform API')
      .setDescription('Enterprise backend APIs for Dubai apartment HVAC and BTU metering operations.')
      .setVersion('1.0')
      .addBearerAuth()
      .build();

    const document = SwaggerModule.createDocument(app, swaggerConfig);
    SwaggerModule.setup(`${apiPrefix}/docs`, app, document, {
      swaggerOptions: { persistAuthorization: true },
    });
    if (resolveAppEnvironment(process.env.NODE_ENV) === APP_ENVIRONMENT.PRODUCTION) {
      logger.warn('Swagger UI is enabled (SWAGGER_ENABLED=true) in a production-like environment — it exposes the full API surface.');
    }
  }

  await app.listen(config.get<number>('PORT', 4000));
}

void bootstrap();
