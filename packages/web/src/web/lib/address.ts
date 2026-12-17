import { DISTRICTS_BY_PROVINCE, DISTRICTS, districtFromAddress, provinceForDistrict, type District, type Province } from "../../api/shared/address";
export { DISTRICTS_BY_PROVINCE, DISTRICTS, PROVINCES, PROVINCE_BY_DISTRICT, districtFromAddress, provinceForDistrict } from "../../api/shared/address";
export type { District, Province } from "../../api/shared/address";

export interface AddressParts {
  line1: string;
  line2: string;
  district: District | "";
  province: Province | "";
}

export const EMPTY_ADDRESS: AddressParts = { line1: "", line2: "", district: "", province: "" };

function cleanAddressLine(value: string): string {
  return value.trim().replace(/\s*,\s*/g, ", ").replace(/^(?:,\s*)+|(?:\s*,\s*)+$/g, "").trim();
}

/**
 * Legacy records sometimes contain the administrative suffix in line 1 even
 * though the form also has structured district/province fields. Remove only
 * that exact trailing suffix; never discard the remaining street/locality text.
 */
function withoutAdministrativeSuffix(value: string, district: string, province: string): string {
  const line = cleanAddressLine(value);
  const suffix = cleanAddressLine(`${district}, ${province}`);
  if (!line || !suffix || !line.toLocaleLowerCase().endsWith(suffix.toLocaleLowerCase())) return line;
  const prefix = line.slice(0, line.length - suffix.length).replace(/\s*,\s*$/, "").trim();
  return prefix || line;
}

export function formatAddress(parts: AddressParts): string {
  return [withoutAdministrativeSuffix(parts.line1, parts.district, parts.province), cleanAddressLine(parts.line2), parts.district, parts.province]
    .filter(Boolean)
    .join(", ");
}

/**
 * Older NatEx records stored one free-text address. Keep all old address content
 * on line 1, while preselecting a district/province only when the locality is
 * recognizable. The user can review and correct the inferred dropdown values.
 */
export function addressPartsFromLegacy(value: string | null | undefined): AddressParts {
  const line1 = value?.trim() ?? "";
  const found = districtFromAddress(line1) ?? DISTRICTS.find((district) => new RegExp(`\\b${district}\\b`, "i").test(line1));
  if (!found) return { ...EMPTY_ADDRESS, line1 };
  const province = provinceForDistrict(found);
  return { line1: withoutAdministrativeSuffix(line1, found, province), line2: "", district: found, province };
}

/** Display-only cleanup for old rows that already contain the same suffix twice. */
export function normalizeAddressForDisplay(value: string | null | undefined): string {
  const original = value?.trim() ?? "";
  if (!original) return "";
  const parts = addressPartsFromLegacy(original);
  if (!parts.district || !parts.province) return original;
  const suffix = cleanAddressLine(`${parts.district}, ${parts.province}`);
  const doubledSuffix = `${suffix}, ${suffix}`;
  if (!original.toLocaleLowerCase().endsWith(doubledSuffix.toLocaleLowerCase())) return original;
  return `${original.slice(0, original.length - doubledSuffix.length).replace(/\s*,\s*$/, "").trim()}, ${suffix}`;
}

export function isCompleteAddress(parts: AddressParts): boolean {
  return parts.line1.trim().length >= 3 && Boolean(parts.district && parts.province) &&
    (DISTRICTS_BY_PROVINCE[parts.province as Province] as readonly string[]).includes(parts.district);
}
