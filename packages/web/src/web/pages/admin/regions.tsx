import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MapPin, Pencil, Plus, Trash2, Trophy } from "lucide-react";
import { orpc, apiMessage } from "@/lib/api";
import { colomboToday } from "@/lib/format";
import { Page, Card, ErrorNote } from "@/components/natex/page";
import { Button } from "@/components/ui/button";
import { Input, Field } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Badge } from "@/components/ui/badge";

interface RegionRow {
  id: string;
  name: string;
  managerUserId: string | null;
  managerName: string | null;
  branches: Array<{ id: string; code: string; name: string; type: string }>;
  status: string;
}

export default function AdminRegions() {
  const regions = useQuery(orpc.identity.listRegions.queryOptions());
  const branches = useQuery(orpc.identity.listBranches.queryOptions({ input: {} }));
  const staff = useQuery(orpc.identity.listOfficialStaffOptions.queryOptions());
  const today = colomboToday();
  const from = new Date(`${today}T12:00:00Z`);
  from.setUTCDate(from.getUTCDate() - 29);
  const fromDate = from.toISOString().slice(0, 10);
  const performance = useQuery(orpc.deliveryPerformance.riderDailyPerformance.queryOptions({ input: { fromDate, toDate: today } }));
  const [open, setOpen] = React.useState(false);
  const [editing, setEditing] = React.useState<RegionRow | null>(null);
  const queryClient = useQueryClient();
  const remove = useMutation({
    ...orpc.identity.removeRegion.mutationOptions(),
    onSuccess: () => { void queryClient.invalidateQueries(); },
  });
  const ranking = React.useMemo(() => {
    const items = (regions.data as RegionRow[] | undefined) ?? [];
    return items.map((region) => {
      const ids = new Set(region.branches.map((branch) => branch.id));
      const rows = (performance.data ?? []).filter((row) => ids.has(row.branchId));
      const assigned = rows.reduce((sum, row) => sum + row.assignedCount, 0);
      const delivered = rows.reduce((sum, row) => sum + row.deliveredByCutoff, 0);
      return { name: region.name, rate: assigned ? (delivered / assigned) * 100 : null, assigned, delivered };
    }).sort((a, b) => (b.rate ?? -1) - (a.rate ?? -1));
  }, [regions.data, performance.data]);

  return (
    <Page
      title="Region Management"
      description="Group active branches into operating regions and assign an accountable Regional Manager. Regional Managers only see data belonging to their assigned region."
      actions={<Button onClick={() => setOpen(true)}><Plus aria-hidden /> New region</Button>}
    >
      <div className="grid gap-4 md:grid-cols-3">
        <Card className="border-brand/40 bg-brand/5 md:col-span-2">
          <div className="flex items-start gap-3">
            <Trophy className="mt-0.5 size-5 text-brand" aria-hidden />
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-brand">Regional performance</p>
              <h2 className="mt-1 text-lg font-semibold">Success rate ranking</h2>
              <p className="mt-1 text-sm text-muted-foreground">Last 30 days, based on delivered-by-cutoff versus assigned parcels.</p>
              <div className="mt-4 grid gap-2 sm:grid-cols-2">{ranking.slice(0, 4).map((item, index) => <div key={item.name} className="flex items-center justify-between rounded-md border border-border/70 px-3 py-2 text-sm"><span><span className="mr-2 font-mono text-muted-foreground">#{index + 1}</span>{item.name}</span><span className="font-semibold">{item.rate == null ? "—" : `${item.rate.toFixed(1)}%`}</span></div>)}</div>
            </div>
          </div>
        </Card>
        <Card className="border-border">
          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">Network coverage</p>
          <p className="mt-2 text-3xl font-semibold">{regions.data?.length ?? 0}</p>
          <p className="text-sm text-muted-foreground">active regions configured</p>
        </Card>
      </div>

      {regions.error ? <ErrorNote>{apiMessage(regions.error, "Regions could not be loaded.")}</ErrorNote> : null}
      <div className="grid gap-4 lg:grid-cols-2">
        {(regions.data as RegionRow[] | undefined)?.map((item, index) => (
          <Card key={item.id} className="border-border">
            <div className="flex items-start justify-between gap-4">
              <div>
                <p className="text-xs font-mono text-muted-foreground">REGION {String(index + 1).padStart(2, "0")}</p>
                <h2 className="mt-1 text-lg font-semibold">{item.name}</h2>
              </div>
              <div className="flex items-center gap-2"><Badge variant={item.status === "active" ? "good" : "outline"}>{item.status}</Badge>{item.status === "active" ? <><Button variant="ghost" size="sm" aria-label={`Edit ${item.name}`} onClick={() => setEditing(item)}><Pencil aria-hidden /></Button><Button variant="ghost" size="sm" aria-label={`Remove ${item.name}`} onClick={() => { if (window.confirm(`Remove ${item.name}? The region will be deactivated and historical data will be preserved.`)) remove.mutate({ id: item.id }); }} disabled={remove.isPending}><Trash2 aria-hidden /></Button></> : null}</div>
            </div>
            <div className="mt-4 rounded-md border border-border/80 p-3">
              <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">Regional Manager</p>
              <p className="mt-1 font-medium">{item.managerName ?? "Not assigned"}</p>
            </div>
            <div className="mt-3 flex flex-wrap gap-2">
              {item.branches.map((branch) => <Badge key={branch.id} variant="outline"><MapPin className="mr-1 size-3" aria-hidden />{branch.name}</Badge>)}
            </div>
          </Card>
        ))}
      </div>
      {!regions.isLoading && !regions.data?.length ? <Card className="border-dashed"><p className="font-medium">No regions configured</p><p className="mt-1 text-sm text-muted-foreground">Create the first region to start assigning branches and regional visibility.</p></Card> : null}
      {open ? <RegionDialog branches={(branches.data ?? []) as Array<{ id: string; code: string; name: string }>} staff={(staff.data ?? []) as Array<{ id: string; name: string; roles: string[] }>} onClose={() => setOpen(false)} /> : null}
      {editing ? <RegionDialog region={editing} branches={(branches.data ?? []) as Array<{ id: string; code: string; name: string }>} staff={(staff.data ?? []) as Array<{ id: string; name: string; roles: string[] }>} onClose={() => setEditing(null)} /> : null}
    </Page>
  );
}

function RegionDialog({ region, branches, staff, onClose }: { region?: RegionRow; branches: Array<{ id: string; code: string; name: string }>; staff: Array<{ id: string; name: string; roles: string[] }>; onClose: () => void }) {
  const queryClient = useQueryClient();
  const [name, setName] = React.useState(region?.name ?? "");
  const [managerUserId, setManagerUserId] = React.useState(region?.managerUserId ?? "");
  const [branchIds, setBranchIds] = React.useState<string[]>(region?.branches.map((branch) => branch.id) ?? []);
  const create = useMutation({
    ...orpc.identity.createRegion.mutationOptions(),
    onSuccess: () => { void queryClient.invalidateQueries(); onClose(); },
  });
  const update = useMutation({
    ...orpc.identity.updateRegion.mutationOptions(),
    onSuccess: () => { void queryClient.invalidateQueries(); onClose(); },
  });
  const managers = staff.filter((member) => member.roles.includes("regional_manager"));
  const pending = create.isPending || update.isPending;
  const submit = () => region ? update.mutate({ id: region.id, name, managerUserId: managerUserId || null, branchIds }) : create.mutate({ name, managerUserId, branchIds });
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" role="dialog" aria-modal="true" aria-label={region ? "Edit region" : "Create region"}>
      <Card className="max-h-[90vh] w-full max-w-2xl overflow-y-auto border-border bg-background">
        <div className="flex items-start justify-between"><div><h2 className="text-xl font-semibold">{region ? "Edit region" : "Create region"}</h2><p className="mt-1 text-sm text-muted-foreground">Choose branches and an official RM account.</p></div><Button variant="ghost" onClick={onClose}>Close</Button></div>
        <div className="mt-5 grid gap-4 md:grid-cols-2">
          <Field label="Region name"><Input value={name} onChange={(event) => setName(event.target.value)} placeholder="Northern Region" /></Field>
          <Field label="Regional Manager" hint="Only active staff accounts with the RM role are eligible."><Select value={managerUserId} onChange={(event) => setManagerUserId(event.target.value)}><option value="">Select manager</option>{managers.map((member) => <option key={member.id} value={member.id}>{member.name}</option>)}</Select></Field>
        </div>
        <fieldset className="mt-5 rounded-md border border-border p-4"><legend className="px-1 text-sm font-medium">Branches in this region</legend><div className="grid gap-2 sm:grid-cols-2">{branches.map((branch) => <label key={branch.id} className="flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm"><input type="checkbox" checked={branchIds.includes(branch.id)} onChange={() => setBranchIds((current) => current.includes(branch.id) ? current.filter((id) => id !== branch.id) : [...current, branch.id])} /> <span>{branch.name}</span><span className="ml-auto font-mono text-xs text-muted-foreground">{branch.code}</span></label>)}</div></fieldset>
        {create.error || update.error ? <p className="mt-3 text-sm text-status-danger">{apiMessage(create.error ?? update.error, `Region could not be ${region ? "updated" : "created"}.`)}</p> : null}
        <div className="mt-5 flex justify-end gap-2"><Button variant="ghost" onClick={onClose}>Cancel</Button><Button disabled={!name.trim() || !managerUserId || !branchIds.length || pending} onClick={submit}>{pending ? (region ? "Saving…" : "Creating…") : (region ? "Save changes" : "Create region")}</Button></div>
      </Card>
    </div>
  );
}
