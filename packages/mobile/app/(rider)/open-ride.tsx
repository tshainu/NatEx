import React from "react";
import { Linking, Modal, Pressable, StyleSheet, View } from "react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../components/natex/button";
import { Input } from "../../components/natex/input";
import { Panel } from "../../components/natex/card";
import { Screen, ScreenHeader } from "../../components/natex/screen";
import { Body, Label, Small, Title } from "../../components/natex/text";
import { apiMessage, client, orpc } from "../../lib/api";
import { currentRiderLocation, flushOpenRideGps, getLatestGpsStatus, startOpenRideTracking, stopOpenRideTracking, type LatestGpsStatus } from "../../lib/rider-gps";
import { useColors } from "../../hooks/use-colors";
import { randomUUID } from "expo-crypto";

const END_REASONS = [
  "Delivery without Run Sheet",
  "Marketing",
  "Visit merchant",
  "Collect parcel",
  "Official purpose",
  "Others",
] as const;
type EndReason = (typeof END_REASONS)[number];
const TEXT_REASONS = new Set<EndReason>(["Official purpose", "Others"]);

async function flushOpenRideBestEffort() {
  try {
    await flushOpenRideGps();
  } catch {
    // Queued background points must never prevent final GPS capture.
  }
}

export default function OpenRideScreen() {
  const colors = useColors();
  const queryClient = useQueryClient();
  const [startMeter, setStartMeter] = React.useState("");
  const [endMeter, setEndMeter] = React.useState("");
  const [endReason, setEndReason] = React.useState<EndReason | "">("");
  const [endReasonPicker, setEndReasonPicker] = React.useState(false);
  const [endReasonDetails, setEndReasonDetails] = React.useState("");
  const [endLocation, setEndLocation] = React.useState<{ latitude: number; longitude: number } | null>(null);
  const [distancePreview, setDistancePreview] = React.useState<number | null>(null);
  const [liveDistance, setLiveDistance] = React.useState<number | null>(null);
  const [gpsStatus, setGpsStatus] = React.useState<LatestGpsStatus | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  const current = useQuery(orpc.riderOperations.openRideCurrent.queryOptions({ input: {} }));
  const active = current.data ?? null;

  const start = useMutation({
    mutationFn: async () => {
      const meter = Number(startMeter);
      if (!Number.isFinite(meter) || meter < 0) throw new Error("Enter a valid starting meter reading.");
      const location = await currentRiderLocation();
      return client.riderOperations.openRideStart({
        rideType: "delivery_without_runsheet",
        startOdometerMeters: Math.round(meter * 1000),
        place: "Open ride",
        reason: null,
        ...location,
        clientId: randomUUID(),
      });
    },
    onSuccess: (ride) => {
      setError(null);
      setDistancePreview(null);
      setLiveDistance(0);
      void startOpenRideTracking(ride.id)
        .then((tracking) => {
          setError(tracking.enabled ? null : (tracking.message ?? "GPS background tracking is unavailable; route coverage may be incomplete."));
        })
        .catch((cause) => setError(apiMessage(cause, "GPS background tracking could not be enabled; the trip was still started.")));
      void queryClient.invalidateQueries({ queryKey: orpc.riderOperations.key() });
    },
    onError: (cause) => setError(apiMessage(cause, "The trip could not be started.")),
  });

  const end = useMutation({
    mutationFn: async () => {
      if (!active || distancePreview == null) throw new Error("Calculate the travelled distance before saving.");
      const meter = Number(endMeter);
      if (!Number.isFinite(meter) || meter < 0) throw new Error("Enter a valid ending meter reading.");
      const selectedReason = TEXT_REASONS.has(endReason as EndReason)
        ? `${endReason}: ${endReasonDetails.trim()}`
        : endReason;
      if (!selectedReason) throw new Error("Select a reason for ending the trip.");
      if (TEXT_REASONS.has(endReason as EndReason) && !endReasonDetails.trim()) {
        throw new Error(`Enter the reason for ${endReason}.`);
      }
      await flushOpenRideBestEffort();
      const location = endLocation ?? await currentRiderLocation();
      return client.riderOperations.openRideEnd({ rideId: active.id, endOdometerMeters: Math.round(meter * 1000), endReason: selectedReason, ...location });
    },
    onSuccess: () => {
      void stopOpenRideTracking();
      setError(null);
      setEndReason("");
      setEndReasonDetails("");
      setStartMeter("");
      setEndMeter("");
      setEndLocation(null);
      setDistancePreview(null);
      setLiveDistance(null);
      queryClient.setQueryData(orpc.riderOperations.openRideCurrent.queryKey({ input: {} }), null);
      void queryClient.invalidateQueries({ queryKey: orpc.riderOperations.key() });
    },
    onError: (cause) => setError(apiMessage(cause, "The trip could not be saved.")),
  });

  const previewDistance = async () => {
    if (!active) return;
    // Show the reason list immediately; GPS/network work must not block the
    // rider from choosing the reason while the final distance is calculated.
    setEndReason("");
    setEndReasonDetails("");
    setEndReasonPicker(true);
    try {
      await flushOpenRideBestEffort();
      const location = await currentRiderLocation();
      const preview = await client.riderOperations.openRidePreviewEnd({ rideId: active.id, ...location });
      setEndLocation(location);
      setDistancePreview(preview.distanceMeters);
      setError(null);
    } catch (cause) {
      setError(apiMessage(cause, "Could not capture the ending GPS location."));
    }
  };

  React.useEffect(() => {
    if (!active || distancePreview != null) return;
    setLiveDistance(active.distanceMeters ?? 0);
  }, [active?.id, active?.distanceMeters, distancePreview]);

  React.useEffect(() => {
    if (!active) { setGpsStatus(null); return; }
    let cancelled = false;
    const refresh = async () => {
      const status = await getLatestGpsStatus();
      if (!cancelled) setGpsStatus(status);
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 2000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [active?.id]);

  const selectedEndReason = TEXT_REASONS.has(endReason as EndReason) ? endReasonDetails.trim() : endReason;
  const displayedKilometres = distancePreview ?? liveDistance ?? active?.distanceMeters ?? 0;
  const gpsAgeSeconds = gpsStatus ? Math.max(0, (Date.now() - Date.parse(gpsStatus.capturedAt)) / 1000) : null;
  const accuracyGood = gpsStatus != null && gpsStatus.accuracyMeters <= 50;
  const gpsFresh = gpsAgeSeconds != null && gpsAgeSeconds <= 15;
  const gpsStatusLabel = !gpsStatus ? "Waiting for GPS fix" : !gpsFresh ? "GPS update delayed" : accuracyGood ? "Good" : "Weak";

  return (
    <Screen>
      <ScreenHeader title="Open trip" subtitle="Track distance for a trip outside a runsheet" />
      {error ? <Panel style={{ borderColor: colors.statusWarn }}><Body color={colors.statusWarn}>{error}</Body><Button title="Open location settings" variant="secondary" onPress={() => void Linking.openSettings()} style={{ marginTop: 12 }} /></Panel> : null}
      {current.isError ? <Panel><Body>Could not load the trip status. Pull to refresh and try again.</Body></Panel> : null}

      <View style={styles.tripState}>
        <Button
          title="Start Trip"
          loading={start.isPending}
          disabled={Boolean(active) || !Number.isFinite(Number(startMeter)) || Number(startMeter) < 0 || !startMeter.trim()}
          hint={active ? "A trip is already in progress" : undefined}
          onPress={() => start.mutate()}
          style={styles.primaryButton}
        />
        {!active ? <Input label="Start meter reading (km)" value={startMeter} onChangeText={setStartMeter} placeholder="e.g. 12540.5" keyboardType="decimal-pad" /> : null}
        {active ? (
          <>
          <Label color={colors.primary}>TRIP IN PROGRESS</Label>
          <Title color={colors.statusGood} style={styles.kilometres}>{(displayedKilometres / 1000).toFixed(1)} KM</Title>
          <Small>Distance travelled</Small>
          <View style={[styles.gpsStatus, { borderColor: accuracyGood && gpsFresh ? colors.statusGood : colors.statusWarn }]}>
            <Body>GPS {gpsStatusLabel}</Body>
            <Small>{gpsStatus ? `Accuracy ${Math.round(gpsStatus.accuracyMeters)} m · Speed ${(gpsStatus.speedMps * 3.6).toFixed(1)} km/h` : "Waiting for the first location fix..."}</Small>
            {gpsStatus && !accuracyGood ? <Small color={colors.statusWarn}>Waiting for accuracy of 50 m or better.</Small> : null}
            {gpsStatus && !gpsFresh ? <Small color={colors.statusWarn}>No fresh GPS point for over 15 seconds. Check location and battery settings.</Small> : null}
          </View>
          {distancePreview == null ? (
            <Input label="End meter reading (km)" value={endMeter} onChangeText={setEndMeter} placeholder="e.g. 12541.2" keyboardType="decimal-pad" />
          ) : null}
          {distancePreview == null ? (
            <Button title="End Trip" variant="danger" loading={end.isPending} onPress={() => void previewDistance()} style={styles.primaryButton} />
          ) : (
            <View style={styles.saveSection}>
              <Label>TRIP REASON</Label>
              <Pressable onPress={() => setEndReasonPicker(true)} style={[styles.select, { borderColor: endReason ? colors.primary : colors.border, backgroundColor: colors.surface }]}>
                <Body>{endReason || "Select a reason"}</Body>
              </Pressable>
              {TEXT_REASONS.has(endReason as EndReason) ? (
                <Input
                  label={`${endReason} reason`}
                  value={endReasonDetails}
                  onChangeText={setEndReasonDetails}
                  placeholder="Enter the reason"
                  multiline
                />
              ) : null}
              <Button title="Save Trip" loading={end.isPending} disabled={!selectedEndReason} onPress={() => end.mutate()} style={styles.primaryButton} />
            </View>
          )}
          </>
        ) : null}
      </View>

      <Modal visible={endReasonPicker} transparent animationType="slide" onRequestClose={() => setEndReasonPicker(false)}>
        <Pressable style={styles.backdrop} onPress={() => setEndReasonPicker(false)}>
          <View style={[styles.sheet, { backgroundColor: colors.card }]}>
            <Title>Select trip reason</Title>
            {END_REASONS.map((option) => (
              <Pressable key={option} onPress={() => { setEndReason(option); setEndReasonPicker(false); }} style={styles.reasonOption}>
                <Body>{option}</Body>
              </Pressable>
            ))}
          </View>
        </Pressable>
      </Modal>
    </Screen>
  );
}

const styles = StyleSheet.create({
  tripState: { alignItems: "center", paddingTop: 28, paddingHorizontal: 20 },
  primaryButton: { width: "100%", marginTop: 14 },
  kilometres: { fontSize: 48, lineHeight: 56, letterSpacing: 1.5, marginTop: 18 },
  gpsStatus: { width: "100%", borderWidth: 1, borderRadius: 14, padding: 12, marginTop: 16, gap: 3 },
  saveSection: { width: "100%", marginTop: 34 },
  select: { minHeight: 52, borderWidth: 1, borderRadius: 14, justifyContent: "center", paddingHorizontal: 14, marginTop: 10 },
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,.55)", justifyContent: "flex-end" },
  sheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: 20 },
  reasonOption: { minHeight: 52, justifyContent: "center", borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: "rgba(128,128,128,.35)" },
});
