import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { Search } from "lucide-react";
import { orpc, apiMessage } from "@/lib/api";
import { colomboToday, date, humanise, amount, grams } from "@/lib/format";
import { BOARD_ORDER } from "@/lib/status";
import { Input, Field } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { Page } from "@/components/natex/page";
import { DataTable, MonoCell, type Column } from "@/components/natex/data-table";
import { StatusPill } from "@/components/natex/status-pill";
import { ParcelDrawer } from "@/components/natex/parcel-drawer";
import { useAuth } from "@/components/auth-provider";

interface Row {
  id: string;
  awb: string;
  status: string;
  merchantId: string;
  merchantName: string | null;
  consigneeName: string;
  consigneePhone: string;
  destAddress: string;
  destinationBranchName: string | null;
  destinationDistrict: string | null;
  destinationResolutionStatus: string;
  weightGrams: number;
  codAmountCents: number;
  codIncludesDeliveryCharge: boolean;
  deliveryChargeIncludedCents: number | null;
  createdAt: string | Date;
}

type DateFilter = "" | "today" | "yesterday" | "this_week" | "this_month" | "this_year" | "custom";

function dateRange(filter: DateFilter, customFrom: string, customTo: string): { from?: string; to?: string } {
  const today = colomboToday();
  if (filter === "") return {};
  if (filter === "custom") return { from: customFrom || undefined, to: customTo || undefined };
  const todayAtMidnight = new Date(`${today}T00:00:00+05:30`);
  const shift = (days: number) => new Date(todayAtMidnight.getTime() + days * 86_400_000).toISOString().slice(0, 10);
  if (filter === "today") return { from: today, to: today };
  if (filter === "yesterday") return { from: shift(-1), to: shift(-1) };
  if (filter === "this_week") {
    const day = todayAtMidnight.getUTCDay();
    return { from: shift(-((day + 6) % 7)), to: today };
  }
  if (filter === "this_month") return { from: `${today.slice(0, 8)}01`, to: today };
  return { from: `${today.slice(0, 4)}-01-01`, to: today };
}

/** Parcel register. Server-side filtering and pagination; scope is server-side too. */
export default function OpsParcels() {
  const { session } = useAuth();
  const role = session!.user.role;
  const [search, setSearch] = React.useState("");
  const [status, setStatus] = React.useState("");
  const [merchantId, setMerchantId] = React.useState("");
  const [dateFilter, setDateFilter] = React.useState<DateFilter>("");
  const [customFrom, setCustomFrom] = React.useState("");
  const [customTo, setCustomTo] = React.useState("");
  const [pageSize, setPageSize] = React.useState<100 | 250 | 500 | 1000>(100);
  const [page, setPage] = React.useState(1);
  const [openAwb, setOpenAwb] = React.useState<string | null>(null);

  const debounced = useDebounced(search, 250);
  const range = dateRange(dateFilter, customFrom, customTo);
  React.useEffect(() => setPage(1), [debounced, status, merchantId, dateFilter, customFrom, customTo, pageSize]);

  const merchants = useQuery({
    ...orpc.merchants.options.queryOptions(),
    staleTime: 5 * 60 * 1000,
  });

  const list = useQuery(
    orpc.parcels.list.queryOptions({
      input: {
        page,
        pageSize,
        search: debounced.trim() || undefined,
        status: status ? [status] : undefined,
        merchantId: merchantId || undefined,
        createdFrom: range.from,
        createdTo: range.to,
      },
    }),
  );

  const merchantName = React.useCallback(
    (id: string) => merchants.data?.find((m) => m.id === id)?.name ?? id,
    [merchants.data],
  );

  const columns: Column<Row>[] = [
    { key: "awb", header: "Tracking number", width: "w-[150px]", cell: (r) => <MonoCell>{r.awb}</MonoCell> },
    {
      key: "status",
      header: "Status",
      width: "w-[150px]",
      cell: (r) => <StatusPill status={r.status} />,
    },
    {
      key: "merchant",
      header: "Merchant",
      width: "w-[180px]",
      cell: (r) => <span className="truncate">{r.merchantName ?? merchantName(r.merchantId)}</span>,
    },
    {
      key: "consignee",
      header: "Consignee",
      cell: (r) => (
        <div className="min-w-0">
          <p className="truncate">{r.consigneeName}</p>
          <p className="truncate font-mono text-[11px] text-muted-foreground">
            {r.consigneePhone}
          </p>
        </div>
      ),
    },
    {
      key: "destination",
      header: "Destination hub / district",
      width: "w-[210px]",
      cell: (r) => (
        <span className="truncate text-muted-foreground" title={destinationDisplay(r)}>
          {destinationDisplay(r)}
        </span>
      ),
    },
    {
      key: "weight",
      header: "Weight",
      align: "right",
      width: "w-[90px]",
      className: "font-mono text-muted-foreground",
      cell: (r) => grams(r.weightGrams),
    },
    {
      key: "cod",
      header: "COD (Rs.)",
      align: "right",
      width: "w-[110px]",
      className: "font-mono",
      cell: (r) =>
        r.codAmountCents > 0 ? (
          amount(r.codAmountCents)
        ) : (
          <span className="text-muted-foreground">—</span>
        ),
    },
    {
      key: "deliveryCharge",
      header: "Delivery charge collected",
      width: "w-[190px]",
      className: "font-mono",
      cell: (r) =>
        r.codIncludesDeliveryCharge ? (
          <span>
            {r.deliveryChargeIncludedCents != null ? amount(r.deliveryChargeIncludedCents) : "Amount unavailable"}
            <span className="ml-1.5 font-sans text-[11px] text-status-good">Yes</span>
          </span>
        ) : (
          <span className="text-muted-foreground">
            — <span className="ml-1.5 font-sans text-[11px]">No</span>
          </span>
        ),
    },
    {
      key: "booked",
      header: "Booked",
      align: "right",
      width: "w-[110px]",
      className: "font-mono text-muted-foreground",
      cell: (r) => date(r.createdAt),
    },
  ];

  return (
    <Page
      title="Parcels"
      description="Parcels booked by your hub and assigned sub-branches. After a parcel moves elsewhere, you can still track its status and custody history, but operational updates belong to the current hub."
      actions={
        role === "ops" || role === "admin" ? (
          <Button asChild>
            <Link href="/ops/book">Book a parcel</Link>
          </Button>
        ) : null
      }
      bleed
    >
      <DataTable
        columns={columns}
        rows={(list.data?.rows ?? []) as unknown as Row[]}
        rowKey={(r) => r.id}
        loading={list.isLoading}
        error={list.error ? apiMessage(list.error, "The parcel register is unavailable.") : null}
        onRowClick={(r) => setOpenAwb(r.awb)}
        dense
        emptyTitle="No parcel matches these filters"
        emptyDescription="Clear the status or merchant filter, or widen the search — it matches tracking number, consignee name and consignee phone only."
        filters={
          <>
            <Field label="Search" className="w-72">
              <div className="relative">
                <Search
                  className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
                  aria-hidden
                />
                <Input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="tracking number, consignee or phone"
                  className="pl-8 font-mono text-[13px]"
                />
              </div>
            </Field>
            <Field label="Status" className="w-52">
              <Select value={status} onChange={(e) => setStatus(e.target.value)}>
                <option value="">All statuses</option>
                {BOARD_ORDER.map((s) => (
                  <option key={s} value={s}>
                    {humanise(s)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Merchant" className="w-56">
              <Select value={merchantId} onChange={(e) => setMerchantId(e.target.value)}>
                <option value="">All merchants</option>
                {(merchants.data ?? []).map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Booked date" className="w-48">
              <Select value={dateFilter} onChange={(e) => setDateFilter(e.target.value as DateFilter)}>
                <option value="">All dates</option>
                <option value="today">Today</option>
                <option value="yesterday">Yesterday</option>
                <option value="this_week">This week</option>
                <option value="this_month">This month</option>
                <option value="this_year">This year</option>
                <option value="custom">Custom date range</option>
              </Select>
            </Field>
            {dateFilter === "custom" ? (
              <>
                <Field label="From" className="w-40">
                  <Input type="date" value={customFrom} max={customTo || undefined} onChange={(e) => setCustomFrom(e.target.value)} />
                </Field>
                <Field label="To" className="w-40">
                  <Input type="date" value={customTo} min={customFrom || undefined} max={colomboToday()} onChange={(e) => setCustomTo(e.target.value)} />
                </Field>
              </>
            ) : null}
            <Field label="Rows" className="w-28">
              <Select value={String(pageSize)} onChange={(e) => setPageSize(Number(e.target.value) as 100 | 250 | 500 | 1000)}>
                <option value="100">100</option>
                <option value="250">250</option>
                <option value="500">500</option>
                <option value="1000">1000</option>
              </Select>
            </Field>
            {search || status || merchantId || dateFilter ? (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setSearch("");
                  setStatus("");
                  setMerchantId("");
                  setDateFilter("");
                  setCustomFrom("");
                  setCustomTo("");
                }}
              >
                Reset
              </Button>
            ) : null}
          </>
        }
        pagination={{
          page: list.data?.page ?? page,
          pageSize: list.data?.pageSize ?? pageSize,
          total: list.data?.total ?? 0,
          onPageChange: setPage,
        }}
        className="min-h-[760px] flex-1"
      />
      <ParcelDrawer awb={openAwb} onOpenChange={(open) => !open && setOpenAwb(null)} />
    </Page>
  );
}

function destinationDisplay(row: Pick<Row, "destinationBranchName" | "destinationDistrict" | "destinationResolutionStatus">): string {
  if (row.destinationBranchName?.trim()) return row.destinationBranchName.trim();
  if (!row.destinationDistrict) return "District not found";
  if (row.destinationResolutionStatus === "multiple-locations-for-district") {
    return `${row.destinationDistrict} district · multiple locations`;
  }
  if (row.destinationResolutionStatus === "no-location-for-district") {
    return `${row.destinationDistrict} district · no hub listed`;
  }
  return `${row.destinationDistrict} district`;
}

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = React.useState(value);
  React.useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return debounced;
}
