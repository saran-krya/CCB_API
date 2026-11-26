/** A billing month as the dashboard's month filter sends it: YYYY-MM. */
export const DASHBOARD_MONTH_PATTERN = /^\d{4}-(0[1-9]|1[0-2])$/;

/**
 * The stages of the billing cycle revenue pipeline, in the order the dashboard lists them.
 *
 * Only what the codebase can really say is counted:
 *  - BILLED_UNPAID — the month's bills that are ISSUED. There is no Payments module (see Bill: "no real payment-received signal exists anywhere in this codebase yet"),
 *    so every issued bill is still waiting to be paid.
 *  - BILLED_PAID — nothing can be paid yet, so it is always 0 until a payment signal exists.
 *  - READY_TO_BILL and ON_HOLD — they belong to the billing readiness engine (properties that are / are not ready for the next bill run), which does not produce
 *    amounts per community yet; they stay 0 rather than being estimated here.
 */
export const PIPELINE_STAGE = {
  BILLED_PAID: 'billedPaid',
  BILLED_UNPAID: 'billedUnpaid',
  READY_TO_BILL: 'readyToBill',
  ON_HOLD: 'onHold',
} as const;
export type PipelineStage = (typeof PIPELINE_STAGE)[keyof typeof PIPELINE_STAGE];

export const PIPELINE_STAGE_ORDER: readonly PipelineStage[] = [
  PIPELINE_STAGE.BILLED_PAID,
  PIPELINE_STAGE.BILLED_UNPAID,
  PIPELINE_STAGE.READY_TO_BILL,
  PIPELINE_STAGE.ON_HOLD,
];
