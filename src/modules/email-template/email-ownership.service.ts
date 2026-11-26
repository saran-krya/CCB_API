import { ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import { AuthenticatedUser } from '../../auth/interfaces/authenticated-user.interface';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { RBAC_SCOPE, RbacScope } from '../../common/constants/rbac-scope.constants';
import { actorFrom, workingScope } from '../../common/security/actor';
import { RolePermissionsService } from '../role-permissions/role-permissions.service';
import { EmailEventBindingService } from './email-event-binding.service';
import { EmailTemplateScopeService } from './email-template-scope.service';
import { EMAIL_EVENT_MESSAGE } from './email-event.constants';
import { ACTIVE_EMAIL_EVENTS, EMAIL_EVENT_OWNER, EmailEventDefinition, EmailEventOwner, findEmailEvent } from './email-events';

/**
 * Who administers which e-mail (docs/EMAIL_ARCHITECTURE.md). The SMTP connection is one, global and the platform administrator's alone; what is SAID through it is split by the
 * OWNER of the event (EMAIL_EVENT_OWNER, declared on each event definition):
 *   - PLATFORM events — staff invitations and their reminders, account activation, password recovery (system / authentication / account / security mail) — and the templates they use:
 *     the platform administrator (SUPER_ADMIN, EMAIL_PLATFORM_MANAGE);
 *   - BUSINESS events — customer, billing, service-agreement, workflow and operations mail — and the templates they use: the business administrator (BUSINESS_ADMIN) and the roles it
 *     delegates the business e-mail permissions to (EMAIL_TEMPLATE_*, EMAIL_EVENT_*).
 * The two sides are SEPARATE, and a permission alone never reaches across: the access is the caller's PERMISSIONS masked by the administration area the REQUEST works in (the System scope or the Business scope).
 * A SYSTEM_ADMIN works in the System scope, a BUSINESS_ADMIN (or a business role) in the Business scope — whatever the request says — and the SUPER_ADMIN, the one cross-scope identity, in the
 * scope its request names (`?scope=system|business`, System when it names none): in the System area it reaches System e-mail only although it also holds the business codes, and in the
 * Business area Business e-mail only (common/security/actor.ts workingScope — the same rule as Users, Roles and Policies).
 *
 * A TEMPLATE belongs to exactly one side. The built-in ones by the events that send them (a key a System event uses by default or is assigned to is the System's; one only a business event uses
 * is the Business's), a custom one by the scope stamped on it when it was created (EmailTemplateScopeService — `email_templates.scope`), which is never changed by who later assigns it. A template
 * no event uses and no scope was stamped on is UNCLASSIFIED: it is kept, but it is in neither side's list and neither side can open or assign it.
 *
 * The caller's permissions are read from the live permission set once per request: `platform` ⇔ holds EMAIL_PLATFORM_MANAGE; `business` ⇔ holds any business e-mail code. The routes carry the
 * matching @Permission (the platform code OR the business code); this service is the second wall, deciding by OWNER and by the request's scope.
 */
export interface EmailAccess {
  /** Holds EMAIL_PLATFORM_MANAGE AND works in the System scope: may administer the System events and templates. */
  platform: boolean;
  /** Holds a business e-mail permission (EMAIL_TEMPLATE_*, EMAIL_EVENT_*) AND works in the Business scope: may administer the Business events and templates. */
  business: boolean;
}

/** The business administrator (or a delegated role): the business e-mail, never the platform's. */
export const BUSINESS_EMAIL_ACCESS: EmailAccess = Object.freeze({ platform: false, business: true });
/** The platform administrator: the platform e-mail, never the business's. */
export const PLATFORM_EMAIL_ACCESS: EmailAccess = Object.freeze({ platform: true, business: false });
/** A caller that holds both kinds of permission, or an internal caller that did its own checks. */
export const FULL_EMAIL_ACCESS: EmailAccess = Object.freeze({ platform: true, business: true });
/** No e-mail permission at all (a route's own @Permission refuses such a caller before this is ever asked). */
export const NO_EMAIL_ACCESS: EmailAccess = Object.freeze({ platform: false, business: false });

export const EMAIL_OWNERSHIP_MESSAGE = {
  PLATFORM_EVENT: 'This e-mail event is a platform (system, authentication or security) message: only the platform administrator can administer it.',
  PLATFORM_TEMPLATE: 'This e-mail template is used by a platform (system, authentication or security) message: only the platform administrator can administer it.',
  BUSINESS_EVENT: 'This e-mail event is a business (customer, billing, workflow or operations) message: only the business administrator can administer it. The platform administrator has no access to business e-mail.',
  BUSINESS_TEMPLATE: 'This e-mail template is used by a business message: only the business administrator can administer it. The platform administrator has no access to business e-mail.',
  UNCLASSIFIED_TEMPLATE: 'This e-mail template does not belong to System or Business Administration yet, so neither can administer it. It is kept as it is; classify it first (docs/EMAIL_ARCHITECTURE.md).',
  PLATFORM_SETTINGS: 'The e-mail branding is a System Administration setting: it is not available in Business Administration.',
  NO_ACCESS: 'You have no e-mail permission in this administration area.',
} as const;

/** Who the e-mail templates of each side are: the keys used by a platform event, and the keys used by a business event and by no platform event. */
export interface TemplateOwners {
  platform: ReadonlySet<string>;
  business: ReadonlySet<string>;
}

@Injectable()
export class EmailOwnershipService {
  constructor(
    private readonly rolePermissions: RolePermissionsService,
    private readonly bindings: EmailEventBindingService,
    private readonly scopes: EmailTemplateScopeService,
  ) {}

  /** The administration area THIS request works in — never taken from the client alone: a SUPER_ADMIN's request names it (`?scope=`, System when none), everybody else's is its own (a platform role: System, any other: Business). */
  private scopeOf(user: AuthenticatedUser): RbacScope | undefined {
    try {
      return workingScope(actorFrom(user));
    } catch {
      return undefined; // a customer principal, or none: it has no administration area
    }
  }

  /** The caller's access: its live permissions (roles and the user's own inline policies) MASKED by the area the request works in — a permission of the other area grants nothing here. No principal, no live role, or no area: no access. */
  async accessOf(user?: AuthenticatedUser): Promise<EmailAccess> {
    const roleIds = user ? (user.roleIds ?? [user.roleId]) : [];
    if (!user || roleIds.length === 0) return NO_EMAIL_ACCESS;
    const area = this.scopeOf(user);
    if (area === undefined) return NO_EMAIL_ACCESS;
    const [platform, business] = await Promise.all([
      this.rolePermissions.rolesHaveAction(roleIds, ACTION_CODES.EMAIL_PLATFORM_MANAGE, user?.sub),
      this.rolePermissions.rolesHaveAnyAction(
        roleIds,
        [ACTION_CODES.EMAIL_TEMPLATE_VIEW, ACTION_CODES.EMAIL_TEMPLATE_MANAGE, ACTION_CODES.EMAIL_EVENT_VIEW, ACTION_CODES.EMAIL_EVENT_ASSIGN],
        user?.sub,
      ),
    ]);
    // the mask: a permission counts only in its own area
    const mayPlatform = platform && area === RBAC_SCOPE.SYSTEM;
    const mayBusiness = business && area === RBAC_SCOPE.BUSINESS;
    return mayPlatform ? (mayBusiness ? FULL_EMAIL_ACCESS : PLATFORM_EMAIL_ACCESS) : mayBusiness ? BUSINESS_EMAIL_ACCESS : NO_EMAIL_ACCESS;
  }

  /** 403 unless the request works in the System area with the platform permission — for the System-only surfaces (the e-mail branding) a SUPER_ADMIN in Business Administration must not reach. */
  assertPlatformAccess(access: EmailAccess): void {
    if (!access.platform) throw new ForbiddenException(EMAIL_OWNERSHIP_MESSAGE.PLATFORM_SETTINGS);
  }

  private mayAdminOwner(access: EmailAccess, owner: EmailEventOwner): boolean {
    return owner === EMAIL_EVENT_OWNER.PLATFORM ? access.platform : access.business;
  }

  // ── events ──────────────────────────────────────────────────────────────────────────────────────────────────────

  /** The owner of an event, or undefined for a code no event has. */
  ownerOfEvent(code: string): EmailEventOwner | undefined {
    return findEmailEvent(code)?.owner;
  }

  /** 404 for an unknown event; 403 when the event belongs to the other side (a platform event for a business caller, a business event for the platform administrator). */
  assertMayAdminEvent(access: EmailAccess, code: string): EmailEventDefinition {
    const event = findEmailEvent(code);
    if (!event) throw new NotFoundException(EMAIL_EVENT_MESSAGE.UNKNOWN_EVENT);
    if (!this.mayAdminOwner(access, event.owner)) {
      throw new ForbiddenException(event.owner === EMAIL_EVENT_OWNER.PLATFORM ? EMAIL_OWNERSHIP_MESSAGE.PLATFORM_EVENT : EMAIL_OWNERSHIP_MESSAGE.BUSINESS_EVENT);
    }
    return event;
  }

  /** The events the caller may see: the platform-owned ones for the platform administrator, the business-owned ones for the business side, both for a caller holding both. */
  visibleEvents<T extends { code: string }>(access: EmailAccess, events: readonly T[]): T[] {
    return events.filter((event) => {
      const owner = findEmailEvent(event.code)?.owner;
      return owner !== undefined && this.mayAdminOwner(access, owner);
    });
  }

  // ── templates ───────────────────────────────────────────────────────────────────────────────────────────────────

  /** Which template keys each side owns now: derived from the events' built-in defaults and current assignments. A key used by a platform event is the platform's even when a business event also uses it. */
  async templateOwners(): Promise<TemplateOwners> {
    const effective = await this.bindings.getAllEffective();
    const platform = new Set<string>();
    const business = new Set<string>();
    for (const event of ACTIVE_EMAIL_EVENTS) {
      const target = event.owner === EMAIL_EVENT_OWNER.PLATFORM ? platform : business;
      if (event.defaultTemplateKey) target.add(event.defaultTemplateKey);
      const assigned = effective.find((entry) => entry.eventCode === event.code)?.templateKey;
      if (assigned) target.add(assigned);
    }
    for (const key of platform) business.delete(key);
    // A custom template no event uses is classified by the scope stamped on it when it was created. The events win: a key a System event uses is the System's whatever was stamped.
    for (const [key, scope] of await this.scopes.storedScopes()) {
      if (platform.has(key) || business.has(key)) continue;
      (scope === RBAC_SCOPE.SYSTEM ? platform : business).add(key);
    }
    return { platform, business };
  }

  /** Whether the caller may administer the template `key`, given who owns the templates. A template of neither side (unclassified) is nobody's to administer — it is kept, not guessed. */
  canAdminTemplate(access: EmailAccess, key: string, owners: TemplateOwners): boolean {
    if (owners.platform.has(key)) return access.platform;
    if (owners.business.has(key)) return access.business;
    return false;
  }

  async ownerOfTemplateKey(key: string): Promise<EmailEventOwner | null> {
    const owners = await this.templateOwners();
    return owners.platform.has(key) ? EMAIL_EVENT_OWNER.PLATFORM : owners.business.has(key) ? EMAIL_EVENT_OWNER.BUSINESS : null;
  }

  /** 403 when the template (by key) belongs to the other side. */
  async assertMayAdminTemplateKey(access: EmailAccess, key: string): Promise<void> {
    const owners = await this.templateOwners();
    if (this.canAdminTemplate(access, key, owners)) return;
    throw new ForbiddenException(
      owners.platform.has(key) ? EMAIL_OWNERSHIP_MESSAGE.PLATFORM_TEMPLATE : owners.business.has(key) ? EMAIL_OWNERSHIP_MESSAGE.BUSINESS_TEMPLATE : EMAIL_OWNERSHIP_MESSAGE.UNCLASSIFIED_TEMPLATE,
    );
  }

  /**
   * What creating the template `key` needs, decided BEFORE anything is written, and the scope the new row is stamped with. A key one side already owns (a new language of a built-in or of a custom template)
   * is the caller's to add to only when it is that side's, and the row takes that side's scope — so every language of a key carries the same one; this needs no column (the stamp is skipped while it is
   * missing, the key is classified by its events or its other rows). A NEW key belongs to the area the request works in, which the caller must hold the e-mail permission of, and the stamp needs the scope
   * column (503 naming the migration while it is missing).
   */
  async scopeForCreate(access: EmailAccess, key: string): Promise<RbacScope> {
    const owners = await this.templateOwners();
    if (owners.platform.has(key) || owners.business.has(key)) {
      await this.assertMayAdminTemplateKey(access, key);
      return owners.platform.has(key) ? RBAC_SCOPE.SYSTEM : RBAC_SCOPE.BUSINESS;
    }
    const scope = access.platform ? RBAC_SCOPE.SYSTEM : access.business ? RBAC_SCOPE.BUSINESS : null;
    if (scope === null) throw new ForbiddenException(EMAIL_OWNERSHIP_MESSAGE.NO_ACCESS);
    await this.scopes.assertInstalled();
    return scope;
  }

  /** Stamps the rows of a just-created key that have no scope with its area; nothing to do on a database the scope migration has not reached (a new key was refused before it was created). */
  async stampScope(key: string, scope: RbacScope): Promise<void> {
    if (!(await this.scopes.isInstalled())) return;
    await this.scopes.assign(key, scope);
  }

  /** The rows the caller may see: the platform-owned (and unassigned) templates for the platform administrator, the business-owned (and unassigned) for the business side. */
  async visibleTemplates<T extends { key: string }>(access: EmailAccess, rows: readonly T[]): Promise<T[]> {
    const owners = await this.templateOwners();
    return rows.filter((row) => this.canAdminTemplate(access, row.key, owners));
  }

  /** Assigning `templateKey` to the event: the event must be the caller's side's AND the template must be administrable by the caller — a platform template cannot be repurposed for a business event by the business side, nor a business template for a platform event by the platform side. */
  async assertMayAssign(access: EmailAccess, eventCode: string, templateKey: string | undefined): Promise<void> {
    this.assertMayAdminEvent(access, eventCode);
    if (templateKey !== undefined) await this.assertMayAdminTemplateKey(access, templateKey);
  }
}
