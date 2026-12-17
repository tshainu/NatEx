import { z } from "zod";
import { adminProc, merchantProc, mutate, opsProc, ultimateAdminProc } from "../middleware/pipeline";
import * as awbBatchService from "../modules/parcels/awb-batches";
import { MAX_LABELS_PER_GENERATION, MAX_NUMBERS_PER_BATCH } from "../modules/parcels/awb-series";
import * as merchantsService from "../modules/merchants/service";
import * as identityService from "../modules/identity/service";
import { errors } from "../shared/errors";
import { isAdminRole } from "../shared/auth";

export const list = adminProc.handler(async ({ context }) => {
  const [batches, merchants, locations] = await Promise.all([
    awbBatchService.listAwbBatches(),
    merchantsService.merchantOptions(context.principal),
    identityService.listBranches(),
  ]);
  return { batches, merchants, locations };
});

export const plannedMerchantBatches = adminProc.handler(async () => {
  const batches = await awbBatchService.listAwbBatches();
  return batches
    .filter((batch) => batch.status === "planned" && batch.unusedCount > 0)
    .map(({ id, seriesNumber, batchCode, awbStart, awbEnd, labelCount, unusedCount }) => ({
      id, seriesNumber, batchCode, awbStart, awbEnd, labelCount, unusedCount,
    }));
});

export const generate = adminProc
  .input(z.object({
    count: z.number().int().min(1).max(awbBatchService.MAX_BATCHES_PER_GENERATION),
    numbersPerBatch: z.number().int().min(1).max(MAX_NUMBERS_PER_BATCH),
    startingTrackingNumber: z.string().trim().regex(/^NX\d{10}$/i),
  }).refine((input) => input.count * input.numbersPerBatch <= MAX_LABELS_PER_GENERATION, {
    message: `A generation may reserve at most ${MAX_LABELS_PER_GENERATION.toLocaleString()} tracking numbers.`,
    path: ["numbersPerBatch"],
  }))
  .handler(({ input, context }) =>
    mutate(
      context,
      input,
      {
        route: "awbBatches.generate",
        entity: "parcels_awb_batch",
        entityId: (rows) => (rows as awbBatchService.AwbBatchRow[])[0]?.id ?? "none",
        action: "awb.batch.generated",
      },
      () => awbBatchService.createAwbBatches(input.count, input.numbersPerBatch, input.startingTrackingNumber, context.principal),
    ),
  );

export const assign = adminProc
  .input(z.object({
    batchId: z.string().min(1).max(100),
    assigneeType: z.enum(["merchant", "branch", "hub"]),
    assigneeId: z.string().min(1).max(100),
  }))
  .handler(({ input, context }) =>
    mutate(
      context,
      input,
      {
        route: "awbBatches.assign",
        entity: "parcels_awb_batch",
        entityId: () => input.batchId,
        action: "awb.batch.assigned",
      },
      () => awbBatchService.assignAwbBatch(input.batchId, input.assigneeType, input.assigneeId, context.principal),
    ),
  );

export const retire = ultimateAdminProc
  .input(z.object({ batchId: z.string().min(1).max(100) }))
  .handler(({ input, context }) =>
    mutate(
      context,
      input,
      {
        route: "awbBatches.retire",
        entity: "parcels_awb_batch",
        entityId: () => input.batchId,
        action: "awb.batch.retired",
      },
      () => awbBatchService.retireAwbBatch(input.batchId, context.principal),
    ),
  );

export const labels = adminProc
  .input(z.object({ batchId: z.string().min(1).max(100) }))
  .handler(({ input }) => awbBatchService.labelsForAwbBatch(input.batchId));

export const check = merchantProc
  .input(z.object({ awb: z.string().trim().min(1).max(24) }))
  .handler(({ input, context }) => {
    const merchantId = context.principal.merchantId;
    if (!merchantId) return errors.forbidden("This merchant login is not linked to a merchant account.");
    return awbBatchService.checkMerchantAwb(merchantId, input.awb);
  });

export const checkMany = merchantProc
  .input(z.object({ awbs: z.array(z.string().trim().min(1).max(24)).min(1).max(100) }))
  .handler(({ input, context }) => {
    const merchantId = context.principal.merchantId;
    if (!merchantId) return errors.forbidden("This merchant login is not linked to a merchant account.");
    return awbBatchService.checkMerchantAwbs(merchantId, input.awbs);
  });

export const merchantAllocations = merchantProc.handler(({ context }) => {
  const merchantId = context.principal.merchantId;
  if (!merchantId) return errors.forbidden("This merchant login is not linked to a merchant account.");
  return awbBatchService.listMerchantAwbBatches(merchantId);
});

/** Live counter-form check; branch operators cannot probe another location's stock. */
export const checkBranch = opsProc
  .input(z.object({
    branchId: z.string().min(1).max(100),
    awb: z.string().trim().min(1).max(24),
  }))
  .handler(({ input, context }) => {
    if (!isAdminRole(context.principal.role) && context.principal.role !== "gom" && context.principal.branchId !== input.branchId) {
      return errors.forbidden("A branch operator may only validate tracking numbers assigned to their own branch or hub.");
    }
    return awbBatchService.checkBranchAwb(input.branchId, input.awb);
  });

/** Staff booking check; the selected merchant must already be visible in the caller's branch scope. */
export const checkForMerchantBooking = opsProc
  .input(z.object({
    merchantId: z.string().min(1).max(100),
    awb: z.string().trim().min(1).max(24),
  }))
  .handler(async ({ input, context }) => {
    const visibleMerchants = await merchantsService.merchantOptions(context.principal);
    if (!visibleMerchants.some((merchant) => merchant.id === input.merchantId)) {
      return errors.forbidden("You may only validate stickers for merchants available in your branch scope.");
    }
    return awbBatchService.checkMerchantAwb(input.merchantId, input.awb);
  });

export const awbBatches = { list, plannedMerchantBatches, generate, assign, retire, labels, check, checkMany, merchantAllocations, checkBranch, checkForMerchantBooking };
