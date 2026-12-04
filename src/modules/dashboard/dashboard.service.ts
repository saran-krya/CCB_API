import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { FindOptionsWhere, In, Repository, SelectQueryBuilder } from 'typeorm';
import { SORT_ORDER } from '../../common/constants/sort.constants';
import { Bill, BillStatus } from '../billing-management/entities/bill.entity';
import { Community } from '../community/entities/community.entity';
import { Property } from '../property/entities/property.entity';
import { OccupancyStatus, Unit, UnitType } from '../unit/entities/unit.entity';
import { monthRange, roundMoney, todayIso } from './dashboard-month.util';
import { PIPELINE_STAGE, PIPELINE_STAGE_ORDER } from './dashboard.constants';
import {
  DashboardBillingPipelineResponse,
  DashboardCommunityOptionsResponse,
  DashboardConsumptionResponse,
  DashboardPipelineStageTotal,
  DashboardStatsResponse,
  DashboardUnitOccupancyResponse,
} from './dto/business-dashboard-response.dto';
import { DashboardQueryDto } from './dto/dashboard-query.dto';

const RESIDENTIAL_UNIT_TYPES = [UnitType.APARTMENT, UnitType.STUDIO];
const COMMERCIAL_UNIT_TYPES = [UnitType.OFFICE, UnitType.SHOP, UnitType.GARAGE];

/**
 * The business dashboard's figures. Every one can be limited to one community (`communityId`); the invoice figures and the pipeline are those of a billing month
 * (`month`: the bills whose billing period ends in it). What each figure really is:
 *  - the estate's counts and the unit occupancy are live counts of the tables;
 *  - the invoice figures and the "billed" stage of the pipeline are read from the bills (see PIPELINE_STAGE for what a stage means);
 *  - consumption by community is NOT computed yet — it needs the meter-reading consumption rules (opening reading, validated readings) that the billing engine owns,
 *    so it lists the communities with zeros rather than publishing an approximation.
 */
@Injectable()
export class DashboardService {
  constructor(
    @InjectRepository(Community) private readonly communityRepo: Repository<Community>,
    @InjectRepository(Property) private readonly propertyRepo: Repository<Property>,
    @InjectRepository(Unit) private readonly unitRepo: Repository<Unit>,
    @InjectRepository(Bill) private readonly billRepo: Repository<Bill>,
  ) {}

  async getStats(query: DashboardQueryDto): Promise<DashboardStatsResponse> {
    const { month, communityId } = query;
    const [totalCommunities, totalProperties, occupiedUnits, vacantUnits, unknownUnits, invoices] = await Promise.all([
      this.communityRepo.count({ where: communityId ? { id: communityId } : {} }),
      this.propertyRepo.count({ where: communityId ? { community: { id: communityId } } : {} }),
      this.unitRepo.count({ where: { ...this.unitScope(communityId), occupancyStatus: OccupancyStatus.OCCUPIED } }),
      this.unitRepo.count({ where: { ...this.unitScope(communityId), occupancyStatus: OccupancyStatus.VACANT } }),
      // units nobody has confirmed either way: counted, never guessed to be vacant
      this.unitRepo.count({ where: { ...this.unitScope(communityId), occupancyStatus: OccupancyStatus.UNKNOWN } }),
      this.getInvoiceCounts(month, communityId),
    ]);

    return {
      totalCommunities,
      totalProperties,
      totalUnits: occupiedUnits + vacantUnits + unknownUnits,
      occupiedUnits,
      vacantUnits,
      unknownUnits,
      ...invoices,
    };
  }

  async getUnitOccupancy(query: DashboardQueryDto): Promise<DashboardUnitOccupancyResponse> {
    const scope = this.unitScope(query.communityId);
    const count = (unitTypes: UnitType[], occupancyStatus: OccupancyStatus) => this.unitRepo.count({ where: { ...scope, unitType: In(unitTypes), occupancyStatus } });
    const [residentialOccupied, residentialVacant, residentialUnknown, commercialOccupied, commercialVacant, commercialUnknown] = await Promise.all([
      count(RESIDENTIAL_UNIT_TYPES, OccupancyStatus.OCCUPIED),
      count(RESIDENTIAL_UNIT_TYPES, OccupancyStatus.VACANT),
      count(RESIDENTIAL_UNIT_TYPES, OccupancyStatus.UNKNOWN),
      count(COMMERCIAL_UNIT_TYPES, OccupancyStatus.OCCUPIED),
      count(COMMERCIAL_UNIT_TYPES, OccupancyStatus.VACANT),
      count(COMMERCIAL_UNIT_TYPES, OccupancyStatus.UNKNOWN),
    ]);

    return {
      residential: { occupied: residentialOccupied, vacant: residentialVacant, unknown: residentialUnknown },
      commercial: { occupied: commercialOccupied, vacant: commercialVacant, unknown: commercialUnknown },
    };
  }

  async getConsumption(query: DashboardQueryDto): Promise<DashboardConsumptionResponse> {
    const communities = await this.listCommunities(query.communityId);
    return {
      month: query.month ?? null,
      communities: communities.map((community) => ({
        communityId: community.id,
        community: community.name,
        residential: 0,
        commercial: 0,
      })),
    };
  }

  async getBillingPipeline(query: DashboardQueryDto): Promise<DashboardBillingPipelineResponse> {
    const { month, communityId } = query;
    const [communities, billedRows] = await Promise.all([
      this.listCommunities(communityId),
      this.billsOfCycle(month, communityId)
        .andWhere('b.status = :status', { status: BillStatus.ISSUED })
        .select('c.id', 'communityId')
        .addSelect('COUNT(b.id)', 'invoices')
        .addSelect('SUM(b.totalDue)', 'amount')
        .groupBy('c.id')
        .getRawMany<{ communityId: number | string; invoices: string; amount: string | null }>(),
    ]);
    const billed = new Map(billedRows.map((row) => [Number(row.communityId), { invoices: Number(row.invoices), amount: Number(row.amount ?? 0) }]));

    const rows = communities.map((community) => ({
      communityId: community.id,
      community: community.name,
      billedPaid: 0,
      billedUnpaid: roundMoney(billed.get(community.id)?.amount ?? 0),
      readyToBill: 0,
      onHold: 0,
    }));

    // The stage totals the dashboard's table shows: how many bills and how much, per stage, over the communities in scope.
    const billedInvoices = communities.reduce((sum, community) => sum + (billed.get(community.id)?.invoices ?? 0), 0);
    const totals: Record<string, DashboardPipelineStageTotal> = {
      [PIPELINE_STAGE.BILLED_PAID]: { stage: PIPELINE_STAGE.BILLED_PAID, invoices: 0, amount: 0 },
      [PIPELINE_STAGE.BILLED_UNPAID]: {
        stage: PIPELINE_STAGE.BILLED_UNPAID,
        invoices: billedInvoices,
        amount: roundMoney(rows.reduce((sum, row) => sum + row.billedUnpaid, 0)),
      },
      [PIPELINE_STAGE.READY_TO_BILL]: { stage: PIPELINE_STAGE.READY_TO_BILL, invoices: 0, amount: 0 },
      [PIPELINE_STAGE.ON_HOLD]: { stage: PIPELINE_STAGE.ON_HOLD, invoices: 0, amount: 0 },
    };

    return { month: month ?? null, communities: rows, stages: PIPELINE_STAGE_ORDER.map((stage) => totals[stage]) };
  }

  /** The communities the dashboard's community filter lists — all of them, whatever the figure's own scope. */
  async getCommunityOptions(): Promise<DashboardCommunityOptionsResponse> {
    const communities = await this.listCommunities();
    return { communities: communities.map((community) => ({ id: community.id, name: community.name })) };
  }

  /** The units of one community (through their property), or all units. */
  private unitScope(communityId?: number): FindOptionsWhere<Unit> {
    return communityId ? { property: { community: { id: communityId } } } : {};
  }

  private listCommunities(communityId?: number): Promise<Community[]> {
    return this.communityRepo.find({ where: communityId ? { id: communityId } : {}, order: { name: SORT_ORDER.ASC } });
  }

  /** The bills of a billing month (those whose billing period ends in it) — all months when none is given — optionally of one community; joined to their property and community. */
  private billsOfCycle(month?: string, communityId?: number): SelectQueryBuilder<Bill> {
    const qb = this.billRepo.createQueryBuilder('b').innerJoin('b.property', 'p').innerJoin('p.community', 'c');
    if (month) {
      const { from, to } = monthRange(month);
      qb.andWhere('b.billingPeriodEnd BETWEEN :from AND :to', { from, to });
    }
    if (communityId) qb.andWhere('c.id = :communityId', { communityId });
    return qb;
  }

  /**
   * Paid / unpaid / overdue for the month. Bills have no PAID status — there is no Payments module — so nothing is paid yet and every ISSUED bill is unpaid; "overdue" is derived,
   * never stored: an ISSUED bill past its due date (the rule of BillingManagementService.getDisplayStatus). Overdue bills are therefore part of the unpaid ones.
   */
  private async getInvoiceCounts(month?: string, communityId?: number): Promise<Pick<DashboardStatsResponse, 'paidInvoices' | 'unpaidInvoices' | 'overdueBills'>> {
    const issued = () => this.billsOfCycle(month, communityId).andWhere('b.status = :status', { status: BillStatus.ISSUED });
    const [unpaidInvoices, overdueBills] = await Promise.all([
      issued().getCount(),
      issued().andWhere('b.billDueDate < :today', { today: todayIso() }).getCount(),
    ]);
    return { paidInvoices: 0, unpaidInvoices, overdueBills };
  }
}
