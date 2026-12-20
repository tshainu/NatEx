import { z } from "zod";
import { and, desc, eq, gte, inArray, isNull, lte } from "drizzle-orm";
import { db } from "../database";
import { dailyClose, hubExpense } from "../database/schema/operations-finance";
import { parcel, parcelEvent } from "../database/schema/parcels";
import { bagItem } from "../database/schema/transport";
import { codEntry } from "../database/schema/cod";
import { region, regionBranch, branch } from "../database/schema/identity";
import { authedProc, mutate } from "../middleware/pipeline";
import { requireRole } from "../middleware/auth";
import { errors } from "../shared/errors";
import type { Principal } from "../shared/auth";
import { prefixedId } from "../shared/ulid";
import { operationalBranchScope } from "../modules/identity/service";

const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const category = z.enum(["parcel", "bag", "transit", "person", "other"]);
const paymentMethod = z.string().trim().min(1).max(80);
const readProc = authedProc.use(requireRole("ops", "regional_manager", "admin", "gom", "super_admin", "nos_admin", "finance", "hr"));
const writeProc = authedProc.use(requireRole("ops", "regional_manager", "admin", "gom", "super_admin", "nos_admin"));
const closeProc = writeProc;

async function allowedBranches(principal: Principal): Promise<string[] | null> {
  return operationalBranchScope(principal);
}

async function assertBranch(principal: Principal, requested?: string): Promise<string[] | null> {
  const allowed = await allowedBranches(principal);
  if (allowed === null) return requested ? [requested] : null;
  if (requested && !allowed.includes(requested)) errors.forbidden("That branch is outside your authorized operating scope.");
  return requested ? [requested] : allowed;
}

async function resolveScope(principal: Principal, scopeType: "hub" | "region", scopeId?: string) {
  const allowed = await allowedBranches(principal);
  if (scopeType === "hub") {
    const id = scopeId ?? (allowed && allowed.length === 1 ? allowed[0] : principal.branchId);
    if (!id) errors.badRequest("A hub scope is required.");
    if (allowed !== null && !allowed.includes(id)) errors.forbidden("That hub is outside your authorized operating scope.");
    const [row] = await db.select({ id: branch.id, name: branch.name }).from(branch).where(eq(branch.id, id));
    if (!row) errors.notFound("Hub");
    return { id, name: row!.name, branchIds: [id] };
  }
  if (!scopeId) errors.badRequest("A region scope is required.");
  const [row] = await db.select({ id: region.id, name: region.name }).from(region).where(eq(region.id, scopeId!));
  if (!row) errors.notFound("Region");
  const members = await db.select({ branchId: regionBranch.branchId }).from(regionBranch).where(eq(regionBranch.regionId, scopeId!));
  const ids = members.map((m) => m.branchId);
  if (allowed !== null && ids.some((id) => !allowed.includes(id))) errors.forbidden("That region contains branches outside your authorized operating scope.");
  return { id: scopeId!, name: row!.name, branchIds: ids };
}

function localDate(value: Date | string): string {
  const d = value instanceof Date ? value : new Date(value);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Colombo", year: "numeric", month: "2-digit", day: "2-digit" }).format(d);
}

async function snapshot(principal: Principal, closeDate: string, scopeType: "hub" | "region", scopeId?: string) {
  const scope = await resolveScope(principal, scopeType, scopeId);
  const parcels = await db.select().from(parcel).where(inArray(parcel.branchId, scope.branchIds.length ? scope.branchIds : ["__none__"]));
  const events = parcels.length ? await db.select().from(parcelEvent).where(inArray(parcelEvent.parcelId, parcels.map((p) => p.id))) : [];
  const bagged = await db.select({ parcelId: bagItem.parcelId }).from(bagItem).where(and(inArray(bagItem.parcelId, parcels.map((p) => p.id)), isNull(bagItem.removedAt)));
  const baggedIds = new Set(bagged.map((r) => r.parcelId));
  const deliveredEvents = new Set(events.filter((e) => e.toStatus.toLowerCase() === "delivered" && localDate(e.ts) === closeDate).map((e) => e.parcelId));
  const unbaggedStatuses = new Set(["booked", "picked", "at_origin_hub", "at-origin-hub"]);
  const unbagged = parcels.filter((p) => unbaggedStatuses.has(p.status.toLowerCase()) && !baggedIds.has(p.id)).length;
  const expenses = await db.select().from(hubExpense).where(and(inArray(hubExpense.branchId, scope.branchIds.length ? scope.branchIds : ["__none__"]), eq(hubExpense.expenseDate, closeDate), eq(hubExpense.status, "active")));
  const ledger = await db.select().from(codEntry).where(inArray(codEntry.branchId, scope.branchIds.length ? scope.branchIds : ["__none__"]));
  const dayLedger = ledger.filter((e) => localDate(e.ts) === closeDate);
  const sum = (rows: { amountCents: number }[]) => rows.reduce((n, r) => n + r.amountCents, 0);
  const collected = dayLedger.filter((e) => e.type === "COLLECT");
  const deposited = dayLedger.filter((e) => e.type === "DEPOSIT");
  const banked = dayLedger.filter((e) => e.type === "BANK");
  const inScope = (p: typeof parcels[number]) => scope.branchIds.includes(p.branchId) || (p.originBranchId ? scope.branchIds.includes(p.originBranchId) : false);
  const inScopeIds = new Set(parcels.filter(inScope).map((p) => p.id));
  const acceptedToday = new Set(events.filter((e) => inScopeIds.has(e.parcelId) && e.toStatus === "AtOriginHub" && localDate(e.ts) === closeDate).map((e) => e.parcelId));
  const bookedToday = new Set(events.filter((e) => inScopeIds.has(e.parcelId) && e.toStatus === "Booked" && localDate(e.ts) === closeDate).map((e) => e.parcelId));
  return {
    closeDate, scopeType, scopeId: scope.id, scopeName: scope.name,
    kpis: {
      parcelCount: acceptedToday.size,
      totalParcelCount: parcels.length,
      acceptedTodayCount: acceptedToday.size,
      bookedCount: parcels.filter((p) => p.status.toLowerCase() === "booked").length,
      bookedTodayCount: bookedToday.size,
      unbaggedCount: unbagged,
      deliveredCount: deliveredEvents.size,
      collectedCents: sum(collected), depositedCents: sum(deposited), bankedCents: sum(banked),
      riderBalanceCents: sum(collected) - sum(deposited), expenseCents: sum(expenses),
    },
    expenseCount: expenses.length,
    generatedAt: new Date().toISOString(),
  };
}

export const expensesList = readProc.input(z.object({ from: date, to: date, branchId: z.string().min(1).optional(), category: category.optional(), status: z.enum(["active", "voided"]).optional() }).refine((v) => v.from <= v.to, "from must be on or before to")).handler(async ({ input, context }) => {
  const branches = await assertBranch(context.principal, input.branchId);
  const filters = [gte(hubExpense.expenseDate, input.from), lte(hubExpense.expenseDate, input.to), input.category ? eq(hubExpense.category, input.category) : undefined, input.status ? eq(hubExpense.status, input.status) : undefined, branches ? inArray(hubExpense.branchId, branches) : undefined].filter(Boolean);
  return db.select().from(hubExpense).where(and(...filters)).orderBy(desc(hubExpense.expenseDate), desc(hubExpense.createdAt));
});

export const expenseCreate = writeProc.input(z.object({ expenseDate: date, branchId: z.string().min(1), amountCents: z.number().int().positive(), paymentMethod, category, parcelId: z.string().nullish(), awb: z.string().nullish(), bagId: z.string().nullish(), bagCode: z.string().nullish(), tripId: z.string().nullish(), tripCode: z.string().nullish(), personName: z.string().nullish(), description: z.string().max(1000).nullish() })).handler(({ input, context }) => mutate(context, input, { route: "operationsFinance.expenseCreate", entity: "hub_expense", entityId: (r) => (r as { id: string }).id, action: "operations.expense_created" }, async () => {
  await assertBranch(context.principal, input.branchId);
  const id = prefixedId("expense");
  await db.insert(hubExpense).values({ ...input, id, createdById: context.principal.userId, createdByName: context.principal.name });
  return (await db.select().from(hubExpense).where(eq(hubExpense.id, id)).limit(1))[0]!;
}));

export const expenseVoid = writeProc.input(z.object({ id: z.string().min(1), reason: z.string().trim().min(3).max(500) })).handler(({ input, context }) => mutate(context, input, { route: "operationsFinance.expenseVoid", entity: "hub_expense", entityId: () => input.id, action: "operations.expense_voided" }, async () => {
  const [row] = await db.select().from(hubExpense).where(eq(hubExpense.id, input.id));
  if (!row) errors.notFound("Expense");
  await assertBranch(context.principal, row!.branchId);
  if (row!.status === "voided") errors.conflict("Expense is already voided.");
  await db.update(hubExpense).set({ status: "voided", voidReason: input.reason, voidedAt: new Date(), voidedById: context.principal.userId, voidedByName: context.principal.name }).where(eq(hubExpense.id, input.id));
  return (await db.select().from(hubExpense).where(eq(hubExpense.id, input.id)).limit(1))[0]!;
}));

export const dayEndPreview = readProc.input(z.object({ closeDate: date, scopeType: z.enum(["hub", "region"]), scopeId: z.string().optional() })).handler(({ input, context }) => snapshot(context.principal, input.closeDate, input.scopeType, input.scopeId));

export const dayEndClose = closeProc.input(z.object({ closeDate: date, scopeType: z.enum(["hub", "region"]), scopeId: z.string().optional() })).handler(({ input, context }) => mutate(context, input, { route: "operationsFinance.dayEndClose", entity: "daily_close", entityId: (r) => (r as { id: string }).id, action: "operations.daily_close", auditWrittenByHandler: true }, async () => {
  const summary = await snapshot(context.principal, input.closeDate, input.scopeType, input.scopeId);
  const [existing] = await db.select({ id: dailyClose.id }).from(dailyClose).where(and(eq(dailyClose.closeDate, input.closeDate), eq(dailyClose.scopeType, input.scopeType), eq(dailyClose.scopeId, summary.scopeId)));
  if (existing) errors.conflict("This daily close already exists.");
  const id = prefixedId("close");
  const result = await db.transaction(async (tx) => {
    await tx.insert(dailyClose).values({ id, closeDate: input.closeDate, scopeType: input.scopeType, scopeId: summary.scopeId, scopeName: summary.scopeName, status: "closed", summaryJson: JSON.stringify(summary), closedById: context.principal.userId, closedByName: context.principal.name });
    const row = (await tx.select().from(dailyClose).where(eq(dailyClose.id, id)).limit(1))[0]!;
    const { writeAudit } = await import("../shared/audit");
    await writeAudit({ entity: "daily_close", entityId: id, action: "operations.daily_close", actor: context.principal, requestId: context.requestId, after: row }, tx);
    return row;
  });
  return result;
}));

export const dailyReports = readProc.input(z.object({ from: date, to: date, scopeType: z.enum(["hub", "region"]), scopeId: z.string().optional() }).refine((v) => v.from <= v.to, "from must be on or before to")).handler(async ({ input, context }) => {
  const scope = await resolveScope(context.principal, input.scopeType, input.scopeId);
  const rows = await db.select().from(dailyClose).where(and(gte(dailyClose.closeDate, input.from), lte(dailyClose.closeDate, input.to), eq(dailyClose.scopeType, input.scopeType), eq(dailyClose.scopeId, scope.id))).orderBy(dailyClose.closeDate);
  const parsed = rows.map((row) => ({ ...row, summary: JSON.parse(row.summaryJson) as ReturnType<typeof snapshot> extends Promise<infer T> ? T : never }));
  const totals = parsed.reduce((acc, row) => {
    const k = row.summary.kpis;
    for (const key of ["parcelCount", "acceptedTodayCount", "bookedTodayCount", "unbaggedCount", "deliveredCount", "collectedCents", "depositedCents", "bankedCents", "riderBalanceCents", "expenseCents"] as const) acc[key] += k[key];
    return acc;
  }, { parcelCount: 0, acceptedTodayCount: 0, bookedTodayCount: 0, unbaggedCount: 0, deliveredCount: 0, collectedCents: 0, depositedCents: 0, bankedCents: 0, riderBalanceCents: 0, expenseCents: 0 });
  return { scope, from: input.from, to: input.to, rows: parsed, periodAggregates: totals };
});

export const operationsFinance = { expensesList, expenseCreate, expenseVoid, dayEndPreview, dayEndClose, dailyReports };
