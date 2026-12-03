import React from "react";
import { Modal, Pressable, StyleSheet, View } from "react-native";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "../../components/natex/button";
import { Card, Panel } from "../../components/natex/card";
import { Input } from "../../components/natex/input";
import { Screen, ScreenHeader } from "../../components/natex/screen";
import { Body, Label, Small, Title } from "../../components/natex/text";
import { apiMessage, client, orpc } from "../../lib/api";
import { currentRiderLocation } from "../../lib/rider-gps";
import { useColors } from "../../hooks/use-colors";
import { randomUUID } from "expo-crypto";

const TYPES = [
  ["delivery_without_runsheet", "Delivery without run sheet"],
  ["marketing", "Marketing"],
  ["merchant_visit", "Merchant visit"],
  ["office_purpose", "Office purpose"],
  ["other", "Other"],
] as const;
const END_REASONS = ["Trip completed", "Office returned", "Vehicle issue", "Emergency", "Other"] as const;

function haversineMeters(startLatE6: number | null | undefined, startLngE6: number | null | undefined, endLat: number, endLng: number) {
  if (startLatE6 == null || startLngE6 == null) return 0;
  const radius = 6_371_000;
  const lat1 = startLatE6 / 1e6 * Math.PI / 180;
  const lat2 = endLat * Math.PI / 180;
  const dLat = lat2 - lat1;
  const dLng = (endLng - startLngE6 / 1e6) * Math.PI / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * radius * Math.asin(Math.sqrt(h));
}

export default function OpenRideScreen() {
  const colors = useColors();
  const queryClient = useQueryClient();
  const [rideType, setRideType] = React.useState<(typeof TYPES)[number][0]>("marketing");
  const [place, setPlace] = React.useState("");
  const [reason, setReason] = React.useState("");
  const [endReason, setEndReason] = React.useState<(typeof END_REASONS)[number] | "">("");
  const [endReasonPicker, setEndReasonPicker] = React.useState(false);
  const [endReasonOther, setEndReasonOther] = React.useState("");
  const [endLocation, setEndLocation] = React.useState<{ latitude: number; longitude: number } | null>(null);
  const [distancePreview, setDistancePreview] = React.useState<number | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const current = useQuery(orpc.riderOperations.openRideCurrent.queryOptions({ input: {} }));
  const start = useMutation({ mutationFn: async () => { const location = await currentRiderLocation(); return client.riderOperations.openRideStart({ rideType, place: place.trim(), reason: reason.trim() || null, ...location, clientId: randomUUID() }); }, onSuccess: () => { setError(null); void queryClient.invalidateQueries({ queryKey: orpc.riderOperations.key() }); }, onError: (cause) => setError(apiMessage(cause, "The Open ride could not be started.")) });
  const end = useMutation({ mutationFn: async () => { const location = endLocation ?? await currentRiderLocation(); const selectedReason = endReason === "Other" ? endReasonOther.trim() : endReason; if (!selectedReason) throw new Error("Select a reason for ending the Open ride."); return client.riderOperations.openRideEnd({ rideId: current.data!.id, endReason: selectedReason, ...location }); }, onSuccess: () => { setError(null); setEndReason(""); setEndReasonOther(""); setEndLocation(null); setDistancePreview(null); void queryClient.invalidateQueries({ queryKey: orpc.riderOperations.key() }); }, onError: (cause) => setError(apiMessage(cause, "The Open ride could not be ended.")) });
  const active = current.data;
  const selectedEndReason = endReason === "Other" ? endReasonOther.trim() : endReason;
  const previewDistance = async () => {
    try {
      const location = await currentRiderLocation();
      setEndLocation(location);
      setDistancePreview(haversineMeters(active?.startLatE6, active?.startLngE6, location.latitude, location.longitude));
      setError(null);
    } catch (cause) {
      setError(apiMessage(cause, "Could not read the current GPS location."));
    }
  };
  const endAction = distancePreview == null
    ? <Button title="Review distance before saving" loading={end.isPending} disabled={!selectedEndReason} onPress={() => void previewDistance()} />
    : <View style={styles.endActions}><Button title="Save ended ride" loading={end.isPending} disabled={!selectedEndReason} onPress={() => end.mutate()} style={styles.actionButton} /><Button title="Refresh distance" variant="secondary" disabled={end.isPending} onPress={() => void previewDistance()} style={styles.actionButton} /></View>;
  return <Screen compactFooter={Boolean(active)} footer={active ? endAction : <Button title="Start Open ride" loading={start.isPending} disabled={!place.trim() || (rideType === "other" && !reason.trim())} onPress={() => start.mutate()} />}>
    <ScreenHeader title="Open ride" subtitle="GPS-recorded work outside a runsheet" />
    {error ? <Panel style={{ borderColor: colors.statusWarn }}><Body color={colors.statusWarn}>{error}</Body></Panel> : null}
    {current.isError ? <Panel><Body>Could not load the Open ride status. Pull to refresh and try again.</Body></Panel> : null}
    {active ? <Card style={{ borderColor: colors.primary, borderWidth: 1 }}><Label color={colors.primary}>OPEN RIDE IN PROGRESS</Label><Title>{TYPES.find(([value]) => value === active.rideType)?.[1] ?? active.rideType}</Title><Body>{active.place}</Body><Small>Started {new Date(active.startedAt).toLocaleString()}</Small><Small>GPS start recorded automatically. Keep this screen or the app running until you finish.</Small><Label>WHY ARE YOU ENDING THIS RIDE? *</Label><Pressable onPress={() => setEndReasonPicker(true)} style={[styles.select, { borderColor: endReason ? colors.primary : colors.border, backgroundColor: colors.surface }]}><Body>{endReason || "Select an end reason"}</Body></Pressable>{endReason === "Other" ? <Input label="End reason *" value={endReasonOther} onChangeText={setEndReasonOther} placeholder="Enter the reason" /> : null}{distancePreview != null ? <Panel style={{ borderColor: colors.primary }}><Label color={colors.primary}>DISTANCE BEFORE SAVE</Label><Title>{(distancePreview / 1000).toFixed(2)} km</Title><Small>GPS endpoint captured. Review the distance, then save the ended ride.</Small></Panel> : null}</Card> : <>
      <Card><Title>What is this ride for?</Title><View style={styles.choices}>{TYPES.map(([value, label]) => <Pressable key={value} onPress={() => setRideType(value)} style={[styles.choice, { borderColor: rideType === value ? colors.primary : colors.border, backgroundColor: rideType === value ? colors.primary : "transparent" }]}><Body color={rideType === value ? colors.primaryForeground : colors.foreground}>{rideType === value ? "✓ " : ""}{label}</Body></Pressable>)}</View>{rideType === "other" ? <Input label="Reason *" value={reason} onChangeText={setReason} placeholder="Enter the reason" /> : null}<Input label="Visited place *" value={place} onChangeText={setPlace} placeholder="Merchant, office, town or location" /><Small>GPS coordinates are captured automatically when you press Start and End. Meter readings are not required.</Small></Card>
    </>}
    <Modal visible={endReasonPicker} transparent animationType="slide" onRequestClose={() => setEndReasonPicker(false)}><Pressable style={styles.backdrop} onPress={() => setEndReasonPicker(false)}><View style={[styles.sheet, { backgroundColor: colors.card }]}><Title>Select end reason</Title>{END_REASONS.map((option) => <Pressable key={option} onPress={() => { setEndReason(option); setEndReasonPicker(false); }} style={styles.reasonOption}><Body>{option}</Body></Pressable>)}</View></Pressable></Modal>
  </Screen>;
}

const styles = StyleSheet.create({ choices: { gap: 8, marginTop: 10, marginBottom: 12 }, choice: { minHeight: 44, borderWidth: 1, borderRadius: 14, justifyContent: "center", paddingHorizontal: 14 }, select: { minHeight: 48, borderWidth: 1, borderRadius: 14, justifyContent: "center", paddingHorizontal: 14, marginBottom: 10 }, endActions: { flexDirection: "row", gap: 8 }, actionButton: { flex: 1, width: undefined }, backdrop: { flex: 1, backgroundColor: "rgba(0,0,0,.55)", justifyContent: "flex-end" }, sheet: { borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: 20 }, reasonOption: { minHeight: 50, justifyContent: "center", borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: "rgba(128,128,128,.35)" } });
