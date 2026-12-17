import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { CheckCircle2 } from "lucide-react";
import { useAuth } from "@/components/auth-provider";
import { apiMessage, client, orpc } from "@/lib/api";
import { chargeableWeightGrams, DEFAULT_BOOKING_WEIGHT_LIMIT_GRAMS, kgToGrams, kilogramsLabel, rupeesToCents } from "@/lib/csv";
import { FIELD_TO_HEADER } from "@/lib/bulk-csv";
import { money } from "@/lib/format";
import { Page, Card, ErrorNote } from "@/components/natex/page";
import { TabStrip, useTabParam } from "@/components/natex/tab-strip";
import { Button } from "@/components/ui/button";
import { Field, Input } from "@/components/ui/input";
import { AddressFields } from "@/components/natex/address-fields";
import { MerchantAddressLabel } from "@/components/natex/merchant-address-label";
import { addressPartsFromLegacy, EMPTY_ADDRESS, formatAddress, isCompleteAddress, type AddressParts } from "@/lib/address";
import { useInvalidateParcels, useMerchantProfile, bulkChunk } from "@/queries/merchant";
import { BulkUpload } from "./book-csv";

/**
 * /merchant/book (§10 M3: merchant booking and bulk upload).
 *
 * Both paths go through `parcels.bulkCreate` — a single booking is a one-row
 * batch — so the merchant sees exactly one set of validation rules, the
 * server's `bulkRowSchema`, whether they type a parcel or upload 2 000. The
 * pickup address is the merchant's address on file; a merchant cannot book a
 * parcel from somewhere else.
 */

type Mode = "single" | "csv";
const MODES = ["single", "csv"] as const;

export default function MerchantBook() {
  const [mode, setMode] = useTabParam<Mode>("mode", MODES, "single");
  const profile = useMerchantProfile();
  const merchant = profile.data;
  const suspended = merchant && merchant.status !== "active";

  return (
    <Page
      title="Book parcels"
      description={
        merchant
          ? `Parcels are collected from your address on file: ${merchant.address}.`
          : "Book one parcel, or upload a CSV for many."
      }
    >
      {suspended ? (
        <ErrorNote>
          This account is {merchant!.status}. NatEx will refuse new bookings until operations
          reactivates it.
        </ErrorNote>
      ) : null}
      <TabStrip
        label="Booking method"
        value={mode}
        onChange={setMode}
        tabs={[
          { id: "single", label: "Single parcel" },
          { id: "csv", label: "Bulk CSV upload" },
        ]}
      />
      <div id={`panel-${mode}`} role="tabpanel" aria-labelledby={`tab-${mode}`}>
        {mode === "single" ? (
          <SingleBooking
            codEnabled={merchant?.codEnabled ?? true}
            sender={merchant ? { name: merchant.name, address: merchant.address, phone: merchant.contactPhone } : null}
          />
        ) : (
          <BulkUpload codEnabled={merchant?.codEnabled ?? true} />
        )}
      </div>
    </Page>
  );
}

interface Form {
  orderRef: string;
  awb: string;
  consigneeName: string;
  consigneePhone: string;
  destAddress: AddressParts;
  weightKg: string;
  lengthCm: string;
  widthCm: string;
  heightCm: string;
  cod: string;
  codIncludesDeliveryCharge: boolean;
  declared: string;
  additional: string;
  additionalReason: string;
}
const EMPTY: Form = {
  orderRef: "",
  awb: "",
  consigneeName: "",
  consigneePhone: "",
  destAddress: { ...EMPTY_ADDRESS },
  weightKg: "",
  lengthCm: "",
  widthCm: "",
  heightCm: "",
  cod: "",
  codIncludesDeliveryCharge: false,
  declared: "",
  additional: "",
  additionalReason: "",
};

const HEADER_TO_FORM: Record<string, keyof Form> = {
  order_ref: "orderRef",
  consignee_name: "consigneeName",
  consignee_phone: "consigneePhone",
  delivery_address: "destAddress",
  tracking_number: "awb",
  awb: "awb",
  weight_kg: "weightKg",
  length_cm: "lengthCm",
  width_cm: "widthCm",
  height_cm: "heightCm",
  cod_rs: "cod",
  declared_value_rs: "declared",
  additional_charge_rs: "additional",
  additional_charge_reason: "additionalReason",
};

function SingleBooking({
  codEnabled,
  sender,
}: {
  codEnabled: boolean;
  sender: { name: string; address: string; phone: string } | null;
}) {
  const merchantId = useAuth().session!.user.merchantId;
  const invalidate = useInvalidateParcels();
  const [form, setForm] = React.useState<Form>(EMPTY);
  const [fieldErrors, setFieldErrors] = React.useState<Partial<Record<keyof Form, string>>>({});
  const [error, setError] = React.useState<string | null>(null);
  const [pending, setPending] = React.useState(false);
  const [booked, setBooked] = React.useState<{
    awb: string;
    cod: number;
    consigneeName: string;
    consigneePhone: string;
    destAddress: string;
  } | null>(null);
  const [checkedAwb, setCheckedAwb] = React.useState("");
  const bookingLimits = useQuery({
    ...orpc.settings.bookingLimits.queryOptions(),
    staleTime: 0,
    refetchInterval: 30_000,
  });
  const maxWeightGrams = bookingLimits.data?.maxChargeableWeightGrams ?? DEFAULT_BOOKING_WEIGHT_LIMIT_GRAMS;
  React.useEffect(() => {
    const timer = setTimeout(() => setCheckedAwb(form.awb.trim().toUpperCase()), 400);
    return () => clearTimeout(timer);
  }, [form.awb]);
  const awbCheck = useQuery({
    queryKey: ["merchant-awb-availability", merchantId, checkedAwb],
    queryFn: () => client.awbBatches.check({ awb: checkedAwb }),
    enabled: /^NX\d{10}$/.test(checkedAwb),
    staleTime: 0,
  });
  // One key per intent: a retry after a network failure replays, it does not
  // book a second parcel. Any edit to the form is a new intent.
  const keyRef = React.useRef<string | null>(null);

  const set = (k: keyof Form) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    keyRef.current = null;
    setForm((f) => ({ ...f, [k]: e.target.value }));
    setFieldErrors((fe) => ({ ...fe, [k]: undefined }));
  };
  const setAddress = (destAddress: AddressParts) => {
    keyRef.current = null;
    setForm((f) => ({ ...f, destAddress }));
    setFieldErrors((fe) => ({ ...fe, destAddress: undefined }));
  };

  const weight = kgToGrams(form.weightKg, maxWeightGrams);
  const cod = rupeesToCents(form.cod);
  const declared = rupeesToCents(form.declared);
  // Merchant addresses may be stored either in the current structured format
  // or as older free-text addresses. Use the shared legacy parser so pricing
  // still runs for valid older merchant addresses.
  const originDistrict = addressPartsFromLegacy(sender?.address ?? "").district;
  const quoteWeight = "grams" in weight ? weight.grams : 1;
  const quoteDimensions = {
    lengthCm: Number.isFinite(Number(form.lengthCm)) && Number(form.lengthCm) > 0 ? Number(form.lengthCm) : null,
    widthCm: Number.isFinite(Number(form.widthCm)) && Number(form.widthCm) > 0 ? Number(form.widthCm) : null,
    heightCm: Number.isFinite(Number(form.heightCm)) && Number(form.heightCm) > 0 ? Number(form.heightCm) : null,
  };
  const deliveryQuote = useQuery({
    ...orpc.rateCards.merchantQuote.queryOptions({
      input: {
        band: originDistrict && form.destAddress.district && originDistrict === form.destAddress.district ? "local" : "outstation",
        weightGrams: quoteWeight,
        ...quoteDimensions,
        requested: [],
      },
    }),
    enabled: Boolean(originDistrict && form.destAddress.district && "grams" in weight),
    staleTime: 30_000,
    retry: false,
  });
  const quoteReady = Boolean(originDistrict && form.destAddress.district && "grams" in weight);

  const submit = async () => {
    setError(null);
    const local: Partial<Record<keyof Form, string>> = {};
    if ("error" in weight) local.weightKg = weight.error;
    if ("error" in cod) local.cod = cod.error;
    if ("error" in declared) local.declared = declared.error;
    const additional = rupeesToCents(form.additional);
    if ("error" in additional) local.additional = additional.error;
    else if (additional.cents > 0 && form.additionalReason.trim().length < 3) {
      local.additionalReason = "Add a reason when an additional charge is entered.";
    }
    const dimensions: Record<"lengthCm" | "widthCm" | "heightCm", number | null> = {
      lengthCm: null,
      widthCm: null,
      heightCm: null,
    };
    for (const k of ["lengthCm", "widthCm", "heightCm"] as const) {
      if (!form[k].trim()) continue;
      const parsed = Number(form[k].trim());
      if (!/^\d+$/.test(form[k].trim()) || parsed < 1 || parsed > 500) local[k] = "Use whole centimetres from 1 to 500.";
      else dimensions[k] = parsed;
    }
    if ("grams" in weight && !Object.keys(local).some((key) => ["lengthCm", "widthCm", "heightCm"].includes(key))) {
      const chargeable = chargeableWeightGrams(weight.grams, dimensions.lengthCm, dimensions.widthCm, dimensions.heightCm);
      if (chargeable > maxWeightGrams) {
        local.weightKg = `Chargeable weight including parcel size cannot exceed ${kilogramsLabel(maxWeightGrams)} kg.`;
      }
    }
    if (Object.keys(local).length) {
      setFieldErrors(local);
      return;
    }
    if (!merchantId) {
      setError("This login is not linked to a merchant account.");
      return;
    }
    if (!/^NX\d{10}$/.test(form.awb.trim().toUpperCase())) {
      setFieldErrors((fe) => ({ ...fe, awb: "Enter a valid tracking number from your sticker." }));
      return;
    }
    if (checkedAwb !== form.awb.trim().toUpperCase()) {
      setFieldErrors((fe) => ({ ...fe, awb: "Wait for the sticker check to finish." }));
      return;
    }
    if (awbCheck.isError) {
      setError("The sticker could not be checked. No booking was created. Check your connection or contact NatEx support.");
      return;
    }
    if (!awbCheck.data?.valid) {
      setFieldErrors((fe) => ({ ...fe, awb: awbCheck.data?.reason ?? "Wait for the sticker check to finish." }));
      return;
    }
    if (!isCompleteAddress(form.destAddress)) {
      setFieldErrors((fe) => ({ ...fe, destAddress: "Enter line 1, district and province." }));
      return;
    }
    keyRef.current ??= crypto.randomUUID();
    setPending(true);
    try {
      const report = await bulkChunk(
        {
          merchantId,
          dryRun: false,
          rows: [
            {
              line: 1,
              awb: form.awb.trim().toUpperCase(),
              orderRef: form.orderRef.trim() || null,
              consigneeName: form.consigneeName,
              consigneePhone: form.consigneePhone,
              destAddress: formatAddress(form.destAddress),
              weightGrams: (weight as { grams: number }).grams,
              lengthCm: form.lengthCm.trim() ? Number(form.lengthCm) : null,
              widthCm: form.widthCm.trim() ? Number(form.widthCm) : null,
              heightCm: form.heightCm.trim() ? Number(form.heightCm) : null,
              codAmountCents: (cod as { cents: number }).cents,
              codIncludesDeliveryCharge: form.codIncludesDeliveryCharge,
              declaredValueCents: (declared as { cents: number }).cents,
              additionalAmountCents: (additional as { cents: number }).cents,
              additionalAmountReason: form.additionalReason.trim() || null,
            },
          ],
        },
        keyRef.current,
      );
      const ok = report.accepted[0];
      if (ok?.awb) {
        setBooked({
          awb: ok.awb,
          cod: ok.codAmountCents,
          consigneeName: form.consigneeName,
          consigneePhone: form.consigneePhone,
          destAddress: formatAddress(form.destAddress),
        });
        setForm(EMPTY);
        keyRef.current = null;
        void invalidate();
      } else {
        const fe: Partial<Record<keyof Form, string>> = {};
        const general: string[] = [];
        for (const e of report.rejected[0]?.errors ?? []) {
          const k = HEADER_TO_FORM[FIELD_TO_HEADER[e.field] ?? ""];
          if (k) fe[k] = e.message;
          else general.push(e.message);
        }
        setFieldErrors(fe);
        setError(general.length ? general.join(" · ") : "Fix the highlighted fields.");
        keyRef.current = null;
      }
    } catch (err) {
      setError(apiMessage(err, "The parcel could not be booked. Try again — a retry will not book it twice."));
    } finally {
      setPending(false);
    }
  };

  return (
    <div className="mt-5 max-w-4xl space-y-5">
      {booked ? (
        <Card className="border-status-good/40 bg-status-good/8">
          <div className="flex items-start gap-3">
            <CheckCircle2 className="mt-0.5 size-5 shrink-0 text-status-good" aria-hidden />
            <div>
              {/* <output> is an implicit polite live region (role "status"). */}
              <output className="block" aria-atomic="true">
                <span className="block text-[14px] font-semibold">Parcel booked</span>
                <span className="mt-1 block font-mono text-[16px] font-medium" data-testid="booked-awb">
                  {booked.awb}
                </span>
                <span className="mt-1 block text-[13px] text-muted-foreground">
                  {booked.cod > 0 ? `COD to collect: ${money(booked.cod)}. ` : "Prepaid. "}
                  Add it to a pickup request so a rider collects it.
                </span>
              </output>
              <div className="mt-3 flex gap-2">
                <MerchantAddressLabel
                  awb={booked.awb}
                  fromName={sender?.name ?? "Merchant"}
                  fromAddress={sender?.address ?? ""}
                  fromPhone={sender?.phone}
                  toName={booked.consigneeName}
                  toAddress={booked.destAddress}
                  toPhone={booked.consigneePhone}
                  disabled={!sender?.address}
                />
                <Button asChild size="sm" variant="outline">
                  <Link href="/merchant/pickups">Request pickup</Link>
                </Button>
                <Button size="sm" variant="ghost" onClick={() => setBooked(null)}>
                  Dismiss
                </Button>
              </div>
            </div>
          </div>
        </Card>
      ) : null}

      <form
        className="grid gap-5 lg:grid-cols-2"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <Card title="Consignee" className="border-2 border-brand/35">
          <div className="space-y-4">
            <div className="rounded-md border-2 border-brand/45 p-3">
              <Field
                label="Tracking number (preprinted sticker)"
                hint={awbCheck.data?.reason ?? (awbCheck.isFetching ? "Checking allocated sticker…" : "Type the tracking number printed on the sticker allocated to your merchant account.")}
                error={fieldErrors.awb ?? (awbCheck.data && !awbCheck.data.valid ? awbCheck.data.reason : null)}
              >
                <Input value={form.awb} onChange={set("awb")} placeholder="NX1234567890" autoCapitalize="characters" className="font-mono" required />
              </Field>
            </div>
            <Field label="Consignee name" error={fieldErrors.consigneeName}>
              <Input value={form.consigneeName} onChange={set("consigneeName")} required autoComplete="off" />
            </Field>
            <Field label="Consignee phone" hint="Sri Lankan mobile, e.g. 0771234567" error={fieldErrors.consigneePhone}>
              <Input
                value={form.consigneePhone}
                onChange={set("consigneePhone")}
                inputMode="tel"
                className="font-mono"
                required
              />
            </Field>
            <AddressFields title="Delivery address" value={form.destAddress} onChange={setAddress} />
            <Field label="Your order reference" hint="Optional — shown on reports" error={fieldErrors.orderRef}>
              <Input value={form.orderRef} onChange={set("orderRef")} className="font-mono" />
            </Field>
          </div>
        </Card>

        <div className="space-y-5">
          <Card title="Delivery charge" className="border-2 border-brand/50 bg-brand/5">
            <div className="rounded-xl border-2 border-brand/35 bg-background px-4 py-4" aria-live="polite">
              <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                <span className="text-[14px] font-semibold text-foreground">Calculated delivery charge</span>
                <span className="font-mono text-2xl font-bold text-brand">
                  {deliveryQuote.isFetching ? "Calculating…" : deliveryQuote.data ? money(deliveryQuote.data.totalCents) : "—"}
                </span>
              </div>
              <p className="mt-1 text-[12px] text-muted-foreground">
                {deliveryQuote.error
                  ? apiMessage(deliveryQuote.error, "Rate unavailable for this merchant or address.")
                  : !quoteReady
                    ? "Enter a valid weight and destination district to calculate the rate."
                    : deliveryQuote.data
                      ? `${originDistrict === form.destAddress.district ? "Local" : "Outstation"} rate · based on weight and parcel dimensions`
                      : "Calculating the applicable merchant rate…"}
              </p>
            </div>
          </Card>
          <Card title="Parcel" className="border-2 border-status-good/40">
            <div className="space-y-4">
              <p className="whitespace-nowrap text-[12px] text-muted-foreground">Maximum chargeable weight: {kilogramsLabel(maxWeightGrams)} kg (greater of actual or volumetric weight).</p>
              <div className="grid grid-cols-4 gap-3">
                <Field label="Weight (kg)" error={fieldErrors.weightKg}>
                  <Input value={form.weightKg} onChange={set("weightKg")} inputMode="decimal" className="font-mono" required />
                </Field>
                <Field label="L (cm)" error={fieldErrors.lengthCm}>
                  <Input value={form.lengthCm} onChange={set("lengthCm")} inputMode="numeric" className="font-mono" />
                </Field>
                <Field label="W (cm)" error={fieldErrors.widthCm}>
                  <Input value={form.widthCm} onChange={set("widthCm")} inputMode="numeric" className="font-mono" />
                </Field>
                <Field label="H (cm)" error={fieldErrors.heightCm}>
                  <Input value={form.heightCm} onChange={set("heightCm")} inputMode="numeric" className="font-mono" />
                </Field>
              </div>
              <div className="grid grid-cols-2 gap-3">
                <Field
                  label="COD to collect (Rs.)"
                  hint={
                    !codEnabled
                      ? "Your account is prepaid only"
                      : "cents" in cod && cod.cents > 0
                        ? money(cod.cents)
                        : "Leave blank for prepaid"
                  }
                  error={fieldErrors.cod}
                >
                  <Input
                    value={form.cod}
                    onChange={set("cod")}
                    inputMode="decimal"
                    className="font-mono"
                    disabled={!codEnabled}
                  />
                </Field>
                <Field label="Declared value (Rs.)" error={fieldErrors.declared}>
                  <Input value={form.declared} onChange={set("declared")} inputMode="decimal" className="font-mono" />
                </Field>
                {codEnabled ? (
                  <label className="col-span-2 flex items-start gap-2 rounded-md border border-input bg-card p-3 text-[13px]">
                    <input
                      type="checkbox"
                      checked={form.codIncludesDeliveryCharge}
                      disabled={!(("cents" in cod) && cod.cents > 0)}
                      onChange={(e) => {
                        keyRef.current = null;
                        setForm((f) => ({ ...f, codIncludesDeliveryCharge: e.target.checked }));
                      }}
                      className="mt-0.5 size-4 accent-brand"
                    />
                    <span>
                      <span className="block font-medium">Delivery charge included in COD amount</span>
                      <span className="block text-[12px] text-muted-foreground">{("cents" in cod) && cod.cents > 0 ? "The recipient pays the delivery charge as part of the COD total." : "Enter a positive COD amount to enable this option."}</span>
                    </span>
                  </label>
                ) : null}
                <Field label="Additional charge (Rs.)" error={fieldErrors.additional}>
                  <Input value={form.additional} onChange={set("additional")} inputMode="decimal" className="font-mono" />
                </Field>
                <Field label="Additional charge reason" error={fieldErrors.additionalReason}>
                  <Input value={form.additionalReason} onChange={set("additionalReason")} placeholder="Optional handling reason" />
                </Field>
              </div>
            </div>
          </Card>
          {error ? <ErrorNote>{error}</ErrorNote> : null}
          <div className="flex items-center gap-3">
            <Button type="submit" size="lg" pending={pending}>
              Book parcel
            </Button>
            <Button
              type="button"
              variant="ghost"
              disabled={pending}
              onClick={() => {
                setForm(EMPTY);
                setFieldErrors({});
                setError(null);
                keyRef.current = null;
              }}
            >
              Clear
            </Button>
          </div>
        </div>
      </form>
    </div>
  );
}
