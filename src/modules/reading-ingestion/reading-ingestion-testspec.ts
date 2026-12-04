import { DEFAULT_READING_RISK_SETTINGS } from '../sftp/reading-risk';

/**
 * Test doubles shared by the specs that drive ReadingIngestionCoreService through a mocked EntityManager. The core now also asks the check context for the risk limits and the verified
 * register events, asks the database whether an issued bill covers a reading's unit and day, and stores each reading's findings; these give every spec the same neutral answers
 * ("no limits changed, no events, no bills") so a spec only spells out what it is actually about.
 */

/** The methods of ReadingCheckContextService the core calls besides loadSettings / loadHistories. */
export const neutralCheckContext = () => ({
  loadRiskSettings: jest.fn().mockResolvedValue({ ...DEFAULT_READING_RISK_SETTINGS }),
  loadVerifiedEvents: jest.fn().mockResolvedValue(new Map()),
});

/** A chainable query builder whose getRawMany answers `rows` (default none): the bill-coverage lookup of the core. */
export const billCoverageQueryBuilder = (rows: () => unknown[] = () => []) => {
  const qb: Record<string, jest.Mock> = {};
  for (const m of ['select', 'addSelect', 'where', 'andWhere']) qb[m] = jest.fn(() => qb);
  qb.getRawMany = jest.fn(async () => rows());
  return qb;
};

/** The finding rows the core inserted, in order. */
export const findingRecorder = () => {
  const inserted: Array<Record<string, unknown>> = [];
  return { inserted, repository: { insert: jest.fn(async (rows: Array<Record<string, unknown>>) => void inserted.push(...rows)) } };
};
