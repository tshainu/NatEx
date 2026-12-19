import { describe, expect, test } from "bun:test";
import { mayUseNosConsole, mayVisit, navFor, navForRoles, rolesOfUser } from "./permissions";
import type { Role } from "./session";

function groupTitles(roles: readonly Role[]): string[] {
  return navForRoles(roles).map((group) => group.title);
}

function paths(roles: readonly Role[]): string[] {
  return navForRoles(roles).flatMap((group) => group.items.map((item) => item.to));
}

function titlesForSelectedRole(role: Role): string[] {
  return navFor(role).map((group) => group.title);
}

describe("department navigation", () => {
  test("the selected HR role does not inherit secondary department menus", () => {
    expect(titlesForSelectedRole("hr")).toEqual(["HR & Payroll", "Administration"]);
    expect(titlesForSelectedRole("hr")).not.toContain("Operations");
    expect(titlesForSelectedRole("hr")).not.toContain("Transport");
    expect(paths(["hr"])).toContain("/admin/sms-platform");
    expect(paths(["hr"])).not.toContain("/admin/users");
  });

  test("HR users receive one HR & Payroll menu", () => {
    expect(groupTitles(["hr"])).toEqual(["HR & Payroll", "Administration"]);
    expect(paths(["hr"])).toContain("/hr/dashboard");
    expect(paths(["hr"])).toContain("/hr/payroll");
    expect(paths(["hr"])).not.toContain("/admin/users");
    expect(mayVisit("hr", "/admin/sms-platform")).toBe(true);
    expect(mayVisit("hr", "/admin/users")).toBe(false);
  });

  test("HR plus Administration receives all three department menus", () => {
    expect(groupTitles(["hr", "admin"])).toEqual([
      "Operations",
      "Transport",
      "Administration",
      "Finance",
      "Reports",
      "HR & Payroll",
    ]);
    expect(paths(["hr", "admin"])).toContain("/admin/users");
    expect(paths(["hr", "admin"])).toContain("/hr/payroll");
  });

  test("primary role is retained if a stale session omits it from roles", () => {
    expect(rolesOfUser({ role: "admin", roles: ["hr"] })).toEqual(["admin", "hr"]);
    expect(groupTitles(rolesOfUser({ role: "admin", roles: ["hr"] }))).toContain("Administration");
    expect(groupTitles(rolesOfUser({ role: "admin", roles: ["hr"] }))).toContain("HR & Payroll");
  });

  test("ultimate admins can open the operations parcel page", () => {
    expect(mayVisit("super_admin", "/ops/parcels")).toBe(true);
    expect(mayVisit("nos_admin", "/ops/parcels")).toBe(true);
  });

  test("NOS Console is visible only to ultimate administrators", () => {
    expect(groupTitles(["nos_admin"])).toContain("NOS Console");
    expect(paths(["nos_admin"])).toEqual(expect.arrayContaining([
      "/admin/audit",
      "/admin/monitor",
      "/admin/database",
    ]));
    expect(groupTitles(["admin"])).not.toContain("NOS Console");
    expect(mayVisit("nos_admin", "/admin/database")).toBe(true);
    expect(mayVisit("admin", "/admin/database")).toBe(false);
  });

  test("NOS Console identity rule admits Demo Admin and NOS Admin only", () => {
    expect(mayUseNosConsole({ id: "usr_demo_admin", role: "super_admin" })).toBe(true);
    expect(mayUseNosConsole({ id: "usr_other_super_admin", role: "super_admin" })).toBe(false);
    expect(mayUseNosConsole({ id: "usr_nos_admin", role: "nos_admin" })).toBe(true);
    expect(mayUseNosConsole({ id: "usr_regular_admin", role: "admin" })).toBe(false);
  });

  test("GOM sees the inbound, transfer, and runsheet operation screens", () => {
    const gomPaths = paths(["gom"]);
    expect(gomPaths).toEqual(expect.arrayContaining([
      "/ops/inbound",
      "/ops/transfer",
      "/ops/runsheets",
    ]));
    expect(mayVisit("gom", "/ops/inbound")).toBe(true);
    expect(mayVisit("gom", "/ops/transfer")).toBe(true);
    expect(mayVisit("gom", "/ops/runsheets")).toBe(true);
  });

  test("hub managers see delivery summary but not sync conflicts or SMS templates", () => {
    expect(paths(["ops"])).toContain("/ops/reports/delivery-summary");
    expect(paths(["ops"])).not.toContain("/ops/sync-conflicts");
    expect(paths(["ops"])).not.toContain("/ops/reports/delivery-sms-templates");
    expect(mayVisit("ops", "/ops/sync-conflicts")).toBe(false);
    expect(mayVisit("ops", "/ops/reports/delivery-sms-templates")).toBe(false);
  });

  test("Robina's ops/rider account can reach personal attendance without HR administration", () => {
    const robinaRoles: Role[] = ["ops", "rider", "transport"];
    expect(paths(robinaRoles)).toContain("/field/attendance");
    expect(paths(robinaRoles)).toContain("/field/leave");
    expect(mayVisit("ops", "/field/attendance")).toBe(true);
    expect(mayVisit("ops", "/field/leave")).toBe(true);
    expect(mayVisit("rider", "/field/attendance")).toBe(true);
    expect(mayVisit("rider", "/field/leave")).toBe(true);
    expect(mayVisit("ops", "/hr/attendance")).toBe(false);
    expect(mayVisit("rider", "/hr/attendance")).toBe(false);
  });
});
