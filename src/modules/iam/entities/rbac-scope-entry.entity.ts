import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm';
import { RbacEntityKind, RbacScope } from '../../../common/constants/rbac-scope.constants';

/**
 * Which RBAC scope a role or a policy belongs to (docs/PLATFORM_RBAC.md). ONE small table beside `roles` and `policies` — it adds no column to either, so every existing role and policy keeps
 * working untouched: only PLATFORM roles and policies have a row here, and everything without a row is, by absence, a BUSINESS role / policy — which is exactly what every role and policy
 * that existed before the scopes is. SUPER_ADMIN and its system policy are the first rows (seeded by the migration and re-asserted on every start by RbacScopeService.ensureProtectedScopes).
 *
 * `entity_id` is the id of the role / policy (the two kinds share the table, so there is no foreign key; RbacScopeService removes a row when its entity is deleted). The scope is a property of
 * the role / policy, stored once — never a tenant, and never derived from a name that someone could rename.
 */
@Entity('rbac_scopes')
@Index('IDX_rbac_scopes_scope', ['scope', 'entityKind'])
export class RbacScopeEntry {
  @PrimaryColumn({ name: 'entity_kind', type: 'varchar', length: 16 })
  entityKind!: RbacEntityKind;

  @PrimaryColumn({ name: 'entity_id', type: 'int' })
  entityId!: number;

  @Column({ name: 'scope', type: 'varchar', length: 16 })
  scope!: RbacScope;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;
}
