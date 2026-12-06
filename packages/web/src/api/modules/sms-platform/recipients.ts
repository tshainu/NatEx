export function cleanPhone(raw: string): string | null {
  const value = raw.trim();
  if (!value) return null;
  const digits = value.replace(/[^\d+]/g, "");
  const normalized = digits.startsWith("+94") ? digits : digits.startsWith("94") ? `+${digits}` : digits.startsWith("0") ? `+94${digits.slice(1)}` : `+94${digits}`;
  return /^\+947\d{8}$/.test(normalized) ? normalized : null;
}

export function parseNumbers(raw: string): string[] {
  return [...new Set(raw.split(/[\s,;]+/).map(cleanPhone).filter((v): v is string => Boolean(v)))];
}
