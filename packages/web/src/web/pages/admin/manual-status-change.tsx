import * as React from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { apiMessage, orpc } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Card, ErrorNote, Page, SuccessNote } from "@/components/natex/page";
import { DataTable, MonoCell, type Column } from "@/components/natex/data-table";
import { useManualStatusPage, type ManualStatusParcel } from "@/queries/admin";

const PAGE_SIZE = 50;
const PARCEL_STATUSES = [
  "Booked", "PickedUp", "AtOriginHub", "Bagged", "InTransit", "AtDestHub",
  "OutForDelivery", "Delivered", "DeliveryAttempted", "OnHold", "RTOInitiated",
  "RTOInTransit", "RTODelivered", "Lost", "Damaged", "Cancelled", "ReturnedToMerchant",
] as const;

export default function AdminManualStatusChange() {
  const queryClient = useQueryClient();
  const [page, setPage] = React.useState(1);
  const [search, setSearch] = React.useState("");
  const [selected, setSelected] = React.useState<ManualStatusParcel | null>(null);
  const [target, setTarget] = React.useState("");
  const [reason, setReason] = React.useState("");
  const [codCollected, setCodCollected] = React.useState<boolean | null>(null);
  const [success, setSuccess] = React.useState<string | null>(null);
  const list = useManualStatusPage(page, PAGE_SIZE, search.trim());
  const change = useMutation(orpc.nosConsole.changeManualStatus.mutationOptions());
  const rows = list.data?.rows ?? [];

  const open = (row: ManualStatusParcel) => {
    setSelected(row);
    setTarget(row.status);
    setReason("");
    setCodCollected(null);
    setSuccess(null);
    change.reset();
  };

  const submit = () => {
    if (!selected || !target) return;
    if (reason.trim().length < 10) return;
    if (target === "Delivered" && codCollected === null) {
      setCodCollected(window.confirm("COD collected?\n\nChoose OK for Yes, or Cancel for No."));
      return;
    }
    change.mutate(
      {
        awbOrId: selected.awb,
        to: target as typeof PARCEL_STATUSES[number],
        reason: reason.trim(),
        codCollected: target === "Delivered" ? codCollected === true : false,
        codCollectedCents: target === "Delivered" && codCollected ? selected.codAmountCents : 0,
        receivedByName: selected.consigneeName,
        receiverPhone: selected.consigneePhone,
        clientId: crypto.randomUUID(),
      },
      {
        onSuccess: (result) => {
          setSuccess(`${selected.awb} changed to ${(result as { parcel: { status: string } }).parcel.status}. POD, audit and accounting workflows were applied where required.`);
          setSelected(null);
          void queryClient.invalidateQueries({ queryKey: ["nosConsole", "listManualStatus"] });
        },
      },
    );
  };

  const columns: Column<ManualStatusParcel>[] = [
    { key: "awb", header: "AWB", width: "w-[150px]", cell: (row) => <MonoCell>{row.awb}</MonoCell> },
    { key: "status", header: "Current status", width: "w-[150px]", cell: (row) => <Badge variant="outline">{row.status}</Badge> },
    { key: "consignee", header: "Consignee", cell: (row) => <span className="text-[12px]">{row.consigneeName}</span> },
    { key: "branch", header: "Branch", width: "w-[140px]", cell: (row) => <span className="text-[12px]">{row.branchId}</span> },
    { key: "cod", header: "COD (LKR)", width: "w-[110px]", align: "right", cell: (row) => (row.codAmountCents / 100).toLocaleString("en-LK", { minimumFractionDigits: 2 }) },
    { key: "change", header: "Change", width: "w-[250px]", cell: (row) => (
      <div className="flex items-center gap-2">
        <Select aria-label={`Target status for ${row.awb}`} value={selected?.id === row.id ? target : row.status} onChange={(e) => { open(row); setTarget(e.target.value); }}>
          {PARCEL_STATUSES.map((status) => <option key={status} value={status}>{status}</option>)}
        </Select>
        <Button size="sm" onClick={() => open(row)}>Review</Button>
      </div>
    ) },
  ];

  return (
    <Page title="Manual Status Change" description="Privileged NOS Console control for exceptional parcel status changes. Every change remains subject to the parcel state machine; Delivered creates POD and delivery-attempt records and uses the regular COD/freight accounting path.">
      {success ? <SuccessNote>{success}</SuccessNote> : null}
      {change.error ? <ErrorNote>{apiMessage(change.error, "The manual status change was not applied.")}</ErrorNote> : null}
      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(row) => row.id}
        loading={list.isPending}
        error={list.isError ? "The non-delivered parcel list could not be loaded." : null}
        emptyTitle="No non-delivered parcels found"
        emptyDescription="Try another AWB, consignee, phone number, or clear the search."
        pagination={{ page, pageSize: PAGE_SIZE, total: list.data?.total ?? 0, onPageChange: setPage }}
        filters={<Field label="Search" className="min-w-[260px]"><Input value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} placeholder="AWB, consignee, phone or address" /></Field>}
      />
      {selected ? (
        <Card title={`Confirm manual change · ${selected.awb}`} description="This is an exceptional audited action. Do not use it to rewrite terminal history or bypass a normal delivery workflow.">
          <div className="grid gap-4 md:grid-cols-3">
            <Field label="Target status"><Select value={target} onChange={(e) => { setTarget(e.target.value); if (e.target.value !== "Delivered") setCodCollected(null); }} aria-label="Target status">{PARCEL_STATUSES.map((status) => <option key={status} value={status}>{status}</option>)}</Select></Field>
            <Field label="Reason" error={reason.length > 0 && reason.trim().length < 10 ? "At least 10 characters" : undefined}><Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Explain the verified operational reason" /></Field>
            {target === "Delivered" ? <Field label="COD collected?"><div className="flex gap-2"><Button type="button" variant={codCollected === true ? "default" : "outline"} onClick={() => setCodCollected(true)}>Yes · {(selected.codAmountCents / 100).toFixed(2)} LKR</Button><Button type="button" variant={codCollected === false ? "default" : "outline"} onClick={() => setCodCollected(false)}>No</Button></div></Field> : null}
          </div>
          <div className="mt-4 flex gap-2"><Button onClick={submit} disabled={change.isPending || reason.trim().length < 10 || (target === "Delivered" && codCollected === null)}>{change.isPending ? "Applying…" : "Apply audited status change"}</Button><Button variant="outline" onClick={() => setSelected(null)}>Cancel</Button></div>
        </Card>
      ) : null}
    </Page>
  );
}
