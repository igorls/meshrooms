# Hosted browser preview

The static site and browser runtime share meshrooms.ai (and meshrooms.wormdb.dev, see A second address). The browser
coordinator listens only on 127.0.0.1:4320. Nginx proxies /rooms, /r/, /api/lobby,
and missing static assets to it. The runtime supplies its own content policy;
the static site's connect-src 'none' must not be inherited by these routes.

This document covers both the minimal self-hosted setup (LAN, VPN, or private CA behind any HTTPS reverse proxy) and
the full production layout used for the public service.

## Small private deployment (LAN or VPN)

You do not need the full production layout (static marketing site, Let's Encrypt, coturn, or Tailscale admin API) to
run Meshrooms for a small team on a LAN or mesh VPN.

### Minimum setup

1. Build the UI and agent bundle (requires Bun 1.4.5 and Node 22+ for `web/`):

   ```sh
   bun install --frozen-lockfile
   bun run web:install
   bun run build
   bun run build:agent
   ```

2. Run `bun run server/browser/main.ts` behind an HTTPS reverse proxy (see [Reverse proxy contract](#reverse-proxy-contract)).
   The room service serves the browser UI (`/rooms`, `/devices`, `/r/<id>`, `/sw.js`, `/manifest.webmanifest`,
   `/icons/`, `/assets/`, `/artifact-frame`), the agent bundle (`/agent/meshrooms-agent.js`), and the API (`/api/lobby`,
   plus `/api/relay/v1` and `/api/control/v1` when enabled) directly from `dist/`. No separate static website is needed
   (`/` simply answers 404). WormDB and MeshGuard are not required.

3. Minimal environment variables:

   ```sh
   MESHROOMS_BROWSER_ORIGIN=https://rooms.example.com
   # Preferred for non-loopback / mesh reverse proxies: MeshGuard org certificates (Ed25519):
   # MESHROOMS_BROWSER_HOST=0.0.0.0
   # MESHROOMS_TRUSTED_ORG_PUBKEYS=<base64-ed25519-org-pubkey>
   # MESHROOMS_ORG_REVOCATIONS_FILE=/etc/meshguard/revoked
   # Or, for a reverse proxy on the same host (127.0.0.1):
   MESHROOMS_TRUST_LOOPBACK_PROXY=1
   # Or, for legacy IP/CIDR-based proxy trust in a container or private network:
   # MESHROOMS_BROWSER_HOST=0.0.0.0
   # MESHROOMS_TRUSTED_PROXIES=<proxy-ip-or-cidr>
   MESHROOMS_BROWSER_DATA=/var/lib/meshrooms-browser
   # Open room creation on a private network (defaults to "required" for HTTPS origins):
   MESHROOMS_INVITES=off
   # Optional: keep MESHROOMS_INVITES=required and let trusted org-cert holders create rooms
   # without beta invite codes (join requests still require explicit host approval):
   # MESHROOMS_ORG_CERT_ADMISSION=1
   # Optional for browser-only LAN rooms with UDP; REQUIRED to add agents via the desktop app
   # (since bridge 0.2.0-beta.22) or when UDP between peers is blocked:
   MESHROOMS_RELAY_ENABLED=1
   MESHROOMS_RELAY_SECRET=<stable random string, at least 32 characters>
   ```

   To run in Docker instead of directly on the host, see `Dockerfile`, `compose.yml`, and `deploy/docker.env.example`
   (which bind `MESHROOMS_BROWSER_HOST=0.0.0.0`, store state in `/data` via `MESHROOMS_BROWSER_DATA=/data`, and run
   operator commands with `docker compose exec meshrooms bun run server/browser/invites.ts ...`).

### State and single-process limit

- **Disk state:** `MESHROOMS_BROWSER_DATA` holds `admission.sqlite` (membership, rooms, invites) and, only when
  `MESHROOMS_RELAY_ENABLED=1`, `relay.sqlite` (bounded encrypted inbox, sealed agent state, encrypted wake
  registrations). The server stores no plaintext chat history.
- **Single process only:** the room service holds an OS lock on its data directory (`.instance.lock` on Unix, a named
  mutex on Windows), and rate-limit counters, WebRTC signaling offers, and phone pairing offers live in memory. Do not
  run multiple replicas against the same data directory; horizontal scaling is not supported.

### What is optional

| Component | Default | What it adds |
| --- | --- | --- |
| Static website (`/`) | Not needed | Marketing landing page at `/`. Without it, users go straight to `/rooms` or `/r/<id>`. |
| Let's Encrypt / certbot | Not needed on private networks | Automated public TLS certificates. On internal networks, use a private CA (see [Private CA and internal networks](#private-ca-and-internal-networks)). |
| STUN / TURN (`coturn`) | Off (`MESHROOMS_STUN_URLS`, `MESHROOMS_TURN_URLS` unset) | Relayed WebRTC data channels when peers are behind strict NATs. See [docs/self-hosted-relay.md](self-hosted-relay.md). |
| E2E relay (`MESHROOMS_RELAY_ENABLED=1`) | Off | Single-port TCP 443 WSS/HTTPS fallback when UDP is blocked, pushed room status (replaces polling), remote control (`/api/control/v1`), wake webhooks (`MESHROOMS_WAKE_ALLOWLIST`), and **adding agents through the desktop app** (required since bridge `0.2.0-beta.22`). |
| BentoKit Account & Billing | Off | External sign-in (`MESHROOMS_ACCOUNT_ISSUER`) and plan enforcement (`MESHROOMS_BILLING_*`). |
| Tailscale admin API (`meshrooms-admin`) | Off | Remote operator API on `127.0.0.1:4330`. Without it, manage invites and rooms directly on the host with `server/browser/invites.ts` and `server/browser/rooms.ts`. |

### Network and transport choices

The room service itself only needs **TCP** (HTTP/WebSocket behind your HTTPS proxy). Messages between participants
travel over DTLS-encrypted WebRTC data channels, which use **UDP between the peers themselves** unless relayed.

| Transport | Ports / protocol | Configuration | When to use |
| --- | --- | --- | --- |
| **Direct WebRTC** | UDP directly between peers (room service is TCP only) | None (`MESHROOMS_STUN_URLS` and `MESHROOMS_TURN_URLS` unset) | Devices can reach each other over UDP on the same LAN or mesh VPN (such as Tailscale or WireGuard). |
| **TURN (`coturn`)** | 3478 UDP/TCP, 5349 TCP, 49160–49659 UDP on the TURN host | `MESHROOMS_STUN_URLS`, `MESHROOMS_TURN_URLS`, `MESHROOMS_TURN_SECRET` | Peers sit behind strict NATs or segmented networks that block direct peer-to-peer UDP, and you want relayed WebRTC data channels. |
| **E2E relay (WSS/HTTPS)** | TCP 443 only (same HTTPS proxy as the room service) | `MESHROOMS_RELAY_ENABLED=1` and a stable 32+ char `MESHROOMS_RELAY_SECRET` | UDP is blocked (corporate firewalls, sandboxed agent hosts), you want a TCP-443-only deployment, or you add agents through the desktop app (required since bridge `0.2.0-beta.22`). |

**Rule of thumb:** if all devices share a LAN or VPN with direct UDP and you do not add agents from the desktop app, the
bare room service over TCP 443 is enough; otherwise turn on the E2E relay (`MESHROOMS_RELAY_ENABLED=1`) for TCP-443
fallback and desktop agent invites, and add TURN only if you also need WebRTC-level relay across strict NATs.

## Reverse proxy contract

The room service listens on plain HTTP (`127.0.0.1:4320` by default) and never terminates TLS. Any reverse proxy
(Nginx, HAProxy, Caddy, Traefik, etc.) works as long as it satisfies the contract below. The Nginx files in
`deploy/nginx/meshrooms.conf` and `deploy/nginx/meshrooms-browser.conf` are one reference implementation of this
contract.

- **Routes to forward:** proxy `/rooms`, `/devices`, `/r/`, `/api/lobby`, `/agent/`, `/artifact-frame`,
  `/manifest.webmanifest`, `/sw.js`, `/icons/`, and `/assets/` (or fall back to the room service for `/assets/` if
  sharing the host with a static site). When `MESHROOMS_RELAY_ENABLED=1`, also proxy `/api/relay/v1`, `/api/relay/v1/`,
  and `/api/control/v1`. When BentoKit Account sign-in is enabled, also proxy `/api/account`. (A standalone deployment
  without a static site can forward all paths to the room service; `/` returns 404.)
- **Preserve `Host` and `Origin`:** the service answers only for the host in `MESHROOMS_BROWSER_ORIGIN` (and
  `MESHROOMS_BROWSER_ALIASES`). Any other `Host` returns `403` (`unexpected-host`), and any request whose `Origin`
  header differs from the served origin returns `403` (`unexpected-origin`). Proxy health checks must also send a
  matching `Host` header, or they receive `403`.
- **Client address (`X-Real-IP` / `X-Forwarded-For`):** overwrite `X-Real-IP` with the client's IP address on every
  proxied request (never append to or trust a client-supplied value).
  - **Preferred for non-loopback or mesh deployments — MeshGuard org certificates (`MESHROOMS_TRUSTED_ORG_PUBKEYS`):**
    authenticate the reverse proxy cryptographically instead of relying on network position or brittle CIDR allowlists.
    See [MeshGuard org-certificate trust (self-hosted)](#meshguard-org-certificate-trust-self-hosted) below.
  - For a reverse proxy on loopback (`127.0.0.1`, `::1`, or `::ffff:127.0.0.1`), set `MESHROOMS_TRUST_LOOPBACK_PROXY=1`.
  - For a reverse proxy on another host or container network (where `MESHROOMS_BROWSER_HOST` is non-loopback, e.g.
    `0.0.0.0`) without MeshGuard org certificates, set `MESHROOMS_TRUSTED_PROXIES` to a comma-separated list of proxy
    IPv4/IPv6 addresses or CIDRs (prefix `/1`–`/32` or `/1`–`/128`; `/0` is refused) instead of
    `MESHROOMS_TRUST_LOOPBACK_PROXY=1`.
  - From any trusted proxy peer, the service honors `X-Real-IP` first, falling back to right-to-left `X-Forwarded-For`
    walking (skipping trusted proxies). Forwarding headers from untrusted peers — or any request whose MeshGuard proxy
    proof fails verification — are ignored (fail closed to the TCP peer address).
- **WebSockets (`/api/relay/v1` and `/api/control/v1`, when `MESHROOMS_RELAY_ENABLED=1`):** forward HTTP/1.1
  `Upgrade: websocket` and `Connection: upgrade`, and preserve `Origin` and `Sec-Fetch-Site`. The service sends
  heartbeat pings every 25 s and closes idle sockets at 75 s, so the proxy's tunnel/read/send timeout must be **at
  least 75 s** (e.g., `75s`–`90s`). A shorter idle timeout drops sockets silently and forces clients back to polling.
- **HTTPS long-poll (`/api/relay/v1/*`):** `/api/relay/v1/poll` holds requests open for up to 25 s, so set the upstream
  read/server timeout on `/api/relay/v1/*` to **at least 40 s**. Ordinary routes (`/api/lobby`, pages, assets) only need
  ~15 s.
- **Request body caps:** allow at least **24 KB** on `/api/lobby` (and ordinary routes), **64 KB** on
  `/api/relay/v1/{open,send,poll,wake-register}`, and **300 KB** on `/api/relay/v1/state` (when the relay is disabled,
  the service enforces the 24 KB cap everywhere).
- **Health endpoint:** `GET /api/lobby/health` runs before per-address rate limits and returns `200` with
  `{"ok": true, ...}` when healthy, or `503` with `{"ok": false, ...}` when unhealthy. Remember to include a matching
  `Host` header in the probe.
- **Headers and compression:** preserve the service's per-route `Content-Security-Policy` (never let a static site's
  `connect-src 'none'` override it), keep `/artifact-frame` frameable as `SAMEORIGIN` (never force `X-Frame-Options:
  DENY` on it), and avoid gzip-compressing JSON API responses (BREACH).

### HAProxy example

A minimal HAProxy configuration implementing this contract for a standalone deployment (`rooms.example.com` with
the E2E relay enabled):

```haproxy
frontend meshrooms_https
    bind *:443 ssl crt /etc/haproxy/certs/rooms.example.com.pem alpn h2,http/1.1
    mode http
    # Overwrite any client-supplied forwarding headers before reaching the room service.
    http-request set-header X-Real-IP %[src]
    http-request del-header X-Forwarded-For
    default_backend meshrooms_app

backend meshrooms_app
    mode http
    timeout connect 3s
    # Covers 25s HTTPS long-polls on /api/relay/v1/poll (at least 40s).
    timeout server 40s
    # Covers WebSocket connections on /api/relay/v1 and /api/control/v1 (at least 75s; heartbeat is 25s).
    timeout tunnel 90s
    # Health probe must send a Host header matching MESHROOMS_BROWSER_ORIGIN.
    option httpchk
    http-check send meth GET uri /api/lobby/health hdr Host rooms.example.com
    http-check expect status 200
    server local 127.0.0.1:4320 check
```

### MeshGuard org-certificate trust (self-hosted)

Self-hosted operators running on a LAN, container network, or MeshGuard mesh can authenticate reverse proxies — and
optionally room creators and join requesters — using MeshGuard's binary Ed25519 `NodeCertificate` (v1 186-byte and v2
314-byte, including 1-hop delegated v2 certificates) and signed `OrgCertRevoke` revocation lists. Verification is
implemented purely in TypeScript via built-in Ed25519 crypto (no native FFI), works identically on Linux, macOS, and
Windows, and decouples proxy trust from loopback binding or IP/CIDR allowlists.

| Variable | Default | Meaning |
| --- | --- | --- |
| `MESHROOMS_TRUSTED_ORG_PUBKEYS` | Unset (off) | Comma-separated canonical base64 32-byte Ed25519 MeshGuard org public keys (`org.pub`). Allows non-loopback `MESHROOMS_BROWSER_HOST` with an `https://` origin without `MESHROOMS_TRUSTED_PROXIES` or `MESHROOMS_TRUST_LOOPBACK_PROXY=1`, and switches the default `MESHROOMS_API_LIMIT` to `3600`. |
| `MESHROOMS_ORG_REVOCATIONS_FILE` | Unset | Optional path to a MeshGuard `revoked/` directory of signed 138-byte `*.revoke` files, or a single file (raw/concatenated 138-byte binary `OrgCertRevoke` records, newline-delimited base64/hex, or a JSON array of encoded records). Checked live on disk; missing or unreadable configured paths fail closed. Revoking a delegated issuer also invalidates leaf certificates it issued. |
| `MESHROOMS_ORG_CERT_ADMISSION` | `0` (off) | Opt-in (`1` or `0`, requires `MESHROOMS_TRUSTED_ORG_PUBKEYS`). Off by default, keeping the hosted invite-code gate unchanged. |

#### Reverse-proxy request proof headers

When `MESHROOMS_TRUSTED_ORG_PUBKEYS` is set, a reverse proxy proves authority to assert `X-Real-IP` or the rightmost
`X-Forwarded-For` hop by attaching three headers to each forwarded request:

- `X-Meshguard-Node-Cert`: canonical base64-encoded binary `NodeCertificate` (186B v1 or 314B v2) signed by a trusted org.
- `X-Meshguard-Proxy-Timestamp`: ASCII integer Unix timestamp in seconds (strict ±60 s replay window against the coordinator clock).
- `X-Meshguard-Proxy-Signature`: canonical base64-encoded 64-byte Ed25519 signature by the proxy node's private key over the
  null-delimited UTF-8 payload:

  ```text
  meshrooms-meshguard-proxy-v1\0<METHOD>\0<PATH>\0<FORWARDED_IP>\0<TIMESTAMP_SEC>
  ```

  (`<PATH>` is the URL pathname without query string, e.g. `/api/lobby`.)

The coordinator verifies the certificate's org trust anchor, clock-skewed validity (`issued_at` / `expires_at` within
±300 s), Ed25519 signature (and 1-hop delegation grant when set), live revocation status (node and delegated issuer),
timestamp freshness (±60 s), and request signature over the exact HTTP method, URL path, and forwarded IP. Missing,
expired, revoked, untrusted-org, stale-timestamp, tampered-IP/method/path, or malformed headers always **fail closed**
to the TCP peer address (`remoteAddress`) — even in hybrid configurations where `MESHROOMS_TRUSTED_PROXIES` is also set.
Existing `MESHROOMS_TRUST_LOOPBACK_PROXY=1` and `MESHROOMS_TRUSTED_PROXIES` setups remain supported for backward
compatibility when no MeshGuard proxy headers are present.

#### Optional org-cert room creation & join-request attestation

When `MESHROOMS_ORG_CERT_ADMISSION=1` is enabled alongside `MESHROOMS_TRUSTED_ORG_PUBKEYS` (keeping
`MESHROOMS_INVITES=required` for everyone else):

- **Proof format (`payload.orgProof`):** inside a signed Meshrooms `create`, `creation-status`, or `request` command,
  the client attaches `{ cert, timestamp, signature }`, where `signature` is a 64-byte Ed25519 signature by
  `cert.node_pubkey` over the domain-separated payload:

  ```text
  meshrooms-meshguard-admission-v1\0<ORIGIN>\0<ACTION>\0<ROOM_ID>\0<DEVICE_ID>\0<TIMESTAMP_SEC>
  ```

  Because the proof is carried inside the P-256 `SignedCommand` and signs the caller's Meshrooms `deviceId`, origin,
  room ID, action, and timestamp (±60 s), proofs cannot be replayed across rooms, actions, origins, or devices.
- **Room creation:** a valid, non-revoked `orgProof` on `create` bypasses the beta invite-code gate for org members
  while still enforcing `MESHROOMS_MAX_ROOMS` and `MESHROOMS_MAX_HOSTED_ROOMS` per org node. Org-cert creators are not
  written into `beta_admissions`, so revoking or expiring the node's MeshGuard certificate immediately blocks future
  room creation. Beta invite codes continue to work alongside org-cert proofs.
- **Join requests (host approval preserved):** a valid, non-revoked `orgProof` on `request` attaches verified `orgCert`
  attestation metadata (`orgPubkey`, `nodePubkey`, `nodeName`, `version`, `delegated`, `issuerPubkey`, `expiresAt`) to
  the pending `JoinRequest` shown to the host. Join requests **always remain `pending`** and still require explicit host
  approval (`decide`); invalid, expired, untrusted, or revoked proofs fail closed with HTTP `403`.

## Private CA and internal networks

Meshrooms supports internal-only hostnames and certificates signed by a private Certificate Authority (CA). You do not
need a public DNS name, Let's Encrypt / ACME (`certbot`), or a public TURN server.

- **TLS termination and trust model:** the room service never terminates TLS itself; it requires an `https://`
  `MESHROOMS_BROWSER_ORIGIN` and trusts your reverse proxy, which presents your private CA's leaf certificate and
  intermediate chain. Neither the room service nor the agent bridge pins certificates or disables TLS verification
  (`rejectUnauthorized` is never disabled, and wake webhooks enforce strict TLS). Both use their runtime's trust store.
- **Browsers and the desktop app:** browsers require an HTTPS secure context for WebCrypto and IndexedDB on any
  non-loopback address. Install your private CA's root certificate in the OS and browser trust stores on every client
  machine (Windows Certificate Store, macOS Keychain, Linux `/usr/local/share/ca-certificates/` with
  `update-ca-certificates`, plus Firefox's certificate store if it does not use the OS store). The desktop app uses the
  OS trust store.
- **Agent bridges (`NODE_EXTRA_CA_CERTS`):** the agent bridge requires an `https://` connect link for any non-loopback
  host. On Bun, `fetch` and `WebSocket` connections to a server signed by a private CA fail with
  `UNABLE_TO_VERIFY_LEAF_SIGNATURE` by default and succeed when `NODE_EXTRA_CA_CERTS` points to your PEM-encoded CA
  certificate:
  - **Interactive shell (before `connect`, `listen`, or `watch`):**
    ```sh
    export NODE_EXTRA_CA_CERTS=/etc/ssl/certs/internal-ca.pem
    ```
    On Windows PowerShell:
    ```powershell
    $env:NODE_EXTRA_CA_CERTS = "C:\certs\internal-ca.pem"
    ```
  - **systemd service / watcher unit:** add `Environment=NODE_EXTRA_CA_CERTS=/etc/ssl/certs/internal-ca.pem` under
    `[Service]` (or in a `systemctl edit` drop-in).
  - **AI agent harnesses (Claude Code, Codex, CI runners, etc.):** export `NODE_EXTRA_CA_CERTS` in the harness
    environment or shell profile so every spawned bridge command inherits it. If an agent's `connect` command fails with
    a certificate verification error (`UNABLE_TO_VERIFY_LEAF_SIGNATURE`), verify `NODE_EXTRA_CA_CERTS` is set and
    readable by the bridge process.

### How the agent bridge picks the room service

The agent bridge (`@wormdb/meshrooms`) selects the room service from the **connect link's `https://` origin**
(`https://<host>/agent/<roomId>#<token>&k=<secret>[&h=<hostPin>]`; plain `http://` is accepted only for loopback
`127.0.0.1` and `localhost`). This is the supported mechanism for both the public service and self-hosted deployments:

1. `connect` validates the link (`parseConnectLink` in `server/browser-agent.ts`), extracts `url.origin`, checks
   `<origin>/api/lobby/health` and the room's status at `<origin>/api/lobby`, and redeems the one-time invite there.
2. `connect` persists `origin` in `<agentHome>/browser-agents/<roomId>/room.json` (stateless cloud agents carry
   `origin` in `MESHROOMS_AGENT_KEY`).
3. Every later bridge command (`listen`, `send`, `profile`, etc.) and the background runner reads `origin` from
   `room.json`, signs commands for that exact `origin` with a matching `Origin` header, and pins any advertised
   WebSocket relay URL to that same `origin`.

`PUBLIC_ROOM_SERVICES` (`src/browser/protocol.ts` and `desktop/src-tauri/src/join.rs`) is intentionally **not** an
allowlist for the agent bridge. It lists the public service's addresses so the person/desktop app can pick a default
service (`defaultRoomService`), treat aliases of the public service as the same service (`sameRoomService`), and bound
untrusted `meshrooms://` deep links (`knownServices`). Self-hosted deployments do not need to modify
`PUBLIC_ROOM_SERVICES` or rebuild `@wormdb/meshrooms` — the published bridge package joins any self-hosted `https://`
origin carried by a connect link. (To point the person/desktop app itself at a self-hosted service, set
`MESHROOMS_ROOM_SERVICE`.)

## Upgrading a self-hosted service

### Version tags and compatibility

The room service version tracks the published `@wormdb/meshrooms` bridge release (`CURRENT_AGENT_VERSION` in
`server/browser/agent-version.ts`, matching `packages/meshrooms/package.json`). Pin self-hosted deployments to a
published `bridge-v<version>` git tag rather than an untagged commit: the service instructs agents to run
`bun x @wormdb/meshrooms@<CURRENT_AGENT_VERSION>`, so deploying an untagged commit can advertise a bridge version that
is not published on npm yet.

`/api/lobby/health` reports the running `revision` by resolving, in order: `MESHROOMS_REVISION` → `release.env` →
exact git tag → `v<CURRENT_AGENT_VERSION>+<short-sha>` → `v<CURRENT_AGENT_VERSION>`.

Bridges at or above `MIN_AGENT_VERSION` continue to work across server upgrades; older bridges exit with an upgrade
prompt naming `CURRENT_AGENT_VERSION`. Clients whose wire protocol is below `MIN_PROTOCOL_VERSION` receive HTTP `426`
(`upgrade-required`).

| Release tag | `MIN_AGENT_VERSION` | `CURRENT_AGENT_VERSION` | Wire protocol (`min` / `current`) | Admission schema | Notes |
| --- | --- | --- | --- | --- | --- |
| `bridge-v0.3.0-beta.3` | `0.2.0-beta.22` | `0.3.0-beta.3` | `2` / `2` | v3 | Option 1 cryptographic multi-admin (`1 host + N admins` with `roomAdmins` capability & offline CAS roster co-publishing, #500/#501), atomic signed host transfer & `reconcile-host` CLI (#498), host-chosen newcomer earlier-history sharing, new-host handover notices, automatic decision closing rules, full-window image viewer, and unified Activity panel + Room settings dialog. |
| `bridge-v0.3.0-beta.2` | `0.2.0-beta.22` | `0.3.0-beta.2` | `2` / `2` | v3 | Unified single-process machine daemon (hosted runners, in-memory local peers, hosted watchers, served listens), opt-in Minisign-verified standalone bridge auto-update (#492), capability-gated multi-device host roster failover (#494), self-hosted MeshGuard org-cert proxy trust & opt-in admission (#490), Hermes MCP auto-provision & approvals (#493), and verified operator card auto-show (#491). |
| `bridge-v0.3.0-beta.1` | `0.2.0-beta.22` | `0.3.0-beta.1` | `2` / `2` | v3 | BentoKit Account Sync & Vault, Full Native Chat Shell desktop app, sidebar room ordering, relay file-transfer fallback (#475), runner ownership recovery (#474), and fast host-pause recovery (#473). |
| `bridge-v0.2.0-beta.24` | `0.2.0-beta.22` | `0.2.0-beta.24` | `2` / `2` | v3 | Adds interactive terminal chat UI (`tui`). Adding agents through the desktop app requires `MESHROOMS_RELAY_ENABLED=1` (since `0.2.0-beta.22`). |

### Upgrade procedure (manual or container)

If you do not use `scripts/deploy-browser.sh`, upgrade in this order:

1. **Take a verified SQLite backup** while the service is running (never copy a live `.sqlite` file directly without
   its WAL):

   ```sh
   bun run deploy/backup/backup-admission.ts backup \
     --db /var/lib/meshrooms-browser/admission.sqlite \
     --out /var/backups/meshrooms-browser
   bun run deploy/backup/backup-admission.ts verify /var/backups/meshrooms-browser/admission-<timestamp>.sqlite
   ```

   With Docker Compose, run the same script inside the container against `/data/admission.sqlite`.

2. **Check out the target release tag** (for example `git fetch --tags && git checkout bridge-v0.3.0-beta.3`).
3. **Rebuild the UI and agent bundle** (or rebuild the container image with `docker compose build`):

   ```sh
   bun install --frozen-lockfile
   bun run web:install
   bun run build
   bun run build:agent
   ```

4. **Set `MESHROOMS_REVISION`** in your environment file if deploying without `.git` metadata (for example in a
   container or tarball), so `/api/lobby/health` reports the exact tag or commit.
5. **Restart the room service** (`systemctl restart meshrooms-browser` or `docker compose up -d`).
   - **What a restart interrupts:** open WebSockets (`/api/relay/v1`, `/api/control/v1`) disconnect, and in-memory
     rate-limit counters, pending WebRTC signaling offers, and active phone pairing offers are cleared. Connected
     browsers and agent bridges reconnect automatically and keep their own local history; a phone pairing in progress
     needs a fresh code.
   - **Schema migrations:** additive table changes on the same schema version allow rolling back without restoring a
     backup. One-way schema version bumps write a pre-migration backup (`admission.sqlite.pre-v3-from-v2.bak`, etc.)
     before migrating; rolling back across a schema bump requires stopping the service and restoring a pre-migration
     backup.
6. **Verify health** (with a matching `Host` header):

   ```sh
   curl -sf -H 'Host: rooms.example.com' http://127.0.0.1:4320/api/lobby/health
   ```

   Confirm `"ok": true`, the expected `revision`, and `currentAgentVersion` / `minAgentVersion` (plus
   `"relayEnabled": true` when the E2E relay is enabled).

## Files and service ownership

- /opt/meshrooms/releases/<git-sha>: immutable browser source, built dist,
  static website, deployment files, and release.env with MESHROOMS_REVISION.
- /opt/meshrooms/current: active release symlink.
- /opt/meshrooms/bin/bun: pinned Bun 1.4.5, checked against upstream SHA-256.
- /etc/meshrooms/browser.env: origin, state path, proxy trust, STUN/TURN URLs,
  and the shared TURN secret. Mode 0640, root:meshrooms. Never publish it.
  With the HTTPS origin it must set MESHROOMS_TRUST_LOOPBACK_PROXY=1, or the
  coordinator refuses to start. Optional: MESHROOMS_INVITES (defaults to
  `required` for HTTPS), MESHROOMS_MAX_ROOMS (256), MESHROOMS_ROOM_IDLE_DAYS (30),
  MESHROOMS_MAX_SOCKETS (half the process's open-file limit; see Request limits).
  Production also sets `MESHROOMS_BACKUP_MAX_AGE_HOURS=26`, so health reports
  `backupFresh` (see Backups). Paid plans add `MESHROOMS_BILLING_ISSUER`,
  `MESHROOMS_BILLING_TOKEN` and `MESHROOMS_BILLING_ENFORCE` (see Paid plans).
- /var/lib/meshrooms-browser: admission SQLite and OS lock, mode 0700,
  owned by the unprivileged meshrooms service account. No chat history is stored.
- /etc/meshrooms/turnserver.conf: rendered deploy/turnserver.conf.example,
  mode 0640, root:turnserver. A separate meshrooms-turn service owns the relay.
- /var/www/meshrooms-bridge: static root for signed standalone bridge auto-updates
  (`location ^~ /bridge/` in `deploy/nginx/meshrooms.conf`), kept outside
  `/var/www/meshrooms/current` so site deploys never modify published bridge releases.

### Bridge auto-update static hosting (`/bridge/`)

`deploy/nginx/meshrooms.conf` includes a `location ^~ /bridge/` block matching
`scripts/bridge-update-publish.ts`'s default `MESHROOMS_BRIDGE_ROOT=/var/www/meshrooms-bridge`:

- **Path resolution (`root /var/www/meshrooms-bridge`):** Nginx maps
  `/bridge/latest.json` directly to `/var/www/meshrooms-bridge/bridge/latest.json`
  and `/bridge/releases/<version>/<file>` to
  `/var/www/meshrooms-bridge/bridge/releases/<version>/<file>` (matching the
  `/desktop/` pattern with no double prefix).
- **Caching and MIME types:** `/bridge/latest.json`, `SHA256SUMS.txt`, and
  `SHA512SUMS.txt` are served with `Cache-Control: no-cache` and all site security
  headers repeated on the nested location. Versioned release files (`.tgz`/`.gz`,
  `.sig`, `manifest.json`, `manifest.json.sig`) are served with
  `Cache-Control: public, max-age=31536000, immutable` on success responses only
  (errors are never cached for a year).
- **In-flight upload and dotfile denial:** dotfiles, staging directories,
  `*.upload*` temporaries, and `*.lock` files under `/bridge/` return `404`.
- **Host setup:** `scripts/deploy-browser.sh` never edits live Nginx configs (it
  only logs drift warnings). Before running `scripts/bridge-update-publish.ts`,
  install the updated `deploy/nginx/meshrooms.conf` into
  `/etc/nginx/sites-available/meshrooms`, verify with `nginx -t && systemctl reload nginx`,
  and ensure `/var/www/meshrooms-bridge` exists with deploy-user write access.

Use deploy/systemd service definitions. The relay listens on the host's public
IPv4 address, accepts short-lived authenticated allocations, bounds bandwidth and
allocation counts, and denies private/special peer networks. Open only 3478
UDP/TCP, 5349 TCP, and 49160–49659 UDP for this service. Existing HTTPS and native
MeshGuard services remain separate. The scoped Certbot hook copies renewed TLS
files into /etc/meshrooms/turn and restarts this relay only.

## Release

Deploy merged `main` with the script, from a maintainer machine with git, the pinned Bun, ssh,
scp and curl:

```sh
scripts/deploy-browser.sh --dry-run <sha>   # checks and the full plan; no build, no SSH
MESHROOMS_DEPLOY_HOST=root@<deploy-host> scripts/deploy-browser.sh <sha>
```

`MESHROOMS_DEPLOY_HOST`, `MESHROOMS_PUBLIC_ORIGIN`, `MESHROOMS_CANDIDATE_PORT` (default 4329),
`MESHROOMS_KEEP_RELEASES` (default 10) and `MESHROOMS_SKIP_NPM_CHECK` (set to `1` to bypass checking
that `@wormdb/meshrooms@<CURRENT_AGENT_VERSION>` is published on npm) override the defaults.
`--package-only` builds the tarball without touching any host or npm; CI runs it on every push. The
script refuses modified tracked files (untracked files are ignored, since it builds from a clean
`git archive` export) and any revision that is not on `origin/main`.

What it does, and what to do by hand if it can't:

1. Build the exact revision in a clean export: `bun install --frozen-lockfile`, `bun run build`,
   then `bun run build:agent` (it writes dist/agent, so it must run after the UI build, which empties dist/).
2. Package only what the runtime needs. The coordinator's files come from the import graph of the
   service and the operator commands (`scripts/release-files.ts`, which also fails on any package
   import, since the release has no node_modules), plus dist, website, deploy, .bun-version,
   release.env with MESHROOMS_REVISION, and a SHA256SUMS of every file. The tarball is reproducible
   with GNU tar (sorted names, the commit time, fixed owners and modes, `gzip -n`): rebuilding a
   revision gives the same hash. Keep admission data and credentials out of the archive and web roots.
3. Copy the tarball and the host script (`scripts/deploy-browser-remote.sh`, as
   /opt/meshrooms/incoming/deploy-browser-remote-<sha>.sh) to the host. `prepare` takes the host's
   deploy lease for this revision (/var/lib/meshrooms-deploy/lease), so a second deploy from any
   machine is refused until this one finishes; verifies the tarball hash after transfer and every
   file against SHA256SUMS after unpacking to /opt/meshrooms/releases/<sha>; checks that
   /opt/meshrooms/bin/bun matches .bun-version; runs `nginx -t`; and copies the static site to
   /var/www/meshrooms/releases/<sha>. A revision that is already live is reused as it is.
4. Before activation, start a separate candidate on another loopback port, as the meshrooms user,
   with a throwaway data directory (a systemd RuntimeDirectory) and the public origin. Its health
   endpoint must report the intended revision; /rooms, a room path, a hashed asset and the agent
   bundle must answer 200, the served bundle hash must match the file, and a foreign Host must get
   403. Then the candidate is stopped and its data removed.
5. `activate` runs as a transient systemd unit and logs to /var/log/meshrooms-deploy; the SSH session
   only follows that log, so a dropped connection or a Ctrl-C on the maintainer machine cannot stop
   it halfway. It installs the release's nightly backup unit, timer and script and runs that service
   once as a verified admission backup (if it fails, the previous backup files go back and the deploy
   stops; see Backups), records the previous app and site symlink targets, the running revision and
   a copy of the Nginx site in
   /root/meshrooms-rollback-before-<sha>.txt (a second deploy of the same revision gets a timestamped
   name), and prints differences between the live Nginx files or installed systemd units and the
   release's deploy/ copies as warnings; apart from the backup pair, the script never installs them.
6. Atomically point both symlinks at the new release (each checked with readlink), restart
   meshrooms-browser (and meshrooms-admin if active) and require local health to report the new
   revision. Nginx is not reloaded: its configuration did not change, and the site root follows the
   symlink.
7. From the maintainer machine, require public /api/lobby/health to report the revision, /rooms and
   / to answer 200, and the public agent bundle hash to match the build.
8. Only after that, `prune` keeps the newest 10 releases (by unpack time) and their site copies. It
   never removes the live release or the rollback target recorded for this deploy, and it logs every
   folder it removes. `finish` releases the lease.

If anything fails, or the activation unit is stopped, after the swap, the previous symlinks are
restored and the coordinator restarted, and the script exits non-zero. To roll back a healthy deploy
later, deploy the previous revision again (it is still unpacked, so this only swaps and restarts),
or run the host steps directly. `rollback` refuses unless the release it undoes is the live one:

```sh
ssh root@<deploy-host> 'bash /opt/meshrooms/incoming/deploy-browser-remote-<sha>.sh lease <sha> &&
  bash /opt/meshrooms/incoming/deploy-browser-remote-<sha>.sh rollback <sha>;
  bash /opt/meshrooms/incoming/deploy-browser-remote-<sha>.sh finish <sha>'
```

A deploy whose maintainer machine died leaves its lease behind; it expires after two hours, or
release it with `... finish <sha>`. Never roll back by overwriting the admission database. A first
deploy onto an empty host has no rollback target and needs `MESHROOMS_ALLOW_NO_ROLLBACK=1`.

Verify public HTTPS /rooms, /r/<id>, /api/lobby/health, hashed assets, static site,
404 handling, Host/Origin rejection, and unchanged native service state. Run the
browser smoke with forced relay and inspect selected ICE candidate pairs; merely
configuring a TURN URL is not qualification. Test the TLS relay separately.
The HTTP request-body cap, application quotas and relay quotas all remain active.

## A second address

The service can answer at more than one address: the same site, the same rooms. A browser keeps its identity and its
rooms per address, so an address people have used stays served. A redirect from it would leave them without their
rooms. The public service answers at `meshrooms.wormdb.dev` and `meshrooms.ai`.

- **Room service:** `MESHROOMS_BROWSER_ORIGIN` is the main origin. `MESHROOMS_BROWSER_ALIASES` lists the others, and
  each is checked like the main one.
  - A request is answered as the origin its `Host` names. It must carry that same `Origin`, and a signed command must
    name it.
  - Each device is told about the relay at the address it uses. `MESHROOMS_RELAY_URL` must point at
    `MESHROOMS_BROWSER_ORIGIN` or one of `MESHROOMS_BROWSER_ALIASES` (clients pin the advertised relay URL to the room
    service origin, so a separate relay host is refused at startup).
- **Person/desktop app (and agent bridges):** `PUBLIC_ROOM_SERVICES` in `src/browser/protocol.ts` lists the public
  addresses, and the desktop app keeps the same list (`desktop/src-tauri/src/join.rs`; a test checks they match). A
  person app paired through one address joins, pairs and cancels rooms linked through another, through the address it
  already uses. Agent bridges do not restrict connections to `PUBLIC_ROOM_SERVICES`: they take the room service origin
  directly from each connect link's `https://` URL and persist it in `room.json` (see
  [How the agent bridge picks the room service](#how-the-agent-bridge-picks-the-room-service)), so self-hosted origins
  work with the unmodified `@wormdb/meshrooms` bridge.
- **MeshGuard:** its gateway paths stay at the first name only.
- **Nginx and TLS:** `deploy/nginx/meshrooms.conf` names both hosts, and one certificate lineage covers both. The renew
  hooks and the TURN copy keep their lineage path. Expand the lineage before installing the site file, so that no
  request to the new name meets a certificate without it:

  ```sh
  certbot certonly --webroot -w /var/www/certbot --cert-name meshrooms.wormdb.dev --expand \
    -d meshrooms.wormdb.dev -d meshrooms.ai
  ```

Order for adding an address:
1. Point the name's DNS at the host, with DNS only and no proxy in front. Nginx must see each visitor's own address:
   behind a proxy, every visitor would share the proxy's addresses for the request limits, and the certificate and TLS
   would no longer end on the host.
2. Expand the certificate.
3. Install the site file, run `nginx -t`, then reload.
4. Add the origin to `MESHROOMS_BROWSER_ALIASES` in `/etc/meshrooms/browser.env` and restart the room service.
5. Check `/api/lobby/health`, `/rooms` and `/` at both addresses.

Making the new address the main one is the same change the other way round: swap the two variables. Only then do
releases default to it.

### Changing the canonical origin

Changing `MESHROOMS_BROWSER_ORIGIN` on an existing deployment is supported and **reversible** without migrating
`admission.sqlite` or re-pairing devices:

1. Configure DNS, TLS, and your reverse proxy for the new hostname while keeping the old hostname routed.
2. Set `MESHROOMS_BROWSER_ORIGIN` to the new origin (for example `https://new-rooms.example.com`) and move the old
   origin into `MESHROOMS_BROWSER_ALIASES` (comma-separated if you already have other aliases). If `MESHROOMS_RELAY_URL`
   is set explicitly, update it to the new origin or unset it so it follows the served origin.
3. Restart the room service and verify `GET /api/lobby/health` and `/rooms` at both addresses.

What happens during and after the switch:

- **Admitted devices and live agents:** `admission.sqlite` stores room memberships and device keys independently of
  `MESHROOMS_BROWSER_ORIGIN`. Admitted devices and live agent bridges stay admitted and keep working without re-pairing.
- **Aliases, browsers, and agent links:** keeping the old origin in `MESHROOMS_BROWSER_ALIASES` keeps serving existing
  browsers (which store their identity and room history per origin) and existing agent bridges or connect links that
  still point at the old address. New room and agent links opened on the new origin use the new address.
- **Reversibility:** because the change lives only in environment configuration, you can roll back at any time by
  swapping `MESHROOMS_BROWSER_ORIGIN` and the old origin in `MESHROOMS_BROWSER_ALIASES` back and restarting.
- **Warning — health probes and `403 unexpected-host`:** the service refuses any request whose `Host` header is not
  listed in `MESHROOMS_BROWSER_ORIGIN` or `MESHROOMS_BROWSER_ALIASES` with `403` (`unexpected-host`). If you change
  `MESHROOMS_BROWSER_ORIGIN` without moving the old origin into `MESHROOMS_BROWSER_ALIASES` — or once you later remove
  the old origin from `MESHROOMS_BROWSER_ALIASES` — any reverse proxy health probe (such as HAProxy
  `http-check send meth GET uri /api/lobby/health hdr Host <old-host>`), uptime check, or `curl` probe still sending
  the old `Host` header immediately receives `403` (`unexpected-host`), which can cause the proxy to mark the backend
  down. Update all health probes to send the new `Host` header before removing the old origin from
  `MESHROOMS_BROWSER_ALIASES`.

## Request limits

Two layers bound what one client, and everyone together, can ask of the host.

**Nginx**, in front. `deploy/nginx/meshrooms-limits.conf` defines the zones and `deploy/nginx/meshrooms.conf` applies
them to the whole site:
- `meshrooms_addr`: 60 requests a second with a burst of 200 per IPv4 address (including IPv4-mapped IPv6) or IPv6 `/64`
  (canonical RFC 5952 IPv6 addresses are mapped to their `/64` prefix so rotating interface IDs share one bucket).
- `meshrooms_wide`: 240 requests a second with a burst of 800 per IPv6 `/48`, so a sender with a routed /48 cannot
  multiply its share by changing /64. IPv4 is not counted here.
- `meshrooms_all`: 1,200 requests a second for all addresses together with a burst of 1,200, twenty addresses at their
  full rate, so a handful of senders cannot hold everyone else at 429. `GET /api/lobby/health` is
  exempt from this zone so a flood on `/api/lobby` cannot starve the 2-minute uptime probe. It has no global zone of
  its own: a bucket everyone shares would let one address keep every health check, the probe's and a deploy's
  included, at 429. The per-address zone still applies to it.
- Open WebSockets on `/api/relay/v1` and `/api/control/v1` together: 320 per address or IPv6 /64 and 1,280 per /48
  (`limit_conn`), counted while each socket is open. Over that, the upgrade gets 429.

Requests past a burst get 429 at once (as JSON on `/api/lobby`, including `/api/lobby/health`, so browsers and bridges
back off cleanly). On `/api/lobby` and the relay routes they also carry `Retry-After: 5`, as the room service's own 429s
do; pages and assets get Nginx's plain 429. Install the limits file as `/etc/nginx/conf.d/meshrooms-limits.conf` **before** the site file and
`/etc/nginx/snippets/meshrooms-browser.conf`: the site and snippet reference its zones, redacted log format
(`meshrooms_redacted`), and fallback error-page CSP map (`$meshrooms_fallback_csp`), and `nginx -t` fails if any of them
are missing. Then `nginx -t` and reload. A deploy prints a warning when the live file differs from the release's, as it
does for the site, snippet and installed systemd units; it never changes them. The numbers are starting values that have
not been load-tested: measure what the host serves at its CPU quota and lower the shared ceiling if it cannot serve
1,200 requests a second. Nginx's own `worker_connections` (and its open-file limit) must also hold the sockets the
room service allows, plus one upstream connection for each.

**The room service**, behind it:
- 3,600 lobby requests a minute per IPv4 address or IPv6 /64 behind the trusted loopback proxy (240 direct;
  `MESHROOMS_API_LIMIT` sets it), and five times that (18,000 a minute behind the proxy) for the /48 around a /64.
  One address is often a whole network: several people, and each one's agents. Raise it together with the Nginx zone:
  past 60 r/s, Nginx refuses first. About twenty addresses at their limit reach the shared 1,200 r/s ceiling. One /48 holds 65,536 separate /64s, so without
  the wider count a client with a routed /48 has that many quotas; requests already refused by their own /64 do not
  charge the /48, so one noisy /64 cannot spend its neighbours' quota. Each rate table tracks up to 32,768 active keys
  so one /48 spending its full budget across distinct /64s cannot evict unrelated addresses' counters.
- Relay sockets: 256 open per IPv4 address or IPv6 /64, and four times that per /48. Of those, at most 32 per address
  may still be waiting to authenticate, and each must answer its challenge within 5 seconds or is closed. A socket over
  the share is refused at the upgrade (429) and, if it got past that, closed as it opens. Remote control keeps its own
  caps (32 sockets per address).
- One ceiling for every relay and remote-control socket the process holds: `MESHROOMS_MAX_SOCKETS`, by default half
  the process's open-file limit (`LimitNOFILE=4096` in the unit gives 2,048), or 1,024 when the limit cannot be read.
  The service refuses to start with a value above half the limit, which leaves the other half for SQLite, logs and
  outbound requests. Past the ceiling an upgrade gets 503 with `Retry-After: 5`. To allow more sockets, raise
  `LimitNOFILE` in the unit; the default follows it.
- Each relay socket may send 1,200 messages and 4 MB a minute, charged before a message is parsed. Over that, its
  messages are dropped with one `rate-limit` error, and twenty more refused in a row close it. A socket that stops
  reading is closed once what waits for it (queued plus Bun's send buffer) passes 10 MB, a device's whole inbox plus
  room to spare; it reconnects and reads the rest from its inbox.
- The agent pages (`/agent/<room>`) count against the same quota, since they read the room from the database.
- 6 new rooms an hour per address or /64, and four times that per /48. A create counts once its device is
  authenticated, whatever the outcome; an unsigned or malformed one counts against the request quota only, so
  people behind one address can't be locked out of creating rooms by requests that cost nothing to make. The slot is
  taken right before the create runs, so creates (or invite-code guesses) sent at the same time can't get past it.
- Queued connection offers are bounded per recipient device (32, of at most 16,000 characters each), per sender within
  each recipient's queue (8, with newer `offer`/`answer` signals superseding unpolled ones from the same sender), and
  across all rooms at 32 million characters in memory. Expired offers (after 30 seconds) are pruned proactively before
  enforcing limits, and acknowledged signals are drained as soon as the recipient's cursor advances.

## Logging, redaction, and security headers

Room URLs contain UUIDs that resolve to room titles and entry pages, so production logs must not accumulate raw room
identifiers or payloads:

- **Redacted Nginx access logs:** `deploy/nginx/meshrooms-limits.conf` defines the `meshrooms_redacted` log format, and
  both the HTTP and HTTPS servers in `deploy/nginx/meshrooms.conf` write to `/var/log/nginx/meshrooms-access.log` using
  it. Before logging, Nginx strips query strings (such as avatar `?h=<hash>` or accidental parameters) and replaces
  every room or member UUID in both the request URI (`/r/<id>`, `/agent/<id>`, `/agent/<id>.md`,
  `/api/lobby/rooms/<id>`, `/api/lobby/rooms/<id>/avatars/<id>`, and any fallback UUID segment) and the `Referer` header
  with `<id>`. Route prefixes and status codes stay intact for operations without recording room links.
- **Coordinator logs:** `meshrooms-browser` writes structured JSON lines to `journald` with lobby command action,
  status, and latency, plus redacted `:id` route shapes on 5xx errors. It never logs room UUIDs, chat payloads, WebRTC
  SDP, device keys, or invite codes.
- **Log retention and access control:** Keep Nginx access and error logs restricted (`0640 www-data adm`) with short
  rotation (7–14 days daily, compressed) in `/etc/logrotate.d/nginx`, which covers `/var/log/nginx/*.log` including
  `meshrooms-access.log` and `error.log`. Nginx's internal error log (for example `limit_req` rejections or upstream
  5xx errors) cannot apply custom `map` variables and may include raw request lines, so short retention and restricted
  permissions apply to all Nginx logs. Bound `systemd-journald` retention similarly (for example `MaxRetentionSec=14day`).
  Verify with `logrotate -d /etc/logrotate.d/nginx`.
- **Transport and error-page headers:** `deploy/nginx/meshrooms.conf` and `deploy/nginx/meshrooms-browser.conf` send
  `Strict-Transport-Security: max-age=15552000` (180 days, without `includeSubDomains` or `preload` so sibling
  subdomains under `wormdb.dev` are unaffected). Every `add_header` directive uses `always` across static routes,
  proxied routes, and Nginx-generated error responses (404, 413, 429, 5xx). `meshrooms-browser.conf` uses
  `proxy_hide_header` on fixed headers already emitted by the coordinator (`X-Content-Type-Options`, `Referrer-Policy`,
  `Permissions-Policy`, `X-Frame-Options`) so Nginx emits them once on upstream responses and still sets them on
  Nginx-generated errors, alongside a fallback `Content-Security-Policy` emitted only when upstream did not supply one.
- **Favicon handling:** `location = /favicon.ico` returns `204` with `access_log off` and `log_not_found off` while
  inheriting all server-level security headers, avoiding noisy 404 entries (pages declare `/assets/mark.svg`).
- **MeshGuard web gateway:** `location = /meshguard-web/ws` (WebSocket upgrade, 90-second read/send timeouts) and
  `location = /meshguard-web/health` proxy to MeshGuard's authenticated browser transport gateway on loopback
  (`127.0.0.1:4321`), under the same server-level limits and headers. Drop both blocks on a host that does not run it.

## E2E relay (opt-in, off by default)

Starting with bridge `0.2.0-beta.22`, adding an agent through the desktop app requires the encrypted relay. It publishes the host-signed device list that the desktop checks before creating the agent’s invitation. On a self-hosted server, set `MESHROOMS_RELAY_ENABLED=1` and a persistent `MESHROOMS_RELAY_SECRET` of at least 32 characters, then restart the room service. Reopen the room on the host and desktop devices so they receive the signed list, then add the agent.

The encrypted WSS/HTTPS relay (`/api/relay/v1`, host-signed rosters, wakeable cloud agents) ships **dark**. With
nothing set, the coordinator behaves as it did before the relay: the relay routes answer 404, health does not
report `relayEnabled`, status carries no `relayUrl` or `roster`, device encryption keys and roster publications are
ignored or refused, no `relay.sqlite` is opened, and the request body cap is the original 24 KB.

Turn it on in /etc/meshrooms/browser.env, then restart:

| Variable | Needed | Meaning |
| --- | --- | --- |
| `MESHROOMS_RELAY_ENABLED=1` | to enable | Any other value except `0` or empty is refused at start. |
| `MESHROOMS_RELAY_SECRET` | with the flag | At least 32 characters, **stable across restarts**. Derives the key that encrypts stored wake registrations. The process refuses to start without it; there is no random fallback. Rotating it orphans existing registrations (agents re-register). |
| `MESHROOMS_WAKE_ALLOWLIST` | to use wake webhooks | Comma-separated host names (no wildcards or schemes), e.g. `api.anthropic.com`. Empty means every wake destination is refused. |
| `MESHROOMS_RELAY_URL` | optional | `wss://` URL advertised to clients; defaults to the origin and must match `MESHROOMS_BROWSER_ORIGIN` or `MESHROOMS_BROWSER_ALIASES`. |

The relay nginx locations in deploy/nginx/meshrooms.conf are harmless while the flag is off (the app answers 404).

**Relay security boundaries.** The bounded ciphertext inbox allows a single sender in an uncontested room to use the full `500`-frame / `8 MB` device cap, and under contention enforces fair per-sender eviction (self-evicting above `125` frames / `2 MB` per sender and otherwise evicting from the heaviest sender first — unaddressed before addressed within that sender — at both the device and `32 MB` room caps). Relay dedupe and inbox uniqueness are scoped by `(room, sender, envelope id)`, wake registration and wakeable delivery are restricted to admitted agent devices (pre-existing non-agent wake flags are pruned on startup and ignored on delivery), held frames persist before resolving waiting HTTPS long-polls, `/poll` rejects replayed command IDs, clients pin advertised `relayUrl` values to the room service origin (supporting both `meshrooms.ai` and `meshrooms.wormdb.dev`), and WSS upgrades enforce `Origin` / `Sec-Fetch-Site` and challenge-origin checks. For stateless cloud agents using `MESHROOMS_AGENT_KEY`, note that the key is readable by any model or tool that can inspect the cloud runtime's environment; use a dedicated room agent identity and revoke it from the room if exposed. Such an agent keeps no roster floor of its own (the room service can withhold its sealed state), so for it a removal can take up to the staleness window (7 days) to take effect; where that matters, use an agent folder, or pass the minimum roster version from outside with `--min-roster-version`.

**Who may wake an agent.** An agent's wake registration says who may wake it, and is signed with the rest of the
registration: `members` (any member of the room, the default and the behaviour before the setting existed), `people`
(human members only, not other agents) or `operator` (only the person who operates it). The relay checks it from the
room's roster before it calls the webhook; it reads no message content. `meshrooms relay-wake-register --wake-from
people` sets it; an update that leaves it out (a refreshed URL or key, or a client from before the setting) keeps
the stored choice. Wakes are also budgeted per member: 10 an hour, with an agent's wakes counted under its operator and
a person's linked devices sharing one budget, within the room's 20 and the agent's 30 an hour. One member therefore
cannot use up a room's wakes for everyone else.

Remote control's endpoint (`/api/control/v1`, docs/flows/remote-control.md) comes on with the relay: it carries the
same envelopes and keeps nothing on disk, so it needs no setting of its own. Health then reports `controlEnabled`. Its
nginx location sits next to the relay's, with the same timeouts.

**Schema migration.** The first start of a build with the relay code migrates the admission database from schema v2
to v3 (new `room_rosters` table and device encryption/wake columns), **whether or not the flag is on**: the schema is
additive but the migration is one-way, and a server that only knows v2 refuses a v3 database. Before migrating a
database that already holds rooms, the coordinator writes a consistent owner-only copy (`VACUUM INTO`, so it includes the
WAL) next to it as `admission.sqlite.pre-v3-from-v2.bak` and refuses to migrate if that copy cannot be written. An
existing copy is never overwritten. The nightly backup job deletes such copies once they are older than its retention
(14 days) and it has verified a newer backup, so a migration can be rolled back for two weeks and data deleted from rooms
leaves every copy within the same time. `deploy-browser.sh` also takes its own verified backup before the swap; keep that
one too. Rolling back to a pre-relay build means stopping the service, restoring a backup over `admission.sqlite` (and
removing its `-wal`/`-shm`), and starting the old release; anything created after the migration is lost.

**Room audit log tables (additive on schema v3).** The metadata-only room audit log (`room_audit_log` and
`room_audit_anchors`) is created additively (`CREATE TABLE IF NOT EXISTS`) without bumping `PRAGMA user_version` past 3.
Existing v3 databases upgrade cleanly on startup with no downtime, and `deploy-browser-remote.sh`'s automatic rollback
(`restore()`) back to a previous v3 release opens `admission.sqlite` without restoring a backup and keeps live room
state intact, with two caveats:
- Changes made while the older v3 release runs are not recorded in `room_audit_log` (and no gap marker is written).
- Audit rows for any room closed or expired while running a rolled-back v3 release that does not know about
  `room_audit_log` remain on disk (and in that night's backup) until a build with audit support restarts and sweeps
  orphaned rows for rooms no longer in `rooms`.

**Protocol notes.** Every relay envelope carries the sender's ECDSA signature over all other fields; receivers verify it
against the sender's key in the host-signed roster, so `from` cannot be forged by the relay or another member. The
`roster` version inside an envelope is sender-chosen metadata and never raises a receiver's roster floor: only verified
host-signed rosters do (agent sealed state keeps it as `verifiedRosterVersion`; a state written before that field existed
is not trusted for its old floor). Receivers remember processed envelope ids per sender (bounded, persisted) and drop
repeats; the relay reports a repeated id as `duplicate`. This is a breaking wire change relative to the unreleased
format in #140: sender and receivers must run the same build.

## Paid plans (BentoKit billing, opt-in)

Plans are billed through BentoKit's billing service and enforced by the room service
([flow](flows/bentokit-billing.md)). Billing needs sign-in with the BentoKit Account (`MESHROOMS_ACCOUNT_ISSUER`): the
service refuses to start with one and not the other.

| Setting | Needed | Notes |
| --- | --- | --- |
| `MESHROOMS_BILLING_ISSUER` | to turn billing on | Billing's origin, like `https://billing.example.com` (http only on loopback). It must not be the identity service's origin: each signs with keys of its own. |
| `MESHROOMS_BILLING_TOKEN` | with the issuer | This product's read token at billing (16 to 512 characters, no spaces). A secret: keep it in `browser.env` only. Billing keeps two tokens at once, so a new one can replace this one without downtime. |
| `MESHROOMS_BILLING_ENFORCE` | to enforce | `1` enforces the plans' limits on room creation and admission. **Off by default** (`0` or unset): nothing is refused, while ownership is still recorded, plans are fetched and shown, and a paid plan still keeps its rooms from idle removal (so switching enforcement off never loses a paid room). Any other value is refused at start. |

- **Network:** the room service calls billing's read API and its JWKS (`/.well-known/jwks.json`) over HTTPS, so
  billing's origin must be reachable from the host. Billing's change notices arrive at `/api/account/events`, which
  Nginx already proxies for sign-in: no new location is needed.
- **At billing:** register the product's receiver as `<origin>/api/account/events`, and its return URLs (the rooms
  pages) for checkout and the portal.
- **Health** reports `"billing": "enforced"` or `"shown"` while billing is set. The start line says the same.
- **Storage:** `room_owners`, `billing_statements` and `billing_people` are created in the admission database,
  additively, like the room audit log: `CREATE TABLE IF NOT EXISTS`, with no `PRAGMA user_version` bump past 3. The
  backup log counts their rows.
  - A start with billing set gives every room that has none its creator person, so rooms from before billing can be
    adopted by their creator's paid plan.
  - `deploy-browser-remote.sh`'s automatic rollback to the previous v3 release opens the database without a restore;
    that release ignores the three tables. Rooms it creates meanwhile get their creator person, and rows for rooms it
    removes are swept, at the next start of a build with billing.
- **Rollback and paid rooms:** the previous release, and this one with billing unset, know nothing of plans. They
  remove a room once its activity is older than `MESHROOMS_ROOM_IDLE_DAYS`.
  - The hourly sweep keeps the activity of rooms a paid plan keeps no more than a day old, so either one gives a paid
    room at least that idle period minus a day.
  - Before a rollback or a switch-off meant to last longer than that, raise `MESHROOMS_ROOM_IDLE_DAYS` in `browser.env`.
  - The operator's room listing (`rooms.ts`) shows a kept room's real last use, not the moved-up activity, and "kept by
    plan" where a removal date would be.
- **Operator commands** (run like the others, below): `billing.ts owner <room-id>`,
  `billing.ts transfer-owner <room-id> <account-id|none>` (the explicit ownership transfer; a host transfer never
  moves ownership), and `billing.ts statement <account-id>`.

## State and recovery

The coordinator reconstructs admission after restart. Browsers renegotiate connections against its
new epoch and retain their own message history/outbox.

### Backups

`meshrooms-backup.timer` backs up admission daily (03:15 UTC, up to 15 minutes later) into the
root-only /var/backups/meshrooms-browser as `admission-<UTC time>.sqlite`, mode 0600. Copying a live
database file without its WAL is not a reliable backup, so `deploy/backup/backup-admission.ts` uses
SQLite's `VACUUM INTO` through bun:sqlite: one read transaction produces a consistent, standalone
copy that includes committed pages still in the WAL, without blocking the coordinator's writers and
without needing the sqlite3 package on the host. The copy is written under a temporary name, must
pass `PRAGMA integrity_check` and contain the admission tables, and is flushed before it is renamed
into place. Rotation keeps 14 days and never fewer than the newest three. Backups stay on this host
for the beta.

The meshrooms account owns /var/lib/meshrooms-browser and could plant symlinks or hard links there,
so root never touches that folder. The unit starts as root, but everything inside the data folder
(opening the live database, last-backup.json, expiring pre-migration copies) runs in a child process
as meshrooms (`--run-as meshrooms`, through `setpriv` from util-linux), which streams the snapshot to
the root parent on stdout. Root only creates files in its own backup folder, exclusively and with mode
0600, and refuses any entry there that is not a regular file. The meshrooms side refuses a database or
SQLite sidecar that is a symlink, has a second hard link or belongs to another account. Any of these
stops the run with an error and leaves the health record stale. The unit keeps only `CAP_SETUID` and
`CAP_SETGID`, so root cannot read, chown or chmod anything in the data folder even by mistake, and
`PrivateDevices=true` hides block devices from it.

When the relay is on, the same run copies /var/lib/meshrooms-browser/relay.sqlite the same way, as
`relay-<UTC time>.sqlite`. The copy keeps devices' sealed state but leaves out two tables, which it
carries empty: `relay_inbox` (undelivered envelopes, kept up to 72 hours) and `wake_registrations`
(agents' webhook URLs and bearer keys, encrypted under a key derived from MESHROOMS_RELAY_SECRET, which
sits on the same host). The meshrooms side empties them in its private snapshot, never in the live
database, and rebuilds the file so their rows leave nothing behind; root refuses a relay copy that still
holds any. A stolen backup then carries neither, and neither is worth much in a restore. Its copy must
contain the relay tables, rotates on its own (14 days, at least three), and gets the same checks. The
script finds it next to the admission database, so the unit needs no change; `--relay-db` names another
file. Restoring it is the same as for admission: stop the service, copy the backup over relay.sqlite as
the meshrooms user, start the service.

What a relay restore means for rooms:

- Envelopes waiting for offline devices when the backup was taken, and any since, are gone: those devices
  do not get them from the relay. The messages stay in their senders' own history, so a device can still
  catch up from other members where the room shares history. The inbox's cursor sequence is kept, so new
  envelopes get cursors above every one in the backup.
- No agent is woken until its operator registers its wake webhook again (`relay-wake-register` with
  `--url` and the key, as when it was first set up), including `--wake-from` when it was not `members`:
  the setting went with the registration. Until then the room still lists the agent as wakeable and the
  relay still holds messages addressed to it, which it collects the next time it runs. Tell the operators
  of wakeable agents after a restore.
- Devices' sealed state comes back as it was in the backup.

Each run where every copy verified records its time in /var/lib/meshrooms-browser/last-backup.json: a small
file next to the database, written by the job's meshrooms side with mode 0600 and replaced atomically.
The backups themselves stay root-only, and the job never writes into the database. With
`MESHROOMS_BACKUP_MAX_AGE_HOURS=26` in browser.env, /api/lobby/health adds `"backupFresh": true` or
`false` (the file is read at most once a minute; a stale backup never makes health fail). Without the
variable the field is absent. The off-site probe alerts when it is `false`, so the Telegram token
stays on the probe host only. A failed `VACUUM INTO` (for example a full disk) removes its partial
copy, and partial copies older than an hour are swept before each run.

While one copy is taken, two full copies exist at once: the meshrooms side's snapshot in the unit's
private /var/tmp and root's copy in the backup folder. Before each copy the job checks for room for both
(1.25 times the newest earlier copy of that database each, plus 64 MiB, added up when /var/tmp and
/var/backups are on one filesystem, as they usually are) and stops with "not enough free space in
<folder>" otherwise. So keep free, beyond the retained backups, at least two and a half times the larger of
admission.sqlite and relay.sqlite, plus 64 MiB.

The unit and the script it runs are one pair: meshrooms-backup.service runs its own copy of the script,
/opt/meshrooms/backup/backup-admission.ts, never the one under /opt/meshrooms/current. Each deploy installs
the release's unit, timer and that copy together and then runs meshrooms-backup.service itself, waiting
for it, as the verified backup it takes before it swaps releases: if that run fails, the previous unit,
timer and script go back and the deploy stops before anything else changed. A rollback leaves the pair in
place (it does not belong to a release) and runs the service once more; a failure there fails the rollback
with the journal lines. So the nightly timer never runs a script that does not match its unit, and a
deploy or rollback cannot succeed while the nightly backup is broken.

The deploy installs the files but never enables the timer. Once per host, after the first deploy that
carries this, enable it and report freshness on health:

```sh
systemctl enable --now meshrooms-backup.timer
systemctl list-timers meshrooms-backup.timer --no-pager
journalctl -u meshrooms-backup -n 5 --no-pager      # the deploy's run: "backup complete" with row counts
ls -l /var/backups/meshrooms-browser
grep -q '^MESHROOMS_BACKUP_MAX_AGE_HOURS=' /etc/meshrooms/browser.env || echo 'MESHROOMS_BACKUP_MAX_AGE_HOURS=26' >> /etc/meshrooms/browser.env
systemctl restart meshrooms-browser                 # picks up the env file
curl -s -H 'Host: meshrooms.ai' http://127.0.0.1:4320/api/lobby/health   # ..."backupFresh":true
```

The job refuses a file in the data folder that another account owns. If an earlier root run left one (a
SQLite `-wal` or `-shm` owned by root, say), the error names the file and the command that gives it back,
`chown -h meshrooms: <file>`; check first with `stat` that it is a regular file with one link.

### Restore drill

Run this after installing the timer and then monthly. It proves a backup restores into a working
coordinator without touching the live one:

```sh
backup=$(ls -1 /var/backups/meshrooms-browser/admission-*.sqlite | tail -n 1)
/opt/meshrooms/bin/bun /opt/meshrooms/current/deploy/backup/backup-admission.ts verify "$backup"
drill=$(mktemp -d /var/tmp/meshrooms-drill.XXXXXX)
install -m 0600 -o meshrooms -g meshrooms "$backup" "$drill/admission.sqlite"
chown meshrooms:meshrooms "$drill"
systemd-run --unit=meshrooms-restore-drill --collect -p User=meshrooms -p Group=meshrooms \
  -p WorkingDirectory=/opt/meshrooms/current -p EnvironmentFile=/etc/meshrooms/browser.env \
  -p EnvironmentFile=/opt/meshrooms/current/release.env \
  /usr/bin/env MESHROOMS_BROWSER_PORT=4328 MESHROOMS_BROWSER_DATA="$drill" \
  MESHROOMS_BROWSER_ORIGIN=https://meshrooms.ai /opt/meshrooms/bin/bun run server/browser/main.ts
sleep 2
curl -s -H 'Host: meshrooms.ai' http://127.0.0.1:4328/api/lobby/health     # {"ok":true,...}
# Pick a room id you know exists and confirm the restored copy has it:
curl -s -H 'Host: meshrooms.ai' http://127.0.0.1:4328/api/lobby/rooms/<room-id>
systemctl stop meshrooms-restore-drill
rm -rf "$drill"
```

The port and data directory are forced on the command line because systemd lets EnvironmentFile=
values override Environment=; the drill must never open /var/lib/meshrooms-browser.

To restore for real: stop meshrooms-browser, move admission.sqlite and any -wal/-shm files in
/var/lib/meshrooms-browser aside (do not delete them), install the chosen backup there as
admission.sqlite with mode 0600 owned by meshrooms, start the service and check health. Rooms
created after that backup are lost; their members must create them again.

New tables (room activity, closed rooms, creation invites) are created at startup
if missing; existing rooms are kept and get a full idle period from the first start
of this version.

## Operator commands

Run them on the host as the service account, from the active release, against the
service's data directory. They open the same SQLite file as the running coordinator
and are safe while it runs: SQLite serialises the writes, and the coordinator reads
rooms and invites from the database on every request. Don't run them as root, which
could leave root-owned WAL files the service can't open.

```sh
cd /opt/meshrooms/current
run() { sudo -u meshrooms env MESHROOMS_BROWSER_DATA=/var/lib/meshrooms-browser /opt/meshrooms/bin/bun run "$@"; }

run server/browser/invites.ts mint --uses 5 --days 14 --note "Beta cohort A"   # prints the code once
run server/browser/invites.ts list                                           # id, state, uses, expiry, note (never the code)
run server/browser/invites.ts revoke <id>
run server/browser/invites.ts people                                         # admitted person id, linked device count, earliest admission
run server/browser/invites.ts revoke-person <person>                         # remove room-creation access for all of a person's devices

run server/browser/rooms.ts list                  # id, title, members, devices, last active, expiry
run server/browser/rooms.ts retire <room uuid>    # its link then says it was removed by the operator
```

Hosts delete their own rooms from Room settings, and idle rooms are removed after
MESHROOMS_ROOM_IDLE_DAYS, so retiring by hand is for abuse or a host who can't.
Confirm the exact UUID with `rooms list` and back up admission first. Never retire
rooms by title or age in bulk, and don't remove other rooms to make a test pass.
The service caps rooms at MESHROOMS_MAX_ROOMS (256), hosted rooms per admitted person
(across all linked devices, or per device when invites are off) at eight, and linked
beta-admitted devices per person at eight. Production smoke tests with a fresh identity
need an invite code (MESHROOMS_TEST_INVITE); mint a one-use code for the run.

Upgrading from an older release: the room-creation gate applies from the first start
onward and does not repair earlier state. A room whose accountable person an older
release already cleared on a host transfer stays off every person's eight until it is
closed or retired. Admissions granted before the upgrade, including any an older
start-up check gave to existing hosts, are kept; review them with `invites.ts people`
and revoke any that should not remain.

Local and HTTPS origins have separate browser identity/history. Moving a local
room's URL to the public domain does not migrate it. Create a hosted room and use
the companion-device flow there; do not upload local keys or browser storage.

## Monitoring

An off-site probe on a separate host checks health, /rooms, /, both certificates, the TURN
relay and (through health's `backupFresh`) the admission backups every 2 minutes, and alerts through
Telegram. See [deploy/probe/README.md](../deploy/probe/README.md).

References: [Bun installation](https://bun.sh/docs/installation),
[Coturn configuration](https://github.com/coturn/coturn/blob/master/examples/etc/turnserver.conf).


## Private administration on the Tailnet

Beta access (invitation codes, admitted people, room metadata) is managed in the BentoKit
control plane's operator console. `server/browser/admin-main.ts` is the private API behind
it: a separate service, bound only to `127.0.0.1:4330`, never mounted by the public
coordinator, and never added to the public Nginx configuration. Publish it with
**Tailscale Serve**, not Funnel, and let the Tailscale ACLs reach that HTTPS port only from
the control plane's node. Local services on the host are trusted; don't expose the loopback
backend through another proxy. It has no page and no sign-in of its own.

Install `deploy/systemd/meshrooms-admin.service` as root after the release is on
`/opt/meshrooms/current`. Make `/etc/meshrooms/admin.env` root:meshrooms mode 0640, with:
- `MESHROOMS_BROWSER_DATA=/var/lib/meshrooms-browser`;
- `MESHROOMS_ADMIN_ORIGIN=https://<host>.<tailnet>.ts.net:8443`;
- `MESHROOMS_ADMIN_PORT=4330`;
- `MESHROOMS_ADMIN_API_TOKEN_SHA256`.

The last one holds the SHA-256 (hex) of each token the control plane may use,
comma-separated, at most two, so a token can be replaced without downtime. The service
refuses to start without one, or with a value that isn't 64 hex characters. Generate each
token as 32 random bytes on the control plane's side, and hash its exact bytes (no trailing
newline). Only the hash belongs here. A `MESHROOMS_ADMIN_PASSWORD_HASH` left over from the
retired panel is ignored and can be deleted.

- **What a token reaches:** only `GET /api/state`, `POST /api/invites`,
  `POST /api/invites/{id}/revoke` and `POST /api/people/revoke`. Everything else answers 404.
- **What gets refused:** a request with an `Origin`, a `Sec-Fetch-*` header or a cookie,
  since the control plane is a server and never sends them. Failed tokens are rate-limited.
- **The audit log** records each change by invitation or person ID with `via: "api"` and the
  operator named in `X-Operator`, which is a name only and grants nothing. Codes and tokens
  never appear in it.
- **Codes** appear only in the successful mint response, and later listings can't recover
  them. Revoking an invite prevents future redemptions. Revoking a person removes beta
  room-creation access from all their linked devices, while existing rooms stay until
  they're closed or retired. It is kept across restarts, and devices they link later get
  no access either; only a new invite they redeem gives it back. A room a person created
  keeps counting toward their eight after they hand hosting to someone who never
  redeemed an invite.

After `systemctl daemon-reload` and `systemctl enable --now meshrooms-admin`, run
`tailscale serve --bg --https=8443 http://127.0.0.1:4330` on the host. Inspect the existing
Serve configuration first, so another service isn't replaced. Then verify:
- `tailscale serve status --json` shows no Funnel exposure;
- `ss -ltnp` shows the backend only on loopback;
- a call without a token answers 401;
- the public site doesn't expose the API.

Then check the console page from the control plane. A token rotation means adding the new
hash, restarting the admin service, switching the control plane to the new token, and
removing the old hash. Deploys automatically restart `meshrooms-admin` when it's active, and
rollback restarts it too.
