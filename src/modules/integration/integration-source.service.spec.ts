import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { IntegrationSourceService, INTERNAL_MANUAL_SOURCE_CODE } from './integration-source.service';
import { IntegrationSourceType, ProviderKey } from './entities/integration-source.entity';
import * as connectionTestUtil from '../../common/utils/connection-test.util';
import { decryptSecret } from '../../common/utils/encryption.util';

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
});
