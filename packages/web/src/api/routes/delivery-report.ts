import { z } from "zod";
import { opsProc } from "../middleware/pipeline";
import { db } from "../database";
import { deliveryAttempt, deliveryPod, runsheet, runsheetItem } from "../database/schema/delivery";
import { parcel } from "../database/schema/parcels";
import { codEntry } from "../database/schema/cod";
import { freightCharge, freightEntry, freightReconciliation } from "../database/schema/freight";
import { and, asc, eq, gte, inArray, like, lt, or } from "drizzle-orm";
import { deliveryAttemptsReport } from "../modules/delivery/service";
import { errors } from "../shared/errors";
import { isGlobalScope } from "../shared/auth";
import { listBranches, operationsBranchScope } from "../modules/identity/service";

const colomboDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const [year, month, day] = value.split("-").map(Number);
    const date = new Date(0);
    date.setUTCHours(0, 0, 0, 0);
    date.setUTCFullYear(year!, month! - 1, day!);
    return (
      date.getUTCFullYear() === year &&
      date.getUTCMonth() === month! - 1 &&
      date.getUTCDate() === day
    );
  }, "Enter a valid calendar date.");

/** Read-only paginated delivered/failed attempts; scope is always resolved server-side. */
const attemptsReport = opsProc
  .input(
    z.object({
      fromDate: colomboDate.optional(),
      toDate: colomboDate.optional(),
      branchId: z.string().min(1).optional(),
      outcome: z.enum(["delivered", "failed"]).optional(),
      search: z.string().trim().max(60).optional(),
      page: z.number().int().min(1).default(1),
      pageSize: z.number().int().min(1).max(100).default(25),
    }),
  )
  .handler(async ({ input, context }) => {
    const admin = isGlobalScope(context.principal.role);
    const authorizedBranchIds = admin
      ? null
      : await operationsBranchScope(context.principal.branchId);
    if (
      input.branchId &&
      authorizedBranchIds !== null &&
      !authorizedBranchIds.includes(input.branchId)
    ) {
      errors.forbidden("You may only report on your assigned branch and its child branches.");
    }

    const [result, allBranches] = await Promise.all([
      deliveryAttemptsReport(input, authorizedBranchIds),
      listBranches({ includeInactive: true }),
    ]);
    const branches = allBranches
      .filter((branch) => authorizedBranchIds === null || authorizedBranchIds.includes(branch.id))
      .map((branch) => ({
        id: branch.id,
        code: branch.code,
        name: branch.name,
        type: branch.type,
      }));
    return { ...result, branches };
  });

const deliverySummary = opsProc
  .input(z.object({
    fromDate: colomboDate,
    toDate: colomboDate,
    branchId: z.string().min(1).optional(),
    riderId: z.string().min(1).optional(),
    search: z.string().trim().max(60).optional(),
  }))
  .handler(async ({ input, context }) => {
    const admin = isGlobalScope(context.principal.role);
    const authorizedBranchIds = admin ? null : await operationsBranchScope(context.principal.branchId);
    if (input.branchId && authorizedBranchIds !== null && !authorizedBranchIds.includes(input.branchId)) {
      errors.forbidden("You may only report on your assigned branch and its child branches.");
    }
    const start = new Date(`${input.fromDate}T00:00:00+05:30`);
    const end = new Date(`${input.toDate}T00:00:00+05:30`);
    end.setUTCDate(end.getUTCDate() + 1);
    end.setUTCDate(end.getUTCDate() + 1);
    const filters = [
      eq(deliveryAttempt.outcome, "delivered"),
      gte(deliveryAttempt.ts, start),
      lt(deliveryAttempt.ts, end),
      input.branchId ? eq(runsheet.branchId, input.branchId) : authorizedBranchIds ? inArray(runsheet.branchId, authorizedBranchIds) : undefined,
      input.riderId ? eq(deliveryAttempt.riderId, input.riderId) : undefined,
    ].filter((filter): filter is NonNullable<typeof filter> => Boolean(filter));
    const term = input.search?.trim();
    if (term) filters.push(or(like(deliveryAttempt.awb, `%${term}%`), like(parcel.consigneeName, `%${term}%`))!);
    const rows = await db.select({
      id: deliveryAttempt.id,
      awb: deliveryAttempt.awb,
      deliveredAt: deliveryAttempt.ts,
      riderId: deliveryAttempt.riderId,
      riderName: deliveryAttempt.riderName,
      branchId: runsheet.branchId,
      hubId: runsheet.hubId,
      runsheetCode: runsheet.code,
      receivedByName: deliveryPod.receivedByName,
      consigneeName: parcel.consigneeName,
      codDueCents: runsheetItem.codAmountCents,
      codCollectedCents: codEntry.amountCents,
      codDepositId: codEntry.depositId,
      freightDueCents: runsheetItem.freightAmountCents,
      freightCollectedCents: freightEntry.amountCents,
      freightReconciled: freightReconciliation.id,
      freightPayer: freightCharge.payer,
      freightChargeCents: freightCharge.amountCents,
      freightAdditionalAmountCents: freightCharge.additionalAmountCents,
      additionalAmountCents: parcel.additionalAmountCents,
      additionalAmountReason: parcel.additionalAmountReason,
    }).from(deliveryAttempt)
      .innerJoin(parcel, eq(parcel.id, deliveryAttempt.parcelId))
      .leftJoin(runsheet, eq(runsheet.id, deliveryAttempt.runsheetId))
      .leftJoin(runsheetItem, eq(runsheetItem.id, deliveryAttempt.runsheetItemId))
      .leftJoin(deliveryPod, eq(deliveryPod.id, deliveryAttempt.podId))
      .leftJoin(codEntry, and(eq(codEntry.parcelId, deliveryAttempt.parcelId), eq(codEntry.type, "COLLECT")))
      .leftJoin(freightCharge, eq(freightCharge.parcelId, deliveryAttempt.parcelId))
      .leftJoin(freightEntry, and(eq(freightEntry.chargeId, freightCharge.id), eq(freightEntry.entryType, "collection")))
      .leftJoin(freightReconciliation, eq(freightReconciliation.entryId, freightEntry.id))
      .where(and(...filters))
      .orderBy(asc(deliveryAttempt.ts), asc(deliveryAttempt.awb));
    const allBranches = await listBranches({ includeInactive: true });
    const branchNames = new Map(allBranches.map((branch) => [branch.id, branch.name]));
    const rowsWithTotals = rows.map((row) => {
      const codDueCents = Number(row.codDueCents ?? 0);
      const freightDueTotalCents = Number(row.freightDueCents ?? 0);
      const additionalAmountCents = Number(row.additionalAmountCents ?? 0);
      const senderPaidAtCounter = row.freightPayer === "sender";
      const deliveryFeeDueCents = senderPaidAtCounter ? 0 : Math.max(0, freightDueTotalCents - additionalAmountCents);
      const additionalDueCents = senderPaidAtCounter ? 0 : additionalAmountCents;
      const codCollectedCents = Number(row.codCollectedCents ?? 0);
      const freightCollectedCents = Number(row.freightCollectedCents ?? 0);
      const counterPaidCents = senderPaidAtCounter ? freightCollectedCents : 0;
      const counterFreightCents = senderPaidAtCounter
        ? Math.max(0, Number(row.freightChargeCents ?? 0) - Number(row.freightAdditionalAmountCents ?? additionalAmountCents))
        : 0;
      const counterAdditionalCents = senderPaidAtCounter
        ? Math.min(additionalAmountCents, Math.max(0, counterPaidCents - counterFreightCents))
        : 0;
      return {
        ...row,
        branchName: row.branchId ? branchNames.get(row.branchId) ?? "Unassigned" : "Unassigned",
        hubName: row.hubId ? branchNames.get(row.hubId) ?? "Unassigned" : "Unassigned",
        codDueCents,
        deliveryFeeDueCents,
        additionalAmountCents,
        additionalDueCents,
        counterPaidCents,
        counterFreightCents,
        counterAdditionalCents,
        totalCollectableCents: codDueCents + deliveryFeeDueCents + additionalDueCents,
        codCollectedCents,
        deliveryFeeCollectedCents: senderPaidAtCounter ? 0 : freightCollectedCents,
        additionalCollectedCents: senderPaidAtCounter ? 0 : Math.min(additionalAmountCents, freightCollectedCents),
        totalCollectedCents: codCollectedCents + (senderPaidAtCounter ? 0 : freightCollectedCents),
        outstandingCents: Math.max(0, codDueCents + deliveryFeeDueCents + additionalDueCents - codCollectedCents - (senderPaidAtCounter ? 0 : freightCollectedCents)),
        codHandoverStatus: row.codCollectedCents == null ? "Not collected" : row.codDepositId ? "Handed over to hub" : "Not handed over",
        freightHandoverStatus: row.freightCollectedCents == null ? "Not collected" : row.freightReconciled ? "Reconciled" : "Collected; hub handover not recorded",
      };
    });
    const branches = allBranches
      .filter((branch) => authorizedBranchIds === null || authorizedBranchIds.includes(branch.id))
      .map((branch) => ({ id: branch.id, name: branch.name, type: branch.type }));
    return { rows: rowsWithTotals, branches };
  });

export const deliveryReport = { attemptsReport, deliverySummary };
