import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { client, orpc, apiMessage } from "@/lib/api";
import { colomboToday, dateTime, money } from "@/lib/format";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Page } from "@/components/natex/page";
import { DataTable, MonoCell, type Column } from "@/components/natex/data-table";
import { ExportCsvButton } from "@/components/natex/export-csv";

type SummaryInput = { fromDate: string; toDate: string; branchId?: string; regionId?: string; riderId?: string; search?: string };
type SummaryResponse = Awaited<ReturnType<typeof client.deliveryReport.deliverySummary>>;
type SummaryRow = SummaryResponse["rows"][number];
type Period = "today" | "yesterday" | "thisWeek" | "lastWeek" | "thisMonth" | "last3Months" | "thisYear" | "custom";
type SortKey = "deliveredAt" | "awb" | "receiver" | "hub" | "branch" | "rider" | "collectable" | "outstanding";

const periodOptions: { value: Period; label: string }[] = [
  { value: "today", label: "Today" },
  { value: "yesterday", label: "Yesterday" },
  { value: "thisWeek", label: "This week" },
  { value: "lastWeek", label: "Last week" },
  { value: "thisMonth", label: "This month" },
  { value: "last3Months", label: "Last 3 months" },
  { value: "thisYear", label: "This year" },
  { value: "custom", label: "Custom date range" },
];

function colomboDateString(date: Date): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Colombo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(date);
  const value = Object.fromEntries(parts.filter((part) => part.type !== "literal").map((part) => [part.type, part.value]));
  return `${value.year}-${value.month}-${value.day}`;
}

function addColomboDays(date: string, days: number): string {
  const value = new Date(`${date}T12:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return colomboDateString(value);
}

function rangeFor(period: Period, today: string, customFrom: string, customTo: string): { fromDate: string; toDate: string } {
  if (period === "custom") return { fromDate: customFrom, toDate: customTo };
  if (period === "today") return { fromDate: today, toDate: today };
  if (period === "yesterday") return { fromDate: addColomboDays(today, -1), toDate: addColomboDays(today, -1) };
  const todayValue = new Date(`${today}T12:00:00.000Z`);
  const mondayOffset = (todayValue.getUTCDay() + 6) % 7;
  const thisMonday = addColomboDays(today, -mondayOffset);
  if (period === "thisWeek") return { fromDate: thisMonday, toDate: today };
  if (period === "lastWeek") return { fromDate: addColomboDays(thisMonday, -7), toDate: addColomboDays(thisMonday, -1) };
  if (period === "thisMonth") return { fromDate: `${today.slice(0, 7)}-01`, toDate: today };
  if (period === "last3Months") {
    const start = new Date(Date.UTC(todayValue.getUTCFullYear(), todayValue.getUTCMonth() - 3, todayValue.getUTCDate()));
    return { fromDate: colomboDateString(start), toDate: today };
  }
  return { fromDate: `${today.slice(0, 4)}-01-01`, toDate: today };
}

function textValue(value: string | null | undefined): string {
  return value ?? "";
}

export default function OpsDeliverySummaryReport() {
  const today = colomboToday();
  const [period, setPeriod] = React.useState<Period>("today");
  const [customFrom, setCustomFrom] = React.useState(today);
  const [customTo, setCustomTo] = React.useState(today);
  const [branchId, setBranchId] = React.useState("");
  const [regionId, setRegionId] = React.useState("");
  const [riderId, setRiderId] = React.useState("");
  const [search, setSearch] = React.useState("");
  const [sortKey, setSortKey] = React.useState<SortKey>("deliveredAt");
  const [sortDirection, setSortDirection] = React.useState<"asc" | "desc">("asc");
  const regions = useQuery(orpc.identity.listRegions.queryOptions());
  const range = rangeFor(period, today, customFrom, customTo);
  const request: SummaryInput = {
    ...range,
    branchId: branchId || undefined,
    regionId: regionId || undefined,
    riderId: riderId || undefined,
    search: search.trim() || undefined,
  };
  const report = useQuery({
    queryKey: ["deliveryReport", "deliverySummary", request],
    queryFn: () => client.deliveryReport.deliverySummary(request),
    enabled: range.fromDate.length === 10 && range.toDate.length === 10 && range.fromDate <= range.toDate,
  });
  const riders = [...new Map((report.data?.rows ?? []).filter((row) => row.riderId).map((row) => [row.riderId!, row.riderName ?? row.riderId!])).entries()];
  const rows = React.useMemo(() => {
    const value = (row: SummaryRow): string | number => {
      if (sortKey === "deliveredAt") return new Date(row.deliveredAt).getTime();
      if (sortKey === "awb") return row.awb;
      if (sortKey === "receiver") return textValue(row.receivedByName ?? row.consigneeName);
      if (sortKey === "hub") return row.hubName;
      if (sortKey === "branch") return row.branchName;
      if (sortKey === "rider") return textValue(row.riderName ?? row.riderId);
      if (sortKey === "collectable") return row.totalCollectableCents;
      return row.outstandingCents;
    };
    return [...(report.data?.rows ?? [])].sort((left, right) => {
      const a = value(left);
      const b = value(right);
      const result = typeof a === "number" && typeof b === "number" ? a - b : String(a).localeCompare(String(b));
      return sortDirection === "asc" ? result : -result;
    });
  }, [report.data?.rows, sortDirection, sortKey]);
  const sortHeader = (label: string, key: SortKey) => ({
    header: label,
    sortable: true,
    ariaSort: sortKey === key ? sortDirection === "asc" ? "ascending" as const : "descending" as const : "none" as const,
    onSort: () => {
      if (sortKey === key) setSortDirection((current) => current === "asc" ? "desc" : "asc");
      else {
        setSortKey(key);
        setSortDirection("asc");
      }
    },
  });
  const columns: Column<SummaryRow>[] = [
    { key: "awb", ...sortHeader("Tracking #", "awb"), width: "w-[145px]", cell: (row) => <MonoCell>{row.awb}</MonoCell> },
    { key: "deliveredAt", ...sortHeader("Delivered", "deliveredAt"), width: "w-[160px]", cell: (row) => dateTime(row.deliveredAt) },
    { key: "receiver", ...sortHeader("Recipient", "receiver"), width: "w-[190px]", cell: (row) => row.receivedByName ?? row.consigneeName },
    { key: "hub", ...sortHeader("Hub", "hub"), width: "w-[180px]", cell: (row) => row.hubName },
    { key: "branch", ...sortHeader("Branch", "branch"), width: "w-[180px]", cell: (row) => row.branchName },
    { key: "rider", ...sortHeader("Rider", "rider"), width: "w-[180px]", cell: (row) => row.riderName ?? row.riderId ?? "—" },
    { key: "cod", header: "COD due", align: "right", className: "font-mono tabular-nums", cell: (row) => money(row.codDueCents) },
    { key: "delivery", header: "Delivery fee due", align: "right", className: "font-mono tabular-nums", cell: (row) => money(row.deliveryFeeDueCents) },
    { key: "additional", header: "Additional amount due", align: "right", className: "font-mono tabular-nums", cell: (row) => money(row.additionalDueCents) },
    { key: "counterFreight", header: "Delivery fee paid at counter", align: "right", className: "font-mono tabular-nums", cell: (row) => money(row.counterFreightCents) },
    { key: "counterAdditional", header: "Additional paid at counter", align: "right", className: "font-mono tabular-nums", cell: (row) => money(row.counterAdditionalCents) },
    { key: "counterPaid", header: "Paid at counter", align: "right", className: "font-mono font-semibold tabular-nums", cell: (row) => money(row.counterPaidCents) },
    { key: "collectable", ...sortHeader("Total collectable", "collectable"), align: "right", className: "font-mono font-semibold tabular-nums", cell: (row) => money(row.totalCollectableCents) },
    { key: "collected", header: "Total collected", align: "right", className: "font-mono font-semibold tabular-nums", cell: (row) => money(row.totalCollectedCents) },
    { key: "outstanding", ...sortHeader("Outstanding", "outstanding"), align: "right", className: "font-mono tabular-nums", cell: (row) => money(row.outstandingCents) },
    { key: "codHandover", header: "COD handover", width: "w-[155px]", cell: (row) => row.codHandoverStatus },
    { key: "freightHandover", header: "Fee handover", width: "w-[220px]", cell: (row) => row.freightHandoverStatus },
  ];
  const totals = React.useMemo(() => rows.reduce((sum, row) => ({
    cod: sum.cod + row.codDueCents,
    delivery: sum.delivery + row.deliveryFeeDueCents,
    additional: sum.additional + row.additionalDueCents,
    counterFreight: sum.counterFreight + row.counterFreightCents,
    counterAdditional: sum.counterAdditional + row.counterAdditionalCents,
    counter: sum.counter + row.counterPaidCents,
    collectable: sum.collectable + row.totalCollectableCents,
    collected: sum.collected + row.totalCollectedCents,
    outstanding: sum.outstanding + row.outstandingCents,
  }), { cod: 0, delivery: 0, additional: 0, counterFreight: 0, counterAdditional: 0, counter: 0, collectable: 0, collected: 0, outstanding: 0 }), [rows]);
  return (
    <Page title="Daily Delivery Summary" description="Parcel-level delivered summary for the selected delivery period. Separates receiver collections from freight and handling amounts paid at the counter." actions={<ExportCsvButton<SummaryRow> filename={`natex-delivery-summary-${range.fromDate}-to-${range.toDate}.csv`} header={["tracking_number", "delivered_at", "recipient", "hub", "branch", "rider", "cod_due", "delivery_fee_due", "additional_amount_due", "delivery_fee_paid_at_counter", "additional_paid_at_counter", "paid_at_counter", "total_collectable", "total_collected", "outstanding", "cod_handover", "fee_handover"]} toRow={(row) => [row.awb, dateTime(row.deliveredAt), row.receivedByName ?? row.consigneeName, row.hubName, row.branchName, row.riderName ?? row.riderId ?? "", row.codDueCents, row.deliveryFeeDueCents, row.additionalDueCents, row.counterFreightCents, row.counterAdditionalCents, row.counterPaidCents, row.totalCollectableCents, row.totalCollectedCents, row.outstandingCents, row.codHandoverStatus, row.freightHandoverStatus]} fetchPage={async () => ({ rows, total: rows.length, pageSize: rows.length || 1 })} /> }>
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        loading={report.isPending}
        error={report.isError ? apiMessage(report.error, "The daily delivery summary could not be loaded.") : null}
        emptyTitle="No delivered parcels for this period"
        emptyDescription="Choose another delivery period or clear the hub, rider or parcel filter."
        filters={<>
          <label className="grid min-w-[155px] gap-1 text-[11px] font-medium text-muted-foreground">Delivery date<Select value={period} onChange={(event) => setPeriod(event.target.value as Period)}>{periodOptions.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</Select></label>
          {period === "custom" ? <>
            <label className="grid min-w-[135px] gap-1 text-[11px] font-medium text-muted-foreground">From<Input type="date" value={customFrom} onChange={(event) => setCustomFrom(event.target.value)} /></label>
            <label className="grid min-w-[135px] gap-1 text-[11px] font-medium text-muted-foreground">To<Input type="date" value={customTo} onChange={(event) => setCustomTo(event.target.value)} /></label>
          </> : null}
          <label className="grid min-w-[190px] gap-1 text-[11px] font-medium text-muted-foreground">Hub / branch<Select value={branchId} onChange={(event) => setBranchId(event.target.value)}><option value="">All authorized branches</option>{(report.data?.branches ?? []).map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}</Select></label>
          <label className="grid min-w-[180px] gap-1 text-[11px] font-medium text-muted-foreground">Region<Select value={regionId} onChange={(event) => { setRegionId(event.target.value); setBranchId(""); }}><option value="">All authorized regions</option>{(regions.data ?? []).map((region) => <option key={region.id} value={region.id}>{region.name}</option>)}</Select></label>
          <label className="grid min-w-[180px] gap-1 text-[11px] font-medium text-muted-foreground">Rider<Select value={riderId} onChange={(event) => setRiderId(event.target.value)}><option value="">All riders</option>{riders.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</Select></label>
          <label className="grid min-w-[170px] gap-1 text-[11px] font-medium text-muted-foreground">Tracking # / Recipient<Input value={search} onChange={(event) => setSearch(event.target.value.toUpperCase())} placeholder="Search" autoComplete="off" /></label>
        </>}
        footer={rows.length > 0 ? <tr>
          <td className="px-4 py-3 text-[11px] font-bold uppercase tracking-wide">Totals</td>
          <td colSpan={5} className="px-4 py-3 text-[11px] text-muted-foreground">{rows.length} delivered parcel{rows.length === 1 ? "" : "s"}</td>
          <td className="px-4 py-3 text-right font-mono text-sm font-bold tabular-nums">{money(totals.cod)}</td>
          <td className="px-4 py-3 text-right font-mono text-sm font-bold tabular-nums">{money(totals.delivery)}</td>
          <td className="px-4 py-3 text-right font-mono text-sm font-bold tabular-nums">{money(totals.additional)}</td>
          <td className="px-4 py-3 text-right font-mono text-sm font-bold tabular-nums">{money(totals.counterFreight)}</td>
          <td className="px-4 py-3 text-right font-mono text-sm font-bold tabular-nums">{money(totals.counterAdditional)}</td>
          <td className="px-4 py-3 text-right font-mono text-sm font-bold tabular-nums">{money(totals.counter)}</td>
          <td className="px-4 py-3 text-right font-mono text-sm font-bold tabular-nums">{money(totals.collectable)}</td>
          <td className="px-4 py-3 text-right font-mono text-sm font-bold tabular-nums">{money(totals.collected)}</td>
          <td className="px-4 py-3 text-right font-mono text-sm font-bold tabular-nums">{money(totals.outstanding)}</td>
          <td colSpan={2} />
        </tr> : null}
        />
      </Page>
  );
}
