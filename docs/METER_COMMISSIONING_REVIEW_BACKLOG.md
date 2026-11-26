# Meter commissioning — manual-review backlog (snapshot)

Generated read-only from the local `ccb` database on 2026-11-22 (SELECT only). **Operational list, not code.** An open meter assignment is *verified* only when it carries a commissioning date and an opening reading **and** the audit trail holds the MAP / REPLACE / COMMISSION / RECORD_READING entry (with a named user) that recorded that figure.

**Why it matters.** The opening-reading rules (`billing-readiness/opening-reading.rules.ts`) bill a window that holds a single reading from the previous valid reading of the same meter (continuous assignment, no whole billing cycle skipped) or from a verified commissioning baseline. A meter with **no accepted reading on file** and **no verified baseline** cannot be billed automatically: its first invoice goes to *Manual review required (NO_OPENING)* and is listed under *Generate missing bills*. Meters that already have a recent accepted reading are not blocked by a missing baseline; the baseline matters for a first-ever reading, after a re-mapping gap, or after a long gap.

**Open assignments in total: 1827. Without verified commissioning evidence: 1827.**

## How to clear an entry

1. Read the meter at its commissioning (photo / technician report) and record it: **Meter → commission** (`POST /meters/sub-meters/:id/commission` with the commissioning date and opening reading; audited, correctable). Use a recent commissioning date: a date older than the preceding billing window is sent to review as a gap.
2. For a replacement that recorded no opening reading, use **record reading** on the new assignment (fills a blank, needs a reason of at least 10 characters).
3. Run **Generate missing bills** on the bill run once recorded. Nothing is estimated or invented by the system.

## Priority 1 — properties that already have accepted readings (24 assignments)

These meters are being read today, so they are the ones whose next invoice depends on the opening rules (a recent previous reading opens them; a gap, a re-mapping or a first-ever reading needs a verified baseline).

### Property 41 — Grand Tower A (24)

| Unit | Meter | Assignment | Assigned from | Commissioned | Opening reading | Commissioning record | Accepted readings on file | Last accepted | Billable |
|---|---|---|---|---|---|---|---|---|---|
| AZG-T01-01 | SMT-AZG-001 | 818 | 2026-06-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-02 | SMT-AZG-002 | 819 | 2026-05-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-03 | SMT-AZG-003 | 820 | 2026-04-13 | — | — | **none** | 3 | 2026-09-30 | yes |
| AZG-T01-04 | SMT-AZG-004 | 821 | 2026-03-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-05 | SMT-AZG-005 | 822 | 2026-02-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-06 | SMT-AZG-006 | 823 | 2026-01-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-07 | SMT-AZG-007 | 824 | 2025-12-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-08 | SMT-AZG-008 | 825 | 2025-11-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-09 | SMT-AZG-009 | 826 | 2025-10-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-10 | SMT-AZG-010 | 827 | 2025-09-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-11 | SMT-AZG-011 | 828 | 2025-08-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-12 | SMT-AZG-012 | 829 | 2025-07-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-13 | SMT-AZG-013 | 830 | 2025-06-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-14 | SMT-AZG-014 | 831 | 2025-05-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-15 | SMT-AZG-015 | 832 | 2025-04-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-16 | SMT-AZG-016 | 833 | 2025-03-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-17 | SMT-AZG-017 | 834 | 2025-02-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-18 | SMT-AZG-018 | 835 | 2025-01-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-19 | SMT-AZG-019 | 836 | 2024-12-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-20 | SMT-AZG-020 | 837 | 2024-11-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-21 | SMT-AZG-021 | 838 | 2024-10-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-22 | SMT-AZG-022 | 839 | 2024-09-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-23 | SMT-AZG-023 | 840 | 2024-08-13 | — | — | **none** | 4 | 2026-09-30 | yes |
| AZG-T01-24 | SMT-AZG-024 | 841 | 2026-07-13 | — | — | **none** | 4 | 2026-09-30 | yes |

## Priority 2 — properties with no accepted reading on file yet (1803 assignments in 67 properties)

No reading has been accepted for these meters, so each one needs a verified baseline **before its first automatic invoice**. Commission them (step 1 above) as part of go-live for the property; the per-unit list is the same query without the "accepted readings" filter.

| Property | Name | Open assignments without commissioning evidence |
|---|---|---|
| 1 | Rivera Tower 01 | 1 |
| 12 | Rivera Tower A | 24 |
| 13 | Rivera Tower B | 20 |
| 14 | Rivera Tower C | 35 |
| 15 | Rivera Tower D | 16 |
| 16 | Rivera Tower E | 16 |
| 17 | Rivera Tower F | 31 |
| 18 | Rivera Tower G | 25 |
| 19 | Rivera Tower H | 20 |
| 20 | Rivera Tower I | 25 |
| 21 | Rivera Tower J | 28 |
| 22 | Rivera Tower K | 23 |
| 23 | Rivera Tower L | 23 |
| 24 | Pearl Tower A | 31 |
| 25 | Pearl Tower B | 31 |
| 26 | Pearl Tower C | 31 |
| 27 | Pearl Tower D | 31 |
| 28 | Pearl Tower E | 31 |
| 29 | Pearl Tower F | 28 |
| 30 | Pearl Tower G | 28 |
| 31 | Pearl Tower H | 28 |
| 32 | Pearl Tower I | 31 |
| 33 | Star Tower A | 34 |
| 34 | Star Tower B | 34 |
| 35 | Star Tower C | 34 |
| 36 | Star Tower D | 31 |
| 37 | Star Tower E | 34 |
| 38 | Star Tower F | 34 |
| 39 | Star Tower G | 28 |
| 40 | Star Tower H | 31 |
| 42 | Grand Tower B | 24 |
| 43 | Grand Tower C | 23 |
| 44 | Grand Tower D | 23 |
| 45 | Grand Tower E | 22 |
| 46 | Grand Tower F | 22 |
| 47 | Grand Tower G | 25 |
| 48 | Grand Tower H | 25 |
| 49 | Grand Tower I | 22 |
| 50 | Heights Tower A | 25 |
| 51 | Heights Tower B | 25 |
| 52 | Heights Tower C | 25 |
| 53 | Heights Tower D | 25 |
| 54 | Heights Tower E | 25 |
| 55 | Heights Tower F | 25 |
| 56 | Heights Tower G | 25 |
| 57 | Heights Tower H | 25 |
| 58 | Jewel Tower A | 34 |
| 59 | Jewel Tower B | 34 |
| 60 | Jewel Tower C | 34 |
| 61 | Jewel Tower D | 34 |
| 62 | Jewel Tower E | 31 |
| 63 | Jewel Tower F | 31 |
| 64 | Jewel Tower G | 28 |
| 65 | Crest Tower A | 24 |
| 66 | Crest Tower B | 25 |
| 67 | Crest Tower C | 25 |
| 68 | Crest Tower D | 24 |
| 69 | Crest Tower E | 24 |
| 70 | Crest Tower F | 24 |
| 71 | Crest Tower G | 22 |
| 72 | Vista Tower A | 30 |
| 73 | Vista Tower B | 30 |
| 74 | Vista Tower C | 30 |
| 75 | Vista Tower D | 30 |
| 76 | Vista Tower E | 30 |
| 77 | Vista Tower F | 28 |
| 78 | Vista Tower G | 28 |

## Regenerate

Re-run the `SELECT` of this snapshot read-only (open assignments where `commissioned_on` or `initial_reading` is NULL, or no METER audit entry carries the assignment's figure). The list shrinks as commissioning records are entered; nothing in the system changes by itself.
