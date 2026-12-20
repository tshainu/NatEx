import { and, asc, desc, eq, gte, inArray, like, lte, ne, or, sql } from "drizzle-orm";
import { db } from "../../database";
import type { DbTransaction } from "../../database/transaction";
import {
  hrEmployee,
  hrEmployeePackage,
  hrPayrollRun,
  hrSalaryPackage,
  hrSalaryPackageItem,
  hrTimesheet,
} from "../../database/schema/hr";
import { isGlobalScope, type Principal } from "../../shared/auth";
import { writeAudit } from "../../shared/audit";
import { errorChain, errors } from "../../shared/errors";
import { prefixedId } from "../../shared/ulid";
import { nextEmployeeCode } from "./employee-number";
import * as identity from "../identity/service";
import { isValidIsoDate, deriveSriLankanNicDateOfBirth } from "./validation";
import { applicableHoliday } from "./holiday";

export type EmployeeRow = typeof hrEmployee.$inferSelect;
export type SalaryPackageRow = typeof hrSalaryPackage.$inferSelect;
export type SalaryPackageItemRow = typeof hrSalaryPackageItem.$inferSelect;
export type TimesheetRow = typeof hrTimesheet.$inferSelect;
type HrExecutor = typeof db | DbTransaction;

export interface EmployeeInput {
  fullName: string;
  identityUserId?: string | null;
	nationalId?: string | null;
	dateOfBirth?: string | null;
  phone?: string | null;
  email?: string | null;
  address?: string | null;
  permanentAddress?: string | null;
  currentAddress?: string | null;
  branchId: string;
  department: string;
  jobTitle: string;
  employmentType: string;
  joinedOn: string;
  epfNumber?: string | null;
  tin?: string | null;
  primaryEmployment: boolean;
  overtimePolicy: "none" | "shop_office" | "natex_standard" | "custom";
  overtimeMultiplierBps: number;
  overtimeDivisorMinutes: number;
}

export interface PackageItemInput {
  label: string;
  kind: "earning" | "deduction";
  amountCents: number;
  epfEligible: boolean;
  etfEligible: boolean;
  apitTaxable: boolean;
  overtimeEligible: boolean;
  proration: "full_period" | "unpaid_leave_prorated";
}

export interface SalaryPackageInput {
  code: string;
  name: string;
  description?: string | null;
  payBasis: "monthly" | "daily" | "hourly";
  basePayCents: number;
  baseEpfEligible: boolean;
  baseEtfEligible: boolean;
  baseApitTaxable: boolean;
  items: PackageItemInput[];
}

function dateBefore(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
}

function validateMoney(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) errors.badRequest(`${label} must be a non-negative whole number of cents.`);
}

async function assertLinkableOfficialStaff(identityUserId?: string | null): Promise<void> {
  if (!identityUserId) return;
  const account = await identity.getLinkableOfficialStaffAccount(identityUserId.trim());
  if (!account) errors.badRequest("Choose an active official NatEx staff account with a recognized staff role; Merchant portal accounts cannot be linked.");
}

export async function listEmployees(input: { q?: string; status?: string; limit?: number } = {}) {
  const filters = [];
  if (input.status) filters.push(eq(hrEmployee.status, input.status));
  if (input.q?.trim()) {
    const q = `%${input.q.trim().replace(/[%_]/g, "\\$&")}%`;
    filters.push(or(like(hrEmployee.employeeCode, q), like(hrEmployee.fullName, q), like(hrEmployee.department, q), like(hrEmployee.jobTitle, q))!);
  }
  let query = db.select().from(hrEmployee).orderBy(asc(hrEmployee.employeeCode)).$dynamic();
  if (filters.length) query = query.where(and(...filters));
  return query.limit(input.limit ?? 500);
}

/** Hub Manager employee picker: active employees in the caller's hub scope only. */
export async function listEmployeesForPrincipal(principal: Principal) {
  if (isGlobalScope(principal.role)) {
    return db
      .select()
      .from(hrEmployee)
      .where(eq(hrEmployee.status, "active"))
      .orderBy(asc(hrEmployee.employeeCode));
  }
  const branchIds = await identity.operationsBranchScope(principal.branchId);
  return db
    .select()
    .from(hrEmployee)
    .where(and(inArray(hrEmployee.branchId, branchIds), eq(hrEmployee.status, "active")))
    .orderBy(asc(hrEmployee.employeeCode));
}

export async function getEmployee(employeeId: string, executor: HrExecutor = db): Promise<EmployeeRow> {
  const [row] = await executor.select().from(hrEmployee).where(eq(hrEmployee.id, employeeId));
  if (!row) errors.notFound("Employee");
  return row!;
}

export async function createEmployee(input: EmployeeInput, actor: Principal): Promise<EmployeeRow> {
	const identityUserId = input.identityUserId?.trim() || null;
  await assertLinkableOfficialStaff(identityUserId);
	if (!isValidIsoDate(input.joinedOn)) errors.badRequest("Employee start date must be a real calendar date in YYYY-MM-DD format.");
	const derivedDob = input.nationalId ? deriveSriLankanNicDateOfBirth(input.nationalId) : null;
	if (input.dateOfBirth && !isValidIsoDate(input.dateOfBirth)) errors.badRequest("Date of birth must be a real calendar date in YYYY-MM-DD format.");
  validateMoney(input.overtimeMultiplierBps, "Overtime multiplier");
  if (input.overtimeDivisorMinutes < 1 || !Number.isSafeInteger(input.overtimeDivisorMinutes)) {
    errors.badRequest("Overtime divisor must be a positive number of minutes.");
  }
  if (identityUserId) {
    const [linked] = await db.select({ id: hrEmployee.id }).from(hrEmployee).where(eq(hrEmployee.identityUserId, identityUserId));
    if (linked) errors.conflict("This official staff account is already linked to an HR employee.");
  }
  const values = {
    fullName: input.fullName.trim(),
    identityUserId,
	    nationalId: input.nationalId?.trim() || null,
	    dateOfBirth: input.dateOfBirth || derivedDob,
    phone: input.phone?.trim() || null,
    email: input.email?.trim() || null,
    address: input.currentAddress?.trim() || input.address?.trim() || input.permanentAddress?.trim() || null,
    permanentAddress: input.permanentAddress?.trim() || null,
    currentAddress: input.currentAddress?.trim() || input.address?.trim() || input.permanentAddress?.trim() || null,
    branchId: input.branchId,
    department: input.department.trim(),
    jobTitle: input.jobTitle.trim(),
    employmentType: input.employmentType,
    joinedOn: input.joinedOn,
    status: "active" as const,
    epfNumber: input.epfNumber?.trim() || null,
    tin: input.tin?.trim() || null,
    primaryEmployment: input.primaryEmployment,
    overtimePolicy: input.overtimePolicy,
    overtimeMultiplierBps: input.overtimeMultiplierBps,
    overtimeDivisorMinutes: input.overtimeDivisorMinutes,
    createdBy: actor.userId,
    updatedBy: actor.userId,
  };

  // The unique employee_code constraint is the concurrency arbiter: if two
  // creators read the same next number, exactly one insert wins and the other
  // rereads the register and retries with the next free number.
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const codes = await db.select({ employeeCode: hrEmployee.employeeCode })
      .from(hrEmployee)
      .where(like(hrEmployee.employeeCode, "N26%"));
    let employeeCode: string;
    try {
      employeeCode = nextEmployeeCode(codes.map((row) => row.employeeCode));
    } catch {
      return errors.conflict("The automatic employee number sequence is exhausted.");
    }
    const employeeId = prefixedId("emp");
    try {
      await db.insert(hrEmployee).values({
        id: employeeId,
        employeeCode: employeeCode!,
        ...values,
      });
      return (await db.select().from(hrEmployee).where(eq(hrEmployee.id, employeeId)).limit(1))[0]!;
    } catch (error) {
      if (!/duplicate entry|duplicate key|unique constraint failed/i.test(errorChain(error))) throw error;
      // Another creator won the employee-code race; reread the register and retry.
    }
  }
  return errors.conflict("Could not allocate a unique employee number after repeated concurrent attempts. Please retry.");
}

type EmployeePatch = Partial<EmployeeInput> & { status?: "active" | "inactive"; endedOn?: string | null };

async function updateEmployeeWithExecutor(employeeId: string, patch: EmployeePatch, actor: Principal, executor: HrExecutor): Promise<EmployeeRow> {
  const before = await getEmployee(employeeId, executor);
  if (patch.identityUserId !== undefined) await assertLinkableOfficialStaff(patch.identityUserId);
  const joinedOn = patch.joinedOn ?? before.joinedOn;
  const endedOn = patch.endedOn !== undefined ? patch.endedOn : before.endedOn;
  if (!isValidIsoDate(joinedOn)) errors.badRequest("Employee start date must be a real calendar date in YYYY-MM-DD format.");
  if (endedOn !== null && (!isValidIsoDate(endedOn) || endedOn < joinedOn)) errors.badRequest("Employee end date must be valid and on or after the start date.");
  const set: Partial<typeof hrEmployee.$inferInsert> = { updatedBy: actor.userId, updatedAt: new Date() };
  if (patch.fullName !== undefined) set.fullName = patch.fullName.trim();
  if (patch.identityUserId !== undefined) set.identityUserId = patch.identityUserId?.trim() || null;
	if (patch.nationalId !== undefined) set.nationalId = patch.nationalId?.trim() || null;
	if (patch.dateOfBirth !== undefined || patch.nationalId !== undefined) {
	  const derivedDob = patch.nationalId ? deriveSriLankanNicDateOfBirth(patch.nationalId) : null;
	  const dateOfBirth = patch.dateOfBirth ?? derivedDob ?? before.dateOfBirth;
	  if (dateOfBirth !== null && !isValidIsoDate(dateOfBirth)) errors.badRequest("Date of birth must be a real calendar date in YYYY-MM-DD format.");
	  set.dateOfBirth = dateOfBirth;
	}
  if (patch.phone !== undefined) set.phone = patch.phone?.trim() || null;
  if (patch.email !== undefined) set.email = patch.email?.trim() || null;
  if (patch.address !== undefined) set.address = patch.address?.trim() || null;
  if (patch.permanentAddress !== undefined) set.permanentAddress = patch.permanentAddress?.trim() || null;
  if (patch.currentAddress !== undefined) {
    set.currentAddress = patch.currentAddress?.trim() || null;
    set.address = patch.currentAddress?.trim() || null;
  }
  if (patch.branchId !== undefined) set.branchId = patch.branchId;
  if (patch.department !== undefined) set.department = patch.department.trim();
  if (patch.jobTitle !== undefined) set.jobTitle = patch.jobTitle.trim();
  if (patch.employmentType !== undefined) set.employmentType = patch.employmentType;
  if (patch.joinedOn !== undefined) set.joinedOn = patch.joinedOn;
  if (patch.endedOn !== undefined) set.endedOn = patch.endedOn;
  if (patch.status !== undefined) set.status = patch.status;
  if (patch.epfNumber !== undefined) set.epfNumber = patch.epfNumber?.trim() || null;
  if (patch.tin !== undefined) set.tin = patch.tin?.trim() || null;
  if (patch.primaryEmployment !== undefined) set.primaryEmployment = patch.primaryEmployment;
  if (patch.overtimePolicy !== undefined) set.overtimePolicy = patch.overtimePolicy;
  if (patch.overtimeMultiplierBps !== undefined) set.overtimeMultiplierBps = patch.overtimeMultiplierBps;
  if (patch.overtimeDivisorMinutes !== undefined) set.overtimeDivisorMinutes = patch.overtimeDivisorMinutes;
  if (patch.identityUserId) {
    const [linked] = await executor.select({ id: hrEmployee.id }).from(hrEmployee).where(and(eq(hrEmployee.identityUserId, patch.identityUserId), ne(hrEmployee.id, employeeId)));
    if (linked) errors.conflict("This official staff account is already linked to another HR employee.");
  }
  if (patch.overtimeMultiplierBps !== undefined) validateMoney(patch.overtimeMultiplierBps, "Overtime multiplier");
  if (patch.overtimeDivisorMinutes !== undefined && (patch.overtimeDivisorMinutes < 1 || !Number.isSafeInteger(patch.overtimeDivisorMinutes))) {
    errors.badRequest("Overtime divisor must be a positive number of minutes.");
  }
  await executor.update(hrEmployee).set(set).where(eq(hrEmployee.id, employeeId));
  return (await executor.select().from(hrEmployee).where(eq(hrEmployee.id, employeeId)).limit(1))[0] ?? before;
}

export async function updateEmployee(employeeId: string, patch: EmployeePatch, actor: Principal): Promise<EmployeeRow> {
  return updateEmployeeWithExecutor(employeeId, patch, actor, db);
}

export async function listSalaryPackages(activeOnly = false) {
  const packages = await db.select().from(hrSalaryPackage).orderBy(asc(hrSalaryPackage.code));
  const filtered = activeOnly ? packages.filter((p) => p.active) : packages;
  return Promise.all(filtered.map(async (pkg) => ({ ...pkg, items: await db.select().from(hrSalaryPackageItem).where(eq(hrSalaryPackageItem.packageId, pkg.id)).orderBy(asc(hrSalaryPackageItem.sortOrder)) })));
}

export async function getSalaryPackage(packageId: string, executor: HrExecutor = db) {
  const [pkg] = await executor.select().from(hrSalaryPackage).where(eq(hrSalaryPackage.id, packageId));
  if (!pkg) errors.notFound("Salary package");
  const items = await executor.select().from(hrSalaryPackageItem).where(eq(hrSalaryPackageItem.packageId, packageId)).orderBy(asc(hrSalaryPackageItem.sortOrder));
  return { ...pkg!, items };
}

function validateSalaryPackage(input: SalaryPackageInput): void {
  validateMoney(input.basePayCents, "Base pay");
  if (input.basePayCents === 0) errors.badRequest("Salary package base pay must be greater than zero.");
  if (input.items.length > 100) errors.badRequest("A salary package can contain at most 100 components.");
  const labels = new Set<string>();
  for (const item of input.items) {
    const label = item.label.trim().toLowerCase();
    if (!label || labels.has(label)) errors.badRequest("Salary package component labels must be present and unique.");
    labels.add(label);
    validateMoney(item.amountCents, `Component ${item.label}`);
    if (item.amountCents === 0) errors.badRequest(`Component ${item.label} must be greater than zero.`);
    if (item.kind === "deduction" && (item.epfEligible || item.etfEligible || item.apitTaxable || item.overtimeEligible)) {
      errors.badRequest(`Deduction ${item.label} cannot be included in a statutory or overtime earnings base.`);
    }
  }
}

function itemValues(packageId: string, items: PackageItemInput[]) {
  return items.map((item, index) => ({
    id: prefixedId("hpi"),
    packageId,
    label: item.label.trim(),
    kind: item.kind,
    amountCents: item.amountCents,
    epfEligible: item.epfEligible,
    etfEligible: item.etfEligible,
    apitTaxable: item.apitTaxable,
    overtimeEligible: item.overtimeEligible,
    proration: item.proration,
    sortOrder: index,
  }));
}

export async function createSalaryPackage(input: SalaryPackageInput, actor: Principal) {
  validateSalaryPackage(input);
  const code = input.code.trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]{1,19}$/.test(code)) errors.badRequest("Package code must be 2–20 letters, numbers, underscores or hyphens.");
  const [existing] = await db.select({ id: hrSalaryPackage.id }).from(hrSalaryPackage).where(eq(hrSalaryPackage.code, code));
  if (existing) errors.conflict(`Salary package ${code} already exists.`);
  const id = prefixedId("hpk");
  await db.insert(hrSalaryPackage).values({
      id,
      code,
      name: input.name.trim(),
      description: input.description?.trim() || null,
      payBasis: input.payBasis,
      basePayCents: input.basePayCents,
      baseEpfEligible: input.baseEpfEligible,
      baseEtfEligible: input.baseEtfEligible,
      baseApitTaxable: input.baseApitTaxable,
      createdBy: actor.userId,
    });
  for (const item of itemValues(id, input.items)) await db.insert(hrSalaryPackageItem).values(item);
  return getSalaryPackage(id);
}

export async function updateSalaryPackage(packageId: string, input: SalaryPackageInput) {
  validateSalaryPackage(input);
  const current = await getSalaryPackage(packageId);
  const code = input.code.trim().toUpperCase();
  if (!/^[A-Z0-9][A-Z0-9_-]{1,19}$/.test(code)) errors.badRequest("Package code must be 2–20 letters, numbers, underscores or hyphens.");
  const [duplicate] = await db.select({ id: hrSalaryPackage.id }).from(hrSalaryPackage).where(and(eq(hrSalaryPackage.code, code), ne(hrSalaryPackage.id, packageId)));
  if (duplicate) errors.conflict(`Salary package ${code} already exists.`);
  const assignments = await db.select({ id: hrEmployeePackage.id }).from(hrEmployeePackage).where(and(eq(hrEmployeePackage.packageId, packageId), or(sql`${hrEmployeePackage.effectiveTo} IS NULL`, gte(hrEmployeePackage.effectiveTo, new Date().toISOString().slice(0, 10)))));
  if (assignments.length > 0) errors.conflict("This package is assigned to employees. Create a new package version instead of editing an active package.");
  await db.update(hrSalaryPackage).set({
      code,
      name: input.name.trim(),
      description: input.description?.trim() || null,
      payBasis: input.payBasis,
      basePayCents: input.basePayCents,
      baseEpfEligible: input.baseEpfEligible,
      baseEtfEligible: input.baseEtfEligible,
      baseApitTaxable: input.baseApitTaxable,
      updatedAt: new Date(),
    }).where(eq(hrSalaryPackage.id, packageId));
  await db.delete(hrSalaryPackageItem).where(eq(hrSalaryPackageItem.packageId, packageId));
  for (const item of itemValues(packageId, input.items)) await db.insert(hrSalaryPackageItem).values(item);
  return { ...current, ...await getSalaryPackage(packageId) };
}

type SalaryAssignmentInput = { employeeId: string; packageId: string; effectiveFrom: string };

async function assignSalaryPackageWithExecutor(input: SalaryAssignmentInput, actor: Principal, executor: HrExecutor) {
  if (!isValidIsoDate(input.effectiveFrom)) errors.badRequest("Package effective date must be a real calendar date in YYYY-MM-DD format.");
  const employee = await getEmployee(input.employeeId, executor);
  if (input.effectiveFrom < employee.joinedOn) errors.badRequest("Salary package cannot take effect before the employee's start date.");
  const firstOfMonth = `${input.effectiveFrom.slice(0, 7)}-01`;
  if (input.effectiveFrom !== employee.joinedOn && input.effectiveFrom !== firstOfMonth) {
    errors.badRequest("Salary package changes must take effect on the 1st of a month. A new employee's first package may start on the joined date.");
  }
  const pkg = await getSalaryPackage(input.packageId, executor);
  if (!pkg.active) errors.conflict("An inactive salary package cannot be assigned.");
  if (employee.status !== "active") errors.conflict("A salary package can only be assigned to an active employee.");
  const assignments = await executor.select().from(hrEmployeePackage).where(eq(hrEmployeePackage.employeeId, input.employeeId)).orderBy(asc(hrEmployeePackage.effectiveFrom));
  const later = assignments.find((a) => a.effectiveFrom >= input.effectiveFrom);
  if (later?.effectiveFrom === input.effectiveFrom) errors.conflict("This employee already has a package effective on that date.");
  if (later) errors.conflict(`A future package is already scheduled from ${later.effectiveFrom}.`);
  const open = assignments.find((a) => a.effectiveTo === null || a.effectiveTo >= input.effectiveFrom);
  if (open) {
    if (open.effectiveFrom >= input.effectiveFrom) errors.conflict("Salary package effective dates overlap.");
    await executor.update(hrEmployeePackage).set({ effectiveTo: dateBefore(input.effectiveFrom) }).where(eq(hrEmployeePackage.id, open.id));
  }
  const assignmentId = prefixedId("hpe");
  await executor.insert(hrEmployeePackage).values({
    id: assignmentId,
    employeeId: input.employeeId,
    packageId: input.packageId,
    effectiveFrom: input.effectiveFrom,
    createdBy: actor.userId,
  });
  return (await executor.select().from(hrEmployeePackage).where(eq(hrEmployeePackage.id, assignmentId)).limit(1))[0]!;
}

export async function assignSalaryPackage(input: SalaryAssignmentInput, actor: Principal) {
  return assignSalaryPackageWithExecutor(input, actor, db);
}

/**
 * Update an employee and, when requested, assign a salary package in one
 * transaction. The audit row is deliberately written through the same
 * executor so a rejected salary assignment rolls back the profile update and
 * does not leave an apparently successful audit trail.
 */
export async function updateEmployeeWithSalary(
  employeeId: string,
  patch: EmployeePatch,
  salaryAssignment: Omit<SalaryAssignmentInput, "employeeId"> | null | undefined,
  actor: Principal,
  requestId?: string,
): Promise<EmployeeRow & { salaryAssignment: typeof hrEmployeePackage.$inferSelect | null }> {
  return db.transaction(async (tx) => {
    const before = await getEmployee(employeeId, tx);
    const beforeAssignments = await tx.select().from(hrEmployeePackage)
      .where(eq(hrEmployeePackage.employeeId, employeeId))
      .orderBy(asc(hrEmployeePackage.effectiveFrom));
    const employee = await updateEmployeeWithExecutor(employeeId, patch, actor, tx);
    const assignment = salaryAssignment
      ? await assignSalaryPackageWithExecutor({ ...salaryAssignment, employeeId }, actor, tx)
      : null;
    const result = { ...employee, salaryAssignment: assignment };
    await writeAudit({
      entity: "hr_employee",
      entityId: employeeId,
      action: "hr.employee_updated",
      actor,
      requestId,
      before: { employee: before, salaryAssignments: beforeAssignments },
      after: result,
    }, tx);
    return result;
  });
}

export async function listEmployeePackages(employeeId: string) {
  await getEmployee(employeeId);
  const assignments = await db.select().from(hrEmployeePackage).where(eq(hrEmployeePackage.employeeId, employeeId)).orderBy(desc(hrEmployeePackage.effectiveFrom));
  return Promise.all(assignments.map(async (assignment) => ({ assignment, package: await getSalaryPackage(assignment.packageId) })));
}

export async function packageForPeriod(employeeId: string, periodStart: string, periodEnd: string) {
  const [assignment] = await db.select().from(hrEmployeePackage).where(and(
    eq(hrEmployeePackage.employeeId, employeeId),
    lte(hrEmployeePackage.effectiveFrom, periodStart),
    or(sql`${hrEmployeePackage.effectiveTo} IS NULL`, gte(hrEmployeePackage.effectiveTo, periodEnd)),
  )).orderBy(desc(hrEmployeePackage.effectiveFrom)).limit(1);
  if (!assignment) return null;
  const pkg = await getSalaryPackage(assignment.packageId);
  if (!pkg.active) return null;
  return { assignment, package: pkg };
}

export interface TimesheetInput {
  employeeCode: string;
  workDate: string;
  regularMinutes: number;
  overtimeMinutes: number;
  attendanceStatus?: "present" | "absent" | "leave" | "off_duty";
  note?: string | null;
  source: "manual" | "excel";
}

async function assertTimesheetUnlocked(workDate: string): Promise<void> {
  const [run] = await db.select({ id: hrPayrollRun.id, status: hrPayrollRun.status }).from(hrPayrollRun).where(and(
    lte(hrPayrollRun.periodStart, workDate),
    gte(hrPayrollRun.periodEnd, workDate),
    ne(hrPayrollRun.status, "cancelled"),
  )).limit(1);
  if (run) errors.conflict(`Timesheets cannot be changed while payroll ${run.id} is ${run.status}. Cancel the draft run first if it must be corrected.`);
}

export async function saveTimesheets(rows: TimesheetInput[], actor: Principal) {
  if (rows.length === 0) errors.badRequest("No timesheet rows were supplied.");
  if (rows.length > 5000) errors.badRequest("A timesheet import can contain at most 5,000 rows.");
  const seen = new Set<string>();
  const employeeByCode = new Map<string, EmployeeRow>();
  const prepared: { employee: EmployeeRow; row: TimesheetInput; code: string }[] = [];
  for (const row of rows) {
    const code = row.employeeCode.trim().toUpperCase();
    const key = `${code}:${row.workDate}`;
    if (seen.has(key)) errors.badRequest(`The upload contains duplicate employee/date rows: ${key}.`);
    seen.add(key);
    if (!isValidIsoDate(row.workDate)) errors.badRequest(`Invalid timesheet date for ${code}.`);
    for (const [value, field] of [[row.regularMinutes, "regular hours"], [row.overtimeMinutes, "overtime hours"]] as const) {
      if (!Number.isSafeInteger(value) || value < 0 || value > 1440) errors.badRequest(`${field} for ${code} must be between 0 and 24 hours.`);
    }
    if (row.regularMinutes + row.overtimeMinutes > 1440) errors.badRequest(`Total recorded time for ${code} on ${row.workDate} exceeds 24 hours.`);
    let employee = employeeByCode.get(code);
    if (!employee) {
      const [found] = await db.select().from(hrEmployee).where(eq(hrEmployee.employeeCode, code));
      if (!found || found.status !== "active") errors.badRequest(`Active employee ${code} was not found.`);
      employee = found!;
      employeeByCode.set(code, employee);
    }
    if (row.workDate < employee.joinedOn || (employee.endedOn && row.workDate > employee.endedOn)) {
      errors.badRequest(`Timesheet date ${row.workDate} falls outside ${code}'s recorded employment dates.`);
    }
    await assertTimesheetUnlocked(row.workDate);
    const holiday = await applicableHoliday(row.workDate, employee.branchId);
    const normalizedRow = holiday?.otAllowed
      ? {
          ...row,
          regularMinutes: 0,
          overtimeMinutes: row.regularMinutes + row.overtimeMinutes,
          note: `${row.note?.trim() ? `${row.note.trim()} · ` : ""}Holiday OT: ${holiday.name}`,
        }
      : row;
    prepared.push({ employee, row: normalizedRow, code });
  }
  for (const { employee, row } of prepared) {
    const updateValues = {
      regularMinutes: row.regularMinutes,
      overtimeMinutes: row.overtimeMinutes,
      attendanceStatus: row.attendanceStatus ?? "present",
      note: row.note?.trim() || null,
      source: row.source,
      updatedBy: actor.userId,
      updatedAt: new Date(),
    } as const;
    const [existing] = await db.select({ id: hrTimesheet.id }).from(hrTimesheet).where(and(
      eq(hrTimesheet.employeeId, employee.id),
      eq(hrTimesheet.workDate, row.workDate),
    )).limit(1);
    if (existing) {
      await db.update(hrTimesheet).set(updateValues).where(eq(hrTimesheet.id, existing.id));
      continue;
    }
    try {
      await db.insert(hrTimesheet).values({
        id: prefixedId("hts"),
        employeeId: employee.id,
        workDate: row.workDate,
        regularMinutes: row.regularMinutes,
        overtimeMinutes: row.overtimeMinutes,
        attendanceStatus: row.attendanceStatus ?? "present",
        approvalStatus: "approved",
        note: row.note?.trim() || null,
        source: row.source,
        createdBy: actor.userId,
        updatedBy: actor.userId,
      });
    } catch (error) {
      if (!/duplicate entry|duplicate key|unique constraint failed/i.test(errorChain(error))) throw error;
      const [raced] = await db.select({ id: hrTimesheet.id }).from(hrTimesheet).where(and(
        eq(hrTimesheet.employeeId, employee.id),
        eq(hrTimesheet.workDate, row.workDate),
      )).limit(1);
      if (!raced) throw error;
      await db.update(hrTimesheet).set(updateValues).where(eq(hrTimesheet.id, raced.id));
    }
  }
  return { imported: rows.length, employees: employeeByCode.size };
}

export async function listTimesheets(input: { from: string; to: string; employeeId?: string }) {
  if (!isValidIsoDate(input.from) || !isValidIsoDate(input.to) || input.from > input.to) errors.badRequest("Timesheet filter must use valid dates and an end date on or after the start date.");
  const filters = [gte(hrTimesheet.workDate, input.from), lte(hrTimesheet.workDate, input.to)];
  if (input.employeeId) filters.push(eq(hrTimesheet.employeeId, input.employeeId));
  return db.select({
    id: hrTimesheet.id,
    employeeId: hrTimesheet.employeeId,
    employeeCode: hrEmployee.employeeCode,
    fullName: hrEmployee.fullName,
    workDate: hrTimesheet.workDate,
    regularMinutes: hrTimesheet.regularMinutes,
    overtimeMinutes: hrTimesheet.overtimeMinutes,
    attendanceStatus: hrTimesheet.attendanceStatus,
    note: hrTimesheet.note,
    source: hrTimesheet.source,
  }).from(hrTimesheet).innerJoin(hrEmployee, eq(hrEmployee.id, hrTimesheet.employeeId)).where(and(...filters)).orderBy(asc(hrTimesheet.workDate), asc(hrEmployee.employeeCode));
}

export async function timesheetTotals(employeeId: string, from: string, to: string) {
  const rows = await db.select({ workDate: hrTimesheet.workDate, regularMinutes: hrTimesheet.regularMinutes, overtimeMinutes: hrTimesheet.overtimeMinutes, overtimeEligible: hrTimesheet.overtimeEligible }).from(hrTimesheet).where(and(
    eq(hrTimesheet.employeeId, employeeId),
    gte(hrTimesheet.workDate, from),
    lte(hrTimesheet.workDate, to),
    eq(hrTimesheet.approvalStatus, "approved"),
  ));
  const weekly = new Map<string, number>();
  let regularMinutes = 0;
  let overtimeMinutes = 0;
  for (const row of rows) {
    regularMinutes += row.regularMinutes;
    if (row.overtimeEligible) overtimeMinutes += row.overtimeMinutes;
    const date = new Date(`${row.workDate}T00:00:00Z`);
    const weekday = (date.getUTCDay() + 6) % 7;
    date.setUTCDate(date.getUTCDate() - weekday);
    const weekStart = date.toISOString().slice(0, 10);
    weekly.set(weekStart, (weekly.get(weekStart) ?? 0) + (row.overtimeEligible ? row.overtimeMinutes : 0));
  }
  return { regularMinutes, overtimeMinutes, overtimeMinutesByWeek: [...weekly.values()] };
}
