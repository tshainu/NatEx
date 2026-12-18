import React from "react";
import { View } from "react-native";
import { router } from "expo-router";
import { useQuery } from "@tanstack/react-query";
import { Screen, ScreenHeader, Section } from "../../components/natex/screen";
import { Card, Empty, Panel } from "../../components/natex/card";
import { Badge, LifecyclePill } from "../../components/natex/pill";
import { Body, Label, Small, Title } from "../../components/natex/text";
import { apiMessage, orpc } from "../../lib/api";
import { useAuth } from "../../lib/auth";
import { money, plural } from "../../lib/format";
import { useColors } from "../../hooks/use-colors";

export default function MyRunSheetsScreen() {
  const colors = useColors();
  const { user } = useAuth();
  const runs = useQuery({
    ...orpc.delivery.runsheetList.queryOptions({ input: { limit: 100, riderId: user?.id, status: ["draft", "dispatched"] } }),
    enabled: Boolean(user?.id),
    retry: false,
  });

  return <Screen refreshing={runs.isRefetching} onRefresh={() => void runs.refetch()}>
    <ScreenHeader title="My Run Sheets" subtitle="Your assigned delivery runs and parcel tasks" />
    {runs.isError ? <Panel style={{ borderColor: colors.statusWarn }}><Body color={colors.statusWarn}>{apiMessage(runs.error, "Could not load your run sheets.")}</Body></Panel> : null}
    {runs.isPending ? <Small>Loading your run sheets…</Small> : null}
    {runs.isSuccess && runs.data.length === 0 ? <Empty title="No run sheets assigned" detail="Your hub will add a run sheet here when a delivery route is assigned to you." /> : null}
    <Section>{(runs.data ?? []).map((run) => <Card key={run.id} onPress={() => router.push(`/(rider)/my-runsheet/${run.id}`)} accessibilityLabel={`Open run sheet ${run.code}`}>
      <ViewRow><ViewFlex><Label color={run.status === "dispatched" ? colors.primary : colors.mutedForeground}>{run.status === "dispatched" ? "READY FOR DELIVERY" : "DRAFT"}</Label><Title>{run.runDate}</Title><Small>{run.hubId}</Small></ViewFlex><LifecyclePill status={run.status} /></ViewRow>
      <ViewRow><Badge>{plural(run.plannedCount, "parcel")}</Badge><Badge>{`${money(run.codExpectedCents)} COD`}</Badge><Badge>{`${money(run.freightExpectedCents)} delivery due`}</Badge><Small>{run.createdByName ?? "Hub-assigned"}</Small></ViewRow>
    </Card>)}</Section>
  </Screen>;
}

function ViewRow({ children }: { children: React.ReactNode }) { return <View style={styles.row}>{children}</View>; }
function ViewFlex({ children }: { children: React.ReactNode }) { return <View style={styles.flex}>{children}</View>; }
const styles = { flex: { flex: 1 }, row: { flexDirection: "row" as const, alignItems: "center" as const, justifyContent: "space-between" as const, gap: 10 } };
