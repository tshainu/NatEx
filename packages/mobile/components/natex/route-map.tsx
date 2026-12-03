import React from "react";
import { StyleSheet, View } from "react-native";
import MapView, { Marker, Polyline, UrlTile, type LatLng } from "react-native-maps";
import { useColors } from "../../hooks/use-colors";
import { Body, Label, Small } from "./text";
import { Panel } from "./card";

export type RoutePoint = { latitude: number; longitude: number; capturedAt?: Date | string };

export function RouteMap({ points, title = "GPS ROUTE" }: { points: RoutePoint[]; title?: string }) {
  const colors = useColors();
  const map = React.useRef<MapView>(null);
  const coordinates = points.map(({ latitude, longitude }) => ({ latitude, longitude } satisfies LatLng));
  if (!coordinates.length) return <Panel><Label>{title}</Label><Small>No route recorded for this period.</Small></Panel>;
  const first = coordinates[0]!;
  return <Panel style={styles.panel}>
    <View style={styles.header}><View><Label color={colors.primary}>{title}</Label><Small>© OpenStreetMap contributors © CARTO</Small></View><Body color={colors.primary}>{points.length} GPS points</Body></View>
    <MapView
      ref={map}
      style={styles.map}
      initialRegion={{ latitude: first.latitude, longitude: first.longitude, latitudeDelta: 0.08, longitudeDelta: 0.08 }}
      onMapReady={() => { if (coordinates.length > 1) map.current?.fitToCoordinates(coordinates, { edgePadding: { top: 36, right: 36, bottom: 36, left: 36 }, animated: false }); }}
      showsUserLocation={false}
      showsCompass
      mapType="none"
    >
      <UrlTile urlTemplate="https://basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png" maximumZ={19} flipY={false} tileSize={256} />
      <Polyline coordinates={coordinates} strokeColor={colors.primary} strokeWidth={5} />
      <Marker coordinate={coordinates[0]!} title="Start" pinColor={colors.primary} />
      {coordinates.length > 1 ? <Marker coordinate={coordinates[coordinates.length - 1]!} title="End" pinColor={colors.statusWarn} /> : null}
    </MapView>
  </Panel>;
}

const styles = StyleSheet.create({ panel: { padding: 0, overflow: "hidden" }, header: { flexDirection: "row", justifyContent: "space-between", alignItems: "center", paddingHorizontal: 14, paddingTop: 12, paddingBottom: 8 }, map: { width: "100%", height: 250 }, });
