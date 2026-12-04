import * as React from "react";
import { apiMessage, client } from "@/lib/api";
import { amount, colomboToday, date, dateTime, money } from "@/lib/format";
import { Page, Card, ErrorNote, KeyValue, KeyValueGrid } from "@/components/natex/page";
import { MetricTile } from "@/components/natex/metric-tile";
import { DataTable, MonoCell, type Column } from "@/components/natex/data-table";
import { ExportCsvButton } from "@/components/natex/export-csv";
import { TabStrip, useTabParam } from "@/components/natex/tab-strip";
import { StatusPill } from "@/components/natex/status-pill";
import { Input } from "@/components/ui/input";
import { Drawer } from "@/components/ui/drawer";
import { ParcelDrawer } from "@/components/natex/parcel-drawer";
import { useInvoice, useInvoicePage, useMerchantCodReport, useMerchantPaymentReport } from "@/queries/finance";

const TABS = ["cod", "payments", "invoices"] as const;
const PAGE_SIZE = 25;

type DateRange = { from: string; to: string };
function initialRange(): DateRange {
  const today = colomboToday();
  const [y, m] = today.split("-").map(Number);
  const from = new Date(Date.UTC(y!, m! - 1, 1)).toISOString().slice(0, 10);
  return { from, to: today };
}

function Filters({ value, onChange }: { value: DateRange; onChange: (value: DateRange) => void }) {
  return <div className="flex flex-wrap items-end gap-3">
    <label className="grid gap-1 text-[11px] font-medium text-muted-foreground">From<Input type="date" value={value.from} onChange={(e) => onChange({ ...value, from: e.target.value })} /></label>
    <label className="grid gap-1 text-[11px] font-medium text-muted-foreground">Through<Input type="date" value={value.to} onChange={(e) => onChange({ ...value, to: e.target.value })} /></label>
  </div>;
}

function CodReport() {
  const [range, setRange] = React.useState(initialRange);
  const [page, setPage] = React.useState(1);
  const [awb, setAwb] = React.useState<string | null>(null);
  const report = useMerchantCodReport(range, page, PAGE_SIZE);
  type Row = NonNullable<typeof report.data>["rows"][number];
  const columns: Column<Row>[] = [
    { key: "date", header: "Date", cell: (r) => date(r.date) },
    { key: "awb", header: "Tracking #", cell: (r) => <MonoCell>{r.awb}</MonoCell> },
    { key: "status", header: "Delivery Status", cell: (r) => <button className="text-left text-brand underline underline-offset-2" onClick={() => setAwb(r.awb)}><StatusPill status={r.deliveryStatus} /></button> },
    { key: "cod", header: "COD", cell: (r) => r.cod ? "Yes" : "No" },
    { key: "codAmount", header: "COD Amount", align: "right", className: "font-mono", cell: (r) => amount(r.codAmountCents) },
    { key: "collected", header: "Collected Amount", align: "right", className: "font-mono", cell: (r) => amount(r.collectedAmountCents) },
    { key: "included", header: "Delivery Charge Included", cell: (r) => r.deliveryChargeIncluded ? "Yes" : "No" },
  ];
  return <div className="space-y-4"><DataTable columns={columns} rows={report.data?.rows ?? []} rowKey={(r) => r.id} loading={report.isPending} error={report.isError ? apiMessage(report.error, "COD report could not be loaded.") : null} emptyTitle="No delivered COD parcels" filters={<><Filters value={range} onChange={(v) => { setRange(v); setPage(1); }} /><div className="ml-auto"><ExportCsvButton<Row> filename={`natex-cod-${range.from}-${range.to}.csv`} header={["date", "tracking_number", "delivery_status", "cod", "cod_amount_lkr", "collected_lkr", "delivery_charge_included"]} toRow={(r) => [r.date, r.awb, r.deliveryStatus, r.cod ? "Yes" : "No", r.codAmountCents / 100, r.collectedAmountCents / 100, r.deliveryChargeIncluded ? "Yes" : "No"]} fetchPage={async (p) => client.finance.merchantCodReport({ ...range, page: p, pageSize: 200 })} /></div></>} pagination={{ page, pageSize: PAGE_SIZE, total: report.data?.total ?? 0, onPageChange: setPage }} /><ParcelDrawer awb={awb} onOpenChange={(open) => !open && setAwb(null)} /></div>;
}

function Payments() {
  const [range, setRange] = React.useState(initialRange);
  const [page, setPage] = React.useState(1);
  const report = useMerchantPaymentReport(range, page, PAGE_SIZE);
  type Row = NonNullable<typeof report.data>["rows"][number];
  const t = report.data?.totals;
  const columns: Column<Row>[] = [
    { key: "date", header: "Date", cell: (r) => date(r.date) },
    { key: "awb", header: "Tracking #", cell: (r) => <MonoCell>{r.awb}</MonoCell> },
    { key: "collector", header: "Collected by", cell: (r) => r.collectorName ? `${r.collector} · ${r.collectorName}` : r.collector },
    { key: "cod", header: "COD collected", align: "right", className: "font-mono", cell: (r) => amount(r.codCollectedCents) },
    { key: "delivery", header: "Delivery amount", align: "right", className: "font-mono", cell: (r) => amount(r.deliveryAmountCents) },
    { key: "merchant", header: "Merchant share", align: "right", className: "font-mono", cell: (r) => amount(r.merchantShareCents) },
    { key: "natex", header: "NatEx share", align: "right", className: "font-mono", cell: (r) => amount(r.natExShareCents) },
    { key: "net", header: "Net payable", align: "right", className: "font-mono font-semibold", cell: (r) => amount(r.netPayableCents) },
  ];
  return <div className="space-y-4"><DataTable columns={columns} rows={report.data?.rows ?? []} rowKey={(r) => r.id} loading={report.isPending} error={report.isError ? apiMessage(report.error, "Payment report could not be loaded.") : null} emptyTitle="No delivered parcels" filters={<Filters value={range} onChange={(v) => { setRange(v); setPage(1); }} />} pagination={{ page, pageSize: PAGE_SIZE, total: report.data?.total ?? 0, onPageChange: setPage }} />{t ? <div className="grid grid-cols-2 gap-3 md:grid-cols-4"><MetricTile label="COD collected" value={money(t.codCollectedCents)} /><MetricTile label="Delivery charges" value={money(t.deliveryCollectedCents)} /><MetricTile label="Merchant share" value={money(t.merchantShareCents)} /><MetricTile label="Net payable" value={money(t.netPayableCents)} hint={t.netPayableCents < 0 ? "Amount payable to NatEx" : "Amount payable to you"} /></div> : null}<Card title="Calculation basis" description="COD is sourced from the immutable COD ledger. Delivery charges are sourced from the freight ledger. A negative net payable means the merchant owes NatEx."><p className="text-[13px] text-muted-foreground">COD and delivery amounts are reported separately; the final signed amount is merchant share less the NatEx delivery-charge share.</p></Card></div>;
}

function Invoices() {
  const [tab, setTab] = React.useState<"open" | "paid">("open");
  const [page, setPage] = React.useState(1);
  const [openId, setOpenId] = React.useState<string | null>(null);
  const status = tab === "paid" ? ["paid"] as const : ["issued", "part_paid"] as const;
  const list = useInvoicePage({ status: [...status] }, page, PAGE_SIZE);
  type Row = NonNullable<typeof list.data>["rows"][number];
  const columns: Column<Row>[] = [
    { key: "invoice", header: "Invoice", cell: (r) => <MonoCell>{r.code}</MonoCell> },
    { key: "month", header: "Billing period", cell: (r) => `${date(r.periodStart)} – ${date(r.periodEnd)}` },
    { key: "issued", header: "Issued", cell: (r) => r.issuedAt ? dateTime(r.issuedAt) : "—" },
    { key: "total", header: "Total", align: "right", className: "font-mono", cell: (r) => amount(r.totalCents) },
    { key: "paid", header: "Paid", align: "right", className: "font-mono", cell: (r) => amount(r.paidCents + r.recoveredCents + r.creditedCents) },
    { key: "status", header: "Status", cell: (r) => <StatusPill status={r.status} /> },
  ];
  return <div className="space-y-4"><TabStrip label="Invoice status" value={tab} onChange={(v) => { setTab(v as typeof tab); setPage(1); }} tabs={[{ id: "open", label: "Unpaid / open" }, { id: "paid", label: "Paid" }]} /><DataTable columns={columns} rows={list.data?.rows ?? []} rowKey={(r) => r.id} loading={list.isPending} error={list.isError ? "Invoices could not be loaded." : null} emptyTitle={tab === "paid" ? "No paid invoices" : "No unpaid invoices"} onRowClick={(r) => setOpenId(r.id)} pagination={{ page, pageSize: PAGE_SIZE, total: list.data?.total ?? 0, onPageChange: setPage }} /><InvoiceDrawer id={openId} onClose={() => setOpenId(null)} /></div>;
}

function InvoiceDrawer({ id, onClose }: { id: string | null; onClose: () => void }) {
  const detail = useInvoice(id);
  const d = detail.data;
  return <Drawer open={Boolean(id)} onOpenChange={(open) => !open && onClose()} title={d?.invoice.code ?? "Invoice"} subtitle={d ? `${d.invoice.merchantName} · ${date(d.invoice.periodStart)} – ${date(d.invoice.periodEnd)}` : undefined}>{d ? <div className="space-y-5"><div className="flex items-center justify-between"><StatusPill status={d.invoice.status} /><button className="text-sm underline" onClick={() => window.print()}>Print invoice</button></div><KeyValueGrid><KeyValue label="Subtotal" mono>{money(d.invoice.subtotalCents)}</KeyValue><KeyValue label="VAT" mono>{money(d.invoice.vatCents)}</KeyValue><KeyValue label="SSCL" mono>{money(d.invoice.ssclCents)}</KeyValue><KeyValue label="Total" mono>{money(d.invoice.totalCents)}</KeyValue><KeyValue label="Paid" mono>{money(d.invoice.paidCents)}</KeyValue><KeyValue label="Outstanding" mono>{money(d.outstandingCents)}</KeyValue><KeyValue label="Due date" mono>{date(d.invoice.dueDate)}</KeyValue></KeyValueGrid><section><h3 className="mb-2 text-sm font-semibold">Detailed invoice lines</h3><div className="divide-y rounded-md border">{d.lines.map((line) => <div key={line.id} className="flex justify-between gap-3 px-3 py-2 text-[12px]"><span>{line.description}<span className="ml-2 font-mono text-muted-foreground">{line.awb ?? ""}</span></span><span className="font-mono">{amount(line.amountCents)}</span></div>)}</div></section></div> : detail.isError ? <ErrorNote>Invoice could not be loaded.</ErrorNote> : null}</Drawer>;
}

export default function MerchantFinance() {
  const [tab, setTab] = useTabParam("tab", TABS, "cod");
  return <Page title="COD & payments" description="Delivered COD, merchant collection, signed net payable, and monthly invoice records."><TabStrip label="Finance reports" value={tab} onChange={setTab} tabs={[{ id: "cod", label: "COD report" }, { id: "payments", label: "Payment report" }, { id: "invoices", label: "Invoices & payments" }]} /><div className="mt-4">{tab === "cod" ? <CodReport /> : tab === "payments" ? <Payments /> : <Invoices />}</div></Page>;
}
