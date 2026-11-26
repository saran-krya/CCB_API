import { AfterLoad, Column, Entity, OneToMany } from 'typeorm';
import { BaseEntity } from '../../../common/entities/base.entity';
import { PolicyStatement } from './policy-statement.entity';

/** The two kinds of policy, worded once here — everything that shows a policy's type reads it from the API. */
// "System-managed" is the OWNERSHIP / protection attribute (`isSystem`): a predefined policy the application provisions and keeps in sync, which nobody edits, deletes or detaches. It is NOT a scope —
// the two scopes are SYSTEM (System Administration) and BUSINESS (Business Administration); a policy of either scope may be system-managed.
export const POLICY_TYPE_LABEL = { system: 'System-managed', custom: 'Custom' } as const;

/**
 * A reusable, named bundle of grants — attached to Roles via RolePolicy (many-to-many). Deleting a
 * Policy that is still attached to any Role is rejected at the service layer (mirrors RoleService's
 * own "can't delete a role with assigned users" precedent) rather than silently cascading, since a
 * silent cascade here would silently revoke access from every role holding it.
 */
@Entity('policies')
export class Policy extends BaseEntity {
  @Column({ unique: true, length: 150 })
  name!: string;

  @Column({ nullable: true, length: 500 })
  description?: string;

  // Set ONLY by IamService.ensureAdminPolicyGrants (the SUPER_ADMIN Policy) and BusinessAdminProvisioningService
  // (the BUSINESS_ADMIN Policy), the boot-time paths that create/reconcile them — never settable via
  // CreatePolicyDto/UpdatePolicyDto, so no session can mark an ordinary policy "system" to make it
  // undeletable, and nobody can create another system-managed policy through the API. IamService.updatePolicy/removePolicy/
  // detachPolicyFromRole all check this flag (never the policy's name) before allowing a mutation —
  // see those methods' own doc comments for the exact enforcement.
  @Column({ name: 'is_system', type: 'boolean', default: false })
  isSystem!: boolean;

  @OneToMany(() => PolicyStatement, (statement) => statement.policy, { cascade: true })
  statements?: PolicyStatement[];

  // Not a column: filled in whenever a policy is loaded, so every response that carries a policy also carries
  // its type wording — the web client never turns `isSystem` into text itself.
  typeLabel?: string;

  @AfterLoad()
  setTypeLabel(): void {
    this.typeLabel = this.isSystem ? POLICY_TYPE_LABEL.system : POLICY_TYPE_LABEL.custom;
  }
}
