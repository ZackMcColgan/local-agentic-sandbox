# ADR: Local-First Push Notifications (UnifiedPush + Self-Hosted `ntfy` vs FCM)

- **Status**: Accepted
- **Date**: 2027-01-02
- **Scope**: `web-ui` orchestrator, `docker-compose.yml`, `deploy/k8s/`, `mobile-android`

## Context

Previously, the Android client (`mobile-android`) maintained an active `BackgroundSyncService` (`foregroundServiceType="dataSync"`) to poll `/api/threads` and `/api/host/approvals` every 15 seconds while the app was off-screen. That approach:

1. Required `FOREGROUND_SERVICE` and `FOREGROUND_SERVICE_DATA_SYNC` permissions plus a persistent silent notification in the shade.
2. Kept the radio and CPU waking up periodically even when no runs were active, hurting battery life.
3. Coupled background wake-ups to app-owned polling rather than event-driven delivery from the orchestrator.

We need an event-driven push architecture that delivers approval prompts, blocked/needs-attention alerts, and run completion notices to Android **without** a foreground service in the Android app, while preserving `local-agentic-sandbox`'s local-first, privacy-preserving, air-gapped-capable design.

## Options Evaluated

| Criterion                                | Option A: Firebase Cloud Messaging (FCM)                                                                          | Option B: UnifiedPush + Self-Hosted `ntfy`                                                                                                                                       |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Cloud / Vendor Dependency**            | Requires Firebase project, Google Cloud credentials (`google-services.json`), and Google Play Services on device. | Zero Google Play Services or third-party cloud dependency. Fully self-hostable via `binwiederhier/ntfy`.                                                                         |
| **LAN / Tailscale / Air-Gapped K8s**     | Fails without outbound internet access to `fcm.googleapis.com` and Google's push infrastructure.                  | Works natively on LAN, Tailscale, WireGuard, and air-gapped Kubernetes clusters (`http://ntfy:80`).                                                                              |
| **Android Battery & Foreground Service** | No foreground service in the Android app (relies on GMS).                                                         | No foreground service in the Android app. UnifiedPush distributor (e.g. `ntfy` Android app) manages a single shared push connection (or WebSocket/SSE) for all UnifiedPush apps. |
| **Open Standard & Portability**          | Proprietary Google SDK + Play Services lock-in (breaks on de-Googled / GrapheneOS / F-Droid builds).              | Open Android standard (`org.unifiedpush.android.*` intents). Works with `io.heckel.ntfy`, NextPush, Sunup, or any UnifiedPush distributor.                                       |
| **Data Privacy**                         | Notification payloads traverse Google servers unless end-to-end encrypted with custom key management.             | Payloads stay inside the user's own network and self-hosted `ntfy` container.                                                                                                    |
| **Operational Overhead**                 | Manage Firebase service account keys, OAuth2 token refresh, and Play Console / GMS SDK updates.                   | Single lightweight stateless container (`binwiederhier/ntfy:latest`, ~30 MB RAM), simple HTTP POST delivery.                                                                     |

## Decision

Adopt **UnifiedPush + self-hosted `ntfy`** and remove `BackgroundSyncService` from `mobile-android`.

### Architecture

```mermaid
flowchart LR
  Orchestrator["web-ui Orchestrator\n(hostMode / threads API)"] -->|HTTP POST JSON| Ntfy["Self-Hosted ntfy\n(http://ntfy:80)"]
  Ntfy -->|Push Stream / WebSocket| Dist["Android UnifiedPush Distributor\n(io.heckel.ntfy)"]
  Dist -->|org.unifiedpush.android.connector.MESSAGE| App["Android App\n(UnifiedPushReceiver)"]
  App -->|NotificationCompat| Shade["Android System Notification"]
  App -->|POST /api/push/register| Orchestrator
```

### Key Design Details

1. **Self-Hosted `ntfy` Service**:
   - `docker-compose.yml`: adds `ntfy` (`binwiederhier/ntfy:latest`, `command: ["serve"]`, port `8090:80`) and injects `NTFY_BASE_URL=http://ntfy:80` into `web-ui`.
   - `deploy/k8s/ntfy.yaml`: adds Deployment + ClusterIP Service `ntfy` on port `80`, registered in `kustomization.yaml`, with `NTFY_BASE_URL=http://ntfy:80` on `web-ui`.
2. **Backend Push Service (`web-ui/lib/pushNotifications.ts`)**:
   - Stores registered UnifiedPush endpoints atomically in `workspace/push-subscriptions.json` (overridable via `PUSH_SUBSCRIPTIONS_PATH`).
   - Validates endpoint URLs (`http:` / `https:` only) and blocks cloud metadata IPs (`169.254.169.254`, `fd00:ec2::254`, etc.) while allowing LAN IPs, the in-cluster `ntfy` service, and public HTTPS ntfy endpoints.
   - Publishes JSON payloads `{ type, threadId, title, body, approvalId, status, prUrl, timestamp }` with a 5-second timeout and non-blocking error handling so push failures never disrupt request handlers.
   - Exposes `GET/POST/DELETE /api/push/register` and `POST /api/push/test`.
   - Wired best-effort into host approval creation (`web-ui/lib/hostMode.ts`) and thread completion / blocked / failed transitions (`web-ui/app/api/threads/[id]/route.ts`).
3. **Android Client (`mobile-android`)**:
   - Deletes `BackgroundSyncService.kt` and removes `FOREGROUND_SERVICE` / `FOREGROUND_SERVICE_DATA_SYNC` permissions and `<service>` declaration from `AndroidManifest.xml`.
   - `MainActivity.onStart` polls only while in the foreground (`FOREGROUND_POLL_MS`); `MainActivity.onStop` always stops `liveSyncManager.stopPolling()` when `!isChangingConfigurations`.
   - `PushRegistrationManager` discovers installed UnifiedPush distributors (preferring `io.heckel.ntfy`), registers via `org.unifiedpush.android.distributor.REGISTER`, and syncs the resulting endpoint to `POST /api/push/register`.
   - `UnifiedPushReceiver` handles `NEW_ENDPOINT`, `MESSAGE`, `UNREGISTERED`, and `REGISTRATION_FAILED`, parsing JSON payloads and dispatching directly to `Notifications`.

## Consequences

- **Positive**: Zero foreground service in the Android app, lower battery drain, zero cloud/Firebase lock-in, works offline/LAN/Tailscale/air-gapped k8s, clean open-standard integration.
- **Trade-off**: Users who want off-screen push notifications install a UnifiedPush distributor (such as the open-source `ntfy` app) pointed at their self-hosted `ntfy` instance. When no distributor is installed, the app degrades gracefully to foreground-only live sync and clearly displays distributor status in Settings.
