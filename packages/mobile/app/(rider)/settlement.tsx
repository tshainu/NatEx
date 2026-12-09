import React from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { Card, Empty, Panel } from "../../components/natex/card";
import { Screen, ScreenHeader } from "../../components/natex/screen";
import { Body, Label, Mono, Small, Title } from "../../components/natex/text";
import { apiMessage, orpc } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { useColors } from "../../hooks/use-colors";
import { colomboToday, money } from "../../lib/format";

export default function RiderSettlementScreen() {
  const colors = useColors();
  const { user } = useAuth();
  const cash = useQuery({ ...orpc.cod.riderCash.queryOptions({ input: { riderId: user?.id ?? "" } }), enabled: Boolean(user?.id) });
  const runs = useQuery({ ...orpc.delivery.runsheetList.queryOptions({ input: { riderId: user?.id, runDate: colomboToday(), status: ["draft", "dispatched", "closed"], limit: 100 } }), enabled: Boolean(user?.id) });

  return <Screen>
    <ScreenHeader title="Settlement" subtitle="Review the amount currently held for hub settlement" />
    {cash.isPending ? <ActivityIndicator color={colors.primary} /> : cash.isError ? <Panel><Body color={colors.statusWarn}>{apiMessage(cash.error, "Settlement balance could not be loaded.")}</Body></Panel> : <Card style={{ borderColor: colors.primary }}>
      <Label color={colors.primary}>CURRENT BALANCE TO SETTLE</Label>
      <Mono style={styles.amount}>{money(cash.data?.totalLiabilityCents ?? cash.data?.liabilityCents ?? 0)}</Mono>
      <Small>COD {money(cash.data?.liabilityCents ?? 0)} · Delivery charges {money(cash.data?.deliveryChargeLiabilityCents ?? 0)} · Additional {money(cash.data?.additionalChargeLiabilityCents ?? 0)}</Small>
      <Small>Final confirmation is completed by the hub manager against the selected runsheet.</Small>
    </Card>}
    <Panel><Label>TODAY’S RUNSHEETS</Label>{runs.isPending ? <Small>Loading runsheets…</Small> : runs.isError ? <Body color={colors.statusWarn}>{apiMessage(runs.error, "Runsheets could not be loaded.")}</Body> : (runs.data ?? []).length === 0 ? <Empty title="No runsheets today" detail="Runsheets assigned to you will appear here." /> : (runs.data ?? []).map((run) => <View key={run.id} style={styles.row}><View style={styles.flex}><Title>{run.code}</Title><Small>{run.status} · {run.deliveredCount}/{run.plannedCount} delivered</Small></View><View style={styles.right}><Body>{money(run.codCollectedCents + run.freightCollectedCents)}</Body><Small>collected</Small></View></View>)}</Panel>
  </Screen>;
}

const styles = StyleSheet.create({ flex: { flex: 1 }, amount: { fontSize: 28, marginVertical: 8 }, row: { flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: "rgba(128,128,128,.3)" }, right: { alignItems: "flex-end" } });
