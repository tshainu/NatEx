import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiMessage, orpc } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Card, ErrorNote, Page, SuccessNote } from "@/components/natex/page";
import { todayInColombo } from "../hr/shared";

export default function FieldLeave() {
  const queryClient = useQueryClient();
  const year = Number(todayInColombo().slice(0, 4));
  const [leaveTypeId, setLeaveTypeId] = React.useState("");
  const [startsOn, setStartsOn] = React.useState(todayInColombo());
  const [endsOn, setEndsOn] = React.useState(todayInColombo());
  const [halfDays, setHalfDays] = React.useState("2");
  const [reason, setReason] = React.useState("");
  const [message, setMessage] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const types = useQuery({ ...orpc.hr.hubLeaveTypes.queryOptions() });
  const balances = useQuery({ ...orpc.hr.riderLeaveBalances.queryOptions({ input: { year } }) });
  const apply = useMutation({
    ...orpc.hr.riderApplyLeave.mutationOptions(),
    onSuccess: () => {
      setError(null);
      setMessage("Leave request submitted and sent to HR for approval.");
      setReason("");
      void queryClient.invalidateQueries({ queryKey: orpc.hr.riderLeaveBalances.key() });
    },
    onError: (cause) => setError(apiMessage(cause, "Leave request could not be submitted.")),
  });
  const activeTypes = (types.data ?? []).filter((type) => type.active);

  return (
    <Page title="My Leave" description="Apply for your own leave. HR will review and approve or reject the request.">
      {message ? <SuccessNote>{message}</SuccessNote> : null}
      {error ? <ErrorNote>{error}</ErrorNote> : null}
      {types.error ? <ErrorNote>{apiMessage(types.error, "Leave types could not be loaded.")}</ErrorNote> : null}
      {balances.error ? <ErrorNote>{apiMessage(balances.error, "Leave balances could not be loaded.")}</ErrorNote> : null}
      <Card title="Apply for leave" description="Paid leave is checked against your configured balance when HR approves it. Use half-day units: 1 = half day, 2 = one full day.">
        <form className="grid gap-3 md:grid-cols-2" onSubmit={(event) => { event.preventDefault(); setMessage(null); setError(null); apply.mutate({ employeeId: "self", leaveTypeId, startsOn, endsOn, halfDays: Number(halfDays), reason }); }}>
          <Field label="Leave type"><select required className="h-9 rounded-md border border-input bg-background px-3 py-2 text-[13px]" value={leaveTypeId} onChange={(event) => setLeaveTypeId(event.target.value)}><option value="">Select leave type</option>{activeTypes.map((type) => <option key={type.id} value={type.id}>{type.name} · {type.paid ? "paid" : "unpaid"}</option>)}</select></Field>
          <Field label="Duration (half-day units)"><Input type="number" required min="1" max="730" step="1" value={halfDays} onChange={(event) => setHalfDays(event.target.value)} /></Field>
          <Field label="Start date"><Input type="date" required value={startsOn} onChange={(event) => setStartsOn(event.target.value)} /></Field>
          <Field label="End date"><Input type="date" required value={endsOn} onChange={(event) => setEndsOn(event.target.value)} /></Field>
          <Field label="Reason" className="md:col-span-2"><Textarea required minLength={3} maxLength={500} value={reason} onChange={(event) => setReason(event.target.value)} placeholder="Explain the reason for your leave" /></Field>
          <div className="md:col-span-2"><Button type="submit" pending={apply.isPending}>Submit leave request</Button></div>
        </form>
      </Card>
      <Card title={`My paid-leave balance · ${year}`} description="Pending requests do not consume balance until approved.">
        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">{(balances.data ?? []).filter((row) => row.paid).map((row) => <div key={row.leaveTypeId} className="rounded-md border border-border p-3 text-[13px]"><div className="font-medium">{row.leaveType}</div><div className="mt-1 text-muted-foreground">Available: <strong>{row.availableHalfDays / 2} days</strong></div><div className="text-[12px] text-muted-foreground">Used {row.usedHalfDays / 2} of {row.entitlementHalfDays / 2} days</div></div>)}</div>
        {!balances.isPending && !(balances.data ?? []).some((row) => row.paid) ? <p className="text-[13px] text-muted-foreground">No paid-leave balance has been configured yet. HR can still review unpaid leave requests.</p> : null}
      </Card>
    </Page>
  );
}
