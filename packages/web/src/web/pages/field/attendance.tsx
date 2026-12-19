import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { apiMessage, orpc } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card, ErrorNote, Page, SuccessNote } from "@/components/natex/page";
import { todayInColombo } from "../hr/shared";

function formatTime(value: string | Date | null | undefined) {
  return value ? new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "—";
}

export default function FieldAttendance() {
  const queryClient = useQueryClient();
  const [message, setMessage] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const status = useQuery({ ...orpc.hr.clockStatus.queryOptions({ input: {} }), refetchInterval: 15_000 });
  const refresh = () => void queryClient.invalidateQueries({ queryKey: orpc.hr.clockStatus.key() });
  const clockIn = useMutation({
    ...orpc.hr.clockIn.mutationOptions(),
    onSuccess: () => { setError(null); setMessage("Clock-in recorded and sent for HR approval."); refresh(); },
    onError: (cause) => setError(apiMessage(cause, "Clock-in failed. Please try again.")),
  });
  const clockOut = useMutation({
    ...orpc.hr.clockOut.mutationOptions(),
    onSuccess: () => { setError(null); setMessage("Clock-out recorded and sent for HR approval."); refresh(); },
    onError: (cause) => setError(apiMessage(cause, "Clock-out failed. Please try again.")),
  });
  const openSession = status.data?.openSession;
  const sessions = status.data?.sessions ?? [];
  const today = status.data?.workDate ?? todayInColombo();

  return (
    <Page title="My Attendance" description="Record your personal clock-in and clock-out. Attendance remains pending until HR approval.">
      {message ? <SuccessNote>{message}</SuccessNote> : null}
      {error ? <ErrorNote>{error}</ErrorNote> : null}
      {status.error ? <ErrorNote>{apiMessage(status.error, "Attendance status could not be loaded.")}</ErrorNote> : null}
      <Card title={`Today · ${today}`} description="Use this page to record your own attendance. GPS is optional and does not block attendance.">
        <div className="flex flex-wrap items-center gap-3">
          {!openSession ? (
            <Button pending={clockIn.isPending} onClick={() => { setMessage(null); setError(null); clockIn.mutate({}); }}>Clock in</Button>
          ) : (
            <Button pending={clockOut.isPending} variant="outline" onClick={() => { setMessage(null); setError(null); clockOut.mutate({}); }}>Clock out</Button>
          )}
          <span className="text-[13px] text-muted-foreground">{openSession ? `Clocked in at ${formatTime(openSession.clockInAt)}` : "Not clocked in"}</span>
        </div>
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[420px] text-left text-[13px]">
            <thead><tr className="border-b text-[11px] uppercase text-muted-foreground"><th className="p-2">Session</th><th className="p-2">Clock in</th><th className="p-2">Clock out</th><th className="p-2">Approval</th></tr></thead>
            <tbody>{sessions.map((session, index) => <tr key={session.id} className="border-b border-border/60"><td className="p-2">{index + 1}</td><td className="p-2">{formatTime(session.clockInAt)}</td><td className="p-2">{formatTime(session.clockOutAt)}</td><td className="p-2">{session.approvalStatus ?? "pending"}</td></tr>)}</tbody>
          </table>
          {!sessions.length ? <p className="py-5 text-center text-[13px] text-muted-foreground">No attendance sessions recorded today.</p> : null}
        </div>
      </Card>
    </Page>
  );
}
