import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import DateTimePicker, { type DateTimePickerEvent } from "@react-native-community/datetimepicker";
import Svg, { G, Rect, Text as SvgText } from "react-native-svg";
import { Button } from "../../components/natex/button";
import { Card, Panel } from "../../components/natex/card";
import { Screen, ScreenHeader } from "../../components/natex/screen";
import { Body, Label, Small, Title } from "../../components/natex/text";
import { apiMessage, orpc } from "../../lib/api";
import { useColors } from "../../hooks/use-colors";

function isoDate(value: Date) { return value.toISOString().slice(0, 10); }
function dateValue(value: string) { return new Date(`${value}T12:00:00`); }
function lastSevenDaysStart() { const d = new Date(); d.setDate(d.getDate() - 6); return isoDate(d); }
function km(value: number) { return (value / 1000).toFixed(2); }
function rideLabel(value: string) { return value === "runsheet" ? "Runsheet" : value.replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase()); }
function timeLabel(value: Date | string | null | undefined) { return value ? new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : null; }

type RegisterEntry = {
  id: string;
  date: string;
  type: string;
  distanceMeters: number;
  countedDistanceMeters: number;
  start: Date | string | null;
  end: Date | string | null;
  status: string;
  startOdometerMeters?: number | null;
  endOdometerMeters?: number | null;
  place?: string | null;
  reason?: string | null;
};

export default function RiderRouteScreen() {
  const colors = useColors();
  const [from, setFrom] = useState(lastSevenDaysStart());
  const [to, setTo] = useState(isoDate(new Date()));
  const [draftFrom, setDraftFrom] = useState(from);
  const [draftTo, setDraftTo] = useState(to);
  const [picker, setPicker] = useState<"from" | "to" | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const rides = useQuery({ ...orpc.riderOperations.openRideOwn.queryOptions({ input: { from, to } }), retry: false });

  const entries = useMemo<RegisterEntry[]>(() => {
    return (rides.data ?? []).map((ride) => ({
        id: `open-${ride.id}`,
        date: isoDate(new Date(ride.startedAt)),
        type: ride.rideType,
        distanceMeters: ride.distanceMeters,
        countedDistanceMeters: ride.distanceMeters,
        start: ride.startedAt,
        end: ride.endedAt,
        status: ride.status,
        place: ride.place,
        reason: ride.reason ?? ride.endReason,
        startOdometerMeters: ride.startOdometerMeters,
        endOdometerMeters: ride.endOdometerMeters,
      })).sort((a, b) => b.date.localeCompare(a.date) || String(b.start).localeCompare(String(a.start)));
  }, [rides.data]);

  const daily = useMemo(() => Object.entries(entries.reduce<Record<string, number>>((result, row) => {
    result[row.date] = (result[row.date] ?? 0) + row.countedDistanceMeters;
    return result;
  }, {})).map(([date, distanceMeters]) => ({ date, distanceMeters })), [entries]);
  const max = Math.max(...daily.map((row) => row.distanceMeters), 1);
  const total = entries.reduce((sum, row) => sum + row.countedDistanceMeters, 0);
  const runsheetTotal = entries.filter((row) => row.type === "runsheet").reduce((sum, row) => sum + row.countedDistanceMeters, 0);
  const openRideTotal = entries.filter((row) => row.type !== "runsheet").reduce((sum, row) => sum + row.countedDistanceMeters, 0);
  const applyRange = () => { if (draftFrom <= draftTo) { setFrom(draftFrom); setTo(draftTo); setExpanded({}); } };

  return <Screen><ScreenHeader title="Running chart" subtitle="Every recorded kilometre by date and ride type" />
    <Card><Label>DATE RANGE</Label><View style={styles.range}><DateField label="From" value={draftFrom} onPress={() => setPicker("from")} /><DateField label="To" value={draftTo} onPress={() => setPicker("to")} /></View><Button title="Apply date range" variant="secondary" onPress={applyRange} /></Card>
    {rides.isError ? <Panel><Body color={colors.statusWarn}>{apiMessage(rides.error, "Could not load the running chart.")}</Body></Panel> : null}
    <Card style={{ borderColor: colors.primary, borderWidth: 1 }}><Label color={colors.primary}>TOTAL RUNNING</Label><Title>{km(total)} km</Title><Small>{from} to {to} · {entries.length} records</Small></Card>
    <View style={styles.sourceRow}>
      <Card style={styles.sourceCard}><Label>RUNSHEET RIDES</Label><Title>{km(runsheetTotal)} km</Title><Small>{entries.filter((row) => row.type === "runsheet").length} records</Small></Card>
      <Card style={styles.sourceCard}><Label>OTHER RIDES</Label><Title>{km(openRideTotal)} km</Title><Small>{entries.filter((row) => row.type !== "runsheet").length} records</Small></Card>
    </View>
    <Panel><View style={styles.panelHeader}><Label>KM GRAPH</Label><Small>{daily.length} active dates · odometer distance</Small></View>{daily.length ? <ScrollView horizontal showsHorizontalScrollIndicator={false}><Svg width={Math.max(340, daily.length * 58)} height={205} viewBox={`0 0 ${Math.max(340, daily.length * 58)} 205`}>{daily.map((row, index) => { const height = Math.max(4, row.distanceMeters / max * 130); const x = index * 58 + 17; return <G key={row.date}><Rect x={x} y={150 - height} width={32} height={height} rx={6} fill={colors.primary} /><SvgText x={x + 16} y={174} fill={colors.foreground} fontSize="9" textAnchor="middle">{row.date.slice(5)}</SvgText><SvgText x={x + 16} y={191} fill={colors.foreground} fontSize="9" textAnchor="middle">{km(row.distanceMeters)}</SvgText></G>; })}</Svg></ScrollView> : <Small>No recorded odometer distance in this range.</Small>}</Panel>
    <Panel><Label>RIDE REGISTER · {entries.length} RECORDS</Label>{entries.length ? entries.map((row) => {
      const isExpanded = Boolean(expanded[row.id]);
      return <View key={row.id} style={styles.record}>
        <Pressable onPress={() => setExpanded((current) => ({ ...current, [row.id]: !isExpanded }))} style={styles.row}>
          <View style={styles.flex}><Body>{row.date} · {rideLabel(row.type)}</Body><Small>{timeLabel(row.start) ?? "Unknown start"}–{timeLabel(row.end) ?? "In progress"} · {row.status}</Small></View>
          <View style={styles.distance}><Body color={colors.primary}>{km(row.distanceMeters)} km</Body><Small>{isExpanded ? "Hide" : "Details"}</Small></View>
        </Pressable>
        {isExpanded ? <View style={[styles.details, { borderTopColor: colors.border }]}>
          <Small>Start odometer: {row.startOdometerMeters == null ? "Not recorded" : `${km(row.startOdometerMeters)} km`}</Small>
          <Small>End odometer: {row.endOdometerMeters == null ? "Not recorded" : `${km(row.endOdometerMeters)} km`}</Small>
          {row.place ? <Small>Place: {row.place}</Small> : null}
          {row.reason ? <Small>Trip reason: {row.reason}</Small> : null}
          <Small>Distance included in total: {km(row.countedDistanceMeters)} km</Small>
        </View> : null}
      </View>;
    }) : <Small>No rides recorded in this range.</Small>}</Panel>
    {picker ? <DateTimePicker value={dateValue(picker === "from" ? draftFrom : draftTo)} mode="date" display="calendar" maximumDate={new Date()} onChange={(event: DateTimePickerEvent, selected?: Date) => { if (event.type === "set" && selected) { const next = isoDate(selected); if (picker === "from") setDraftFrom(next); else setDraftTo(next); } setPicker(null); }} /> : null}
  </Screen>;
}

function DateField({ label, value, onPress }: { label: string; value: string; onPress: () => void }) { const colors = useColors(); return <Pressable onPress={onPress} style={[styles.dateField, { borderColor: colors.border, backgroundColor: colors.surface }]}><Small>{label}</Small><Body>{value}</Body></Pressable>; }

const styles = StyleSheet.create({ flex: { flex: 1 }, range: { flexDirection: "row", gap: 10 }, dateField: { flex: 1, minHeight: 58, borderWidth: 1, borderRadius: 14, paddingHorizontal: 12, paddingVertical: 8, justifyContent: "center" }, sourceRow: { flexDirection: "row", gap: 10 }, sourceCard: { flex: 1 }, panelHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" }, record: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: "rgba(128,128,128,0.3)" }, row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 12 }, distance: { alignItems: "flex-end", marginLeft: 10 }, details: { borderTopWidth: StyleSheet.hairlineWidth, paddingVertical: 10, gap: 4 } });
