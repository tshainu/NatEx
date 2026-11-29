import { sqliteTable, text, integer, index, uniqueIndex } from "drizzle-orm/sqlite-core";
import { user as identityUser } from "./identity";

/**
 * MODULE: HR and payroll. All money is integer cents; dates are Colombo business
 * dates encoded as ISO YYYY-MM-DD strings. Only api/modules/hr/* reads these
 * tables. Employee records are intentionally separate from identity users and
 * Merchant portal users.
 */
export const hrEmployee = sqliteTable(
  "hr_employee",
  {
    id: text("id").primaryKey(),
    employeeCode: text("employee_code").notNull().unique(),
    fullName: text("full_name").notNull(),
    /** Optional link to an official courier-staff login; Merchant users remain separate. */
	    identityUserId: text("identity_user_id").references(() => identityUser.id),
	    nationalId: text("national_id"),
	    dateOfBirth: text("date_of_birth"),
	    phone: text("phone"),
    email: text("email"),
    address: text("address"),
    permanentAddress: text("permanent_address"),
    currentAddress: text("current_address"),
    branchId: text("branch_id").notNull(),
    department: text("department").notNull(),
    jobTitle: text("job_title").notNull(),
    employmentType: text("employment_type").notNull(),
    joinedOn: text("joined_on").notNull(),
    endedOn: text("ended_on"),
    status: text("status").notNull().default("active"),
    epfNumber: text("epf_number"),
    tin: text("tin"),
    primaryEmployment: integer("primary_employment", { mode: "boolean" }).notNull().default(true),
    /** none | shop_office | custom */
    overtimePolicy: text("overtime_policy").notNull().default("none"),
    overtimeMultiplierBps: integer("overtime_multiplier_bps").notNull().default(15000),
    /** Hourly divisor in minutes; Shop/Office monthly rate uses 30 × 8 × 60. */
    overtimeDivisorMinutes: integer("overtime_divisor_minutes").notNull().default(14400),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  },
  (t) => [
    index("hr_employee_branch_idx").on(t.branchId),
    index("hr_employee_status_idx").on(t.status),
    uniqueIndex("hr_employee_identity_user_uq").on(t.identityUserId),
  ],
);

export const hrTermination = sqliteTable(
  "hr_termination",
  {
    id: text("id").primaryKey(),
    employeeId: text("employee_id").notNull().references(() => hrEmployee.id),
    terminationType: text("termination_type").notNull(),
    status: text("status").notNull().default("draft"),
    noticeGivenOn: text("notice_given_on"),
    lastWorkingOn: text("last_working_on").notNull(),
    reason: text("reason").notNull(),
    notes: text("notes"),
    rehireDecision: text("rehire_decision").notNull().default("not_assessed"),
    checklistJson: text("checklist_json").notNull().default("{}"),
    createdBy: text("created_by").notNull(),
    submittedBy: text("submitted_by"),
    decidedBy: text("decided_by"),
    decisionNote: text("decision_note"),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  },
  (t) => [index("hr_termination_employee_idx").on(t.employeeId), index("hr_termination_status_idx").on(t.status)],
);

export const hrSalaryPackage = sqliteTable(
  "hr_salary_package",
  {
    id: text("id").primaryKey(),
    code: text("code").notNull().unique(),
    name: text("name").notNull(),
    description: text("description"),
    /** monthly | daily | hourly */
    payBasis: text("pay_basis").notNull().default("monthly"),
    basePayCents: integer("base_pay_cents").notNull(),
    baseEpfEligible: integer("base_epf_eligible", { mode: "boolean" }).notNull().default(true),
    baseEtfEligible: integer("base_etf_eligible", { mode: "boolean" }).notNull().default(true),
    baseApitTaxable: integer("base_apit_taxable", { mode: "boolean" }).notNull().default(true),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  },
  (t) => [index("hr_salary_package_active_idx").on(t.active)],
);

export const hrSalaryPackageItem = sqliteTable(
  "hr_salary_package_item",
  {
    id: text("id").primaryKey(),
    packageId: text("package_id").notNull().references(() => hrSalaryPackage.id),
    label: text("label").notNull(),
    /** earning | deduction */
    kind: text("kind").notNull(),
    amountCents: integer("amount_cents").notNull(),
    epfEligible: integer("epf_eligible", { mode: "boolean" }).notNull().default(false),
    etfEligible: integer("etf_eligible", { mode: "boolean" }).notNull().default(false),
    apitTaxable: integer("apit_taxable", { mode: "boolean" }).notNull().default(false),
    overtimeEligible: integer("overtime_eligible", { mode: "boolean" }).notNull().default(false),
    /** full_period | unpaid_leave_prorated */
    proration: text("proration").notNull().default("full_period"),
    sortOrder: integer("sort_order").notNull().default(0),
  },
  (t) => [index("hr_package_item_package_idx").on(t.packageId)],
);

export const hrEmployeePackage = sqliteTable(
  "hr_employee_package",
  {
    id: text("id").primaryKey(),
    employeeId: text("employee_id").notNull().references(() => hrEmployee.id),
    packageId: text("package_id").notNull().references(() => hrSalaryPackage.id),
    effectiveFrom: text("effective_from").notNull(),
    effectiveTo: text("effective_to"),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  },
  (t) => [index("hr_employee_package_employee_idx").on(t.employeeId, t.effectiveFrom)],
);

export const hrTimesheet = sqliteTable(
  "hr_timesheet",
  {
    id: text("id").primaryKey(),
    employeeId: text("employee_id").notNull().references(() => hrEmployee.id),
    workDate: text("work_date").notNull(),
    regularMinutes: integer("regular_minutes").notNull().default(0),
    overtimeMinutes: integer("overtime_minutes").notNull().default(0),
    overtimeEligible: integer("overtime_eligible", { mode: "boolean" }).notNull().default(false),
    /** present | absent | leave | off_duty; leave balances remain managed separately. */
    attendanceStatus: text("attendance_status").notNull().default("present"),
    clockInAt: integer("clock_in_at", { mode: "timestamp" }),
    clockOutAt: integer("clock_out_at", { mode: "timestamp" }),
    approvalStatus: text("approval_status").notNull().default("approved"),
    approvalNote: text("approval_note"),
    approvedBy: text("approved_by"),
    approvedAt: integer("approved_at", { mode: "timestamp" }),
    note: text("note"),
    source: text("source").notNull().default("manual"),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  },
  (t) => [
    uniqueIndex("hr_timesheet_employee_date_uq").on(t.employeeId, t.workDate),
    index("hr_timesheet_date_idx").on(t.workDate),
  ],
);

/** Durable clock-in/out intervals. hrTimesheet remains the daily aggregate used by payroll. */
export const hrAttendanceSession = sqliteTable(
  "hr_attendance_session",
  {
    id: text("id").primaryKey(),
    employeeId: text("employee_id").notNull().references(() => hrEmployee.id),
    workDate: text("work_date").notNull(),
    clockInAt: integer("clock_in_at", { mode: "timestamp" }).notNull(),
    clockOutAt: integer("clock_out_at", { mode: "timestamp" }),
    regularMinutes: integer("regular_minutes").notNull().default(0),
    overtimeMinutes: integer("overtime_minutes").notNull().default(0),
    approvalStatus: text("approval_status").notNull().default("pending"),
    approvedBy: text("approved_by"),
    approvedAt: integer("approved_at", { mode: "timestamp" }),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  },
  (t) => [
    index("hr_attendance_session_employee_date_idx").on(t.employeeId, t.workDate),
    index("hr_attendance_session_open_idx").on(t.employeeId, t.clockOutAt),
  ],
);

export const hrLeaveType = sqliteTable(
  "hr_leave_type",
  {
    id: text("id").primaryKey(),
    code: text("code").notNull().unique(),
    name: text("name").notNull(),
    paid: integer("paid", { mode: "boolean" }).notNull(),
    /** Entitlement uses half-days; HR configures policy for the covered staff. */
    annualEntitlementHalfDays: integer("annual_entitlement_half_days").notNull().default(0),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  },
  (t) => [index("hr_leave_type_active_idx").on(t.active)],
);

export const hrLeaveRequest = sqliteTable(
  "hr_leave_request",
  {
    id: text("id").primaryKey(),
    employeeId: text("employee_id").notNull().references(() => hrEmployee.id),
    leaveTypeId: text("leave_type_id").notNull().references(() => hrLeaveType.id),
    startsOn: text("starts_on").notNull(),
    endsOn: text("ends_on").notNull(),
    halfDays: integer("half_days").notNull(),
    reason: text("reason").notNull(),
    /** pending | approved | rejected | cancelled */
    status: text("status").notNull().default("pending"),
    createdBy: text("created_by").notNull(),
    decidedBy: text("decided_by"),
    decisionNote: text("decision_note"),
    decidedAt: integer("decided_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  },
  (t) => [index("hr_leave_employee_date_idx").on(t.employeeId, t.startsOn), index("hr_leave_status_idx").on(t.status)],
);

export const hrLeaveAdjustment = sqliteTable(
  "hr_leave_adjustment",
  {
    id: text("id").primaryKey(),
    employeeId: text("employee_id").notNull().references(() => hrEmployee.id),
    leaveTypeId: text("leave_type_id").notNull().references(() => hrLeaveType.id),
    leaveYear: integer("leave_year").notNull(),
    halfDaysDelta: integer("half_days_delta").notNull(),
    reason: text("reason").notNull(),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  },
  (t) => [index("hr_leave_adjust_employee_year_idx").on(t.employeeId, t.leaveYear)],
);

export const hrApitSchedule = sqliteTable(
  "hr_apit_schedule",
  {
    id: text("id").primaryKey(),
    taxYear: text("tax_year").notNull(),
    version: text("version").notNull(),
    effectiveFrom: text("effective_from").notNull(),
    effectiveTo: text("effective_to").notNull(),
    scheduleJson: text("schedule_json").notNull(),
    /** unverified | validated | retired */
    status: text("status").notNull().default("unverified"),
    accountantName: text("accountant_name"),
    validationReference: text("validation_reference"),
    validatedBy: text("validated_by"),
    validatedAt: integer("validated_at", { mode: "timestamp" }),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  },
  (t) => [uniqueIndex("hr_apit_tax_year_version_uq").on(t.taxYear, t.version), index("hr_apit_schedule_status_idx").on(t.status)],
);

export const hrPayrollRun = sqliteTable(
  "hr_payroll_run",
  {
    id: text("id").primaryKey(),
    code: text("code").notNull().unique(),
    periodStart: text("period_start").notNull(),
    periodEnd: text("period_end").notNull(),
    /** Salary-sheet leave cutoff; legacy rows use periodEnd when read. */
    cutoffDate: text("cutoff_date").notNull().default("1970-01-01"),
    /** draft | submitted | approved | paid | cancelled */
    status: text("status").notNull().default("draft"),
    apitScheduleId: text("apit_schedule_id").notNull().references(() => hrApitSchedule.id),
    createdBy: text("created_by").notNull(),
    submittedAt: integer("submitted_at", { mode: "timestamp" }),
    approvedBy: text("approved_by"),
    approvedAt: integer("approved_at", { mode: "timestamp" }),
    paymentReference: text("payment_reference"),
    paidBy: text("paid_by"),
    paidAt: integer("paid_at", { mode: "timestamp" }),
    cancelledBy: text("cancelled_by"),
    cancelledAt: integer("cancelled_at", { mode: "timestamp" }),
    cancelReason: text("cancel_reason"),
    employeeCount: integer("employee_count").notNull().default(0),
    grossCents: integer("gross_cents").notNull().default(0),
    employeeEpfCents: integer("employee_epf_cents").notNull().default(0),
    employeeEtfCents: integer("employee_etf_cents").notNull().default(0),
    employerEpfCents: integer("employer_epf_cents").notNull().default(0),
    employerEtfCents: integer("employer_etf_cents").notNull().default(0),
    apitCents: integer("apit_cents").notNull().default(0),
    otherDeductionsCents: integer("other_deductions_cents").notNull().default(0),
    netCents: integer("net_cents").notNull().default(0),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  },
  (t) => [
    index("hr_payroll_period_idx").on(t.periodStart, t.periodEnd),
    index("hr_payroll_status_idx").on(t.status),
  ],
);

export const hrPayrollLine = sqliteTable(
  "hr_payroll_line",
  {
    id: text("id").primaryKey(),
    runId: text("run_id").notNull().references(() => hrPayrollRun.id),
    employeeId: text("employee_id").notNull().references(() => hrEmployee.id),
    employeeCode: text("employee_code").notNull(),
    employeeName: text("employee_name").notNull(),
    epfNumber: text("epf_number"),
    payBasis: text("pay_basis").notNull(),
    grossCents: integer("gross_cents").notNull(),
    epfBaseCents: integer("epf_base_cents").notNull(),
    etfBaseCents: integer("etf_base_cents").notNull(),
    apitBaseCents: integer("apit_base_cents").notNull(),
    employeeEpfCents: integer("employee_epf_cents").notNull(),
    employeeEtfCents: integer("employee_etf_cents").notNull().default(0),
    allowancesCents: integer("allowances_cents").notNull().default(0),
    paidLeaveHalfDays: integer("paid_leave_half_days").notNull().default(0),
    unpaidLeaveHalfDays: integer("unpaid_leave_half_days").notNull().default(0),
    lastMonthLeaveHalfDays: integer("last_month_leave_half_days").notNull().default(0),
    approvedBy: text("approved_by"),
    approvedAt: integer("approved_at", { mode: "timestamp" }),
    employerEpfCents: integer("employer_epf_cents").notNull(),
    employerEtfCents: integer("employer_etf_cents").notNull(),
    apitCents: integer("apit_cents").notNull(),
    otherDeductionsCents: integer("other_deductions_cents").notNull(),
    netCents: integer("net_cents").notNull(),
    /** Calculation and salary-component snapshot; approved payslips never recalculate. */
    breakdownJson: text("breakdown_json").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  },
  (t) => [uniqueIndex("hr_payroll_line_employee_uq").on(t.runId, t.employeeId), index("hr_payroll_line_run_idx").on(t.runId)],
);

export const hrEmployeeDocument = sqliteTable(
  "hr_employee_document",
  {
    id: text("id").primaryKey(),
    employeeId: text("employee_id").notNull().references(() => hrEmployee.id),
    category: text("category").notNull(),
    fileName: text("file_name").notNull(),
    contentType: text("content_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    /** Opaque S3 object reference; signed URLs are minted only when HR views it. */
    storageRef: text("storage_ref").notNull().unique(),
    createdBy: text("created_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  },
  (t) => [index("hr_employee_document_employee_idx").on(t.employeeId, t.createdAt)],
);

/**
 * Company calendar rules. A row may be global, hub-scoped, or branch-scoped;
 * services resolve the most-specific applicable row for an employee.
 */
export const hrHoliday = sqliteTable(
  "hr_holiday",
  {
    id: text("id").primaryKey(),
    holidayDate: text("holiday_date").notNull(),
    name: text("name").notNull(),
    scope: text("scope").notNull().default("company"),
    scopeId: text("scope_id"),
    otAllowed: integer("ot_allowed", { mode: "boolean" }).notNull().default(false),
    compulsoryLeave: integer("compulsory_leave", { mode: "boolean" }).notNull().default(false),
    active: integer("active", { mode: "boolean" }).notNull().default(true),
    createdBy: text("created_by").notNull(),
    updatedBy: text("updated_by").notNull(),
    createdAt: integer("created_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
    updatedAt: integer("updated_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
  },
  (t) => [
    index("hr_holiday_date_idx").on(t.holidayDate),
    index("hr_holiday_scope_idx").on(t.scope, t.scopeId, t.holidayDate),
    uniqueIndex("hr_holiday_date_scope_uq").on(t.holidayDate, t.scope, t.scopeId),
  ],
);

/** Immutable year-end leave-payout snapshot and its approval/payment state. */
export const hrLeavePayoutRun = sqliteTable(
  "hr_leave_payout_run",
  {
    id: text("id").primaryKey(),
    year: integer("year").notNull().unique(),
    status: text("status").notNull().default("draft"),
    generatedBy: text("generated_by").notNull(),
    generatedAt: integer("generated_at", { mode: "timestamp" }).notNull().$defaultFn(() => new Date()),
    submittedBy: text("submitted_by"),
    submittedAt: integer("submitted_at", { mode: "timestamp" }),
    approvedBy: text("approved_by"),
    approvedAt: integer("approved_at", { mode: "timestamp" }),
    paymentReference: text("payment_reference"),
    paidBy: text("paid_by"),
    paidAt: integer("paid_at", { mode: "timestamp" }),
    totalCents: integer("total_cents").notNull().default(0),
    employeeCount: integer("employee_count").notNull().default(0),
  },
  (t) => [index("hr_leave_payout_status_idx").on(t.status)],
);

export const hrLeavePayoutLine = sqliteTable(
  "hr_leave_payout_line",
  {
    id: text("id").primaryKey(),
    runId: text("run_id").notNull().references(() => hrLeavePayoutRun.id),
    employeeId: text("employee_id").notNull().references(() => hrEmployee.id),
    employeeCode: text("employee_code").notNull(),
    employeeName: text("employee_name").notNull(),
    branchId: text("branch_id").notNull(),
    leaveTypeId: text("leave_type_id").notNull().references(() => hrLeaveType.id),
    leaveTypeName: text("leave_type_name").notNull(),
    availableHalfDays: integer("available_half_days").notNull(),
    basicSalaryCents: integer("basic_salary_cents").notNull(),
    payoutCents: integer("payout_cents").notNull(),
    snapshotJson: text("snapshot_json").notNull(),
  },
  (t) => [index("hr_leave_payout_line_run_idx").on(t.runId), index("hr_leave_payout_line_branch_idx").on(t.branchId)],
);
