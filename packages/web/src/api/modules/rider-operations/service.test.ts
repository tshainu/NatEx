import { describe, expect, test, beforeEach } from "bun:test";
import { sql } from "drizzle-orm";

process.env.DATABASE_URL = "file:/tmp/natex-open-ride-validation.sqlite";
process.env.DATABASE_AUTH_TOKEN = "dummy-local-token";

const { db } = await import("../../database");
const { openRide } = await import("../../database/schema/rider-operations");
const { openRidePoint } = await import("../../database/schema/rider-operations");
const { runsheet } = await import("../../database/schema/delivery");
const service = await import("./service");

const actor = {
  userId: "test-open-rider",
  name: "Open Ride Test Rider",
  role: "rider" as const,
  roles: ["rider" as const],
  branchId: "test-branch",
};

beforeEach(async () => {
  await db.run(sql`CREATE TABLE IF NOT EXISTS rider_open_ride_point (
    id TEXT PRIMARY KEY NOT NULL,
    ride_id TEXT NOT NULL,
    rider_id TEXT NOT NULL,
    client_point_id TEXT NOT NULL,
    captured_at INTEGER NOT NULL,
    latitude_e6 INTEGER NOT NULL,
    longitude_e6 INTEGER NOT NULL,
    accuracy_meters INTEGER NOT NULL,
    speed_mps INTEGER NOT NULL DEFAULT 0
  )`);
  await db.delete(openRidePoint);
  await db.delete(openRide);
  await db.delete(runsheet);
});

describe("Open ride safety contract", () => {
  test("requires Other reason and records odometer distance without GPS", async () => {
    await expect(service.startOpenRide({ rideType: "other", place: "Colombo office", startOdometerMeters: 1000 }, actor)).rejects.toThrow("reason");
    const started = await service.startOpenRide({ rideType: "marketing", place: "Colombo office", startOdometerMeters: 1000, clientId: "client-start-001" }, actor);
    expect(started.startLatE6).toBeNull();
    const ended = await service.endOpenRide({ rideId: started.id, endReason: "Trip completed", endOdometerMeters: 2250 }, actor);
    expect(ended.status).toBe("closed");
    expect(ended.endLatE6).toBeNull();
    expect(ended.distanceMeters).toBe(1250);
  });

  test("rejects a second active ride, including through the database race guard", async () => {
    const first = await service.startOpenRide({ rideType: "office_purpose", place: "Branch", startOdometerMeters: 1000, clientId: "client-start-002" }, actor);
    await expect(service.startOpenRide({ rideType: "marketing", place: "Merchant", startOdometerMeters: 1000, clientId: "client-start-003" }, actor)).rejects.toThrow("current Open ride");
    expect((await service.getOpenRide(actor))?.id).toBe(first.id);
  });

  test("does not require GPS coordinates", async () => {
    const started = await service.startOpenRide({ rideType: "merchant_visit", place: "Merchant", startOdometerMeters: 500 }, actor);
    expect(started.startLatE6).toBeNull();
  });

  test("blocks start while the rider has an active draft runsheet", async () => {
    await db.insert(runsheet).values({ id: "rsh-active-test", code: "RS-OPEN-TEST", riderId: actor.userId, riderName: actor.name, branchId: actor.branchId, hubId: actor.branchId, runDate: "2026-12-02", status: "draft" });
    await expect(service.startOpenRide({ rideType: "marketing", place: "Merchant", startOdometerMeters: 1000 }, actor)).rejects.toThrow("RS-OPEN-TEST");
  });

  test("calculates and persists only the odometer difference", async () => {
    const started = await service.startOpenRide({ rideType: "marketing", place: "Merchant", startOdometerMeters: 10000, clientId: "client-route-001" }, actor);
    const preview = await service.previewOpenRideEnd({ rideId: started.id }, actor);
    expect(preview.routePoints.length).toBe(0);
    expect(preview.distanceMeters).toBe(0);
    const ended = await service.endOpenRide({ rideId: started.id, endReason: "Trip completed", endOdometerMeters: 11250 }, actor);
    expect(ended.distanceMeters).toBe(1250);
    const [saved] = await db.select({ routeDistanceMeters: openRide.routeDistanceMeters }).from(openRide);
    expect(saved?.routeDistanceMeters).toBe(ended.distanceMeters);
  });
});
