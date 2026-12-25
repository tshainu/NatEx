import { and, asc, count, desc, eq, gt, gte, inArray, isNotNull, isNull, like, lte, lt, or, sql } from "drizzle-orm";
import { db } from "../../database";
import type { DbTransaction } from "../../database/transaction";
import { awbBatchLabel, parcel, parcelEvent, retiredTrackingNumber } from "../../database/schema/parcels";
import { parcelTransfer } from "../../database/schema/transfers";
import { prefixedId } from "../../shared/ulid";
import { errors } from "../../shared/errors";
import { enqueue } from "../../shared/outbox";
import { isGlobalScope, isUltimateAdminRole, type Principal } from "../../shared/auth";
import { districtFromAddress } from "../../shared/address";
import { getMerchant, merchantMayBeBookedByDistrict } from "../merchants/service";
import {
  chargeableWeightLimitMessage,
  DEFAULT_VOLUMETRIC_DIVISOR_CM3_PER_KG,
  MAX_ACCEPTED_WEIGHT_GRAMS,
  volumetricGrams,
} from "../merchants/pricing";
import * as rateCardService from "../merchants/rate-cards";
import { SETTING_KEYS, settingValue } from "../settings/service";
import { addBookingToAutoManifest } from "../collection/auto-assign";
import * as identityService from "../identity/service";
import * as routingService from "../routing/service";
import { chargeByRequest, createRetailChargeInTransaction, entriesForCharge } from "../freight/ledger";
import type { FreightChargeRow, FreightEntryRow } from "../../database/schema/freight";
import { checkBranchAwb, checkMerchantAwb, lockAndAssertAwbAvailableForBooking, nextUnusedAwbForBooking } from "./awb-batches";
import { addDays, colomboToday as colomboDate } from "../../shared/time";
import {
  isEnabled,
  isLegalTransition,
  isTerminal,
  legalNext,
  locksCod,
  milestoneFor,
  requiresPod,
  requiresSealedBag,
  rolesMayCommand,
  PARCEL_STATUSES,
  TRANSITION_ROLES,
  TERMINAL_STATUSES as TERMINAL_LIST,
  type ParcelStatus,
} from "./state-machine";

function hasUltimateAdminRole(scope: Pick<Principal, "role" | "roles">): boolean {
  return isUltimateAdminRole(scope.role) || scope.roles.some(isUltimateAdminRole);
}

function isOperationsRole(scope: Pick<Principal, "role" | "roles">): boolean {
  return scope.role === "ops" || scope.roles.includes("ops") || scope.roles.includes("regional_manager");
}

/**
 * MODULE: parcels. The ONLY file that reads parcels_* tables (PROJECT.md §4).
 * Other modules call these functions; they never SELECT these tables.
 *
 * NON-NEGOTIABLE (§1, §6): a parcel's status is never written without a paired
 * parcel_event row. `transitionParcel()` is the normal choke point; the only
 * exception is the dedicated audited destination-receipt rollback below, which
 * appends a compensating event rather than editing history.
 */

export type ParcelRow = typeof parcel.$inferSelect;
export type ParcelEventRow = typeof parcelEvent.$inferSelect;

/**
 * Merchant editing is limited to parcels originally booked by a merchant.
 * The immutable genesis event distinguishes those bookings from parcels entered
 * by a hub/counter operator for the same merchant.
 */
async function wasBookedByMerchant(parcelId: string): Promise<boolean> {
  const [genesis] = await db
    .select({ actorRole: parcelEvent.actorRole })
    .from(parcelEvent)
    .where(and(
      eq(parcelEvent.parcelId, parcelId),
      isNull(parcelEvent.fromStatus),
      eq(parcelEvent.toStatus, "Booked"),
    ))
    .orderBy(asc(parcelEvent.ts))
    .limit(1);
  return genesis?.actorRole === "merchant";
}

// ---------------------------------------------------------------- tracking number minting

/**
 * tracking number is the parcel's public identity (§5): stable, human-readable, printed on
 * the label, read out over the phone. Never the internal id.
 */
function mintAwb(): string {
  let digits = "";
  for (let i = 0; i < 10; i++) digits += Math.floor(Math.random() * 10).toString();
  return `NX${digits}`;
}

async function uniqueAwb(): Promise<string> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const candidate = mintAwb();
    const [clash] = await db
      .select({ id: parcel.id })
      .from(parcel)
      .where(eq(parcel.awb, candidate));
    const [reserved] = await db
      .select({ awb: awbBatchLabel.awb })
      .from(awbBatchLabel)
      .where(eq(awbBatchLabel.awb, candidate));
    const [retired] = await db
      .select({ trackingNumber: retiredTrackingNumber.trackingNumber })
      .from(retiredTrackingNumber)
      .where(eq(retiredTrackingNumber.trackingNumber, candidate));
    if (!clash && !reserved && !retired) return candidate;
  }
  // `return` only to tell the compiler the function ends here: every `errors.*`
  // helper throws (its return type is `never`).
  return errors.conflict("Could not mint a unique tracking number. Retry.");
}

function errorChainText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = (error as Error & { cause?: unknown }).cause;
  return `${error.message} ${cause === undefined ? "" : errorChainText(cause)}`;
}

// ------------------------------------------------------------- event appending

interface EventInput {
  parcelId: string;
  fromStatus: ParcelStatus | null;
  toStatus: ParcelStatus;
  actor?: Principal | null;
  lat?: number | null;
  lng?: number | null;
  notes?: string | null;
  clientId?: string | null;
}

/**
 * The only writer of parcels_parcel_event, anywhere. Append-only: this function
 * inserts and nothing in this codebase updates or deletes the row.
 */
async function appendParcelEvent(
  input: EventInput,
  executor: DbTransaction | typeof db = db,
): Promise<ParcelEventRow> {
  const id = prefixedId("pev");
  await executor
    .insert(parcelEvent)
    .values({
      id,
      parcelId: input.parcelId,
      fromStatus: input.fromStatus,
      toStatus: input.toStatus,
      actorId: input.actor?.userId ?? null,
      actorName: input.actor?.name ?? null,
      actorRole: input.actor?.role ?? null,
      deviceId: input.actor?.deviceId ?? null,
      lat: input.lat ?? null,
      lng: input.lng ?? null,
      notes: input.notes ?? null,
      clientId: input.clientId ?? null,
      ts: new Date(),
    });
  const [row] = await executor.select().from(parcelEvent).where(eq(parcelEvent.id, id)).limit(1);
  return row!;
}

// ------------------------------------------------------------------ read paths

function scopeFilter(scope: Principal) {
  if (isGlobalScope(scope.role) || hasUltimateAdminRole(scope)) return undefined;
  if (scope.role === "merchant") {
    // A merchant sees only its own parcels (§5 row-level scoping).
    return eq(parcel.merchantId, scope.merchantId ?? "__none__");
  }
  return allocatedBranchFilter(scope);
}

/** A missing allocation is an empty scope, never an implicit network scope. */
function allocatedBranchFilter(scope: Principal) {
  const branchId = scope.branchId;
  return typeof branchId === "string" && branchId.trim().length > 0
    ? eq(parcel.branchId, branchId)
    : sql`0 = 1`;
}

/**
 * The Operations parcel register includes the sender's register and the current
 * custody inbox. After inbound receipt, the destination hub must see the parcel
 * through branchId while the origin hub retains read-only historical visibility
 * through originBranchId.
 */
async function parcelRegisterScopeFilter(scope: Principal) {
  if (isGlobalScope(scope.role) || hasUltimateAdminRole(scope) || !isOperationsRole(scope)) return scopeFilter(scope);
  const senderBranchIds = (await identityService.operationalBranchScope(scope)) ?? [];
  return senderBranchIds.length
    ? or(inArray(parcel.originBranchId, senderBranchIds), inArray(parcel.branchId, senderBranchIds))
    : sql`0 = 1`;
}

/** Assert the caller is allowed to see this parcel at all. */
async function assertVisible(row: ParcelRow, scope: Principal): Promise<void> {
  if (isGlobalScope(scope.role) || hasUltimateAdminRole(scope)) return;
  if (scope.role === "merchant") {
    if (row.merchantId !== scope.merchantId) errors.notFound("Parcel");
    return;
  }
  const visibleBranchIds = isOperationsRole(scope)
    ? (await identityService.operationalBranchScope(scope)) ?? []
    : [scope.branchId];
  if (!visibleBranchIds.includes(row.branchId)) {
    errors.forbidden("This parcel belongs to another branch.", {
      parcelBranchId: row.branchId,
    });
  }
}

/** Read access may follow a sent parcel, but it never grants operational authority. */
async function assertReadable(row: ParcelRow, scope: Principal): Promise<void> {
  if (isGlobalScope(scope.role) || hasUltimateAdminRole(scope)) return;
  if (scope.role === "merchant") {
    if (row.merchantId !== scope.merchantId) errors.notFound("Parcel");
    return;
  }
  if (isOperationsRole(scope)) {
    const visibleBranchIds = (await identityService.operationalBranchScope(scope)) ?? [];
    if (
      visibleBranchIds.includes(row.branchId) ||
      Boolean(row.originBranchId && visibleBranchIds.includes(row.originBranchId))
    ) return;
  } else if (row.branchId === scope.branchId) {
    return;
  }
  errors.notFound("Parcel");
}

export async function getParcelById(id: string): Promise<ParcelRow | null> {
  const [row] = await db.select().from(parcel).where(eq(parcel.id, id));
  return row ?? null;
}

export async function getParcelByAwb(awb: string): Promise<ParcelRow | null> {
  const [row] = await db.select().from(parcel).where(eq(parcel.awb, awb.trim().toUpperCase()));
  return row ?? null;
}

export interface ParcelDetail {
  parcel: ParcelRow;
  /** Tracking timeline deliberately omits device identity; audit readers retain it separately. */
  timeline: (Omit<ParcelEventRow, "deviceId"> & { locationName?: string | null })[];
  legalNext: readonly ParcelStatus[];
  /** Of `legalNext`, the ones this caller's role may command in M1. */
  commandable: ParcelStatus[];
  /** Explains why a sender-branch user may track this parcel but cannot mutate it. */
  readOnlyReason: string | null;
  /** True only for a merchant editing its own pre-bag parcel or operations editing before Bagged. */
  canEditAtOriginHub?: boolean;
}

/**
 * Whether the generic status command (parcels.transition / the drawer's buttons)
 * can carry this edge for this role. Edges that need evidence — a POD for
 * Delivered/RTODelivered, a sealed bag on a departing trip for Bagged → InTransit
 * (§6) — are legal and the role may hold them, but only the workflow that
 * produces the evidence (delivery.recordDelivery, ndr RTO deliver, transport
 * tripDepart) can make them. Offering them as a button would only ever 422.
 */
export function isGenericallyCommandable(
  from: ParcelStatus,
  to: ParcelStatus,
  roles: Principal["roles"],
): boolean {
  return (
    isEnabled(to) &&
    rolesMayCommand(roles, to) &&
    !requiresPod(to) &&
    !requiresSealedBag(from, to)
  );
}

export async function getParcelDetail(
  awbOrId: string,
  scope: Principal,
): Promise<ParcelDetail> {
  const row =
    (await getParcelByAwb(awbOrId)) ?? (await getParcelById(awbOrId));
  if (!row) errors.notFound("Parcel");
  await assertReadable(row!, scope);
  const operationsBranches = isOperationsRole(scope)
    ? await identityService.operationalBranchScope(scope)
    : null;
  const inOperationsScope = isOperationsRole(scope) && (
    operationsBranches === null || operationsBranches.includes(row!.branchId)
  );
  const isUltimateAdmin = hasUltimateAdminRole(scope);
  const readOnlyReason = isOperationsRole(scope) && operationsBranches !== null && !inOperationsScope
    ? "This parcel has left your branch. You can track its status and custody history, but the hub currently responsible for it must make operational updates."
    : null;

  const timelineRows = await db
    .select()
    .from(parcelEvent)
    .where(eq(parcelEvent.parcelId, row!.id))
    .orderBy(asc(parcelEvent.ts));
  const branches = await identityService.listBranches({ includeInactive: true });
  const branchNames = new Map(branches.map((branch) => [branch.id, branch.name]));
  const timeline = timelineRows.map(({ deviceId: _deviceId, ...event }) => ({
    ...event,
    locationName: event.toStatus === "AtOriginHub"
      ? (row!.originBranchId ? branchNames.get(row!.originBranchId) ?? row!.originBranchId : null)
      : event.toStatus === "AtDestHub"
        ? (row!.branchId ? branchNames.get(row!.branchId) ?? row!.branchId : null)
        : null,
  }));

  const next = legalNext(row!.status as ParcelStatus);
  const merchantBooked = scope.role === "merchant" && ["Booked", "AtOriginHub"].includes(row!.status)
    ? await wasBookedByMerchant(row!.id)
    : false;
  return {
    parcel: row!,
    timeline,
    legalNext: next,
    commandable: readOnlyReason
      ? []
      : next.filter((to) => isGenericallyCommandable(row!.status as ParcelStatus, to, scope.roles)),
    readOnlyReason,
    canEditAtOriginHub:
      merchantBooked ||
      ((inOperationsScope || isUltimateAdmin) && ["Booked", "PickedUp", "AtOriginHub"].includes(row!.status)),
  };
}

export interface EditAtOriginHubInput {
  awbOrId: string;
  weightGrams: number;
  lengthCm?: number | null;
  widthCm?: number | null;
  heightCm?: number | null;
  description?: string | null;
  declaredValueCents: number;
  codAmountCents: number;
  additionalAmountCents?: number;
  additionalAmountReason?: string | null;
  originAddress: string;
  originLat?: number | null;
  originLng?: number | null;
  consigneeName: string;
  consigneePhone: string;
  destAddress: string;
  destLat?: number | null;
  destLng?: number | null;
  destZoneId?: string | null;
}

/**
 * A merchant may correct its own merchant-booked consignment while it is still
 * Booked or at the Origin Hub. Operations may correct a booking before it is Bagged, while it
 * remains within their authorized branch scope. AWB, merchant, branch and
 * status remain immutable here and Bagged or later states are refused.
 */
export async function editAtOriginHub(
  input: EditAtOriginHubInput,
  actor: Principal,
): Promise<ParcelRow> {
  const isUltimateAdmin = hasUltimateAdminRole(actor);
  if (actor.role !== "merchant" && !isOperationsRole(actor) && !isUltimateAdmin) {
    errors.forbidden("Only the owning merchant, hub managers, Demo Admin, or NOS Admin may edit parcels.");
  }

  const row = (await getParcelByAwb(input.awbOrId)) ?? (await getParcelById(input.awbOrId));
  const additionalAmountCents = input.additionalAmountCents ?? row?.additionalAmountCents ?? 0;
  const additionalAmountReason = input.additionalAmountReason?.trim() || row?.additionalAmountReason || null;
  if (!Number.isSafeInteger(additionalAmountCents) || additionalAmountCents < 0) errors.badRequest("Additional amount must be a non-negative integer number of cents.");
  if (additionalAmountCents > 0 && (!additionalAmountReason || additionalAmountReason.length < 3)) errors.badRequest("A reason is required when an additional amount is entered.");
  if (!row) errors.notFound(`Parcel ${input.awbOrId}`);
  await assertReadable(row!, actor);
  const merchantEdit = actor.role === "merchant";
  const merchantEditableStatuses = ["Booked", "AtOriginHub"] as const;
  const operationsEditableStatuses = ["Booked", "PickedUp", "AtOriginHub"] as const;
  const editableStatuses = merchantEdit ? merchantEditableStatuses : operationsEditableStatuses;
  if (!editableStatuses.includes(row!.status as (typeof editableStatuses)[number])) {
    errors.conflict(merchantEdit ? "Only Booked or At Origin Hub parcels can be edited by the merchant." : "Only parcels before bagging can be edited.", {
      awb: row!.awb,
      currentStatus: row!.status,
    });
  }
  if (merchantEdit && !(await wasBookedByMerchant(row!.id))) {
    errors.forbidden("A merchant may edit only parcels originally booked from its merchant account.");
  }
  const operationsBranches = !merchantEdit && isOperationsRole(actor)
    ? (await identityService.operationalBranchScope(actor)) ?? []
    : [];
  if (!merchantEdit && !isUltimateAdmin && !operationsBranches.includes(row!.branchId)) {
    errors.forbidden("An operations user may edit only parcels currently assigned to their authorized hub.");
  }

  const now = new Date();
  const updateResult = await db
    .update(parcel)
    .set({
      weightGrams: input.weightGrams,
      lengthCm: input.lengthCm ?? null,
      widthCm: input.widthCm ?? null,
      heightCm: input.heightCm ?? null,
      description: input.description?.trim() || null,
      declaredValueCents: input.declaredValueCents,
      codAmountCents: input.codAmountCents,
      additionalAmountCents,
      additionalAmountReason,
      originAddress: input.originAddress.trim(),
      originLat: input.originLat ?? null,
      originLng: input.originLng ?? null,
      consigneeName: input.consigneeName.trim(),
      consigneePhone: input.consigneePhone.trim(),
      destAddress: input.destAddress.trim(),
      destLat: input.destLat ?? null,
      destLng: input.destLng ?? null,
      destZoneId: input.destZoneId?.trim() || null,
      updatedAt: now,
    })
    .where(and(eq(parcel.id, row!.id), eq(parcel.status, row!.status)));
  const updated = Array.isArray(updateResult)
    ? updateResult[0]
    : Number(updateResult?.affectedRows ?? 0) > 0
      ? (await getParcelById(row!.id)) ?? undefined
      : undefined;
  if (!updated) {
    errors.conflict("Parcel changed state while it was being edited. Reopen it and try again.", {
      awb: row!.awb,
    });
  }
  return updated!;
}

/**
 * The consignee-facing view of a parcel (§10 M2, `/track/:awb`).
 *
 * PDPA No. 9 of 2022 purpose limitation (§9): the caller is unauthenticated, so
 * this returns only what a consignee needs to locate their own parcel. Every
 * field of personal data beyond the destination town — name, phone, full
 * address — and every commercial field — COD, declared value, merchant — is
 * withheld here and is reachable only through the staff-scoped read paths.
 *
 * The timeline is reduced to status + timestamp: no actor names, no device
 * ids, no GPS. Statuses are mapped to public wording so internal vocabulary
 * ("AtOriginHub") does not leak operational structure.
 */
export interface PublicTracking {
  awb: string;
  status: ParcelStatus;
  publicStatus: string;
  /** Best-effort destination locality, derived from the address, not the raw line. */
  destinationArea: string;
  attempts: number;
  bookedAt: Date;
  lastUpdatedAt: Date;
  timeline: { status: ParcelStatus; label: string; ts: Date }[];
}

/** Consignee-facing wording for each internal status (§6 enum → plain English). */
const PUBLIC_STATUS_LABELS: Record<ParcelStatus, string> = {
  Booked: "Booking received",
  PickedUp: "Collected from sender",
  AtOriginHub: "At origin facility",
  Bagged: "Prepared for transport",
  InTransit: "In transit",
  AtDestHub: "Arrived at delivery facility",
  OutForDelivery: "Out for delivery",
  Delivered: "Delivered",
  DeliveryAttempted: "Delivery attempted",
  OnHold: "On hold",
  RTOInitiated: "Return to sender started",
  RTOInTransit: "Returning to sender",
  RTODelivered: "Returned to sender",
  Lost: "Under investigation",
  Damaged: "Under investigation",
  Cancelled: "Cancelled",
  ReturnedToMerchant: "Returned to sender",
};

export function publicStatusLabel(status: ParcelStatus): string {
  return PUBLIC_STATUS_LABELS[status] ?? "In progress";
}

/**
 * Reduce a street address to a locality for public display. Sri Lankan
 * addresses put the town last, so the trailing comma-separated part is the
 * closest thing to a town without a geocoder round-trip (§5: never re-geocode).
 */
function localityOf(address: string): string {
  const parts = address
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);
  const last = parts[parts.length - 1] ?? "";
  // Strip a house/street number prefix if the last part is itself a street line.
  return last.replace(/^\d+[/\d]*\s+/, "") || "Sri Lanka";
}

export async function publicTracking(awb: string): Promise<PublicTracking | null> {
  const row = await getParcelByAwb(awb);
  if (!row) return null;

  const [events, openTransfer] = await Promise.all([
    db
    .select({ toStatus: parcelEvent.toStatus, ts: parcelEvent.ts })
    .from(parcelEvent)
    .where(eq(parcelEvent.parcelId, row.id))
    .orderBy(asc(parcelEvent.ts)),
    db.select().from(parcelTransfer).where(and(eq(parcelTransfer.parcelId, row.id), isNull(parcelTransfer.completedAt))).limit(1),
  ]);

  const status = row.status as ParcelStatus;
  const currentLabel = openTransfer[0] ? "At Exchange Hub" : publicStatusLabel(status);
  return {
    awb: row.awb,
    status,
    publicStatus: currentLabel,
    destinationArea: localityOf(row.destAddress),
    attempts: row.deliveryAttempts,
    bookedAt: row.createdAt,
    lastUpdatedAt: row.updatedAt,
    timeline: [...events.map((e) => ({
      status: e.toStatus as ParcelStatus,
      label: publicStatusLabel(e.toStatus as ParcelStatus),
      ts: e.ts,
    })), ...(openTransfer[0] ? [{ status, label: "At Exchange Hub", ts: openTransfer[0].requestedAt }] : [])],
  };
}

export interface ListParcelsInput {
  page: number;
  pageSize: number;
  status?: ParcelStatus[];
  merchantId?: string;
  branchId?: string;
  /** Matches tracking number, consignee name or consignee phone. */
  search?: string;
  /** Inclusive Colombo calendar-day booking-date bounds. */
  createdFrom?: string;
  createdTo?: string;
}

export async function listParcels(input: ListParcelsInput, scope: Principal) {
  if (scope.role === "merchant" && input.merchantId && input.merchantId !== scope.merchantId) {
    // §5: a merchant naming another merchant is refused, never silently re-scoped.
    errors.forbidden("A merchant may only read its own parcels.", { merchantId: input.merchantId });
  }
  if (input.createdFrom && input.createdTo && input.createdFrom > input.createdTo) {
    errors.badRequest("The start date must be on or before the end date.");
  }
  const filters = [await parcelRegisterScopeFilter(scope)];

  if (input.status?.length) filters.push(inArray(parcel.status, input.status));
  if (input.merchantId) filters.push(eq(parcel.merchantId, input.merchantId));
  // Global users can narrow the sender register to one origin branch.
  if (input.branchId && (isGlobalScope(scope.role) || hasUltimateAdminRole(scope))) {
    filters.push(eq(parcel.originBranchId, input.branchId));
  }
  if (input.createdFrom) {
    filters.push(gte(parcel.createdAt, new Date(`${input.createdFrom}T00:00:00+05:30`)));
  }
  if (input.createdTo) {
    filters.push(lt(parcel.createdAt, new Date(`${addDays(input.createdTo, 1)}T00:00:00+05:30`)));
  }
  if (input.search?.trim()) {
    const query = input.search.trim();
    const term = `%${query}%`;
    const rupees = query.replace(/^(?:LKR|RS)\.?\s*/i, "").replace(/,/g, "").trim();
    const amount = /^\d+(?:\.\d{1,2})?$/.test(rupees) ? Number(rupees) * 100 : NaN;
    filters.push(or(
      like(parcel.awb, term.toUpperCase()),
      like(parcel.consigneeName, term),
      like(parcel.consigneePhone, term),
      like(parcel.destAddress, term),
      ...(Number.isSafeInteger(amount) ? [eq(parcel.codAmountCents, amount)] : []),
    ));
  }

  const where = and(...filters.filter((f) => f !== undefined));
  const pageSize = Math.min(Math.max(input.pageSize, 1), 500);
  const offset = (Math.max(input.page, 1) - 1) * pageSize;

  const [rows, [total]] = await Promise.all([
    db
      .select()
      .from(parcel)
      .where(where)
      .orderBy(desc(parcel.updatedAt))
      .limit(pageSize)
      .offset(offset),
    db.select({ value: count() }).from(parcel).where(where),
  ]);

  const destinationResolutions = await routingService.destinationLocationsFromAddresses(
    rows.map((row) => row.destAddress),
  );
  const merchantNames = new Map<string, string>();
  await Promise.all(
    [...new Set(rows.map((row) => row.merchantId).filter((id): id is string => Boolean(id)))].map(async (merchantId) => {
      const merchant = await getMerchant(merchantId);
      if (merchant?.name) merchantNames.set(merchantId, merchant.name);
    }),
  );

  return {
    rows: rows.map((row, index) => ({
      ...row,
      merchantName: row.merchantId ? merchantNames.get(row.merchantId) ?? null : null,
      ...destinationResolutions[index]!,
    })),
    total: total?.value ?? 0,
    page: Math.max(input.page, 1),
    pageSize,
  };
}

export interface ParcelStatusAgingInput {
  page: number;
  pageSize: number;
  branchId?: string;
  status?: ParcelStatus;
  includeTerminal?: boolean;
  search?: string;
  enteredFrom?: string;
  enteredTo?: string;
  minimumAgeHours?: number;
}

export interface ParcelStatusAgingRow {
  id: string;
  awb: string;
  status: ParcelStatus;
  branchId: string;
  statusSince: Date;
  ageMinutes: number;
}

const OPEN_AGING_STATUSES = PARCEL_STATUSES.filter(
  (status) => !TERMINAL_LIST.includes(status),
);

/**
 * Read-only parcel aging query. `authorizedBranchIds` is resolved by the API
 * route from identity data; null is reserved for a global Admin read and [] is
 * an empty scope. The event log is append-only, so the latest real transition
 * into the current status is the stage start; same-status events do not reset it.
 */
export async function parcelStatusAging(
  input: ParcelStatusAgingInput,
  authorizedBranchIds: readonly string[] | null,
  now: Date = new Date(),
) {
  if (input.enteredFrom && input.enteredTo && input.enteredFrom > input.enteredTo) {
    errors.badRequest("The status-entered start date must be on or before the end date.");
  }

  const stageEvents = db
    .select({
      parcelId: parcelEvent.parcelId,
      status: parcelEvent.toStatus,
      statusSince: sql<number>`max(${parcelEvent.ts})`.as("status_since"),
    })
    .from(parcelEvent)
    .where(sql`(${parcelEvent.fromStatus} is null or ${parcelEvent.fromStatus} <> ${parcelEvent.toStatus})`)
    .groupBy(parcelEvent.parcelId, parcelEvent.toStatus)
    .as("parcel_status_stage_events");
  const stageJoin = and(
    eq(stageEvents.parcelId, parcel.id),
    eq(stageEvents.status, parcel.status),
  );
  const statusSinceExpr = sql<number>`coalesce(${stageEvents.statusSince}, ${parcel.createdAt})`;
  const filters = [
    authorizedBranchIds === null
      ? undefined
      : authorizedBranchIds.length
        ? inArray(parcel.branchId, [...authorizedBranchIds])
        : sql`0 = 1`,
    input.branchId ? eq(parcel.branchId, input.branchId) : undefined,
    input.status
      ? eq(parcel.status, input.status)
      : input.includeTerminal
        ? undefined
        : inArray(parcel.status, OPEN_AGING_STATUSES),
    input.search?.trim()
      ? like(parcel.awb, `%${input.search.trim().toUpperCase()}%`)
      : undefined,
  ];

  const fromSeconds = input.enteredFrom
    ? Math.floor(new Date(`${input.enteredFrom}T00:00:00+05:30`).getTime() / 1000)
    : undefined;
  const toExclusiveSeconds = input.enteredTo
    ? Math.floor(new Date(`${addDays(input.enteredTo, 1)}T00:00:00+05:30`).getTime() / 1000)
    : undefined;
  if (fromSeconds !== undefined) filters.push(gte(statusSinceExpr, fromSeconds));
  if (toExclusiveSeconds !== undefined) filters.push(lt(statusSinceExpr, toExclusiveSeconds));
  if (input.minimumAgeHours !== undefined) {
    const oldestStatusSince = Math.floor(now.getTime() / 1000 - input.minimumAgeHours * 3600);
    filters.push(lte(statusSinceExpr, oldestStatusSince));
  }

  const where = and(...filters.filter((filter) => filter !== undefined));
  const page = Math.max(1, Math.trunc(input.page));
  const pageSize = Math.min(Math.max(1, Math.trunc(input.pageSize)), 1000);
  const offset = (page - 1) * pageSize;
  const [rows, [total]] = await Promise.all([
    db
      .select({
        id: parcel.id,
        awb: parcel.awb,
        status: parcel.status,
        branchId: parcel.branchId,
        statusSince: statusSinceExpr,
      })
      .from(parcel)
      .leftJoin(stageEvents, stageJoin)
      .where(where)
      .orderBy(asc(statusSinceExpr), asc(parcel.awb))
      .limit(pageSize)
      .offset(offset),
    db
      .select({ value: count() })
      .from(parcel)
      .leftJoin(stageEvents, stageJoin)
      .where(where),
  ]);

  return {
    rows: rows.map((row) => {
      const statusSince = new Date(Number(row.statusSince) * 1000);
      return {
        id: row.id,
        awb: row.awb,
        status: row.status as ParcelStatus,
        branchId: row.branchId,
        statusSince,
        ageMinutes: Math.max(0, Math.floor((now.getTime() - statusSince.getTime()) / 60_000)),
      } satisfies ParcelStatusAgingRow;
    }),
    total: total?.value ?? 0,
    page,
    pageSize,
  };
}

/** Expected-COD parcel rows for the COD report; excludes parcels with no COD. */
export async function expectedCodParcelsForReport(
  input: {
    enteredFrom: string;
    enteredTo: string;
    branchId?: string;
    page: number;
    pageSize: number;
  },
  authorizedBranchIds: readonly string[] | null,
) {
  if (input.enteredFrom > input.enteredTo) {
    errors.badRequest("The COD report start date must be on or before the end date.");
  }
  const start = new Date(`${input.enteredFrom}T00:00:00+05:30`);
  const end = new Date(`${addDays(input.enteredTo, 1)}T00:00:00+05:30`);
  const filters = [
    gt(parcel.codAmountCents, 0),
    gte(parcel.createdAt, start),
    lt(parcel.createdAt, end),
    authorizedBranchIds === null
      ? undefined
      : authorizedBranchIds.length
        ? inArray(parcel.branchId, [...authorizedBranchIds])
        : sql`0 = 1`,
    input.branchId ? eq(parcel.branchId, input.branchId) : undefined,
  ];
  const where = and(...filters.filter((filter) => filter !== undefined));
  const page = Math.max(1, Math.trunc(input.page));
  const pageSize = Math.min(Math.max(1, Math.trunc(input.pageSize)), 100);
  const offset = (page - 1) * pageSize;
  const [rows, [total]] = await Promise.all([
    db
      .select({
        id: parcel.id,
        awb: parcel.awb,
        branchId: parcel.branchId,
        expectedCents: parcel.codAmountCents,
        status: parcel.status,
        bookedAt: parcel.createdAt,
      })
      .from(parcel)
      .where(where)
      .orderBy(desc(parcel.createdAt), asc(parcel.awb))
      .limit(pageSize)
      .offset(offset),
    db.select({ value: count() }).from(parcel).where(where),
  ]);
  return { rows, total: total?.value ?? 0, page, pageSize };
}

/** Status counts for the ops board header. Branch-scoped like everything else. */
export async function statusCounts(scope: Principal) {
  const where = scopeFilter(scope);
  const rows = await db
    .select({ status: parcel.status, value: count() })
    .from(parcel)
    .where(where)
    .groupBy(parcel.status);
  return rows.map((r) => ({ status: r.status as ParcelStatus, count: r.value }));
}

export interface ParcelSummary {
  byStatus: { status: ParcelStatus; count: number }[];
  total: number;
  bookedToday: number;
  /** Not yet delivered, returned or written off. */
  open: number;
  /** COD declared on open parcels — still to be collected. Integer cents. */
  codOpenCents: number;
  last30d: {
    delivered: number;
    /** COD declared on the parcels delivered in the window. Integer cents. */
    deliveredCodCents: number;
    returnsStarted: number;
  };
  generatedAt: string;
}

/**
 * Dashboard numbers, aggregated in SQL under the caller's scope — a merchant
 * gets its own account, ops its branch, admin/finance everything (§5). Never
 * computed in the browser from a page of rows.
 */
export async function parcelSummary(scope: Principal, now: Date = new Date()): Promise<ParcelSummary> {
  const where = scopeFilter(scope);
  const dayStart = new Date(`${colomboDate(now)}T00:00:00+05:30`);
  const since = new Date(now.getTime() - 30 * 86_400_000);
  const terminal = TERMINAL_LIST as unknown as string[];

  const [byStatus, [today], [open], windowRows] = await Promise.all([
    statusCounts(scope),
    db
      .select({ value: count() })
      .from(parcel)
      .where(and(where, sql`${parcel.createdAt} >= ${Math.floor(dayStart.getTime() / 1000)}`)),
    db
      .select({
        value: count(),
        cod: sql<number>`coalesce(sum(${parcel.codAmountCents}), 0)`,
      })
      .from(parcel)
      .where(and(where, sql`${parcel.status} not in (${sql.join(terminal.map((t) => sql`${t}`), sql`, `)})`)),
    db
      .select({
        toStatus: parcelEvent.toStatus,
        value: sql<number>`count(distinct ${parcel.id})`,
        cod: sql<number>`coalesce(sum(${parcel.codAmountCents}), 0)`,
      })
      .from(parcelEvent)
      .innerJoin(parcel, eq(parcel.id, parcelEvent.parcelId))
      .where(
        and(
          where,
          inArray(parcelEvent.toStatus, ["Delivered", "RTOInitiated"]),
          sql`${parcelEvent.ts} >= ${Math.floor(since.getTime() / 1000)}`,
        ),
      )
      .groupBy(parcelEvent.toStatus),
  ]);
  const delivered = windowRows.find((r) => r.toStatus === "Delivered");
  const rto = windowRows.find((r) => r.toStatus === "RTOInitiated");

  return {
    byStatus,
    total: byStatus.reduce((n, r) => n + r.count, 0),
    bookedToday: today?.value ?? 0,
    open: open?.value ?? 0,
    codOpenCents: Number(open?.cod ?? 0),
    last30d: {
      delivered: Number(delivered?.value ?? 0),
      deliveredCodCents: Number(delivered?.cod ?? 0),
      returnsStarted: Number(rto?.value ?? 0),
    },
    generatedAt: now.toISOString(),
  };
}

/** Colombo calendar day of a unix-seconds column, in SQL (fixed +05:30, §9). */
const colomboDay = (column: unknown) => process.env.DATABASE_DRIVER === "mysql"
  ? sql<string>`date(from_unixtime(${column} + 19800))`
  : sql<string>`date(${column} + 19800, 'unixepoch')`;

export interface TrendDay {
  /** YYYY-MM-DD, Asia/Colombo. */
  date: string;
  booked: number;
  /** COD declared on the parcels booked that day. Integer cents. */
  bookedCodCents: number;
  delivered: number;
  /** COD declared on the parcels delivered that day. Integer cents. */
  deliveredCodCents: number;
  /** Parcels with a failed delivery attempt that day. */
  attempted: number;
  /** Parcels sent into return-to-origin that day. */
  rto: number;
}

export interface ParcelTrends {
  days: TrendDay[];
  totals: Omit<TrendDay, "date">;
  /**
   * delivered ÷ (delivered + failed attempts) over the window, as a whole
   * percentage — null when the window has neither, rather than a fake 0 %.
   */
  successPct: number | null;
  generatedAt: string;
}

/**
 * Daily throughput for the dashboard charts, aggregated in SQL under the
 * caller's §5 scope. Booked is counted from the parcel's creation; delivered,
 * failed attempts and RTO from the append-only event log (distinct parcels
 * per day, so a retried scan never counts twice). Every day in the window is
 * returned, including empty ones, so a chart never silently skips a day.
 */
export async function parcelTrends(
  scope: Principal,
  days: number,
  now: Date = new Date(),
): Promise<ParcelTrends> {
  const span = Math.min(Math.max(Math.trunc(days), 1), 90);
  const today = colomboDate(now);
  const first = addDays(today, -(span - 1));
  const since = Math.floor(new Date(`${first}T00:00:00+05:30`).getTime() / 1000);
  const where = scopeFilter(scope);

  const [bookedRows, outcomeRows] = await Promise.all([
    db
      .select({
        day: colomboDay(parcel.createdAt),
        value: count(),
        cod: sql<number>`coalesce(sum(${parcel.codAmountCents}), 0)`,
      })
      .from(parcel)
      .where(and(where, sql`${parcel.createdAt} >= ${since}`))
      .groupBy(colomboDay(parcel.createdAt)),
    db
      .select({
        day: colomboDay(parcelEvent.ts),
        toStatus: parcelEvent.toStatus,
        value: sql<number>`count(distinct ${parcel.id})`,
        cod: sql<number>`coalesce(sum(${parcel.codAmountCents}), 0)`,
      })
      .from(parcelEvent)
      .innerJoin(parcel, eq(parcel.id, parcelEvent.parcelId))
      .where(
        and(
          where,
          inArray(parcelEvent.toStatus, ["Delivered", "DeliveryAttempted", "RTOInitiated"]),
          sql`${parcelEvent.ts} >= ${since}`,
        ),
      )
      .groupBy(colomboDay(parcelEvent.ts), parcelEvent.toStatus),
  ]);

  const byDay = new Map<string, TrendDay>();
  for (let i = 0; i < span; i += 1) {
    const date = addDays(first, i);
    byDay.set(date, { date, booked: 0, bookedCodCents: 0, delivered: 0, deliveredCodCents: 0, attempted: 0, rto: 0 });
  }
  for (const row of bookedRows) {
    const day = byDay.get(row.day);
    if (!day) continue;
    day.booked = Number(row.value);
    day.bookedCodCents = Number(row.cod);
  }
  for (const row of outcomeRows) {
    const day = byDay.get(row.day);
    if (!day) continue;
    if (row.toStatus === "Delivered") {
      day.delivered = Number(row.value);
      day.deliveredCodCents = Number(row.cod);
    } else if (row.toStatus === "DeliveryAttempted") day.attempted = Number(row.value);
    else if (row.toStatus === "RTOInitiated") day.rto = Number(row.value);
  }

  const list = [...byDay.values()];
  const totals = list.reduce(
    (t, d) => ({
      booked: t.booked + d.booked,
      bookedCodCents: t.bookedCodCents + d.bookedCodCents,
      delivered: t.delivered + d.delivered,
      deliveredCodCents: t.deliveredCodCents + d.deliveredCodCents,
      attempted: t.attempted + d.attempted,
      rto: t.rto + d.rto,
    }),
    { booked: 0, bookedCodCents: 0, delivered: 0, deliveredCodCents: 0, attempted: 0, rto: 0 },
  );
  const outcomes = totals.delivered + totals.attempted;
  return {
    days: list,
    totals,
    successPct: outcomes === 0 ? null : Math.round((totals.delivered / outcomes) * 100),
    generatedAt: now.toISOString(),
  };
}

/**
 * Network split by accountable branch — the admin dashboard's branch chart.
 * Branch names belong to identity; the caller resolves them.
 */
export async function branchSplit(): Promise<{ branchId: string; open: number; closed: number }[]> {
  const terminal = TERMINAL_LIST as unknown as string[];
  const rows = await db
    .select({
      branchId: parcel.branchId,
      open: sql<number>`sum(case when ${parcel.status} not in (${sql.join(terminal.map((t) => sql`${t}`), sql`, `)}) then 1 else 0 end)`,
      total: count(),
    })
    .from(parcel)
    .groupBy(parcel.branchId);
  return rows.map((r) => ({
    branchId: r.branchId,
    open: Number(r.open ?? 0),
    closed: Number(r.total) - Number(r.open ?? 0),
  }));
}

/**
 * Busiest merchants by parcels booked in the window, with COD declared on
 * them. Merchant names belong to the merchants module; the caller resolves them.
 */
export async function topMerchants(
  days: number,
  limit: number,
  now: Date = new Date(),
): Promise<{ merchantId: string; parcels: number; codCents: number }[]> {
  const first = addDays(colomboDate(now), -(Math.max(days, 1) - 1));
  const since = Math.floor(new Date(`${first}T00:00:00+05:30`).getTime() / 1000);
  const rows = await db
    .select({
      merchantId: parcel.merchantId,
      parcels: count(),
      cod: sql<number>`coalesce(sum(${parcel.codAmountCents}), 0)`,
    })
    .from(parcel)
    .where(and(sql`${parcel.createdAt} >= ${since}`, isNotNull(parcel.merchantId)))
    .groupBy(parcel.merchantId)
    .orderBy(desc(count()))
    .limit(Math.min(Math.max(limit, 1), 20));
  return rows.flatMap((r) => r.merchantId ? [{
    merchantId: r.merchantId,
    parcels: Number(r.parcels),
    codCents: Number(r.cod),
  }] : []);
}

/** Recent custody events across the branch — the ops live feed. */
export async function recentEvents(scope: Principal, limit = 25) {
  return db
    .select({
      id: parcelEvent.id,
      parcelId: parcelEvent.parcelId,
      awb: parcel.awb,
      fromStatus: parcelEvent.fromStatus,
      toStatus: parcelEvent.toStatus,
      actorName: parcelEvent.actorName,
      actorRole: parcelEvent.actorRole,
      ts: parcelEvent.ts,
    })
    .from(parcelEvent)
    .innerJoin(parcel, eq(parcel.id, parcelEvent.parcelId))
    .where(scopeFilter(scope))
    .orderBy(desc(parcelEvent.ts))
    .limit(limit);
}

/** Parcels a rider is expected to collect — read by the collection module. */
export async function parcelsByIds(ids: string[]): Promise<ParcelRow[]> {
  if (ids.length === 0) return [];
  return db.select().from(parcel).where(inArray(parcel.id, ids));
}

// ----------------------------------------------------------------- write paths

export interface CreateParcelInput {
  merchantId: string;
  initialStatus?: "Booked" | "AtOriginHub";
  /** Physical sticker tracking number typed/scanned by a merchant; omitted for staff auto-mint. */
  awb?: string | null;
  branchId: string;
  weightGrams: number;
  lengthCm?: number | null;
  widthCm?: number | null;
  heightCm?: number | null;
  declaredValueCents: number;
  codAmountCents: number;
  additionalAmountCents?: number;
  additionalAmountReason?: string | null;
  codIncludesDeliveryCharge?: boolean;
  originAddress: string;
  originLat?: number | null;
  originLng?: number | null;
  consigneeName: string;
  consigneePhone: string;
  destAddress: string;
  destLat?: number | null;
  destLng?: number | null;
  destZoneId?: string | null;
}

/**
 * Books a parcel at the requested starting custody state and gets its genesis
 * parcel_event, so every parcel has a complete custody chain from row one.
 */
export async function createParcel(
  input: CreateParcelInput,
  actor: Principal,
): Promise<ParcelDetail> {
  if (!Number.isSafeInteger(input.weightGrams) || input.weightGrams <= 0) {
    errors.badRequest("Parcel weight must be a positive integer number of grams.");
  }
  const volumetricWeight = input.lengthCm && input.widthCm && input.heightCm
    ? volumetricGrams(input.lengthCm, input.widthCm, input.heightCm, DEFAULT_VOLUMETRIC_DIVISOR_CM3_PER_KG)
    : 0;
  const chargeableWeight = Math.max(input.weightGrams, volumetricWeight);
  if (chargeableWeight > MAX_ACCEPTED_WEIGHT_GRAMS) {
    errors.badRequest(chargeableWeightLimitMessage(MAX_ACCEPTED_WEIGHT_GRAMS));
  }
  const configuredLimit = await settingValue(SETTING_KEYS.MAX_CHARGEABLE_WEIGHT_GRAMS);
  if (chargeableWeight > configuredLimit) {
    errors.badRequest(chargeableWeightLimitMessage(configuredLimit));
  }
  if (!Number.isInteger(input.codAmountCents) || input.codAmountCents < 0) {
    errors.badRequest("COD must be a non-negative integer number of cents.");
  }
  const additionalAmountCents = input.additionalAmountCents ?? 0;
  if (!Number.isSafeInteger(additionalAmountCents) || additionalAmountCents < 0) {
    errors.badRequest("Additional amount must be a non-negative integer number of cents.");
  }
  const additionalAmountReason = input.additionalAmountReason?.trim() || null;
  if (additionalAmountCents > 0 && (!additionalAmountReason || additionalAmountReason.length < 3)) {
    errors.badRequest("A reason is required when an additional amount is entered.");
  }
  if (additionalAmountCents === 0 && additionalAmountReason) {
    errors.badRequest("Remove the additional amount reason or enter a positive additional amount.");
  }
  const includesDeliveryCharge = input.codIncludesDeliveryCharge === true;
  const initialStatus = input.initialStatus ?? "Booked";
  if (!rolesMayCommand(actor.roles, initialStatus)) {
    errors.forbidden(`Role ${actor.role} may not create parcels at ${initialStatus}.`);
  }
  // §5: a merchant principal books for itself only. Refused, never re-scoped —
  // silently swapping the merchantId would hide a client bug or an attack.
  if (actor.role === "merchant" && input.merchantId !== actor.merchantId) {
    errors.forbidden("A merchant may only book parcels for its own account.", {
      merchantId: input.merchantId,
    });
  }
  const owner = await getMerchant(input.merchantId);
  if (!owner) errors.notFound(`Merchant ${input.merchantId}`);
  const bookingBranch = await identityService.requireActiveBranch(input.branchId);
  if (owner!.branchId !== input.branchId) await identityService.requireActiveBranch(owner!.branchId);
  if (!(await merchantMayBeBookedByDistrict(owner!, actor))) {
    errors.forbidden("This merchant is outside your assigned district.", {
      merchantBranchId: owner!.branchId,
      assignedBranchId: actor.branchId,
    });
  }
  if (owner!.status !== "active") {
    errors.conflict(`Merchant ${owner!.name} is ${owner!.status} and cannot book parcels.`, {
      merchantStatus: owner!.status,
    });
  }
  const configuredPickupRiderId = actor.role === "merchant" ? owner!.pickupRiderId : null;
  const pickupRider = configuredPickupRiderId
    ? (await identityService.listRiders(owner!.branchId)).find((rider) => rider.id === configuredPickupRiderId)
    : undefined;
  if (configuredPickupRiderId && !pickupRider) {
    errors.conflict(
      "The preferred pickup Rider is no longer active in this merchant's branch/hub. Contact NatEx to update the assignment before booking.",
      { riderId: configuredPickupRiderId },
    );
  }
  if (input.codAmountCents > 0 && !owner!.codEnabled) {
    errors.badRequest(`Merchant ${owner!.name} is not enabled for cash on delivery.`, {
      codAmountCents: input.codAmountCents,
    });
  }

  // The browser sends the inclusive total. Re-price on the server and persist
  // the split so later rate-card changes never restate booking history.
  let includedDeliveryChargeCents: number | null = null;
  let actualCodAmountCents = input.codAmountCents;
  let inclusiveQuote: Awaited<ReturnType<typeof rateCardService.quoteForMerchant>> | null = null;
  if (includesDeliveryCharge) {
    const originDistrict = districtFromAddress(input.originAddress);
    const destinationDistrict = districtFromAddress(input.destAddress);
    if (!originDistrict || !destinationDistrict) {
      errors.badRequest("Select a valid origin and destination district before including the delivery charge.");
    }
    inclusiveQuote = await rateCardService.quoteForMerchant(input.merchantId, {
      band: originDistrict === destinationDistrict ? "local" : "outstation",
      weightGrams: input.weightGrams,
      lengthCm: input.lengthCm,
      widthCm: input.widthCm,
      heightCm: input.heightCm,
      requested: [],
    });
    includedDeliveryChargeCents = inclusiveQuote.totalCents;
    if (input.codAmountCents < includedDeliveryChargeCents) {
      errors.badRequest("The inclusive COD amount must be at least the applicable delivery charge.", {
        enteredCents: input.codAmountCents,
        deliveryChargeCents: includedDeliveryChargeCents,
      });
    }
    actualCodAmountCents = input.codAmountCents - includedDeliveryChargeCents;
  }

  if (actor.role === "merchant" && !input.awb?.trim()) {
    errors.badRequest("Enter a tracking number from your allocated preprinted stickers.");
  }
  const suppliedAwb = input.awb?.trim().toUpperCase() || null;
  if (suppliedAwb) {
    const availability = await checkMerchantAwb(input.merchantId, suppliedAwb);
    if (!availability.valid) errors.badRequest(availability.reason, { awb: suppliedAwb });
  }

  const now = new Date();
  let row: ParcelRow | undefined;
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const awb = suppliedAwb ?? (await nextUnusedAwbForBooking(input.merchantId, input.branchId)) ?? (await uniqueAwb());
    try {
      row = await db.transaction(async (tx) => {
        await lockAndAssertAwbAvailableForBooking(tx, awb);
        const parcelId = prefixedId("pcl");
        await tx
          .insert(parcel)
          .values({
            id: parcelId,
            awb,
            merchantId: input.merchantId,
            branchId: input.branchId,
            originBranchId: input.branchId,
            status: initialStatus,
            weightGrams: input.weightGrams,
            lengthCm: input.lengthCm ?? null,
            widthCm: input.widthCm ?? null,
            heightCm: input.heightCm ?? null,
            declaredValueCents: input.declaredValueCents,
            codAmountCents: actualCodAmountCents,
            additionalAmountCents,
            additionalAmountReason,
            codIncludesDeliveryCharge: includesDeliveryCharge,
            deliveryChargeIncludedCents: includedDeliveryChargeCents,
            originAddress: input.originAddress,
            originLat: input.originLat ?? null,
            originLng: input.originLng ?? null,
            consigneeName: input.consigneeName,
            consigneePhone: input.consigneePhone,
            destAddress: input.destAddress,
            destLat: input.destLat ?? null,
            destLng: input.destLng ?? null,
            destZoneId: input.destZoneId ?? null,
            createdAt: now,
            updatedAt: now,
          });
        const [saved] = await tx.select().from(parcel).where(eq(parcel.id, parcelId)).limit(1);
        if (!saved) throw new Error("The parcel booking was not saved.");
        if ((includesDeliveryCharge && inclusiveQuote && bookingBranch) || additionalAmountCents > 0) {
          await createRetailChargeInTransaction(tx, {
            parcelId: saved.id,
            awb,
            branchId: input.branchId,
            branchName: bookingBranch.name,
            payer: "recipient",
            amountCents: (includedDeliveryChargeCents ?? 0) + additionalAmountCents,
            additionalAmountCents,
            additionalAmountReason,
            pricingSnapshot: {
              kind: includesDeliveryCharge ? "cod_inclusive_delivery_charge" : "additional_handling_charge",
              additionalAmountCents,
              additionalAmountReason,
              enteredCents: input.codAmountCents,
              actualCodCents: actualCodAmountCents,
              deliveryChargeCents: includedDeliveryChargeCents ?? 0,
              ...inclusiveQuote,
            },
            senderName: owner!.contactName,
            senderPhone: owner!.contactPhone,
            senderAddress: input.originAddress,
            recipientName: input.consigneeName,
            recipientPhone: input.consigneePhone,
            destinationAddress: input.destAddress,
            createdById: actor.userId,
            createdByName: actor.name,
            createdByRole: actor.role,
            requestId: `${saved.id}:inclusive-delivery-charge`,
          });
        }
        await appendParcelEvent({
          parcelId: saved.id,
          fromStatus: null,
          toStatus: initialStatus,
          actor,
          notes: initialStatus === "AtOriginHub"
            ? "Parcel booked and marked At Origin Hub by the counter operator."
            : "Parcel booked.",
        }, tx);
        // Booking creates the record and custody event only. Tracking-number
        // SMS is disabled; delivery/POD communications use their own flow.
        return saved;
      });
      break;
    } catch (error) {
      const message = errorChainText(error);
      const duplicateAwb = message.includes("parcels_parcel.awb") ||
        (message.includes("UNIQUE constraint failed") && message.includes("awb"));
      if (!duplicateAwb) throw error;
      if (suppliedAwb) errors.conflict("This tracking number was just used by another booking. Scan or enter a different sticker.", { awb: suppliedAwb });
    }
  }
  if (!row) return errors.conflict("Could not allocate a unique tracking number. Retry the booking.");

  // Merchant bookings with a configured default Rider are automatically added
  // to that Rider's open pickup manifest. Custody still requires Rider scan and
  // formal handover through the collection workflow.
  if (initialStatus === "Booked" && actor.role === "merchant" && owner!.pickupRiderId && pickupRider) {
    const assignment = await addBookingToAutoManifest({
      merchantId: owner!.id,
      merchantName: owner!.name,
      branchId: owner!.branchId,
      riderId: pickupRider.id,
      parcelId: row!.id,
      awb: row!.awb,
    });
    if (assignment.added) {
      await enqueue("notify.dispatch", {
        templateKey: "pickup.rider_parcel_assigned",
        vars: {
          merchantName: owner!.name,
          awb: row!.awb,
          manifestCode: assignment.code,
          pickupDate: colomboDate(),
        },
        toPhone: pickupRider.phone,
        toUserId: pickupRider.id,
        pushToken: pickupRider.pushToken,
        parcelId: row!.id,
        awb: row!.awb,
        merchantId: owner!.id,
      });
    }
  }

  return {
    parcel: row!,
    timeline: await db
      .select()
      .from(parcelEvent)
      .where(eq(parcelEvent.parcelId, row!.id))
      .orderBy(asc(parcelEvent.ts)),
    legalNext: legalNext(initialStatus),
    commandable: legalNext(initialStatus).filter((to) =>
      isGenericallyCommandable(initialStatus, to, actor.roles),
    ),
    readOnlyReason: null,
  };
}

export interface RetailCounterBookingInput {
  requestId: string;
  branchId: string;
  rateCardVersionId: string;
  awb?: string | null;
  weightGrams: number;
  lengthCm?: number | null;
  widthCm?: number | null;
  heightCm?: number | null;
  description: string;
  declaredValueCents: number | null;
  senderName: string;
  senderPhone: string;
  senderAddress?: string | null;
  payer: "sender" | "recipient";
  paymentMethod?: "cash" | "bank_transfer" | "qr" | "card";
  externalReference?: string | null;
  discountCents?: number;
  additionalAmountCents?: number;
  additionalAmountReason?: string | null;
  cashReceivedCents?: number | null;
  consigneeName: string;
  consigneePhone: string;
  destAddress: string;
  destLat?: number | null;
  destLng?: number | null;
  destZoneId?: string | null;
}

export interface RetailCounterBookingResult extends ParcelDetail {
  freightCharge: FreightChargeRow;
  paidReceipt: FreightEntryRow | null;
}

/**
 * Walk-in booking has no merchant owner and no COD. A sender-paid freight
 * receipt is created with the charge in one transaction; the branch then records
 * Booked → PickedUp → AtOriginHub through the same state machine as every parcel.
 */
export async function createRetailCounterBooking(
  input: RetailCounterBookingInput,
  actor: Principal,
): Promise<RetailCounterBookingResult> {
  const canAcceptAcrossBranches = actor.role === "admin" || actor.role === "gom" || isUltimateAdminRole(actor.role);
  if (!isOperationsRole(actor) && !canAcceptAcrossBranches) {
    errors.forbidden("Only branch Operations or Admin may accept a retail counter parcel.");
  }
  if (!canAcceptAcrossBranches && input.branchId !== actor.branchId) {
    errors.forbidden("A branch operator may only book a retail parcel at their own branch.");
  }
  if (input.requestId.trim().length < 8) errors.badRequest("A valid booking request id is required.");
  if (!Number.isSafeInteger(input.weightGrams) || input.weightGrams <= 0) {
    errors.badRequest("Parcel weight must be a positive integer number of grams.");
  }
  if (input.weightGrams > MAX_ACCEPTED_WEIGHT_GRAMS) {
    errors.badRequest("Parcels over 30 kg cannot be accepted.");
  }
  if (input.declaredValueCents !== null && (!Number.isSafeInteger(input.declaredValueCents) || input.declaredValueCents < 0)) {
    errors.badRequest("Declared value must be a non-negative integer number of cents.");
  }
  if (input.description.trim().length < 3 || input.description.trim().length > 500) {
    errors.badRequest("Describe the parcel contents in 3 to 500 characters.");
  }
  if (input.senderName.trim().length < 2 || input.consigneeName.trim().length < 2) {
    errors.badRequest("Enter both sender and recipient names.");
  }
  if (input.senderPhone.replace(/\D/g, "").length < 9 || input.consigneePhone.replace(/\D/g, "").length < 9) {
    errors.badRequest("Enter valid contact phone numbers for the sender and recipient.");
  }
  if (!input.destAddress.trim()) errors.badRequest("A delivery address is required.");
  if (input.payer === "sender") {
    if (!input.paymentMethod) errors.badRequest("Choose how the sender paid courier freight.");
    if (input.paymentMethod !== "cash" && (input.externalReference?.trim().length ?? 0) < 3) {
      errors.badRequest("Enter the bank, QR or card payment reference.");
    }
  }
  const additionalAmountCents = input.additionalAmountCents ?? 0;
  if (!Number.isSafeInteger(additionalAmountCents) || additionalAmountCents < 0) {
    errors.badRequest("Additional amount must be a non-negative integer number of cents.");
  }
  const additionalAmountReason = input.additionalAmountReason?.trim() || null;
  if (additionalAmountCents > 0 && (!additionalAmountReason || additionalAmountReason.length < 3)) {
    errors.badRequest("A reason is required when an additional amount is entered.");
  }
  if (additionalAmountCents === 0 && additionalAmountReason) {
    errors.badRequest("Remove the additional amount reason or enter a positive additional amount.");
  }
  const discountCents = input.discountCents ?? 0;
  if (!Number.isSafeInteger(discountCents) || discountCents < 0) {
    errors.badRequest("Discount must be a non-negative amount in whole cents.");
  }
  if (input.cashReceivedCents != null && (!Number.isSafeInteger(input.cashReceivedCents) || input.cashReceivedCents < 0 || input.cashReceivedCents > 10_000_000_000)) {
    errors.badRequest("Cash received must be a non-negative amount in whole cents.");
  }
  const senderPaysCash = input.payer === "sender" && input.paymentMethod === "cash";
  if (senderPaysCash && input.cashReceivedCents == null) {
    errors.badRequest("Enter the cash amount received.");
  }
  if (!senderPaysCash && input.cashReceivedCents != null) {
    errors.badRequest("Cash received is recorded only when the sender pays cash at the counter.");
  }
  const branch = await identityService.requireActiveBranch(input.branchId);

  const suppliedAwb = input.awb?.trim().toUpperCase() || null;
  if (suppliedAwb) {
    const availability = await checkBranchAwb(branch!.id, suppliedAwb);
    if (!availability.valid) errors.badRequest(availability.reason, { awb: suppliedAwb });
  }

  const finishIntake = async (parcelId: string) => {
    let current = await getParcelById(parcelId);
    if (!current) errors.notFound(`Parcel ${parcelId}`);
    if (current!.status === "Booked") {
      await transitionParcel({
        awbOrId: current!.awb,
        to: "PickedUp",
        notes: `Walk-in parcel accepted from sender at ${branch!.name}.`,
        clientId: `${input.requestId}:counter-accepted`,
      }, actor);
      current = await getParcelById(parcelId);
    }
    if (current?.status === "PickedUp") {
      await transitionParcel({
        awbOrId: current.awb,
        to: "AtOriginHub",
        notes: `Counter intake scanned into ${branch!.name}.`,
        clientId: `${input.requestId}:counter-origin-hub`,
      }, actor);
      current = await getParcelById(parcelId);
    }
    return current!;
  };

  let charge = await chargeByRequest(input.requestId);
  let parcelRow: ParcelRow | null = charge ? await getParcelById(charge.parcelId) : null;
  if (charge && !parcelRow) throw new Error("Freight booking exists without its parcel; investigate the integrity incident.");

  if (!charge) {
    const priceQuote = await rateCardService.quoteForCounter(branch!.id, {
      weightGrams: input.weightGrams,
      lengthCm: input.lengthCm,
      widthCm: input.widthCm,
      heightCm: input.heightCm,
      destinationAddress: input.destAddress,
    });
    if (priceQuote.version.id !== input.rateCardVersionId) {
      errors.conflict("The Counter rate card changed after the price was quoted. Refresh the quote and review the new amount.");
    }
    if (discountCents >= priceQuote.totalCents) {
      errors.badRequest("Discount must be less than the rate-card courier charge.");
    }
    const baseChargeCents = priceQuote.totalCents - discountCents;
    const chargeAmountCents = baseChargeCents + additionalAmountCents;
    const cashReceivedCents = senderPaysCash ? input.cashReceivedCents! : null;
    if (senderPaysCash && cashReceivedCents! < chargeAmountCents) {
      errors.badRequest("Cash received must cover the discounted courier charge.", { amountDueCents: chargeAmountCents });
    }
    const pricingSnapshot = {
      ...priceQuote,
      discountCents,
      baseChargeCents,
      additionalAmountCents,
      additionalAmountReason,
      chargedCents: chargeAmountCents,
      cashReceivedCents,
      changeCents: cashReceivedCents === null ? null : cashReceivedCents - chargeAmountCents,
    };
    let created = false;
    for (let attempt = 0; attempt < 12 && !created; attempt += 1) {
      const awb = suppliedAwb ?? (await nextUnusedAwbForBooking(null, branch!.id)) ?? (await uniqueAwb());
      const id = prefixedId("pcl");
      try {
        const result = await db.transaction(async (tx) => {
          await tx.insert(parcel).values({
            id,
            awb,
            merchantId: null,
            branchId: branch!.id,
            originBranchId: branch!.id,
            status: "Booked",
            weightGrams: input.weightGrams,
            lengthCm: input.lengthCm ?? null,
            widthCm: input.widthCm ?? null,
            heightCm: input.heightCm ?? null,
            description: input.description.trim(),
            declaredValueCents: input.declaredValueCents,
            codAmountCents: 0,
            additionalAmountCents,
            additionalAmountReason,
            originAddress: branch!.address,
            originLat: branch!.lat,
            originLng: branch!.lng,
            consigneeName: input.consigneeName.trim(),
            consigneePhone: input.consigneePhone.trim(),
            destAddress: input.destAddress.trim(),
            destLat: input.destLat ?? null,
            destLng: input.destLng ?? null,
            destZoneId: input.destZoneId ?? null,
            createdAt: new Date(),
            updatedAt: new Date(),
          });
          const [saved] = await tx.select().from(parcel).where(eq(parcel.id, id)).limit(1);
          await appendParcelEvent({
            parcelId: id,
            fromStatus: null,
            toStatus: "Booked",
            actor,
            notes: `Walk-in freight booking at ${branch!.name}.`,
            clientId: `${input.requestId}:counter-booked`,
          }, tx);
          const freight = await createRetailChargeInTransaction(tx, {
            parcelId: id,
            awb,
            branchId: branch!.id,
            branchName: branch!.name,
            payer: input.payer,
            amountCents: chargeAmountCents,
            additionalAmountCents,
            additionalAmountReason,
            pricingSnapshot,
            senderName: input.senderName,
            senderPhone: input.senderPhone,
            senderAddress: input.senderAddress,
            recipientName: input.consigneeName,
            recipientPhone: input.consigneePhone,
            destinationAddress: input.destAddress,
            createdById: actor.userId,
            createdByName: actor.name,
            createdByRole: actor.role,
            requestId: input.requestId,
            paymentMethod: input.paymentMethod,
            externalReference: input.externalReference,
          });
          return { parcel: saved!, ...freight };
        });
        parcelRow = result.parcel;
        charge = result.charge;
        created = true;
      } catch (error) {
        const message = errorChainText(error);
        if (message.includes("booking_request_id")) {
          charge = await chargeByRequest(input.requestId);
          if (charge) {
            parcelRow = await getParcelById(charge.parcelId);
            created = Boolean(parcelRow);
            break;
          }
        }
        const duplicateAwb = message.includes("parcels_parcel.awb") ||
          (message.includes("UNIQUE constraint failed") && message.includes("awb"));
        if (!duplicateAwb) throw error;
        if (suppliedAwb) errors.conflict("This tracking number was just used by another booking. Scan or enter a different branch sticker.", { awb: suppliedAwb });
      }
    }
    if (!created || !charge || !parcelRow) return errors.conflict("Could not reserve a unique branch tracking number. Retry the booking.");
  }

  parcelRow = await finishIntake(parcelRow!.id);
  const timeline = await db.select().from(parcelEvent)
    .where(eq(parcelEvent.parcelId, parcelRow!.id))
    .orderBy(asc(parcelEvent.ts));
  const entries = await entriesForCharge(charge!.id);
  const paidReceipt = entries.find((entry) => entry.entryType === "collection" && entry.payer === "sender") ?? null;
  return {
    parcel: parcelRow!,
    timeline,
    legalNext: legalNext(parcelRow!.status as ParcelStatus),
    commandable: legalNext(parcelRow!.status as ParcelStatus).filter((to) =>
      isGenericallyCommandable(parcelRow!.status as ParcelStatus, to, actor.roles),
    ),
    readOnlyReason: null,
    freightCharge: charge!,
    paidReceipt,
  };
}

export interface TransitionInput {
  /** tracking number or internal id. tracking number is what scanners produce. */
  awbOrId: string;
  to: ParcelStatus;
  lat?: number | null;
  lng?: number | null;
  notes?: string | null;
  /** Client-minted ULID so an offline replay dedupes (§7). */
  clientId?: string | null;
}

/**
 * Evidence an owning workflow attaches to a guarded transition (§6). Passed as
 * a separate argument, never read from a request or sync payload, so a client
 * cannot claim a POD it never captured by adding a field to its JSON.
 */
export interface TransitionGuards {
  /** Id of the POD row the delivery/RTO workflow wrote first. */
  podId?: string;
  /** Id of the trip whose sealed bags are departing. */
  tripId?: string;
  /** Internal delivery-service authorization; never accepted from a route payload. */
  riderRetryCaseId?: string;
}

export interface TransitionResult {
  parcel: ParcelRow;
  event: ParcelEventRow;
  /** True when this exact clientId event was already recorded. */
  deduped: boolean;
}

export type TransitionTransactionHook = (
  tx: DbTransaction,
  before: ParcelRow,
  after: ParcelRow,
  event: ParcelEventRow,
) => Promise<void>;

/**
 * THE choke point. Every status change in the system goes through here:
 *
 *   1 the parcel must exist and be visible to the caller's branch scope
 *   2 the transition must be in the legal table, else 422 + current state (§6)
 *   3 the caller's role must be permitted to command that transition (§6)
 *   4 the transition must be exposed in this milestone (§10, no scaffolding ahead)
 *   5 status UPDATE and parcel_event INSERT happen together — never one alone
 *   6 downstream work (SMS, projections) is enqueued on the outbox, not sent here
 */
export async function transitionParcel(
  input: TransitionInput,
  actor: Principal,
  guards: TransitionGuards = {},
  transactionHook?: TransitionTransactionHook,
): Promise<TransitionResult> {
  const row =
    (await getParcelByAwb(input.awbOrId)) ?? (await getParcelById(input.awbOrId));
  if (!row) errors.notFound(`Parcel ${input.awbOrId}`);
  await assertVisible(row!, actor);

  const from = row!.status as ParcelStatus;
  const to = input.to;

  // Offline dedupe: the same client-minted event id is never applied twice (§7).
  if (input.clientId) {
    const [seen] = await db
      .select()
      .from(parcelEvent)
      .where(
        and(eq(parcelEvent.clientId, input.clientId), eq(parcelEvent.parcelId, row!.id)),
      );
    if (seen) return { parcel: row!, event: seen, deduped: true };
  }

  if (from === to) {
    errors.conflict(`Parcel ${row!.awb} is already ${to}.`, {
      awb: row!.awb,
      currentStatus: from,
    });
  }

  if (isTerminal(from)) {
    // "Terminal states are immutable — corrections are reversal events, never edits."
    errors.illegalTransition(row!.awb, from, to, []);
  }

  if (!isLegalTransition(from, to)) {
    errors.illegalTransition(row!.awb, from, to, [...legalNext(from)]);
  }

  const authorizedRiderRetry =
    actor.roles.includes("rider") &&
    from === "DeliveryAttempted" &&
    to === "OutForDelivery" &&
    Boolean(guards.riderRetryCaseId);
  if (!rolesMayCommand(actor.roles, to) && !authorizedRiderRetry) {
    errors.forbidden(`Role ${actor.role} may not move a parcel to ${to}.`, {
      awb: row!.awb,
      requiredRoles: [...TRANSITION_ROLES[to]],
      attemptedStatus: to,
    });
  }

  if (!isEnabled(to)) {
    errors.badRequest(
      `Transition to ${to} is not exposed yet — it unlocks in Milestone ${milestoneFor(to)}.`,
      {
        awb: row!.awb,
        currentStatus: from,
        attemptedStatus: to,
        unlocksInMilestone: milestoneFor(to),
      },
    );
  }

  // §6 workflow guards. The generic transition endpoint and the sync
  // "parcel.transition" op never pass guards, so they cannot reach these.
  if (requiresPod(to) && !guards.podId) {
    errors.illegalTransition(row!.awb, from, to, [...legalNext(from)].filter((s) => !requiresPod(s)), {
      reason: "pod-required",
      detail: `${to} requires proof of delivery — use the delivery workflow.`,
    });
  }
  if (requiresSealedBag(from, to) && !guards.tripId) {
    errors.illegalTransition(row!.awb, from, to, [...legalNext(from)].filter((s) => !requiresSealedBag(from, s)), {
      reason: "sealed-bag-required",
      detail: "Bagged → InTransit requires the bag to be sealed and loaded on a departing trip.",
    });
  }

  const result = await db.transaction(async (tx): Promise<TransitionResult> => {
    const [latest] = await tx.select().from(parcel).where(eq(parcel.id, row!.id)).limit(1);
    if (!latest) errors.notFound(`Parcel ${input.awbOrId}`);
    if (input.clientId) {
      const [seen] = await tx.select().from(parcelEvent).where(and(
        eq(parcelEvent.clientId, input.clientId),
        eq(parcelEvent.parcelId, row!.id),
      )).limit(1);
      if (seen) return { parcel: latest!, event: seen, deduped: true };
    }
    if (latest!.status !== from) {
      errors.conflict(`Parcel ${row!.awb} changed state concurrently. Re-read and retry.`, {
        awb: row!.awb,
        currentStatus: latest!.status,
      });
    }
    await assertVisible(latest!, actor);
    const now = new Date();
    const updateResult = await tx
      .update(parcel)
      .set({
        status: to,
        updatedAt: now,
        codLockedAt: locksCod(to) ? now : latest!.codLockedAt,
        branchId: latest!.branchId,
      })
      .where(and(eq(parcel.id, latest!.id), eq(parcel.status, from)));
    const affectedRows = Array.isArray(updateResult)
      ? Number(updateResult[0]?.affectedRows ?? updateResult[0]?.rowsAffected ?? 0)
      : Number(updateResult?.affectedRows ?? updateResult?.rowsAffected ?? 0);
    const updated = affectedRows > 0
      ? (await tx.select().from(parcel).where(eq(parcel.id, latest!.id)).limit(1))[0]
      : undefined;
    if (!updated) errors.conflict(`Parcel ${row!.awb} changed state concurrently. Re-read and retry.`, { awb: row!.awb });
    const event = await appendParcelEvent({
      parcelId: row!.id,
      fromStatus: from,
      toStatus: to,
      actor,
      lat: input.lat,
      lng: input.lng,
      notes: input.notes,
      clientId: input.clientId,
    }, tx);
    await transactionHook?.(tx, latest!, updated!, event);
    return { parcel: updated!, event, deduped: false };
  });

  if (!result.deduped) {
    await enqueue("parcel.status_changed", {
      parcelId: row!.id,
      awb: row!.awb,
      from,
      to,
      consigneePhone: row!.consigneePhone,
    });
  }

  return result;
}

/** Return a dispatched stop only after a hub operator physically verifies it. */
export async function returnOutForDeliveryToHub(
  input: {
    awbOrId: string;
    targetStatus: "AtOriginHub" | "AtDestHub" | "DeliveryAttempted";
    runsheetCode: string;
    reason: string;
  },
  actor: Principal,
): Promise<TransitionResult> {
  if (input.reason.trim().length < 10) errors.badRequest("A physical verification reason is required (at least 10 characters).");
  if (!["transport", "ops", "admin", "gom", "super_admin", "nos_admin"].includes(actor.role)) {
    errors.forbidden("Only a hub manager or operations supervisor may return a dispatched parcel to a hub.");
  }
  const row = (await getParcelByAwb(input.awbOrId)) ?? (await getParcelById(input.awbOrId));
  if (!row) errors.notFound(`Parcel ${input.awbOrId}`);
  await assertVisible(row!, actor);
  const [lastEvent] = await db.select().from(parcelEvent)
    .where(eq(parcelEvent.parcelId, row!.id)).orderBy(desc(parcelEvent.ts)).limit(1);
  if (row!.status !== "OutForDelivery") {
    errors.conflict(`${row!.awb} is ${row!.status}; only an OutForDelivery stop can be returned.`);
  }
  const auditedPreviousStatus = lastEvent?.fromStatus;
  if (!auditedPreviousStatus || !["AtOriginHub", "AtDestHub", "DeliveryAttempted"].includes(auditedPreviousStatus)) {
    errors.conflict(`${row!.awb} has no supported audited pre-dispatch state; transfer cannot proceed safely.`, {
      previousStatus: auditedPreviousStatus ?? null,
    });
  }
  // The append-only event history is authoritative. Do not let a stale or
  // incorrectly selected UI value block a valid audited return.
  const targetStatus = auditedPreviousStatus as "AtOriginHub" | "AtDestHub" | "DeliveryAttempted";

  const result = await db.transaction(async (tx): Promise<TransitionResult> => {
    const [latest] = await tx.select().from(parcel).where(eq(parcel.id, row!.id)).limit(1);
    if (!latest) errors.notFound(`Parcel ${input.awbOrId}`);
    if (latest!.status !== "OutForDelivery") errors.conflict(`${row!.awb} changed state; refresh and retry.`);
    const updateResult = await tx.update(parcel).set({ status: targetStatus, updatedAt: new Date() })
      .where(and(eq(parcel.id, row!.id), eq(parcel.status, "OutForDelivery")));
    const updated = Array.isArray(updateResult)
      ? updateResult[0]
      : Number(updateResult?.affectedRows ?? 0) > 0
        ? (await tx.select().from(parcel).where(eq(parcel.id, row!.id)).limit(1))[0]
        : undefined;
    if (!updated) errors.conflict(`${row!.awb} changed state; refresh and retry.`);
    const event = await appendParcelEvent({
      parcelId: row!.id,
      fromStatus: "OutForDelivery",
      toStatus: targetStatus,
      actor,
      notes: `Returned from runsheet ${input.runsheetCode} after physical hub verification: ${input.reason.trim()}`,
    }, tx);
    return { parcel: updated!, event, deduped: false };
  });
  await enqueue("parcel.status_changed", {
    parcelId: row!.id, awb: row!.awb, from: "OutForDelivery", to: targetStatus,
    consigneePhone: row!.consigneePhone,
  });
  return result;
}

/** Used by the collection module's handover: many parcels, one transition. */
export async function transitionMany(
  awbOrIds: string[],
  to: ParcelStatus,
  actor: Principal,
  extra: { lat?: number | null; lng?: number | null; notes?: string | null } = {},
  guards: TransitionGuards = {},
): Promise<{ moved: TransitionResult[]; rejected: { awb: string; reason: string }[] }> {
  const moved: TransitionResult[] = [];
  const rejected: { awb: string; reason: string }[] = [];

  for (const ref of awbOrIds) {
    try {
      moved.push(await transitionParcel({ awbOrId: ref, to, ...extra }, actor, guards));
    } catch (err) {
      rejected.push({
        awb: ref,
        reason: err instanceof Error ? err.message : "Unknown error",
      });
    }
  }
  return { moved, rejected };
}

/**
 * Resolve scanned tracking numbers to parcel rows. Returns both what matched and what did
 * not, because an unknown label at a hub is itself an operational event the
 * transport module has to record rather than discard.
 */
export async function resolveAwbs(
  awbs: string[],
): Promise<{ found: ParcelRow[]; unknown: string[] }> {
  const wanted = [...new Set(awbs.map((a) => a.trim().toUpperCase()).filter(Boolean))];
  if (wanted.length === 0) return { found: [], unknown: [] };
  const found = await db.select().from(parcel).where(inArray(parcel.awb, wanted));
  const seen = new Set(found.map((r) => r.awb));
  return { found, unknown: wanted.filter((a) => !seen.has(a)) };
}

/**
 * Move accountability for a parcel to another branch, with a custody event.
 *
 * Called by the transport module when a bag is received at the destination hub:
 * until that scan the origin branch stays accountable (§5 row-level scoping is
 * an accountability model, not just a filter). This does NOT change status —
 * the status transition is a separate call through transitionParcel, so the
 * two facts are never conflated in one silent write.
 */
export async function reassignBranch(
  parcelIds: string[],
  branchId: string,
  actor: Principal,
  notes: string,
): Promise<number> {
  let moved = 0;
  for (const id of parcelIds) {
    const row = await getParcelById(id);
    if (!row || row.branchId === branchId) continue;
    await db
      .update(parcel)
      .set({ branchId, updatedAt: new Date() })
      .where(eq(parcel.id, id));
    await appendParcelEvent({
      parcelId: id,
      fromStatus: row.status as ParcelStatus,
      toStatus: row.status as ParcelStatus,
      actor,
      notes: `${notes} Accountability moved from ${row.branchId} to ${branchId}.`,
    });
    moved += 1;
  }
  return moved;
}

/**
 * Compensate one parcel's exact inbound-bag receipt. This deliberately does not
 * use the generic state machine: it is an admin-only correction guarded by the
 * transport transaction, and it preserves the original event while appending a
 * new AtDestHub → InTransit event.
 */
export async function rollbackDestinationHubReceipt(
  input: {
    parcelId: string;
    expectedAwb: string;
    originHubId: string;
    destinationHubId: string;
    bagCode: string;
    tripCode: string;
    reason: string;
  },
  actor: Principal,
  executor: DbTransaction,
): Promise<Pick<ParcelRow, "id" | "awb" | "status" | "branchId" | "consigneePhone">> {
  if (actor.role !== "admin") errors.forbidden("Only an admin may reverse a bag receipt.");
  const [current] = await executor
    .select({ id: parcel.id, awb: parcel.awb, status: parcel.status, branchId: parcel.branchId })
    .from(parcel)
    .where(eq(parcel.id, input.parcelId))
    .limit(1);
  if (!current) errors.notFound("Parcel");
  if (
    current!.awb !== input.expectedAwb.trim().toUpperCase() ||
    current!.status !== "AtDestHub" ||
    current!.branchId !== input.destinationHubId
  ) {
    errors.conflict("Parcel state changed since the bag receipt; no rollback was applied.", {
      parcelId: input.parcelId,
      expectedAwb: input.expectedAwb,
      currentStatus: current!.status,
      currentBranchId: current!.branchId,
    });
  }

  const receiptNotes = `Received at destination hub out of bag ${input.bagCode}.`;
  const branchMoveNotes =
    `Scanned in at the destination hub out of bag ${input.bagCode}. ` +
    `Accountability moved from ${input.originHubId} to ${input.destinationHubId}.`;
  const events = await executor
    .select({
      id: parcelEvent.id,
      fromStatus: parcelEvent.fromStatus,
      toStatus: parcelEvent.toStatus,
      notes: parcelEvent.notes,
      ts: parcelEvent.ts,
    })
    .from(parcelEvent)
    .where(eq(parcelEvent.parcelId, input.parcelId));
  const receiptEvents = events.filter(
    (event) => event.toStatus === "AtDestHub" && event.notes === receiptNotes,
  );
  if (receiptEvents.length !== 1) {
    errors.conflict("The parcel does not have one unambiguous receipt event for this bag.", {
      parcelId: input.parcelId,
      bagCode: input.bagCode,
    });
  }
  const receiptEvent = receiptEvents[0]!;
  const latestTimestamp = Math.max(...events.map((event) => event.ts.getTime()));
  const latestEvents = events.filter((event) => event.ts.getTime() === latestTimestamp);
  if (
    receiptEvent.ts.getTime() !== latestTimestamp ||
    latestEvents.some(
      (event) =>
        event.id !== receiptEvent.id &&
        !(
          event.fromStatus === "InTransit" &&
          event.toStatus === "InTransit" &&
          event.notes === branchMoveNotes
        ),
    ) ||
    latestEvents.length > 2
  ) {
    errors.conflict("The parcel has later activity after receipt; no rollback was applied.", {
      parcelId: input.parcelId,
      awb: input.expectedAwb,
    });
  }

  const updateResult = await executor
    .update(parcel)
    .set({ status: "InTransit", branchId: input.originHubId, updatedAt: new Date() })
    .where(
      and(
        eq(parcel.id, input.parcelId),
        eq(parcel.status, "AtDestHub"),
        eq(parcel.branchId, input.destinationHubId),
      ),
    )
    ;
  const affectedRows = Array.isArray(updateResult)
    ? Number(
        (updateResult[0] as { affectedRows?: number; rowsAffected?: number } | undefined)?.affectedRows
          ?? (updateResult[0] as { affectedRows?: number; rowsAffected?: number } | undefined)?.rowsAffected
          ?? 0,
      )
    : Number(
        (updateResult as { affectedRows?: number; rowsAffected?: number } | undefined)?.affectedRows
          ?? (updateResult as { affectedRows?: number; rowsAffected?: number } | undefined)?.rowsAffected
          ?? 0,
      );
  const updated = affectedRows > 0
      ? (await executor.select({
      id: parcel.id,
      awb: parcel.awb,
      status: parcel.status,
      branchId: parcel.branchId,
      consigneePhone: parcel.consigneePhone,
      }).from(parcel).where(eq(parcel.id, input.parcelId)).limit(1))[0]
      : undefined;
  if (!updated) errors.conflict("Parcel changed state concurrently; no rollback was applied.");

  await appendParcelEvent(
    {
      parcelId: input.parcelId,
      fromStatus: "AtDestHub",
      toStatus: "InTransit",
      actor,
      notes: `Audited rollback of bag ${input.bagCode} (trip ${input.tripCode}). Reason: ${input.reason.trim()}`,
    },
    executor,
  );
  return updated!;
}

/** Parcels in a given set of statuses at a branch — the hub/bagging work queue. */
export async function parcelsAwaiting(
  statuses: ParcelStatus[],
  scope: Principal,
  limit = 200,
): Promise<ParcelRow[]> {
  const branchScope = isOperationsRole(scope)
    ? (await identityService.operationalBranchScope(scope)) ?? []
    : null;
  const filters = [
    inArray(parcel.status, statuses),
    branchScope?.length ? inArray(parcel.branchId, branchScope) : scopeFilter(scope),
  ].filter(
    (f) => f !== undefined,
  );
  return db
    .select()
    .from(parcel)
    .where(and(...filters))
    .orderBy(asc(parcel.updatedAt))
    .limit(limit);
}

/** Dev/seed helper — inserts a parcel already in a given state with its chain. */
export async function seedParcel(
  input: CreateParcelInput & { awb: string; status: ParcelStatus },
  chain: { status: ParcelStatus; actorName: string; actorRole: string; at: Date }[],
) {
  const id = prefixedId("pcl");
  await db
    .insert(parcel)
    .values({
      id,
      awb: input.awb,
      merchantId: input.merchantId,
      branchId: input.branchId,
      originBranchId: input.branchId,
      status: input.status,
      weightGrams: input.weightGrams,
      lengthCm: input.lengthCm ?? null,
      widthCm: input.widthCm ?? null,
      heightCm: input.heightCm ?? null,
      declaredValueCents: input.declaredValueCents,
      codAmountCents: input.codAmountCents,
      originAddress: input.originAddress,
      originLat: input.originLat ?? null,
      originLng: input.originLng ?? null,
      consigneeName: input.consigneeName,
      consigneePhone: input.consigneePhone,
      destAddress: input.destAddress,
      destLat: input.destLat ?? null,
      destLng: input.destLng ?? null,
      destZoneId: input.destZoneId ?? null,
      createdAt: chain[0]?.at ?? new Date(),
      updatedAt: chain[chain.length - 1]?.at ?? new Date(),
    });
  const [row] = await db.select().from(parcel).where(eq(parcel.id, id)).limit(1);

  let previous: ParcelStatus | null = null;
  for (const step of chain) {
    await db.insert(parcelEvent).values({
      id: prefixedId("pev"),
      parcelId: row!.id,
      fromStatus: previous,
      toStatus: step.status,
      actorName: step.actorName,
      actorRole: step.actorRole,
      ts: step.at,
    });
    previous = step.status;
  }
  return row!;
}

/**
 * Increment the parcel's delivery-attempt counter and return the new total.
 *
 * Owned here because `parcels_parcel` is this module's table (§4). The delivery
 * module counts attempts from its own append-only `delivery_attempt` rows and
 * calls this to keep the denormalised counter on the parcel in step — the
 * counter is what §6's "maximum 3 delivery attempts" rule is read from on the
 * hot path, and what the rider's app shows without a second query.
 *
 * Only failures that the reason code marks `countsAsAttempt` reach here: a
 * flood or a van breakdown is NatEx's failure, not the consignee's.
 */
export async function incrementDeliveryAttempts(
  parcelId: string,
  executor: DbTransaction | typeof db = db,
): Promise<number> {
  await executor
    .update(parcel)
    .set({ deliveryAttempts: sql`${parcel.deliveryAttempts} + 1`, updatedAt: new Date() })
    .where(eq(parcel.id, parcelId));
  const [updated] = await executor.select({ deliveryAttempts: parcel.deliveryAttempts })
    .from(parcel).where(eq(parcel.id, parcelId)).limit(1);
  if (!updated) errors.notFound(`Parcel ${parcelId}`);
  return updated!.deliveryAttempts;
}

/**
 * Correct a consignee's delivery details after an NDR `address_change`
 * instruction, recording the change as a parcel event.
 *
 * The status is deliberately NOT touched: a corrected address and a state
 * change are two separate facts and are never conflated in one silent write
 * (same rule as reassignBranch above).
 */
export async function updateDeliveryDetails(
  parcelId: string,
  patch: {
    destAddress?: string | null;
    consigneePhone?: string | null;
    destLat?: number | null;
    destLng?: number | null;
  },
  actor: Principal,
  notes: string,
): Promise<ParcelRow> {
  const row = await getParcelById(parcelId);
  if (!row) errors.notFound(`Parcel ${parcelId}`);
  await assertVisible(row!, actor);

  const changes: string[] = [];
  if (patch.destAddress && patch.destAddress !== row!.destAddress) {
    changes.push(`address "${row!.destAddress}" → "${patch.destAddress}"`);
  }
  if (patch.consigneePhone && patch.consigneePhone !== row!.consigneePhone) {
    changes.push(`phone ${row!.consigneePhone} → ${patch.consigneePhone}`);
  }
  if (changes.length === 0) return row!;

  await db
    .update(parcel)
    .set({
      destAddress: patch.destAddress ?? row!.destAddress,
      consigneePhone: patch.consigneePhone ?? row!.consigneePhone,
      // A new address invalidates the old coordinates; null is honest.
      destLat: patch.destAddress ? (patch.destLat ?? null) : row!.destLat,
      destLng: patch.destAddress ? (patch.destLng ?? null) : row!.destLng,
      updatedAt: new Date(),
    })
    .where(eq(parcel.id, parcelId));
  const [updated] = await db.select().from(parcel).where(eq(parcel.id, parcelId)).limit(1);

  await appendParcelEvent({
    parcelId,
    fromStatus: row!.status as ParcelStatus,
    toStatus: row!.status as ParcelStatus,
    actor,
    notes: `${notes} Changed: ${changes.join("; ")}.`,
  });

  return updated!;
}

// ------------------------------------------------- delta reads for §7 sync

/**
 * Parcels this principal can see that changed after a watermark, oldest change
 * first (PROJECT.md §7: "fetch changes since the client's cursor — never the
 * whole dataset").
 *
 * Lives here, not in modules/sync, because §4 forbids another module reading
 * parcels_*. The sync module calls this and owns only the cursor arithmetic.
 *
 * Ordered ASC by `updatedAt` on purpose: the caller advances its cursor to the
 * last row it actually received, so a page boundary can never skip a record.
 * `limit` is a page size, not a filter — `hasMore` tells the client to pull
 * again immediately rather than wait for the next reconnect.
 */
export async function parcelsChangedSince(
  scope: Principal,
  sinceMs: number,
  limit = 200,
): Promise<{ rows: ParcelRow[]; hasMore: boolean; watermarkMs: number }> {
  const pageSize = Math.min(Math.max(limit, 1), 500);
  const filters = [scopeFilter(scope), sql`${parcel.updatedAt} > ${sinceMs}`];
  const rows = await db
    .select()
    .from(parcel)
    .where(and(...filters.filter((f) => f !== undefined)))
    .orderBy(asc(parcel.updatedAt))
    // One extra row is fetched purely to answer hasMore without a COUNT.
    .limit(pageSize + 1);

  const hasMore = rows.length > pageSize;
  const page = hasMore ? rows.slice(0, pageSize) : rows;
  const last = page.at(-1);
  return {
    rows: page,
    hasMore,
    watermarkMs: last?.updatedAt ? last.updatedAt.getTime() : sinceMs,
  };
}

/**
 * The event timeline for a set of parcels since a watermark, so a reconnecting
 * device can rebuild a custody history it never saw rather than only the
 * current status.
 */
export async function eventsChangedSince(
  parcelIds: string[],
  sinceMs: number,
  limit = 400,
): Promise<ParcelEventRow[]> {
  if (parcelIds.length === 0) return [];
  return db
    .select()
    .from(parcelEvent)
    .where(and(inArray(parcelEvent.parcelId, parcelIds), sql`${parcelEvent.ts} > ${sinceMs}`))
    .orderBy(asc(parcelEvent.ts))
    .limit(Math.min(Math.max(limit, 1), 1000));
}

/** Total parcel rows — used by the seed script to stay idempotent. */
export async function parcelCount(): Promise<number> {
  const [row] = await db.select({ value: count() }).from(parcel);
  return row?.value ?? 0;
}

export { sql };
