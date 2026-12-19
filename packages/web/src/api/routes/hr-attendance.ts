import { z } from "zod";
import { attendanceEntryProc, attendanceSelfProc, hrProc, hrReadProc, mutate, opsProc, riderProc } from "../middleware/pipeline";
import * as attendance from "../modules/hr/attendance";
import * as leave from "../modules/hr/leave";
import * as hr from "../modules/hr/service";
import { isValidIsoDate } from "../modules/hr/validation";
import * as gps from "../modules/rider-gps/service";

const isoDay = z.string().refine(isValidIsoDate, "Use YYYY-MM-DD.");
const time = z.string().datetime().nullish();
const clockLocation = z.object({ capturedAt: z.string().datetime(), latitude: z.number().min(-90).max(90), longitude: z.number().min(-180).max(180), accuracyMeters: z.number().min(0).max(10000), speedMps: z.number().min(0).max(1000).nullish() });
const manualAttendance = z.object({ employeeId: z.string().min(1), workDate: isoDay, clockInAt: time, clockOutAt: time, attendanceStatus: z.enum(["present", "absent", "leave", "off_duty"]), overtimeEligible: z.boolean().optional(), note: z.string().trim().max(500).nullish() });
const leaveInput = z.object({ employeeId: z.string().min(1), leaveTypeId: z.string().min(1), startsOn: isoDay, endsOn: isoDay, durationMode: z.enum(["half_day", "one_day"]).optional(), halfDays: z.number().int().min(1).max(62).optional(), reason: z.string().trim().min(3).max(500) }).refine((input) => input.durationMode || input.halfDays !== undefined, "Select a leave duration.");

export const clockStatus = attendanceSelfProc.input(z.object({ workDate: isoDay.optional() }).default({})).handler(({ input, context }) => attendance.clockStatus(context.principal, input.workDate));
export const clockIn = attendanceSelfProc.input(z.object({ location: clockLocation.optional() }).default({})).handler(({ context, input }) => mutate(context, input, { route: "hr.clockIn", entity: "hr_timesheet", entityId: () => `${context.principal.userId}:${new Date().toISOString().slice(0, 10)}`, action: "hr.clocked_in" }, async () => {
  const row = await attendance.clockIn(context.principal);
  // GPS is supplementary. It must never make a successful attendance action
  // look failed or prevent a later clock-in session.
  try {
    await gps.startDay(context.principal);
    if (input.location) await gps.appendPoints(context.principal, [{ ...input.location, clientPointId: `clock-in:${context.principal.userId}:${input.location.capturedAt}` }]);
  } catch { /* route tracking can recover on the next sync */ }
  return row;
}));
export const clockOut = attendanceSelfProc.input(z.object({ location: clockLocation.optional() }).default({})).handler(({ context, input }) => mutate(context, input, { route: "hr.clockOut", entity: "hr_timesheet", entityId: () => `${context.principal.userId}:${new Date().toISOString().slice(0, 10)}`, action: "hr.clocked_out" }, async () => {
  const row = await attendance.clockOut(context.principal);
  try {
    if (input.location) await gps.appendPoints(context.principal, [{ ...input.location, clientPointId: `clock-out:${context.principal.userId}:${input.location.capturedAt}` }]);
    await gps.finishDay(context.principal);
  } catch { /* attendance remains authoritative */ }
  return row;
}));
export const riderAttendanceSummary = riderProc.input(z.object({ year: z.number().int().min(2020).max(2100) })).handler(({ input, context }) => attendance.riderSummary(context.principal, input.year));
export const riderLeaveBalances = attendanceSelfProc.input(z.object({ year: z.number().int().min(2020).max(2100) })).handler(async ({ input, context }) => {
  const employee = await attendance.employeeForPrincipal(context.principal);
  return leave.listLeaveBalances(input.year, employee.id);
});
export const riderApplyLeave = attendanceSelfProc.input(leaveInput).handler(async ({ input, context }) => {
  const employee = await attendance.employeeForPrincipal(context.principal);
  const scoped = { ...input, employeeId: employee.id };
  return mutate(context, scoped, { route: "hr.riderApplyLeave", entity: "hr_leave_request", entityId: (row) => (row as { id: string }).id, action: "hr.rider_leave_requested" }, () => leave.createLeaveRequest(scoped, context.principal));
});

/** Hub Manager read options, scoped to the caller's assigned hub and branches. */
export const hubEmployees = opsProc.handler(({ context }) => hr.listEmployeesForPrincipal(context.principal));
export const hubLeaveTypes = attendanceSelfProc.handler(() => leave.listLeaveTypes());

const attendanceReadProc = hrReadProc;
export const attendanceRows = attendanceReadProc.input(z.object({ from: isoDay, to: isoDay, employeeId: z.string().optional(), approvalStatus: z.enum(["pending", "approved", "rejected"]).optional(), branchId: z.string().optional() }).refine((value) => value.from <= value.to, "End date must be on or after start date.")).handler(({ input, context }) => attendance.listAttendance(input, context.principal));
export const nonMarkedAttendance = attendanceReadProc.input(z.object({ from: isoDay, to: isoDay, employeeId: z.string().optional(), branchId: z.string().optional(), department: z.string().optional() }).refine((value) => value.from <= value.to, "End date must be on or after start date.")).handler(({ input, context }) => attendance.listNonMarkedAttendance(input, context.principal));
export const saveManualAttendance = attendanceEntryProc.input(manualAttendance).handler(({ input, context }) => mutate(context, input, { route: "hr.saveManualAttendance", entity: "hr_timesheet", entityId: () => `${input.employeeId}:${input.workDate}`, action: "hr.manual_attendance_saved" }, () => attendance.saveManualAttendance(input, context.principal)));
export const hubApplyLeave = opsProc.input(leaveInput).handler(({ input, context }) => mutate(context, input, { route: "hr.hubApplyLeave", entity: "hr_leave_request", entityId: (row) => (row as { id: string }).id, action: "hr.hub_leave_requested" }, () => leave.createLeaveRequest(input, context.principal)));
export const decideAttendance = hrProc.input(z.object({ ids: z.array(z.string().min(1)).min(1).max(500), decision: z.enum(["approved", "rejected"]), note: z.string().trim().min(2).max(500), overtimeEligibleById: z.record(z.string(), z.boolean()).optional() })).handler(({ input, context }) => mutate(context, input, { route: "hr.decideAttendance", entity: "hr_timesheet", entityId: () => input.ids.join(","), action: `hr.attendance_${input.decision}` }, () => attendance.decideAttendance(input, context.principal)));

export const hrAttendance = { clockStatus, clockIn, clockOut, riderAttendanceSummary, riderLeaveBalances, riderApplyLeave, hubEmployees, hubLeaveTypes, attendanceRows, nonMarkedAttendance, saveManualAttendance, hubApplyLeave, decideAttendance };
