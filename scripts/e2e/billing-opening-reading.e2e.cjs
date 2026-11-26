/**
 * billing-opening-reading.e2e.cjs
 *
 * ISOLATED-CLONE-ONLY end-to-end check. It NEVER touches the real database, the DEV server or any external service:
 *   - it copies the LOCAL `ccb` database (SELECT / SHOW only on the source) into a throw-away database named `ccb_repl_e2e<random>`, and changes ONLY that clone;
 *   - every user of the clone gets a throw-away password (in memory only); integrations and reading sources are switched off in the clone;
 *   - it starts a SECOND API (ts-node, this repository's source) on its own port against the clone, with SFTP / SMTP / external endpoints redirected to 127.0.0.1
 *     (it refuses to start otherwise), drives the real HTTP API, then stops the API and DROPS the clone (only a name matching ccb_repl_e2e*).
 *
 * Covers: the opening of a single reading: verified commissioning baseline, missing / unverified baseline, long gap, normal monthly sequence, assignment change, meter replacement (before and inside the window), recovery billing, manual-review resolution and unchanged historical invoices.
 * Expected on a healthy build: 17 passed, 0 failed (a few observations are printed for information).
 *
 * Run (from the CCB API folder):   CCB_E2E_CONFIRM=clone-only node scripts/e2e/billing-opening-reading.e2e.cjs <label> [port]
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

    const PID = OTHER_PROPERTY // property 65 owns no bill run or bill in the real data: the scenarios cannot collide with (or alter) the historical invoices of property 41
    const readiness = async () => { const r = await S.get(`/billing-readiness/properties?propertyId=${PID}`); return r.data && r.data[0] }
    const unitView = async () => (await S.get(`/billing-readiness/properties/${PID}/units?limit=100`)).data
    const runCount = async (pid) => (await sql('SELECT COUNT(*) AS n FROM bill_runs WHERE property_id = ?', [pid]))[0].n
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
    // every billable unit of the property must have a meter mapped for it to be READY: a unit without one (live-data drift) is made non-billable IN THE CLONE ONLY
    const allUnits = await sql('SELECT id FROM units WHERE property_id = ? AND deleted_at IS NULL', [PID])
    const mappedIds = new Set((await sql('SELECT unit_id FROM meter_assignments WHERE effective_to IS NULL AND deleted_at IS NULL AND unit_id IN (' + allUnits.map(() => '?').join(',') + ')', allUnits.map((x) => x.id))).map((r) => r.unit_id))
    const unmapped = allUnits.map((x) => x.id).filter((i) => !mappedIds.has(i))
    if (unmapped.length) { await sql('UPDATE cooling_service_agreements SET status = ? WHERE unit_id IN (' + unmapped.map(() => '?').join(',') + ')', ['suspended', ...unmapped]); log(`clone only: ${unmapped.length} unit(s) without a meter made non-billable`) }
    // a bill needs a current customer (owner or tenant) on the unit: property 65 has none registered in the real data, so a minimal owner per unit is added IN THE CLONE ONLY
    const covered = new Set((await sql("SELECT unit_id FROM customers WHERE account_status = 'active' AND deleted_at IS NULL AND unit_id IN (" + allUnits.map(() => '?').join(',') + ')', allUnits.map((x) => x.id))).map((r) => r.unit_id))
    let addedCustomers = 0
    for (const u of allUnits) if (!covered.has(u.id)) { await sql("INSERT INTO customers (created_at, updated_at, full_name, resident_type, account_status, unit_id, registered_date) VALUES (NOW(6), NOW(6), 'E2E Owner', 'owner', 'active', ?, CURDATE())", [u.id]); addedCustomers++ }
    if (addedCustomers) log(`clone only: ${addedCustomers} owner(s) added so that bills can be generated for property ${PID}`)
    await resetRuns(PID)

    // ================= first-ever baseline, previous-reading age/continuity, replacement, assignment changes, recovery =================
    const [master] = await sql('SELECT id, current_version_id FROM billing_cycle_masters WHERE property_id = ?', [PID])
    await sql('UPDATE billing_cycle_versions SET reading_start_day = 1, reading_end_day = 15 WHERE id = ?', [master.current_version_id])
    const [prop] = await sql('SELECT community_id FROM properties WHERE id = ?', [PID])
    const units = await sql(
      `SELECT u.id AS unit_id, u.unit_number, a.id AS assignment_id, a.sub_meter_id, sm.business_code FROM units u
         JOIN meter_assignments a ON a.unit_id = u.id AND a.effective_to IS NULL AND a.deleted_at IS NULL JOIN sub_meters sm ON sm.id = a.sub_meter_id
        WHERE u.property_id = ? AND u.deleted_at IS NULL ORDER BY u.unit_number`,
      [PID],
    )
    log(`property ${PID}: ${units.length} units with an open assignment`)
    const insertReading = (u, subMeterId, code, date, value) =>
      sql(
        `INSERT INTO meter_readings (meter_id, reading_date, reading_value, validation_status, approval_status, approved_at, approved_by, sub_meter_id, unit_id, property_id, community_id, created_at, updated_at)
         VALUES (?, ?, ?, 'clean', 'approved', NOW(6), 'SYSTEM', ?, ?, ?, ?, NOW(6), NOW(6))`,
        [code, date, value, subMeterId, u.unit_id, PID, prop.community_id],
      )
    const closingOf = (i) => 130 + i
    const kwhOf = async (runId) => new Map((await sql('SELECT unit_id, consumption_kwh AS kwh FROM bills WHERE bill_run_id = ?', [runId])).map((r) => [r.unit_id, Number(r.kwh)]))
    const idxN = 3, idxF = 5, idxU = 8, idxM = 10, idxG = 12, idxA = 14, idxR1 = 16, idxR2 = 18
    const [N, F, U, M, G, A, R1, R2] = [idxN, idxF, idxU, idxM, idxG, idxA, idxR1, idxR2].map((i) => units[i])
    const special = new Set([idxN, idxF, idxU, idxM, idxG, idxA, idxR1, idxR2])
    const countBy = async (action) => Number((await sql("SELECT COUNT(*) AS n FROM audit_logs WHERE module_name = 'METER' AND action = ? AND performed_by IS NOT NULL", [action]))[0].n)
    const pre = (await sql("SELECT MAX(id) AS maxBill, COUNT(*) AS n, MD5(GROUP_CONCAT(CONCAT_WS('|', id, consumption_kwh, subtotal, vat_amount, total_due, status) ORDER BY id)) AS fp FROM bills"))[0]

    // shape: every unit two approved clean readings (Nov 2 and Nov 14, 30 kWh) ...
    await sql("DELETE FROM meter_readings WHERE property_id = ? AND reading_date BETWEEN '2026-11-01' AND '2026-11-15'", [PID])
    for (let i = 0; i < units.length; i++) { await insertReading(units[i], units[i].sub_meter_id, units[i].business_code, '2026-11-02', 100 + i); await insertReading(units[i], units[i].sub_meter_id, units[i].business_code, '2026-11-14', closingOf(i)) }
    // ... except the special units: ONE reading (Nov 14) and whatever came before it
    for (const i of special) {
      const u = units[i]
      await sql("DELETE FROM meter_readings WHERE unit_id = ? AND reading_date = '2026-11-02'", [u.unit_id])
      await sql("DELETE FROM meter_readings WHERE unit_id = ? AND reading_date < '2026-11-01'", [u.unit_id])
    }
    // N: NORMAL monthly sequence: the previous valid reading is in the preceding window (Oct 14), 40 kWh
    await insertReading(N, N.sub_meter_id, N.business_code, '2026-10-14', closingOf(idxN) - 40)
    // G: LONG GAP: the previous valid reading is from August (the whole of October, and September's window, passed with no reading)
    await insertReading(G, G.sub_meter_id, G.business_code, '2026-08-20', closingOf(idxG) - 150)
    // A: ASSIGNMENT CHANGE: the meter was taken off the unit on Oct 10 and put back on Oct 20; its Oct 8 reading belongs to the first assignment
    await sql("UPDATE meter_assignments SET effective_to = '2026-10-10', end_reason = 'unmapped' WHERE id = ?", [A.assignment_id])
    await sql("INSERT INTO meter_assignments (created_at, updated_at, sub_meter_id, unit_id, effective_from, notes) VALUES (NOW(6), NOW(6), ?, ?, '2026-10-20', 'e2e: mapped again after a gap')", [A.sub_meter_id, A.unit_id])
    await insertReading(A, A.sub_meter_id, A.business_code, '2026-10-08', closingOf(idxA) - 10)
    // U: UNVERIFIED baseline: an initial_reading typed straight into the database — no audit record behind it
    await sql("UPDATE meter_assignments SET initial_reading = ?, commissioned_on = '2026-11-03' WHERE id = ?", [closingOf(idxU) - 20, U.assignment_id])

    // R1 / R2: REPLACEMENTS through the real API, with two spare meters cloned in the clone (the old meters are retired by the replacement itself)
    const spare = async (tag) => {
      const ins = await sql(
        `INSERT INTO sub_meters (created_at, updated_at, business_code, serial_number, m_bus_address, status, floor, meter_make, meter_model, installation_date, customer_account_number, master_meter_id, property_id, unit_id)
         SELECT NOW(6), NOW(6), CONCAT('E2E-', ?), CONCAT(IFNULL(serial_number, 's'), '-', ?), CONCAT(IFNULL(m_bus_address, 'm'), '-', ?), 'active', floor, meter_make, meter_model, installation_date, customer_account_number, master_meter_id, property_id, NULL
           FROM sub_meters WHERE id = ?`,
        [tag, tag, tag, units[0].sub_meter_id],
      )
      return { id: ins.insertId, code: `E2E-${tag}` }
    }
    const spare1 = await spare('R1')
    const spare2 = await spare('R2')
    await sql("DELETE FROM meter_readings WHERE unit_id = ? AND reading_date BETWEEN '2026-11-01' AND '2026-11-15'", [R1.unit_id]) // R1: only the new meter reads, on Nov 14
    const rep1 = await S.post(`/meters/sub-meters/${R1.sub_meter_id}/replace`, { replacementSubMeterId: spare1.id, effectiveDate: '2026-10-20', oldMeterFinalReading: 900, newMeterInitialReading: 5, reason: 'e2e replacement before the window' })
    await insertReading(R1, spare1.id, spare1.code, '2026-11-14', 85)
    await insertReading(R2, R2.sub_meter_id, R2.business_code, '2026-11-02', 1000) // R2: old meter 1000 on Nov 2 ...
    const rep2 = await S.post(`/meters/sub-meters/${R2.sub_meter_id}/replace`, { replacementSubMeterId: spare2.id, effectiveDate: '2026-11-08', oldMeterFinalReading: 1150, newMeterInitialReading: 5, reason: 'e2e replacement inside the window' })
    await sql("DELETE FROM meter_readings WHERE unit_id = ? AND reading_date = '2026-11-14'", [R2.unit_id]) // ... new meter 85 on Nov 14
    await insertReading(R2, spare2.id, spare2.code, '2026-11-14', 85)
    check('O0a', 'both replacements went through the real API', { r1: true, r2: true }, { r1: rep1.status < 300, r2: rep2.status < 300 })

    // F: a FIRST-EVER reading with a baseline recorded through the real commissioning action (audited: who and when)
    const comF = await S.post(`/meters/sub-meters/${F.sub_meter_id}/commission`, { commissionedOn: '2026-11-03', initialReading: closingOf(idxF) - 30 })
    check('O0b', 'F: the commissioning action is accepted and audited', { ok: true, audited: true }, { ok: comF.status < 300, audited: (await countBy('COMMISSION')) >= 1 })

    const p0 = await readiness()
    check('O0', 'a single reading satisfies readiness (documented item 5): the property is READY with 24 billable units', { status: 'ready', billable: units.length }, { status: p0 && p0.status, billable: p0 && p0.billableUnits })
    if (!p0 || p0.status !== 'ready') {
      const diag = await unitView()
      for (const it of (diag && diag.items) || []) if (it.status !== 'ready') log(`  not ready: unit ${it.unitNumber} (${units.findIndex((x) => x.unit_id === it.unitId)}) -> ${(it.reasons || []).map((r) => r.code + ': ' + String(r.message).slice(0, 260)).join(' | ')}`)
      throw new Error('fixtures not ready: ' + JSON.stringify(p0 && p0.reasons))
    }

    // ---- unit view: what staff see before approval ----
    const uv = await unitView()
    const item = (u) => uv.items.find((x) => x.unitId === u.unit_id)
    const advisory = (u) => (item(u).reasons || []).find((r) => r.code === 'ONLY_ONE_READING')
    check('O1a', 'unit view: units generation CAN open (normal sequence, verified baseline, both replacements) carry no "only one reading" advisory', [false, false, false, false], [N, F, R1, R2].map((u) => !!advisory(u)))
    check('O1b', 'unit view: units that need manual review carry the advisory with the reason (unverified / missing baseline, long gap, assignment change) — and stay READY (item 5)', { unverified: true, missing: true, gap: true, assignment: true, allReady: true },
      { unverified: /not backed by an audit record/.test((advisory(U) || {}).message || ''), missing: /no commissioning baseline/.test((advisory(M) || {}).message || ''), gap: /preceding billing window/.test((advisory(G) || {}).message || ''), assignment: /non-continuous assignment/.test((advisory(A) || {}).message || ''), allReady: [U, M, G, A].every((u) => item(u).status === 'ready') })
    observe('O1-messages', 'the advisories staff read', { U: (advisory(U) || {}).message, M: (advisory(M) || {}).message, G: (advisory(G) || {}).message, A: (advisory(A) || {}).message })

    // ---- historical / recovery eligibility for the same period (read-only) ----
    const elig = await S.get(`/bill-runs/recovery-eligibility/${PID}?readingDate=2026-11-14`)
    const eu = (u) => ((elig.data && elig.data.units) || []).find((x) => x.unitId === u.unit_id)
    check('O2', 'recovery eligibility: the same units qualify (normal, verified baseline, replacements) and the same units do not (manual review); the period is not eligible and says why', { open: [true, true, true, true], review: [false, false, false, false], eligible: false, why: true },
      { open: [N, F, R1, R2].map((u) => !!(eu(u) || {}).hasQualifyingReading), review: [U, M, G, A].map((u) => !!(eu(u) || {}).hasQualifyingReading), eligible: !!(elig.data && elig.data.eligibleForBilling), why: /manual review needed/.test(JSON.stringify((elig.data && elig.data.missingReadingMeterIds) || [])) })
    const recSubmit = await S.post('/bill-runs', { propertyId: PID, readingDate: '2026-11-14', occupantVerificationConfirmed: true, notes: 'e2e recovery while units need review' })
    check('O3', 'a recovery submission is refused while units need manual review, and nothing is created', { refused: true, runs: 0 }, { refused: recSubmit.status >= 400, runs: await runCount(PID) })

    // ---- routine run: submit -> level 1 -> level 2 -> generation ----
    const sub = await S.post('/bill-runs', { propertyId: PID, notes: 'e2e opening rules' })
    const runId = sub.data && sub.data.id
    check('O4-0', 'a READY property submits (the manual-review units do not block submission: documented item 5)', { status: 201, runStatus: 'pending_approval' }, { status: sub.status, runStatus: sub.data && sub.data.status })
    await F1.patch(`/bill-runs/${runId}/approve`, { notes: 'e2e level 1' })
    const fin = await C2.patch(`/bill-runs/${runId}/approve`, { notes: 'e2e level 2' })
    const kwh1 = await kwhOf(runId)
    const normalKwh = [...kwh1.entries()].filter(([id]) => !special.has(units.findIndex((x) => x.unit_id === id))).map(([, v]) => v)
    check('O4', 'billed: NORMAL sequence 40 kWh, verified first-ever baseline 30, replacement before the window 80 (85 - 5), replacement inside the window 230 (150 + 80, unchanged); every other unit 30',
      { approved: 'approved', N: 40, F: 30, R1: 80, R2: 230, others: units.length - special.size, allThirty: true },
      { approved: fin.data && fin.data.status, N: kwh1.get(N.unit_id), F: kwh1.get(F.unit_id), R1: kwh1.get(R1.unit_id), R2: kwh1.get(R2.unit_id), others: normalKwh.length, allThirty: normalKwh.every((v) => v === 30) })
    check('O5', 'NOT billed (manual review): unverified baseline, missing baseline, long gap (the accumulated 150 kWh is NOT charged), assignment change', [false, false, false, false], [U, M, G, A].map((u) => kwh1.has(u.unit_id)))
    const missing = await S.get(`/bill-runs/${runId}/missing-bills`)
    const lastFailure = (u) => (((missing.data && missing.data.missingUnits) || []).find((m) => m.unitId === u.unit_id) || {}).lastFailure || ''
    check('O6', 'each unit that needs review is listed under "Generate missing bills" with "Manual review required (<code>)" and its reason', { U: true, M: true, G: true, A: true, listed: 4 },
      { U: /Manual review required \(BASELINE_UNVERIFIED\)/.test(lastFailure(U)), M: /Manual review required \(NO_OPENING\)/.test(lastFailure(M)), G: /Manual review required \(GAP_EXCEEDS_CYCLE\)/.test(lastFailure(G)), A: /Manual review required \(NO_OPENING\)/.test(lastFailure(A)), listed: ((missing.data && missing.data.missingUnits) || []).length })
    observe('O6-messages', 'what "Generate missing bills" shows', { U: lastFailure(U).slice(0, 260), G: lastFailure(G).slice(0, 260) })

    // ---- tamper check: a verified baseline whose figure is changed afterwards stops being verified ----
    await sql('UPDATE meter_assignments SET initial_reading = initial_reading + 1 WHERE id = ?', [F.assignment_id])
    const uvT = await unitView()
    const adv = ((uvT.items.find((x) => x.unitId === F.unit_id) || {}).reasons || []).find((r) => r.code === 'ONLY_ONE_READING')
    check('O7', 'a baseline changed after it was recorded is no longer verified (the audit record disagrees)', true, /changed after it was recorded/.test((adv || {}).message || ''))
    await sql('UPDATE meter_assignments SET initial_reading = initial_reading - 1 WHERE id = ?', [F.assignment_id])

    // ---- resolution through the existing audited actions, then "Generate missing bills" ----
    const resolutions = [
      await S.post(`/meters/sub-meters/${U.sub_meter_id}/commission`, { commissionedOn: '2026-11-03', initialReading: closingOf(idxU) - 20 }), // U: the same figure, now recorded through the audited action
      await S.post(`/meters/sub-meters/${M.sub_meter_id}/commission`, { commissionedOn: '2026-11-04', initialReading: closingOf(idxM) - 25 }), // M: the baseline is recorded
      await S.post(`/meters/sub-meters/${A.sub_meter_id}/commission`, { commissionedOn: '2026-10-21', initialReading: closingOf(idxA) - 18 }), // A: commissioned on the NEW assignment
    ]
    await insertReading(G, G.sub_meter_id, G.business_code, '2026-10-14', closingOf(idxG) - 60) // G: the missing reading arrives and is approved
    check('O8a', 'the three commissioning records are accepted and audited with the acting user', { ok: true, audited: true }, { ok: resolutions.every((r) => r.status < 300), audited: (await countBy('COMMISSION')) >= 4 })
    const gen = await S.post(`/bill-runs/${runId}/generate-missing-bills`)
    const kwh2 = await kwhOf(runId)
    check('O8', 'after the review is resolved "Generate missing bills" bills the four units from their openings (U 20, M 25, A 18, G 60) and duplicates nothing', { generated: 4, U: 20, M: 25, A: 18, G: 60, total: units.length },
      { generated: gen.data && gen.data.generatedCount, U: kwh2.get(U.unit_id), M: kwh2.get(M.unit_id), A: kwh2.get(A.unit_id), G: kwh2.get(G.unit_id), total: kwh2.size })
    check('O9', 'the replacement audit trail exists (REPLACE entries written by the replacement action)', true, (await countBy('REPLACE')) >= 4)

    // ---- historical / recovery billing end to end: same period again as a recovery run, now that every unit can be opened ----
    await resetRuns(PID)
    const elig2 = await S.get(`/bill-runs/recovery-eligibility/${PID}?readingDate=2026-11-14`)
    observe('O10-eligibility', 'recovery eligibility once every unit can be opened', { resolution: elig2.data && elig2.data.resolution, eligible: elig2.data && elig2.data.eligibleForBilling, blocking: ((elig2.data && elig2.data.blockingReasons) || []).map((b) => String(b).slice(0, 160)) })
    if (elig2.data && elig2.data.eligibleForBilling) {
      const rec = await S.post('/bill-runs', { propertyId: PID, readingDate: '2026-11-14', occupantVerificationConfirmed: true, notes: 'e2e recovery after resolution' })
      const recId = rec.data && rec.data.id
      await F1.patch(`/bill-runs/${recId}/approve`, { notes: 'e2e level 1' })
      await C2.patch(`/bill-runs/${recId}/approve`, { notes: 'e2e level 2' })
      const kwh3 = await kwhOf(recId)
      check('O10', 'HISTORICAL / RECOVERY billing: the same period billed as a recovery run gives the same consumption for every unit (single-reading units opened by the same rules)', true,
        kwh3.size === kwh2.size && [...kwh2.entries()].every(([id, v]) => kwh3.get(id) === v))
    } else {
      observe('O10', 'recovery run not shown: the period is not eligible for another reason (see O10-eligibility)', null)
    }

    // ---- existing invoices untouched ----
    const post = (await sql("SELECT MD5(GROUP_CONCAT(CONCAT_WS('|', id, consumption_kwh, subtotal, vat_amount, total_due, status) ORDER BY id)) AS fp, COUNT(*) AS n FROM bills WHERE id <= ?", [pre.maxBill]))[0]
    check('O11', 'invoices that existed before the scenarios are byte-for-byte unchanged (same rows, amounts and statuses)', { n: Number(pre.n), fp: pre.fp }, { n: Number(post.n), fp: post.fp })


    const failed = results.filter((r) => r.ok === false)
    log(`\nSUMMARY [${LABEL}]: ${results.filter((r) => r.ok === true).length} passed, ${failed.length} failed, ${results.filter((r) => r.observed !== undefined).length} observations, ${Math.round((Date.now() - startedAt) / 1000)}s`)
    for (const f of failed) log(`  FAILED ${f.id}: ${f.desc}`)
    fs.writeFileSync(path.join(SCRATCH, `billing-opening-reading-${LABEL}.json`), JSON.stringify({ label: LABEL, results }, null, 2))
  } catch (e) {
    log('ERROR: ' + (e && e.message ? e.message : e))
    process.exitCode = 1
  } finally {
    if (child) { try { child.kill() } catch { /* already gone */ } await sleep(2000) }
    if (conn) { try { await conn.end() } catch { /* ignore */ } }
    if (clone) { try { await dropDatabase(base, clone) } catch (e) { log('DROP FAILED: ' + e.message) } }
  }
})()
