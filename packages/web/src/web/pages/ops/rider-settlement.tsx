import { useQuery } from "@tanstack/react-query";
import { client, apiMessage } from "@/lib/api";
import { dateTime, money } from "@/lib/format";
import { Page, Card } from "@/components/natex/page";
import { DataTable, MonoCell, type Column } from "@/components/natex/data-table";

type RiderCash = Awaited<ReturnType<typeof client.cod.riderCashBoard>>[number];

const columns: Column<RiderCash>[] = [
  {
    key: "rider",
    header: "Rider",
    width: "w-[220px]",
    cell: (row) => <><span className="font-medium">{row.riderName ?? "Unnamed rider"}</span><br /><MonoCell>{row.riderId}</MonoCell></>,
  },
  { key: "branch", header: "Hub", cell: (row) => row.branchId ?? "—" },
  { key: "collected", header: "Collected", align: "right", className: "font-mono tabular-nums", cell: (row) => money(row.collectedCents) },
  { key: "deposited", header: "Deposited", align: "right", className: "font-mono tabular-nums", cell: (row) => money(row.depositedCents) },
  { key: "balance", header: "Current balance", align: "right", className: "font-mono font-semibold tabular-nums", cell: (row) => money(row.liabilityCents) },
  { key: "last", header: "Last collection", cell: (row) => row.lastCollectAt ? dateTime(row.lastCollectAt) : "—" },
  { key: "status", header: "Status", cell: (row) => row.overCeiling ? <span className="font-semibold text-status-warn">Over cash ceiling</span> : <span className="text-status-ok">Within cash ceiling</span> },
];

export default function OpsRiderSettlement() {
  const board = useQuery({ queryKey: ["cod", "riderCashBoard"], queryFn: () => client.cod.riderCashBoard({}) });
  const rows = board.data ?? [];
  const total = rows.reduce((sum, row) => sum + row.liabilityCents, 0);

  return <Page title="Rider Settlement" description="Operations view of rider cash currently awaiting handover to the hub.">
    <Card className="mb-4 border-brand/25 bg-brand/5">
      <p className="text-[13px] leading-relaxed text-muted-foreground">
        This is a read-only balance view using the existing COD ledger. Runsheet selection, parcel-level delivery-charge allocation, payment method capture, hub confirmation, and audit history will be enabled only through the dedicated settlement workflow.
      </p>
      <div className="mt-3 flex flex-wrap gap-5 text-sm"><span>Riders carrying cash <b className="font-mono">{rows.length}</b></span><span>Total current balance <b className="font-mono">{money(total)}</b></span></div>
    </Card>
    <DataTable columns={columns} rows={rows} rowKey={(row) => row.riderId} loading={board.isPending} error={board.isError ? apiMessage(board.error, "The rider settlement balances could not be loaded.") : null} emptyTitle="No rider balances found" emptyDescription="Rider COD collections in this authorized operations scope will appear here." exportFilename="natex-rider-settlement-balances.csv" />
  </Page>;
}
