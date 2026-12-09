import React from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import DateTimePicker, { type DateTimePickerEvent } from "@react-native-community/datetimepicker";
import { useQuery } from "@tanstack/react-query";
import { Card, Empty, Panel } from "../../components/natex/card";
import { Button } from "../../components/natex/button";
import { Screen, ScreenHeader } from "../../components/natex/screen";
import { Body, Label, Mono, Small, Title } from "../../components/natex/text";
import { apiMessage, orpc } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { useColors } from "../../hooks/use-colors";
import { money } from "../../lib/format";

function isoDate(value: Date) { return value.toISOString().slice(0, 10); }
function dateValue(value: string) { return new Date(`${value}T12:00:00`); }
function startOfToday() { return isoDate(new Date()); }

export default function RiderSettlementReportScreen() {
  const colors = useColors();
  const { user } = useAuth();
  const [from, setFrom] = React.useState(startOfToday());
  const [to, setTo] = React.useState(startOfToday());
  const [draftFrom, setDraftFrom] = React.useState(from);
  const [draftTo, setDraftTo] = React.useState(to);
  const [picker, setPicker] = React.useState<"from" | "to" | null>(null);
  const report = useQuery({ ...orpc.cod.myUndeposited.queryOptions({ input: { riderId: user?.id } }), enabled: Boolean(user?.id) });
  const apply = () => { if (draftFrom <= draftTo) { setFrom(draftFrom); setTo(draftTo); } };

  return <Screen>
    <ScreenHeader title="Settlement report" subtitle="Collections currently awaiting hub settlement" />
    <Card><Label>DATE FILTER</Label><View style={styles.range}><DateField label="From" value={draftFrom} onPress={() => setPicker("from")} /><DateField label="To" value={draftTo} onPress={() => setPicker("to")} /></View><Button title="Apply date range" variant="secondary" onPress={apply} /></Card>
    <Panel><Small>{from} to {to}</Small>{report.isPending ? <ActivityIndicator color={colors.primary} /> : report.isError ? <Body color={colors.statusWarn}>{apiMessage(report.error, "Settlement report could not be loaded.")}</Body> : (report.data ?? []).length === 0 ? <Empty title="No outstanding collections" detail="Your unsettled collections will appear here after delivery." /> : <>{(report.data ?? []).map((entry) => <View key={entry.id} style={styles.row}><View style={styles.flex}><Body>{entry.awb ?? entry.id}</Body><Small>{entry.merchantId ?? "Merchant not recorded"} · {entry.ts ? new Date(entry.ts).toLocaleDateString() : "—"}</Small></View><Mono>{money(entry.amountCents)}</Mono></View>)}<Small style={styles.note}>This report currently shows the existing COD ledger entries. Runsheet-level settlement confirmation and delivery-charge allocation will be connected through the hub settlement workflow.</Small></>}</Panel>
    {picker ? <DateTimePicker value={dateValue(picker === "from" ? draftFrom : draftTo)} mode="date" display="calendar" maximumDate={new Date()} onChange={(event: DateTimePickerEvent, selected?: Date) => { if (event.type === "set" && selected) { const next = isoDate(selected); if (picker === "from") setDraftFrom(next); else setDraftTo(next); } setPicker(null); }} /> : null}
  </Screen>;
}

function DateField({ label, value, onPress }: { label: string; value: string; onPress: () => void }) { const colors = useColors(); return <Pressable onPress={onPress} style={[styles.dateField, { borderColor: colors.border, backgroundColor: colors.surface }]}><Small>{label}</Small><Body>{value}</Body></Pressable>; }
const styles = StyleSheet.create({ flex: { flex: 1 }, range: { flexDirection: "row", gap: 10 }, dateField: { flex: 1, minHeight: 58, borderWidth: 1, borderRadius: 14, paddingHorizontal: 12, paddingVertical: 8, justifyContent: "center" }, row: { flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: "rgba(128,128,128,.3)" }, note: { marginTop: 14 } });
