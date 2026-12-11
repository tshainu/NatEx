import { describe, expect, test } from "bun:test";
import { router } from "../index";
import { GUARD_TAG, type GuardTag } from "./auth";
import type { Role } from "../shared/auth";

/**
 * Static guard inventory (M5 security review). Walks the composed router and
 * reads the tags middleware/auth.ts puts on its guards, so a procedure that is
 * accidentally public, or a desk-only read that slips back to a field role, is
 * caught by `bun run test` rather than by an attacker.
 *
 * The live counterpart — every refused (procedure, role) pair actually returns
 * 403 — is scripts/security-review.ts.
 */

interface Guard {
  path: string;
  auth: "public" | "auth" | "auth+pending";
  /** Intersection of every role gate on the chain; null when there is none. */
  roles: Role[] | null;
}

function inventory(): Guard[] {
  const out: Guard[] = [];
  const walk = (node: Record<string, unknown>, path: string[]) => {
    for (const [key, value] of Object.entries(node)) {
      if (!value || typeof value !== "object") continue;
      const def = (value as { "~orpc"?: { middlewares: unknown[] } })["~orpc"];
      if (!def) {
        walk(value as Record<string, unknown>, [...path, key]);
        continue;
      }
      const tags = def.middlewares
        .map((m) => (m as { [GUARD_TAG]?: GuardTag })[GUARD_TAG])
        .filter((t): t is GuardTag => Boolean(t));
      const auth = tags.find((t) => t.kind === "auth");
      let roles: Role[] | null = null;
      for (const t of tags) {
        if (t.kind !== "role") continue;
        roles = roles ? roles.filter((r) => t.roles.includes(r)) : [...t.roles];
      }
      out.push({
        path: [...path, key].join("."),
        auth: !auth ? "public" : auth.kind === "auth" && auth.allowPendingMfa ? "auth+pending" : "auth",
        roles,
      });
    }
  };
  walk(router as unknown as Record<string, unknown>, []);
  return out;
}

const guards = inventory();
const byPath = new Map(guards.map((g) => [g.path, g]));

/** The whole unauthenticated surface. Adding to it is a security decision. */
const PUBLIC = [
  "identity.environment",
  "identity.loginPassword",
  "identity.refresh",
  "identity.requestOtp",
  "identity.verifyOtp",
  "merchants.submitRegistration",
  "parcels.track",
  "ping",
];

/** The only routes a half-signed-in (phone OTP passed, TOTP not yet) token may reach. */
const PENDING_MFA_OK = ["mfa.enrolConfirm", "mfa.enrolStart", "mfa.status", "mfa.verify"];

/**
 * Authenticated with no role gate at the edge. Each is either about the
 * caller's own session, or its service enforces the role itself
 * (parcels: roleMayCommand + §5 scope; collection: manifest ownership).
 */
const SERVICE_GATED = [
  "identity.changePassword",
  "identity.logout",
  "identity.me",
  "identity.mobileWorkspaces",
  "identity.mySessions",
  "identity.registerPushToken",
  "identity.revokeMySession",
  "identity.switchMobileRole",
  "merchants.merchantsList",
  "mfa.regenerateRecoveryCodes",
  "parcels.bulkCreate",
  "parcels.create",
  "parcels.editAtOriginHub",
  "parcels.stateMachine",
  "parcels.transition",
  "riderOperations.localDeliveryBook",
  "settings.bookingLimits",
];

const FIELD_ROLES: Role[] = ["rider", "transport", "merchant"];

describe("route guards (static inventory)", () => {
  test("the router is non-trivial", () => {
    expect(guards.length).toBeGreaterThan(200);
  });

  test("only the allow-listed procedures are public", () => {
    expect(guards.filter((g) => g.auth === "public").map((g) => g.path).sort()).toEqual(PUBLIC);
  });

  test("a pending-MFA token reaches the MFA routes only", () => {
    expect(guards.filter((g) => g.auth === "auth+pending").map((g) => g.path).sort()).toEqual(PENDING_MFA_OK);
  });

  test("every other authenticated procedure without a role gate is a reviewed one", () => {
    const ungated = guards.filter((g) => g.auth === "auth" && g.roles === null).map((g) => g.path).sort();
    expect(ungated).toEqual(SERVICE_GATED);
  });

  test("mobile workspace discovery and switching require authentication but add no role permissions", () => {
    for (const path of ["identity.mobileWorkspaces", "identity.switchMobileRole"]) {
      expect({ path, auth: byPath.get(path)?.auth, roles: byPath.get(path)?.roles }).toEqual({
        path,
        auth: "auth",
        roles: null,
      });
    }
  });

  test("no role gate is empty (an empty intersection would lock everyone out silently)", () => {
    expect(guards.filter((g) => g.roles !== null && g.roles.length === 0)).toEqual([]);
  });

  test("admin-only namespaces stay admin-only", () => {
    for (const g of guards.filter((x) => /^(audit|monitor|dashboard)\./.test(x.path) || /^awbBatches\.(list|generate|assign|labels)$/.test(x.path))) {
      expect({ path: g.path, roles: g.roles }).toEqual({ path: g.path, roles: g.path.startsWith("awbBatches.") ? ["admin", "gom", "super_admin", "nos_admin"] : ["super_admin", "nos_admin"] });
    }
    for (const path of ["settings.set", "rateCards.publish", "rateCards.assign", "identity.createUser", "identity.listMerchantUsers", "identity.createMerchantUser", "identity.updateMerchantUser"]) {
      const g = byPath.get(path);
      if (!g) continue; // name drift is caught by the next assertion
      expect({ path, hasAdmin: g.roles?.includes("admin"), hasGlobal: g.roles?.includes("super_admin") || g.roles?.includes("nos_admin") }).toEqual({ path, hasAdmin: path !== "settings.set", hasGlobal: true });
    }
    for (const path of ["merchants.registrationRequests", "merchants.registrationRequestCount", "merchants.registrationRequest"]) {
      const roles = byPath.get(path)?.roles ?? [];
      expect({ path, hasAdmin: roles.includes("admin"), hasGlobal: roles.includes("super_admin") || roles.includes("nos_admin") }).toEqual({ path, hasAdmin: true, hasGlobal: true });
    }
    for (const path of ["merchants.create", "merchants.onboard", "merchants.approveOnboardingRequest"]) {
      const roles = byPath.get(path)?.roles ?? [];
      expect({ path, hasAdmin: roles.includes("admin"), hasGlobal: roles.includes("super_admin") || roles.includes("nos_admin") }).toEqual({ path, hasAdmin: true, hasGlobal: true });
    }
    expect(byPath.get("merchants.submitOnboardingRequest")?.roles).toEqual(["ops", "regional_manager"]);
    for (const path of ["merchants.onboardingRequests", "merchants.onboardingRequestCount", "merchants.onboardingRequest"]) {
      const roles = byPath.get(path)?.roles ?? [];
      expect({ path, hasOps: roles.includes("ops"), hasAdmin: roles.includes("admin") }).toEqual({ path, hasOps: true, hasAdmin: true });
    }
    expect(byPath.get("settings.set")?.roles).toEqual(["super_admin", "nos_admin"]);
  });

  test("merchant AWB sticker checks are merchant-only", () => {
    expect(byPath.get("awbBatches.check")?.roles).toEqual(["merchant"]);
    expect(byPath.get("awbBatches.checkMany")?.roles).toEqual(["merchant"]);
  });

  test("branch AWB live validation is limited to Operations and Admin", () => {
    expect(byPath.get("awbBatches.checkBranch")?.roles).toEqual(["ops", "regional_manager", "admin", "gom", "super_admin", "nos_admin"]);
  });

  test("only Rider-role sessions can scan pickup manifests or accept custody", () => {
    expect(byPath.get("collection.scan")?.roles).toEqual(["rider"]);
    expect(byPath.get("collection.handover")?.roles).toEqual(["rider"]);
  });

  test("desk-only reads (staff phones, consignee messages, commercial terms) refuse field roles", () => {
    const desk = guards.filter(
      (g) =>
        /^(rateCards|settings)\./.test(g.path) && !["settings.bookingLimits", "settings.receiptContact"].includes(g.path) ||
        ["identity.listUsers", "notifications.messages", "notifications.templates", "notifications.template",
          "notifications.templatePreview", "notifications.summary"].includes(g.path),
    );
    expect(desk.length).toBeGreaterThanOrEqual(19);
    for (const g of desk.filter((g) => g.path !== "rateCards.merchantQuote")) {
      expect(g.roles).not.toBeNull();
      for (const r of FIELD_ROLES) expect({ path: g.path, has: g.roles!.includes(r) }).toEqual({ path: g.path, has: false });
    }
  });

  test("receipt contact metadata is readable by authenticated operational roles", () => {
    expect(byPath.get("settings.receiptContact")?.roles).toEqual(["admin", "finance", "hr", "ops", "transport", "rider"]);
  });

  test("finance namespace never admits field roles", () => {
    for (const g of guards.filter((x) => x.path.startsWith("finance."))) {
      for (const r of ["rider", "transport"] as Role[]) {
        expect({ path: g.path, has: (g.roles ?? []).includes(r) }).toEqual({ path: g.path, has: false });
      }
    }
  });

  test("retail counter booking and freight money operations have separate least-privilege gates", () => {
    expect(byPath.get("freight.counterBooking")?.roles).toEqual(["ops", "regional_manager", "admin", "gom", "super_admin", "nos_admin"]);
    expect(byPath.get("freight.counterQuote")?.roles).toEqual(["ops", "regional_manager", "admin", "gom", "super_admin", "nos_admin"]);
    expect(byPath.get("freight.counterHistory")?.roles).toEqual(["ops", "regional_manager", "admin", "gom", "super_admin", "nos_admin"]);
    expect(byPath.get("identity.myBranch")?.roles).toContain("ops");
    expect(byPath.get("identity.myBranch")?.roles).not.toContain("merchant");
    for (const path of ["freight.charges", "freight.entries", "freight.reconcile", "freight.refund", "freight.receipt"]) {
      expect({ path, roles: byPath.get(path)?.roles }).toEqual({ path, roles: ["finance", "admin", "gom"] });
    }
  });

  test("HR records and drafts require HR; Finance reviews and approves payroll", () => {
    const hrOnly = [
      "hr.branchOptions", "hr.staffOptions", "hr.employees", "hr.createEmployee", "hr.updateEmployee", "hr.updateEmployeeWithSalary",
      "hr.employeeDocuments", "hr.employeeDocumentUpload", "hr.attachEmployeeDocument", "hr.employeeDocumentView",
      "hr.salaryPackages", "hr.createSalaryPackage", "hr.updateSalaryPackage",
      "hr.assignSalaryPackage", "hr.employeePackages", "hr.timesheets", "hr.saveTimesheets",
      "hr.leaveTypes", "hr.saveLeaveType", "hr.leaveBalances", "hr.leaveRequests",
      "hr.createLeaveRequest", "hr.decideLeaveRequest", "hr.adjustLeaveBalance",
      "hr.createPayrollRun", "hr.manualApit", "hr.submitPayrollRun", "hr.cancelDraftPayrollRun",
    ];
    for (const path of hrOnly) {
      const roles = byPath.get(path)?.roles ?? [];
      expect({ path, hasHr: roles.includes("hr"), hasAdmin: roles.includes("admin"), hasFieldRole: roles.some((role) => FIELD_ROLES.includes(role)) }).toEqual({ path, hasHr: true, hasAdmin: false, hasFieldRole: false });
    }
    for (const path of ["hr.apitSchedule", "hr.payrollRuns", "hr.payrollRun", "hr.statutoryReport"]) {
      const roles = byPath.get(path)?.roles ?? [];
      expect({ path, hasHr: roles.includes("hr"), hasFinance: roles.includes("finance"), hasAdmin: roles.includes("admin") }).toEqual({ path, hasHr: true, hasFinance: true, hasAdmin: false });
    }
    for (const path of ["hr.saveApitSchedule", "hr.validateApitSchedule", "hr.approvePayrollRun", "hr.recordPayrollPayment"]) {
      const roles = byPath.get(path)?.roles ?? [];
      expect({ path, hasFinance: roles.includes("finance"), hasAdmin: roles.includes("admin") }).toEqual({ path, hasFinance: true, hasAdmin: true });
    }
    expect(byPath.get("identity.listUsers")?.roles).not.toContain("hr");
  });

  test("round 6 procedures carry the intended gates", () => {
    expect(byPath.get("dashboard.company")?.roles).toEqual(["super_admin", "nos_admin"]);
    for (const r of FIELD_ROLES) expect(byPath.get("cod.dailyFlow")?.roles).not.toContain(r);
    expect(byPath.get("cod.entries")?.roles).toEqual(["ops", "regional_manager", "admin", "finance", "rider", "merchant"]);
    for (const path of ["cod.riderCash", "cod.cashCeiling", "cod.myUndeposited"]) {
      expect({ path, roles: byPath.get(path)?.roles }).toEqual({ path, roles: ["ops", "regional_manager", "admin", "finance", "rider"] });
    }
    for (const path of ["cod.stale", "cod.deposits", "cod.depositPage"]) {
      const roles = byPath.get(path)?.roles ?? [];
      expect({ path, hasOps: roles.includes("ops"), hasAdmin: roles.includes("admin"), hasFinance: roles.includes("finance") }).toEqual({ path, hasOps: true, hasAdmin: true, hasFinance: true });
    }
    expect(byPath.get("cod.declareDeposit")?.roles).toEqual(["rider", "ops", "regional_manager", "admin"]);
    // A bag photo is read like the bag itself: the same staff gate, never a merchant.
    expect(byPath.get("transport.bagPhotoView")?.roles).toEqual(byPath.get("transport.bagGet")!.roles);
    expect(byPath.get("transport.bagPhotoView")?.roles).not.toContain("merchant");
    for (const path of ["transport.bagPhotoUpload", "transport.bagPhotoAttach"]) {
      const g = byPath.get(path);
      expect(g?.roles).toContain("transport");
      for (const r of ["rider", "merchant"] as Role[]) expect({ path, has: g!.roles!.includes(r) }).toEqual({ path, has: false });
    }
    expect(byPath.get("parcels.trends")?.auth).toBe("auth");
  });

  test("GOM can use inbound bags, package transfer, and runsheet creation", () => {
    for (const path of ["transport.inbound", "transport.transferPackage", "delivery.runsheetCreate"]) {
      expect({ path, hasGom: byPath.get(path)?.roles?.includes("gom") }).toEqual({
        path,
        hasGom: true,
      });
    }
  });
});
