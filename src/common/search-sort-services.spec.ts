import { CommunityService } from '../modules/community/community.service';
import { BillingManagementService } from '../modules/billing-management/billing-management.service';
import { CommunityQueryDto } from '../modules/community/dto/create-community.dto';
import { BillQueryDto } from '../modules/billing-management/dto/billing-management.dto';

/**
 * What a list service really sends to the database for hostile `sortBy` / `sortOrder` / `search` values — the second layer behind the DTO
 * validation. The customer-portal invoice list reached BillingManagementService.findAll without any validation at all, so the service
 * itself has to hold.
 */
function chainableQueryBuilder() {
  const orderBy: Array<{ column: string; order?: string }> = [];
  const where: Array<{ sql: string; params?: Record<string, unknown> }> = [];
  const qb: Record<string, jest.Mock> = {};
  const chain = ['select', 'addSelect', 'leftJoin', 'leftJoinAndSelect', 'innerJoin', 'loadRelationCountAndMap', 'skip', 'take'];
  for (const name of chain) qb[name] = jest.fn(() => qb);
  qb.orderBy = jest.fn((column: string, order?: string) => (orderBy.push({ column, order }), qb));
  qb.addOrderBy = jest.fn(() => qb);
  qb.andWhere = jest.fn((sql: string, params?: Record<string, unknown>) => (where.push({ sql, params }), qb));
  qb.where = qb.andWhere;
  qb.getManyAndCount = jest.fn().mockResolvedValue([[], 0]);
  return { qb, orderBy, where };
}

const HOSTILE_SORTS = ['name; DROP TABLE communities', '(SELECT SLEEP(5))', 'name DESC, id', 'constructor', '__proto__', 'c.passwordHash'];

describe('CommunityService.findAll', () => {
  function service() {
    const built = chainableQueryBuilder();
    const instance = Object.create(CommunityService.prototype) as CommunityService;
    Object.assign(instance, { communities: { createQueryBuilder: jest.fn(() => built.qb) } });
    return { instance, ...built };
  }
  const query = (over: Partial<CommunityQueryDto>) => ({ page: 1, limit: 20, sortOrder: 'DESC', ...over }) as CommunityQueryDto;

  it.each(HOSTILE_SORTS)('a sort field of %j never reaches ORDER BY: the list sorts by creation date instead', async (sortBy) => {
    const { instance, orderBy } = service();
    await instance.findAll(query({ sortBy }));
    expect(orderBy).toEqual([{ column: 'c.createdAt', order: 'DESC' }]);
  });

  it('an allowlisted field and direction are used as given', async () => {
    const { instance, orderBy } = service();
    await instance.findAll(query({ sortBy: 'name', sortOrder: 'ASC' }));
    expect(orderBy).toEqual([{ column: 'c.name', order: 'ASC' }]);
  });

  it('a sort direction that is not ASC/DESC becomes the default direction', async () => {
    const { instance, orderBy } = service();
    await instance.findAll(query({ sortBy: 'name', sortOrder: 'ASC; DROP TABLE x' as never }));
    expect(orderBy).toEqual([{ column: 'c.name', order: 'DESC' }]);
  });

  it('"Marina Community" needs both words; "AZR_01" is searched literally; the city filter is escaped too', async () => {
    const { instance, where } = service();
    await instance.findAll(query({ search: 'Marina Community', city: 'New_York' }));
    const params = where.map((w) => w.params);
    expect(params).toContainEqual({ w0: '%Marina%' });
    expect(params).toContainEqual({ w1: '%Community%' });
    expect(params).toContainEqual({ city0: '%New\\_York%' });
    // the typed text is only ever a bound value
    for (const w of where) expect(w.sql).not.toMatch(/Marina|Community|New/);
  });

  it('no search condition at all for a blank search', async () => {
    const { instance, where } = service();
    await instance.findAll(query({ search: '   ' }));
    expect(where).toHaveLength(0);
  });
});

describe('BillingManagementService.findAll (also the customer-portal invoice list)', () => {
  function service() {
    const built = chainableQueryBuilder();
    const instance = Object.create(BillingManagementService.prototype) as BillingManagementService;
    Object.assign(instance, { bills: { createQueryBuilder: jest.fn(() => built.qb) } });
    return { instance, ...built };
  }
  const query = (over: Partial<BillQueryDto>) => ({ page: 1, limit: 20, sortOrder: 'DESC', ...over }) as BillQueryDto;

  it.each(HOSTILE_SORTS)('an unvalidated sort field of %j sorts by generatedAt, never by the text', async (sortBy) => {
    const { instance, orderBy } = service();
    await instance.findAll(query({ sortBy }));
    expect(orderBy).toEqual([{ column: 'b.generatedAt', order: 'DESC' }]);
  });

  it('the joined columns the Invoices table offers sort on the joined row', async () => {
    const { instance, orderBy } = service();
    await instance.findAll(query({ sortBy: 'propertyName', sortOrder: 'ASC' }));
    expect(orderBy).toEqual([{ column: 'property.name', order: 'ASC' }]);
  });

  it('searches bill number, property and unit — every word, bound and escaped', async () => {
    const { instance, where } = service();
    await instance.findAll(query({ search: 'Building A' }));
    expect(where.map((w) => w.params)).toEqual([{ w0: '%Building%' }, { w1: '%A%' }]);
    expect(where[0].sql).toBe('(b.businessCode LIKE :w0 OR property.name LIKE :w0 OR unit.unitNumber LIKE :w0)');
  });
});
