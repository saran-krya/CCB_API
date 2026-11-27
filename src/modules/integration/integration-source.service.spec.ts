import { BadRequestException, ConflictException, ForbiddenException, NotFoundException } from '@nestjs/common';
import { IntegrationSourceService, INTERNAL_MANUAL_SOURCE_CODE } from './integration-source.service';
import { IntegrationSourceType, ProviderKey } from './entities/integration-source.entity';
import { BUSINESS_ACCESS, BUSINESS_FULL_ACCESS, PLATFORM_ACCESS } from './integration-source-access';
import * as connectionTestUtil from '../../common/utils/connection-test.util';
import { decryptSecret, encryptSecret } from '../../common/utils/encryption.util';

/**
 * Phase 1 of the source/status architecture (see docs/SOURCE_REGISTRY_FOUNDATION.md). `ENCRYPTION_KEY` is
 * set/restored the same way smtp-config.service.spec.ts already does, for the same reason: authConfig is
 * encrypted with the real `encryptSecret`/`decryptSecret` (AES-256-GCM), which throws without a configured key.
 */
describe('IntegrationSourceService (Phase 1)', () => {
  let service: IntegrationSourceService;
  let sources: { findOne: jest.Mock; find: jest.Mock; save: jest.Mock; create: jest.Mock; delete: jest.Mock };
  let audit: { record: jest.Mock };
  let originalKey: string | undefined;

  beforeAll(() => {
    originalKey = process.env.ENCRYPTION_KEY;
    process.env.ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
  });

  afterAll(() => {
    if (originalKey === undefined) delete process.env.ENCRYPTION_KEY;
    else process.env.ENCRYPTION_KEY = originalKey;
  });

  beforeEach(() => {
    sources = {
      findOne: jest.fn(),
      find: jest.fn().mockResolvedValue([]),
      save: jest.fn((e) => ({ id: 1, createdAt: new Date(), updatedAt: new Date(), ...e })),
      create: jest.fn((e) => e),
      delete: jest.fn().mockResolvedValue(undefined),
    };
    audit = { record: jest.fn().mockResolvedValue(undefined) };
    service = new IntegrationSourceService(sources as never, audit as never);
  });

  describe('onModuleInit — seeding the built-in Manual source', () => {
    it('creates the INTERNAL_MANUAL row when none exists', async () => {
      sources.findOne.mockResolvedValue(null);

      await service.onModuleInit();

      expect(sources.save).toHaveBeenCalledWith(
        expect.objectContaining({ code: INTERNAL_MANUAL_SOURCE_CODE, sourceType: IntegrationSourceType.INTERNAL_MANUAL, isSystem: true, enabled: true }),
      );
    });

    it('is idempotent: does nothing when the row already exists', async () => {
      sources.findOne.mockResolvedValue({ id: 1, code: INTERNAL_MANUAL_SOURCE_CODE });

      await service.onModuleInit();

      expect(sources.save).not.toHaveBeenCalled();
    });
  });

  describe('create', () => {
    it('rejects a duplicate code', async () => {
      sources.findOne.mockResolvedValue({ id: 9, code: 'ACME' });

      await expect(service.create({ name: 'Acme', code: 'ACME', sourceType: IntegrationSourceType.ERP })).rejects.toThrow(ConflictException);
    });

    it('encrypts authConfig at rest and never returns it — only an authConfigured flag', async () => {
      sources.findOne.mockResolvedValue(null);

      const result = await service.create({ name: 'Acme ERP', code: 'ACME', sourceType: IntegrationSourceType.ERP, authConfig: { apiKey: 'super-secret' } }, 7);

      const savedArg = sources.save.mock.calls[0][0];
      expect(savedArg.authConfigEncrypted).toEqual(expect.any(String));
      expect(savedArg.authConfigEncrypted).not.toContain('super-secret');
      expect(result.authConfigured).toBe(true);
      expect((result as unknown as Record<string, unknown>).authConfig).toBeUndefined();
      expect((result as unknown as Record<string, unknown>).authConfigEncrypted).toBeUndefined();
    });

    it('reports authConfigured: false when no authConfig is given', async () => {
      sources.findOne.mockResolvedValue(null);

      const result = await service.create({ name: 'Acme CRM', code: 'ACME2', sourceType: IntegrationSourceType.CRM });

      expect(result.authConfigured).toBe(false);
    });

    it('carries providerKey and fieldMapping through to the response (Add Integration catalog)', async () => {
      sources.findOne.mockResolvedValue(null);

      const result = await service.create({
        name: 'Acme REST', code: 'ACME_REST', sourceType: IntegrationSourceType.OTHER_EXTERNAL,
        providerKey: ProviderKey.GENERIC_REST_API,
        fieldMapping: { externalStatus: 'status', externalName: 'name' },
      });

      expect(result.providerKey).toBe(ProviderKey.GENERIC_REST_API);
      expect(result.fieldMapping).toEqual({ externalStatus: 'status', externalName: 'name' });
    });

    it('defaults providerKey and fieldMapping to null when omitted (the plain manual form)', async () => {
      sources.findOne.mockResolvedValue(null);

      const result = await service.create({ name: 'Acme CRM', code: 'ACME3', sourceType: IntegrationSourceType.CRM });

      expect(result.providerKey).toBeNull();
      expect(result.fieldMapping).toBeNull();
    });

    it('carries ownershipRules, syncDirection and syncFrequency through to the response', async () => {
      sources.findOne.mockResolvedValue(null);

      const result = await service.create({
        name: 'Acme REST', code: 'ACME_REST2', sourceType: IntegrationSourceType.OTHER_EXTERNAL,
        ownershipRules: { communities: ['name', 'address'] },
        syncDirection: 'inbound',
        syncFrequency: 'manual',
      });

      expect(result.ownershipRules).toEqual({ communities: ['name', 'address'] });
      expect(result.syncDirection).toBe('inbound');
      expect(result.syncFrequency).toBe('manual');
    });
  });

  describe('ownershipRules — the real, enforced safeguard over billing/meter/cooling/operational fields', () => {
    it('rejects a billing field (Unit.monthlyRent is not in the ownable allow-list)', async () => {
      sources.findOne.mockResolvedValue(null);

      await expect(
        service.create({ name: 'Acme PMS', code: 'ACME_PMS', sourceType: IntegrationSourceType.PMS, ownershipRules: { units: ['monthlyRent'] } }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects meter configuration (Unit.subMeter is not in the ownable allow-list)', async () => {
      sources.findOne.mockResolvedValue(null);

      await expect(
        service.create({ name: 'Acme PMS', code: 'ACME_PMS2', sourceType: IntegrationSourceType.PMS, ownershipRules: { units: ['subMeter'] } }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects status (governed by the dedicated status-source mechanism, not generic field sync)', async () => {
      sources.findOne.mockResolvedValue(null);

      await expect(
        service.create({ name: 'Acme ERP', code: 'ACME_ERP', sourceType: IntegrationSourceType.ERP, ownershipRules: { communities: ['status'] } }),
      ).rejects.toThrow(BadRequestException);
    });

    it('rejects an unknown entity type', async () => {
      sources.findOne.mockResolvedValue(null);

      await expect(
        service.create({ name: 'Acme ERP', code: 'ACME_ERP2', sourceType: IntegrationSourceType.ERP, ownershipRules: { not_a_real_entity: ['name'] } }),
      ).rejects.toThrow(BadRequestException);
    });

    it('accepts an ordinary master-data field', async () => {
      sources.findOne.mockResolvedValue(null);

      const result = await service.create({
        name: 'Acme PMS', code: 'ACME_PMS3', sourceType: IntegrationSourceType.PMS,
        ownershipRules: { properties: ['name', 'address'], units: ['bedrooms', 'bathrooms'] },
      });

      expect(result.ownershipRules).toEqual({ properties: ['name', 'address'], units: ['bedrooms', 'bathrooms'] });
    });

    it('also validates on update, not just create', async () => {
      sources.findOne.mockResolvedValue({ id: 2, code: 'ACME', isSystem: false, enabled: true });

      await expect(service.update(2, { ownershipRules: { units: ['monthlyRent'] } })).rejects.toThrow(BadRequestException);
    });
  });

  describe('testConnection — delegates to the SSRF-guarded HTTP util, never fakes a result itself', () => {
    it('returns exactly what testHttpConnection reports', async () => {
      const outcome = { reachable: true, statusCode: 200, message: 'Reached successfully (HTTP 200).', latencyMs: 12 };
      const spy = jest.spyOn(connectionTestUtil, 'testHttpConnection').mockResolvedValue(outcome);

      const result = await service.testConnection({ baseUrl: 'https://api.example.com/health' });

      expect(spy).toHaveBeenCalledWith({ baseUrl: 'https://api.example.com/health' });
      expect(result).toEqual(outcome);
      spy.mockRestore();
    });
  });

  describe('update — protecting the built-in Manual source', () => {
    it('refuses to disable the system source', async () => {
      sources.findOne.mockResolvedValue({ id: 1, code: INTERNAL_MANUAL_SOURCE_CODE, isSystem: true, enabled: true });

      await expect(service.update(1, { enabled: false })).rejects.toThrow(ConflictException);
    });

    it('allows disabling a non-system source', async () => {
      sources.findOne.mockResolvedValue({ id: 2, code: 'ACME', isSystem: false, enabled: true });

      const result = await service.update(2, { enabled: false });

      expect(result.enabled).toBe(false);
    });
  });

  describe('remove — protecting the built-in Manual source', () => {
    it('refuses to delete the system source', async () => {
      sources.findOne.mockResolvedValue({ id: 1, code: INTERNAL_MANUAL_SOURCE_CODE, isSystem: true });

      await expect(service.remove(1)).rejects.toThrow(ConflictException);
      expect(sources.delete).not.toHaveBeenCalled();
    });

    it('allows deleting a non-system source', async () => {
      sources.findOne.mockResolvedValue({ id: 2, code: 'ACME', isSystem: false });

      const result = await service.remove(2);

      expect(result).toEqual({ deleted: true });
      expect(sources.delete).toHaveBeenCalledWith(2);
    });
  });

  describe('regenerateWebhookSecret — issuing a brand-new webhook secret', () => {
    it('returns a non-empty plain-text secret, stores it encrypted, and the ciphertext decrypts back to exactly that secret', async () => {
      sources.findOne.mockResolvedValue({ id: 5, code: 'ACME', isSystem: false, webhookSecretEncrypted: null });

      const result = await service.regenerateWebhookSecret(5);

      expect(result.webhookSecret).toEqual(expect.any(String));
      expect(result.webhookSecret.length).toBeGreaterThan(0);

      const savedArg = sources.save.mock.calls[0][0];
      expect(savedArg.webhookSecretEncrypted).toEqual(expect.any(String));
      expect(savedArg.webhookSecretEncrypted).not.toBe(result.webhookSecret);
      expect(decryptSecret(savedArg.webhookSecretEncrypted)).toBe(result.webhookSecret);
    });

    it('replaces the secret on every call — a second regeneration never reuses the first secret', async () => {
      sources.findOne.mockResolvedValue({ id: 5, code: 'ACME', isSystem: false, webhookSecretEncrypted: null });

      const first = await service.regenerateWebhookSecret(5);
      const second = await service.regenerateWebhookSecret(5);

      expect(second.webhookSecret).not.toBe(first.webhookSecret);
    });

    it('throws NotFoundException when the source does not exist', async () => {
      sources.findOne.mockResolvedValue(null);

      await expect(service.regenerateWebhookSecret(999)).rejects.toThrow(NotFoundException);
    });
  });

  describe('nextScheduledSyncAt — computed via computeNextScheduledSync on create/update', () => {
    it('create() with syncFrequency "hourly" schedules the next sync about an hour out', async () => {
      sources.findOne.mockResolvedValue(null);

      await service.create({ name: 'Acme PMS', code: 'ACME_HOURLY', sourceType: IntegrationSourceType.PMS, syncFrequency: 'hourly' });

      const savedArg = sources.save.mock.calls[0][0];
      expect(savedArg.nextScheduledSyncAt).toBeInstanceOf(Date);
      expect(Math.abs(savedArg.nextScheduledSyncAt.getTime() - (Date.now() + 60 * 60 * 1000))).toBeLessThan(5000);
    });

    it('create() with no syncFrequency field at all leaves nextScheduledSyncAt null', async () => {
      sources.findOne.mockResolvedValue(null);

      await service.create({ name: 'Acme PMS', code: 'ACME_NOFREQ', sourceType: IntegrationSourceType.PMS });

      const savedArg = sources.save.mock.calls[0][0];
      expect(savedArg.nextScheduledSyncAt).toBeNull();
    });

    it('update() setting syncFrequency to "daily" (previously unset) schedules the next sync about 24 hours out', async () => {
      sources.findOne.mockResolvedValue({ id: 3, code: 'ACME', isSystem: false, enabled: true, nextScheduledSyncAt: null });

      await service.update(3, { syncFrequency: 'daily' });

      const savedArg = sources.save.mock.calls[0][0];
      expect(savedArg.nextScheduledSyncAt).toBeInstanceOf(Date);
      expect(Math.abs(savedArg.nextScheduledSyncAt.getTime() - (Date.now() + 24 * 60 * 60 * 1000))).toBeLessThan(5000);
    });

    it('update() without syncFrequency in the dto leaves an existing nextScheduledSyncAt completely untouched', async () => {
      const existingNextSync = new Date('2026-01-01T00:00:00.000Z');
      sources.findOne.mockResolvedValue({ id: 4, code: 'ACME', isSystem: false, enabled: true, nextScheduledSyncAt: existingNextSync });

      await service.update(4, { name: 'New Name' });

      const savedArg = sources.save.mock.calls[0][0];
      expect(savedArg.nextScheduledSyncAt).toBe(existingNextSync);
    });
  });

  /** docs/INTEGRATION_RESPONSIBILITIES.md — the CONNECTION (authConfig, webhook secret, connection test) is the platform administrator's; everything else is the business's. */
  describe('responsibility split — the connection is the platform administrator\'s, every other setting the business\'s', () => {
    // A factory, not a shared object: the service assigns onto the entity it loads, so a shared fixture would carry one test's change into the next.
    const stored = (overrides: Record<string, unknown> = {}) => ({ id: 5, code: 'ACME', name: 'Acme', sourceType: IntegrationSourceType.EPMS, isSystem: false, enabled: false, supportedEntities: ['communities'], fieldMapping: null, ownershipRules: null, syncDirection: null, syncFrequency: null, ...overrides });
    const connection = { baseUrl: 'https://api.example.com/feed', authType: 'api_key', apiKey: 'super-secret' };

    describe('create (registration is the business\'s)', () => {
      it('refuses a platform-only caller: it registers nothing', async () => {
        await expect(service.create({ name: 'Acme', code: 'ACME', sourceType: IntegrationSourceType.EPMS }, 7, PLATFORM_ACCESS)).rejects.toThrow(ForbiddenException);
        expect(sources.save).not.toHaveBeenCalled();
      });

      it('refuses a connection from a business caller (403), saving nothing', async () => {
        await expect(service.create({ name: 'Acme', code: 'ACME', sourceType: IntegrationSourceType.EPMS, authConfig: connection }, 7, BUSINESS_ACCESS)).rejects.toThrow(/authConfig/);
        expect(sources.save).not.toHaveBeenCalled();
      });

      it('registers a business source switched OFF while its connection is missing, and says only that the connection is not entered', async () => {
        sources.findOne.mockResolvedValue(null);

        const result = await service.create({ name: 'Acme', code: 'ACME', sourceType: IntegrationSourceType.EPMS }, 7, BUSINESS_ACCESS);

        expect(sources.save.mock.calls[0][0].enabled).toBe(false);
        expect(result.connection).toEqual({ configured: false, canManage: false, health: null });
        expect(result.authConfigured).toBeUndefined();
        expect(result.webhookSecretConfigured).toBeUndefined();
      });

      it('refuses to register a source already switched on while its connection is missing', async () => {
        sources.findOne.mockResolvedValue(null);

        await expect(service.create({ name: 'Acme', code: 'ACME', sourceType: IntegrationSourceType.EPMS, enabled: true }, 7, BUSINESS_ACCESS)).rejects.toThrow(BadRequestException);
        expect(sources.save).not.toHaveBeenCalled();
      });

      it('refuses the test source (it feeds invented records into the master data) to a business caller', async () => {
        await expect(service.create({ name: 'Mock', code: 'MOCK', sourceType: IntegrationSourceType.TEST_MOCK }, 7, BUSINESS_ACCESS)).rejects.toThrow(ForbiddenException);
        expect(sources.save).not.toHaveBeenCalled();
      });
    });

    describe('update', () => {
      it('refuses a connection from a business caller (403), saving nothing', async () => {
        sources.findOne.mockResolvedValue(stored());

        await expect(service.update(5, { authConfig: connection }, 7, BUSINESS_ACCESS)).rejects.toThrow(/authConfig/);
        expect(sources.save).not.toHaveBeenCalled();
      });

      it('refuses a platform-only caller any business setting, naming it, saving nothing', async () => {
        sources.findOne.mockResolvedValue(stored());

        await expect(service.update(5, { name: 'Renamed', syncFrequency: 'hourly' }, 7, PLATFORM_ACCESS)).rejects.toThrow(/name, syncFrequency/);
        expect(sources.save).not.toHaveBeenCalled();
      });

      it('does not mistake resending a business setting unchanged for a change', async () => {
        sources.findOne.mockResolvedValue(stored());

        await expect(service.update(5, { name: 'Acme', supportedEntities: ['communities'], authConfig: connection }, 7, PLATFORM_ACCESS)).resolves.toBeDefined();
      });

      it('lets the platform administrator complete the connection — stored encrypted, audited as "connectionUpdated" and never with a value', async () => {
        sources.findOne.mockResolvedValue(stored());

        await service.update(5, { authConfig: connection }, 7, PLATFORM_ACCESS);

        const savedArg = sources.save.mock.calls[0][0];
        expect(savedArg.authConfigEncrypted).toEqual(expect.any(String));
        expect(savedArg.authConfigEncrypted).not.toContain('super-secret');
        const entry = audit.record.mock.calls[0][0];
        expect(entry.newValue.connectionUpdated).toBe(true);
        expect(JSON.stringify(entry)).not.toContain('super-secret');
        expect(JSON.stringify(entry)).not.toContain('api.example.com');
      });

      it('lets the platform administrator switch a source OFF (the security stop) but never ON', async () => {
        sources.findOne.mockResolvedValue(stored({ enabled: true }));
        await expect(service.update(5, { enabled: false }, 7, PLATFORM_ACCESS)).resolves.toBeDefined();

        sources.findOne.mockResolvedValue(stored({ enabled: false }));
        await expect(service.update(5, { enabled: true }, 7, PLATFORM_ACCESS)).rejects.toThrow(ForbiddenException);
      });

      it('refuses to switch a source ON while its connection is not entered, and allows it once it is', async () => {
        sources.findOne.mockResolvedValue(stored());
        await expect(service.update(5, { enabled: true }, 7, BUSINESS_ACCESS)).rejects.toThrow(BadRequestException);

        const encrypted = encryptSecret(JSON.stringify(connection));
        sources.findOne.mockReset();
        sources.findOne.mockResolvedValueOnce(stored()).mockResolvedValueOnce({ id: 5, authConfigEncrypted: encrypted });
        const result = await service.update(5, { enabled: true }, 7, BUSINESS_ACCESS);

        expect(result.enabled).toBe(true);
      });

      it('refuses to turn a business source into the test source', async () => {
        sources.findOne.mockResolvedValue(stored());

        await expect(service.update(5, { sourceType: IntegrationSourceType.TEST_MOCK }, 7, BUSINESS_ACCESS)).rejects.toThrow(ForbiddenException);
        expect(sources.save).not.toHaveBeenCalled();
      });
    });

    describe('what each side is shown', () => {
      // Built inside the tests (never at describe time): encryptSecret needs the ENCRYPTION_KEY that beforeAll sets.
      const withSecrets = () => ({ id: 5, authConfigEncrypted: encryptSecret(JSON.stringify(connection)), webhookSecretEncrypted: encryptSecret('whsec') });
      const full = () => stored({ enabled: true, fieldMapping: { a: 'name' }, syncFrequency: 'hourly', createdAt: new Date(), updatedAt: new Date() });

      it('the business sees its settings and whether a connection is entered — never a credential flag, an address or a secret', async () => {
        sources.findOne.mockResolvedValueOnce(full()).mockResolvedValueOnce(withSecrets());

        const result = await service.findOne(5, BUSINESS_ACCESS);

        expect(result.fieldMapping).toEqual({ a: 'name' });
        expect(result.syncFrequency).toBe('hourly');
        expect(result.connection).toEqual({ configured: true, canManage: false, health: null });
        expect(result.authConfigured).toBeUndefined();
        expect(result.webhookSecretConfigured).toBeUndefined();
        expect(JSON.stringify(result)).not.toContain('super-secret');
        expect(JSON.stringify(result)).not.toContain('api.example.com');
      });

      it('the platform administrator sees the registered list only: the business settings are withheld, the connection state is shown', async () => {
        sources.findOne.mockResolvedValueOnce(full()).mockResolvedValueOnce(withSecrets());

        const result = await service.findOne(5, PLATFORM_ACCESS);

        expect(result.fieldMapping).toBeNull();
        expect(result.supportedEntities).toBeNull();
        expect(result.syncFrequency).toBeNull();
        expect(result.connection.canManage).toBe(true);
        expect(result.authConfigured).toBe(true);
        expect(result.webhookSecretConfigured).toBe(true);
        expect(JSON.stringify(result)).not.toContain('super-secret');
      });
    });

    /** Full access to the integration part (INTEGRATION_SOURCE_MANAGE): the Connection step is the business's too — only the test source stays the platform's alone. */
    describe('a business caller with full access to the integration part works with the connection too', () => {
      it('registers a source WITH its connection — stored encrypted, audited as "connectionUpdated", and the source can start switched on', async () => {
        sources.findOne.mockResolvedValue(null);

        const result = await service.create({ name: 'Acme', code: 'ACME', sourceType: IntegrationSourceType.EPMS, authConfig: connection, enabled: true }, 7, BUSINESS_FULL_ACCESS);

        const savedArg = sources.save.mock.calls[0][0];
        expect(savedArg.enabled).toBe(true);
        expect(savedArg.authConfigEncrypted).toEqual(expect.any(String));
        expect(savedArg.authConfigEncrypted).not.toContain('super-secret');
        expect(audit.record.mock.calls[0][0].newValue.connectionUpdated).toBe(true);
        expect(JSON.stringify(audit.record.mock.calls[0][0])).not.toContain('super-secret');
        expect(result.connection).toMatchObject({ configured: true, canManage: true });
      });

      it('enters or replaces the connection of a registered source, together with its business settings', async () => {
        sources.findOne.mockResolvedValue(stored());

        await service.update(5, { name: 'Renamed', authConfig: connection }, 7, BUSINESS_FULL_ACCESS);

        const savedArg = sources.save.mock.calls[0][0];
        expect(savedArg.name).toBe('Renamed');
        expect(savedArg.authConfigEncrypted).toEqual(expect.any(String));
      });

      it('is shown whether credentials and a webhook secret are stored (never their values)', async () => {
        const encrypted = encryptSecret(JSON.stringify(connection));
        sources.findOne
          .mockResolvedValueOnce(stored({ createdAt: new Date(), updatedAt: new Date() }))
          .mockResolvedValueOnce({ id: 5, authConfigEncrypted: encrypted, webhookSecretEncrypted: encryptSecret('whsec') });

        const result = await service.findOne(5, BUSINESS_FULL_ACCESS);

        expect(result.connection).toMatchObject({ configured: true, canManage: true });
        expect(result.authConfigured).toBe(true);
        expect(result.webhookSecretConfigured).toBe(true);
        expect(JSON.stringify(result)).not.toContain('super-secret');
        expect(JSON.stringify(result)).not.toContain('api.example.com');
      });

      it('can run a connection test and generate the webhook secret', async () => {
        const spy = jest.spyOn(connectionTestUtil, 'testHttpConnection').mockResolvedValue({ ok: true } as never);
        await expect(service.testConnection({ baseUrl: 'https://api.example.com/health' }, BUSINESS_FULL_ACCESS)).resolves.toBeDefined();
        expect(spy).toHaveBeenCalledTimes(1);
        spy.mockRestore();

        sources.findOne.mockResolvedValue(stored());
        const issued = await service.regenerateWebhookSecret(5, 7, BUSINESS_FULL_ACCESS);
        expect(issued.webhookSecret).toEqual(expect.any(String));
        expect(JSON.stringify(audit.record.mock.calls[0][0])).not.toContain(issued.webhookSecret);
      });

      it('still cannot register, or turn a source into, the test source — that is the platform\'s own authority', async () => {
        await expect(service.create({ name: 'Mock', code: 'MOCK', sourceType: IntegrationSourceType.TEST_MOCK }, 7, BUSINESS_FULL_ACCESS)).rejects.toThrow(ForbiddenException);

        sources.findOne.mockResolvedValue(stored());
        await expect(service.update(5, { sourceType: IntegrationSourceType.TEST_MOCK }, 7, BUSINESS_FULL_ACCESS)).rejects.toThrow(ForbiddenException);
        expect(sources.save).not.toHaveBeenCalled();
      });

      it('the platform administrator, who holds the platform permission, may still register the test source', async () => {
        sources.findOne.mockResolvedValue(null);
        // The platform administrator cannot register at all (it holds no business code); the test source takes `platform` AND `business`, as an account given both does.
        await expect(service.create({ name: 'Mock', code: 'MOCK', sourceType: IntegrationSourceType.TEST_MOCK }, 7, { ...PLATFORM_ACCESS, business: true })).resolves.toBeDefined();
      });
    });

    describe('the connection routes are refused below the route too', () => {
      it('a business caller cannot run a connection test', async () => {
        const spy = jest.spyOn(connectionTestUtil, 'testHttpConnection');

        await expect(service.testConnection({ baseUrl: 'https://api.example.com/health' }, BUSINESS_ACCESS)).rejects.toThrow(ForbiddenException);
        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
      });

      it('a business caller cannot generate the webhook secret', async () => {
        await expect(service.regenerateWebhookSecret(5, 7, BUSINESS_ACCESS)).rejects.toThrow(ForbiddenException);
        expect(sources.save).not.toHaveBeenCalled();
      });
    });
  });
});
