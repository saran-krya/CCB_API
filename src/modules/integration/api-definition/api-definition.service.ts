import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { AUDIT_ACTION, AUDIT_MODULE } from '../../../audit/audit.constants';
import { AuditService } from '../../../audit/audit.service';
import { MappedEntityType } from '../entities/entity-source-mapping.entity';
import { IntegrationSourceApiDefinition } from '../entities/integration-source-api-definition.entity';
import { IntegrationSource } from '../entities/integration-source.entity';
import { SYNC_ORDER } from '../integration.constants';
import type { ConnectorSettings } from '../provider-profile/connector-settings';
import { ProviderProfileRegistry } from '../provider-profile/provider-profile.registry';
import { PROFILE_CONNECTOR, ProfileEntityDefinition, ProviderProfile } from '../provider-profile/provider-profile.types';
import { parseEntityDefinition } from './api-definition.parser';
import { deriveLegacyDefinitions, withSourceDefinitions } from './api-definition.profile';
import {
  API_DEFINITION_FORMAT_VERSION,
  API_DEFINITION_ORIGIN,
  ApiDefinitionMap,
  ApiDefinitionOrigin,
  ApiDefinitionsView,
  ApiDefinitionView,
  ParsedApiDefinitions,
} from './api-definition.types';

/** Key-order-independent text of a value, to tell whether a saved definition changed. */
function stable(value: unknown): string {
  if (value === undefined) return 'undefined';
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stable).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stable(record[key])}`)
    .join(',')}}`;
}

const ORIGINS: readonly string[] = Object.values(API_DEFINITION_ORIGIN);
const originOf = (value: string): ApiDefinitionOrigin => (ORIGINS.includes(value) ? (value as ApiDefinitionOrigin) : API_DEFINITION_ORIGIN.CUSTOM);

/**
 * The API definitions a source saved for itself (api-definition/api-definition.types.ts): read, written and — when a source has some — laid over its provider profile so that every consumer of the request
 * builder (a synchronization, a webhook delivery, a request preview, a sync contract validation) executes them. This service decides nothing about WHO may do what: the integration source service holds the
 * caller's access and asks it here only after its own checks. A stored definition is validated again when it is loaded — what the database holds is never trusted to be what was once accepted.
 */
@Injectable()
export class ApiDefinitionService {
  private readonly logger = new Logger(ApiDefinitionService.name);

  constructor(
    @InjectRepository(IntegrationSourceApiDefinition) private readonly rows: Repository<IntegrationSourceApiDefinition>,
    private readonly profiles: ProviderProfileRegistry,
    private readonly audit: AuditService,
  ) {}

  /**
   * The definitions a source saved, by entity type; `null` when it saved none (it then runs on its provider profile and API style exactly as it always has). A stored row that does not pass today's checks is
   * left out and logged — a source never sends a request nobody could have saved — which, for a run, means that entity type is simply not supplied.
   */
  async loadSaved(sourceId: number): Promise<ApiDefinitionMap | null> {
    const stored = await this.rows.find({ where: { source: { id: sourceId } } });
    if (stored.length === 0) return null;
    const definitions: ApiDefinitionMap = {};
    for (const row of stored) {
      const parsed = parseEntityDefinition(row.entityType, row.definition);
      if (parsed.definition) definitions[row.entityType as MappedEntityType] = parsed.definition;
      else this.logger.warn(`Source ${sourceId}: the saved API definition of ${row.entityType} is not valid any more and is not used (${parsed.problems[0] ?? 'unreadable'}).`);
    }
    return definitions;
  }

  /**
   * What each of these sources calls its entity types — the display names of the saved definitions that pass today's checks — by source id, in ONE query for any number of sources. Names only: nothing else of a
   * definition leaves here. A source that named nothing is not in the map (its entity types are called by CCB's own names).
   */
  async displayNames(sourceIds: readonly number[]): Promise<Map<number, Record<string, string>>> {
    const names = new Map<number, Record<string, string>>();
    if (sourceIds.length === 0) return names;
    const stored = await this.rows
      .createQueryBuilder('d')
      .select('d.source_id', 'sourceId')
      .addSelect('d.entityType', 'entityType')
      .addSelect('d.definition', 'definition')
      .where('d.source_id IN (:...ids)', { ids: [...sourceIds] })
      .getRawMany<{ sourceId: number | string; entityType: string; definition: unknown }>();
    for (const row of stored) {
      let raw = row.definition;
      if (typeof raw === 'string') {
        try {
          raw = JSON.parse(raw) as unknown;
        } catch {
          continue;
        }
      }
      const displayName = parseEntityDefinition(row.entityType, raw).definition?.displayName;
      if (!displayName) continue;
      const id = Number(row.sourceId);
      names.set(id, { ...(names.get(id) ?? {}), [row.entityType]: displayName });
    }
    return names;
  }

  /** The profile a source runs on: the registry's, with the source's saved definitions laid over it when it has any; otherwise the profile as it is. */
  async applyToProfile(profile: ProviderProfile, sourceId: number): Promise<ProviderProfile> {
    const saved = await this.loadSaved(sourceId);
    return saved ? withSourceDefinitions(profile, saved) : profile;
  }

  /** The saved definitions in the shape a request carries them (`[{ entityType, definition }]`), for the validation of a saved source; `undefined` when it saved none. */
  async savedForRequest(sourceId: number): Promise<Array<{ entityType: MappedEntityType; definition: ProfileEntityDefinition }> | undefined> {
    const saved = await this.loadSaved(sourceId);
    if (!saved) return undefined;
    return SYNC_ORDER.flatMap((entityType) => {
      const definition = saved[entityType];
      return definition ? [{ entityType, definition }] : [];
    });
  }

  /** What the editor shows for a source: its saved definitions, or — when it saved none — what the configuration it runs on comes to, as definitions that are NOT saved yet. */
  async view(source: IntegrationSource): Promise<ApiDefinitionsView> {
    const stored = await this.rows.find({ where: { source: { id: source.id } } });
    if (stored.length > 0) {
      const definitions: ApiDefinitionView[] = [];
      for (const entityType of SYNC_ORDER) {
        const row = stored.find((candidate) => candidate.entityType === entityType);
        if (!row) continue;
        const parsed = parseEntityDefinition(row.entityType, row.definition);
        if (!parsed.definition) continue;
        definitions.push({ entityType, definition: parsed.definition, origin: originOf(row.origin), version: row.definitionVersion, updatedAt: row.updatedAt ? row.updatedAt.toISOString() : null });
      }
      return { mode: 'saved', definitions };
    }
    const resolved = this.profiles.resolve(source);
    if (!resolved.executable || !resolved.profile || resolved.profile.connector !== PROFILE_CONNECTOR.GENERIC_REST) return { mode: 'none', definitions: [] };
    const derived = deriveLegacyDefinitions(resolved.profile, (source.connectorSettings ?? null) as ConnectorSettings | null);
    const definitions: ApiDefinitionView[] = [];
    for (const entityType of SYNC_ORDER) {
      const definition = derived[entityType];
      if (definition) definitions.push({ entityType, definition, origin: API_DEFINITION_ORIGIN.CONVERTED, version: 0, updatedAt: null });
    }
    return { mode: 'derived', definitions };
  }

  /**
   * Replaces the whole set of a source's saved definitions with `parsed` (already shaped and checked by `parseApiDefinitionSet`), in one transaction: an entity type in the set is created or — only when it
   * actually changed — updated to its next version; one that is not in the set loses its saved definition. An empty set removes them all, and the source runs on its provider profile and API style again.
   * Audited by names only: which entity types were saved or removed, never a definition's content.
   */
  async replaceSaved(sourceId: number, parsed: Extract<ParsedApiDefinitions, { ok: true }>, actorId?: number): Promise<{ saved: MappedEntityType[]; removed: MappedEntityType[] }> {
    const wanted = SYNC_ORDER.filter((entityType) => parsed.definitions[entityType] !== undefined);
    const changed: MappedEntityType[] = [];
    const removed: MappedEntityType[] = [];
    await this.rows.manager.transaction(async (manager) => {
      const repo = manager.getRepository(IntegrationSourceApiDefinition);
      const existing = await repo.find({ where: { source: { id: sourceId } } });
      for (const row of existing) {
        if (!wanted.includes(row.entityType as MappedEntityType)) {
          await repo.delete(row.id);
          removed.push(row.entityType as MappedEntityType);
        }
      }
      for (const entityType of wanted) {
        const definition = parsed.definitions[entityType] as ProfileEntityDefinition;
        const origin = parsed.origins[entityType] ?? API_DEFINITION_ORIGIN.CUSTOM;
        const row = existing.find((candidate) => candidate.entityType === entityType);
        if (row) {
          if (stable(row.definition) === stable(definition) && row.origin === origin) continue;
          row.definition = definition as unknown as Record<string, unknown>;
          row.origin = origin;
          row.formatVersion = API_DEFINITION_FORMAT_VERSION;
          row.definitionVersion = (row.definitionVersion ?? 1) + 1;
          row.updatedBy = actorId ?? null;
          await repo.save(row);
        } else {
          await repo.save(
            repo.create({
              source: { id: sourceId } as IntegrationSource,
              entityType,
              definition: definition as unknown as Record<string, unknown>,
              formatVersion: API_DEFINITION_FORMAT_VERSION,
              origin,
              definitionVersion: 1,
              createdBy: actorId ?? null,
              updatedBy: actorId ?? null,
            }),
          );
        }
        changed.push(entityType);
      }
    });
    if (changed.length > 0 || removed.length > 0) {
      await this.audit.record({
        moduleName: AUDIT_MODULE.INTEGRATION_SOURCES,
        entityId: sourceId,
        action: AUDIT_ACTION.UPDATE,
        // names only: which entity types were saved or removed — never the content of a definition
        newValue: { apiDefinitionsUpdated: true, saved: changed, removed },
        performedBy: actorId,
      });
    }
    return { saved: wanted, removed };
  }
}
