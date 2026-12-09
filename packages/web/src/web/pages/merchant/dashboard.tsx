import * as React from "react";
import { Link, useLocation } from "wouter";
import { PackagePlus, Truck, Upload } from "lucide-react";
import { apiMessage } from "@/lib/api";
import { dateTime, humanise, money } from "@/lib/format";
import { BOARD_ORDER, GROUP_COLOUR } from "@/lib/status";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Page, Card, ErrorNote } from "@/components/natex/page";
import { MetricTile } from "@/components/natex/metric-tile";
import { StatusPill } from "@/components/natex/status-pill";
import { useNdrCounts } from "@/queries/ndr";
import { useMerchantProfile, useParcelSummary, usePickupCounts } from "@/queries/merchant";
import { useParcelTrends } from "@/queries/dashboard";
import { DailyArea, DailyBars, RangeToggle, StatusDonut } from "@/components/natex/charts";
import { SERIES } from "@/lib/chart";

/**
 * Merchant dashboard (§10 M3). Every number on this screen is aggregated in SQL
 * under the merchant's own §5 scope by `parcels.summary`,
 * `collection.pickupRequestCounts` and `ndr.counts` — nothing is summed from a
 * page of rows in the browser, so a merchant with 10 000 parcels sees the same
 * truth as one with 10. The charts (Round 6) read `parcels.trends`, aggregated
 * per Asia/Colombo day under the same scope.
 */

export default function MerchantDashboard() {
  const [, navigate] = useLocation();
  const profile = useMerchantProfile();
  const summary = useParcelSummary();
  const pickups = usePickupCounts();
  const ndr = useNdrCounts();
  const [days, setDays] = React.useState(30);
  const outlineGradients = React.useMemo(() => {
    const gradients = [
      "linear-gradient(135deg, #2563eb, #06b6d4)",
      "linear-gradient(135deg, #7c3aed, #ec4899)",
      "linear-gradient(135deg, #059669, #84cc16)",
      "linear-gradient(135deg, #d97706, #f43f5e)",
      "linear-gradient(135deg, #0891b2, #6366f1)",
      "linear-gradient(135deg, #db2777, #f97316)",
      "linear-gradient(135deg, #65a30d, #14b8a6)",
      "linear-gradient(135deg, #dc2626, #a855f7)",
    ];
    return gradients.sort(() => Math.random() - 0.5);
  }, []);
  const trends = useParcelTrends(days);

  const merchant = profile.data;
  const s = summary.data;
  const ndrOpen = ndr.data ? ndr.data.open + ndr.data.instructed + ndr.data.reattemptScheduled : undefined;

  const error = profile.error ?? summary.error ?? pickups.error ?? ndr.error ?? trends.error;
  const t = trends.data;
  const byStatus = new Map((s?.byStatus ?? []).map((r) => [r.status, r.count]));

  return (
    <Page
      title={merchant?.name ?? "Dashboard"}
      description="What is moving for you right now, and what needs your answer."
      actions={
        <div className="flex items-center gap-2">
          {merchant ? (
            <Badge variant={merchant.status === "active" ? "good" : "warn"}>
              {merchant.status === "active" ? "Active" : humanise(merchant.status)}
            </Badge>
          ) : null}
          <Button asChild variant="outline" size="sm">
            <Link href="/merchant/pickups">
              <Truck aria-hidden />
              Request pickup
            </Link>
          </Button>
          <Button asChild size="sm">
            <Link href="/merchant/book">
              <PackagePlus aria-hidden />
              Book parcels
            </Link>
          </Button>
        </div>
      }
    >
      {error ? <ErrorNote>{apiMessage(error, "Your dashboard could not be loaded.")}</ErrorNote> : null}

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <MetricTile label="Booked today" value={s?.bookedToday ?? "—"} hint="Asia/Colombo calendar day" outlineGradient={outlineGradients[0]} />
        <MetricTile
          label="Open shipments"
          value={s?.open ?? "—"}
          hint="Not yet delivered or returned"
          onClick={() => navigate("/merchant/parcels")}
          outlineGradient={outlineGradients[1]}
        />
        <MetricTile
          label="COD to collect"
          value={s ? money(s.codOpenCents) : "—"}
          hint="Declared on open shipments"
          outlineGradient={outlineGradients[2]}
        />
        <MetricTile
          label="Need your answer"
          value={ndrOpen ?? "—"}
          hint="Failed deliveries (NDR)"
          accent={ndrOpen ? GROUP_COLOUR.warn : undefined}
          onClick={() => navigate("/merchant/ndr")}
          outlineGradient={outlineGradients[3]}
        />
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[2fr_1fr]">
        <Card
          title="Shipments per day"
          description={`Booked, delivered and failed attempts over the last ${days} days.`}
          actions={<RangeToggle value={days} onChange={setDays} />}
        >
          {t ? (
            <DailyBars
              title="Shipments per day"
              data={t.days}
              series={[
                { key: "booked", label: "Booked", colour: SERIES.booked },
                { key: "delivered", label: "Delivered", colour: SERIES.delivered },
                { key: "attempted", label: "Failed attempt", colour: SERIES.attempted },
              ]}
            />
          ) : (
            <ChartSkeleton />
          )}
        </Card>
        <Card title="Status mix" description="Every shipment you have booked, by stage.">
          {s ? <StatusDonut byStatus={s.byStatus} /> : <ChartSkeleton height={168} />}
        </Card>
      </div>

      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <MetricTile label="Delivered · 30 days" value={s?.last30d.delivered ?? "—"} outlineGradient={outlineGradients[4]} />
        <MetricTile
          label="COD on deliveries · 30 days"
          value={s ? money(s.last30d.deliveredCodCents) : "—"}
          hint="Declared amount — settlement is reported by Finance"
          outlineGradient={outlineGradients[5]}
        />
        <MetricTile label="Returns started · 30 days" value={s?.last30d.returnsStarted ?? "—"} outlineGradient={outlineGradients[6]} />
        <MetricTile
          label={`Delivery success · ${days} days`}
          value={t ? (t.successPct === null ? "—" : `${t.successPct}%`) : "—"}
          hint="Delivered ÷ (delivered + failed attempts)"
          accent={t && t.successPct !== null ? GROUP_COLOUR.good : undefined}
          outlineGradient={outlineGradients[7]}
        />
      </div>

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-[2fr_1fr]">
        <Card
          title="COD on delivered shipments"
          description={`Declared COD on the parcels delivered each day · ${t ? money(t.totals.deliveredCodCents) : "—"} over ${days} days.`}
        >
          {t ? (
            <DailyArea
              title="COD on delivered shipments"
              money
              height={200}
              data={t.days}
              series={[{ key: "deliveredCodCents", label: "COD delivered", colour: SERIES.delivered }]}
            />
          ) : (
            <ChartSkeleton height={200} />
          )}
        </Card>
        <Card title="Pickups">
          <dl className="space-y-2 text-[13px]">
            <div className="flex justify-between">
              <dt className="text-muted-foreground">Awaiting NatEx</dt>
              <dd className="font-mono">{pickups.data?.requested ?? "—"}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-muted-foreground">Scheduled with a rider</dt>
              <dd className="font-mono">{pickups.data?.scheduled ?? "—"}</dd>
            </div>
            <div className="flex justify-between">
              <dt className="text-muted-foreground">Cancelled</dt>
              <dd className="font-mono">{pickups.data?.cancelled ?? "—"}</dd>
            </div>
          </dl>
          <div className="mt-4 flex flex-wrap gap-2">
            <Button asChild variant="outline" size="sm">
              <Link href="/merchant/pickups">Manage pickups</Link>
            </Button>
            <Button asChild variant="ghost" size="sm">
              <Link href="/merchant/book?mode=csv">
                <Upload aria-hidden />
                Upload CSV
              </Link>
            </Button>
          </div>
        </Card>
      </div>

      <Card title="Shipments by status" actions={s ? <span className="font-mono text-[12px] text-muted-foreground">{s.total} all time</span> : null}>
        {s && s.total === 0 ? (
          <p className="text-[13px] text-muted-foreground">
            Nothing booked yet. Book a single parcel or upload a CSV under Book parcels.
          </p>
        ) : (
          <ul className="grid grid-cols-1 gap-x-6 gap-y-2 sm:grid-cols-2 xl:grid-cols-4">
            {BOARD_ORDER.filter((st) => (byStatus.get(st as never) ?? 0) > 0).map((st) => (
              <li key={st}>
                <Link
                  href={`/merchant/parcels?status=${st}`}
                  className="flex items-center justify-between rounded-md px-2 py-1.5 outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                >
                  <StatusPill status={st} />
                  <span className="font-mono text-[13px]">{byStatus.get(st as never)}</span>
                </Link>
              </li>
            ))}
          </ul>
        )}
        {s ? (
          <p className="mt-4 text-[11px] text-muted-foreground">As of {dateTime(s.generatedAt)}</p>
        ) : null}
      </Card>
    </Page>
  );
}

function ChartSkeleton({ height = 220 }: { height?: number }) {
  return <div className="animate-pulse rounded-md bg-muted" style={{ height }} aria-hidden />;
}
