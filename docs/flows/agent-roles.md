# Agent Roles & Curator (Topic Moderator)

Status: two-layer architecture — server-side atomic role coordination (`server/browser/lobby.ts`, `src/browser/roles.ts`) + pure clockless P2P topic curation (`src/browser/topic-curation.ts`).

This document specifies **Agent Roles** for Meshrooms rooms, starting with the **Curator** role (non-destructive topic moderator), with an extensible role catalog (`curator`, `scribe`, `dispatcher`, `triager`, `reviewer`, `guardian`).

## 1. Golden Rule: Clean Two-Layer Split

Agent Roles cleanly separate **who should spend tokens coordinating work** (Layer 1, coordinator) from **what topic overlays exist in the room** (Layer 2, E2E P2P):

1. **Layer 1 — Server-Side Atomic Lease & Policy (`server/browser/lobby.ts` + `src/browser/roles.ts`):**
   - Exactly like message claims (`claim` in `server/browser/lobby.ts`), the room service coordinates host policy (`settings.curator`), operator opt-ins (`role-opt-in`), and a single-holder TTL lease (`role-lease`) with monotonic `epoch`.
   - The server sees **zero** message text, topic names, or curation ops — only which agent holds which role slot and until when on the server clock.
   - Because the server owns atomic mutual exclusion and presence/device tracking, failover happens cleanly on TTL expiry, explicit release, device removal (0 ms), or polling disconnect (`PRESENCE_MS`, 25 s) without clock-skew races.
2. **Layer 2 — Pure Clockless P2P Curation (`src/browser/topic-curation.ts`):**
   - **The P2P fold NEVER depends on the server lease, opt-ins, or `auto`/`manual` mode.**
   - Any admitted room member (human or agent, verified via the room roster) may sign `topic-assign`, `topic-merge`, or `topic-undo` packets over E2E encrypted channels.
   - The room server can never forge, inject, or veto a topic tag; E2EE remains pure.
   - Conflicting ops on a target or merge source resolve as a pure clockless join-semilattice: `(human > agent, revision, id)`.
   - Every device folds the same op set identically regardless of device clocks, arrival order, duplicates, or partial-subset compaction (`fold(compact(S) ∪ T) === fold(S ∪ T)`).

---

## 2. Layer 1: Shared Role Types & Room Service Protocol

### 2.1 Shared Types (`src/browser/roles.ts`)

```ts
export const AGENT_ROLES = ['curator', 'scribe', 'dispatcher', 'triager', 'reviewer', 'guardian'] as const;
export const ROLE_MODES = ['off', 'auto', 'manual'] as const;
export const ROLE_LEASE_TTL_MS = 5 * 60_000;

export type CuratorSetting = { mode: RoleMode; memberId?: string };
export type RoleLease = { role: AgentRole; memberId: string; epoch: number; at: number; until: number };
export type RoleOptIn = { role: AgentRole; memberId: string; optedIn: boolean; updatedBy: string; at: number };
```

Read-time UI/bridge helpers: `curatorSettingOf`, `activeRoleLease(leases, role, now)`, `eligibleCuratorIds(members, optIns, setting)`, and `isCuratorVacant(status, now)`.

### 2.2 Room Service Actions (`server/browser/lobby.ts`, `src/browser/protocol.ts`, `server/browser/http.ts`)

- **`settings` (`curator?: CuratorSetting`):**
  - Host-only (`isHost`). Moves automatically with `transfer-host` like `floor`.
  - `{ mode: 'off' }`: disables Curator and immediately lapses any active lease.
  - `{ mode: 'auto' }`: any opted-in agent in the room may acquire the Curator lease.
  - `{ mode: 'manual', memberId }`: pins a current room agent (validates member exists and is an agent with an admitted device), immediately lapses any previous non-pinned holder, and allows only `memberId` to hold the Curator lease.
- **`role-opt-in` (`{ role, memberId, optedIn }`):**
  - **`optedIn: true`:** Authorized **only** for the target agent's operator (`operatorId`) — even the room host receives `403` when attempting to opt in a guest operator's agent, ensuring a host can never spend another operator's tokens without consent.
  - **`optedIn: false`:** Authorized for the target agent's `operatorId`, the room host (`ownerId`), or the agent itself. Unrelated guests receive `403`.
  - Opting an agent out while `mode === 'auto'` immediately lapses its active lease.
  - Returns `{ roleOptIn }`.
- **`role-lease` (`{ role, release? }`):**
  - Agents only (`403` for humans).
  - **2096-proof server clock:** The server always computes `at = now` and `until = now + ROLE_LEASE_TTL_MS` itself, ignoring any timestamps or epochs sent in the payload.
  - **Policy checks:** Refuses with `409` if `mode === 'off'` (or non-`curator` role not yet enabled); refuses with `403` if `manual` pins another agent or if `auto` and agent is not opted in.
  - **Atomic single-holder exclusivity:**
    - If another live agent holds the lease, returns `{ roleLease: held }` without displacing it.
    - If the requester already holds the live lease, renews in place (`epoch` unchanged, `until = now + ROLE_LEASE_TTL_MS`).
    - If vacant (initial acquire, expired, released, device removed, or disconnected past `PRESENCE_MS`), increments `room.roleEpochs[role]` (`epoch + 1`) and grants `{ role, memberId, epoch, at: now, until: now + ROLE_LEASE_TTL_MS }`.
    - With `release: true`, releases only if the requester is the current holder (`{ roleLease: null }`); never displaces another holder.
- **`liveRoleLeases(room, now)` & `RoomStatus`:**
  - A lease holds only while `until > now`, policy/opt-in still permits the holder, the holder is still an agent with an admitted device in `room.devices`, and (if any device of that agent has polled `status`) at least one device has live presence (`at > now - PRESENCE_MS`).
  - `RoomStatus` surfaces live `roleLeases?: RoleLease[]` and `roleOptIns?: RoleOptIn[]` alongside `claims` and `settings.curator`.

### 2.3 Rollout & Bridge Compatibility

- `role-opt-in` and `role-lease` are new lobby command actions registered in `server/browser/http.ts` (`ACTIONS`) and `src/browser/protocol.ts` (`Command['action']`). Agents require a bridge release that supports these actions before electing/renewing Curator leases automatically.
- Older browsers and bridges (`0.2.0-beta.18` / `0.2.0-beta.19`) ignore the optional `settings.curator`, `roleLeases`, and `roleOptIns` fields on `RoomStatus` cleanly.

---

## 3. Layer 2: Pure Clockless P2P Topic Curation (`src/browser/topic-curation.ts`)

Every curation change is a device-signed P2P packet `{ body, signature }` synced in chunked unsigned envelopes `{ kind: 'topic-curation', roomId, ops: TopicCurationPacket[] }` (`TOPIC_CURATION_SYNC_CHUNK_CHARS = 15_000`). Original `message`, `task`, and `decision` packets are never mutated or deleted.

### 3.1 Wire Operations

- **`topic-assign`**: `{ kind: 'topic-assign', roomId, id, deviceId, memberId, at, targetKind: 'message'|'task'|'decision', targetId, topicTag: string | null, revision, reason? }`
- **`topic-merge`**: `{ kind: 'topic-merge', roomId, id, deviceId, memberId, at, sourceTopic, targetTopic, revision, reason? }` (`sourceTopic !== targetTopic`, `!targetTopic.startsWith(sourceTopic + '/')`)
- **`topic-undo`**: `{ kind: 'topic-undo', roomId, id, deviceId, memberId, at, scope: 'assign'|'merge', targetKind?, targetId?, sourceTopic?, undoneOpId?, revision, reason? }`

All UUIDs enforce strict lowercase RFC 4122 hex format (`isStrictUuid`); decision `targetId` accepts either a strict UUID or `<creatorUuid>:<decisionUuid>`.

### 3.2 Pure Clockless Join-Semilattice Fold & Strict Human Precedence

1. **Host-signed roster verification (fail-closed):** Callers pass the verified host-signed roster (`members` + **every `former` member and their role**) into `foldTopicCuration(ops, room)` so departed humans keep their historical tags and undo locks. Members listed without an explicit `role: 'human'` fail closed as `'agent'`. Members recorded as `'human'` in `former` are never retroactively demoted. Unknown authors are rejected during fold (`rejectedCount`) but retained during compaction until the device's roster catches up.
2. **Collision-safe, validated deduplication:** Every op is structurally validated (`validTopicCurationOpBody`, rejecting malformed/NaN revisions) inside admission, fold, and compaction. Ops are keyed by `(memberId, id)` rather than `id` alone so an agent reusing a human op's `id` can never shadow it; same-author equivocation breaks deterministically by canonical content (`cmpOp`).
3. **Two-tier ordering:** Per target `(targetKind, targetId)` and per `sourceTopic`, any valid **human** op strictly outranks all **agent** ops regardless of revision. Within each tier, ops compare purely by `(revision asc, id asc)`. *(Note: among agents, the highest revision and highest UUID win, so a misbehaving agent could pump a scope to revision `1,000,000` with `ffff…` against other agents; any human op still overrides it at revision 1.)*
4. **Strict human precedence (targets, exact merges, ancestor-prefix merges, and human ancestor vs. specific agent):**
   - Once a human explicitly assigns or undoes a target (`targetLockedByHuman`), **no agent `topic-merge`** (exact `design -> ui` OR ancestor prefix `team -> org`) may alter that item's effective topic.
   - **Human ancestor merge beats specific agent merge:** `longestMatchingAlias` checks all prefixes of a topic for a human merge before considering any agent merge, so human `team -> org` beats agent `team/design -> ui` for `team/design`.
   - Once a human signs `topic-undo` with `scope: 'merge'` on `team/design` (or `team`), no agent exact or parent-prefix merge may remap `team/design` or its descendants.
   - Once a human merge remaps an item's topic, no subsequent agent merge may hijack its destination on later hops.
   - `lockedByHuman` and `curatedByAgent` on `EffectiveTopicResolution` are strictly consistent (never both `true`).
5. **O(n) cycle-safe alias folding:**
   - Merge candidates fold with human merges first, then `(revision asc, opId asc, by asc)`.
   - Incremental mutate-and-rollback cycle checking tracks `targetedPrefixes` (all prefixes of active `targetTopic`s) paired with a strict-ancestor descendant index (`<= 2` strict ancestors per tag since `MAX_TOPIC_DEPTH = 3`), skipping descendant re-traces whenever no active alias targets the candidate's source prefix. Both 4,000 independent merges and 4,000-op hub fan-in fold in ~7 ms.
   - Prefix remapping (`source/child -> target/child`) validates with `isValidTopicTag` and clamps cleanly to `target` if remapping would exceed `MAX_TOPIC_DEPTH` (3) or `MAX_TOPIC_TAG_LEN` (80).

### 3.3 Order-Independent Admission, Top-K Merge Bound, Lifetime Retention & Partial-Subset Compaction

- **Active constants:** `MAX_MERGES_PER_MEMBER = 500`, `MAX_ALIAS_HOPS = 16`, `MAX_CURATION_REASON_LEN = 160`, `TOPIC_CURATION_SYNC_CHUNK_CHARS = 15_000`.
- **Deterministic per-member merge bound (`MAX_MERGES_PER_MEMBER = 500`):** Applied identically in admission, fold, and compaction as a pure function of the op set. After collapsing per `(scope, memberId)` by max `cmpOp`, each member retains at most the top `MAX_MERGES_PER_MEMBER` merge-scoped ops (`topic-merge` / `merge` undo) ordered by descending `cmpOp`. Because `cmpOp` is a strict total order monotone with per-scope superseding, top-K by `cmpOp` is an exact commutative, associative, idempotent join-semilattice (`topK(topK(S) ∪ T) === topK(S ∪ T)`), bounding 20,000-merge floods to 500 ops without arrival-order divergence.
- **Pure admission (`admitTopicCurationOps`):** Validates every op structurally, collapses per `(scope, memberId)` by max `cmpOp`, and applies the per-member top-`MAX_MERGES_PER_MEMBER` bound — **no** arrival-order revision-jump rejections, local cap lockouts, or unknown-author drops. Every device receiving the same valid ops holds the exact same set regardless of batch boundaries or arrival order.
- **Target- & topic-lifetime retention (`pruneTopicCurationOps(packets, liveTargets, liveTopics?)`):** Bounds room storage cleanly by dropping target-scoped (`topic-assign` / `assign` undo) ops whose message, task, or decision has left `liveTargets`. When `liveTopics` is provided (augmented with topics named by kept `topic-assign` ops), also drops any merge or merge-undo whose `sourceTopic` is neither in `liveTopics` nor an ancestor of any topic in the transitive closure of kept merges (up to `MAX_ALIAS_HOPS`, preserving exact and prefix-rewrite chains).
- **Op-only, clock-free partial-subset compaction (`compactTopicCurationOps(packets, room)`):** Never consults `at` and never evicts human undo locks. Keeps every winning target op (all human assignments & undos, winning agent assigns & undos, unknown-author target winners) plus each member's surviving top-`MAX_MERGES_PER_MEMBER` merge ops (automatically preserving all active aliases, human merge-undos, `cycleRejectedAliases`, and unknown-author merges), guaranteeing `fold(compact(S) ∪ T) === fold(S ∪ T)` for arbitrary partial subset `S` and late-arriving `T` — even across the 500-merge boundary.
- **Sync chunking (`topicCurationSyncChunks`):** Splits packets under `TOPIC_CURATION_SYNC_CHUNK_CHARS = 15_000` (below WebRTC's 20,000-char drop cap).

---

## 4. Backwards Compatibility with Older Peers

| Surface | Older Peer (`0.2.0-beta.18` / `0.2.0-beta.19`) | Behavior |
| --- | --- | --- |
| Live P2P `topic-assign` / `topic-merge` / `topic-undo` | `peers.ts` verifies signature, hits unknown `body.kind`, returns `false` | Safely ignored; connection and sync unaffected. |
| P2P sync envelope `{ kind: 'topic-curation' }` | `peers.ts` hits unknown outer `kind`, returns `false` | Safely ignored; board/decisions/reactions/history sync unaffected. |
| `RoomStatus.roleLeases`, `roleOptIns`, `settings.curator` | Optional fields on JSON response | Safely ignored by older browsers and bridges. |
| Original `message` / `task` / `decision` packets | Never mutated | Older peers see original `topicTag`; upgraded peers overlay curated topics deterministically. |
