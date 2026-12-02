import * as React from "react";
import { ArrowRightLeft, CheckCircle2, ScanLine } from "lucide-react";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Page, Card, ErrorNote, SuccessNote, KeyValue, KeyValueGrid } from "@/components/natex/page";
import { StatusPill } from "@/components/natex/status-pill";
import { useAuth } from "@/components/auth-provider";
import { useBranches, useParcelForTransfer, useTransferPackage } from "@/queries/transport";
import { apiMessage } from "@/lib/api";

export default function OpsTransfer() {
  const { session } = useAuth();
  const [awb, setAwb] = React.useState("");
  const [destinationHubId, setDestinationHubId] = React.useState("");
  const [reason, setReason] = React.useState("");
  const [confirming, setConfirming] = React.useState(false);
  const [problem, setProblem] = React.useState<string | null>(null);
  const [success, setSuccess] = React.useState<string | null>(null);
  const parcelQuery = useParcelForTransfer(awb.trim().toUpperCase());
  const branches = useBranches();
  const parcel = parcelQuery.data?.parcel;
  const myHubId = session?.user.branchId ?? "";
  const destinations = (branches.data ?? []).filter((branch) => branch.id !== myHubId && branch.status === "active" && branch.type === "hub");

  const transfer = useTransferPackage({
    onSuccess: (result) => {
      const row = result as { destinationHubName?: string };
      setProblem(null);
      setSuccess(`Transfer recorded. The parcel is now At Exchange Hub for ${row.destinationHubName ?? "the selected hub"}. Bag it onward through Bagging.`);
      setConfirming(false);
      setReason("");
      setDestinationHubId("");
    },
    onError: (message) => {
      setConfirming(false);
      setProblem(message);
    },
  });

  const lookupError = parcelQuery.error ? apiMessage(parcelQuery.error, "The tracking number could not be found.") : null;
  const canSubmit = Boolean(parcel && destinationHubId && reason.trim().length >= 5 && !transfer.isPending);

  return (
    <Page
      title="Transfer package"
      description="Move a parcel that has completed inbound processing at this hub to a different hub. The transfer is recorded with its source, destination, reason, operator and time; the original route is never rewritten."
    >
      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_400px]">
        <Card title="Scan package" description="Scan or enter one tracking number. Only parcels currently accountable to your hub and at the destination hub can be transferred.">
          <div className="flex flex-col gap-4">
            <Field label="tracking number" hint="The scanner may submit directly into this field.">
              <div className="relative">
                <ScanLine className="pointer-events-none absolute left-3 top-3 size-4 text-muted-foreground" aria-hidden />
                <Input
                  value={awb}
                  onChange={(event) => { setAwb(event.target.value.toUpperCase()); setProblem(null); setSuccess(null); setConfirming(false); }}
                  placeholder="NX0000000001"
                  className="pl-9 font-mono"
                  autoFocus
                />
              </div>
            </Field>
            {lookupError ? <ErrorNote>{lookupError}</ErrorNote> : null}
            {parcel ? (
              <div className="rounded-lg border border-border bg-muted/20 p-4">
                <div className="mb-3 flex items-center justify-between gap-3">
                  <span className="font-mono text-[13px] font-semibold">{parcel.awb}</span>
                  <StatusPill status={parcel.status} />
                </div>
                <KeyValueGrid>
                  <KeyValue label="Consignee">{parcel.consigneeName}</KeyValue>
                  <KeyValue label="Current hub">{myHubId || parcel.branchId}</KeyValue>
                  <KeyValue label="Original route">{parcel.originBranchId ? `${parcel.originBranchId} → current hub` : "Recorded in custody history"}</KeyValue>
                  <KeyValue label="Eligibility">{parcel.status === "AtDestHub" ? "Ready for transfer" : "Not eligible"}</KeyValue>
                </KeyValueGrid>
              </div>
            ) : null}
          </div>
        </Card>

        <Card title="New destination" description="Choose the hub that will receive the onward bag and continue delivery.">
          <div className="flex flex-col gap-4">
            <Field label="destination hub">
              <Select value={destinationHubId} onChange={(event) => setDestinationHubId(event.target.value)} disabled={!parcel}>
                <option value="">Select a destination hub</option>
                {destinations.map((branch) => <option key={branch.id} value={branch.id}>{branch.code} · {branch.name}</option>)}
              </Select>
            </Field>
            <Field label="mandatory reason" hint="Explain why the parcel is being redirected, for example: consignee serviceable from Mannar hub.">
              <Textarea value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Why is this parcel being transferred?" disabled={!parcel} className="min-h-[110px]" />
            </Field>
            <div className="rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-[12px] leading-relaxed text-muted-foreground">
              The source hub remains accountable until the onward bag is physically received. The receiving hub will then inbound it normally and the parcel can proceed to a runsheet.
            </div>
            {confirming ? (
              <div className="rounded-lg border border-brand/30 bg-brand/5 p-3">
                <p className="text-[13px] font-medium">Confirm transfer to {destinations.find((branch) => branch.id === destinationHubId)?.name ?? "the selected hub"}?</p>
                <p className="mt-1 text-[12px] text-muted-foreground">This creates a permanent operational record and changes the tracking display to At Exchange Hub.</p>
                <div className="mt-3 flex justify-end gap-2">
                  <Button variant="outline" size="sm" onClick={() => setConfirming(false)}>Cancel</Button>
                  <Button size="sm" pending={transfer.isPending} onClick={() => transfer.mutate({ awb: parcel!.awb, destinationHubId, reason: reason.trim() })}>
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
            {success ? <SuccessNote><CheckCircle2 className="mr-1 inline size-4" aria-hidden />{success}</SuccessNote> : null}
          </div>
        </Card>
      </div>

      <Card title="Workflow" description="Transfer does not delete or rewrite the Trinco → Jaffna custody history.">
        <div className="grid gap-3 text-[13px] text-muted-foreground sm:grid-cols-3">
          <div><Badge variant="good">1 · Source hub</Badge><p className="mt-2">Scan after inbound is complete and record the destination and reason.</p></div>
          <div><Badge variant="brand">2 · Exchange hub</Badge><p className="mt-2">Bagging and transit carry the parcel onward while the open transfer remains auditable.</p></div>
          <div><Badge variant="muted">3 · New hub</Badge><p className="mt-2">Mannar inbound scans the parcel and returns it to the ordinary destination-hub workflow.</p></div>
        </div>
      </Card>
    </Page>
  );
}
