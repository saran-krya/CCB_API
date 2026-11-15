import { Injectable } from '@nestjs/common';
import { buildAuthHeaders, safeFetch, TestConnectionInput } from '../../../common/utils/connection-test.util';
import { FetchPageParams, FetchPageResult, NormalizedExternalRecord, ProviderAdapter } from './provider-adapter.interface';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';

/**
 * The real adapter behind every "Configuration Required" provider (Custom PMS/EPMS, Other ERP/CRM, Generic
 * REST API) and the plain manual form's own non-INTERNAL_MANUAL sourceTypes. Speaks ONE documented contract —
 * CCB's own, not any invented vendor API:
 *
 *   GET {baseUrl}?entityType=<type>&pageSize=<n>[&cursor=<c>][&updatedSince=<iso>]
 *   -> 200 { "records": [{ "id": "...", "updatedAt"?: "...", "parentId"?: "...", "fields": {...} }, ...],
 *            "nextCursor": string | null, "hasMore": boolean }
 *
 * This is the honest shape of a "generic REST" connector: it works for any external system an integrator
 * points at this contract, and makes no claim of understanding any OTHER system's native API shape (that is
 * exactly what a dedicated, verified adapter — none exist yet — would be for). Reuses the SAME SSRF guard
 * and auth-header builder as the "Test connection" button (`safeFetch`/`buildAuthHeaders`) — never a second
 * copy of that logic.
 */
@Injectable()
export class GenericRestAdapter implements ProviderAdapter {
  readonly supportsIncremental = true;
  readonly supportsWebhook = true;

  async fetchPage(params: FetchPageParams): Promise<FetchPageResult> {
    const config = params.authConfig as Partial<TestConnectionInput>;
    if (!config.baseUrl || typeof config.baseUrl !== 'string') {
      throw new Error('This source has no base URL configured — set one in its connection settings.');
    }

    const url = new URL(config.baseUrl);
    url.searchParams.set('entityType', params.entityType);
    url.searchParams.set('pageSize', String(params.pageSize));
    if (params.cursor) url.searchParams.set('cursor', params.cursor);
    if (params.updatedSince) url.searchParams.set('updatedSince', params.updatedSince.toISOString());

    const response = await safeFetch(url.toString(), { headers: buildAuthHeaders(config as TestConnectionInput) });
    if (!response.ok) {
      throw new Error(`The external system responded with HTTP ${response.status} while fetching ${params.entityType}.`);
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new Error('The external system did not return valid JSON.');
    }

    return this.parseResponse(body, params.entityType);
  }

  normalizeWebhookPayload(entityType: MappedEntityType, payload: Record<string, unknown>): NormalizedExternalRecord {
    return this.parseRecord(payload, entityType, 0);
  }

  private parseResponse(body: unknown, entityType: MappedEntityType): FetchPageResult {
    if (typeof body !== 'object' || body === null || !Array.isArray((body as Record<string, unknown>).records)) {
      throw new Error('Unexpected response shape — expected { records: [...], nextCursor, hasMore }.');
    }
    const raw = body as { records: unknown[]; nextCursor?: unknown; hasMore?: unknown };
    const records = raw.records.map((entry, index) => this.parseRecord(entry, entityType, index));
    return {
      records,
      nextCursor: typeof raw.nextCursor === 'string' ? raw.nextCursor : null,
      hasMore: Boolean(raw.hasMore),
    };
  }

  private parseRecord(entry: unknown, entityType: MappedEntityType, index: number): NormalizedExternalRecord {
    if (typeof entry !== 'object' || entry === null) {
      throw new Error(`${entityType} record at index ${index} is not an object.`);
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.id !== 'string' && typeof record.id !== 'number') {
      throw new Error(`${entityType} record at index ${index} is missing a string/number "id".`);
    }
    if (typeof record.fields !== 'object' || record.fields === null) {
      throw new Error(`${entityType} record at index ${index} ("${record.id}") is missing a "fields" object.`);
    }
    const updatedAtRaw = record.updatedAt;
    const externalUpdatedAt = typeof updatedAtRaw === 'string' && !Number.isNaN(Date.parse(updatedAtRaw)) ? new Date(updatedAtRaw) : undefined;
    return {
      externalId: String(record.id),
      externalUpdatedAt,
      fields: record.fields as Record<string, unknown>,
      parentExternalId: record.parentId != null ? String(record.parentId) : undefined,
    };
  }
}
