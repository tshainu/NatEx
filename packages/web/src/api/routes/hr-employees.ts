import { z } from "zod";
import { hrProc, mutate } from "../middleware/pipeline";
import * as hr from "../modules/hr/service";
import * as identity from "../modules/identity/service";
import { errors } from "../shared/errors";
import { isValidIsoDate } from "../modules/hr/validation";

const isoDay = z.string().refine(isValidIsoDate, "Use a real calendar date in YYYY-MM-DD format.");
const employmentType = z.enum(["permanent", "probation", "contract", "temporary", "casual", "intern", "other"]);
const overtimePolicy = z.enum(["none", "shop_office", "natex_standard", "custom"]);

const employeeFields = z.object({
  fullName: z.string().trim().min(2).max(160),
  identityUserId: z.string().trim().min(1).max(100).nullish(),
  nationalId: z.string().trim().max(40).nullish(),
  dateOfBirth: isoDay.nullish(),
  phone: z.string().trim().max(30).nullish(),
  email: z.string().trim().email().max(200).nullish(),
  address: z.string().trim().max(500).nullish(),
  permanentAddress: z.string().trim().max(500).nullish(),
  currentAddress: z.string().trim().max(500).nullish(),
  branchId: z.string().min(1),
  department: z.string().trim().min(2).max(100),
  jobTitle: z.string().trim().min(2).max(120),
  employmentType,
  joinedOn: isoDay,
  epfNumber: z.string().trim().max(50).nullish(),
  tin: z.string().trim().max(50).nullish(),
  primaryEmployment: z.boolean().default(true),
  overtimePolicy: overtimePolicy.default("none"),
  overtimeMultiplierBps: z.number().int().min(0).max(50_000).default(15_000),
  overtimeDivisorMinutes: z.number().int().min(1).max(144_000).default(14_400),
});

const packageItem = z.object({
  label: z.string().trim().min(1).max(120),
  kind: z.enum(["earning", "deduction"]),
  amountCents: z.number().int().positive().max(10_000_000_000),
  epfEligible: z.boolean().default(false),
  etfEligible: z.boolean().default(false),
  apitTaxable: z.boolean().default(false),
  overtimeEligible: z.boolean().default(false),
  proration: z.enum(["full_period", "unpaid_leave_prorated"]).default("full_period"),
});
const packageFields = z.object({
  code: z.string().trim().min(2).max(20),
  name: z.string().trim().min(2).max(120),
  description: z.string().trim().max(500).nullish(),
  payBasis: z.enum(["monthly", "daily", "hourly"]),
  basePayCents: z.number().int().positive().max(10_000_000_000),
  baseEpfEligible: z.boolean().default(true),
  baseEtfEligible: z.boolean().default(true),
  baseApitTaxable: z.boolean().default(true),
  items: z.array(packageItem).max(100).default([]),
});
const salaryAssignment = z.object({
  packageId: z.string().min(1),
  effectiveFrom: isoDay,
});
const employeeUpdateFields = {
  fullName: z.string().trim().min(2).max(160).optional(),
  identityUserId: z.string().trim().min(1).max(100).nullish(),
  nationalId: z.string().trim().max(40).nullish(),
  dateOfBirth: isoDay.nullish(),
  phone: z.string().trim().max(30).nullish(),
  email: z.string().trim().email().max(200).nullish(),
  address: z.string().trim().max(500).nullish(),
  permanentAddress: z.string().trim().max(500).nullish(),
  currentAddress: z.string().trim().max(500).nullish(),
  branchId: z.string().min(1).optional(),
  department: z.string().trim().min(2).max(100).optional(),
  jobTitle: z.string().trim().min(2).max(120).optional(),
  employmentType: employmentType.optional(),
  joinedOn: isoDay.optional(),
  endedOn: isoDay.nullish(),
  status: z.enum(["active", "inactive"]).optional(),
  epfNumber: z.string().trim().max(50).nullish(),
  tin: z.string().trim().max(50).nullish(),
  primaryEmployment: z.boolean().optional(),
  overtimePolicy: overtimePolicy.optional(),
  overtimeMultiplierBps: z.number().int().min(0).max(50_000).optional(),
  overtimeDivisorMinutes: z.number().int().min(1).max(144_000).optional(),
};

async function assertBranch(branchId: string, requireActive = false): Promise<void> {
  const branch = await identity.getBranch(branchId);
  if (!branch) errors.badRequest("Select a valid NatEx branch or hub.");
  if (requireActive && branch.status !== "active") errors.badRequest("Select an active NatEx branch or hub for new employee assignments.");
}

async function assertStaffAccount(identityUserId?: string | null): Promise<void> {
  if (!identityUserId) return;
  const account = await identity.getLinkableOfficialStaffAccount(identityUserId);
  if (!account) errors.badRequest("Select an active official NatEx staff account with a recognized staff role. Merchant portal accounts cannot be linked.");
}

export const branchOptions = hrProc.handler(() => identity.listBranches({ includeInactive: true }));
export const staffOptions = hrProc.handler(() => identity.listOfficialStaffOptions());

export const employees = hrProc
  .input(z.object({ q: z.string().max(100).optional(), status: z.enum(["active", "inactive"]).optional(), limit: z.number().int().min(1).max(5000).default(500) }))
  .handler(({ input }) => hr.listEmployees(input));

export const createEmployee = hrProc.input(employeeFields).handler(async ({ input, context }) => {
  return mutate(context, input, {
    route: "hr.createEmployee",
    entity: "hr_employee",
    entityId: (row) => (row as { id: string }).id,
    action: "hr.employee_created",
  }, async () => {
    await assertBranch(input.branchId, true);
    await assertStaffAccount(input.identityUserId);
    return hr.createEmployee(input, context.principal);
  });
});

export const updateEmployee = hrProc.input(z.object({ employeeId: z.string().min(1), ...employeeUpdateFields })).handler(async ({ input, context }) => {
  const { employeeId, ...patch } = input;
  return mutate(context, input, {
    route: "hr.updateEmployee",
    entity: "hr_employee",
    entityId: () => employeeId,
    action: "hr.employee_updated",
  }, async () => {
    if (input.branchId) {
      const existing = await hr.getEmployee(employeeId);
      await assertBranch(input.branchId, input.branchId !== existing.branchId);
    }
    if (input.identityUserId !== undefined) await assertStaffAccount(input.identityUserId);
    return hr.updateEmployee(employeeId, patch, context.principal);
  });
});

export const updateEmployeeWithSalary = hrProc.input(z.object({
  employeeId: z.string().min(1),
  ...employeeUpdateFields,
  salaryAssignment: salaryAssignment.nullish(),
})).handler(async ({ input, context }) => {
  const { employeeId, salaryAssignment: requestedSalary, ...patch } = input;
  return mutate(context, input, {
    route: "hr.updateEmployeeWithSalary",
    entity: "hr_employee",
    entityId: (row) => (row as { id: string }).id,
    action: "hr.employee_updated",
    auditWrittenByHandler: true,
  }, async () => {
    if (input.branchId) {
      const existing = await hr.getEmployee(employeeId);
      await assertBranch(input.branchId, input.branchId !== existing.branchId);
    }
    if (input.identityUserId !== undefined) await assertStaffAccount(input.identityUserId);
    return hr.updateEmployeeWithSalary(employeeId, patch, requestedSalary, context.principal, context.requestId);
  });
});

export const salaryPackages = hrProc.handler(() => hr.listSalaryPackages());
export const createSalaryPackage = hrProc.input(packageFields).handler(({ input, context }) =>
  mutate(context, input, {
    route: "hr.createSalaryPackage",
    entity: "hr_salary_package",
    entityId: (row) => (row as { id: string }).id,
    action: "hr.salary_package_created",
  }, () => hr.createSalaryPackage(input, context.principal)),
);
export const updateSalaryPackage = hrProc.input(z.object({ packageId: z.string().min(1), ...packageFields.shape })).handler(({ input, context }) => {
  const { packageId, ...fields } = input;
  return mutate(context, input, {
    route: "hr.updateSalaryPackage",
    entity: "hr_salary_package",
    entityId: () => packageId,
    action: "hr.salary_package_updated",
  }, () => hr.updateSalaryPackage(packageId, fields));
});

export const assignSalaryPackage = hrProc.input(z.object({ employeeId: z.string().min(1), packageId: z.string().min(1), effectiveFrom: isoDay })).handler(({ input, context }) =>
  mutate(context, input, {
    route: "hr.assignSalaryPackage",
    entity: "hr_employee_package",
    entityId: (row) => (row as { id: string }).id,
    action: "hr.salary_package_assigned",
  }, () => hr.assignSalaryPackage(input, context.principal)),
);

export const employeePackages = hrProc.input(z.object({ employeeId: z.string().min(1) })).handler(({ input }) => hr.listEmployeePackages(input.employeeId));

export const hrEmployees = {
  branchOptions,
  staffOptions,
  employees,
  createEmployee,
  updateEmployee,
  updateEmployeeWithSalary,
  salaryPackages,
  createSalaryPackage,
  updateSalaryPackage,
  assignSalaryPackage,
  employeePackages,
};
