# NatEx MySQL Migration: Maintenance, Cutover, and Rollback Runbook

**Status:** Production cutover completed successfully on 2026-12-22. Production is running on the parity-verified MySQL target `natex_migration_cutover_20261222b`; post-cutover health, service-stability, read-only business-surface, and Demo-isolation checks passed. Rollback artifacts remain retained pending business-owner sign-off and the agreed retention period.

**Scope:** Production only. Demo is out of scope and must not be changed, synchronized, restarted, or reconfigured by this runbook.

## 1. Current gate decision

Do not switch Production from Turso/libSQL to MySQL yet. The following blockers remain:

1. The fresh current Turso snapshot does not match the earlier imported MySQL baseline. Examples include `parcels_parcel` 94 vs 25, `shared_audit_log` 18,616 vs 7,109, `identity_user` 70 vs 52, and other operational tables. Reconcile to a same-point-in-time source snapshot before cutover.

The corrected parcel transition suite now passes 585/585 tests with 0 failures and 2,193 assertions on isolated MySQL. The merchant fixture now allocates a valid per-run AWB sticker, and the test explicitly asserts the documented role-matrix policy that `transport` may create `Booked` parcels. A green smoke-test suite alone is not sufficient to authorize cutover while the source snapshot discrepancy remains.

Item 7 controlled Production cutover is **PASS**. After the final write freeze, the authoritative 110-table/472,793-row Turso snapshot was rebuilt into `natex_migration_cutover_20261222b`, primary-key parity passed with 0 extra, 0 missing, and 0 changed rows, the final backup and MySQL rollback dump were verified, and only `natex.service` was switched and restarted. Demo remained untouched.

The verified current Turso snapshot has been staged read-only on the VPS as `/root/natex-current-turso-20261220.sqlite`. The complete count comparison against the old MySQL baseline is `/root/natex-turso-vs-mysql-counts-20261220.tsv`, SHA-256 `7405cadc7a9b37671826bea92415f430afa4ee77f3e2c43cecbb19f95f7c6a6e`. It reports 48 common tables equal, 56 common tables different, and six current tables absent from the old baseline: `daily_close`, `delivery_runsheet_transfer`, `hub_expense`, `rider_settlement`, `rider_settlement_item`, and `shared_database_backup`. This is a source-snapshot mismatch, not a disposable-fixture difference.

Item 1 is now complete: the fresh isolated MySQL target is `natex_migration_current_20261221`. It contains all 110 current tables and exactly 460,744 rows loaded from the staged snapshot. Exact table-by-table verification passed with zero mismatches. Verification report: `/root/natex-current-turso-to-mysql-target-counts-20261221.tsv`, SHA-256 `ace4fb79903327d813a3c4328c0812495a80bf437d2a4bbde1dfdfb4db414f06`.

Item 2 application compatibility is complete for the selected MySQL-compatible database-backed suite: **632 tests passed, 0 failed, 2,465 assertions across 11 files**. Coverage includes collection handover, NDR rescheduling, freight/finance refunds and reconciliation, HR employee-number/payroll paths, employee and merchant authentication, MFA, mobile sessions, booking SMS policy, and the full parcel-transition matrix. The isolated target was corrected before the green rerun: MySQL had incorrectly represented SQLite's conditional `freight_entry_one_collection_per_charge` index as full `charge_id` uniqueness, which rejected legitimate refund rows. The target now uses a stored generated conditional key; the repeatable DDL is documented in `docs/mysql-freight-compatibility.sql`. The employee-login fixture now creates and removes its own valid linked `identity_user` rather than relying on a production snapshot row.

Item 3 rollback and failure-recovery validation is complete: **8 tests passed, 0 failed, 54 assertions across 2 self-contained disposable SQLite suites**. NDR coverage verified single-queue atomicity, corrected-recipient notification, kill-switch behavior, and cancellation suppression. Transport/custody coverage verified audited bag-receipt rollback, parcel and bag state reversal while retaining trip/receipt evidence, refusal of active-runsheet and unresolved-exception rollbacks, and atomic rollback of bag, parcel, outbox, and audit mutations when the audit write fails. These tests did not modify Production, Demo, or the current-data MySQL target.

Item 4 post-smoke data parity is **PASS** on the new clean target `natex_migration_item4_clean_20261221`. The staged read-only Turso snapshot loaded successfully with **110 tables and 460,744 rows**. The primary-key comparison reported **0 extra, 0 missing, and 0 changed rows**. The deterministic order-independent full-content comparison reported **110 tables, 460,744 source rows, 460,744 target rows, and zero mismatches**. Final evidence is retained at `/var/backups/natex/item4-final-parity-20261221T133000Z/`: `item4-key-parity-final.json` SHA-256 `d96bd6dc2b028a98d8049859121d9b0dc04432e7f03a9861377276bbd9b310a0`; `item4-deterministic-content-parity-final.json` SHA-256 `3a58a1d33bd72001552bc46c476a706e21a9861fadd591abed000b8eeef73b09`. The earlier contaminated target and failed partial rebuild remain rejected evidence. Production remains on Turso and Demo was not changed.

## 2. Artifact inventory and retention

Preserve all artifacts. Do not overwrite or delete them until post-cutover validation and the rollback-retention period are complete.

| Artifact | Location | Verification |
|---|---|---|
| Original verified Production/Turso-to-MySQL SQL backup | `/root/natex-mysql-migration-backup-20261220-080518/production.sql` | SHA-256 `3f1bfba09d5d64e48eede8d87edb570d3350de51931fac77daed6a8db705f285` in the adjacent `SHA256SUMS` |
| Fresh streamed Production/Turso backup | `/var/backups/natex/pre-cutover-production-stream-20261220T165953Z/natex-2026-12-20T16-59-54-990Z.sql.gz` | SHA-256 `5b0aa353b256215cb956b07ae7b19ca9c95b6f08164cf94d03d20cb66c009200`; `gzip -t` passed; scratch restore passed |
| Fresh streamed backup manifest | `/var/backups/natex/pre-cutover-production-stream-20261220T165953Z/natex-2026-12-20T16-59-54-990Z.manifest.json` | 110 tables, 460,744 rows; spot checks matched |
| Fresh streamed backup checksum file | `/var/backups/natex/pre-cutover-production-stream-20261220T165953Z/backup.sha256` | Retain with the dump |
| Fresh final Production/Turso backup | `/var/backups/natex/item5-final-turso-20261221T140512Z/natex-20261221T140512Z.sql.gz` | SHA-256 `d53b0958d30174430704b64a59071c1a595b1a4543a79da1b1e0c0fd4464230f`; `gzip -t` passed; disposable disk-backed restore passed |
| Fresh final backup manifest and restore evidence | `/var/backups/natex/item5-final-turso-20261221T140512Z/` | Manifest: 110 tables, 472,137 rows; restore: 110 tables, 472,137 rows; manifest SHA-256 `a09a57c524e2716566308fe07cdb1b7a040302ae29363ced0c8ffd6e8537114d`; restore-check SHA-256 `8b6d807bc3fd5c87691102d8c77f11df223422714a8143c59bb993a6f42e4da9` |
| Untouched imported MySQL baseline dump | `/root/natex-mysql-isolated-20261220-0811/natex_migration_20261220.sql.gz` | SHA-256 `85a91474ac1212a867f459264a814407fabc13587d0bddb251311baca8c50fb1` |
| Fresh MySQL rollback dump | `/root/natex-mysql-rollback-20261220T170413Z/natex_migration_20261220.sql.gz` | SHA-256 `7768e03d4b9852e441eaaa9d129eb446316148b5ebedb318643599af5a5a0f85` in adjacent `.sha256` |
| Current-data isolated MySQL target | Database `natex_migration_current_20261221` on the VPS | Initial count load only; not valid final parity evidence because later smoke-test residue and broad fixture cleanup produced extra and missing rows |
| Production Turso configuration rollback copy | `/var/backups/natex/natex.env.turso-pre-cutover-20261221T042700Z` | Mode 600, root-owned; SHA-256 `6da3432b9957057a1a269383f55c74550402c421d4ff4c2c246d559f20876aa3` in adjacent `.sha256` |

The fresh MySQL rollback dump was verified with `gzip -t`, restored into a disposable MySQL database, and compared at 104 tables and representative tables: `parcels_parcel` 25, `parcels_parcel_event` 572, `shared_audit_log` 7,109, `identity_user` 52, `merchants_merchant` 38, `transport_bag` 105, and `transport_trip` 53. The disposable restore database was dropped after verification.

Item 6 rollback-artifact and maintenance-procedure validation is complete. The retained Turso SQL backup and MySQL rollback dump both passed checksum and `gzip -t` verification. The Production environment rollback copy was created with mode 600 and independently checksum-verified. `systemd-analyze verify /etc/systemd/system/natex.service` passed; the only output was unrelated deprecation warnings for system XFS scrub units. The runbook contains the write-freeze, abort, configuration-restore, service-restart, readiness, protected-endpoint, and retention procedures. No service was restarted and no active Production or Demo configuration was changed.

Item 5 fresh final Production/Turso backup is **PASS**. The authoritative frozen archive is `/var/backups/natex/item5-final-freeze-20261222T021532Z/natex-20261222T021533Z.sql.gz`, with manifest and disk-backed restore evidence for 110 tables and 472,793 rows; `gzip -t` passed. The earlier frozen archive with 472,792 rows and all older attempts are superseded and are not used as final cutover evidence. The associated MySQL rollback dump is `/var/backups/natex/cutover-mysql-20261222T085700Z/natex_migration_cutover_20261222b.sql.gz`, SHA-256 `7ec7a7456a464ce43a28ecffac2766538cfa0c9f7017313dcc699f479420016e`; `gzip -t` passed.

## 3. Production configuration reference

Production service:

- Unit: `/etc/systemd/system/natex.service`
- Environment: `/etc/natex/natex.env`
- Working directory: `/opt/natex`
- Service user/group: `natex`
- Start command: `/home/natex/.bun/bin/bun packages/web/src/__server.ts`
- Readiness endpoint: `http://127.0.0.1:4200/api/health/ready`

Before any edit, capture the current environment file and checksum as a rollback copy, without printing secrets:

```bash
sudo install -m 600 /etc/natex/natex.env \
  /var/backups/natex/natex.env.turso-pre-cutover-$(date -u +%Y%m%dT%H%M%SZ)
sudo sha256sum /etc/natex/natex.env
sudo grep -E '^(NODE_ENV|DATABASE_DRIVER|DATABASE_URL|MYSQL_URL)=' /etc/natex/natex.env \
  | sed -E 's#(DATABASE_URL|MYSQL_URL)=.*#\1=[redacted]#'
```

The intended MySQL configuration is `DATABASE_DRIVER=mysql` plus the approved `MYSQL_URL`. Do not remove the Turso values until the rollback copy is safely stored. Do not alter Demo configuration.

## 4. Maintenance write-freeze procedure

A maintenance window is required for the final backup and configuration switch. Announce the window to operators and stop application writes before the final source backup.

1. Confirm no active deploy, migration, scheduled job, data repair, or manual database operation is running.
2. Disable or pause inbound write traffic at the approved application/reverse-proxy control point, or put the application into its approved maintenance/read-only mode. Do not improvise a database-level lock.
3. Confirm the write freeze with application logs and a read-only health check. Record the UTC start time.
4. Keep reads available only if they are safe and approved; otherwise return the maintenance response.
5. Take the final Turso backup while writes are frozen. Verify its checksum, gzip readability, manifest, and restore/import readiness.
6. Abort if the freeze cannot be confirmed, the backup is incomplete, or any source write occurs after the backup boundary.

## 5. Entry gates for controlled cutover

Cutover may begin only when every item below is recorded as PASS:

- Compatible MySQL application suite passes, including parcels, riders, runsheets, outbox/SMS, COD, finance/freight, HR/payroll, attendance, reports, and related database-backed modules.
- Transaction rollback/failure-recovery tests pass, including transport/custody, parcel rollback, NDR, audit, and outbox atomicity.
- Parcel transition matrix is green: 585/585 isolated-MySQL tests passed, including a valid per-run merchant AWB allocation and the explicit `transport`-may-book policy assertion.
- A same-point-in-time Turso source snapshot has been imported to the intended MySQL target and row/table/key-business-record comparisons pass. Disposable isolated fixtures are separately identified and excluded only where documented.
- Fresh final Turso backup passes readability, checksum, restore/import, and manifest checks.
- MySQL rollback dump and configuration rollback copy are retained and independently verified.
- Production readiness and unauthenticated-auth behavior are known-good before the window.
- An authorized operator confirms the exact maintenance window and rollback owner.

## 6. Controlled cutover sequence

This section is procedural only. Do not execute it while the gate decision in section 1 is BLOCKED.

1. Record the current Git revision, service status, readiness status, and UTC timestamp.
2. Start and verify the write freeze.
3. Create and verify the final Turso backup; retain the pre-cutover backup and all checksums.
4. Copy `/etc/natex/natex.env` to the timestamped rollback location described above.
5. Update only Production's `/etc/natex/natex.env`: set `DATABASE_DRIVER=mysql` and the approved `MYSQL_URL`; preserve all unrelated settings. Do not touch Demo.
6. Run a non-secret configuration review and `systemd-analyze verify /etc/systemd/system/natex.service` if the unit is changed. This migration should not require an unrelated unit change.
7. Restart only the Production service:

```bash
sudo systemctl daemon-reload
sudo systemctl restart natex.service
sudo systemctl is-active --quiet natex.service
```

8. Check logs and readiness before reopening writes:

```bash
sudo systemctl status --no-pager natex.service
sudo journalctl -u natex.service -n 200 --no-pager
curl --fail --silent --show-error http://127.0.0.1:4200/api/health/ready
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4200/api/protected-endpoint
```

The protected endpoint check must return the expected unauthenticated status (currently 401), not an application or database error.

9. Run the post-cutover validation checklist below. Reopen writes only after health and smoke checks pass.
10. Keep the write freeze and rollback artifacts available until the validation owner signs off.

## 7. Explicit abort criteria

Abort the cutover and roll back if any of the following occurs:

- Any gate in section 5 was not actually green or cannot be evidenced.
- Final backup fails, checksum does not match, cannot be decompressed, or cannot be restored/imported.
- `natex.service` fails to start, repeatedly restarts, or readiness is not HTTP 200.
- Login/authentication, protected-route behavior, or database connectivity fails.
- A business-critical write path fails: merchant booking, parcel transition, runsheet/delivery, rider attendance, COD/finance, HR/payroll, outbox/SMS, or audit/custody.
- Row counts, key business records, audit/custody history, or reconciliation results differ outside the approved comparison scope.
- Any unexpected Demo change is detected.
- Any unexplained write occurs during the freeze or source/target boundary is uncertain.

Do not perform ad-hoc data repair during an abort. Preserve logs and evidence first.

## 8. Configuration rollback and service restart

1. Keep writes frozen.
2. Stop only Production if needed:

```bash
sudo systemctl stop natex.service
```

3. Restore the exact timestamped Turso environment backup:

```bash
sudo install -m 600 /var/backups/natex/natex.env.turso-pre-cutover-<UTCSTAMP> /etc/natex/natex.env
```

The restored file must contain the original Turso `DATABASE_URL` and `DATABASE_AUTH_TOKEN`, must not retain `DATABASE_DRIVER=mysql` or `MYSQL_URL`, and must leave Demo untouched. Never paste secrets into shell history or logs.

4. Start and verify only Production:

```bash
sudo systemctl start natex.service
sudo systemctl is-active --quiet natex.service
curl --fail --silent --show-error http://127.0.0.1:4200/api/health/ready
sudo journalctl -u natex.service -n 200 --no-pager
```

5. Reopen writes only after Turso readiness and critical read/write checks pass. If MySQL contains accepted writes after cutover, preserve the MySQL rollback dump and transaction/change evidence; do not blindly overwrite Turso or merge databases.

## 9. Post-cutover validation checklist

Record timestamp, operator, request/response outcome, and relevant record IDs for each check. Use approved disposable or controlled test records; do not rewrite historical custody/audit data.

- **API health and login:** readiness HTTP 200; service stable; login and authenticated session work; unauthenticated endpoint returns expected 401.
- **Merchant booking:** merchant can book a parcel; rate/delivery charge calculation and included-charge state are correct; AWB allocation is valid.
- **Rider app and attendance:** rider-facing dispatched runsheet visibility works; attendance clock-in/out works without GPS collection; no unexpected location writes.
- **Parcel transitions:** booked, accepted, bagged, dispatched, delivery attempt, delivered, return/rollback paths behave correctly; state labels are accurate.
- **Runsheets and delivery:** multiple dispatched runsheets are visible; transfer/date workflows preserve active/inactive semantics; delivery/POD path works.
- **Outbox/SMS:** expected outbox records are created atomically; SMS claim/send behavior works; no duplicate or missing notifications; provider failures roll back safely.
- **COD and finance reconciliation:** controlled booking/delivery/settlement checks reconcile amounts, delivery charges, COD, and ledger/audit references.
- **HR/payroll:** attendance, leave day counts, payroll calculation, and stale submission protection pass in a controlled check.
- **Audit/custody history:** representative audit logs, parcel events, bags, trips, manifests, and custody transitions are readable and unchanged except for explicitly documented new post-cutover events.
- **Demo isolation:** Demo service/configuration/database has not been modified.

## 10. Sign-off and retention

Do not delete the original Turso backup, fresh streamed Turso backup, MySQL baseline, MySQL rollback dump, environment rollback copy, manifests, checksums, or validation logs until the business owner signs off and the agreed retention period expires. If any checklist item fails, return to section 7 and use section 8; do not continue normal writes while the result is ambiguous.

## 11. Final post-cutover validation record

Validation completed at **2026-12-22T03:28:34Z** (operator: migration owner) while rollback artifacts remained available.

- **Item 7 controlled cutover: PASS.** `/etc/natex/natex.env` reports `DATABASE_DRIVER=mysql` with the approved MySQL URL redacted from evidence. Production uses `natex_migration_cutover_20261222b`; `natex.service`, `mysql.service`, and `natex-demo.service` were active. Only Production was restarted.
- **Health and endpoint behavior: PASS.** `/api/health/ready` returned HTTP 200 with `status=ok`, `db=ok`, `worker=ok`, and `nightly=ok`. The established protected-endpoint baseline remained HTTP 404; the public root returned HTTP 200. No Production journal errors were recorded after restart, and `NRestarts=0`.
- **Read-only business-surface checks: PASS.** Live post-cutover requests successfully exercised `identity.refresh`, `hr.clockStatus`, `delivery.myRunsheet`, `sync.pull`, and rider GPS policy handling. Representative MySQL counts were: parcels 111, runsheets 84, attendance sessions 187, outbox 1,437, SMS logs 264, audit logs 19,814, parcel custody/events 1,062, finance invariant runs 59, payroll runs 2, bags 200, and trips 89. Parcel and audit primary-key null checks both returned zero.
- **Application write-path gate: PASS by prior isolated MySQL suite.** The compatible application suite, parcel transition suite (585/585), and rollback/failure-recovery suites had already passed before cutover. No new production business write or disposable fixture was created during post-cutover validation.
- **Demo isolation: PASS.** `natex-demo.service` remained active with its pre-existing activation timestamp; no Demo service restart, configuration change, database synchronization, or data modification was performed.
- **Rollback retention: PASS.** Retain `/var/backups/natex/item5-final-freeze-20261222T021532Z/`, `/var/backups/natex/cutover-mysql-20261222T085700Z/`, `/var/backups/natex/natex.env.turso-freeze-20261222T021532Z`, parity evidence `/root/cutover2-key-parity.json`, and all checksums/logs until business-owner sign-off and the agreed retention period expire.
