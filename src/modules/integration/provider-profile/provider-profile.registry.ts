import { Inject, Injectable, Optional } from '@nestjs/common';
import { IntegrationSourceType } from '../entities/integration-source.entity';
import { BUILT_IN_PROVIDER_PROFILES } from './built-in-profiles';
import {
  CATEGORY_LABEL,
  CATEGORY_ORDER,
  DEFAULT_PROVIDER_KEY,
  INTERNAL_MANUAL_PROVIDER_KEY,
  INTERNAL_MOCK_PROVIDER_KEY,
  LEGACY_PROFILE_VERSION,
  PROFILE_STATUS_LABEL,
} from './provider-profile.constants';
import { isExecutableProfile, validateCategories, validateProfile } from './provider-profile.validation';
import { PROFILE_CONNECTOR, PROFILE_STATUS, ProfileRefusal, ProfileSubject, ProviderCategoryOption, ProviderProfile, ResolvedProfile, SourceProfileSummary } from './provider-profile.types';

/** The injection token of the profile list, so a test (or a future source of profiles) can hand the registry a different one. */
export const PROVIDER_PROFILES = Symbol('PROVIDER_PROFILES');

/**
 * The Provider Profile Registry (docs/PROVIDER_PROFILES.md): every provider profile CCB knows, in every version it still needs, and the one place that answers "which profile is this source bound to,
 * and may it run?". Defined by the backend: the web draws its catalog from the descriptors this produces and keeps no provider definitions of its own.
 *
 * Built once, validated whole: a malformed profile stops the application at start-up with the profile named (see provider-profile.validation.ts), so nothing a source runs on can be malformed.
 */
@Injectable()
export class ProviderProfileRegistry {
  /** Every version of every key, ascending. */
  private readonly byKey = new Map<string, ProviderProfile[]>();

  constructor(@Optional() @Inject(PROVIDER_PROFILES) profiles: readonly ProviderProfile[] = BUILT_IN_PROVIDER_PROFILES) {
    const problems: string[] = [];
    const seen = new Set<string>();
    for (const profile of profiles) {
      problems.push(...validateProfile(profile));
      const id = `${profile.key}@${profile.version}`;
      if (seen.has(id)) problems.push(`${id}: defined twice.`);
      seen.add(id);
      const versions = this.byKey.get(profile.key) ?? [];
      versions.push(profile);
      this.byKey.set(profile.key, versions);
    }
    for (const versions of this.byKey.values()) versions.sort((a, b) => a.version - b.version);
    problems.push(...validateCategories(this.all()));
    if (!this.byKey.has(DEFAULT_PROVIDER_KEY)) problems.push(`the default profile "${DEFAULT_PROVIDER_KEY}" is missing: sources that name no provider would have nothing to run on.`);
    if (problems.length > 0) throw new Error(`Invalid provider profiles:\n- ${problems.join('\n- ')}`);
  }

  /** The newest version of every profile, internal ones included. */
  all(): ProviderProfile[] {
    return [...this.byKey.keys()].map((key) => this.latest(key) as ProviderProfile);
  }

  /** The newest version of every profile the catalog offers. */
  listed(): ProviderProfile[] {
    return this.all().filter((profile) => profile.listed);
  }

  has(key: string): boolean {
    return this.byKey.has(key);
  }

  latest(key: string): ProviderProfile | undefined {
    const versions = this.byKey.get(key);
    return versions?.[versions.length - 1];
  }

  get(key: string, version: number): ProviderProfile | undefined {
    return this.byKey.get(key)?.find((profile) => profile.version === version);
  }

  versions(key: string): number[] {
    return (this.byKey.get(key) ?? []).map((profile) => profile.version);
  }

  /**
   * The system categories a connector is offered in (docs/PROVIDER_PROFILES.md): empty unless some listed profile names `key` in `categoryOf`; otherwise the connector's own profile (offered for ITS category)
   * and every profile that names it, one option each, in CATEGORY_ORDER — a category outside that order comes after, in registry order. Newest versions of listed profiles only. What the person picks is the
   * category; `profileKey` is the profile a source of it is bound to.
   */
  categoriesOf(key: string): ProviderCategoryOption[] {
    const group = this.listed().filter((profile) => profile.key === key || profile.categoryOf === key);
    if (!group.some((profile) => profile.categoryOf === key)) return [];
    const rank = (profile: ProviderProfile): number => {
      const position = CATEGORY_ORDER.indexOf(profile.sourceType);
      return position === -1 ? CATEGORY_ORDER.length : position;
    };
    // Array.prototype.sort is stable: categories of the same rank (every one outside the order) keep the registry's order.
    return group
      .sort((a, b) => rank(a) - rank(b))
      .map((profile) => ({ category: profile.sourceType, label: CATEGORY_LABEL[profile.sourceType].label, shortLabel: CATEGORY_LABEL[profile.sourceType].short, profileKey: profile.key }));
  }

  /** The profile a provider key names today — what a NEW source registers against. */
  forRegistration(key: string | null | undefined): ResolvedProfile {
    return this.resolve({ providerKey: key ?? null, profileVersion: null, sourceType: null }, { pinToLatest: true });
  }

  /**
   * The profile a source is bound to. The two internal sources are bound by their type. Every other source is bound by its provider key — none: the default profile — at its pinned version; a source with
   * no pinned version (every source registered before profiles existed) is `legacy` and runs on version 1, the original CCB contract, however many versions have been added since.
   * `pinToLatest` is for a source that is about to be registered: no version yet, so the newest.
   */
  resolve(subject: ProfileSubject, options: { pinToLatest?: boolean } = {}): ResolvedProfile {
    if (subject.sourceType === IntegrationSourceType.INTERNAL_MANUAL) return this.bind(INTERNAL_MANUAL_PROVIDER_KEY, LEGACY_PROFILE_VERSION, false, null);
    if (subject.sourceType === IntegrationSourceType.TEST_MOCK) return this.bind(INTERNAL_MOCK_PROVIDER_KEY, LEGACY_PROFILE_VERSION, false, null);

    const requestedKey = subject.providerKey?.trim() || null;
    const key = requestedKey ?? DEFAULT_PROVIDER_KEY;
    const pinned = subject.profileVersion ?? null;
    const legacy = pinned === null && !options.pinToLatest;
    const version = pinned ?? (options.pinToLatest ? (this.latest(key)?.version ?? LEGACY_PROFILE_VERSION) : LEGACY_PROFILE_VERSION);
    return this.bind(key, version, legacy, requestedKey);
  }

  private bind(key: string, version: number, legacy: boolean, requestedKey: string | null): ResolvedProfile {
    const profile = this.get(key, version) ?? null;
    if (!this.byKey.has(key)) return this.refuse(null, requestedKey ?? key, version, 'unknown_provider', `Unknown provider profile "${key}".`, legacy);
    if (!profile) return this.refuse(null, requestedKey ?? key, version, 'unknown_version', `Provider profile "${this.latest(key)?.name ?? key}" has no version ${version}.`, legacy);
    if (profile.status === PROFILE_STATUS.PLANNED) {
      return this.refuse(
        profile,
        requestedKey ?? key,
        version,
        'planned',
        `The provider profile "${profile.name}" is planned: no connector exists for it yet, so a source of this provider cannot be configured, enabled or synchronized.`,
        legacy,
      );
    }
    if (!isExecutableProfile(profile)) {
      return this.refuse(profile, requestedKey ?? key, version, 'no_connector', 'This source has no external connector to synchronize from.', legacy);
    }
    return { profile, requestedKey, version, executable: true, refusal: null, message: null, legacy };
  }

  private refuse(profile: ProviderProfile | null, requestedKey: string | null, version: number | null, refusal: ProfileRefusal, message: string, legacy: boolean): ResolvedProfile {
    return { profile, requestedKey, version, executable: false, refusal, message, legacy };
  }

  /** Which engine runs a resolved profile. */
  connectorOf(resolved: ResolvedProfile): (typeof PROFILE_CONNECTOR)[keyof typeof PROFILE_CONNECTOR] | null {
    return resolved.profile?.connector ?? null;
  }

  /**
   * The summary every integration source response carries. `name` is the profile's — every source of the Generic REST connector reads "Generic REST API", whichever of its category profiles the row holds —
   * and `category` is the SOURCE's own system category (its type, in words as `categoryLabel`), falling back to the profile's only when the subject carries no type.
   */
  summarize(subject: ProfileSubject): SourceProfileSummary {
    const resolved = this.resolve(subject);
    const profile = resolved.profile;
    const category = subject.sourceType ?? profile?.sourceType ?? null;
    return {
      key: subject.providerKey ?? null,
      version: resolved.version,
      // The constructor guarantees the default profile exists.
      name: profile?.name ?? subject.providerKey ?? (this.latest(DEFAULT_PROVIDER_KEY) as ProviderProfile).name,
      category,
      categoryLabel: category ? (CATEGORY_LABEL[category]?.label ?? null) : null,
      status: profile?.status ?? null,
      statusLabel: profile ? PROFILE_STATUS_LABEL[profile.status] : null,
      executable: resolved.executable,
      message: resolved.message,
      legacy: resolved.legacy,
    };
  }
}
