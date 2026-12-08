import { z } from "zod";
import { authedProc, mutate, opsProc, riderProc } from "../middleware/pipeline";
import * as service from "../modules/rider-operations/service";

const isoDay = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Expected YYYY-MM-DD.");
const gps = z.object({ latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180) });
const routePoint = z.object({ clientPointId: z.string().min(8).max(100), capturedAt: z.string().datetime(), latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180), accuracyMeters: z.number().min(0).max(10000), speedMps: z.number().min(0).max(1000).nullish() });
const rideType = z.enum(["runsheet", "delivery_without_runsheet", "marketing", "merchant_visit", "office_purpose", "other"]);

export const openRideStart = riderProc.input(z.object({
  rideType,
  runsheetId: z.string().min(1).nullish(),
  startOdometerMeters: z.number().int().nonnegative(),
  reason: z.string().max(500).nullish(),
  place: z.string().trim().min(1).max(200),
  ...gps.shape,
  clientId: z.string().min(8).max(100).nullish(),
})).handler(({ context, input }) => mutate(context, input, {
  route: "riderOperations.openRideStart",
  entity: "rider_open_ride",
  entityId: (result) => (result as { id: string }).id,
  action: "rider.open_ride_started",
}, () => service.startOpenRide(input, context.principal)));

export const openRideEnd = riderProc.input(z.object({ rideId: z.string().min(1), endOdometerMeters: z.number().int().nonnegative(), endReason: z.string().trim().min(1).max(500), ...gps.shape })).handler(({ context, input }) => mutate(context, input, {
  route: "riderOperations.openRideEnd",
  entity: "rider_open_ride",
  entityId: () => input.rideId,
  action: "rider.open_ride_ended",
}, () => service.endOpenRide(input, context.principal)));
export const openRidePreviewEnd = riderProc.input(z.object({ rideId: z.string().min(1), ...gps.shape })).handler(({ context, input }) => service.previewOpenRideEnd(input, context.principal));
export const openRidePoints = riderProc.input(z.object({ rideId: z.string().min(1), points: z.array(routePoint).min(1).max(500) })).handler(({ context, input }) => mutate(context, input, {
  route: "riderOperations.openRidePoints",
  entity: "rider_open_ride_point",
  entityId: () => input.rideId,
  action: "rider.open_ride_points_synced",
}, () => service.appendOpenRidePoints(input, context.principal)));

export const openRideCurrent = riderProc.input(z.object({})).handler(({ context }) => service.getOpenRide(context.principal));
export const openRideOwn = riderProc.input(z.object({ from: isoDay.optional(), to: isoDay.optional() }).refine((v) => !v.from || !v.to || v.from <= v.to, "End date must be on or after start date.")).handler(({ context, input }) => service.listOwnOpenRides(input, context.principal));

export const localDeliveryApprovals = opsProc.input(z.object({})).handler(({ context }) => service.listLocalDeliveryApprovals(context.principal));
export const localDeliveryBook = authedProc.input(z.object({ riderId: z.string().min(1), awbs: z.array(z.string().trim().min(3).max(24)).min(1).max(100) })).handler(({ context, input }) => mutate(context, input, {
  route: "riderOperations.localDeliveryBook",
  entity: "delivery_runsheet",
  entityId: (result) => (result as { runsheet: { id: string } }).runsheet.id,
  action: "local_delivery.booked",
}, () => service.createLocalDeliveryBooking(input, context.principal)));
export const localDeliveryApprovalDecide = opsProc.input(z.object({
  approvalId: z.string().min(1),
  decision: z.enum(["approved", "rejected"]),
  reason: z.string().max(500).nullish(),
})).handler(({ context, input }) => mutate(context, input, {
  route: "riderOperations.localDeliveryApprovalDecide",
  entity: "delivery_local_delivery_approval",
  entityId: () => input.approvalId,
  action: input.decision === "approved" ? "local_delivery.approved" : "local_delivery.rejected",
}, () => service.decideLocalDelivery(input, context.principal)));

export const riderOperations = {
  openRideStart,
  openRideEnd,
  openRidePreviewEnd,
  openRidePoints,
  openRideCurrent,
  openRideOwn,
  localDeliveryApprovals,
  localDeliveryBook,
  localDeliveryApprovalDecide,
};
