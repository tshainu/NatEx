import { sqliteTable, text, integer, index, uniqueIndex } from "drizzle-orm/sqlite-core";
import { user } from "./identity";

/** SMS Platform owns campaign state; shared_sms_log remains the gateway audit log. */
export const smsPlatformBalance = sqliteTable("sms_platform_balance", {
  id: text("id").primaryKey(),
  balance: integer("balance").notNull().default(0),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  updatedById: text("updated_by_id").references(() => user.id),
});

export const smsPlatformLedger = sqliteTable("sms_platform_ledger", {
  id: text("id").primaryKey(),
  delta: integer("delta").notNull(),
  balanceAfter: integer("balance_after").notNull(),
  reason: text("reason").notNull(),
  actorId: text("actor_id").references(() => user.id),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, (t) => [index("sms_platform_ledger_created_idx").on(t.createdAt)]);

export const smsPlatformCampaign = sqliteTable("sms_platform_campaign", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  source: text("source").notNull(),
  message: text("message").notNull(),
  status: text("status").notNull().default("queued"),
  recipientCount: integer("recipient_count").notNull().default(0),
  sentCount: integer("sent_count").notNull().default(0),
  failedCount: integer("failed_count").notNull().default(0),
  createdById: text("created_by_id").notNull().references(() => user.id),
  createdByName: text("created_by_name").notNull(),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  completedAt: integer("completed_at", { mode: "timestamp" }),
}, (t) => [index("sms_platform_campaign_created_idx").on(t.createdAt), index("sms_platform_campaign_creator_idx").on(t.createdById)]);

export const smsPlatformRecipient = sqliteTable("sms_platform_recipient", {
  id: text("id").primaryKey(),
  campaignId: text("campaign_id").notNull().references(() => smsPlatformCampaign.id),
  phone: text("phone").notNull(),
  displayName: text("display_name"),
  state: text("state").notNull().default("queued"),
  smsLogId: text("sms_log_id"),
  reason: text("reason"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, (t) => [uniqueIndex("sms_platform_recipient_campaign_phone_uq").on(t.campaignId, t.phone), index("sms_platform_recipient_campaign_idx").on(t.campaignId)]);

export const smsPlatformTemplate = sqliteTable("sms_platform_template", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  category: text("category").notNull().default("broadcast"),
  body: text("body").notNull(),
  active: integer("active", { mode: "boolean" }).notNull().default(true),
  version: integer("version").notNull().default(1),
  updatedById: text("updated_by_id").references(() => user.id),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, (t) => [index("sms_platform_template_category_idx").on(t.category)]);

export const smsPlatformAudienceRule = sqliteTable("sms_platform_audience_rule", {
  id: text("id").primaryKey(),
  category: text("category").notNull(),
  audience: text("audience").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  filtersJson: text("filters_json").notNull().default("{}"),
  updatedById: text("updated_by_id").references(() => user.id),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, (t) => [uniqueIndex("sms_platform_audience_rule_uq").on(t.category, t.audience)]);

export const smsPlatformBirthdaySetting = sqliteTable("sms_platform_birthday_setting", {
  id: text("id").primaryKey(),
  audience: text("audience").notNull().unique(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(false),
  templateId: text("template_id").references(() => smsPlatformTemplate.id),
  updatedById: text("updated_by_id").references(() => user.id),
  updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
});

export const smsPlatformBirthdayRun = sqliteTable("sms_platform_birthday_run", {
  id: text("id").primaryKey(),
  runDate: text("run_date").notNull(),
  audience: text("audience").notNull(),
  targetKey: text("target_key").notNull(),
  phone: text("phone").notNull(),
  state: text("state").notNull().default("queued"),
  campaignId: text("campaign_id"),
  createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
}, (t) => [uniqueIndex("sms_platform_birthday_dedupe_uq").on(t.runDate, t.audience, t.targetKey), index("sms_platform_birthday_run_date_idx").on(t.runDate)]);
