import { db } from "../../database";
import type { DbTransaction } from "../../database/transaction";
import { isUltimateAdminRole, type Principal } from "../../shared/auth";
import { errors } from "../../shared/errors";
import { writeAudit } from "../../shared/audit";
import { enqueue } from "../../shared/outbox";
import { seal } from "../../shared/secret-box";
import { buildMerchantOnboardingSms } from "../../shared/sms-policy";
import { createUser, getLinkableOfficialStaffAccount } from "../identity/service";
import { setMerchantPayout } from "../cod/settlement";
import { assignAwbBatchToNewMerchant } from "../parcels/awb-batches";
import { assignRateCard } from "./rate-cards";
import {
  convertRegistrationRequest,
  createMerchant,
  getStaffOnboardingRequestForApproval,
  markStaffOnboardingApproved,
  type CreateMerchantInput,
} from "./service";

export interface OnboardMerchantInput extends CreateMerchantInput {
  onboardedById?: string;
  rateCardId?: string | null;
  trackingBatchId?: string;
  /** Optional at onboarding; Finance can add verified details later. */
  payoutDetails?: {
    beneficiaryName: string;
    bankName: string;
    branchName: string;
    accountNumber: string;
  } | null;
  registrationRequestId?: string;
  portalUser?: {
    name: string;
    phone: string;
    username?: string;
    password?: string;
  } | null;
}

export type StaffOnboardingApprovalInput = Omit<OnboardMerchantInput, "branchId" | "registrationRequestId"> & {
  requestId: string;
};

async function createOnboardedMerchant(
  input: OnboardMerchantInput,
  actor: Principal,
  executor: DbTransaction | typeof db,
) {
  const selectedOnboarder = input.onboardedById
    ? await getLinkableOfficialStaffAccount(input.onboardedById)
    : { id: actor.userId, name: actor.name };
  if (!selectedOnboarder) errors.badRequest("Choose an active official staff member as the onboarder.");
  const resolvedOnboardedBy = selectedOnboarder!;
  const created = await createMerchant(
    {
      name: input.name,
      branchId: input.branchId,
      pickupRiderId: input.pickupRiderId ?? null,
      vatNo: input.vatNo ?? null,
      address: input.address,
      lat: input.lat ?? null,
      lng: input.lng ?? null,
      contactName: input.contactName,
      contactPhone: input.contactPhone,
      codEnabled: input.codEnabled,
      podPolicy: input.podPolicy,
    },
    actor,
    executor,
  );
  const trackingAllocation = input.trackingBatchId
    ? await assignAwbBatchToNewMerchant(input.trackingBatchId, created, actor, executor as DbTransaction)
    : null;
  // Do not create an incomplete payout row. A merchant may be onboarded first
  // and have bank details recorded later by Finance through the bank-details
  // workflow. If supplied, the route schema has already validated all fields.
  if (input.payoutDetails) {
    await setMerchantPayout({
      merchantId: created.id,
      ...input.payoutDetails,
      verified: false,
      note: "Entered during Admin onboarding; not yet verified against a bank document.",
      actor,
    }, executor);
  }
  const rate = input.rateCardId ? await assignRateCard(created.id, input.rateCardId, executor) : null;
  const portal = input.portalUser
    ? await createUser({
        name: input.portalUser.name,
        phone: input.portalUser.phone,
        role: "merchant",
        branchId: input.branchId,
        merchantId: created.id,
        username: input.portalUser.username ?? null,
        password: input.portalUser.password ?? null,
    }, executor)
    : null;

  if (input.portalUser?.password && !portal?.username) {
    throw new Error("A portal username is required when setting a temporary password for SMS delivery.");
  }

  const onboardingSms = portal
    ? {
        username: portal.username,
        allocation: trackingAllocation
          ? {
              awbStart: trackingAllocation.awbStart,
              awbEnd: trackingAllocation.awbEnd,
              labelCount: trackingAllocation.labelCount,
            }
          : null,
        ...(input.portalUser?.password ? { sealedCredential: await seal(input.portalUser.password) } : {}),
      }
    : null;
  // Validate the actual user-facing copy while still inside the transaction,
  // so an overlong or malformed credential notice cannot leave a partial onboard.
  buildMerchantOnboardingSms({
    username: onboardingSms?.username,
    password: input.portalUser?.password,
    allocation: onboardingSms?.allocation,
  });

  if (input.registrationRequestId) {
    await convertRegistrationRequest(input.registrationRequestId, created.id, executor, new Date(), onboardingSms ?? undefined);
  } else {
    await enqueue("merchant_welcome.sms", {
      merchantId: created.id,
      ...(onboardingSms ? { onboarding: onboardingSms } : {}),
    }, executor);
  }

  return {
    merchant: { ...created, rateCardId: rate?.after ?? null },
    onboardedBy: { id: resolvedOnboardedBy.id, name: resolvedOnboardedBy.name },
    trackingAllocation: trackingAllocation
      ? {
          batchId: trackingAllocation.id,
          seriesNumber: trackingAllocation.seriesNumber,
          awbStart: trackingAllocation.awbStart,
          awbEnd: trackingAllocation.awbEnd,
          labelCount: trackingAllocation.labelCount,
        }
      : null,
    portalUser: portal
      ? { id: portal.id, name: portal.name, phone: portal.phone, username: portal.username }
      : null,
  };
}

const registrationConversionLocks = new Map<string, Promise<void>>();

async function withRegistrationConversionLock<T>(requestId: string, operation: () => Promise<T>): Promise<T> {
  const previous = registrationConversionLocks.get(requestId) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => { release = resolve; });
  registrationConversionLocks.set(requestId, current);
  await previous;
  try {
    return await operation();
  } finally {
    release();
    if (registrationConversionLocks.get(requestId) === current) {
      registrationConversionLocks.delete(requestId);
    }
  }
}

function isSqliteBusy(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; extendedCode?: unknown; message?: unknown };
  return candidate.code === "SQLITE_BUSY" || candidate.extendedCode === "SQLITE_BUSY" ||
    (typeof candidate.message === "string" && /\bSQLITE_BUSY\b/.test(candidate.message));
}

async function withSqliteBusyRetry<T>(operation: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!isSqliteBusy(error) || attempt === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * (2 ** attempt)));
    }
  }
  throw new Error("Unreachable registration transaction retry state.");
}

/** Merchant creation, optional payout data, portal user, rate card, and conversion are committed together. */
export async function onboardMerchant(input: OnboardMerchantInput, actor: Principal) {
  if (actor.role !== "admin" && actor.role !== "gom" && !isUltimateAdminRole(actor.role)) errors.forbidden("Only an admin or General Operations Manager can onboard a merchant.");
  if (input.registrationRequestId) {
    return withRegistrationConversionLock(input.registrationRequestId, () =>
      withSqliteBusyRetry(() => db.transaction((tx) => createOnboardedMerchant(input, actor, tx))),
    );
  }
  return withSqliteBusyRetry(() => db.transaction((tx) => createOnboardedMerchant(input, actor, tx)));
}

/** Convert an internal Operations request only after Admin's final modal save. */
export async function approveStaffOnboardingRequest(input: StaffOnboardingApprovalInput, actor: Principal, requestIdForAudit?: string) {
  if (actor.role !== "admin" && actor.role !== "gom" && !isUltimateAdminRole(actor.role)) errors.forbidden("Only an admin or General Operations Manager can approve an Operations onboarding request.");
  const { requestId, ...merchantDetails } = input;
  return withRegistrationConversionLock(`operations:${requestId}`, () =>
    withSqliteBusyRetry(() => db.transaction(async (tx) => {
      const request = await getStaffOnboardingRequestForApproval(requestId, tx);
      if (request.status !== "pending") errors.conflict("This onboarding request has already been approved.");
      const onboarded = await createOnboardedMerchant(
        {
          ...merchantDetails,
          branchId: request.branchId,
          lat: merchantDetails.lat === undefined ? request.lat : merchantDetails.lat,
          lng: merchantDetails.lng === undefined ? request.lng : merchantDetails.lng,
        },
        actor,
        tx,
      );
      await markStaffOnboardingApproved(requestId, onboarded.merchant.id, actor, tx);
      const result = {
        ...onboarded,
        staffRequest: { id: requestId, status: "approved" as const, approvedMerchantId: onboarded.merchant.id },
      };
      await writeAudit({
        entity: "merchants_onboarding_request",
        entityId: requestId,
        action: "merchant.onboarding_approved",
        actor,
        requestId: requestIdForAudit,
        before: { status: request.status, branchId: request.branchId },
        after: result,
      }, tx);
      return result;
    })),
  );
}
