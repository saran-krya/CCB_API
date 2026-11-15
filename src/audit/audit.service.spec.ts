import { AuditService } from './audit.service';
import type { RequestContextService } from '../common/context/request-context';

describe('AuditService', () => {
  let repo: { create: jest.Mock; save: jest.Mock };
  let requestContext: { get: jest.Mock };
  let service: AuditService;

  beforeEach(() => {
    repo = { create: jest.fn((entity) => entity), save: jest.fn().mockResolvedValue(undefined) };
    requestContext = { get: jest.fn().mockReturnValue(undefined) };
    service = new AuditService(repo as never, requestContext as unknown as RequestContextService);
  });

  it('attaches the ambient request ip/user-agent to the row when a request context is active', async () => {
    requestContext.get.mockReturnValue({ ipAddress: '203.0.113.9', userAgent: 'Mozilla/5.0' });

    await service.record({ moduleName: 'roles', action: 'UPDATE' });

    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ ipAddress: '203.0.113.9', userAgent: 'Mozilla/5.0' }));
  });

  it('attaches the ambient request id to the row when a request context is active', async () => {
    requestContext.get.mockReturnValue({ ipAddress: '203.0.113.9', userAgent: 'Mozilla/5.0', requestId: 'c1b2-req-id' });

    await service.record({ moduleName: 'roles', action: 'UPDATE' });

    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ requestId: 'c1b2-req-id' }));
  });

  it('gracefully records null ip/user-agent/request-id — never throws — when there is no active request context (a cron job, a seed script)', async () => {
    requestContext.get.mockReturnValue(undefined);

    await expect(service.record({ moduleName: 'roles', action: 'UPDATE' })).resolves.toBeUndefined();

    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ ipAddress: null, userAgent: null, requestId: null }));
  });

  it('is null for whichever half of the context the request happened not to carry', async () => {
    requestContext.get.mockReturnValue({ ipAddress: '203.0.113.9' });

    await service.record({ moduleName: 'roles', action: 'UPDATE' });

    expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ ipAddress: '203.0.113.9', userAgent: null, requestId: null }));
  });

  it('still carries moduleName/action/entityId/performedBy/oldValue/newValue through unchanged', async () => {
    requestContext.get.mockReturnValue({ ipAddress: '203.0.113.9', userAgent: 'Mozilla/5.0', requestId: 'req-9' });

    await service.record({ moduleName: 'roles', entityId: 9, action: 'UPDATE', oldValue: { a: 1 }, newValue: { a: 2 }, performedBy: 3 });

    expect(repo.create).toHaveBeenCalledWith({
      moduleName: 'roles',
      entityId: 9,
      action: 'UPDATE',
      oldValue: JSON.stringify({ a: 1 }),
      newValue: JSON.stringify({ a: 2 }),
      performedBy: 3,
      // null because this call passes no `actor` — see the new "derives performedBy/actorType from an
      // explicit Actor" tests below for the Phase 1 addition this column is for.
      actorType: null,
      ipAddress: '203.0.113.9',
      userAgent: 'Mozilla/5.0',
      requestId: 'req-9',
    });
    expect(repo.save).toHaveBeenCalled();
  });

  it('uses the caller-supplied transaction manager\'s repository when one is given, and still attaches context', async () => {
    requestContext.get.mockReturnValue({ ipAddress: '203.0.113.9', userAgent: 'Mozilla/5.0', requestId: 'req-9' });
    const managerRepo = { create: jest.fn((entity) => entity), save: jest.fn().mockResolvedValue(undefined) };
    const manager = { getRepository: jest.fn().mockReturnValue(managerRepo) };

    await service.record({ moduleName: 'roles', action: 'UPDATE' }, manager as never);

    expect(manager.getRepository).toHaveBeenCalled();
    expect(managerRepo.create).toHaveBeenCalledWith(
      expect.objectContaining({ ipAddress: '203.0.113.9', userAgent: 'Mozilla/5.0', requestId: 'req-9' }),
    );
    expect(repo.create).not.toHaveBeenCalled();
  });

  // Phase 1 of the source/status architecture (see docs/SOURCE_REGISTRY_FOUNDATION.md): the optional
  // `actor` parameter and the `actorType` column it populates.
  describe('the optional `actor` parameter', () => {
    it('derives performedBy and actorType from a user Actor', async () => {
      await service.record({ moduleName: 'roles', action: 'UPDATE' }, undefined, { kind: 'user', id: 7, roleNames: ['ADMIN'] });

      expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ performedBy: 7, actorType: 'user' }));
    });

    it('derives a null performedBy and actorType "system" from a system Actor', async () => {
      await service.record({ moduleName: 'roles', action: 'UPDATE' }, undefined, { kind: 'system' });

      expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ performedBy: null, actorType: 'system' }));
    });

    it('is null for actorType, exactly as before, when no actor is given (every existing call site)', async () => {
      await service.record({ moduleName: 'roles', action: 'UPDATE', performedBy: 3 });

      expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ performedBy: 3, actorType: null }));
    });

    it('prefers the explicit actor over a raw dto.performedBy when both are given', async () => {
      await service.record({ moduleName: 'roles', action: 'UPDATE', performedBy: 99 }, undefined, { kind: 'user', id: 7, roleNames: [] });

      expect(repo.create).toHaveBeenCalledWith(expect.objectContaining({ performedBy: 7, actorType: 'user' }));
    });
  });
});
