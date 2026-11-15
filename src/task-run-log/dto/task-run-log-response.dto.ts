import { PaginatedResult } from '../../common/interfaces/paginated-result.interface';
import { TaskRunKind, TaskRunStatus } from '../entities/task-run.enums';

export interface TaskRunLogListItem {
  id: number;
  kind: TaskRunKind;
  taskName: string;
  status: TaskRunStatus;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
  resultSummary: string | null;
  /** EMAIL rows only — see TaskRunLog's own doc comment on why only the domain is ever stored. */
  recipientDomain: string | null;
}

export interface TaskRunLogFilterOption {
  value: string;
  label: string;
}

export interface TaskRunLogListResponse extends PaginatedResult<TaskRunLogListItem> {
  meta: {
    /** Every distinct `taskName` seen so far, for the filter dropdown — `kind`/`status` are fixed enums
     *  the frontend already knows, so (unlike AuditLogQueryService's own moduleName/action pair) only
     *  this one needs to come from the data. */
    taskNames: TaskRunLogFilterOption[];
  };
}
