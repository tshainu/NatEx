import * as React from "react";
import { ArrowRightLeft, CheckCircle2, ScanLine, X, XCircle } from "lucide-react";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Page, Card, ErrorNote } from "@/components/natex/page";
import { useAuth } from "@/components/auth-provider";
import { useBranches, useTransferPackage } from "@/queries/transport";

type BatchResult = {
  destinationHubName?: string | null;
  results?: Array<{ awb: string; outcome: "transferred" | "rejected"; reason?: string }>;
};

export default function OpsTransfer() {
  const { session } = useAuth();
  const [scanInput, setScanInput] = React.useState("");
  const [awbs, setAwbs] = React.useState<string[]>([]);
  const [destinationHubId, setDestinationHubId] = React.useState("");
  const [reason, setReason] = React.useState("");
  const [confirming, setConfirming] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);
  const [batchResult, setBatchResult] = React.useState<BatchResult | null>(null);
  const branches = useBranches();
  const myHubId = session?.user.branchId ?? "";
  const destinations = (branches.data ?? []).filter((branch) => branch.id !== myHubId && branch.status === "active" && branch.type === "hub");

  const addScannedPackages = React.useCallback(() => {
    const scanned = scanInput.split(/[\s,;]+/).map((value) => value.trim().toUpperCase()).filter(Boolean);
    if (!scanned.length) return;
    setAwbs((current) => [...new Set([...current, ...scanned])].slice(0, 100));
    setScanInput("");
    setProblem(null);
    setBatchResult(null);
    setConfirming(false);
  }, [scanInput]);

  const transfer = useTransferPackage({
    onSuccess: (result) => {
      const batch = result as BatchResult;
      setProblem(null);
      setBatchResult(batch);
      setScanInput("");
      setAwbs([]);
      setConfirming(false);
      setReason("");
      setDestinationHubId("");
    },
    onError: (message) => {
      setConfirming(false);
      setProblem(message);
    },
  });

  const canSubmit = awbs.length > 0 && Boolean(destinationHubId) && reason.trim().length >= 5 && !transfer.isPending;
  const transferred = batchResult?.results?.filter((item) => item.outcome === "transferred") ?? [];
  const rejected = batchResult?.results?.filter((item) => item.outcome === "rejected") ?? [];

  return (
    <Page
      title="Transfer package"
      description="Move one or more parcels that have completed inbound processing at this hub to a different hub. Each parcel is validated and audited separately; the original route is never rewritten."
    >
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_400px]">
        <Card title="Scan packages" description="Scan one tracking number at a time. After each scan, the field clears automatically and the parcel is added to the list below.">
          <div className="flex flex-col gap-4">
            <label className="text-sm font-medium" htmlFor="transfer-awbs">tracking numbers</label>
            <div className="flex gap-2">
              <div className="relative min-w-0 flex-1">
              <ScanLine className="pointer-events-none absolute left-3 top-3 size-4 text-muted-foreground" aria-hidden />
              <Input id="transfer-awbs" value={scanInput} onChange={(event) => setScanInput(event.target.value.toUpperCase())} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); addScannedPackages(); } }} placeholder="NX0000000001" className="pl-9 font-mono" autoFocus />
              </div>
              <Button type="button" variant="outline" onClick={addScannedPackages} disabled={!scanInput.trim()}>Add</Button>
            </div>
            <p className="text-xs text-muted-foreground">{awbs.length} package{awbs.length === 1 ? "" : "s"} added. Maximum 100 per transfer batch.</p>
            {awbs.length ? <div className="max-h-36 overflow-auto rounded-lg border border-border bg-muted/20 p-2">{awbs.map((value, index) => <div key={value} className="flex items-center justify-between gap-2 border-b border-border/60 px-2 py-1 text-[11px] last:border-0"><span className="font-mono">{index + 1}. {value}</span><button type="button" className="rounded p-0.5 text-muted-foreground hover:bg-destructive/10 hover:text-destructive" aria-label={`Remove ${value}`} onClick={() => setAwbs((current) => current.filter((item) => item !== value))}><X className="size-3" aria-hidden /></button></div>)}</div> : <p className="rounded-lg border border-dashed border-border p-3 text-center text-xs text-muted-foreground">No packages added yet.</p>}
          </div>
        </Card>

        <Card title="New destination" description="Choose the hub that will receive the onward bag and continue delivery.">
          <div className="flex flex-col gap-4">
            <Field label="destination hub">
              <Select value={destinationHubId} onChange={(event) => setDestinationHubId(event.target.value)} disabled={!awbs.length}>
                <option value="">Select a destination hub</option>
                {destinations.map((branch) => <option key={branch.id} value={branch.id}>{branch.code} · {branch.name}</option>)}
              </Select>
            </Field>
            <div><label className="mb-1.5 block text-sm font-medium" htmlFor="transfer-reason">mandatory reason</label><Textarea id="transfer-reason" value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Why are these parcels being transferred?" disabled={!awbs.length} className="min-h-[110px]" /><p className="mt-1 text-xs text-muted-foreground">At least 5 characters. The same reason is recorded for each accepted parcel.</p></div>
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-[12px] leading-relaxed text-muted-foreground">
              The source hub remains accountable until the onward bag is physically received. The receiving hub will then inbound each parcel normally.
            </div>
            {confirming ? (
              <div className="rounded-lg border border-brand/30 bg-brand/5 p-3">
                <p className="text-[13px] font-medium">Confirm transfer of {awbs.length} package{awbs.length === 1 ? "" : "s"}?</p>
                <p className="mt-1 text-[12px] text-muted-foreground">Each AWB is checked independently. Valid parcels will show At Exchange Hub; rejected parcels will include a reason.</p>
                <div className="mt-3 flex justify-end gap-2">
                  <Button variant="outline" size="sm" onClick={() => setConfirming(false)}>Cancel</Button>
                  <Button size="sm" pending={transfer.isPending} onClick={() => transfer.mutate({ awbs, destinationHubId, reason: reason.trim() })}>
                    <ArrowRightLeft aria-hidden /> Confirm transfer
                  </Button>
                </div>
              </div>
            ) : (
              <Button disabled={!canSubmit} onClick={() => { setProblem(null); setConfirming(true); }}>
                <ArrowRightLeft aria-hidden /> Review transfer
              </Button>
            )}
            {problem ? <ErrorNote>{problem}</ErrorNote> : null}
          </div>
        </Card>
      </div>

      {batchResult ? <Card title="Transfer results" description={`Destination: ${batchResult.destinationHubName ?? "selected hub"}`}>
        <div className="mb-4 flex flex-wrap gap-2"><Badge variant="good"><CheckCircle2 className="mr-1 inline size-3" aria-hidden />{transferred.length} transferred</Badge>{rejected.length ? <Badge variant="muted"><XCircle className="mr-1 inline size-3" aria-hidden />{rejected.length} rejected</Badge> : null}</div>
        <div className="divide-y divide-border rounded-lg border border-border text-sm">{batchResult.results?.map((item) => <div key={item.awb} className="flex flex-col gap-1 px-3 py-2 sm:flex-row sm:items-center sm:justify-between"><span className="font-mono">{item.awb}</span>{item.outcome === "transferred" ? <span className="text-emerald-600">Transferred · At Exchange Hub</span> : <span className="text-destructive">Rejected: {item.reason}</span>}</div>)}</div>
      </Card> : null}

      <Card title="Workflow" description="Transfer does not delete or rewrite the Trinco → Jaffna custody history.">
        <div className="grid gap-3 text-[13px] text-muted-foreground sm:grid-cols-3">
          <div><Badge variant="good">1 · Source hub</Badge><p className="mt-2">Scan after inbound is complete and record the destination and reason for the batch.</p></div>
          <div><Badge variant="brand">2 · Exchange hub</Badge><p className="mt-2">Bagging and transit carry accepted parcels onward while each transfer remains auditable.</p></div>
          <div><Badge variant="muted">3 · New hub</Badge><p className="mt-2">The destination hub inbound-scans each parcel and returns it to the ordinary destination-hub workflow.</p></div>
        </div>
      </Card>
    </Page>
  );
}
