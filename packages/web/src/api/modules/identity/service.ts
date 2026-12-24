import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, like, or, sql } from "drizzle-orm";
import { db } from "../../database";
import { branch, region, regionBranch, user, userHub, otpChallenge, refreshToken } from "../../database/schema/identity";
import {
  REFRESH_TTL_SECONDS,
  decodeRefreshSessionState,
  encodeRefreshSessionState,
  fingerprint,
  hashSecret,
  mintRefreshToken,
  signAccessToken,
  verifySecret,
  PENDING_MFA,
  ROLES,
  MOBILE_FIELD_ROLES,
  resolveMobileRole,
  isGlobalScope,
  type MfaLevel,
  type MobileFieldRole,
  type Principal,
  type Role,
  type SessionScope,
} from "../../shared/auth";
import { errors } from "../../shared/errors";
import { prefixedId } from "../../shared/ulid";
import { normaliseLkPhone, sendSms } from "../../shared/sms";
import { cleanOptionalReceiptPhone, receiptPhoneProblem } from "../../shared/receipt-contact";
import { writeAudit } from "../../shared/audit";
import { distanceMetres } from "../../shared/geo";
import { SETTING_KEYS, settingValue } from "../settings/service";
import { devCodeFor, getFactor, MFA_ROLES, mfaRequiredForAny } from "./mfa";
import { isDevelopment } from "../../shared/env";
import type { DbTransaction } from "../../database/transaction";

/**
 * MODULE: identity — the ONLY reader of identity_* tables (PROJECT.md §4).
 * Other modules call these exported functions.
 */

const OTP_TTL_SECONDS = 5 * 60;
const OTP_MAX_ATTEMPTS = 5;

export interface IdentityUser {
  id: string;
  branchId: string;
  role: Role;
  /** Every role the user holds (roles[0] === role). */
  roles: Role[];
  name: string;
  phone: string;
  username: string | null;
  deviceId: string | null;
  status: string;
  merchantId: string | null;
}

/** A user's full role set. Legacy rows carry an empty `roles` — read as [role]. */
export function rolesOf(account: { role: string; roles?: string | Role[] | null }): Role[] {
  const raw = account.roles;
  if (Array.isArray(raw) && raw.length) return raw as Role[];
  if (typeof raw === "string" && raw.length) {
    try {
      const parsed = JSON.parse(raw) as Role[];
      if (Array.isArray(parsed) && parsed.length) return parsed;
    } catch { /* fall through to primary role */ }
  }
  return [account.role as Role];
}

function toIdentityUser(row: typeof user.$inferSelect): IdentityUser {
  const { passwordHash: _passwordHash, ...safeRow } = row;
  return { ...safeRow, username: row.username ?? null, roles: rolesOf(row) } as IdentityUser;
}

export async function getUserById(id: string): Promise<IdentityUser | null> {
  const [row] = await db.select().from(user).where(eq(user.id, id));
  return row ? toIdentityUser(row) : null;
}

const HR_LINKABLE_ROLES: ReadonlySet<string> = new Set(ROLES.filter((role) => role !== "merchant"));

export function isLinkableOfficialStaff(account: IdentityUser): boolean {
  return account.status === "active" &&
    account.merchantId === null &&
    !account.roles.includes("merchant") &&
    account.roles.some((role) => HR_LINKABLE_ROLES.has(role));
}

export async function getLinkableOfficialStaffAccount(id: string): Promise<IdentityUser | null> {
  const account = await getUserById(id);
  return account && isLinkableOfficialStaff(account) ? account : null;
}

/** HR account-link options: every active official staff role, never Merchant users. */
export async function listOfficialStaffOptions() {
  const rows = await db.select().from(user).orderBy(asc(user.name));
  return rows
    .map(toIdentityUser)
    .filter(isLinkableOfficialStaff)
    .map(({ id, name, phone, branchId, role, roles, status }) => ({ id, name, phone, branchId, role, roles, status }));
}

export async function getUserByPhone(phone: string): Promise<IdentityUser | null> {
  const [row] = await db.select().from(user).where(eq(user.phone, normaliseLkPhone(phone)));
  return row ? toIdentityUser(row) : null;
}

/** Usernames compare case-insensitively and are stored lowercased. */
export function normaliseUsername(input: string): string {
  return input.trim().toLowerCase();
}

export async function getUserByUsername(username: string): Promise<(IdentityUser & { passwordHash: string | null }) | null> {
  const [row] = await db.select().from(user).where(eq(user.username, normaliseUsername(username)));
  return row ? ({ ...toIdentityUser(row), passwordHash: row.passwordHash ?? null }) : null;
}

/** Seeded Demo Admin identity; only its SMS OTP delivery is suppressed. */
const DEMO_PHONE = "+94711336666";
const DEMO_CODE = "121212";
const DEMO_USERNAME = "demo";

/** The demo exception is bound to the seeded account, not to a phone number alone. */
function isDemoAdminAccount(account: IdentityUser | null): boolean {
  return Boolean(
    account &&
    account.id === "usr_demo_admin" &&
    account.phone === DEMO_PHONE &&
    account.username === DEMO_USERNAME &&
    account.name === "Demo Admin" &&
    account.status === "active" &&
    account.roles.length === 1 &&
    account.roles[0] === "super_admin",
  );
}

async function ensureDemoAccount(): Promise<void> {
  if (!isDevelopment()) throw new Error("Demo account provisioning is only available in development or tests.");
  const [existing] = await db.select().from(user).where(eq(user.phone, DEMO_PHONE));
  if (existing) {
    // The seeded demo identity is the only development Super Admin. Repair
    // legacy rows so demo login and the role contract remain deterministic.
    if (
      existing.username !== DEMO_USERNAME ||
      !existing.passwordHash ||
      existing.role !== "super_admin" ||
      existing.roles !== JSON.stringify(["super_admin"]) ||
      existing.name !== "Demo Admin"
    ) {
      await db
        .update(user)
        .set({
          username: DEMO_USERNAME,
          passwordHash: await hashSecret("demo123"),
          role: "super_admin",
          roles: JSON.stringify(["super_admin"]),
          name: "Demo Admin",
          status: "active",
        })
        .where(eq(user.id, existing.id));
    }
    return;
  }
  const [anyAdmin] = await db.select().from(user).where(or(eq(user.role, "admin"), eq(user.role, "super_admin")));
  if (!anyAdmin) return;
  await db.insert(user).values({
    id: "usr_demo_admin",
    branchId: anyAdmin.branchId,
    role: "super_admin",
    roles: JSON.stringify(["super_admin"]),
    name: "Demo Admin",
    phone: DEMO_PHONE,
    username: DEMO_USERNAME,
    passwordHash: await hashSecret("demo123"),
    status: "active",
  } as never);
}

function sixDigitCode(): string {
  const bytes = new Uint32Array(1);
  crypto.getRandomValues(bytes);
  return (100000 + (bytes[0] % 900000)).toString();
}

/**
 * Phone + OTP step 1. The code is sent through the SMS execution link and
 * stored only as an argon2id hash.
 *
 * Returns the code itself ONLY in a development/test process (shared/env.ts) and when the gateway
 * is not configured — otherwise nobody could log in to the pilot. Flagged, not
 * hidden.
 */
export async function requestOtp(phoneInput: string): Promise<{
  challengeId: string;
  expiresInSeconds: number;
  smsState: string;
  devCode?: string;
}> {
  const phone = normaliseLkPhone(phoneInput);
  const isDemoLogin = phone === DEMO_PHONE;
  if (isDevelopment() && isDemoLogin) await ensureDemoAccount();
  const account = await getUserByPhone(phone);
  if (!account) errors.notFound("Account for that phone number");
  if (account!.status !== "active") errors.forbidden("This account is suspended.");

  const demoAdminLogin = isDemoLogin && isDemoAdminAccount(account);
  const code = demoAdminLogin ? DEMO_CODE : sixDigitCode();
  const challengeId = prefixedId("otp");
  await db.insert(otpChallenge).values({
    id: challengeId,
    phone,
    codeHash: await hashSecret(code),
    expiresAt: new Date(Date.now() + OTP_TTL_SECONDS * 1000),
  });

  let smsState = "not_required";
  let smsGatewayRef: string | null = null;
  if (!demoAdminLogin) {
    const sms = await sendSms({
      to: phone,
      purpose: "otp",
      body: `NatEx verification code: ${code}. Valid ${OTP_TTL_SECONDS / 60} minutes. Do not share it.`,
    });
    smsState = sms.state;
    smsGatewayRef = sms.gatewayRef;
  }
  if (smsGatewayRef) {
    await db.update(otpChallenge).set({ smsRef: smsGatewayRef }).where(eq(otpChallenge.id, challengeId));
  }

  const exposeCode = isDevelopment() && (demoAdminLogin || smsState !== "sent");
  return {
    challengeId,
    expiresInSeconds: OTP_TTL_SECONDS,
    smsState,
    ...(exposeCode ? { devCode: code } : {}),
  };
}

export interface Session {
  accessToken: string;
  expiresIn: number;
  refreshToken: string;
  user: {
    id: string;
    name: string;
    role: Role;
    roles: Role[];
    username: string | null;
    branchId: string;
    branchName: string;
    merchantId: string | null;
    deviceId: string | null;
  };
  /** UI discovery only; access-token claims and user.roles remain scoped to one role. */
  availableMobileRoles: MobileFieldRole[];
  /**
   * M5 (§2). `state` is the session's MFA level. When it is `enrol` or
   * `challenge` the tokens above are PENDING — good only for the `mfa.*`
   * routes, for PENDING_SESSION_SECONDS — and the client must finish the
   * second step before it has a usable session. `devCode` is present only
   * outside production, for a development-seeded factor (see mfa.ts).
   */
  mfa: { state: MfaLevel; devCode?: string };
  /** Server-authorized scope; mobile sessions expose only this role. */
  scope: SessionScope | null;
}

/** A pending (pre-MFA) session lives ten minutes and is never refreshed. */
export const PENDING_SESSION_SECONDS = 10 * 60;

/** Roles exempt from the idle timeout: offline-first field apps (§7). */
const IDLE_EXEMPT: ReadonlySet<Role> = new Set<Role>(["rider", "transport"]);

export interface MobileSessionRequest {
  client: "mobile";
  role?: Role;
}

/** Resolve a requested mobile workspace from the account's live assigned roles. */
export function resolveMobileSessionScope(
  assignedRoles: readonly Role[],
  requestedRole?: Role,
): SessionScope {
  const role = resolveMobileRole(assignedRoles, requestedRole);
  if (!role) {
    errors.forbidden("This account has no authorized mobile field workspace.");
  }
  const selectedRole = role as Role;
  return {
    kind: "mobile",
    role: selectedRole,
    mfaExempt: selectedRole === "rider" || selectedRole === "transport",
  };
}

function projectedRoles(account: IdentityUser, scope: SessionScope | null): Role[] {
  return scope ? [scope.role] : account.roles;
}

async function issueSession(
  account: IdentityUser,
  deviceId: string | null,
  opts: { mfaLevel: MfaLevel; familyStartedAt?: Date; devCode?: string | null; scope?: SessionScope | null } = { mfaLevel: "none" },
): Promise<Session> {
  const [homeBranch] = await db.select().from(branch).where(eq(branch.id, account.branchId));
  const pending = PENDING_MFA.has(opts.mfaLevel);
  const roles = projectedRoles(account, opts.scope ?? null);
  const role = roles[0]!;

  const { token: accessToken, expiresIn } = await signAccessToken({
    sub: account.id,
    role,
    roles,
    branchId: account.branchId,
    merchantId: account.merchantId,
    deviceId,
    name: account.name,
    mfa: opts.mfaLevel,
    scope: opts.scope ?? null,
  });

  const refresh = mintRefreshToken();
  const ttl = pending ? PENDING_SESSION_SECONDS : REFRESH_TTL_SECONDS;
  await db.insert(refreshToken).values({
    id: prefixedId("rtk"),
    userId: account.id,
    tokenHash: await fingerprint(refresh),
    deviceId,
    expiresAt: new Date(Date.now() + ttl * 1000),
    mfaLevel: encodeRefreshSessionState(opts.mfaLevel, opts.scope),
    familyStartedAt: opts.familyStartedAt ?? new Date(),
  });

  return {
    accessToken,
    expiresIn: pending ? Math.min(expiresIn, PENDING_SESSION_SECONDS) : expiresIn,
    refreshToken: refresh,
    user: {
      id: account.id,
      name: account.name,
      role,
      roles,
      username: account.username,
      branchId: account.branchId,
      branchName: homeBranch?.name ?? "—",
      merchantId: account.merchantId,
      deviceId,
    },
    mfa: { state: opts.mfaLevel, ...(opts.devCode ? { devCode: opts.devCode } : {}) },
    scope: opts.scope ?? null,
    availableMobileRoles:
      opts.scope?.kind === "mobile" && (MOBILE_FIELD_ROLES as readonly string[]).includes(opts.scope.role)
        ? MOBILE_FIELD_ROLES.filter((fieldRole) => account.roles.includes(fieldRole))
        : [],
  };
}

/**
 * Live role discovery for the authenticated field app. This is display data,
 * not an authorization grant: every protected route still uses the token's
 * single-role scope, and switching rechecks the account below.
 */
export async function listMobileWorkspaces(userId: string): Promise<MobileFieldRole[]> {
  const account = await getUserById(userId);
  if (!account || account.status !== "active") errors.unauthenticated("Account unavailable.");
  return MOBILE_FIELD_ROLES.filter((role) => account!.roles.includes(role));
}

/** Issue a new least-privilege field session after checking the live account. */
export async function switchMobileWorkspace(params: {
  userId: string;
  deviceId: string | null;
  currentScope: SessionScope | null;
  role: MobileFieldRole;
}): Promise<Session> {
  if (
    params.currentScope?.kind !== "mobile" ||
    !(MOBILE_FIELD_ROLES as readonly string[]).includes(params.currentScope.role)
  ) {
    errors.forbidden("Only an authenticated Rider or Transport workspace can switch field workspaces.");
  }

  const account = await getUserById(params.userId);
  if (!account || account.status !== "active") errors.unauthenticated("Account unavailable.");
  if (!account!.roles.includes(params.role)) {
    errors.forbidden("This mobile workspace is not assigned to this account.");
  }
  if (account!.roles.includes("rider") && params.deviceId && account!.deviceId !== params.deviceId) {
    errors.forbidden("This device is no longer the active device for this rider.");
  }

  const scope = resolveMobileSessionScope(account!.roles, params.role);
  return issueSession(account!, params.deviceId ?? account!.deviceId, { mfaLevel: "none", scope });
}

/** What a fresh sign-in must still prove, for this account, right now. */
async function signInLevel(account: IdentityUser): Promise<{ level: MfaLevel; devCode: string | null }> {
  if (!account.roles.some((r) => (MFA_ROLES as readonly string[]).includes(r))) return { level: "none", devCode: null };
  // An enrolled authenticator is always asked for, even with enforcement off:
  // a user who chose MFA keeps it.
  const factor = await getFactor(account.id);
  if (factor?.confirmedAt) return { level: "challenge", devCode: await devCodeFor(factor) };
  if (await mfaRequiredForAny(account.roles)) return { level: "enrol", devCode: null };
  return { level: "none", devCode: null };
}

/**
 * The second step succeeded (mfa.ts verified a TOTP or recovery code, or
 * confirmed a first enrolment): swap the pending session for a full one. Every
 * pending refresh token the user holds is revoked, so a pending token cannot
 * be replayed into a second full session.
 */
export async function completeMfaSignIn(userId: string, deviceId: string | null): Promise<Session> {
  const account = await getUserById(userId);
  if (!account || account.status !== "active") errors.unauthenticated("Account unavailable.");
  await db
    .update(refreshToken)
    .set({ revokedAt: new Date() })
    .where(
      and(
        eq(refreshToken.userId, userId),
        isNull(refreshToken.revokedAt),
        inArray(refreshToken.mfaLevel, [...PENDING_MFA]),
      ),
    );
  return issueSession(account!, deviceId, { mfaLevel: "verified" });
}

/**
 * Phone + OTP step 2, plus device binding.
 * "One active device per rider" (§5): a rider logging in from a new device
 * re-binds it, the previous device's refresh tokens are revoked, and the
 * re-bind is audited.
 */
export async function verifyOtp(params: {
  challengeId: string;
  code: string;
  deviceId?: string | null;
  context?: MobileSessionRequest | null;
}): Promise<Session> {
  const [challenge] = await db
    .select()
    .from(otpChallenge)
    .where(eq(otpChallenge.id, params.challengeId));

  if (!challenge) errors.notFound("OTP challenge");
  if (challenge!.consumedAt) errors.badRequest("This code has already been used.");
  if (challenge!.expiresAt.getTime() < Date.now()) {
    errors.badRequest("This code has expired. Request a new one.");
  }
  if (challenge!.attempts >= OTP_MAX_ATTEMPTS) {
    errors.forbidden("Too many incorrect attempts. Request a new code.");
  }

  const ok = await verifySecret(params.code, challenge!.codeHash);
  if (!ok) {
    await db
      .update(otpChallenge)
      .set({ attempts: challenge!.attempts + 1 })
      .where(eq(otpChallenge.id, challenge!.id));
    errors.badRequest("Incorrect code.", {
      attemptsRemaining: OTP_MAX_ATTEMPTS - (challenge!.attempts + 1),
    });
  }

  await db
    .update(otpChallenge)
    .set({ consumedAt: new Date() })
    .where(eq(otpChallenge.id, challenge!.id));

  const account = await getUserByPhone(challenge!.phone);
  if (!account) errors.notFound("Account");

  const deviceId = params.deviceId ?? null;
  const scope = params.context?.client === "mobile" ? resolveMobileSessionScope(account!.roles, params.context.role) : null;
  await bindDevice(account!, deviceId, scope);
  const { level, devCode } = await signInLevel(account!);
  return issueSession(account!, deviceId ?? account!.deviceId, {
    mfaLevel: scope?.mfaExempt ? "none" : level,
    devCode: scope?.mfaExempt ? null : devCode,
    scope,
  });
}

/**
 * "One active device per rider" (§5): a rider signing in from a new device
 * re-binds it, the previous device's refresh tokens are revoked, and the
 * re-bind is audited.
 */
async function bindDevice(account: IdentityUser, deviceId: string | null, scope: SessionScope | null): Promise<void> {
  // A browser login for a multi-role identity must not steal the Rider handset
  // binding or revoke its mobile refresh tokens.
  if (account.roles.includes("rider") && scope?.kind !== "mobile") return;
  if (account.roles.includes("rider") && deviceId && account.deviceId !== deviceId) {
    const previous = account.deviceId;
    await db.update(user).set({ deviceId }).where(eq(user.id, account.id));
    // Revoke every session bound to the old device.
    await db
      .update(refreshToken)
      .set({ revokedAt: new Date() })
      .where(and(eq(refreshToken.userId, account.id), isNull(refreshToken.revokedAt)));
    await writeAudit({
      entity: "identity_user",
      entityId: account.id,
      action: "device.rebound",
      actor: {
        userId: account.id,
        name: account.name,
        role: account.role,
        roles: account.roles,
        branchId: account.branchId,
      },
      before: { deviceId: previous },
      after: { deviceId },
      deviceId,
    });
    account.deviceId = deviceId;
  } else if (deviceId && !account.deviceId) {
    await db.update(user).set({ deviceId }).where(eq(user.id, account.id));
    account.deviceId = deviceId;
  }
}

/**
 * Username + password sign-in (the rider app's primary method; the web login
 * offers it beside phone OTP). Passwords are argon2id-hashed, exactly like OTP
 * codes. The MFA step afterwards is unchanged: any account holding an
 * ops/admin/finance role still proves the authenticator.
 */
export async function loginWithPassword(params: {
  username: string;
  password: string;
  deviceId?: string | null;
  context?: MobileSessionRequest | null;
}): Promise<Session> {
  const username = normaliseUsername(params.username);
  if (username === DEMO_USERNAME) {
    // Never expose the well-known demo credential alias in production, even if
    // a legacy demo row remains in the database.
    if (!isDevelopment()) errors.unauthenticated("Incorrect username or password.");
    await ensureDemoAccount();
  }
  const account = await getUserByUsername(username);
  // One message for every failure — no account enumeration.
  const bad = () => errors.unauthenticated("Incorrect username or password.");
  if (!account || !account.passwordHash) bad();
  if (account!.status !== "active") errors.forbidden("This account is suspended.");
  const ok = await verifySecret(params.password, account!.passwordHash!);
  if (!ok) bad();

  const deviceId = params.deviceId ?? null;
  const scope = params.context?.client === "mobile" ? resolveMobileSessionScope(account!.roles, params.context.role) : null;
  await bindDevice(account!, deviceId, scope);
  const { level, devCode } = await signInLevel(account!);
  return issueSession(account!, deviceId ?? account!.deviceId, {
    mfaLevel: scope?.mfaExempt ? "none" : level,
    devCode: scope?.mfaExempt ? null : devCode,
    scope,
  });
}

export async function changePassword(params: {
  userId: string;
  currentPassword: string;
  newPassword: string;
}): Promise<{ ok: true }> {
  const [account] = await db.select().from(user).where(eq(user.id, params.userId)).limit(1);
  if (!account?.passwordHash || !(await verifySecret(params.currentPassword, account.passwordHash))) {
    errors.unauthenticated("The current password is incorrect.");
  }
  await db.update(user).set({ passwordHash: await hashSecret(params.newPassword) }).where(eq(user.id, params.userId));
  await writeAudit({
    entity: "identity_user",
    entityId: params.userId,
    action: "identity.password_changed",
    actor: { userId: params.userId, name: account!.name, role: account!.role as Role, roles: rolesOf(account!), branchId: account!.branchId },
    before: { password: "[redacted]" },
    after: { password: "[redacted]" },
  });
  return { ok: true };
}

async function revokeFamily(userId: string, rowId: string): Promise<void> {
  await db.update(refreshToken).set({ revokedAt: new Date() }).where(and(eq(refreshToken.id, rowId), eq(refreshToken.userId, userId)));
}

/**
 * Rotating refresh: the presented token is revoked and replaced (§2). M5
 * session policy is enforced here, because the access token lives only 15
 * minutes — refusing the rotation ends the session:
 *   - pending (pre-MFA) sessions are never refreshed;
 *   - an MFA role whose session did not pass MFA is sent back to sign in
 *     (enforcement switched on, or the role changed, after it began);
 *   - absolute lifetime: `session_max_days` from the sign-in, every role;
 *   - idle timeout: `session_idle_minutes` since the last rotation, portal
 *     roles only — riders and transport are exempt (offline-first, §7).
 * The MFA level and the family start are carried into the successor unchanged.
 */
export async function rotateRefresh(presented: string): Promise<Session> {
  const hash = await fingerprint(presented);
  const [row] = await db
    .select()
    .from(refreshToken)
    .where(and(eq(refreshToken.tokenHash, hash), isNull(refreshToken.revokedAt)));

  if (!row) errors.unauthenticated("Refresh token is invalid or already used.");
  if (row!.expiresAt.getTime() < Date.now()) errors.unauthenticated("Refresh token expired.");

  const account = await getUserById(row!.userId);
  if (!account || account.status !== "active") errors.unauthenticated("Account unavailable.");
  const liveAccount = account as IdentityUser;

  const decoded = decodeRefreshSessionState(row!.mfaLevel);
  const level = decoded.mfa;
  const scope = decoded.scope;
  if (scope && !liveAccount.roles.includes(scope.role)) {
    await revokeFamily(liveAccount.id, row!.id);
    errors.unauthenticated("This mobile workspace is no longer assigned. Sign in again.");
  }
  if (PENDING_MFA.has(level)) {
    await revokeFamily(liveAccount.id, row!.id);
    errors.unauthenticated("Finish signing in: this session has not passed the authenticator step.");
  }
  if (!scope && level !== "verified" && (await mfaRequiredForAny(liveAccount.roles))) {
    await revokeFamily(liveAccount.id, row!.id);
    errors.unauthenticated("Sign in again: your role now requires an authenticator code.");
  }

  const now = Date.now();
  const familyStartedAt = row!.familyStartedAt ?? row!.createdAt;
  const maxDays = await settingValue(SETTING_KEYS.SESSION_MAX_DAYS);
  if (now - familyStartedAt.getTime() > maxDays * 86_400_000) {
    await revokeFamily(liveAccount.id, row!.id);
    errors.unauthenticated(`Session ended: sessions last at most ${maxDays} days. Sign in again.`);
  }
  if (!projectedRoles(liveAccount, scope).every((r) => IDLE_EXEMPT.has(r))) {
    const idleMinutes = await settingValue(SETTING_KEYS.SESSION_IDLE_MINUTES);
    if (now - row!.createdAt.getTime() > idleMinutes * 60_000) {
      await revokeFamily(liveAccount.id, row!.id);
      errors.unauthenticated(`Session ended after ${idleMinutes} minutes without activity. Sign in again.`);
    }
  }

  const session = await issueSession(liveAccount, row!.deviceId, { mfaLevel: level, familyStartedAt, scope });
  const [successor] = await db
    .select({ id: refreshToken.id })
    .from(refreshToken)
    .where(eq(refreshToken.userId, liveAccount.id))
    .orderBy(desc(refreshToken.createdAt))
    .limit(1);

  await db
    .update(refreshToken)
    .set({ revokedAt: new Date(), replacedById: successor?.id ?? null })
    .where(eq(refreshToken.id, row!.id));

  return session;
}

export async function revokeAllSessions(userId: string): Promise<void> {
  await db
    .update(refreshToken)
    .set({ revokedAt: new Date() })
    .where(and(eq(refreshToken.userId, userId), isNull(refreshToken.revokedAt)));
}

// ── Branches & users (read paths other modules and the admin portal use) ─────

export async function listBranches(options: { includeInactive?: boolean } = {}) {
  if (options.includeInactive) return db.select().from(branch).orderBy(branch.code);
  return db.select().from(branch).where(eq(branch.status, "active")).orderBy(branch.code);
}

export async function listRegions() {
  const [regions, memberships, branches, users] = await Promise.all([
    db.select().from(region).orderBy(region.name),
    db.select().from(regionBranch),
    db.select({ id: branch.id, code: branch.code, name: branch.name, type: branch.type }).from(branch).orderBy(branch.code),
    db.select({ id: user.id, name: user.name, roles: user.roles, role: user.role }).from(user).where(eq(user.status, "active")).orderBy(user.name),
  ]);
  const branchById = new Map(branches.map((row) => [row.id, row]));
  const userById = new Map(users.map((row) => [row.id, row]));
  return regions.map((row) => ({
    ...row,
    managerName: row.managerUserId ? userById.get(row.managerUserId)?.name ?? null : null,
    branches: memberships.filter((membership) => membership.regionId === row.id).map((membership) => branchById.get(membership.branchId)).filter(Boolean),
  }));
}

export async function createRegion(input: { name: string; managerUserId?: string | null; branchIds: string[] }) {
  const name = input.name.trim();
  if (name.length < 2) errors.badRequest("Region name must contain at least two characters.");
  const selectedBranches = [...new Set(input.branchIds)];
  if (selectedBranches.length === 0) errors.badRequest("Select at least one branch for the region.");
  const validBranches = await db.select({ id: branch.id }).from(branch).where(and(inArray(branch.id, selectedBranches), eq(branch.status, "active")));
  if (validBranches.length !== selectedBranches.length) errors.badRequest("Every selected region branch must be active.");
  if (input.managerUserId) {
    const [manager] = await db.select({ id: user.id, role: user.role, roles: user.roles }).from(user).where(and(eq(user.id, input.managerUserId), eq(user.status, "active")));
    if (!manager) errors.badRequest("Select an active staff member as Regional Manager.");
    if (!rolesOf(manager!).includes("regional_manager")) errors.badRequest("The assigned staff member must have the Regional Manager (RM) role.");
  }
  const regionId = prefixedId("reg");
  await db.insert(region).values({ id: regionId, name, managerUserId: input.managerUserId ?? null });
  await db.insert(regionBranch).values(selectedBranches.map((branchId) => ({ regionId, branchId })));
  return (await listRegions()).find((row) => row.id === regionId)!;
}

export async function updateRegion(input: { id: string; name: string; managerUserId?: string | null; branchIds: string[] }) {
  const existing = (await listRegions()).find((item) => item.id === input.id);
  if (!existing) errors.notFound("Region");
  const name = input.name.trim();
  const selectedBranches = [...new Set(input.branchIds)];
  if (name.length < 2 || selectedBranches.length === 0) errors.badRequest("A region needs a name and at least one branch.");
  const validBranches = await db.select({ id: branch.id }).from(branch).where(and(inArray(branch.id, selectedBranches), eq(branch.status, "active")));
  if (validBranches.length !== selectedBranches.length) errors.badRequest("Every selected region branch must be active.");
  if (input.managerUserId) {
    const [manager] = await db.select({ id: user.id, role: user.role, roles: user.roles }).from(user).where(and(eq(user.id, input.managerUserId), eq(user.status, "active")));
    if (!manager || !rolesOf(manager).includes("regional_manager")) errors.badRequest("The assigned staff member must have the Regional Manager (RM) role.");
  }
  await db.transaction(async (tx) => {
    await tx.update(region).set({ name, managerUserId: input.managerUserId ?? null }).where(eq(region.id, input.id));
    await tx.delete(regionBranch).where(eq(regionBranch.regionId, input.id));
    await tx.insert(regionBranch).values(selectedBranches.map((branchId) => ({ regionId: input.id, branchId })));
  });
  return (await listRegions()).find((item) => item.id === input.id)!;
}

export async function regionalManagerBranchScope(userId: string): Promise<string[]> {
  const memberships = await db
    .select({ branchId: regionBranch.branchId })
    .from(regionBranch)
    .innerJoin(region, eq(regionBranch.regionId, region.id))
    .where(and(eq(region.managerUserId, userId), eq(region.status, "active")));
  return [...new Set(memberships.map((row) => row.branchId))];
}

/** Read scope for reports: global roles see all; an RM sees only assigned region branches. */
export async function reportBranchScope(principal: Principal): Promise<string[] | null> {
  if (principal.roles.some(isGlobalScope)) return null;
  if (principal.roles.includes("regional_manager")) return regionalManagerBranchScope(principal.userId);
  return authorizedOperationalBranchIds(principal);
}

/** Operational row scope for Hub Managers and Regional Managers. */
export async function operationalBranchScope(principal: Principal): Promise<string[] | null> {
  if (principal.roles.some(isGlobalScope)) return null;
  if (principal.roles.includes("regional_manager")) return regionalManagerBranchScope(principal.userId);
  return authorizedOperationalBranchIds(principal);
}

export function isOperationsPrincipal(principal: Principal): boolean {
  return principal.roles.includes("ops") || principal.roles.includes("regional_manager");
}

export async function getBranch(id: string) {
  const [row] = await db.select().from(branch).where(eq(branch.id, id));
  return row ?? null;
}

/** Branch IDs authorized for an Operations read, derived only from identity data. */
export async function operationsBranchScope(branchId: string): Promise<string[]> {
  const assigned = await getBranch(branchId);
  if (!assigned) errors.forbidden("Your assigned branch is unavailable; Operations access is blocked.");
  if (assigned!.type !== "hub") return [assigned!.id];
  const children = await db
    .select({ id: branch.id })
    .from(branch)
    .where(eq(branch.parentHubId, assigned!.id));
  return [assigned!.id, ...children.map((child) => child.id)];
}

/** Resolve primary location plus every assigned hub and its direct children. */
export async function authorizedOperationalBranchIds(principal: Pick<Principal, "userId" | "branchId">): Promise<string[]> {
  const primary = await getBranch(principal.branchId);
  if (!primary) return [];
  const assignments = await db.select({ hubId: userHub.hubId }).from(userHub).where(eq(userHub.userId, principal.userId));
  const ids = new Set<string>([primary.id]);
  for (const assignment of assignments) {
    const assignedHub = await getBranch(assignment.hubId);
    if (!assignedHub || assignedHub.type !== "hub") continue;
    ids.add(assignedHub.id);
    const children = await db.select({ id: branch.id }).from(branch).where(eq(branch.parentHubId, assignedHub.id));
    for (const child of children) ids.add(child.id);
  }
  return [...ids];
}

export async function isAuthorizedOperationalBranch(principal: Pick<Principal, "userId" | "branchId">, branchId: string): Promise<boolean> {
  return (await authorizedOperationalBranchIds(principal)).includes(branchId);
}

export async function listAdditionalHubIds(userId: string): Promise<string[]> {
  const rows = await db.select({ hubId: userHub.hubId }).from(userHub).where(eq(userHub.userId, userId));
  return rows.map((row) => row.hubId);
}

export async function replaceAdditionalHubs(userId: string, hubIds: string[]): Promise<boolean> {
  const unique = [...new Set(hubIds)].filter(Boolean);
  if (unique.length) {
    const valid = await db.select({ id: branch.id }).from(branch).where(and(inArray(branch.id, unique), eq(branch.type, "hub"), eq(branch.status, "active")));
    if (valid.length !== unique.length) errors.badRequest("Additional locations must be active hubs.");
  }
  const before = await listAdditionalHubIds(userId);
  if (JSON.stringify([...before].sort()) === JSON.stringify([...unique].sort())) return false;
  await db.delete(userHub).where(eq(userHub.userId, userId));
  if (unique.length) await db.insert(userHub).values(unique.map((hubId) => ({ userId, hubId })));
  return true;
}

/** Preserve the COD service contract while sharing the Operations hierarchy rule. */
export async function codLedgerBranchScope(branchId: string): Promise<string[]> {
  return operationsBranchScope(branchId);
}

/** Enforce valid Admin-managed hub/branch relationships at the identity boundary. */
export async function validateBranchParent(input: {
  id?: string;
  type: "hub" | "branch";
  parentHubId?: string | null;
}): Promise<void> {
  if (input.type === "hub" && input.parentHubId) {
    errors.badRequest("A hub cannot be assigned to a parent hub.");
  }
  if (!input.parentHubId) return;
  if (input.parentHubId === input.id) errors.badRequest("A branch cannot be its own parent hub.");
  const parent = await getBranch(input.parentHubId);
  if (!parent) errors.badRequest("The selected parent hub does not exist.");
  if (parent!.type !== "hub") errors.badRequest("A branch can only be assigned to a location marked as a hub.");
}

/** Use for new assignments and bookings; getBranch remains unrestricted for history. */
export async function requireActiveBranch(id: string) {
  const row = await getBranch(id);
  if (!row) errors.notFound(`Branch/hub ${id}`);
  if (row!.status !== "active") {
    errors.conflict(`Branch/hub ${row!.name} is inactive and cannot receive new work.`, {
      branchId: id,
      branchStatus: row!.status,
    });
  }
  return row!;
}

/** Nearest branch — Haversine stand-in for PostGIS `<->` (§5, see shared/geo.ts). */
export async function nearestBranch(latE6: number, lngE6: number) {
  const rows = await db
    .select()
    .from(branch)
    .where(and(eq(branch.status, "active"), isNotNull(branch.lat), isNotNull(branch.lng)));
  if (rows.length === 0) return null;
  const ranked = rows
    .map((b) => ({ branch: b, metres: distanceMetres(b.lat!, b.lng!, latE6, lngE6) }))
    .sort((a, z) => a.metres - z.metres);
  return ranked[0];
}

export async function listUsers(scope: Principal) {
  const rows = await db
    .select({
      id: user.id,
      name: user.name,
      phone: user.phone,
      role: user.role,
      roles: user.roles,
      username: user.username,
      status: user.status,
      deviceId: user.deviceId,
      branchId: user.branchId,
      branchName: branch.name,
      merchantId: user.merchantId,
      createdAt: user.createdAt,
    })
    .from(user)
    .leftJoin(branch, eq(branch.id, user.branchId))
    .orderBy(user.name);

  const assignmentRows = await db.select({ userId: userHub.userId, hubId: userHub.hubId }).from(userHub);
  const assignmentsByUser = new Map<string, string[]>();
  for (const row of assignmentRows) assignmentsByUser.set(row.userId, [...(assignmentsByUser.get(row.userId) ?? []), row.hubId]);
  const shaped = rows.map((r) => ({ ...r, roles: rolesOf(r), additionalHubIds: assignmentsByUser.get(r.id) ?? [] }));
  if (scope.roles.some(isGlobalScope)) return shaped;
  const allowed = new Set(await authorizedOperationalBranchIds(scope));
  return shaped.filter((r) => allowed.has(r.branchId));
}

/** Official/internal staff register; merchant accounts are listed separately. */
export async function listOfficialUsers(scope: Principal) {
  return (await listUsers(scope)).filter((r) => !r.roles.includes("merchant"));
}

export async function listRiders(branchId: string) {
  return db
    .select({ id: user.id, name: user.name, phone: user.phone, deviceId: user.deviceId, pushToken: user.pushToken })
    .from(user)
    .where(
      and(
        eq(user.branchId, branchId),
        eq(user.status, "active"),
        or(eq(user.role, "rider"), like(user.roles, '%"rider"%')),
      ),
    )
    .orderBy(user.name);
}

export async function listRidersForPrincipal(principal: Principal) {
  const ids = await authorizedOperationalBranchIds(principal);
  if (ids.length === 0) return [];
  return db
    .select({ id: user.id, name: user.name, phone: user.phone, deviceId: user.deviceId, pushToken: user.pushToken })
    .from(user)
    .where(and(inArray(user.branchId, ids), eq(user.status, "active"), or(eq(user.role, "rider"), like(user.roles, '%"rider"%'))))
    .orderBy(user.name);
}

/** Active riders across the company; used only by global-scope staff workflows. */
export async function listAllRiders() {
  return db
    .select({ id: user.id, name: user.name, phone: user.phone, deviceId: user.deviceId, pushToken: user.pushToken })
    .from(user)
    .where(
      and(
        eq(user.status, "active"),
        or(eq(user.role, "rider"), like(user.roles, '%"rider"%')),
      ),
    )
    .orderBy(user.name);
}

export async function registerPushToken(userId: string, token: string | null): Promise<{ registered: boolean }> {
  const [account] = await db.select({ id: user.id, role: user.role, roles: user.roles }).from(user).where(eq(user.id, userId)).limit(1);
  if (!account) errors.notFound("User");
  const roles = rolesOf(account!);
  if (!roles.includes("rider")) errors.forbidden("Only rider devices can register operational push notifications.");
  await db.update(user).set({ pushToken: token?.trim() || null }).where(eq(user.id, userId));
  return { registered: Boolean(token?.trim()) };
}

/** Worker-only read: jobs use the token current at send time. */
export async function pushTokenForUser(userId: string): Promise<string | null> {
  const [row] = await db
    .select({ pushToken: user.pushToken })
    .from(user)
    .where(eq(user.id, userId))
    .limit(1);
  return row?.pushToken ?? null;
}

/** Validate a merchant's default pickup rider against both role and branch. */
export async function isActiveRiderInBranch(userId: string, branchId: string): Promise<boolean> {
  const [row] = await db
    .select({ id: user.id })
    .from(user)
    .where(
      and(
        eq(user.id, userId),
        eq(user.branchId, branchId),
        eq(user.status, "active"),
        or(eq(user.role, "rider"), like(user.roles, '%"rider"%')),
      ),
    )
    .limit(1);
  return Boolean(row);
}

export async function createUser(input: {
  branchId: string;
  role: Role;
  /** Full role set; defaults to [role]. roles[0] is the primary role. */
  roles?: Role[];
  name: string;
  phone: string;
  username?: string | null;
  password?: string | null;
  merchantId?: string | null;
  additionalHubIds?: string[];
}, executor: DbTransaction | typeof db = db): Promise<IdentityUser> {
  await requireActiveBranch(input.branchId);
  const additionalHubIds = [...new Set(input.additionalHubIds ?? [])].filter((id) => id !== input.branchId);
  if (additionalHubIds.length) {
    const validHubs = await executor.select({ id: branch.id }).from(branch).where(and(inArray(branch.id, additionalHubIds), eq(branch.type, "hub"), eq(branch.status, "active")));
    if (validHubs.length !== additionalHubIds.length) errors.badRequest("Additional locations must be active hubs.");
  }
  const phone = normaliseLkPhone(input.phone);
  const [existing] = await executor.select().from(user).where(eq(user.phone, phone));
  if (existing) errors.conflict("A user with that phone already exists.");

  const roles = dedupeRoles(input.roles?.length ? input.roles : [input.role]);
  let username: string | null = null;
  if (input.username) {
    username = normaliseUsername(input.username);
    const [usernameExisting] = await executor.select({ id: user.id }).from(user).where(eq(user.username, username));
    if (usernameExisting) errors.conflict("That username is already taken.");
  }
  const passwordHash = input.password ? await hashSecret(input.password) : null;

  const userId = prefixedId("usr");
  await executor
    .insert(user)
    .values({
      id: userId,
      branchId: input.branchId,
      role: roles[0]!,
      roles: JSON.stringify(roles),
      name: input.name,
      phone,
      username,
      passwordHash,
      merchantId: input.merchantId ?? null,
      status: "active",
    });
  if (additionalHubIds.length) await executor.insert(userHub).values(additionalHubIds.map((hubId) => ({ userId, hubId })));
  const row = (await executor.select().from(user).where(eq(user.id, userId)).limit(1))[0];
  return toIdentityUser(row!);
}

/** Dedupe and drop anything that is not a real role. roles[0] stays primary. */
export function dedupeRoles(roles: readonly string[]): Role[] {
  const out: Role[] = [];
  for (const r of roles) {
    if ((ROLES as readonly string[]).includes(r) && !out.includes(r as Role)) out.push(r as Role);
  }
  return out;
}

export async function setUserStatus(userId: string, status: "active" | "suspended") {
  const updateResult = await db.update(user).set({ status }).where(eq(user.id, userId));
  const affected = Array.isArray(updateResult) ? updateResult.length : Number(updateResult?.affectedRows ?? updateResult?.rowsAffected ?? 0);
  if (affected === 0) errors.notFound("User");
  if (status === "suspended") await revokeAllSessions(userId);
  const row = (await db.select().from(user).where(eq(user.id, userId)).limit(1))[0]!;
  return toIdentityUser(row);
}

export async function createBranch(input: {
  code: string;
  name: string;
  address: string;
  phone?: string | null;
  latE6?: number | null;
  lngE6?: number | null;
  type: "hub" | "branch";
  parentHubId?: string | null;
}) {
  const phoneProblem = receiptPhoneProblem(input.phone);
  if (phoneProblem) errors.badRequest(`Branch telephone: ${phoneProblem}`, { field: "phone" });
  await validateBranchParent({ type: input.type, parentHubId: input.parentHubId });
  const branchId = prefixedId("brn");
  await db
    .insert(branch)
    .values({
      id: branchId,
      code: input.code.toUpperCase(),
      name: input.name,
      address: input.address,
      phone: cleanOptionalReceiptPhone(input.phone),
      lat: input.latE6 ?? null,
      lng: input.lngE6 ?? null,
      type: input.type,
      parentHubId: input.parentHubId ?? null,
      status: "active",
    });
  return (await db.select().from(branch).where(eq(branch.id, branchId)).limit(1))[0]!;
}

/** Active-session count per user, for the admin portal. */
export async function sessionCounts() {
  const rows = await db
    .select({ userId: refreshToken.userId, count: sql<number>`count(*)` })
    .from(refreshToken)
    .where(and(isNull(refreshToken.revokedAt), gt(refreshToken.expiresAt, new Date())))
    .groupBy(refreshToken.userId);
  // Returned as an array, not a Map — this crosses the RPC boundary as JSON.
  return rows.map((r) => ({ userId: r.userId, activeSessions: Number(r.count) }));
}
export async function removeRegion(id: string) {
  const existing = (await listRegions()).find((item) => item.id === id);
  if (!existing) errors.notFound("Region");
  if (existing!.status !== "active") errors.conflict("This region is already inactive.");
  await db.update(region).set({ status: "inactive" }).where(eq(region.id, id));
  return (await listRegions()).find((row) => row.id === id)!;
}
