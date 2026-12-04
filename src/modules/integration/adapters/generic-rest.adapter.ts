import { Injectable } from '@nestjs/common';
import { buildAuthHeaders, safeFetch, SafeResponse, TestConnectionInput } from '../../../common/utils/connection-test.util';
import { FetchPageParams, FetchPageResult, NormalizedExternalRecord, ProviderAdapter } from './provider-adapter.interface';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { effectiveTimeoutMs, withStyleAuthDefaults } from '../provider-profile/connector-settings';
import type { ConnectorSettings } from '../provider-profile/connector-settings';
import type { ProfileEntityDefinition, ProviderProfile } from '../provider-profile/provider-profile.types';
import type { ContractCheck } from '../sync-contract/sync-contract.types';
import { classifyNetworkError, classifyStatus, describeErrorBody, ExternalFetchError, parseRetryAfter, sanitizeExternalMessage } from './external-fetch.error';
import { buildPageRequest, definitionFor, fetchInit, PageRequest } from './profile-request';
import { inspectBody, InspectOptions } from './profile-inspect';
import { parsePage, parseSingleRecord } from './profile-response';

/** How long one page of a synchronization may take (the connection test keeps its own, shorter limit). A source can set its own, 1 to 60 seconds. */
const SYNC_REQUEST_TIMEOUT_MS = 20_000;

/** The credentials a source holds, so a message built from anything the network returned can be scrubbed of them before it is stored. */
function secretsOf(authConfig: Record<string, unknown>): string[] {
  return ['apiKey', 'bearerToken', 'basicPassword'].map((name) => authConfig?.[name]).filter((value): value is string => typeof value === 'string' && value !== '');
}

/** `Content-Range: 0-99/1234` → 1234 (a provider that reports the size of the whole list in a range header); `*\/0` → 0; anything else → undefined. */
function readTotalCount(header: string | undefined): number | undefined {
  const match = header?.match(/\/(\d+)\s*$/);
  return match ? Number(match[1]) : undefined;
}

/** The request for one page, and the entity definition it was built from. */
interface PreparedPage {
  request: PageRequest;
  definition: ProfileEntityDefinition;
  /** How long this request may take: the source's own setting, else a sync page's default. A page fetch and a contract inspection of the same page ask with the same limit. */
  timeoutMs: number;
}

/**
 * What ONE page request found, without stopping at the first problem — the report a sync contract validation is built from (see `inspectPage`).
 */
export interface PageInspection {
  /** The request in words: the method and the PATH ("GET /communities"); never the host and never a query string. Empty when no request could be built. */
  request: string;
  latencyMs: number;
  /** The request could not even be built (no Base URL, an entity the profile does not supply …): nothing was sent. */
  configError?: string;
  /** The error `safeFetch` raised — an SSRF refusal, a name that does not resolve, a refused connection, a certificate problem, a timeout: nothing was read. The caller classifies it. */
  networkError?: unknown;
  /** The status the provider answered with. */
  status?: number;
  /** The answer was JSON. */
  json?: boolean;
  /** One entry per thing looked at, in order: the status, JSON, then the structure (see profile-inspect.ts). */
  checks: ContractCheck[];
  recordCount?: number;
  hasMore?: boolean;
  /** The NAMES of the first record's fields (never values). */
  sampleFieldNames: string[];
}

/**
 * The ONE REST execution engine of the integration module — the real adapter behind every provider profile that runs on it (Generic REST API, and the Custom PMS / Custom EPMS / Other ERP / Other CRM
 * templates) and the plain manual form's own non-INTERNAL_MANUAL sourceTypes. What request it sends and how it reads the answer is DATA, read from the provider profile the source is bound to
 * (`FetchPageParams.profile`; docs/PROVIDER_PROFILES.md): the entity's method and path (joined below the Base URL), its constant and logical parameters, how pages are found (cursor, page number,
 * offset, none) and where the records, ids, change times, parents and fields are in the answer.
 *
 * With no profile it speaks CCB's own original contract, unchanged:
 *
 *   GET {baseUrl}?entityType=<type>&pageSize=<n>[&cursor=<c>][&updatedSince=<iso>]
 *   -> 200 { "records": [{ "id": "...", "updatedAt"?: "...", "parentId"?: "...", "fields": {...} }, ...],
 *            "nextCursor": string | null, "hasMore": boolean }
 *
 * which is also version 1 of every REST profile — so every source registered before profiles existed keeps working with no change. It makes no claim of understanding any OTHER system's native API
 * shape: a provider that does not speak this contract needs a profile that DESCRIBES its own API (a registry entry, never a new engine), or a thin adapter in front of it. Reuses the SAME SSRF guard
 * and auth-header builder as the "Test connection" button (`safeFetch`/`buildAuthHeaders`) — never a second copy of that logic.
 */
@Injectable()
export class GenericRestAdapter implements ProviderAdapter {
  readonly supportsIncremental = true;
  readonly supportsWebhook = true;

  /** An entity is fetched incrementally when its provider has an `updatedSince` for it; with no profile (the original contract) it always is. A Table API source asks by its change-time column — unless it has none. */
  incrementalFor(entityType: MappedEntityType, profile?: ProviderProfile, settings?: ConnectorSettings | null): boolean {
    try {
      return Boolean(definitionFor(entityType, profile, settings).params.updatedSince);
    } catch {
      return false; // an entity the source cannot supply is not fetched at all, let alone incrementally
    }
  }

  async fetchPage(params: FetchPageParams): Promise<FetchPageResult> {
    const secrets = secretsOf(params.authConfig);
    let prepared: PreparedPage;
    try {
      prepared = this.prepare(params);
    } catch (error) {
      throw new ExternalFetchError(sanitizeExternalMessage(error instanceof Error ? error.message : 'The request could not be built.', secrets), 'config', false);
    }
    const { request, definition, timeoutMs } = prepared;

    let response: SafeResponse;
    try {
      // A sync page is allowed longer than the connection test's few seconds; the source's own setting wins when it has one.
      response = await safeFetch(request.url, { ...fetchInit(request), timeoutMs });
    } catch (error) {
      // The SSRF guard's refusal keeps its own type: callers and the validation recognise it by class.
      if ((error as { name?: string })?.name === 'SafeTargetError') throw error;
      throw classifyNetworkError(error, secrets);
    }
    if (!response.ok) {
      const { kind, retryable } = classifyStatus(response.status);
      let detail: string | undefined;
      try {
        detail = describeErrorBody(await response.json());
      } catch {
        detail = undefined; // not JSON, or empty: the status alone is the report
      }
      // The first sentence is the one this error has always had; the provider's own explanation (its code and hint) follows when there is one.
      throw new ExternalFetchError(
        `The external system responded with HTTP ${response.status} while fetching ${params.entityType}.${detail ? ` ${detail}` : ''}`,
        kind,
        retryable,
        response.status,
        parseRetryAfter(response.headers?.['retry-after']),
      );
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ExternalFetchError('The external system did not return valid JSON.', 'invalid_response', false, response.status);
    }

    let page: FetchPageResult;
    try {
      page = parsePage(body, params.entityType, definition, { cursor: params.cursor, pageSize: params.pageSize });
    } catch (error) {
      // An answer that is not what this connection is set up to read is the same on every retry.
      throw new ExternalFetchError(sanitizeExternalMessage(error instanceof Error ? error.message : 'The answer could not be read.', secrets), 'invalid_response', false, response.status);
    }
    const totalCount = readTotalCount(response.headers?.['content-range']);
    return totalCount === undefined ? page : { ...page, totalCount };
  }

  /**
   * ONE page, requested exactly as `fetchPage` requests it, read exactly as it reads it — but instead of throwing at the first problem it reports everything it found (status, JSON, the structure of
   * the page and of its records, paging, whether the CCB fields a new record needs can be produced). Writes nothing and returns structure only. A network error is handed back for the caller to
   * classify, never thrown. This is what a sync contract validation is built on; it is a SEPARATE question from the connection test.
   */
  async inspectPage(params: FetchPageParams, options: InspectOptions = {}): Promise<PageInspection> {
    let prepared: PreparedPage;
    try {
      prepared = this.prepare(params);
    } catch (error) {
      return { request: '', latencyMs: 0, configError: error instanceof Error ? error.message : 'The request could not be built.', checks: [], sampleFieldNames: [] };
    }
    const { request, definition, timeoutMs } = prepared;

    const startedAt = Date.now();
    let response: SafeResponse;
    try {
      response = await safeFetch(request.url, { ...fetchInit(request), timeoutMs });
    } catch (networkError) {
      return { request: request.label, latencyMs: Date.now() - startedAt, networkError, checks: [], sampleFieldNames: [] };
    }

    const report = (extra: Partial<PageInspection> & { checks: ContractCheck[] }): PageInspection => ({
      request: request.label,
      latencyMs: Date.now() - startedAt,
      status: response.status,
      sampleFieldNames: [],
      ...extra,
    });

    const statusCheck: ContractCheck = {
      id: 'status',
      severity: 'error',
      ok: response.ok,
      message: response.ok ? `The endpoint answered HTTP ${response.status}.` : `The endpoint answered HTTP ${response.status}, which is not a success status.`,
    };
    if (!response.ok) return report({ checks: [statusCheck] });

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return report({ json: false, checks: [statusCheck, { id: 'json', severity: 'error', ok: false, message: 'The answer is not JSON (it may be a web page).' }] });
    }

    const inspected = inspectBody(body, params.entityType, definition, { cursor: params.cursor, pageSize: params.pageSize }, options);
    return report({
      json: true,
      checks: [statusCheck, { id: 'json', severity: 'error', ok: true, message: 'The answer is JSON.' }, ...inspected.checks],
      recordCount: inspected.recordCount,
      hasMore: inspected.hasMore,
      sampleFieldNames: inspected.sampleFieldNames,
    });
  }

  normalizeWebhookPayload(entityType: MappedEntityType, payload: Record<string, unknown>, profile?: ProviderProfile, settings?: ConnectorSettings | null): NormalizedExternalRecord {
    return parseSingleRecord(entityType, payload, definitionFor(entityType, profile, settings));
  }

  /** The request for one page — the part `fetchPage` and `inspectPage` share, so they can never ask differently. */
  private prepare(params: FetchPageParams): PreparedPage {
    // A table API's key travels in `apikey` unless the source names another header (connector-settings.ts `withStyleAuthDefaults`): one rule for the sync and for the sync contract validation, which both come through here.
    const config = withStyleAuthDefaults(params.authConfig as Partial<TestConnectionInput>, params.settings);
    if (!config.baseUrl || typeof config.baseUrl !== 'string') {
      throw new Error('This source has no base URL configured — set one in its connection settings.');
    }
    const definition = definitionFor(params.entityType, params.profile, params.settings);
    const request = buildPageRequest({
      baseUrl: config.baseUrl,
      authHeaders: buildAuthHeaders(config as TestConnectionInput),
      entityType: params.entityType,
      definition,
      pageSize: params.pageSize,
      cursor: params.cursor,
      updatedSince: params.updatedSince,
    });
    return { request, definition, timeoutMs: effectiveTimeoutMs(params.settings, SYNC_REQUEST_TIMEOUT_MS) };
  }
}
