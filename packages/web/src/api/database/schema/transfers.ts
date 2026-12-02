import { sql } from "drizzle-orm";
import { index, integer, sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";

/**
 * Append-only operational transfer ledger. A row remains open until the
 * receiving hub physically receives the onward bag. Historical route and
 * parcel events are never rewritten.
 */
export const parcelTransfer = sqliteTable(
  "parcels_parcel_transfer",
  {
    id: text("id").primaryKey(),
    parcelId: text("parcel_id").notNull(),
    awb: text("awb").notNull(),
    sourceHubId: text("source_hub_id").notNull(),
    destinationHubId: text("destination_hub_id").notNull(),
    reason: text("reason").notNull(),
    requestedById: text("requested_by_id").notNull(),
    requestedByName: text("requested_by_name").notNull(),
    requestedByRole: text("requested_by_role").notNull(),
    requestedAt: integer("requested_at", { mode: "timestamp" })
      .notNull()
      .$defaultFn(() => new Date()),
    completedAt: integer("completed_at", { mode: "timestamp" }),
    completedById: text("completed_by_id"),
    completedByName: text("completed_by_name"),
  },
  (t) => [
    index("parcels_transfer_parcel_idx").on(t.parcelId, t.completedAt),
    index("parcels_transfer_destination_idx").on(t.destinationHubId, t.completedAt),
    uniqueIndex("parcels_transfer_one_open_per_parcel").on(t.parcelId).where(sql`${t.completedAt} IS NULL`),
  ],
);
