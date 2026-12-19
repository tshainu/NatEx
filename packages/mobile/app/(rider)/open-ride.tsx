import React from "react";
import { Modal, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../components/natex/button";
import { Input } from "../../components/natex/input";
import { Panel } from "../../components/natex/card";
import { Screen, ScreenHeader } from "../../components/natex/screen";
import { Body, Label, Small, Title } from "../../components/natex/text";
import { apiMessage, client, orpc } from "../../lib/api";
import { colomboToday } from "../../lib/format";
import { useColors } from "../../hooks/use-colors";
import { randomUUID } from "expo-crypto";

type RideMode = "runsheet" | "open";
const OPEN_RIDE_REASONS = ["Delivery without runsheet", "Marketing", "Visit merchant", "Collect parcel", "Official purpose", "Other"] as const;
type RunSheet = Awaited<ReturnType<typeof client.delivery.runsheetList>>[number];

export default function OpenRideScreen() {
  const colors = useColors();
  const queryClient = useQueryClient();
  const [startMeter, setStartMeter] = React.useState("");
  const [endMeter, setEndMeter] = React.useState("");
  const [startPicker, setStartPicker] = React.useState(false);
  const [rideMode, setRideMode] = React.useState<RideMode | null>(null);
  const [selectedRunsheetIds, setSelectedRunsheetIds] = React.useState<string[]>([]);
  const [reason, setReason] = React.useState("");
  const [reasonPicker, setReasonPicker] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  const current = useQuery(orpc.riderOperations.openRideCurrent.queryOptions({ input: {} }));
  const active = current.data ?? null;
  const runsheets = useQuery(orpc.delivery.runsheetList.queryOptions({
    input: { status: ["dispatched"], runDate: colomboToday(), limit: 100 },
    enabled: startPicker || Boolean(active),
  }));

  const start = useMutation({
    mutationFn: async () => {
      const meter = Number(startMeter);
      if (!Number.isFinite(meter) || meter < 0) throw new Error("Enter a valid starting meter reading.");
      if (!rideMode) throw new Error("Choose a trip type.");
      if (rideMode === "runsheet" && selectedRunsheetIds.length === 0) throw new Error("Select at least one runsheet.");
      if (rideMode === "open" && !reason) throw new Error("Select the reason for the Open rider trip.");
      return client.riderOperations.openRideStart({
        rideType: rideMode === "runsheet" ? "runsheet" : "delivery_without_runsheet",
        runsheetIds: rideMode === "runsheet" ? selectedRunsheetIds : [],
        startOdometerMeters: Math.round(meter * 1000),
        place: rideMode === "runsheet" ? "Runsheet delivery" : "Open rider",
        reason: rideMode === "open" ? reason : null,
        clientId: randomUUID(),
      });
    },
    onSuccess: () => {
      setError(null);
      setStartPicker(false);
      void queryClient.invalidateQueries({ queryKey: orpc.riderOperations.key() });
    },
    onError: (cause) => setError(apiMessage(cause, "The trip could not be started.")),
  });

  const end = useMutation({
    mutationFn: async () => {
      if (!active) throw new Error("There is no running trip.");
      const meter = Number(endMeter);
      if (!Number.isFinite(meter) || meter < 0) throw new Error("Enter a valid ending meter reading.");
      return client.riderOperations.openRideEnd({
        rideId: active.id,
        endOdometerMeters: Math.round(meter * 1000),
        endReason: active.reason ?? "Odometer trip completed",
      });
    },
    onSuccess: () => {
      setError(null);
      setStartMeter("");
      setEndMeter("");
      setRideMode(null);
      setSelectedRunsheetIds([]);
      setReason("");
      queryClient.setQueryData(orpc.riderOperations.openRideCurrent.queryKey({ input: {} }), null);
      void queryClient.invalidateQueries({ queryKey: orpc.riderOperations.key() });
    },
    onError: (cause) => setError(apiMessage(cause, "The trip could not be saved.")),
  });

  const startValue = Number(startMeter);
  const endValue = Number(endMeter);
  const previewKm = active && Number.isFinite(endValue) && endValue >= 0 && active.startOdometerMeters != null
    ? Math.max(0, endValue * 1000 - active.startOdometerMeters) / 1000
    : null;
  const selectedRunsheets = (runsheets.data ?? []).filter((run) => selectedRunsheetIds.includes(run.id));

  function chooseMode(mode: RideMode) {
    setRideMode(mode);
    if (mode === "open") setSelectedRunsheetIds([]);
    setError(null);
  }

  return (
    <Screen>
      <ScreenHeader title="Start Ride" subtitle="Record distance from the vehicle odometer" />
      {error ? <Panel style={{ borderColor: colors.statusWarn }}><Body color={colors.statusWarn}>{error}</Body></Panel> : null}
      {current.isError ? <Panel><Body>Could not load the trip status. Pull to refresh and try again.</Body></Panel> : null}

      {!active ? (
        <View style={styles.tripState}>
          <Input label="Start meter reading (km)" value={startMeter} onChangeText={setStartMeter} placeholder="e.g. 12540.5" keyboardType="decimal-pad" />
          <Button title="Start Trip" disabled={!startMeter.trim() || !Number.isFinite(startValue) || startValue < 0} onPress={() => setStartPicker(true)} style={styles.primaryButton} />
          <Small style={styles.helper}>After Start Trip, choose one or more runsheets, or choose Open rider.</Small>
        </View>
      ) : (
        <View style={styles.tripState}>
          <Label color={colors.primary}>RUNNING</Label>
          <Title color={colors.statusGood} style={styles.kilometres}>{selectedRunsheets.length ? selectedRunsheets.map((r) => r.code).join(", ") : (active.runsheetIds?.length ? active.runsheetIds.join(", ") : "OPEN RIDER")}</Title>
          <Small>Start meter {active.startOdometerMeters == null ? "—" : `${active.startOdometerMeters / 1000} km`}</Small>
          <Small>Reason: {active.reason ?? "Runsheet delivery"}</Small>
          <Input label="End meter reading (km)" value={endMeter} onChangeText={setEndMeter} placeholder="e.g. 12541.2" keyboardType="decimal-pad" />
          {previewKm != null ? <Panel style={{ borderColor: colors.primary }}><Body>Calculated distance</Body><Title color={colors.primary}>{previewKm.toFixed(1)} km</Title><Small>End meter minus start meter</Small></Panel> : null}
          <Button title="End Trip" loading={end.isPending} disabled={!endMeter.trim() || !Number.isFinite(endValue) || endValue < 0} onPress={() => end.mutate()} style={styles.primaryButton} />
        </View>
      )}

      <Modal visible={startPicker} transparent animationType="slide" onRequestClose={() => setStartPicker(false)}>
        <Pressable style={styles.backdrop} onPress={() => setStartPicker(false)}>
          <View style={[styles.sheet, { backgroundColor: colors.card }]}>
            <Title>Choose trip</Title>
            <Small>Select one or more runsheets, or choose Open rider.</Small>
            <ScrollView style={styles.list}>
              {(runsheets.data ?? []).map((run: RunSheet) => {
                const selected = selectedRunsheetIds.includes(run.id);
                return <Pressable key={run.id} onPress={() => { chooseMode("runsheet"); setSelectedRunsheetIds((ids) => selected ? ids.filter((id) => id !== run.id) : [...ids, run.id]); }} style={[styles.option, { borderColor: selected ? colors.primary : colors.border, backgroundColor: selected ? colors.primary : colors.surface }]}><Body color={selected ? colors.primaryForeground : colors.foreground}>{run.code}</Body><Small color={selected ? colors.primaryForeground : colors.mutedForeground}>{run.riderName} · {run.plannedCount} parcels · {run.status}</Small></Pressable>;
              })}
              <Pressable onPress={() => { chooseMode("open"); setSelectedRunsheetIds([]); setReasonPicker(true); }} style={[styles.option, { borderColor: rideMode === "open" ? colors.primary : colors.border, backgroundColor: rideMode === "open" ? colors.primary : colors.surface }]}><Body color={rideMode === "open" ? colors.primaryForeground : colors.foreground}>Open rider</Body><Small color={rideMode === "open" ? colors.primaryForeground : colors.mutedForeground}>No runsheet · choose a reason</Small></Pressable>
            </ScrollView>
            {rideMode === "open" ? <Pressable onPress={() => setReasonPicker(true)} style={[styles.select, { borderColor: reason ? colors.primary : colors.border, backgroundColor: colors.surface }]}><Body>{reason || "Select Open rider reason"}</Body></Pressable> : null}
            <Button title="Start Trip" loading={start.isPending} disabled={rideMode === "runsheet" ? selectedRunsheetIds.length === 0 : !reason} onPress={() => start.mutate()} style={styles.primaryButton} />
            <Button title="Cancel" variant="ghost" onPress={() => setStartPicker(false)} />
          </View>
        </Pressable>
      </Modal>

      <Modal visible={reasonPicker} transparent animationType="slide" onRequestClose={() => setReasonPicker(false)}>
        <Pressable style={styles.backdrop} onPress={() => setReasonPicker(false)}>
          <View style={[styles.sheet, { backgroundColor: colors.card }]}>
            <Title>Select Start Ride reason</Title>
            {OPEN_RIDE_REASONS.map((option) => <Pressable key={option} onPress={() => { setReason(option); setReasonPicker(false); }} style={styles.reasonOption}><Body>{option}</Body></Pressable>)}
          </View>
        </Pressable>
      </Modal>
    </Screen>
  );
}

const styles = StyleSheet.create({
  tripState: { alignItems: "center", paddingTop: 28, paddingHorizontal: 20, width: "100%" },
  primaryButton: { width: "100%", marginTop: 14 },
  kilometres: { fontSize: 28, lineHeight: 36, marginTop: 18, textAlign: "center" },
  helper: { marginTop: 12, textAlign: "center" },
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,.55)", justifyContent: "flex-end" },
  sheet: { maxHeight: "86%", borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: 20 },
  list: { marginTop: 12 },
  option: { borderWidth: 1, borderRadius: 14, padding: 14, marginBottom: 10, gap: 4 },
  select: { minHeight: 52, borderWidth: 1, borderRadius: 14, justifyContent: "center", paddingHorizontal: 14, marginTop: 10 },
  reasonOption: { minHeight: 52, justifyContent: "center", borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: "rgba(128,128,128,.35)" },
});
