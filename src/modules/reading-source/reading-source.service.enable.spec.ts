import { BadRequestException, ForbiddenException } from '@nestjs/common';
import { randomBytes } from 'crypto';
import { standardFileMapping } from '../reading-ingestion/mapping/mapping-validator';
import { ScheduleType } from '../reading-ingestion/reading-source.constants';
import { MqttReadingAdapter } from './adapters/mqtt.adapter';
import { ReadingSourceAdapterRegistry } from './adapters/reading-source-adapter.registry';
import { RestPullAdapter } from './adapters/rest-pull.adapter';
import { SftpReadingAdapter } from './adapters/sftp-reading.adapter';
import { WebhookReadingAdapter } from './adapters/webhook.adapter';
import { BUSINESS_ACCESS, FULL_ACCESS, PLATFORM_ACCESS } from './reading-source-connection';
import { ReadingSourceService, WEBHOOK_HAS_NOTHING_TO_TEST, WEBHOOK_NOT_ENABLED_AT_CREATION, WEBHOOK_SECRET_REQUIRED } from './reading-source.service';

/**
 * Switching a source on or off, and what a source type is allowed to carry — enforced at the SERVICE (the route's permission is one lock, this is the other):
 *   - enable / disable / pause / resume are the business's (READING_SOURCE_MANAGE); a caller that only holds the connection permission is refused, naming what it tried;
 *   - a webhook source is switched on only after its secret has been generated and stored — never when it is registered, never by the enable action, never by an update;
 *   - retries belong to a source that is pulled: a pushed or streamed one stores none, whatever a (stale) form sends;
 *   - a webhook source has nothing to test before it exists.
 */

const MAPPING = { ...standardFileMapping({ strict: true }), format: 'json', recordsPath: '$.data[*]' } as unknown as Record<string, unknown>;
const RETRY = { maxAttempts: 3, baseDelayMs: 500, maxDelayMs: 5000 };
const MQTT_CONNECTION = { brokerUrl: 'mqtts://broker.example.com:8883', topics: ['site/+/readings'] };
const REST_CONNECTION = { baseUrl: 'https://api.example.com/v1/readings' };

class FakeTable {
  rows: any[] = [];
  private next = 1;
  exist = jest.fn(async ({ where }: any) => this.rows.some((r) => r.code === where.code));
  create = (entity: any) => ({ ...entity });
  save = jest.fn(async (entity: any) => {
    if (!entity.id) {
      entity.id = this.next++;
      entity.createdAt = new Date();
      this.rows.push(entity);
    }
    entity.updatedAt = new Date();
    return entity;
  });
  find = jest.fn(async () => this.rows);
  findOne = jest.fn(async ({ where }: any) => this.rows.find((r) => r.id === where.id) ?? null);
  update = jest.fn(async (id: number, patch: Record<string, unknown>) => {
    Object.assign(this.rows.find((r) => r.id === id) ?? {}, patch);
  });
  createQueryBuilder = () => {
    let one: number | null = null;
    let ids: number[] = [];
    const qb: any = {
      select: () => qb,
      addSelect: () => qb,
      where: (_sql: string, params: any) => {
        if (params?.id !== undefined) one = params.id;
        if (params?.ids) ids = params.ids;
        return qb;
      },
      getOne: async () => this.rows.find((r) => r.id === one) ?? null,
      getMany: async () => this.rows.filter((r) => ids.includes(r.id)),
    };
    return qb;
  };
}

function build() {
  const table = new FakeTable();
  const audit = { record: jest.fn().mockResolvedValue(undefined) };
  const legacy = { envSummary: () => ({}) };
  const registry = new ReadingSourceAdapterRegistry([new RestPullAdapter(), new WebhookReadingAdapter(), new SftpReadingAdapter(() => ({}) as never), new MqttReadingAdapter(() => ({}) as never)]);
  const service = new ReadingSourceService(table as never, {} as never, { count: jest.fn() } as never, {} as never, {} as never, registry, {} as never, {} as never, legacy as never, audit as never);
  return { service, table, audit };
}

const business = { name: 'Main HES', mapping: MAPPING };

describe('enabling, disabling and pausing a reading source', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = randomBytes(32).toString('base64');
  });

  describe('a webhook source is switched on only once its secret has been generated and stored', () => {
    const registerWebhook = async (service: ReadingSourceService) => (await service.create({ code: 'hook-main', adapterKey: 'webhook', ...business } as never, 1, BUSINESS_ACCESS)).id;

    it('cannot be registered switched on — even by a caller who may do everything — and nothing is saved', async () => {
      const { service, table } = build();
      await expect(service.create({ code: 'hook-main', adapterKey: 'webhook', ...business, enabled: true } as never, 1, FULL_ACCESS)).rejects.toThrow(WEBHOOK_NOT_ENABLED_AT_CREATION);
      expect(table.rows).toHaveLength(0);
    });

    it('is registered switched off, with no schedule to poll (a push source is called by its sender)', async () => {
      const { service, table } = build();
      const id = await registerWebhook(service);
      expect(table.rows[0]).toMatchObject({ id, enabled: false, scheduleType: ScheduleType.PUSH, scheduleValue: null, retryPolicy: null });
    });

    it('is refused by the Enable action while no secret exists — and says who can fix it', async () => {
      const { service, table } = build();
      const id = await registerWebhook(service);
      const attempt = service.setEnabled(id, true, 5, BUSINESS_ACCESS);
      await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
      await expect(attempt).rejects.toThrow(WEBHOOK_SECRET_REQUIRED);
      expect(table.rows[0].enabled).toBe(false);
      expect(WEBHOOK_SECRET_REQUIRED).toMatch(/platform administrator/);
    });

    it('is refused by an update that switches it on while no secret exists', async () => {
      const { service, table } = build();
      const id = await registerWebhook(service);
      await expect(service.update(id, { enabled: true } as never, 5, BUSINESS_ACCESS)).rejects.toThrow(WEBHOOK_SECRET_REQUIRED);
      expect(table.rows[0].enabled).toBe(false);
    });

    it('can be switched on once the secret exists — by the Enable action and by an update — and the secret is stored encrypted, never in the clear', async () => {
      const { service, table } = build();
      const id = await registerWebhook(service);
      const issued = await service.generateWebhookSecret(id, 1, PLATFORM_ACCESS);
      expect(issued.secret).toMatch(/^[0-9a-f]{64}$/);
      expect(table.rows[0].webhookSecretEncrypted).toEqual(expect.any(String));
      expect(table.rows[0].webhookSecretEncrypted).not.toContain(issued.secret);

      await expect(service.setEnabled(id, true, 5, BUSINESS_ACCESS)).resolves.toMatchObject({ enabled: true, webhook: { configured: true } });
      await service.setEnabled(id, false, 5, BUSINESS_ACCESS);
      expect(table.rows[0].enabled).toBe(false);
      await expect(service.update(id, { enabled: true } as never, 5, BUSINESS_ACCESS)).resolves.toMatchObject({ enabled: true });
    });

    it('switching it OFF never needs a secret (an administrator must always be able to stop a source)', async () => {
      const { service, table } = build();
      const id = await registerWebhook(service);
      table.rows[0].enabled = true; // a source that was switched on before this rule existed
      await expect(service.setEnabled(id, false, 5, BUSINESS_ACCESS)).resolves.toMatchObject({ enabled: false });
    });

    it('a source that is pulled or streamed is not held to it', async () => {
      const { service } = build();
      const rest = await service.create({ code: 'rest-main', adapterKey: 'rest_pull', ...business, config: REST_CONNECTION, scheduleType: ScheduleType.INTERVAL, scheduleValue: '60' } as never, 1, FULL_ACCESS);
      await expect(service.setEnabled(rest.id, true, 5, BUSINESS_ACCESS)).resolves.toMatchObject({ enabled: true });
      const mqtt = await service.create({ code: 'mqtt-main', adapterKey: 'mqtt', ...business, config: MQTT_CONNECTION } as never, 1, FULL_ACCESS);
      await expect(service.setEnabled(mqtt.id, true, 5, BUSINESS_ACCESS)).resolves.toMatchObject({ enabled: true });
    });
  });

  describe('who may switch a source on and off', () => {
    it.each([
      ['enable', (s: ReadingSourceService, id: number) => s.setEnabled(id, true, 1, PLATFORM_ACCESS), ['enable']],
      ['disable', (s: ReadingSourceService, id: number) => s.setEnabled(id, false, 1, PLATFORM_ACCESS), ['disable']],
      ['pause', (s: ReadingSourceService, id: number) => s.pause(id, 1, PLATFORM_ACCESS), ['pause']],
      ['resume', (s: ReadingSourceService, id: number) => s.resume(id, 1, PLATFORM_ACCESS), ['resume']],
    ])('the platform administrator (connection only) cannot %s a source — refused at the service, naming what it tried, nothing changed', async (_label, act, fields) => {
      const { service, table, audit } = build();
      const created = await service.create({ code: 'rest-main', adapterKey: 'rest_pull', ...business, config: REST_CONNECTION, scheduleType: ScheduleType.INTERVAL, scheduleValue: '60' } as never, 1, FULL_ACCESS);
      table.rows[0].paused = true;
      table.update.mockClear();
      audit.record.mockClear();

      const attempt = act(service, created.id);
      await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
      await expect(attempt).rejects.toMatchObject({ response: { code: 'READING_SOURCE_BUSINESS_FORBIDDEN', fields } });
      expect(table.update).not.toHaveBeenCalled();
      expect(audit.record).not.toHaveBeenCalled();
    });

    it('the business administrator, and a caller holding both permissions, may', async () => {
      const { service } = build();
      const created = await service.create({ code: 'rest-main', adapterKey: 'rest_pull', ...business, config: REST_CONNECTION, scheduleType: ScheduleType.INTERVAL, scheduleValue: '60' } as never, 1, FULL_ACCESS);
      await expect(service.setEnabled(created.id, true, 5, BUSINESS_ACCESS)).resolves.toMatchObject({ enabled: true });
      await expect(service.pause(created.id, 5, BUSINESS_ACCESS)).resolves.toMatchObject({ paused: true });
      await expect(service.resume(created.id, 5, FULL_ACCESS)).resolves.toMatchObject({ paused: false });
      await expect(service.setEnabled(created.id, false, 5, FULL_ACCESS)).resolves.toMatchObject({ enabled: false });
    });

    it('a source cannot be switched on without a valid mapping, whoever asks', async () => {
      const { service } = build();
      const created = await service.create({ code: 'rest-main', adapterKey: 'rest_pull', name: 'No mapping', config: REST_CONNECTION, scheduleType: ScheduleType.INTERVAL, scheduleValue: '60' } as never, 1, FULL_ACCESS);
      await expect(service.setEnabled(created.id, true, 5, BUSINESS_ACCESS)).rejects.toMatchObject({ response: { issues: [{ path: 'mapping' }] } });
    });
  });

  describe('retries belong to a source that is pulled', () => {
    it('a pushed or streamed source stores none, whatever the form sends; a pulled one keeps its policy', async () => {
      const { service, table } = build();
      await service.create({ code: 'rest-main', adapterKey: 'rest_pull', ...business, config: REST_CONNECTION, scheduleType: ScheduleType.INTERVAL, scheduleValue: '60', retryPolicy: RETRY } as never, 1, FULL_ACCESS);
      await service.create({ code: 'mqtt-main', adapterKey: 'mqtt', ...business, config: MQTT_CONNECTION, retryPolicy: RETRY } as never, 1, FULL_ACCESS);
      await service.create({ code: 'hook-main', adapterKey: 'webhook', ...business, retryPolicy: RETRY } as never, 1, FULL_ACCESS);
      expect(table.rows.map((r) => [r.code, r.retryPolicy])).toEqual([
        ['rest-main', RETRY],
        ['mqtt-main', null],
        ['hook-main', null],
      ]);
    });

    it('an update from a stale form cannot give a streamed source a policy, and one stored by an older form is neither checked nor used', async () => {
      const { service, table } = build();
      const mqtt = await service.create({ code: 'mqtt-main', adapterKey: 'mqtt', ...business, config: MQTT_CONNECTION } as never, 1, FULL_ACCESS);
      await service.update(mqtt.id, { retryPolicy: RETRY, breakerThreshold: 7 } as never, 5, BUSINESS_ACCESS);
      expect(table.rows[0].retryPolicy).toBeNull();
      expect(table.rows[0].breakerThreshold).toBe(7); // the automatic pause still applies to a stream

      table.rows[0].retryPolicy = { maxAttempts: 99, baseDelayMs: 1, maxDelayMs: 1 }; // nonsense an older form stored
      await expect(service.update(mqtt.id, { name: 'Renamed' } as never, 5, BUSINESS_ACCESS)).resolves.toMatchObject({ name: 'Renamed' });
    });
  });

  describe('testing a source that is not saved yet', () => {
    it('a webhook source has nothing to test: it is called by its sender, and a "no secret yet" answer would only mislead', async () => {
      const { service } = build();
      await expect(service.testDraft({ adapterKey: 'webhook', config: {} } as never, 1)).rejects.toThrow(WEBHOOK_HAS_NOTHING_TO_TEST);
    });
  });
});
