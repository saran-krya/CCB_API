import { Injectable, Logger } from '@nestjs/common';
import { EntityManager } from 'typeorm';
import { addDaysIso } from '../../common/utils/business-date.util';
import { AttributeService } from '../attribute/attribute.service';
import { ATTRIBUTE_KEY } from '../attribute/attribute.constants';
import { MeterReading, ReadingApprovalStatus } from './entities/meter-reading.entity';
import { queryVerifiedEvents } from '../meter/verified-events.query';
import { DEFAULT_READING_CHECK_SETTINGS, HistoricReading, readSetting, ReadingCheckSettings, RECENT_AVERAGE_READINGS, VerifiedMeterEvent } from './reading-checks';
import { DEFAULT_READING_RISK_SETTINGS, ReadingRiskSettings, riskSettingsFrom } from './reading-risk';

/** How far back (days) the checks look for a meter's accepted readings. A meter silent for longer simply has no baseline to compare with. */
const HISTORY_LOOKBACK_DAYS = 90;

/** What the automatic reading checks need from the database: the limits an administrator may have tuned, and each meter's accepted readings. */
@Injectable()
export class ReadingCheckContextService {
  private readonly logger = new Logger(ReadingCheckContextService.name);

  constructor(private readonly attributes: AttributeService) {}

  /** The limits from Settings > Attributes; a missing or unusable value (or an unreadable setting) falls back to the approved default — ingestion never stops over a setting. */
  async loadSettings(): Promise<ReadingCheckSettings> {
    const defaults = DEFAULT_READING_CHECK_SETTINGS;
    try {
      const [stuck, multiplier, minDays, maxMultiple, hardMax] = await Promise.all([
        this.attributes.getValueByKey(ATTRIBUTE_KEY.READING_STUCK_READINGS),
        this.attributes.getValueByKey(ATTRIBUTE_KEY.READING_SPIKE_MULTIPLIER),
        this.attributes.getValueByKey(ATTRIBUTE_KEY.READING_SPIKE_MIN_HISTORY_DAYS),
        this.attributes.getValueByKey(ATTRIBUTE_KEY.READING_MAX_DAILY_MULTIPLE),
        this.attributes.getValueByKey(ATTRIBUTE_KEY.READING_HARD_MAX_DAILY_KWH),
      ]);
      return {
        stuckReadings: Math.floor(readSetting(stuck, defaults.stuckReadings, 2, 30)),
        spikeMultiplier: readSetting(multiplier, defaults.spikeMultiplier, 1.5, 20),
        spikeMinHistoryDays: Math.floor(readSetting(minDays, defaults.spikeMinHistoryDays, 3, 60)),
        maxDailyMultiple: readSetting(maxMultiple, defaults.maxDailyMultiple, 0, 100),
        hardMaxDailyKwh: readSetting(hardMax, defaults.hardMaxDailyKwh, 0, 10_000_000),
      };
    } catch (err) {
      this.logger.warn(`Reading check limits could not be read, using the defaults: ${err instanceof Error ? err.message : String(err)}`);
      return { ...defaults };
    }
  }

  /** The risk-based approval limits (Settings > Attributes, "Reading Checks"); a missing or unusable value falls back to the default (only a finding-free reading is auto-approved). */
  async loadRiskSettings(): Promise<ReadingRiskSettings> {
    try {
      const [autoApprove, high, critical] = await Promise.all([
        this.attributes.getValueByKey(ATTRIBUTE_KEY.READING_AUTO_APPROVE_MAX_RISK),
        this.attributes.getValueByKey(ATTRIBUTE_KEY.READING_HIGH_RISK_MIN_SCORE),
        this.attributes.getValueByKey(ATTRIBUTE_KEY.READING_CRITICAL_RISK_MIN_SCORE),
      ]);
      return riskSettingsFrom({ autoApprove, high, critical });
    } catch (err) {
      this.logger.warn(`Reading risk limits could not be read, using the defaults: ${err instanceof Error ? err.message : String(err)}`);
      return { ...DEFAULT_READING_RISK_SETTINGS };
    }
  }

  /**
   * The ACCEPTED readings (approved, with a value) of each meter, newest first, for the last 90 days before the earliest reading about to be
   * imported. A pending anomaly, a rejected reading or a reading with no value is not accepted, so it never becomes the baseline for the next one.
   * Runs inside the import transaction (`manager`), so it also sees what this same file has inserted.
   */
  async loadHistories(manager: EntityManager, subMeterIds: number[], earliestReadingDate: string): Promise<Map<number, HistoricReading[]>> {
    const result = new Map<number, HistoricReading[]>();
    if (subMeterIds.length === 0) return result;

    const rows = await manager
      .getRepository(MeterReading)
      .createQueryBuilder('mr')
      .select('mr.sub_meter_id', 'subMeterId')
      .addSelect("DATE_FORMAT(mr.reading_date, '%Y-%m-%d')", 'date')
      .addSelect('mr.reading_value', 'value')
      .where('mr.sub_meter_id IN (:...subMeterIds)', { subMeterIds })
      .andWhere('mr.reading_value IS NOT NULL')
      .andWhere('mr.approval_status = :approved', { approved: ReadingApprovalStatus.APPROVED })
      .andWhere('mr.reading_date >= :from', { from: addDaysIso(earliestReadingDate, -HISTORY_LOOKBACK_DAYS) })
      .orderBy('mr.reading_date', 'DESC')
      .getRawMany<{ subMeterId: number; date: string; value: string }>();

    for (const r of rows) {
      const list = result.get(Number(r.subMeterId)) ?? [];
      // a little more than the recent-average window, so a few older rows are still there once same-date entries are filtered per reading
      if (list.length < RECENT_AVERAGE_READINGS + 5) list.push({ date: r.date, value: Number(r.value) });
      result.set(Number(r.subMeterId), list);
    }
    return result;
  }

  /**
   * The VERIFIED register events (reset / roll-over / baseline correction) of each meter, newest first. A proposed or rejected event is never returned: it explains nothing until a
   * second, authorised person has verified it. Runs inside the caller's transaction, like loadHistories.
   */
  async loadVerifiedEvents(manager: EntityManager, subMeterIds: number[]): Promise<Map<number, VerifiedMeterEvent[]>> {
    return queryVerifiedEvents(manager, subMeterIds);
  }
}
