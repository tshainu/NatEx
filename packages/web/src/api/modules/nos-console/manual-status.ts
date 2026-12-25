import { PARCEL_STATUSES, type ParcelStatus } from "../parcels/state-machine";
import { listParcels, getParcelByAwb, transitionParcel, type TransitionResult } from "../parcels/service";
import { recordDelivery, type RecordDeliveryResult } from "../delivery/service";
import type { Principal } from "../../shared/auth";
import { errors } from "../../shared/errors";

export const MANUAL_STATUS_OPTIONS = PARCEL_STATUSES;

export interface ManualStatusListInput {
  page: number;
  pageSize: number;
  search?: string;
}

export async function listManualStatusParcels(input: ManualStatusListInput, actor: Principal) {
  const statuses = PARCEL_STATUSES.filter((status) => status !== "Delivered") as ParcelStatus[];
  return listParcels(
    {
      page: input.page,
      pageSize: Math.min(input.pageSize, 100),
      status: statuses,
      search: input.search,
    },
    actor,
  );
}

export interface ManualStatusChangeInput {
  awbOrId: string;
  to: ParcelStatus;
  reason: string;
  codCollected: boolean;
  codCollectedCents?: number;
  freightCollectedCents?: number;
  freightPaymentMethod?: "cash" | "bank_transfer" | "qr" | "card";
  freightExternalReference?: string;
  receivedByName?: string;
  receiverPhone?: string;
  receiverNicLast4?: string;
  clientId?: string;
}

export async function changeManualStatus(
  input: ManualStatusChangeInput,
  actor: Principal,
): Promise<(TransitionResult | RecordDeliveryResult) & { manualFromStatus: ParcelStatus }> {
  if (input.reason.trim().length < 10) {
    errors.badRequest("A manual status change reason is required (at least 10 characters).");
  }
  const parcel = (await getParcelByAwb(input.awbOrId));
  if (!parcel) errors.notFound(`Parcel ${input.awbOrId}`);
  if (parcel!.status === "Delivered") {
    errors.conflict(`${parcel!.awb} is already Delivered; terminal parcel history cannot be rewritten.`);
  }

  if (input.to === "Delivered") {
    const receivedByName = input.receivedByName?.trim() || parcel!.consigneeName;
    const receiverPhone = input.receiverPhone?.trim() || parcel!.consigneePhone;
    const codCollectedCents = input.codCollected
      ? (input.codCollectedCents ?? parcel!.codAmountCents)
      : 0;
    if (input.codCollected && codCollectedCents !== parcel!.codAmountCents) {
      errors.badRequest("COD collected must equal the parcel COD amount exactly.", {
        owedCents: parcel!.codAmountCents,
        collectedCents: codCollectedCents,
      });
    }
    const delivered = await recordDelivery(
      {
        awb: parcel!.awb,
        receivedByName,
        receiverPhone,
        receiverNicLast4: input.receiverNicLast4 ?? "0000",
        method: "signature",
        signatureData: `Manual Status Change: ${input.reason.trim()}`,
        codCollectedCents,
        freightCollectedCents: input.freightCollectedCents ?? 0,
        freightPaymentMethod: input.freightPaymentMethod ?? null,
        freightExternalReference: input.freightExternalReference ?? null,
        notes: `Manual Status Change by NOS Console: ${input.reason.trim()}`,
        clientId: input.clientId ?? null,
        manualConsole: true,
      },
      actor,
    );
    return { ...delivered, manualFromStatus: parcel!.status as ParcelStatus };
  }

  const moved = await transitionParcel(
    {
      awbOrId: parcel!.awb,
      to: input.to,
      notes: `Manual Status Change by NOS Console: ${input.reason.trim()}`,
      clientId: input.clientId ?? null,
    },
    actor,
  );
  return { ...moved, manualFromStatus: parcel!.status as ParcelStatus };
}
