import { sql } from "drizzle-orm";
import { sqliteTable, text, integer, index, uniqueIndex } from "drizzle-orm/sqlite-core";

/** A rider's non-runsheet vehicle use, tracked independently from attendance GPS. */
export const openRide = sqliteTable(
  "rider_open_ride",
  {
    id: text("id").primaryKey(),
    riderId: text("rider_id").notNull(),
    riderName: text("rider_name").notNull(),
    branchId: text("branch_id").notNull(),
    hubId: text("hub_id").notNull(),
    rideType: text("ride_type").notNull(),
    runsheetId: text("runsheet_id"),
    /** JSON array of all runsheets selected for this odometer trip. */
    runsheetIds: text("runsheet_ids"),
    reason: text("reason"),
    place: text("place").notNull(),
    status: text("status").notNull().default("open"),
    startedAt: integer("started_at", { mode: "timestamp" }).notNull(),
    startOdometerMeters: integer("start_odometer_meters"),
    startLatE6: integer("start_lat_e6"),
    startLngE6: integer("start_lng_e6"),
    endedAt: integer("ended_at", { mode: "timestamp" }),
    endReason: text("end_reason"),
    endOdometerMeters: integer("end_odometer_meters"),
    endLatE6: integer("end_lat_e6"),
    endLngE6: integer("end_lng_e6"),
    routeDistanceMeters: integer("route_distance_meters"),
    endedById: text("ended_by_id"),
    endedByName: text("ended_by_name"),
    clientId: text("client_id"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  },
  (t) => [
    index("rider_open_ride_rider_date_idx").on(t.riderId, t.startedAt),
    index("rider_open_ride_branch_date_idx").on(t.branchId, t.startedAt),
    index("rider_open_ride_status_idx").on(t.status),
    index("rider_open_ride_runsheet_idx").on(t.runsheetId),
    uniqueIndex("rider_open_ride_one_active_idx").on(t.riderId).where(sql`${t.status} = 'open'`),
    uniqueIndex("rider_open_ride_client_unique").on(t.riderId, t.clientId).where(sql`${t.clientId} IS NOT NULL`),
  ],
);

/** Approval state for a local-delivery stop created by a rider-facing workflow. */
export const localDeliveryApproval = sqliteTable(
  "delivery_local_delivery_approval",
  {
    id: text("id").primaryKey(),
    runsheetId: text("runsheet_id").notNull(),
    runsheetItemId: text("runsheet_item_id").notNull(),
    parcelId: text("parcel_id").notNull(),
    status: text("status").notNull().default("pending"),
    requestedById: text("requested_by_id").notNull(),
    requestedByName: text("requested_by_name").notNull(),
    requestedAt: integer("requested_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
    decidedById: text("decided_by_id"),
    decidedByName: text("decided_by_name"),
    decidedAt: integer("decided_at", { mode: "timestamp" }),
    decisionReason: text("decision_reason"),
  },
  (t) => [
    uniqueIndex("delivery_local_approval_item_unique").on(t.runsheetItemId),
    index("delivery_local_approval_status_idx").on(t.status),
    index("delivery_local_approval_runsheet_idx").on(t.runsheetId),
    index("delivery_local_approval_branch_idx").on(t.parcelId),
  ],
);

export type OpenRideRow = typeof openRide.$inferSelect;
export type LocalDeliveryApprovalRow = typeof localDeliveryApproval.$inferSelect;

/** Accepted background GPS points belonging to an Open Ride route. */
export const openRidePoint = sqliteTable(
  "rider_open_ride_point",
  {
    id: text("id").primaryKey(),
    rideId: text("ride_id").notNull().references(() => openRide.id),
    riderId: text("rider_id").notNull(),
    clientPointId: text("client_point_id").notNull(),
    capturedAt: integer("captured_at", { mode: "timestamp" }).notNull(),
    latitudeE6: integer("latitude_e6").notNull(),
    longitudeE6: integer("longitude_e6").notNull(),
    accuracyMeters: integer("accuracy_meters").notNull(),
    speedMps: integer("speed_mps").notNull().default(0),
  },
  (t) => [
    uniqueIndex("rider_open_ride_point_client_uq").on(t.rideId, t.clientPointId),
    index("rider_open_ride_point_ride_time_idx").on(t.rideId, t.capturedAt),
  ],
);

export type OpenRidePointRow = typeof openRidePoint.$inferSelect;
