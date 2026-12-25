import type { Role } from "./session";

/**
 * Which portal a role lands in, and what it may see in the nav.
 *
 * This is UI shaping, NOT security. Every route is enforced server-side by the
 * role gates in api/middleware/pipeline.ts and by row-level scoping in each
 * module service (§5). Hiding a link here never grants or protects anything.
 */

export type Portal = "ops" | "merchant" | "finance" | "admin" | "field" | "hr";

export interface NavItem {
  label: string;
  to: string;
  /** Marked in the nav as belonging to a later milestone. */
  milestone?: number;
}

export interface PortalConfig {
  portal: Portal;
  name: string;
  /** The dark ops board is the one dark surface (design.md). */
  home: string;
  nav: NavItem[];
}

const OPS: PortalConfig = {
  portal: "ops",
  name: "Operations",
  home: "/ops/board",
  nav: [
    { label: "Live board", to: "/ops/board" },
    { label: "Parcels", to: "/ops/parcels" },
    { label: "Book a parcel", to: "/ops/book" },
    { label: "Customer counter booking", to: "/ops/freight-counter" },
    { label: "COD collections", to: "/ops/cod" },
    { label: "Rider Settlement", to: "/ops/rider-settlement" },
    { label: "Expense management", to: "/ops/expenses" },
    { label: "Pickup manifests", to: "/ops/manifests" },
    { label: "Hub receipt", to: "/ops/hub-receipt" },
    // §8 NDR/SLA queue + the RTO register. Ops-and-admin: closing an NDR and
    // starting a return by hand are opsProc routes.
    { label: "NDR & returns", to: "/ops/ndr" },
    { label: "Serviceability", to: "/ops/serviceability" },
    { label: "Merchants", to: "/ops/merchants" },
    // §7's ops exception queue for the offline engine. Ops-and-admin only —
    // deliberately NOT in TRANSPORT_NAV below, because sync.conflict* are
    // opsProc routes and a transport clerk is refused them server-side.
    { label: "Sync conflicts", to: "/ops/sync-conflicts" },
    { label: "Attendance management", to: "/ops/attendance" },
    { label: "My Attendance", to: "/field/attendance" },
    { label: "My Leave", to: "/field/leave" },
    { label: "Daily delivery summary", to: "/ops/reports/delivery-summary" },
    { label: "Delivery SMS templates", to: "/ops/reports/delivery-sms-templates" },
  ],
};

const REGIONAL: PortalConfig = {
  portal: "ops",
  name: "Regional Management",
  home: "/ops/board",
  nav: [
    { label: "Region Management", to: "/admin/regions" },
    { label: "Daily delivery summary", to: "/ops/reports/delivery-summary" },
    { label: "Rider performance", to: "/ops/reports/performance" },
    { label: "Rider COD report", to: "/ops/reports/cod" },
  ],
};

/**
 * Transport screens (§6, §7). Separated from the ops nav above because they are
 * also the whole of a transport clerk's web sidebar — the server's transport
 * gate (api/middleware/pipeline.ts) already admits transport, ops and admin to
 * exactly these routes.
 */
const TRANSPORT_NAV: NavItem[] = [
  { label: "Bagging", to: "/ops/bagging" },
  { label: "Transit", to: "/ops/linehaul" },
  { label: "Inbound bags", to: "/ops/inbound" },
  { label: "Transfer package", to: "/ops/transfer" },
  { label: "Scan log", to: "/ops/scan-log" },
  { label: "Exceptions", to: "/ops/exceptions" },
  // Building, ordering and dispatching a van is transportProc (transport, ops,
  // admin); closing it is opsProc, so the page hides Close from transport.
  { label: "Runsheets", to: "/ops/runsheets" },
];

const TRANSPORT_PATHS = TRANSPORT_NAV.map((item) => item.to);

const HUB_MANAGER_HIDDEN_PATHS = [
  "/ops/sync-conflicts",
  "/ops/reports/delivery-sms-templates",
];

const REPORTS_NAV: NavItem[] = [
  { label: "Daily reports", to: "/ops/reports/daily" },
  { label: "Parcel status & aging", to: "/ops/reports/parcels" },
  { label: "Delivery & failed attempts", to: "/ops/reports/delivery" },
  { label: "Daily delivery summary", to: "/ops/reports/delivery-summary" },
  { label: "Rider performance & stars", to: "/ops/reports/performance" },
  { label: "Hub & bag movement", to: "/ops/reports/movement" },
  { label: "COD reconciliation", to: "/ops/reports/cod" },
  { label: "Merchant enrollment commissions", to: "/ops/reports/merchant-commissions" },
  { label: "Merchants list", to: "/ops/reports/merchants" },
  { label: "Rider GPS routes", to: "/ops/reports/rider-routes" },
  { label: "Vehicle running chart", to: "/ops/reports/vehicle-running" },
];

const ADMIN: PortalConfig = {
  portal: "admin",
  name: "Administration",
  // The company dashboard is restricted to ultimate administrators. Regular
  // admins land on the first administration screen they are allowed to visit.
  home: "/admin/users",
  nav: [
    { label: "Users", to: "/admin/users" },
    { label: "Merchant users", to: "/admin/merchant-users" },
    { label: "Branch Management", to: "/admin/branches" },
    { label: "Region Management", to: "/admin/regions" },
    { label: "Rate cards", to: "/admin/rate-cards" },
    { label: "Tracking Number & Label Management", to: "/admin/awb-batches" },
    { label: "SMS Platform", to: "/admin/sms-platform" },
  ],
};

const ULTIMATE_ADMIN: PortalConfig = {
  portal: "admin",
  name: "Super Administration",
  home: "/admin/dashboard",
  nav: [
    { label: "Company dashboard", to: "/admin/dashboard" },
    { label: "Users", to: "/admin/users" },
    { label: "Merchant users", to: "/admin/merchant-users" },
    { label: "Branch Management", to: "/admin/branches" },
    { label: "Region Management", to: "/admin/regions" },
    { label: "Zones", to: "/admin/zones" },
    { label: "Rate cards", to: "/admin/rate-cards" },
    { label: "Tracking Number & Label Management", to: "/admin/awb-batches" },
    { label: "Settings", to: "/admin/settings" },
    { label: "Templates", to: "/admin/templates" },
    { label: "SMS Platform", to: "/admin/sms-platform" },
  ],
};

const NOS_CONSOLE_NAV: NavItem[] = [
  { label: "Audit log", to: "/admin/audit" },
  { label: "System monitor", to: "/admin/monitor" },
  { label: "Backup Database", to: "/admin/database" },
  { label: "Manual Status Change", to: "/admin/manual-status" },
];

/**
 * Admin screens ops may READ (the server refuses ops writes on all of them).
 * The audit log and the job monitor are adminProc reads, so ops never sees
 * them — keep this list and ADMIN_ONLY_PATHS in step with the server gates.
 */
const ADMIN_ONLY_PATHS = [
  "/admin/dashboard",
  "/admin/zones",
  "/admin/settings",
  "/admin/templates",
  "/admin/audit",
  "/admin/monitor",
  "/admin/database",
  "/admin/manual-status",
];

/** The whole-company view — adminProc server-side, so admin's sidebar only. */
const OVERVIEW_NAV: NavItem[] = [{ label: "Company dashboard", to: "/admin/dashboard" }];

const FINANCE: PortalConfig = {
  portal: "finance",
  name: "Finance",
  home: "/finance",
  nav: [
    { label: "Overview", to: "/finance" },
    { label: "COD ledger", to: "/finance/cod" },
    { label: "Remittances", to: "/finance/remittances" },
    { label: "Invoices", to: "/finance/invoices" },
    { label: "Customer freight", to: "/finance/freight" },
    { label: "Disputes", to: "/finance/disputes" },
    { label: "Payroll approvals", to: "/finance/payroll-approvals" },
    { label: "Rider performance", to: "/ops/reports/performance" },
    { label: "Rider COD report", to: "/ops/reports/cod" },
    { label: "Rider GPS routes", to: "/ops/reports/rider-routes" },
    { label: "Vehicle running chart", to: "/ops/reports/vehicle-running" },
    { label: "Daily reports", to: "/ops/reports/daily" },
  ],
};

const HR: PortalConfig = {
  portal: "hr",
  name: "HR & Payroll",
  home: "/hr/dashboard",
  nav: [
    { label: "Dashboard", to: "/hr/dashboard" },
    { label: "Attendance management", to: "/hr/attendance" },
    { label: "Employees", to: "/hr/employees" },
    { label: "Salary operations", to: "/hr/payroll" },
    { label: "Payslips", to: "/hr/payslips" },
    { label: "Salary packages", to: "/hr/packages" },
    { label: "Leave", to: "/hr/leave" },
    { label: "Calendar & payout", to: "/hr/calendar" },
    { label: "Timesheets", to: "/hr/timesheets" },
    { label: "Approvals", to: "/hr/approvals" },
    { label: "Terminations", to: "/hr/terminations" },
    { label: "Rider performance", to: "/ops/reports/performance" },
    { label: "Rider COD report", to: "/ops/reports/cod" },
    { label: "Rider GPS routes", to: "/ops/reports/rider-routes" },
    { label: "Vehicle running chart", to: "/ops/reports/vehicle-running" },
    { label: "Daily reports", to: "/ops/reports/daily" },
  ],
};

const HR_SMS_NAV: NavItem[] = [{ label: "SMS Platform", to: "/admin/sms-platform" }];

const MERCHANT: PortalConfig = {
  portal: "merchant",
  name: "Merchant",
  home: "/merchant",
  nav: [
    { label: "Dashboard", to: "/merchant" },
    { label: "Book parcels", to: "/merchant/book" },
    { label: "Pickups", to: "/merchant/pickups" },
    { label: "Shipments", to: "/merchant/parcels" },
    { label: "Tracking", to: "/merchant/tracking" },
    { label: "NDR & returns", to: "/merchant/ndr" },
    { label: "COD & payments", to: "/merchant/finance" },
    { label: "Statement", to: "/merchant/statement" },
    { label: "Disputes & claims", to: "/merchant/disputes" },
    { label: "Account", to: "/merchant/account" },
  ],
};

const FIELD: PortalConfig = {
  portal: "field",
  name: "Field staff",
  home: "/field",
  nav: [{ label: "Use the mobile app", to: "/field" }, { label: "My Attendance", to: "/field/attendance" }, { label: "Rider COD report", to: "/ops/reports/cod" }, { label: "Merchants list", to: "/ops/reports/merchants" }],
};

export function portalFor(role: Role): PortalConfig {
  switch (role) {
    case "ops":
      return OPS;
    case "admin":
      return ADMIN;
    case "super_admin":
    case "nos_admin":
      return ULTIMATE_ADMIN;
    case "gom":
      return ADMIN;
    case "finance":
      return FINANCE;
    case "hr":
      return HR;
    case "regional_manager":
      return REGIONAL;
    case "merchant":
      return MERCHANT;
    case "rider":
    case "transport":
      return FIELD;
  }
}

/**
 * Admins run operations too, so their sidebar carries both portals. Ops staff
 * get a read-only look at the admin lists (the server refuses their writes).
 */
export function navFor(role: Role): { title: string; items: NavItem[] }[] {
  if (role === "super_admin" || role === "nos_admin") {
    return [
      { title: "Overview", items: OVERVIEW_NAV },
      { title: "Operations", items: OPS.nav },
      { title: "Transport", items: TRANSPORT_NAV },
      { title: "Administration", items: ULTIMATE_ADMIN.nav },
      { title: "NOS Console", items: NOS_CONSOLE_NAV },
      { title: "HR & Payroll", items: HR.nav },
      { title: "Finance", items: FINANCE.nav },
      { title: "Reports", items: REPORTS_NAV },
    ];
  }
  if (role === "gom") {
    return [
      { title: "Overview", items: OVERVIEW_NAV },
      { title: "Operations", items: OPS.nav },
      { title: "Transport", items: TRANSPORT_NAV },
      { title: "Administration", items: ADMIN.nav },
      { title: "Reports", items: REPORTS_NAV },
    ];
  }
  if (role === "admin") {
    return [
      { title: "Operations", items: OPS.nav },
      { title: "Transport", items: TRANSPORT_NAV },
      { title: "Administration", items: ADMIN.nav },
      { title: "Finance", items: FINANCE.nav },
      { title: "Reports", items: REPORTS_NAV },
    ];
  }
  if (role === "ops" || role === "regional_manager")
    return [
      { title: "Operations", items: OPS.nav.filter((item) => !HUB_MANAGER_HIDDEN_PATHS.includes(item.to)) },
      { title: "Transport", items: TRANSPORT_NAV },
      { title: "Reports", items: REPORTS_NAV },
    ];
  if (role === "transport") {
    // A transport clerk's real tool is the mobile app; the web sidebar gives
    // them the desk-side view of the same custody screens.
    return [
      { title: "Transport", items: TRANSPORT_NAV },
      { title: "Field staff", items: FIELD.nav },
    ];
  }
  if (role === "hr") return [{ title: "HR & Payroll", items: HR.nav }, { title: "Administration", items: HR_SMS_NAV }];
  const config = portalFor(role);
  return [{ title: config.name, items: config.nav }];
}

export const ROLE_LABEL: Record<Role, string> = {
  rider: "Rider",
  transport: "Transport",
  ops: "Hub Manager",
  finance: "Accountant",
  admin: "Administrator",
  super_admin: "Super Admin",
  nos_admin: "NOS Admin",
  gom: "General Operation Manager",
  merchant: "Merchant",
  hr: "HR",
  regional_manager: "Regional Manager (RM)",
};

/** Roles that may reach a given path prefix in the UI. */
export function mayVisit(role: Role, path: string): boolean {
  if (role === "super_admin" || role === "nos_admin") return true;
  if (path.startsWith("/ops")) {
    if (role === "ops" && HUB_MANAGER_HIDDEN_PATHS.some((hiddenPath) => path.startsWith(hiddenPath))) return false;
    if (
      path.startsWith("/ops/reports/performance") ||
      path.startsWith("/ops/reports/delivery-summary") ||
      path.startsWith("/ops/reports/merchant-commissions") ||
      path.startsWith("/ops/reports/rider-routes") ||
      path.startsWith("/ops/reports/vehicle-running") ||
      path.startsWith("/ops/reports/merchants") ||
      path.startsWith("/ops/reports/cod") ||
      path.startsWith("/ops/reports/daily")
    )
      return ["ops", "regional_manager", "admin", "gom", "hr", "finance", "rider", "transport"].includes(role);
    if (role === "ops" || role === "regional_manager" || role === "admin" || role === "gom") return true;
    // Transport staff reach the custody screens only, matching the server gate.
    return role === "transport" && TRANSPORT_PATHS.some((prefix) => path.startsWith(prefix));
  }
  if (path.startsWith("/admin")) {
    if (role === "admin") return !ADMIN_ONLY_PATHS.some((prefix) => path.startsWith(prefix));
    if (role === "gom") return !ADMIN_ONLY_PATHS.some((prefix) => path.startsWith(prefix));
    if (role === "hr") return path === "/admin/sms-platform";
    if (role === "regional_manager") return path === "/admin/regions";
    return false;
  }
  if (path.startsWith("/finance")) return role === "finance" || role === "admin";
  if (path.startsWith("/hr")) {
    return (
      role === "hr" ||
      (role === "finance" && (path.startsWith("/hr/payroll") || path.startsWith("/hr/payslips")))
    );
  }
  if (path.startsWith("/merchant")) return role === "merchant";
  if (path.startsWith("/field/attendance")) return ["rider", "transport", "regional_manager", "ops", "admin", "gom", "super_admin", "nos_admin"].includes(role);
  if (path.startsWith("/field")) return ["rider", "transport", "regional_manager", "ops", "gom"].includes(role);
  return true;
}

/** Every role a user holds, oldest sessions fall back to [role]. */
export function rolesOfUser(user: { role: Role; roles?: Role[] }): Role[] {
  // Keep the primary role even when an older/stale session has an incomplete
  // secondary-role array. This is important for department logins: HR must
  // retain HR + Payroll, and HR + Admin must retain Administration too.
  return [...new Set([user.role, ...(user.roles ?? [])])];
}

/** The Demo Admin identity and NOS Admin role are the only NOS Console principals. */
export function mayUseNosConsole(user: { id: string; role: Role; roles?: Role[] }): boolean {
  return user.id === "usr_demo_admin" || rolesOfUser(user).includes("nos_admin");
}

/** Priority order for choosing a multi-role user's home portal. */
const PORTAL_PRIORITY: Role[] = [
  "super_admin",
  "nos_admin",
  "admin",
  "finance",
  "hr",
  "regional_manager",
  "ops",
  "merchant",
  "transport",
  "rider",
];

/** Home portal for a role set: the highest-privilege portal the user holds. */
export function portalForRoles(roles: readonly Role[]): PortalConfig {
  const primary = PORTAL_PRIORITY.find((r) => roles.includes(r)) ?? roles[0]!;
  return portalFor(primary);
}

/** May ANY of the user's roles reach this path? */
export function mayVisitAny(roles: readonly Role[], path: string): boolean {
  return roles.some((r) => mayVisit(r, path));
}

/**
 * The sidebar for a role set: each role's groups, merged by title with
 * duplicate items dropped. Highest-privilege portal first.
 */
export function navForRoles(roles: readonly Role[]): { title: string; items: NavItem[] }[] {
  const ordered = [...roles].sort(
    (a, b) => PORTAL_PRIORITY.indexOf(a) - PORTAL_PRIORITY.indexOf(b),
  );
  const byTitle = new Map<string, NavItem[]>();
  for (const role of ordered) {
    for (const group of navFor(role)) {
      const items = byTitle.get(group.title) ?? [];
      for (const item of group.items) {
        if (!items.some((i) => i.to === item.to)) items.push(item);
      }
      byTitle.set(group.title, items);
    }
  }
  return [...byTitle.entries()].map(([title, items]) => ({ title, items }));
}
