# End-to-end checks for billing and meter readings (isolated clone ONLY)

Two scripts drive the **real HTTP API** against a **throw-away copy** of the local database. They exist to prove the billing-readiness / bill-run / bill-generation rules end to end,
which the unit specs (mocked repositories) cannot do: the real SQL, the real transactions, the real audit trail, the real two-level Finance approval.

| Script | Proves | Expected |
|---|---|---|
| `billing-readings-d4-d8.e2e.cjs` | D4 pending clean reading blocks readiness · D5 readiness re-checked at Finance level 1 and level 2 · D6 one reading billed from the previous valid reading · D8 no bill run for a property with zero billable units (single and batch) · unchanged invoices | 25 passed, 0 failed |
| `billing-opening-reading.e2e.cjs` | the opening of a single reading: verified commissioning baseline, missing / unverified baseline, long gap, normal sequence, assignment change, meter replacement (before / inside the window), recovery billing, manual-review resolution, historical invoices unchanged | 17 passed, 0 failed |

## SAFETY — read before running

These scripts are safe **only** because of the following. Do not weaken any of it.

- They **never write to the real database.** The source database (`DB_DATABASE` of `.env`) is only read (`SELECT`, `SHOW CREATE TABLE`). All changes happen in a new database named `ccb_repl_e2e<random>`, which is dropped at the end (the drop is refused for any other name).
- They refuse to run unless `.env` points the database at `localhost` / `127.0.0.1`. **Never point them at the DEV server (192.168.217.110) or any shared database.**
- They start a **second API** from this repository's source on its own port (default `4210`) against the clone. SFTP, SMTP and the external API base URL are redirected to `127.0.0.1` and the script refuses to start if they are not. **Never run them with real service credentials** (a throw-away API using real SFTP credentials once locked an account).
- Every user of the clone gets a throw-away password that exists only in memory; integrations and reading sources are switched off in the clone.
- They refuse to start without an explicit confirmation: `CCB_E2E_CONFIRM=clone-only`.
- Nothing is written into the repository: logs, raw storage and result JSON go to `$CCB_E2E_OUT` or `<temp dir>/ccb-e2e`.

## Run

From the `CCB API` folder (the local MySQL must be running and `.env` must hold the local database credentials; port 4210 must be free, `npm ci` done):

```
# Windows PowerShell
$env:CCB_E2E_CONFIRM = 'clone-only'; node scripts/e2e/billing-opening-reading.e2e.cjs run1 4210
$env:CCB_E2E_CONFIRM = 'clone-only'; node scripts/e2e/billing-readings-d4-d8.e2e.cjs run1 4210

# Git Bash
CCB_E2E_CONFIRM=clone-only node scripts/e2e/billing-opening-reading.e2e.cjs run1 4210
```

Arguments: `<label>` (names the result file) and optional `<port>` (default 4210). A run takes about 1–3 minutes (cloning ~14k rows, booting the second API ~20–60 s). Run **one at a time**: both use the same port and the same clone prefix.

The output lists every scenario as `PASS` / `FAIL` / `SEEN` (an observation, not an assertion) and ends with a `SUMMARY` line and `dropped ccb_repl_e2e… | remaining: 0`. The exit code is 0 even when scenarios fail — read the summary. A result file `<script>-<label>.json` is written to the output folder.

## What the fixtures assume (data-dependent)

The scenarios are shaped on the **local `ccb` data**, not on a synthetic database:

- property **41** (24 units, each with an open meter assignment) and property **65** (used by the opening script because it owns no bill run or bill, so the historical invoices of property 41 can be proven untouched);
- a billing cycle per property whose day rule is rewritten to 1 → 15 **inside the clone**; readings are inserted for 1–15 November 2026 and earlier months as each scenario needs;
- users in the clone with the roles `SUPER_ADMIN` (submits, commissions, replaces), `FINANCE` (level 1), `Cheif_Officer` (level 2) and `Technical` (reviews readings; the script grants it the reading-approval permission **inside the clone only**);
- the opening script adds, **inside the clone only**, an owner per unit of property 65 (a bill needs a current customer), makes a unit without a meter non-billable, and clones two spare meters from an existing one for the replacement scenarios.

If the local data changes shape (other property ids, other roles), adjust the constants at the top of the scenario section. A scenario that cannot be shaped reports `ERROR: …` and the clone is still dropped.

## After a crashed run

The script drops its clone in a `finally` block. If the process was killed, list and drop any leftovers by hand (only these names):

```sql
SHOW DATABASES LIKE 'ccb_repl_e2e%';
DROP DATABASE `ccb_repl_e2e…`;
```

and stop the second API if it is still listening on the port.
