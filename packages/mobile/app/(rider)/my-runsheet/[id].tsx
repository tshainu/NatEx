import React from "react";
import { StyleSheet, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Screen, ScreenHeader, Section } from "../../../components/natex/screen";
import { Card, Empty, Panel } from "../../../components/natex/card";
import { Badge, StatusPill } from "../../../components/natex/pill";
import { Body, Label, Small, Title } from "../../../components/natex/text";
import { Button } from "../../../components/natex/button";
import { apiMessage, orpc } from "../../../lib/api";
import { money, plural } from "../../../lib/format";
import { useColors } from "../../../hooks/use-colors";
import DraggableFlatList, { type RenderItemParams } from "react-native-draggable-flatlist";

type ReorderItem = {
  id: string;
  state: string;
  awb: string;
  consigneeName: string;
  seq: number;
  destAddress: string;
  codAmountCents: number;
  freightAmountCents: number;
};

export default function MyRunSheetDetailScreen() {
  const colors = useColors();
  const { id: rawId } = useLocalSearchParams<{ id: string }>();
  const id = String(rawId);
  const detail = useQuery({ ...orpc.delivery.runsheetGet.queryOptions({ input: { runsheetId: id } }), retry: false });
  const [orderedItems, setOrderedItems] = React.useState<ReorderItem[]>([]);
  const [orderChanged, setOrderChanged] = React.useState(false);
  const [orderError, setOrderError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (detail.data) {
      setOrderedItems(detail.data.items);
      setOrderChanged(false);
    }
  }, [detail.data]);

  const saveOrder = useMutation({
    ...orpc.delivery.runsheetReorder.mutationOptions(),
    onSuccess: () => {
      setOrderError(null);
      setOrderChanged(false);
      void detail.refetch();
    },
    onError: (error) => {
      setOrderError(apiMessage(error, "Could not save the order. The latest runsheet has been restored."));
      setOrderChanged(false);
      void detail.refetch();
    },
  });

  if (detail.isPending) return <Screen><ScreenHeader title="My Run Sheet" /><Small>Loading run sheet…</Small></Screen>;
  if (detail.isError || !detail.data) return <Screen><ScreenHeader title="My Run Sheet" /><Panel style={{ borderColor: colors.statusWarn }}><Body color={colors.statusWarn}>{apiMessage(detail.error, "Could not load this run sheet.")}</Body></Panel></Screen>;

  const run = detail.data.runsheet;
  // This detail route is already scoped to a specific runsheet. Do not use
  // the legacy single-run hook to make secondary dispatched runs read-only.
  const canAct = run.status === "dispatched";
  const pendingItems = orderedItems.filter((item) => item.state === "pending");
  function movePending(itemId: string, direction: -1 | 1) {
    const currentIndex = orderedItems.findIndex((item) => item.id === itemId);
    if (currentIndex < 0) return;
    let targetIndex = currentIndex + direction;
    while (targetIndex >= 0 && targetIndex < orderedItems.length && orderedItems[targetIndex]?.state !== "pending") {
      targetIndex += direction;
    }
    if (targetIndex < 0 || targetIndex >= orderedItems.length) return;
    const next = [...orderedItems];
    const [moved] = next.splice(currentIndex, 1);
    next.splice(targetIndex, 0, moved!);
    setOrderedItems(next);
    setOrderChanged(true);
  }
  return <Screen refreshing={detail.isRefetching} onRefresh={() => void detail.refetch()}>
    <ScreenHeader title={run.code} subtitle={`${run.runDate} · ${detail.data.hubName ?? run.hubId}`} />
    <Card style={{ borderColor: run.status === "dispatched" ? colors.primary : colors.border, borderWidth: 1 }}><StatusPill status={run.status} /><Title>{plural(detail.data.items.length, "parcel")}</Title><Small>{run.riderName}</Small><ViewRow><Badge>{`${money(detail.data.cash.expectedCents)} COD expected`}</Badge><Badge>{`${money(detail.data.freightCash.expectedCents)} delivery expected`}</Badge></ViewRow></Card>
    {!canAct && run.status !== "dispatched" ? <Panel style={{ borderColor: colors.statusMoving }}><Body>This run is not dispatched yet. Delivery actions become available after the hub dispatches it.</Body></Panel> : null}
    {canAct && pendingItems.length > 1 ? <Card style={styles.orderCard}><Label>ROUTE ORDER</Label><Small>Use the arrows to arrange pending parcels, then save the order.</Small><Button title="Save order" loading={saveOrder.isPending} disabled={!orderChanged} onPress={() => saveOrder.mutate({ runsheetId: run.id, itemIds: pendingItems.map((item) => item.id) })} /><Button title="Discard changes" variant="ghost" disabled={!orderChanged || saveOrder.isPending} onPress={() => { setOrderedItems(detail.data!.items); setOrderChanged(false); }} /></Card> : null}
    {orderError ? <Panel style={{ borderColor: colors.statusWarn }}><Body color={colors.statusWarn}>{orderError}</Body></Panel> : null}
    <Section><Label>DELIVERY TASKS</Label>{orderedItems.length === 0 ? <Empty title="No parcels on this run" detail="The hub has not added stops to this runsheet." /> : <DraggableFlatList
      data={orderedItems}
      keyExtractor={(item) => item.id}
      scrollEnabled={false}
      activationDistance={8}
      onDragEnd={({ data }) => { setOrderedItems(data); setOrderChanged(true); }}
      renderItem={({ item, drag, isActive }: RenderItemParams<ReorderItem>) => <Card onPress={canAct ? () => router.push({ pathname: "/(rider)/stop/[awb]", params: { awb: item.awb, runsheetId: run.id } }) : undefined} onLongPress={canAct && item.state === "pending" ? drag : undefined} accessibilityLabel={`Open ${item.awb}`} style={isActive ? { borderColor: colors.primary, borderWidth: 2 } : undefined}><ViewRow><View style={styles.flex}><Title>{item.consigneeName}</Title><Small>{item.seq}. {item.awb}</Small><Small>{item.destAddress}</Small><Small color={item.freightAmountCents > 0 ? colors.statusWarn : colors.mutedForeground}>{item.codAmountCents > 0 ? `COD ${money(item.codAmountCents)}` : item.freightAmountCents > 0 ? `Delivery charge due ${money(item.freightAmountCents)}` : "Prepaid"}{item.codAmountCents > 0 && item.freightAmountCents > 0 ? ` · Delivery charge due ${money(item.freightAmountCents)}` : ""}</Small></View><View style={styles.right}><Badge tone={item.state === "delivered" ? "good" : item.state === "failed" ? "warn" : "muted"}>{item.state}</Badge>{canAct && item.state === "pending" ? <Small color={colors.primary}>Hold and drag</Small> : null}</View></ViewRow>{canAct ? <Small color={colors.primary}>Open delivery task</Small> : null}</Card>}
    />}</Section>
  </Screen>;
}

function ViewRow({ children }: { children: React.ReactNode }) { return <View style={styles.row}>{children}</View>; }
const styles = StyleSheet.create({ flex: { flex: 1 }, row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }, right: { alignItems: "flex-end", gap: 4 }, arrows: { flexDirection: "row", gap: 2 }, orderCard: { gap: 8 } });
