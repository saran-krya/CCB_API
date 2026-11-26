/**
 * billing-readings-d4-d8.e2e.cjs
 *
 * ISOLATED-CLONE-ONLY end-to-end check. It NEVER touches the real database, the DEV server or any external service:
 *   - it copies the LOCAL `ccb` database (SELECT / SHOW only on the source) into a throw-away database named `ccb_repl_e2e<random>`, and changes ONLY that clone;
 *   - every user of the clone gets a throw-away password (in memory only); integrations and reading sources are switched off in the clone;
 *   - it starts a SECOND API (ts-node, this repository's source) on its own port against the clone, with SFTP / SMTP / external endpoints redirected to 127.0.0.1
 *     (it refuses to start otherwise), drives the real HTTP API, then stops the API and DROPS the clone (only a name matching ccb_repl_e2e*).
 *
 * Covers: D4 (a pending clean reading blocks readiness), D5 (readiness re-checked at Finance approval level 1 and 2), D6 (one reading billed from the previous valid reading), D8 (no bill run for a property without billable units: single and batch), and an unchanged-invoice chain.
 * Expected on a healthy build: 25 passed, 0 failed (a few observations are printed for information).
 *
 * Run (from the CCB API folder):   CCB_E2E_CONFIRM=clone-only node scripts/e2e/billing-readings-d4-d8.e2e.cjs <label> [port]
 * See scripts/e2e/README.md before running. Fixtures assume the shape of the local `ccb` data (property 41 and 65, see README).
 */
'use strict'
/**
 * Isolated-clone end-to-end run for D4 (kept), D5 (readiness re-checked at every Finance approval level), D6 (one reading + the previous valid reading) and D8
 * (no bill run for a property without billable units, single and batch).   node d568-e2e.cjs <label> [port]
 *
 * Clones the LOCAL ccb database into a throw-away database (reads ccb, writes ONLY the clone), gives every clone user a throw-away password (in memory only),
 * switches every integration / reading source off in the clone, boots a SECOND API (ts-node, live source, own port) against it with every external endpoint
 * redirected to nothing, drives the real HTTP API, then stops the API and drops the clone. Never touches the real ccb database or the DEV server.
 */
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')

const API_DIR = path.resolve(__dirname, '..', '..')
const SCRATCH = process.env.CCB_E2E_OUT || path.join(require('os').tmpdir(), 'ccb-e2e')
fs.mkdirSync(SCRATCH, { recursive: true })
if (process.env.CCB_E2E_CONFIRM !== 'clone-only') {
  console.error('This script creates a throw-away clone of the LOCAL ccb database, starts a second API against it and drops the clone afterwards.')
  console.error('It never touches the real database or the DEV server. Read scripts/e2e/README.md, then re-run with:  CCB_E2E_CONFIRM=clone-only node ' + path.relative(process.cwd(), __filename) + ' <label> [port]')
  process.exit(2)
}
const req = (m) => require(require.resolve(m, { paths: [API_DIR] }))
const mysql = req('mysql2/promise')
const dotenv = req('dotenv')
const bcrypt = req('bcryptjs')

const LABEL = process.argv[2] || 'run'
const PORT = Number(process.argv[3] || 4210)
const BASE = `http://127.0.0.1:${PORT}`
const API = `${BASE}/api/v1`
const PROPERTY = 41
const OTHER_PROPERTY = 65
const SKIP_ROWS = new Set(['refresh_tokens', 'user_devices', 'user_login_history', 'audit_logs', 'sftp_ingestion_logs', 'customer_activation_tokens', 'account_invitations'])

const results = []
const log = (s) => console.log(s)
const check = (id, desc, expected, actual) => {
  const ok = JSON.stringify(expected) === JSON.stringify(actual)
  results.push({ id, desc, ok, expected, actual })
  log(`${ok ? 'PASS' : 'FAIL'}  ${id}  ${desc}${ok ? '' : `  | expected ${JSON.stringify(expected)} got ${JSON.stringify(actual)}`}`)
}
const observe = (id, desc, value) => {
  results.push({ id, desc, observed: value })
  log(`SEEN  ${id}  ${desc}  | ${JSON.stringify(value)}`)
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function cloneDatabase() {
  const env = dotenv.parse(fs.readFileSync(path.join(API_DIR, '.env')))
  if (!['localhost', '127.0.0.1'].includes((env.DB_HOST || '').trim())) throw new Error('DB_HOST is not local')
  const base = { host: env.DB_HOST, port: Number(env.DB_PORT || 3306), user: env.DB_USERNAME, password: env.DB_PASSWORD }
  const source = env.DB_DATABASE
  const admin = await mysql.createConnection(base)
  const clone = `ccb_repl_e2e${Date.now().toString(36)}`
  await admin.query(`CREATE DATABASE \`${clone}\` CHARACTER SET utf8mb4`)
  const c = await mysql.createConnection({ ...base, database: clone })
  await c.query('SET FOREIGN_KEY_CHECKS = 0')
  const [tables] = await admin.query("SELECT table_name AS t FROM information_schema.tables WHERE table_schema = ? AND table_type = 'BASE TABLE' ORDER BY table_name", [source])
  for (const { t } of tables) {
    const [[ddl]] = await admin.query(`SHOW CREATE TABLE \`${source}\`.\`${t}\``)
    await c.query(ddl['Create Table'])
  }
  let rows = 0
  for (const { t } of tables) {
    if (SKIP_ROWS.has(t)) continue
    const [cols] = await admin.query("SELECT column_name AS c FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND (generation_expression IS NULL OR generation_expression = '') ORDER BY ordinal_position", [source, t])
    const list = cols.map((x) => `\`${x.c}\``).join(', ')
    const [res] = await c.query(`INSERT INTO \`${clone}\`.\`${t}\` (${list}) SELECT ${list} FROM \`${source}\`.\`${t}\``)
    rows += res.affectedRows
  }
  await c.query('SET FOREIGN_KEY_CHECKS = 1')
  await admin.end()
  log(`cloned ${tables.length} tables, ${rows} rows into ${clone}`)
  return { clone, base, c }
}

async function dropDatabase(base, clone) {
  if (!/^ccb_repl_e2e[a-z0-9]+$/.test(clone)) throw new Error('refusing: not a throw-away clone name')
  const admin = await mysql.createConnection(base)
  await admin.query(`DROP DATABASE IF EXISTS \`${clone}\``)
  const [left] = await admin.query('SELECT COUNT(*) AS n FROM information_schema.schemata WHERE schema_name = ?', [clone])
  await admin.end()
  log(`dropped ${clone} | remaining: ${left[0].n}`)
}

function bootApi(db) {
  const env = {
    ...process.env,
    NODE_ENV: 'development',
    PORT: String(PORT),
    DB_DATABASE: db,
    DB_SYNCHRONIZE: 'false',
    DB_MIGRATIONS_RUN: 'false',
    DB_LOGGING: 'false',
    SFTP_CRON_ENABLED: 'false', SFTP_HOST: '127.0.0.1', SFTP_PORT: '1', SFTP_USERNAME: 'none', SFTP_PASSWORD: 'none',
    SMTP_HOST: '127.0.0.1', SMTP_PORT: '1',
    CONVERSEZEN_BASE_URL: 'http://127.0.0.1:1',
    REDIS_DB: '14',
    THROTTLE_LIMIT: '100000', THROTTLE_AUTH_LIMIT: '1000',
    READING_RAW_STORAGE_DIR: path.join(SCRATCH, 'raw-' + db),
  }
  for (const k of ['SFTP_HOST', 'SMTP_HOST', 'CONVERSEZEN_BASE_URL']) if (!/127\.0\.0\.1/.test(env[k])) throw new Error('refusing: ' + k + ' is not isolated')
  const logFile = path.join(SCRATCH, `api-${db}.log`)
  const out = fs.openSync(logFile, 'w')
  const child = spawn(process.execPath, [path.join(API_DIR, 'node_modules/ts-node/dist/bin.js'), '-T', '-r', 'tsconfig-paths/register', 'src/main.ts'], { cwd: API_DIR, env, stdio: ['ignore', out, out], windowsHide: true })
  const state = { exited: null, logFile }
  child.on('exit', (code) => { state.exited = code })
  return { child, state }
}

async function waitReady(state) {
  const started = Date.now()
  while (Date.now() - started < 240000 && state.exited === null) {
    try {
      const res = await fetch(`${BASE}/health/ready`)
      if (res.status) return Math.round((Date.now() - started) / 1000)
    } catch { /* not up yet */ }
    await sleep(2000)
  }
  const lines = fs.readFileSync(state.logFile, 'utf8').split(/\r?\n/).filter(Boolean)
  throw new Error(`API not ready (exited=${state.exited}). Last log lines:\n${lines.slice(-25).map((l) => l.slice(0, 220)).join('\n')}`)
}

async function login(user) {
  const res = await fetch(`${API}/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-ccb-client': 'web' }, body: JSON.stringify({ email: user.email, password: user.password }) })
  const body = await res.json().catch(() => ({}))
  if (!res.ok) return null
  return body.data && body.data.accessToken
}
function client(token) {
  const call = async (method, url, body) => {
    const res = await fetch(`${API}${url}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-ccb-client': 'web' }, body: body === undefined ? undefined : JSON.stringify(body) })
    const json = await res.json().catch(() => ({}))
    return { status: res.status, data: json && json.data, message: json && json.message, raw: json }
  }
  return { get: (u) => call('GET', u), post: (u, b) => call('POST', u, b ?? {}), patch: (u, b) => call('PATCH', u, b ?? {}) }
}

(async () => {
  const startedAt = Date.now()
  let base = null
  let clone = null
  let conn = null
  let child = null
  try {
    const cl = await cloneDatabase()
    base = cl.base; clone = cl.clone; conn = cl.c
    const sql = async (s, p) => (await conn.query(s, p))[0]

    await sql('UPDATE integration_sources SET enabled = 0')
    await sql('UPDATE reading_sources SET enabled = 0, paused = 1')
    const users = await sql("SELECT u.id, u.email, GROUP_CONCAT(r.role_name) AS roles FROM users u LEFT JOIN user_roles ur ON ur.user_id = u.id LEFT JOIN roles r ON r.id = ur.role_id WHERE u.deleted_at IS NULL GROUP BY u.id, u.email")
    const creds = new Map()
    for (const u of users) {
      const pw = `Tst-${Math.random().toString(36).slice(2, 10)}A1!`
      await sql('UPDATE users SET password_hash = ?, active = 1, must_change_password = 0 WHERE id = ?', [bcrypt.hashSync(pw, 10), u.id])
      creds.set(u.id, { id: u.id, email: u.email, password: pw, roles: u.roles || '' })
    }
    // the reviewer permission (a business approval SUPER_ADMIN may never hold): granted INSIDE THE CLONE ONLY, as an inline policy of one non-administrator role
    const [reviewerRole] = await sql("SELECT id FROM roles WHERE role_name = 'Technical' AND deleted_at IS NULL")
    if (reviewerRole) {
      const ins = await sql("INSERT INTO role_inline_policies (roleId, name, description, created_at, updated_at) VALUES (?, 'e2e-reviewer', 'throw-away clone only', NOW(6), NOW(6))", [reviewerRole.id])
      await sql("INSERT INTO role_inline_policy_statements (policyId, resourceId, effect, actions, created_at, updated_at) VALUES (?, 16, 'Allow', JSON_ARRAY('METER_READING_APPROVE'), NOW(6), NOW(6))", [ins.insertId])
    }
    // what the bills table held in the clone before any scenario touched it (it must equal the real database's: 72 bills)
    const [histBefore] = await sql("SELECT COUNT(*) AS n, ROUND(SUM(total_due), 2) AS total, MD5(GROUP_CONCAT(CONCAT_WS('|', id, consumption_kwh, subtotal, vat_amount, total_due, status) ORDER BY id)) AS fp FROM bills")
    observe('H0', 'historical bills in the clone at the start', histBefore)

    const boot = bootApi(clone)
    child = boot.child
    log(`API starting on :${PORT} against ${clone} (ts-node, live source) ...`)
    log(`API ready after ${await waitReady(boot.state)}s`)

    const NEED = ['METER_READING_APPROVE', 'BILL_RUN_APPROVE', 'BILL_RUN_SUBMIT']
    const who = []
    for (const u of creds.values()) {
      const token = await login(u)
      if (!token) continue
      const actions = (await client(token).get('/auth/me/actions')).data
      const codes = new Set((actions && actions.actionCodes) || [])
      who.push({ ...u, token, has: Object.fromEntries(NEED.map((n) => [n, codes.has(n)])) })
    }
    const isSuper = (w) => w.roles.split(',').includes('SUPER_ADMIN')
    const sa = who.find(isSuper)
    const reviewer = who.find((w) => !isSuper(w) && w.has.METER_READING_APPROVE)
    const financeL1 = who.find((w) => w.roles.split(',').includes('FINANCE') && w.has.BILL_RUN_APPROVE)
    const chiefL2 = who.find((w) => w.roles.split(',').includes('Cheif_Officer') && w.has.BILL_RUN_APPROVE)
    log(`users able to log in: ${who.length}/${creds.size} | superAdmin=${!!sa} reviewer=${reviewer ? reviewer.roles : 'NONE'} financeL1=${!!financeL1} chiefL2=${!!chiefL2}`)
    if (!sa || !reviewer || !financeL1 || !chiefL2) throw new Error('the clone lacks a user the scenarios need')
    const S = client(sa.token)
    const R = client(reviewer.token)
    const F1 = client(financeL1.token)
    const C2 = client(chiefL2.token)

    // ---- fixtures: a closed cycle 1-15 Nov and two approved clean readings per billable unit, for property 41 (and 65) ----
    const shape = async (pid) => {
      const [master] = await sql('SELECT id, current_version_id FROM billing_cycle_masters WHERE property_id = ?', [pid])
      await sql('UPDATE billing_cycle_versions SET reading_start_day = 1, reading_end_day = 15 WHERE id = ?', [master.current_version_id])
      const [prop] = await sql('SELECT community_id FROM properties WHERE id = ?', [pid])
      const units = await sql(
        `SELECT u.id AS unit_id, u.unit_number, a.sub_meter_id, sm.business_code FROM units u
           JOIN meter_assignments a ON a.unit_id = u.id AND a.effective_to IS NULL JOIN sub_meters sm ON sm.id = a.sub_meter_id
          WHERE u.property_id = ? AND u.deleted_at IS NULL ORDER BY u.unit_number`,
        [pid],
      )
      return { pid, communityId: prop.community_id, units }
    }
    const P41 = await shape(PROPERTY)
    const P65 = await shape(OTHER_PROPERTY)
    const units = P41.units
    log(`property ${PROPERTY}: ${units.length} units with a mapped meter; property ${OTHER_PROPERTY}: ${P65.units.length}`)
    const insertReading = (ctx, u, date, value, extra = {}) =>
      sql(
        `INSERT INTO meter_readings (meter_id, reading_date, reading_value, validation_status, approval_status, anomaly_severity, approved_at, approved_by, sub_meter_id, unit_id, property_id, community_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NOW(6), NOW(6))`,
        [u.business_code, date, value, extra.validation || 'clean', extra.approval || 'approved', extra.severity || null, extra.approval === 'pending' ? null : new Date(), extra.approval === 'pending' ? null : 'SYSTEM', u.sub_meter_id, u.unit_id, ctx.pid, ctx.communityId],
      )
    const resetReadingsOf = async (ctx) => {
      await sql("DELETE FROM meter_readings WHERE property_id = ? AND reading_date BETWEEN '2026-11-01' AND '2026-11-15'", [ctx.pid])
      let k = 0
      for (const u of ctx.units) { await insertReading(ctx, u, '2026-11-02', 100 + k); await insertReading(ctx, u, '2026-11-14', 130 + k); k += 1 }
    }
    // a unit is billable when its own status is active; 'suspended' here means made non-billable (inactive)
    const setUnitStatus = (status, unitIds) => sql(`UPDATE units SET unit_status = ? WHERE id IN (${unitIds.map(() => '?').join(',')})`, [status === 'active' ? 'active' : 'inactive', ...unitIds])
    const resetRuns = async (pid) => {
      const runs = await sql('SELECT id FROM bill_runs WHERE property_id = ?', [pid])
      const ids = runs.map((r) => r.id)
      if (ids.length) {
        const q = ids.map(() => '?').join(',')
        await sql(`DELETE FROM bill_line_items WHERE bill_id IN (SELECT id FROM bills WHERE bill_run_id IN (${q}))`, ids)
        await sql(`DELETE FROM bills WHERE bill_run_id IN (${q})`, ids)
        await sql(`DELETE FROM bill_runs WHERE id IN (${q})`, ids)
      }
    }
    const resetAll = async () => {
      await setUnitStatus('active', [...P41.units, ...P65.units].map((u) => u.unit_id))
      await resetReadingsOf(P41)
      await resetReadingsOf(P65)
      await resetRuns(PROPERTY)
      await resetRuns(OTHER_PROPERTY)
    }
    const readingId = async (unitId, date) => (await sql('SELECT id FROM meter_readings WHERE unit_id = ? AND reading_date = ? AND deleted_at IS NULL', [unitId, date]))[0].id
    const readiness = async (pid = PROPERTY) => { const r = await S.get(`/billing-readiness/properties?propertyId=${pid}`); return r.data && r.data[0] }
    const unitView = async () => (await S.get(`/billing-readiness/properties/${PROPERTY}/units?limit=100`)).data
    const brief = (p) => (p ? { status: p.status, reasons: p.reasons, billable: p.billableUnits, high: p.highAnomalies, crit: p.criticalAnomalies, med: p.mediumAnomalies, low: p.lowAnomalies, missing: p.unitsMissingReading } : null)
    const review = async (action, ids, extra) => {
      if (action === 'revoke') return (await R.patch('/meters/daily-readings/revoke', { readingIds: ids, note: extra || 'e2e revoke' })).data
      if (action === 'approve') return (await R.patch('/meters/daily-readings/approve', { readingIds: ids })).data
      if (action === 'reject') return (await R.patch('/meters/daily-readings/reject', { readingIds: ids, reason: extra || 'e2e reject' })).data
      if (action === 'correct') return (await R.patch(`/meters/daily-readings/${ids[0]}/correct`, { value: extra, reason: 'e2e correct' })).data
      throw new Error('unknown review action')
    }
    const runCount = async (pid) => (await sql('SELECT COUNT(*) AS n FROM bill_runs WHERE property_id = ?', [pid]))[0].n
    const billCount = async (runId) => (await sql('SELECT COUNT(*) AS n FROM bills WHERE bill_run_id = ?', [runId]))[0].n
    const runRow = async (runId) => (await sql('SELECT status, reviewed_by_id FROM bill_runs WHERE id = ?', [runId]))[0]

    // property 65 must be READY for the mixed-batch scenario: a billable unit of it with no meter mapped (live-data drift) is made non-billable IN THE CLONE ONLY
    const mappedIds65 = new Set(P65.units.map((u) => u.unit_id))
    const unmapped65 = (await sql('SELECT id FROM units WHERE property_id = ? AND deleted_at IS NULL', [OTHER_PROPERTY])).map((r) => r.id).filter((i) => !mappedIds65.has(i))
    if (unmapped65.length) { await setUnitStatus('suspended', unmapped65); log(`clone only: ${unmapped65.length} unmapped unit(s) of property ${OTHER_PROPERTY} made non-billable so it can be READY`) }

    await resetAll()

    // ================= D4 (kept): readiness and a clean reading that is pending again =================
    const s0 = await readiness()
    log(`baseline readiness: ${JSON.stringify(brief(s0))}`)
    check('S0', 'baseline: every unit has two approved clean readings -> READY, 24 billable', { status: 'ready', billable: units.length, high: 0 }, s0 && { status: s0.status, billable: s0.billableUnits, high: s0.highAnomalies })
    if (!s0 || s0.status !== 'ready') throw new Error('baseline not ready: ' + JSON.stringify(s0 && s0.reasons))
    const unitA = units[3]
    const unitB = units[5]
    const unitZ = units[8]
    const unitW = units[10]
    const unitQ = units[12]

    let id = await readingId(unitA.unit_id, '2026-11-14')
    await review('revoke', [id], 'e2e revoke')
    let p = await readiness()
    check('S1a', 'D4: a clean reading revoked to pending stops the property', { status: 'not_ready', high: 1 }, { status: p.status, high: p.highAnomalies })
    const refusedRun = await S.post('/bill-runs', { propertyId: PROPERTY, notes: 'e2e pending clean reading' })
    check('S1e', 'D4: submitting while it is pending is refused (nothing created)', { refused: true, runs: 0 }, { refused: refusedRun.status >= 400, runs: await runCount(PROPERTY) })
    await review('approve', [id])
    p = await readiness()
    check('S1d', 'D4: approved again -> READY', 'ready', p.status)
    id = await readingId(unitB.unit_id, '2026-11-14')
    await review('correct', [id], 137)
    p = await readiness()
    check('S2a', 'D4: a corrected clean reading (pending) stops the property', { status: 'not_ready', high: 1 }, { status: p.status, high: p.highAnomalies })
    await review('approve', [id])
    check('S2b', 'D4: approved -> READY', 'ready', (await readiness()).status)
    id = await readingId(unitA.unit_id, '2026-11-02')
    await review('reject', [id], 'e2e reject')
    check('S3a', 'D4 kept: a rejected reading stops the property', 'not_ready', (await readiness()).status)
    await review('revoke', [id], 'e2e reopen')
    check('S3b', 'D4: a reopened (pending) clean reading still stops it', 'not_ready', (await readiness()).status)
    await review('approve', [id])
    check('S3c', 'D4: approved -> READY', 'ready', (await readiness()).status)

    // ================= D5: readiness is re-checked at EVERY Finance approval level =================
    await resetAll()
    let sub = await S.post('/bill-runs', { propertyId: PROPERTY, notes: 'e2e D5 level 1' })
    check('S10-0', 'D5 setup: a READY property submits (pending_approval, 24 billable)', { status: 201, runStatus: 'pending_approval', billable: units.length }, { status: sub.status, runStatus: sub.data && sub.data.status, billable: sub.data && sub.data.billableUnits })
    let runId = sub.data && sub.data.id
    id = await readingId(unitA.unit_id, '2026-11-14')
    await review('revoke', [id], 'e2e revoke after submit')
    let a1 = await F1.patch(`/bill-runs/${runId}/approve`, { notes: 'e2e level 1' })
    let row = await runRow(runId)
    check('S10a', 'D5: readiness changed before LEVEL 1 -> the approval is refused with a clear reason; nothing recorded, nothing billed', { refused: true, reason: true, status: 'pending_approval', reviewedBy: null, bills: 0 }, { refused: a1.status >= 400, reason: /no longer ready/i.test(JSON.stringify(a1.raw)), status: row.status, reviewedBy: row.reviewed_by_id, bills: await billCount(runId) })
    observe('S10a-msg', 'the message Finance sees', String(a1.message || '').slice(0, 330))
    await review('approve', [id])
    a1 = await F1.patch(`/bill-runs/${runId}/approve`, { notes: 'e2e level 1 again' })
    check('S10b', 'D5: readiness restored -> level 1 approval succeeds and the run waits for level 2', { ok: true, status: 'pending_approval' }, { ok: a1.status < 300, status: a1.data && a1.data.status })
    await review('revoke', [id], 'e2e revoke between the levels')
    let a2 = await C2.patch(`/bill-runs/${runId}/approve`, { notes: 'e2e level 2' })
    check('S11a', 'D5: readiness changed before LEVEL 2 -> refused; not approved, nothing billed', { refused: true, reason: true, status: 'pending_approval', bills: 0 }, { refused: a2.status >= 400, reason: /no longer ready/i.test(JSON.stringify(a2.raw)), status: (await runRow(runId)).status, bills: await billCount(runId) })
    await review('approve', [id])
    a2 = await C2.patch(`/bill-runs/${runId}/approve`, { notes: 'e2e level 2 again' })
    check('S11b', 'D5: readiness valid -> both levels approved, 24 invoices issued', { ok: true, status: 'approved', bills: units.length }, { ok: a2.status < 300, status: a2.data && a2.data.status, bills: await billCount(runId) })
    const totals = (await sql('SELECT COUNT(*) AS n, ROUND(SUM(total_due), 2) AS total, ROUND(SUM(consumption_kwh), 4) AS kwh FROM bills WHERE bill_run_id = ?', [runId]))[0]
    observe('S11c', 'the invoices of that run (identical before and after the change for unchanged inputs)', totals)

    await resetAll()
    sub = await S.post('/bill-runs', { propertyId: PROPERTY, notes: 'e2e D5 units changed' })
    runId = sub.data && sub.data.id
    await setUnitStatus('suspended', [unitZ.unit_id])
    a1 = await F1.patch(`/bill-runs/${runId}/approve`, { notes: 'e2e level 1' })
    check('S12a', 'D5: the number of billable units changed after submit (24 -> 23) -> refused, naming both numbers', { refused: true, numbers: true, status: 'pending_approval' }, { refused: a1.status >= 400, numbers: /\b24\b/.test(String(a1.message)) && /\b23\b/.test(String(a1.message)), status: (await runRow(runId)).status })
    await setUnitStatus('active', [unitZ.unit_id])
    a1 = await F1.patch(`/bill-runs/${runId}/approve`, { notes: 'e2e level 1 again' })
    check('S12b', 'D5: unit count restored -> level 1 approval succeeds', { ok: true }, { ok: a1.status < 300 })

    // ================= D6: one reading in the window + the previous valid reading =================
    await resetAll()
    const prev = async (unit) => (await sql("SELECT reading_value AS v, DATE_FORMAT(reading_date, '%Y-%m-%d') AS d FROM meter_readings WHERE unit_id = ? AND reading_date < '2026-11-01' AND approval_status = 'approved' AND reading_value IS NOT NULL AND deleted_at IS NULL ORDER BY reading_date DESC LIMIT 1", [unit.unit_id]))[0]
    const prevA = await prev(unitW)
    observe('S13-0', 'unit W (one reading in the window): its previous valid reading', prevA || null)
    await sql("DELETE FROM meter_readings WHERE unit_id = ? AND reading_date = '2026-11-02'", [unitW.unit_id])
    // W: a NORMAL monthly sequence — its previous valid reading is in the preceding window (Oct 14), so it opens this one
    await insertReading(P41, unitW, '2026-10-14', prevA.v)
    await sql("UPDATE meter_readings SET reading_value = ? WHERE unit_id = ? AND reading_date = '2026-11-14'", [Number(prevA.v) + 40, unitW.unit_id])
    // unit Q: one reading in the window and NO earlier valid reading at all
    await sql("DELETE FROM meter_readings WHERE unit_id = ? AND reading_date = '2026-11-02'", [unitQ.unit_id])
    await sql("DELETE FROM meter_readings WHERE unit_id = ? AND reading_date < '2026-11-01'", [unitQ.unit_id])
    p = await readiness()
    const uv = await unitView()
    const itemW = uv.items.find((i) => i.unitId === unitW.unit_id)
    const itemQ = uv.items.find((i) => i.unitId === unitQ.unit_id)
    const advisory = (item) => item.reasons.some((r) => r.code === 'ONLY_ONE_READING')
    check('S13a', 'D6: readiness (documented item 5): one reading keeps the property READY; unit W (opening available) has no advisory, unit Q (none) keeps it', { property: 'ready', unitW: { status: 'ready', advisory: false }, unitQ: { status: 'ready', advisory: true } }, { property: p.status, unitW: { status: itemW.status, advisory: advisory(itemW) }, unitQ: { status: itemQ.status, advisory: advisory(itemQ) } })
    sub = await S.post('/bill-runs', { propertyId: PROPERTY, notes: 'e2e D6' })
    runId = sub.data && sub.data.id
    await F1.patch(`/bill-runs/${runId}/approve`, { notes: 'e2e level 1' })
    const fin = await C2.patch(`/bill-runs/${runId}/approve`, { notes: 'e2e level 2' })
    const billW = (await sql('SELECT consumption_kwh AS kwh FROM bills WHERE bill_run_id = ? AND unit_id = ?', [runId, unitW.unit_id]))[0]
    const billQ = (await sql('SELECT consumption_kwh AS kwh FROM bills WHERE bill_run_id = ? AND unit_id = ?', [runId, unitQ.unit_id]))[0]
    const issued = await billCount(runId)
    check('S13b', 'D6: unit W is billed from its one reading and the previous valid reading (40 kWh); unit Q (no opening anywhere) cannot be billed', { approved: 'approved', wKwh: 40, qBilled: false, issued: units.length - 1 }, { approved: fin.data && fin.data.status, wKwh: billW ? Number(billW.kwh) : null, qBilled: !!billQ, issued })
    const missing = await S.get(`/bill-runs/${runId}/missing-bills`)
    check('S13c', 'D6: the one unit that cannot be billed (first-ever reading, no baseline) is listed as manual review (NO_OPENING)', { units: [unitQ.unit_number], reason: true }, { units: ((missing.data && missing.data.missingUnits) || []).map((m) => m.unitNumber), reason: /Manual review required \(NO_OPENING\)/.test(JSON.stringify((missing.data && missing.data.missingUnits) || [])) })

    // ================= D8: no bill run for a property without billable units =================
    await resetAll()
    await setUnitStatus('suspended', units.map((u) => u.unit_id))
    p = await readiness()
    const v8 = await S.get(`/bill-runs/validation/${PROPERTY}`)
    check('S14a', 'D8: the validation says why (billable_units fails, not everything passes)', { allPassed: false, billable_units: false }, { allPassed: v8.data && v8.data.allPassed, billable_units: ((v8.data && v8.data.checks) || []).find((c) => c.id === 'billable_units')?.passed })
    const z = await S.post('/bill-runs', { propertyId: PROPERTY, notes: 'e2e zero billable' })
    check('S14b', 'D8: submitting for a property with zero billable units is refused with a clear reason, and NO bill run row is created', { refused: true, clear: true, runs: 0 }, { refused: z.status >= 400, clear: /no billable units/i.test(JSON.stringify(z.raw)), runs: await runCount(PROPERTY) })
    observe('S14b-msg', 'the message', String(z.message || '').slice(0, 300))
    await setUnitStatus('active', units.map((u) => u.unit_id))
    const after = await S.post('/bill-runs', { propertyId: PROPERTY, notes: 'e2e after the refusal' })
    check('S14c', 'D8: the property-cycle slot was not occupied: once units are billable the same property submits normally', { status: 201, runStatus: 'pending_approval' }, { status: after.status, runStatus: after.data && after.data.status })
    await resetRuns(PROPERTY)

    // batch: property 41 without billable units + property 65 (ready)
    await resetAll()
    p = await readiness(OTHER_PROPERTY)
    log(`property ${OTHER_PROPERTY} readiness for the batch: ${JSON.stringify(brief(p))}`)
    await setUnitStatus('suspended', units.map((u) => u.unit_id))
    const batches0 = (await sql('SELECT COUNT(*) AS n FROM bill_run_batches'))[0].n
    const batch = await S.post('/bill-runs/batch', { propertyIds: [PROPERTY, OTHER_PROPERTY], notes: 'e2e batch' })
    const submittedIds = ((batch.data && batch.data.submitted) || []).map((r) => r.propertyId)
    const skipped = (batch.data && batch.data.skipped) || []
    if (p && p.status === 'ready') {
      check('S15a', 'D8 batch: the zero-billable property is skipped with its reason; the ready property is submitted; no empty run exists for the skipped one', { submitted: [OTHER_PROPERTY], skipped: [PROPERTY], reason: true, runs41: 0, runs65: 1 }, { submitted: submittedIds, skipped: skipped.map((s) => s.propertyId), reason: skipped.some((s) => /no billable units/i.test(s.reason)), runs41: await runCount(PROPERTY), runs65: await runCount(OTHER_PROPERTY) })
    } else {
      observe('S15a', `property ${OTHER_PROPERTY} is not ready in the clone, so a MIXED batch cannot be shown`, brief(p))
    }
    const solo = await S.post('/bill-runs/batch', { propertyIds: [PROPERTY], notes: 'e2e batch of one zero-billable property' })
    const batchesAfter = (await sql('SELECT COUNT(*) AS n FROM bill_run_batches'))[0].n
    check('S15b', 'D8 batch: a batch whose only property has no billable units is refused as a whole, nothing created (no batch row, no run)', { refused: true, reason: true, newBatches: p && p.status === 'ready' ? 1 : 0, runs41: 0 }, { refused: solo.status >= 400, reason: /no billable units/i.test(JSON.stringify(solo.raw)), newBatches: batchesAfter - batches0, runs41: await runCount(PROPERTY) })

    // ================= chain on unchanged inputs: submit -> two approvals -> invoices (calculation unchanged) =================
    await resetAll()
    sub = await S.post('/bill-runs', { propertyId: PROPERTY, notes: 'e2e chain' })
    runId = sub.data && sub.data.id
    const l1 = await F1.patch(`/bill-runs/${runId}/approve`, { notes: 'e2e level 1' })
    const l2 = await C2.patch(`/bill-runs/${runId}/approve`, { notes: 'e2e level 2' })
    const t2 = (await sql('SELECT COUNT(*) AS n, ROUND(SUM(total_due), 2) AS total, ROUND(SUM(consumption_kwh), 4) AS kwh, SUM(consumption_kwh = 30) AS thirty FROM bills WHERE bill_run_id = ?', [runId]))[0]
    check('S16', 'chain: unchanged inputs bill exactly as before (24 invoices, each 30 kWh)', { l1: 'pending_approval', l2: 'approved', n: units.length, thirty: String(units.length) }, { l1: l1.data && l1.data.status, l2: l2.data && l2.data.status, n: t2.n, thirty: String(t2.thirty) })
    observe('S16-totals', 'the invoices of that run (compare with the same figure before the change)', { n: t2.n, total: t2.total, kwh: t2.kwh })

    const failed = results.filter((r) => r.ok === false)
    log(`\nSUMMARY [${LABEL}]: ${results.filter((r) => r.ok === true).length} passed, ${failed.length} failed, ${results.filter((r) => r.observed !== undefined).length} observations, ${Math.round((Date.now() - startedAt) / 1000)}s`)
    for (const f of failed) log(`  FAILED ${f.id}: ${f.desc}`)
    fs.writeFileSync(path.join(SCRATCH, `billing-readings-d4-d8-${LABEL}.json`), JSON.stringify({ label: LABEL, results }, null, 2))
  } catch (e) {
    log('ERROR: ' + (e && e.message ? e.message : e))
    process.exitCode = 1
  } finally {
    if (child) { try { child.kill() } catch { /* already gone */ } await sleep(2000) }
    if (conn) { try { await conn.end() } catch { /* ignore */ } }
    if (clone) { try { await dropDatabase(base, clone) } catch (e) { log('DROP FAILED: ' + e.message) } }
  }
})()
