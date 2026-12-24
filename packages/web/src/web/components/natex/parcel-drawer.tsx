import * as React from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Printer } from "lucide-react";
import { orpc, client, apiMessage, apiDetails } from "@/lib/api";
import {
  coords,
  date,
  dateTime,
  grams,
  humanise,
  money,
} from "@/lib/format";
import { Drawer } from "@/components/ui/drawer";
import { Button } from "@/components/ui/button";
import { Field, Input, Textarea } from "@/components/ui/input";
import { ConfirmDialog, Dialog } from "@/components/ui/dialog";
import { StatusPill } from "./status-pill";
import { Timeline } from "./timeline";
import { KeyValue, KeyValueGrid, ErrorNote } from "./page";
import { statusColour } from "@/lib/status";
import { ulid } from "@/lib/ulid";
import { AddressFields } from "./address-fields";
import { EMPTY_ADDRESS, addressPartsFromLegacy, formatAddress, type AddressParts } from "@/lib/address";
import { renderAddressLabel } from "@/pages/ops/address-label-print";
import { closeCounterReceiptWindow, openCounterReceiptWindow, printCounterReceiptWindow, type ReceiptPrintWindow } from "@/pages/ops/counter-print";
import { useAuth } from "@/components/auth-provider";

interface EditForm {
  weightKg: string;
  lengthCm: string;
  widthCm: string;
  heightCm: string;
  description: string;
  declaredValue: string;
  codAmount: string;
  additionalAmount: string;
  additionalAmountReason: string;
  originAddress: AddressParts;
  consigneeName: string;
  consigneePhone: string;
  destAddress: AddressParts;
}

const EMPTY_EDIT: EditForm = {
  weightKg: "",
  lengthCm: "",
  widthCm: "",
  heightCm: "",
  description: "",
  declaredValue: "",
  codAmount: "",
  additionalAmount: "",
  additionalAmountReason: "",
  originAddress: { ...EMPTY_ADDRESS },
  consigneeName: "",
  consigneePhone: "",
  destAddress: { ...EMPTY_ADDRESS },
};

/**
 * Parcel detail drawer — 480px, over a dimmed board (design.md). Shows the
 * parcel, its append-only timeline, and only the transitions the *server* says
 * this caller may command (`commandable` from parcels.get); the UI never holds
 * its own copy of the transition table.
 */
export function ParcelDrawer({
  awb,
  onOpenChange,
}: {
  awb: string | null;
  onOpenChange: (open: boolean) => void;
}) {
  const { role } = useAuth();
  const queryClient = useQueryClient();
  const [notes, setNotes] = React.useState("");
  const [pendingTo, setPendingTo] = React.useState<string | null>(null);
  const [failure, setFailure] = React.useState<string | null>(null);

  const detail = useQuery({
    ...orpc.parcels.get.queryOptions({ input: { awbOrId: awb ?? "" } }),
    enabled: Boolean(awb),
  });
  const merchantOptions = useQuery({
    ...orpc.merchants.options.queryOptions(),
    enabled: Boolean(detail.data?.parcel.merchantId),
    staleTime: 5 * 60_000,
  });

  const transition = useMutation({
    mutationFn: (to: string) =>
      client.parcels.transition({
        awbOrId: awb!,
        to,
        notes: notes.trim() || null,
        // A client-minted id makes a retried command idempotent (§7).
        clientId: ulid(),
      }),
    onSuccess: () => {
      setNotes("");
      setFailure(null);
      setPendingTo(null);
      void queryClient.invalidateQueries();
    },
    onError: (error) => {
      // An illegal transition is stated in plain language, naming the current
      // state and the legal options — never a raw 422 (design.md).
      const details = apiDetails(error);
      const legal = Array.isArray(details.legalNext)
        ? (details.legalNext as string[]).map(humanise).join(", ")
        : null;
      setFailure(
        [apiMessage(error, "That change was refused."), legal ? `Legal next: ${legal}.` : null]
          .filter(Boolean)
          .join(" "),
      );
      setPendingTo(null);
    },
  });

  const parcel = detail.data?.parcel;
  const timeline = detail.data?.timeline ?? [];
  const commandable = detail.data?.commandable ?? [];
  const merchant = merchantOptions.data?.find((item) => item.id === parcel?.merchantId);
  const originDistrict = parcel ? addressPartsFromLegacy(parcel.originAddress).district : "";
  const destinationDistrict = parcel ? addressPartsFromLegacy(parcel.destAddress).district : "";
  const labelQuote = useQuery({
    ...orpc.rateCards.quoteForMerchant.queryOptions({
      input: {
        merchantId: parcel?.merchantId ?? "_",
        band: originDistrict && destinationDistrict && originDistrict === destinationDistrict ? "local" : "outstation",
        weightGrams: parcel?.weightGrams ?? 1,
        lengthCm: parcel?.lengthCm ?? null,
        widthCm: parcel?.widthCm ?? null,
        heightCm: parcel?.heightCm ?? null,
        requested: [],
      },
    }),
    enabled: Boolean(parcel?.merchantId && originDistrict && destinationDistrict),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const liveDeliveryChargeCents = labelQuote.data?.totalCents ?? null;
  const canReprintLabel = Boolean(parcel && ["Booked", "PickedUp", "AtOriginHub"].includes(parcel.status));
  const [editOpen, setEditOpen] = React.useState(false);
  const [editForm, setEditForm] = React.useState<EditForm>(EMPTY_EDIT);

  const editWeightGrams = Math.round(Number(editForm.weightKg) * 1000);
  const editLengthCm = Number(editForm.lengthCm);
  const editWidthCm = Number(editForm.widthCm);
  const editHeightCm = Number(editForm.heightCm);
  const editOriginDistrict = editForm.originAddress.district;
  const editDestinationDistrict = editForm.destAddress.district;
  const editRateQuote = useQuery({
    ...(role === "merchant"
      ? orpc.rateCards.merchantQuote.queryOptions({
          input: {
            band: editOriginDistrict && editDestinationDistrict && editOriginDistrict === editDestinationDistrict ? "local" : "outstation",
            weightGrams: Number.isSafeInteger(editWeightGrams) && editWeightGrams > 0 ? editWeightGrams : 1,
            lengthCm: Number.isFinite(editLengthCm) && editLengthCm > 0 ? editLengthCm : null,
            widthCm: Number.isFinite(editWidthCm) && editWidthCm > 0 ? editWidthCm : null,
            heightCm: Number.isFinite(editHeightCm) && editHeightCm > 0 ? editHeightCm : null,
            requested: [],
          },
        })
      : orpc.rateCards.quoteForMerchant.queryOptions({
          input: {
            merchantId: parcel?.merchantId ?? "_",
            band: editOriginDistrict && editDestinationDistrict && editOriginDistrict === editDestinationDistrict ? "local" : "outstation",
            weightGrams: Number.isSafeInteger(editWeightGrams) && editWeightGrams > 0 ? editWeightGrams : 1,
            lengthCm: Number.isFinite(editLengthCm) && editLengthCm > 0 ? editLengthCm : null,
            widthCm: Number.isFinite(editWidthCm) && editWidthCm > 0 ? editWidthCm : null,
            heightCm: Number.isFinite(editHeightCm) && editHeightCm > 0 ? editHeightCm : null,
            requested: [],
          },
        })),
    enabled: editOpen && Boolean((role === "merchant" || parcel?.merchantId) && editOriginDistrict && editDestinationDistrict && editWeightGrams > 0),
    staleTime: 30_000,
    retry: false,
  });
  const editRateBand = editOriginDistrict && editDestinationDistrict && editOriginDistrict === editDestinationDistrict ? "Local" : "Outstation";

  React.useEffect(() => {
    if (!parcel) return;
    setEditForm({
      weightKg: (parcel.weightGrams / 1000).toFixed(3).replace(/0+$/, "").replace(/\.$/, ""),
      lengthCm: parcel.lengthCm == null ? "" : String(parcel.lengthCm),
      widthCm: parcel.widthCm == null ? "" : String(parcel.widthCm),
      heightCm: parcel.heightCm == null ? "" : String(parcel.heightCm),
      description: parcel.description ?? "",
      declaredValue: ((parcel.declaredValueCents ?? 0) / 100).toFixed(2),
      codAmount: (parcel.codAmountCents / 100).toFixed(2),
      additionalAmount: ((parcel.additionalAmountCents ?? 0) / 100).toFixed(2),
      additionalAmountReason: parcel.additionalAmountReason ?? "",
      originAddress: addressPartsFromLegacy(parcel.originAddress),
      consigneeName: parcel.consigneeName,
      consigneePhone: parcel.consigneePhone,
      destAddress: addressPartsFromLegacy(parcel.destAddress),
    });
  }, [parcel]);

  const saveEdit = useMutation({
    mutationFn: () => {
      if (!parcel) throw new Error("Load a parcel before saving.");
      return client.parcels.editAtOriginHub({
        awbOrId: parcel.awb,
        weightGrams: Math.round(Number(editForm.weightKg) * 1000),
        lengthCm: editForm.lengthCm ? Number(editForm.lengthCm) : null,
        widthCm: editForm.widthCm ? Number(editForm.widthCm) : null,
        heightCm: editForm.heightCm ? Number(editForm.heightCm) : null,
        description: editForm.description.trim() || null,
        declaredValueCents: Math.round(Number(editForm.declaredValue) * 100),
        codAmountCents: Math.round(Number(editForm.codAmount) * 100),
        additionalAmountCents: Math.round(Number(editForm.additionalAmount) * 100),
        additionalAmountReason: editForm.additionalAmountReason.trim() || null,
        originAddress: formatAddress(editForm.originAddress),
        originLat: parcel.originLat ?? null,
        originLng: parcel.originLng ?? null,
        consigneeName: editForm.consigneeName.trim(),
        consigneePhone: editForm.consigneePhone.trim(),
        destAddress: formatAddress(editForm.destAddress),
        destLat: parcel.destLat ?? null,
        destLng: parcel.destLng ?? null,
        destZoneId: parcel.destZoneId ?? null,
      });
    },
    onSuccess: () => {
      setEditOpen(false);
      void queryClient.invalidateQueries();
    },
  });

  const editValid = Boolean(
    parcel &&
    (parcel.status === "Booked" || parcel.status === "AtOriginHub") &&
    Number.isFinite(Number(editForm.weightKg)) &&
    Number(editForm.weightKg) > 0 &&
    Number.isFinite(Number(editForm.declaredValue)) &&
    Number(editForm.declaredValue) >= 0 &&
    Number.isFinite(Number(editForm.codAmount)) &&
    Number(editForm.codAmount) >= 0 &&
    Number.isFinite(Number(editForm.additionalAmount)) &&
    Number(editForm.additionalAmount) >= 0 &&
    (Number(editForm.additionalAmount) === 0 || editForm.additionalAmountReason.trim().length >= 3) &&
    formatAddress(editForm.originAddress).trim().length >= 4 &&
    editForm.consigneeName.trim().length >= 2 &&
    editForm.consigneePhone.trim().length >= 9 &&
    formatAddress(editForm.destAddress).trim().length >= 4,
  );

  const reprintAddressLabel = () => {
    if (!parcel || !canReprintLabel) return;
    const deliveryChargeCents = parcel.deliveryChargeIncludedCents ?? labelQuote.data?.totalCents ?? null;
    const codCents = parcel.codAmountCents ?? 0;
    const popup = openCounterReceiptWindow((url, target, features) =>
      window.open(url, target, features) as ReceiptPrintWindow | null,
    );
    const printed = printCounterReceiptWindow(
      popup,
      renderAddressLabel({
        awb: parcel.awb,
        recipientName: parcel.consigneeName,
        recipientPhone: parcel.consigneePhone,
        recipientAddress: parcel.destAddress,
        senderName: merchant?.name ?? "NatEx merchant",
        senderAddress: parcel.originAddress,
        weightGrams: parcel.weightGrams,
        codStatus: codCents > 0 ? "Yes" : "No — prepaid",
        codAmountCents: codCents,
        deliveryCharge: deliveryChargeCents === null ? "As per rate card" : money(Math.max(0, deliveryChargeCents - (parcel.additionalAmountCents ?? 0))),
        additionalAmountCents: parcel.additionalAmountCents ?? 0,
        additionalAmountReason: parcel.additionalAmountReason,
        totalCollectCents: codCents + (deliveryChargeCents ?? 0) + (parcel.additionalAmountCents ?? 0),
        advancedPaidCents: 0,
        description: parcel.description,
      }),
      () => setFailure("The address label could not be loaded. The parcel was not changed; retry printing the label."),
    );
    if (!printed) closeCounterReceiptWindow(popup);
  };

  return (
    <>
      <Drawer
        open={Boolean(awb)}
        onOpenChange={(open) => {
          if (!open) {
            setNotes("");
            setFailure(null);
            transition.reset();
          }
          onOpenChange(open);
        }}
        title={<span className="font-mono">{awb ?? ""}</span>}
        subtitle={
          parcel ? `${parcel.consigneeName} · booked ${date(parcel.createdAt)}` : "Loading…"
        }
        footer={
          detail.data ? (
            <div className="flex flex-wrap items-center gap-2">
              {canReprintLabel ? (
                <Button size="sm" variant="outline" onClick={reprintAddressLabel}>
                  <Printer aria-hidden /> Reprint address label
                </Button>
              ) : null}
              <CommandBar
                commandable={detail.data.commandable}
                legalNext={detail.data.legalNext}
                status={parcel!.status}
                readOnlyReason={detail.data.readOnlyReason}
                canEditAtOriginHub={detail.data.canEditAtOriginHub === true}
                onEdit={() => { saveEdit.reset(); setEditOpen(true); }}
                pendingTo={transition.isPending ? pendingTo : null}
                onCommand={(to) => setPendingTo(to)}
              />
            </div>
          ) : null
        }
      >
        {detail.isLoading ? (
          <div className="space-y-3">
            {Array.from({ length: 6 }).map((_, i) => (
              <div key={i} className="h-4 rounded bg-muted-foreground/15" aria-hidden />
            ))}
          </div>
        ) : detail.error ? (
          <ErrorNote>{apiMessage(detail.error, "This parcel could not be loaded.")}</ErrorNote>
        ) : parcel ? (
          <div className="space-y-6">
            <div
              className="flex items-center gap-3 rounded-lg border px-3.5 py-3"
              style={{
                borderColor: `color-mix(in srgb, ${statusColour(parcel.status)} 35%, transparent)`,
                backgroundColor: `color-mix(in srgb, ${statusColour(parcel.status)} 8%, transparent)`,
              }}
            >
              <StatusPill status={parcel.status} size="lg" />
              <span className="text-[12px] text-muted-foreground">
                since {dateTime(parcel.updatedAt)}
              </span>
            </div>

            {failure ? <ErrorNote>{failure}</ErrorNote> : null}

            <section>
              <h3 className="label-xs mb-3 text-muted-foreground">Consignment</h3>
              <KeyValueGrid>
                <KeyValue label="Weight">{grams(parcel.weightGrams)}</KeyValue>
                <KeyValue label="Dimensions">
                  {parcel.lengthCm && parcel.widthCm && parcel.heightCm
                    ? `${parcel.lengthCm} × ${parcel.widthCm} × ${parcel.heightCm} cm`
                    : "—"}
                </KeyValue>
                <KeyValue label="Declared value" mono>
                  {money(parcel.declaredValueCents)}
                </KeyValue>
                <KeyValue label="COD to collect" mono>
                  {money(parcel.codAmountCents)}
                </KeyValue>
                <KeyValue label="Delivery charge" mono>
                  <span className="space-y-0.5">
                    <span className="block">
                      {parcel.codIncludesDeliveryCharge && parcel.deliveryChargeIncludedCents != null
                        ? money(parcel.deliveryChargeIncludedCents)
                        : labelQuote.isFetching
                          ? "Calculating…"
                          : liveDeliveryChargeCents != null
                            ? money(liveDeliveryChargeCents)
                            : "Unavailable"}
                    </span>
                    <span className="block text-[11px] font-normal text-muted-foreground">
                      Collected: {parcel.codIncludesDeliveryCharge ? "Yes" : "No"}
                    </span>
                  </span>
                </KeyValue>
                <KeyValue label="Delivery attempts" mono>
                  {parcel.deliveryAttempts}
                </KeyValue>
                <KeyValue label="COD locked">
                  {parcel.codLockedAt ? dateTime(parcel.codLockedAt) : "Not locked"}
                </KeyValue>
              </KeyValueGrid>
            </section>

            <section>
              <h3 className="label-xs mb-3 text-muted-foreground">Pickup</h3>
              <KeyValueGrid columns={1}>
                <KeyValue label="Origin address">{parcel.originAddress}</KeyValue>
                <KeyValue label="Origin coordinates" mono>
                  {coords(parcel.originLat, parcel.originLng)}
                </KeyValue>
              </KeyValueGrid>
            </section>

            <section>
              <h3 className="label-xs mb-3 text-muted-foreground">Consignee</h3>
              <KeyValueGrid columns={1}>
                <KeyValue label="Name">{parcel.consigneeName}</KeyValue>
                <KeyValue label="Phone" mono>
                  {parcel.consigneePhone}
                </KeyValue>
                <KeyValue label="Destination address">{parcel.destAddress}</KeyValue>
                <KeyValue label="Destination coordinates" mono>
                  {coords(parcel.destLat, parcel.destLng)}
                </KeyValue>
                <KeyValue label="Destination zone" mono>
                  {parcel.destZoneId ?? "Unassigned"}
                </KeyValue>
              </KeyValueGrid>
            </section>

            <section>
              <div className="mb-3 flex items-baseline justify-between">
                <h3 className="label-xs text-muted-foreground">Custody timeline</h3>
                <span className="text-[11px] text-muted-foreground">
                  append-only · {timeline.length} events
                </span>
              </div>
              <Timeline events={timeline} />
            </section>

            {commandable.length > 0 ? (
              <Field label="Note for the next change" hint="Written onto the custody event.">
                <Textarea
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Optional — e.g. reason for hold"
                  maxLength={500}
                />
              </Field>
            ) : null}
          </div>
        ) : null}
      </Drawer>

      <Dialog
        open={editOpen}
        onOpenChange={(open) => {
          if (!open && !saveEdit.isPending) {
            saveEdit.reset();
            setEditOpen(false);
          }
        }}
        title={
          <span className="flex items-center gap-2">
            <span className="inline-flex size-2 rounded-full bg-brand" aria-hidden />
            Edit parcel
          </span>
        }
        description={
          <span>
            Update <span className="font-mono text-foreground">{parcel?.awb}</span> before bagging locks the shipment.
          </span>
        }
        className="w-[980px] max-w-[96vw] overflow-hidden"
        footer={
          <div className="flex flex-col-reverse items-stretch justify-between gap-3 sm:flex-row sm:items-center">
            <p className="text-[12px] text-muted-foreground">Changes are audited. Tracking number and status stay unchanged.</p>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setEditOpen(false)} disabled={saveEdit.isPending}>Cancel</Button>
              <Button pending={saveEdit.isPending} disabled={!editValid} onClick={() => saveEdit.mutate()}>
                Save changes
              </Button>
            </div>
          </div>
        }
      >
        <div className="space-y-6">
          <div className="grid gap-4 lg:grid-cols-[1fr_280px]">
            <div className="rounded-2xl border border-border bg-muted/25 p-5">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div>
                  <p className="label-xs text-muted-foreground">Parcel identity</p>
                  <p className="mt-1 font-mono text-xl font-semibold tracking-wide">{parcel?.awb}</p>
                  <p className="mt-1 text-[12px] text-muted-foreground">Changes are permitted only before the parcel is bagged.</p>
                </div>
                {parcel ? <StatusPill status={parcel.status} size="lg" /> : null}
              </div>
            </div>
            <div className="rounded-2xl border border-brand/25 bg-brand/5 p-5">
              <div className="flex items-center justify-between gap-2">
                <p className="label-xs text-brand">Estimated delivery rate</p>
                <span className="rounded-full border border-brand/20 bg-background px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-muted-foreground">{editRateBand}</span>
              </div>
              <p className="mt-2 font-mono text-2xl font-semibold">
                {editRateQuote.isFetching ? "Calculating…" : editRateQuote.data ? money(editRateQuote.data.totalCents) : "—"}
              </p>
              <p className="mt-1 text-[11px] text-muted-foreground">
                {editRateQuote.error ? "Rate unavailable for this address or merchant." : "Updates as weight, size, or destination changes."}
              </p>
            </div>
          </div>

          {saveEdit.error ? <ErrorNote>{apiMessage(saveEdit.error, "The parcel could not be updated.")}</ErrorNote> : null}

          <section className="rounded-2xl border border-border p-5">
            <div className="mb-4 flex items-end justify-between gap-3">
              <div><h3 className="text-sm font-semibold">Parcel details</h3><p className="mt-1 text-[12px] text-muted-foreground">Update the shipment inputs used by the rate card.</p></div>
              <span className="text-[11px] text-muted-foreground">Required fields marked by validation</span>
            </div>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Field label="Weight (kg)" className="sm:col-span-2 lg:col-span-1"><Input value={editForm.weightKg} onChange={(event) => setEditForm((prev) => ({ ...prev, weightKg: event.target.value }))} inputMode="decimal" /></Field>
              <Field label="Length (cm)"><Input value={editForm.lengthCm} onChange={(event) => setEditForm((prev) => ({ ...prev, lengthCm: event.target.value }))} inputMode="numeric" /></Field>
              <Field label="Width (cm)"><Input value={editForm.widthCm} onChange={(event) => setEditForm((prev) => ({ ...prev, widthCm: event.target.value }))} inputMode="numeric" /></Field>
              <Field label="Height (cm)"><Input value={editForm.heightCm} onChange={(event) => setEditForm((prev) => ({ ...prev, heightCm: event.target.value }))} inputMode="numeric" /></Field>
              <Field label="Declared value (Rs.)"><Input value={editForm.declaredValue} onChange={(event) => setEditForm((prev) => ({ ...prev, declaredValue: event.target.value }))} inputMode="decimal" /></Field>
              <Field label="COD (Rs.)"><Input value={editForm.codAmount} onChange={(event) => setEditForm((prev) => ({ ...prev, codAmount: event.target.value }))} inputMode="decimal" /></Field>
              <Field label="Additional amount (Rs.)"><Input value={editForm.additionalAmount} onChange={(event) => setEditForm((prev) => ({ ...prev, additionalAmount: event.target.value }))} inputMode="decimal" /></Field>
              <Field label="Additional amount reason" hint="Required when the amount is positive."><Input value={editForm.additionalAmountReason} onChange={(event) => setEditForm((prev) => ({ ...prev, additionalAmountReason: event.target.value }))} /></Field>
              <Field label="Description" className="sm:col-span-2 lg:col-span-4"><Input value={editForm.description} onChange={(event) => setEditForm((prev) => ({ ...prev, description: event.target.value }))} /></Field>
            </div>
          </section>

          <div className="grid gap-6 lg:grid-cols-2">
            <section className="rounded-2xl border border-border p-5">
              <div className="mb-4"><h3 className="text-sm font-semibold">Pickup address</h3><p className="mt-1 text-[12px] text-muted-foreground">Used to determine the origin district and rate band.</p></div>
              <AddressFields title="" value={editForm.originAddress} onChange={(originAddress) => setEditForm((prev) => ({ ...prev, originAddress }))} />
            </section>
            <section className="rounded-2xl border border-border p-5">
              <div className="mb-4"><h3 className="text-sm font-semibold">Recipient</h3><p className="mt-1 text-[12px] text-muted-foreground">The destination district drives the final delivery rate.</p></div>
              <div className="grid gap-3 sm:grid-cols-2">
                <Field label="Consignee name"><Input value={editForm.consigneeName} onChange={(event) => setEditForm((prev) => ({ ...prev, consigneeName: event.target.value }))} /></Field>
                <Field label="Consignee phone"><Input value={editForm.consigneePhone} onChange={(event) => setEditForm((prev) => ({ ...prev, consigneePhone: event.target.value }))} inputMode="tel" /></Field>
              </div>
              <div className="mt-4"><AddressFields title="Delivery address" value={editForm.destAddress} onChange={(destAddress) => setEditForm((prev) => ({ ...prev, destAddress }))} /></div>
            </section>
          </div>
        </div>
      </Dialog>

      <ConfirmDialog
        open={Boolean(pendingTo)}
        onOpenChange={(open) => {
          if (!open) setPendingTo(null);
        }}
        title={`Move to ${pendingTo ? humanise(pendingTo) : ""}`}
        objectName={awb ?? ""}
        destructive={pendingTo === "Cancelled" || pendingTo === "Lost" || pendingTo === "Damaged"}
        confirmLabel={`Record ${pendingTo ? humanise(pendingTo) : ""}`}
        pending={transition.isPending}
        body={
          <>
            This appends a custody event and cannot be undone — a correction is a new
            event, never an edit.
            {notes.trim() ? (
              <span className="mt-2 block rounded bg-muted px-2 py-1">{notes.trim()}</span>
            ) : null}
          </>
        }
        onConfirm={() => {
          if (pendingTo) transition.mutate(pendingTo);
        }}
      />

    </>
  );
}

function CommandBar({
  commandable,
  legalNext,
  status,
  readOnlyReason,
  canEditAtOriginHub,
  onEdit,
  pendingTo,
  onCommand,
}: {
  commandable: readonly string[];
  legalNext: readonly string[];
  status: string;
  readOnlyReason: string | null;
  canEditAtOriginHub: boolean;
  onEdit: () => void;
  pendingTo: string | null;
  onCommand: (to: string) => void;
}) {
  // Destination-hub receipt is recorded through the inbound-bag workflow;
  // keep the server transition available but do not expose a direct drawer action.
  const visibleCommandable = commandable.filter((to) => to !== "Bagged" && to !== "AtDestHub");

  if (readOnlyReason) {
    return <p className="text-[12px] text-muted-foreground">{readOnlyReason}</p>;
  }
  if (visibleCommandable.length === 0) {
    const deferred = legalNext.filter((s) => !visibleCommandable.includes(s) && s !== "Bagged");
    return (
      <div className="flex flex-wrap items-center gap-2">
        {canEditAtOriginHub ? (
          <Button
            size="sm"
            variant="outline"
            className="border-sky-500 bg-sky-50 text-sky-700 hover:bg-sky-100 dark:border-sky-400 dark:bg-sky-950/30 dark:text-sky-200 dark:hover:bg-sky-950/50"
            onClick={onEdit}
          >
            Edit parcel
          </Button>
        ) : null}
        <p className="text-[12px] text-muted-foreground">
          Nothing for you to do here. This parcel is {humanise(status)}
          {deferred.length > 0
            ? ` — the next step (${deferred.map(humanise).join(", ")}) belongs to another role, or is made by its own workflow (proof of delivery at the door, a sealed bag on a departing trip).`
            : " and has reached a terminal state."}
        </p>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      {canEditAtOriginHub ? (
        <Button
          size="sm"
          variant="outline"
          className="border-sky-500 bg-sky-50 text-sky-700 hover:bg-sky-100 dark:border-sky-400 dark:bg-sky-950/30 dark:text-sky-200 dark:hover:bg-sky-950/50"
          onClick={onEdit}
        >
          Edit parcel
        </Button>
      ) : null}
      {visibleCommandable.map((to) => (
        <Button
          key={to}
          size="sm"
          variant={
            to === "Cancelled" || to === "Lost" || to === "Damaged" ? "destructive" : "default"
          }
          pending={pendingTo === to}
          onClick={() => onCommand(to)}
        >
          {humanise(to)}
        </Button>
      ))}
    </div>
  );
}
