import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import { RBAC_SCOPE, RbacScope } from '../../common/constants/rbac-scope.constants';
import { ACTIVE_EMAIL_EVENTS, EMAIL_EVENT_OWNER } from './email-events';

/** The staged migration that adds `email_templates.scope` (src/migrations-pending). */
export const EMAIL_TEMPLATE_SCOPE_MIGRATION = '1799400000000-AddEmailTemplateScope';

export const EMAIL_TEMPLATE_SCOPE_MESSAGE = {
  NOT_INSTALLED: `A new e-mail template needs to be created in one administration area (System or Business) and the scope column is not there yet: apply the staged migration ${EMAIL_TEMPLATE_SCOPE_MIGRATION} (src/migrations-pending), restart the API, and try again.`,
} as const;

/**
 * Which side each BUILT-IN template key belongs to, from the one reliable evidence there is: the events that send it. A key that a SYSTEM event (staff invitations and reminders, account activation,
 * password recovery) uses by default is the System's — even when a business event also lists it; every other key an event uses by default is the Business's. A key no event defaults to is NOT
 * in the map: it is never guessed.
 */
export function builtInTemplateScopes(): Map<string, RbacScope> {
  const scopes = new Map<string, RbacScope>();
  for (const event of ACTIVE_EMAIL_EVENTS) {
    const key = event.defaultTemplateKey;
    if (!key) continue;
    if (event.owner === EMAIL_EVENT_OWNER.PLATFORM) scopes.set(key, RBAC_SCOPE.SYSTEM);
    else if (!scopes.has(key)) scopes.set(key, RBAC_SCOPE.BUSINESS);
  }
  return scopes;
}

/**
 * THE STORED SCOPE OF AN E-MAIL TEMPLATE (`email_templates.scope`, SYSTEM or BUSINESS; NULL = not classified). A template belongs to exactly one administration area, and a key keeps one scope for all its languages.
 *
 * Read and written with SQL of its own, never through the entity's ordinary queries: the column is added by a STAGED migration, and until it is applied everything must keep working — the built-in
 * templates are classified from the events that use them (builtInTemplateScopes, also what `backfillBuiltIns` stores at start), and only the creation of a NEW custom template, which has to be
 * stamped with the creator's area, is refused (503 naming the migration). A custom template that nobody can prove the scope of stays NULL: it is kept, never deleted or guessed, and neither
 * administration area lists or reaches it (docs/EMAIL_ARCHITECTURE.md says how to classify it).
 */
@Injectable()
export class EmailTemplateScopeService {
  private readonly logger = new Logger(EmailTemplateScopeService.name);
  private installed = false;
  private checkedAt = 0;

  constructor(@InjectDataSource() private readonly dataSource: DataSource) {}

  /** Whether the `scope` column exists. Remembered once true; asked again at most every 30 seconds while false (the migration may be applied while the API runs). */
  async isInstalled(): Promise<boolean> {
    if (this.installed) return true;
    const now = Date.now();
    if (now - this.checkedAt < 30_000) return false;
    this.checkedAt = now;
    try {
      const rows: unknown[] = await this.dataSource.query(
        "SELECT 1 FROM information_schema.columns WHERE table_schema = DATABASE() AND table_name = 'email_templates' AND column_name = 'scope' LIMIT 1",
      );
      this.installed = rows.length > 0;
    } catch {
      this.installed = false;
    }
    return this.installed;
  }

  async assertInstalled(): Promise<void> {
    if (!(await this.isInstalled())) throw new ServiceUnavailableException(EMAIL_TEMPLATE_SCOPE_MESSAGE.NOT_INSTALLED);
  }

  /** The stored scope of every classified key (empty before the migration). A value that is not SYSTEM or BUSINESS is ignored — it classifies nothing. */
  async storedScopes(): Promise<Map<string, RbacScope>> {
    const scopes = new Map<string, RbacScope>();
    if (!(await this.isInstalled())) return scopes;
    const rows: Array<{ k: string; s: string | null }> = await this.dataSource.query('SELECT DISTINCT template_key AS k, scope AS s FROM email_templates WHERE scope IS NOT NULL');
    for (const row of rows) {
      if (row.s === RBAC_SCOPE.SYSTEM || row.s === RBAC_SCOPE.BUSINESS) {
        // a key whose rows disagree (never written by this code) is the System's — the more protected side
        if (!scopes.has(row.k) || row.s === RBAC_SCOPE.SYSTEM) scopes.set(row.k, row.s);
      }
    }
    return scopes;
  }

  /** Stamps every row of `key` that has no scope yet. Never overwrites a scope that is set, and never moves `updated_at` (classifying a template is not editing it — the column would otherwise update itself). */
  async assign(key: string, scope: RbacScope): Promise<void> {
    await this.assertInstalled();
    await this.dataSource.query('UPDATE email_templates SET scope = ?, updated_at = updated_at WHERE template_key = ? AND scope IS NULL', [scope, key]);
  }

  /** Classifies the built-in templates (from the events that send them) that have no scope yet; idempotent, and a no-op before the migration. Returns how many rows it stamped. */
  async backfillBuiltIns(): Promise<number> {
    if (!(await this.isInstalled())) return 0;
    let stamped = 0;
    for (const [key, scope] of builtInTemplateScopes()) {
      const result: { affectedRows?: number } = await this.dataSource.query('UPDATE email_templates SET scope = ?, updated_at = updated_at WHERE template_key = ? AND scope IS NULL', [scope, key]);
      stamped += Number(result?.affectedRows ?? 0);
    }
    if (stamped > 0) this.logger.log(`${stamped} built-in e-mail template row(s) were classified as System or Business from the events that send them.`);
    return stamped;
  }
}
