import { and, asc, desc, eq, gte, inArray, like, sql } from "drizzle-orm";
import { db } from "../../database";
import { smsLog } from "../../database/schema/shared";
import {
  branch,
  region,
  regionBranch,
  user,
} from "../../database/schema/identity";
import { merchant } from "../../database/schema/merchants";
import { parcel } from "../../database/schema/parcels";
import { hrEmployee } from "../../database/schema/hr";
import {
  smsPlatformAudienceRule,
  smsPlatformBalance,
  smsPlatformBirthdayRun,
  smsPlatformBirthdaySetting,
  smsPlatformCampaign,
  smsPlatformLedger,
  smsPlatformRecipient,
  smsPlatformTemplate,
} from "../../database/schema/sms-platform";
import { enqueue } from "../../shared/outbox";
import { errorChain, errors } from "../../shared/errors";
import { cleanPhone, parseNumbers } from "./recipients";
import { prefixedId } from "../../shared/ulid";
import type { Principal } from "../../shared/auth";
import { DISTRICTS } from "../../shared/address";

export const PLATFORM_ROLES = [
  "admin",
  "gom",
  "super_admin",
  "nos_admin",
] as const;
export type PlatformCategory = "broadcast" | "festival" | "birthday";

function districtFromAddress(address: string | null | undefined) {
  const value = (address ?? "").toLowerCase();
  return (
    DISTRICTS.find((district) => value.includes(district.toLowerCase())) ??
    "Other"
  );
}

export async function getBalance() {
  const [row] = await db
    .select()
    .from(smsPlatformBalance)
    .where(eq(smsPlatformBalance.id, "main"))
    .limit(1);
  return (
    row ?? { id: "main", balance: 2000, updatedAt: null, updatedById: null }
  );
}

export async function reload(amount: number, actor: Principal) {
  if (amount !== 2000)
    errors.badRequest("SMS balance reload is currently fixed at 2,000 SMS.");
  return db.transaction(async (tx) => {
    try {
      await tx.insert(smsPlatformBalance).values({ id: "main", balance: 2000 });
    } catch (error) {
      if (!/duplicate entry|duplicate key|unique constraint failed/i.test(errorChain(error))) throw error;
    }
    const [current] = await tx
      .select()
      .from(smsPlatformBalance)
      .where(eq(smsPlatformBalance.id, "main"));
    const balance = current.balance + amount;
    await tx
      .update(smsPlatformBalance)
      .set({ balance, updatedAt: new Date(), updatedById: actor.userId })
      .where(eq(smsPlatformBalance.id, "main"));
    await tx
      .insert(smsPlatformLedger)
      .values({
        id: prefixedId("smsled"),
        delta: amount,
        balanceAfter: balance,
        reason: "Manual reload — 2,000 SMS",
        actorId: actor.userId,
      });
    return { balance };
  });
}

async function phonesFromFilters(input: {
  branchIds?: string[];
  regionIds?: string[];
  groups?: string[];
  merchantIds?: string[];
  customerDistrict?: string;
  customerScope?: "individual" | "district" | "region" | "island";
}) {
  const values = new Map<string, string>();
  for (const phone of input.groups?.flatMap((group) =>
    group === "staff" ? [] : [],
  ) ?? [])
    void phone;
  if (
    input.branchIds?.length ||
    input.regionIds?.length ||
    input.groups?.includes("staff")
  ) {
    const branchIds = new Set(input.branchIds ?? []);
    if (input.regionIds?.length) {
      const rows = await db
        .select({ branchId: regionBranch.branchId })
        .from(regionBranch)
        .where(inArray(regionBranch.regionId, input.regionIds));
      rows.forEach((r) => branchIds.add(r.branchId));
    }
    const filters = branchIds.size
      ? inArray(user.branchId, [...branchIds])
      : undefined;
    const staff = await db
      .select({ name: user.name, phone: user.phone })
      .from(user)
      .where(filters);
    staff.forEach((r) => {
      const phone = cleanPhone(r.phone);
      if (phone) values.set(phone, r.name);
    });
  }
  if (input.groups?.includes("merchants")) {
    const merchants = await db
      .select({ name: merchant.name, phone: merchant.contactPhone })
      .from(merchant)
      .where(eq(merchant.status, "active"));
    merchants.forEach((r) => {
      const phone = cleanPhone(r.phone);
      if (phone) values.set(phone, r.name);
    });
  }
  if (input.merchantIds?.length) {
    const merchants = await db
      .select({ name: merchant.name, phone: merchant.contactPhone })
      .from(merchant)
      .where(inArray(merchant.id, input.merchantIds));
    merchants.forEach((r) => {
      const phone = cleanPhone(r.phone);
      if (phone) values.set(phone, r.name);
    });
  }
  if (input.customerScope) {
    const customerFilters =
      input.customerScope === "district" && input.customerDistrict
        ? like(parcel.destAddress, `%${input.customerDistrict}%`)
        : undefined;
    const customers = await db
      .select({ name: parcel.consigneeName, phone: parcel.consigneePhone })
      .from(parcel)
      .where(customerFilters)
      .limit(input.customerScope === "island" ? 10000 : 5000);
    customers.forEach((r) => {
      const phone = cleanPhone(r.phone);
      if (phone) values.set(phone, r.name);
    });
  }
  return [...values.entries()].map(([phone, displayName]) => ({
    phone,
    displayName,
  }));
}

export async function resolveRecipients(input: {
  numbers?: string;
  branchIds?: string[];
  regionIds?: string[];
  groups?: string[];
  merchantIds?: string[];
  customerDistrict?: string;
  customerScope?: "individual" | "district" | "region" | "island";
}) {
  const values = new Map<string, string | undefined>();
  for (const phone of parseNumbers(input.numbers ?? ""))
    values.set(phone, undefined);
  for (const item of await phonesFromFilters(input))
    values.set(item.phone, item.displayName);
  return [...values.entries()].map(([phone, displayName]) => ({
    phone,
    displayName: displayName ?? null,
  }));
}

export async function officialRecipientOptions() {
  const [staff, branches, regions, memberships] = await Promise.all([
    db
      .select({
        id: user.id,
        name: user.name,
        phone: user.phone,
        branchId: user.branchId,
        branchName: branch.name,
        branchCode: branch.code,
      })
      .from(user)
      .leftJoin(branch, eq(branch.id, user.branchId))
      .where(eq(user.status, "active"))
      .orderBy(asc(user.name)),
    db
      .select({
        id: branch.id,
        code: branch.code,
        name: branch.name,
        type: branch.type,
      })
      .from(branch)
      .where(eq(branch.status, "active"))
      .orderBy(asc(branch.code)),
    db
      .select({ id: region.id, name: region.name })
      .from(region)
      .where(eq(region.status, "active"))
      .orderBy(asc(region.name)),
    db.select().from(regionBranch),
  ]);
  const regionIdsByBranch = new Map<string, string[]>();
  for (const membership of memberships)
    regionIdsByBranch.set(membership.branchId, [
      ...(regionIdsByBranch.get(membership.branchId) ?? []),
      membership.regionId,
    ]);
  const branchIdsByRegion = new Map<string, string[]>();
  for (const membership of memberships)
    branchIdsByRegion.set(membership.regionId, [
      ...(branchIdsByRegion.get(membership.regionId) ?? []),
      membership.branchId,
    ]);
  return {
    staff: staff.map((item) => ({
      ...item,
      regionIds: regionIdsByBranch.get(item.branchId) ?? [],
    })),
    branches,
    regions: regions.map((item) => ({
      ...item,
      branchIds: branchIdsByRegion.get(item.id) ?? [],
    })),
  };
}

export async function merchantRecipientOptions() {
  const rows = await db
    .select({
      id: merchant.id,
      name: merchant.name,
      phone: merchant.contactPhone,
      address: merchant.address,
    })
    .from(merchant)
    .where(eq(merchant.status, "active"))
    .orderBy(asc(merchant.name));
  return rows.map((row) => ({
    ...row,
    district: districtFromAddress(row.address),
  }));
}

export async function createCampaign(
  input: {
    name: string;
    message: string;
    source?: string;
    recipients: { phone: string; displayName?: string | null }[];
  },
  actor: Principal,
) {
  const message = input.message.trim();
  if (!message || message.length > 480)
    errors.badRequest("SMS message must be between 1 and 480 characters.");
  const recipients = [
    ...new Map(input.recipients.map((r) => [cleanPhone(r.phone), r])).entries(),
  ]
    .filter(([phone]) => phone)
    .map(([phone, r]) => ({
      phone: phone!,
      displayName: r.displayName ?? null,
    }));
  if (!recipients.length)
    errors.badRequest("Select at least one valid recipient.");
  return db.transaction(async (tx) => {
    try {
      await tx.insert(smsPlatformBalance).values({ id: "main", balance: 2000 });
    } catch (error) {
      if (!/duplicate entry|duplicate key|unique constraint failed/i.test(errorChain(error))) throw error;
    }
    const [current] = await tx
      .select()
      .from(smsPlatformBalance)
      .where(eq(smsPlatformBalance.id, "main"));
    if (current.balance < recipients.length)
      errors.conflict(
        `SMS balance is ${current.balance}; ${recipients.length} SMS are required.`,
      );
    const remaining = current.balance - recipients.length;
    await tx
      .update(smsPlatformBalance)
      .set({
        balance: remaining,
        updatedAt: new Date(),
        updatedById: actor.userId,
      })
      .where(
        and(
          eq(smsPlatformBalance.id, "main"),
          gte(smsPlatformBalance.balance, recipients.length),
        ),
      );
    const campaignId = prefixedId("smscmp");
    await tx
      .insert(smsPlatformCampaign)
      .values({
        id: campaignId,
        name: input.name.trim() || "SMS campaign",
        source: input.source ?? "manual",
        message,
        recipientCount: recipients.length,
        createdById: actor.userId,
        createdByName: actor.name,
      });
    await tx
      .insert(smsPlatformLedger)
      .values({
        id: prefixedId("smsled"),
        delta: -recipients.length,
        balanceAfter: remaining,
        reason: `Reserved for ${campaignId}`,
        actorId: actor.userId,
      });
    for (const recipient of recipients) {
      const recipientId = prefixedId("smsrcp");
      await tx
        .insert(smsPlatformRecipient)
        .values({
          id: recipientId,
          campaignId,
          phone: recipient.phone,
          displayName: recipient.displayName,
        });
      await enqueue(
        "sms_platform.send",
        { recipientId, campaignId, phone: recipient.phone, body: message },
        tx,
      );
    }
    return {
      campaignId,
      recipientCount: recipients.length,
      balance: remaining,
    };
  });
}

export async function claimRecipient(recipientId: string): Promise<boolean> {
  const result = await db
    .update(smsPlatformRecipient)
    .set({ state: "processing" })
    .where(
      and(
        eq(smsPlatformRecipient.id, recipientId),
        eq(smsPlatformRecipient.state, "queued"),
      ),
    );
  const affected = Array.isArray(result) ? result.length : Number(result?.affectedRows ?? result?.rowsAffected ?? 0);
  return affected > 0;
}

export async function completeRecipient(
  recipientId: string,
  result: { state: "sent" | "failed"; smsLogId?: string; reason?: string },
) {
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(smsPlatformRecipient)
      .where(eq(smsPlatformRecipient.id, recipientId))
      .limit(1);
    if (!row || row.state !== "processing") return false;
    await tx
      .update(smsPlatformRecipient)
      .set({
        state: result.state,
        smsLogId: result.smsLogId ?? null,
        reason: result.reason ?? null,
      })
      .where(
        and(
          eq(smsPlatformRecipient.id, recipientId),
          eq(smsPlatformRecipient.state, "processing"),
        ),
      );
    await tx
      .update(smsPlatformCampaign)
      .set(
        result.state === "sent"
          ? { sentCount: sql`${smsPlatformCampaign.sentCount} + 1` }
          : { failedCount: sql`${smsPlatformCampaign.failedCount} + 1` },
      )
      .where(eq(smsPlatformCampaign.id, row.campaignId));
    if (result.state === "failed") {
      try {
        await tx.insert(smsPlatformBalance).values({ id: "main", balance: 2000 });
      } catch (error) {
        if (!/duplicate entry|duplicate key|unique constraint failed/i.test(errorChain(error))) throw error;
      }
      const [balance] = await tx
        .select()
        .from(smsPlatformBalance)
        .where(eq(smsPlatformBalance.id, "main"));
      const restored = balance.balance + 1;
      await tx
        .update(smsPlatformBalance)
        .set({ balance: restored, updatedAt: new Date() })
        .where(eq(smsPlatformBalance.id, "main"));
      await tx
        .insert(smsPlatformLedger)
        .values({
          id: prefixedId("smsled"),
          delta: 1,
          balanceAfter: restored,
          reason: `Refund failed recipient ${recipientId}`,
        });
    }
    return true;
  });
}

export async function listCampaigns() {
  return db
    .select()
    .from(smsPlatformCampaign)
    .orderBy(desc(smsPlatformCampaign.createdAt))
    .limit(100);
}
export async function listRecipients(campaignId: string) {
  return db
    .select()
    .from(smsPlatformRecipient)
    .where(eq(smsPlatformRecipient.campaignId, campaignId))
    .orderBy(asc(smsPlatformRecipient.createdAt));
}

/**
 * The shared SMS log is the authoritative delivery history for every SMS
 * purpose, including OTP, POD, notifications, automatic messages and campaigns.
 * Campaign recipient counters alone cannot represent those rows.
 */
export async function deliveryHistory() {
  const [totalRow, statusRows, purposeRows, failureRows] = await Promise.all([
    db.select({ count: sql<number>`count(*)` }).from(smsLog),
    db
      .select({ state: smsLog.state, count: sql<number>`count(*)` })
      .from(smsLog)
      .groupBy(smsLog.state)
      .orderBy(smsLog.state),
    db
      .select({ purpose: smsLog.purpose, state: smsLog.state, count: sql<number>`count(*)` })
      .from(smsLog)
      .groupBy(smsLog.purpose, smsLog.state)
      .orderBy(smsLog.purpose, smsLog.state),
    db
      .select({
        id: smsLog.id,
        toPhone: smsLog.toPhone,
        purpose: smsLog.purpose,
        state: smsLog.state,
        reason: smsLog.rawResponse,
        gatewayRef: smsLog.gatewayRef,
        createdAt: smsLog.createdAt,
      })
      .from(smsLog)
      .where(inArray(smsLog.state, ["failed", "undelivered"]))
      .orderBy(desc(smsLog.createdAt))
      .limit(100),
  ]);

  return {
    total: Number(totalRow[0]?.count ?? 0),
    byState: statusRows.map((row) => ({ state: row.state, count: Number(row.count) })),
    byPurpose: purposeRows.map((row) => ({
      purpose: row.purpose,
      state: row.state,
      count: Number(row.count),
    })),
    failures: failureRows.map((row) => ({
      ...row,
      reason: row.reason || (row.state === "undelivered" ? "Gateway reported undelivered." : "No gateway reason recorded."),
    })),
  };
}
async function ensureDefaults() {
  const insertIfMissing = async (insert: () => Promise<unknown>) => {
    try {
      await insert();
    } catch (error) {
      if (!/duplicate entry|duplicate key|unique constraint failed/i.test(errorChain(error))) throw error;
    }
  };
  for (const row of [
    {
      id: "sms-birthday-staff",
      name: "Staff birthday",
      category: "birthday",
      body: "Happy birthday {{name}}. Wishing you a wonderful day from NatEx.",
      active: true,
    },
    {
      id: "sms-birthday-merchants",
      name: "Merchant birthday",
      category: "birthday",
      body: "Happy birthday {{name}}. Thank you for being a valued NatEx partner.",
      active: true,
    },
  ]) await insertIfMissing(() => db.insert(smsPlatformTemplate).values(row));
  for (const row of [
    { id: "sms-rule-festival-staff", category: "festival", audience: "staff", enabled: true },
    { id: "sms-rule-festival-merchants", category: "festival", audience: "merchants", enabled: true },
    { id: "sms-rule-broadcast-customers", category: "broadcast", audience: "customers", enabled: true },
  ]) await insertIfMissing(() => db.insert(smsPlatformAudienceRule).values(row));
  for (const row of [
    { id: "sms-birthday-setting-staff", audience: "staff", enabled: false, templateId: "sms-birthday-staff" },
    { id: "sms-birthday-setting-merchants", audience: "merchants", enabled: false, templateId: "sms-birthday-merchants" },
  ]) await insertIfMissing(() => db.insert(smsPlatformBirthdaySetting).values(row));
}
export async function listTemplates() {
  await ensureDefaults();
  return db
    .select()
    .from(smsPlatformTemplate)
    .orderBy(asc(smsPlatformTemplate.name));
}
export async function upsertTemplate(
  input: {
    id?: string;
    name: string;
    category: string;
    body: string;
    active?: boolean;
  },
  actor: Principal,
) {
  if (!input.body.trim() || input.body.length > 480)
    errors.badRequest("Template body must be between 1 and 480 characters.");
  if (input.id) {
    const [old] = await db
      .select()
      .from(smsPlatformTemplate)
      .where(eq(smsPlatformTemplate.id, input.id));
    if (!old) errors.notFound("Template not found.");
    await db
      .update(smsPlatformTemplate)
      .set({
        name: input.name.trim(),
        category: input.category,
        body: input.body.trim(),
        active: input.active ?? true,
        version: old.version + 1,
        updatedById: actor.userId,
        updatedAt: new Date(),
      })
      .where(eq(smsPlatformTemplate.id, input.id));
    return input.id;
  }
  const id = prefixedId("smstpl");
  await db
    .insert(smsPlatformTemplate)
    .values({
      id,
      name: input.name.trim(),
      category: input.category,
      body: input.body.trim(),
      active: input.active ?? true,
      updatedById: actor.userId,
    });
  return id;
}
export async function listRules() {
  await ensureDefaults();
  return db
    .select()
    .from(smsPlatformAudienceRule)
    .orderBy(
      asc(smsPlatformAudienceRule.category),
      asc(smsPlatformAudienceRule.audience),
    );
}
export async function saveRule(
  input: {
    category: string;
    audience: string;
    enabled: boolean;
    filtersJson?: string;
  },
  actor: Principal,
) {
  const ruleValues = {
    id: prefixedId("smsrule"),
    category: input.category,
    audience: input.audience,
    enabled: input.enabled,
    filtersJson: input.filtersJson ?? "{}",
    updatedById: actor.userId,
  };
  try {
    await db.insert(smsPlatformAudienceRule).values(ruleValues);
  } catch (error) {
    if (!/duplicate entry|duplicate key|unique constraint failed/i.test(errorChain(error))) throw error;
    await db
      .update(smsPlatformAudienceRule)
      .set({
        enabled: input.enabled,
        filtersJson: input.filtersJson ?? "{}",
        updatedById: actor.userId,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(smsPlatformAudienceRule.category, input.category),
          eq(smsPlatformAudienceRule.audience, input.audience),
        ),
      );
  }
}
export async function birthdaySettings() {
  await ensureDefaults();
  return db
    .select()
    .from(smsPlatformBirthdaySetting)
    .orderBy(asc(smsPlatformBirthdaySetting.audience));
}
export async function saveBirthdaySetting(
  input: {
    audience: "staff" | "merchants";
    enabled: boolean;
    templateId?: string | null;
  },
  actor: Principal,
) {
  const settingValues = {
    id: prefixedId("smsbset"),
    audience: input.audience,
    enabled: input.enabled,
    templateId: input.templateId ?? null,
    updatedById: actor.userId,
  };
  try {
    await db.insert(smsPlatformBirthdaySetting).values(settingValues);
  } catch (error) {
    if (!/duplicate entry|duplicate key|unique constraint failed/i.test(errorChain(error))) throw error;
    await db
      .update(smsPlatformBirthdaySetting)
      .set({
        enabled: input.enabled,
        templateId: input.templateId ?? null,
        updatedById: actor.userId,
        updatedAt: new Date(),
      })
      .where(eq(smsPlatformBirthdaySetting.audience, input.audience));
  }
}
export async function birthdayRuns() {
  return db
    .select()
    .from(smsPlatformBirthdayRun)
    .orderBy(desc(smsPlatformBirthdayRun.createdAt))
    .limit(100);
}

export async function processBirthdays(runDate: string) {
  await ensureDefaults();
  const monthDay = runDate.slice(5);
  const settings = await db
    .select()
    .from(smsPlatformBirthdaySetting)
    .where(eq(smsPlatformBirthdaySetting.enabled, true));
  const admins = await db
    .select({
      id: user.id,
      name: user.name,
      role: user.role,
      roles: user.roles,
      branchId: user.branchId,
    })
    .from(user)
    .where(inArray(user.role, ["admin", "gom", "super_admin", "nos_admin"]))
    .limit(1);
  const actor = admins[0];
  if (!actor) return { queued: 0 };
  let queued = 0;
  for (const setting of settings) {
    const targets =
      setting.audience === "staff"
        ? await db
            .select({
              id: hrEmployee.id,
              name: hrEmployee.fullName,
              phone: hrEmployee.phone,
            })
            .from(hrEmployee)
            .where(
              and(
                eq(hrEmployee.status, "active"),
                like(hrEmployee.dateOfBirth, `%${monthDay}`),
              ),
            )
        : await db
            .select({
              id: merchant.id,
              name: merchant.name,
              phone: merchant.contactPhone,
            })
            .from(merchant)
            .where(
              and(
                eq(merchant.status, "active"),
                like(merchant.birthday, `%${monthDay}`),
              ),
            );
    const template = setting.templateId
      ? (
          await db
            .select()
            .from(smsPlatformTemplate)
            .where(eq(smsPlatformTemplate.id, setting.templateId))
            .limit(1)
        )[0]
      : null;
    if (!template) continue;
    for (const target of targets) {
      const phone = cleanPhone(target.phone ?? "");
      if (!phone) continue;
      const birthdayRunId = prefixedId("smsbday");
      try {
        await db
          .insert(smsPlatformBirthdayRun)
          .values({
            id: birthdayRunId,
            runDate,
            audience: setting.audience,
            targetKey: target.id,
            phone,
            state: "claimed",
          });
      } catch (error) {
        if (!/duplicate entry|duplicate key|unique constraint failed/i.test(errorChain(error))) throw error;
        continue;
      }
      const claim = { id: birthdayRunId };
      const campaign = await createCampaign(
        {
          name: `${setting.audience} birthday ${runDate}`,
          source: "birthday",
          message: template.body.replaceAll("{{name}}", target.name),
          recipients: [{ phone, displayName: target.name }],
        },
        {
          userId: actor.id,
          name: actor.name,
          role: actor.role as Principal["role"],
          roles: actor.roles ? JSON.parse(actor.roles || "[]") : [actor.role],
          branchId: actor.branchId,
        },
      );
      await db
        .update(smsPlatformBirthdayRun)
        .set({ campaignId: campaign.campaignId, state: "queued" })
        .where(eq(smsPlatformBirthdayRun.id, claim.id));
      queued += 1;
    }
  }
  return { queued };
}

export async function report() {
  const byUser = await db
    .select({
      userId: smsPlatformCampaign.createdById,
      userName: smsPlatformCampaign.createdByName,
      sms: sql<number>`sum(${smsPlatformCampaign.recipientCount})`,
    })
    .from(smsPlatformCampaign)
    .groupBy(smsPlatformCampaign.createdById, smsPlatformCampaign.createdByName)
    .orderBy(desc(sql`sum(${smsPlatformCampaign.recipientCount})`));
  const [automatic] = await db
    .select({ sms: sql<number>`count(*)` })
    .from(smsPlatformRecipient)
    .innerJoin(
      smsPlatformCampaign,
      eq(smsPlatformRecipient.campaignId, smsPlatformCampaign.id),
    )
    .where(
      inArray(smsPlatformCampaign.source, [
        "birthday",
        "automatic",
        "festival",
      ]),
    );
  return {
    byUser,
    automaticSms: Number(automatic?.sms ?? 0),
    campaigns: await listCampaigns(),
  };
}

export async function customerSearch(query: string) {
  const q = `%${query.trim()}%`;
  return db
    .select({
      id: parcel.id,
      name: parcel.consigneeName,
      phone: parcel.consigneePhone,
      address: parcel.destAddress,
    })
    .from(parcel)
    .where(orLike(q))
    .limit(50);
}
function orLike(q: string) {
  return sql`(${parcel.consigneeName} like ${q} or ${parcel.consigneePhone} like ${q} or ${parcel.destAddress} like ${q})`;
}

export async function campaignForRecipient(id: string) {
  const [row] = await db
    .select()
    .from(smsPlatformRecipient)
    .where(eq(smsPlatformRecipient.id, id));
  return row;
}
export async function smsLogForRecipient(id: string) {
  const [row] = await db
    .select({ log: smsLog })
    .from(smsPlatformRecipient)
    .leftJoin(smsLog, eq(smsPlatformRecipient.smsLogId, smsLog.id))
    .where(eq(smsPlatformRecipient.id, id));
  return row?.log ?? null;
}
export { hrEmployee };
