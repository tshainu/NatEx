import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { db } from "../../database";
import { localDeliveryApproval, openRide, openRidePoint } from "../../database/schema/rider-operations";
import { runsheet, runsheetItem } from "../../database/schema/delivery";
import { parcel } from "../../database/schema/parcels";
import type { Principal } from "../../shared/auth";
import { isGlobalScope } from "../../shared/auth";
import { errorChain, errors, isUniqueViolationOn } from "../../shared/errors";
import { prefixedId } from "../../shared/ulid";
import { operationsBranchScope } from "../identity/service";
import { gpsPointIsValid, gpsSegmentIsValid, haversineMeters as gpsHaversineMeters } from "../rider-gps/service";

const ACTIVE_RUN_STATUSES = ["dispatched"] as const;
const RIDE_TYPES = ["runsheet", "delivery_without_runsheet", "marketing", "merchant_visit", "office_purpose", "other"] as const;
export type OpenRideType = typeof RIDE_TYPES[number];

function assertRider(actor: Principal) {
  if (actor.role !== "rider") errors.forbidden("Only a rider can manage an Open ride.");
}

export async function getOpenRide(principal: Principal) {
  assertRider(principal);
  const [ride] = await db.select().from(openRide).where(and(eq(openRide.riderId, principal.userId), eq(openRide.status, "open"))).orderBy(desc(openRide.startedAt)).limit(1);
  return ride ? withOdometerDistance(ride) : null;
}

function selectedRunsheetIds(ride: typeof openRide.$inferSelect): string[] {
  if (ride.runsheetIds) {
    try {
      const parsed = JSON.parse(ride.runsheetIds) as unknown;
      if (Array.isArray(parsed)) return parsed.filter((value): value is string => typeof value === "string");
    } catch { /* legacy row */ }
  }
  return ride.runsheetId ? [ride.runsheetId] : [];
}

type RoutePoint = { latitude: number; longitude: number; capturedAt: Date | string; accuracyMeters?: number | null };

async function routePointsFor(rideId: string, riderId: string) {
  return db.select().from(openRidePoint).where(and(eq(openRidePoint.rideId, rideId), eq(openRidePoint.riderId, riderId))).orderBy(asc(openRidePoint.capturedAt));
}

function routePointView(ride: { startedAt: Date; startLatE6: number | null; startLngE6: number | null }, points: Array<{ capturedAt: Date; latitudeE6: number; longitudeE6: number; accuracyMeters: number }>, end?: { latitude: number; longitude: number; capturedAt: Date }) {
  const route: RoutePoint[] = [];
  if (ride.startLatE6 != null && ride.startLngE6 != null) route.push({ latitude: ride.startLatE6 / 1e6, longitude: ride.startLngE6 / 1e6, capturedAt: ride.startedAt });
  route.push(...points.map((point) => ({ latitude: point.latitudeE6 / 1e6, longitude: point.longitudeE6 / 1e6, capturedAt: point.capturedAt, accuracyMeters: point.accuracyMeters })));
  if (end) route.push(end);
  return route;
}

function routeDistanceMeters(points: RoutePoint[]) {
  let total = 0;
  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1]!;
    const current = points[index]!;
    const distance = gpsHaversineMeters({ latitudeE6: Math.round(previous.latitude * 1e6), longitudeE6: Math.round(previous.longitude * 1e6) }, { latitudeE6: Math.round(current.latitude * 1e6), longitudeE6: Math.round(current.longitude * 1e6) });
    const elapsed = Math.max(1, (new Date(current.capturedAt).getTime() - new Date(previous.capturedAt).getTime()) / 1000);
    if (gpsSegmentIsValid(distance, elapsed)) total += distance;
  }
  return Math.round(total);
}

async function withOdometerDistance(ride: typeof openRide.$inferSelect) {
  const distanceMeters = ride.startOdometerMeters != null && ride.endOdometerMeters != null
    ? Math.max(0, ride.endOdometerMeters - ride.startOdometerMeters)
    : 0;
  return { ...ride, runsheetIds: selectedRunsheetIds(ride), routePoints: [], distanceMeters };
}

export async function startOpenRide(input: { rideType: OpenRideType; runsheetId?: string | null; runsheetIds?: string[]; startOdometerMeters?: number; reason?: string | null; place: string; clientId?: string | null }, actor: Principal) {
  assertRider(actor);
  const startOdometerMeters = input.startOdometerMeters ?? null;
  const place = input.place.trim();
  if (!place) errors.badRequest("Enter the visited place.");
  const reason = input.reason?.trim() || null;
  if (startOdometerMeters != null && (!Number.isInteger(startOdometerMeters) || startOdometerMeters < 0)) errors.badRequest("Enter a valid vehicle odometer reading.");
  const requestedRunsheetIds = [...new Set(input.runsheetIds ?? (input.runsheetId ? [input.runsheetId] : []))];
  if (input.rideType === "other" && (!reason || reason.length < 3)) errors.badRequest("Enter a reason when ride type is Other.");
  const existing = await getOpenRide(actor);
  if (existing) errors.conflict("End the current Open ride before starting another one.");
  const activeRuns = await db.select({ id: runsheet.id, code: runsheet.code }).from(runsheet).where(and(eq(runsheet.riderId, actor.userId), inArray(runsheet.status, [...ACTIVE_RUN_STATUSES])));
  if (input.rideType === "runsheet") {
    if (!requestedRunsheetIds.length) errors.badRequest("Select at least one allocated runsheet.");
    if (requestedRunsheetIds.some((id) => !activeRuns.some((run) => run.id === id))) errors.forbidden("One or more selected runsheets are not allocated to this rider.");
  } else if (requestedRunsheetIds.length) errors.badRequest("Runsheets can only be selected for a runsheet trip.");
  else if (activeRuns.length) errors.conflict(`Open ride cannot start while runsheet ${activeRuns[0]!.code} is active.`);
  const rideId = prefixedId("ride");
  try {
    await db.insert(openRide).values({
      id: rideId, riderId: actor.userId, riderName: actor.name, branchId: actor.branchId, hubId: actor.branchId,
      rideType: input.rideType, runsheetId: requestedRunsheetIds[0] ?? null, runsheetIds: requestedRunsheetIds.length ? JSON.stringify(requestedRunsheetIds) : null, startOdometerMeters, reason, place, status: "open", startedAt: new Date(), clientId: input.clientId ?? null,
    });
    return (await db.select().from(openRide).where(eq(openRide.id, rideId)).limit(1))[0]!;
  } catch (error) {
    if (isUniqueViolationOn(error, "rider_open_ride.rider_id") || /duplicate entry|duplicate key|unique constraint failed/i.test(errorChain(error))) errors.conflict("End the current Open ride before starting another one.");
    throw error;
  }
}

export async function endOpenRide(input: { rideId: string; endReason: string; endOdometerMeters?: number }, actor: Principal) {
  assertRider(actor);
  const endOdometerMeters = input.endOdometerMeters ?? null;
  const endReason = input.endReason.trim();
  if (!endReason) errors.badRequest("Select a reason for ending the Open ride.");
  if (endOdometerMeters != null && (!Number.isInteger(endOdometerMeters) || endOdometerMeters < 0)) errors.badRequest("Enter a valid vehicle odometer reading.");
  const [ride] = await db.select().from(openRide).where(and(eq(openRide.id, input.rideId), eq(openRide.riderId, actor.userId), eq(openRide.status, "open"))).limit(1);
  if (!ride) errors.notFound("Open ride");
  if (ride!.startOdometerMeters != null && (endOdometerMeters == null || endOdometerMeters < ride!.startOdometerMeters)) errors.badRequest("Ending odometer cannot be lower than the starting reading.");
  const endedAt = new Date();
  const updateResult = await db.update(openRide).set({ status: "closed", endedAt, endReason, endOdometerMeters, routeDistanceMeters: ride!.startOdometerMeters != null && endOdometerMeters != null ? endOdometerMeters - ride!.startOdometerMeters : null, endedById: actor.userId, endedByName: actor.name }).where(and(eq(openRide.id, ride!.id), eq(openRide.status, "open")));
  const affected = Array.isArray(updateResult) ? updateResult.length : Number(updateResult?.affectedRows ?? updateResult?.rowsAffected ?? 0);
  if (affected === 0) errors.conflict("This Open ride was already ended.");
  const updated = (await db.select().from(openRide).where(eq(openRide.id, ride!.id)).limit(1))[0]!;
  return { ...updated, runsheetIds: selectedRunsheetIds(updated), routePoints: [], distanceMeters: updated.routeDistanceMeters ?? 0 };
}

export async function previewOpenRideEnd(input: { rideId: string }, actor: Principal) {
  assertRider(actor);
  const [ride] = await db.select().from(openRide).where(and(eq(openRide.id, input.rideId), eq(openRide.riderId, actor.userId), eq(openRide.status, "open"))).limit(1);
  if (!ride) errors.notFound("Open ride");
  const distanceMeters = ride!.startOdometerMeters != null && ride!.endOdometerMeters != null ? Math.max(0, ride!.endOdometerMeters - ride!.startOdometerMeters) : 0;
  return { distanceMeters, routePoints: [] };
}

export async function appendOpenRidePoints(input: { rideId: string; points: Array<{ clientPointId: string; capturedAt: string; latitude: number; longitude: number; accuracyMeters: number; speedMps?: number | null }> }, actor: Principal) {
  assertRider(actor);
  const [ride] = await db.select().from(openRide).where(and(eq(openRide.id, input.rideId), eq(openRide.riderId, actor.userId), eq(openRide.status, "open"))).limit(1);
  if (!ride) errors.notFound("Open ride");
  const previousRows = await routePointsFor(ride!.id, actor.userId);
  let previous: { latitudeE6: number; longitudeE6: number; capturedAt: Date } | null = previousRows.at(-1) ? { latitudeE6: previousRows.at(-1)!.latitudeE6, longitudeE6: previousRows.at(-1)!.longitudeE6, capturedAt: previousRows.at(-1)!.capturedAt } : null;
  let accepted = 0;
  let rejected = 0;
  for (const point of [...input.points].sort((a, b) => Date.parse(a.capturedAt) - Date.parse(b.capturedAt))) {
    if (!gpsPointIsValid(point)) { rejected += 1; continue; }
    const current = { latitudeE6: Math.round(point.latitude * 1e6), longitudeE6: Math.round(point.longitude * 1e6) };
    if (previous) {
      const distance = gpsHaversineMeters(previous, current);
      const elapsed = Math.max(1, (Date.parse(point.capturedAt) - previous.capturedAt.getTime()) / 1000);
      if (!gpsSegmentIsValid(distance, elapsed)) { rejected += 1; continue; }
    }
    try {
      await db.insert(openRidePoint).values({ id: prefixedId("orp"), rideId: ride!.id, riderId: actor.userId, clientPointId: point.clientPointId, capturedAt: new Date(point.capturedAt), latitudeE6: current.latitudeE6, longitudeE6: current.longitudeE6, accuracyMeters: Math.round(point.accuracyMeters), speedMps: Math.max(0, Math.round(point.speedMps ?? 0)) });
    } catch (error) {
      if (isUniqueViolationOn(error, "rider_open_ride_point.ride_id", "rider_open_ride_point.client_point_id") || /duplicate entry|duplicate key|unique constraint failed/i.test(errorChain(error))) continue;
      throw error;
    }
    previous = { ...current, capturedAt: new Date(point.capturedAt) };
    accepted += 1;
  }
  return { accepted, rejected, routeDistanceMeters: routeDistanceMeters(routePointView(ride!, await routePointsFor(ride!.id, actor.userId))) };
}

export async function listOwnOpenRides(input: { from?: string; to?: string }, actor: Principal) {
  assertRider(actor);
  const rows = await db.select().from(openRide).where(eq(openRide.riderId, actor.userId)).orderBy(desc(openRide.startedAt));
  const selected = rows.filter((row) => (!input.from || row.startedAt >= new Date(`${input.from}T00:00:00.000Z`)) && (!input.to || row.startedAt <= new Date(`${input.to}T23:59:59.999Z`)));
  return Promise.all(selected.map((row) => withOdometerDistance(row)));
}

export async function listLocalDeliveryApprovals(actor: Principal) {
  if (!isGlobalScope(actor.role) && !["ops", "admin", "gom", "super_admin", "nos_admin"].includes(actor.role)) errors.forbidden("Only hub operations staff can review local deliveries.");
  const branchIds = isGlobalScope(actor.role) ? null : await operationsBranchScope(actor.branchId);
  const rows = await db.select({ approval: localDeliveryApproval, runsheet, item: runsheetItem }).from(localDeliveryApproval).innerJoin(runsheet, eq(runsheet.id, localDeliveryApproval.runsheetId)).innerJoin(runsheetItem, eq(runsheetItem.id, localDeliveryApproval.runsheetItemId)).where(eq(localDeliveryApproval.status, "pending")).orderBy(asc(localDeliveryApproval.requestedAt));
  return branchIds ? rows.filter((row) => branchIds.includes(row.runsheet.branchId)) : rows;
}

export async function createLocalDeliveryBooking(input: { riderId: string; awbs: string[] }, actor: Principal) {
  if (!["rider", "transport", "ops", "admin", "gom", "super_admin", "nos_admin"].includes(actor.role)) errors.forbidden("You are not authorized to create a local-delivery booking.");
  if (actor.role === "rider" && input.riderId !== actor.userId) errors.forbidden("A rider may only create a local-delivery booking for themselves.");
  const { createRunsheet, addToRunsheet } = await import("../delivery/service");
  const sheet = await createRunsheet({ riderId: input.riderId, hubId: actor.branchId, localDelivery: true }, actor);
  const added = await addToRunsheet({ runsheetId: sheet.id, awbs: input.awbs }, actor);
  if (added.added === 0) return { runsheet: sheet, added, approvals: [] };
  const items = await db.select({ id: runsheetItem.id, awb: runsheetItem.awb, parcelId: parcel.id }).from(runsheetItem).innerJoin(parcel, eq(parcel.awb, runsheetItem.awb)).where(and(eq(runsheetItem.runsheetId, sheet.id), inArray(runsheetItem.awb, input.awbs)));
  const approvalIds = items.map(() => prefixedId("lda"));
  if (actor.role === "rider") {
    await db.insert(localDeliveryApproval).values(items.map((item, index) => ({ id: approvalIds[index]!, runsheetId: sheet.id, runsheetItemId: item.id, parcelId: item.parcelId, status: "pending", requestedById: actor.userId, requestedByName: actor.name })));
  }
  const approvals = actor.role === "rider"
    ? await db.select().from(localDeliveryApproval).where(inArray(localDeliveryApproval.id, approvalIds))
    : [];
  return { runsheet: sheet, added, approvals };
}

export async function decideLocalDelivery(input: { approvalId: string; decision: "approved" | "rejected"; reason?: string | null }, actor: Principal) {
  if (!isGlobalScope(actor.role) && !["ops", "admin", "gom", "super_admin", "nos_admin"].includes(actor.role)) errors.forbidden("Only hub operations staff can decide local deliveries.");
  const [row] = await db.select({ approval: localDeliveryApproval, runsheet }).from(localDeliveryApproval).innerJoin(runsheet, eq(runsheet.id, localDeliveryApproval.runsheetId)).where(and(eq(localDeliveryApproval.id, input.approvalId), eq(localDeliveryApproval.status, "pending"))).limit(1);
  if (!row) errors.notFound("Pending local-delivery approval");
  if (!isGlobalScope(actor.role) && !(await operationsBranchScope(actor.branchId)).includes(row!.runsheet.branchId)) errors.forbidden("This approval is outside your hub scope.");
  const reason = input.reason?.trim() || null;
  if (input.decision === "rejected" && (!reason || reason.length < 3)) errors.badRequest("A reason is required when rejecting a local delivery.");
  const updateResult = await db.update(localDeliveryApproval).set({ status: input.decision, decidedById: actor.userId, decidedByName: actor.name, decidedAt: new Date(), decisionReason: reason }).where(and(eq(localDeliveryApproval.id, input.approvalId), eq(localDeliveryApproval.status, "pending")));
  const affected = Array.isArray(updateResult) ? updateResult.length : Number(updateResult?.affectedRows ?? updateResult?.rowsAffected ?? 0);
  if (affected === 0) errors.conflict("This approval was already decided.");
  return (await db.select().from(localDeliveryApproval).where(eq(localDeliveryApproval.id, input.approvalId)).limit(1))[0]!;
}

export const rideTypes = RIDE_TYPES;
