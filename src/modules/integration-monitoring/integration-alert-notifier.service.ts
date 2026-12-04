import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { ACTION_CODES } from '../../common/constants/action-codes.constants';
import { formatDateTimeForRecipient, RecipientRegional } from '../../common/utils/format-for-recipient.util';
import { EmailDispatchService } from '../email-template/email-dispatch.service';
import { EMAIL_EVENT, findEmailEvent } from '../email-template/email-events';
import { RolePermissionsService } from '../role-permissions/role-permissions.service';
import { NotificationPolicyService } from '../settings/notification-policy.service';
import { User } from '../user/entities/user.entity';
import { UserRoleService } from '../user-role/user-role.service';
import { IntegrationAlert } from './entities/integration-alert.entity';
import { SEVERITY_LABEL } from './integration-monitoring.constants';

/** A recipient the policy returned no regional entry for (not expected): dates then fall back to the built-in defaults. */
const NO_REGIONAL_CHOICE: RecipientRegional = { timeZone: null, dateFormat: null };

export interface NotifyOutcome {
  /** Active users who may monitor integrations. */
  eligible: number;
  /** Of those, the ones whose notification preferences allow this e-mail. */
  allowed: number;
  sent: number;
  failed: number;
}

/**
 * E-mails an integration alert to the people who monitor integrations: the ACTIVE holders of a role that holds INTEGRATION_MONITOR_VIEW (a Policy-based question, resolved live), minus
 * anybody the notification policy excludes (the system e-mail switch, and the person's own "Meter readings" e-mail preference). Each person is written to in their own language and reads
 * the time in their own zone and date format. Customer mail never comes through here.
 *
 * It never throws: an e-mail problem must not stop the sweep that raised the alert — it is logged and counted, and the alert stays in the application for everyone.
 */
@Injectable()
export class IntegrationAlertNotifierService {
  private readonly logger = new Logger(IntegrationAlertNotifierService.name);

  constructor(
    private readonly dispatch: EmailDispatchService,
    private readonly policy: NotificationPolicyService,
    private readonly rolePermissions: RolePermissionsService,
    private readonly userRoles: UserRoleService,
    @InjectRepository(User) private readonly users: Repository<User>,
  ) {}

  /** The people one batch of alerts goes to (resolved once per batch, not once per alert). */
  async recipients(): Promise<{ users: Array<Pick<User, 'id' | 'email' | 'preferredLanguageCode'>>; regional: Map<number, RecipientRegional>; eligible: number }> {
    const roleIds = await this.rolePermissions.getRoleIdsHoldingAnyAction([ACTION_CODES.INTEGRATION_MONITOR_VIEW]);
    const holders = new Set<number>();
    for (const roleId of roleIds) for (const holder of await this.userRoles.getUsersByRoleId(roleId, true)) holders.add(holder.userId);
    const eligible = holders.size;
    if (eligible === 0) return { users: [], regional: new Map(), eligible };

    const notice = findEmailEvent(EMAIL_EVENT.INTEGRATION_ALERT)?.notificationPolicy ?? { category: 'meterReadings' as const, channel: 'email' as const };
    const allowedIds = await this.policy.allowedRecipients(notice.category, notice.channel, [...holders]);
    if (allowedIds.length === 0) return { users: [], regional: new Map(), eligible };

    const [users, regional] = await Promise.all([
      this.users.find({ where: { id: In(allowedIds), active: true }, select: ['id', 'email', 'preferredLanguageCode'] }),
      this.policy.resolveRegional(allowedIds),
    ]);
    return { users, regional, eligible };
  }

  /** E-mails each alert to each recipient. `alerts` already hold the right to be mailed (see IntegrationAlertService.claimNotification). */
  async notify(alerts: readonly IntegrationAlert[]): Promise<NotifyOutcome> {
    const outcome: NotifyOutcome = { eligible: 0, allowed: 0, sent: 0, failed: 0 };
    if (alerts.length === 0) return outcome;
    try {
      const { users, regional, eligible } = await this.recipients();
      outcome.eligible = eligible;
      outcome.allowed = users.length;
      for (const alert of alerts) {
        const source = typeof alert.details?.sourceName === 'string' ? alert.details.sourceName : '';
        for (const user of users) {
          const result = await this.dispatch.sendForEvent(
            EMAIL_EVENT.INTEGRATION_ALERT,
            { to: user.email, locale: user.preferredLanguageCode, userId: user.id },
            {
              alertTitle: alert.title,
              alertMessage: alert.message,
              alertSeverity: SEVERITY_LABEL[alert.severity],
              alertSource: source,
              alertOpenedAt: formatDateTimeForRecipient(alert.firstSeenAt, regional.get(user.id) ?? NO_REGIONAL_CHOICE),
            },
            { policyChecked: true },
          );
          if (result.sent) outcome.sent += 1;
          else if (!result.skipped) {
            outcome.failed += 1;
            this.logger.error(`Integration alert ${alert.id} could not be e-mailed to user ${user.id}: ${result.error}`);
          }
        }
      }
    } catch (error) {
      this.logger.error(`Integration alert e-mail failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    return outcome;
  }
}
