import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { paginate } from '../../common/utils/pagination.util';
import { applySearch } from '../../common/utils/search-text.util';
import { applySort } from '../../common/utils/sort.util';
import { SftpIngestionLog } from './entities/sftp-ingestion-log.entity';
import { MeterReading } from './entities/meter-reading.entity';
import { SftpIngestionStatus } from './entities/sftp-ingestion-status.enum';
import { SFTP_FILE_SEARCH_COLUMNS, SFTP_FILE_SORT_COLUMNS, SftpFileQueryDto } from './dto/sftp-file-query.dto';
import { Community } from '../community/entities/community.entity';
import { MasterMeter } from '../meter/entities/master-meter.entity';
import { SubMeter } from '../meter/entities/sub-meter.entity';
import {
  SftpFileListResponseDto,
  ResolvedFileLocation,
  toSftpFileListResponseDto,
} from './dto/sftp-file-list-response.dto';
import { SORT_ORDER } from '../../common/constants/sort.constants';


@Injectable()
export class SftpFileListService {
  constructor(
    @InjectRepository(SftpIngestionLog) private readonly ingestionLogs: Repository<SftpIngestionLog>,
    @InjectRepository(Community) private readonly communities: Repository<Community>,
    @InjectRepository(MeterReading) private readonly meterReadings: Repository<MeterReading>,
    @InjectRepository(MasterMeter) private readonly masterMeters: Repository<MasterMeter>,
    @InjectRepository(SubMeter) private readonly subMeters: Repository<SubMeter>,
  ) {}

  async findAll(query: SftpFileQueryDto): Promise<SftpFileListResponseDto> {
    const { status, communityId, property, sftpDate, readingDate, search } = query;

    const qb = this.ingestionLogs
      .createQueryBuilder('log')
      .leftJoinAndSelect('log.property', 'property')
      .leftJoinAndSelect('log.community', 'community');
    // ORDER BY only ever from the allowlist; every search word is a bound, wildcard-escaped LIKE (common/utils/sort.util.ts, search-text.util.ts).
    applySort(qb, SFTP_FILE_SORT_COLUMNS, query, { key: 'createdAt' });

    if (status) qb.andWhere('log.file_status = :status', { status });
    if (communityId) qb.andWhere('community.id = :communityId', { communityId });
    applySearch(qb, ['property.property_name'], property, 'propName');
    // Two independent, single-column filters — never OR'd together. See SftpFileQueryDto's own doc
    // comments on each field for exactly why: sftpDate (file upload/processing date) and
    // readingDate (the meter-reading date parsed from the filename) answer two genuinely different
    // questions and must never substitute for one another, even when one of the two is null.
    if (sftpDate) {
      qb.andWhere('DATE(log.created_at) = :sftpDate', { sftpDate });
    }
    if (readingDate) {
      qb.andWhere('log.reading_date = :readingDate', { readingDate });
    }
    applySearch(qb, SFTP_FILE_SEARCH_COLUMNS, search);

    const result = await paginate(qb, query);
    const resolved = await this.resolveFileLocations(result.items);
    return toSftpFileListResponseDto(result, resolved);
  }


  private async resolveFileLocations(
    logs: SftpIngestionLog[],
  ): Promise<Map<number, ResolvedFileLocation>> {
    const result = new Map<number, ResolvedFileLocation>();

    const idsNeedingResolution = logs.filter((log) => !log.property && !log.community).map((log) => log.id);
    if (idsNeedingResolution.length === 0) return result;

    const readingRows = await this.meterReadings
      .createQueryBuilder('r')
      .select('r.meter_id', 'meterId')
      .addSelect('r.source_file_id', 'logId')
      .where('r.source_file_id IN (:...ids)', { ids: idsNeedingResolution })
      .getRawMany<{ meterId: string; logId: number }>();

    if (readingRows.length === 0) return result;

    const meterIds = [...new Set(readingRows.map((r) => r.meterId))];

    const [masterMeters, subMeters] = await Promise.all([
      this.masterMeters
        .createQueryBuilder('m')
        .innerJoinAndSelect('m.property', 'property')
        .innerJoinAndSelect('property.community', 'community')
        .where('m.master_meter_code IN (:...meterIds)', { meterIds })
        .getMany(),
      this.subMeters
        .createQueryBuilder('s')
        .innerJoinAndSelect('s.property', 'property')
        .innerJoinAndSelect('property.community', 'community')
        .where('s.sub_meter_code IN (:...meterIds)', { meterIds })
        .getMany(),
    ]);

    const meterIdToLocation = new Map<string, { propertyId: number; propertyName: string; communityId: number; communityName: string }>();
    const locate = (code: string | null | undefined, m: { property?: { id: number; name: string; community: { id: number; name: string } } | null }): void => {
      if (!code || !m.property) return;
      meterIdToLocation.set(code, {
        propertyId: m.property.id,
        propertyName: m.property.name,
        communityId: m.property.community.id,
        communityName: m.property.community.name,
      });
    };
    for (const m of masterMeters) locate(m.masterMeterCode, m);
    for (const s of subMeters) locate(s.subMeterCode, s);

    const meterIdsByLog = new Map<number, string[]>();
    for (const row of readingRows) {
      if (!meterIdsByLog.has(row.logId)) meterIdsByLog.set(row.logId, []);
      meterIdsByLog.get(row.logId)!.push(row.meterId);
    }

    for (const logId of idsNeedingResolution) {
      const resolvedMeters = (meterIdsByLog.get(logId) ?? [])
        .map((meterId) => meterIdToLocation.get(meterId))
        .filter((loc): loc is NonNullable<typeof loc> => !!loc);

      const distinctProperties = new Map(resolvedMeters.map((m) => [m.propertyId, m.propertyName]));
      const distinctCommunities = new Map(resolvedMeters.map((m) => [m.communityId, m.communityName]));

      result.set(logId, {
        property: distinctProperties.size === 0 ? null : distinctProperties.size === 1 ? [...distinctProperties.values()][0] : 'Multiple',
        community: distinctCommunities.size === 0 ? null : distinctCommunities.size === 1 ? [...distinctCommunities.values()][0] : 'Multiple',
      });
    }

    return result;
  }

  async getFilterMetadata() {
    const communities = await this.communities.find({ select: ['id', 'name'], order: { name: SORT_ORDER.ASC } });

    return {
      communities: communities.map((c) => ({ id: c.id, name: c.name })),
      statuses: [
        { value: SftpIngestionStatus.PROCESSED, label: 'Processed' },
        { value: SftpIngestionStatus.DUPLICATE, label: 'Duplicate' },
        { value: SftpIngestionStatus.MISSING, label: 'Missing' },
        { value: SftpIngestionStatus.FAILED, label: 'Failed' },
      ],
    };
  }
}
