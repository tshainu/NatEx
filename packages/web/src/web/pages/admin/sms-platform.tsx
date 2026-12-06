import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiMessage, orpc } from "@/lib/api";
import { DISTRICTS } from "@/lib/address";
import { Page, Card, ErrorNote, SuccessNote } from "@/components/natex/page";
import { Button } from "@/components/ui/button";
import { Input, Textarea, Field } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";

const TABS = ["Overview", "Compose", "Templates", "Broadcast rules", "Birthday automation", "Reports", "Delivery history"] as const;
type Tab = typeof TABS[number];
type BranchOption = { id: string; code?: string | null; name?: string | null; type?: string | null };
type RegionOption = { id: string; name: string };

export default function SmsPlatform() {
  const [tab, setTab] = React.useState<Tab>("Overview");
  const balance = useQuery(orpc.smsPlatform.balance.queryOptions({ input: {} }));
  const availableBalance = balance.data?.balance ?? 2000;
  return <Page title="SMS Platform" description="Controlled SMS campaigns, templates, audience rules, birthday automation and delivery monitoring.">
    <div className="relative flex items-center justify-between gap-4 rounded-lg border border-brand/40 bg-brand/10 p-4">
      <p className="max-w-xl text-[12px] text-muted-foreground">Campaign credits are reserved before queueing. Failed or suppressed sends are refunded automatically.</p>
      <div className="shrink-0 rounded-md border border-brand/50 bg-brand px-4 py-2 text-right text-brand-foreground shadow-sm">
        <p className="text-[10px] font-semibold uppercase tracking-wider">Available SMS</p>
        <p className="font-display text-xl font-bold leading-tight">{availableBalance.toLocaleString()}</p>
      </div>
    </div>
    <div className="flex flex-wrap gap-2 border-b border-border pb-2">{TABS.map((item) => <button key={item} type="button" onClick={() => setTab(item)} className={`rounded-md px-3 py-2 text-[13px] font-medium ${tab === item ? "bg-foreground text-background" : "text-muted-foreground hover:bg-muted"}`}>{item}</button>)}</div>
    {tab === "Overview" ? <Overview /> : null}
    {tab === "Compose" ? <Compose balance={availableBalance} /> : null}
    {tab === "Templates" ? <Templates /> : null}
    {tab === "Broadcast rules" ? <Rules /> : null}
    {tab === "Birthday automation" ? <Birthday /> : null}
    {tab === "Reports" ? <Reports /> : null}
    {tab === "Delivery history" ? <History /> : null}
  </Page>;
}

function Overview() {
  const campaigns = useQuery(orpc.smsPlatform.campaigns.queryOptions({ input: {} }));
  return <Card title="Campaign overview" description="Recent campaigns and their delivery state."><div className="grid gap-3 md:grid-cols-3"><Metric label="Campaigns" value={campaigns.data?.length ?? 0} /><Metric label="Queued recipients" value={campaigns.data?.reduce((n, c) => n + c.recipientCount, 0) ?? 0} /><Metric label="Sent" value={campaigns.data?.reduce((n, c) => n + c.sentCount, 0) ?? 0} /></div></Card>;
}
function Metric({ label, value }: { label: string; value: number }) { return <div className="rounded-md border border-border p-4"><p className="text-[12px] text-muted-foreground">{label}</p><p className="mt-1 text-2xl font-semibold">{value}</p></div>; }

function selectedValues(event: React.ChangeEvent<HTMLSelectElement>) { return Array.from(event.target.selectedOptions, (option) => option.value); }
function optionLabel(option: BranchOption) { return [option.code, option.name].filter(Boolean).join(" · ") || option.id; }

function Compose({ balance }: { balance: number }) {
  const qc = useQueryClient();
  const branches = useQuery(orpc.identity.listBranches.queryOptions({ input: {} }));
  const regions = useQuery(orpc.identity.listRegions.queryOptions());
  const [numbers, setNumbers] = React.useState("");
  const [groups, setGroups] = React.useState<string[]>([]);
  const [branchIds, setBranchIds] = React.useState<string[]>([]);
  const [regionIds, setRegionIds] = React.useState<string[]>([]);
  const [customerScope, setCustomerScope] = React.useState<"individual" | "district" | "region" | "island" | "">("");
  const [customerDistrict, setCustomerDistrict] = React.useState("");
  const [message, setMessage] = React.useState("");
  const [notice, setNotice] = React.useState<string | null>(null);
  const [problem, setProblem] = React.useState<string | null>(null);
  const resolve = useMutation(orpc.smsPlatform.resolveRecipients.mutationOptions());
  const send = useMutation(orpc.smsPlatform.send.mutationOptions({ onSuccess: (r) => { setNotice(`SMS queued for ${r.recipientCount} recipients.`); setProblem(null); setNumbers(""); setMessage(""); void qc.invalidateQueries({ queryKey: orpc.smsPlatform.balance.key() }); void qc.invalidateQueries({ queryKey: orpc.smsPlatform.campaigns.key() }); }, onError: (e) => { setProblem(apiMessage(e, "SMS could not be queued.")); setNotice(null); } }));
  const submit = async () => {
    setProblem(null);
    const recipients = await resolve.mutateAsync({ numbers, groups, branchIds, regionIds, customerScope: customerScope || undefined, customerDistrict: customerDistrict || undefined });
    send.mutate({ name: "SMS broadcast", source: "manual", message, recipients });
  };
  const branchOptions = (branches.data ?? []) as BranchOption[];
  const regionOptions = (regions.data ?? []) as RegionOption[];
  return <div className="grid gap-5 lg:grid-cols-[1.1fr_.9fr]"><Card title="Compose SMS" description="Enter one number or multiple numbers separated by commas, spaces or semicolons, then choose any structured audiences."><div className="flex flex-col gap-4">
    <Field label="Contact numbers" hint="Sri Lankan numbers; comma, space or semicolon separated."><Textarea value={numbers} onChange={(e) => setNumbers(e.target.value)} placeholder="0771234567, 0711234567" /></Field>
    <Field label="Groups / audiences" hint="Hold Ctrl/Cmd to select multiple groups."><Select multiple className="min-h-24 py-2" value={groups} onChange={(e) => setGroups(selectedValues(e))}><option value="staff">Staff</option><option value="merchants">Merchants</option></Select></Field>
    <div className="grid gap-3 md:grid-cols-2"><Field label="Hub / branch" hint="Hold Ctrl/Cmd to select multiple."><Select multiple className="min-h-24 py-2" value={branchIds} onChange={(e) => setBranchIds(selectedValues(e))}>{branchOptions.map((branch) => <option key={branch.id} value={branch.id}>{optionLabel(branch)}</option>)}</Select></Field><Field label="Region" hint="Hold Ctrl/Cmd to select multiple."><Select multiple className="min-h-24 py-2" value={regionIds} onChange={(e) => setRegionIds(selectedValues(e))}>{regionOptions.map((region) => <option key={region.id} value={region.id}>{region.name}</option>)}</Select></Field></div>
    <div className="grid gap-3 md:grid-cols-2"><Field label="Customer scope"><Select value={customerScope} onChange={(e) => setCustomerScope(e.target.value as typeof customerScope)}><option value="">No customer targeting</option><option value="individual">Individual / selected contacts</option><option value="district">District</option><option value="region">Region</option><option value="island">Island-wide</option></Select></Field><Field label="District" hint="Used with district scope"><Select value={customerDistrict} onChange={(e) => setCustomerDistrict(e.target.value)}><option value="">Select district</option>{DISTRICTS.map((district) => <option key={district} value={district}>{district}</option>)}</Select></Field></div>
    <Field label="Message" hint={`${message.length}/480 characters`}><Textarea value={message} onChange={(e) => setMessage(e.target.value)} maxLength={480} /></Field>{problem ? <ErrorNote>{problem}</ErrorNote> : null}{notice ? <SuccessNote>{notice}</SuccessNote> : null}<div className="flex items-center justify-between gap-3"><span className="text-[12px] text-muted-foreground">Balance: {balance.toLocaleString()} · Reserved atomically.</span><Button disabled={!message.trim() || resolve.isPending || send.isPending} pending={resolve.isPending || send.isPending} onClick={() => void submit()}>Queue SMS</Button></div>
  </div></Card><Card title="Targeting options" description="Structured selectors reduce targeting mistakes and support repeatable campaigns."><ul className="space-y-3 text-[13px] text-muted-foreground"><li><Badge variant="outline">Manual</Badge> Individual numbers and comma-separated lists.</li><li><Badge variant="outline">Groups</Badge> Select staff or merchant audiences.</li><li><Badge variant="outline">Customers</Badge> Select island-wide, district, region and parcel-contact targeting.</li><li><Badge variant="outline">Safety</Badge> Zero balance blocks queueing; development never contacts the gateway.</li></ul></Card></div>;
}

function Templates() { const q = useQuery(orpc.smsPlatform.templates.queryOptions({ input: {} })); const [name, setName] = React.useState(""); const [body, setBody] = React.useState(""); const save = useMutation(orpc.smsPlatform.saveTemplate.mutationOptions({ onSuccess: () => { setName(""); setBody(""); void q.refetch(); } })); return <Card title="SMS templates" description="Versioned campaign, festival and birthday message copy."><div className="mb-5 grid gap-3 md:grid-cols-[1fr_2fr_auto]"><Input value={name} onChange={(e) => setName(e.target.value)} placeholder="Template name" /><Input value={body} onChange={(e) => setBody(e.target.value)} placeholder="Message body" /><Button disabled={!name || !body} onClick={() => save.mutate({ name, body, category: "broadcast", active: true })}>Add</Button></div><div className="divide-y divide-border">{q.data?.map((t) => <div key={t.id} className="flex flex-wrap items-center justify-between gap-3 py-3"><div><p className="font-medium">{t.name} <Badge variant="muted">v{t.version}</Badge></p><p className="text-[12px] text-muted-foreground">{t.body}</p></div><Badge variant={t.active ? "good" : "muted"}>{t.category}</Badge></div>)}</div></Card>; }
function Rules() { const q = useQuery(orpc.smsPlatform.rules.queryOptions({ input: {} })); const save = useMutation(orpc.smsPlatform.saveRule.mutationOptions({ onSuccess: () => q.refetch() })); return <Card title="Broadcast and festival recipient rules" description="Enable or disable which audience types may receive each category of message."><div className="divide-y divide-border">{(q.data ?? []).map((r) => <div key={r.id} className="flex items-center justify-between gap-3 py-3"><div><p className="font-medium">{r.category} · {r.audience}</p><p className="text-[12px] text-muted-foreground">Updated {r.updatedAt ? new Date(r.updatedAt).toLocaleString() : "not yet"}</p></div><Button variant="outline" size="sm" onClick={() => save.mutate({ category: r.category, audience: r.audience, enabled: !r.enabled })}>{r.enabled ? "Disable" : "Enable"}</Button></div>)}</div>{!q.data?.length ? <p className="text-[13px] text-muted-foreground">No rules configured yet. Add rules through the audience configuration API.</p> : null}</Card>; }
function Birthday() { const q = useQuery(orpc.smsPlatform.birthdaySettings.queryOptions({ input: {} })); const runs = useQuery(orpc.smsPlatform.birthdayRuns.queryOptions({ input: {} })); const save = useMutation(orpc.smsPlatform.saveBirthdaySetting.mutationOptions({ onSuccess: () => q.refetch() })); return <div className="grid gap-5 lg:grid-cols-2"><Card title="Birthday automation" description="Staff and merchant birthdays are deduplicated by date and recipient."><div className="space-y-3">{(q.data ?? []).map((s) => <div key={s.audience} className="flex items-center justify-between rounded-md border border-border p-3"><span className="font-medium capitalize">{s.audience}</span><Button variant="outline" size="sm" onClick={() => save.mutate({ audience: s.audience as "staff" | "merchants", enabled: !s.enabled, templateId: s.templateId })}>{s.enabled ? "Enabled" : "Enable"}</Button></div>)}</div></Card><Card title="Automation monitor" description="Recent birthday execution records."><div className="divide-y divide-border">{runs.data?.map((r) => <div key={r.id} className="flex justify-between gap-3 py-2 text-[12px]"><span>{r.runDate} · {r.audience} · {r.phone}</span><Badge variant="muted">{r.state}</Badge></div>)}{!runs.data?.length ? <p className="text-[13px] text-muted-foreground">No birthday sends recorded.</p> : null}</div></Card></div>; }
function Reports() { const q = useQuery(orpc.smsPlatform.report.queryOptions({ input: {} })); return <Card title="SMS reports" description="Attribution by sending user and automatic-message volume."><div className="mb-4 rounded-md border border-border p-4"><p className="text-[12px] text-muted-foreground">Automatic SMS</p><p className="text-2xl font-semibold">{q.data?.automaticSms ?? 0}</p></div><div className="divide-y divide-border">{q.data?.byUser.map((r) => <div key={r.userId} className="flex justify-between py-3"><span>{r.userName}</span><span className="font-mono">{Number(r.sms ?? 0)} SMS</span></div>)}</div></Card>; }
function History() { const q = useQuery(orpc.smsPlatform.campaigns.queryOptions({ input: {} })); return <Card title="Delivery history" description="Campaign-level monitoring; open a campaign in the future for recipient-level delivery receipts."><div className="divide-y divide-border">{q.data?.map((c) => <div key={c.id} className="flex flex-wrap items-center justify-between gap-3 py-3"><div><p className="font-medium">{c.name}</p><p className="text-[12px] text-muted-foreground">{c.createdByName} · {new Date(c.createdAt).toLocaleString()}</p></div><div className="flex items-center gap-2 text-[12px]"><Badge variant="muted">{c.recipientCount} queued</Badge><Badge variant="good">{c.sentCount} sent</Badge><Badge variant="outline">{c.failedCount} failed</Badge></div></div>)}{!q.data?.length ? <p className="text-[13px] text-muted-foreground">No campaigns yet.</p> : null}</div></Card>; }
