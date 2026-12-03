import { useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import DateTimePicker, { type DateTimePickerEvent } from "@react-native-community/datetimepicker";
import Svg, { Rect } from "react-native-svg";
import { Button } from "../../components/natex/button";
import { Card, Panel } from "../../components/natex/card";
import { Screen, ScreenHeader } from "../../components/natex/screen";
import { Body, Label, Small, Title } from "../../components/natex/text";
import { apiMessage, orpc } from "../../lib/api";
import { useColors } from "../../hooks/use-colors";
import { RouteMap, type RoutePoint } from "../../components/natex/route-map";

function isoDate(value: Date) { return value.toISOString().slice(0, 10); }
function dateValue(value: string) { return new Date(`${value}T12:00:00`); }
function lastSevenDaysStart() { const d = new Date(); d.setDate(d.getDate() - 6); return isoDate(d); }
function km(value: number) { return (value / 1000).toFixed(2); }
function rideLabel(value: string) { return value === "runsheet" ? "Runsheet" : value.replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase()); }

export default function RiderRouteScreen() {
  const colors = useColors();
  const [from, setFrom] = useState(lastSevenDaysStart());
  const [to, setTo] = useState(isoDate(new Date()));
  const [draftFrom, setDraftFrom] = useState(from);
  const [draftTo, setDraftTo] = useState(to);
  const [picker, setPicker] = useState<"from" | "to" | null>(null);
  const gps = useQuery({ ...orpc.riderGps.report.queryOptions({ input: { from, to } }), retry: false });
  const rides = useQuery({ ...orpc.riderOperations.openRideOwn.queryOptions({ input: { from, to } }), retry: false });
  const entries = useMemo(() => {
    const rows = (gps.data ?? []).map((row) => ({ date: row.day.workDate, type: "runsheet", distanceMeters: row.day.distanceMeters, start: row.day.clockInAt, end: row.day.clockOutAt }));
    for (const ride of rides.data ?? []) rows.push({ date: isoDate(new Date(ride.startedAt)), type: ride.rideType, distanceMeters: ride.distanceMeters, start: ride.startedAt, end: ride.endedAt });
    return rows.sort((a, b) => a.date.localeCompare(b.date) || String(a.start).localeCompare(String(b.start)));
  }, [gps.data, rides.data]);
  const routePoints = useMemo<RoutePoint[]>(() => {
    const points: RoutePoint[] = [];
    for (const row of gps.data ?? []) points.push(...row.points.map((point) => ({ latitude: point.latitude, longitude: point.longitude, capturedAt: point.capturedAt })));
    for (const ride of rides.data ?? []) points.push(...ride.routePoints.map((point) => ({ latitude: point.latitude, longitude: point.longitude, capturedAt: point.capturedAt })));
    return points;
  }, [gps.data, rides.data]);
  const daily = useMemo(() => Object.entries(entries.reduce<Record<string, number>>((result, row) => { result[row.date] = (result[row.date] ?? 0) + row.distanceMeters; return result; }, {})).map(([date, distanceMeters]) => ({ date, distanceMeters })), [entries]);
  const max = Math.max(...daily.map((row) => row.distanceMeters), 1);
  const total = entries.reduce((sum, row) => sum + row.distanceMeters, 0);
  const applyRange = () => { if (draftFrom <= draftTo) { setFrom(draftFrom); setTo(draftTo); } };
  return <Screen><ScreenHeader title="Running chart" subtitle="Kilometres by date and ride type" />
    <Card><Label>DATE RANGE</Label><View style={styles.range}><DateField label="From" value={draftFrom} onPress={() => setPicker("from")} /><DateField label="To" value={draftTo} onPress={() => setPicker("to")} /></View><Button title="Apply date range" variant="secondary" onPress={applyRange} /></Card>
    {gps.isError || rides.isError ? <Panel><Body color={colors.statusWarn}>{apiMessage(gps.error ?? rides.error, "Could not load the running chart.")}</Body></Panel> : null}
    <Card style={{ borderColor: colors.primary, borderWidth: 1 }}><Label color={colors.primary}>TOTAL RUNNING</Label><Title>{km(total)} km</Title><Small>{from} to {to}</Small></Card>
    <RouteMap title="TRAVELLED GPS ROUTE" points={routePoints} />
    <Panel><View style={styles.panelHeader}><Label>KM GRAPH</Label><Small>{daily.length} active dates</Small></View>{daily.length ? <ScrollView horizontal showsHorizontalScrollIndicator={false}><Svg width={Math.max(340, daily.length * 42)} height={190} viewBox={`0 0 ${Math.max(340, daily.length * 42)} 190`}>{daily.map((row, index) => { const height = Math.max(4, row.distanceMeters / max * 130); return <Rect key={row.date} x={index * 42 + 12} y={150 - height} width={24} height={height} rx={6} fill={colors.primary} />; })}</Svg></ScrollView> : <Small>No accepted running distance in this range.</Small>}<Small>Each bar represents the combined kilometres recorded for that date.</Small></Panel>
    <Panel><Label>RIDE REGISTER</Label>{entries.length ? entries.map((row, index) => <View key={`${row.date}-${row.start}-${index}`} style={styles.row}><View style={styles.flex}><Body>{row.date}</Body><Small>{rideLabel(row.type)}{row.end ? ` · ${new Date(row.start).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}–${new Date(row.end).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : " · In progress"}</Small></View><Body color={colors.primary}>{km(row.distanceMeters)} km</Body></View>) : <Small>No rides recorded in this range.</Small>}</Panel>
    {picker ? <DateTimePicker value={dateValue(picker === "from" ? draftFrom : draftTo)} mode="date" display="calendar" maximumDate={new Date()} onChange={(event: DateTimePickerEvent, selected?: Date) => { if (event.type === "set" && selected) { const next = isoDate(selected); if (picker === "from") setDraftFrom(next); else setDraftTo(next); } setPicker(null); }} /> : null}
  </Screen>;
}

function DateField({ label, value, onPress }: { label: string; value: string; onPress: () => void }) { const colors = useColors(); return <Pressable onPress={onPress} style={[styles.dateField, { borderColor: colors.border, backgroundColor: colors.surface }]}><Small>{label}</Small><Body>{value}</Body></Pressable>; }

const styles = StyleSheet.create({ flex: { flex: 1 }, range: { flexDirection: "row", gap: 10 }, dateField: { flex: 1, minHeight: 58, borderWidth: 1, borderRadius: 14, paddingHorizontal: 12, paddingVertical: 8, justifyContent: "center" }, panelHeader: { flexDirection: "row", justifyContent: "space-between", alignItems: "center" }, row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingVertical: 10, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: "rgba(128,128,128,0.3)" } });
