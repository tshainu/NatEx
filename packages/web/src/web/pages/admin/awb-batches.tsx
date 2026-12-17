import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, Layers, Printer, Trash2, UserPlus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/dialog";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Card, Page } from "@/components/natex/page";
import { TabStrip, useTabParam } from "@/components/natex/tab-strip";
import { DataTable, type Column } from "@/components/natex/data-table";
import { client, orpc, apiMessage } from "@/lib/api";
import { downloadCsv } from "@/lib/csv";
import { useAuth } from "@/components/auth-provider";
import { awbRangeMatchesQuery } from "./awb-batch-search";

type AwbBatchList = Awaited<ReturnType<typeof client.awbBatches.list>>;
type BatchRow = AwbBatchList["batches"][number];
type MerchantOption = AwbBatchList["merchants"][number];
type LocationOption = AwbBatchList["locations"][number];
type BatchExport = Awaited<ReturnType<typeof client.awbBatches.labels>>;
type AssigneeType = "merchant" | "branch" | "hub";

type InventoryRow = {
  id: string;
  name: string;
  type: string;
  batchCount: number;
  issued: number;
  used: number;
  retired: number;
  unused: number;
};

type ExportKind = "csv" | "pdf";
const BATCH_TABS = ["register", "usage"] as const;
const EMPTY_BATCHES: BatchRow[] = [];
const EMPTY_MERCHANTS: MerchantOption[] = [];
const EMPTY_LOCATIONS: LocationOption[] = [];
const CARD_GRADIENTS = [
  "from-emerald-400 via-cyan-400 to-blue-500",
  "from-amber-400 via-rose-400 to-violet-500",
  "from-lime-400 via-emerald-500 to-teal-500",
  "from-fuchsia-400 via-pink-500 to-orange-400",
] as const;

function randomGradientOrder(): string[] {
  const gradients = [...CARD_GRADIENTS];
  for (let index = gradients.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(Math.random() * (index + 1));
    const current = gradients[index]!;
    gradients[index] = gradients[swapIndex]!;
    gradients[swapIndex] = current;
  }
  return gradients;
}

function GradientOutlineCard({
  gradient,
  className,
  ...props
}: React.ComponentProps<typeof Card> & { gradient: string }) {
  return (
    <div className={`rounded-lg bg-gradient-to-r ${gradient} p-[1.5px]`}>
      <Card {...props} className={`border-0 ${className ?? ""}`} />
    </div>
  );
}

function dateTime(value: string | Date): string {
  return new Date(value).toLocaleString("en-LK", {
    timeZone: "Asia/Colombo",
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    const entities: Record<string, string> = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[character]!;
  });
}

function assigneeTypeLabel(type: string | null): string {
  if (type === "merchant") return "Merchant";
  if (type === "branch") return "Branch";
  if (type === "hub") return "Hub";
  return "Planned / unassigned";
}

function formatSeriesId(seriesNumber: number): string {
  return `S-${String(seriesNumber).padStart(6, "0")}`;
}

function openPrintableBatch(popup: Window, data: BatchExport, unused: BatchExport["labels"]): void {
  const batch = data.batch;
  const items = unused
    .map((label) => `<li>${escapeHtml(label.awb)}</li>`)
    .join("");
  popup.opener = null;
  popup.document.open();
  popup.document.write(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(batch.batchCode)} — tracking number stickers</title>
<style>
  @page { size: A4; margin: 12mm; }
  * { box-sizing: border-box; }
  body { color: #111827; font: 12px Arial, sans-serif; margin: 0; }
  header { border-bottom: 2px solid #111827; margin-bottom: 12px; padding-bottom: 8px; }
  h1 { font-size: 19px; margin: 0 0 8px; }
  p { margin: 3px 0; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; }
  ol { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 5px; list-style: none; margin: 0; padding: 0; }
  li { border: 1px solid #9ca3af; border-radius: 3px; font: 11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; padding: 5px 4px; text-align: center; break-inside: avoid; }
  .empty { border: 1px solid #9ca3af; padding: 14px; }
  @media screen { body { margin: 20px auto; max-width: 900px; padding: 18px; } }
</style>
</head>
<body>
<header>
  <h1>NatEx — tracking number sticker series</h1>
  <p><strong>Series ID:</strong> <span class="mono">${escapeHtml(formatSeriesId(batch.seriesNumber))}</span></p>
  <p><strong>Batch:</strong> <span class="mono">${escapeHtml(batch.batchCode)}</span></p>
  <p><strong>Status:</strong> ${escapeHtml(batch.status)}</p>
  <p><strong>Assigned to:</strong> ${escapeHtml(batch.assigneeName ?? "Planned / unassigned")}</p>
  ${batch.assignedAt ? `<p><strong>Assigned by / at:</strong> ${escapeHtml(batch.assignedByName ?? "Admin")} · ${escapeHtml(dateTime(batch.assignedAt))}</p>` : ""}
  <p><strong>Range:</strong> <span class="mono">${escapeHtml(batch.awbStart)} — ${escapeHtml(batch.awbEnd)}</span></p>
  <p><strong>Unused at export:</strong> ${unused.length} of ${batch.labelCount} labels</p>
  <p><strong>Generated:</strong> ${escapeHtml(dateTime(batch.createdAt))}</p>
</header>
${unused.length ? `<ol>${items}</ol>` : '<p class="empty">All labels in this batch have been used for bookings.</p>'}
</body>
</html>`);
  popup.document.close();
  popup.focus();
  window.setTimeout(() => popup.print(), 250);
}

export default function AdminAwbBatches() {
  const { role } = useAuth();
  const mayRetire = role === "super_admin" || role === "nos_admin";
  const queryClient = useQueryClient();
  const [batchCount, setBatchCount] = React.useState("1");
  const [numbersPerBatch, setNumbersPerBatch] = React.useState("1000");
  const [startingTrackingNumber, setStartingTrackingNumber] = React.useState("NX4820000000");
  const [assignmentBatchId, setAssignmentBatchId] = React.useState("");
  const [assigneeType, setAssigneeType] = React.useState<AssigneeType>("merchant");
  const [assigneeId, setAssigneeId] = React.useState("");
  const [exporting, setExporting] = React.useState<{ id: string; kind: ExportKind } | null>(null);
  const [exportError, setExportError] = React.useState<string | null>(null);
  const [success, setSuccess] = React.useState<string | null>(null);
  const [seriesSearch, setSeriesSearch] = React.useState("");
  const [retirementBatch, setRetirementBatch] = React.useState<BatchRow | null>(null);
  const [activeTab, selectTab] = useTabParam("labelView", BATCH_TABS, "register");
  const [cardGradients] = React.useState(randomGradientOrder);
  const batchesQuery = useQuery(orpc.awbBatches.list.queryOptions());
  const batches = batchesQuery.data?.batches ?? EMPTY_BATCHES;
  const visibleBatches = React.useMemo(() => {
    const term = seriesSearch.trim().toLowerCase();
    if (!term) return batches;
    return batches.filter((batch) => {
      const identity = [
        formatSeriesId(batch.seriesNumber),
        String(batch.seriesNumber),
        batch.batchCode,
        batch.awbStart,
        batch.awbEnd,
        batch.merchantId,
        batch.merchantName,
        batch.assigneeId ?? "",
        batch.assigneeName ?? "",
      ].join(" ").toLowerCase();
      return identity.includes(term) || awbRangeMatchesQuery(term, batch.awbStart, batch.awbEnd);
    });
  }, [batches, seriesSearch]);
  const merchants = batchesQuery.data?.merchants ?? EMPTY_MERCHANTS;
  const locations = batchesQuery.data?.locations ?? EMPTY_LOCATIONS;
  const batchCountValue = Number(batchCount);
  const numbersPerBatchValue = Number(numbersPerBatch);
  const validBatchCount = Number.isInteger(batchCountValue) && batchCountValue >= 1 && batchCountValue <= 50;
  const validNumbersPerBatch = Number.isInteger(numbersPerBatchValue) && numbersPerBatchValue >= 1 && numbersPerBatchValue <= 50_000;
  const validStartingTrackingNumber = /^NX\d{10}$/i.test(startingTrackingNumber.trim());
  const validGeneration = validBatchCount && validNumbersPerBatch && batchCountValue * numbersPerBatchValue <= 50_000 && validStartingTrackingNumber;
  const plannedBatches = React.useMemo(() => batches.filter((batch) => batch.status === "planned"), [batches]);
  const availableTargets = React.useMemo(() => {
    if (assigneeType === "merchant") {
      return merchants.filter((merchant) => merchant.status === "active").map(({ id, name }) => ({ id, name }));
    }
    return locations
      .filter((location) => location.type === assigneeType)
      .map(({ id, name }) => ({ id, name }));
  }, [assigneeType, locations, merchants]);

  React.useEffect(() => {
    if (assignmentBatchId && plannedBatches.some((batch) => batch.id === assignmentBatchId)) return;
    setAssignmentBatchId(plannedBatches[0]?.id ?? "");
  }, [assignmentBatchId, plannedBatches]);

  React.useEffect(() => {
    if (assigneeId && availableTargets.some((target) => target.id === assigneeId)) return;
    setAssigneeId(availableTargets[0]?.id ?? "");
  }, [assigneeId, availableTargets]);

  const generateBatches = useMutation({
    mutationFn: (input: { count: number; numbersPerBatch: number; startingTrackingNumber: string }) => client.awbBatches.generate(input),
    onSuccess: async (created) => {
      const labels = created.reduce((total, batch) => total + batch.labelCount, 0);
      const firstSeries = created[0]?.seriesNumber;
      const lastSeries = created.at(-1)?.seriesNumber;
      const ids = firstSeries && lastSeries ? ` Series IDs ${formatSeriesId(firstSeries)}–${formatSeriesId(lastSeries)}.` : "";
      setSuccess(`Generated ${created.length} planned batch${created.length === 1 ? "" : "es"} (${labels.toLocaleString()} tracking number labels).${ids} Assign each batch when it is ready to issue.`);
      await queryClient.invalidateQueries({ queryKey: orpc.awbBatches.list.key() });
    },
  });

  const assignBatch = useMutation({
    mutationFn: () => client.awbBatches.assign({ batchId: assignmentBatchId, assigneeType, assigneeId }),
    onSuccess: async (batch) => {
      setSuccess(`${formatSeriesId(batch.seriesNumber)} (${batch.batchCode}) assigned to ${assigneeTypeLabel(batch.assigneeType)} · ${batch.assigneeName}.`);
      await queryClient.invalidateQueries({ queryKey: orpc.awbBatches.list.key() });
    },
  });

  const retireBatch = useMutation({
    mutationFn: (batchId: string) => client.awbBatches.retire({ batchId }),
    onSuccess: async (result) => {
      setSuccess(`Retired ${result.retiredCount.toLocaleString()} unused tracking number${result.retiredCount === 1 ? "" : "s"} from ${formatSeriesId(result.seriesNumber)} (${result.batchCode}). Booked numbers and batch history were preserved.`);
      setRetirementBatch(null);
      await queryClient.invalidateQueries({ queryKey: orpc.awbBatches.list.key() });
    },
  });

  const inventory = React.useMemo(() => {
    const rows: InventoryRow[] = [];
    const planned = batches.filter((batch) => batch.status === "planned");
    if (planned.length) {
      rows.push({
        id: "planned",
        name: "Planned / unassigned",
        type: "Planned",
        batchCount: planned.length,
        issued: planned.reduce((sum, batch) => sum + batch.labelCount, 0),
        used: planned.reduce((sum, batch) => sum + batch.usedCount, 0),
        retired: planned.reduce((sum, batch) => sum + batch.retiredCount, 0),
        unused: planned.reduce((sum, batch) => sum + batch.unusedCount, 0),
      });
    }

    const targets: { id: string; name: string; type: AssigneeType }[] = [
      ...merchants.map((merchant) => ({ id: merchant.id, name: merchant.name, type: "merchant" as const })),
      ...locations.map((location) => ({ id: location.id, name: location.name, type: location.type as AssigneeType })),
    ];
    for (const target of targets) {
      const owned = batches.filter((batch) => batch.assigneeType === target.type && batch.assigneeId === target.id);
      if (!owned.length) continue;
      rows.push({
        id: `${target.type}:${target.id}`,
        name: target.name,
        type: assigneeTypeLabel(target.type),
        batchCount: owned.length,
        issued: owned.reduce((sum, batch) => sum + batch.labelCount, 0),
        used: owned.reduce((sum, batch) => sum + batch.usedCount, 0),
        retired: owned.reduce((sum, batch) => sum + batch.retiredCount, 0),
        unused: owned.reduce((sum, batch) => sum + batch.unusedCount, 0),
      });
    }
    return rows;
  }, [batches, locations, merchants]);

  const exportBatch = async (batch: BatchRow, kind: ExportKind) => {
    setExportError(null);
    setExporting({ id: batch.id, kind });
    // Open synchronously from the click handler so browsers don't block the
    // print/PDF window while the authorized label details are being fetched.
    const popup = kind === "pdf" ? window.open("about:blank", "_blank") : null;
    if (kind === "pdf" && !popup) {
      setExportError("Allow pop-ups for NatEx to open the print / Save as PDF view.");
      setExporting(null);
      return;
    }
    try {
      const data = await client.awbBatches.labels({ batchId: batch.id });
      const unused = data.labels.filter((label) => !label.used);
      if (kind === "csv") {
        downloadCsv(
          `natex-${formatSeriesId(batch.seriesNumber)}-${batch.batchCode}-unused-tracking-numbers.csv`,
          ["Tracking number", "Series ID", "Batch code", "Tracking number series range", "Assignment type", "Assigned to", "Usage"],
          unused.map((label) => [
            label.awb,
            formatSeriesId(batch.seriesNumber),
            batch.batchCode,
            `${batch.awbStart} – ${batch.awbEnd}`,
            assigneeTypeLabel(batch.assigneeType),
            batch.assigneeName ?? "Planned / unassigned",
            "Unused — not booked",
          ]),
        );
      } else if (popup) {
        openPrintableBatch(popup, data, unused);
      }
      setSuccess(`${unused.length} unused label${unused.length === 1 ? "" : "s"} ready from ${formatSeriesId(batch.seriesNumber)} (${batch.batchCode}).`);
    } catch (error) {
      popup?.close();
      setExportError(apiMessage(error, "The label export failed."));
    } finally {
      setExporting(null);
    }
  };

  const columns: Column<BatchRow>[] = [
    {
      key: "seriesId",
      header: "Series ID",
      width: "w-[120px]",
      cell: (row) => <span className="font-mono font-semibold">{formatSeriesId(row.seriesNumber)}</span>,
    },
    {
      key: "range",
      header: "Tracking number series range",
      width: "w-[270px]",
      cell: (row) => <span className="font-mono text-[12px]">{row.awbStart} – {row.awbEnd}</span>,
    },
    {
      key: "batchCode",
      header: "Batch code",
      width: "w-[190px]",
      cell: (row) => <span className="font-mono font-semibold">{row.batchCode}</span>,
    },
    {
      key: "status",
      header: "Status",
      width: "w-[130px]",
      cell: (row) => <span className={row.status === "planned" ? "font-medium text-status-warn" : "font-medium"}>{row.status}</span>,
    },
    {
      key: "assignee",
      header: "Assigned to",
      width: "w-[260px]",
      cell: (row) => (
        <span>
          {row.assigneeName ?? "Planned / unassigned"}
          {row.assigneeType ? <span className="mt-0.5 block text-[11px] text-muted-foreground">{assigneeTypeLabel(row.assigneeType)}</span> : null}
          {row.assignedAt ? <span className="mt-0.5 block text-[11px] text-muted-foreground">Assigned by {row.assignedByName ?? "Admin"} · {dateTime(row.assignedAt)}</span> : null}
        </span>
      ),
    },
    {
      key: "used",
      header: "Used / retired / unused",
      align: "right",
      width: "w-[190px]",
      className: "font-mono",
      cell: (row) => `${row.usedCount.toLocaleString()} / ${row.retiredCount.toLocaleString()} / ${row.unusedCount.toLocaleString()}`,
    },
    {
      key: "created",
      header: "Created by / date",
      width: "w-[190px]",
      cell: (row) => (
        <span>
          {row.createdByName}
          <span className="mt-0.5 block text-[11px] text-muted-foreground">{dateTime(row.createdAt)}</span>
        </span>
      ),
    },
    {
      key: "export",
      header: "Export remaining",
      width: "w-[230px]",
      cell: (row) => (
        <div className="flex items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="outline"
            pending={exporting?.id === row.id && exporting.kind === "csv"}
            disabled={exporting !== null || row.unusedCount === 0}
            onClick={() => void exportBatch(row, "csv")}
            aria-label={`Download unused tracking numbers for ${row.batchCode} as Excel-compatible CSV`}
          >
            <Download aria-hidden />
            Excel CSV
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            pending={exporting?.id === row.id && exporting.kind === "pdf"}
            disabled={exporting !== null || row.unusedCount === 0}
            onClick={() => void exportBatch(row, "pdf")}
            aria-label={`Print or save unused tracking numbers for ${row.batchCode} as PDF`}
          >
            <Printer aria-hidden />
            PDF
          </Button>
        </div>
      ),
    },
    ...(mayRetire ? [{
      key: "retire",
      header: "Retire unused",
      width: "w-[150px]",
      cell: (row: BatchRow) => (
        <Button
          type="button"
          size="sm"
          variant="destructive"
          disabled={retireBatch.isPending || row.unusedCount === 0}
          onClick={() => setRetirementBatch(row)}
          aria-label={`Retire ${row.unusedCount} unused tracking numbers from ${row.batchCode}`}
        >
          <Trash2 aria-hidden />
          Retire
        </Button>
      ),
    } satisfies Column<BatchRow>] : []),
  ];

  const inventoryColumns: Column<InventoryRow>[] = [
    {
      key: "assignee",
      header: "Assignee",
      width: "w-[260px]",
      cell: (row) => (
        <span>
          {row.name}
          <span className="mt-0.5 block text-[11px] text-muted-foreground">{row.type}</span>
        </span>
      ),
    },
    {
      key: "batches",
      header: "Batch count",
      align: "right",
      width: "w-[130px]",
      className: "font-mono",
      cell: (row) => row.batchCount.toLocaleString(),
    },
    {
      key: "issued",
      header: "Labels issued",
      align: "right",
      width: "w-[150px]",
      className: "font-mono",
      cell: (row) => row.issued.toLocaleString(),
    },
    {
      key: "used",
      header: "Used",
      align: "right",
      width: "w-[130px]",
      className: "font-mono",
      cell: (row) => row.used.toLocaleString(),
    },
    {
      key: "retired",
      header: "Retired",
      align: "right",
      width: "w-[130px]",
      className: "font-mono",
      cell: (row) => row.retired.toLocaleString(),
    },
    {
      key: "unused",
      header: "Unused labels",
      align: "right",
      width: "w-[150px]",
      className: "font-mono font-semibold",
      cell: (row) => row.unused.toLocaleString(),
    },
  ];

  return (
    <Page
      title="Tracking Number & Label Management"
      description="Generate and assign tracking-number label batches, then review batch history and label usage by assignee."
    >
      <GradientOutlineCard gradient={cardGradients[0]!} title="Generate new batches" description="Enter the exact starting tracking number and batch sizes. Every requested number is reserved sequentially, and any overlap rejects the whole generation.">
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Number of batches" hint="Generate 1–50 batches at a time.">
            <Input
              type="number"
              min={1}
              max={50}
              step={1}
              value={batchCount}
              onChange={(event) => setBatchCount(event.target.value)}
              className="w-40"
            />
          </Field>
          <Field label="Numbers per batch" hint="Each batch may contain 1–50,000 numbers; the request total is capped at 50,000.">
            <Input
              type="number"
              min={1}
              max={50_000}
              step={1}
              value={numbersPerBatch}
              onChange={(event) => setNumbersPerBatch(event.target.value)}
              className="w-44"
            />
          </Field>
          <Field label="Starting tracking number" hint="NX plus exactly 10 digits; later batches continue without gaps.">
            <Input
              type="text"
              inputMode="numeric"
              maxLength={12}
              value={startingTrackingNumber}
              onChange={(event) => setStartingTrackingNumber(event.target.value.toUpperCase())}
              className="w-48 font-mono"
              placeholder="NX4820000000"
            />
          </Field>
          <Button
            type="button"
            pending={generateBatches.isPending}
            disabled={!validGeneration || generateBatches.isPending}
            onClick={() => {
              setSuccess(null);
              generateBatches.mutate({ count: batchCountValue, numbersPerBatch: numbersPerBatchValue, startingTrackingNumber: startingTrackingNumber.trim().toUpperCase() });
            }}
          >
            <Layers aria-hidden />
            Generate {validGeneration ? `${batchCountValue} batch${batchCountValue === 1 ? "" : "es"}` : "batches"}
          </Button>
        </div>
        {generateBatches.error ? <p role="alert" className="mt-3 text-[13px] text-status-bad">{apiMessage(generateBatches.error, "The batches could not be generated.")}</p> : null}
        <p className="mt-3 max-w-3xl text-[12px] leading-relaxed text-muted-foreground">
          For example, two batches of 500 starting at NX4820000000 reserve NX4820000000–NX4820000999 as two adjacent, unique ranges. Existing or retired numbers are never skipped; the whole request is rejected instead.
        </p>
      </GradientOutlineCard>

      <GradientOutlineCard gradient={cardGradients[1]!} title="Assign batch" description="Select a planned batch and assign its full reserved range to one merchant, branch, or hub.">
        <div className="flex flex-wrap items-end gap-3">
          <Field label="Planned batch" className="w-full max-w-sm">
            <Select className="border-amber-400/80 focus-visible:border-amber-500 focus-visible:ring-amber-500/30" value={assignmentBatchId} onChange={(event) => setAssignmentBatchId(event.target.value)} disabled={!plannedBatches.length}>
              <option value="">{plannedBatches.length ? "Select a planned batch" : "No planned batches available"}</option>
              {plannedBatches.map((batch) => (
                <option key={batch.id} value={batch.id}>{formatSeriesId(batch.seriesNumber)} · {batch.awbStart}–{batch.awbEnd}</option>
              ))}
            </Select>
          </Field>
          <Field label="Assign to type" className="w-40">
            <Select className="border-amber-400/80 focus-visible:border-amber-500 focus-visible:ring-amber-500/30" value={assigneeType} onChange={(event) => setAssigneeType(event.target.value as AssigneeType)}>
              <option value="merchant">Merchant</option>
              <option value="branch">Branch</option>
              <option value="hub">Hub</option>
            </Select>
          </Field>
          <Field label={assigneeTypeLabel(assigneeType)} className="w-full max-w-sm">
            <Select className="border-amber-400/80 focus-visible:border-amber-500 focus-visible:ring-amber-500/30" value={assigneeId} onChange={(event) => setAssigneeId(event.target.value)} disabled={!availableTargets.length}>
              <option value="">{availableTargets.length ? `Select a ${assigneeType}` : `No ${assigneeType}s available`}</option>
              {availableTargets.map((target) => <option key={target.id} value={target.id}>{target.name}</option>)}
            </Select>
          </Field>
          <Button
            type="button"
            pending={assignBatch.isPending}
            disabled={!assignmentBatchId || !assigneeId || assignBatch.isPending}
            onClick={() => {
              setSuccess(null);
              assignBatch.mutate();
            }}
          >
            <UserPlus aria-hidden />
            Assign batch
          </Button>
        </div>
        {assignBatch.error ? <p role="alert" className="mt-3 text-[13px] text-status-bad">{apiMessage(assignBatch.error, "The batch could not be assigned.")}</p> : null}
        <p className="mt-3 max-w-3xl text-[12px] leading-relaxed text-muted-foreground">
          Merchant batches are consumed first for that merchant&apos;s bookings. If no merchant labels remain, bookings at an assigned branch or hub use that location&apos;s stock.
        </p>
      </GradientOutlineCard>

      {success ? <output aria-live="polite" className="block text-[13px] text-status-good">{success}</output> : null}

      <div>
        <TabStrip
          label="Tracking number label management sections"
          tabs={[
            { id: "register", label: "Batch register", badge: batches.length },
            { id: "usage", label: "Label usage list", badge: inventory.length },
          ]}
          value={activeTab}
          onChange={selectTab}
        />
        {activeTab === "register" ? (
          <div id="panel-register" role="tabpanel" aria-labelledby="tab-register" tabIndex={0} className="pt-4">
            <GradientOutlineCard gradient={cardGradients[2]!} title="Batch register" description="Track every batch from planned to assigned or depleted. Export includes only currently unused tracking numbers; CSV opens in Excel and PDF opens the browser print dialog.">
              {exportError ? <p role="alert" className="mb-3 text-[13px] text-status-bad">{exportError}</p> : null}
              <div className="mb-3 max-w-lg">
                <Field label="Search batch / tracking number / merchant" hint="Search by series ID, batch code, any tracking number within the range, or merchant/assignee.">
                  <Input
                    type="search"
                    value={seriesSearch}
                    onChange={(event) => setSeriesSearch(event.target.value)}
                    placeholder="e.g. NXB-…, NX1234567890, or merchant name"
                  />
                </Field>
              </div>
              <DataTable
                columns={columns}
                rows={visibleBatches}
                rowKey={(row) => row.id}
                loading={batchesQuery.isLoading}
                error={batchesQuery.error ? apiMessage(batchesQuery.error, "The batch register is unavailable.") : null}
                emptyTitle={seriesSearch.trim() ? "No matching tracking number series" : "No tracking number batch has been generated"}
                emptyDescription={seriesSearch.trim() ? "Try a series ID, range endpoint, batch code, or assignee name." : "Generate one or more batches above. They will appear as planned until assigned."}
              />
            </GradientOutlineCard>
          </div>
        ) : (
          <div id="panel-usage" role="tabpanel" aria-labelledby="tab-usage" tabIndex={0} className="pt-4">
            <GradientOutlineCard gradient={cardGradients[3]!} title="Label usage list" description="Counts show tracking-number labels issued, booked, retired and still unused for each merchant, branch, hub or planned stock group.">
              <DataTable
                columns={inventoryColumns}
                rows={inventory}
                rowKey={(row) => row.id}
                loading={batchesQuery.isLoading}
                error={batchesQuery.error ? apiMessage(batchesQuery.error, "The label usage list is unavailable.") : null}
                emptyTitle="No tracking number batches have been generated"
                emptyDescription="Generate a batch above; its label counts will appear here by assignee."
              />
            </GradientOutlineCard>
          </div>
        )}
      </div>
      {retirementBatch ? (
        <ConfirmDialog
          open
          onOpenChange={(open) => !open && !retireBatch.isPending && setRetirementBatch(null)}
          title="Retire unused tracking numbers?"
          objectName={`${formatSeriesId(retirementBatch.seriesNumber)} · ${retirementBatch.batchCode}`}
          body={(
            <p>
              This permanently retires up to {retirementBatch.unusedCount.toLocaleString()} unused label{retirementBatch.unusedCount === 1 ? "" : "s"} in range {retirementBatch.awbStart}–{retirementBatch.awbEnd}. Booked tracking numbers are not changed and remain valid; the batch and assignment history are retained.
            </p>
          )}
          confirmLabel={`Retire ${retirementBatch.unusedCount.toLocaleString()} unused number${retirementBatch.unusedCount === 1 ? "" : "s"}`}
          pending={retireBatch.isPending}
          onConfirm={() => retireBatch.mutate(retirementBatch.id)}
        />
      ) : null}
    </Page>
  );
}
