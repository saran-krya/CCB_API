import { NestExpressApplication } from '@nestjs/platform-express';
import helmet from 'helmet';
import {
  resolveAppEnvironment,
  resolveCorsOrigins,
  resolveSwaggerEnabled,
  resolveTrustProxy,
} from '../../config/runtime-config';
import { APP_ENVIRONMENT } from '../constants/env.constants';
import { ACTIVE_CONTEXT_HEADER_NAME } from './route-scope';


export const ALLOWED_REQUEST_HEADERS = ['Authorization', 'Content-Type', 'Accept', 'X-Device-Id', 'X-CCB-Client', ACTIVE_CONTEXT_HEADER_NAME];


export function configureHttpSecurity(app: NestExpressApplication, env: Record<string, string | undefined>): void {
  const appEnv = resolveAppEnvironment(env.NODE_ENV);

  app.disable('x-powered-by');
  app.set('trust proxy', resolveTrustProxy(env));

  app.use(
    helmet({
      contentSecurityPolicy: resolveSwaggerEnabled(env)
        ? false
        : { directives: { defaultSrc: ["'none'"], baseUri: ["'none'"], formAction: ["'none'"], frameAncestors: ["'none'"] } },
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      hsts: appEnv === APP_ENVIRONMENT.PRODUCTION ? { maxAge: 15_552_000, includeSubDomains: true } : false,
      referrerPolicy: { policy: 'no-referrer' },
    }),
  );

  const allowedOrigins = new Set(resolveCorsOrigins(env));
  app.enableCors({
    origin: (origin, callback) => callback(null, !origin || allowedOrigins.has(origin)),
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ALLOWED_REQUEST_HEADERS,
    exposedHeaders: ['Retry-After'],
    maxAge: 600,
  });
}
