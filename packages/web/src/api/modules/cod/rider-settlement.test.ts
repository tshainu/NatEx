import { describe, expect, test } from "bun:test";

process.env.DATABASE_URL ??= "file::memory:";
const { allocateSettlement, validatePaymentMethod } = await import("./rider-settlement");

const item = (runsheetItemId: string, remainingCents: number, components: [number, number, number]) => ({
  runsheetItemId,
  parcelId: `parcel-${runsheetItemId}`,
  remainingCents,
  codAmountCents: components[0],
  deliveryChargeCents: components[1],
  additionalChargeCents: components[2],
});

describe("rider settlement helpers", () => {
  test("requires a nonblank remark for others", () => {
    expect(() => validatePaymentMethod({ paymentMethod: "others", amountCents: 100, remark: "   " })).toThrow(
      "A remark is required for the others payment method.",
    );
    expect(() => validatePaymentMethod({ paymentMethod: "others", amountCents: 100, remark: "cash at hub" })).not.toThrow();
  });

  test("requires a positive amount", () => {
    expect(() => validatePaymentMethod({ paymentMethod: "bank_deposited", amountCents: 0 })).toThrow("Settlement amount must be positive.");
    expect(() => validatePaymentMethod({ paymentMethod: "hub_settle", amountCents: -1 })).toThrow("Settlement amount must be positive.");
  });

  test("allocates an exact amount to the first parcel without exceeding its remaining balance", () => {
    const result = allocateSettlement([item("one", 500, [300, 100, 100]), item("two", 250, [250, 0, 0])], 500);

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ runsheetItemId: "one", parcelId: "parcel-one", settledCents: 500, remainingCents: 0 });
    expect(result.totals.settledCents).toBe(500);
  });

  test("allocates deterministically across parcels for a partial settlement", () => {
    const result = allocateSettlement([item("one", 400, [200, 100, 100]), item("two", 500, [500, 0, 0])], 600);

    expect(result.items.map(({ runsheetItemId, settledCents }) => ({ runsheetItemId, settledCents }))).toEqual([
      { runsheetItemId: "one", settledCents: 400 },
      { runsheetItemId: "two", settledCents: 200 },
    ]);
    expect(result.items.every((allocated) => allocated.settledCents <= allocated.remainingCents + allocated.settledCents)).toBe(true);
  });

  test("rejects an over-settlement before returning a partial allocation", () => {
    expect(() => allocateSettlement([item("one", 100, [100, 0, 0]), item("two", 200, [200, 0, 0])], 301)).toThrow(
      "Settlement amount exceeds the remaining runsheet balance.",
    );
  });

  test("keeps component totals traceable to each allocated parcel", () => {
    const result = allocateSettlement([item("one", 35, [20, 10, 5]), item("two", 50, [0, 30, 20])], 60);

    expect(result.items.map(({ runsheetItemId, codSettledCents, deliveryChargeSettledCents, additionalChargeSettledCents }) => ({
      runsheetItemId,
      codSettledCents,
      deliveryChargeSettledCents,
      additionalChargeSettledCents,
    }))).toEqual([
      { runsheetItemId: "one", codSettledCents: 20, deliveryChargeSettledCents: 10, additionalChargeSettledCents: 5 },
      { runsheetItemId: "two", codSettledCents: 0, deliveryChargeSettledCents: 25, additionalChargeSettledCents: 0 },
    ]);
    expect(result.totals).toEqual({ settledCents: 60, codSettledCents: 20, deliveryChargeSettledCents: 35, additionalChargeSettledCents: 5 });
    expect(result.items.reduce((sum, allocated) => sum + allocated.codSettledCents + allocated.deliveryChargeSettledCents + allocated.additionalChargeSettledCents, 0)).toBe(60);
  });

  test("does not collect delivery a second time when COD includes delivery", () => {
    const result = allocateSettlement([{ ...item("included", 500, [500, 150, 0]), codIncludesDeliveryCharge: true }], 500);

    expect(result.items[0]).toMatchObject({ settledCents: 500, codSettledCents: 500, deliveryChargeSettledCents: 0 });
    expect(result.totals).toEqual({ settledCents: 500, codSettledCents: 500, deliveryChargeSettledCents: 0, additionalChargeSettledCents: 0 });
  });
});
