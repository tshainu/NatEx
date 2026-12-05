import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { KeyRound, LifeBuoy, ShieldCheck, Truck } from "lucide-react";
import { apiMessage, client, orpc } from "@/lib/api";
import { coords, date, humanise } from "@/lib/format";
import { useAuth } from "@/components/auth-provider";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, Input, Textarea } from "@/components/ui/input";
import { Select } from "@/components/ui/select";
import { Page, Card, KeyValue, KeyValueGrid, ErrorNote, SuccessNote } from "@/components/natex/page";
import { TabStrip, useTabParam } from "@/components/natex/tab-strip";
import { Skeleton } from "@/components/ui/skeleton";
import { useIntentMutation } from "@/lib/mutation";
import { useOpenDispute } from "@/queries/disputes";
import { DisputeList } from "../disputes/shared";

const TABS = ["profile", "tracking", "bank", "rider", "password", "complaints", "support"] as const;
type Tab = (typeof TABS)[number];

export default function MerchantAccount() {
  const user = useAuth().session!.user;
  const [tab, setTab] = useTabParam<Tab>("tab", TABS, "profile");
  const merchants = useQuery(orpc.merchants.list.queryOptions({ input: { page: 1, pageSize: 5 } }));
  const merchant = merchants.data?.rows[0];
  const error = merchants.error ? apiMessage(merchants.error, "Your account could not be loaded.") : null;

  return (
    <Page title="Account" description="Manage your NatEx merchant account and service requests." actions={merchant ? <Badge variant={merchant.status === "active" ? "good" : "warn"}>{merchant.status === "active" ? "Active" : "Suspended"}</Badge> : null}>
      {error ? <ErrorNote>{error}</ErrorNote> : null}
      <TabStrip label="Merchant account sections" value={tab} onChange={setTab} tabs={[
        { id: "profile", label: "Profile" }, { id: "tracking", label: "Tracking numbers" },
        { id: "bank", label: "Bank details" }, { id: "rider", label: "Pickup rider" },
        { id: "password", label: "Change password" }, { id: "complaints", label: "Complaints" }, { id: "support", label: "Support chat" },
      ]} />
      {tab === "profile" ? <ProfileTab merchant={merchant} user={user} loading={merchants.isLoading} /> : null}
      {tab === "tracking" ? <TrackingTab /> : null}
      {tab === "bank" ? <BankTab merchantId={merchant?.id ?? null} /> : null}
      {tab === "rider" ? <RiderTab merchant={merchant} /> : null}
      {tab === "password" ? <PasswordTab /> : null}
      {tab === "complaints" ? <ComplaintsTab /> : null}
      {tab === "support" ? <SupportTab /> : null}
    </Page>
  );
}

function ProfileTab({ merchant, user, loading }: { merchant: any; user: any; loading: boolean }) {
  return <div id="panel-profile" role="tabpanel" className="mt-5 space-y-5"><Card title="Account details">
    {loading ? <div className="flex flex-col gap-3"><Skeleton className="h-4 w-1/3" /><Skeleton className="h-4 w-1/2" /><Skeleton className="h-4 w-1/4" /></div> : merchant ? <KeyValueGrid columns={3}>
      <KeyValue label="Merchant name">{merchant.name}</KeyValue><KeyValue label="VAT number" mono>{merchant.vatNo || "—"}</KeyValue><KeyValue label="On file since" mono>{date(merchant.createdAt)}</KeyValue>
      <KeyValue label="Contact">{merchant.contactName}</KeyValue><KeyValue label="Contact phone" mono>{merchant.contactPhone}</KeyValue><KeyValue label="Signed-in user">{user.name}</KeyValue>
      <KeyValue label="Pickup address" className="col-span-2">{merchant.address}</KeyValue><KeyValue label="Geocode" mono>{coords(merchant.lat, merchant.lng)}</KeyValue>
      <KeyValue label="Cash on delivery"><Badge variant={merchant.codEnabled ? "good" : "muted"}>{merchant.codEnabled ? "Enabled" : "Prepaid only"}</Badge></KeyValue><KeyValue label="Proof of delivery">{humanise(merchant.podPolicy)}</KeyValue><KeyValue label="Rate card" mono>{merchant.rateCardId ?? "Not assigned"}</KeyValue>
    </KeyValueGrid> : <p className="text-[13px] text-muted-foreground">This login is not linked to a merchant record.</p>}
  </Card><Card title="How your account works" className="max-w-3xl"><div className="flex flex-col gap-3 text-[13px] leading-relaxed text-muted-foreground"><p><b className="text-foreground">Booking.</b> Book parcels and upload CSVs from Book parcels; pickups use the address on file.</p><p><b className="text-foreground">Account changes.</b> Bank payout changes remain controlled by NatEx Finance. Use Support chat to request a review.</p></div></Card></div>;
}

function TrackingTab() {
  const q = useQuery(orpc.awbBatches.merchantAllocations.queryOptions());
  return <div id="panel-tracking" role="tabpanel" className="mt-5"><Card title="Allocated tracking numbers" description="Ranges assigned to this merchant. Used and retired numbers are shown for reconciliation.">
    {q.error ? <ErrorNote>{apiMessage(q.error, "Tracking allocations could not be loaded.")}</ErrorNote> : q.isLoading ? <Skeleton className="h-24 w-full" /> : q.data?.length ? <div className="overflow-x-auto"><table className="w-full text-left text-[13px]"><thead><tr className="border-b text-muted-foreground"><th className="p-2">Batch</th><th className="p-2">Range</th><th className="p-2">Allocated</th><th className="p-2">Used</th><th className="p-2">Remaining</th><th className="p-2">Status</th></tr></thead><tbody>{q.data.map((b) => <tr key={b.id} className="border-b"><td className="p-2 font-mono">{b.batchCode}</td><td className="p-2 font-mono">{b.awbStart} – {b.awbEnd}</td><td className="p-2">{b.labelCount}</td><td className="p-2">{b.usedCount + b.retiredCount}</td><td className="p-2">{b.unusedCount}</td><td className="p-2"><Badge variant={b.status === "depleted" ? "muted" : "good"}>{humanise(b.status)}</Badge></td></tr>)}</tbody></table></div> : <p className="text-[13px] text-muted-foreground">No tracking number batches have been allocated yet.</p>}
  </Card></div>;
}

function BankTab({ merchantId }: { merchantId: string | null }) {
  const q = useQuery(orpc.finance.payoutDetails.queryOptions({ input: { merchantId: merchantId ?? undefined } }));
  const p = q.data;
  return <div id="panel-bank" role="tabpanel" className="mt-5"><Card title="Bank details" description="These details are read-only in the merchant portal. NatEx Finance must verify any change before a payout account is updated.">
    {q.error ? <ErrorNote>{apiMessage(q.error, "Bank details could not be loaded.")}</ErrorNote> : q.isLoading ? <Skeleton className="h-24 w-full" /> : p ? <KeyValueGrid columns={2}><KeyValue label="Beneficiary">{p.beneficiaryName}</KeyValue><KeyValue label="Bank">{p.bankName}</KeyValue><KeyValue label="Branch">{p.branchName}</KeyValue><KeyValue label="Account number" mono>{p.accountNumber.length > 4 ? `••••${p.accountNumber.slice(-4)}` : "••••"}</KeyValue><KeyValue label="Verification">{p.verified ? <Badge variant="good">Verified</Badge> : <Badge variant="warn">Pending verification</Badge>}</KeyValue></KeyValueGrid> : <p className="text-[13px] text-muted-foreground">No payout bank details are on file. Contact NatEx Finance through Support chat.</p>}
  </Card></div>;
}

function RiderTab({ merchant }: { merchant: any }) {
  const riders = useQuery(orpc.merchants.pickupRiders.queryOptions());
  const [value, setValue] = React.useState(merchant?.pickupRiderId ?? "");
  React.useEffect(() => setValue(merchant?.pickupRiderId ?? ""), [merchant?.pickupRiderId]);
  const mutation = useIntentMutation((input: { pickupRiderId: string | null }, o) => client.merchants.setPickupRider(input, o), { onSuccess: () => undefined }, "The pickup rider could not be updated.");
  return <div id="panel-rider" role="tabpanel" className="mt-5"><Card title="Default pickup rider" description="Only active riders assigned to your merchant's owning branch are available."><div className="max-w-xl space-y-4"><Field label="Rider"><Select value={value} onChange={(e) => setValue(e.target.value)} disabled={riders.isLoading}><option value="">No default rider</option>{(riders.data ?? []).map((r) => <option key={r.id} value={r.id}>{r.name}{r.phone ? ` — ${r.phone}` : ""}</option>)}</Select></Field><Button disabled={mutation.isPending || !merchant} onClick={() => mutation.mutate({ pickupRiderId: value || null })}><Truck aria-hidden />{mutation.isPending ? "Saving…" : "Save default rider"}</Button>{mutation.error ? <ErrorNote>{apiMessage(mutation.error, "The pickup rider could not be updated.")}</ErrorNote> : null}{mutation.data ? <SuccessNote>Default pickup rider updated.</SuccessNote> : null}</div></Card></div>;
}

function PasswordTab() {
  const [current, setCurrent] = React.useState(""); const [next, setNext] = React.useState(""); const [confirm, setConfirm] = React.useState("");
  const mutation = useIntentMutation((input: { currentPassword: string; newPassword: string }, o) => client.identity.changePassword(input, o), { onSuccess: () => { setCurrent(""); setNext(""); setConfirm(""); } }, "Password could not be changed.");
  const invalid = next.length < 8 || next !== confirm;
  return <div id="panel-password" role="tabpanel" className="mt-5"><Card title="Change password" description="Use at least 8 characters. Your current password is required."><div className="max-w-xl space-y-4"><Field label="Current password"><Input type="password" autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} /></Field><Field label="New password" hint="At least 8 characters"><Input type="password" autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} /></Field><Field label="Confirm new password"><Input type="password" autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} /></Field>{next && confirm && next !== confirm ? <ErrorNote>Passwords do not match.</ErrorNote> : null}<Button disabled={!current || invalid || mutation.isPending} onClick={() => mutation.mutate({ currentPassword: current, newPassword: next })}><KeyRound aria-hidden />{mutation.isPending ? "Updating…" : "Change password"}</Button>{mutation.error ? <ErrorNote>{apiMessage(mutation.error, "Password could not be changed.")}</ErrorNote> : null}{mutation.data ? <SuccessNote>Password changed successfully.</SuccessNote> : null}</div></Card></div>;
}

function ComplaintsTab() { return <div id="panel-complaints" role="tabpanel" className="mt-5"><DisputeList mode="merchant" view="all" /></div>; }

function SupportTab() {
  const [subject, setSubject] = React.useState(""); const [message, setMessage] = React.useState("");
  const ticket = useOpenDispute({ onSuccess: () => { setSubject(""); setMessage(""); }, onError: () => undefined });
  const submit = () => ticket.mutate({ type: "other", claimAmountCents: 0, description: `Support ticket: ${subject.trim()}\n\n${message.trim()}` });
  return <div id="panel-support" role="tabpanel" className="mt-5"><Card title="Fault ticket chat" description="Send a clear issue report to NatEx support. Your ticket is saved in Complaints for follow-up."><div className="max-w-2xl space-y-4"><Field label="Subject"><Input value={subject} onChange={(e) => setSubject(e.target.value)} placeholder="e.g. Pickup not received" /></Field><Field label="Message"><Textarea rows={6} value={message} onChange={(e) => setMessage(e.target.value)} placeholder="Describe the problem, date, tracking number and the outcome you need." /></Field><Button disabled={!subject.trim() || message.trim().length < 10 || ticket.isPending} onClick={submit}><LifeBuoy aria-hidden />{ticket.isPending ? "Submitting…" : "Submit fault ticket"}</Button>{ticket.error ? <ErrorNote>{apiMessage(ticket.error, "The fault ticket could not be submitted.")}</ErrorNote> : null}{ticket.data ? <SuccessNote>Your fault ticket has been recorded. NatEx support will follow up in Complaints.</SuccessNote> : <p className="text-[12px] text-muted-foreground"><ShieldCheck className="mr-1 inline size-3" />Do not include passwords, full bank account numbers or other secrets.</p>}</div></Card></div>;
}
