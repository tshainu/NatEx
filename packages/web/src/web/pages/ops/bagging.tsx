import * as React from "react";
import { PackagePlus, ScanLine as ScanIcon, Lock, Unlock, X } from "lucide-react";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Page, Card, ErrorNote, SuccessNote, KeyValue, KeyValueGrid } from "@/components/natex/page";
import { MetricTile } from "@/components/natex/metric-tile";
import { StatusPill } from "@/components/natex/status-pill";
import { DataTable, MonoCell, type Column } from "@/components/natex/data-table";
import { dateTime, grams, humanise, since } from "@/lib/format";
import { useAuth } from "@/components/auth-provider";
import {
  useBag,
  useBaggable,
  useBagCreate,
  useBagRemove,
  useBagScan,
  useBagSeal,
  useBagBreakSeal,
  useBags,
  useBranches,
  useTransportCounts,
} from "@/queries/transport";

/**
 * Bagging (§10 M2). A hub builds a bag for a destination, scans a burst of
 * labels into it, and seals it.
 *
 * Two rules from §7 drive the whole screen:
 *   - a scan burst returns a verdict *per label* — accepted, duplicate or
 *     rejected with a reason — never an all-or-nothing batch error;
 *   - what may happen next is decided by the server (`canScan`, `canSeal`),
 *     not inferred here, so the UI can never offer an illegal action.
 */

interface Verdict {
  awb: string;
  outcome: string;
  reason?: string;
  status?: string;
}

interface ScanResult {
  accepted: Verdict[];
  duplicates: Verdict[];
  rejected: Verdict[];
  itemCount: number;
}

const BAG_STATUS_VARIANT: Record<string, "muted" | "brand" | "warn" | "good"> = {
  open: "muted",
  sealed: "brand",
  in_transit: "warn",
  received: "good",
  reconciled: "good",
  cancelled: "muted",
};

export function BagStatusBadge({ status }: { status: string }) {
  return <Badge variant={BAG_STATUS_VARIANT[status] ?? "muted"}>{humanise(status)}</Badge>;
}

export default function OpsBagging() {
  const { session } = useAuth();
  const myBranchId = session?.user.branchId ?? "";

  const [activeBagId, setActiveBagId] = React.useState<string | null>(null);
  const [destHubId, setDestHubId] = React.useState("");
  const [scanText, setScanText] = React.useState("");
  const [readySearch, setReadySearch] = React.useState("");
  const [bagSearch, setBagSearch] = React.useState("");
  const [sealNumber, setSealNumber] = React.useState("");
  const [breakReason, setBreakReason] = React.useState("");
  const [scanResult, setScanResult] = React.useState<ScanResult | null>(null);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [problem, setProblem] = React.useState<string | null>(null);

  const counts = useTransportCounts();
  const branches = useBranches();
  const baggable = useBaggable();
  const bags = useBags(["open", "sealed"]);
  const bag = useBag(activeBagId);

  const detail = bag.data ?? null;
  const bagsAtYourHub = (bags.data ?? []).filter((row) => row.status === "open" || row.status === "sealed");
  const readyRows = React.useMemo(() => {
    const term = readySearch.trim().toLowerCase();
    if (!term) return baggable.data ?? [];
    return (baggable.data ?? []).filter((row) =>
      [row.awb, row.consigneeName, row.destinationBranchName, row.status]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(term)),
    );
  }, [baggable.data, readySearch]);
  const visibleBags = React.useMemo(() => {
    const term = bagSearch.trim().toLowerCase();
    if (!term) return bagsAtYourHub;
    return bagsAtYourHub.filter((row) =>
      [row.code, row.sealNumber, row.destHubName, row.status]
        .filter(Boolean)
        .some((value) => String(value).toLowerCase().includes(term)),
    );
  }, [bagSearch, bagsAtYourHub]);

  const awbs = React.useMemo(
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

  const fail = (message: string) => {
    setNotice(null);
    setProblem(message);
  };
  const ok = (message: string) => {
    setProblem(null);
    setNotice(message);
  };

  const createBag = useBagCreate({
    onSuccess: (row) => {
      setActiveBagId(row.id);
      setScanResult(null);
      ok("Open bag created with its seal number. Scan parcels into it, then seal the bag.");
    },
    onError: fail,
  });

  const scan = useBagScan({
    onSuccess: (result) => {
      const r = result as ScanResult;
      setScanResult(r);
      setScanText("");
      setProblem(null);
      setNotice(
        `${r.accepted.length} accepted, ${r.duplicates.length} already in the bag, ${r.rejected.length} refused.`,
      );
    },
    onError: fail,
  });

  const remove = useBagRemove({ onError: fail });

  const seal = useBagSeal({
    onSuccess: () => {
      setSealNumber("");
      ok("Bag sealed. It can now be loaded onto a Transit trip.");
    },
    onError: fail,
  });

  const breakSeal = useBagBreakSeal({
    onSuccess: () => {
      setBreakReason("");
      ok("Seal broken. An exception has been raised for the Ops queue.");
    },
    onError: fail,
  });

  // A bag goes somewhere else — your own hub is never a destination.
  const destinations = (branches.data ?? []).filter((b) => b.id !== myBranchId);

  const baggableColumns: Column<{
    id: string;
    awb: string;
    status: string;
    weightGrams: number | null;
    consigneeName: string;
    destinationBranchName: string | null;
    updatedAt: Date | string;
  }>[] = [
    { key: "awb", header: "Tracking number", width: "w-[140px]", cell: (r) => <MonoCell>{r.awb}</MonoCell> },
    {
      key: "status",
      header: "Status",
      width: "w-[120px]",
      cell: (r) => <StatusPill status={r.status} />,
    },
    { key: "consignee", header: "Consignee", cell: (r) => r.consigneeName },
    {
      key: "dest",
      header: "Destination hub / branch",
      cell: (r) => <span className="truncate text-muted-foreground">{r.destinationBranchName ?? "Unassigned"}</span>,
    },
    {
      key: "weight",
      header: "Weight",
      width: "w-[90px]",
      align: "right",
      cell: (r) => <MonoCell>{grams(r.weightGrams)}</MonoCell>,
    },
    {
      key: "waiting",
      header: "Waiting",
      width: "w-[110px]",
      cell: (r) => <span className="text-muted-foreground">{since(r.updatedAt)}</span>,
    },
  ];

  const itemColumns: Column<{
    id: string;
    awb: string;
    scannedAt: Date | string;
    scannedByName: string | null;
    removedAt: Date | string | null;
  }>[] = [
    { key: "awb", header: "Tracking number", width: "w-[140px]", cell: (r) => <MonoCell>{r.awb}</MonoCell> },
    {
      key: "scannedAt",
      header: "Scanned",
      width: "w-[150px]",
      cell: (r) => <span className="text-muted-foreground">{dateTime(r.scannedAt)}</span>,
    },
    { key: "by", header: "By", cell: (r) => r.scannedByName ?? "—" },
    {
      key: "action",
      header: "",
      width: "w-[90px]",
      align: "right",
      cell: (r) =>
        detail?.canScan && !r.removedAt ? (
          <Button
            variant="ghost"
            size="sm"
            pending={remove.isPending}
            onClick={() => {
              if (!activeBagId) return;
              remove.mutate({ bagId: activeBagId, awb: r.awb });
            }}
          >
            <X aria-hidden />
            Take out
          </Button>
        ) : r.removedAt ? (
          <span className="text-[12px] text-muted-foreground">Taken out</span>
        ) : null,
    },
  ];

  const liveItems = (detail?.items ?? []).filter((i) => !i.removedAt);

  return (
    <Page
      title="Bagging"
      description="Build a bag for one destination hub, scan a burst of labels into it, then seal it. Every label gets its own verdict and every scan — accepted, duplicate or refused — is written to the hub scan log."
      actions={
        detail ? (
          <>
            <Badge variant="outline">Seal</Badge>
            <span className="font-mono text-[14px] font-medium">{detail.bag.sealNumber ?? "Not sealed"}</span>
            <BagStatusBadge status={detail.bag.status} />
          </>
        ) : null
      }
    >
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <div className="rounded-lg bg-gradient-to-r from-emerald-400 via-cyan-400 to-blue-500 p-[1.5px]">
          <MetricTile
            className="h-full border-0"
            label="Bags open"
            value={counts.data?.bagsOpen ?? "—"}
            hint="Being built at your hub."
          />
        </div>
        <div className="rounded-lg bg-gradient-to-r from-amber-400 via-rose-400 to-violet-500 p-[1.5px]">
          <MetricTile
            className="h-full border-0"
            label="Sealed, not loaded"
            value={counts.data?.bagsSealed ?? "—"}
            hint="Waiting for a Transit trip."
          />
        </div>
        <div className="rounded-lg bg-gradient-to-r from-lime-400 via-emerald-500 to-teal-500 p-[1.5px]">
          <MetricTile
            className="h-full border-0"
            label="In transit"
            value={counts.data?.bagsInTransit ?? "—"}
            hint="On the road between hubs."
          />
        </div>
        <div className="rounded-lg bg-gradient-to-r from-fuchsia-400 via-pink-500 to-orange-400 p-[1.5px]">
          <MetricTile
            className="h-full border-0"
            label="Open exceptions"
            value={counts.data?.openExceptions ?? "—"}
            hint="In the Ops exception queue."
          />
        </div>
      </div>

      <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_380px]">
        <div className="flex min-w-0 flex-col gap-5">
          {detail ? (
            <Card
              title={`Inside seal ${detail.bag.sealNumber ?? "not sealed"}`}
              description={`${detail.originHubName} → ${detail.destHubName} · ${liveItems.length} parcel${liveItems.length === 1 ? "" : "s"}${detail.bag.sealNumber ? ` · seal ${detail.bag.sealNumber}` : ""}`}
              bodyClassName="p-0"
            >
              <DataTable
                columns={itemColumns}
                rows={detail.items}
                rowKey={(r) => r.id}
                loading={bag.isLoading}
                emptyTitle="Nothing scanned in yet"
                emptyDescription="Scan labels into the bag using the pad on the right, or click a row in the ready-to-bag list below."
                className="rounded-none border-0"
                dense
              />
            </Card>
          ) : null}

          {scanResult ? (
            <Card
              title="Last scan burst"
              description="One verdict per label. Nothing was silently dropped."
            >
              <div className="flex flex-col gap-4">
                <div className="flex flex-wrap gap-2">
                  <Badge variant="good">{scanResult.accepted.length} accepted</Badge>
                  <Badge variant="muted">{scanResult.duplicates.length} duplicate</Badge>
                  <Badge variant={scanResult.rejected.length ? "bad" : "muted"}>
                    {scanResult.rejected.length} refused
                  </Badge>
                </div>
                {scanResult.accepted.length ? (
                  <div>
                    <p className="label-xs mb-1.5 text-muted-foreground">
                      Accepted — moved to Bagged
                    </p>
                    <p className="font-mono text-[12px] leading-relaxed text-status-good">
                      {scanResult.accepted.map((v) => v.awb).join(", ")}
                    </p>
                  </div>
                ) : null}
                {scanResult.duplicates.length ? (
                  <div>
                    <p className="label-xs mb-1.5 text-muted-foreground">
                      Already in this bag — counted once
                    </p>
                    <p className="font-mono text-[12px] leading-relaxed text-muted-foreground">
                      {scanResult.duplicates.map((v) => v.awb).join(", ")}
                    </p>
                  </div>
                ) : null}
                {scanResult.rejected.length ? (
                  <div>
                    <p className="label-xs mb-1.5 text-muted-foreground">Refused</p>
                    <ul className="flex flex-col gap-1.5">
                      {scanResult.rejected.map((v) => (
                        <li key={v.awb} className="text-[12px]">
                          <span className="font-mono font-medium">{v.awb}</span>
                          <span className="text-muted-foreground"> — {v.reason}</span>
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
              </div>
            </Card>
          ) : null}

          <Card
            title="Ready to bag"
            description="At your hub, in a baggable state, not already held in a live bag."
            bodyClassName="p-0"
          >
            <DataTable
              columns={baggableColumns}
              rows={readyRows}
              rowKey={(r) => r.id}
              loading={baggable.isLoading}
              error={baggable.error ? "The ready-to-bag list is unavailable right now." : null}
              filters={
                <Field label="Search ready parcels" className="min-w-[240px] flex-1">
                  <Input
                    value={readySearch}
                    onChange={(e) => setReadySearch(e.target.value)}
                    placeholder="AWB, consignee or destination"
                    aria-label="Search ready parcels"
                  />
                </Field>
              }
              emptyTitle={readySearch.trim() ? "No matching ready parcels" : "Nothing is waiting to be bagged"}
              emptyDescription={readySearch.trim() ? "Try another tracking number, consignee or destination." : "Parcels appear here once they are received at this hub and are not already inside an open, sealed or in-transit bag."}
              onRowClick={(r) =>
                setScanText((current) =>
                  current.includes(r.awb) ? current : `${current}${current ? "\n" : ""}${r.awb}`,
                )
              }
              className="rounded-none border-0"
            />
          </Card>
        </div>

        <div className="flex flex-col gap-4">
          {detail?.canScan ? (
            <Card title="Scan into bag" description="Paste or scan a burst — duplicates are safe." className="border-emerald-500/70">
              <div className="flex flex-col gap-4">
                <Field label="tracking numbers" hint="One per line. Up to 300 per burst.">
                  <Textarea
                    value={scanText}
                    onChange={(e) => setScanText(e.target.value)}
                    placeholder={"NX0000000001\nNX0000000002"}
                    className="min-h-[180px] font-mono text-[13px]"
                  />
                </Field>
                <div className="flex items-center justify-between gap-3">
                  <span className="font-mono text-[12px] text-muted-foreground">
                    {awbs.length} label{awbs.length === 1 ? "" : "s"}
                  </span>
                  <Button
                    disabled={awbs.length === 0}
                    pending={scan.isPending}
                    onClick={() => {
                      if (!activeBagId) return;
                      scan.mutate({ bagId: activeBagId, awbs });
                    }}
                  >
                    <ScanIcon aria-hidden />
                    Scan burst
                  </Button>
                </div>
              </div>
            </Card>
          ) : null}

          {detail?.canSeal ? (
            <Card title="Seal the bag" description="§6: a bag cannot move without a seal.">
              <div className="flex flex-col gap-3">
                {detail.bag.sealNumber ? (
                  <Field label="Assigned seal number" hint="This seal was entered when the bag was opened.">
                    <Input value={detail.bag.sealNumber} readOnly className="font-mono bg-muted" />
                  </Field>
                ) : (
                  <Field label="Seal number" hint="The tamper-evident seal written on the bag.">
                    <Input
                      value={sealNumber}
                      onChange={(e) => setSealNumber(e.target.value.toUpperCase())}
                      placeholder="SL-004821"
                      className="font-mono"
                    />
                  </Field>
                )}
                <Button
                  disabled={(detail.bag.sealNumber ?? sealNumber).trim().length < 3}
                  pending={seal.isPending}
                  onClick={() => {
                    if (!activeBagId) return;
                    seal.mutate({
                      bagId: activeBagId,
                      sealNumber: (detail.bag.sealNumber ?? sealNumber).trim(),
                    });
                  }}
                >
                  <Lock aria-hidden />
                  Seal bag
                </Button>
              </div>
            </Card>
          ) : null}

          {detail && detail.bag.status === "sealed" ? (
            <Card
              title="Break the seal"
              description="Always an exception, never a quiet correction."
            >
              <div className="flex flex-col gap-3">
                <Field label="Reason" hint="At least five characters. Recorded against the bag.">
                  <Textarea
                    value={breakReason}
                    onChange={(e) => setBreakReason(e.target.value)}
                    placeholder="Wrong destination hub — parcel for Galle scanned in by mistake."
                    className="min-h-[72px]"
                  />
                </Field>
                <Button
                  variant="outline"
                  disabled={breakReason.trim().length < 5}
                  pending={breakSeal.isPending}
                  onClick={() => {
                    if (!activeBagId) return;
                    breakSeal.mutate({ bagId: activeBagId, reason: breakReason.trim() });
                  }}
                >
                  <Unlock aria-hidden />
                  Break seal
                </Button>
              </div>
            </Card>
          ) : null}

          {notice ? <SuccessNote>{notice}</SuccessNote> : null}
          {problem ? <ErrorNote>{problem}</ErrorNote> : null}

          <Card title="Open a bag" description="One destination hub per bag.">
            <div className="flex flex-col gap-3">
              <Field label="Destination hub" className="[&>span:first-child]:text-emerald-600">
                <Select value={destHubId} onChange={(e) => setDestHubId(e.target.value)}>
                  <option value="">Choose a hub…</option>
                  {destinations.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.name} ({b.code})
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="Seal number" hint="Required now. Enter the tamper-evident seal assigned to this bag.">
                <Input
                  value={sealNumber}
                  onChange={(e) => setSealNumber(e.target.value.toUpperCase())}
                  placeholder="SL-004821"
                  className="font-mono"
                />
              </Field>
              <Button
                disabled={!destHubId || sealNumber.trim().length < 3}
                pending={createBag.isPending}
                onClick={() => createBag.mutate({ destHubId, sealNumber: sealNumber.trim() })}
              >
                <PackagePlus aria-hidden />
                Open bag
              </Button>
            </div>
          </Card>

          <Card
            title="Bags at your hub"
            description="Open and sealed bags only; inbounded bags are hidden. Click one to work on it."
            bodyClassName="p-0"
          >
            <div className="border-b border-border px-5 py-3">
              <Field label="Search bags">
                <Input
                  value={bagSearch}
                  onChange={(e) => setBagSearch(e.target.value)}
                  placeholder="Seal, bag code or destination"
                  aria-label="Search bags at your hub"
                />
              </Field>
            </div>
            <ul className="divide-y divide-border">
              {bags.isLoading ? (
                <li className="px-5 py-4 text-[13px] text-muted-foreground">Loading…</li>
              ) : visibleBags.length === 0 ? (
                <li className="px-5 py-5 text-[13px] text-muted-foreground">
                  {bagSearch.trim() ? "No matching bags." : "No bag is being built here. Open one above."}
                </li>
              ) : (
                visibleBags.map((b) => (
                  <li key={b.id}>
                    <button
                      type="button"
                      onClick={() => {
                        setActiveBagId(b.id);
                        setScanResult(null);
                        setProblem(null);
                        setNotice(null);
                      }}
                      className={`flex w-full items-center gap-3 px-5 py-3 text-left transition-colors duration-120 hover:bg-accent ${
                        b.id === activeBagId ? "bg-brand/8" : ""
                      }`}
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block font-mono text-[13px] font-medium">{b.sealNumber ?? "Not sealed"}</span>
                        <span className="block truncate text-[12px] text-muted-foreground">
                          → {b.destHubName}
                        </span>
                      </span>
                      <span className="font-mono text-[13px]">{b.itemCount}</span>
                      <BagStatusBadge status={b.status} />
                    </button>
                  </li>
                ))
              )}
            </ul>
          </Card>

          {detail ? (
            <Card title="Bag record">
              <KeyValueGrid>
                <KeyValue label="Seal number" mono>
                  {detail.bag.sealNumber ?? "Not sealed"}
                </KeyValue>
                <KeyValue label="Seal" mono>
                  {detail.bag.sealNumber ?? "Not sealed"}
                </KeyValue>
                <KeyValue label="From">{detail.originHubName}</KeyValue>
                <KeyValue label="To">{detail.destHubName}</KeyValue>
                <KeyValue label="Opened">{dateTime(detail.bag.createdAt)}</KeyValue>
                <KeyValue label="Opened by">{detail.bag.createdByName ?? "—"}</KeyValue>
                <KeyValue label="Sealed">{dateTime(detail.bag.sealedAt)}</KeyValue>
                <KeyValue label="Sealed by">{detail.bag.sealedByName ?? "—"}</KeyValue>
                <KeyValue label="Trip" mono>
                  {detail.trip?.code ?? "Not loaded"}
                </KeyValue>
                <KeyValue label="Parcels" mono>
                  {liveItems.length}
                </KeyValue>
              </KeyValueGrid>
            </Card>
          ) : null}
        </div>
      </div>
    </Page>
  );
}
