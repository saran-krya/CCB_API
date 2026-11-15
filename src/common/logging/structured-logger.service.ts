import { Injectable, LoggerService, LogLevel } from '@nestjs/common';
import { APP_ENVIRONMENT } from '../constants/env.constants';
import { resolveAppEnvironment } from '../../config/runtime-config';
import { RequestContextService } from '../context/request-context';

/** Matches Node/V8's own stack-trace shape ("<message>\n    at ..."), the same heuristic Nest's own
 *  ConsoleLogger uses (`isStackFormat`, node_modules/@nestjs/common/services/console-logger.service.js) to
 *  tell a stack-trace string apart from an ordinary second log argument. */
const STACK_TRACE_PATTERN = /^(.)+\n\s+at .+:\d+:\d+/;

export interface StructuredLogLine {
  /** ISO-8601, always UTC (`Date.prototype.toISOString`). */
  timestamp: string;
  level: LogLevel;
  /** The calling class's name, e.g. `new Logger(MyService.name)` — omitted for the rare call with no context. */
  context?: string;
  message: string;
  /** `RequestContextService.get()?.requestId` at the moment this line was written — the same id the client
   *  received on `X-Request-Id` for the request that was active, when one was. Omitted outside of a request
   *  (bootstrap, a `@Cron` scheduler, a script, a unit test) — never a failure. */
  requestId?: string;
  /** An `Error`'s stack trace, when the call carried one (an `Error` instance, or a string that already looks
   *  like one) — kept separate from `message` so `message` always stays exactly the text the call site wrote. */
  stack?: string;
}

/**
 * Drop-in render target for `app.useLogger(...)` (main.ts) — NOT a rewrite of every `this.logger.log(...)`
 * call site across the codebase. Every existing `new Logger(ClassName.name)` instance keeps calling
 * `.log/.error/.warn/.debug/.verbose` exactly as it already does today; Nest's own `Logger` class
 * (node_modules/@nestjs/common/services/logger.service.js) forwards each of those calls to whatever instance
 * `app.useLogger()` installed, appending the calling class's name as the LAST argument (its "context") and,
 * for `.error()`, threading a caught error/stack through as the argument just before that. This class is only
 * that render target: it changes HOW a log line is rendered (one JSON object instead of one coloured
 * plain-text line), never WHAT gets logged or from which call site.
 *
 * Request id correlation: reads `RequestContextService.get()?.requestId` (populated by that service's own
 * `middleware()` — see request-context.ts) so every line written while a request is in flight carries the
 * same id the client received on the `X-Request-Id` response header. A security investigation or a support
 * ticket can grep every log line for one id and get exactly the lines that request produced, and cross
 * reference `audit_logs.request_id` / `task_run_logs.request_id` (see the Phase 6 migration) the same way.
 * Outside of a request (bootstrap, a `@Cron` scheduler, a script, a unit test) it is simply omitted.
 *
 * JSON vs. pretty-printed — env-driven, reusing this codebase's one existing dev/prod convention
 * (`resolveAppEnvironment`, src/config/runtime-config.ts — already how `resolveDatabaseBehaviour`'s DB query
 * logging and `resolveSwaggerEnabled` each tell a local developer machine apart from everything else): a
 * single human-readable line on `NODE_ENV=development`, one JSON object per line everywhere else (a real
 * `production`/`uat`/`staging` environment, AND `NODE_ENV=test`/`npx jest`, same "fail safe — anything not
 * explicitly development is treated the stricter way" reasoning `resolveAppEnvironment`'s own doc comment
 * states). JSON is what a production log aggregator (CloudWatch, ELK, Datadog, `journalctl -o json`, a grep
 * for `"requestId":"<id>"`) wants and is exactly what is unreadable scrolling past in a developer's own
 * terminal — which is what every other setting this convention already governs optimises for too.
 */
@Injectable()
export class StructuredLoggerService implements LoggerService {
  private readonly pretty: boolean;

  constructor(
    private readonly requestContext: RequestContextService,
    env: Record<string, string | undefined>,
  ) {
    this.pretty = resolveAppEnvironment(env.NODE_ENV) === APP_ENVIRONMENT.DEVELOPMENT;
  }

  log(message: unknown, ...optionalParams: unknown[]): void {
    this.write('log', message, optionalParams);
  }

  error(message: unknown, ...optionalParams: unknown[]): void {
    this.write('error', message, optionalParams);
  }

  warn(message: unknown, ...optionalParams: unknown[]): void {
    this.write('warn', message, optionalParams);
  }

  debug(message: unknown, ...optionalParams: unknown[]): void {
    this.write('debug', message, optionalParams);
  }

  verbose(message: unknown, ...optionalParams: unknown[]): void {
    this.write('verbose', message, optionalParams);
  }

  fatal(message: unknown, ...optionalParams: unknown[]): void {
    this.write('fatal', message, optionalParams);
  }

  private write(level: LogLevel, message: unknown, optionalParams: unknown[]): void {
    const { context, stack, extra } = this.parseOptionalParams(optionalParams);
    const line: StructuredLogLine = {
      timestamp: new Date().toISOString(),
      level,
      message: this.renderMessage(message, extra),
    };
    if (context !== undefined) line.context = context;
    const requestId = this.requestContext.get()?.requestId;
    if (requestId !== undefined) line.requestId = requestId;
    if (stack !== undefined) line.stack = stack;

    const rendered = this.pretty ? this.renderPretty(line) : this.safeStringify(line);
    const stream = level === 'error' || level === 'fatal' ? process.stderr : process.stdout;
    stream.write(`${rendered}\n`);
  }

  /** Splits Nest's `...optionalParams` into the trailing `context` string (present on virtually every call
   *  site in this codebase, since all of them use `new Logger(ClassName.name)`), an `Error`/stack-trace
   *  argument when `.error()` carried one, and anything left over (rare — folded into the message text
   *  rather than silently dropped). */
  private parseOptionalParams(optionalParams: unknown[]): { context?: string; stack?: string; extra: unknown[] } {
    const params = [...optionalParams];
    let context: string | undefined;
    if (params.length > 0 && typeof params[params.length - 1] === 'string') {
      context = params.pop() as string;
    }

    let stack: string | undefined;
    const extra: unknown[] = [];
    for (const param of params) {
      if (param instanceof Error) {
        stack = stack ?? param.stack;
        extra.push(param.message);
      } else if (typeof param === 'string' && STACK_TRACE_PATTERN.test(param)) {
        stack = stack ?? param;
      } else {
        extra.push(param);
      }
    }

    return { context, stack, extra };
  }

  private renderMessage(message: unknown, extra: unknown[]): string {
    const primary = this.stringifyOne(message);
    if (extra.length === 0) return primary;
    return [primary, ...extra.map((item) => this.stringifyOne(item))].join(' ');
  }

  private stringifyOne(value: unknown): string {
    if (typeof value === 'string') return value;
    if (value instanceof Error) return value.message;
    try {
      return JSON.stringify(value) ?? String(value);
    } catch {
      return String(value);
    }
  }

  private safeStringify(line: StructuredLogLine): string {
    try {
      return JSON.stringify(line);
    } catch {
      // A circular or otherwise unserializable value made it into `message`/`stack` despite stringifyOne's
      // own try/catch (e.g. a pathological toString()) — never let a logging call throw.
      return JSON.stringify({ timestamp: line.timestamp, level: line.level, message: '[unserializable log line]' });
    }
  }

  private renderPretty(line: StructuredLogLine): string {
    const level = line.level.toUpperCase().padStart(7, ' ');
    const context = line.context ? `[${line.context}] ` : '';
    const requestId = line.requestId ? ` (requestId=${line.requestId})` : '';
    const stack = line.stack ? `\n${line.stack}` : '';
    return `${line.timestamp} ${level} ${context}${line.message}${requestId}${stack}`;
  }
}
