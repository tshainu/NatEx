import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { client, apiMessage } from "@/lib/api";
import { colomboToday, dateTime, money } from "@/lib/format";
import { Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Page } from "@/components/natex/page";
import { DataTable, MonoCell, type Column } from "@/components/natex/data-table";
import { ExportCsvButton } from "@/components/natex/export-csv";

type SummaryInput = { date: string; branchId?: string; riderId?: string; search?: string };
type SummaryResponse = Awaited<ReturnType<typeof client.deliveryReport.deliverySummary>>;
type SummaryRow = SummaryResponse["rows"][number];

export default function OpsDeliverySummaryReport() {
  const [date, setDate] = React.useState(colomboToday());
  const [branchId, setBranchId] = React.useState("");
  const [riderId, setRiderId] = React.useState("");
  const [search, setSearch] = React.useState("");
  const request: SummaryInput = {
    date,
    branchId: branchId || undefined,
    riderId: riderId || undefined,
    search: search.trim() || undefined,
  };
  const report = useQuery({
    queryKey: ["deliveryReport", "deliverySummary", request],
    queryFn: () => client.deliveryReport.deliverySummary(request),
    enabled: date.length === 10,
  });
  const riders = [...new Map((report.data?.rows ?? []).filter((row) => row.riderId).map((row) => [row.riderId!, row.riderName ?? row.riderId!])).entries()];
  const columns: Column<SummaryRow>[] = [
    { key: "awb", header: "AWB", width: "w-[145px]", cell: (row) => <MonoCell>{row.awb}</MonoCell> },
    { key: "deliveredAt", header: "Delivered", width: "w-[160px]", cell: (row) => dateTime(row.deliveredAt) },
    { key: "receiver", header: "Delivered to", width: "w-[190px]", cell: (row) => row.receivedByName ?? row.consigneeName },
    { key: "hub", header: "Hub", width: "w-[180px]", cell: (row) => row.hubName },
    { key: "branch", header: "Branch", width: "w-[180px]", cell: (row) => row.branchName },
    { key: "rider", header: "Rider", width: "w-[180px]", cell: (row) => row.riderName ?? row.riderId ?? "—" },
    { key: "cod", header: "COD due", align: "right", className: "font-mono tabular-nums", cell: (row) => money(row.codDueCents) },
    { key: "delivery", header: "Delivery fee due", align: "right", className: "font-mono tabular-nums", cell: (row) => money(row.deliveryFeeDueCents) },
    { key: "additional", header: "Additional amount due", align: "right", className: "font-mono tabular-nums", cell: (row) => money(row.additionalDueCents) },
    { key: "counterFreight", header: "Delivery fee paid at counter", align: "right", className: "font-mono tabular-nums", cell: (row) => money(row.counterFreightCents) },
    { key: "counterAdditional", header: "Additional paid at counter", align: "right", className: "font-mono tabular-nums", cell: (row) => money(row.counterAdditionalCents) },
    { key: "counterPaid", header: "Paid at counter", align: "right", className: "font-mono font-semibold tabular-nums", cell: (row) => money(row.counterPaidCents) },
    { key: "collectable", header: "Total collectable", align: "right", className: "font-mono font-semibold tabular-nums", cell: (row) => money(row.totalCollectableCents) },
    { key: "collected", header: "Total collected", align: "right", className: "font-mono font-semibold tabular-nums", cell: (row) => money(row.totalCollectedCents) },
    { key: "outstanding", header: "Outstanding", align: "right", className: "font-mono tabular-nums", cell: (row) => money(row.outstandingCents) },
    { key: "codHandover", header: "COD handover", width: "w-[155px]", cell: (row) => row.codHandoverStatus },
    { key: "freightHandover", header: "Fee handover", width: "w-[220px]", cell: (row) => row.freightHandoverStatus },
  ];
  return (
      <Page title="Daily Delivery Summary" description="Parcel-level delivered summary for the selected Colombo date. Separates receiver collections from freight and handling amounts paid at the counter." actions={<ExportCsvButton<SummaryRow> filename={`natex-delivery-summary-${date}.csv`} header={["awb", "delivered_at", "delivered_to", "hub", "branch", "rider", "cod_due", "delivery_fee_due", "additional_amount_due", "delivery_fee_paid_at_counter", "additional_paid_at_counter", "paid_at_counter", "total_collectable", "total_collected", "outstanding", "cod_handover", "fee_handover"]} toRow={(row) => [row.awb, dateTime(row.deliveredAt), row.receivedByName ?? row.consigneeName, row.hubName, row.branchName, row.riderName ?? row.riderId ?? "", row.codDueCents, row.deliveryFeeDueCents, row.additionalDueCents, row.counterFreightCents, row.counterAdditionalCents, row.counterPaidCents, row.totalCollectableCents, row.totalCollectedCents, row.outstandingCents, row.codHandoverStatus, row.freightHandoverStatus]} fetchPage={async () => ({ rows: report.data?.rows ?? [], total: report.data?.rows.length ?? 0, pageSize: report.data?.rows.length || 1 })} />}>
      <DataTable
        columns={columns}
        rows={report.data?.rows ?? []}
        rowKey={(row) => row.id}
        loading={report.isPending}
        error={report.isError ? apiMessage(report.error, "The daily delivery summary could not be loaded.") : null}
        emptyTitle="No delivered parcels for this date"
        emptyDescription="Choose another date or clear the hub, rider or parcel filter."
        filters={<>
          <label className="grid min-w-[145px] gap-1 text-[11px] font-medium text-muted-foreground">Delivery date<Input type="date" value={date} onChange={(event) => setDate(event.target.value)} /></label>
          <label className="grid min-w-[190px] gap-1 text-[11px] font-medium text-muted-foreground">Hub / branch<Select value={branchId} onChange={(event) => setBranchId(event.target.value)}><option value="">All authorized branches</option>{(report.data?.branches ?? []).map((branch) => <option key={branch.id} value={branch.id}>{branch.code} · {branch.name}</option>)}</Select></label>
          <label className="grid min-w-[180px] gap-1 text-[11px] font-medium text-muted-foreground">Rider<Select value={riderId} onChange={(event) => setRiderId(event.target.value)}><option value="">All riders</option>{riders.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</Select></label>
          <label className="grid min-w-[170px] gap-1 text-[11px] font-medium text-muted-foreground">AWB / recipient<Input value={search} onChange={(event) => setSearch(event.target.value.toUpperCase())} placeholder="Search" autoComplete="off" /></label>
        </>}
      />
    </Page>
  );
}
