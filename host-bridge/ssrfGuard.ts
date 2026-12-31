import dns from "node:dns";
import net from "node:net";

export const BLOCKED_SSRF_CODE = "BLOCKED_SSRF";

export interface DnsLookupAddress {
  address: string;
  family: number;
}

export type DnsLookupFn = (hostname: string, options: { all: true }) => Promise<DnsLookupAddress[]>;

export interface SsrfValidationOptions {
  lookup?: DnsLookupFn;
  /**
   * Explicit loopback port allowlist ONLY for local test-harness fixtures.
   * Empty/disabled by default — never populated from untrusted model tool args.
   */
  allowLoopbackPorts?: readonly number[];
  /**
   * Owner-approved local host allowlist. Approval is HOST-LEVEL: an entry
   * approves every port on that host (legacy "host:port" entries are normalized
   * to their host). Loopback and RFC1918 hosts are allowed ONLY when listed
   * here; cloud metadata endpoints (169.254.0.0/16, 100.64.0.0/10,
   * fd00:ec2::254) stay blocked even if allowlisted. Public hosts unaffected.
   * Never populated from untrusted model tool args or web-tainted turns.
   */
  localHostAllowlist?: readonly string[];
}

/**
 * Owner-authorized local hosts that need no approval card: the LAN media host
 * (Jellyfin) and local loopback. Host-level — every port on these hosts passes.
 */
export const DEFAULT_LOCAL_HOST_ALLOWLIST: readonly string[] = ["192.168.50.254", "localhost"];

/**
 * Normalize owner allowlist entries to bare hosts (host-level approval):
 * "host:port" and "[host]:port" entries collapse to their host, duplicates are
 * dropped, and case is folded. Never drops host-level entries.
 */
export function normalizeLocalHostAllowlist(entries: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const entry of Array.isArray(entries) ? entries : []) {
    const trimmed = typeof entry === "string" ? entry.trim().toLowerCase() : "";
    if (!trimmed) continue;
    const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(trimmed);
    const host = bracketed ? bracketed[1] : trimmed.split(":")[0];
    const cleaned = host.replace(/\.+$/, "");
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

/** Owner allowlist = configured entries plus the seeded local hosts (deduped). */
export function withDefaultLocalHostAllowlist(entries: readonly unknown[]): string[] {
  const normalized = normalizeLocalHostAllowlist(entries);
  const merged = new Set(normalized);
  for (const host of DEFAULT_LOCAL_HOST_ALLOWLIST) merged.add(host);
  return Array.from(merged);
}

/** True when the IPv4 literal is loopback or RFC1918 private space. */
export function isPrivateOrLoopbackIpv4(ip: string): boolean {
  const octets = ip.split(".").map((s) => Number.parseInt(s, 10));
  if (octets.length !== 4 || octets.some((o) => Number.isNaN(o))) return false;
  const [a, b] = octets;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isMetadataIpv4(ip: string): boolean {
  const octets = ip.split(".").map((s) => Number.parseInt(s, 10));
  if (octets.length !== 4 || octets.some((o) => Number.isNaN(o))) return false;
  const [a, b] = octets;
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / metadata
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT (Alibaba/Oracle)
  return false;
}

/** True for cloud metadata endpoints that remain blocked even when allowlisted. */
export function isMetadataIp(ip: string): boolean {
  const cleaned = ip.trim().replace(/^\[|\]$/g, "");
  if (!cleaned) return false;
  if (cleaned.includes(":")) {
    const lower = cleaned.toLowerCase();
    if (lower === "fd00:ec2::254") return true;
    const expanded = expandIpv6(lower);
    if (!expanded) return false;
    if ((expanded[0] & 0xffc0) === 0xfe80) return true;
    if ((expanded[0] & 0xfe00) === 0xfc00 && expanded[1] === 0x0ec2) return true;
    if (expanded[0] === 0 && expanded[5] === 0xffff) {
      const v4 = `${(expanded[6] >>> 8) & 0xff}.${expanded[6] & 0xff}.${(expanded[7] >>> 8) & 0xff}.${expanded[7] & 0xff}`;
      return isMetadataIpv4(v4);
    }
    return false;
  }
  const normalizedV4 = parseNonStandardIpv4(cleaned);
  if (normalizedV4) return isMetadataIpv4(normalizedV4);
  return net.isIPv4(cleaned) ? isMetadataIpv4(cleaned) : false;
}

/** True when the hostname is literally loopback or RFC1918 private (owner-LAN set). */
export function isPrivateOrLoopbackHost(host: string): boolean {
  const trimmed = host.trim().toLowerCase();
  if (!trimmed) return false;
  if (trimmed === "localhost" || trimmed.endsWith(".localhost")) return true;
  // Cloud metadata hostnames (metadata.google.internal, metadata.google.internal.) are never local.
  if (trimmed === "metadata.google.internal" || trimmed === "metadata.google.internal.")
    return false;
  const normalizedV4 = parseNonStandardIpv4(trimmed);
  if (normalizedV4) return isPrivateOrLoopbackIpv4(normalizedV4);
  if (net.isIPv4(trimmed)) return isPrivateOrLoopbackIpv4(trimmed);
  if (net.isIPv6(trimmed)) {
    if (trimmed === "::1") return true;
    const expanded = expandIpv6(trimmed);
    if (!expanded) return false;
    if ((expanded[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if (expanded[0] === 0 && expanded[5] === 0xffff) {
      const v4 = `${(expanded[6] >>> 8) & 0xff}.${expanded[6] & 0xff}.${(expanded[7] >>> 8) & 0xff}.${expanded[7] & 0xff}`;
      return isPrivateOrLoopbackIpv4(v4);
    }
    return false;
  }
  return false;
}

/**
 * Owner-approved local host allowlist match. Approval is HOST-LEVEL: a listed
 * host is allowed on every port (bare http://host counts as :80, https as :443).
 * Legacy "host:port" entries normalize to their host, so they also approve all
 * ports. Cloud metadata IPs are rejected separately by isMetadataIp() even when
 * the host is listed. Case-insensitive.
 */
export function isLocalHostAllowed(url: URL, allowlist: readonly string[]): boolean {
  const host = normalizeHostname(url.hostname);
  if (!host) return false;
  for (const entry of allowlist) {
    const trimmed = entry.trim().toLowerCase();
    if (!trimmed) continue;
    const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(trimmed);
    const entryHost = (bracketed ? bracketed[1] : trimmed.split(":")[0]).replace(/\.+$/, "");
    if (entryHost && entryHost === host) return true;
  }
  return false;
}

export interface SsrfValidationResult {
  allowed: boolean;
  reason?: string;
  resolvedIps?: string[];
}

export class SsrfBlockedError extends Error {
  public readonly code = BLOCKED_SSRF_CODE;
  public readonly url: string;
  public readonly reason: string;

  constructor(url: string, reason: string) {
    super(`${BLOCKED_SSRF_CODE}: ${reason} (${url})`);
    this.name = "SsrfBlockedError";
    this.url = url;
    this.reason = reason;
  }
}

const defaultLookup: DnsLookupFn = async (hostname, options) => {
  const result = await dns.promises.lookup(hostname, options);
  return Array.isArray(result) ? result : [result];
};

export function parseAllowedLoopbackPorts(raw: unknown): number[] {
  const values: unknown[] = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw
          .split(/[,\s]+/)
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  const ports = new Set<number>();
  for (const item of values) {
    const n = typeof item === "number" ? item : Number.parseInt(String(item), 10);
    if (Number.isInteger(n) && n >= 1 && n <= 65535) {
      ports.add(n);
    }
  }
  return Array.from(ports);
}

function parseIpv4Part(part: string): number | null {
  if (!part) return null;
  if (/^0x[0-9a-f]+$/i.test(part)) {
    const val = Number.parseInt(part.slice(2), 16);
    return Number.isFinite(val) ? val : null;
  }
  if (/^0[0-7]+$/.test(part)) {
    const val = Number.parseInt(part, 8);
    return Number.isFinite(val) ? val : null;
  }
  if (/^\d+$/.test(part)) {
    const val = Number.parseInt(part, 10);
    return Number.isFinite(val) ? val : null;
  }
  return null;
}

/**
 * Parses standard and non-decimal/shortened IPv4 notations (decimal integer,
 * hex, octal, 1/2/3/4-part dotted forms) into canonical dotted-quad IPv4.
 */
export function parseNonStandardIpv4(host: string): string | null {
  const trimmed = host.trim().toLowerCase();
  if (!trimmed || trimmed.includes(":")) return null;

  const parts = trimmed.split(".");
  if (parts.length < 1 || parts.length > 4) return null;

  const nums: number[] = [];
  for (const part of parts) {
    const parsed = parseIpv4Part(part);
    if (parsed === null || parsed < 0) return null;
    nums.push(parsed);
  }

  let addr32: number;
  if (nums.length === 1) {
    if (nums[0] > 0xffffffff) return null;
    addr32 = nums[0] >>> 0;
  } else if (nums.length === 2) {
    if (nums[0] > 0xff || nums[1] > 0xffffff) return null;
    addr32 = (((nums[0] << 24) >>> 0) | (nums[1] >>> 0)) >>> 0;
  } else if (nums.length === 3) {
    if (nums[0] > 0xff || nums[1] > 0xff || nums[2] > 0xffff) return null;
    addr32 = (((nums[0] << 24) >>> 0) | ((nums[1] << 16) >>> 0) | (nums[2] >>> 0)) >>> 0;
  } else {
    if (nums.some((n) => n > 0xff)) return null;
    addr32 =
      (((nums[0] << 24) >>> 0) |
        ((nums[1] << 16) >>> 0) |
        ((nums[2] << 8) >>> 0) |
        (nums[3] >>> 0)) >>>
      0;
  }

  return [
    (addr32 >>> 24) & 0xff,
    (addr32 >>> 16) & 0xff,
    (addr32 >>> 8) & 0xff,
    addr32 & 0xff,
  ].join(".");
}

function isBlockedIpv4(ip: string): boolean {
  const octets = ip.split(".").map((s) => Number.parseInt(s, 10));
  if (octets.length !== 4 || octets.some((o) => Number.isNaN(o) || o < 0 || o > 255)) {
    return true;
  }
  const [a, b, c] = octets;

  if (a === 0) return true; // 0.0.0.0/8 (unspecified / current network)
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol)
  if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking)
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
  if (a >= 224) return true; // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved/broadcast)

  return false;
}

function expandIpv6(raw: string): number[] | null {
  let ip = raw.trim().toLowerCase();
  if (ip.startsWith("[") && ip.endsWith("]")) {
    ip = ip.slice(1, -1);
  }
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx !== -1) {
    ip = ip.slice(0, zoneIdx);
  }
  if (!ip.includes(":")) return null;

  // Handle embedded IPv4 tail (e.g., ::ffff:127.0.0.1)
  const lastColon = ip.lastIndexOf(":");
  const tail = ip.slice(lastColon + 1);
  if (tail.includes(".")) {
    const v4 = parseNonStandardIpv4(tail);
    if (!v4) return null;
    const octets = v4.split(".").map((n) => Number.parseInt(n, 10));
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    ip = `${ip.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (const token of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
      groups.push(Number.parseInt(token, 16));
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0]);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(doubleColonParts[0]);
  const right = parseSide(doubleColonParts[1]);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;

  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv6(raw: string): boolean {
  const g = expandIpv6(raw);
  if (!g) return true;

  // :: (unspecified) and ::1 (loopback)
  const allZeroPrefix = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
  if (allZeroPrefix && g[5] === 0 && g[6] === 0 && (g[7] === 0 || g[7] === 1)) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (allZeroPrefix && g[5] === 0xffff) {
    const v4 = `${(g[6] >>> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >>> 8) & 0xff}.${g[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }

  // ::ffff:0:0:0/96 (IPv4-translated)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    const v4 = `${(g[6] >>> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >>> 8) & 0xff}.${g[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }

  // 64:ff9b::/96 (NAT64 well-known prefix)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    const v4 = `${(g[6] >>> 8) & 0xff}.${g[6] & 0xff}.${(g[7] >>> 8) & 0xff}.${g[7] & 0xff}`;
    return isBlockedIpv4(v4);
  }

  // 2002::/16 (6to4 embedded IPv4)
  if (g[0] === 0x2002) {
    const v4 = `${(g[1] >>> 8) & 0xff}.${g[1] & 0xff}.${(g[2] >>> 8) & 0xff}.${g[2] & 0xff}`;
    if (isBlockedIpv4(v4)) return true;
  }

  // 100::/64 (discard-only)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true;

  // 2001:db8::/32 (documentation)
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;

  // fc00::/7 (unique local addresses)
  if ((g[0] & 0xfe00) === 0xfc00) return true;

  // fe80::/10 (link-local)
  if ((g[0] & 0xffc0) === 0xfe80) return true;

  // ff00::/8 (multicast)
  if ((g[0] & 0xff00) === 0xff00) return true;

  return false;
}

export function isBlockedIp(raw: string): boolean {
  const cleaned = raw.trim().replace(/^\[|\]$/g, "");
  if (!cleaned) return true;

  if (cleaned.includes(":")) {
    return isBlockedIpv6(cleaned);
  }

  const normalizedV4 = parseNonStandardIpv4(cleaned);
  if (normalizedV4) {
    return isBlockedIpv4(normalizedV4);
  }

  if (net.isIPv4(cleaned)) {
    return isBlockedIpv4(cleaned);
  }

  return true;
}

function normalizeHostname(rawHostname: string): string {
  return rawHostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "");
}

function isExplicitlyAllowedLoopback(
  parsed: URL,
  host: string,
  allowLoopbackPorts?: readonly number[]
): boolean {
  if (!Array.isArray(allowLoopbackPorts) || allowLoopbackPorts.length === 0) {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  const isStrictLoopbackHost = host === "127.0.0.1" || host === "localhost" || host === "::1";
  if (!isStrictLoopbackHost) {
    return false;
  }
  const port = parsed.port
    ? Number.parseInt(parsed.port, 10)
    : parsed.protocol === "https:"
      ? 443
      : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return false;
  }
  return allowLoopbackPorts.includes(port);
}

function isBlockedHostnameLiteral(host: string): string | null {
  if (!host) return "Empty hostname";
  if (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "localhost.localdomain"
  ) {
    return `Blocked local/internal hostname '${host}'`;
  }

  if (host.includes(":")) {
    return isBlockedIpv6(host) ? `Blocked IPv6 address '${host}'` : null;
  }

  const parsedV4 = parseNonStandardIpv4(host);
  if (parsedV4) {
    return isBlockedIpv4(parsedV4) ? `Blocked IPv4 address '${parsedV4}'` : null;
  }

  return null;
}

export async function validateUrlForSsrf(
  urlString: string,
  options?: SsrfValidationOptions
): Promise<SsrfValidationResult> {
  let parsed: URL;
  try {
    parsed = new URL(urlString);
  } catch {
    return { allowed: false, reason: "Malformed URL" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { allowed: false, reason: `Disallowed protocol '${parsed.protocol}'` };
  }

  const host = normalizeHostname(parsed.hostname);

  // Owner-approved local host allowlist: loopback/RFC1918 hosts pass ONLY when
  // explicitly listed. Cloud metadata endpoints stay blocked even if allowlisted.
  const localAllowlist = Array.isArray(options?.localHostAllowlist)
    ? (options?.localHostAllowlist ?? [])
    : [];
  const literalBlockReason = isBlockedHostnameLiteral(host);
  const wantsLocal = literalBlockReason !== null || isPrivateOrLoopbackHost(host);
  if (wantsLocal && localAllowlist.length > 0 && isLocalHostAllowed(parsed, localAllowlist)) {
    const literalIp = net.isIP(host) !== 0 ? host : null;
    if (!literalIp) {
      if (host === "metadata.google.internal") {
        return {
          allowed: false,
          reason: "Cloud metadata hostname stays blocked even when allowlisted",
        };
      }
      return { allowed: true, resolvedIps: [host] };
    }
    if (!isMetadataIp(literalIp)) {
      return { allowed: true, resolvedIps: [literalIp] };
    }
    // Cloud metadata literal stays blocked even when allowlisted.
  }

  // Explicit loopback test-fixture bypass (disabled by default).
  if (isExplicitlyAllowedLoopback(parsed, host, options?.allowLoopbackPorts)) {
    return { allowed: true, resolvedIps: [host === "::1" ? "::1" : "127.0.0.1"] };
  }

  if (literalBlockReason) {
    return { allowed: false, reason: literalBlockReason };
  }

  // If the hostname is already a valid literal public IP, no DNS lookup is required.
  if (net.isIP(host) !== 0) {
    return isBlockedIp(host)
      ? { allowed: false, reason: `Blocked IP address '${host}'` }
      : { allowed: true, resolvedIps: [host] };
  }

  const lookup = options?.lookup ?? defaultLookup;
  let records: DnsLookupAddress[];
  try {
    records = await lookup(host, { all: true });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { allowed: false, reason: `DNS resolution failed for '${host}': ${msg}` };
  }

  if (!records || records.length === 0) {
    return { allowed: false, reason: `DNS resolution returned no addresses for '${host}'` };
  }

  const resolvedIps = records.map((r) => r.address);
  for (const ip of resolvedIps) {
    if (isMetadataIp(ip)) {
      return {
        allowed: false,
        reason: `Hostname '${host}' resolved to cloud metadata IP '${ip}'`,
        resolvedIps,
      };
    }
    if (isBlockedIp(ip)) {
      if (localAllowlist.length > 0 && isPrivateOrLoopbackIpv4(ip)) {
        // Hostname resolves into the owner-LAN set: allow ONLY via allowlist,
        // matched against the literal IP the name resolves to.
        try {
          const probe = new URL(
            `${parsed.protocol}//${ip}${parsed.port ? `:${parsed.port}` : ""}${parsed.pathname}${parsed.search}`
          );
          if (isLocalHostAllowed(probe, localAllowlist)) {
            continue;
          }
        } catch {}
      }
      return {
        allowed: false,
        reason: `Hostname '${host}' resolved to blocked IP '${ip}'`,
        resolvedIps,
      };
    }
  }

  return { allowed: true, resolvedIps };
}
