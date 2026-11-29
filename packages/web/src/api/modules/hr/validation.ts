export function isValidIsoDate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split("-").map(Number);
  if (year! < 1900 || year! > 2100 || month! < 1 || month! > 12 || day! < 1 || day! > 31) return false;
  const date = new Date(Date.UTC(year!, month! - 1, day!));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month! - 1 && date.getUTCDate() === day;
}

/** Derive the birth date encoded in legacy (9 digits + V/X) and new 12-digit Sri Lankan NICs. */
export function deriveSriLankanNicDateOfBirth(nic: string): string | null {
  const normalized = nic.trim().toUpperCase();
  let year: number;
  let dayOfYear: number;
  if (/^\d{9}[VX]$/.test(normalized)) {
    year = 1900 + Number(normalized.slice(0, 2));
    dayOfYear = Number(normalized.slice(2, 5));
  } else if (/^\d{12}$/.test(normalized)) {
    year = Number(normalized.slice(0, 4));
    dayOfYear = Number(normalized.slice(4, 7));
  } else {
    return null;
  }
  if (dayOfYear > 500) dayOfYear -= 500;
  if (dayOfYear < 1 || dayOfYear > 366) return null;
  const date = new Date(Date.UTC(year, 0, dayOfYear));
  if (date.getUTCFullYear() !== year || date.getUTCDate() !== dayOfYear && dayOfYear > 365) return null;
  return date.toISOString().slice(0, 10);
}
