import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { client, apiMessage, orpc } from "@/lib/api";
import { dateTime, money } from "@/lib/format";
import { Page, Card, ErrorNote } from "@/components/natex/page";
import { Button } from "@/components/ui/button";
import { Input, Textarea, Field } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Dialog } from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { rupeesToCents } from "@/lib/csv";

const today = () => new Date().toISOString().slice(0, 10);
const methodLabel = (value: string) =>
  value === "bank_deposited"
    ? "Bank deposited"
    : value === "hub_settle"
      ? "Hub settle"
      : "Others";

export default function OpsRiderSettlement() {
  const qc = useQueryClient();
  const [tab, setTab] = React.useState<"pending" | "report">("pending");
  const [riderId, setRiderId] = React.useState("");
  const [runsheetId, setRunsheetId] = React.useState("");
  const [from, setFrom] = React.useState(today());
  const [to, setTo] = React.useState(today());
  const [decision, setDecision] = React.useState<{
    id: string;
    action: "confirmed" | "rejected";
  } | null>(null);
  const [reason, setReason] = React.useState("");
  const [openSettlementId, setOpenSettlementId] = React.useState<string | null>(
    null,
  );
  const [receiveOpen, setReceiveOpen] = React.useState(false);
  const [receiveRiderId, setReceiveRiderId] = React.useState("");
  const [receiveRunsheetId, setReceiveRunsheetId] = React.useState("");
  const [receiveAmount, setReceiveAmount] = React.useState("");
  const [receiveMethod, setReceiveMethod] = React.useState<
    "bank_deposited" | "hub_settle" | "others"
  >("hub_settle");
  const [receiveRemark, setReceiveRemark] = React.useState("");
  const [receiveClientId, setReceiveClientId] = React.useState("");

  const riders = useQuery({
    ...orpc.identity.listRiders.queryOptions(),
    staleTime: 300_000,
  });
  const runsheets = useQuery({
    ...orpc.cod.runsheets.queryOptions({
      input: { from: from || undefined, to: to || undefined },
    }),
    enabled: from <= to,
  });
  const detail = useQuery({
    ...orpc.cod.detail.queryOptions({ input: { runsheetId } }),
    enabled: Boolean(runsheetId),
  });
  const receiveDetail = useQuery({
    ...orpc.cod.detail.queryOptions({
      input: { runsheetId: receiveRunsheetId },
    }),
    enabled: Boolean(receiveRunsheetId) && receiveOpen,
  });
  const pending = useQuery({
    ...orpc.cod.report.queryOptions({
      input: {
        from: from || undefined,
        to: to || undefined,
        riderId: riderId || undefined,
        runsheetId: runsheetId || undefined,
        status: "submitted",
      },
    }),
    enabled: from <= to,
  });
  const report = useQuery({
    ...orpc.cod.report.queryOptions({
      input: {
        from: from || undefined,
        to: to || undefined,
        riderId: riderId || undefined,
        runsheetId: runsheetId || undefined,
      },
    }),
    enabled: tab === "report" && from <= to,
  });
  const decide = useMutation({
    mutationFn: (input: {
      id: string;
      decision: "confirmed" | "rejected";
      reason?: string;
    }) =>
      client.cod.decide({
        settlementId: input.id,
        decision: input.decision,
        reason: input.reason,
      }),
    onSuccess: async () => {
      setDecision(null);
      setReason("");
      await Promise.all([
        qc.invalidateQueries({ queryKey: orpc.cod.report.key() }),
        qc.invalidateQueries({ queryKey: orpc.cod.runsheets.key() }),
        qc.invalidateQueries({ queryKey: orpc.cod.detail.key() }),
      ]);
    },
  });
  const receive = useMutation({
    mutationFn: () => {
      const parsed = rupeesToCents(receiveAmount);
      if ("error" in parsed) throw new Error(parsed.error);
      if (!receiveRunsheetId) throw new Error("Select a runsheet.");
      if (!receiveClientId)
        throw new Error("Start a new receipt before saving.");
      if (receiveMethod === "others" && !receiveRemark.trim())
        throw new Error("A remark is required for the others payment method.");
      return client.cod.receive({
        runsheetId: receiveRunsheetId,
        clientId: receiveClientId,
        paymentMethod: receiveMethod,
        amountCents: parsed.cents,
        remark: receiveRemark.trim() || undefined,
      });
    },
    onSuccess: async () => {
      setReceiveOpen(false);
      setReceiveRiderId("");
      setReceiveRunsheetId("");
      setReceiveAmount("");
      setReceiveRemark("");
      setReceiveClientId("");
      await Promise.all([
        qc.invalidateQueries({ queryKey: orpc.cod.report.key() }),
        qc.invalidateQueries({ queryKey: orpc.cod.runsheets.key() }),
        qc.invalidateQueries({ queryKey: orpc.cod.detail.key() }),
      ]);
    },
  });

  const selectedRun = (runsheets.data ?? []).find(
    (run) => run.id === runsheetId,
  );
  const rows =
    tab === "pending" ? (pending.data?.rows ?? []) : (report.data?.rows ?? []);
  const sums = tab === "pending" ? pending.data?.sums : report.data?.sums;
  const activeQuery = tab === "pending" ? pending : report;
  const selectedSettlement =
    rows.find((row) => row.id === openSettlementId) ?? null;
  const selectedItems =
    (tab === "pending" ? pending.data?.items : report.data?.items)?.filter(
      (item) => item.settlementId === openSettlementId,
    ) ?? [];
  const invalid = from > to;

  return (
    <Page
      title="Rider Settlement"
      description="Review submitted rider handovers, inspect parcel allocation, and confirm or reject settlements."
    >
      <div
        className="mb-4 flex gap-1 rounded-lg border border-border bg-muted/30 p-1"
        role="tablist"
      >
        {(
          [
            ["pending", "Pending settlements"],
            ["report", "Settlement report"],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="tab"
            aria-selected={tab === value}
            onClick={() => setTab(value)}
            className={`rounded-md px-3 py-2 text-sm font-medium ${tab === value ? "bg-card shadow-sm" : "text-muted-foreground"}`}
          >
            {label}
          </button>
        ))}
      </div>
      <Card
        className="border-brand/25 shadow-sm"
        title="Settlement filters"
        description="Only riders and runsheets returned by the authorized server scope are available."
      >
        <div className="grid gap-3 md:grid-cols-4">
          <Field label="Rider">
            <Select
              value={riderId}
              onChange={(e) => {
                setRiderId(e.target.value);
                setRunsheetId("");
              }}
            >
              <option value="">All authorized riders</option>
              {(riders.data ?? []).map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name} · {r.id}
                </option>
              ))}
            </Select>
          </Field>
          <Field label="Runsheet">
            <Select
              value={runsheetId}
              onChange={(e) => setRunsheetId(e.target.value)}
            >
              <option value="">All runsheets</option>
              {(runsheets.data ?? [])
                .filter((r) => !riderId || r.riderId === riderId)
                .map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.code} · {r.riderName ?? r.riderId}
                  </option>
                ))}
            </Select>
          </Field>
          <Field label="From">
            <Input
              type="date"
              value={from}
              onChange={(e) => setFrom(e.target.value)}
            />
          </Field>
          <Field label="To">
            <Input
              type="date"
              value={to}
              onChange={(e) => setTo(e.target.value)}
            />
          </Field>
        </div>
        {invalid ? (
          <ErrorNote>Choose a start date on or before the end date.</ErrorNote>
        ) : null}
      </Card>
      <div className="mt-4 flex justify-end">
        <Button
          onClick={() => {
            setReceiveClientId(
              `nos-receive-${Date.now()}-${Math.random().toString(36).slice(2)}`,
            );
            setReceiveOpen(true);
          }}
        >
          Get Settlement
        </Button>
      </div>
      <div className="mt-4 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {[
          [
            "Settled",
            sums?.settledCents,
            "border-status-good/40 bg-status-good/5",
          ],
          ["Submitted", sums?.submittedCents, "border-brand/35 bg-brand/5"],
          [
            "Remaining",
            sums?.remainingCents,
            "border-status-warn/40 bg-status-warn/5",
          ],
          [
            "COD / delivery / additional",
            `${money(sums?.codCents ?? 0)} / ${money(sums?.deliveryCents ?? 0)} / ${money(sums?.additionalCents ?? 0)}`,
            "border-border bg-muted/20",
          ],
        ].map(([label, value, tone]) => (
          <Card key={String(label)} className={`p-3 shadow-sm ${tone}`}>
            <p className="text-[11px] uppercase tracking-wide text-muted-foreground">
              {label}
            </p>
            <p className="mt-1 font-mono text-lg font-semibold">
              {typeof value === "number" ? money(value) : value}
            </p>
          </Card>
        ))}
      </div>
      <DailySettlementGraph rows={rows} />
      {tab === "pending" && runsheetId && detail.data ? (
        <Card
          className="mt-4 border-brand/20 shadow-sm"
          title={`Runsheet balance · ${selectedRun?.code ?? runsheetId}`}
          description="This is the complete parcel-level balance for the selected runsheet."
        >
          <ParcelTable items={detail.data.items} />
        </Card>
      ) : null}
      {selectedSettlement ? (
        <Card
          className="mt-4 border-brand/20 shadow-sm"
          title={`Settlement ${selectedSettlement.code}`}
          description="Immutable parcel snapshot and approval history for this handover."
        >
          <div className="mb-4 grid gap-3 sm:grid-cols-4">
            <Info
              label="Rider"
              value={selectedSettlement.riderName ?? selectedSettlement.riderId}
            />
            <Info label="Runsheet" value={selectedSettlement.runsheetCode} />
            <Info
              label="Submitted by"
              value={selectedSettlement.submittedByName}
            />
            <Info
              label="Confirmed by"
              value={
                selectedSettlement.confirmedByName ?? "Awaiting hub decision"
              }
            />
          </div>
          <div className="mb-4 grid gap-3 sm:grid-cols-4">
            <Info
              label="Payment method"
              value={methodLabel(selectedSettlement.paymentMethod)}
            />
            <Info
              label="Submitted"
              value={dateTime(selectedSettlement.submittedAt)}
            />
            <Info
              label="Decision"
              value={
                selectedSettlement.confirmedAt
                  ? dateTime(selectedSettlement.confirmedAt)
                  : selectedSettlement.status
              }
            />
            <Info
              label="Runsheet remaining"
              value={money(selectedSettlement.remainingCents ?? 0)}
            />
          </div>
          {selectedSettlement.remark ? (
            <p className="mb-4 rounded-md border bg-muted/20 p-3 text-sm">
              <strong>Rider remark:</strong> {selectedSettlement.remark}
            </p>
          ) : null}
          {selectedSettlement.rejectionReason ? (
            <p className="mb-4 rounded-md border border-destructive/30 bg-destructive/5 p-3 text-sm">
              <strong>Rejection reason:</strong>{" "}
              {selectedSettlement.rejectionReason}
            </p>
          ) : null}
          <ParcelTable items={selectedItems} />
        </Card>
      ) : null}
      <Card
        className="mt-4 border-brand/20 shadow-sm"
        title={
          tab === "pending" ? "Awaiting hub decision" : "Settlement history"
        }
      >
        {activeQuery.isPending ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            Loading settlements…
          </p>
        ) : activeQuery.isError ? (
          <ErrorNote>
            {apiMessage(activeQuery.error, "Settlements could not be loaded.")}
          </ErrorNote>
        ) : !rows.length ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            {tab === "pending"
              ? "No submitted settlements match these filters."
              : "No settlement records match these filters."}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full min-w-[1120px] text-left text-[13px]">
              <thead>
                <tr className="border-b text-[11px] uppercase text-muted-foreground">
                  <th className="p-2">Settlement / runsheet / rider</th>
                  <th className="p-2">Submitted</th>
                  <th className="p-2">Amount</th>
                  <th className="p-2">Payment</th>
                  <th className="p-2">Remaining</th>
                  <th className="p-2">Status</th>
                  <th className="p-2">Actions</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr
                    key={row.id}
                    className={`border-b border-border/60 ${openSettlementId === row.id ? "bg-muted/30" : ""}`}
                  >
                    <td className="p-2">
                      <button
                        type="button"
                        className="text-left"
                        onClick={() => setOpenSettlementId(row.id)}
                      >
                        <span className="font-medium underline decoration-dotted underline-offset-2">
                          {row.code}
                        </span>
                        <span className="block text-xs text-muted-foreground">
                          {row.runsheetCode} · {row.riderName ?? row.riderId}
                        </span>
                      </button>
                    </td>
                    <td className="p-2">{dateTime(row.submittedAt)}</td>
                    <td className="p-2 font-mono font-semibold">
                      {money(row.settledCents)}
                    </td>
                    <td className="p-2">
                      {methodLabel(row.paymentMethod)}
                      {row.remark ? (
                        <span className="block max-w-[180px] truncate text-xs text-muted-foreground">
                          {row.remark}
                        </span>
                      ) : null}
                    </td>
                    <td className="p-2 font-mono">
                      {money(row.remainingCents ?? 0)}
                    </td>
                    <td className="p-2">
                      <Badge
                        variant={
                          row.status === "confirmed"
                            ? "good"
                            : row.status === "submitted"
                              ? "brand"
                              : "muted"
                        }
                      >
                        {row.status}
                      </Badge>
                    </td>
                    <td className="p-2">
                      <div className="flex gap-2">
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => setOpenSettlementId(row.id)}
                        >
                          View details
                        </Button>
                        {row.status === "submitted" ? (
                          <>
                            <Button
                              size="sm"
                              onClick={() =>
                                setDecision({ id: row.id, action: "confirmed" })
                              }
                            >
                              Confirm
                            </Button>
                            <Button
                              size="sm"
                              variant="destructive"
                              onClick={() =>
                                setDecision({ id: row.id, action: "rejected" })
                              }
                            >
                              Reject
                            </Button>
                          </>
                        ) : null}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      <Dialog
        open={receiveOpen}
        onOpenChange={(open) => {
          setReceiveOpen(open);
          if (!open) {
            setReceiveRiderId("");
            setReceiveRunsheetId("");
            setReceiveAmount("");
            setReceiveRemark("");
            setReceiveClientId("");
            receive.reset();
          }
        }}
        title="Get Settlement"
        description="Record a confirmed hub receipt from a rider."
        className="w-[720px]"
        footer={
          <div className="flex items-center justify-between gap-3">
            <p className="text-xs text-muted-foreground">
              The receipt cannot exceed the current runsheet balance.
            </p>
            <div className="flex gap-2">
              <Button variant="outline" onClick={() => setReceiveOpen(false)}>
                Cancel
              </Button>
              <Button
                pending={receive.isPending}
                disabled={
                  !receiveRiderId ||
                  !receiveRunsheetId ||
                  !receiveAmount.trim() ||
                  (receiveMethod === "others" && !receiveRemark.trim())
                }
                onClick={() => receive.mutate()}
              >
                Save confirmed receipt
              </Button>
            </div>
          </div>
        }
      >
        <div className="space-y-5">
          <div className="grid gap-4 rounded-lg border border-brand/25 bg-brand/5 p-4 md:grid-cols-2">
            <Field label="Rider">
              <Select
                value={receiveRiderId}
                onChange={(e) => {
                  setReceiveRiderId(e.target.value);
                  setReceiveRunsheetId("");
                }}
              >
                <option value="">Select rider</option>
                {(riders.data ?? []).map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name} · {r.id}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Runsheet">
              <Select
                value={receiveRunsheetId}
                onChange={(e) => setReceiveRunsheetId(e.target.value)}
                disabled={!receiveRiderId}
              >
                <option value="">Select runsheet</option>
                {(runsheets.data ?? [])
                  .filter((run) => run.riderId === receiveRiderId)
                  .map((run) => (
                    <option key={run.id} value={run.id}>
                      {run.code} · {run.runDate}
                    </option>
                  ))}
              </Select>
            </Field>
          </div>
          {receiveDetail.data ? (
            <div className="rounded-lg border border-status-good/35 bg-status-good/5 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-xs uppercase tracking-wide text-muted-foreground">
                    Current runsheet balance
                  </p>
                  <p className="mt-1 font-mono text-2xl font-semibold">
                    {money(receiveDetail.data.totals.remainingCents)}
                  </p>
                </div>
                <Badge variant="outline">
                  {receiveDetail.data.items.length} parcels
                </Badge>
              </div>
              <div className="mt-3 grid gap-2 text-xs text-muted-foreground sm:grid-cols-3">
                <span>
                  COD{" "}
                  <b className="font-mono text-foreground">
                    {money(receiveDetail.data.totals.codCents)}
                  </b>
                </span>
                <span>
                  Delivery{" "}
                  <b className="font-mono text-foreground">
                    {money(receiveDetail.data.totals.deliveryCents)}
                  </b>
                </span>
                <span>
                  Additional{" "}
                  <b className="font-mono text-foreground">
                    {money(receiveDetail.data.totals.additionalCents)}
                  </b>
                </span>
              </div>
            </div>
          ) : null}
          <div className="grid gap-4 md:grid-cols-2">
            <Field label="Amount received" hint="Enter rupees.">
              <Input
                className="h-11 text-lg font-mono"
                inputMode="decimal"
                value={receiveAmount}
                onChange={(e) => setReceiveAmount(e.target.value)}
                placeholder="0.00"
              />
            </Field>
            <Field label="Paid method">
              <Select
                className="h-11"
                value={receiveMethod}
                onChange={(e) =>
                  setReceiveMethod(
                    e.target.value as
                      "bank_deposited" | "hub_settle" | "others",
                  )
                }
              >
                <option value="bank_deposited">Bank deposited</option>
                <option value="hub_settle">Hub settle</option>
                <option value="others">Others</option>
              </Select>
            </Field>
          </div>
          {receiveMethod === "others" ? (
            <Field label="Remark" hint="Required for Others">
              <Textarea
                value={receiveRemark}
                onChange={(e) => setReceiveRemark(e.target.value)}
                placeholder="Explain how the money was received"
                className="min-h-[90px]"
              />
            </Field>
          ) : null}
          {receiveDetail.isError ? (
            <ErrorNote>
              {apiMessage(
                receiveDetail.error,
                "Runsheet balance could not be loaded.",
              )}
            </ErrorNote>
          ) : null}
          {receive.isError ? (
            <ErrorNote>
              {apiMessage(receive.error, "Settlement could not be saved.")}
            </ErrorNote>
          ) : null}
        </div>
      </Dialog>
      <Dialog
        open={Boolean(decision)}
        onOpenChange={(open) => {
          if (!open) {
            setDecision(null);
            setReason("");
          }
        }}
        title={
          decision?.action === "rejected"
            ? "Reject settlement"
            : "Confirm settlement"
        }
        description={
          decision?.action === "rejected"
            ? "A reason is required and will be recorded in the audit history."
            : "Confirm that the amount and payment method have been checked against the hub handover."
        }
      >
        {decision?.action === "rejected" ? (
          <Textarea
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="Reason for rejection"
            className="min-h-[100px]"
          />
        ) : (
          <p className="text-sm text-muted-foreground">
            This action cannot be undone from this screen.
          </p>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="outline" onClick={() => setDecision(null)}>
            Cancel
          </Button>
          <Button
            variant={
              decision?.action === "rejected" ? "destructive" : "default"
            }
            pending={decide.isPending}
            disabled={decision?.action === "rejected" && !reason.trim()}
            onClick={() =>
              decision &&
              decide.mutate({
                id: decision.id,
                decision: decision.action,
                reason: reason.trim() || undefined,
              })
            }
          >
            {decision?.action === "rejected"
              ? "Reject settlement"
              : "Confirm settlement"}
          </Button>
        </div>
        {decide.isError ? (
          <ErrorNote>
            {apiMessage(decide.error, "Settlement decision failed.")}
          </ErrorNote>
        ) : null}
      </Dialog>
    </Page>
  );
}

function DailySettlementGraph({
  rows,
}: {
  rows: Array<{ submittedAt: string | Date; settledCents: number }>;
}) {
  const daily = new Map<string, number>();
  for (const row of rows) {
    const date = new Date(row.submittedAt).toISOString().slice(0, 10);
    daily.set(date, (daily.get(date) ?? 0) + row.settledCents);
  }
  const points = [...daily.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-14);
  const max = Math.max(...points.map(([, value]) => value), 1);
  const width = 720;
  const height = 220;
  const padX = 38;
  const padY = 24;
  const chartWidth = width - padX * 2;
  const chartHeight = height - padY * 2;
  const coords = points.map(([, value], index) => ({
    x:
      points.length <= 1
        ? width / 2
        : padX + (index / (points.length - 1)) * chartWidth,
    y: padY + chartHeight - (value / max) * chartHeight,
  }));
  const line = coords
    .map(
      (point, index) =>
        `${index ? "L" : "M"}${point.x.toFixed(1)} ${point.y.toFixed(1)}`,
    )
    .join(" ");
  return (
    <Card
      className="mt-4 border-brand/20 shadow-sm"
      title="Daily settlement"
      description="Confirmed and submitted settlement value by day, using the current filters."
    >
      <div className="overflow-x-auto">
        <svg
          viewBox={`0 0 ${width} ${height}`}
          className="min-w-[620px]"
          role="img"
          aria-label="Daily settlement graph"
        >
          <line
            x1={padX}
            y1={padY + chartHeight}
            x2={width - padX}
            y2={padY + chartHeight}
            stroke="currentColor"
            className="text-border"
          />
          <line
            x1={padX}
            y1={padY}
            x2={padX}
            y2={padY + chartHeight}
            stroke="currentColor"
            className="text-border"
          />
          {points.length ? (
            <>
              <path
                d={line}
                fill="none"
                stroke="currentColor"
                strokeWidth="3"
                className="text-brand"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
              {coords.map((point, index) => (
                <circle
                  key={points[index][0]}
                  cx={point.x}
                  cy={point.y}
                  r="4"
                  fill="currentColor"
                  className="text-brand"
                />
              ))}
            </>
          ) : (
            <text
              x={width / 2}
              y={height / 2}
              textAnchor="middle"
              className="fill-muted-foreground text-[12px]"
            >
              No settlement data for this range
            </text>
          )}
          {points.map(([date], index) => (
            <text
              key={date}
              x={coords[index]?.x ?? padX}
              y={height - 5}
              textAnchor="middle"
              className="fill-muted-foreground text-[10px]"
            >
              {date.slice(5)}
            </text>
          ))}
          <text
            x="8"
            y={padY + 4}
            className="fill-muted-foreground text-[10px]"
          >
            {money(max)}
          </text>
          <text
            x="8"
            y={padY + chartHeight}
            className="fill-muted-foreground text-[10px]"
          >
            {money(0)}
          </text>
        </svg>
      </div>
    </Card>
  );
}

function ParcelTable({
  items,
}: {
  items: Array<{
    awb: string;
    merchantName: string | null;
    codAmountCents: number;
    deliveryChargeCents: number;
    additionalChargeCents: number;
    codIncludesDeliveryCharge?: boolean;
    deliveryChargeIncludedInCod?: boolean;
    settledCents: number;
    remainingCents: number;
  }>;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full min-w-[900px] text-left text-[12px]">
        <thead>
          <tr className="border-b text-[11px] uppercase text-muted-foreground">
            {[
              "AWB",
              "Merchant",
              "COD",
              "Delivery",
              "Additional",
              "COD includes delivery",
              "Settled",
              "Remaining",
            ].map((h) => (
              <th key={h} className="p-2">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {items.map((item) => (
            <tr key={item.awb} className="border-b border-border/60">
              <td className="p-2 font-mono">{item.awb}</td>
              <td className="p-2">{item.merchantName ?? "—"}</td>
              <td className="p-2 font-mono">{money(item.codAmountCents)}</td>
              <td className="p-2 font-mono">
                {money(item.deliveryChargeCents)}
              </td>
              <td className="p-2 font-mono">
                {money(item.additionalChargeCents)}
              </td>
              <td className="p-2">
                {(item.codIncludesDeliveryCharge ??
                item.deliveryChargeIncludedInCod)
                  ? "Yes"
                  : "No"}
              </td>
              <td className="p-2 font-mono">{money(item.settledCents)}</td>
              <td className="p-2 font-mono font-semibold">
                {money(item.remainingCents)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Info({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-md border bg-muted/20 p-3">
      <p className="text-[10px] uppercase tracking-wide text-muted-foreground">
        {label}
      </p>
      <p className="mt-1 text-sm font-medium">{value}</p>
    </div>
  );
}
