import { z } from "zod";
import { authedProc, mutate } from "../middleware/pipeline";
import { requireRole } from "../middleware/auth";
import { errors } from "../shared/errors";
import * as service from "../modules/cod/rider-settlement";

const settlementReadProc = authedProc.use(requireRole("rider", "ops", "regional_manager", "admin", "nos_admin", "gom", "super_admin"));
const settlementManagerProc = authedProc.use(requireRole("ops", "regional_manager", "admin", "nos_admin", "gom"));
const paymentMethod = z.enum(["bank_deposited", "hub_settle", "others"]);

export const runsheets = settlementReadProc.input(z.object({
  branchId: z.string().min(1).optional(),
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
})).handler(({ input, context }) => service.listRunsheets(context.principal, input));

export const detail = settlementReadProc.input(z.object({ runsheetId: z.string().min(1) })).handler(({ input, context }) => service.getRunsheetDetail(input.runsheetId, context.principal));

export const submit = settlementReadProc.input(z.object({
  runsheetId: z.string().min(1),
  clientId: z.string().min(1).max(200),
  paymentMethod,
  amountCents: z.number().int().positive(),
  remark: z.string().max(1000).nullish(),
})).handler(({ input, context }) => {
  if (context.principal.role !== "rider") errors.forbidden("Only the assigned rider may submit a rider settlement.");
  return mutate(context, input, { route: "cod.riderSettlementSubmit", entity: "rider_settlement", entityId: (result) => (result as { id: string }).id, action: "rider_settlement.submitted", auditWrittenByHandler: true }, () => service.submit(input, context.principal));
});

export const receive = settlementManagerProc.input(z.object({
  runsheetId: z.string().min(1),
  clientId: z.string().min(1).max(200),
  paymentMethod,
  amountCents: z.number().int().positive(),
  remark: z.string().max(1000).nullish(),
})).handler(({ input, context }) => mutate(context, input, { route: "cod.riderSettlementReceive", entity: "rider_settlement", entityId: (result) => (result as { id: string }).id, action: "rider_settlement.received", auditWrittenByHandler: true }, () => service.receive(input, context.principal)));

export const decide = settlementManagerProc.input(z.object({
  settlementId: z.string().min(1),
  decision: z.enum(["confirmed", "rejected"]),
  reason: z.string().max(1000).nullish(),
})).handler(({ input, context }) => mutate(context, input, { route: "cod.riderSettlementDecision", entity: "rider_settlement", entityId: () => input.settlementId, action: `rider_settlement.${input.decision}`, auditWrittenByHandler: true }, () => service.decide({ id: input.settlementId, decision: input.decision, reason: input.reason }, context.principal)));

export const report = settlementReadProc.input(z.object({
  from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  riderId: z.string().min(1).optional(),
  runsheetId: z.string().min(1).optional(),
  status: z.enum(["submitted", "confirmed", "rejected"]).optional(),
})).handler(({ input, context }) => service.report(context.principal, input));

export const riderSettlement = { runsheets, detail, submit, receive, decide, report };
