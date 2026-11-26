import { EmailEventDefinition, unsupportedPlaceholders } from './email-events';
import { DEFAULT_EMAIL_LOCALE } from './email-template.constants';
import type { RenderableTemplate } from './template-renderer';

/** A template that can be sent right now, in one language: an active stored one, or the built-in default of that key and language. */
export interface UsableTemplate extends RenderableTemplate {
  key: string;
  locale: string;
  /** `stored`: an active row of `email_templates` (possibly edited). `shipped`: the built-in text that ships with the application. */
  source: 'stored' | 'shipped';
}

/** Finds the usable template of a key in a language, or null. A lookup that does not find anything must say so, never throw. */
export type TemplateLookup = (key: string, locale: string) => Promise<UsableTemplate | null> | UsableTemplate | null;

export type TemplateResolution =
  | {
      ok: true;
      template: UsableTemplate;
      /** True when the template is the one assigned to the event (in the recipient's language or in English); false when it is the event's default. */
      assigned: boolean;
      /** True when something earlier in the order was passed over — the recipient's language of the assigned template, or the assigned template itself. */
      fellBack: boolean;
      /** What was passed over and why, in order. */
      skipped: string[];
    }
  | { ok: false; error: string; skipped: string[] };

/**
 * Chooses the template an event sends, in this order and no other:
 *   1. the assigned template, in the recipient's language;
 *   2. the assigned template, in English;
 *   3. the event's default built-in template, in the recipient's language;
 *   4. the event's default built-in template, in English;
 *   5. nothing: the caller fails clearly. It never falls back to a template that is not the assigned one or the event's own default.
 *
 * A candidate is passed over when it is not usable (no active stored row and no built-in text) or when it uses a placeholder the event does not
 * supply (it would be sent with a blank in that place). Pure and shared: the real send, the preview, the test send and the screen's "what would
 * be used" all go through it, so they can never disagree.
 */
export async function resolveTemplateChain(
  event: EmailEventDefinition,
  assignedKey: string | null,
  locale: string,
  lookup: TemplateLookup,
): Promise<TemplateResolution> {
  const keys: Array<{ key: string; assigned: boolean }> = [];
  if (assignedKey) keys.push({ key: assignedKey, assigned: true });
  if (event.defaultTemplateKey && event.defaultTemplateKey !== assignedKey) keys.push({ key: event.defaultTemplateKey, assigned: false });

  const languages = locale === DEFAULT_EMAIL_LOCALE ? [DEFAULT_EMAIL_LOCALE] : [locale, DEFAULT_EMAIL_LOCALE];
  const skipped: string[] = [];

  for (const { key, assigned } of keys) {
    for (const language of languages) {
      const template = await lookup(key, language);
      if (!template) {
        skipped.push(`${key} (${language}): no active template`);
        continue;
      }
      const unsupported = unsupportedPlaceholders(event, template.subject, template.bodyHtml, template.bodyText);
      if (unsupported.length > 0) {
        skipped.push(`${key} (${language}): uses ${unsupported.map((name) => `{{${name}}}`).join(', ')}, which the event does not supply`);
        continue;
      }
      return { ok: true, template, assigned, fellBack: skipped.length > 0, skipped };
    }
  }

  return {
    ok: false,
    error: `No usable e-mail template for the event ${event.code} in ${locale}${skipped.length > 0 ? `: ${skipped.join('; ')}` : ''}`,
    skipped,
  };
}
