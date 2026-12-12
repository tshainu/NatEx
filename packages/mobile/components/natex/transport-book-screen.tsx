import React from "react";
import { Linking, Modal, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { router } from "expo-router";
import { Button } from "./button";
import { Card, Empty, Panel } from "./card";
import { AddressFields, DISTRICTS_BY_PROVINCE, EMPTY_ADDRESS, formatAddress, isCompleteAddress, type AddressParts } from "./address-fields";
import { BarcodeScanner } from "./barcode-scanner";
import { Input } from "./input";
import { Screen, ScreenHeader } from "./screen";
import { Body, Label, Small, Title } from "./text";
import { apiMessage, client, orpc } from "../../lib/api";
import { parseRupeesToCents } from "../../lib/format";
import { parseKilograms } from "../../lib/weight";
import { useColors } from "../../hooks/use-colors";
import { Space } from "../../constants/theme";

type Form = { merchantId: string; initialStatus: "Booked" | "AtOriginHub"; awb: string; weightKg: string; lengthCm: string; widthCm: string; heightCm: string; declaredValue: string; codAmount: string; additionalAmount: string; additionalReason: string; codIncludesDeliveryCharge: boolean; localDelivery: boolean; localRiderId: string; originAddress: AddressParts; consigneeName: string; consigneePhone: string; destAddress: AddressParts };
const EMPTY: Form = { merchantId: "", initialStatus: "Booked", awb: "", weightKg: "1", lengthCm: "", widthCm: "", heightCm: "", declaredValue: "0", codAmount: "0", additionalAmount: "0", additionalReason: "", codIncludesDeliveryCharge: false, localDelivery: false, localRiderId: "", originAddress: { ...EMPTY_ADDRESS }, consigneeName: "", consigneePhone: "", destAddress: { ...EMPTY_ADDRESS } };
const CARD_BORDER_COLORS = ["#F97316", "#06B6D4", "#8B5CF6", "#10B981", "#E11D48", "#EAB308"];

function cardBorder(index: number) {
  return { borderColor: CARD_BORDER_COLORS[index % CARD_BORDER_COLORS.length], borderWidth: 1.5 };
}

function merchantAddress(address: string): AddressParts {
  const lower = address.toLowerCase();
  const entry = Object.entries(DISTRICTS_BY_PROVINCE).find(([, districts]) => districts.some((district) => lower.includes(district.toLowerCase())));
  const district = entry?.[1].find((item) => lower.includes(item.toLowerCase())) ?? "";
  const province = entry?.[0] ?? "";
  return { ...EMPTY_ADDRESS, line1: address, district: district as AddressParts["district"], province: province as AddressParts["province"] };
}

export default function OpsBookNative() {
  const colors = useColors();
  const queryClient = useQueryClient();
  const [form, setForm] = React.useState<Form>(EMPTY);
  const [error, setError] = React.useState<string | null>(null);
  const [successAwb, setSuccessAwb] = React.useState<string | null>(null);
  const [merchantPicker, setMerchantPicker] = React.useState(false);
  const [merchantSearch, setMerchantSearch] = React.useState("");
  const [scanning, setScanning] = React.useState(false);
  const [checkedAwb, setCheckedAwb] = React.useState({ merchantId: "", awb: "" });
  const merchants = useQuery(orpc.merchants.options.queryOptions({}));
  const riders = useQuery({ ...orpc.identity.listRiders.queryOptions(), enabled: form.localDelivery });
  const selectedMerchant = merchants.data?.find((item) => item.id === form.merchantId);
  const visibleMerchants = React.useMemo(() => {
    const query = merchantSearch.trim().toLowerCase();
    if (!query) return merchants.data ?? [];
    return (merchants.data ?? []).filter((merchant) => `${merchant.name} ${merchant.address ?? ""}`.toLowerCase().includes(query));
  }, [merchantSearch, merchants.data]);
  const set = <K extends keyof Form>(key: K) => (value: Form[K]) => { setError(null); setForm((current) => ({ ...current, [key]: value })); };
  const closeMerchantPicker = () => { setMerchantPicker(false); setMerchantSearch(""); };
  const setMerchant = (merchantId: string) => {
    const merchant = merchants.data?.find((item) => item.id === merchantId);
    setForm((current) => ({ ...current, merchantId, originAddress: merchant?.address ? merchantAddress(merchant.address) : { ...EMPTY_ADDRESS } }));
    closeMerchantPicker(); setError(null);
  };
  React.useEffect(() => { const timer = setTimeout(() => setCheckedAwb({ merchantId: form.merchantId, awb: form.awb.trim().toUpperCase() }), 300); return () => clearTimeout(timer); }, [form.awb, form.merchantId]);
  const enteredAwb = form.awb.trim().toUpperCase();
  const awbFormatValid = /^NX\d{10}$/.test(enteredAwb);
  const awbCheck = useQuery({ queryKey: ["native-book-awb", checkedAwb.merchantId, checkedAwb.awb], queryFn: () => client.awbBatches.checkForMerchantBooking(checkedAwb), enabled: checkedAwb.merchantId === form.merchantId && checkedAwb.awb === enteredAwb && Boolean(form.merchantId) && awbFormatValid, retry: false, staleTime: 0 });
  const awbError = enteredAwb && !awbFormatValid ? "Enter a valid 12-character NX tracking number." : awbCheck.data && !awbCheck.data.valid ? awbCheck.data.reason : awbCheck.isError ? apiMessage(awbCheck.error, "Tracking validation is temporarily unavailable. Try again.") : null;
  const originDistrict = form.originAddress.district;
  const band = originDistrict && form.destAddress.district && originDistrict === form.destAddress.district ? "local" : "outstation";
  const quote = useQuery({ ...orpc.rateCards.quoteForMerchant.queryOptions({ input: { merchantId: form.merchantId, band, weightGrams: parseKilograms(form.weightKg) ?? 0, lengthCm: form.lengthCm ? Number(form.lengthCm) : null, widthCm: form.widthCm ? Number(form.widthCm) : null, heightCm: form.heightCm ? Number(form.heightCm) : null, requested: [] } }), enabled: Boolean(form.merchantId && band && (parseKilograms(form.weightKg) ?? 0) > 0 && form.destAddress.district), retry: false });
  const create = useMutation({ mutationFn: async () => { const result = await client.parcels.create({ merchantId: form.merchantId, initialStatus: form.initialStatus, awb: enteredAwb, weightGrams: parseKilograms(form.weightKg) ?? 0, lengthCm: form.lengthCm ? Number(form.lengthCm) : null, widthCm: form.widthCm ? Number(form.widthCm) : null, heightCm: form.heightCm ? Number(form.heightCm) : null, declaredValueCents: parseRupeesToCents(form.declaredValue) ?? 0, codAmountCents: parseRupeesToCents(form.codAmount) ?? 0, additionalAmountCents: parseRupeesToCents(form.additionalAmount) ?? 0, additionalAmountReason: form.additionalReason.trim() || null, codIncludesDeliveryCharge: form.codIncludesDeliveryCharge, originAddress: formatAddress(form.originAddress), consigneeName: form.consigneeName.trim(), consigneePhone: form.consigneePhone.trim(), destAddress: formatAddress(form.destAddress), destLat: null, destLng: null, destZoneId: null }); if (form.localDelivery) await client.riderOperations.localDeliveryBook({ riderId: form.localRiderId, awbs: [result.parcel.awb] }); return result; }, onSuccess: (result) => { setSuccessAwb(result.parcel.awb); setForm({ ...EMPTY, merchantId: form.merchantId }); void queryClient.invalidateQueries(); } });
  const submit = () => { setError(null); if (!form.merchantId) return setError("Select a merchant."); if (form.localDelivery && !form.localRiderId) return setError("Select a rider for local delivery."); if (!awbFormatValid || !awbCheck.data?.valid) return setError(awbError ?? "Scan or enter a valid tracking number. Tracking number is mandatory."); if (!isCompleteAddress(form.originAddress)) return setError("The selected merchant address needs a district and province."); if (!isCompleteAddress(form.destAddress)) return setError("Complete the delivery address with line 1, district and province."); if (!form.consigneeName.trim() || form.consigneeName.trim().length < 2) return setError("Enter the consignee name."); if (form.consigneePhone.trim().length < 9) return setError("Enter a valid consignee phone number."); if (!parseKilograms(form.weightKg)) return setError("Enter a valid parcel weight in kilograms."); if (parseRupeesToCents(form.declaredValue) === null || parseRupeesToCents(form.codAmount) === null || parseRupeesToCents(form.additionalAmount) === null) return setError("Enter valid rupee amounts."); if ((parseRupeesToCents(form.additionalAmount) ?? 0) > 0 && form.additionalReason.trim().length < 3) return setError("Enter a reason for the additional payment."); create.mutate(); };
  return <Screen compactFooter footer={successAwb ? <Button title="Book another parcel" onPress={() => { setSuccessAwb(null); setForm({ ...EMPTY, merchantId: form.merchantId }); }} /> : <Button title="Create booking" loading={create.isPending} onPress={submit} />}>
    <ScreenHeader title="Book a Parcel" subtitle="Native hub booking with the same fields and rules as NOS" />
    {error || create.isError ? <Panel style={{ borderColor: colors.statusWarn }}><Body color={colors.statusWarn}>{error ?? apiMessage(create.error, "The parcel could not be booked.")}</Body></Panel> : null}
    {successAwb ? <Card style={cardBorder(0)}><Title>Shipment booked</Title><Body>{successAwb}</Body><Small>The parcel was saved successfully and is ready for the next hub operation.</Small><Button title="Back to Ops" variant="secondary" onPress={() => router.replace("/(rider)/ops")} /></Card> : <>
      <Card style={cardBorder(0)}><Title>Merchant & booking</Title><Label>Merchant</Label><Pressable onPress={() => { setMerchantSearch(""); setMerchantPicker(true); }} style={[styles.select, { borderColor: colors.border, backgroundColor: colors.surface }]}><Body>{selectedMerchant?.name ?? "Select merchant"}</Body></Pressable>{selectedMerchant ? <View style={styles.addressLine}><View style={styles.flex}><Small>Pickup address</Small><Body>{selectedMerchant.address || "Address not recorded"}</Body><Small>{form.originAddress.district || "District not found"} · {form.originAddress.province || "Province not found"}</Small></View>{selectedMerchant.lat != null && selectedMerchant.lng != null ? <Pressable accessibilityLabel="Open merchant location in Google Maps" onPress={() => void Linking.openURL(`https://www.google.com/maps/search/?api=1&query=${(selectedMerchant.lat ?? 0) / 1_000_000},${(selectedMerchant.lng ?? 0) / 1_000_000}`)}><Ionicons name="map-outline" size={22} color={colors.primary} /></Pressable> : null}</View> : null}<Label>Initial status</Label><View style={styles.row}><Choice label="Booked" selected={form.initialStatus === "Booked"} onPress={() => set("initialStatus")("Booked")} /><Choice label="At Origin Hub" selected={form.initialStatus === "AtOriginHub"} onPress={() => set("initialStatus")("AtOriginHub")} /></View><Input label="Tracking number *" value={form.awb} onChangeText={(value) => set("awb")(value.trim().toUpperCase())} code error={awbError} hint={!awbError && awbCheck.data?.valid ? "Allocated to this merchant and available." : "Required. Scan the barcode on the tracking label or enter it manually."} placeholder="NX1234567890" /><Button title="Scan tracking number" variant="secondary" onPress={() => setScanning(true)} /></Card>
      <Card style={cardBorder(1)}><Title>Consignee</Title><Input label="Full name" value={form.consigneeName} onChangeText={set("consigneeName")} /><Input label="Phone number" value={form.consigneePhone} onChangeText={set("consigneePhone")} keyboardType="phone-pad" /><AddressFields value={form.destAddress} onChange={set("destAddress")} /></Card>
      <Card style={cardBorder(2)}><Title>Parcel details</Title><Input label="Weight (kg)" value={form.weightKg} onChangeText={set("weightKg")} keyboardType="decimal-pad" /><View style={styles.row}><Input label="Length (cm)" value={form.lengthCm} onChangeText={set("lengthCm")} keyboardType="number-pad" /><Input label="Width (cm)" value={form.widthCm} onChangeText={set("widthCm")} keyboardType="number-pad" /><Input label="Height (cm)" value={form.heightCm} onChangeText={set("heightCm")} keyboardType="number-pad" /></View><Input label="Declared value (Rs.)" value={form.declaredValue} onChangeText={set("declaredValue")} keyboardType="decimal-pad" />{quote.data ? <Panel><Body>Applicable rate-card price: <Body style={{ fontWeight: "700" }}>Rs. {(quote.data.totalCents / 100).toLocaleString("en-LK", { minimumFractionDigits: 2 })}</Body></Body><Small>{quote.data.rateCard.code} · {band} · {quote.data.roundedGrams} g chargeable</Small></Panel> : quote.isFetching ? <Small>Calculating applicable rate-card price…</Small> : quote.isError ? <Small color={colors.statusWarn}>{apiMessage(quote.error, "Rate-card price is unavailable until the destination and merchant tariff are complete.")}</Small> : <Small>Select a destination district to calculate the applicable rate-card price.</Small>}</Card>
      <Card style={cardBorder(3)}><Title>Payment on delivery</Title><Input label="COD to collect (Rs.)" value={form.codAmount} onChangeText={set("codAmount")} keyboardType="decimal-pad" /><Input label="Additional payment (Rs.)" value={form.additionalAmount} onChangeText={set("additionalAmount")} keyboardType="decimal-pad" /><Input label="Reason for additional payment" value={form.additionalReason} onChangeText={set("additionalReason")} placeholder="Fragile, valuable, special handling" /><Choice label="Included delivery charge" selected={form.codIncludesDeliveryCharge} onPress={() => set("codIncludesDeliveryCharge")(!form.codIncludesDeliveryCharge)} /></Card>
      <Card style={cardBorder(4)}><Title>Delivery option</Title><Choice label="Local delivery" selected={form.localDelivery} onPress={() => { set("localDelivery")(!form.localDelivery); if (form.localDelivery) set("localRiderId")(""); }} />{form.localDelivery ? <><Label>Assign rider *</Label>{(riders.data ?? []).map((rider) => <Pressable key={rider.id} onPress={() => set("localRiderId")(rider.id)} style={[styles.merchantRow, { borderColor: form.localRiderId === rider.id ? colors.primary : colors.border, borderWidth: 1, borderRadius: 10 }]}><Body>{rider.name}</Body><Small>Active rider</Small></Pressable>)}{riders.isLoading ? <Small>Loading riders in this hub…</Small> : null}{riders.isSuccess && riders.data?.length === 0 ? <Small color={colors.statusWarn}>No active riders are available in this hub.</Small> : null}</> : null}</Card>
    </>}
    <Modal visible={merchantPicker} transparent animationType="slide" onRequestClose={closeMerchantPicker}><View style={styles.modalRoot}><Pressable style={styles.backdrop} onPress={closeMerchantPicker} /><View style={[styles.sheet, { backgroundColor: colors.card }]}><Title>Select merchant</Title><Input label="Search merchants" value={merchantSearch} onChangeText={setMerchantSearch} placeholder="Search by name or address" autoCapitalize="none" /><ScrollView style={styles.merchantList} keyboardShouldPersistTaps="handled" nestedScrollEnabled>{visibleMerchants.map((merchant) => <Pressable key={merchant.id} onPress={() => setMerchant(merchant.id)} style={styles.merchantRow}><Body>{merchant.name}</Body><Small>{merchant.address || "Address not recorded"}</Small></Pressable>)}{merchants.isSuccess && visibleMerchants.length === 0 ? <Empty title="No matching merchants" detail={merchantSearch ? "Try another name or address." : "No merchant is visible in this hub scope."} /> : null}</ScrollView></View></View></Modal><BarcodeScanner visible={scanning} onClose={() => setScanning(false)} onScanned={(value) => { setScanning(false); set("awb")(value.trim().toUpperCase()); }} />
  </Screen>;
}
function Choice({ label, selected, onPress }: { label: string; selected: boolean; onPress: () => void }) { const colors = useColors(); return <Pressable onPress={onPress} style={[styles.choice, { borderColor: selected ? colors.primary : colors.border, backgroundColor: selected ? colors.primary : "transparent" }]}><Body color={selected ? colors.primaryForeground : colors.foreground}>{selected ? "✓ " : ""}{label}</Body></Pressable>; }
const styles = StyleSheet.create({ flex: { flex: 1 }, row: { flexDirection: "row", gap: Space.unit, flexWrap: "wrap" }, select: { minHeight: 50, borderWidth: 1, borderRadius: Space.radius, paddingHorizontal: Space.card, justifyContent: "center", marginBottom: Space.unit }, addressLine: { flexDirection: "row", alignItems: "center", gap: Space.unit, marginBottom: Space.unit }, choice: { minHeight: 44, borderWidth: 1, borderRadius: Space.radiusPill, paddingHorizontal: Space.card, justifyContent: "center" }, modalRoot: { flex: 1, justifyContent: "flex-end" }, backdrop: { ...StyleSheet.absoluteFill, backgroundColor: "rgba(0,0,0,.55)" }, sheet: { maxHeight: "80%", borderTopLeftRadius: 24, borderTopRightRadius: 24, padding: Space.page }, merchantList: { maxHeight: 420 }, merchantRow: { paddingVertical: Space.unit, borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: "#64748b" } });
