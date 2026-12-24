import { eq } from "drizzle-orm";
import { db } from "../database";
import { smsLog } from "../database/schema/shared";
import { claimBatch, markDone, markFailed } from "../shared/outbox";
import { sendSms } from "../shared/sms";
import { open as openSecret } from "../shared/secret-box";
import {
  buildMerchantOnboardingSms,
  buildRescheduleSms,
  containsTrackingMaterial,
  isSmsDisabled,
  MERCHANT_REGISTRATION_ACCEPTED_SMS,
  MERCHANT_REGISTRATION_RECEIPT_SMS,
} from "../shared/sms-policy";
import * as deliveryNdrService from "../modules/delivery/ndr";
import * as deliveryRetryService from "../modules/delivery/service";
import * as notifications from "../modules/notifications/service";
import * as identityService from "../modules/identity/service";
import type { NotifyInput } from "../modules/notifications/service";
import * as alerts from "../modules/cod/alerts";
import * as merchantsService from "../modules/merchants/service";
import * as identityAdmin from "../modules/identity/admin";
import * as awbBatchService from "../modules/parcels/awb-batches";
import * as smsPlatformService from "../modules/sms-platform/service";

/**
 * Outbox drain (PROJECT.md §4 — "every background job runs off the outbox
 * table").
 *
 * KNOWN DEVIATION: §2 specifies Redis 7 + BullMQ 5 with a separate worker
 * process. The managed stack has no Redis, so this drains the SQLite outbox on
 * an interval inside the same process. What is preserved: the enqueue/drain
 * split, at-least-once delivery, the attempt counter, exponential backoff and
 * the dead-letter state after 5 attempts. What is lost: multi-process
 * concurrency and sub-second latency (the claim is still race-safe — see
 * shared/outbox.ts — so a second process would be correct, just unused here).
 */

const POLL_MS = Number(process.env.OUTBOX_POLL_MS ?? 3000);
const BATCH = 10;

interface SmsSendPayload {
  to: string;
  body: string;
  purpose: "otp" | "pod" | "notification";
  parcelId?: string;
  awb?: string;
}

interface PlatformSmsPayload { recipientId: string; campaignId: string; phone: string; body: string }

async function dispatchPlatformSms(payload: PlatformSmsPayload): Promise<void> {
  if (!(await smsPlatformService.claimRecipient(payload.recipientId))) return;
  if (process.env.NODE_ENV !== "production" || isSmsDisabled()) {
    await smsPlatformService.completeRecipient(payload.recipientId, { state: "failed", reason: "SMS suppressed outside live production." });
    return;
  }
  const result = await sendSms({ to: payload.phone, body: payload.body, purpose: "platform" });
  await smsPlatformService.completeRecipient(payload.recipientId, result.state === "sent"
    ? { state: "sent", smsLogId: result.logId }
    : { state: "failed", smsLogId: result.logId, reason: result.raw.slice(0, 300) });
  if (result.state === "failed") throw new Error(result.raw.slice(0, 300));
}

/** Drain legacy jobs safely and send only identifier-free POD messages. */
export async function dispatchQueuedSms(p: SmsSendPayload, sender: typeof sendSms = sendSms): Promise<void> {
  if (p.purpose !== "pod") return;
  if (containsTrackingMaterial(p.body)) {
    console.warn("[sms] blocked queued POD message containing tracking material");
    return;
  }
  const res = await sender({ to: p.to, body: p.body, purpose: "pod" });
  if (res.state === "failed") throw new Error(`sms gateway: ${res.raw.slice(0, 200)}`);
}

interface MerchantRegistrationSmsPayload {
  registrationRequestId: string;
  stage: "receipt" | "confirmation";
  onboarding?: MerchantOnboardingSmsPayload;
}

interface MerchantOnboardingSmsPayload {
  username: string | null;
  allocation: { awbStart: string; awbEnd: string; labelCount: number } | null;
  sealedCredential?: string;
}

interface MerchantWelcomeSmsPayload {
  merchantId: string;
  onboarding?: MerchantOnboardingSmsPayload;
}

interface RescheduleSmsPayload {
  purpose: "reschedule";
  ndrId: string;
  scheduleKey: string;
  toPhone: string;
  trackingNumber: string;
  newDate: string;
  reason: string;
}

/** Fixed-purpose receiver notice; the payload cannot supply arbitrary SMS copy. */
export async function dispatchRescheduleSms(
  payload: RescheduleSmsPayload,
  sender: (input: { to: string; body: string; purpose: "reschedule" }) => Promise<Awaited<ReturnType<typeof sendSms>>> = sendSms,
): Promise<void> {
  const expectedKeys = "ndrId,newDate,purpose,reason,scheduleKey,toPhone,trackingNumber";
  if (
    !payload ||
    payload.purpose !== "reschedule" ||
    typeof payload.ndrId !== "string" ||
    typeof payload.scheduleKey !== "string" ||
    !/^[a-f0-9]{64}$/.test(payload.scheduleKey) ||
    typeof payload.toPhone !== "string" ||
    payload.toPhone.length < 9 ||
    payload.toPhone.length > 24 ||
    typeof payload.trackingNumber !== "string" ||
    typeof payload.newDate !== "string" ||
    typeof payload.reason !== "string" ||
    Object.keys(payload).sort().join(",") !== expectedKeys
  ) {
    throw new Error("Invalid NDR reschedule SMS job payload.");
  }

  const body = buildRescheduleSms({
    trackingNumber: payload.trackingNumber,
    newDate: payload.newDate,
    reason: payload.reason,
  });
  if (!(await deliveryNdrService.claimRescheduleSms(payload.ndrId, payload.scheduleKey))) return;

  // Production is required, and SMS_DISABLE_ALL remains an independent kill switch.
  if (process.env.NODE_ENV !== "production") {
    await deliveryNdrService.finishRescheduleSms(payload.ndrId, payload.scheduleKey, "suppressed");
    return;
  }
  if (isSmsDisabled()) {
    await deliveryNdrService.finishRescheduleSms(payload.ndrId, payload.scheduleKey, "suppressed");
    return;
  }

  try {
    const result = await sender({ to: payload.toPhone, body, purpose: "reschedule" });
    const state = result.state === "sent" ? "sent" : "failed";
    await deliveryNdrService.finishRescheduleSms(payload.ndrId, payload.scheduleKey, state);
    if (state === "failed") throw new Error("NDR reschedule SMS delivery failed.");
  } catch (err) {
    await deliveryNdrService.finishRescheduleSms(payload.ndrId, payload.scheduleKey, "failed");
    throw err;
  }
}

/** Dedicated job: its payload has no phone or message field. */
export async function dispatchMerchantRegistrationSms(
  payload: MerchantRegistrationSmsPayload,
  sender: typeof sendSms = sendSms,
): Promise<void> {
  const allowedKeys = new Set(["registrationRequestId", "stage", "onboarding"]);
  if (
    !payload ||
    typeof payload.registrationRequestId !== "string" ||
    !["receipt", "confirmation"].includes(payload.stage) ||
    Object.keys(payload).some((key) => !allowedKeys.has(key)) ||
    (payload.onboarding !== undefined && !isMerchantOnboardingSmsPayload(payload.onboarding)) ||
    (payload.stage === "receipt" && payload.onboarding !== undefined)
  ) {
    throw new Error("Invalid merchant registration SMS job payload.");
  }

  const request = await merchantsService.claimRegistrationSms(payload.registrationRequestId, payload.stage);
  if (!request) return;

  // Fail closed outside Production even if a gateway URL is configured.
  if (process.env.NODE_ENV !== "production") {
    await merchantsService.setRegistrationSmsState(payload.registrationRequestId, payload.stage, "suppressed");
    return;
  }
  if (isSmsDisabled()) {
    await merchantsService.setRegistrationSmsState(payload.registrationRequestId, payload.stage, "suppressed");
    return;
  }

  let result: Awaited<ReturnType<typeof sendSms>>;
  try {
    const onboardingCopy = payload.stage === "confirmation" && request.merchantId
      ? await merchantOnboardingSms(request.merchantId, payload.onboarding)
      : null;
    const body = payload.stage === "receipt"
      ? MERCHANT_REGISTRATION_RECEIPT_SMS
      : onboardingCopy?.copy.body ?? MERCHANT_REGISTRATION_ACCEPTED_SMS;
    result = await sender({
      to: onboardingCopy?.hasCredential ? onboardingCopy.recipientPhone! : request.phone,
      body,
      ...(onboardingCopy?.hasCredential ? { sensitiveLogBody: onboardingCopy.copy.logBody } : {}),
      purpose: "merchant_registration",
    });
  } catch (error) {
    await merchantsService.setRegistrationSmsState(payload.registrationRequestId, payload.stage, "failed");
    throw error;
  }
  const state = result.state === "sent" ? "sent" : "failed";
  await merchantsService.setRegistrationSmsState(payload.registrationRequestId, payload.stage, state);
  if (state === "failed") throw new Error("Merchant registration SMS delivery failed.");
}

function isMerchantOnboardingSmsPayload(value: unknown): value is MerchantOnboardingSmsPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const data = value as Record<string, unknown>;
  if (Object.keys(data).some((key) => !["username", "allocation", "sealedCredential"].includes(key))) return false;
  if (!(typeof data.username === "string" || data.username === null)) return false;
  if (data.allocation !== null && data.allocation !== undefined) {
    const allocation = data.allocation as Record<string, unknown>;
    if (!allocation || typeof allocation !== "object" || Array.isArray(allocation) ||
      Object.keys(allocation).sort().join(",") !== "awbEnd,awbStart,labelCount" ||
      typeof allocation.awbStart !== "string" || typeof allocation.awbEnd !== "string" ||
      typeof allocation.labelCount !== "number") return false;
  }
  return data.sealedCredential === undefined ||
    (typeof data.sealedCredential === "string" && data.sealedCredential.length <= 500 && data.sealedCredential.startsWith("v1."));
}

async function merchantOnboardingSms(merchantId: string, queued?: MerchantOnboardingSmsPayload) {
  const [users, allocation] = await Promise.all([
    identityAdmin.usersForMerchant(merchantId),
    awbBatchService.latestMerchantAwbAllocation(merchantId),
  ]);
  const activeUsers = users
    .filter((candidate) => candidate.status === "active")
    .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const targetUser = queued?.username !== undefined
    ? activeUsers.find((candidate) => candidate.username === queued.username)
    : activeUsers.find((candidate) => candidate.username) ?? activeUsers[0];
  if (queued?.sealedCredential && !targetUser) {
    throw new Error("Merchant portal account for welcome SMS was not found.");
  }
  const password = queued?.sealedCredential ? await openSecret(queued.sealedCredential) : null;
  const username = queued?.username !== undefined ? queued.username : targetUser?.username ?? null;
  const selectedAllocation = queued?.allocation !== undefined
    ? queued.allocation
    : allocation;
  const copy = buildMerchantOnboardingSms({ username, password, allocation: selectedAllocation });
  return {
    copy,
    recipientPhone: targetUser?.phone ?? null,
    hasCredential: Boolean(password),
  };
}

/** Bounded-format onboarding notice; any temporary password is decrypted only for this delivery. */
export async function dispatchMerchantWelcomeSms(
  payload: MerchantWelcomeSmsPayload,
  sender: typeof sendSms = sendSms,
): Promise<void> {
  if (
    !payload ||
    typeof payload.merchantId !== "string" ||
    payload.merchantId.length === 0 ||
    Object.keys(payload).some((key) => !["merchantId", "onboarding"].includes(key)) ||
    (payload.onboarding !== undefined && !isMerchantOnboardingSmsPayload(payload.onboarding))
  ) {
    throw new Error("Invalid merchant welcome SMS job payload.");
  }

  const merchant = await merchantsService.getMerchant(payload.merchantId);
  if (!merchant) throw new Error("Merchant for welcome SMS was not found.");
  if (process.env.NODE_ENV !== "production" || isSmsDisabled()) return;

  const onboardingCopy = await merchantOnboardingSms(merchant.id, payload.onboarding);
  const result = await sender({
    to: onboardingCopy.hasCredential ? onboardingCopy.recipientPhone! : merchant.contactPhone,
    body: onboardingCopy.copy.body,
    ...(onboardingCopy.hasCredential ? { sensitiveLogBody: onboardingCopy.copy.logBody } : {}),
    purpose: "merchant_registration",
  });
  if (result.state === "failed") throw new Error("Merchant onboarding welcome SMS delivery failed.");
}

function parse<T>(json: string): T {
  return JSON.parse(json) as T;
}

/** Handlers are keyed by topic — an unknown topic is a dead letter, not a crash. */
async function handle(topic: string, payloadJson: string): Promise<void> {
  switch (topic) {
    case "merchant_registration.sms": {
      let payload: MerchantRegistrationSmsPayload;
      try {
        payload = parse<MerchantRegistrationSmsPayload>(payloadJson);
      } catch {
        throw new Error("Invalid merchant registration SMS job payload.");
      }
      await dispatchMerchantRegistrationSms(payload);
      return;
    }

    case "merchant_welcome.sms": {
      let payload: MerchantWelcomeSmsPayload;
      try {
        payload = parse<MerchantWelcomeSmsPayload>(payloadJson);
      } catch {
        throw new Error("Invalid merchant welcome SMS job payload.");
      }
      await dispatchMerchantWelcomeSms(payload);
      return;
    }

    case "sms.send": {
      const parsed = parse<SmsSendPayload | RescheduleSmsPayload>(payloadJson);
      if (parsed?.purpose === "reschedule") {
        await dispatchRescheduleSms(parsed);
        return;
      }
      const p = parsed as SmsSendPayload;
      // Booking/status notifications and unsafe legacy POD bodies are drained,
      // never retried or sent. The gateway boundary repeats the same guard.
      await dispatchQueuedSms(p);
      return;
    }

    case "sms_platform.send": {
      const p = parse<PlatformSmsPayload>(payloadJson);
      await dispatchPlatformSms(p);
      return;
    }

    case "parcel.status_changed":
    case "manifest.handed_over": {
      // Drain legacy non-POD SMS topics without contacting recipients.
      return;
    }

    /**
     * Milestone 3 — the templated notification ladder (§9). The whole walk
     * (WhatsApp → policy-allowed POD SMS → push, stopping at the first channel that accepts)
     * lives in the notifications module; this case only hands it the payload.
     *
     * A ladder that reached nobody is a job failure so the backoff retries it.
     * Every individual attempt is already recorded in `notify_message`, so a
     * retry is auditable rather than silent.
     */
    case "notify.dispatch": {
      const queued = parse<NotifyInput>(payloadJson);
      // Resolve the current token because booking may happen before the Rider
      // app finishes registering its token.
      const p: NotifyInput = queued.toUserId
        ? { ...queued, pushToken: await identityService.pushTokenForUser(queued.toUserId) }
        : queued;
      const res = await notifications.dispatch(p);
      if (!res.delivered) {
        const why = res.attempts
          .map((a) => `${a.channel}:${a.state}${a.reason ? ` (${a.reason})` : ""}`)
          .join(", ");
        throw new Error(`notify ${p.templateKey} reached nobody — ${why || "no channels tried"}`);
      }
      return;
    }

    // Milestone 2 custody events are audit-only: the durable record is the
    // parcel_event / hub_scan / exception row written in the same request. The
    // job is consumed so the outbox stays drained, and this is where a
    // notification or finance hook attaches later without touching callers.
    case "trip.departed":
    case "bag.received":
    case "custody.exception_raised":
      return;

    /**
     * Milestone 4 — the money module's escalations (§8's controls table).
     *
     * These are NOT audit-only. Before this case existed all eight `cod.*`
     * topics hit the `default` below, retried five times and dead-lettered, so
     * §8's "ops notified" / "escalated to finance" happened nowhere: verified
     * against the live outbox, which held failed `cod.amount_mismatch`,
     * `cod.ceiling_breached`, `cod.deposit_variance` and
     * `cod.stale_collection` rows.
     *
     * `modules/cod/alerts.ts` owns the mapping and writes the durable
     * `cod_ops_alert` row (idempotent on its own source key, which matters
     * because the outbox is at-least-once). A `cod.*` topic added later with no
     * mapping there throws — so it dead-letters loudly rather than silently,
     * which is the failure this whole path exists to prevent.
     */
    case "cod.amount_mismatch":
    case "cod.ceiling_breached":
    case "cod.deposit_variance":
    case "cod.stale_collection":
    case "cod.invariant_breached":
    case "cod.settlement_approved":
    case "cod.settlement_paid":
    case "cod.dispute_opened": {
      await alerts.recordOutboxAlert(topic, payloadJson);
      return;
    }

    default:
      throw new Error(`unknown outbox topic: ${topic}`);
  }
}

/** One drain pass. Exported so a test or an ops endpoint can force a tick. */
export async function drainOnce(): Promise<{ claimed: number; done: number; failed: number }> {
  const batch = await claimBatch(BATCH);
  let done = 0;
  let failed = 0;
  for (const job of batch) {
    try {
      await handle(job.topic, job.payloadJson);
      await markDone(job.id, job.topic === "merchant_registration.sms" || job.topic === "merchant_welcome.sms");
      done += 1;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      // attempts was already incremented by the claim.
      await markFailed(job.id, job.attempts + 1, message);
      failed += 1;
      console.warn(`[worker] ${job.topic} ${job.id} attempt ${job.attempts + 1} failed: ${message}`);
    }
  }
  return { claimed: batch.length, done, failed };
}

/**
 * The timer handle lives on globalThis, not in a module-level `let`.
 *
 * Under Vite's SSR HMR every edit in the API graph loads a *fresh* instance of
 * this module while the previous instance's interval keeps firing — and that
 * stale interval closes over the stale `handle()`. Symptom: the log fills with
 * "unknown outbox topic: <topic>" for topics the code on disk plainly handles,
 * because the topic was added after the old instance loaded.
 *
 * Keying the handle globally lets a new instance clear the previous loop and
 * take ownership, so exactly one drain runs and it is always the newest code.
 */
type WorkerGlobal = typeof globalThis & {
  __natexOutboxTimer?: ReturnType<typeof setInterval> | null;
  __natexOutboxLastTick?: number;
  __natexOutboxLastOk?: number;
  __natexOutboxLastError?: string;
};
const workerGlobal = globalThis as WorkerGlobal;

/** Start the interval drain. A second call replaces the previous loop. */
export function startWorker(): void {
  if (workerGlobal.__natexOutboxTimer) clearInterval(workerGlobal.__natexOutboxTimer);
  // Seed the heartbeat so a readiness probe hitting a just-booted process does
  // not report "stalled" before the first poll has had a chance to fire.
  workerGlobal.__natexOutboxLastTick ??= Date.now();
  const timer = setInterval(() => {
    workerGlobal.__natexOutboxLastTick = Date.now();
    void drainOnce()
      .then(async (result) => {
        await deliveryRetryService.processExpiredRiderRetryCases();
        return result;
      })
      .then(() => {
        workerGlobal.__natexOutboxLastOk = Date.now();
      })
      .catch((err: unknown) => {
        workerGlobal.__natexOutboxLastError = String(err).slice(0, 300);
        console.error("[worker] drain pass threw:", err);
      });
  }, POLL_MS);
  // Do not hold the process open on its own.
  if (typeof timer === "object" && timer && "unref" in timer) {
    (timer as unknown as { unref: () => void }).unref();
  }
  workerGlobal.__natexOutboxTimer = timer;
  console.log(`[worker] outbox drain started (every ${POLL_MS}ms)`);
}

/** Job-monitor view of the in-process drain (§10 M5). */
export function workerStatus() {
  return {
    running: Boolean(workerGlobal.__natexOutboxTimer),
    pollMs: POLL_MS,
    lastTickAt: workerGlobal.__natexOutboxLastTick ? new Date(workerGlobal.__natexOutboxLastTick) : null,
    lastOkAt: workerGlobal.__natexOutboxLastOk ? new Date(workerGlobal.__natexOutboxLastOk) : null,
    lastError: workerGlobal.__natexOutboxLastError ?? null,
  };
}

export function stopWorker(): void {
  if (workerGlobal.__natexOutboxTimer) clearInterval(workerGlobal.__natexOutboxTimer);
  workerGlobal.__natexOutboxTimer = null;
}

/**
 * Delivery receipt from the SMS gateway (PROJECT.md §9). The gateway's payload
 * shape is unknown, so every plausible field name for the reference and the
 * state is accepted and the raw body is kept verbatim.
 */
export async function recordDeliveryReceipt(
  fields: Record<string, string>,
  rawBody: string,
): Promise<{ matched: boolean; logId: string | null; state: string }> {
  const ref =
    fields.messageId ??
    fields.message_id ??
    fields.id ??
    fields.ref ??
    fields.reference ??
    fields.transactionId ??
    null;

  const rawState = (fields.status ?? fields.state ?? fields.dlr ?? "").toLowerCase();
  const state =
    rawState.includes("deliver") || rawState === "dlvrd" || rawState === "success"
      ? "delivered"
      : rawState.includes("fail") || rawState.includes("undeliv") || rawState.includes("reject")
        ? "failed"
        : rawState.includes("sent")
          ? "sent"
          : "unknown";

  if (!ref) return { matched: false, logId: null, state };

  const [row] = await db.select().from(smsLog).where(eq(smsLog.gatewayRef, ref)).limit(1);
  if (!row) return { matched: false, logId: null, state };

  await db
    .update(smsLog)
    .set({
      state: state === "unknown" ? row.state : state,
      rawResponse: rawBody.slice(0, 4000),
      updatedAt: new Date(),
    })
    .where(eq(smsLog.id, row.id));

  return { matched: true, logId: row.id, state };
}

if (import.meta.main) {
  startWorker();
  // Keep the standalone process alive.
  setInterval(() => {}, 1 << 30);
}
