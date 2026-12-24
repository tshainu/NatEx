import Constants from "expo-constants";
import * as Notifications from "expo-notifications";
import { Platform } from "react-native";
import { client } from "./api";

let handlerConfigured = false;
let registrationInFlight: Promise<void> | null = null;

function configureNotificationHandler() {
  if (handlerConfigured) return;
  try {
    Notifications.setNotificationHandler({
      handleNotification: async () => ({
        shouldPlaySound: true,
        shouldSetBadge: true,
        shouldShowBanner: true,
        shouldShowList: true,
      }),
    });
    handlerConfigured = true;
  } catch {
    // Notification support must never prevent the rider app from opening.
  }
}

export async function registerRiderPushNotifications(): Promise<void> {
  if (registrationInFlight) return registrationInFlight;
  registrationInFlight = registerRiderPushNotificationsOnce().finally(() => {
    registrationInFlight = null;
  });
  return registrationInFlight;
}

async function registerRiderPushNotificationsOnce(): Promise<void> {
  try {
    if (Platform.OS === "web") return;
    configureNotificationHandler();
    const existing = await Notifications.getPermissionsAsync();
    let permission = existing.status;
    if (permission !== "granted") permission = (await Notifications.requestPermissionsAsync()).status;
    if (permission !== "granted") return;
    if (Platform.OS === "android") {
      await Notifications.setNotificationChannelAsync("rider-pickups", {
        name: "Rider pickup alerts",
        importance: Notifications.AndroidImportance.HIGH,
        vibrationPattern: [0, 250, 250, 250],
        sound: "default",
        enableVibrate: true,
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
      });
    }
    const projectId = Constants.expoConfig?.extra?.eas?.projectId as string | undefined;
    const token = (await Notifications.getExpoPushTokenAsync(projectId ? { projectId } : undefined)).data;
    if (token) await client.identity.registerPushToken({ token });
  } catch {
    // A missing native module, denied permission, or offline API must not crash
    // startup. The rider layout retries this when the app becomes active.
  }
}
