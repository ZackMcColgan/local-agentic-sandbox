import fs from "node:fs";
import path from "node:path";
import { atomicWriteFileSync } from "./fsAtomic";

export type PushEventType =
  | "approval"
  | "needs_attention"
  | "run_finished"
  | "build_complete"
  | "test";

export interface PushEventPayload {
  type: PushEventType;
  threadId?: string;
  title: string;
  body: string;
  approvalId?: string;
  status?: string;
  prUrl?: string;
  timestamp?: string;
}

export interface PushSubscription {
  endpoint: string;
  token: string;
  label?: string;
  registeredAt: string;
  updatedAt: string;
}

export interface RedactedPushSubscription {
  endpointPreview: string;
  tokenPreview: string;
  label?: string;
  registeredAt: string;
  updatedAt: string;
}

export interface PushPublishResult {
  attempted: number;
  delivered: number;
  failed: number;
}

const PUSH_TIMEOUT_MS = 5_000;

const BLOCKED_METADATA_HOSTS = new Set([
  "169.254.169.254",
  "169.254.170.2",
  "169.254.169.253",
  "100.100.100.200",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "0.0.0.0",
  "::",
  "[::]",
  "fd00:ec2::254",
  "[fd00:ec2::254]",
]);

export function resolvePushSubscriptionsPath(): string {
  const override = process.env.PUSH_SUBSCRIPTIONS_PATH?.trim();
  if (override) return override;
  const workspaceDir = process.env.WORKSPACE_DIR?.trim();
  if (workspaceDir) {
    return path.join(workspaceDir, "push-subscriptions.json");
  }
  if (fs.existsSync("/workspace")) {
    return path.join("/workspace", "push-subscriptions.json");
  }
  return path.resolve(process.cwd(), "..", "workspace", "push-subscriptions.json");
}

/**
 * Validates a UnifiedPush / ntfy endpoint URL.
 * Allows http/https including LAN IPs, Tailscale IPs, in-cluster `ntfy` service,
 * and public HTTPS ntfy endpoints, while blocking cloud metadata / link-local IPs.
 */
export function validatePushEndpointUrl(
  rawUrl: string
): { ok: true; url: string } | { ok: false; error: string } {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) {
    return { ok: false, error: "Endpoint URL is required" };
  }
  if (trimmed.length > 2048) {
    return { ok: false, error: "Endpoint URL is too long" };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "Invalid endpoint URL" };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, error: "Endpoint URL must use http or https" };
  }

  const host = parsed.hostname.toLowerCase();
  if (!host) {
    return { ok: false, error: "Endpoint URL must include a host" };
  }

  const unbracketed = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;

  if (
    BLOCKED_METADATA_HOSTS.has(host) ||
    BLOCKED_METADATA_HOSTS.has(unbracketed) ||
    unbracketed.startsWith("169.254.") ||
    unbracketed.startsWith("fe80:") ||
    unbracketed.startsWith("::ffff:169.254.")
  ) {
    return { ok: false, error: "Blocked metadata or link-local endpoint host" };
  }

  return { ok: true, url: parsed.toString() };
}

export function redactPushEndpoint(endpoint: string): string {
  try {
    const parsed = new URL(endpoint);
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length === 0) {
      return `${parsed.origin}/`;
    }
    const last = segments[segments.length - 1];
    const maskedLast =
      last.length <= 4 ? "****" : `${last.slice(0, 4)}…${last.slice(-2)}`;
    const prefix = segments.slice(0, -1).join("/");
    return `${parsed.origin}/${prefix ? `${prefix}/` : ""}${maskedLast}`;
  } catch {
    return "***";
  }
}

export function redactPushToken(token: string): string {
  const trimmed = token.trim();
  if (trimmed.length <= 6) return "******";
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-2)}`;
}

export function redactSubscription(sub: PushSubscription): RedactedPushSubscription {
  return {
    endpointPreview: redactPushEndpoint(sub.endpoint),
    tokenPreview: redactPushToken(sub.token),
    ...(sub.label ? { label: sub.label } : {}),
    registeredAt: sub.registeredAt,
    updatedAt: sub.updatedAt,
  };
}

function readSubscriptionsFile(): PushSubscription[] {
  const filePath = resolvePushSubscriptionsPath();
  if (!fs.existsSync(filePath)) return [];
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    const list = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.subscriptions)
        ? parsed.subscriptions
        : [];
    return list.filter(
      (item: unknown): item is PushSubscription =>
        Boolean(
          item &&
            typeof item === "object" &&
            typeof (item as PushSubscription).endpoint === "string" &&
            typeof (item as PushSubscription).token === "string"
        )
    );
  } catch {
    return [];
  }
}

function writeSubscriptionsFile(subscriptions: PushSubscription[]): void {
  const filePath = resolvePushSubscriptionsPath();
  const payload = JSON.stringify({ subscriptions }, null, 2) + "\n";
  atomicWriteFileSync(filePath, payload);
}

export function listPushSubscriptions(): PushSubscription[] {
  return readSubscriptionsFile();
}

export function registerPushEndpoint(input: {
  endpoint: string;
  token: string;
  label?: string;
}): PushSubscription {
  const validated = validatePushEndpointUrl(input.endpoint);
  if (!validated.ok) {
    throw new Error(validated.error);
  }
  const token = typeof input.token === "string" ? input.token.trim() : "";
  if (!token || token.length > 256) {
    throw new Error("Push registration token is required (max 256 chars)");
  }
  const label =
    typeof input.label === "string" && input.label.trim()
      ? input.label.trim().slice(0, 64)
      : undefined;

  const now = new Date().toISOString();
  const existing = readSubscriptionsFile();
  const idx = existing.findIndex(
    (item) => item.token === token || item.endpoint === validated.url
  );

  const next: PushSubscription = {
    endpoint: validated.url,
    token,
    ...(label ? { label } : {}),
    registeredAt: idx >= 0 ? existing[idx].registeredAt : now,
    updatedAt: now,
  };

  if (idx >= 0) {
    existing[idx] = next;
  } else {
    existing.push(next);
  }

  writeSubscriptionsFile(existing);
  return next;
}

export function unregisterPushEndpoint(tokenOrEndpoint: string): boolean {
  const key = typeof tokenOrEndpoint === "string" ? tokenOrEndpoint.trim() : "";
  if (!key) return false;

  const existing = readSubscriptionsFile();
  const filtered = existing.filter((item) => item.token !== key && item.endpoint !== key);
  if (filtered.length === existing.length) return false;

  writeSubscriptionsFile(filtered);
  return true;
}

export function isNtfyConfigured(): boolean {
  return Boolean(process.env.NTFY_BASE_URL?.trim());
}

function resolveDefaultNtfyEndpoint(): string | null {
  const base = process.env.NTFY_BASE_URL?.trim();
  const topic = process.env.NTFY_TOPIC?.trim();
  if (!base || !topic) return null;
  const candidate = `${base.replace(/\/+$/, "")}/${encodeURIComponent(topic)}`;
  const validated = validatePushEndpointUrl(candidate);
  return validated.ok ? validated.url : null;
}

/**
 * Publishes a push event JSON payload to all registered UnifiedPush endpoints
 * (and optional `NTFY_BASE_URL` + `NTFY_TOPIC` fallback).
 * Always non-blocking on errors: never throws into request handlers.
 */
export async function publishPushEvent(
  event: PushEventPayload,
  fetchImpl: typeof fetch = fetch
): Promise<PushPublishResult> {
  try {
    const targets = new Set<string>();
    for (const sub of readSubscriptionsFile()) {
      const checked = validatePushEndpointUrl(sub.endpoint);
      if (checked.ok) targets.add(checked.url);
    }
    const defaultNtfy = resolveDefaultNtfyEndpoint();
    if (defaultNtfy) targets.add(defaultNtfy);

    if (targets.size === 0) {
      return { attempted: 0, delivered: 0, failed: 0 };
    }

    const body = JSON.stringify({
      type: event.type,
      threadId: event.threadId ?? null,
      title: event.title,
      body: event.body,
      approvalId: event.approvalId ?? null,
      status: event.status ?? null,
      prUrl: event.prUrl ?? null,
      timestamp: event.timestamp ?? new Date().toISOString(),
    });

    const results = await Promise.all(
      Array.from(targets).map(async (endpoint) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), PUSH_TIMEOUT_MS);
        try {
          const res = await fetchImpl(endpoint, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
            },
            body,
            signal: controller.signal,
          });
          return res.ok;
        } catch {
          return false;
        } finally {
          clearTimeout(timer);
        }
      })
    );

    const delivered = results.filter(Boolean).length;
    return {
      attempted: targets.size,
      delivered,
      failed: targets.size - delivered,
    };
  } catch {
    return { attempted: 0, delivered: 0, failed: 0 };
  }
}
