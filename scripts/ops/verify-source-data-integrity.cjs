'use strict';
/**
 * READ-ONLY structural check of what the integration sync stored (docs/SOURCE_DATA_PRESERVATION.md).
 *
 *   node scripts/ops/verify-source-data-integrity.cjs            # the database named in .env (the local one)
 *
 * It only runs SELECT statements (the session is also set read-only), never calls a source, never prints a credential and refuses anything but a local database. It does NOT "correct" anything: every
 * finding is a record for a person to look at. Exit code 0 = nothing to look at, 1 = something found, 2 = could not run.
 *
 * Checks (per source and entity type):
 *   1. an identity row whose CCB record is gone                       (mapping -> missing record)
 *   2. a meter created by a source (origin EXTERNAL) without identity   (record -> missing mapping)
 *   3. the same external id / alias twice in one source and type       (duplicate identity — the unique keys should make it impossible)
 *   4. a child whose parent identity does not exist in any source      (broken hierarchy: property->community, unit->property, sub meter->master meter)
 *   5. a child that stands under a different parent than the one its source names
 *   6. a meter without a serial number                                 (a source-created meter always has one)
 *   7. identity rows with no source record kept yet                    (information: filled by the next sync of that source)
 *   8. identity rows whose kept source record is not a JSON object
 *   9. text the source sent that differs from what CCB stores          (name/code/unit number: to REVIEW — a field or value mapping may legitimately change it)
 *  10. a kept record whose own id is not the identity row's external id (the Generic REST envelope { id, updatedAt, parentId, fields }: the source's numeric primary key IS the external id, kept as text)
 *  11. a kept record whose parentId is not the identity row's external parent id  (same envelope: the parent's primary key at the source, kept as text)
 *
 * A kept source record is the WHOLE record when the source nests its attributes under `fields` (its own id, updatedAt and parentId beside them), and the record itself when it is flat. A row kept while only
 * the `fields` were stored has them at the top level until its source's next synchronization: checks 9-11 read both shapes.
 */
const fs = require('fs');
const path = require('path');
const { createRequire } = require('module');

const API_DIR = path.join(__dirname, '..', '..');
const apiRequire = createRequire(path.join(API_DIR, 'package.json'));

function loadEnv() {
  const text = fs.readFileSync(path.join(API_DIR, '.env'), 'utf8').replace(/^﻿/, '');
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 0) continue;
    let value = line.slice(i + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
    out[line.slice(0, i).trim()] = value;
  }
  return out;
}

const TABLE = { communities: 'communities', properties: 'properties', units: 'units', master_meters: 'master_meters', sub_meters: 'sub_meters' };
const PARENT = {
  properties: { type: 'communities', column: 'community_id' },
  units: { type: 'properties', column: 'property_id' },
  sub_meters: { type: 'master_meters', column: 'master_meter_id' },
};
const TEXT_CHECKS = [
  { type: 'communities', ccb: 'name', source: 'name' },
  { type: 'communities', ccb: 'code', source: 'code' },
  { type: 'properties', ccb: 'property_name', source: 'name' },
  { type: 'properties', ccb: 'property_code', source: 'code' },
  { type: 'units', ccb: 'unit_number', source: 'unitNumber' },
];
// The attributes of a kept source record (alias `m` = entity_source_mappings): the `fields` object of the Generic REST envelope, or the record itself when it is flat or was kept before the whole record was.
const ATTRS = "CASE WHEN JSON_TYPE(JSON_EXTRACT(m.source_record, '$.fields')) = 'OBJECT' THEN JSON_EXTRACT(m.source_record, '$.fields') ELSE m.source_record END";

(async () => {
  const env = loadEnv();
  const host = env.DB_HOST;
  const database = env.DB_DATABASE;
  if (host !== 'localhost' && host !== '127.0.0.1') throw new Error('Refusing: DB_HOST is not local.');
  if (/192\.168\.217\.110|ccb_dev/i.test(`${host}${database}`)) throw new Error('Refusing: the DEV server or ccb_dev.');

  const mysql = apiRequire('mysql2/promise');
  const conn = await mysql.createConnection({ host, port: Number(env.DB_PORT || 3306), user: env.DB_USERNAME, password: env.DB_PASSWORD, database });
  await conn.query('SET SESSION TRANSACTION READ ONLY');

  const findings = [];
  const report = async (title, sql, params = [], severity = 'review') => {
    const [rows] = await conn.query(sql, params);
    console.log(`${rows.length === 0 ? 'ok   ' : severity === 'info' ? 'info ' : 'FOUND'}  ${title}${rows.length ? `: ${rows.length}` : ''}`);
    for (const row of rows.slice(0, 10)) console.log(`        ${JSON.stringify(row)}`);
    if (rows.length > 10) console.log(`        … and ${rows.length - 10} more`);
    if (rows.length > 0 && severity !== 'info') findings.push(title);
  };

  const [[{ n: mappingCount }]] = await conn.query('SELECT COUNT(*) AS n FROM entity_source_mappings');
  console.log(`database ${database}: ${mappingCount} identity row(s)\n`);

  console.log('1. identity rows whose CCB record is gone');
  for (const [type, table] of Object.entries(TABLE)) {
    await report(type, `SELECT m.source_id, m.external_id, m.entity_id FROM entity_source_mappings m LEFT JOIN \`${table}\` t ON t.id = m.entity_id WHERE m.entity_type = ? AND t.id IS NULL`, [type]);
  }

  console.log('\n2. meters a source created that have no identity row');
  for (const type of ['master_meters', 'sub_meters']) {
    await report(type, `SELECT t.id, t.business_code, t.origin_source_id FROM \`${TABLE[type]}\` t WHERE t.origin = 'EXTERNAL' AND NOT EXISTS (SELECT 1 FROM entity_source_mappings m WHERE m.entity_type = ? AND m.entity_id = t.id)`, [type]);
  }

  console.log('\n3. one identifier twice in a source and type');
  await report('external id', 'SELECT source_id, entity_type, external_id, COUNT(*) AS n FROM entity_source_mappings GROUP BY source_id, entity_type, external_id HAVING COUNT(*) > 1');
  await report('external alias', 'SELECT source_id, entity_type, external_alias, COUNT(*) AS n FROM entity_source_mappings WHERE external_alias IS NOT NULL GROUP BY source_id, entity_type, external_alias HAVING COUNT(*) > 1');

  console.log('\n4. children whose parent identity exists in no source');
  for (const [type, parent] of Object.entries(PARENT)) {
    await report(`${type} -> ${parent.type}`, 'SELECT m.source_id, m.external_id, m.external_parent_id FROM entity_source_mappings m WHERE m.entity_type = ? AND m.external_parent_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM entity_source_mappings p WHERE p.entity_type = ? AND (p.external_id = m.external_parent_id OR p.external_alias = m.external_parent_id))', [type, parent.type]);
  }

  console.log('\n5. children under a different parent than the one the source names');
  for (const [type, parent] of Object.entries(PARENT)) {
    await report(
      `${type} -> ${parent.type}`,
      `SELECT m.source_id, m.external_id, m.external_parent_id, t.\`${parent.column}\` AS ccb_parent_id, p.entity_id AS expected_parent_id
         FROM entity_source_mappings m
         JOIN \`${TABLE[type]}\` t ON t.id = m.entity_id
         JOIN entity_source_mappings p ON p.entity_type = ? AND p.source_id = m.source_id AND (p.external_id = m.external_parent_id OR p.external_alias = m.external_parent_id)
        WHERE m.entity_type = ? AND m.external_parent_id IS NOT NULL AND t.\`${parent.column}\` <> p.entity_id`,
      [parent.type, type],
    );
  }

  console.log('\n6. meters without a serial number');
  for (const type of ['master_meters', 'sub_meters']) {
    await report(type, `SELECT id, business_code FROM \`${TABLE[type]}\` WHERE origin = 'EXTERNAL' AND (serial_number IS NULL OR TRIM(serial_number) = '')`);
  }

  // The column comes with migration 1800070000000 (or the development schema sync): until it is there, checks 7-11 have nothing to read.
  const [[{ n: hasSourceRecord }]] = await conn.query("SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'entity_source_mappings' AND COLUMN_NAME = 'source_record'");

  console.log('\n7/8. the record as the source sent it');
  if (!hasSourceRecord) console.log('skip  entity_source_mappings.source_record is not in this database yet (migration 1800070000000 / the API restart adds it): checks 7-11 not run');
  else {
    await report('identity rows with no source record kept yet (filled by the next sync of the source)', 'SELECT entity_type, COUNT(*) AS n FROM entity_source_mappings WHERE source_record IS NULL GROUP BY entity_type', [], 'info');
    await report('identity rows whose source record is not a JSON object', "SELECT id, entity_type, external_id FROM entity_source_mappings WHERE source_record IS NOT NULL AND JSON_TYPE(source_record) <> 'OBJECT'");
  }

  console.log('\n9. text the source sent that differs from what CCB stores (to REVIEW: a field or value mapping may change it on purpose)');
  for (const check of hasSourceRecord ? TEXT_CHECKS : []) {
    const sent = `JSON_EXTRACT(${ATTRS}, '$.${check.source}')`;
    await report(
      `${check.type}.${check.ccb}`,
      `SELECT m.source_id, m.external_id, JSON_UNQUOTE(${sent}) AS sent_text, t.\`${check.ccb}\` AS ccb_text
         FROM entity_source_mappings m JOIN \`${TABLE[check.type]}\` t ON t.id = m.entity_id
        WHERE m.entity_type = ? AND m.source_record IS NOT NULL AND JSON_TYPE(m.source_record) = 'OBJECT'
          AND JSON_CONTAINS_PATH(${ATTRS}, 'one', '$.${check.source}') AND JSON_TYPE(${sent}) = 'STRING'
          AND BINARY JSON_UNQUOTE(${sent}) <> BINARY t.\`${check.ccb}\``,
      [check.type],
    );
  }

  // Only a kept record in the envelope shape (an id AND a fields object) is read here; a flat record has no separate id to compare.
  console.log('\n10/11. the source\'s own identifiers, kept with the record (to REVIEW: a source whose id is read from another name than "id" is not what these two compare)');
  if (hasSourceRecord) {
    await report(
      'record id differs from the identity row\'s external id',
      `SELECT m.source_id, m.entity_type, m.external_id, JSON_UNQUOTE(JSON_EXTRACT(m.source_record, '$.id')) AS record_id
         FROM entity_source_mappings m
        WHERE m.source_record IS NOT NULL AND JSON_TYPE(m.source_record) = 'OBJECT'
          AND JSON_CONTAINS_PATH(m.source_record, 'all', '$.id', '$.fields') AND JSON_TYPE(JSON_EXTRACT(m.source_record, '$.fields')) = 'OBJECT'
          AND JSON_TYPE(JSON_EXTRACT(m.source_record, '$.id')) IN ('INTEGER', 'UNSIGNED INTEGER', 'STRING')
          AND BINARY JSON_UNQUOTE(JSON_EXTRACT(m.source_record, '$.id')) <> BINARY m.external_id`,
    );
    await report(
      'record parentId differs from the identity row\'s external parent id',
      `SELECT m.source_id, m.entity_type, m.external_id, m.external_parent_id, JSON_UNQUOTE(JSON_EXTRACT(m.source_record, '$.parentId')) AS record_parent_id
         FROM entity_source_mappings m
        WHERE m.source_record IS NOT NULL AND JSON_TYPE(m.source_record) = 'OBJECT'
          AND JSON_CONTAINS_PATH(m.source_record, 'all', '$.id', '$.fields', '$.parentId') AND JSON_TYPE(JSON_EXTRACT(m.source_record, '$.fields')) = 'OBJECT'
          AND JSON_TYPE(JSON_EXTRACT(m.source_record, '$.parentId')) IN ('INTEGER', 'UNSIGNED INTEGER', 'STRING')
          AND (m.external_parent_id IS NULL OR BINARY JSON_UNQUOTE(JSON_EXTRACT(m.source_record, '$.parentId')) <> BINARY m.external_parent_id)`,
    );
  }

  await conn.end();
  console.log(`\n${findings.length === 0 ? 'Nothing to look at.' : `${findings.length} check(s) found records to look at (nothing was changed).`}`);
  process.exit(findings.length === 0 ? 0 : 1);
})().catch((error) => {
  console.error(`Could not run: ${String(error && error.message ? error.message : error).replace(/password[^,;]*/gi, 'password=<hidden>').slice(0, 400)}`);
  process.exit(2);
});
