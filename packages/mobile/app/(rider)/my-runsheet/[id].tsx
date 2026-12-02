import React from "react";
import { View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { Screen, ScreenHeader, Section } from "../../../components/natex/screen";
import { Card, Empty, Panel } from "../../../components/natex/card";
import { Badge, StatusPill } from "../../../components/natex/pill";
import { Body, Label, Small, Title } from "../../../components/natex/text";
import { apiMessage, orpc } from "../../../lib/api";
import { money, plural } from "../../../lib/format";
import { useColors } from "../../../hooks/use-colors";
import { useRiderRun } from "../../../hooks/use-rider-run";

export default function MyRunSheetDetailScreen() {
  const colors = useColors();
  const { id: rawId } = useLocalSearchParams<{ id: string }>();
  const id = String(rawId);
  const detail = useQuery({ ...orpc.delivery.runsheetGet.queryOptions({ input: { runsheetId: id } }), retry: false });
  const current = useRiderRun();
  const currentId = current.data?.run?.runsheet.id;

  if (detail.isPending) return <Screen><ScreenHeader title="My Run Sheet" /><Small>Loading run sheet…</Small></Screen>;
  if (detail.isError || !detail.data) return <Screen><ScreenHeader title="My Run Sheet" /><Panel style={{ borderColor: colors.statusWarn }}><Body color={colors.statusWarn}>{apiMessage(detail.error, "Could not load this run sheet.")}</Body></Panel></Screen>;

  const run = detail.data.runsheet;
  const canAct = currentId === run.id && run.status === "dispatched";
  return <Screen refreshing={detail.isRefetching} onRefresh={() => void detail.refetch()}>
    <ScreenHeader title={run.code} subtitle={`${run.runDate} · ${detail.data.hubName ?? run.hubId}`} />
    <Card style={{ borderColor: run.status === "dispatched" ? colors.primary : colors.border, borderWidth: 1 }}><StatusPill status={run.status} /><Title>{plural(detail.data.items.length, "parcel")}</Title><Small>{run.riderName}</Small><ViewRow><Badge>{`${money(detail.data.cash.expectedCents)} COD expected`}</Badge><Badge>{`${money(detail.data.freightCash.expectedCents)} delivery expected`}</Badge></ViewRow></Card>
    {!canAct && run.status === "dispatched" ? <Panel style={{ borderColor: colors.statusMoving }}><Body>This run is not the active delivery workspace on this phone. Open today’s active run from Delivery to perform parcel tasks.</Body></Panel> : null}
    <Section><Label>DELIVERY TASKS</Label>{detail.data.items.length === 0 ? <Empty title="No parcels on this run" detail="The hub has not added stops to this runsheet." /> : detail.data.items.map((item) => <Card key={item.id} onPress={canAct ? () => router.push(`/(rider)/stop/${item.awb}`) : undefined} accessibilityLabel={`Open ${item.awb}`}><ViewRow><View style={styles.flex}><Title>{item.consigneeName}</Title><Small>{item.seq}. {item.awb}</Small><Small>{item.destAddress}</Small></View><Badge tone={item.state === "delivered" ? "good" : item.state === "failed" ? "warn" : "muted"}>{item.state}</Badge></ViewRow>{canAct ? <Small color={colors.primary}>Open delivery task</Small> : null}</Card>)}</Section>
  </Screen>;
}

function ViewRow({ children }: { children: React.ReactNode }) { return <View style={styles.row}>{children}</View>; }
const styles = { flex: { flex: 1 }, row: { flexDirection: "row" as const, alignItems: "center" as const, justifyContent: "space-between" as const, gap: 10 } };
