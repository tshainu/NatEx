import { and, eq, gte } from "drizzle-orm";
import { db } from "../../database";
import { smsPlatformBalance, smsPlatformLedger } from "../../database/schema/sms-platform";
import { prefixedId } from "../../shared/ulid";
import { errorChain } from "../../shared/errors";

/** Reserve one or more credits for an SMS that is about to contact a recipient. */
export async function reserveSmsCredits(amount: number, actorId: string | null, reason: string) {
  if (!Number.isInteger(amount) || amount < 1) throw new Error("SMS credit amount must be a positive integer.");
  return db.transaction(async (tx) => {
    try {
      await tx.insert(smsPlatformBalance).values({ id: "main", balance: 2000 });
    } catch (error) {
      if (!/duplicate entry|duplicate key|unique constraint failed/i.test(errorChain(error))) throw error;
    }
    const [current] = await tx.select().from(smsPlatformBalance).where(eq(smsPlatformBalance.id, "main"));
    if (!current || current.balance < amount) throw new Error(`SMS balance is ${current?.balance ?? 0}; ${amount} SMS are required.`);
    const remaining = current.balance - amount;
    const result = await tx.update(smsPlatformBalance)
      .set({ balance: remaining, updatedAt: new Date(), updatedById: actorId })
      .where(and(eq(smsPlatformBalance.id, "main"), gte(smsPlatformBalance.balance, amount)));
    const affected = Array.isArray(result) ? result.length : Number(result?.affectedRows ?? result?.rowsAffected ?? 0);
    if (affected === 0) throw new Error("SMS balance changed; please retry.");
    await tx.insert(smsPlatformLedger).values({ id: prefixedId("smsled"), delta: -amount, balanceAfter: remaining, reason, actorId });
    return remaining;
  });
}

/** Refund a credit when the provider did not accept the message. */
export async function refundSmsCredits(amount: number, actorId: string | null, reason: string) {
  if (!Number.isInteger(amount) || amount < 1) return;
  return db.transaction(async (tx) => {
    try {
      await tx.insert(smsPlatformBalance).values({ id: "main", balance: 2000 });
    } catch (error) {
      if (!/duplicate entry|duplicate key|unique constraint failed/i.test(errorChain(error))) throw error;
    }
    const [current] = await tx.select().from(smsPlatformBalance).where(eq(smsPlatformBalance.id, "main"));
    const balance = (current?.balance ?? 0) + amount;
    await tx.update(smsPlatformBalance).set({ balance, updatedAt: new Date(), updatedById: actorId }).where(eq(smsPlatformBalance.id, "main"));
    await tx.insert(smsPlatformLedger).values({ id: prefixedId("smsled"), delta: amount, balanceAfter: balance, reason, actorId });
    return balance;
  });
}
