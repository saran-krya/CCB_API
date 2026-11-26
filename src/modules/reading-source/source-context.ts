import { decryptSecret } from '../../common/utils/encryption.util';
import { ReadingSource } from '../reading-ingestion/entities/reading-source.entity';
import { MappingConfig } from '../reading-ingestion/mapping/mapping.types';
import { validateMapping } from '../reading-ingestion/mapping/mapping-validator';
import { SourceContext } from './adapters/reading-source-adapter.interface';
import { decryptAuth } from './source-credentials';

/** The validated mapping of a source (null when it has none or it no longer validates — the caller decides what that means). */
export function mappingOf(source: Pick<ReadingSource, 'mapping' | 'isLegacy'>): MappingConfig | null {
  if (!source.mapping) return null;
  const result = validateMapping(source.mapping, { allowPassthrough: source.isLegacy });
  return result.ok ? (result.config as MappingConfig) : null;
}

/** Everything an adapter may know about a source, with the secrets decrypted for this one use. `source` must have been loaded WITH its secret columns. */
export function buildContext(source: ReadingSource, now: () => Date = () => new Date()): SourceContext {
  const auth = decryptAuth(source.authConfigEncrypted);
  if (source.webhookSecretEncrypted) auth.webhookSecret = decryptSecret(source.webhookSecretEncrypted);
  return {
    source: { id: source.id, code: source.code, name: source.name, timezone: source.timezone, isLegacy: source.isLegacy },
    config: source.config ?? {},
    auth,
    allowlist: source.networkAllowlist ?? [],
    mapping: mappingOf(source),
    checkpoint: source.checkpoint ?? null,
    now,
  };
}
