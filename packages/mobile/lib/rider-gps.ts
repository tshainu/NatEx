import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Location from "expo-location";
import * as TaskManager from "expo-task-manager";
import { Platform } from "react-native";
import { randomUUID } from "expo-crypto";
import { client } from "./api";

const TASK = "natex-rider-gps";
const QUEUE_KEY = "natex:rider:gps:queue";
const ACTIVE_KEY = "natex:rider:gps:active";
const ACTIVE_OPEN_RIDE_KEY = "natex:rider:gps:open-ride";
const OPEN_RIDE_QUEUE_KEY = "natex:rider:gps:open-ride:queue";
const LAST_FIX_KEY = "natex:rider:gps:last-fix";

type QueuedPoint = { clientPointId: string; capturedAt: string; latitude: number; longitude: number; accuracyMeters: number; speedMps: number };
type QueuedOpenRidePoint = QueuedPoint & { rideId: string };
export type LatestGpsStatus = Pick<QueuedPoint, "capturedAt" | "accuracyMeters" | "speedMps">;

async function readQueue(): Promise<QueuedPoint[]> {
  try { return JSON.parse((await AsyncStorage.getItem(QUEUE_KEY)) ?? "[]") as QueuedPoint[]; } catch { return []; }
}
async function appendLocations(locations: Location.LocationObject[]) {
  const current = await readQueue();
  const nextPoints = locations.map((location) => ({ clientPointId: randomUUID(), capturedAt: new Date(location.timestamp).toISOString(), latitude: location.coords.latitude, longitude: location.coords.longitude, accuracyMeters: location.coords.accuracy ?? 9999, speedMps: Math.max(0, location.coords.speed ?? 0) }));
  const latest = nextPoints.at(-1);
  if (latest) await AsyncStorage.setItem(LAST_FIX_KEY, JSON.stringify({ capturedAt: latest.capturedAt, accuracyMeters: latest.accuracyMeters, speedMps: latest.speedMps } satisfies LatestGpsStatus));
  const next = [...current, ...nextPoints];
  await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(next.slice(-2000)));
  const rideId = await AsyncStorage.getItem(ACTIVE_OPEN_RIDE_KEY);
  if (rideId) {
    const rideQueue = JSON.parse((await AsyncStorage.getItem(OPEN_RIDE_QUEUE_KEY)) ?? "[]") as QueuedOpenRidePoint[];
    await AsyncStorage.setItem(OPEN_RIDE_QUEUE_KEY, JSON.stringify([...rideQueue, ...nextPoints.map((point) => ({ ...point, rideId }))].slice(-2000)));
  }
}

if (!TaskManager.isTaskDefined(TASK)) {
  TaskManager.defineTask(TASK, async ({ data, error }) => {
    if (error || !data) return;
    const locations = (data as { locations?: Location.LocationObject[] }).locations ?? [];
    if (locations.length) await appendLocations(locations);
  });
}

export async function startRiderGps(): Promise<{ enabled: boolean; message?: string }> {
  if (Platform.OS === "web") return { enabled: false, message: "GPS tracking is available on the mobile device." };
  try {
    const foreground = await Location.requestForegroundPermissionsAsync();
    if (foreground.status !== "granted") return { enabled: false, message: "Enable GPS permission to record your route." };
    const background = await Location.requestBackgroundPermissionsAsync();
    if (background.status !== "granted") {
      return {
        enabled: false,
        message: "Android currently allows location only while using the app. Open Settings → Apps → NX Official → Permissions → Location, choose Allow all the time, keep Precise location on, then return and start the trip again.",
      };
    }
    await AsyncStorage.setItem(ACTIVE_KEY, "1");
    // Target high-quality points with a maximum 5-second/10-metre cadence. The native provider may still
    // emit fewer points when the rider is stationary, signal is weak, or the
    // OS applies background power-saving; timeInterval remains the fallback.
    await Location.startLocationUpdatesAsync(TASK, { accuracy: Location.Accuracy.High, timeInterval: 5000, distanceInterval: 10, showsBackgroundLocationIndicator: true, foregroundService: { notificationTitle: "NatEx route tracking", notificationBody: "Your rider route is being recorded while clocked in." } });
    return { enabled: true };
  } catch {
    await AsyncStorage.removeItem(ACTIVE_KEY);
    return { enabled: false, message: "Android background GPS could not start. Open Settings → Apps → NX Official → Permissions → Location, choose Allow all the time, keep Precise location on, then return and start the trip again." };
  }
}

export async function stopRiderGps(): Promise<void> {
  await AsyncStorage.removeItem(ACTIVE_KEY);
  if (Platform.OS !== "web" && await Location.hasStartedLocationUpdatesAsync(TASK)) await Location.stopLocationUpdatesAsync(TASK);
}

export async function flushRiderGps(workDate?: string) {
  if (Platform.OS === "web") return { accepted: 0, rejected: 0, distanceMeters: 0 };
  const queue = await readQueue();
  if (!queue.length) return { accepted: 0, rejected: 0, distanceMeters: 0 };
  const batch = queue.slice(0, 500);
  const result = await client.riderGps.points({ workDate, points: batch });
  const remaining = queue.slice(batch.length);
  await AsyncStorage.setItem(QUEUE_KEY, JSON.stringify(remaining));
  return result;
}

export async function startOpenRideTracking(rideId: string): Promise<{ enabled: boolean; message?: string }> {
  const result = await startRiderGps();
  if (result.enabled) await AsyncStorage.setItem(ACTIVE_OPEN_RIDE_KEY, rideId);
  return result;
}

/** Reconnect the native background task to the server's active ride after a cold start. */
export async function attachOpenRideTracking(rideId: string): Promise<void> {
  await AsyncStorage.setItem(ACTIVE_OPEN_RIDE_KEY, rideId);
}

export async function stopOpenRideTracking(): Promise<void> {
  await AsyncStorage.removeItem(ACTIVE_OPEN_RIDE_KEY);
  await AsyncStorage.removeItem(OPEN_RIDE_QUEUE_KEY);
}

export async function flushOpenRideGps() {
  if (Platform.OS === "web") return { accepted: 0, rejected: 0, routeDistanceMeters: 0 };
  const queue = JSON.parse((await AsyncStorage.getItem(OPEN_RIDE_QUEUE_KEY)) ?? "[]") as QueuedOpenRidePoint[];
  if (!queue.length) return { accepted: 0, rejected: 0, routeDistanceMeters: 0 };
  const batch = queue.slice(0, 500);
  const result = await client.riderOperations.openRidePoints({ rideId: batch[0]!.rideId, points: batch.map(({ rideId: _rideId, ...point }) => point) });
  await AsyncStorage.setItem(OPEN_RIDE_QUEUE_KEY, JSON.stringify(queue.slice(batch.length)));
  return result;
}

export async function getLatestGpsStatus(): Promise<LatestGpsStatus | null> {
  try { return JSON.parse((await AsyncStorage.getItem(LAST_FIX_KEY)) ?? "null") as LatestGpsStatus | null; } catch { return null; }
}

export async function clearRiderGpsQueue() { await AsyncStorage.removeItem(QUEUE_KEY); }

export async function currentRiderLocation(): Promise<{ latitude: number; longitude: number; capturedAt: string; accuracyMeters: number; speedMps: number }> {
  if (Platform.OS === "web") throw new Error("GPS tracking is available on the mobile device.");
  const permission = await Location.requestForegroundPermissionsAsync();
  if (permission.status !== "granted") throw new Error("Enable GPS permission to start or end an Open ride.");
  // A recent cached fix makes Start/End responsive. The background task and
  // the server still reconcile the route from subsequent points.
  const cached = await Location.getLastKnownPositionAsync({ maxAge: 120_000, requiredAccuracy: 50 });
  const location = cached ?? await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
  const capturedAt = new Date(location.timestamp).toISOString();
  const accuracyMeters = location.coords.accuracy ?? 9999;
  const speedMps = Math.max(0, location.coords.speed ?? 0);
  const status: LatestGpsStatus = { capturedAt, accuracyMeters, speedMps };
  await AsyncStorage.setItem(LAST_FIX_KEY, JSON.stringify(status));
  return { latitude: location.coords.latitude, longitude: location.coords.longitude, capturedAt, accuracyMeters, speedMps };
}
