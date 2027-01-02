/**
 * Optional coarse client location context attached by mobile clients when the owner
 * opts in to weather / local-time queries. Strictly validated and sanitized so
 * untrusted strings can never inject prompt control tokens.
 */
export interface ClientLocation {
  lat?: number;
  lon?: number;
  label?: string;
  timezone?: string;
}

const MAX_LABEL_CHARS = 80;
const SAFE_TZ_REGEX = /^[A-Za-z0-9_+\-/]{1,64}$/;

function roundCoarse(n: number): number {
  return Math.round(n * 100) / 100;
}

function sanitizeLabel(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_LABEL_CHARS);
  return cleaned.length > 0 ? cleaned : undefined;
}

export function parseClientLocation(raw: unknown): ClientLocation | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  let lat: number | undefined;
  let lon: number | undefined;

  if (
    typeof obj.lat === "number" &&
    Number.isFinite(obj.lat) &&
    obj.lat >= -90 &&
    obj.lat <= 90 &&
    typeof obj.lon === "number" &&
    Number.isFinite(obj.lon) &&
    obj.lon >= -180 &&
    obj.lon <= 180
  ) {
    lat = roundCoarse(obj.lat);
    lon = roundCoarse(obj.lon);
  }

  const label = sanitizeLabel(obj.label);
  const rawTz = typeof obj.timezone === "string" ? obj.timezone.trim() : "";
  const timezone = rawTz && SAFE_TZ_REGEX.test(rawTz) ? rawTz : undefined;

  if (lat === undefined && lon === undefined && !label) {
    return null;
  }

  return {
    ...(lat !== undefined ? { lat } : {}),
    ...(lon !== undefined ? { lon } : {}),
    ...(label ? { label } : {}),
    ...(timezone ? { timezone } : {}),
  };
}

export function formatClientLocationDirective(location: ClientLocation | null): string {
  if (!location) return "";
  const parts: string[] = [];
  if (location.label) {
    parts.push(`area="${location.label}"`);
  }
  if (location.lat !== undefined && location.lon !== undefined) {
    parts.push(`approx_coords=${location.lat},${location.lon}`);
  }
  if (location.timezone) {
    parts.push(`timezone="${location.timezone}"`);
  }
  if (parts.length === 0) return "";
  return `\n\nUSER LOCATION CONTEXT (opt-in coarse): ${parts.join(", ")}. When the user asks about local weather, temperatures, forecast, or local time without specifying a city, use this location when calling 'search_web'. Do not claim live weather without calling 'search_web'.`;
}
