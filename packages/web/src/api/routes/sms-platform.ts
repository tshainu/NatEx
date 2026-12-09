import { z } from "zod";
import { smsPlatformProc, mutate } from "../middleware/pipeline";
import * as service from "../modules/sms-platform/service";

const recipient = z.object({
  phone: z.string(),
  displayName: z.string().nullable().optional(),
});

export const balance = smsPlatformProc
  .input(z.object({}))
  .handler(() => service.getBalance());
export const reload = smsPlatformProc
  .input(z.object({ amount: z.literal(2000) }))
  .handler(({ input, context }) =>
    mutate(
      context,
      input,
      {
        route: "smsPlatform.reload",
        entity: "sms_platform_balance",
        entityId: () => "main",
        action: "sms_platform.balance_reloaded",
      },
      () => service.reload(input.amount, context.principal),
    ),
  );
export const resolveRecipients = smsPlatformProc
  .input(
    z.object({
      numbers: z.string().max(5000).optional(),
      branchIds: z.array(z.string()).max(100).optional(),
      regionIds: z.array(z.string()).max(100).optional(),
      groups: z.array(z.string()).max(20).optional(),
      merchantIds: z.array(z.string()).max(10000).optional(),
      customerDistrict: z.string().max(80).optional(),
      customerScope: z
        .enum(["individual", "district", "region", "island"])
        .optional(),
    }),
  )
  .handler(({ input }) => service.resolveRecipients(input));
export const officialRecipientOptions = smsPlatformProc
  .input(z.object({}))
  .handler(() => service.officialRecipientOptions());
export const merchantRecipientOptions = smsPlatformProc
  .input(z.object({}))
  .handler(() => service.merchantRecipientOptions());
export const customerSearch = smsPlatformProc
  .input(z.object({ query: z.string().max(80) }))
  .handler(({ input }) => service.customerSearch(input.query));
export const send = smsPlatformProc
  .input(
    z.object({
      name: z.string().max(120),
      message: z.string().min(1).max(480),
      source: z.string().max(40).optional(),
      recipients: z.array(recipient).min(1).max(10000),
    }),
  )
  .handler(({ input, context }) =>
    mutate(
      context,
      input,
      {
        route: "smsPlatform.send",
        entity: "sms_platform_campaign",
        entityId: (r) => (r as { campaignId: string }).campaignId,
        action: "sms_platform.campaign_created",
        bucket: { capacity: 10, refillPerMinute: 10 },
      },
      () => service.createCampaign(input, context.principal),
    ),
  );
export const campaigns = smsPlatformProc
  .input(z.object({}))
  .handler(() => service.listCampaigns());
export const deliveryHistory = smsPlatformProc
  .input(z.object({}))
  .handler(() => service.deliveryHistory());
export const campaignRecipients = smsPlatformProc
  .input(z.object({ campaignId: z.string() }))
  .handler(({ input }) => service.listRecipients(input.campaignId));
export const templates = smsPlatformProc
  .input(z.object({}))
  .handler(() => service.listTemplates());
export const saveTemplate = smsPlatformProc
  .input(
    z.object({
      id: z.string().optional(),
      name: z.string().min(1).max(100),
      category: z.string().max(40),
      body: z.string().min(1).max(480),
      active: z.boolean().optional(),
    }),
  )
  .handler(({ input, context }) =>
    mutate(
      context,
      input,
      {
        route: "smsPlatform.saveTemplate",
        entity: "sms_platform_template",
        entityId: (r) => String(r),
        action: "sms_platform.template_saved",
      },
      () => service.upsertTemplate(input, context.principal),
    ),
  );
export const rules = smsPlatformProc
  .input(z.object({}))
  .handler(() => service.listRules());
export const saveRule = smsPlatformProc
  .input(
    z.object({
      category: z.string().max(40),
      audience: z.string().max(80),
      enabled: z.boolean(),
      filtersJson: z.string().max(2000).optional(),
    }),
  )
  .handler(({ input, context }) =>
    mutate(
      context,
      input,
      {
        route: "smsPlatform.saveRule",
        entity: "sms_platform_audience_rule",
        entityId: () => `${input.category}:${input.audience}`,
        action: "sms_platform.audience_rule_saved",
      },
      () =>
        service.saveRule(input, context.principal).then(() => ({ ok: true })),
    ),
  );
export const birthdaySettings = smsPlatformProc
  .input(z.object({}))
  .handler(() => service.birthdaySettings());
export const saveBirthdaySetting = smsPlatformProc
  .input(
    z.object({
      audience: z.enum(["staff", "merchants"]),
      enabled: z.boolean(),
      templateId: z.string().nullable().optional(),
    }),
  )
  .handler(({ input, context }) =>
    mutate(
      context,
      input,
      {
        route: "smsPlatform.saveBirthdaySetting",
        entity: "sms_platform_birthday_setting",
        entityId: () => input.audience,
        action: "sms_platform.birthday_setting_saved",
      },
      () =>
        service
          .saveBirthdaySetting(input, context.principal)
          .then(() => ({ ok: true })),
    ),
  );
export const birthdayRuns = smsPlatformProc
  .input(z.object({}))
  .handler(() => service.birthdayRuns());
export const report = smsPlatformProc
  .input(z.object({}))
  .handler(() => service.report());

export const smsPlatform = {
  balance,
  reload,
  resolveRecipients,
  officialRecipientOptions,
  merchantRecipientOptions,
  customerSearch,
  send,
  campaigns,
  deliveryHistory,
  campaignRecipients,
  templates,
  saveTemplate,
  rules,
  saveRule,
  birthdaySettings,
  saveBirthdaySetting,
  birthdayRuns,
  report,
};
