import { Column, Entity, Index, JoinColumn, ManyToOne } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Community } from '../../community/entities/community.entity';
import { Property } from '../../property/entities/property.entity';
import { Provider } from './provider.entity';
import { ProviderRole } from './provider-role.entity';

// RETIRED 2026-11-16 — Provider Management was removed from CCB. This entity (table `provider_assignments`, with foreign keys to
// `communities`, `properties` and `providers`) is kept only as the historical record; nothing reads or writes it. The comments
// below describe the retired workflow and name services that no longer exist. See provider-archive.module.ts and
// docs/PROVIDER_MANAGEMENT_RETIREMENT.md.

export enum ProviderAssignmentStatus {
  ACTIVE = 'active',
  INACTIVE = 'inactive',
}

/**
 * Which Provider plays a given role (CSP or BSP) for a Community, with an OPTIONAL Property-level
 * override — the exact same "mandatory broader scope + optional narrower override" shape already
 * proven in this codebase by `TariffVersion.applicability` (Global/Property/Unit) and
 * the Community -> Property relationship (Community mandatory, Property optional). `propertyId` NULL = a community-wide
 * assignment; set = an override for that one Property only, which `ProviderAssignmentService`'s
 * resolver always prefers over the community-wide row when both exist. Note that a single Provider
 * holding BOTH CSP and BSP roles (this organization's own record, typically) gets TWO rows here —
 * one per role — never one row covering both; `role` scopes every assignment/conflict/resolution
 * check independently per role, which is what lets "our company is BSP everywhere but only CSP for
 * some communities" be expressed correctly.
 *
 * Effective-dated (`effectiveFrom`/`effectiveTo`, `effectiveTo` NULL = open-ended) so a provider
 * transition has a clean, queryable history — nothing here is ever deleted when a provider changes;
 * the old row's `effectiveTo` is closed and a new row is added. Meter-level assignment was
 * deliberately NOT built: no evidence in the existing business model requires granularity finer
 * than Property (a Meter already belongs to exactly one Property), so a Meter's CSP/BSP is always
 * resolved via its own Property — see ProviderAssignmentService.resolveForProperty.
 */
@Entity('provider_assignments')
@Index('IDX_provider_assignments_scope', ['role', 'communityId', 'propertyId', 'status'])
export class ProviderAssignment extends BaseEntity {
  @ManyToOne(() => Provider, { nullable: false })
  @JoinColumn({ name: 'provider_id' })
  provider!: Provider;

  @Column({ name: 'provider_id' })
  providerId!: number;

  @Column({ type: 'enum', enum: ProviderRole })
  role!: ProviderRole;

  @ManyToOne(() => Community, { nullable: false })
  @JoinColumn({ name: 'community_id' })
  community!: Community;

  @Column({ name: 'community_id' })
  communityId!: number;

  // NULL = this assignment applies to the whole Community; set = an override for this one
  // Property only. The Property, when set, must belong to `community` — enforced in the service,
  // not just by the two independent FKs.
  @ManyToOne(() => Property, { nullable: true })
  @JoinColumn({ name: 'property_id' })
  property?: Property | null;

  @Column({ name: 'property_id', nullable: true })
  propertyId?: number | null;

  @Column({
    name: 'assignment_status',
    type: 'enum',
    enum: ProviderAssignmentStatus,
    default: ProviderAssignmentStatus.ACTIVE,
  })
  status!: ProviderAssignmentStatus;

  @Column({ name: 'effective_from', type: 'date' })
  effectiveFrom!: string;

  // NULL = open-ended (no planned end date yet).
  @Column({ name: 'effective_to', type: 'date', nullable: true })
  effectiveTo?: string | null;

  @Column({ type: 'text', nullable: true })
  notes?: string | null;
}
