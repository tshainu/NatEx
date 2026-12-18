import { z } from "zod";
import { authedProc, hrProc, hrReadProc, mutate } from "../middleware/pipeline";
import { requireRole } from "../middleware/auth";
import * as leave from "../modules/hr/leave";
import { isValidIsoDate } from "../modules/hr/validation";

const isoDay = z.string().refine(isValidIsoDate, "Use a real calendar date in YYYY-MM-DD format.");
const year = z.number().int().min(2020).max(2100);

export const leaveTypes = hrReadProc.handler(() => leave.listLeaveTypes());
export const saveLeaveType = hrProc.input(z.object({
  id: z.string().min(1).optional(),
  code: z.string().trim().min(2).max(20),
  name: z.string().trim().min(2).max(120),
  paid: z.boolean(),
  annualEntitlementHalfDays: z.number().int().min(0).max(1000),
  active: z.boolean(),
})).handler(({ input, context }) => mutate(context, input, {
  route: "hr.saveLeaveType",
  entity: "hr_leave_type",
  entityId: () => input.id ?? input.code,
  action: "hr.leave_type_saved",
}, () => leave.saveLeaveType(input)));

export const leaveBalances = hrReadProc.input(z.object({
  year: year.default(new Date().getFullYear()),
  employeeId: z.string().min(1).optional(),
  branchId: z.string().min(1).optional(),
  hubId: z.string().min(1).optional(),
})).handler(({ input, context }) => leave.listLeaveBalances(input.year, input.employeeId, input.branchId, input.hubId, context.principal));
export const leaveRequests = hrReadProc.input(z.object({
  employeeId: z.string().min(1).optional(),
  status: z.enum(["pending", "approved", "rejected", "cancelled"]).optional(),
  year: year.optional(),
  branchId: z.string().min(1).optional(),
  hubId: z.string().min(1).optional(),
})).handler(({ input, context }) => leave.listLeaveRequests(input, context.principal));

export const createLeaveRequest = hrProc.input(z.object({
  employeeId: z.string().min(1),
  leaveTypeId: z.string().min(1),
  startsOn: isoDay,
  endsOn: isoDay,
  durationMode: z.enum(["half_day", "one_day"]).optional(),
  halfDays: z.number().int().min(1).max(730).optional(),
  reason: z.string().trim().min(3).max(500),
}).refine((input) => input.durationMode || input.halfDays !== undefined, "Select a leave duration.")).handler(({ input, context }) => mutate(context, input, {
  route: "hr.createLeaveRequest",
  entity: "hr_leave_request",
  entityId: (row) => (row as { id: string }).id,
  action: "hr.leave_requested",
}, () => leave.createLeaveRequest(input, context.principal)));

export const decideLeaveRequest = hrProc.input(z.object({
  requestId: z.string().min(1),
  decision: z.enum(["approved", "rejected"]),
  note: z.string().trim().min(3).max(500),
})).handler(({ input, context }) => mutate(context, input, {
  route: "hr.decideLeaveRequest",
  entity: "hr_leave_request",
  entityId: () => input.requestId,
  action: `hr.leave_${input.decision}`,
}, () => leave.decideLeaveRequest(input, context.principal)));

export const cancelLeaveRequest = authedProc.use(requireRole("hr", "admin", "gom", "ops", "rider"))
  .input(z.object({ requestId: z.string().min(1), note: z.string().trim().min(3).max(500).optional() }))
  .handler(({ input, context }) => mutate(context, input, { route: "hr.cancelLeaveRequest", entity: "hr_leave_request", entityId: () => input.requestId, action: "hr.leave_cancelled" }, () => leave.cancelLeaveRequest(input.requestId, context.principal, input.note)));
export const adjustLeaveBalance = hrProc.input(z.object({
  employeeId: z.string().min(1),
  leaveTypeId: z.string().min(1),
  leaveYear: year,
  halfDaysDelta: z.number().int().min(-1000).max(1000).refine((value) => value !== 0),
  reason: z.string().trim().min(5).max(500),
})).handler(({ input, context }) => mutate(context, input, {
  route: "hr.adjustLeaveBalance",
  entity: "hr_leave_adjustment",
  entityId: (row) => (row as { id: string }).id,
  action: "hr.leave_balance_adjusted",
}, () => leave.adjustLeaveBalance(input, context.principal)));

export const hrLeave = { leaveTypes, saveLeaveType, leaveBalances, leaveRequests, createLeaveRequest, decideLeaveRequest, cancelLeaveRequest, adjustLeaveBalance };
