import { Injectable } from '@nestjs/common';
import { safeFetchBytes } from '../../../common/utils/connection-test.util';
import { parseRetryAfter } from '../../integration/adapters/external-fetch.error';
import { instantToZonedDate } from '../../reading-ingestion/mapping/date-parser';
import { MappingConfig } from '../../reading-ingestion/mapping/mapping.types';
import { parseJson } from '../../reading-ingestion/mapping/payload-parser';
import { getFirstByPath, isValidPath, parsePath } from '../../reading-ingestion/mapping/safe-path';
import { ADAPTER_KEYS } from '../../reading-ingestion/reading-source.constants';
import {
  AdapterDescriptor,
  AdapterError,
  BatchHandler,
  classifyNetworkError,
  ConfigIssue,
  ConnectionTestResult,
  PollResult,
  ReadingSourceAdapter,
  requireText,
  SourceContext,
} from './reading-source-adapter.interface';

const TEMPLATE_VARIABLES = ['today', 'yesterday', 'since', 'cursor', 'page', 'offset', 'pageSize'] as const;
/** A header / query-parameter NAME that carries a credential (authorization, api key, token, secret, password, signature …). */
const CREDENTIAL_NAME = /^(authori[sz]ation|proxy-authori[sz]ation|cookie|set-cookie)$|(api[-_ ]?key|apikey|access[-_ ]?key|token|secret|passw(or)?d|passwd|pwd|credential|signature|auth)/i;
const AUTH_TYPES = ['none', 'api_key', 'bearer', 'basic', 'oauth2_client_credentials'] as const;
const PAGINATION_TYPES = ['none', 'cursor', 'page', 'offset'] as const;
/** What the form calls each authentication method (the values stay the identifiers the adapter reads). */
const AUTH_TYPE_LABEL: Record<(typeof AUTH_TYPES)[number], string> = {
  none: 'None',
  api_key: 'API key',
  bearer: 'Bearer token',
  basic: 'Username and password',
  oauth2_client_credentials: 'OAuth 2.0 (client credentials)',
};
const SINCE_FORMAT_LABEL: Record<(typeof SINCE_FORMATS)[number], string> = { iso: 'ISO 8601 date and time', epoch_s: 'Unix time in seconds', epoch_ms: 'Unix time in milliseconds', date: 'Date only (YYYY-MM-DD)' };
const SINCE_FORMATS = ['iso', 'epoch_s', 'epoch_ms', 'date'] as const;

interface Pagination {
  type: (typeof PAGINATION_TYPES)[number];
  pageSize?: number;
  pageSizeParam?: string;
  cursorParam?: string;
  nextCursorPath?: string;
  pageParam?: string;
  startPage?: number;
  offsetParam?: string;
  hasMorePath?: string;
  maxPages?: number;
}

const asObject = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const pagination = (config: Record<string, unknown>): Pagination => ({ type: 'none', ...(asObject(config.pagination) as Partial<Pagination>) });

function templateNames(text: string): string[] {
  return [...text.matchAll(/\{\{\s*([A-Za-z]+)\s*\}\}/g)].map((m) => m[1]);
}

function render(text: string, vars: Partial<Record<(typeof TEMPLATE_VARIABLES)[number], string>>): string {
  return text.replace(/\{\{\s*([A-Za-z]+)\s*\}\}/g, (_m, name: (typeof TEMPLATE_VARIABLES)[number]) => vars[name] ?? '');
}

function formatSince(instant: Date, format: (typeof SINCE_FORMATS)[number], timezone: string): string {
  if (format === 'epoch_s') return String(Math.floor(instant.getTime() / 1000));
  if (format === 'epoch_ms') return String(instant.getTime());
  if (format === 'date') return instantToZonedDate(instant, timezone);
  return instant.toISOString();
}

/**
 * Pulls readings from an HTTP(S) API that CCB is configured against. Everything about the API is configuration — URL, method, query / body templates, static
 * headers, authentication (none / API key / bearer / basic / OAuth2 client credentials), pagination (none / cursor / page / offset) and incremental fetch from
 * a checkpoint — and the payload is mapped by the source's own mapping (JSON, XML or CSV), so this is a CONFIGURABLE client, not an integration with any vendor:
 * it speaks no vendor's API shape of its own. Every request goes through the SSRF guard (a private / LAN host only via the source's allowlist), is never
 * redirected, and is size- and time-limited. The bytes of every page are handed over as one raw batch.
 */
@Injectable()
export class RestPullAdapter implements ReadingSourceAdapter {
  readonly key = ADAPTER_KEYS.REST_PULL;
  readonly mode = 'pull' as const;

  describe(): AdapterDescriptor {
    return {
      key: this.key,
      label: 'REST API (pull)',
      description: 'Calls an HTTP(S) API on a schedule and maps its response (JSON, XML or CSV) to readings. Configure the URL, authentication, pagination and the mapping — nothing is assumed about the provider.',
      mode: this.mode,
      supportedFormats: ['json', 'xml', 'csv'],
      configFields: [
        { name: 'baseUrl', connection: true, label: 'URL', type: 'text', required: true, placeholder: 'https://api.example.com/v1/readings' },
        { name: 'method', advanced: true, connection: true, label: 'Method', type: 'select', default: 'GET', options: [{ value: 'GET', label: 'GET' }, { value: 'POST', label: 'POST' }] },
        { name: 'queryParams', advanced: true, connection: true, label: 'Query parameters', type: 'json', help: 'Name → value. Values may use {{today}} {{yesterday}} {{since}} {{cursor}} {{page}} {{offset}} {{pageSize}}.' },
        { name: 'requestBody', advanced: true, showWhen: { field: 'method', equals: 'POST' }, connection: true, label: 'Request body (POST)', type: 'textarea', help: 'Text sent as the body (same templates).' },
        { name: 'headers', advanced: true, connection: true, label: 'Static headers', type: 'json', help: 'Name → value. Secrets belong in the authentication, not here.' },
        { name: 'pagination', advanced: true, label: 'Pagination', type: 'json', help: '{ "type": "none|cursor|page|offset", pageSize, pageSizeParam, cursorParam, nextCursorPath, pageParam, startPage, offsetParam, hasMorePath, maxPages }' },
        { name: 'sinceParam', advanced: true, label: 'Incremental: query parameter for "changed since"', type: 'text', help: 'When set, each run asks only for what changed since the last successful run (minus the overlap).' },
        { name: 'sinceFormat', advanced: true, showWhen: { field: 'sinceParam', filled: true }, label: 'Incremental: timestamp format', type: 'select', default: 'iso', options: SINCE_FORMATS.map((f) => ({ value: f, label: SINCE_FORMAT_LABEL[f] })) },
        { name: 'overlapMinutes', advanced: true, showWhen: { field: 'sinceParam', filled: true }, label: 'Incremental overlap (minutes)', type: 'number', default: 60 },
        { name: 'timeoutSeconds', advanced: true, label: 'Timeout (seconds)', type: 'number', default: 30 },
        { name: 'maxResponseMB', advanced: true, label: 'Largest response (MB)', type: 'number', default: 20 },
      ],
      secretFields: [
        { name: 'authType', label: 'Authentication', type: 'select', required: true, default: 'none', options: AUTH_TYPES.map((a) => ({ value: a, label: AUTH_TYPE_LABEL[a] })) },
        { name: 'apiKey', required: true, showWhen: { field: 'authType', equals: 'api_key' }, label: 'API key', type: 'text' },
        { name: 'apiKeyHeader', showWhen: { field: 'authType', equals: 'api_key' }, label: 'API key header', type: 'text', default: 'X-API-Key' },
        { name: 'apiKeyQueryParam', advanced: true, showWhen: { field: 'authType', equals: 'api_key' }, label: 'API key query parameter (instead of a header)', type: 'text' },
        { name: 'bearerToken', required: true, showWhen: { field: 'authType', equals: 'bearer' }, label: 'Bearer token', type: 'text' },
        { name: 'basicUsername', required: true, showWhen: { field: 'authType', equals: 'basic' }, label: 'Username', type: 'text' },
        { name: 'basicPassword', showWhen: { field: 'authType', equals: 'basic' }, label: 'Password', type: 'text' },
        { name: 'oauthTokenUrl', required: true, showWhen: { field: 'authType', equals: 'oauth2_client_credentials' }, label: 'OAuth token URL', type: 'text' },
        { name: 'clientId', required: true, showWhen: { field: 'authType', equals: 'oauth2_client_credentials' }, label: 'OAuth client id', type: 'text' },
        { name: 'clientSecret', required: true, showWhen: { field: 'authType', equals: 'oauth2_client_credentials' }, label: 'OAuth client secret', type: 'text' },
        { name: 'scope', advanced: true, showWhen: { field: 'authType', equals: 'oauth2_client_credentials' }, label: 'OAuth scope', type: 'text' },
      ],
      capabilities: { checkpoint: true, acknowledge: false, expectedDeliveries: true, testConnection: true },
      usesNetwork: true,
    };
  }

  validateConfig(config: Record<string, unknown>, auth: Record<string, unknown>, mapping?: MappingConfig | null): ConfigIssue[] {
    const issues: ConfigIssue[] = [];
    const baseUrl = requireText(config, 'baseUrl', issues, 'The URL');
    if (baseUrl) {
      try {
        const u = new URL(baseUrl.replace(/\{\{[^}]*\}\}/g, 'x'));
        if (u.protocol !== 'http:' && u.protocol !== 'https:') issues.push({ path: 'baseUrl', message: 'Only http:// and https:// URLs are supported.' });
        if (u.username || u.password) issues.push({ path: 'baseUrl', message: 'Put credentials in the authentication, not in the URL.' });
      } catch {
        issues.push({ path: 'baseUrl', message: 'The URL is not valid.' });
      }
    }
    if (config.method !== undefined && !['GET', 'POST'].includes(String(config.method))) issues.push({ path: 'method', message: 'The method must be GET or POST.' });
    for (const key of ['queryParams', 'headers'] as const) {
      const value = config[key];
      if (value === undefined) continue;
      if (typeof value !== 'object' || value === null || Array.isArray(value) || Object.values(value).some((v) => typeof v !== 'string')) issues.push({ path: key, message: `${key} must be an object of text values.` });
    }
    // `headers` and `queryParams` are stored and shown as plain configuration. A name that carries a credential is refused: it belongs in the encrypted authentication.
    for (const key of ['queryParams', 'headers'] as const) {
      const name = Object.keys(asObject(config[key])).find((n) => CREDENTIAL_NAME.test(n));
      if (name) issues.push({ path: key, message: `"${name}" looks like a credential. Put it in the authentication (API key, bearer token or basic), which is stored encrypted — this field is stored and shown as plain text.` });
    }
    for (const text of [...Object.values(asObject(config.queryParams)), String(config.requestBody ?? '')].filter((t): t is string => typeof t === 'string')) {
      const unknown = templateNames(text).find((n) => !(TEMPLATE_VARIABLES as readonly string[]).includes(n));
      if (unknown) issues.push({ path: 'queryParams', message: `{{${unknown}}} is not a known template variable (${TEMPLATE_VARIABLES.join(', ')}).` });
    }
    const p = pagination(config);
    if (!(PAGINATION_TYPES as readonly string[]).includes(p.type)) issues.push({ path: 'pagination.type', message: `Pagination must be one of ${PAGINATION_TYPES.join(', ')}.` });
    if (p.maxPages !== undefined && (!Number.isInteger(p.maxPages) || p.maxPages < 1 || p.maxPages > 500)) issues.push({ path: 'pagination.maxPages', message: 'maxPages must be 1-500.' });
    if (p.pageSize !== undefined && (!Number.isInteger(p.pageSize) || p.pageSize < 1 || p.pageSize > 100_000)) issues.push({ path: 'pagination.pageSize', message: 'pageSize must be 1-100000.' });
    if (p.type === 'cursor' && (!p.cursorParam || !p.nextCursorPath)) issues.push({ path: 'pagination', message: 'Cursor pagination needs "cursorParam" and "nextCursorPath".' });
    if (p.type === 'page' && !p.pageParam) issues.push({ path: 'pagination', message: 'Page pagination needs "pageParam".' });
    if (p.type === 'offset' && !p.offsetParam) issues.push({ path: 'pagination', message: 'Offset pagination needs "offsetParam".' });
    if ((p.type === 'page' || p.type === 'offset') && !p.hasMorePath && !p.pageSize) issues.push({ path: 'pagination', message: 'Page / offset pagination needs "hasMorePath" or a "pageSize" (a full page means there may be more).' });
    for (const path of [p.nextCursorPath, p.hasMorePath].filter((x): x is string => !!x)) if (!isValidPath(path)) issues.push({ path: 'pagination', message: `"${path}" is not a valid path.` });
    if (p.type !== 'none' && mapping && mapping.format !== 'json') issues.push({ path: 'pagination', message: 'Pagination reads the next page from the JSON response: use pagination "none" for an XML or CSV response.' });
    if (config.sinceParam !== undefined && (typeof config.sinceParam !== 'string' || !config.sinceParam.trim())) issues.push({ path: 'sinceParam', message: 'The incremental parameter name must be text.' });
    if (config.sinceFormat !== undefined && !(SINCE_FORMATS as readonly string[]).includes(String(config.sinceFormat))) issues.push({ path: 'sinceFormat', message: `The timestamp format must be one of ${SINCE_FORMATS.join(', ')}.` });
    for (const [key, max] of [['timeoutSeconds', 300], ['maxResponseMB', 100], ['overlapMinutes', 10_080]] as const) {
      const v = config[key];
      if (v !== undefined && (typeof v !== 'number' || !(v > 0) || v > max)) issues.push({ path: key, message: `${key} must be a number from 1 to ${max}.` });
    }

    const authType = String(auth.authType ?? 'none');
    if (!(AUTH_TYPES as readonly string[]).includes(authType)) issues.push({ path: 'auth.authType', message: `Authentication must be one of ${AUTH_TYPES.join(', ')}.` });
    if (authType === 'api_key' && !auth.apiKey) issues.push({ path: 'auth.apiKey', message: 'An API key is required.' });
    if (authType === 'bearer' && !auth.bearerToken) issues.push({ path: 'auth.bearerToken', message: 'A bearer token is required.' });
    if (authType === 'basic' && !auth.basicUsername) issues.push({ path: 'auth.basicUsername', message: 'A username is required.' });
    if (authType === 'oauth2_client_credentials' && (!auth.oauthTokenUrl || !auth.clientId || !auth.clientSecret)) issues.push({ path: 'auth', message: 'OAuth needs the token URL, client id and client secret.' });
    return issues;
  }

  private async accessToken(ctx: SourceContext, timeoutMs: number): Promise<string> {
    const form = new URLSearchParams({ grant_type: 'client_credentials', client_id: String(ctx.auth.clientId), client_secret: String(ctx.auth.clientSecret) });
    if (ctx.auth.scope) form.set('scope', String(ctx.auth.scope));
    let res;
    try {
      res = await safeFetchBytes(String(ctx.auth.oauthTokenUrl), {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: Buffer.from(form.toString()),
        timeoutMs,
        maxBytes: 1024 * 1024,
        allowlist: ctx.allowlist,
      });
    } catch (err) {
      throw classifyNetworkError(err, 'OAuth token request');
    }
    if (res.status === 400 || res.status === 401 || res.status === 403) throw new AdapterError('auth', 'The OAuth server refused the client credentials.');
    if (!res.ok) throw new AdapterError(res.status >= 500 || res.status === 429 ? 'transient' : 'permanent', `The OAuth server answered HTTP ${res.status}.`);
    try {
      const token = (JSON.parse(res.body.toString('utf8')) as { access_token?: unknown }).access_token;
      if (typeof token !== 'string' || !token) throw new Error('no access_token');
      return token;
    } catch {
      throw new AdapterError('permanent', 'The OAuth server did not return an access token.');
    }
  }

  private async headersAndQuery(ctx: SourceContext, timeoutMs: number): Promise<{ headers: Record<string, string>; queryAuth: Record<string, string> }> {
    const headers: Record<string, string> = { accept: '*/*', ...(asObject(ctx.config.headers) as Record<string, string>) };
    const queryAuth: Record<string, string> = {};
    switch (String(ctx.auth.authType ?? 'none')) {
      case 'api_key':
        if (ctx.auth.apiKeyQueryParam) queryAuth[String(ctx.auth.apiKeyQueryParam)] = String(ctx.auth.apiKey);
        else headers[String(ctx.auth.apiKeyHeader || 'X-API-Key')] = String(ctx.auth.apiKey);
        break;
      case 'bearer':
        headers.Authorization = `Bearer ${String(ctx.auth.bearerToken)}`;
        break;
      case 'basic':
        headers.Authorization = `Basic ${Buffer.from(`${String(ctx.auth.basicUsername)}:${String(ctx.auth.basicPassword ?? '')}`).toString('base64')}`;
        break;
      case 'oauth2_client_credentials':
        headers.Authorization = `Bearer ${await this.accessToken(ctx, timeoutMs)}`;
        break;
      default:
        break;
    }
    return { headers, queryAuth };
  }

  private buildUrl(ctx: SourceContext, vars: Parameters<typeof render>[1], extra: Record<string, string>): string {
    const url = new URL(render(String(ctx.config.baseUrl), vars));
    for (const [name, template] of Object.entries(asObject(ctx.config.queryParams))) {
      const value = render(String(template), vars);
      if (value !== '') url.searchParams.set(name, value);
    }
    for (const [name, value] of Object.entries(extra)) if (value !== '') url.searchParams.set(name, value);
    return url.toString();
  }

  private limits(ctx: SourceContext) {
    return { timeoutMs: Number(ctx.config.timeoutSeconds ?? 30) * 1000, maxBytes: Number(ctx.config.maxResponseMB ?? 20) * 1024 * 1024 };
  }

  private async request(ctx: SourceContext, url: string, headers: Record<string, string>, vars: Parameters<typeof render>[1]) {
    const { timeoutMs, maxBytes } = this.limits(ctx);
    const method = String(ctx.config.method ?? 'GET') as 'GET' | 'POST';
    const body = method === 'POST' && ctx.config.requestBody ? Buffer.from(render(String(ctx.config.requestBody), vars)) : undefined;
    let res;
    try {
      res = await safeFetchBytes(url, { method, headers: body ? { 'content-type': 'application/json', ...headers } : headers, body, timeoutMs, maxBytes, allowlist: ctx.allowlist });
    } catch (err) {
      throw classifyNetworkError(err, 'The API request');
    }
    if (res.status === 401 || res.status === 403) throw new AdapterError('auth', `The API refused the credentials (HTTP ${res.status}). The source is paused until an administrator tests the connection again.`);
    if (res.status === 408 || res.status === 425 || res.status === 429 || res.status >= 500) {
      // a rate-limited (or briefly unavailable) API says how long to wait: the retry honours it instead of hammering the API on our own schedule
      throw new AdapterError('transient', `The API answered HTTP ${res.status}${res.status === 429 ? ' (it is limiting requests)' : ''}.`, parseRetryAfter(res.headers?.['retry-after'], Date.now()));
    }
    if (res.status >= 300) throw new AdapterError('permanent', res.status < 400 ? `The API redirected (HTTP ${res.status}); redirects are not followed — use the final URL.` : `The API answered HTTP ${res.status}.`);
    return res;
  }

  private baseVars(ctx: SourceContext, sinceText: string): Parameters<typeof render>[1] {
    const now = ctx.now();
    return { today: instantToZonedDate(now, ctx.source.timezone), yesterday: instantToZonedDate(new Date(now.getTime() - 86_400_000), ctx.source.timezone), since: sinceText };
  }

  async testConnection(ctx: SourceContext): Promise<ConnectionTestResult> {
    const started = Date.now();
    const p = pagination(ctx.config);
    const vars = { ...this.baseVars(ctx, ''), pageSize: String(p.pageSize ?? ''), page: String(p.startPage ?? 1), offset: '0', cursor: '' };
    const { headers, queryAuth } = await this.headersAndQuery(ctx, this.limits(ctx).timeoutMs);
    const extra: Record<string, string> = { ...queryAuth };
    if (p.pageSizeParam && p.pageSize) extra[p.pageSizeParam] = String(p.pageSize);
    if (p.type === 'page' && p.pageParam) extra[p.pageParam] = String(p.startPage ?? 1);
    if (p.type === 'offset' && p.offsetParam) extra[p.offsetParam] = '0';
    const res = await this.request(ctx, this.buildUrl(ctx, vars, extra), headers, vars);
    return { ok: true, message: `Reached the API (HTTP ${res.status}, ${res.body.length} bytes). Nothing was ingested.`, latencyMs: Date.now() - started, details: { status: res.status, bytes: res.body.length, contentType: res.headers['content-type'] ?? null } };
  }

  async poll(ctx: SourceContext, handle: BatchHandler): Promise<PollResult> {
    const p = pagination(ctx.config);
    const { timeoutMs } = this.limits(ctx);
    const runStartedAt = ctx.now();
    const skipped: string[] = [];
    const previousSince = typeof ctx.checkpoint?.since === 'string' ? new Date(ctx.checkpoint.since) : null;
    const overlapMs = Number(ctx.config.overlapMinutes ?? 60) * 60_000;
    const sinceParam = typeof ctx.config.sinceParam === 'string' ? ctx.config.sinceParam.trim() : '';
    const sinceText = sinceParam && previousSince && !Number.isNaN(previousSince.getTime()) ? formatSince(new Date(previousSince.getTime() - overlapMs), (ctx.config.sinceFormat as (typeof SINCE_FORMATS)[number]) ?? 'iso', ctx.source.timezone) : '';
    const { headers, queryAuth } = await this.headersAndQuery(ctx, timeoutMs);
    const maxPages = p.type === 'none' ? 1 : (p.maxPages ?? 50);

    let cursor = '';
    let page = p.startPage ?? 1;
    let offset = 0;
    for (let n = 1; n <= maxPages; n++) {
      const vars = { ...this.baseVars(ctx, sinceText), cursor, page: String(page), offset: String(offset), pageSize: String(p.pageSize ?? '') };
      const extra: Record<string, string> = { ...queryAuth };
      if (sinceParam && sinceText) extra[sinceParam] = sinceText;
      if (p.pageSizeParam && p.pageSize) extra[p.pageSizeParam] = String(p.pageSize);
      if (p.type === 'cursor' && p.cursorParam && cursor) extra[p.cursorParam] = cursor;
      if (p.type === 'page' && p.pageParam) extra[p.pageParam] = String(page);
      if (p.type === 'offset' && p.offsetParam) extra[p.offsetParam] = String(offset);

      const res = await this.request(ctx, this.buildUrl(ctx, vars, extra), headers, vars);
      const host = new URL(String(ctx.config.baseUrl).replace(/\{\{[^}]*\}\}/g, 'x')).host;
      await handle({
        batchKey: p.type === 'none' ? `response ${runStartedAt.toISOString()}` : `${p.type} ${p.type === 'cursor' ? cursor || 'first' : p.type === 'page' ? page : offset} ${runStartedAt.toISOString()}`,
        content: res.body,
        contentType: res.headers['content-type'] ?? 'application/octet-stream',
        fileName: null,
        receivedAt: ctx.now(),
        sourceRefs: { transport: 'rest', host, page: String(page), cursor, offset: String(offset) },
      });

      if (p.type === 'none') break;
      // what comes next is read from the JSON response
      let json: unknown;
      try {
        json = JSON.parse(res.body.toString('utf8'));
      } catch {
        throw new AdapterError('permanent', 'The response is not JSON, so the next page cannot be found.');
      }
      let more: boolean;
      if (p.type === 'cursor') {
        const next = getFirstByPath(json, parsePath(p.nextCursorPath as string));
        cursor = next === undefined || next === null ? '' : String(next);
        more = cursor !== '';
      } else {
        let count = 0;
        if (ctx.mapping?.recordsPath || Array.isArray(json)) {
          try {
            count = parseJson(res.body, ctx.mapping?.recordsPath).length;
          } catch {
            count = 0;
          }
        }
        const flag = p.hasMorePath ? getFirstByPath(json, parsePath(p.hasMorePath)) : undefined;
        more = p.hasMorePath ? flag === true || flag === 'true' || flag === 1 : p.pageSize ? count >= p.pageSize : false;
        if (p.type === 'page') page += 1;
        else offset += count;
      }
      if (!more) return { checkpoint: { since: runStartedAt.toISOString() }, skipped };
      if (n === maxPages) skipped.push(`stopped after ${maxPages} pages although the API reports more: raise pagination.maxPages`);
    }
    // an incomplete run (page limit reached) must not advance the checkpoint, or the rest would never be fetched
    return skipped.length > 0 ? { skipped } : { checkpoint: { since: runStartedAt.toISOString() }, skipped };
  }
}
