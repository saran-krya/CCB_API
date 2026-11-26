import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { ERROR_MESSAGES } from '../../common/constants/error-messages.constants';
import { SORT_ORDER } from '../../common/constants/sort.constants';
import { paginateArray } from '../../common/utils/pagination.util';
import { matchesSearchTerm } from '../../common/utils/search-text.util';
import { AccessSummary, summarizeAccess } from './action-presentation';
import { PolicyPermissionActionsQueryDto, PolicyPermissionsQueryDto } from './dto/policy-permissions-query.dto';
import { Policy } from './entities/policy.entity';
import { PolicyStatement } from './entities/policy-statement.entity';
import { IamService } from './iam.service';

const NOT_GRANTED_MESSAGE = 'This policy grants no permission on that resource.';

/** One row of a policy's resources table. */
export interface PolicyPermissionResourceRow {
  resourceId: number;
  name: string;
  code: string;
  /** The policy has a statement for this resource; false only for a "remaining" row (a catalogue resource the policy does not grant). */
  granted: boolean;
  grantedActionCount: number;
  /** What the statement grants of the resource, as data — the client words it ("Full access", "Limited: Read, Write", "None"). */
  access: AccessSummary;
}

/** One row of the table of the actions a policy grants on one resource. */
export interface PolicyPermissionActionRow {
  code: string;
  /** The action's catalogue name; the code itself for a code the catalogue no longer has. */
  name: string;
  accessLevel: string | null;
  accessLevelLabel: string | null;
}

const ACCESS_RANK: Record<AccessSummary['kind'], number> = { none: 0, limited: 1, full: 2 };
const compareText = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: 'base' });

/**
 * The Policy details > Permissions tab, read side: the resources a policy covers (with what it grants on each) and, one level down, the actions it
 * grants on one resource — each searched, sorted and paged here, so the web client only reports what the user asked for. A policy holds a handful
 * to a few dozen statements (one per resource), and its rows are assembled from the statements and the resource/action catalogue rather than read
 * as database rows, so — like a user's permissions (UserPermissionsService) — the set is built whole and then searched / sorted / paged in memory.
 *
 * Reading a policy's content is what `GET iam/policies/:id` already offers to the same VIEW_POLICY holders; these lists show nothing more.
 */
@Injectable()
export class PolicyPermissionsService {
  constructor(
    @InjectRepository(Policy) private readonly policies: Repository<Policy>,
    @InjectRepository(PolicyStatement) private readonly statements: Repository<PolicyStatement>,
    private readonly iam: IamService,
  ) {}

  /** The resources a policy covers. With `includeRemaining`, also every other resource of the catalogue (each reading "None"). */
  async listResources(policyId: number, query: PolicyPermissionsQueryDto) {
    await this.assertPolicyExists(policyId);
    const [statements, catalog] = await Promise.all([
      this.statements.find({ where: { policyId }, relations: { resource: true }, order: { id: SORT_ORDER.ASC } }),
      this.iam.findAllResourcesWithActions(),
    ]);
    const catalogById = new Map(catalog.map((resource) => [resource.id, resource]));

    const granted = statements.map((statement) => ({
      row: {
        resourceId: statement.resourceId,
        name: statement.resource?.name ?? catalogById.get(statement.resourceId)?.name ?? `Resource #${statement.resourceId}`,
        code: statement.resource?.code ?? catalogById.get(statement.resourceId)?.code ?? '',
        granted: true,
        grantedActionCount: statement.actions.length,
        access: summarizeAccess(statement.actions, catalogById.get(statement.resourceId)?.availableActions ?? []),
      } satisfies PolicyPermissionResourceRow,
      codes: statement.actions,
    }));
    const grantedIds = new Set(statements.map((statement) => statement.resourceId));
    const remaining = catalog
      .filter((resource) => !grantedIds.has(resource.id))
      .map((resource) => ({
        row: { resourceId: resource.id, name: resource.name, code: resource.code, granted: false, grantedActionCount: 0, access: summarizeAccess([], []) } satisfies PolicyPermissionResourceRow,
        codes: [] as string[],
      }));

    // every word must be found, in any order, in the resource's name, its code or the code of an action the policy grants on it
    const matching = [...granted, ...(query.includeRemaining ? remaining : [])].filter(({ row, codes }) => matchesSearchTerm(query.search, row.name, row.code, ...codes));

    const sign = query.sortOrder === SORT_ORDER.DESC ? -1 : 1;
    const primary = (a: PolicyPermissionResourceRow, b: PolicyPermissionResourceRow): number => {
      if (query.sortBy === 'accessLevel') return ACCESS_RANK[a.access.kind] - ACCESS_RANK[b.access.kind] || a.grantedActionCount - b.grantedActionCount;
      // "All records" (a granted row) reads before "—" (a remaining one)
      if (query.sortBy === 'scope') return Number(b.granted) - Number(a.granted);
      return compareText(a.name, b.name);
    };
    // Ties fall back to the name (then the id) so the order never jumps between requests.
    const rows = matching
      .map(({ row }) => row)
      .sort((a, b) => sign * primary(a, b) || compareText(a.name, b.name) || a.resourceId - b.resourceId);

    return {
      ...paginateArray(rows, query),
      meta: {
        grantedCount: statements.length,
        // the catalogue is what a policy can name; if it is unavailable the policy's own resources are all there is to count
        totalCount: catalog.length || statements.length,
        remainingCount: remaining.length,
      },
    };
  }

  /** The actions a policy grants on one resource. 404 for a resource the policy has no statement for. */
  async listActions(policyId: number, resourceId: number, query: PolicyPermissionActionsQueryDto) {
    await this.assertPolicyExists(policyId);
    const [statement, catalog] = await Promise.all([
      this.statements.findOne({ where: { policyId, resourceId }, relations: { resource: true } }),
      this.iam.findAllResourcesWithActions(),
    ]);
    if (!statement) throw new NotFoundException(NOT_GRANTED_MESSAGE);

    const catalogResource = catalog.find((resource) => resource.id === resourceId);
    const actionByCode = new Map(catalog.flatMap((resource) => resource.availableActions).map((action) => [action.code, action]));
    const withOrder = [...new Set(statement.actions)].map((code) => {
      const action = actionByCode.get(code);
      return {
        row: { code, name: action?.name ?? code, accessLevel: action?.accessLevel ?? null, accessLevelLabel: action?.accessLevelLabel ?? null } satisfies PolicyPermissionActionRow,
        // an action the catalogue no longer has sorts after the ones it does
        order: action?.accessLevelOrder ?? Number.MAX_SAFE_INTEGER,
      };
    });

    const matching = withOrder.filter(({ row }) => matchesSearchTerm(query.search, row.name, row.code, row.accessLevelLabel));

    const sign = query.sortOrder === SORT_ORDER.DESC ? -1 : 1;
    const primary = (a: (typeof withOrder)[number], b: (typeof withOrder)[number]): number => {
      if (query.sortBy === 'code') return compareText(a.row.code, b.row.code);
      if (query.sortBy === 'accessLevel') return a.order === b.order ? 0 : a.order < b.order ? -1 : 1;
      return compareText(a.row.name, b.row.name);
    };
    const rows = [...matching]
      .sort((a, b) => sign * primary(a, b) || compareText(a.row.name, b.row.name) || compareText(a.row.code, b.row.code))
      .map(({ row }) => row);

    return {
      ...paginateArray(rows, query),
      meta: {
        resource: {
          id: resourceId,
          name: statement.resource?.name ?? catalogResource?.name ?? `Resource #${resourceId}`,
          code: statement.resource?.code ?? catalogResource?.code ?? '',
        },
        // how many actions the policy grants here in all — the search narrows the page, not this
        totalActions: withOrder.length,
      },
    };
  }

  private async assertPolicyExists(policyId: number): Promise<void> {
    if (!(await this.policies.exist({ where: { id: policyId } }))) throw new NotFoundException(ERROR_MESSAGES.POLICY_NOT_FOUND);
  }
}
