import { and, asc, count, desc, eq, gt, gte, inArray, isNull, like, lte, lt, ne, or, sql, type SQL } from "drizzle-orm";
import { db } from "../../database";
import type { DbTransaction } from "../../database/transaction";
import {
  deliveryAttempt,
  deliveryOtp,
  deliveryPod,
  deliveryRetryCase,
  runsheet,
  runsheetItem,
  runsheetTransfer,
} from "../../database/schema/delivery";
import { parcel } from "../../database/schema/parcels";
import { localDeliveryApproval } from "../../database/schema/rider-operations";
import { prefixedId } from "../../shared/ulid";
import { insertWithFreshCode, mintDocumentCode } from "../../shared/codes";
import { errors, fail, problem } from "../../shared/errors";
import { enqueue } from "../../shared/outbox";
import { hashSecret, isGlobalScope, verifySecret, type Principal } from "../../shared/auth";
import { distanceMetres } from "../../shared/geo";
import { formatLkr } from "../../shared/money";
import { codLine as codLineFor } from "../notifications/service";
import { normaliseLkPhone, sendSms } from "../../shared/sms";
import { NATEX_HOTLINE_NUMBER } from "../../shared/sms-policy";
import { addDays, colomboToday, formatLkDate } from "../../shared/time";
import {
  getParcelByAwb,
  getParcelById,
  incrementDeliveryAttempts,
  parcelsAwaiting,
  resolveAwbs,
  returnOutForDeliveryToHub,
  transitionParcel,
  type ParcelRow,
} from "../parcels/service";
import { MAX_DELIVERY_ATTEMPTS, shouldAutoRto } from "../parcels/state-machine";
import { authorizedOperationalBranchIds, getBranch, getUserById } from "../identity/service";
import { isClockedIn } from "../hr/attendance";
import { districtFromAddress } from "../../shared/address";
import { getMerchant } from "../merchants/service";
import {
  chargeByParcel,
  entryByClientId,
  recordDeliveryFreightInTransaction,
} from "../freight/ledger";
import {
  assertDispatchAllowed,
  collectionForParcel,
  recordCollection,
} from "../cod/service";
import { requireReasonCode, type ReasonCodeRow } from "./reasons";
import {
  autoRto,
  liveNdrForParcel,
  openOrUpdateNdr,
  postReceiptNdrRtoActivity,
  reasonRto,
  resolveNdrForParcel,
  type NdrRow,
} from "./ndr";
import { SETTING_KEYS, settingValue } from "../settings/service";
import { isDevelopment } from "../../shared/env";
import { retryDeadline, riderRetryDecision } from "./retry-policy";
import { RUNSHEET_ELIGIBLE_STATUSES, runsheetReadiness } from "./runsheet-readiness";
import {
  deliveryOtpIssue,
  normaliseReceiverPhone,
  receiverPodAuditFields,
  requiredDeliveryProof,
} from "./pod-receiver";

/**
 * MODULE: delivery — runsheets, route order, doorstep attempts, proof of
 * delivery and the delivery OTP (PROJECT.md §10 M3).
 *
 * §4: the ONLY files that read `delivery_*` tables are this one, ./ndr.ts and
 * ./reasons.ts. Parcels, merchants and users are reached through their own
 * services — never SELECTed here.
 *
 * The two invariants this file exists to protect (§1, §6):
 *
 *   1. A parcel is never marked Delivered without a POD row. The POD is
 *      written first, in the same call, and the transition is refused if the
 *      merchant's required method is missing. There is no code path that
 *      produces Delivered without proof.
 *   2. Money reconciles to the cent. A COD parcel cannot be delivered unless
 *      the collected amount equals the amount owed, exactly, in integer cents.
 */

export type RunsheetRow = typeof runsheet.$inferSelect;
export type RunsheetItemRow = typeof runsheetItem.$inferSelect;
export type AttemptRow = typeof deliveryAttempt.$inferSelect;
export type PodRow = typeof deliveryPod.$inferSelect;
export type RetryCaseRow = typeof deliveryRetryCase.$inferSelect;
export type RunsheetTransferRow = typeof runsheetTransfer.$inferSelect;

/** Statuses a parcel may be in to go onto a runsheet. */
const RUNSHEET_ELIGIBLE = RUNSHEET_ELIGIBLE_STATUSES;

/**
 * Read delivery-owned evidence within the caller's transaction. A parcel with
 * an active pending stop at any timestamp, or any post-receipt assignment or
 * doorstep activity, cannot be moved back to transit by reversing its receipt.
 */
export async function postReceiptDeliveryActivity(
  parcelIds: string[],
  receivedAt: Date,
  executor: DbTransaction,
): Promise<{ parcelId: string; kind: string }[]> {
  if (parcelIds.length === 0) return [];
  const stops = await executor
    .select({ parcelId: runsheetItem.parcelId })
    .from(runsheetItem)
    .where(
      and(
        inArray(runsheetItem.parcelId, parcelIds),
        or(gte(runsheetItem.createdAt, receivedAt), eq(runsheetItem.state, "pending")),
      ),
    );
  const attempts = await executor
    .select({ parcelId: deliveryAttempt.parcelId })
    .from(deliveryAttempt)
    .where(and(inArray(deliveryAttempt.parcelId, parcelIds), gte(deliveryAttempt.ts, receivedAt)));
  const pods = await executor
    .select({ parcelId: deliveryPod.parcelId })
    .from(deliveryPod)
    .where(and(inArray(deliveryPod.parcelId, parcelIds), gte(deliveryPod.ts, receivedAt)));
  const ndrRto = await postReceiptNdrRtoActivity(parcelIds, receivedAt, executor);
  return [
    ...stops.map((row) => ({ parcelId: row.parcelId, kind: "runsheet_stop" })),
    ...attempts.map((row) => ({ parcelId: row.parcelId, kind: "delivery_attempt" })),
    ...pods.map((row) => ({ parcelId: row.parcelId, kind: "pod" })),
    ...ndrRto,
  ];
}

/** How long a delivery OTP is valid (§9: SMS-only, resend-and-expire). */
// §10 M5: doorstep OTP validity is settings.delivery_otp_ttl_minutes (default 15).
/** Wrong-code attempts before the challenge locks. */
const OTP_MAX_ATTEMPTS = 5;

// ------------------------------------------------------------------- scoping

function assertRunsheetVisible(row: RunsheetRow, scope: Principal): void {
  if (isGlobalScope(scope.role)) return;
  if (scope.role === "rider") {
    // §7's conflict policy: a runsheet belongs to exactly one rider, and
    // another rider reaching it is refused rather than shown a read-only copy.
    if (row.riderId !== scope.userId) {
      errors.forbidden("This runsheet is assigned to another rider.");
    }
    return;
  }
  if (scope.role === "merchant") errors.forbidden("Runsheets are not visible to merchants.");
  if (row.branchId !== scope.branchId) {
    errors.forbidden("This runsheet belongs to another branch.");
  }
}

function mintRunsheetCode(runDate: string): string {
  return mintDocumentCode("RS", runDate);
}

// ---------------------------------------------------------------- read paths

export async function getRunsheet(id: string): Promise<RunsheetRow | null> {
  const [row] = await db.select().from(runsheet).where(eq(runsheet.id, id));
  return row ?? null;
}

export interface ListRunsheetsInput {
  status?: ("draft" | "dispatched" | "closed" | "cancelled")[];
  runDate?: string;
  riderId?: string;
  limit?: number;
}

async function runsheetFilters(
  scope: Principal,
  input: ListRunsheetsInput & { search?: string },
): SQL[] {
  if (scope.role === "merchant") errors.forbidden("Runsheets are not visible to merchants.");
  const filters: SQL[] = [];
  if (input.status && input.status.length > 0) {
    filters.push(inArray(runsheet.status, input.status));
  }
  if (input.runDate) filters.push(eq(runsheet.runDate, input.runDate));
  if (input.riderId) filters.push(eq(runsheet.riderId, input.riderId));
  // A rider sees only their own runs. Asking for someone else's is refused
  // (§5: 403, never a silently re-scoped empty list).
  if (scope.role === "rider") {
    if (input.riderId && input.riderId !== scope.userId) {
      errors.forbidden("A rider may only read their own runsheets.");
    }
    filters.push(eq(runsheet.riderId, scope.userId));
  } else if (!isGlobalScope(scope.role)) {
    const branchIds = await authorizedOperationalBranchIds(scope);
    filters.push(
      branchIds.length > 0
        ? inArray(runsheet.branchId, branchIds)
        : sql`0 = 1`,
    );
  }
  const term = input.search?.trim();
  if (term) {
    const safe = term.replace(/[%_]/g, "");
    filters.push(or(like(runsheet.code, `%${safe.toUpperCase()}%`), like(runsheet.riderName, `%${safe}%`))!);
  }
  return filters;
}

export async function listRunsheets(scope: Principal, input: ListRunsheetsInput = {}) {
  await reconcileCompletedRunsheets();
  const filters = await runsheetFilters(scope, input);
  return db
    .select()
    .from(runsheet)
    .where(filters.length > 0 ? and(...filters) : undefined)
    .orderBy(desc(runsheet.runDate), asc(runsheet.code))
    .limit(input.limit ?? 100);
}

/**
 * The ops runsheet register (§11: server-side pagination). Newest run date
 * first; within a day, by code. Same scope as listRunsheets.
 */
export async function pageRunsheets(
  scope: Principal,
  input: Omit<ListRunsheetsInput, "limit"> & { search?: string; page: number; pageSize: number },
) {
  await reconcileCompletedRunsheets();
  const filters = await runsheetFilters(scope, input);
  const where = filters.length > 0 ? and(...filters) : undefined;
  const pageSize = Math.min(Math.max(input.pageSize, 1), 100);
  const page = Math.max(input.page, 1);
  const [rows, [totalRow]] = await Promise.all([
    db
      .select()
      .from(runsheet)
      .where(where)
      .orderBy(desc(runsheet.runDate), asc(runsheet.code))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
    db.select({ value: count() }).from(runsheet).where(where),
  ]);
  return { rows, total: totalRow?.value ?? 0, page, pageSize };
}

export interface RunsheetDetail {
  runsheet: RunsheetRow;
  hubName: string | null;
  items: (RunsheetItemRow & { status: string | null; podPolicy: string | null })[];
  /** Cash the rider is accountable for right now, in integer cents. */
  cash: { expectedCents: number; collectedCents: number; outstandingCents: number };
  /** Customer freight is a separate liability; these values never include COD. */
  freightCash: { expectedCents: number; collectedCents: number; outstandingCents: number };
}

export async function getRunsheetDetail(
  id: string,
  scope: Principal,
): Promise<RunsheetDetail> {
  const row = await getRunsheet(id);
  if (!row) errors.notFound(`Runsheet ${id}`);
  assertRunsheetVisible(row!, scope);

  const items = await db
    .select()
    .from(runsheetItem)
    // Keep removed assignments in the database for audit/history, but do not
    // expose them as active stops. The parcel may now be Delivered, so an old
    // removed assignment would otherwise render as a second Delivered row.
    .where(and(eq(runsheetItem.runsheetId, id), ne(runsheetItem.state, "removed")))
    .orderBy(asc(runsheetItem.seq));

  // Parcel status and the merchant's POD policy come from their own modules —
  // the rider's screen needs both to know which proof to capture.
  const enriched = [];
  for (const item of items) {
    const p = await getParcelById(item.parcelId);
    const merchant = p?.merchantId ? await getMerchant(p.merchantId) : null;
    enriched.push({
      ...item,
      status: p?.status ?? null,
      podPolicy: merchant?.podPolicy ?? null,
    });
  }

  const hub = await getBranch(row!.hubId);
  return {
    runsheet: row!,
    hubName: hub?.name ?? null,
    items: enriched,
    cash: {
      expectedCents: row!.codExpectedCents,
      collectedCents: row!.codCollectedCents,
      outstandingCents: row!.codExpectedCents - row!.codCollectedCents,
    },
    freightCash: {
      expectedCents: row!.freightExpectedCents,
      collectedCents: row!.freightCollectedCents,
      outstandingCents: row!.freightExpectedCents - row!.freightCollectedCents,
    },
  };
}

/**
 * The rider's own run for a date — what the mobile app opens to. Returns null
 * rather than 404: "no run today" is a normal answer, not an error.
 */
export async function myRunsheet(
  scope: Principal,
  runDate?: string,
): Promise<RunsheetDetail | null> {
  const date = runDate ?? colomboToday();
  if (scope.role === "rider" && date === colomboToday() && !(await isClockedIn(scope, date))) return null;
  const [row] = await db
    .select()
    .from(runsheet)
    .where(
      and(
        eq(runsheet.riderId, scope.userId),
        eq(runsheet.runDate, date),
        eq(runsheet.status, "dispatched"),
      ),
    )
    .orderBy(desc(runsheet.createdAt))
    .limit(1);
  if (!row) return null;
  return getRunsheetDetail(row.id, scope);
}

/**
 * Parcels at this branch that are ready to be put on a run.
 *
 * Deliberately conservative: a parcel that has used all three attempts, or
 * whose last failure the reason flags say cannot be retried without an
 * instruction, is excluded with the reason why rather than silently dropped —
 * an ops user must be able to see what is stuck and why.
 */
export async function deliverableParcels(scope: Principal) {
  const rows = await parcelsAwaiting([...RUNSHEET_ELIGIBLE], scope, 300);
  const ready = [];
  const blocked: { awb: string; status: string; reason: string }[] = [];

  for (const p of rows) {
      const gate = await reattemptGate(p);
    if (gate.ok) {
      const charge = await chargeByParcel(p.id);
      ready.push({
        id: p.id,
        awb: p.awb,
        status: p.status,
        consigneeName: p.consigneeName,
        consigneePhone: p.consigneePhone,
        destAddress: p.destAddress,
        destLat: p.destLat,
        destLng: p.destLng,
        codAmountCents: p.codAmountCents,
        freightAmountCents: charge?.payer === "recipient" ? charge.amountCents : 0,
        freightPayer: charge?.payer ?? null,
        deliveryAttempts: p.deliveryAttempts,
        merchantId: p.merchantId,
      });
    } else {
      blocked.push({ awb: p.awb, status: p.status, reason: gate.reason });
    }
  }
  return { ready, blocked };
}

/**
 * May this parcel go out again? The single place that rule lives.
 *
 * Three gates, in order: the §6 attempt ceiling; the reason code's
 * `allowsReattempt` flag; and — for a reason that needs an instruction — an
 * actual merchant answer on the live NDR.
 */
async function reattemptGate(p: ParcelRow): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (p.deliveryAttempts >= MAX_DELIVERY_ATTEMPTS) {
    return {
      ok: false,
      reason: `All ${MAX_DELIVERY_ATTEMPTS} delivery attempts used — this parcel must be returned.`,
    };
  }
  const [retryCase] = await db
    .select()
    .from(deliveryRetryCase)
    .where(eq(deliveryRetryCase.parcelId, p.id))
    .limit(1);
  if (retryCase?.state === "open" && retryCase.expiresAt.getTime() <= Date.now()) {
    return { ok: false, reason: "The 72-hour Rider retry window has expired; wait for NDR instruction." };
  }
  if (retryCase && ["out_for_delivery", "escalating", "escalated", "rto", "resolved"].includes(retryCase.state)) {
    const live = await liveNdrForParcel(p.id);
    if (!live || (live.merchantInstruction !== "reattempt" && live.merchantInstruction !== "address_change")) {
      return { ok: false, reason: "This parcel needs an Ops or merchant decision before another run." };
    }
  }
  if (p.status === "AtDestHub") return { ok: true };

  const live = await liveNdrForParcel(p.id);
  if (!live) {
    // DeliveryAttempted or OnHold with no live report: ops moved it by hand.
    // Allow it — a human is already driving this parcel.
    return { ok: true };
  }

  if (live.lastReasonCode) {
    const reason = await requireReasonCode(live.lastReasonCode);
    if (!reason.allowsReattempt) {
      const instructed = live.merchantInstruction;
      if (instructed !== "reattempt" && instructed !== "address_change") {
        return {
          ok: false,
          reason: `"${reason.label}" needs a merchant instruction before another attempt. NDR ${live.id} is ${live.state}.`,
        };
      }
    }
  }
  if (p.status === "OnHold" && live.merchantInstruction === "hold") {
    return { ok: false, reason: "Held on merchant instruction." };
  }
  return { ok: true };
}

export async function attemptsForParcel(parcelId: string): Promise<AttemptRow[]> {
  return db
    .select()
    .from(deliveryAttempt)
    .where(eq(deliveryAttempt.parcelId, parcelId))
    .orderBy(asc(deliveryAttempt.ts));
}

/** Server-scoped append-only failure rows for the Rider's date-filtered history. */
export async function myFailedAttempts(input: { runDate?: string; limit?: number }, scope: Principal) {
  if (!scope.roles.includes("rider")) errors.forbidden("Failed-attempt history is available to the signed-in Rider only.");
  const runDate = input.runDate ?? colomboToday();
  const start = new Date(`${runDate}T00:00:00+05:30`);
  const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
  const rows = await db
    .select()
    .from(deliveryAttempt)
    .where(and(
      eq(deliveryAttempt.riderId, scope.userId),
      eq(deliveryAttempt.outcome, "failed"),
      gte(deliveryAttempt.ts, start),
      lt(deliveryAttempt.ts, end),
    ))
    .orderBy(desc(deliveryAttempt.ts))
    .limit(Math.min(Math.max(input.limit ?? 100, 1), 200));
  if (rows.length === 0) return [];

  const parcelIds = [...new Set(rows.map((row) => row.parcelId))];
  const [cases, allAttempts] = await Promise.all([
    db.select().from(deliveryRetryCase).where(inArray(deliveryRetryCase.parcelId, parcelIds)),
    db.select().from(deliveryAttempt).where(inArray(deliveryAttempt.parcelId, parcelIds))
      .orderBy(desc(deliveryAttempt.ts), desc(deliveryAttempt.id)),
  ]);
  const attemptRunIds = [...new Set(rows.flatMap((row) => row.runsheetId ? [row.runsheetId] : []))];
  const attemptRuns = attemptRunIds.length
    ? await db.select({ id: runsheet.id, code: runsheet.code }).from(runsheet)
        .where(inArray(runsheet.id, attemptRunIds))
    : [];
  const runCodeById = new Map(attemptRuns.map((row) => [row.id, row.code]));
  const retryCaseByParcel = new Map(cases.map((row) => [row.parcelId, row]));
  const latestAttemptByParcel = new Map<string, AttemptRow>();
  for (const attempt of allAttempts) {
    if (!latestAttemptByParcel.has(attempt.parcelId)) latestAttemptByParcel.set(attempt.parcelId, attempt);
  }
  const itemIds = [...new Set(cases.flatMap((row) => row.runsheetItemId ? [row.runsheetItemId] : []))];
  const assignments = itemIds.length
    ? await db.select({
        itemId: runsheetItem.id,
        itemState: runsheetItem.state,
        riderId: runsheet.riderId,
        runStatus: runsheet.status,
        runCode: runsheet.code,
      }).from(runsheetItem).innerJoin(runsheet, eq(runsheet.id, runsheetItem.runsheetId))
        .where(inArray(runsheetItem.id, itemIds))
    : [];
  const assignmentByItem = new Map(assignments.map((row) => [row.itemId, row]));
  const parcels = await Promise.all(parcelIds.map(async (id) => [id, await getParcelById(id)] as const));
  const parcelById = new Map(parcels);
  const nowMs = Date.now();

  return rows.map((attempt) => {
    const retryCase = retryCaseByParcel.get(attempt.parcelId);
    const assigned = retryCase?.runsheetItemId ? assignmentByItem.get(retryCase.runsheetItemId) : undefined;
    const parcel = parcelById.get(attempt.parcelId);
    const latest = latestAttemptByParcel.get(attempt.parcelId);
    const decision = retryCase && parcel
      ? riderRetryDecision({
          nowMs,
          expiresAtMs: retryCase.expiresAt.getTime(),
          attemptsUsed: parcel.deliveryAttempts,
          reasonAllowsReattempt: retryCase.reasonAllowsReattempt,
          reasonTriggersRto: retryCase.reasonTriggersRto,
          retryCaseOpen: retryCase.state === "open",
          isLatestFailure: latest?.id === attempt.id && retryCase.latestAttemptId === attempt.id,
          parcelStatus: parcel.status,
          assignedToRider: retryCase.activeRiderId === scope.userId && assigned?.riderId === scope.userId,
          runDispatched: assigned?.runStatus === "dispatched",
          stopFailed: assigned?.itemState === "failed",
        })
      : { allowed: false as const, reason: "This attempt needs Ops review or reassignment." };

    return {
      id: attempt.id,
      clientId: attempt.clientId,
      awb: attempt.awb,
      consigneeName: parcel?.consigneeName ?? "Recipient",
      timestamp: attempt.ts,
      attemptNo: attempt.attemptNo,
      runsheetCode: attempt.runsheetId ? (runCodeById.get(attempt.runsheetId) ?? "Run") : "Run",
      reasonLabel: attempt.reasonLabel ?? "Delivery failed",
      retryCaseId: retryCase?.id ?? null,
      retryUntil: retryCase?.expiresAt ?? null,
      canReattempt: decision.allowed,
      retryBlockedReason: decision.allowed ? null : decision.reason,
    };
  });
}

export interface DeliveryAttemptsReportInput {
  fromDate?: string;
  toDate?: string;
  branchId?: string;
  outcome?: "delivered" | "failed";
  search?: string;
  page: number;
  pageSize: number;
}

export interface DeliveryAttemptsReportRow {
  awb: string;
  attemptNo: number;
  outcome: "delivered" | "failed";
  failureReason: string | null;
  timestamp: Date;
  branchLabel: string | null;
  riderName: string | null;
  riderId: string | null;
  runsheetCode: string | null;
}

/**
 * Read-only, operational projection of the append-only attempt log. Assigned
 * rows are scoped by their runsheet branch; off-runsheet rows are only scoped
 * after the parcel module proves the parcel's current accountable branch.
 */
export async function deliveryAttemptsReport(
  input: DeliveryAttemptsReportInput,
  authorizedBranchIds: readonly string[] | null,
): Promise<{
  rows: DeliveryAttemptsReportRow[];
  total: number;
  page: number;
  pageSize: number;
}> {
  if (input.fromDate && input.toDate && input.fromDate > input.toDate) {
    errors.badRequest("The attempt start date must be on or before the end date.");
  }
  if (input.fromDate && input.toDate) {
    const spanStart = new Date(`${input.fromDate}T00:00:00+05:30`);
    const spanEnd = new Date(`${addDays(input.toDate, 1)}T00:00:00+05:30`);
    if (spanEnd.getTime() - spanStart.getTime() > 366 * 86_400_000) {
      errors.badRequest("Choose a date range of no more than 366 days.");
    }
  }

  const page = Math.max(1, Math.trunc(input.page));
  const pageSize = Math.min(100, Math.max(1, Math.trunc(input.pageSize)));
  if (authorizedBranchIds && authorizedBranchIds.length === 0) {
    return { rows: [], total: 0, page, pageSize };
  }

  const filters: SQL[] = [];
  if (input.fromDate) {
    filters.push(gte(deliveryAttempt.ts, new Date(`${input.fromDate}T00:00:00+05:30`)));
  }
  if (input.toDate) {
    filters.push(lt(deliveryAttempt.ts, new Date(`${addDays(input.toDate, 1)}T00:00:00+05:30`)));
  }
  if (input.outcome) filters.push(eq(deliveryAttempt.outcome, input.outcome));
  if (input.search?.trim()) {
    const term = input.search.trim().replace(/[%_]/g, "").toUpperCase();
    filters.push(like(deliveryAttempt.awb, `%${term}%`));
  }
  if (authorizedBranchIds !== null) {
    filters.push(or(
      inArray(runsheet.branchId, [...authorizedBranchIds]),
      isNull(runsheet.id),
    )!);
  }

  // Select only fields needed by the report. In particular, this query never
  // selects attempt coordinates, notes, POD data, client/device IDs or secrets.
  const pageStart = (page - 1) * pageSize;
  const pageRows: DeliveryAttemptsReportRow[] = [];
  const branchCache = new Map<string, Awaited<ReturnType<typeof getBranch>>>();
  let total = 0;
  let scanOffset = 0;
  const scanBatchSize = 200;
  while (true) {
    const candidates = await db
      .select({
        parcelId: deliveryAttempt.parcelId,
        awb: deliveryAttempt.awb,
        attemptNo: deliveryAttempt.attemptNo,
        outcome: deliveryAttempt.outcome,
        failureReason: deliveryAttempt.reasonLabel,
        timestamp: deliveryAttempt.ts,
        riderName: deliveryAttempt.riderName,
        riderId: deliveryAttempt.riderId,
        runsheetCode: runsheet.code,
        runsheetRiderName: runsheet.riderName,
        runsheetRiderId: runsheet.riderId,
        runsheetBranchId: runsheet.branchId,
      })
      .from(deliveryAttempt)
      .leftJoin(runsheet, eq(runsheet.id, deliveryAttempt.runsheetId))
      .where(filters.length ? and(...filters) : undefined)
      .orderBy(desc(deliveryAttempt.ts), desc(deliveryAttempt.id))
      .limit(scanBatchSize)
      .offset(scanOffset);
    if (candidates.length === 0) break;
    scanOffset += candidates.length;

    for (const candidate of candidates) {
      let branchId: string | null = candidate.runsheetBranchId;
      let runsheetCode = candidate.runsheetCode;
      if (!branchId) {
        // Resolve an off-runsheet attempt's current branch through the parcel
        // module for both scope checks and Admin's optional branch filter/label.
        branchId = (await getParcelById(candidate.parcelId))?.branchId ?? null;
      }
      if (authorizedBranchIds !== null && (!branchId || !authorizedBranchIds.includes(branchId))) continue;
      if (input.branchId && branchId !== input.branchId) continue;

      total += 1;
      if (total <= pageStart || pageRows.length >= pageSize) continue;
      let branch = branchId ? branchCache.get(branchId) : null;
      if (branchId && branch === undefined) {
        branch = await getBranch(branchId);
        branchCache.set(branchId, branch);
      }
      pageRows.push({
        awb: candidate.awb,
        attemptNo: candidate.attemptNo,
        outcome: candidate.outcome as "delivered" | "failed",
        failureReason: candidate.outcome === "failed" ? candidate.failureReason : null,
        timestamp: candidate.timestamp,
        branchLabel: branch ? `${branch.code} · ${branch.name}` : null,
        riderName: candidate.riderName ?? candidate.runsheetRiderName ?? null,
        riderId: candidate.riderId ?? candidate.runsheetRiderId ?? null,
        runsheetCode: runsheetCode ?? null,
      });
    }
    if (candidates.length < scanBatchSize) break;
  }

  return {
    rows: pageRows,
    total,
    page,
    pageSize,
  };
}

export async function reattemptFailedParcel(
  retryCaseId: string,
  actor: Principal,
): Promise<{ parcel: ParcelRow; runsheetId: string; runsheetItemId: string; retryUntil: Date }> {
  const authorizedOperations = actor.roles.some((role) => ["ops", "admin", "gom"].includes(role));
  if (!actor.roles.includes("rider") && !authorizedOperations) {
    errors.forbidden("Only the assigned Rider or an authorized Operations user can start this retry.");
  }
  const [retryCase] = await db
    .select()
    .from(deliveryRetryCase)
    .where(eq(deliveryRetryCase.id, retryCaseId))
    .limit(1);
  if (!retryCase) errors.notFound("Rider retry window");
  if (!retryCase!.activeRiderId || !retryCase!.runsheetId || !retryCase!.runsheetItemId) {
    errors.conflict("This failure was not recorded on a Rider's dispatched run. Ask Ops for the next step.");
  }
  const parcel = await getParcelById(retryCase!.parcelId);
  if (!parcel) errors.notFound(`Parcel ${retryCase!.awb}`);
  const retryRunsheetId = retryCase!.runsheetId!;
  const retryRunsheetItemId = retryCase!.runsheetItemId!;
  const [assignment] = await db.select({ item: runsheetItem, run: runsheet })
    .from(runsheetItem)
    .innerJoin(runsheet, eq(runsheet.id, runsheetItem.runsheetId))
    .where(eq(runsheetItem.id, retryRunsheetItemId))
    .limit(1);
  const [latestAttempt] = await db.select().from(deliveryAttempt)
    .where(eq(deliveryAttempt.parcelId, retryCase!.parcelId))
    .orderBy(desc(deliveryAttempt.ts), desc(deliveryAttempt.id))
    .limit(1);
  const decision = riderRetryDecision({
    nowMs: Date.now(),
    expiresAtMs: retryCase!.expiresAt.getTime(),
    attemptsUsed: parcel!.deliveryAttempts,
    reasonAllowsReattempt: retryCase!.reasonAllowsReattempt,
    reasonTriggersRto: retryCase!.reasonTriggersRto,
    retryCaseOpen: retryCase!.state === "open",
    isLatestFailure: latestAttempt?.id === retryCase!.latestAttemptId,
    parcelStatus: parcel!.status,
    assignedToRider: authorizedOperations || (retryCase!.activeRiderId === actor.userId && assignment?.run.riderId === actor.userId),
    runDispatched: assignment?.run.status === "dispatched",
    stopFailed: assignment?.item.state === "failed",
  });
  if (!decision.allowed) errors.conflict(decision.reason, { awb: retryCase!.awb, retryCaseId });
  if (!assignment || assignment.run.branchId !== parcel!.branchId) {
    errors.forbidden("The assigned run does not match the parcel's accountable branch.");
  }
  if (authorizedOperations && !isGlobalScope(actor.role) && assignment!.run.branchId !== actor.branchId) {
    errors.forbidden("This retry belongs to another Operations branch.");
  }

  const now = new Date();
  const moved = await transitionParcel(
    {
      awbOrId: parcel!.awb,
      to: "OutForDelivery",
      notes: `Rider re-attempt from failed attempt ${retryCase!.latestAttemptId}; original history retained.`,
    },
    actor,
    { riderRetryCaseId: retryCase!.id },
    async (tx, before) => {
      const [currentCase] = await tx.select().from(deliveryRetryCase)
        .where(eq(deliveryRetryCase.id, retryCase!.id)).limit(1);
      const [currentItem] = await tx.select().from(runsheetItem)
        .where(eq(runsheetItem.id, retryRunsheetItemId)).limit(1);
      const [currentRun] = await tx.select().from(runsheet)
        .where(eq(runsheet.id, retryRunsheetId)).limit(1);
      const [currentLatest] = await tx.select().from(deliveryAttempt)
        .where(eq(deliveryAttempt.parcelId, retryCase!.parcelId))
        .orderBy(desc(deliveryAttempt.ts), desc(deliveryAttempt.id)).limit(1);
      const lockedDecision = riderRetryDecision({
        nowMs: now.getTime(),
        expiresAtMs: currentCase?.expiresAt.getTime() ?? 0,
        attemptsUsed: before.deliveryAttempts,
        reasonAllowsReattempt: currentCase?.reasonAllowsReattempt ?? false,
        reasonTriggersRto: currentCase?.reasonTriggersRto ?? true,
        retryCaseOpen: currentCase?.state === "open",
        isLatestFailure: currentLatest?.id === currentCase?.latestAttemptId,
        parcelStatus: before.status,
        assignedToRider: authorizedOperations || (currentCase?.activeRiderId === actor.userId && currentRun?.riderId === actor.userId &&
          currentCase?.runsheetId === currentRun?.id && currentCase?.runsheetItemId === currentItem?.id),
        runDispatched: currentRun?.status === "dispatched",
        stopFailed: currentItem?.state === "failed",
      });
      if (!lockedDecision.allowed || !currentItem || !currentRun || currentRun.id !== currentItem.runsheetId) {
        errors.conflict(lockedDecision.allowed ? "The assigned stop changed. Refresh the run." : lockedDecision.reason);
      }

      const restoreResult = await tx.update(runsheetItem).set({
        state: "pending",
        attemptNo: before.deliveryAttempts,
        settledAt: null,
      }).where(and(eq(runsheetItem.id, currentItem!.id), eq(runsheetItem.state, "failed")));
      const restored = Array.isArray(restoreResult)
        ? restoreResult[0]
        : Number(restoreResult?.affectedRows ?? 0) > 0
          ? (await tx.select().from(runsheetItem).where(eq(runsheetItem.id, currentItem!.id)).limit(1))[0]
          : undefined;
      if (!restored) errors.conflict("This failed stop has already been retried or reassigned.");
      await tx.update(runsheet).set({
        failedCount: Math.max(0, currentRun!.failedCount - 1),
        codExpectedCents: currentRun!.codExpectedCents + currentItem!.codAmountCents,
        freightExpectedCents: currentRun!.freightExpectedCents + currentItem!.freightAmountCents,
      }).where(and(eq(runsheet.id, currentRun!.id), eq(runsheet.status, "dispatched")));
      const keepOpenResult = await tx.update(deliveryRetryCase).set({ updatedAt: now })
        .where(and(
          eq(deliveryRetryCase.id, currentCase!.id),
          eq(deliveryRetryCase.state, "open"),
          gt(deliveryRetryCase.expiresAt, now),
        ));
      const keptOpen = Array.isArray(keepOpenResult)
        ? keepOpenResult[0]
        : Number(keepOpenResult?.affectedRows ?? 0) > 0
          ? (await tx.select({ id: deliveryRetryCase.id }).from(deliveryRetryCase).where(eq(deliveryRetryCase.id, currentCase!.id)).limit(1))[0]
          : undefined;
      if (!keptOpen) errors.conflict("The retry window expired or was closed. Ask Ops for the next step.");
    },
  );
  return {
    parcel: moved.parcel,
    runsheetId: assignment!.run.id,
    runsheetItemId: assignment!.item.id,
    retryUntil: retryCase!.expiresAt,
  };
}

export async function podForParcel(parcelId: string): Promise<PodRow | null> {
  const [row] = await db
    .select()
    .from(deliveryPod)
    .where(eq(deliveryPod.parcelId, parcelId))
    .orderBy(desc(deliveryPod.ts))
    .limit(1);
  return row ?? null;
}

/** Everything the ops board and the parcel drawer need about one parcel's delivery. */
export async function deliveryHistory(awb: string, scope: Principal) {
  const p = await getParcelByAwb(awb);
  if (!p) errors.notFound(`Parcel ${awb}`);
  if (scope.role === "merchant" && p!.merchantId !== scope.merchantId) {
    errors.notFound(`Parcel ${awb}`);
  }
  const attempts = await attemptsForParcel(p!.id);
  const pod = await podForParcel(p!.id);
  const ndrRow = await liveNdrForParcel(p!.id);
  return {
    awb: p!.awb,
    status: p!.status,
    attemptsUsed: p!.deliveryAttempts,
    attemptsAllowed: MAX_DELIVERY_ATTEMPTS,
    attempts,
    pod,
    ndr: ndrRow,
  };
}

export async function deliveryCounts(scope: Principal) {
  const today = colomboToday();
  // Filtered to today in SQL: a capped all-time list would drop today's runs
  // once the history outgrew the cap, and undercount without saying so.
  const todays = await listRunsheets(scope, { runDate: today, limit: 500 });
  return {
    runsheetsToday: todays.length,
    dispatched: todays.filter((s) => s.status === "dispatched").length,
    stopsPlanned: todays.reduce((n, s) => n + s.plannedCount, 0),
    delivered: todays.reduce((n, s) => n + s.deliveredCount, 0),
    failed: todays.reduce((n, s) => n + s.failedCount, 0),
    codExpectedCents: todays.reduce((n, s) => n + s.codExpectedCents, 0),
    codCollectedCents: todays.reduce((n, s) => n + s.codCollectedCents, 0),
    freightExpectedCents: todays.reduce((n, s) => n + s.freightExpectedCents, 0),
    freightCollectedCents: todays.reduce((n, s) => n + s.freightCollectedCents, 0),
  };
}

// ------------------------------------------------------------ build a run

export interface CreateRunsheetInput {
  riderId: string;
  /** YYYY-MM-DD, Asia/Colombo. Defaults to today (§9). */
  runDate?: string;
  /** Defaults to the rider's own branch. */
  hubId?: string;
  localDelivery?: boolean;
}

export async function createRunsheet(
  input: CreateRunsheetInput,
  actor: Principal,
): Promise<RunsheetRow> {
  const rider = await getUserById(input.riderId);
  if (!rider) errors.notFound(`Rider ${input.riderId}`);
  // A staff account may use Operations as its primary workspace while also
  // holding the rider privilege. The selector is built from the full role set;
  // creation must apply the same actual-rider predicate rather than inspecting
  // only roles[0] (`rider.role`).
  if (!rider!.roles.includes("rider")) {
    errors.badRequest(`${rider!.name} is a ${rider!.role}, not a rider.`);
  }
  if (rider!.status !== "active") {
    errors.badRequest(`${rider!.name}'s account is ${rider!.status}.`);
  }
  if (!isGlobalScope(actor.role) && rider!.branchId !== actor.branchId) {
    errors.forbidden("That rider belongs to another branch.");
  }

  const runDate = input.runDate ?? colomboToday();
  const hubId = input.hubId ?? rider!.branchId;
  const hub = await getBranch(hubId);
  if (!hub) errors.notFound(`Hub ${hubId}`);
  if (hub!.status !== "active") errors.conflict(`Hub ${hub!.name} is inactive and cannot receive a new runsheet.`);
  if (rider!.branchId !== hubId) {
    const riderBranch = await getBranch(rider!.branchId);
    if (!riderBranch || riderBranch.status !== "active") errors.conflict("The rider's branch is inactive and cannot receive new runsheets.");
  }

  const { result: row } = await insertWithFreshCode("delivery_runsheet", () => mintRunsheetCode(runDate), async (code) => {
    const id = prefixedId("rsh");
    await db.insert(runsheet).values({
      id,
      code,
      riderId: rider!.id,
      riderName: rider!.name,
      branchId: rider!.branchId,
      hubId,
      runDate,
      status: "draft",
      routeMethod: input.localDelivery ? "local_delivery" : null,
      createdByName: actor.name,
    });
    return (await db.select().from(runsheet).where(eq(runsheet.id, id)).limit(1))[0]!;
  });

  return row!;
}

export interface AddToRunsheetLine {
  awb: string;
  verdict: "added" | "duplicate" | "unknown" | "rejected";
  reason?: string;
  correction?: string;
  seq?: number;
}

export interface AddToRunsheetResult {
  runsheet: RunsheetRow;
  lines: AddToRunsheetLine[];
  added: number;
}

/**
 * Bulk-add stops. One call carries the whole scan burst and comes back with a
 * verdict per label rather than failing the batch on the first stray — the same
 * contract as the M2 bag scan, because a rider loading a van scans fast and
 * must be told exactly which labels did not make it.
 */
export async function addToRunsheet(
  input: { runsheetId: string; awbs: string[] },
  actor: Principal,
): Promise<AddToRunsheetResult> {
  const sheet = await getRunsheet(input.runsheetId);
  if (!sheet) errors.notFound(`Runsheet ${input.runsheetId}`);
  assertRunsheetVisible(sheet!, actor);
  const isDraft = sheet!.status === "draft";
  const isDispatched = sheet!.status === "dispatched";
  if (!isDraft && !isDispatched) {
    errors.conflict(`Runsheet ${sheet!.code} is ${sheet!.status}; stops can only be added to an open run.`, {
      currentStatus: sheet!.status,
    });
  }

  const { found, unknown } = await resolveAwbs(input.awbs);
  const lines: AddToRunsheetLine[] = unknown.map((awb) => ({
    awb,
    verdict: "unknown" as const,
    reason: "No parcel with that tracking number.",
  }));

  const existing = await db
    .select({ parcelId: runsheetItem.parcelId, seq: runsheetItem.seq })
    .from(runsheetItem)
    .where(eq(runsheetItem.runsheetId, sheet!.id));
  const alreadyOn = new Set(existing.map((r) => r.parcelId));

  let added = 0;
  let codDelta = 0;
  let freightDelta = 0;
  let updatedRun = sheet!;
  const localDelivery = sheet!.routeMethod?.startsWith("local_delivery") ?? false;
  const localHub = localDelivery ? await getBranch(sheet!.hubId) : null;
  const localDistrict = localHub?.address ? districtFromAddress(localHub.address) : null;

  for (const p of found) {
    if (alreadyOn.has(p.id)) {
      lines.push({ awb: p.awb, verdict: "duplicate", reason: "Already a stop on this run." });
      continue;
    }
    const basicReadiness = runsheetReadiness({
      parcelStatus: p.status,
      parcelBranchId: p.branchId,
      runsheetBranchId: sheet!.branchId,
      localDelivery,
    });
    if (!basicReadiness.ready) {
      lines.push({ awb: p.awb, verdict: "rejected", reason: basicReadiness.reason, correction: basicReadiness.correction });
      continue;
    }
    if (localDelivery) {
      const destinationDistrict = districtFromAddress(p.destAddress);
      if (!localDistrict || !destinationDistrict || destinationDistrict !== localDistrict) {
        lines.push({ awb: p.awb, verdict: "rejected", reason: "This local-delivery parcel is outside the runsheet hub district.", correction: `Only parcels with a destination address in ${localDistrict ?? "the selected hub district"} may be added to a local run.` });
        continue;
      }
    }
    const gate = await reattemptGate(p);
    const readiness = runsheetReadiness({
      parcelStatus: p.status,
      parcelBranchId: p.branchId,
      runsheetBranchId: sheet!.branchId,
      localDelivery,
      reattemptAllowed: gate.ok,
      reattemptReason: gate.ok ? undefined : gate.reason,
    });
    if (!readiness.ready) {
      lines.push({ awb: p.awb, verdict: "rejected", reason: readiness.reason, correction: readiness.correction });
      continue;
    }

    const charge = await chargeByParcel(p.id);
    const freightDueCents = charge?.payer === "recipient" ? charge.amountCents : 0;

    const newItemId = prefixedId("rsi");
    if (isDispatched) {
      await transitionParcel(
        {
          awbOrId: p.awb,
          to: "OutForDelivery",
          notes: `Appended to active runsheet ${sheet!.code} by ${actor.name}.`,
        },
        actor,
        {},
        async (tx, before, after) => {
          if (before.status !== p.status || !(RUNSHEET_ELIGIBLE as readonly string[]).includes(before.status)) {
            errors.conflict(`Parcel ${before.awb} changed state. Refresh stock and try again.`, {
              awb: before.awb,
              currentStatus: before.status,
            });
          }
          if (before.branchId !== sheet!.branchId) {
            errors.forbidden(`Parcel ${before.awb} belongs to a different accountable branch than runsheet ${sheet!.code}.`);
          }

          const [retryCase] = await tx
            .select()
            .from(deliveryRetryCase)
            .where(eq(deliveryRetryCase.parcelId, before.id))
            .limit(1);
          if (retryCase?.state === "escalating") {
            errors.conflict("NDR escalation is still in progress. Refresh and append again after it finishes.");
          }

          const liveClaims = await tx
            .select({ runsheetId: runsheet.id, state: runsheetItem.state })
            .from(runsheetItem)
            .innerJoin(runsheet, eq(runsheet.id, runsheetItem.runsheetId))
            .where(and(
              eq(runsheetItem.parcelId, before.id),
              inArray(runsheet.status, ["draft", "dispatched"]),
            ));
          if (liveClaims.some((claim) => claim.runsheetId !== sheet!.id && claim.state !== "removed")) {
            errors.conflict(`Parcel ${before.awb} is already assigned to another open runsheet.`, {
              awb: before.awb,
            });
          }

          const [lastStop] = await tx
            .select({ seq: runsheetItem.seq })
            .from(runsheetItem)
            .where(eq(runsheetItem.runsheetId, sheet!.id))
            .orderBy(desc(runsheetItem.seq))
            .limit(1);
          const nextSeq = (lastStop?.seq ?? 0) + 1;
          await tx.insert(runsheetItem).values({
            id: newItemId,
            runsheetId: sheet!.id,
            parcelId: before.id,
            awb: before.awb,
            seq: nextSeq,
            state: "pending",
            attemptNo: before.deliveryAttempts,
            consigneeName: before.consigneeName,
            consigneePhone: before.consigneePhone,
            destAddress: before.destAddress,
            destLat: before.destLat,
            destLng: before.destLng,
            codAmountCents: before.codAmountCents,
            freightAmountCents: freightDueCents,
            freightPayer: charge?.payer ?? null,
          });

          const nextRunResult = await tx
            .update(runsheet)
            .set({
              plannedCount: sql`${runsheet.plannedCount} + 1`,
              codExpectedCents: sql`${runsheet.codExpectedCents} + ${before.codAmountCents}`,
              freightExpectedCents: sql`${runsheet.freightExpectedCents} + ${freightDueCents}`,
              routeMethod: localDelivery ? "local_delivery" : "manual_append",
              routeDistanceMetres: null,
              optimisedAt: null,
            })
            .where(and(eq(runsheet.id, sheet!.id), eq(runsheet.status, "dispatched")));
          const nextRun = Array.isArray(nextRunResult)
            ? nextRunResult[0]
            : Number(nextRunResult?.affectedRows ?? 0) > 0
              ? (await tx.select().from(runsheet).where(eq(runsheet.id, sheet!.id)).limit(1))[0]
              : undefined;
          if (!nextRun) errors.conflict(`Runsheet ${sheet!.code} is no longer dispatched.`);
          updatedRun = nextRun!;

          if (retryCase?.state === "open" && retryCase.expiresAt.getTime() <= Date.now()) {
            errors.conflict("The 72-hour Rider retry window expired before the stop could be appended.");
          }
          if (retryCase && ["open", "out_for_delivery", "escalated", "rto"].includes(retryCase.state)) {
            await tx.update(deliveryRetryCase).set({
              state: "out_for_delivery",
              activeRiderId: sheet!.riderId,
              runsheetId: sheet!.id,
              runsheetItemId: newItemId,
              updatedAt: new Date(),
            }).where(and(
              eq(deliveryRetryCase.id, retryCase.id),
              inArray(deliveryRetryCase.state, ["open", "out_for_delivery", "escalated", "rto"]),
            ));
          }

          await enqueue("notify.dispatch", {
            templateKey: "parcel.out_for_delivery",
            parcelId: after.id,
            awb: before.awb,
            merchantId: before.merchantId,
            toPhone: before.consigneePhone,
            vars: {
              awb: before.awb,
              consigneeName: before.consigneeName,
              riderName: sheet!.riderName,
              codLine: codLineFor(before.codAmountCents),
              codAmount: before.codAmountCents > 0 ? formatLkr(before.codAmountCents) : "",
              trackUrl: `natex.lk/track/${before.awb}`,
            },
          }, tx);
        },
      );
    } else {
      const nextSeq = existing.reduce((max, row) => Math.max(max, row.seq), 0) + added + 1;
      await db.insert(runsheetItem).values({
        id: newItemId,
        runsheetId: sheet!.id,
        parcelId: p.id,
        awb: p.awb,
        // Draft stops retain scan order until Ops explicitly optimises the route.
        seq: nextSeq,
        state: "pending",
        attemptNo: p.deliveryAttempts,
        consigneeName: p.consigneeName,
        consigneePhone: p.consigneePhone,
        destAddress: p.destAddress,
        destLat: p.destLat,
        destLng: p.destLng,
        codAmountCents: p.codAmountCents,
        freightAmountCents: freightDueCents,
        freightPayer: charge?.payer ?? null,
      });
      const [retryCase] = await db
        .select()
        .from(deliveryRetryCase)
        .where(and(eq(deliveryRetryCase.parcelId, p.id), eq(deliveryRetryCase.state, "open")))
        .limit(1);
      if (retryCase && retryCase.expiresAt.getTime() > Date.now()) {
        await db.update(deliveryRetryCase).set({
          activeRiderId: sheet!.riderId,
          runsheetId: sheet!.id,
          runsheetItemId: newItemId,
          updatedAt: new Date(),
        }).where(and(eq(deliveryRetryCase.id, retryCase.id), eq(deliveryRetryCase.state, "open")));
      }
      codDelta += p.codAmountCents;
      freightDelta += freightDueCents;
    }
    alreadyOn.add(p.id);
    added += 1;
    lines.push({ awb: p.awb, verdict: "added" });
  }

  if (isDraft && added > 0) {
    const updatedResult = await db
      .update(runsheet)
      .set({
        plannedCount: sheet!.plannedCount + added,
        codExpectedCents: sheet!.codExpectedCents + codDelta,
        freightExpectedCents: sheet!.freightExpectedCents + freightDelta,
        routeDistanceMetres: null,
        // Any change invalidates the stop order.
        optimisedAt: null,
      })
      .where(and(eq(runsheet.id, sheet!.id), eq(runsheet.status, "draft")));
    const updated = Array.isArray(updatedResult)
      ? updatedResult[0]
      : Number(updatedResult?.affectedRows ?? 0) > 0
        ? (await getRunsheet(sheet!.id)) ?? undefined
        : undefined;
    if (!updated) errors.conflict(`Runsheet ${sheet!.code} is no longer a draft.`);
    updatedRun = updated!;
  }

  return { runsheet: updatedRun, lines, added };
}

export async function removeFromRunsheet(
  input: { runsheetId: string; awb: string; reason?: string | null },
  actor: Principal,
): Promise<{ runsheet: RunsheetRow; removed: boolean }> {
  const sheet = await getRunsheet(input.runsheetId);
  if (!sheet) errors.notFound(`Runsheet ${input.runsheetId}`);
  assertRunsheetVisible(sheet!, actor);

  const [item] = await db
    .select()
    .from(runsheetItem)
    .where(and(eq(runsheetItem.runsheetId, sheet!.id), eq(runsheetItem.awb, input.awb)))
    .limit(1);
  if (!item) errors.notFound(`${input.awb} on runsheet ${sheet!.code}`);
  if (item!.state !== "pending") {
    errors.conflict(`${input.awb} is already ${item!.state} on this run and cannot be removed.`, {
      state: item!.state,
    });
  }

  // Marked removed, never deleted: the fact that a parcel was loaded and then
  // taken off the van is part of its custody story.
  await db
    .update(runsheetItem)
    .set({ state: "removed" })
    .where(eq(runsheetItem.id, item!.id));

  const updatedResult = await db
    .update(runsheet)
    .set({
      plannedCount: Math.max(0, sheet!.plannedCount - 1),
      codExpectedCents: Math.max(0, sheet!.codExpectedCents - item!.codAmountCents),
      freightExpectedCents: Math.max(0, sheet!.freightExpectedCents - item!.freightAmountCents),
      optimisedAt: null,
    })
    .where(eq(runsheet.id, sheet!.id));
  const updated = Array.isArray(updatedResult)
    ? updatedResult[0]
    : Number(updatedResult?.affectedRows ?? 0) > 0
      ? (await getRunsheet(sheet!.id)) ?? undefined
      : undefined;

  return { runsheet: updated!, removed: true };
}

export interface TransferRunsheetStopInput {
  sourceRunsheetId: string;
  awb: string;
  transferType: "rider" | "date";
  targetRiderId?: string;
  targetRunDate: string;
  targetRunsheetId?: string;
  reason: string;
  returnTargetStatus?: "AtOriginHub" | "AtDestHub" | "DeliveryAttempted";
  returnReason?: string;
}

/** Move a pending stop while retaining the original item and a transfer ledger row. */
export async function transferRunsheetStop(input: TransferRunsheetStopInput, actor: Principal) {
  let source = await getRunsheet(input.sourceRunsheetId);
  if (!source) errors.notFound(`Runsheet ${input.sourceRunsheetId}`);
  assertRunsheetVisible(source!, actor);
  const wasDispatched = source!.status === "dispatched";
  if (source!.status !== "draft" && !wasDispatched) errors.conflict(`Runsheet ${source!.code} is ${source!.status} and cannot transfer a stop.`);
  if (input.reason.trim().length < 10) errors.badRequest("A transfer reason is required (at least 10 characters).");
  if (input.transferType === "rider" && !input.targetRiderId) errors.badRequest("Choose the target rider.");
  if (wasDispatched && (!input.returnTargetStatus || !input.returnReason || input.returnReason.trim().length < 10)) {
    errors.badRequest("A dispatched stop requires verified hub status and a physical return reason before transfer.");
  }
  const riderId = input.transferType === "rider" ? input.targetRiderId! : source!.riderId;
  const rider = await getUserById(riderId);
  if (!rider || !rider.roles.includes("rider")) errors.badRequest("The selected account is not an eligible rider.");
  if (rider!.status !== "active") errors.badRequest("The selected rider is not active.");
  if (rider!.branchId !== source!.branchId) errors.forbidden("The target rider must belong to the same accountable branch.");

  let sourceItemId: string | undefined;
  if (wasDispatched) {
    const [pending] = await db.select({ id: runsheetItem.id }).from(runsheetItem).where(and(
      eq(runsheetItem.runsheetId, source!.id),
      eq(runsheetItem.awb, input.awb),
      eq(runsheetItem.state, "pending"),
    )).limit(1);
    if (!pending) errors.conflict(`${input.awb} is not a pending stop on ${source!.code}.`);
    sourceItemId = pending!.id;
    const returned = await returnDispatchedStopToHub({
      runsheetId: source!.id,
      awb: input.awb,
      targetStatus: input.returnTargetStatus!,
      reason: input.returnReason!.trim(),
    }, actor);
    source = returned.runsheet;
  }

  return db.transaction(async (tx) => {
    const [sourceItem] = await tx.select().from(runsheetItem).where(wasDispatched
      ? eq(runsheetItem.id, sourceItemId!)
      : and(eq(runsheetItem.runsheetId, source!.id), eq(runsheetItem.awb, input.awb), eq(runsheetItem.state, "pending"))
    ).limit(1);
    if (!sourceItem) errors.conflict(`${input.awb} is not a pending stop on ${source!.code}.`);
    if (wasDispatched && sourceItem!.state !== "removed") errors.conflict(`${input.awb} was not recorded as returned before transfer.`);
    const [parcelRow] = await tx.select().from(parcel).where(eq(parcel.id, sourceItem!.parcelId)).limit(1);
    if (!parcelRow) errors.notFound(`Parcel ${input.awb}`);
    const claims = await tx.select({ runsheetId: runsheet.id, state: runsheetItem.state }).from(runsheetItem).innerJoin(runsheet, eq(runsheet.id, runsheetItem.runsheetId)).where(and(eq(runsheetItem.parcelId, sourceItem!.parcelId), inArray(runsheet.status, ["draft", "dispatched"])));
    if (claims.some((claim) => claim.runsheetId !== source!.id && claim.state !== "removed")) errors.conflict(`Parcel ${input.awb} is already assigned to another open runsheet.`);

    let target: RunsheetRow | undefined;
    if (input.targetRunsheetId) {
      const [existing] = await tx.select().from(runsheet).where(eq(runsheet.id, input.targetRunsheetId)).limit(1);
      if (!existing) errors.notFound(`Runsheet ${input.targetRunsheetId}`);
      target = existing;
      if (target!.status !== "draft") errors.conflict("Transfers can only be added to a draft runsheet.");
      if (target!.riderId !== riderId || target!.runDate !== input.targetRunDate || target!.branchId !== source!.branchId) errors.conflict("The selected target runsheet does not match the requested rider, date, or branch.");
    } else {
      const targetId = prefixedId("rsh");
      await tx.insert(runsheet).values({ id: targetId, code: mintRunsheetCode(input.targetRunDate), riderId, riderName: rider!.name, branchId: source!.branchId, hubId: source!.hubId, runDate: input.targetRunDate, status: "draft", createdByName: actor.name });
      target = (await tx.select().from(runsheet).where(eq(runsheet.id, targetId)).limit(1))[0];
    }

    const targetItemId = prefixedId("rsi");
    const [lastStop] = await tx.select({ seq: runsheetItem.seq }).from(runsheetItem).where(eq(runsheetItem.runsheetId, target!.id)).orderBy(desc(runsheetItem.seq)).limit(1);
    await tx.insert(runsheetItem).values({ id: targetItemId, runsheetId: target!.id, parcelId: sourceItem!.parcelId, awb: sourceItem!.awb, seq: (lastStop?.seq ?? 0) + 1, state: "pending", attemptNo: sourceItem!.attemptNo, consigneeName: sourceItem!.consigneeName, consigneePhone: sourceItem!.consigneePhone, destAddress: sourceItem!.destAddress, destLat: sourceItem!.destLat, destLng: sourceItem!.destLng, codAmountCents: sourceItem!.codAmountCents, freightAmountCents: sourceItem!.freightAmountCents, freightPayer: sourceItem!.freightPayer });
    if (!wasDispatched) {
      const removeResult = await tx.update(runsheetItem).set({ state: "removed" }).where(and(eq(runsheetItem.id, sourceItem!.id), eq(runsheetItem.state, "pending")));
      const removed = Array.isArray(removeResult)
        ? removeResult[0]
        : Number(removeResult?.affectedRows ?? 0) > 0
          ? (await tx.select().from(runsheetItem).where(eq(runsheetItem.id, sourceItem!.id)).limit(1))[0]
          : undefined;
      if (!removed) errors.conflict(`${input.awb} changed concurrently; refresh and retry.`);
    }
    let sourceUpdated = source!;
    if (!wasDispatched) {
      await tx.update(runsheet).set({ plannedCount: Math.max(0, source!.plannedCount - 1), codExpectedCents: Math.max(0, source!.codExpectedCents - sourceItem!.codAmountCents), freightExpectedCents: Math.max(0, source!.freightExpectedCents - sourceItem!.freightAmountCents), optimisedAt: null }).where(eq(runsheet.id, source!.id));
      sourceUpdated = (await tx.select().from(runsheet).where(eq(runsheet.id, source!.id)).limit(1))[0]!;
    }
    const targetUpdateResult = await tx.update(runsheet).set({ plannedCount: target!.plannedCount + 1, codExpectedCents: target!.codExpectedCents + sourceItem!.codAmountCents, freightExpectedCents: target!.freightExpectedCents + sourceItem!.freightAmountCents, optimisedAt: null }).where(and(eq(runsheet.id, target!.id), eq(runsheet.status, "draft")));
    const targetUpdated = Array.isArray(targetUpdateResult)
      ? targetUpdateResult[0]
      : Number(targetUpdateResult?.affectedRows ?? 0) > 0
        ? (await tx.select().from(runsheet).where(eq(runsheet.id, target!.id)).limit(1))[0]
        : undefined;
    if (!targetUpdated) errors.conflict("The target runsheet changed concurrently; refresh and retry.");
    await tx.insert(runsheetTransfer).values({ id: prefixedId("rst"), parcelId: parcelRow!.id, awb: parcelRow!.awb, sourceRunsheetId: source!.id, sourceRunsheetItemId: sourceItem!.id, targetRunsheetId: target!.id, targetRunsheetItemId: targetItemId, transferType: input.transferType, reason: input.reason.trim(), actorId: actor.userId, actorName: actor.name, actorRole: actor.role });
    return { sourceRunsheet: sourceUpdated!, targetRunsheet: targetUpdated!, targetItemId };
  });
}

export async function returnDispatchedStopToHub(
  input: { runsheetId: string; awb: string; targetStatus: "AtOriginHub" | "AtDestHub" | "DeliveryAttempted"; reason: string },
  actor: Principal,
): Promise<{ runsheet: RunsheetRow; returned: true; parcelStatus: string }> {
  const sheet = await getRunsheet(input.runsheetId);
  if (!sheet) errors.notFound(`Runsheet ${input.runsheetId}`);
  assertRunsheetVisible(sheet!, actor);
  if (sheet!.status !== "dispatched") errors.conflict(`Runsheet ${sheet!.code} is not dispatched.`);
  if (input.reason.trim().length < 10) errors.badRequest("Explain the physical hub verification (at least 10 characters).");
  const [item] = await db.select().from(runsheetItem).where(and(
    eq(runsheetItem.runsheetId, sheet!.id), eq(runsheetItem.awb, input.awb),
  )).limit(1);
  if (!item) errors.notFound(`${input.awb} on runsheet ${sheet!.code}`);
  if (item!.state !== "pending") errors.conflict(`${input.awb} is already ${item!.state} and cannot be returned.`);
  const returned = await returnOutForDeliveryToHub({
    awbOrId: item!.awb, targetStatus: input.targetStatus, runsheetCode: sheet!.code, reason: input.reason,
  }, actor);
  const itemUpdateResult = await db.update(runsheetItem).set({ state: "removed" })
    .where(and(eq(runsheetItem.id, item!.id), eq(runsheetItem.state, "pending")));
  const updatedItem = Array.isArray(itemUpdateResult)
    ? itemUpdateResult[0]
    : Number(itemUpdateResult?.affectedRows ?? 0) > 0
      ? (await db.select().from(runsheetItem).where(eq(runsheetItem.id, item!.id)).limit(1))[0]
      : undefined;
  if (!updatedItem) errors.conflict(`${input.awb} was changed concurrently; refresh and retry.`);
  await db.update(runsheet).set({
    plannedCount: Math.max(0, sheet!.plannedCount - 1),
    codExpectedCents: Math.max(0, sheet!.codExpectedCents - item!.codAmountCents),
    freightExpectedCents: Math.max(0, sheet!.freightExpectedCents - item!.freightAmountCents),
    optimisedAt: null,
  }).where(eq(runsheet.id, sheet!.id));
  const updated = (await db.select().from(runsheet).where(eq(runsheet.id, sheet!.id)).limit(1))[0];
  return { runsheet: updated!, returned: true, parcelStatus: returned.parcel.status };
}

// ------------------------------------------------------- route-order (§10 M3)

export interface OptimiseResult {
  runsheet: RunsheetRow;
  method: string;
  totalMetres: number;
  ordered: { seq: number; awb: string; legMetres: number | null; located: boolean }[];
  /** Stops with no stored coordinates — appended at the end, in booking order. */
  unlocated: string[];
}

/**
 * Order the stops.
 *
 * KNOWN DEVIATION (§5 specifies PostGIS): this is a greedy nearest-neighbour
 * sweep in JavaScript over the microdegree points already stored on each
 * parcel, starting at the hub. It is not a shortest tour, it has no road
 * network, no turn restrictions and no traffic — it produces a sane order, and
 * `route_method` on the row says exactly which algorithm produced it so the
 * number is never mistaken for a routing-engine answer. Recorded in README's
 * deviations table.
 *
 * Stops with no coordinates cannot be swept, so they are appended at the end in
 * booking order rather than being dropped or guessed at.
 */
export async function optimiseRunsheet(
  runsheetId: string,
  actor: Principal,
): Promise<OptimiseResult> {
  const sheet = await getRunsheet(runsheetId);
  if (!sheet) errors.notFound(`Runsheet ${runsheetId}`);
  assertRunsheetVisible(sheet!, actor);

  const items = await db
    .select()
    .from(runsheetItem)
    .where(and(eq(runsheetItem.runsheetId, sheet!.id), eq(runsheetItem.state, "pending")))
    .orderBy(asc(runsheetItem.createdAt));

  const hub = await getBranch(sheet!.hubId);
  if (!hub) errors.notFound(`Hub ${sheet!.hubId}`);

  const located = items.filter((i) => i.destLat !== null && i.destLng !== null);
  const unlocated = items.filter((i) => i.destLat === null || i.destLng === null);

  const remaining = [...located];
  const ordered: OptimiseResult["ordered"] = [];
  let curLat = hub!.lat;
  let curLng = hub!.lng;
  let total = 0;
  let seq = 0;

  while (remaining.length > 0) {
    let bestIndex = 0;
    let bestMetres = Number.POSITIVE_INFINITY;
    const hasOrigin = curLat !== null && curLng !== null;
    if (curLat !== null && curLng !== null) {
      for (let i = 0; i < remaining.length; i += 1) {
        const candidate = remaining[i]!;
        const d = distanceMetres(curLat, curLng, candidate.destLat!, candidate.destLng!);
        if (d < bestMetres) {
          bestMetres = d;
          bestIndex = i;
        }
      }
    } else {
      // No saved branch GPS: start at the first booked located stop. The
      // unknown branch-to-stop leg stays null, rather than a fake zero distance.
      bestMetres = 0;
    }
    const next = remaining.splice(bestIndex, 1)[0]!;
    seq += 1;
    total += bestMetres;
    await db
      .update(runsheetItem)
      .set({ seq, legMetres: hasOrigin ? bestMetres : null })
      .where(eq(runsheetItem.id, next.id));
    ordered.push({ seq, awb: next.awb, legMetres: hasOrigin ? bestMetres : null, located: true });
    curLat = next.destLat!;
    curLng = next.destLng!;
  }

  for (const item of unlocated) {
    seq += 1;
    await db
      .update(runsheetItem)
      .set({ seq, legMetres: null })
      .where(eq(runsheetItem.id, item.id));
    ordered.push({ seq, awb: item.awb, legMetres: null, located: false });
  }

  const optimisationMethod = hub!.lat === null || hub!.lng === null
    ? "nearest_neighbour_js_unknown_origin"
    : "nearest_neighbour_js";
  const method = (sheet!.routeMethod?.startsWith("local_delivery") ? "local_delivery:" : "") + optimisationMethod;
  const updateResult = await db
    .update(runsheet)
    .set({
      routeMethod: method,
      routeDistanceMetres: total,
      optimisedAt: new Date(),
    })
    .where(eq(runsheet.id, sheet!.id));
  const updated = Array.isArray(updateResult)
    ? updateResult[0]
    : Number(updateResult?.affectedRows ?? 0) > 0
      ? (await getRunsheet(sheet!.id)) ?? undefined
      : undefined;

  return {
    runsheet: updated!,
    method,
    totalMetres: total,
    ordered,
    unlocated: unlocated.map((i) => i.awb),
  };
}

/** Persist rider ordering without changing parcel state or historical stops. */
export async function reorderRunsheet(
  input: { runsheetId: string; itemIds: string[] },
  actor: Principal,
) {
  const sheet = await getRunsheet(input.runsheetId);
  if (!sheet) errors.notFound(`Runsheet ${input.runsheetId}`);
  assertRunsheetVisible(sheet!, actor);
  if (actor.role !== "rider" || sheet!.riderId !== actor.userId) {
    errors.forbidden("Only the assigned rider may reorder this runsheet.");
  }
  if (sheet!.status !== "dispatched") {
    errors.conflict("Only a dispatched runsheet can be reordered.", { status: sheet!.status });
  }

  const pending = await db
    .select()
    .from(runsheetItem)
    .where(and(eq(runsheetItem.runsheetId, sheet!.id), eq(runsheetItem.state, "pending")));
  const expected = new Set(pending.map((item) => item.id));
  const requested = input.itemIds;
  if (
    new Set(requested).size !== requested.length ||
    requested.length !== expected.size ||
    requested.some((id) => !expected.has(id))
  ) {
    errors.conflict("The order is stale or incomplete. Refresh the runsheet and try again.", {
      expectedCount: expected.size,
      receivedCount: requested.length,
    });
  }

  await db.transaction(async (tx) => {
    for (const [index, itemId] of requested.entries()) {
      await tx
        .update(runsheetItem)
        .set({ seq: index + 1 })
        .where(
          and(
            eq(runsheetItem.id, itemId),
            eq(runsheetItem.runsheetId, sheet!.id),
            eq(runsheetItem.state, "pending"),
          ),
        );
    }
    await tx
      .update(runsheet)
      .set({ optimisedAt: new Date(), routeMethod: "rider_manual" })
      .where(eq(runsheet.id, sheet!.id));
  });

  return getRunsheetDetail(sheet!.id, actor);
}

// ---------------------------------------------------------------- dispatch

export interface DispatchReviewStop {
  awb: string;
  status: string;
  reason: string;
  correction: string;
}

export interface RunsheetDispatchReviewResult {
  runsheet: Pick<RunsheetRow, "id" | "code" | "riderName">;
  ready: { awb: string; status: string; codAmountCents: number; freightAmountCents: number }[];
  blocked: DispatchReviewStop[];
  dispatchBlock: { reason: string; correction: string } | null;
  cash: {
    codCents: number;
    deliveryCents: number;
    additionalCents: number;
    totalCents: number;
    counterDeliveryCents: number;
    counterAdditionalCents: number;
    paidAtCounterCents: number;
  };
}

/** Read-only preflight for branch, status, retry and rider dispatch gates. */
export async function reviewRunsheetDispatch(
  input: { runsheetId: string },
  actor: Principal,
): Promise<RunsheetDispatchReviewResult> {
  const sheet = await getRunsheet(input.runsheetId);
  if (!sheet) errors.notFound(`Runsheet ${input.runsheetId}`);
  assertRunsheetVisible(sheet!, actor);
  if (sheet!.status !== "draft") {
    errors.conflict(`Runsheet ${sheet!.code} is already ${sheet!.status}.`, {
      currentStatus: sheet!.status,
    });
  }

  const pending = await db
    .select()
    .from(runsheetItem)
    .where(and(eq(runsheetItem.runsheetId, sheet!.id), eq(runsheetItem.state, "pending")));
  const localApprovals = await db
    .select({ runsheetItemId: localDeliveryApproval.runsheetItemId, status: localDeliveryApproval.status })
    .from(localDeliveryApproval)
    .where(eq(localDeliveryApproval.runsheetId, sheet!.id));
  const approvalByItem = new Map(localApprovals.map((approval) => [approval.runsheetItemId, approval.status]));
  const ready: RunsheetDispatchReviewResult["ready"] = [];
  const blocked: DispatchReviewStop[] = [];
  let codCents = 0;
  let deliveryCents = 0;
  let additionalCents = 0;
  let counterDeliveryCents = 0;
  let counterAdditionalCents = 0;
  const localDelivery = sheet!.routeMethod?.startsWith("local_delivery") ?? false;

  for (const item of pending) {
    const approvalStatus = approvalByItem.get(item.id);
    if (approvalStatus && approvalStatus !== "approved") {
      blocked.push({
        awb: item.awb,
        status: "Local delivery approval pending",
        reason: approvalStatus === "rejected" ? "This rider-created local-delivery stop was rejected by the hub manager." : "This rider-created local-delivery stop is awaiting hub-manager approval.",
        correction: approvalStatus === "rejected" ? "Remove the rejected stop or create a new approved local-delivery booking." : "Approve the local-delivery stop in NOS before dispatching.",
      });
      continue;
    }
    const parcel = await getParcelByAwb(item.awb);
    if (!parcel) {
      blocked.push({
        awb: item.awb,
        status: "Missing",
        reason: "The parcel could not be found during the dispatch check.",
        correction: "Confirm the tracking number and remove or correct this stop before dispatching.",
      });
      continue;
    }

    const basic = runsheetReadiness({
      parcelStatus: parcel.status,
      parcelBranchId: parcel.branchId,
      runsheetBranchId: sheet!.branchId,
      localDelivery,
    });
    if (!basic.ready) {
      blocked.push({ awb: item.awb, status: parcel.status, reason: basic.reason!, correction: basic.correction! });
      continue;
    }

    const retryGate = await reattemptGate(parcel);
    const readiness = runsheetReadiness({
      parcelStatus: parcel.status,
      parcelBranchId: parcel.branchId,
      runsheetBranchId: sheet!.branchId,
      localDelivery,
      reattemptAllowed: retryGate.ok,
      reattemptReason: retryGate.ok ? undefined : retryGate.reason,
    });
    if (!readiness.ready) {
      blocked.push({ awb: item.awb, status: parcel.status, reason: readiness.reason!, correction: readiness.correction! });
      continue;
    }
    const charge = await chargeByParcel(parcel.id);
    const additionalChargeCents = Math.max(0, Number(charge?.additionalAmountCents ?? parcel.additionalAmountCents ?? 0));
    const freightCents = Math.max(0, Number(item.freightAmountCents || charge?.amountCents || 0));
    codCents += Math.max(0, Number(item.codAmountCents ?? 0));
    if (charge?.payer === "sender" || item.freightPayer === "sender") {
      counterDeliveryCents += Math.max(0, freightCents - additionalChargeCents);
      counterAdditionalCents += Math.min(additionalChargeCents, freightCents);
    } else {
      deliveryCents += Math.max(0, freightCents - additionalChargeCents);
      additionalCents += additionalChargeCents;
    }
    ready.push({
      awb: item.awb,
      status: parcel.status,
      codAmountCents: item.codAmountCents,
      freightAmountCents: item.freightAmountCents,
    });
  }

  let dispatchBlock: RunsheetDispatchReviewResult["dispatchBlock"] = null;
  if (ready.length > 0) {
    try {
      await assertDispatchAllowed(sheet!.riderId, sheet!.riderName);
    } catch (error) {
      dispatchBlock = {
        reason: error instanceof Error ? error.message : "This rider is not cleared for another dispatch.",
        correction: "Resolve the rider's outstanding run or delivery limit in Operations, then review this runsheet again.",
      };
    }
  }

  return {
    runsheet: { id: sheet!.id, code: sheet!.code, riderName: sheet!.riderName },
    ready,
    blocked,
    dispatchBlock,
    cash: {
      codCents,
      deliveryCents,
      additionalCents,
      totalCents: codCents + deliveryCents + additionalCents,
      counterDeliveryCents,
      counterAdditionalCents,
      paidAtCounterCents: counterDeliveryCents + counterAdditionalCents,
    },
  };
}

export interface DispatchResult {
  runsheet: RunsheetRow;
  movedOut: string[];
  rejected: DispatchReviewStop[];
  dispatchBlock: RunsheetDispatchReviewResult["dispatchBlock"];
  notificationWarnings: { awb: string; reason: string }[];
}

/**
 * Hand the run to the rider: every pending stop moves to OutForDelivery.
 *
 * OutForDelivery is an ops/transport/admin transition in §6's role table — a
 * rider does not put parcels on their own van, the hub does. The route is
 * optimised first if it has not been (or if stops changed since), because a
 * rider must never be handed an unordered list.
 */
export async function dispatchRunsheet(
  input: { runsheetId: string; notes?: string | null },
  actor: Principal,
): Promise<DispatchResult> {
  const review = await reviewRunsheetDispatch({ runsheetId: input.runsheetId }, actor);
  const sheet = await getRunsheet(input.runsheetId);
  if (!sheet) errors.notFound(`Runsheet ${input.runsheetId}`);

  const pending = await db
    .select()
    .from(runsheetItem)
    .where(and(eq(runsheetItem.runsheetId, sheet!.id), eq(runsheetItem.state, "pending")));
  if (pending.length === 0) {
    errors.badRequest(`Runsheet ${sheet!.code} has no stops to dispatch.`);
  }

  if (review.dispatchBlock) {
    return {
      runsheet: sheet!,
      movedOut: [],
      rejected: review.blocked,
      dispatchBlock: review.dispatchBlock,
      notificationWarnings: [],
    };
  }
  if (review.ready.length === 0) {
    return {
      runsheet: sheet!,
      movedOut: [],
      rejected: review.blocked,
      dispatchBlock: null,
      notificationWarnings: [],
    };
  }

  const readyAwbs = new Set(review.ready.map((stop) => stop.awb));
  const blockedItems = pending.filter((item) => !readyAwbs.has(item.awb));
  if (blockedItems.length > 0) {
    await db
      .update(runsheetItem)
      .set({ state: "removed" })
      .where(and(eq(runsheetItem.runsheetId, sheet!.id), inArray(runsheetItem.id, blockedItems.map((item) => item.id))));
  }

  const readyItems = pending.filter((item) => readyAwbs.has(item.awb));
  const optimizedByThisCall = !sheet!.optimisedAt;
  if (optimizedByThisCall) await optimiseRunsheet(sheet!.id, actor);

  const movedOut: string[] = [];
  const rejected: DispatchReviewStop[] = [...review.blocked];
  const notificationWarnings: DispatchResult["notificationWarnings"] = [];

  for (const item of readyItems) {
    let parcel: ParcelRow | null = null;
    try {
      parcel = await getParcelByAwb(item.awb);
      if (!parcel) {
        rejected.push({
          awb: item.awb,
          status: "Missing",
          reason: "The parcel could not be found during the final dispatch check.",
          correction: "Confirm the tracking number and correct this stop in Operations.",
        });
        continue;
      }
      const basic = runsheetReadiness({
        parcelStatus: parcel.status,
        parcelBranchId: parcel.branchId,
        runsheetBranchId: sheet!.branchId,
        localDelivery: sheet!.routeMethod?.startsWith("local_delivery") ?? false,
      });
      if (!basic.ready) {
        rejected.push({ awb: item.awb, status: parcel.status, reason: basic.reason!, correction: basic.correction! });
        continue;
      }
      const retryGate = await reattemptGate(parcel);
      const readiness = runsheetReadiness({
        parcelStatus: parcel.status,
        parcelBranchId: parcel.branchId,
        runsheetBranchId: sheet!.branchId,
        localDelivery: sheet!.routeMethod?.startsWith("local_delivery") ?? false,
        reattemptAllowed: retryGate.ok,
        reattemptReason: retryGate.ok ? undefined : retryGate.reason,
      });
      if (!readiness.ready) {
        rejected.push({ awb: item.awb, status: parcel.status, reason: readiness.reason!, correction: readiness.correction! });
        continue;
      }

      await transitionParcel(
        {
          awbOrId: item.awb,
          to: "OutForDelivery",
          notes: `Runsheet ${sheet!.code}, rider ${sheet!.riderName}. ${input.notes ?? ""}`.trim(),
        },
        actor,
      );
    } catch (err) {
      rejected.push({
        awb: item.awb,
        status: parcel?.status ?? "Unknown",
        reason: err instanceof Error ? err.message : "The final dispatch check failed.",
        correction: "Refresh the parcel and runsheet, correct the branch or status, then review the run again.",
      });
      continue;
    }

    movedOut.push(item.awb);
    try {
      await enqueue("notify.dispatch", {
        templateKey: "parcel.out_for_delivery",
        parcelId: parcel!.id,
        awb: item.awb,
        merchantId: parcel!.merchantId,
        toPhone: item.consigneePhone,
        vars: {
          awb: item.awb,
          consigneeName: item.consigneeName,
          riderName: sheet!.riderName,
          codLine: codLineFor(item.codAmountCents),
          codAmount: item.codAmountCents > 0 ? formatLkr(item.codAmountCents) : "",
          trackUrl: `natex.lk/track/${item.awb}`,
        },
      });
    } catch (err) {
      // A notification enqueue failure must not undo a successful parcel move.
      notificationWarnings.push({
        awb: item.awb,
        reason: err instanceof Error ? err.message : "The delivery notice could not be queued.",
      });
    }
  }

  if (movedOut.length === 0) {
    // A stale review should leave the draft and its stops available for a
    // correction, not discard them or strand the operator at a generic error.
    if (blockedItems.length > 0) {
      await db
        .update(runsheetItem)
        .set({ state: "pending" })
        .where(and(eq(runsheetItem.runsheetId, sheet!.id), inArray(runsheetItem.id, blockedItems.map((item) => item.id))));
    }
    if (optimizedByThisCall) {
      await db.update(runsheet).set({ optimisedAt: null, routeDistanceMetres: null }).where(eq(runsheet.id, sheet!.id));
    }
    const unchanged = await getRunsheet(sheet!.id);
    return {
      runsheet: unchanged ?? sheet!,
      movedOut,
      rejected,
      dispatchBlock: null,
      notificationWarnings,
    };
  }

  const rejectedAwbs = [...new Set(rejected.map((item) => item.awb))];
  if (rejectedAwbs.length > 0) {
    await db
      .update(runsheetItem)
      .set({ state: "removed" })
      .where(and(eq(runsheetItem.runsheetId, sheet!.id), inArray(runsheetItem.awb, rejectedAwbs)));
  }

  const removedCod = pending
    .filter((i) => rejectedAwbs.includes(i.awb))
    .reduce((n, i) => n + i.codAmountCents, 0);
  const removedFreight = pending
    .filter((i) => rejectedAwbs.includes(i.awb))
    .reduce((n, i) => n + i.freightAmountCents, 0);

  await db.update(runsheet)
    .set({
      status: "dispatched",
      dispatchedAt: new Date(),
      plannedCount: movedOut.length,
      codExpectedCents: Math.max(0, sheet!.codExpectedCents - removedCod),
      freightExpectedCents: Math.max(0, sheet!.freightExpectedCents - removedFreight),
    })
    .where(eq(runsheet.id, sheet!.id));
  const updated = (await getRunsheet(sheet!.id)) ?? undefined;

  return { runsheet: updated!, movedOut, rejected, dispatchBlock: null, notificationWarnings };
}

// -------------------------------------------------------------- delivery OTP

export interface OtpRequestResult {
  challengeId: string;
  sentTo: string;
  expiresInMinutes: number;
  smsState: string;
  resendCount: number;
  /** Dev-only, and only when no gateway is configured — flagged, never hidden. */
  devCode?: string;
}

/**
 * Send the consignee a delivery OTP.
 *
 * §9: "OTP is SMS-only. No WhatsApp OTP, no voice fallback. If no DLR arrives,
 * fall back to resend-and-expire." So this bypasses the notification ladder
 * entirely and goes straight through shared/sms.ts — there is deliberately no
 * OTP template row in the notifications module.
 *
 * The code is stored as an argon2id hash: an ops user reading the database must
 * not be able to complete a delivery on a rider's behalf.
 */
export async function requestDeliveryOtp(
  input: { awb: string; receiverPhone: string },
  actor: Principal,
): Promise<OtpRequestResult> {
  const p = await getParcelByAwb(input.awb);
  if (!p) errors.notFound(`Parcel ${input.awb}`);
  if (p!.status !== "OutForDelivery") {
    errors.conflict(`Parcel ${p!.awb} is ${p!.status}, not out for delivery.`, {
      currentStatus: p!.status,
    });
  }

  const phone = normaliseReceiverPhone(input.receiverPhone);
  if (!phone) errors.badRequest("Enter a valid Sri Lankan receiver mobile number.");
  const canonicalPhone = phone as string;
  const code = (100000 + (crypto.getRandomValues(new Uint32Array(1))[0]! % 900000)).toString();

  // A live challenge is superseded, not duplicated — resend-and-expire (§9).
  const [live] = await db
    .select()
    .from(deliveryOtp)
    .where(eq(deliveryOtp.parcelId, p!.id))
    .orderBy(desc(deliveryOtp.createdAt))
    .limit(1);
  const resendCount =
    live && !live.consumedAt && live.expiresAt.getTime() > Date.now() ? live.resendCount + 1 : 0;
  if (live && !live.consumedAt && live.expiresAt.getTime() > Date.now()) {
    await db.update(deliveryOtp).set({ expiresAt: new Date() }).where(eq(deliveryOtp.id, live.id));
  }

  const OTP_TTL_MINUTES = await settingValue(SETTING_KEYS.DELIVERY_OTP_TTL_MINUTES);
  const challengeId = prefixedId("dotp");
  const sms = await sendSms({
    to: canonicalPhone,
    purpose: "pod",
    body: `NatEx delivery verification code: ${code}. Share only with the courier at delivery. Valid ${OTP_TTL_MINUTES} minutes.`,
  });

  await db.insert(deliveryOtp).values({
    id: challengeId,
    parcelId: p!.id,
    awb: p!.awb,
    codeHash: await hashSecret(code),
    sentToPhone: canonicalPhone,
    smsLogId: sms.logId,
    resendCount,
    requestedById: actor.userId,
    expiresAt: new Date(Date.now() + OTP_TTL_MINUTES * 60_000),
  });

  const exposeCode = isDevelopment() && sms.state !== "sent";
  return {
    challengeId,
    sentTo: canonicalPhone,
    expiresInMinutes: OTP_TTL_MINUTES,
    smsState: sms.state,
    resendCount,
    ...(exposeCode ? { devCode: code } : {}),
  };
}

export async function verifyDeliveryOtp(
  input: { awb: string; receiverPhone: string; challengeId: string; code: string },
  _actor: Principal,
): Promise<{ verified: boolean; challengeId: string; attemptsLeft: number }> {
  const p = await getParcelByAwb(input.awb);
  if (!p) errors.notFound(`Parcel ${input.awb}`);

  const [challenge] = await db
    .select()
    .from(deliveryOtp)
    .where(eq(deliveryOtp.parcelId, p!.id))
    .orderBy(desc(deliveryOtp.createdAt))
    .limit(1);
  if (!challenge) errors.notFound(`Delivery OTP for ${p!.awb}`);
  const phone = normaliseReceiverPhone(input.receiverPhone);
  if (!phone) errors.badRequest("Enter a valid Sri Lankan receiver mobile number.");
  if (challenge!.id !== input.challengeId || challenge!.awb !== p!.awb) {
    errors.conflict("That delivery OTP is no longer active. Send a new code.");
  }
  if (normaliseReceiverPhone(challenge!.sentToPhone) !== phone) {
    errors.forbidden("The code was sent to a different receiver mobile number.");
  }
  if (challenge!.consumedAt) {
    errors.conflict("That code has already been used.", { challengeId: challenge!.id });
  }
  if (challenge!.expiresAt.getTime() <= Date.now()) {
    errors.conflict("That code has expired. Send a new one.", { challengeId: challenge!.id });
  }
  if (challenge!.attempts >= OTP_MAX_ATTEMPTS) {
    errors.forbidden("Too many wrong codes on this parcel. Send a new one.", {
      challengeId: challenge!.id,
    });
  }

  const ok = await verifySecret(input.code, challenge!.codeHash);
  const attempts = challenge!.attempts + 1;
  const verifiedAt = new Date();
  await db
    .update(deliveryOtp)
    .set({ attempts, verifiedAt: ok ? verifiedAt : null, consumedAt: ok ? verifiedAt : null })
    .where(and(eq(deliveryOtp.id, challenge!.id), isNull(deliveryOtp.consumedAt)));

  if (!ok) {
    errors.badRequest("Wrong code.", {
      challengeId: challenge!.id,
      attemptsLeft: Math.max(0, OTP_MAX_ATTEMPTS - attempts),
    });
  }
  return {
    verified: true,
    challengeId: challenge!.id,
    attemptsLeft: Math.max(0, OTP_MAX_ATTEMPTS - attempts),
  };
}

// ------------------------------------------------------------- the doorstep

export interface RecordDeliveryInput {
  awb: string;
  /** Who physically took it — may not be the consignee. */
  receivedByName: string;
  receivedByRelation?: "self" | "family" | "neighbour" | "security" | "reception" | "other" | null;
  /** Receiver identity details; the full NIC is never an API field. */
  receiverPhone: string;
  receiverNicLast4?: string | null;
  /** Optional legacy field; delivery OTP is no longer required as POD. */
  otpChallengeId?: string | null;
  /** Defaults to signature; signature is sufficient POD for Rider delivery. */
  method?: "otp" | "signature" | "photo" | null;
  signatureData?: string | null;
  photoUrl?: string | null;
  photoNote?: string | null;
  /** MONEY: integer cents. Must equal the amount owed, exactly (§1, §9). */
  codCollectedCents?: number | null;
  /** Separate customer courier freight, never COD. Exact due is required. */
  freightCollectedCents?: number | null;
  freightPaymentMethod?: "cash" | "bank_transfer" | "qr" | "card" | null;
  freightExternalReference?: string | null;
  notes?: string | null;
  lat?: number | null;
  lng?: number | null;
  /** Client-minted ULID so an offline replay dedupes (§7). */
  clientId?: string | null;
  clientTs?: Date | null;
  /** Internal-only authorization supplied by the NOS Console service. */
  manualConsole?: boolean;
}

export interface RecordDeliveryResult {
  parcel: ParcelRow;
  attempt: AttemptRow;
  podId: string;
  deduped: boolean;
  codCollectedCents: number;
  /** The COLLECT ledger entry this delivery posted (null when no cash, or on a replay). */
  codEntryId?: string | null;
  /** The rider's position against the §8 cash ceiling after this collection. */
  cashCeiling?: { liabilityCents: number; ceilingCents: number; blocked: boolean } | null;
  freightCollectedCents: number;
  freightEntryId?: string | null;
  freightReceiptCode?: string | null;
}

/** Close only a fully successful run; failed stops remain visibly partial for Ops. */
async function autoCloseFullyDeliveredRunsheet(executor: DbTransaction | typeof db, runsheetId: string): Promise<void> {
  const [sheet] = await executor
    .select()
    .from(runsheet)
    .where(eq(runsheet.id, runsheetId))
    .limit(1);
  if (!sheet || sheet.status !== "dispatched" || sheet.plannedCount < 1 || sheet.failedCount > 0) return;

  const [pending] = await executor
    .select({ value: count() })
    .from(runsheetItem)
    .where(and(eq(runsheetItem.runsheetId, runsheetId), eq(runsheetItem.state, "pending")));
  if ((pending?.value ?? 0) > 0 || sheet.deliveredCount < sheet.plannedCount) return;

  await executor
    .update(runsheet)
    .set({ status: "closed", closedAt: new Date() })
    .where(and(eq(runsheet.id, runsheetId), eq(runsheet.status, "dispatched")));
}

/** Close successful runs completed before the delivery hook was deployed. */
async function reconcileCompletedRunsheets(): Promise<void> {
  const candidates = await db.select({ id: runsheet.id }).from(runsheet).where(and(
    eq(runsheet.status, "dispatched"),
    gt(runsheet.plannedCount, 0),
    sql`${runsheet.failedCount} = 0`,
    sql`${runsheet.deliveredCount} >= ${runsheet.plannedCount}`,
  )).limit(100);
  for (const candidate of candidates) {
    await db.transaction((tx) => autoCloseFullyDeliveredRunsheet(tx, candidate.id));
  }
}

/**
 * Mark a parcel Delivered. The POD row is written FIRST, then the transition —
 * so a crash between the two leaves an orphan POD (harmless, visible) rather
 * than a Delivered parcel with no proof (a hole in the audit trail).
 *
 * Delivery rules enforced here, in order:
 *   - the parcel must be OutForDelivery
 *   - a receiver signature is sufficient POD; delivery OTP is not required
 *   - receiver NIC is optional and only its final four digits may be retained
 *   - COD must reconcile to the cent before the parcel changes hands
 */
export async function recordDelivery(
  input: RecordDeliveryInput,
  actor: Principal,
): Promise<RecordDeliveryResult> {
  const p = await getParcelByAwb(input.awb);
  if (!p) errors.notFound(`Parcel ${input.awb}`);
  const freightCharge = await chargeByParcel(p!.id);

  // §7 offline dedupe: the same client-minted id is never applied twice.
  if (input.clientId) {
    const [seen] = await db
      .select()
      .from(deliveryAttempt)
      .where(
        and(eq(deliveryAttempt.clientId, input.clientId), eq(deliveryAttempt.parcelId, p!.id)),
      )
      .limit(1);
    if (seen) {
      // A crash between the transition and the ledger write would otherwise
      // leave a Delivered COD parcel with no COLLECT forever, because every
      // retry lands here. The replay finishes the job; it never adds a second.
      if (p!.status === "Delivered" && p!.codAmountCents > 0 && !(await collectionForParcel(p!.id))) {
        await postCollection(p!, p!.codAmountCents, seen.riderId ?? actor.userId, input.clientId, actor);
      }
      const freightEntry = await entryByClientId(`delivery:${input.clientId}`);
      return {
        parcel: p!,
        attempt: seen,
        podId: seen.podId ?? "",
        deduped: true,
        codCollectedCents: p!.codAmountCents,
        freightCollectedCents: Math.max(0, freightEntry?.amountCents ?? 0),
        freightEntryId: freightEntry?.id ?? null,
        freightReceiptCode: freightEntry?.code ?? null,
      };
    }
  }

  if (p!.status !== "OutForDelivery") {
    errors.conflict(`Parcel ${p!.awb} is ${p!.status}, not out for delivery.`, {
      awb: p!.awb,
      currentStatus: p!.status,
    });
  }
  if (!input.receivedByName.trim()) {
    errors.badRequest("A delivery needs the name of the person who took the parcel.");
  }

  if (p!.merchantId === null && p!.codAmountCents > 0) {
    errors.conflict("A walk-in retail parcel cannot post COD to a merchant account.");
  }
  const receiverPhone = normaliseReceiverPhone(input.receiverPhone);
  if (!receiverPhone) errors.badRequest("Enter a valid Sri Lankan receiver mobile number.");
  // The NOS Console is an explicitly authorized desk-delivery workflow. It may
  // record a signature POD without a runsheet, but it still goes through this
  // function so COD, freight, attempt, POD and transition invariants remain in
  // force. No public route can set manualConsole.
  const riderSignatureOnly = actor.role === "rider" || input.manualConsole === true;
  if (
    (input.receiverNicLast4 != null && !/^\d{4}$/.test(input.receiverNicLast4)) ||
    (!riderSignatureOnly && !input.receiverNicLast4)
  ) {
    errors.badRequest(
      input.receiverNicLast4
        ? "Only the receiver NIC's last four digits may be recorded."
        : "The receiver NIC's last four digits are required for this desk-recorded delivery.",
    );
  }
  const receiverAudit = receiverPodAuditFields({
    receiverPhone: receiverPhone as string,
    receiverNicLast4: input.receiverNicLast4,
  });
  const merchant = p!.merchantId ? await getMerchant(p!.merchantId) : null;
  const policy = (merchant?.podPolicy ?? "signature") as "otp" | "signature" | "photo";
  const requiredMethod = requiredDeliveryProof(actor.role, policy);
  const method = riderSignatureOnly ? "signature" : (input.method ?? requiredMethod);
  if (!riderSignatureOnly && method !== requiredMethod) {
    errors.badRequest(
      `${merchant?.name ?? "This merchant"} requires ${requiredMethod} proof of delivery, not ${method}.`,
      { requiredMethod, suppliedMethod: method },
    );
  }
  let otpChallengeId: string | null = null;
  let otpVerified = false;
  if (!riderSignatureOnly) {
    const requestedChallengeId = input.otpChallengeId;
    if (!requestedChallengeId) {
      errors.badRequest(`${p!.awb} needs a verified delivery OTP before it can be marked delivered.`, {
        requiredMethod: "otp",
      });
    }
    const challengeId = requestedChallengeId as string;
    otpChallengeId = challengeId;
    const [challenge] = await db
      .select()
      .from(deliveryOtp)
      .where(and(
        eq(deliveryOtp.id, challengeId),
        eq(deliveryOtp.parcelId, p!.id),
        eq(deliveryOtp.awb, p!.awb),
      ))
      .limit(1);
    const otpIssue = deliveryOtpIssue(challenge, {
      awb: p!.awb,
      receiverPhone: receiverAudit.receiverPhone,
    });
    if (otpIssue) {
      const detail = otpIssue === "expired"
        ? `The verified OTP for ${p!.awb} has expired. Send and verify a new code.`
        : otpIssue === "binding"
          ? `The verified OTP must belong to ${p!.awb} and this receiver mobile number.`
          : `${p!.awb} needs a verified delivery OTP before it can be marked delivered.`;
      errors.badRequest(detail, { requiredMethod: "otp", otpIssue });
    }
    otpVerified = true;
  }
  if (method === "signature" && !input.signatureData?.trim()) {
    errors.badRequest(`${p!.awb} needs a captured signature.`, { requiredMethod: "signature" });
  }
  if (method === "photo" && !input.photoUrl?.trim()) {
    errors.badRequest(`${p!.awb} needs a doorstep photo.`, { requiredMethod: "photo" });
  }
  // Evidence must be an object this server issued an upload slot for, under
  // THIS parcel's prefix (delivery.podPhotoUpload). A pasted URL, or another
  // parcel's photo, is not proof of this doorstep.
  if (method === "photo" && !input.photoUrl!.trim().startsWith(`s3:pod/${p!.awb}/`)) {
    errors.badRequest(`${p!.awb}: the doorstep photo must be uploaded for this parcel.`, {
      requiredMethod: "photo",
    });
  }

  // §1: "money must reconcile to the cent". Integer cents, exact equality.
  const collected = input.codCollectedCents ?? 0;
  if (p!.codAmountCents > 0 && collected !== p!.codAmountCents) {
    errors.badRequest(
      `COD on ${p!.awb} is ${formatLkr(p!.codAmountCents)} — ${formatLkr(collected)} was entered. The amounts must match exactly.`,
      { owedCents: p!.codAmountCents, collectedCents: collected },
    );
  }
  if (p!.codAmountCents === 0 && collected !== 0) {
    errors.badRequest(`${p!.awb} is not a COD parcel; no cash should be collected.`, {
      collectedCents: collected,
    });
  }
  const freightCollected = input.freightCollectedCents ?? 0;
  if (!Number.isSafeInteger(freightCollected) || freightCollected < 0) {
    errors.badRequest("Customer freight must be a non-negative integer number of cents.");
  }
  if (freightCharge?.payer === "recipient") {
    if (freightCollected !== freightCharge.amountCents) {
      errors.badRequest(
        `Courier freight due is ${formatLkr(freightCharge.amountCents)} — ${formatLkr(freightCollected)} was entered. The amounts must match exactly.`,
        { owedCents: freightCharge.amountCents, collectedCents: freightCollected },
      );
    }
    if (!input.freightPaymentMethod) errors.badRequest("Choose how the recipient paid courier freight.");
    if (input.freightPaymentMethod !== "cash" && (input.freightExternalReference?.trim().length ?? 0) < 3) {
      errors.badRequest("Enter the bank, QR or card payment reference for courier freight.");
    }
  } else if (freightCollected !== 0 || input.freightPaymentMethod || input.freightExternalReference) {
    errors.badRequest("This parcel has no courier freight due from the recipient; do not collect extra money.");
  }
  // §7 "COD collected twice for one parcel → second entry rejected". Asked of
  // the cod module up front, so the refusal leaves no POD, attempt or
  // transition behind; the cod slug is what sync maps to `double_cod`.
  if (collected > 0) {
    const prior = await collectionForParcel(p!.id);
    if (prior) {
      fail(
        "CONFLICT",
        problem(
          "cod-already-collected",
          "COD already collected",
          409,
          `COD for ${p!.awb} is already recorded in the ledger (entry #${prior.seq}). A second collection cannot be posted.`,
          { awb: p!.awb, parcelId: p!.id, entryId: prior.id },
        ),
      );
    }
  }

  const [item] = await db
    .select()
    .from(runsheetItem)
    .where(and(eq(runsheetItem.parcelId, p!.id), eq(runsheetItem.state, "pending")))
    .orderBy(desc(runsheetItem.createdAt))
    .limit(1);

  const run = item ? await getRunsheet(item.runsheetId) : null;
  if (actor.role === "rider") {
    if (!item || !run) errors.forbidden("A Rider may deliver only a stop assigned on their dispatched runsheet.");
    if (run!.riderId !== actor.userId || run!.status !== "dispatched") {
      errors.forbidden("This delivery is not on your active dispatched runsheet.");
    }
  }
  if (item && (!run || run.status !== "dispatched")) {
    errors.conflict("The runsheet for this stop is not dispatched; delivery cannot be recorded.");
  }
  if (item && run!.branchId !== p!.branchId) {
    errors.forbidden("This stop's runsheet branch does not match the parcel's accountable branch.");
  }

  const podId = prefixedId("pod");
  const attemptNo = p!.deliveryAttempts + 1;
  let attempt: AttemptRow | undefined;
  const freightCollection: { entry: Awaited<ReturnType<typeof recordDeliveryFreightInTransaction>> } = { entry: null };
  // Status/event, proof, attempt, recipient freight and the rider-run tally are
  // committed together. A failed payment or custody check leaves none of them.
  const moved = await transitionParcel(
    {
      awbOrId: p!.awb,
      to: "Delivered",
      lat: input.lat,
      lng: input.lng,
      notes: `POD ${method}, received by ${input.receivedByName.trim()}${
        collected > 0 ? `, COD ${formatLkr(collected)} collected` : ""
      }.`,
      clientId: input.clientId,
    },
    actor,
      { podId },
      async (tx) => {
      await tx.insert(deliveryPod).values({
        id: podId,
        parcelId: p!.id,
        awb: p!.awb,
        method,
        receivedByName: input.receivedByName.trim(),
        receiverPhone: receiverAudit.receiverPhone,
        receiverNicLast4: receiverAudit.receiverNicLast4,
        receivedByRelation: input.receivedByRelation ?? "self",
        otpVerified,
        otpChallengeId,
        signatureData: input.signatureData ?? null,
        photoUrl: input.photoUrl ?? null,
        photoNote: input.photoNote ?? null,
        capturedById: actor.userId,
        capturedByName: actor.name,
        deviceId: actor.deviceId ?? null,
        lat: input.lat ?? null,
        lng: input.lng ?? null,
        clientId: input.clientId ?? null,
        ts: new Date(),
      });
      const attemptId = prefixedId("att");
      await tx.insert(deliveryAttempt).values({
        id: attemptId,
        parcelId: p!.id,
        awb: p!.awb,
        runsheetId: item?.runsheetId ?? null,
        runsheetItemId: item?.id ?? null,
        attemptNo,
        outcome: "delivered",
        notes: input.notes ?? null,
        podId,
        riderId: actor.userId,
        riderName: actor.name,
        deviceId: actor.deviceId ?? null,
        lat: input.lat ?? null,
        lng: input.lng ?? null,
        clientId: input.clientId ?? null,
        clientTs: input.clientTs ?? null,
        ts: new Date(),
      });
      [attempt] = await tx.select().from(deliveryAttempt).where(eq(deliveryAttempt.id, attemptId)).limit(1);
      if (freightCharge) {
        freightCollection.entry = await recordDeliveryFreightInTransaction(tx, freightCharge, {
          amountCents: freightCollected,
          paymentMethod: input.freightPaymentMethod,
          externalReference: input.freightExternalReference,
          clientId: input.clientId,
          runsheetId: item?.runsheetId,
        }, actor);
      }
      if (item) {
        const itemUpdateResult = await tx.update(runsheetItem)
          .set({ state: "delivered", attemptNo, settledAt: new Date(), clientId: input.clientId ?? null })
          .where(and(eq(runsheetItem.id, item.id), eq(runsheetItem.state, "pending")));
        const updatedItem = Array.isArray(itemUpdateResult)
          ? itemUpdateResult[0]
          : Number(itemUpdateResult?.affectedRows ?? 0) > 0
            ? (await tx.select().from(runsheetItem).where(eq(runsheetItem.id, item.id)).limit(1))[0]
            : undefined;
        if (!updatedItem) errors.conflict("This runsheet stop is no longer pending.");
        const [sheet] = await tx.select().from(runsheet).where(eq(runsheet.id, item.runsheetId)).limit(1);
        if (!sheet || sheet.status !== "dispatched") errors.conflict("The runsheet is no longer dispatched.");
        await tx.update(runsheet).set({
          deliveredCount: sheet!.deliveredCount + 1,
          codCollectedCents: sheet!.codCollectedCents + collected,
          freightCollectedCents: sheet!.freightCollectedCents + (freightCollection.entry?.amountCents ?? 0),
        }).where(eq(runsheet.id, sheet!.id));
        await autoCloseFullyDeliveredRunsheet(tx, sheet!.id);
      }
    },
  );

  // §8 checkpoint 1 — the cash is now the rider's liability. Written after the
  // transition (a refused transition must not leave money on the rider) and
  // after the runsheet tally, so a reader that sees the parcel Delivered sees
  // the run's cash with it. If this post fails, the parcel and run are already
  // settled and the deduped replay below repairs the missing COLLECT.
  const ledger = collected > 0 ? await postCollection(p!, collected, actor.userId, input.clientId, actor) : null;

  // A delivered parcel has no outstanding question for the merchant.
  await resolveNdrForParcel(p!.id, actor, "Delivered on a later attempt");
  await db.update(deliveryRetryCase).set({
    state: "resolved",
    resolvedAt: new Date(),
    updatedAt: new Date(),
  }).where(and(
    eq(deliveryRetryCase.parcelId, p!.id),
    inArray(deliveryRetryCase.state, ["open", "out_for_delivery", "escalating", "escalated"]),
  ));

  await enqueue("notify.dispatch", {
    templateKey: "parcel.delivered",
    parcelId: p!.id,
    awb: p!.awb,
    merchantId: p!.merchantId,
    toPhone: p!.consigneePhone,
    vars: {
      awb: p!.awb,
      consigneeName: p!.consigneeName,
      receivedBy: input.receivedByName.trim(),
      date: formatLkDate(colomboToday()),
      codAmount: collected > 0 ? formatLkr(collected) : "",
    },
  });

  return {
    parcel: moved.parcel,
    attempt: attempt!,
    podId,
    deduped: false,
    codCollectedCents: collected,
    codEntryId: ledger?.entry.id ?? null,
    cashCeiling: ledger?.ceiling ?? null,
    freightCollectedCents: freightCollection.entry?.amountCents ?? 0,
    freightEntryId: freightCollection.entry?.id ?? null,
    freightReceiptCode: freightCollection.entry?.code ?? null,
  };
}

/**
 * The delivery → ledger hand-off. Through the cod module's own checkpoint
 * function (§4: delivery never touches `cod_entry`). The branch is the one
 * accountable for the parcel at the doorstep — the delivering hub.
 */
async function postCollection(
  p: ParcelRow,
  amountCents: number,
  riderId: string,
  clientId: string | null | undefined,
  actor: Principal,
) {
  const merchantId = p.merchantId ?? errors.conflict("Retail counter parcels cannot post collections to the merchant COD ledger.");
  return recordCollection({
    parcelId: p.id,
    awb: p.awb,
    merchantId,
    riderId,
    branchId: p.branchId,
    amountCents,
    expectedCents: p.codAmountCents,
    mode: "cash",
    clientId: clientId ? `dlv:${clientId}` : null,
    actor,
  });
}

export interface RecordFailureInput {
  awb: string;
  reasonCode: string;
  notes?: string | null;
  lat?: number | null;
  lng?: number | null;
  clientId?: string | null;
  clientTs?: Date | null;
}

export interface RecordFailureResult {
  parcel: ParcelRow;
  attempt: AttemptRow;
  reason: ReasonCodeRow;
  attemptsUsed: number;
  attemptsAllowed: number;
  /** True when this failure burned one of the three attempts. */
  countedAsAttempt: boolean;
  ndrId: string | null;
  /** Set when the parcel was turned back — automatically or by the reason code. */
  rtoId: string | null;
  /** Present only while a safe Rider failure is inside its 72-hour retry window. */
  retryUntil: Date | null;
  deduped: boolean;
}

/**
 * Record a failed doorstep attempt and decide what happens next.
 *
 * The decision tree, straight from §6 and the reason code's flags:
 *
 *   reason.countsAsAttempt  → the parcel's attempt counter moves (a flood does
 *                             not cost the consignee an attempt)
 *   reason.triggersRto      → straight back, no NDR wait (a refusal is final)
 *   attempts >= 3           → automatic RTOInitiated, commanded by the system
 *                             principal because a rider may not raise an RTO
 *   otherwise               → the NDR queue, with a 24h SLA clock, and the
 *                             merchant is asked what to do
 */
export async function recordFailure(
  input: RecordFailureInput,
  actor: Principal,
): Promise<RecordFailureResult> {
  const p = await getParcelByAwb(input.awb);
  if (!p) errors.notFound(`Parcel ${input.awb}`);

  if (input.clientId) {
    const [seen] = await db
      .select()
      .from(deliveryAttempt)
      .where(and(
        eq(deliveryAttempt.clientId, input.clientId),
        eq(deliveryAttempt.parcelId, p!.id),
      ))
      .limit(1);
    if (seen) {
      const reason = await requireReasonCode(seen.reasonCode ?? input.reasonCode);
      const live = await liveNdrForParcel(p!.id);
      const [retryCase] = await db.select().from(deliveryRetryCase)
        .where(and(eq(deliveryRetryCase.parcelId, p!.id), eq(deliveryRetryCase.state, "open"))).limit(1);
      return {
        parcel: p!,
        attempt: seen,
        reason,
        attemptsUsed: p!.deliveryAttempts,
        attemptsAllowed: MAX_DELIVERY_ATTEMPTS,
        countedAsAttempt: reason.countsAsAttempt,
        ndrId: live?.id ?? null,
        rtoId: null,
        retryUntil: retryCase?.expiresAt ?? null,
        deduped: true,
      };
    }
  }

  if (p!.status !== "OutForDelivery") {
    errors.conflict(`Parcel ${p!.awb} is ${p!.status}, not out for delivery.`, {
      awb: p!.awb,
      currentStatus: p!.status,
    });
  }

  const reason = await requireReasonCode(input.reasonCode);
  const [item] = await db
    .select()
    .from(runsheetItem)
    .where(and(eq(runsheetItem.parcelId, p!.id), eq(runsheetItem.state, "pending")))
    .orderBy(desc(runsheetItem.createdAt))
    .limit(1);
  const failureRun = item ? await getRunsheet(item.runsheetId) : null;
  const isRiderAttempt = actor.roles.includes("rider") && failureRun?.riderId === actor.userId;
  if (actor.role === "rider" || isRiderAttempt) {
    if (!item || !failureRun) errors.forbidden("A Rider may record a failure only for a stop on their dispatched runsheet.");
    if (failureRun!.riderId !== actor.userId || failureRun!.status !== "dispatched") {
      errors.forbidden("This failed attempt is not on your active dispatched runsheet.");
    }
    if (failureRun!.branchId !== p!.branchId) errors.forbidden("This stop belongs to another branch.");
  }
  const hasDispatchedRun = Boolean(
    item && failureRun?.status === "dispatched" && failureRun.branchId === p!.branchId,
  );

  const now = new Date();
  const attemptNo = reason.countsAsAttempt ? p!.deliveryAttempts + 1 : p!.deliveryAttempts;
  const attemptsUsed = reason.countsAsAttempt ? p!.deliveryAttempts + 1 : p!.deliveryAttempts;
  const exhausted = shouldAutoRto(attemptsUsed);
  const existingNdr = await liveNdrForParcel(p!.id);
  const [existingCase] = await db.select().from(deliveryRetryCase)
    .where(eq(deliveryRetryCase.parcelId, p!.id)).limit(1);
  const canStartRetryWindow = Boolean(
    isRiderAttempt && hasDispatchedRun && reason.allowsReattempt && !reason.triggersRto &&
    !exhausted && !existingNdr &&
    (!existingCase || (existingCase.state === "open" && existingCase.expiresAt.getTime() > now.getTime())),
  );

  const attemptId = prefixedId("att");
  const retryCaseId = existingCase?.id ?? prefixedId("retry");
  let attempt: AttemptRow | undefined;
  let activeRetryCaseId: string | null = null;
  let deferNdr = false;
  let retryUntil: Date | null = null;

  const moved = await transitionParcel(
    {
      awbOrId: p!.awb,
      to: "DeliveryAttempted",
      lat: input.lat,
      lng: input.lng,
      notes: `Attempt ${attemptNo}/${MAX_DELIVERY_ATTEMPTS} failed: ${reason.label}.${
        reason.countsAsAttempt ? "" : " Not counted — NatEx-side failure."
      } ${input.notes ?? ""}`.trim(),
      clientId: input.clientId,
    },
    actor,
    {},
    async (tx, before) => {
      if (before.deliveryAttempts !== p!.deliveryAttempts) {
        errors.conflict(`Parcel ${p!.awb} attempt count changed concurrently. Refresh and record the outcome again.`);
      }

      let currentItem: typeof runsheetItem.$inferSelect | undefined;
      let currentRun: typeof runsheet.$inferSelect | undefined;
      if (item) {
        [currentItem] = await tx.select().from(runsheetItem)
          .where(eq(runsheetItem.id, item.id)).limit(1);
        [currentRun] = await tx.select().from(runsheet)
          .where(eq(runsheet.id, item.runsheetId)).limit(1);
        if (!currentItem || currentItem.state !== "pending" || !currentRun || currentRun.status !== "dispatched") {
          errors.conflict("The assigned delivery stop changed before the failure could be recorded. Refresh the run.");
        }
        if (currentRun.branchId !== before.branchId || currentItem.parcelId !== before.id) {
          errors.forbidden("This stop does not match the parcel's accountable dispatched run.");
        }
        if ((actor.role === "rider" || isRiderAttempt) && currentRun.riderId !== actor.userId) {
          errors.forbidden("This failed attempt is not on your active dispatched runsheet.");
        }
      }

      await tx.insert(deliveryAttempt).values({
        id: attemptId,
        parcelId: p!.id,
        awb: p!.awb,
        runsheetId: item?.runsheetId ?? null,
        runsheetItemId: item?.id ?? null,
        attemptNo,
        outcome: "failed",
        reasonCode: reason.code,
        reasonLabel: reason.label,
        notes: input.notes ?? null,
        riderId: actor.userId,
        riderName: actor.name,
        deviceId: actor.deviceId ?? null,
        lat: input.lat ?? null,
        lng: input.lng ?? null,
        clientId: input.clientId ?? null,
        clientTs: input.clientTs ?? null,
        ts: now,
      });
      [attempt] = await tx.select().from(deliveryAttempt).where(eq(deliveryAttempt.id, attemptId)).limit(1);

      if (reason.countsAsAttempt) await incrementDeliveryAttempts(p!.id, tx);

      if (currentItem && currentRun) {
        const settleResult = await tx.update(runsheetItem).set({
          state: "failed",
          attemptNo,
          settledAt: now,
        }).where(and(eq(runsheetItem.id, currentItem.id), eq(runsheetItem.state, "pending")));
        const settled = Array.isArray(settleResult)
          ? settleResult[0]
          : Number(settleResult?.affectedRows ?? 0) > 0
            ? (await tx.select({ id: runsheetItem.id }).from(runsheetItem).where(eq(runsheetItem.id, currentItem.id)).limit(1))[0]
            : undefined;
        if (!settled) errors.conflict("The delivery stop was already settled. Refresh the run.");

        const runUpdateResult = await tx.update(runsheet).set({
          failedCount: currentRun.failedCount + 1,
          codExpectedCents: Math.max(0, currentRun.codExpectedCents - currentItem.codAmountCents),
          freightExpectedCents: Math.max(0, currentRun.freightExpectedCents - currentItem.freightAmountCents),
        }).where(and(eq(runsheet.id, currentRun.id), eq(runsheet.status, "dispatched")));
        const updatedRun = Array.isArray(runUpdateResult)
          ? runUpdateResult[0]
          : Number(runUpdateResult?.affectedRows ?? 0) > 0
            ? (await tx.select({ id: runsheet.id }).from(runsheet).where(eq(runsheet.id, currentRun.id)).limit(1))[0]
            : undefined;
        if (!updatedRun) errors.conflict("The dispatched runsheet changed before the failure was recorded.");
      }

      const [currentCase] = await tx.select().from(deliveryRetryCase)
        .where(eq(deliveryRetryCase.parcelId, p!.id)).limit(1);
      if (canStartRetryWindow && !currentCase) {
        retryUntil = retryDeadline(now);
        await tx.insert(deliveryRetryCase).values({
          id: retryCaseId,
          parcelId: p!.id,
          awb: p!.awb,
          firstAttemptId: attemptId,
          latestAttemptId: attemptId,
          activeRiderId: currentRun?.riderId ?? actor.userId,
          runsheetId: item!.runsheetId,
          runsheetItemId: item!.id,
          lastReasonCode: reason.code,
          lastReasonLabel: reason.label,
          reasonAllowsReattempt: reason.allowsReattempt,
          reasonTriggersRto: reason.triggersRto,
          reasonNotifyConsignee: reason.notifyConsignee,
          state: "open",
          firstFailureAt: now,
          expiresAt: retryUntil,
          createdAt: now,
          updatedAt: now,
        });
        activeRetryCaseId = retryCaseId;
        deferNdr = true;
      } else if (canStartRetryWindow && currentCase?.state === "open" && currentCase.expiresAt.getTime() > now.getTime()) {
        retryUntil = currentCase.expiresAt;
        const retryUpdateResult = await tx.update(deliveryRetryCase).set({
          latestAttemptId: attemptId,
          activeRiderId: currentRun?.riderId ?? actor.userId,
          runsheetId: item!.runsheetId,
          runsheetItemId: item!.id,
          lastReasonCode: reason.code,
          lastReasonLabel: reason.label,
          reasonAllowsReattempt: reason.allowsReattempt,
          reasonTriggersRto: reason.triggersRto,
          reasonNotifyConsignee: reason.notifyConsignee,
          updatedAt: now,
        }).where(and(
          eq(deliveryRetryCase.id, currentCase.id),
          eq(deliveryRetryCase.state, "open"),
          gt(deliveryRetryCase.expiresAt, now),
        ));
        const updatedCase = Array.isArray(retryUpdateResult)
          ? retryUpdateResult[0]
          : Number(retryUpdateResult?.affectedRows ?? 0) > 0
            ? (await tx.select({ id: deliveryRetryCase.id }).from(deliveryRetryCase).where(eq(deliveryRetryCase.id, currentCase.id)).limit(1))[0]
            : undefined;
        if (!updatedCase) errors.conflict("The retry window changed before this failure was recorded. Refresh and try again.");
        activeRetryCaseId = currentCase.id;
        deferNdr = true;
      } else {
        if (currentCase && !["resolved", "rto"].includes(currentCase.state)) {
          await tx.update(deliveryRetryCase).set({
            state: "escalating",
            escalatingAt: now,
            latestAttemptId: attemptId,
            activeRiderId: currentRun?.riderId ?? currentCase.activeRiderId,
            runsheetId: item?.runsheetId ?? currentCase.runsheetId,
            runsheetItemId: item?.id ?? currentCase.runsheetItemId,
            lastReasonCode: reason.code,
            lastReasonLabel: reason.label,
            reasonAllowsReattempt: reason.allowsReattempt,
            reasonTriggersRto: reason.triggersRto,
            reasonNotifyConsignee: reason.notifyConsignee,
            updatedAt: now,
          }).where(eq(deliveryRetryCase.id, currentCase.id));
          activeRetryCaseId = currentCase.id;
        } else if (!currentCase) {
          await tx.insert(deliveryRetryCase).values({
            id: retryCaseId,
            parcelId: p!.id,
            awb: p!.awb,
            firstAttemptId: attemptId,
            latestAttemptId: attemptId,
            activeRiderId: currentRun?.riderId ?? null,
            runsheetId: item?.runsheetId ?? null,
            runsheetItemId: item?.id ?? null,
            lastReasonCode: reason.code,
            lastReasonLabel: reason.label,
            reasonAllowsReattempt: reason.allowsReattempt,
            reasonTriggersRto: reason.triggersRto,
            reasonNotifyConsignee: reason.notifyConsignee,
            state: "escalating",
            firstFailureAt: now,
            expiresAt: retryDeadline(now),
            escalatingAt: now,
            createdAt: now,
            updatedAt: now,
          });
          activeRetryCaseId = retryCaseId;
        }
      }
    },
  );
  if (!attempt) {
    errors.conflict(`A status event already exists for ${p!.awb}; refresh the parcel before recording another failure.`);
  }

  const parcelAfterFailure = (await getParcelById(p!.id)) ?? moved.parcel;
  let ndrRow: NdrRow | null = null;
  let isNew = false;
  if (!deferNdr) {
    const ndrResult = await openOrUpdateNdr({ parcel: parcelAfterFailure, reason, attempts: attemptsUsed, actor });
    ndrRow = ndrResult.ndr;
    isNew = ndrResult.isNew;
    if (activeRetryCaseId && !reason.triggersRto && !exhausted) {
      await db.update(deliveryRetryCase).set({
        state: "escalated",
        escalatingAt: null,
        escalatedAt: now,
        updatedAt: now,
      }).where(eq(deliveryRetryCase.id, activeRetryCaseId));
    }
  }

  let rtoId: string | null = null;
  let parcelAfter = parcelAfterFailure;
  if (reason.triggersRto || exhausted) {
    const why = exhausted
      ? `All ${MAX_DELIVERY_ATTEMPTS} attempts used. Last failure: ${reason.label}.`
      : reason.label;
    const result = exhausted
      ? await autoRto(parcelAfterFailure, why)
      : await reasonRto(parcelAfterFailure, why, actor);
    rtoId = result.rto.id;
    parcelAfter = result.parcel;
    if (activeRetryCaseId) {
      await db.update(deliveryRetryCase).set({ state: "rto", resolvedAt: new Date(), escalatingAt: null, updatedAt: new Date() })
        .where(eq(deliveryRetryCase.id, activeRetryCaseId));
    }
  } else if (reason.notifyConsignee) {
    const [noticeMerchant, branch, retailCharge] = await Promise.all([
      p!.merchantId ? getMerchant(p!.merchantId) : Promise.resolve(null),
      getBranch(p!.branchId),
      chargeByParcel(p!.id),
    ]);
    const merchantName = noticeMerchant?.name?.trim() || retailCharge?.senderName?.trim() || "the sender";
    const hubPhone = branch?.phone?.trim() ? normaliseLkPhone(branch.phone) : NATEX_HOTLINE_NUMBER;
    await enqueue("notify.dispatch", {
      templateKey: "parcel.delivery_failed",
      parcelId: p!.id,
      awb: p!.awb,
      merchantId: p!.merchantId,
      toPhone: p!.consigneePhone,
      vars: {
        awb: p!.awb,
        consigneeName: p!.consigneeName,
        merchantName,
        hubPhone,
        attemptNo: attemptsUsed,
        reason: reason.label,
        trackUrl: `natex.lk/track/${p!.awb}`,
      },
    });
  }

  if (!deferNdr && isNew && ndrRow) {
    const merchant = p!.merchantId ? await getMerchant(p!.merchantId) : null;
    await enqueue("notify.dispatch", {
      templateKey: "ndr.raised",
      parcelId: p!.id,
      awb: p!.awb,
      merchantId: p!.merchantId,
      toPhone: merchant?.contactPhone ?? null,
      vars: {
        awb: p!.awb,
        consigneeName: p!.consigneeName,
        reason: reason.label,
        attemptNo: attemptsUsed,
        slaDue: ndrRow.slaDueAt ? formatLkDate(colomboToday(ndrRow.slaDueAt)) : "tomorrow",
      },
    });
  }

  return {
    parcel: parcelAfter,
    attempt: attempt!,
    reason,
    attemptsUsed,
    attemptsAllowed: MAX_DELIVERY_ATTEMPTS,
    countedAsAttempt: reason.countsAsAttempt,
    ndrId: ndrRow?.id ?? null,
    rtoId,
    retryUntil,
    deduped: false,
  };
}

/**
 * Raise NDR after a retry window expires. The claim state is recoverable after
 * a crash: an `escalating` row older than five minutes is retried. A parcel
 * already out with a Rider is left on that run; if it fails after the deadline,
 * recordFailure escalates it immediately.
 */
export async function processExpiredRiderRetryCases(limit = 25): Promise<number> {
  const now = new Date();
  const staleClaimBefore = new Date(now.getTime() - 5 * 60 * 1000);
  const dueCondition = or(
    and(eq(deliveryRetryCase.state, "open"), lte(deliveryRetryCase.expiresAt, now)),
    and(eq(deliveryRetryCase.state, "escalating"), lte(deliveryRetryCase.escalatingAt, staleClaimBefore)),
  );
  const due = await db.select().from(deliveryRetryCase).where(dueCondition)
    .orderBy(asc(deliveryRetryCase.expiresAt)).limit(Math.min(Math.max(limit, 1), 100));

  let completed = 0;
  for (const candidate of due) {
    const claimResult = await db.update(deliveryRetryCase).set({
      state: "escalating",
      escalatingAt: now,
      updatedAt: now,
    }).where(and(
      eq(deliveryRetryCase.id, candidate.id),
      dueCondition,
    ));
    const claimed = Array.isArray(claimResult)
      ? claimResult[0]
      : Number(claimResult?.affectedRows ?? 0) > 0
        ? (await db.select().from(deliveryRetryCase).where(eq(deliveryRetryCase.id, candidate.id)).limit(1))[0]
        : undefined;
    if (!claimed) continue;

    try {
      const parcel = await getParcelById(claimed.parcelId);
      if (!parcel || parcel.status === "Delivered") {
        await db.update(deliveryRetryCase).set({ state: "resolved", resolvedAt: now, updatedAt: now })
          .where(eq(deliveryRetryCase.id, claimed.id));
        completed += 1;
        continue;
      }
      if (["RTOInitiated", "ReturnedToMerchant", "RTODelivered"].includes(parcel.status)) {
        await db.update(deliveryRetryCase).set({ state: "rto", resolvedAt: now, updatedAt: now })
          .where(eq(deliveryRetryCase.id, claimed.id));
        completed += 1;
        continue;
      }
      if (parcel.status === "OutForDelivery") {
        await db.update(deliveryRetryCase).set({ state: "out_for_delivery", escalatingAt: null, updatedAt: now })
          .where(eq(deliveryRetryCase.id, claimed.id));
        continue;
      }

      const reason = { code: claimed.lastReasonCode, label: claimed.lastReasonLabel };
      const systemActor: Principal = {
        userId: "system:retry-window",
        name: "NatEx system (72-hour retry window expired)",
        role: "ops",
        roles: ["ops"],
        branchId: parcel.branchId,
        merchantId: null,
      };
      if (claimed.reasonTriggersRto || shouldAutoRto(parcel.deliveryAttempts)) {
        const why = shouldAutoRto(parcel.deliveryAttempts)
          ? `All ${MAX_DELIVERY_ATTEMPTS} attempts used. Last failure: ${claimed.lastReasonLabel}.`
          : claimed.lastReasonLabel;
        if (claimed.reasonTriggersRto) await reasonRto(parcel, why, systemActor);
        else await autoRto(parcel, why);
        await db.update(deliveryRetryCase).set({
          state: "rto",
          resolvedAt: now,
          escalatingAt: null,
          updatedAt: now,
        }).where(eq(deliveryRetryCase.id, claimed.id));
        completed += 1;
        continue;
      }
      const { ndr: ndrRow, isNew } = await openOrUpdateNdr({
        parcel,
        reason,
        attempts: parcel.deliveryAttempts,
        actor: systemActor,
      });
      if (isNew && claimed.reasonNotifyConsignee) {
        const [noticeMerchant, branch, retailCharge] = await Promise.all([
          parcel.merchantId ? getMerchant(parcel.merchantId) : Promise.resolve(null),
          getBranch(parcel.branchId),
          chargeByParcel(parcel.id),
        ]);
        const merchantName = noticeMerchant?.name?.trim() || retailCharge?.senderName?.trim() || "the sender";
        const hubPhone = branch?.phone?.trim() ? normaliseLkPhone(branch.phone) : NATEX_HOTLINE_NUMBER;
        await enqueue("notify.dispatch", {
          templateKey: "parcel.delivery_failed",
          parcelId: parcel.id,
          awb: parcel.awb,
          merchantId: parcel.merchantId,
          toPhone: parcel.consigneePhone,
          vars: {
            awb: parcel.awb,
            consigneeName: parcel.consigneeName,
            merchantName,
            hubPhone,
            attemptNo: parcel.deliveryAttempts,
            reason: claimed.lastReasonLabel,
          },
        });
      }
      if (isNew) {
        const merchant = parcel.merchantId ? await getMerchant(parcel.merchantId) : null;
        await enqueue("notify.dispatch", {
          templateKey: "ndr.raised",
          parcelId: parcel.id,
          awb: parcel.awb,
          merchantId: parcel.merchantId,
          toPhone: merchant?.contactPhone ?? null,
          vars: {
            awb: parcel.awb,
            consigneeName: parcel.consigneeName,
            reason: claimed.lastReasonLabel,
            attemptNo: parcel.deliveryAttempts,
            slaDue: ndrRow.slaDueAt ? formatLkDate(colomboToday(ndrRow.slaDueAt)) : "tomorrow",
          },
        });
      }
      await db.update(deliveryRetryCase).set({
        state: "escalated",
        escalatingAt: null,
        escalatedAt: now,
        updatedAt: now,
      }).where(eq(deliveryRetryCase.id, claimed.id));
      completed += 1;
    } catch (error) {
      await db.update(deliveryRetryCase).set({ state: "open", escalatingAt: null, updatedAt: now })
        .where(eq(deliveryRetryCase.id, claimed.id));
      console.warn(`[delivery] retry-window escalation failed for ${claimed.awb}:`, error);
    }
  }
  return completed;
}

// ---------------------------------------------------------- cancel a draft

/**
 * Abandon a run that never left the hub.
 *
 * A draft moves no parcel (dispatch is the only step that transitions stops to
 * OutForDelivery), so cancelling one is a bookkeeping act: every pending stop
 * is marked removed — never deleted, it is still part of the custody story —
 * and the run becomes `cancelled`, which frees the rider for a new run that
 * day (the one-live-run rule counts draft and dispatched only). Without this a
 * dispatch that failed halfway left the rider locked out until midnight.
 *
 * A dispatched run is refused: parcels are on the van, and the only way off it
 * is an outcome per stop or a forced close.
 */
export async function cancelRunsheet(
  input: { runsheetId: string; reason: string },
  actor: Principal,
): Promise<{ runsheet: RunsheetRow; released: string[] }> {
  const sheet = await getRunsheet(input.runsheetId);
  if (!sheet) errors.notFound(`Runsheet ${input.runsheetId}`);
  assertRunsheetVisible(sheet!, actor);
  if (sheet!.status !== "draft") {
    errors.conflict(
      `Runsheet ${sheet!.code} is ${sheet!.status}; only a draft can be cancelled.${
        sheet!.status === "dispatched" ? " Record an outcome for each stop, or close the run." : ""
      }`,
      { currentStatus: sheet!.status },
    );
  }

  const pending = await db
    .select({ id: runsheetItem.id, awb: runsheetItem.awb })
    .from(runsheetItem)
    .where(and(eq(runsheetItem.runsheetId, sheet!.id), eq(runsheetItem.state, "pending")));
  if (pending.length > 0) {
    await db
      .update(runsheetItem)
      .set({ state: "removed" })
      .where(and(eq(runsheetItem.runsheetId, sheet!.id), eq(runsheetItem.state, "pending")));
  }

  const updateResult = await db
    .update(runsheet)
    .set({ status: "cancelled", closedAt: new Date() })
    .where(and(eq(runsheet.id, sheet!.id), eq(runsheet.status, "draft")));
  const updated = Array.isArray(updateResult)
    ? updateResult[0]
    : Number(updateResult?.affectedRows ?? 0) > 0
      ? (await getRunsheet(sheet!.id)) ?? undefined
      : undefined;
  if (!updated) {
    errors.conflict(`Runsheet ${sheet!.code} changed while it was being cancelled.`, {});
  }

  return { runsheet: updated!, released: pending.map((p) => p.awb) };
}

// ------------------------------------------------------------ close the run

export interface CloseRunsheetResult {
  runsheet: RunsheetRow;
  /** Stops that were still pending and were written off as TIME_EXHAUSTED. */
  unattempted: string[];
  cash: { expectedCents: number; collectedCents: number; varianceCents: number };
  freightCash: { expectedCents: number; collectedCents: number; varianceCents: number };
}

/**
 * Close the run at the end of the day.
 *
 * A run with pending stops cannot just be closed — that is exactly how a parcel
 * gets lost (§1). Either every stop is settled, or `force` records the
 * remainder as TIME_EXHAUSTED failures, which do NOT burn an attempt (it was
 * NatEx that ran out of day, not the consignee) and put each parcel into the
 * NDR queue where somebody has to see it.
 */
export async function closeRunsheet(
  input: { runsheetId: string; force?: boolean; notes?: string | null },
  actor: Principal,
): Promise<CloseRunsheetResult> {
  const sheet = await getRunsheet(input.runsheetId);
  if (!sheet) errors.notFound(`Runsheet ${input.runsheetId}`);
  assertRunsheetVisible(sheet!, actor);
  if (sheet!.status !== "dispatched") {
    errors.conflict(`Runsheet ${sheet!.code} is ${sheet!.status}, not dispatched.`, {
      currentStatus: sheet!.status,
    });
  }

  const pending = await db
    .select()
    .from(runsheetItem)
    .where(and(eq(runsheetItem.runsheetId, sheet!.id), eq(runsheetItem.state, "pending")));

  if (pending.length > 0 && !input.force) {
    errors.conflict(
      `Runsheet ${sheet!.code} still has ${pending.length} unattempted stop(s). Record an outcome for each, or close with force to write them off as "ran out of time".`,
      { pending: pending.map((i) => i.awb) },
    );
  }

  const unattempted: string[] = [];
  for (const item of pending) {
    await recordFailure(
      {
        awb: item.awb,
        reasonCode: "TIME_EXHAUSTED",
        notes: `Run ${sheet!.code} closed with this stop unattempted. ${input.notes ?? ""}`.trim(),
      },
      actor,
    );
    unattempted.push(item.awb);
  }

  const fresh = await getRunsheet(sheet!.id);
  await db.update(runsheet)
    .set({ status: "closed", closedAt: new Date() })
    .where(eq(runsheet.id, sheet!.id));
  const updated = (await getRunsheet(sheet!.id)) ?? undefined;

  return {
    runsheet: updated!,
    unattempted,
    cash: {
      expectedCents: fresh?.codExpectedCents ?? 0,
      collectedCents: fresh?.codCollectedCents ?? 0,
      varianceCents: (fresh?.codCollectedCents ?? 0) - (fresh?.codExpectedCents ?? 0),
    },
    freightCash: {
      expectedCents: fresh?.freightExpectedCents ?? 0,
      collectedCents: fresh?.freightCollectedCents ?? 0,
      varianceCents: (fresh?.freightCollectedCents ?? 0) - (fresh?.freightExpectedCents ?? 0),
    },
  };
}

// ------------------------------------------------- delta reads for §7 sync

/**
 * The rider's current assignment, small enough to send on every delta pull.
 *
 * §7's conflict policy for "runsheet reassigned while offline" is "client
 * discards stale runsheet, re-pulls on next sync" — which only works if the
 * client can tell staleness at a glance. So this returns the authoritative
 * runsheet id and a `revision` that changes whenever the work does: the client
 * compares both against what it holds and throws its copy away on a mismatch,
 * rather than trying to merge two versions of a day's work.
 *
 * Lives here rather than in modules/sync because §4 forbids another module
 * reading delivery_*.
 */
export async function runsheetAssignment(scope: Principal, runDate?: string) {
  const date = runDate ?? colomboToday();
  const [row] = await db
    .select()
    .from(runsheet)
    .where(
      and(
        eq(runsheet.riderId, scope.userId),
        eq(runsheet.runDate, date),
        eq(runsheet.status, "dispatched"),
      ),
    )
    .orderBy(desc(runsheet.createdAt))
    .limit(1);
  if (!row) return null;

  const items = await db
    .select({
      awb: runsheetItem.awb,
      parcelId: runsheetItem.parcelId,
      seq: runsheetItem.seq,
      state: runsheetItem.state,
      codAmountCents: runsheetItem.codAmountCents,
    })
    .from(runsheetItem)
    .where(eq(runsheetItem.runsheetId, row.id))
    .orderBy(asc(runsheetItem.seq));

  return {
    runsheetId: row.id,
    code: row.code,
    status: row.status,
    runDate: row.runDate,
    // Any add, removal, delivery or failure moves one of these numbers, so a
    // client holding a different revision is holding stale work.
    revision: `${row.plannedCount}:${row.deliveredCount}:${row.failedCount}:${row.optimisedAt?.getTime() ?? 0}`,
    plannedCount: row.plannedCount,
    items,
  };
}

/**
 * Whether a parcel is still on this rider's active run — the check behind §7's
 * `stale_runsheet` conflict.
 *
 * Returns who the parcel now belongs to when it is not this rider's, so the
 * conflict record can say "reassigned to Kamal" instead of a bare refusal.
 */
export async function runsheetClaimFor(
  parcelId: string,
  riderId: string,
): Promise<{
  onThisRidersRun: boolean;
  runsheetId: string | null;
  assignedRiderId: string | null;
  assignedRiderName: string | null;
  itemState: string | null;
}> {
  const rows = await db
    .select({
      runsheetId: runsheet.id,
      riderId: runsheet.riderId,
      riderName: runsheet.riderName,
      status: runsheet.status,
      itemState: runsheetItem.state,
    })
    .from(runsheetItem)
    .innerJoin(runsheet, eq(runsheet.id, runsheetItem.runsheetId))
    .where(
      and(
        eq(runsheetItem.parcelId, parcelId),
        inArray(runsheet.status, ["draft", "dispatched", "closed"]),
      ),
    )
    .orderBy(desc(runsheet.createdAt))
    .limit(5);

  const mine = rows.find((r) => r.riderId === riderId);
  if (mine) {
    return {
      onThisRidersRun: true,
      runsheetId: mine.runsheetId,
      assignedRiderId: mine.riderId,
      assignedRiderName: mine.riderName,
      itemState: mine.itemState,
    };
  }
  const other = rows[0];
  return {
    onThisRidersRun: false,
    runsheetId: other?.runsheetId ?? null,
    assignedRiderId: other?.riderId ?? null,
    assignedRiderName: other?.riderName ?? null,
    itemState: other?.itemState ?? null,
  };
}

export async function runsheetCount(): Promise<number> {
  const [row] = await db.select({ value: count() }).from(runsheet);
  return row?.value ?? 0;
}
