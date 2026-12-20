import { and, asc, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { db } from "../../database";
import { runsheet, runsheetItem } from "../../database/schema/delivery";
import { riderSettlement, riderSettlementItem } from "../../database/schema/cod";
import { getParcelById } from "../parcels/service";
import { getMerchant } from "../merchants/service";
import { chargeByParcel } from "../freight/ledger";
import { operationalBranchScope } from "../identity/service";
import { isGlobalScope, type Principal } from "../../shared/auth";
import { errors } from "../../shared/errors";
import { auditInsert } from "../../shared/audit";
import { prefixedId } from "../../shared/ulid";
import { insertWithFreshCode, mintDocumentCode } from "../../shared/codes";
import { colomboToday } from "../../shared/time";

const MANAGER_ROLES = new Set(["ops", "admin", "nos_admin", "gom"]);
const METHODS = ["bank_deposited", "hub_settle", "others"] as const;
type PaymentMethod = (typeof METHODS)[number];

function nextCalendarDay(day: string): string {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + 1);
  return date.toISOString().slice(0, 10);
}

export type RiderSettlementPaymentMethod = PaymentMethod;

export function validatePaymentMethod(input: {
  paymentMethod: RiderSettlementPaymentMethod;
  amountCents: number;
  remark?: string | null;
}): void {
  if (input.paymentMethod === "others" && !input.remark?.trim()) errors.badRequest("A remark is required for the others payment method.");
  if (input.amountCents <= 0) errors.badRequest("Settlement amount must be positive.");
}

export interface SettlementAllocationItem {
  runsheetItemId: string;
  parcelId: string;
  remainingCents: number;
  codAmountCents: number;
  deliveryChargeCents: number;
  additionalChargeCents: number;
  codIncludesDeliveryCharge?: boolean;
}

export interface SettlementAllocation<T extends SettlementAllocationItem> {
  items: Array<T & {
    settledCents: number;
    remainingCents: number;
    codSettledCents: number;
    deliveryChargeSettledCents: number;
    additionalChargeSettledCents: number;
  }>;
  totals: {
    settledCents: number;
    codSettledCents: number;
    deliveryChargeSettledCents: number;
    additionalChargeSettledCents: number;
  };
}

export function allocateSettlement<T extends SettlementAllocationItem>(items: readonly T[], amountCents: number): SettlementAllocation<T> {
  if (amountCents > items.reduce((sum, item) => sum + Math.max(0, item.remainingCents), 0)) {
    errors.conflict("Settlement amount exceeds the remaining runsheet balance.");
  }

  let left = amountCents;
  const allocated: SettlementAllocation<T>["items"] = [];
  const totals = { settledCents: 0, codSettledCents: 0, deliveryChargeSettledCents: 0, additionalChargeSettledCents: 0 };
  for (const item of items) {
    if (!left) break;
    const settledCents = Math.min(left, Math.max(0, item.remainingCents));
    if (!settledCents) continue;
    let componentLeft = settledCents;
    const codSettledCents = Math.min(componentLeft, Math.max(0, item.codAmountCents));
    componentLeft -= codSettledCents;
    // When the customer-paid COD figure already includes freight, the
    // delivery component is traceable but must not be collected a second time.
    const collectibleDeliveryCents = item.codIncludesDeliveryCharge ? 0 : item.deliveryChargeCents;
    const deliveryChargeSettledCents = Math.min(componentLeft, Math.max(0, collectibleDeliveryCents));
    componentLeft -= deliveryChargeSettledCents;
    const additionalChargeSettledCents = Math.min(componentLeft, Math.max(0, item.additionalChargeCents));
    allocated.push({
      ...item,
      settledCents,
      remainingCents: item.remainingCents - settledCents,
      codSettledCents,
      deliveryChargeSettledCents,
      additionalChargeSettledCents,
    });
    left -= settledCents;
    totals.settledCents += settledCents;
    totals.codSettledCents += codSettledCents;
    totals.deliveryChargeSettledCents += deliveryChargeSettledCents;
    totals.additionalChargeSettledCents += additionalChargeSettledCents;
  }
  if (left) errors.conflict("Settlement amount cannot be allocated to this runsheet.");
  return { items: allocated, totals };
}

function assertManager(principal: Principal): void {
  if (!MANAGER_ROLES.has(principal.role)) errors.forbidden("Only Operations or an authorized hub manager may manage rider settlements.");
}

async function branchIds(principal: Principal): Promise<string[] | null> {
  if (isGlobalScope(principal.role)) return null;
  if (!principal.roles.includes("ops") && !principal.roles.includes("regional_manager")) errors.forbidden("This account has no rider settlement branch scope.");
  return (await operationalBranchScope(principal)) ?? [];
}

function scopeWhere(principal: Principal, requestedBranchId?: string) {
  if (principal.role === "rider") return eq(runsheet.riderId, principal.userId);
  if (principal.roles.includes("ops") || principal.roles.includes("regional_manager")) return requestedBranchId ? eq(runsheet.branchId, requestedBranchId) : undefined;
  return requestedBranchId ? eq(runsheet.branchId, requestedBranchId) : undefined;
}

async function itemProjection(item: typeof runsheetItem.$inferSelect) {
  const parcel = await getParcelById(item.parcelId);
  const merchant = parcel?.merchantId ? await getMerchant(parcel.merchantId) : null;
  const charge = await chargeByParcel(item.parcelId);
  const totalFreight = Math.max(0, item.freightAmountCents || charge?.amountCents || 0);
  const additional = Math.min(totalFreight, Math.max(0, Number(parcel?.additionalAmountCents ?? charge?.additionalAmountCents ?? 0)));
  const delivery = Math.max(0, totalFreight - additional);
  return {
    runsheetItemId: item.id,
    parcelId: item.parcelId,
    awb: item.awb,
    parcelName: item.consigneeName,
    merchantName: merchant?.name ?? null,
    merchantId: parcel?.merchantId ?? null,
    codAmountCents: Math.max(0, item.codAmountCents),
    deliveryChargeCents: delivery,
    additionalChargeCents: additional,
    codIncludesDeliveryCharge: Boolean(parcel?.codIncludesDeliveryCharge),
  };
}

async function visibleRunsheet(id: string, principal: Principal) {
  const [row] = await db.select().from(runsheet).where(eq(runsheet.id, id)).limit(1);
  if (!row) errors.notFound("Runsheet");
  if (principal.role === "rider" && row!.riderId !== principal.userId) errors.forbidden("A rider may only use their own runsheet.");
  if (principal.roles.includes("ops") || principal.roles.includes("regional_manager")) {
    const allowed = (await operationalBranchScope(principal)) ?? [];
    if (!allowed.includes(row!.branchId)) errors.forbidden("This runsheet is outside your Operations branch scope.");
  }
  return row!;
}

async function settledByItem(itemIds: string[]) {
  if (!itemIds.length) return new Map<string, number>();
  const rows = await db.select({ itemId: riderSettlementItem.runsheetItemId, amount: sql<number>`coalesce(sum(${riderSettlementItem.settledCents}), 0)` })
    .from(riderSettlementItem).innerJoin(riderSettlement, eq(riderSettlement.id, riderSettlementItem.settlementId))
    .where(and(inArray(riderSettlementItem.runsheetItemId, itemIds), sql`${riderSettlement.status} <> 'rejected'`))
    .groupBy(riderSettlementItem.runsheetItemId);
  return new Map(rows.map((row) => [row.itemId, Number(row.amount)]));
}

export async function listRunsheets(principal: Principal, input: { branchId?: string; from?: string; to?: string } = {}) {
  if (input.branchId && !isGlobalScope(principal.role)) {
    const allowed = (await operationalBranchScope(principal)) ?? [];
    if (!allowed.includes(input.branchId)) errors.forbidden("This runsheet branch is outside your authorized scope.");
  }
  const rows = await db.select().from(runsheet).where(and(scopeWhere(principal, input.branchId), input.from ? gte(runsheet.runDate, input.from) : undefined, input.to ? lt(runsheet.runDate, nextCalendarDay(input.to)) : undefined))
    .orderBy(desc(runsheet.runDate), asc(runsheet.code)).limit(500);
  const ids = rows.map((row) => row.id);
  const items = ids.length ? await db.select().from(runsheetItem).where(inArray(runsheetItem.runsheetId, ids)) : [];
  const settled = await settledByItem(items.map((item) => item.id));
  const totals = new Map<string, number>();
  for (const item of items) totals.set(item.runsheetId, (totals.get(item.runsheetId) ?? 0) + (settled.get(item.id) ?? 0));
  return rows.map((row) => ({ id: row.id, code: row.code, runDate: row.runDate, riderId: row.riderId, riderName: row.riderName, branchId: row.branchId, status: row.status, settledCents: totals.get(row.id) ?? 0 }));
}

export async function getRunsheetDetail(id: string, principal: Principal) {
  const row = await visibleRunsheet(id, principal);
  const raw = await db.select().from(runsheetItem).where(eq(runsheetItem.runsheetId, id)).orderBy(asc(runsheetItem.seq));
  const projected = await Promise.all(raw.map(itemProjection));
  const settled = await settledByItem(raw.map((item) => item.id));
  const items = projected.map((item) => {
    const settledCents = settled.get(item.runsheetItemId) ?? 0;
    const totalCents = item.codAmountCents + (item.codIncludesDeliveryCharge ? 0 : item.deliveryChargeCents) + item.additionalChargeCents;
    return { ...item, settledCents, remainingCents: Math.max(0, totalCents - settledCents) };
  });
  return { runsheet: row, items, totals: items.reduce((sum, item) => ({ codCents: sum.codCents + item.codAmountCents, deliveryCents: sum.deliveryCents + item.deliveryChargeCents, additionalCents: sum.additionalCents + item.additionalChargeCents, settledCents: sum.settledCents + item.settledCents, remainingCents: sum.remainingCents + item.remainingCents }), { codCents: 0, deliveryCents: 0, additionalCents: 0, settledCents: 0, remainingCents: 0 }) };
}

export async function submit(input: { runsheetId: string; clientId: string; paymentMethod: PaymentMethod; amountCents: number; remark?: string | null }, actor: Principal) {
  validatePaymentMethod(input);
  const sheet = await visibleRunsheet(input.runsheetId, actor);
  const existing = await db.select({ id: riderSettlement.id }).from(riderSettlement).where(eq(riderSettlement.clientId, input.clientId)).limit(1);
  if (existing[0]) return getSettlement(existing[0].id);
  const detail = await getRunsheetDetail(sheet.id, actor);
  const allocation = allocateSettlement(detail.items, input.amountCents);
  const chosen = allocation.items;
  const { codSettledCents, deliveryChargeSettledCents, additionalChargeSettledCents } = allocation.totals;
  return db.transaction(async (tx) => {
    const replay = await tx.select().from(riderSettlement).where(eq(riderSettlement.clientId, input.clientId)).limit(1);
    if (replay[0]) return getSettlement(replay[0].id);
    const id = prefixedId("rst");
    const { result: header } = await insertWithFreshCode("rider_settlement", () => mintDocumentCode("RDS", colomboToday()), (code) => async (code) => { await tx.insert(riderSettlement).values({ id, code, riderId: sheet.riderId, riderName: sheet.riderName, runsheetId: sheet.id, runsheetCode: sheet.code, branchId: sheet.branchId, status: "submitted", paymentMethod: input.paymentMethod, remark: input.remark?.trim() || null, settledCents: input.amountCents, codSettledCents, deliveryChargeSettledCents, additionalChargeSettledCents, submittedById: actor.userId, submittedByName: actor.name, submittedByRole: actor.role, clientId: input.clientId }).; return (await tx.select().from(riderSettlement).where(eq(riderSettlement.id, id)).limit(1))[0]!; });
    await tx.insert(riderSettlementItem).values(chosen.map((item) => ({ id: prefixedId("rsi"), settlementId: id, runsheetItemId: item.runsheetItemId, parcelId: item.parcelId, awb: item.awb, merchantId: item.merchantId, merchantName: item.merchantName, codAmountCents: item.codAmountCents, deliveryChargeCents: item.deliveryChargeCents, additionalChargeCents: item.additionalChargeCents, deliveryChargeIncludedInCod: item.codIncludesDeliveryCharge, settledCents: item.settledCents, remainingCents: item.remainingCents })));
    await auditInsert({ entity: "rider_settlement", entityId: id, action: "rider_settlement.submitted", actor, after: header }, tx);
    return header!;
  });
}

/** Record cash received directly by a hub/operations manager. */
export async function receive(input: { runsheetId: string; clientId: string; paymentMethod: PaymentMethod; amountCents: number; remark?: string | null }, actor: Principal) {
  assertManager(actor);
  validatePaymentMethod(input);
  const sheet = await visibleRunsheet(input.runsheetId, actor);
  const existing = await db.select({ id: riderSettlement.id }).from(riderSettlement).where(eq(riderSettlement.clientId, input.clientId)).limit(1);
  if (existing[0]) return getSettlement(existing[0].id);
  const detail = await getRunsheetDetail(sheet.id, actor);
  const allocation = allocateSettlement(detail.items, input.amountCents);
  const chosen = allocation.items;
  const { codSettledCents, deliveryChargeSettledCents, additionalChargeSettledCents } = allocation.totals;
  return db.transaction(async (tx) => {
    const replay = await tx.select().from(riderSettlement).where(eq(riderSettlement.clientId, input.clientId)).limit(1);
    if (replay[0]) return getSettlement(replay[0].id);
    const id = prefixedId("rst");
    const { result: header } = await insertWithFreshCode("rider_settlement", () => mintDocumentCode("RDS", colomboToday()), (code) => async (code) => { await tx.insert(riderSettlement).values({ id, code, riderId: sheet.riderId, riderName: sheet.riderName, runsheetId: sheet.id, runsheetCode: sheet.code, branchId: sheet.branchId, status: "confirmed", paymentMethod: input.paymentMethod, remark: input.remark?.trim() || null, settledCents: input.amountCents, codSettledCents, deliveryChargeSettledCents, additionalChargeSettledCents, submittedById: actor.userId, submittedByName: actor.name, submittedByRole: actor.role, confirmedById: actor.userId, confirmedByName: actor.name, confirmedAt: new Date(), clientId: input.clientId }).; return (await tx.select().from(riderSettlement).where(eq(riderSettlement.id, id)).limit(1))[0]!; });
    await tx.insert(riderSettlementItem).values(chosen.map((item) => ({ id: prefixedId("rsi"), settlementId: id, runsheetItemId: item.runsheetItemId, parcelId: item.parcelId, awb: item.awb, merchantId: item.merchantId, merchantName: item.merchantName, codAmountCents: item.codAmountCents, deliveryChargeCents: item.deliveryChargeCents, additionalChargeCents: item.additionalChargeCents, deliveryChargeIncludedInCod: item.codIncludesDeliveryCharge, settledCents: item.settledCents, remainingCents: item.remainingCents })));
    await auditInsert({ entity: "rider_settlement", entityId: id, action: "rider_settlement.received", actor, after: header }, tx);
    return header!;
  });
}

export async function getSettlement(id: string) {
  const [header] = await db.select().from(riderSettlement).where(eq(riderSettlement.id, id));
  if (!header) errors.notFound("Rider settlement");
  const items = await db.select().from(riderSettlementItem).where(eq(riderSettlementItem.settlementId, id));
  return { ...header!, items };
}

export async function decide(input: { id: string; decision: "confirmed" | "rejected"; reason?: string | null }, actor: Principal) {
  assertManager(actor);
  const [current] = await db.select().from(riderSettlement).where(eq(riderSettlement.id, input.id));
  if (!current) errors.notFound("Rider settlement");
  if ((actor.roles.includes("ops") || actor.roles.includes("regional_manager")) && !((await operationalBranchScope(actor)) ?? []).includes(current!.branchId)) errors.forbidden("This settlement is outside your Operations branch scope.");
  if (current!.status !== "submitted") errors.conflict("Only submitted settlements can be confirmed or rejected.");
  if (input.decision === "rejected" && !input.reason?.trim()) errors.badRequest("A rejection reason is required.");
  return db.transaction(async (tx) => {
    const [locked] = await tx.select().from(riderSettlement).where(eq(riderSettlement.id, input.id));
    if (!locked || locked.status !== "submitted") errors.conflict("This settlement has already been decided.");
    const update = { status: input.decision, confirmedById: actor.userId, confirmedByName: actor.name, confirmedAt: new Date(), rejectionReason: input.decision === "rejected" ? input.reason!.trim() : null } as const;
    const updateResult = await tx.update(riderSettlement).set(update).where(and(eq(riderSettlement.id, input.id), eq(riderSettlement.status, "submitted")));
    const updated = Array.isArray(updateResult)
      ? updateResult[0]
      : Number(updateResult?.affectedRows ?? 0) > 0
        ? (await tx.select().from(riderSettlement).where(eq(riderSettlement.id, input.id)).limit(1))[0]
        : undefined;
    if (!updated) errors.conflict("This settlement has already been decided.");
    await auditInsert({ entity: "rider_settlement", entityId: input.id, action: `rider_settlement.${input.decision}`, actor, before: locked, after: updated }, tx);
    return updated!;
  });
}

export async function report(principal: Principal, input: { from?: string; to?: string; riderId?: string; runsheetId?: string; status?: "submitted" | "confirmed" | "rejected" }) {
  const allowed = await branchIds(principal);
  const filters = [input.from ? gte(riderSettlement.submittedAt, new Date(`${input.from}T00:00:00+05:30`)) : undefined, input.to ? lt(riderSettlement.submittedAt, new Date(`${nextCalendarDay(input.to)}T00:00:00+05:30`)) : undefined, input.riderId ? eq(riderSettlement.riderId, input.riderId) : undefined, input.runsheetId ? eq(riderSettlement.runsheetId, input.runsheetId) : undefined, input.status ? eq(riderSettlement.status, input.status) : undefined, allowed ? (allowed.length ? inArray(riderSettlement.branchId, allowed) : sql`1 = 0`) : undefined].filter(Boolean);
  const rows = await db.select().from(riderSettlement).where(filters.length ? and(...filters) : undefined).orderBy(desc(riderSettlement.submittedAt)).limit(1000);
  const items = rows.length ? await db.select().from(riderSettlementItem).where(inArray(riderSettlementItem.settlementId, rows.map((row) => row.id))) : [];
  const balances = await Promise.all([...new Set(rows.map((row) => row.runsheetId))].map(async (runsheetId) => {
    const detail = await getRunsheetDetail(runsheetId, principal);
    return [runsheetId, detail.totals.remainingCents] as const;
  }));
  const remainingByRunsheet = new Map(balances);
  const sums = rows.reduce((s, row) => ({ settledCents: s.settledCents + (row.status === "confirmed" ? row.settledCents : 0), submittedCents: s.submittedCents + (row.status === "submitted" ? row.settledCents : 0), remainingCents: s.remainingCents + (remainingByRunsheet.get(row.runsheetId) ?? 0), codCents: s.codCents + (row.status === "confirmed" ? row.codSettledCents : 0), deliveryCents: s.deliveryCents + (row.status === "confirmed" ? row.deliveryChargeSettledCents : 0), additionalCents: s.additionalCents + (row.status === "confirmed" ? row.additionalChargeSettledCents : 0) }), { settledCents: 0, submittedCents: 0, remainingCents: 0, codCents: 0, deliveryCents: 0, additionalCents: 0 });
  return { rows: rows.map((row) => ({ ...row, remainingCents: remainingByRunsheet.get(row.runsheetId) ?? 0 })), items, sums };
}
