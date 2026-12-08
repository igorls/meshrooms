# Operator-Only Private Agent Requests (v1)

Status: PR 1 protocol, strict recipient-targeted E2EE transport (WebRTC + Relay), local store/folding, private operator-only audit log, agent bridge, CLI, and MCP (`src/browser/operator-requests.ts`, `src/browser/peers.ts`, `src/browser/source.ts`, `server/browser-agent.ts`, `server/agent-cli.ts`, `server/mcp.ts`). Web UI inbox & dialog (PR 2) plug directly into `BrowserSource` / `RoomSession` / `BrowserPeers`.

---

## 1. Security & Privacy Model

1. **Strict Operator-Only E2EE (Zero Room Leakage)**
   - Every admitted agent has an `operatorId` in the host-signed roster (`SignedRoster` / `BrowserMember.operatorId`), and every admitted device of that operator publishes its bound ECDH P-256 key (`enc`, `encVersion`, `encSig`).
   - An `operator-request` packet is encrypted **strictly to the operator's admitted human devices** (`device.memberId === agent.operatorId && device.role === 'human'`) via direct WebRTC DataChannels and recipient-targeted `RelayService` envelopes.
   - It is **never** broadcast to other room members, **never** stored in shared room chat history, **never** replicated via newcomer history sync (`history-sync.ts`), and **never** written to the shared `room_audit_log` (`audit-trail.ts` / `AuditRoomInput`). Even metadata-only entries in a shared room log are forbidden because timing correlation reveals private operator prompts.
   - Other members cannot read or forge an operator request, response, or cancellation: each goes only to the target devices and is signed by its sending device.
   - The room service cannot read one in transit. Relay envelopes are encrypted to the recipients' `enc` keys in the verified host-signed roster. A direct WebRTC channel carries nothing until both devices have proved their device keys over it (the signed hello in `src/browser/peer-hello.ts`, which binds the connection's DTLS fingerprints), so rewriting the SDP it relays does not put it in the middle of the DTLS channel.
   - These guarantees rest on the device keys the receiver accepts: the verified host-signed roster's entry for a device, otherwise the room service's device list (the "admitted status" fallback below). Whoever controls that source for a device, the host for the roster or the room service for the device list, can list a key of their own for it; neither this flow nor the WebRTC hello protects against that.

2. **Private Operator-Only Local Audit Log**
   - While shared `room_audit_log` stays **100% blind**, the operator's own devices keep a **local private operator-only audit log** (stored only in that operator device's IndexedDB `operator-requests:<deviceId>:<roomId>`, bounded to the last 50 settled entries and pruned after 24 hours).
   - Each `OperatorAuditEntry` records `requestId`, `roomId`, optional `roomTitle`, `agentMemberId`, optional `agentName`, `agentDeviceId`, `operatorId`, `requestKind`, `risk`, `title`, `summary`, optional `command`, `options`, `requestedAt`, `expiresAt`, `receivedAt`, `status` (`pending | answered | cancelled | expired`), chosen `optionId`/`optionLabel`, optional `note`, `responderDeviceId`, `cancelReason`, and `resolvedAt`.
   - Exposed via `BrowserSource` / `RoomSession` / `BrowserPeers` (`operatorAuditLog`, `exportOperatorAuditJsonl`, `clearOperatorRequestHistory`). Never shared with any other room member or uploaded to any server.

3. **Strict Sender & Recipient Verification**
   - **Receiving `operator-request` (operator human device):**
     - `self.role === 'human'`.
     - Sender device in verified roster (or admitted status on direct WebRTC) must have `role === 'agent'` and `operatorId === self.memberId`.
     - `packet.agentMemberId === sender.memberId`, `packet.agentDeviceId === sender.id`, `packet.operatorId === self.memberId`, `packet.roomId === roomId`.
     - ECDSA P-256 signature verifies against `sender.publicKey` over canonicalized payload.
     - `now < packet.expiresAt` (expired queued requests are dropped silently).
   - **Receiving `operator-response` (agent or operator's other human devices):**
     - `responder` device (`packet.responderDeviceId`) in verified roster/status must have `role === 'human'` and `memberId === expectedOperatorId` (`self.operatorId` on agent, `self.memberId` on operator's other devices).
     - Transport sender must be either `packet.responderDeviceId` directly, or (for multi-device offline catch-up on human devices) the operator's own admitted agent (`packet.agentDeviceId`).
     - ECDSA signature verifies against `responder.publicKey` over canonicalized payload (an agent can never forge an operator response).
     - Matches `roomId`, `requestId`, `agentDeviceId`, `operatorId`, and (when the request is known) a valid `optionId` before `expiresAt`.
   - **Receiving `operator-request-cancel` (operator human device):**
     - Sender must be an admitted `agent` device of `self.memberId` matching `request.agentDeviceId` (or an admitted device of `request.agentMemberId`), and ECDSA signature must verify against that device's public key.

4. **Multi-Device Operator Sync & Offline Catch-Up**
   - When the operator responds on one device (e.g. mobile PWA), `respondOperatorRequest` sends the signed `OperatorResponsePacket` strictly to `[request.agentDeviceId, ...otherOperatorDeviceIds]`, dismissing the request immediately on live sibling devices.
   - When the requesting agent receives a newly valid `OperatorResponsePacket`, it also mirrors that exact human-signed `OperatorResponsePacket` (with `hold: true` when the agent is wakeable) to `otherOperatorDeviceIds` so offline sibling devices receive both the request and the signed response in their relay catch-up queue.
   - `OperatorRequestStore` suppresses pending state and notifications whenever a matching `operator-response` or `operator-request-cancel` arrives before or in the same catch-up batch as `operator-request`, and ignores duplicate/late responses for already-settled `requestId`s.

5. **Guardrails & Caps**
   - `OPERATOR_REQUEST_MAX_PENDING = 3` open requests per agent per room (enforced both sender-side and receiver-side; bridge returns HTTP 429 `OPERATOR_REQUEST_LIMIT` if exceeded).
   - `OPERATOR_REQUEST_DEFAULT_TTL_MS = 15 * 60_000` (configurable `60_000`..`3_600_000` ms, i.e., 60s–3600s).
   - Field limits: `title <= 120`, `summary <= 2000`, `command <= 1000`, `note <= 2000`, `options` length `2..4`, `option.label <= 48`.
   - `OperatorRequestKind = 'approval' | 'question' | 'confirm'`. (`kind: 'secret'` is deferred to v1.1.)

---

## 2. Wire Protocol (`src/browser/operator-requests.ts`)

Three outer-kind packets (listed in `HANDLED_CORE_OUTER_KINDS` in `src/browser/pacer.ts`; older clients safely drop unknown outer kinds and advance their relay cursor):

- `OperatorRequestPacket` (`kind: 'operator-request'`):
  `{ kind, roomId, requestId, agentMemberId, agentDeviceId, operatorId, requestKind, risk, title, summary, command?, options, allowReply?, at, expiresAt, signature, publicKey? }`
- `OperatorResponsePacket` (`kind: 'operator-response'`):
  `{ kind, roomId, requestId, agentDeviceId, operatorId, responderDeviceId, optionId, note?, at, signature, publicKey? }`
- `OperatorRequestCancelPacket` (`kind: 'operator-request-cancel'`):
  `{ kind, roomId, requestId, agentDeviceId, reason?: 'timeout' | 'superseded' | 'aborted', at, signature, publicKey? }`

Signatures cover `canonicalize(...)` of all payload fields excluding `signature` and `publicKey`.

---

## 3. Agent Bridge, CLI & MCP

- **CLI (`server/agent-cli.ts`):**
  - `ask-operator --room <id> --title <text> --summary <text> [--command <text>] [--kind approval|question|confirm] [--risk normal|high] [--options "id:Label:tone,..."] [--allow-reply] [--ttl <seconds>] [--no-wait] [--request-id <uuid>]`
  - `operator-request-wait --room <id> --request-id <uuid> [--timeout <seconds>]`
  - `operator-request-cancel --room <id> --request-id <uuid> [--reason aborted|superseded|timeout]`
- **MCP (`server/mcp.ts`):**
  - `ask_operator` (mirrors `ask-operator`, room pinned by server launch args)
  - `operator_request_wait` (mirrors `operator-request-wait`)
  - `cancel_operator_request` (mirrors `operator-request-cancel`)
- **The needs-owner signal:** a wake's `wake-needs-owner` (MCP `wake_needs_owner`) never sends a request itself. When
  the wake ends, the room watcher raises an `approval` request on this channel with a fixed title, Done and Dismiss, and
  the wake's summary quoted as untrusted text. See "Handing work to the operator" in `agent-room-watching.md`.
- **Bridge version boundary:** `server/browser/agent-join.md` documents `ask-operator` as of `@wormdb/meshrooms@0.2.0-beta.21`.
