import { describe, expect, test, beforeEach } from "bun:test";

process.env.DATABASE_URL = "file:/tmp/natex-open-ride-validation.sqlite";
process.env.DATABASE_AUTH_TOKEN = "dummy-local-token";

const { db } = await import("../../database");
const { openRide } = await import("../../database/schema/rider-operations");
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
  await db.delete(openRide);
  await db.delete(runsheet);
});

describe("Open ride safety contract", () => {
  test("requires Other reason and records GPS endpoints without meter input", async () => {
    await expect(service.startOpenRide({ rideType: "other", place: "Colombo office", latitude: 6.9271, longitude: 79.8612 }, actor)).rejects.toThrow("reason");
    const started = await service.startOpenRide({ rideType: "marketing", place: "Colombo office", latitude: 6.9271, longitude: 79.8612, clientId: "client-start-001" }, actor);
    expect(started.startLatE6).toBe(6_927_100);
    expect(started.startLngE6).toBe(79_861_200);
    const ended = await service.endOpenRide({ rideId: started.id, endReason: "Trip completed", latitude: 6.93, longitude: 79.87 }, actor);
    expect(ended.status).toBe("closed");
    expect(ended.endLatE6).toBe(6_930_000);
    expect(ended.endLngE6).toBe(79_870_000);
  });

  test("rejects a second active ride, including through the database race guard", async () => {
    const first = await service.startOpenRide({ rideType: "office_purpose", place: "Branch", latitude: 6.9, longitude: 79.8, clientId: "client-start-002" }, actor);
    await expect(service.startOpenRide({ rideType: "marketing", place: "Merchant", latitude: 6.91, longitude: 79.81, clientId: "client-start-003" }, actor)).rejects.toThrow("current Open ride");
    expect((await service.getOpenRide(actor))?.id).toBe(first.id);
  });

  test("rejects invalid GPS coordinates before writing", async () => {
    await expect(service.startOpenRide({ rideType: "merchant_visit", place: "Merchant", latitude: 91, longitude: 79.8 }, actor)).rejects.toThrow("valid GPS");
    expect((await service.getOpenRide(actor))).toBeNull();
  });

  test("blocks start while the rider has an active draft runsheet", async () => {
    await db.insert(runsheet).values({ id: "rsh-active-test", code: "RS-OPEN-TEST", riderId: actor.userId, riderName: actor.name, branchId: actor.branchId, hubId: actor.branchId, runDate: "2026-12-02", status: "draft" });
    await expect(service.startOpenRide({ rideType: "marketing", place: "Merchant", latitude: 6.9, longitude: 79.8 }, actor)).rejects.toThrow("RS-OPEN-TEST");
  });
});
