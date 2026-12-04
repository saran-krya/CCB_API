import { PipelineStage } from '../dashboard.constants';

/** GET /dashboard/stats — the estate's counts, and the invoices of the requested billing month. */
export interface DashboardStatsResponse {
  totalCommunities: number;
  totalProperties: number;
  totalUnits: number;
  occupiedUnits: number;
  vacantUnits: number;
  /** Units whose occupancy nobody has confirmed (a move-in or move-out has never been recorded): "Unknown / Not Registered". Occupied + vacant + unknown = total. */
  unknownUnits: number;
  /** Always 0 until a payment signal exists (there is no Payments module). */
  paidInvoices: number;
  /** The month's ISSUED bills — all of them are still waiting to be paid, those past their due date included. */
  unpaidInvoices: number;
  /** The month's ISSUED bills past their due date (derived, never stored — the rule of BillingManagementService.getDisplayStatus). */
  overdueBills: number;
}

export interface UnitOccupancyBucket {
  occupied: number;
  vacant: number;
  /** Not confirmed either way — never counted as vacant. */
  unknown: number;
}

/** GET /dashboard/unit-occupancy */
export interface DashboardUnitOccupancyResponse {
  residential: UnitOccupancyBucket;
  commercial: UnitOccupancyBucket;
}

export interface DashboardConsumptionRow {
  communityId: number;
  community: string;
  residential: number;
  commercial: number;
}

/** GET /dashboard/consumption */
export interface DashboardConsumptionResponse {
  month: string | null;
  communities: DashboardConsumptionRow[];
}

export interface DashboardPipelineRow {
  communityId: number;
  community: string;
  billedPaid: number;
  billedUnpaid: number;
  readyToBill: number;
  onHold: number;
}

/** One stage of the pipeline across the communities in scope: how many bills, and their amount (AED). */
export interface DashboardPipelineStageTotal {
  stage: PipelineStage;
  invoices: number;
  amount: number;
}

/** GET /dashboard/billing-pipeline */
export interface DashboardBillingPipelineResponse {
  month: string | null;
  communities: DashboardPipelineRow[];
  stages: DashboardPipelineStageTotal[];
}

export interface DashboardCommunityOption {
  id: number;
  name: string;
}

/** GET /dashboard/communities — what the dashboard's community filter lists. */
export interface DashboardCommunityOptionsResponse {
  communities: DashboardCommunityOption[];
}
