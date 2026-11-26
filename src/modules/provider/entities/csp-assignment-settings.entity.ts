import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm';

// RETIRED 2026-11-16 — Provider Management (including its CSP assignment policy) was removed from CCB. This entity (table
// `csp_assignment_settings`, one row) is kept only as the historical record; nothing reads or writes it and no CSP setting
// influences meter-reading ingestion or billing. The comments below describe the retired workflow and name services that no
// longer exist. See provider-archive.module.ts and docs/PROVIDER_MANAGEMENT_RETIREMENT.md.

/** The one row this table is ever written at — same singleton-settings convention already used by
 *  `AppBrandingSettings`/`SecurityPolicySettings` elsewhere in this codebase. */
export const CSP_ASSIGNMENT_SETTINGS_ROW_ID = 1;

export enum CspAssignmentMode {
  SINGLE = 'SINGLE',
  MULTIPLE = 'MULTIPLE',
}

/**
 * The persisted, runtime-configurable policy for how many active CSP assignments a single
 * Community (or a Property override within it) may hold at once — SINGLE (default) or MULTIPLE.
 * Confirmed requirement: "the assignment policy must be configurable at runtime and persisted in
 * the database... changing the policy must not require source-code changes, deployment or database
 * schema changes." No row existing (a fresh install that never opens the settings screen) means
 * SINGLE — the safer, simpler default — exactly as `AppBrandingSettings`'s own convention resolves
 * "no row yet" to a safe built-in default rather than an error.
 *
 * Deliberately scoped to CSP only — BSP assignment has no dynamic SINGLE/MULTIPLE requirement and
 * is always enforced as single-active-per-scope (see ProviderAssignmentService.conflictCheckApplies
 * for how a Property-level override is also always single-active-per-scope regardless of this
 * setting, for either role).
 */
@Entity('csp_assignment_settings')
export class CspAssignmentSettings {
  @PrimaryColumn({ type: 'int' })
  id!: number;

  @Column({ name: 'mode', type: 'enum', enum: CspAssignmentMode, default: CspAssignmentMode.SINGLE })
  mode!: CspAssignmentMode;

  @UpdateDateColumn({ name: 'updated_at' })
  updatedAt!: Date;

  @Column({ name: 'updated_by_id', type: 'int', nullable: true })
  updatedById?: number | null;
}
