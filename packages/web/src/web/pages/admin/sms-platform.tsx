import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiMessage, orpc } from "@/lib/api";
import { DISTRICTS } from "@/lib/address";
import { Page, Card, ErrorNote, SuccessNote } from "@/components/natex/page";
import { Button } from "@/components/ui/button";
import { Input, Textarea, Field } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";
import { Dialog } from "@/components/ui/dialog";

const TABS = [
  "Compose",
  "Templates",
  "Broadcast rules",
  "Birthday automation",
  "Reports",
  "Delivery history",
] as const;
type Tab = (typeof TABS)[number];
type BranchOption = {
  id: string;
  code?: string | null;
  name?: string | null;
  type?: string | null;
};
type RegionOption = { id: string; name: string };
type MerchantOption = {
  id: string;
  name: string;
  phone: string;
  address: string;
  district: string;
};

export default function SmsPlatform() {
  const [tab, setTab] = React.useState<Tab>("Compose");
  const balance = useQuery(
    orpc.smsPlatform.balance.queryOptions({ input: {} }),
  );
  const availableBalance = balance.data?.balance ?? 2000;
  return (
    <Page
      title="SMS Platform"
      description="Controlled SMS campaigns, templates, audience rules, birthday automation and delivery monitoring."
      actions={
        <div className="flex items-center gap-1.5 rounded-md border border-brand/40 bg-brand/10 px-2.5 py-1.5 text-right">
          <span className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            Balance
          </span>
          <span className="font-display text-sm font-semibold text-foreground">
            {availableBalance.toLocaleString()} SMS
          </span>
        </div>
      }
    >
      <div className="flex flex-wrap gap-2 border-b border-border pb-2">
        {TABS.map((item) => (
          <button
            key={item}
            type="button"
            onClick={() => setTab(item)}
            className={`rounded-md px-3 py-2 text-[13px] font-medium ${tab === item ? "bg-foreground text-background" : "text-muted-foreground hover:bg-muted"}`}
          >
            {item}
          </button>
        ))}
      </div>
      {tab === "Compose" ? <Compose balance={availableBalance} /> : null}
      {tab === "Templates" ? <Templates /> : null}
      {tab === "Broadcast rules" ? <Rules /> : null}
      {tab === "Birthday automation" ? <Birthday /> : null}
      {tab === "Reports" ? <Reports /> : null}
      {tab === "Delivery history" ? <History /> : null}
    </Page>
  );
}

function CheckRow({
  checked,
  onChange,
  children,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  children: React.ReactNode;
}) {
  return (
    <label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-[13px] hover:bg-muted">
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => onChange(e.target.checked)}
        className="size-4 accent-brand"
      />
      {children}
    </label>
  );
}
function optionLabel(option: BranchOption) {
  return [option.code, option.name].filter(Boolean).join(" · ") || option.id;
}

function Compose({ balance }: { balance: number }) {
  const qc = useQueryClient();
  const [numbers, setNumbers] = React.useState("");
  const [groups, setGroups] = React.useState<string[]>([]);
  const [branchIds, setBranchIds] = React.useState<string[]>([]);
  const [regionIds, setRegionIds] = React.useState<string[]>([]);
  const [merchantIds, setMerchantIds] = React.useState<string[]>([]);
  const [customerScope, setCustomerScope] = React.useState<
    "individual" | "district" | "region" | "island" | ""
  >("");
  const [customerDistrict, setCustomerDistrict] = React.useState("");
  const [message, setMessage] = React.useState("");
  const [notice, setNotice] = React.useState<string | null>(null);
  const [problem, setProblem] = React.useState<string | null>(null);
  const [selectorOpen, setSelectorOpen] = React.useState(false);
  const [selectorTab, setSelectorTab] = React.useState<"Official" | "Merchant">(
    "Official",
  );
  const official = useQuery(
    orpc.smsPlatform.officialRecipientOptions.queryOptions({ input: {} }),
  );
  const merchants = useQuery(
    orpc.smsPlatform.merchantRecipientOptions.queryOptions({ input: {} }),
  );
  const resolve = useMutation(
    orpc.smsPlatform.resolveRecipients.mutationOptions(),
  );
  const send = useMutation(
    orpc.smsPlatform.send.mutationOptions({
      onSuccess: (r) => {
        setNotice(`SMS queued for ${r.recipientCount} recipients.`);
        setProblem(null);
        setNumbers("");
        setMessage("");
        void qc.invalidateQueries({ queryKey: orpc.smsPlatform.balance.key() });
        void qc.invalidateQueries({
          queryKey: orpc.smsPlatform.campaigns.key(),
        });
      },
      onError: (e) => {
        setProblem(apiMessage(e, "SMS could not be queued."));
        setNotice(null);
      },
    }),
  );
  const submit = async () => {
    setProblem(null);
    const recipients = await resolve.mutateAsync({
      numbers,
      groups,
      branchIds,
      regionIds,
      merchantIds,
      customerScope: customerScope || undefined,
      customerDistrict: customerDistrict || undefined,
    });
    send.mutate({
      name: "SMS broadcast",
      source: "manual",
      message,
      recipients,
    });
  };
  const branchOptions = (official.data?.branches ?? []) as BranchOption[];
  const regionOptions = (official.data?.regions ?? []) as RegionOption[];
  const merchantOptions = (merchants.data ?? []) as MerchantOption[];
  const merchantGroups = Object.entries(
    merchantOptions.reduce<Record<string, MerchantOption[]>>((groups, merchant) => {
      (groups[merchant.district] ??= []).push(merchant);
      return groups;
    }, {}),
  ).sort(([a], [b]) => a.localeCompare(b));
  const toggle = (values: string[], value: string, checked: boolean) =>
    checked
      ? [...new Set([...values, value])]
      : values.filter((item) => item !== value);
  return (
    <div className="grid gap-5 lg:grid-cols-[1.1fr_.9fr]">
      <Card
        title="Compose SMS"
        description="Enter numbers directly or use the + selector for official staff, regions, hubs and merchants."
      >
        <div className="flex flex-col gap-4">
          <Field
            label="Contact numbers"
            hint="Sri Lankan numbers; comma, space or semicolon separated."
          >
            <div className="flex items-start gap-2">
              <Textarea
                className="min-h-24 flex-1"
                value={numbers}
                onChange={(e) => setNumbers(e.target.value)}
                placeholder="0771234567, 0711234567"
              />
              <Button
                type="button"
                variant="outline"
                className="mt-1 size-10 shrink-0 px-0 text-xl"
                aria-label="Add recipients"
                onClick={() => setSelectorOpen(true)}
              >
                +
              </Button>
            </div>
          </Field>
          <div className="rounded-md border border-border bg-muted/30 px-3 py-2 text-[12px] text-muted-foreground">
            {groups.length +
            branchIds.length +
            regionIds.length +
            merchantIds.length
              ? `${groups.length} group(s), ${regionIds.length} region(s), ${branchIds.length} hub/branch(es), ${merchantIds.length} merchant(s) selected`
              : "No structured recipients selected yet"}{" "}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="ml-2 h-7 px-2"
              onClick={() => setSelectorOpen(true)}
            >
              Choose recipients
            </Button>
          </div>
          <div className="grid gap-3 md:grid-cols-2">
            <Field label="Customer scope">
              <Select
                value={customerScope}
                onChange={(e) =>
                  setCustomerScope(e.target.value as typeof customerScope)
                }
              >
                <option value="">No customer targeting</option>
                <option value="individual">
                  Individual / selected contacts
                </option>
                <option value="district">District</option>
                <option value="region">Region</option>
                <option value="island">Island-wide</option>
              </Select>
            </Field>
            <Field label="District" hint="Used with district scope">
              <Select
                value={customerDistrict}
                onChange={(e) => setCustomerDistrict(e.target.value)}
              >
                <option value="">Select district</option>
                {DISTRICTS.map((district) => (
                  <option key={district} value={district}>
                    {district}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          <Field label="Message" hint={`${message.length}/480 characters`}>
            <Textarea
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              maxLength={480}
            />
          </Field>
          {problem ? <ErrorNote>{problem}</ErrorNote> : null}
          {notice ? <SuccessNote>{notice}</SuccessNote> : null}
          <div className="flex items-center justify-between gap-3">
            <span className="text-[12px] text-muted-foreground">
              Balance: {balance.toLocaleString()} · Reserved atomically.
            </span>
            <Button
              disabled={!message.trim() || resolve.isPending || send.isPending}
              pending={resolve.isPending || send.isPending}
              onClick={() => void submit()}
            >
              Queue SMS
            </Button>
          </div>
        </div>
      </Card>
      <Card
        title="Targeting options"
        description="All structured recipients are selected through the + modal."
      >
        <ul className="space-y-3 text-[13px] text-muted-foreground">
          <li>
            <Badge variant="outline">Official</Badge> Staff, regions and
            hubs/branches.
          </li>
          <li>
            <Badge variant="outline">Merchant</Badge> Active merchants grouped
            by district.
          </li>
          <li>
            <Badge variant="outline">Customers</Badge> Island-wide, district,
            region and parcel-contact targeting.
          </li>
          <li>
            <Badge variant="outline">Safety</Badge> Zero balance blocks
            queueing; development never contacts the gateway.
          </li>
        </ul>
      </Card>
      <Dialog
        open={selectorOpen}
        onOpenChange={setSelectorOpen}
        title="Choose recipients"
        description="Select one or more audiences using checkboxes."
        className="w-[720px]"
        footer={
          <div className="flex justify-end">
            <Button onClick={() => setSelectorOpen(false)}>Done</Button>
          </div>
        }
      >
        <div className="space-y-4">
          <div className="flex gap-2 border-b border-border pb-2">
            <button
              type="button"
              className={`rounded-md px-3 py-2 text-[13px] font-medium ${selectorTab === "Official" ? "bg-foreground text-background" : "text-muted-foreground hover:bg-muted"}`}
              onClick={() => setSelectorTab("Official")}
            >
              Official
            </button>
            <button
              type="button"
              className={`rounded-md px-3 py-2 text-[13px] font-medium ${selectorTab === "Merchant" ? "bg-foreground text-background" : "text-muted-foreground hover:bg-muted"}`}
              onClick={() => setSelectorTab("Merchant")}
            >
              Merchant
            </button>
          </div>
          {selectorTab === "Official" ? (
            <div className="grid gap-4 md:grid-cols-2">
              <div className="rounded-md border border-border p-3">
                <p className="mb-2 font-medium">Groups / audiences</p>
                <CheckRow
                  checked={groups.includes("staff")}
                  onChange={(v) => setGroups(toggle(groups, "staff", v))}
                >
                  Official staff
                </CheckRow>
                <CheckRow
                  checked={groups.includes("merchants")}
                  onChange={(v) => setGroups(toggle(groups, "merchants", v))}
                >
                  All merchants
                </CheckRow>
                <p className="mb-2 mt-4 font-medium">Regions</p>
                {regionOptions.map((item) => (
                  <CheckRow
                    key={item.id}
                    checked={regionIds.includes(item.id)}
                    onChange={(v) =>
                      setRegionIds(toggle(regionIds, item.id, v))
                    }
                  >
                    {item.name}
                  </CheckRow>
                ))}
              </div>
              <div className="rounded-md border border-border p-3">
                <p className="mb-2 font-medium">Hubs / branches</p>
                {branchOptions.map((item) => (
                  <CheckRow
                    key={item.id}
                    checked={branchIds.includes(item.id)}
                    onChange={(v) =>
                      setBranchIds(toggle(branchIds, item.id, v))
                    }
                  >
                    {optionLabel(item)}
                  </CheckRow>
                ))}
              </div>
            </div>
          ) : (
            <div className="space-y-3">
              {merchantGroups.map(([district, items]) => (
                <details
                  key={district}
                  className="rounded-md border border-border"
                  open
                >
                  <summary className="cursor-pointer px-3 py-2 font-medium">
                    {district}{" "}
                    <span className="text-[12px] text-muted-foreground">
                      ({items.length})
                    </span>
                  </summary>
                  <div className="border-t border-border p-2">
                    {items.map((item) => (
                      <CheckRow
                        key={item.id}
                        checked={merchantIds.includes(item.id)}
                        onChange={(v) =>
                          setMerchantIds(toggle(merchantIds, item.id, v))
                        }
                      >
                        {item.name}{" "}
                        <span className="text-muted-foreground">
                          · {item.phone}
                        </span>
                      </CheckRow>
                    ))}
                  </div>
                </details>
              ))}
              {!merchantGroups.length ? (
                <p className="text-[13px] text-muted-foreground">
                  No active merchants found.
                </p>
              ) : null}
            </div>
          )}
        </div>
      </Dialog>
    </div>
  );
}

function Templates() {
  const q = useQuery(orpc.smsPlatform.templates.queryOptions({ input: {} }));
  const [name, setName] = React.useState("");
  const [body, setBody] = React.useState("");
  const save = useMutation(
    orpc.smsPlatform.saveTemplate.mutationOptions({
      onSuccess: () => {
        setName("");
        setBody("");
        void q.refetch();
      },
    }),
  );
  return (
    <Card
      title="SMS templates"
      description="Versioned campaign, festival and birthday message copy."
    >
      <div className="mb-5 grid gap-3 md:grid-cols-[1fr_2fr_auto]">
        <Input
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="Template name"
        />
        <Input
          value={body}
          onChange={(e) => setBody(e.target.value)}
          placeholder="Message body"
        />
        <Button
          disabled={!name || !body}
          onClick={() =>
            save.mutate({ name, body, category: "broadcast", active: true })
          }
        >
          Add
        </Button>
      </div>
      <div className="divide-y divide-border">
        {q.data?.map((t) => (
          <div
            key={t.id}
            className="flex flex-wrap items-center justify-between gap-3 py-3"
          >
            <div>
              <p className="font-medium">
                {t.name} <Badge variant="muted">v{t.version}</Badge>
              </p>
              <p className="text-[12px] text-muted-foreground">{t.body}</p>
            </div>
            <Badge variant={t.active ? "good" : "muted"}>{t.category}</Badge>
          </div>
        ))}
      </div>
    </Card>
  );
}
function Rules() {
  const q = useQuery(orpc.smsPlatform.rules.queryOptions({ input: {} }));
  const save = useMutation(
    orpc.smsPlatform.saveRule.mutationOptions({ onSuccess: () => q.refetch() }),
  );
  return (
    <Card
      title="Broadcast and festival recipient rules"
      description="Enable or disable which audience types may receive each category of message."
    >
      <div className="divide-y divide-border">
        {(q.data ?? []).map((r) => (
          <div
            key={r.id}
            className="flex items-center justify-between gap-3 py-3"
          >
            <div>
              <p className="font-medium">
                {r.category} · {r.audience}
              </p>
              <p className="text-[12px] text-muted-foreground">
                Updated{" "}
                {r.updatedAt
                  ? new Date(r.updatedAt).toLocaleString()
                  : "not yet"}
              </p>
            </div>
            <Button
              variant="outline"
              size="sm"
              onClick={() =>
                save.mutate({
                  category: r.category,
                  audience: r.audience,
                  enabled: !r.enabled,
                })
              }
            >
              {r.enabled ? "Disable" : "Enable"}
            </Button>
          </div>
        ))}
      </div>
      {!q.data?.length ? (
        <p className="text-[13px] text-muted-foreground">
          No rules configured yet. Add rules through the audience configuration
          API.
        </p>
      ) : null}
    </Card>
  );
}
function Birthday() {
  const q = useQuery(
    orpc.smsPlatform.birthdaySettings.queryOptions({ input: {} }),
  );
  const runs = useQuery(
    orpc.smsPlatform.birthdayRuns.queryOptions({ input: {} }),
  );
  const save = useMutation(
    orpc.smsPlatform.saveBirthdaySetting.mutationOptions({
      onSuccess: () => q.refetch(),
    }),
  );
  return (
    <div className="grid gap-5 lg:grid-cols-2">
      <Card
        title="Birthday automation"
        description="Staff and merchant birthdays are deduplicated by date and recipient."
      >
        <div className="space-y-3">
          {(q.data ?? []).map((s) => (
            <div
              key={s.audience}
              className="flex items-center justify-between rounded-md border border-border p-3"
            >
              <span className="font-medium capitalize">{s.audience}</span>
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  save.mutate({
                    audience: s.audience as "staff" | "merchants",
                    enabled: !s.enabled,
                    templateId: s.templateId,
                  })
                }
              >
                {s.enabled ? "Enabled" : "Enable"}
              </Button>
            </div>
          ))}
        </div>
      </Card>
      <Card
        title="Automation monitor"
        description="Recent birthday execution records."
      >
        <div className="divide-y divide-border">
          {runs.data?.map((r) => (
            <div
              key={r.id}
              className="flex justify-between gap-3 py-2 text-[12px]"
            >
              <span>
                {r.runDate} · {r.audience} · {r.phone}
              </span>
              <Badge variant="muted">{r.state}</Badge>
            </div>
          ))}
          {!runs.data?.length ? (
            <p className="text-[13px] text-muted-foreground">
              No birthday sends recorded.
            </p>
          ) : null}
        </div>
      </Card>
    </div>
  );
}
function Reports() {
  const q = useQuery(orpc.smsPlatform.report.queryOptions({ input: {} }));
  return (
    <Card
      title="SMS reports"
      description="Attribution by sending user and automatic-message volume."
    >
      <div className="mb-4 rounded-md border border-border p-4">
        <p className="text-[12px] text-muted-foreground">Automatic SMS</p>
        <p className="text-2xl font-semibold">{q.data?.automaticSms ?? 0}</p>
      </div>
      <div className="divide-y divide-border">
        {q.data?.byUser.map((r) => (
          <div key={r.userId} className="flex justify-between py-3">
            <span>{r.userName}</span>
            <span className="font-mono">{Number(r.sms ?? 0)} SMS</span>
          </div>
        ))}
      </div>
    </Card>
  );
}
function History() {
  const q = useQuery(orpc.smsPlatform.campaigns.queryOptions({ input: {} }));
  return (
    <Card
      title="Delivery history"
      description="Campaign-level monitoring; open a campaign in the future for recipient-level delivery receipts."
    >
      <div className="divide-y divide-border">
        {q.data?.map((c) => (
          <div
            key={c.id}
            className="flex flex-wrap items-center justify-between gap-3 py-3"
          >
            <div>
              <p className="font-medium">{c.name}</p>
              <p className="text-[12px] text-muted-foreground">
                {c.createdByName} · {new Date(c.createdAt).toLocaleString()}
              </p>
            </div>
            <div className="flex items-center gap-2 text-[12px]">
              <Badge variant="muted">{c.recipientCount} queued</Badge>
              <Badge variant="good">{c.sentCount} sent</Badge>
              <Badge variant="outline">{c.failedCount} failed</Badge>
            </div>
          </div>
        ))}
        {!q.data?.length ? (
          <p className="text-[13px] text-muted-foreground">No campaigns yet.</p>
        ) : null}
      </div>
    </Card>
  );
}
