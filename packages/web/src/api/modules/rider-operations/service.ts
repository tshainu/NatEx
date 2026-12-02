import { and, asc, desc, eq, inArray } from "drizzle-orm";
import { db } from "../../database";
import { localDeliveryApproval, openRide } from "../../database/schema/rider-operations";
import { runsheet, runsheetItem } from "../../database/schema/delivery";
import { parcel } from "../../database/schema/parcels";
import type { Principal } from "../../shared/auth";
import { isGlobalScope } from "../../shared/auth";
import { errors, isUniqueViolationOn } from "../../shared/errors";
import { prefixedId } from "../../shared/ulid";
import { operationsBranchScope } from "../identity/service";

const ACTIVE_RUN_STATUSES = ["draft", "dispatched"] as const;
const RIDE_TYPES = ["delivery_without_runsheet", "marketing", "merchant_visit", "office_purpose", "other"] as const;
export type OpenRideType = typeof RIDE_TYPES[number];

function assertRider(actor: Principal) {
  if (actor.role !== "rider") errors.forbidden("Only a rider can manage an Open ride.");
}

function validateCoordinates(lat: number, lng: number) {
  if (!Number.isFinite(lat) || lat < -90 || lat > 90 || !Number.isFinite(lng) || lng < -180 || lng > 180) {
    errors.badRequest("A valid GPS location is required.");
  }
}

export async function getOpenRide(principal: Principal) {
  assertRider(principal);
  const [ride] = await db.select().from(openRide).where(and(eq(openRide.riderId, principal.userId), eq(openRide.status, "open"))).orderBy(desc(openRide.startedAt)).limit(1);
  return ride ?? null;
}

export async function startOpenRide(input: { rideType: OpenRideType; reason?: string | null; place: string; latitude: number; longitude: number; clientId?: string | null }, actor: Principal) {
  assertRider(actor);
  validateCoordinates(input.latitude, input.longitude);
  const place = input.place.trim();
  if (!place) errors.badRequest("Enter the visited place.");
  const reason = input.reason?.trim() || null;
  if (input.rideType === "other" && (!reason || reason.length < 3)) errors.badRequest("Enter a reason when ride type is Other.");
  const existing = await getOpenRide(actor);
  if (existing) errors.conflict("End the current Open ride before starting another one.");
  const activeRun = await db.select({ id: runsheet.id, code: runsheet.code }).from(runsheet).where(and(eq(runsheet.riderId, actor.userId), inArray(runsheet.status, [...ACTIVE_RUN_STATUSES]))).limit(1);
  if (activeRun.length) errors.conflict(`Open ride cannot start while runsheet ${activeRun[0]!.code} is active.`);
  try {
    const [ride] = await db.insert(openRide).values({
      id: prefixedId("ride"), riderId: actor.userId, riderName: actor.name, branchId: actor.branchId, hubId: actor.branchId,
      rideType: input.rideType, reason, place, status: "open", startedAt: new Date(), startLatE6: Math.round(input.latitude * 1e6), startLngE6: Math.round(input.longitude * 1e6), clientId: input.clientId ?? null,
    }).returning();
    return ride!;
  } catch (error) {
    if (isUniqueViolationOn(error, "rider_open_ride.rider_id")) errors.conflict("End the current Open ride before starting another one.");
    throw error;
  }
}

export async function endOpenRide(input: { rideId: string; endReason: string; latitude: number; longitude: number }, actor: Principal) {
  assertRider(actor);
  validateCoordinates(input.latitude, input.longitude);
  const endReason = input.endReason.trim();
  if (!endReason) errors.badRequest("Select a reason for ending the Open ride.");
  const [ride] = await db.select().from(openRide).where(and(eq(openRide.id, input.rideId), eq(openRide.riderId, actor.userId), eq(openRide.status, "open"))).limit(1);
  if (!ride) errors.notFound("Open ride");
  const [updated] = await db.update(openRide).set({ status: "closed", endedAt: new Date(), endReason, endLatE6: Math.round(input.latitude * 1e6), endLngE6: Math.round(input.longitude * 1e6), endedById: actor.userId, endedByName: actor.name }).where(and(eq(openRide.id, ride!.id), eq(openRide.status, "open"))).returning();
  if (!updated) errors.conflict("This Open ride was already ended.");
  return updated!;
}

export async function listOwnOpenRides(input: { from?: string; to?: string }, actor: Principal) {
  assertRider(actor);
  const rows = await db.select().from(openRide).where(eq(openRide.riderId, actor.userId)).orderBy(desc(openRide.startedAt));
  return rows.filter((row) => (!input.from || row.startedAt >= new Date(`${input.from}T00:00:00.000Z`)) && (!input.to || row.startedAt <= new Date(`${input.to}T23:59:59.999Z`))).map((row) => ({
    ...row,
    distanceMeters: row.startLatE6 != null && row.startLngE6 != null && row.endLatE6 != null && row.endLngE6 != null ? Math.round(haversineMeters(row.startLatE6, row.startLngE6, row.endLatE6, row.endLngE6)) : 0,
  }));
}

function haversineMeters(lat1E6: number, lng1E6: number, lat2E6: number, lng2E6: number) {
  const radius = 6_371_000;
  const lat1 = lat1E6 / 1e6 * Math.PI / 180;
  const lat2 = lat2E6 / 1e6 * Math.PI / 180;
  const dLat = lat2 - lat1;
  const dLng = (lng2E6 - lng1E6) / 1e6 * Math.PI / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * radius * Math.asin(Math.sqrt(h));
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
  const approvals = actor.role === "rider" ? await db.insert(localDeliveryApproval).values(items.map((item) => ({ id: prefixedId("lda"), runsheetId: sheet.id, runsheetItemId: item.id, parcelId: item.parcelId, status: "pending", requestedById: actor.userId, requestedByName: actor.name }))).returning() : [];
  return { runsheet: sheet, added, approvals };
}

export async function decideLocalDelivery(input: { approvalId: string; decision: "approved" | "rejected"; reason?: string | null }, actor: Principal) {
  if (!isGlobalScope(actor.role) && !["ops", "admin", "gom", "super_admin", "nos_admin"].includes(actor.role)) errors.forbidden("Only hub operations staff can decide local deliveries.");
  const [row] = await db.select({ approval: localDeliveryApproval, runsheet }).from(localDeliveryApproval).innerJoin(runsheet, eq(runsheet.id, localDeliveryApproval.runsheetId)).where(and(eq(localDeliveryApproval.id, input.approvalId), eq(localDeliveryApproval.status, "pending"))).limit(1);
  if (!row) errors.notFound("Pending local-delivery approval");
  if (!isGlobalScope(actor.role) && !(await operationsBranchScope(actor.branchId)).includes(row!.runsheet.branchId)) errors.forbidden("This approval is outside your hub scope.");
  const reason = input.reason?.trim() || null;
  if (input.decision === "rejected" && (!reason || reason.length < 3)) errors.badRequest("A reason is required when rejecting a local delivery.");
  const [updated] = await db.update(localDeliveryApproval).set({ status: input.decision, decidedById: actor.userId, decidedByName: actor.name, decidedAt: new Date(), decisionReason: reason }).where(and(eq(localDeliveryApproval.id, input.approvalId), eq(localDeliveryApproval.status, "pending"))).returning();
  if (!updated) errors.conflict("This approval was already decided.");
  return updated!;
}

export const rideTypes = RIDE_TYPES;
