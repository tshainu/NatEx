import { z } from "zod";
import { adminProc, authedProc, mutate } from "../middleware/pipeline";
import * as adminService from "../modules/identity/admin";
import * as identityService from "../modules/identity/service";
import { getMerchant } from "../modules/merchants/service";
import * as rateCardService from "../modules/merchants/rate-cards";
import { ROLES, type Role } from "../shared/auth";
import { errors } from "../shared/errors";
import { toE6 } from "../shared/geo";

/**
 * identity routes, admin half (§10 M5: users, roles, branches, session
 * policy). Composed into the `identity` namespace in api/index.ts so the
 * client sees one identity API.
 */

const role = z.enum(ROLES as unknown as [Role, ...Role[]]);

/** Active HR employees without a login; salary and other confidential fields are excluded. */
export const employeeLoginOptions = adminProc
  .handler(() => adminService.listEmployeeLoginOptions());

export const createEmployeeLogin = adminProc
  .input(
    z.object({
      employeeId: z.string().min(1),
      roles: z.array(role).min(1),
      username: z.string().trim().min(2).max(60).nullish(),
      password: z.string().min(6).max(200).nullish(),
    }),
  )
  .handler(({ input, context }) => {
    if (input.roles.some((r) => r === "super_admin" || r === "nos_admin")) {
      errors.forbidden("Super Admin and NOS Admin accounts can only be provisioned by the backend.");
    }
    return mutate(
      context,
      input,
      {
        route: "identity.createEmployeeLogin",
        entity: "identity_user",
        entityId: (result) => (result as { user: { id: string } }).user.id,
        action: "user.created_for_employee",
      },
      () => adminService.createEmployeeLogin(context.principal, input),
    );
  });

export const listMerchantUsers = adminProc
  .input(
    z.object({
      page: z.number().int().min(1).default(1),
      pageSize: z.number().int().min(1).max(100).default(25),
      search: z.string().max(100).optional(),
      merchantId: z.string().min(1).optional(),
    }),
  )
  .handler(({ input }) => adminService.listMerchantUsers(input));

export const createMerchantUser = adminProc
  .input(
    z.object({
      merchantId: z.string().min(1),
      name: z.string().trim().min(2).max(120),
      phone: z.string().min(9).max(20),
      username: z.string().trim().min(2).max(60),
      password: z.string().min(8).max(200),
    }),
  )
  .handler(async ({ input, context }) => {
    const merchant = await getMerchant(input.merchantId);
    if (!merchant) errors.badRequest(`Merchant ${input.merchantId} does not exist.`);
    if (merchant!.status !== "active") errors.conflict("Cannot create a Merchant login while the merchant is suspended.");
    return mutate(
      context,
      input,
      {
        route: "identity.createMerchantUser",
        entity: "identity_user",
        entityId: (r) => (r as { id: string }).id,
        action: "merchant_user.created",
      },
      () =>
        identityService.createUser({
          name: input.name,
          phone: input.phone,
          role: "merchant",
          roles: ["merchant"],
          branchId: merchant!.branchId,
          merchantId: merchant!.id,
          username: input.username,
          password: input.password,
        }),
    );
  });

export const updateMerchantUser = adminProc
  .input(
    z.object({
      userId: z.string().min(1),
      name: z.string().trim().min(2).max(120).optional(),
      phone: z.string().min(9).max(20).optional(),
      username: z.string().max(60).nullish(),
      password: z.string().max(200).nullish(),
    }),
  )
  .handler(async ({ input, context }) => {
    const target = await identityService.getUserById(input.userId);
    if (!target || !target.roles.includes("merchant")) errors.notFound("Merchant user");
    const { userId, ...patch } = input;
    return mutate(
      context,
      input,
      { route: "identity.updateMerchantUser", entity: "identity_user", entityId: () => userId, action: "merchant_user.updated" },
      () => adminService.updateUser(context.principal, userId, patch),
    );
  });

export const updateUser = adminProc
  .input(
    z.object({
      userId: z.string().min(1),
      name: z.string().trim().min(2).max(120).optional(),
      phone: z.string().min(9).max(20).optional(),
      role: role.optional(),
      /** Full role set; when present it replaces `role`. */
      roles: z.array(role).min(1).optional(),
      branchId: z.string().min(1).optional(),
      /** Replaces the user's additional hub assignments. */
      additionalHubIds: z.array(z.string().min(1)).max(50).optional(),
      merchantId: z.string().min(1).nullish(),
      /** Username/password sign-in credentials; empty string clears. */
      username: z.string().max(60).nullish(),
      password: z.string().max(200).nullish(),
    }),
  )
  .handler(async ({ input, context }) => {
    const { userId, ...patch } = input;
    const rolePatch = patch.roles ?? (patch.role ? [patch.role] : undefined);
    if (rolePatch?.some((r) => r === "super_admin" || r === "nos_admin")) {
      errors.forbidden("Super Admin and NOS Admin accounts can only be provisioned by the backend.");
    }
    if (rolePatch?.includes("merchant")) {
      errors.badRequest("Merchant portal roles are managed from Administration → Merchant users.");
    }
    if (rolePatch && (await identityService.getUserById(userId))?.roles.includes("merchant")) {
      errors.badRequest("Merchant portal roles are managed from Administration → Merchant users.");
    }
    if (patch.merchantId && !(await getMerchant(patch.merchantId))) {
      errors.badRequest(`Merchant ${patch.merchantId} does not exist.`);
    }
    return mutate(
      context,
      input,
      { route: "identity.updateUser", entity: "identity_user", entityId: () => userId, action: "user.updated" },
      () => adminService.updateUser(context.principal, userId, patch),
    );
  });

export const updateBranch = adminProc
  .input(
    z.object({
      id: z.string().min(1),
      name: z.string().trim().min(2).max(120).optional(),
      address: z.string().trim().min(4).optional(),
      phone: z.string().trim().max(40).nullish(),
      lat: z.number().min(-90).max(90).nullable().optional(),
      lng: z.number().min(-180).max(180).nullable().optional(),
      type: z.enum(["hub", "branch"]).optional(),
      parentHubId: z.string().min(1).nullable().optional(),
      counterRateCardId: z.string().min(1).nullable().optional(),
    }),
  )
  .handler(async ({ input, context }) => {
    if (input.counterRateCardId) await rateCardService.assertCounterRateCard(input.counterRateCardId);
    return mutate(
      context,
      input,
      { route: "identity.updateBranch", entity: "identity_branch", entityId: () => input.id, action: "branch.updated" },
      () =>
        adminService.updateBranch(input.id, {
          name: input.name,
          address: input.address,
          phone: input.phone === undefined ? undefined : input.phone,
          latE6: input.lat === undefined ? undefined : input.lat === null ? null : toE6(input.lat),
          lngE6: input.lng === undefined ? undefined : input.lng === null ? null : toE6(input.lng),
          type: input.type,
          parentHubId: input.parentHubId,
          counterRateCardId: input.counterRateCardId,
        }),
    );
  });

export const setBranchStatus = adminProc
  .input(z.object({ id: z.string().min(1), status: z.enum(["active", "inactive"]) }))
  .handler(({ input, context }) =>
    mutate(
      context,
      input,
      {
        route: "identity.setBranchStatus",
        entity: "identity_branch",
        entityId: () => input.id,
        action: input.status === "inactive" ? "branch.deactivated" : "branch.reactivated",
      },
      () => adminService.changeBranchStatus(input.id, input.status),
    ),
  );

/** Live sessions of any user (admin) — device, MFA level, start and last refresh. */
export const userSessions = adminProc
  .input(z.object({ userId: z.string().min(1) }))
  .handler(({ input }) => adminService.listSessions(input.userId));

export const revokeUserSessions = adminProc
  .input(z.object({ userId: z.string().min(1), reason: z.string().trim().min(5).max(300) }))
  .handler(({ input, context }) =>
    mutate(
      context,
      input,
      {
        route: "identity.revokeUserSessions",
        entity: "identity_user",
        entityId: () => input.userId,
        action: "session.revoked_by_admin",
      },
      async () => ({ ...(await adminService.revokeUserSessions(input.userId)), reason: input.reason }),
    ),
  );

/** My own live sessions — the security page. */
export const mySessions = authedProc.handler(({ context }) => adminService.listSessions(context.principal.userId));

export const revokeMySession = authedProc
  .input(z.object({ sessionId: z.string().min(1) }))
  .handler(({ input, context }) =>
    mutate(
      context,
      input,
      {
        route: "identity.revokeMySession",
        entity: "identity_user",
        entityId: () => context.principal.userId,
        action: "session.revoked",
      },
      async () => ({ sessionId: input.sessionId, ...(await adminService.revokeSession(context.principal.userId, input.sessionId)) }),
    ),
  );

export const identityAdmin = {
  employeeLoginOptions,
  createEmployeeLogin,
  listMerchantUsers,
  createMerchantUser,
  updateMerchantUser,
  updateUser,
  updateBranch,
  setBranchStatus,
  userSessions,
  revokeUserSessions,
  mySessions,
  revokeMySession,
};
