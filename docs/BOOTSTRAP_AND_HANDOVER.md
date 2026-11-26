# Bootstrap, first launch and customer handover

> **Status (2026-11-24).** The setup-token design below is implemented (`src/modules/setup/setup-token.service.ts`); its specs were run and passed while it was written. After the "no tests" instruction nothing was run
> again. Nothing here was executed against any shared or production database.
> This replaces the in-memory token description of the first version of the setup feature. Companion documents: [ROLE_RESPONSIBILITIES.md](ROLE_RESPONSIBILITIES.md),
> [PLATFORM_RBAC.md](PLATFORM_RBAC.md) (platform and business RBAC scopes and the three administrator levels — further **system administrators** (`SYSTEM_ADMIN`) and **business administrators** are created as described there, §6; the
> first SUPER_ADMIN below needs no scope table), [ON_PREMISE_SUPER_ADMIN.md](ON_PREMISE_SUPER_ADMIN.md) (installation steps §5, the maintenance tool §7).
> **Updated 2026-11-25 for the final hierarchy:** the SUPER_ADMIN is the owner and the one cross-scope identity (System Administration **and** Business Administration); the earlier lines saying its navigation is the platform's only,
> or that it never has business access, are superseded below.

## The principle

CCB is developed and delivered by the development team and **run by the customer**. The development team delivers the application and hands administrative ownership to the customer. **The development team must not
keep a permanent customer SUPER_ADMIN credential**: no default permanent password exists anywhere; the customer's own administrator chooses their own password; every secret of the installation belongs to the
customer's operations.

## Three ways to create the first SUPER_ADMIN — in order of preference

| | How | Who chooses the password | Notes |
|---|---|---|---|
| **A. First-launch page (recommended)** | start the API with `BOOTSTRAP_SEED_ADMIN=false` and **no** `DEFAULT_ADMIN_PASSWORD`; open the sign-in page → it sends you to `/setup` while no SUPER_ADMIN exists | **the customer's administrator**, on the page, under the usual password policy | needs the one-time **setup token** (below). The engineer never learns the password |
| **B. Server maintenance tool** | `npm run maintenance:super-admin -- --email … --name "…" --apply` on the server | nobody: a random one-time password is printed once and **must be replaced at first sign-in** | hand it over immediately; it is stored nowhere |
| **C. Temporary password in the environment** (the default of `.env.example`) | `DEFAULT_ADMIN_EMAIL` = the **real address of the person who will administer the installation** + `DEFAULT_ADMIN_PASSWORD` | the administrator, at the forced change at first sign-in | remove `DEFAULT_ADMIN_PASSWORD` afterwards; a production start refuses the placeholder and the example address |

## The setup token (path A)

* **What it is.** The key to the first-launch page — not an account, not a password. It is **derived**: an HMAC-SHA-256 of the current time window under `JWT_SECRET`. Nothing is stored in the database or in memory.
* **Where to find it.** The API prints it to **its own log** the first time `GET /setup/status` finds an installation without a SUPER_ADMIN (opening the sign-in page does that). A restart prints it again.
* **Several API processes** (a cluster, two instances behind a balancer) compute the **same** token from the same `JWT_SECRET`: it does not matter which process printed it or which one the page reaches. No sticky
  routing is needed. (`JWT_SECRET` must be identical on every process — it already has to be, for sessions.)
* **Expiry.** A window is `SETUP_TOKEN_TTL_HOURS` long (default 24, at most 168). A printed token works for that window and the next — between one and two windows — and is then replaced by a new one the next
  start or status request prints. Rotating `JWT_SECRET` rotates it at once.
* **Fixed token (unattended installs).** `INITIAL_SETUP_TOKEN` (≥ 16 characters, ideally random) replaces the derived one: it does not expire by time, is never printed, and is the same on every process. Remove it
  from the environment file afterwards.
* **What closes the page.** The **database**, not any process: the moment a SUPER_ADMIN exists the page and the endpoint answer 403 (the same answer as for a wrong token — nothing says which), on every process, and the
  transaction that creates the account re-checks under a lock on the SUPER_ADMIN role, so two simultaneous requests cannot both succeed. A process that created the account also stops accepting at once.
* **What the token is not.** It is compared in constant time, never returned by any endpoint, never written to the audit log or any response, and never part of the `setup` audit rows.
* The endpoint is public but strictly throttled; a wrong token records nothing (an unauthenticated caller cannot fill the audit log).

## Deployment-engineer checklist

1. Prepare the environment file (never committed): `NODE_ENV=production`, `JWT_SECRET` (≥ 32 random characters), `ENCRYPTION_KEY`, `DB_*`, `CORS_ORIGINS`, the portal addresses; `BOOTSTRAP_SEED_ADMIN=false`; no
   `DEFAULT_ADMIN_PASSWORD`; leave `BOOTSTRAP_SEED_DEMO_DATA` unset. (Details: ON_PREMISE_SUPER_ADMIN.md §5.)
2. Start the API once. The first start seeds the SUPER_ADMIN **role** and no account, and reconciles the BUSINESS_ADMIN role and its system policy.
3. Open the sign-in page. It redirects to `/setup`. Read the token from the API log (or use the fixed one).
4. **The customer's named administrator** opens `/setup`, enters the token (given in person or through a channel the customer trusts), their own details and **their own password**. The engineer must not choose, see or
   keep it.
5. The administrator signs in and completes **Platform setup** (`/platform/setup`): application and database, security, infrastructure (SMTP and cache — warnings, not blockers), global defaults, the **initial
   SYSTEM_ADMIN** (the platform's own administrator; the API verifies the protected role and its system-managed policy and assigns the role — no role or policy dropdown) and the **initial
   BUSINESS_ADMIN** (created and assigned by the API — the page has no role dropdown — by invitation or with a temporary password that must be replaced at first sign-in — the customer-nominated administrator activates their own
   account), review → **Complete**. The SUPER_ADMIN's sidebar has **two top-level expandable parents, System Administration and Business Administration**, with no switch; **the customer's BUSINESS_ADMIN** then owns the business day to day (users, roles,
   policies, data) and administers its own account — the SUPER_ADMIN keeps only that account's **invitation** (if the activation link expires it can be re-sent, cancelled or issued again from Invitations), never the account itself.
   Further business administrators, and further **system administrators** (`SYSTEM_ADMIN`, System Administration only — *System users*), are added by the SUPER_ADMIN afterwards (PLATFORM_RBAC.md §6).
6. **The first SUPER_ADMIN created is the installation's *initial* administrator** — the one that can never be deleted, deactivated or locked out through the application. Make sure it is the **customer's** person.
   If the engineer had to use a temporary account to install, create the customer's SUPER_ADMIN first, then retire the engineer's account:
   `npm run maintenance:super-admin -- --retire --email <engineer> --apply` (refused unless another active SUPER_ADMIN who can sign in exists; the protection passes to the oldest remaining active one).
7. Remove `INITIAL_SETUP_TOKEN` and `DEFAULT_ADMIN_PASSWORD` from the environment file and restart.
8. Hand over the server secrets (`JWT_SECRET`, `ENCRYPTION_KEY`, the database credentials) to the customer's operations and **keep no copy**. They are the customer's: nobody at the development team needs them
   afterwards.

### How to see that the handover is complete (read-only)

* `GET /api/v1/setup/status` → `requiresInitialSuperAdmin: false`, `setupCompleted: true`.
* The API log has the line *"The first SUPER_ADMIN of this installation was created … the first-launch setup is now closed."*
* `npm run maintenance:super-admin -- --list` (read-only) lists only the customer's administrators.
* Audit Logs (module `setup`): `INITIAL_SUPER_ADMIN_CREATED`, `SYSTEM_ADMIN_CREATED`, `BUSINESS_ADMIN_CREATED`, `SETUP_COMPLETED` — none of them carries a password or a token.

## What the customer does by hand

1. Choose the SUPER_ADMIN person(s) and create the account on the first-launch page (a second SUPER_ADMIN, so that no one is a single point of failure).
2. Platform Settings → **SMTP**: enter the mail server, test it. (Without it, invitations and every business e-mail cannot be sent; the setup says so as a warning.)
3. Finish the setup wizard and create the initial SYSTEM_ADMIN and the initial BUSINESS_ADMIN (the setup reads complete only once both can sign in).
4. As SUPER_ADMIN, **enter each reading source's connection once** (the BUSINESS_ADMIN registers the sources and their business settings; it cannot enter a connection) — see
   [READING_SOURCE_RESPONSIBILITIES.md](READING_SOURCE_RESPONSIBILITIES.md).
5. As BUSINESS_ADMIN, set up the business e-mail templates ([EMAIL_ARCHITECTURE.md](EMAIL_ARCHITECTURE.md)); choosing which template an event sends needs the staged migration
   `1799100000000-AddEmailEventBindings` **approved and applied** (not done by this change).
6. Review which existing roles list `*_USER`, `*_ROLE`, `*_POLICY` and `READING_SOURCE_*` codes (they become active — ROLE_RESPONSIBILITIES.md, "Upgrade notes").
7. Keep the installation's backups and its secrets (above) under the customer's own procedures.

## Safe defaults and limits

* A start never creates a second default administrator on an initialized database; the setup page exists only while there is no SUPER_ADMIN, and nothing redirects anyone to it otherwise.
* An installation that never completes the setup keeps its data and its business roles exactly as before; completion only writes the marker. Completing it stops nothing: the SUPER_ADMIN keeps both areas. **A SUPER_ADMIN never
  *approves* business transactions** (the 9 approval codes are never granted to it), and **a SYSTEM_ADMIN has no business access at all** — so until a BUSINESS_ADMIN (or business roles) exist nobody approves or runs the business
  day to day: complete the setup first.
* Not covered: a managed way to hand the **initial** SUPER_ADMIN protection to someone other than the oldest active administrator (it follows the data, see ON_PREMISE_SUPER_ADMIN.md §4.1).
