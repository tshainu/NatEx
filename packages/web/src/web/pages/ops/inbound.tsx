import * as React from "react";
import { PackageCheck, AlertTriangle, RotateCcw, Eye } from "lucide-react";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Page, Card, ErrorNote, SuccessNote, KeyValue, KeyValueGrid } from "@/components/natex/page";
import { MetricTile } from "@/components/natex/metric-tile";
import { DataTable, MonoCell, type Column } from "@/components/natex/data-table";
import { TabStrip, useTabParam } from "@/components/natex/tab-strip";
import { dateTime, since } from "@/lib/format";
import { useAuth } from "@/components/auth-provider";
import { BagStatusBadge } from "./bagging";
import { useBag, useBagReceive, useBags, useInboundBags, useTransportCounts } from "@/queries/transport";

/**
 * Inbound bags — the two-party hub receipt (§7).
 *
 * The receipt takes four inputs a human has to supply honestly: the seal number
 * actually found on the bag, the tracking numbers actually scanned out of it, who handed it
 * over and who took it. Any disagreement with the origin hub's manifest — a
 * wrong seal, a missing parcel, a parcel that was never manifested — is written
 * out as an exception rather than corrected quietly.
 *
 * Note this is the *hub-to-hub* receipt. The rider-bag receipt (PickedUp →
 * AtOriginHub) is the separate Hub receipt screen.
 */

interface ReceiptResult {
  received: { awb: string }[];
  duplicates: { awb: string }[];
  missing: { awb: string; reason: string }[];
  unexpected: { awb: string; reason: string }[];
  sealMatched: boolean;
  exceptionsRaised: number;
}

interface InboundRow {
  id: string;
  code: string;
  sealNumber: string | null;
  status: string;
  itemCount: number;
  originHubName: string;
  destHubName: string;
  tripCode: string | null;
  tripStatus: string | null;
  sealedAt: Date | string | null;
}

interface HistoryRow extends InboundRow {
  receivedAt: Date | string | null;
}

const SEAL_OUTLINE_GRADIENTS = [
  "from-emerald-400 via-cyan-400 to-blue-500",
  "from-amber-400 via-rose-400 to-violet-500",
  "from-lime-400 via-emerald-500 to-teal-500",
  "from-fuchsia-400 via-pink-500 to-orange-400",
] as const;

export default function OpsInbound() {
  const { session } = useAuth();

  const [bagId, setBagId] = React.useState<string | null>(null);
  const [scanText, setScanText] = React.useState("");
  const [seal, setSeal] = React.useState("");
  const [releasedBy, setReleasedBy] = React.useState("");
  const [receivedBy, setReceivedBy] = React.useState(session?.user.name ?? "");
  const [inboundSearch, setInboundSearch] = React.useState("");
  const [historySearch, setHistorySearch] = React.useState("");
  const [historyStatus, setHistoryStatus] = React.useState<"all" | "received" | "reconciled">("all");
  const [historyBagId, setHistoryBagId] = React.useState<string | null>(null);
  const [historyParcelSearch, setHistoryParcelSearch] = React.useState("");
  const [result, setResult] = React.useState<ReceiptResult | null>(null);
  const [problem, setProblem] = React.useState<string | null>(null);
  const [viewCleared, setViewCleared] = React.useState(false);
  const [sealOutlineGradient] = React.useState(
    () => SEAL_OUTLINE_GRADIENTS[Math.floor(Math.random() * SEAL_OUTLINE_GRADIENTS.length)],
  );

  const counts = useTransportCounts();
  const inbound = useInboundBags();
  const historyBags = useBags(["received", "reconciled"]);
  const bag = useBag(bagId);
  const historyBag = useBag(historyBagId);
  const detail = bag.data ?? null;
  const historyDetail = historyBag.data ?? null;
  const [activeTab, setActiveTab] = useTabParam("tab", ["queue", "history"] as const, "queue");

  const scanned = React.useMemo(
    () =>
      Array.from(
        new Set(
          scanText
            .split(/[\s,;]+/)
            .map((s) => s.trim().toUpperCase())
            .filter(Boolean),
        ),
      ),
    [scanText],
  );

  const receive = useBagReceive({
    onSuccess: (data) => {
      setResult(data as ReceiptResult);
      setProblem(null);
      setScanText("");
      setSeal("");
      setReleasedBy("");
      setBagId(null);
    },
    onError: (message) => {
      setResult(null);
      setProblem(message);
    },
  });

  const columns: Column<InboundRow>[] = [
    { key: "code", header: "Seal number", width: "w-[130px]", cell: (r) => <MonoCell>{r.sealNumber ?? "Not sealed"}</MonoCell> },
    {
      key: "seal",
      header: "Seal on manifest",
      width: "w-[140px]",
      cell: (r) => <MonoCell>{r.sealNumber ?? "—"}</MonoCell>,
    },
    { key: "from", header: "From", cell: (r) => r.originHubName },
    {
      key: "trip",
      header: "Trip",
      width: "w-[130px]",
      cell: (r) => <MonoCell>{r.tripCode ?? "—"}</MonoCell>,
    },
    {
      key: "items",
      header: "Manifested",
      width: "w-[110px]",
      align: "right",
      cell: (r) => <MonoCell>{r.itemCount}</MonoCell>,
    },
    {
      key: "sealed",
      header: "Sealed",
      width: "w-[120px]",
      cell: (r) => <span className="text-muted-foreground">{since(r.sealedAt)}</span>,
    },
    {
      key: "status",
      header: "Status",
      width: "w-[110px]",
      cell: (r) => <BagStatusBadge status={r.status} />,
    },
  ];

  const rows = (inbound.data ?? []) as unknown as InboundRow[];
  const visibleRows = React.useMemo(() => {
    if (viewCleared) return [];
    const term = inboundSearch.trim().toLowerCase();
    if (!term) return rows;
    return rows.filter((row) =>
      [row.code, row.sealNumber, row.tripCode, row.originHubName, row.destHubName, row.status]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(term)),
    );
  }, [inboundSearch, rows, viewCleared]);
  const manifest = (detail?.items ?? []).filter((i) => !i.removedAt);
  const historyRows = (historyBags.data ?? []) as unknown as HistoryRow[];
  const visibleHistoryRows = React.useMemo(() => {
    const term = historySearch.trim().toLowerCase();
    return historyRows.filter((row) => {
      if (historyStatus !== "all" && row.status !== historyStatus) return false;
      if (!term) return true;
      return [row.code, row.sealNumber, row.tripCode, row.originHubName, row.destHubName, row.status]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(term));
    });
  }, [historyRows, historySearch, historyStatus]);
  const historyManifest = React.useMemo(() => {
    const term = historyParcelSearch.trim().toLowerCase();
    return (historyDetail?.items ?? []).filter((item) =>
      !item.removedAt && (!term || item.awb.toLowerCase().includes(term)),
    );
  }, [historyDetail?.items, historyParcelSearch]);
  const historyColumns: Column<HistoryRow>[] = [
    { key: "seal", header: "Seal number", width: "w-[140px]", cell: (r) => <MonoCell>{r.sealNumber ?? "—"}</MonoCell> },
    { key: "from", header: "From", cell: (r) => r.originHubName },
    { key: "trip", header: "Trip", width: "w-[140px]", cell: (r) => <MonoCell>{r.tripCode ?? "—"}</MonoCell> },
    { key: "parcels", header: "Parcels", width: "w-[90px]", align: "right", cell: (r) => <MonoCell>{r.itemCount}</MonoCell> },
    { key: "received", header: "Received", width: "w-[150px]", cell: (r) => <span className="text-muted-foreground">{dateTime(r.receivedAt)}</span> },
    { key: "status", header: "Status", width: "w-[120px]", cell: (r) => <BagStatusBadge status={r.status} /> },
  ];
  const sealDisagrees =
    Boolean(seal.trim()) &&
    Boolean(detail?.bag.sealNumber) &&
    seal.trim().toUpperCase() !== detail!.bag.sealNumber!.toUpperCase();

  return (
    <Page
      title="Inbound bags"
      description="Receive a bag that has arrived from another hub. Enter the seal you actually found and scan what is actually inside — the system compares both against the origin hub's manifest and raises an exception for every disagreement."
      actions={
        <Button type="button" variant="outline" size="sm" onClick={() => { setViewCleared((cleared) => !cleared); setBagId(null); setResult(null); setProblem(null); }} title="This only changes the current view; it does not delete Inbound Bags records.">
          {viewCleared ? <Eye className="size-3.5" /> : <RotateCcw className="size-3.5" />}
          {viewCleared ? "Restore view" : "Clear view"}
        </Button>
      }
    >
      <div className="grid gap-4 sm:grid-cols-3">
        <MetricTile
          label="Bags inbound"
          value={viewCleared ? 0 : rows.length}
          hint="In transit to your hub, not yet received."
        />
        <MetricTile
          label="Awaiting reconciliation"
          value={counts.data?.bagsAwaitingReconciliation ?? "—"}
          hint="Received with a variance still open."
        />
        <MetricTile
          label="Open exceptions"
          value={counts.data?.openExceptions ?? "—"}
          hint="Across your branch."
        />
      </div>

      <TabStrip
        label="Inbound bags views"
        tabs={[{ id: "queue" as const, label: "Inbound queue", badge: rows.length }, { id: "history" as const, label: "History", badge: historyRows.length }]}
        value={activeTab}
        onChange={setActiveTab}
      />

      {activeTab === "queue" ? <div id="panel-queue" role="tabpanel" aria-labelledby="tab-queue" className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_400px]">
        <div className="flex min-w-0 flex-col gap-5">
          <Card
            title="Expected at your hub"
            description="Click a bag to open its receipt."
            bodyClassName="p-0"
          >
            <DataTable
              columns={columns}
              rows={visibleRows}
              rowKey={(r) => r.id}
              loading={inbound.isLoading}
              error={inbound.error ? "The inbound queue is unavailable right now." : null}
              filters={
                <Field label="Search inbound bags" className="min-w-[260px] flex-1">
                  <Input
                    value={inboundSearch}
                    onChange={(e) => setInboundSearch(e.target.value)}
                    placeholder="Seal, trip or origin hub"
                    aria-label="Search inbound bags"
                  />
                </Field>
              }
              emptyTitle={viewCleared ? "Inbound view cleared" : inboundSearch.trim() ? "No matching inbound bags" : "Nothing inbound"}
              emptyDescription={viewCleared ? "Records are preserved. Select Restore view to show them again." : inboundSearch.trim() ? "Try another seal, trip or origin hub." : "Bags appear here once the origin hub seals them and despatches the Transit trip carrying them to you."}
              onRowClick={(r) => {
                setBagId(r.id);
                setResult(null);
                setProblem(null);
              }}
              rowClassName={(r) => (r.id === bagId ? "bg-brand/8" : undefined)}
              className="rounded-none border-0"
            />
          </Card>

          {detail ? (
            <Card
              title={`Manifest for seal ${detail.bag.sealNumber ?? "not sealed"}`}
              description={`What ${detail.originHubName} says it sent. Scan the bag out against this.`}
              bodyClassName="p-0"
            >
              <ul className="divide-y divide-border">
                {manifest.map((i) => {
                  const hit = scanned.includes(i.awb.toUpperCase());
                  return (
                    <li key={i.id} className="flex items-center gap-3 px-5 py-2.5">
                      <span className="flex-1 font-mono text-[13px] font-medium">{i.awb}</span>
                      <span className="text-[12px] text-muted-foreground">
                        bagged {dateTime(i.scannedAt)}
                      </span>
                      <Badge variant={hit ? "good" : "muted"}>
                        {hit ? "Scanned" : "Not scanned"}
                      </Badge>
                    </li>
                  );
                })}
                {manifest.length === 0 ? (
                  <li className="px-5 py-5 text-[13px] text-muted-foreground">
                    This bag's manifest is empty, which is itself a variance — receive it and the
                    exception will say so.
                  </li>
                ) : null}
              </ul>
            </Card>
          ) : null}

          {result ? (
            <Card
              title="Last receipt"
              description="The record written. Variances are already in the Ops exception queue."
            >
              <div className="flex flex-col gap-4">
                <div className="flex flex-wrap gap-2">
                  <Badge variant={result.sealMatched ? "good" : "bad"}>
                    {result.sealMatched ? "Seal matched" : "Seal mismatch"}
                  </Badge>
                  <Badge variant="good">{result.received.length} received</Badge>
                  <Badge variant={result.missing.length ? "bad" : "muted"}>
                    {result.missing.length} missing
                  </Badge>
                  <Badge variant={result.unexpected.length ? "warn" : "muted"}>
                    {result.unexpected.length} unexpected
                  </Badge>
                  <Badge variant={result.exceptionsRaised ? "warn" : "muted"}>
                    {result.exceptionsRaised} exception
                    {result.exceptionsRaised === 1 ? "" : "s"} raised
                  </Badge>
                </div>
                {result.received.length ? (
                  <div>
                    <p className="label-xs mb-1.5 text-muted-foreground">
                      Received — now at your hub
                    </p>
                    <p className="font-mono text-[12px] leading-relaxed text-status-good">
                      {result.received.map((r) => r.awb).join(", ")}
                    </p>
                  </div>
                ) : null}
                {result.missing.length ? (
                  <div>
                    <p className="label-xs mb-1.5 text-status-bad">
                      Manifested but never scanned here
                    </p>
                    <ul className="flex flex-col gap-1.5">
                      {result.missing.map((m) => (
                        <li key={m.awb} className="text-[12px]">
                          <span className="font-mono font-medium">{m.awb}</span>
                          <span className="text-muted-foreground"> — {m.reason}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                {result.unexpected.length ? (
                  <div>
                    <p className="label-xs mb-1.5 text-status-warn">
                      Scanned here but not on the manifest
                    </p>
                    <ul className="flex flex-col gap-1.5">
                      {result.unexpected.map((m) => (
                        <li key={m.awb} className="text-[12px]">
                          <span className="font-mono font-medium">{m.awb}</span>
                          <span className="text-muted-foreground"> — {m.reason}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            </Card>
          ) : null}
        </div>

        <div className="flex flex-col gap-4">
          {detail ? (
            <Card
              title={`Receive seal ${detail.bag.sealNumber ?? "not sealed"}`}
              description={`${detail.originHubName} → ${detail.destHubName}`}
            >
              <div className="flex flex-col gap-4">
                <KeyValueGrid>
                  <KeyValue label="Manifested" mono>
                    {manifest.length}
                  </KeyValue>
                  <KeyValue label="Scanned now" mono>
                    {scanned.length}
                  </KeyValue>
                </KeyValueGrid>

                <Field
                  label="Seal found on the bag"
                  hint="Type what is physically written on the seal, not what the manifest says."
                  error={sealDisagrees ? "This does not match the manifest — a seal mismatch exception will be raised." : null}
                >
                  <div className={`rounded-md bg-gradient-to-r ${sealOutlineGradient} p-[1.5px]`}>
                    <Input
                      value={seal}
                      required
                      onChange={(e) => setSeal(e.target.value.toUpperCase())}
                      placeholder="SL-004821"
                      className="border-0 bg-background font-mono"
                    />
                  </div>
                </Field>

                <Field label="tracking numbers scanned out of the bag" hint="One per line.">
                  <Textarea
                    value={scanText}
                    onChange={(e) => setScanText(e.target.value)}
                    placeholder={"NX0000000001\nNX0000000002"}
                    className="min-h-[150px] font-mono text-[13px]"
                  />
                </Field>

                <Field label="Released by" hint="The driver or hub staffer handing the bag over.">
                  <Input
                    value={releasedBy}
                    onChange={(e) => setReleasedBy(e.target.value)}
                    placeholder="Driver's name"
                  />
                </Field>

                <Field label="Received by" hint="You, unless someone else physically took it.">
                  <Input
                    value={receivedBy}
                    onChange={(e) => setReceivedBy(e.target.value)}
                    placeholder="Your name"
                  />
                </Field>

                <Button
                  disabled={!seal.trim() || releasedBy.trim().length < 2 || !detail.canReceive}
                  pending={receive.isPending}
                  onClick={() =>
                    receive.mutate({
                      bagId: detail.bag.id,
                      scannedAwbs: scanned,
                      sealNumber: seal.trim(),
                      releasedByName: releasedBy.trim(),
                      receivedByName: receivedBy.trim() || null,
                    })
                  }
                >
                  <PackageCheck aria-hidden />
                  Record receipt
                </Button>

                {!detail.canReceive ? (
                  <ErrorNote>
                    This bag cannot be received at your branch — it is either not in transit, or it
                    is addressed to a different hub.
                  </ErrorNote>
                ) : null}

                {scanned.length === 0 ? (
                  <p className="text-[12px] text-muted-foreground">
                    Recording a receipt with nothing scanned is allowed and will raise a missing
                    exception for every manifested parcel. Do it only if the bag really was empty.
                  </p>
                ) : null}

                {problem ? <ErrorNote>{problem}</ErrorNote> : null}
              </div>
            </Card>
          ) : (
            <Card title="No bag selected">
              <p className="text-[13px] leading-relaxed text-muted-foreground">
                Pick an inbound bag on the left. The receipt needs the seal you found, the labels
                you scanned and the names of both parties before it will record anything.
              </p>
            </Card>
          )}

          <Card title="Why two parties">
            <p className="flex gap-2 text-[13px] leading-relaxed text-muted-foreground">
              <AlertTriangle className="mt-0.5 size-4 shrink-0 text-status-warn" aria-hidden />
              <span>
                §7 of the specification forbids a silent correction. Both names are recorded, the
                seal is compared, and every parcel that does not reconcile becomes an exception
                someone has to close by hand.
              </span>
            </p>
          </Card>

          {receive.isSuccess && !problem ? (
            <SuccessNote>Receipt recorded against the bag and every parcel in it.</SuccessNote>
          ) : null}
        </div>
      </div> : <div id="panel-history" role="tabpanel" aria-labelledby="tab-history" className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_400px]">
        <Card title="Inbound history" description="Received and reconciled bags at your hub. Select a bag to view its parcels." bodyClassName="p-0">
          <DataTable
            columns={historyColumns}
            rows={visibleHistoryRows}
            rowKey={(r) => r.id}
            loading={historyBags.isLoading}
            error={historyBags.error ? "Inbound history is unavailable right now." : null}
            filters={<>
              <Field label="Search history" className="min-w-[240px] flex-1">
                <Input value={historySearch} onChange={(e) => setHistorySearch(e.target.value)} placeholder="Seal, trip or origin hub" aria-label="Search inbound history" />
              </Field>
              <Field label="Status" className="w-[170px]">
                <Select value={historyStatus} onChange={(e) => setHistoryStatus(e.target.value as typeof historyStatus)} aria-label="Filter inbound history by status">
                  <option value="all">All statuses</option>
                  <option value="received">Received</option>
                  <option value="reconciled">Reconciled</option>
                </Select>
              </Field>
            </>}
            emptyTitle={historySearch.trim() || historyStatus !== "all" ? "No matching historical bags" : "No inbound history"}
            emptyDescription="Received and reconciled bags will appear here after a hub receipt is recorded."
            onRowClick={(row) => { setHistoryBagId(row.id); setHistoryParcelSearch(""); }}
            rowClassName={(row) => row.id === historyBagId ? "bg-brand/8" : undefined}
            className="rounded-none border-0"
          />
        </Card>

        <div className="flex flex-col gap-4">
          {historyDetail ? <Card title={`Parcels in ${historyDetail.bag.sealNumber ?? "historical bag"}`} description={`${historyDetail.originHubName} → ${historyDetail.destHubName}${historyDetail.trip?.code ? ` · ${historyDetail.trip.code}` : ""}`} bodyClassName="p-0">
            <div className="border-b border-border px-5 py-3">
              <Field label="Search parcels">
                <Input value={historyParcelSearch} onChange={(e) => setHistoryParcelSearch(e.target.value)} placeholder="AWB" aria-label="Search parcels in historical bag" />
              </Field>
            </div>
            <ul className="divide-y divide-border">
              {historyManifest.length === 0 ? <li className="px-5 py-5 text-[13px] text-muted-foreground">{historyParcelSearch.trim() ? "No matching parcels." : "No parcels recorded in this bag."}</li> : historyManifest.map((item) => <li key={item.id} className="flex items-center gap-3 px-5 py-3"><MonoCell>{item.awb}</MonoCell><span className="ml-auto text-[12px] text-muted-foreground">{dateTime(item.scannedAt)}</span></li>)}
            </ul>
          </Card> : <Card title="No historical bag selected"><p className="text-[13px] leading-relaxed text-muted-foreground">Select a received or reconciled bag to list its parcels.</p></Card>}
        </div>
      </div>}
    </Page>
  );
}
