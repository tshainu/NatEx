import { z } from "zod";
import { nosConsoleProc, mutate } from "../middleware/pipeline";
import { PARCEL_STATUSES, type ParcelStatus } from "../modules/parcels/state-machine";
import * as manualStatus from "../modules/nos-console/manual-status";

const statusEnum = z.enum(PARCEL_STATUSES as unknown as [string, ...string[]]);

export const listManualStatus = nosConsoleProc
  .input(z.object({
    page: z.number().int().min(1).default(1),
    pageSize: z.number().int().min(1).max(100).default(50),
    search: z.string().trim().max(80).optional(),
  }))
  .handler(({ input, context }) => manualStatus.listManualStatusParcels(input, context.principal));

export const changeManualStatus = nosConsoleProc
  .input(z.object({
    awbOrId: z.string().trim().min(3).max(80),
    to: statusEnum,
    reason: z.string().trim().min(10).max(500),
    codCollected: z.boolean().default(false),
    codCollectedCents: z.number().int().min(0).optional(),
    freightCollectedCents: z.number().int().min(0).optional(),
    freightPaymentMethod: z.enum(["cash", "bank_transfer", "qr", "card"]).optional(),
    freightExternalReference: z.string().trim().max(120).optional(),
    receivedByName: z.string().trim().min(2).max(160).optional(),
    receiverPhone: z.string().trim().min(9).max(20).optional(),
    receiverNicLast4: z.string().regex(/^\d{4}$/).optional(),
    clientId: z.string().trim().max(64).optional(),
  }))
  .handler(({ input, context }) => mutate(
    context,
    input,
    {
      route: "nosConsole.changeManualStatus",
      entity: "parcels_parcel",
      entityId: (result) => (result as { parcel: { id: string } }).parcel.id,
      action: "parcel.manual_status_change",
      auditAfter: (result) => {
        const out = result as { parcel: { awb: string; status: string }; manualFromStatus: string; event?: { toStatus: string }; codCollectedCents?: number; podId?: string };
        return {
          manualConsole: true,
          awb: out.parcel.awb,
          fromStatus: out.manualFromStatus,
          toStatus: out.event?.toStatus ?? out.parcel.status,
          codCollectedCents: out.codCollectedCents ?? 0,
          podId: out.podId ?? null,
          reason: input.reason,
        };
      },
    },
    () => manualStatus.changeManualStatus({ ...input, to: input.to as ParcelStatus }, context.principal),
  ));

export const nosConsole = { listManualStatus, changeManualStatus };
