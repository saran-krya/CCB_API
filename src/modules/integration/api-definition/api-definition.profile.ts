import { definitionFor } from '../adapters/profile-request';
import { apiStyleSpec, suppliedEntityTypes } from '../provider-profile/api-styles';
import type { ConnectorSettings } from '../provider-profile/connector-settings';
import type { ProviderProfile } from '../provider-profile/provider-profile.types';
import type { ApiDefinitionMap } from './api-definition.types';

/**
 * The provider profile a source RUNS on when it has saved API definitions of its own: the registry's profile (authentication it accepts, whether it takes webhook deliveries, its status …) with the entity
 * capability list REPLACED by exactly the definitions the source saved. Built on a COPY — the registry's profile, shared by every source, is never changed — and read by the one request builder
 * (`definitionFor`, `entityAvailable`), so a synchronization, a webhook delivery, a request preview and a sync contract validation all execute the same saved definitions.
 */
export function withSourceDefinitions(profile: ProviderProfile, definitions: ApiDefinitionMap): ProviderProfile {
  return { ...profile, entities: definitions, sourceDefinitions: definitions };
}

/**
 * What the configuration a source runs on TODAY comes to, written as definitions: for every entity type its provider profile and API style supply, the very definition the engine would execute
 * (`definitionFor`, with the names the source's connector settings state laid over it). This is how a source that saved no definitions of its own is shown in the editor and how it is converted: saving them
 * freezes today's behaviour as data, and from then on the source runs on those.
 */
export function deriveLegacyDefinitions(profile: ProviderProfile, settings: ConnectorSettings | null): ApiDefinitionMap {
  const style = apiStyleSpec(settings?.apiStyle);
  const derived: ApiDefinitionMap = {};
  for (const entityType of suppliedEntityTypes(style, profile)) {
    try {
      derived[entityType] = definitionFor(entityType, profile, settings);
    } catch {
      // an entity type the configuration cannot actually request is simply not offered
    }
  }
  return derived;
}
