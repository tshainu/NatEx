import React from "react";
import { Pressable, StyleSheet, View } from "react-native";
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

export default function OpenRideScreen() {
  const colors = useColors();
  const queryClient = useQueryClient();
  const [rideType, setRideType] = React.useState<(typeof TYPES)[number][0]>("marketing");
  const [place, setPlace] = React.useState("");
  const [reason, setReason] = React.useState("");
  const [error, setError] = React.useState<string | null>(null);
  const current = useQuery(orpc.riderOperations.openRideCurrent.queryOptions({ input: {} }));
  const start = useMutation({ mutationFn: async () => { const location = await currentRiderLocation(); return client.riderOperations.openRideStart({ rideType, place: place.trim(), reason: reason.trim() || null, ...location, clientId: randomUUID() }); }, onSuccess: () => { setError(null); void queryClient.invalidateQueries({ queryKey: orpc.riderOperations.key() }); }, onError: (cause) => setError(apiMessage(cause, "The Open ride could not be started.")) });
  const end = useMutation({ mutationFn: async () => { const location = await currentRiderLocation(); return client.riderOperations.openRideEnd({ rideId: current.data!.id, ...location }); }, onSuccess: () => { setError(null); void queryClient.invalidateQueries({ queryKey: orpc.riderOperations.key() }); }, onError: (cause) => setError(apiMessage(cause, "The Open ride could not be ended.")) });
  const active = current.data;
  return <Screen footer={active ? <Button title="End Open ride" loading={end.isPending} onPress={() => end.mutate()} /> : <Button title="Start Open ride" loading={start.isPending} disabled={!place.trim() || (rideType === "other" && !reason.trim())} onPress={() => start.mutate()} />}>
    <ScreenHeader title="Open ride" subtitle="GPS-recorded work outside a runsheet" />
    {error ? <Panel style={{ borderColor: colors.statusWarn }}><Body color={colors.statusWarn}>{error}</Body></Panel> : null}
    {current.isError ? <Panel><Body>Could not load the Open ride status. Pull to refresh and try again.</Body></Panel> : null}
    {active ? <Card style={{ borderColor: colors.primary, borderWidth: 1 }}><Label color={colors.primary}>OPEN RIDE IN PROGRESS</Label><Title>{TYPES.find(([value]) => value === active.rideType)?.[1] ?? active.rideType}</Title><Body>{active.place}</Body><Small>Started {new Date(active.startedAt).toLocaleString()}</Small><Small>GPS start recorded automatically. Keep this screen or the app running until you finish.</Small></Card> : <>
      <Card><Title>What is this ride for?</Title><View style={styles.choices}>{TYPES.map(([value, label]) => <Pressable key={value} onPress={() => setRideType(value)} style={[styles.choice, { borderColor: rideType === value ? colors.primary : colors.border, backgroundColor: rideType === value ? colors.primary : "transparent" }]}><Body color={rideType === value ? colors.primaryForeground : colors.foreground}>{rideType === value ? "✓ " : ""}{label}</Body></Pressable>)}</View>{rideType === "other" ? <Input label="Reason *" value={reason} onChangeText={setReason} placeholder="Enter the reason" /> : null}<Input label="Visited place *" value={place} onChangeText={setPlace} placeholder="Merchant, office, town or location" /><Small>GPS coordinates are captured automatically when you press Start and End. Meter readings are not required.</Small></Card>
    </>}
  </Screen>;
}

const styles = StyleSheet.create({ choices: { gap: 8, marginTop: 10, marginBottom: 12 }, choice: { minHeight: 44, borderWidth: 1, borderRadius: 14, justifyContent: "center", paddingHorizontal: 14 } });
