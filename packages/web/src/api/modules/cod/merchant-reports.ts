import { and, asc, desc, eq, gte, inArray, lt } from "drizzle-orm";
import { db } from "../../database";
import { codEntry } from "../../database/schema/cod";
import { freightCharge, freightEntry } from "../../database/schema/freight";
import { parcel, parcelEvent } from "../../database/schema/parcels";

export interface MerchantReportFilter {
  merchantId: string;
  from: string;
  to: string;
  page?: number;
  pageSize?: number;
}

function dateBounds(from: string, to: string): { start: Date; end: Date } {
  const start = new Date(`${from}T00:00:00+05:30`);
  const end = new Date(`${to}T00:00:00+05:30`);
  end.setUTCDate(end.getUTCDate() + 1);
  return { start, end };
}

function pageOf<T>(rows: T[], page = 1, pageSize = 25) {
  const size = Math.max(1, Math.min(pageSize, 200));
  return { rows: rows.slice((page - 1) * size, page * size), page, pageSize: size, total: rows.length };
}

async function deliveredParcels(input: MerchantReportFilter) {
  const { start, end } = dateBounds(input.from, input.to);
  const events = await db
    .select({ parcelId: parcelEvent.parcelId, deliveredAt: parcelEvent.ts })
    .from(parcelEvent)
    .innerJoin(parcel, eq(parcel.id, parcelEvent.parcelId))
    .where(
      and(
        eq(parcel.merchantId, input.merchantId),
        eq(parcelEvent.toStatus, "Delivered"),
        gte(parcelEvent.ts, start),
        lt(parcelEvent.ts, end),
      ),
    )
    .orderBy(desc(parcelEvent.ts));

  const latest = new Map<string, Date>();
  for (const event of events) if (!latest.has(event.parcelId)) latest.set(event.parcelId, event.deliveredAt);
  const ids = [...latest.keys()];
  if (!ids.length) return [];

  const parcels = await db.select().from(parcel).where(inArray(parcel.id, ids));
  return parcels.map((row) => ({ parcel: row, deliveredAt: latest.get(row.id)! }));
}

async function factsFor(parcelIds: string[]) {
  if (!parcelIds.length) return { cod: [], freight: [], charges: [] };
  const [cod, freight, charges] = await Promise.all([
    db
      .select()
      .from(codEntry)
      .where(and(eq(codEntry.type, "COLLECT"), inArray(codEntry.parcelId, parcelIds)))
      .orderBy(asc(codEntry.ts)),
    db
      .select()
      .from(freightEntry)
      .where(and(eq(freightEntry.entryType, "collection"), inArray(freightEntry.parcelId, parcelIds)))
      .orderBy(asc(freightEntry.ts)),
    db.select().from(freightCharge).where(inArray(freightCharge.parcelId, parcelIds)),
  ]);
  return { cod, freight, charges };
}

export async function codReport(input: MerchantReportFilter) {
  const delivered = await deliveredParcels(input);
  const facts = await factsFor(delivered.map((row) => row.parcel.id));
  const codByParcel = new Map(facts.cod.map((row) => [row.parcelId, row]));
  const rows = delivered
    .map(({ parcel: row, deliveredAt }) => {
      const collection = codByParcel.get(row.id);
      return {
        id: row.id,
        date: deliveredAt.toISOString(),
        awb: row.awb,
        deliveryStatus: row.status,
        cod: row.codAmountCents > 0,
        codAmountCents: row.codAmountCents,
        collectedAmountCents: collection?.amountCents ?? 0,
        collectedAt: collection?.ts?.toISOString() ?? null,
        collector: collection?.actorRole === "merchant" ? "Merchant" : collection ? "NatEx" : "Not collected",
        collectorName: collection?.actorName ?? null,
        deliveryChargeIncluded: row.codIncludesDeliveryCharge,
      };
    })
    .sort((a, b) => b.date.localeCompare(a.date));
  return pageOf(rows, input.page, input.pageSize);
}

export async function paymentReport(input: MerchantReportFilter) {
  const delivered = await deliveredParcels(input);
  const facts = await factsFor(delivered.map((row) => row.parcel.id));
  const codByParcel = new Map(facts.cod.map((row) => [row.parcelId, row]));
  const freightByParcel = new Map<string, typeof facts.freight[number]>();
  for (const row of facts.freight) freightByParcel.set(row.parcelId, row);
  const chargeByParcel = new Map(facts.charges.map((row) => [row.parcelId, row]));

  const rows = delivered
    .map(({ parcel: row, deliveredAt }) => {
      const cod = codByParcel.get(row.id);
      const charge = chargeByParcel.get(row.id);
      const freight = freightByParcel.get(row.id);
      const codCollectedCents = cod?.amountCents ?? 0;
      const deliveryAmountCents = row.deliveryChargeIncludedCents ?? (charge?.payer === "recipient" ? charge.amountCents : 0) ?? 0;
      const deliveryCollectedCents = freight?.amountCents ?? (row.codIncludesDeliveryCharge ? Math.min(codCollectedCents, deliveryAmountCents) : 0);
      const merchantCodCents = row.codIncludesDeliveryCharge
        ? Math.max(0, codCollectedCents - deliveryAmountCents)
        : codCollectedCents;
      const merchantShareCents = merchantCodCents;
      const natExShareCents = deliveryCollectedCents;
      const netPayableCents = merchantShareCents - natExShareCents;
      return {
        id: row.id,
        date: deliveredAt.toISOString(),
        awb: row.awb,
        deliveryStatus: row.status,
        codAmountCents: row.codAmountCents,
        codCollectedCents,
        deliveryAmountCents,
        deliveryCollectedCents,
        collector: cod?.actorRole === "merchant" ? "Merchant" : cod ? "NatEx" : "Not collected",
        collectorName: cod?.actorName ?? freight?.collectorName ?? null,
        merchantShareCents,
        natExShareCents,
        netPayableCents,
      };
    })
    .sort((a, b) => b.date.localeCompare(a.date));

  const totals = rows.reduce(
    (sum, row) => ({
      codAmountCents: sum.codAmountCents + row.codAmountCents,
      codCollectedCents: sum.codCollectedCents + row.codCollectedCents,
      deliveryAmountCents: sum.deliveryAmountCents + row.deliveryAmountCents,
      deliveryCollectedCents: sum.deliveryCollectedCents + row.deliveryCollectedCents,
      merchantShareCents: sum.merchantShareCents + row.merchantShareCents,
      natExShareCents: sum.natExShareCents + row.natExShareCents,
      netPayableCents: sum.netPayableCents + row.netPayableCents,
    }),
    { codAmountCents: 0, codCollectedCents: 0, deliveryAmountCents: 0, deliveryCollectedCents: 0, merchantShareCents: 0, natExShareCents: 0, netPayableCents: 0 },
  );
  return { ...pageOf(rows, input.page, input.pageSize), totals };
}
