import { and, count, desc, eq, inArray, like, lte, or } from "drizzle-orm";
import { db } from "../../database";
import { merchant, merchantOnboardingRequest, merchantRegistrationCooldown, merchantRegistrationRequest } from "../../database/schema/merchants";
import { prefixedId } from "../../shared/ulid";
import { errors, isUniqueViolationOn } from "../../shared/errors";
import { isGlobalScope, isUltimateAdminRole, type Principal } from "../../shared/auth";
import { districtFromAddress } from "../../shared/address";
import type { DbTransaction } from "../../database/transaction";
import { enqueue } from "../../shared/outbox";
import { getBranch, operationalBranchScope, requireActiveBranch } from "../identity/service";

/**
 * MODULE: merchants. The ONLY file that reads merchants_* tables (§4).
 */

export type MerchantRow = typeof merchant.$inferSelect;
export type MerchantRegistrationRequestRow = typeof merchantRegistrationRequest.$inferSelect;
export type MerchantOnboardingRequestRow = typeof merchantOnboardingRequest.$inferSelect;

const REGISTRATION_COOLDOWN_MS = 24 * 60 * 60 * 1000;

export interface MerchantRegistrationInput {
  submissionId: string;
  businessName: string;
  contactName: string;
  phone: string;
  email: string;
  district: string;
  businessType: string;
  monthlyVolume: string;
  notes: string;
  smsConsent: true;
}

export type RegistrationSmsStage = "receipt" | "confirmation";

function publicRegistrationRow(row: MerchantRegistrationRequestRow) {
  return {
    id: row.id,
    businessName: row.businessName,
    contactName: row.contactName,
    phone: row.phone,
    email: row.email,
    district: row.district,
    businessType: row.businessType,
    monthlyVolume: row.monthlyVolume,
    notes: row.notes,
    status: row.status as "new" | "converted" | "rejected",
    merchantId: row.merchantId,
    createdAt: row.createdAt,
    convertedAt: row.convertedAt,
    receiptSmsState: row.receiptSmsState,
    confirmationSmsState: row.confirmationSmsState,
    smsConsent: row.smsConsent,
  };
}

function scopeFilter(scope: Principal) {
  if (isGlobalScope(scope.role)) return undefined;
  if (scope.role === "merchant") return eq(merchant.id, scope.merchantId ?? "__none__");
  return eq(merchant.branchId, scope.branchId);
}

export async function getMerchant(id: string): Promise<MerchantRow | null> {
  const [row] = await db.select().from(merchant).where(eq(merchant.id, id));
  return row ?? null;
}

export async function getMerchantScoped(
  id: string,
  scope: Principal,
): Promise<MerchantRow> {
  const row = await getMerchant(id);
  if (!row) errors.notFound("Merchant");
  if (!isGlobalScope(scope.role)) {
    if (scope.role === "merchant" && row!.id !== scope.merchantId) {
      errors.notFound("Merchant");
    }
    if (scope.role !== "merchant" && row!.branchId !== scope.branchId) {
      errors.forbidden("This merchant belongs to another branch.");
    }
  }
  return row!;
}

export async function listAllMerchants(input: { page: number; pageSize: number; search?: string }) {
  const page = Math.max(1, input.page);
  const pageSize = Math.min(Math.max(input.pageSize, 1), 100);
  const filters = [];
  if (input.search?.trim()) {
    const term = `%${input.search.trim()}%`;
    filters.push(or(like(merchant.name, term), like(merchant.contactPhone, term), like(merchant.address, term)));
  }
  const where = filters.length ? and(...filters) : undefined;
  const [rows, [total]] = await Promise.all([
    db.select().from(merchant).where(where).orderBy(desc(merchant.createdAt)).limit(pageSize).offset((page - 1) * pageSize),
    db.select({ value: count() }).from(merchant).where(where),
  ]);
  return { rows, total: total?.value ?? 0, page, pageSize };
}

export async function listMerchants(
  input: { page: number; pageSize: number; search?: string },
  scope: Principal,
) {
  const filters = [scopeFilter(scope)];
  if (input.search?.trim()) {
    const term = `%${input.search.trim()}%`;
    filters.push(or(like(merchant.name, term), like(merchant.contactPhone, term)));
  }
  const where = and(...filters.filter((f) => f !== undefined));
  const pageSize = Math.min(Math.max(input.pageSize, 1), 100);
  const offset = (Math.max(input.page, 1) - 1) * pageSize;

  const [rows, [total]] = await Promise.all([
    db.select().from(merchant).where(where).limit(pageSize).offset(offset),
    db.select({ value: count() }).from(merchant).where(where),
  ]);

  return { rows, total: total?.value ?? 0, page: Math.max(input.page, 1), pageSize };
}

/** Every merchant in the caller's scope, for pickers and dropdowns. */
export async function merchantOptions(scope: Principal) {
  const rows = await db
    .select({
      id: merchant.id,
      name: merchant.name,
      address: merchant.address,
      lat: merchant.lat,
      lng: merchant.lng,
      codEnabled: merchant.codEnabled,
      status: merchant.status,
    })
    .from(merchant)
    .where(scopeFilter(scope));

  // Regular staff book by district, not by the individual branch record. GOM
  // and the two ultimate roles have company-wide merchant access; the branch
  // fallback preserves safe behavior for legacy branches whose address is not
  // yet structured.
  if (scope.role === "gom" || isUltimateAdminRole(scope.role) || scope.role === "merchant") return rows;
  const assignedBranch = await getBranch(scope.branchId);
  const assignedDistrict = districtFromAddress(assignedBranch?.address);
  if (!assignedDistrict) return rows;

  const allMerchants = await db
    .select({
      id: merchant.id,
      name: merchant.name,
      address: merchant.address,
      lat: merchant.lat,
      lng: merchant.lng,
      codEnabled: merchant.codEnabled,
      status: merchant.status,
    })
    .from(merchant);
  return allMerchants.filter((row) => districtFromAddress(row.address) === assignedDistrict);
}

/**
 * Booking visibility for a staff principal. GOM and the two ultimate roles
 * keep company-wide access; other staff may book merchants in their own
 * district, including merchants owned by another branch in that district.
 */
export async function merchantMayBeBookedByDistrict(
  row: MerchantRow,
  scope: Principal,
): Promise<boolean> {
  if (scope.role === "gom" || isUltimateAdminRole(scope.role) || scope.role === "merchant") return true;
  const assignedBranch = await getBranch(scope.branchId);
  const assignedDistrict = districtFromAddress(assignedBranch?.address);
  const merchantDistrict = districtFromAddress(row.address);
  if (!assignedDistrict || !merchantDistrict) return row.branchId === scope.branchId;
  return assignedDistrict === merchantDistrict;
}

export interface CreateMerchantInput {
  name: string;
  branchId: string;
  pickupRiderId?: string | null;
  vatNo?: string | null;
  address: string;
  lat?: number | null;
  lng?: number | null;
  contactName: string;
  contactPhone: string;
  codEnabled: boolean;
  /** signature | otp | photo — enforced from M3, recorded from M1. */
  podPolicy: string;
}

export async function createMerchant(
  input: CreateMerchantInput,
  actor: Principal,
  executor: DbTransaction | typeof db = db,
): Promise<MerchantRow> {
  if (actor.role !== "admin" && actor.role !== "gom" && !isUltimateAdminRole(actor.role)) errors.forbidden("Only an admin can create an active merchant.");
  const branchId = input.branchId;
  await requireActiveBranch(branchId);

  const merchantId = prefixedId("mch");
  await executor
    .insert(merchant)
    .values({
      id: merchantId,
      branchId,
      pickupRiderId: input.pickupRiderId ?? null,
      name: input.name.trim(),
      vatNo: input.vatNo?.trim() || null,
      address: input.address.trim(),
      lat: input.lat ?? null,
      lng: input.lng ?? null,
      contactName: input.contactName.trim(),
      contactPhone: input.contactPhone.trim(),
      codEnabled: input.codEnabled,
      podPolicy: input.podPolicy,
      status: "active",
    });
  return (await executor.select().from(merchant).where(eq(merchant.id, merchantId)).limit(1))[0]!;
}

export type StaffOnboardingInput = Omit<CreateMerchantInput, "branchId">;

/** Ops and riders can only submit into the authenticated principal's allocated branch. */
export async function createStaffOnboardingRequest(
  input: StaffOnboardingInput,
  actor: Principal,
  now = new Date(),
): Promise<MerchantOnboardingRequestRow> {
  if (actor.role !== "ops" && !actor.roles.includes("regional_manager") && actor.role !== "rider") errors.forbidden("Only Operations staff or riders can submit an onboarding request.");
  const branchId = actor.branchId;
  if (!branchId) errors.forbidden("An allocated branch is required to submit an onboarding request.");
  await requireActiveBranch(branchId);
  const requestId = prefixedId("mon");
  await db.insert(merchantOnboardingRequest).values({
    id: requestId, branchId, name: input.name.trim(),
    pickupRiderId: input.pickupRiderId ?? null, vatNo: input.vatNo?.trim() || null,
    address: input.address.trim(), lat: input.lat ?? null, lng: input.lng ?? null,
    contactName: input.contactName.trim(), contactPhone: input.contactPhone.trim(),
    codEnabled: input.codEnabled, podPolicy: input.podPolicy,
    createdById: actor.userId, createdByName: actor.name, status: "pending",
    createdAt: now, approvedAt: null, approvedById: null, approvedByName: null, approvedMerchantId: null,
  });
  return (await db.select().from(merchantOnboardingRequest).where(eq(merchantOnboardingRequest.id, requestId)).limit(1))[0]!;
}

function assertOnboardingRequestRole(scope: Principal): void {
  if (!(scope.role === "admin" || scope.role === "ops" || scope.roles.includes("regional_manager") || scope.role === "gom" || isUltimateAdminRole(scope.role))) errors.forbidden("Onboarding requests are available only to Operations and Admin.");
}

export async function listStaffOnboardingRequests(
  input: { page: number; pageSize: number; status?: "pending" | "approved" },
  scope: Principal,
) {
  assertOnboardingRequestRole(scope);
  const page = Math.max(1, input.page);
  const pageSize = Math.min(100, Math.max(1, input.pageSize));
  const allowed = scope.roles.includes("regional_manager") ? (await operationalBranchScope(scope)) ?? [] : null;
  const filters = [
    input.status ? eq(merchantOnboardingRequest.status, input.status) : undefined,
    scope.role === "ops" ? eq(merchantOnboardingRequest.branchId, scope.branchId) : allowed ? (allowed.length ? inArray(merchantOnboardingRequest.branchId, allowed) : eq(merchantOnboardingRequest.branchId, "__none__")) : undefined,
  ].filter((filter) => filter !== undefined);
  const where = filters.length ? and(...filters) : undefined;
  const [rows, [total]] = await Promise.all([
    db.select().from(merchantOnboardingRequest).where(where)
      .orderBy(desc(merchantOnboardingRequest.createdAt)).limit(pageSize).offset((page - 1) * pageSize),
    db.select({ value: count() }).from(merchantOnboardingRequest).where(where),
  ]);
  return { rows, total: total?.value ?? 0, page, pageSize };
}

export async function staffOnboardingRequestCount(scope: Principal): Promise<{ pendingCount: number }> {
  assertOnboardingRequestRole(scope);
  const allowed = scope.roles.includes("regional_manager") ? (await operationalBranchScope(scope)) ?? [] : null;
  const filters = [
    eq(merchantOnboardingRequest.status, "pending"),
    scope.role === "ops" ? eq(merchantOnboardingRequest.branchId, scope.branchId) : allowed ? (allowed.length ? inArray(merchantOnboardingRequest.branchId, allowed) : eq(merchantOnboardingRequest.branchId, "__none__")) : undefined,
  ].filter((filter) => filter !== undefined);
  const [row] = await db.select({ value: count() }).from(merchantOnboardingRequest).where(and(...filters));
  return { pendingCount: row?.value ?? 0 };
}

/** Commission is earned only once NOS approves the enrollment: LKR 1,500 per merchant. */
export async function riderEnrollmentCommissionReport(scope: Principal) {
  if (!isGlobalScope(scope.role) && scope.role !== "ops" && !scope.roles.includes("regional_manager")) errors.forbidden("Only NOS and Operations can view enrollment commissions.");
  const allowed = scope.roles.includes("regional_manager") ? (await operationalBranchScope(scope)) ?? [] : null;
  const filters = [
    eq(merchantOnboardingRequest.status, "approved"),
    scope.role === "ops" ? eq(merchantOnboardingRequest.branchId, scope.branchId) : allowed ? (allowed.length ? inArray(merchantOnboardingRequest.branchId, allowed) : eq(merchantOnboardingRequest.branchId, "__none__")) : undefined,
  ].filter((filter): filter is NonNullable<typeof filter> => Boolean(filter));
  const rows = await db.select().from(merchantOnboardingRequest).where(and(...filters)).orderBy(desc(merchantOnboardingRequest.approvedAt));
  return {
    commissionPerMerchantLkr: 1500,
    totalMerchants: rows.length,
    totalCommissionLkr: rows.length * 1500,
    rows: rows.map((row) => ({ id: row.id, merchantName: row.name, branchId: row.branchId, enrolledById: row.createdById, enrolledByName: row.createdByName, approvedAt: row.approvedAt, status: row.status, commissionLkr: 1500 })),
  };
}

export async function getStaffOnboardingRequest(id: string, scope: Principal): Promise<MerchantOnboardingRequestRow> {
  assertOnboardingRequestRole(scope);
  const [row] = await db.select().from(merchantOnboardingRequest).where(eq(merchantOnboardingRequest.id, id)).limit(1);
  if (!row) errors.notFound("Merchant onboarding request");
  if (scope.role === "ops" && row!.branchId !== scope.branchId) errors.forbidden("This onboarding request belongs to another branch.");
  if (scope.roles.includes("regional_manager") && !((await operationalBranchScope(scope)) ?? []).includes(row!.branchId)) errors.forbidden("This onboarding request belongs outside your assigned region.");
  return row!;
}

/** Internal transaction-bound read; only the Admin approval service may call this. */
export async function getStaffOnboardingRequestForApproval(
  id: string,
  executor: DbTransaction | typeof db,
): Promise<MerchantOnboardingRequestRow> {
  const [row] = await executor.select().from(merchantOnboardingRequest)
    .where(eq(merchantOnboardingRequest.id, id)).limit(1);
  if (!row) errors.notFound("Merchant onboarding request");
  return row!;
}

/** The status compare-and-set participates in the same transaction as merchant, tariff and portal writes. */
export async function markStaffOnboardingApproved(
  id: string,
  merchantId: string,
  actor: Principal,
  executor: DbTransaction | typeof db,
  now = new Date(),
): Promise<void> {
  const updateResult = await executor.update(merchantOnboardingRequest).set({
    status: "approved", approvedAt: now, approvedById: actor.userId,
    approvedByName: actor.name, approvedMerchantId: merchantId,
  }).where(and(
    eq(merchantOnboardingRequest.id, id),
    eq(merchantOnboardingRequest.status, "pending"),
  ));
  const affected = Array.isArray(updateResult) ? updateResult.length : Number(updateResult?.affectedRows ?? 0);
  if (affected === 0) errors.conflict("This onboarding request has already been approved or is unavailable.");
}

/** Create once by persistent submission UUID and atomically enforce the phone cooldown. */
export async function createRegistrationRequest(
  input: MerchantRegistrationInput,
  beforeCreate?: (executor: DbTransaction) => Promise<void>,
  now = new Date(),
): Promise<"created" | "duplicate" | "cooldown"> {
  try {
    return await db.transaction(async (tx) => {
      const [existing] = await tx
        .select({ id: merchantRegistrationRequest.id })
        .from(merchantRegistrationRequest)
        .where(eq(merchantRegistrationRequest.submissionId, input.submissionId))
        .limit(1);
      if (existing) return "duplicate";

      const cooldownUntil = new Date(now.getTime() + REGISTRATION_COOLDOWN_MS);
      // Claim an expired cooldown atomically. The conditional UPDATE handles
      // existing rows without a read-then-write race; INSERT handles the first
      // registration, with a concurrent duplicate becoming a cooldown result.
      const updateCooldown = await tx
        .update(merchantRegistrationCooldown)
        .set({ cooldownUntil })
        .where(and(
          eq(merchantRegistrationCooldown.phone, input.phone),
          lte(merchantRegistrationCooldown.cooldownUntil, now),
        ));
      const updatedCooldown = Array.isArray(updateCooldown)
        ? updateCooldown.length
        : Number(updateCooldown?.affectedRows ?? updateCooldown?.rowsAffected ?? 0);
      if (updatedCooldown === 0) {
        try {
          await tx.insert(merchantRegistrationCooldown)
            .values({ phone: input.phone, cooldownUntil });
        } catch (error) {
          if (isUniqueViolationOn(error, "merchants_registration_cooldown.phone")) return "cooldown";
          throw error;
        }
      }
      if (beforeCreate) await beforeCreate(tx);

      const requestId = prefixedId("mrr");
      await tx.insert(merchantRegistrationRequest).values({
        id: requestId,
        submissionId: input.submissionId,
        businessName: input.businessName,
        contactName: input.contactName,
        phone: input.phone,
        email: input.email,
        district: input.district,
        businessType: input.businessType,
        monthlyVolume: input.monthlyVolume,
        notes: input.notes,
        status: "new",
        merchantId: null,
        createdAt: now,
        convertedAt: null,
        receiptSmsState: "queued",
        confirmationSmsState: "not_queued",
        smsConsent: true,
      });
      await enqueue("merchant_registration.sms", { registrationRequestId: requestId, stage: "receipt" }, tx);
      return "created";
    });
  } catch (error) {
    if (isUniqueViolationOn(error, "merchants_registration_request.submission_id")) {
      const [existing] = await db
        .select({ id: merchantRegistrationRequest.id })
        .from(merchantRegistrationRequest)
        .where(eq(merchantRegistrationRequest.submissionId, input.submissionId))
        .limit(1);
      if (existing) return "duplicate";
    }
    throw error;
  }
}

/** Admin-only queue query. The internal submission UUID is never returned. */
export async function listRegistrationRequests(input: {
  page: number;
  pageSize: number;
  status?: "new" | "converted";
}) {
  const page = Math.max(1, input.page);
  const pageSize = Math.min(100, Math.max(1, input.pageSize));
  const where = input.status
    ? eq(merchantRegistrationRequest.status, input.status)
    : inArray(merchantRegistrationRequest.status, ["new", "converted"]);
  const [rows, [total]] = await Promise.all([
    db
      .select()
      .from(merchantRegistrationRequest)
      .where(where)
      .orderBy(desc(merchantRegistrationRequest.createdAt))
      .limit(pageSize)
      .offset((page - 1) * pageSize),
    db.select({ value: count() }).from(merchantRegistrationRequest).where(where),
  ]);
  return { rows: rows.map(publicRegistrationRow), total: total?.value ?? 0, page, pageSize };
}

export async function registrationRequestCount(): Promise<{ newCount: number }> {
  const [row] = await db
    .select({ value: count() })
    .from(merchantRegistrationRequest)
    .where(eq(merchantRegistrationRequest.status, "new"));
  return { newCount: row?.value ?? 0 };
}

export async function getRegistrationRequest(id: string) {
  const [row] = await db
    .select()
    .from(merchantRegistrationRequest)
    .where(eq(merchantRegistrationRequest.id, id))
    .limit(1);
  if (!row) errors.notFound("Merchant registration request");
  return publicRegistrationRow(row!);
}

/** Reject only a new public application; rejected rows remain auditable but are never listed. */
export async function rejectRegistrationRequest(id: string) {
  const updateResult = await db
    .update(merchantRegistrationRequest)
    .set({ status: "rejected" })
    .where(and(eq(merchantRegistrationRequest.id, id), eq(merchantRegistrationRequest.status, "new")));
  const affected = Array.isArray(updateResult) ? updateResult.length : Number(updateResult?.affectedRows ?? 0);
  if (affected === 0) errors.conflict("Only a new merchant registration request can be rejected.");
  const row = (await db.select({ id: merchantRegistrationRequest.id, status: merchantRegistrationRequest.status })
    .from(merchantRegistrationRequest).where(eq(merchantRegistrationRequest.id, id)).limit(1))[0];
  return row!;
}

/** Internal lookup and state transitions used only by the SMS worker. */
export async function getRegistrationRequestForWorker(id: string) {
  const [row] = await db
    .select()
    .from(merchantRegistrationRequest)
    .where(eq(merchantRegistrationRequest.id, id))
    .limit(1);
  return row ?? null;
}

export async function claimRegistrationSms(id: string, stage: RegistrationSmsStage) {
  const stateColumn = stage === "receipt"
    ? merchantRegistrationRequest.receiptSmsState
    : merchantRegistrationRequest.confirmationSmsState;
  const conditions = [
    eq(merchantRegistrationRequest.id, id),
    eq(merchantRegistrationRequest.smsConsent, true),
    inArray(stateColumn, ["queued", "failed"]),
    ...(stage === "confirmation" ? [eq(merchantRegistrationRequest.status, "converted")] : []),
  ];
  const updateResult = await db
    .update(merchantRegistrationRequest)
    .set(stage === "receipt" ? { receiptSmsState: "sending" } : { confirmationSmsState: "sending" })
    .where(and(...conditions));
  const affected = Array.isArray(updateResult) ? updateResult.length : Number(updateResult?.affectedRows ?? 0);
  if (affected === 0) return null;
  const row = (await db.select({
    id: merchantRegistrationRequest.id,
    phone: merchantRegistrationRequest.phone,
    merchantId: merchantRegistrationRequest.merchantId,
  }).from(merchantRegistrationRequest).where(eq(merchantRegistrationRequest.id, id)).limit(1))[0];
  return row ?? null;
}

export async function setRegistrationSmsState(
  id: string,
  stage: RegistrationSmsStage,
  state: string,
): Promise<void> {
  await db
    .update(merchantRegistrationRequest)
    .set(stage === "receipt" ? { receiptSmsState: state } : { confirmationSmsState: state })
    .where(eq(merchantRegistrationRequest.id, id));
}

/** Link once and enqueue acceptance in the same merchant-onboarding transaction. */
export async function convertRegistrationRequest(
  id: string,
  merchantId: string,
  executor: DbTransaction | typeof db = db,
  now = new Date(),
  onboarding?: {
    username: string | null;
    allocation: { awbStart: string; awbEnd: string; labelCount: number } | null;
    sealedCredential?: string;
  },
): Promise<void> {
  const updateResult = await executor
    .update(merchantRegistrationRequest)
    .set({ status: "converted", merchantId, convertedAt: now, confirmationSmsState: "queued" })
    .where(and(eq(merchantRegistrationRequest.id, id), eq(merchantRegistrationRequest.status, "new")));
  const affected = Array.isArray(updateResult) ? updateResult.length : Number(updateResult?.affectedRows ?? 0);
  if (affected === 0) errors.conflict("This registration request has already been converted or is unavailable.");
  await enqueue("merchant_registration.sms", {
    registrationRequestId: id,
    stage: "confirmation",
    ...(onboarding ? { onboarding } : {}),
  }, executor);
}

export async function setMerchantStatus(
  id: string,
  status: "active" | "suspended",
  scope: Principal,
): Promise<MerchantRow> {
  const before = await getMerchantScoped(id, scope);
  if (scope.role !== "admin" && before.status !== "active" && before.status !== "suspended") {
    errors.forbidden("Only Admin can change the status of a merchant that has not completed onboarding approval.");
  }
  await db.update(merchant)
    .set({ status })
    .where(eq(merchant.id, id));
  return (await db.select().from(merchant).where(eq(merchant.id, id)).limit(1))[0]!;
}

export interface MerchantPatch {
  name?: string;
  branchId?: string;
  pickupRiderId?: string | null;
  vatNo?: string | null;
  address?: string;
  contactName?: string;
  contactPhone?: string;
  codEnabled?: boolean;
  podPolicy?: "signature" | "otp" | "photo";
}

/**
 * Edit a merchant (§10 M5 merchant onboarding). Ops edits inside its own
 * branch and cannot move a merchant to another branch; admin can.
 */
export async function updateMerchant(
  id: string,
  patch: MerchantPatch,
  scope: Principal,
): Promise<{ before: MerchantRow; after: MerchantRow }> {
  const before = await getMerchantScoped(id, scope);
  if (patch.branchId !== undefined && patch.branchId !== before.branchId && !isGlobalScope(scope.role)) {
    errors.forbidden("Only an admin can move a merchant to another branch.");
  }
  if (patch.branchId !== undefined && patch.branchId !== before.branchId) await requireActiveBranch(patch.branchId);
  const next: Partial<typeof merchant.$inferInsert> = {};
  if (patch.name !== undefined) next.name = patch.name.trim();
  if (patch.branchId !== undefined) next.branchId = patch.branchId;
  if (patch.pickupRiderId !== undefined) next.pickupRiderId = patch.pickupRiderId;
  if (patch.vatNo !== undefined) next.vatNo = patch.vatNo?.trim() || null;
  if (patch.address !== undefined) next.address = patch.address.trim();
  if (patch.contactName !== undefined) next.contactName = patch.contactName.trim();
  if (patch.contactPhone !== undefined) next.contactPhone = patch.contactPhone.trim();
  if (patch.codEnabled !== undefined) next.codEnabled = patch.codEnabled;
  if (patch.podPolicy !== undefined) next.podPolicy = patch.podPolicy;
  if (Object.keys(next).length === 0) return { before, after: before };
  await db.update(merchant).set(next).where(eq(merchant.id, id));
  const after = (await db.select().from(merchant).where(eq(merchant.id, id)).limit(1))[0];
  return { before, after: after! };
}

/** Merchants per account status — the admin dashboard tile. */
export async function merchantStatusCounts(): Promise<{ status: string; count: number }[]> {
  const rows = await db
    .select({ status: merchant.status, value: count() })
    .from(merchant)
    .groupBy(merchant.status);
  return rows.map((r) => ({ status: r.status, count: r.value }));
}

/** Names for a handful of merchant ids — the admin dashboard's leaderboard. */
export async function merchantNames(ids: string[]): Promise<{ id: string; name: string }[]> {
  if (ids.length === 0) return [];
  return db.select({ id: merchant.id, name: merchant.name }).from(merchant).where(inArray(merchant.id, ids));
}

export async function merchantCount(): Promise<number> {
  const [row] = await db.select({ value: count() }).from(merchant);
  return row?.value ?? 0;
}

/** Seed-only insert with a fixed id so parcels can reference it deterministically. */
export async function seedMerchant(
  input: CreateMerchantInput & { id: string },
): Promise<MerchantRow> {
  await db
    .insert(merchant)
    .values({
      id: input.id,
      branchId: input.branchId,
      pickupRiderId: input.pickupRiderId ?? null,
      name: input.name,
      vatNo: input.vatNo ?? null,
      address: input.address,
      lat: input.lat ?? null,
      lng: input.lng ?? null,
      contactName: input.contactName,
      contactPhone: input.contactPhone,
      codEnabled: input.codEnabled,
      podPolicy: input.podPolicy,
      status: "active",
    });
  return (await db.select().from(merchant).where(eq(merchant.id, input.id)).limit(1))[0]!;
}
