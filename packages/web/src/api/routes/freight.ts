import { z } from "zod";
import { financeProc, mutate, opsProc } from "../middleware/pipeline";
import * as ledger from "../modules/freight/ledger";
import { createRetailCounterBooking } from "../modules/parcels/service";
import * as rateCardService from "../modules/merchants/rate-cards";
import { MAX_ACCEPTED_WEIGHT_GRAMS } from "../modules/merchants/pricing";
import { errors } from "../shared/errors";
import { isAdminRole } from "../shared/auth";

const paymentMethod = z.enum(["cash", "bank_transfer", "qr", "card"]);

const counterInput = z.object({
  branchId: z.string().min(1),
  rateCardVersionId: z.string().min(1),
  awb: z.string().trim().max(24).nullish(),
  weightGrams: z.number().int().min(1).max(MAX_ACCEPTED_WEIGHT_GRAMS),
  lengthCm: z.number().int().min(1).max(500).nullish(),
  widthCm: z.number().int().min(1).max(500).nullish(),
  heightCm: z.number().int().min(1).max(500).nullish(),
  declaredValueCents: z.number().int().min(0).max(10_000_000_000).nullable().default(null),
  description: z.string().trim().min(3).max(500),
  senderName: z.string().trim().min(2).max(160),
  senderPhone: z.string().trim().min(9).max(24),
  senderAddress: z.string().trim().max(500).nullish(),
  payer: z.enum(["sender", "recipient"]),
  paymentMethod: paymentMethod.optional(),
  externalReference: z.string().trim().max(120).nullish(),
  discountCents: z.number().int().min(0).max(10_000_000_000).default(0),
  additionalAmountCents: z.number().int().min(0).max(10_000_000_000).default(0),
  additionalAmountReason: z.string().trim().max(500).nullish(),
  cashReceivedCents: z.number().int().min(0).max(10_000_000_000).nullish(),
  consigneeName: z.string().trim().min(2).max(160),
  consigneePhone: z.string().trim().min(9).max(24),
  destAddress: z.string().trim().min(4).max(1000),
  destLat: z.number().int().min(-90_000_000).max(90_000_000).nullish(),
  destLng: z.number().int().min(-180_000_000).max(180_000_000).nullish(),
  destZoneId: z.string().max(100).nullish(),
}).superRefine((input, ctx) => {
  if (input.payer === "sender" && !input.paymentMethod) {
    ctx.addIssue({ code: "custom", path: ["paymentMethod"], message: "Select the sender's payment method." });
  }
  if (input.payer === "sender" && input.paymentMethod === "cash" && input.cashReceivedCents == null) {
    ctx.addIssue({ code: "custom", path: ["cashReceivedCents"], message: "Enter the cash amount received." });
  }
  if (input.payer === "sender" && input.paymentMethod && input.paymentMethod !== "cash" && (input.externalReference?.length ?? 0) < 3) {
    ctx.addIssue({ code: "custom", path: ["externalReference"], message: "Enter the payment reference." });
  }
  if (input.additionalAmountCents > 0 && (input.additionalAmountReason?.length ?? 0) < 3) {
    ctx.addIssue({ code: "custom", path: ["additionalAmountReason"], message: "A reason is required for an additional amount." });
  }
  if (input.additionalAmountCents === 0 && input.additionalAmountReason) {
    ctx.addIssue({ code: "custom", path: ["additionalAmountReason"], message: "Enter a positive additional amount first." });
  }
});

export const counterQuote = opsProc
  .input(z.object({
    branchId: z.string().min(1),
    weightGrams: z.number().int().min(1).max(MAX_ACCEPTED_WEIGHT_GRAMS),
    lengthCm: z.number().int().min(1).max(500).nullish(),
    widthCm: z.number().int().min(1).max(500).nullish(),
    heightCm: z.number().int().min(1).max(500).nullish(),
    destinationAddress: z.string().trim().min(4).max(1000),
  }))
  .handler(({ input, context }) => {
    if (!isAdminRole(context.principal.role) && context.principal.role !== "gom" && input.branchId !== context.principal.branchId) {
      errors.forbidden("You may only quote a Counter parcel for your own branch/hub.");
    }
    const { branchId, ...quoteInput } = input;
    return rateCardService.quoteForCounter(branchId, quoteInput);
  });

/** Walk-in customer booking, separate from Merchant booking and merchant settlement. */
export const counterBooking = opsProc
  .input(counterInput)
  .handler(({ input, context }) => mutate(
    context,
    input,
    {
      route: "freight.counterBooking",
      entity: "parcels_parcel",
      entityId: (result) => (result as Awaited<ReturnType<typeof createRetailCounterBooking>>).parcel.id,
      action: "retail_parcel.accepted",
    },
    () => {
      const requestId = context.headers.get("idempotency-key");
      if (!requestId) throw new Error("The idempotency key is missing.");
      return createRetailCounterBooking({ ...input, requestId }, context.principal);
    },
  ));

export const counterHistory = opsProc
  .input(z.object({
    branchId: z.string().optional(),
    search: z.string().trim().max(100).optional(),
    startDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    endDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
    page: z.number().int().min(1).default(1),
    pageSize: z.number().int().min(1).max(100).default(50),
  }).superRefine((input, ctx) => {
    if (input.startDate && input.endDate && input.startDate > input.endDate) {
      ctx.addIssue({ code: "custom", path: ["endDate"], message: "The end date must be on or after the start date." });
    }
  }))
  .handler(({ input, context }) => ledger.pageCounterBookings(context.principal, input));

/** Finance/Admin sees all counter and Rider customer-freight collection events. */
export const entries = financeProc
  .input(z.object({
    branchId: z.string().optional(),
    awbOrReceipt: z.string().trim().max(100).optional(),
    entryType: z.enum(["collection", "refund", "adjustment"]).optional(),
    page: z.number().int().min(1).default(1),
    pageSize: z.number().int().min(1).max(100).default(50),
  }))
  .handler(({ input, context }) => ledger.pageFreightEntries(context.principal, input));

export const charges = financeProc
  .input(z.object({
    branchId: z.string().optional(),
    awbOrCode: z.string().trim().max(100).optional(),
    payer: z.enum(["sender", "recipient"]).optional(),
    page: z.number().int().min(1).default(1),
    pageSize: z.number().int().min(1).max(100).default(50),
  }))
  .handler(({ input, context }) => ledger.pageFreightCharges(context.principal, input));

export const reconcile = financeProc
  .input(z.object({ entryId: z.string().min(1), reference: z.string().trim().min(2).max(120), note: z.string().trim().max(500).nullish() }))
  .handler(({ input, context }) => mutate(
    context,
    input,
    {
      route: "freight.reconcile",
      entity: "freight_reconciliation",
      entityId: (result) => (result as Awaited<ReturnType<typeof ledger.reconcileFreightEntry>>).reconciliation.id,
      action: "freight.collection_reconciled",
    },
    () => ledger.reconcileFreightEntry(input, context.principal),
  ));

export const refund = financeProc
  .input(z.object({
    chargeId: z.string().min(1),
    amountCents: z.number().int().positive().max(100_000_000),
    paymentMethod,
    externalReference: z.string().trim().max(120).nullish(),
    reason: z.string().trim().min(8).max(500),
  }).superRefine((input, ctx) => {
    if (input.paymentMethod !== "cash" && (input.externalReference?.length ?? 0) < 3) {
      ctx.addIssue({ code: "custom", path: ["externalReference"], message: "Enter the refund transfer reference." });
    }
  }))
  .handler(({ input, context }) => mutate(
    context,
    input,
    {
      route: "freight.refund",
      entity: "freight_entry",
      entityId: (result) => (result as Awaited<ReturnType<typeof ledger.refundFreight>>).entry.id,
      action: "freight.refunded",
    },
    () => ledger.refundFreight(input, context.principal),
  ));

export const receipt = financeProc
  .input(z.object({ code: z.string().trim().min(5).max(40) }))
  .handler(({ input, context }) => ledger.freightReceipt(input.code, context.principal));

export const freight = { counterBooking, counterQuote, counterHistory, entries, charges, reconcile, refund, receipt };
