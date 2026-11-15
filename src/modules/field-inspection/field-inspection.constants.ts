import { AUDIT_MODULE } from '../../audit/audit.constants';

export const FIELD_INSPECTION_AUDIT_MODULE_NAME = AUDIT_MODULE.FIELD_INSPECTION;

// Mirrors TariffAuditAction's own convention (tariff.constants.ts): one enum value per
// state-changing FieldInspectionService method. CREATE is the only one today —
// FieldInspectionRequestStatus (field-inspection-request.entity.ts) documents that this feature
// intentionally has no update/approve/reject/resolve workflow of its own yet ("a single real state
// today (REQUESTED)... Extending it with real intermediate states is a future change, not something
// to invent here without a corresponding UI to act on them"). Add the matching action here (and a
// new FieldInspectionService.audit(...) call) if/when that workflow is actually built.
export enum FieldInspectionAuditAction {
  CREATE = 'CREATE',
}
