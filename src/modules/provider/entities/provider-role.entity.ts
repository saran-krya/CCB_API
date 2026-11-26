import { Column, Entity, JoinColumn, ManyToOne, Unique } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { Provider } from './provider.entity';

// RETIRED 2026-11-16 — Provider Management was removed from CCB. This entity (table `provider_roles`) is kept only as the
// historical record; nothing reads or writes it. The comments below describe the retired workflow and name services that no
// longer exist. See provider-archive.module.ts and docs/PROVIDER_MANAGEMENT_RETIREMENT.md.

/**
 * The two business roles a Provider can hold for this deployment.
 *
 * CSP (Cooling Service Provider) — produces and/or supplies chilled water. May be this
 * organization's own company, or an external cooling company, depending on the commercial
 * arrangement for a given Community/Property — see ProviderAssignmentService for how that is
 * assigned, never hardcoded.
 *
 * BSP (Billing Service Provider) — confirmed business clarification: this represents THIS
 * ORGANIZATION'S OWN billing-service responsibility (metering, customer accounts, billing,
 * invoicing) for a deployment, never the client organization that purchases and uses this CCB
 * software, and never an arbitrary external company either. A Provider row can hold CSP, BSP, or
 * both — e.g. this organization's own Provider record typically holds BSP (and CSP too, when it
 * also supplies the cooling for that arrangement), while a purely external cooling company's
 * record holds CSP only. `ProviderRoleAssignment` is a separate join table (not a single field on
 * `Provider`) specifically so one Provider can hold either or both roles without duplicating the
 * company's record. */
export enum ProviderRole {
  CSP = 'CSP',
  BSP = 'BSP',
}

@Entity('provider_roles')
@Unique(['provider', 'role'])
export class ProviderRoleAssignment extends BaseEntity {
  @ManyToOne(() => Provider, (provider) => provider.roles, { nullable: false, onDelete: 'CASCADE' })
  @JoinColumn({ name: 'provider_id' })
  provider!: Provider;

  @Column({ name: 'provider_id' })
  providerId!: number;

  @Column({ type: 'enum', enum: ProviderRole })
  role!: ProviderRole;
}
