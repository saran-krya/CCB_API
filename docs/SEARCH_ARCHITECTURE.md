# Search, filter, sort and pagination — the architecture

How every list, picker and the header Global Search turns what a user typed into a query, in `CCB API` and `CCB_Web`. Everything below is what the
code does today; section 9 lists what it deliberately does not do yet.

## 1. The one pipeline

```
 text box ──▶ normalizeSearchInput (web: trim, single-space, ≤100)          lib/utils/search.util.ts
          ──▶ 300 ms pause (useDebouncedInput / useDebouncedSearch)          hooks/
          ──▶ axios request interceptor: `search` trimmed again, left out when empty   api/axios.tsx
          ──▶ GET …?search=Marina%20Community&sortBy=name&sortOrder=ASC&page=1&limit=20
          ──▶ @SearchTerm() / @SortableBy()  (DTO validation, 400 on a bad value)       common/dto/
          ──▶ applySearch()  → one bound, wildcard-escaped LIKE per word                common/utils/search-text.util.ts
          ──▶ applySort()    → ORDER BY taken from the list's allowlist                 common/utils/sort.util.ts
          ──▶ paginate()     → skip/take + total                                        common/utils/pagination.util.ts
```

Nothing the user typed is ever concatenated into SQL. Search words are bound parameters; the sort field is only a **key** into a map the list owns.

## 2. API contract of a list

| Parameter | Meaning | Rules |
|---|---|---|
| `page`, `limit` | paging | `page ≥ 1`; `limit` 1–100 (default per list: 20, or 10 for the short identity lists, 25 for file lists). Unchanged. |
| `search` | free text | trimmed, inner whitespace collapsed to one space, **blank = no search**, ≤ 100 characters (400 beyond), a repeated `?search=a&search=b` is a 400. **Every word must match** somewhere in the row's search columns, in any order. `%`, `_` and `\` are searched literally. |
| `sortBy` | sort field | one of the list's own fields (its allowlist, below); anything else is a **400**; blank = none chosen. Plain identifiers only (`^[A-Za-z][A-Za-z0-9_]*$`, ≤ 64) even where a list forgot to narrow it. |
| `sortOrder` | direction | `ASC` or `DESC`, any letter case; anything else is a 400. |

The response shapes (`{ items, pagination: { page, limit, total, totalPages } }` and each module's own variants) are unchanged.

**Renamed parameters (breaking for any client that built its own URL):** the identity lists used `search.query` (users, roles, role picker, policies, a policy's
roles, a role's policies, a user's permissions) and the roles list used `search.createdAt`. They are now `search` and `createdAt`. The CCB_Web client was changed in
the same change; a browser tab opened before the deployment keeps the old bundle and gets a 400 on those lists until it is reloaded.

## 3. Backend building blocks (`src/common`)

| File | What it gives a module |
|---|---|
| `utils/search-text.util.ts` | `cleanSearchInput`, `normalizeSearchTerm`, `escapeLikeTerm`, `likeContainsPattern`, `splitSearchWords`, `applyMultiWordSearch`, **`applySearch`**, **`matchesSearchTerm`** (same matching in memory) |
| `utils/sort.util.ts` | `aliasColumns`, `resolveSortDirection`, `resolveSortColumn`, `isSortField`, **`applySort`** |
| `dto/search-term.decorator.ts` | `@SearchTerm()` — the one declaration of a `search` (or text-filter) property |
| `dto/sortable-by.decorator.ts` | `@SortableBy(allowlist)` — the one declaration of a `sortBy` |
| `dto/base-pagination.dto.ts` | `BasePaginationDto`: `page`, `limit`, `@SearchTerm() search`, `sortBy` (identifier-only), `sortOrder` (upper-cased, `ASC`/`DESC`) |

### Adding a list (checklist)

1. In the DTO file export the allowlist and the search columns next to the query DTO:
   ```ts
   export const THING_SORT_COLUMNS = aliasColumns('t', ['name', 'code', 'createdAt']);   // or an object for joined/aliased columns
   export const THING_SEARCH_COLUMNS = ['t.name', 't.code'] as const;
   export class ThingQueryDto extends BasePaginationDto {
     @SortableBy(THING_SORT_COLUMNS)
     override sortBy?: string;
   }
   ```
2. In the service: `applySort(qb, THING_SORT_COLUMNS, query, { key: 'createdAt' }, 't.id')` and `applySearch(qb, THING_SEARCH_COLUMNS, query.search)`. A second
   text filter on the same query needs its own prefix: `applySearch(qb, ['t.city'], query.city, 'city')`.
3. Only columns the query **selects** may be sorted by when it uses `skip/take` with joins (TypeORM cannot page a query ordered by an unselected column).
4. Add the DTO (and its entity aliases) to `src/common/search-sort-contract.spec.ts`: it then checks injection strings, directions, blank/over-long/array
   searches and that every aliased column exists on its entity.
5. Never type a `@Query()` parameter with `Omit<…>`, `Pick<…>` or an interface: the validation pipe needs a **class** (see §6, the customer-portal finding).

### What each list searches and sorts

| List | Search looks in | Sort fields |
|---|---|---|
| Communities | name, code, business code, city, location (+ `city` filter) | name, code, businessCode, status, city, location, createdAt |
| Properties | name, code, business code, location | name, code, businessCode, propertyType, numberOfFloors, status, createdAt |
| Units | unit number, business code, owner id, tenant id | unitNumber, businessCode, floorNumber, unitType, unitSize, occupancyStatus, status, createdAt |
| Customers | full name, business code, e-mail, mobile, unit number | fullName, businessCode, residentType, email, mobile, accountStatus, registeredDate, createdAt |
| Registration requests | business code, first/last name, contact person, e-mail | businessCode, submittedDate, channel, accountType, residentType, status, createdAt |
| Bills (and the customer's own invoices) | bill number, property, unit | generatedAt, businessCode, billing/issue/due dates, totalDue, subtotal, vatAmount, consumptionKwh, status, issuedAt, propertyName, unitNumber, billRunBusinessCode |
| Billing cycles (+ approval queue) | community, property name/code, cycle code (+ `property` filter) | createdAt, updatedAt, status, frequency, readingStartDay/EndDay, effectiveFrom, submittedOn, approvalDate, billCycleId, communityName, propertyName, submittedBy, approvedBy … |
| Tariffs (+ approval queue) | name, business code | businessCode, name, status, version, propertyType, rateType, applicability, effectiveFrom/To, submittedOn, approvalDate, createdAt, submittedBy, approvedBy … |
| Bill run requests / my requests | business code, property | createdAt, submittedOn, status |
| SFTP files | file name, DTU (+ `property` filter) | createdAt, fileName, fileStatus, fileSizeBytes, processingCompletedAt, receivedMeterCount, validReadingCount, anomalyCount, community, property |
| Master / sub meters (+ exports) | code, serial number, DTU / unit, master meter code | code, serialNumber, dtuId or masterMeterCode/unitNumber, propertyName, communityName, status, installationDate, createdAt, id |
| Meter management drill-down | community / property name, unit number | name, code, status / unitNumber, floorNumber, status |
| Daily readings | meter id (missing rows: the meter's business code) | meterId, unit, readingDate, readingValue, closingReading; computed (in memory): openingReading, consumption, thirtyDayAvg, deviationPercent |
| Meter assignments | meter code/serial, unit, property | effectiveFrom, effectiveTo, createdAt |
| Users | name (as displayed), e-mail, mobile, **a role's name** | fullName, email, mobile, active, employeeCode, createdAt, roles |
| Roles / role picker | name, description, user category | roleName, userCategory, assignedUserCount, policyCount, createdAt / name, type, users |
| Policies, a policy's roles, a role's policies, a user's permissions | name, description (role name; type, how attached, category) | their own fixed lists (`@SortableBy`) |
| Audit logs / background jobs | action, module, actor / task name | createdAt, moduleName, action / their own list |
| Reading sources, files, conflicts, aliases, meter-master records, invitations, e-mail templates, attributes, document rules, module catalog | their own columns, through `applySearch` | fixed order (no client sort) |

The exact columns are the `*_SORT_COLUMNS` / `*_SEARCH_COLUMNS` constants next to each DTO — that is the single source of truth.

## 4. Multi-word and code search

`"Marina Community"`, `"Azizi Pearl"`, `"Building A"`, `"John Kumar"` — each word becomes its own condition `(col1 LIKE :w0 OR col2 LIKE :w0 …)`, the conditions
are AND-ed. One word behaves exactly like the old single `LIKE '%word%'`, so a code (`AZR-001`, `CUS-000042`) is found as before. The Users list adds the role
names as one more place a word can match (an `EXISTS` subquery, so a user holding several roles is still one row), through `extraPredicates`.

## 5. Frontend (`CCB_Web`)

* **One debounce, 300 ms** (`SEARCH_DEBOUNCE_MS`). `useDebouncedInput` is the box whose owner holds the value (`SearchFilterBar`, its text filters, `TableFilterInput` —
  the DataTable header filters of 13 screens); `useDebouncedSearch` is for a screen that owns its box (`InvoicesTab`). The six screens that hand-rolled `setTimeout`
  (Tariffs, Billing cycles, both approval lists, SFTP monitor, Invoices) lost their copies; the header filter is now the one debounce.
* **Normalization** is in one place per layer: `normalizeSearchInput` in the box, `normalizeSearchParams` in the axios request interceptor (so no screen can send
  `search=` or an untrimmed text), the DTO on the server.
* **Search resets to page 1, keeps filters and sort**: `useListControls.setSearch` (and each hand-written screen's page-reset effect).
* **Cancellation**: every GET that carries `params` takes a trailing `signal?: AbortSignal` and passes it to axios; every query hook passes React Query's `signal`
  (`queryFn: ({ signal }) => getXApi(params, signal)`). A new term, a filter change, leaving the screen or closing the dropdown aborts the request in flight, and an
  old answer can never replace a newer one (each term has its own query key *and* the request is cancelled). Guarded by `api/signal-forwarding.test.ts`. The server
  does not cancel the database query of an aborted request — the saving is the client's (bandwidth, no stale render).
* **Global Search** (`GlobalSearchDialog`): live while typing, 300 ms, **2 characters minimum** (`GLOBAL_SEARCH_MIN_LENGTH`), one constant each (the duplicated local
  copies and the comment that called it Enter-gated are gone).
* DataTable screens that let every header sort now pass `sortableColumns` listing only what the API can sort by.

## 6. Security findings fixed in this change

1. **Free `sortBy` in `ORDER BY`** — `community`, `property`, `unit`, `customer`, `registration-request`, `billing-management` (and the sync/meter lists) pasted
   `sortBy` into `orderBy(`alias.${sortBy}`)`. TypeORM passes anything it cannot map to a column through as raw SQL (ORDER BY injection, and sorting by columns such as
   `passwordHash`). Now: allowlist in the DTO (400) **and** in the service (`applySort` falls back to the default), prototype keys (`constructor`, `__proto__`) included.
2. **Customer-portal invoices were not validated at all.** `GET /customer-portal/invoices` typed its query `Omit<BillQueryDto, 'customerId'>`; a type alias leaves no
   runtime type, so the validation pipe skipped it and a portal user's `sortBy` reached `b.${sortBy}` and `limit` was unbounded. It is now `MyInvoicesQueryDto` (a real
   class, `customerId` refused). A scan over all 76 `@Query()` parameters found no other case.
3. **Unescaped LIKE** — 38 inline `%${term}%` patterns (24 services) treated `%` and `_` as wildcards; all now go through the helper. A source guard test fails on any
   new hand-built pattern, any interpolated `orderBy`, and any return of the dotted parameters.

## 7. Pagination

Server-side everywhere (`paginate()`); page sizes and size options are unchanged (`LIST_PAGE_SIZE_OPTIONS`, defaults in `list-defaults.ts`). Lists whose rows are not a table
query page in memory by necessity: the daily readings **"All validations" view** (real rows are unioned with synthesized *Missing* rows that do not exist in the database),
a **computed sort** (opening/consumption/30-day average/deviation need the reading history of every row), the import history, a user's permissions, a role's permissions
(only when the role has inline policies — see below), a policy's permissions and the unit readiness list (small per-user / per-role / per-policy / per-property sets
assembled in code). They use the same normalization (`matchesSearchTerm`), sort with a name/id tie-break, and page with `paginateArray()` (same `pagination` shape as
`paginate()`, a page past the end comes back as the last page).

The **Users / Roles / Policies** screens and everything around them (the role and policy pickers, Attach / Detach, a policy's attached roles, a user's and a role's
Permissions tabs, a policy's Permissions tab) search, filter, sort and page **only on the server**; the web client sends the query and renders the page:

| Screen | Endpoint | Notes |
|---|---|---|
| A role's Permissions (attached policies **and inline policies**) | `GET /roles/:roleId/policies/list` | `type` = `system` / `custom` / `inline`. The role's inline policies are listed only to an administrator viewer (`meta.typeOptions` offers `inline` only to them; for anyone else the type is an empty list). With no inline policy to show the attached policies are searched/sorted/paged by the database as before; otherwise both sets are merged, sorted (type: Custom, Inline, System) and paged in memory. Rows carry `kind: 'managed' | 'inline'`; an inline row's `attachedRoleCount` is `null`. |
| A policy's Permissions — resources | `GET /iam/policies/:id/permissions/list` | `search` (resource name/code or a granted action code), `sortBy` resource / accessLevel / scope, `includeRemaining` (also the catalogue resources the policy does not grant), paging. `meta` carries the counts the heading and the toggle show. `access` is data (`none` / `limited` + levels / `full`) that the client words. |
| A policy's Permissions — actions of one resource | `GET /iam/policies/:id/permissions/:resourceId/actions/list` | `search` (name, code, access level), `sortBy` action / code / accessLevel, paging; 404 for a resource the policy does not grant. |

Both policy-permission endpoints need `VIEW_POLICY` and show what `GET /iam/policies/:id` already returns to the same holders.

## 8. MySQL review (read-only, local development database `ccb` on localhost)

MySQL 8.0.46, `utf8mb4_0900_ai_ci` (case- and accent-insensitive, which is what the search relies on). **The local data is tiny** (meter_readings 95 rows, audit_logs 1 303,
customers 27, units 1 804), so timings say nothing; the plans do.

| Query | Plan | Decision |
|---|---|---|
| meter_readings: reading date + `meter_id LIKE '%x%'` (what the screen sends) | `ref` on `IDX_meter_readings_reading_date`, then the LIKE filters that day's rows | The list is always scoped by a date / cycle / property, so the date index bounds it. No index. |
| meter_readings: same, prefix `LIKE 'DTU-1%'` | same date index (the meter_id index is not what narrows it) | Prefix matching would change nothing. |
| audit_logs: multi-word search, newest first | backward scan of `IDX_audit_logs_created_at`, stops at the page size | fine; no index. |
| audit_logs: module filter + newest first | `IDX_29c0…(module_name, entity_id, created_at)` | fine. |
| audit_logs: the pager's `COUNT(*)` with a search | **full scan** (1 303 rows here) | see §9 — grows with the table. |
| customers: contains search | full scan of 27 rows | a leading `%` cannot use a B-tree on any engine; tiny table. |
| customers: `business_code LIKE 'CUS-0%'` | `range` on the unique index | shows prefix **would** be indexed. |

Decisions: **no FULLTEXT, no Elasticsearch/OpenSearch, no stored procedures or functions, no new index, no migration** — nothing in these plans justified one on this data, and a
schema change would also run automatically on the developer's database. **Prefix matching was considered and not applied**: switching the code columns to `LIKE 'x%'` would
stop users finding `001` inside `CMT-001`, which is the behaviour the screens have. Revisit with measured data from a production-sized clone.

## 9. Limitations and open items

* **Audit-log `COUNT` with a free-text search scans `audit_logs`** (the plan above). Harmless today; at millions of rows it needs a business decision — require the date
  range the screen already offers when a search is typed, or cap/approximate the total. Not changed here (it alters what the pager shows).
* **Large-table plans not measured**: there is no production-sized copy available; run `EXPLAIN` on a clone before choosing any index.
* **A stale browser tab** keeps the old `search.query` bundle until reloaded (§2).
* **Aborted requests still finish in MySQL** — NestJS does not cancel the query when the client disconnects.
* The daily-readings "All validations" view and computed sorts still fetch every row of the property and date, then page in memory (§7).
* Lists with no client sort (reading sources, files, …) still accept a harmless `sortBy` from the base class (identifier-only, ignored).
