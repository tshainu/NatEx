import { useRouter, useLocalSearchParams } from "expo-router";
import React from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { useColors } from "../hooks/use-colors";
import { useAuth } from "../lib/auth";
import type { Role } from "../lib/session";

const TARGETS = {
  riderHome: { role: "rider", href: "/(rider)/home" },
  riderDeliveries: { role: "rider", href: "/(rider)/deliveries" },
  riderRunsheets: { role: "rider", href: "/(rider)/my-runsheets" },
  riderPickup: { role: "rider", href: "/(rider)" },
  riderSettlement: { role: "rider", href: "/(rider)/settlement" },
  riderSettlementReport: { role: "rider", href: "/(rider)/settlement-report" },
  riderOpenRide: { role: "rider", href: "/(rider)/open-ride" },
  riderRoute: { role: "rider", href: "/(rider)/route" },
  riderOvertime: { role: "rider", href: "/(rider)/overtime" },
  riderLeave: { role: "rider", href: "/(rider)/leave" },
  riderEnrollMerchant: { role: "rider", href: "/(rider)/enroll-merchant" },
  riderDelivered: { role: "rider", href: "/(rider)/delivered" },
  riderFailedAttempts: { role: "rider", href: "/(rider)/failed-attempts" },
  transportRoot: { role: "transport", href: "/(transport)" },
  transportBook: { role: "transport", href: "/(transport)/book" },
  transportTrips: { role: "transport", href: "/(transport)/trips" },
} as const satisfies Record<string, { role: Role; href: string }>;

type TargetKey = keyof typeof TARGETS;

export default function RoleRoute() {
  const router = useRouter();
  const colors = useColors();
  const { role } = useAuth();
  const { target } = useLocalSearchParams<{ target?: string }>();
  const destination = typeof target === "string" ? TARGETS[target as TargetKey] : undefined;

  React.useEffect(() => {
    if (!destination || role !== destination.role) return;

    // RoleGate has now rendered the correct role group. Waiting for two frames
    // lets Expo Router commit that nested layout before resolving its child.
    let cancelled = false;
    const frame = requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (!cancelled) router.replace(destination.href as never);
      });
    });
    return () => {
      cancelled = true;
      cancelAnimationFrame(frame);
    };
  }, [destination, role, router]);

  return (
    <View style={[styles.container, { backgroundColor: colors.background }]}>
      <ActivityIndicator color={colors.primary} />
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, alignItems: "center", justifyContent: "center" },
});
