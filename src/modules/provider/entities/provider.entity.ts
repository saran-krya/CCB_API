import { Column, Entity, OneToMany } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { ProviderRoleAssignment } from './provider-role.entity';

// RETIRED 2026-11-16 — Provider Management was removed from CCB. This entity (table `providers`) is kept only as the historical
// record; nothing reads or writes it. The comments below describe the retired workflow and name services that no longer exist.
// See provider-archive.module.ts and docs/PROVIDER_MANAGEMENT_RETIREMENT.md.

export enum ProviderStatus {
  ACTIVE = 'active',
  INACTIVE = 'inactive',
}

/**
 * A company that plays a Cooling Service Provider (CSP) and/or Billing Service Provider (BSP) role
 * for this district-cooling deployment — deliberately SEPARATE from the customer-facing `Company`
 * entity (`src/modules/customer/entities/company.entity.ts`), which is a corporate CUSTOMER's own
 * trade-license/TRN master data. Confusing the two would conflate "the company we bill" with "a
 * provider role" — a real naming-collision risk flagged during the architecture review for this
 * feature. Also NOT the client organization that purchases and uses this CCB software — that is
 * never represented as a Provider row (confirmed business clarification: BSP here means THIS
 * ORGANIZATION's own billing-service responsibility, not the software customer, and not an
 * arbitrary external company either — see ProviderRole's own doc comment). A Provider's actual
 * role(s) live on `ProviderRoleAssignment` — one Provider row can hold CSP, BSP, or both (this
 * organization's own record commonly holds both; an external cooling-only company holds CSP
 * alone) — never inferred from this entity alone, and never hardcoded to a specific company: any
 * Provider, including this organization's own, is assigned like any other via
 * `ProviderAssignmentService`.
 */
@Entity('providers')
export class Provider extends BaseEntity {
  @Column({ name: 'provider_name', type: 'varchar', length: 160 })
  name!: string;

  @Column({ name: 'provider_code', type: 'varchar', length: 50, unique: true })
  code!: string;

  @Column({ name: 'business_code', type: 'varchar', length: 20, unique: true, nullable: true })
  businessCode?: string | null;

  @Column({
    name: 'provider_status',
    type: 'enum',
    enum: ProviderStatus,
    default: ProviderStatus.ACTIVE,
  })
  status!: ProviderStatus;

  @Column({ type: 'text', nullable: true })
  description?: string | null;

  @Column({ type: 'varchar', length: 255, nullable: true })
  address?: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true })
  city?: string | null;

  @Column({ type: 'varchar', length: 100, nullable: true, default: 'UAE' })
  country?: string | null;

  @Column({ name: 'contact_person', type: 'varchar', length: 160, nullable: true })
  contactPerson?: string | null;

  @Column({ name: 'contact_email', type: 'varchar', length: 160, nullable: true })
  contactEmail?: string | null;

  @Column({ name: 'contact_phone', type: 'varchar', length: 30, nullable: true })
  contactPhone?: string | null;

  // Registration/tax info, where applicable — same field shape as Company's own trade-license/TRN
  // pair (customer.entity.ts's sibling Company entity) for consistency, but this is a DIFFERENT
  // table for a different concept (see this entity's own doc comment above).
  @Column({ name: 'registration_number', type: 'varchar', length: 60, nullable: true })
  registrationNumber?: string | null;

  @Column({ name: 'trn', type: 'varchar', length: 20, nullable: true })
  trn?: string | null;

  @OneToMany(() => ProviderRoleAssignment, (role) => role.provider)
  roles!: ProviderRoleAssignment[];
}
