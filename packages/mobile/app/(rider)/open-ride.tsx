import React from "react";
import { Modal, Pressable, StyleSheet, View } from "react-native";
import { router } from "expo-router";
import * as Location from "expo-location";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../components/natex/button";
import { Card, Panel } from "../../components/natex/card";
import { Input } from "../../components/natex/input";
import { Screen, ScreenHeader } from "../../components/natex/screen";
import { Body, Label, Small, Title } from "../../components/natex/text";
import { apiMessage, client, orpc } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { currentRiderLocation, flushOpenRideGps, startOpenRideTracking, stopOpenRideTracking } from "../../lib/rider-gps";
import { useColors } from "../../hooks/use-colors";
import { randomUUID } from "expo-crypto";
import { RouteMap, type RoutePoint } from "../../components/natex/route-map";

const TYPES = [
  ["delivery_without_runsheet", "Delivery without run sheet"],
  ["marketing", "Marketing"],
  ["merchant_visit", "Merchant visit"],
  ["office_purpose", "Office purpose"],
  ["other", "Other"],
] as const;
const END_REASONS = ["Trip completed", "Office returned", "Vehicle issue", "Emergency", "Other"] as const;

async function flushOpenRideBestEffort() {
  try {
    await flushOpenRideGps();
  } catch {
    // Queued background points must never prevent final GPS capture.
  }
}

function distanceBetween(a: { latitude: number; longitude: number }, b: { latitude: number; longitude: number }) {
  const earthRadius = 6371000;
  const toRadians = (value: number) => (value * Math.PI) / 180;
  const dLat = toRadians(b.latitude - a.latitude);
  const dLon = toRadians(b.longitude - a.longitude);
  const lat1 = toRadians(a.latitude);
  const lat2 = toRadians(b.latitude);
  const haversine = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * earthRadius * Math.asin(Math.sqrt(haversine));
}

export default function OpenRideScreen() {
  const colors = useColors();
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const [endReason, setEndReason] = React.useState<(typeof END_REASONS)[number] | "">("");
  const [endReasonPicker, setEndReasonPicker] = React.useState(false);
  const [endReasonOther, setEndReasonOther] = React.useState("");
  const [endLocation, setEndLocation] = React.useState<{ latitude: number; longitude: number } | null>(null);
  const [distancePreview, setDistancePreview] = React.useState<number | null>(null);
  const [liveDistance, setLiveDistance] = React.useState<number | null>(null);
  const [previewRoute, setPreviewRoute] = React.useState<RoutePoint[]>([]);
  const [error, setError] = React.useState<string | null>(null);
  const [startPicker, setStartPicker] = React.useState(false);

  const current = useQuery(orpc.riderOperations.openRideCurrent.queryOptions({ input: {} }));
  const active = current.data ?? null;
  const availableRuns = useQuery({
    ...orpc.delivery.runsheetList.queryOptions({ input: { limit: 50, riderId: user?.id, status: ["draft", "dispatched"] } }),
    enabled: !active && Boolean(user?.id),
    retry: false,
  });

  const start = useMutation({
    mutationFn: async () => {
      const location = await currentRiderLocation();
      return client.riderOperations.openRideStart({ rideType: "delivery_without_runsheet", place: "Open ride", reason: null, ...location, clientId: randomUUID() });
    },
    onSuccess: (ride) => {
      setLiveDistance(0);
      void startOpenRideTracking(ride.id).then((tracking) => {
        setError(tracking.enabled ? null : (tracking.message ?? "GPS background tracking is unavailable; route coverage may be incomplete."));
      }).catch((cause) => setError(apiMessage(cause, "GPS background tracking could not be enabled; the Open ride was still started.")));
      void queryClient.invalidateQueries({ queryKey: orpc.riderOperations.key() });
    },
    onError: (cause) => setError(apiMessage(cause, "The Open ride could not be started.")),
  });

  const end = useMutation({
    mutationFn: async () => {
      if (!active || distancePreview == null) throw new Error("Calculate the travelled distance before saving.");
      const selectedReason = endReason === "Other" ? endReasonOther.trim() : endReason;
      if (!selectedReason) throw new Error("Select a reason for ending the Open ride.");
      await flushOpenRideBestEffort();
      const location = endLocation ?? await currentRiderLocation();
      return client.riderOperations.openRideEnd({ rideId: active.id, endReason: selectedReason, ...location });
    },
    onSuccess: () => {
      void stopOpenRideTracking();
      setError(null);
      setEndReason("");
      setEndReasonOther("");
      setEndLocation(null);
      setDistancePreview(null);
      setLiveDistance(null);
      setPreviewRoute([]);
      queryClient.setQueryData(orpc.riderOperations.openRideCurrent.queryKey({ input: {} }), null);
      void queryClient.invalidateQueries({ queryKey: orpc.riderOperations.key() });
    },
    onError: (cause) => setError(apiMessage(cause, "The Open ride could not be ended.")),
  });

  const previewDistance = async () => {
    if (!active) return;
    try {
      await flushOpenRideBestEffort();
      const location = await currentRiderLocation();
      const preview = await client.riderOperations.openRidePreviewEnd({ rideId: active.id, ...location });
      setEndLocation(location);
      setDistancePreview(preview.distanceMeters);
      setPreviewRoute(preview.routePoints);
      setEndReason("");
      setEndReasonOther("");
      setError(null);
    } catch (cause) {
      setError(apiMessage(cause, "Could not capture the ending GPS location."));
    }
  };

  React.useEffect(() => {
    if (!active || distancePreview != null) return;
    setLiveDistance(active.distanceMeters ?? 0);
    let stopped = false;
    let subscription: Location.LocationSubscription | null = null;
    let previous: { latitude: number; longitude: number } | null = null;
    void (async () => {
      try {
        const permission = await Location.getForegroundPermissionsAsync();
        if (permission.status !== "granted" || stopped) return;
        subscription = await Location.watchPositionAsync(
          { accuracy: Location.Accuracy.Balanced, timeInterval: 5000, distanceInterval: 10 },
          (location) => {
            const point = { latitude: location.coords.latitude, longitude: location.coords.longitude };
            if (previous) {
              const delta = distanceBetween(previous, point);
              if (delta > 0 && delta < 5000) setLiveDistance((value) => (value ?? active.distanceMeters ?? 0) + delta);
            }
            previous = point;
          },
        );
      } catch (cause) {
        if (!stopped) setError(apiMessage(cause, "Live GPS updates are unavailable; the Open ride can still be ended and saved."));
      }
    })();
    return () => {
      stopped = true;
      subscription?.remove();
    };
  }, [active?.id, distancePreview]);

  const selectedEndReason = endReason === "Other" ? endReasonOther.trim() : endReason;
  const displayedKilometres = distancePreview ?? liveDistance ?? active?.distanceMeters ?? 0;
  return <Screen>
    <ScreenHeader title="Open ride" subtitle="GPS-recorded work outside a runsheet" />
    {error ? <Panel style={{ borderColor: colors.statusWarn }}><Body color={colors.statusWarn}>{error}</Body></Panel> : null}
    {current.isError ? <Panel><Body>Could not load the Open ride status. Pull to refresh and try again.</Body></Panel> : null}

    <View style={styles.heroControls}>
      {!active ? <Button title="Start Ride" loading={start.isPending} onPress={() => setStartPicker(true)} style={styles.heroButton} /> : null}
      {active ? <Title color={colors.statusGood} style={styles.heroKilometres}>{(displayedKilometres / 1000).toFixed(1)} KM</Title> : null}
      {active && distancePreview == null ? <Button title="End ride & calculate KM" variant="danger" loading={end.isPending} onPress={() => void previewDistance()} style={styles.heroButton} /> : null}
      {active && distancePreview != null ? <Button title="Submit" loading={end.isPending} disabled={!selectedEndReason} onPress={() => end.mutate()} style={styles.heroButton} /> : null}
    </View>

    {active ? <Card style={{ borderColor: colors.primary, borderWidth: 1 }}>
      <Label color={colors.primary}>OPEN RIDE IN PROGRESS</Label>
      <Title>{TYPES.find(([value]) => value === active.rideType)?.[1] ?? active.rideType}</Title>
      <Body>{active.place}</Body>
      <Small>Started {new Date(active.startedAt).toLocaleString()}</Small>
      <Small>GPS route is recording in the background every 30 seconds or 50 metres while this ride is active.</Small>
      {distancePreview == null ? <Panel style={{ borderColor: colors.primary }}><Label color={colors.primary}>STEP 2</Label><Body>Press “End Ride & Calculate KM” to capture the ending GPS location and calculate the actual travelled kilometres.</Body></Panel> : <>
        <Panel style={{ borderColor: colors.primary }}>
          <Label color={colors.primary}>TOTAL TRAVELLED BEFORE SAVE</Label>
          <Title color={colors.success}>{(distancePreview / 1000).toFixed(2)} KM</Title>
          <Small>Review the travelled GPS route below. Select an end reason, then save.</Small>
        </Panel>
        <RouteMap title="TRAVELLED ROUTE" points={previewRoute} />
      </>}
      {distancePreview != null ? <>
        <Label>STEP 4 · SELECT END REASON *</Label>
        <Pressable onPress={() => setEndReasonPicker(true)} style={[styles.select, { borderColor: endReason ? colors.primary : colors.border, backgroundColor: colors.surface }]}>
          <Body>{endReason || "Select an end reason"}</Body>
        </Pressable>
        {endReason === "Other" ? <Input label="End reason *" value={endReasonOther} onChangeText={setEndReasonOther} placeholder="Enter the reason" /> : null}
      </> : null}
    </Card> : null}

    <Modal visible={endReasonPicker} transparent animationType="slide" onRequestClose={() => setEndReasonPicker(false)}>
      <Pressable style={styles.backdrop} onPress={() => setEndReasonPicker(false)}>
        <View style={[styles.sheet, { backgroundColor: colors.card }]}>
          <Title>Select end reason</Title>
          {END_REASONS.map((option) => <Pressable key={option} onPress={() => { setEndReason(option); setEndReasonPicker(false); }} style={styles.reasonOption}><Body>{option}</Body></Pressable>)}
        </View>
      </Pressable>
    </Modal>
    <Modal visible={startPicker} transparent animationType="slide" onRequestClose={() => setStartPicker(false)}>
      <Pressable style={styles.backdrop} onPress={() => setStartPicker(false)}>
        <View style={[styles.sheet, { backgroundColor: colors.card }]}>
          <Title>Start trip</Title>
          <Small>Select the work you are starting. Only dispatched runsheets can be started.</Small>
          {availableRuns.data?.filter((run) => run.status === "dispatched").map((run) => (
            <Pressable key={run.id} onPress={() => { setStartPicker(false); router.replace("/(rider)/deliveries"); }} style={[styles.tripOption, { borderColor: colors.primary }]}>
              <View style={styles.flex}><Body>Runsheet · {run.runDate}</Body><Small>{run.plannedCount} parcels · {run.hubId}</Small></View>
              <Body color={colors.primary}>Start</Body>
            </Pressable>
          ))}
          {availableRuns.isError ? <Small color={colors.statusWarn}>{apiMessage(availableRuns.error, "Could not load your runsheets.")}</Small> : null}
          <Pressable onPress={() => { setStartPicker(false); start.mutate(); }} style={[styles.tripOption, { borderColor: colors.primary }]}>
            <View style={styles.flex}><Body>Open ride</Body><Small>Marketing, merchant visit, office use, or delivery without a runsheet</Small></View>
            <Body color={colors.primary}>Start</Body>
          </Pressable>
          <Button title="Cancel" variant="ghost" onPress={() => setStartPicker(false)} />
        </View>
      </Pressable>
    </Modal>
  </Screen>;
}

const styles = StyleSheet.create({
  heroControls: { alignItems: "center", gap: 14, paddingVertical: 8 },
  heroButton: { width: "82%" },
  flex: { flex: 1 },
  heroKilometres: { fontSize: 36, lineHeight: 44, letterSpacing: 1.2, marginVertical: 8 },
  choices: { gap: 8, marginTop: 10, marginBottom: 12 },
  choice: { minHeight: 44, borderWidth: 1, borderRadius: 14, justifyContent: "center", paddingHorizontal: 14 },
  select: { minHeight: 48, borderWidth: 1, borderRadius: 14, justifyContent: "center", paddingHorizontal: 14, marginBottom: 10 },
  backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,.55)", justifyContent: "flex-end" },
  sheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: 20 },
  reasonOption: { minHeight: 50, justifyContent: "center", borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: "rgba(128,128,128,.35)" },
  tripOption: { minHeight: 62, borderWidth: 1, borderRadius: 14, padding: 14, marginTop: 10, flexDirection: "row", alignItems: "center", gap: 10 },
});
