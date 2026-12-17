import { sqliteTable, text, integer, index, unique } from "drizzle-orm/sqlite-core";

/** Append-only operating expenses and immutable daily close snapshots. */
export const hubExpense = sqliteTable(
  "hub_expense",
  {
    id: text("id").primaryKey(),
    expenseDate: text("expense_date").notNull(),
    branchId: text("branch_id").notNull(),
    amountCents: integer("amount_cents").notNull(),
    paymentMethod: text("payment_method").notNull(),
    category: text("category").notNull(),
    parcelId: text("parcel_id"),
    awb: text("awb"),
    bagId: text("bag_id"),
    bagCode: text("bag_code"),
    tripId: text("trip_id"),
    tripCode: text("trip_code"),
    personName: text("person_name"),
    description: text("description"),
    createdById: text("created_by_id").notNull(),
    createdByName: text("created_by_name").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
    status: text("status").notNull().default("active"),
    voidReason: text("void_reason"),
    voidedAt: integer("voided_at", { mode: "timestamp" }),
    voidedById: text("voided_by_id"),
    voidedByName: text("voided_by_name"),
  },
  (t) => [
    index("hub_expense_branch_date_category_idx").on(t.branchId, t.expenseDate, t.category),
    index("hub_expense_status_idx").on(t.status),
  ],
);

export const dailyClose = sqliteTable(
  "daily_close",
  {
    id: text("id").primaryKey(),
    closeDate: text("close_date").notNull(),
    scopeType: text("scope_type").notNull(),
    scopeId: text("scope_id").notNull(),
    scopeName: text("scope_name").notNull(),
    status: text("status").notNull().default("closed"),
    summaryJson: text("summary_json").notNull(),
    closedById: text("closed_by_id").notNull(),
    closedByName: text("closed_by_name").notNull(),
    closedAt: integer("closed_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  },
  (t) => [unique("daily_close_date_scope_unique").on(t.closeDate, t.scopeType, t.scopeId)],
);
