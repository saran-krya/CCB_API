import { Column, CreateDateColumn, Entity, Index, JoinColumn, ManyToOne, PrimaryGeneratedColumn } from 'typeorm';
import { EmailTemplate } from './email-template.entity';

/**
 * One snapshot of an {@link EmailTemplate}'s content as it stood immediately BEFORE an overwrite — the version
 * history behind Phase 5's "Add email template version history and management". Written by
 * `EmailTemplateService.update()`/`setActive()`/`resetToDefault()`/`restoreVersion()`, always inside the SAME transaction as
 * the overwrite it precedes (never on its own, separate connection — a failed overwrite must never leave an
 * orphaned snapshot, and a successful one must never lose its snapshot). `versionNumber` is sequential per
 * template, starting at 1, assigned while the template row is held under `FOR UPDATE` (see the service), so two
 * concurrent edits of the same template can never be given the same number. Rows here are append-only and
 * never updated or deleted by the application (the same immutable-history convention `audit_logs` already
 * uses — see H3 in the audit remediation tracker) — restoring an old version does not delete or rewrite this
 * row, it only ever adds a new one.
 *
 * This is a genuine "undo history" for one record's content, distinct from the generic `audit_logs` row
 * `EmailTemplateService` already writes on every change: the audit row only ever names WHICH fields changed
 * (`changedFields: string[]`), never the old subject/body text itself — it is a forensic "something changed"
 * trail, not a content history. This table is what actually lets an administrator see, and get back, what a
 * template used to say.
 *
 * The table is created by migration 1797300000000; keep this entity and that migration identical (TypeORM's
 * schema comparison must stay at 0 pending changes).
 */
@Entity('email_template_versions')
@Index('UQ_email_template_versions_template_version', ['templateId', 'versionNumber'], { unique: true })
export class EmailTemplateVersion {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({ name: 'template_id', type: 'int' })
  templateId!: number;

  @ManyToOne(() => EmailTemplate, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'template_id' })
  template?: EmailTemplate;

  /** 1, 2, 3, ... per template — never reused, even across a restore (see the entity's own doc comment). */
  @Column({ name: 'version_number', type: 'int' })
  versionNumber!: number;

  @Column({ name: 'name', type: 'varchar', length: 120 })
  name!: string;

  @Column({ name: 'subject', type: 'varchar', length: 300 })
  subject!: string;

  /** MEDIUMTEXT, matching `EmailTemplate.bodyHtml` — see that entity's own doc comment for why TEXT is not enough. */
  @Column({ name: 'body_html', type: 'mediumtext' })
  bodyHtml!: string;

  @Column({ name: 'body_text', type: 'mediumtext', nullable: true })
  bodyText!: string | null;

  @Column({ name: 'is_active', type: 'boolean' })
  isActive!: boolean;

  /** Who made the change that THIS row's content was replaced by (the actor of the overwrite, not of this row's
   *  own content) — same convention as `EmailTemplate.updatedBy`/`AuditLog.performedBy`: a user id, null for a
   *  system-originated change. Resolved to a name/e-mail for display the same way `AuditLogQueryService` already
   *  does (a LEFT JOIN to `users`, not a denormalised copy), so a later name change is reflected automatically
   *  and a deleted user still shows as "Unknown user #n" rather than silently disappearing. */
  @Column({ name: 'performed_by', type: 'int', nullable: true })
  performedBy!: number | null;

  @CreateDateColumn({ name: 'created_at' })
  createdAt!: Date;
}
