import React from "react";
import { Pressable, StyleSheet, View } from "react-native";
import DateTimePicker, { type DateTimePickerEvent } from "@react-native-community/datetimepicker";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Screen, ScreenHeader } from "../../components/natex/screen";
import { Panel } from "../../components/natex/card";
import { Body, Label, Small } from "../../components/natex/text";
import { Button } from "../../components/natex/button";
import { Input } from "../../components/natex/input";
import { apiMessage, orpc } from "../../lib/api";
import { useColors } from "../../hooks/use-colors";

function isoDate(value: Date) { return value.toISOString().slice(0, 10); }
function dateValue(value: string) { return value ? new Date(`${value}T12:00:00`) : new Date(); }

export default function RiderLeaveScreen() {
  const colors = useColors();
  const queryClient = useQueryClient();
  const year = new Date().getFullYear();
  const balances = useQuery(orpc.hr.riderLeaveBalances.queryOptions({ input: { year } }));
  const [leaveTypeId, setLeaveTypeId] = React.useState("");
  const [startsOn, setStartsOn] = React.useState("");
  const [endsOn, setEndsOn] = React.useState("");
  const [picker, setPicker] = React.useState<"start" | "end" | null>(null);
  const [reason, setReason] = React.useState("");
  const [message, setMessage] = React.useState<string | null>(null);
  const types = (balances.data ?? []).filter((item) => item.leaveTypeId);
  React.useEffect(() => { if (!leaveTypeId && types[0]?.leaveTypeId) setLeaveTypeId(types[0].leaveTypeId); }, [leaveTypeId, types]);
  const applyLeave = useMutation({
    ...orpc.hr.riderApplyLeave.mutationOptions(),
    onSuccess: () => { setMessage("Leave request sent to HR for approval."); setReason(""); setStartsOn(""); setEndsOn(""); void queryClient.invalidateQueries({ queryKey: orpc.hr.riderLeaveBalances.key() }); },
    onError: (error) => setMessage(apiMessage(error, "Leave request could not be submitted.")),
  });
  const validDates = Boolean(startsOn && endsOn && !Number.isNaN(Date.parse(startsOn)) && !Number.isNaN(Date.parse(endsOn)) && Date.parse(endsOn) >= Date.parse(startsOn));
  return <Screen><ScreenHeader title="Leave management" subtitle="Balances and leave requests" />
    <Panel><Label>LEAVE BALANCES · {year}</Label>{(balances.data ?? []).map((item) => <Panel key={item.leaveTypeId} style={styles.leaveRow}><Body>{item.leaveType}</Body><Small>Allocated: {item.entitlementHalfDays / 2} days · Used: {item.usedHalfDays / 2} days · Balance: {item.availableHalfDays / 2} days</Small></Panel>)}{!(balances.data ?? []).length ? <Small>No leave balance records available.</Small> : null}</Panel>
    <Panel><Label>APPLY LEAVE IN ADVANCE</Label><View style={styles.formGap}>
      <Input label="Leave type" value={types.find((item) => item.leaveTypeId === leaveTypeId)?.leaveType ?? "Select a leave type"} editable={false} />
      <View style={styles.leaveTypeButtons}>{types.slice(0, 4).map((item) => <Pressable key={item.leaveTypeId} onPress={() => setLeaveTypeId(item.leaveTypeId)} style={[styles.leaveType, { borderColor: item.leaveTypeId === leaveTypeId ? colors.primary : colors.border }]}><Small>{item.leaveType}</Small></Pressable>)}</View>
      <LeaveDateField label="Start date" value={startsOn} onPress={() => setPicker("start")} />
      <LeaveDateField label="End date" value={endsOn} onPress={() => setPicker("end")} />
      <Input label="Reason" value={reason} onChangeText={setReason} multiline />
      <Button title="Send leave request" loading={applyLeave.isPending} disabled={!leaveTypeId || !validDates || !reason.trim()} onPress={() => { const days = Math.floor((Date.parse(endsOn) - Date.parse(startsOn)) / 86400000) + 1; applyLeave.mutate({ employeeId: "self", leaveTypeId, startsOn, endsOn, halfDays: days * 2, reason }); }} />
      {message ? <Small color={applyLeave.isError ? colors.statusWarn : colors.primary}>{message}</Small> : null}
    </View></Panel>
    {picker ? <DateTimePicker value={dateValue(picker === "start" ? startsOn : endsOn)} mode="date" display="calendar" onChange={(event: DateTimePickerEvent, selected?: Date) => { if (event.type === "set" && selected) { const next = isoDate(selected); if (picker === "start") setStartsOn(next); else setEndsOn(next); } setPicker(null); }} /> : null}
  </Screen>;
}

function LeaveDateField({ label, value, onPress }: { label: string; value: string; onPress: () => void }) {
  const colors = useColors();
  return <Pressable accessibilityRole="button" onPress={onPress} style={[styles.leaveDate, { borderColor: colors.border, backgroundColor: colors.surface }]}><Small>{label}</Small><Body>{value || "Select date"}</Body></Pressable>;
}

const styles = StyleSheet.create({
  leaveRow: { paddingVertical: 10, marginTop: 8 },
  formGap: { gap: 10 },
  leaveTypeButtons: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  leaveType: { paddingHorizontal: 10, paddingVertical: 8, borderWidth: 1, borderRadius: 10 },
  leaveDate: { minHeight: 58, borderWidth: 1, borderRadius: 14, paddingHorizontal: 12, paddingVertical: 8, justifyContent: "center", gap: 2 },
});
