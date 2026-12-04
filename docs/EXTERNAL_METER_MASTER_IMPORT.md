# External meter master import and automatic mapping

Business area (BUSINESS_ADMIN, and the roles it delegates to): **Meter reading sources → External meter import** (`/system-admin/meter-master`, opened from the reading-sources list). It moved from the platform console in
the SUPER_ADMIN / BUSINESS_ADMIN split — it works on the business's meters and a SUPER_ADMIN has no access to it; the old console address (`/platform/integrations/meter-master`) redirects.

A provider (a head-end system, a utility, a contractor) sends its own list of meters. This feature reads that list, **maps the provider's identifiers to CCB meters automatically — only on verified evidence —** and puts everything it could not decide in an exception queue for an administrator. The goal is that routine mapping needs no manual work; manual work is left for unmatched, ambiguous or conflicting records.

## Three concepts, kept apart

| Concept | Where it lives | What this feature does with it |
|---|---|---|
| **External identification** — the identifier a provider uses for a device | `meter_external_ids` (scoped to a reading source) | writes it: the mapping |
| **CCB meter matching** — which CCB meter a provider record is about | `sub_meters` (Engine 2 inventory) | reads it |
| **Physical installation** — which unit a meter is in | `meter_assignments` (Engine 2 history) | **reads it only** |

**A match never installs anything.** The engine never creates, changes or ends a Unit-Meter assignment — not on a serial-number match, not on a verified property / unit, not on an administrator's decision. Installing, moving and replacing meters stays in Unit-Meter Assignment, whose own replacement workflow keeps the old meter's final reading and the new meter's initial reading. Where CCB's assignment history disagrees with the provider, the record goes to the exception queue.

## Import (CSV, Excel, JSON, XML, or the API)

* **File:** `POST /meter-master/imports` (multipart: `file`, `sourceId`, `mapping` as JSON text, `dryRun`). CSV, `.xlsx`, JSON or XML, up to 10 MB / 20,000 rows. Send a bigger list in parts — importing again is safe.
* **API:** `POST /meter-master/imports/records` with the provider's records as a JSON array (up to the 100 KB JSON limit of the API; a larger list goes in as a file).
* **Preview:** `dryRun=true` reads, matches and reports what would happen to each row — it writes nothing (no import, no record, no mapping, no stored payload).
* **Field mapping** (configurable, nothing assumed about any provider's names or formats): the column / path of the provider's file for each of `externalMeterId` (required), `serialNumber`, `manufacturer`, `model`, `propertyRef`, `unitRef`, `installedAt` (with its date format), `additionalIdentifier`; and the matching rules — the provider's property reference is a CCB *property code / property name*, its unit reference a CCB *unit number (within the property) / unit code*, an optional additional identifier compared with a CCB meter's *sub meter code / M-Bus address* (a mapping saved with the retired `business_code` reads as the entity's own code), and whether a record without a serial number may be matched on the verified property and unit alone. The mapping used is kept with each import, and the form starts from the one a source was last imported with.
* **Kept:** the original payload (durable file storage, SHA-256, downloadable by `READING_SOURCE_RAW_VIEW`, audited), the mapping, who imported and when, and the counts: rows, automatically mapped, already mapped, pending review, rejected, repeated in the file.

## Matching: evidence in a fixed order, never fuzzy

1. **An existing verified mapping** of this identifier for the source.
2. **The exact serial number** (ignoring letter case and surrounding spaces — a similar serial is no match).
3. **The verified property and unit** (the unit's one active meter) — unless switched off for the mapping, or the record carries a serial that is not the meter's.
4. **An additional identifier** — only if the mapping configured one; it must match exactly one meter.

### Automatic mapping happens only when all of these hold

* exactly one valid CCB meter matches, and it is **active**;
* the property / unit reference resolves to **exactly one CCB unit**;
* **CCB's own open assignment** puts that meter in that unit;
* the identifier is not already linked to another CCB meter, and the CCB meter is not already linked from this source under another identifier.

The mapping starts on the day CCB says the meter was installed there (`valid_from` = the assignment's effective date).

### Exception queue

| Type | Meaning |
|---|---|
| No matching meter | nothing in CCB has the serial number / additional identifier |
| Multiple matching meters | several CCB meters match |
| Missing or conflicting unit information | no property / unit reference, or it names no unit, several units, or a unit in another property |
| Duplicate external identifier | already mapped to another meter, the provider now reports another serial, or the meter already carries another identifier of this source |
| Conflicting assignment | CCB has the meter in another unit, or the unit has another meter (a replacement not recorded in CCB yet) |
| Unverified installation | the provider says where the meter is, but CCB shows it as not installed anywhere (still in stock) |
| Meter not eligible | the matched meter is inactive |

An authorised administrator (`READING_SOURCE_METER_RESOLVE`) resolves a record **with a reason** (kept on the record and in the audit trail): *map* it to a chosen CCB meter, or *reject* it. A mapping that already exists is replaced only when the administrator ticks "replace" — and then the old mapping is **closed, not overwritten**. **Re-run matching** re-evaluates the waiting records after something was fixed in CCB (a meter installed, a replacement recorded).

## Persistent mapping, history and replacement

`meter_external_ids` is reused (no second mapping table) and now has a lifecycle: `status` (verified / revoked), `method` (auto / manual_resolution / manual_alias), `valid_from`, `valid_to`, verified-by / at, and pointers to the import and record that produced it. A mapping is never deleted or overwritten:

* it is **closed** (`valid_to`) when its meter is replaced — on every import and re-run, the mappings of a meter that has **no open assignment** any more are closed on the day its last assignment ended;
* removing an identifier on the source's *Meter identifiers* tab **revokes** it (the row stays);
* at most one verified, open mapping exists per (source, identifier), enforced in a transaction; the unique key (source, identifier, valid_from) allows the closed history next to the new mapping.

Once mapped, a provider's readings resolve to the same CCB meter **automatically** (for a source whose meter identifier strategy is the external id / alias). Resolution is **date-aware**: a reading belongs to the meter the identifier meant *on the reading's date*, so after a replacement the old identifier still resolves old readings to the old meter, and a re-used identifier resolves new readings to the new one.

## Idempotent by construction

A record is the *current state* of (source, provider identifier). Importing the same master data again updates records instead of adding any; an identifier that is already mapped is "already mapped" (no second mapping); a record an administrator rejected stays rejected; the same file twice just makes a second import row whose counts say so. Rows repeated inside one file are counted once (identical) or sent to the queue (the same identifier with different details). Two imports of one source cannot run at once (a per-source lock).

## Permissions (business permissions — the BUSINESS_ADMIN's; a SUPER_ADMIN holds none of them)

`READING_SOURCE_VIEW` (look), `READING_SOURCE_METER_IMPORT` (import), `READING_SOURCE_METER_RESOLVE` (decide by hand, re-run matching, search CCB meters), `READING_SOURCE_RAW_VIEW` (the original file). The controller
(`meter-master-import.controller.ts`) is permission-guarded, no longer `@Roles(SUPER_ADMIN)`; see [READING_SOURCE_RESPONSIBILITIES.md](READING_SOURCE_RESPONSIBILITIES.md).

## Screens

External Meter Import · Import History · Auto-Mapping Results · Successfully Mapped Meters · Unmapped Meters · Mapping Conflicts · Manual Exception Resolution — with the counts *total imported / automatically mapped / pending review / rejected* above them, for all sources or one.

## Database

Migration `1798910000000-ExternalMeterMasterImport` — additive and idempotent: new nullable / defaulted columns on `meter_external_ids`, the unique key replaced (the new keys are created first), and the tables `meter_master_imports` and `meter_master_records`. `down()` refuses once the import tables hold anything or an identifier has closed history. Not applied to any shared environment.

## Limits

* No provider protocol, field name, format or credential is assumed: the field mapping is supplied by the administrator, and nothing here has been verified against a real provider's data.
* Records are matched against **CCB's** inventory and assignments only; a meter that is not in CCB's inventory, or not installed in CCB, waits in the queue (it is never created or installed from provider data).
* Pulling master data from a provider's own REST endpoint is not implemented (it needs that provider's specification); the API channel takes records posted to CCB.
