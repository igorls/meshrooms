# Canvas Substrate: Revocation, Quarantine & Storage Quotas

This document describes the persistence, member-revocation, and storage-quota guarantees of `CanvasRoomEngine` (`src/browser/canvas/`).

## 1. Revocation Cutoffs & Disk-Backed Unfolded Quarantine

When a room host with canvas enabled removes a device (revoked or not, a handoff retirement included) and rotates the room epoch, the host includes per-device `canvasRevocationCutoffs` in the epoch's signed `key-grant`. A device removed more than once has one cutoff per removal; each record is judged by the held cutoff with the smallest epoch above its own, and a record none covers is taken while the device is listed and waits (verified, in the bounded pending buffer) while the roster names it removed and its cutoff has not arrived. A holder's `canvas-have` answers offer only the records it would take itself. Each cutoff binds the removed device's accepted canvas history up to `(epoch, seq, lamport)` in one of two modes:

1. **Exact mode (`<= 128` records):** the cutoff enumerates the exact `allowedCids` list. Any record whose `(epoch, seq, lamport, cid)` matches is accepted immediately; any post-cutoff or forged record is rejected with `VFS_EPOCH_UNAUTHORIZED`.
2. **Digest mode (`> 128` records):** the cutoff carries `contiguousCidDigest = SHA-256(cid_1 || ... || cid_cutoff)` covering the contiguous prefix `1..cutoff.seq` so `key-grant` stays compact and preserves the 1,536 B envelope headroom.

### Disk-Backed Unfolded Quarantine (`cvq:`)

In digest mode, a newcomer cannot verify `contiguousCidDigest` until every CID in `1..cutoff.seq` has arrived. To avoid both an in-memory byte ceiling and premature expiry on slow relays:

- **Unfolded KV staging:** each verified-signature prefix record is written unfolded to the room KV store under `cvq:<deviceId>:<cvseqHex12>:<cid8>` wrapped in `packLocalCanvasOp`, charged against the revoked member's own canvas byte share. RAM retains only compact `seq -> metadata` entries (~150 B/record; zero envelope payloads in RAM). Any corrupt or unreadable `cvq:` rows encountered at startup are deleted immediately so bytes are never orphaned.
- **Large prefixes & restart resilience:** because payloads live on disk in `cvq:`, prefixes well over 1 MiB (e.g., 140 × 6,000-character notes) verify without hitting an arbitrary RAM cap, and partial progress survives engine restarts via `loadMetadataAndHeads()`.
- **Idle-only TTL (`5 min`) preserved across restarts:** quarantine expiry tracks `lastProgressAt` (`CANVAS_REVOCATION_QUARANTINE_TTL_MS = 5 * 60_000`), persisted as `stagedAt` in each `cvq:` row's sealed metadata so restarting does not reset the idle clock. A slow relay delivering one record every few seconds over 15+ minutes continues making progress and verifies cleanly, while a stalled/abandoned partial prefix expires after 5 minutes of inactivity (including across restarts) and deletes its `cvq:` entries so a later sync round can restart from `cvseq = 1`.
- **Promotion ordering:** once the final missing prefix record arrives (whichever `seq` in `1..cutoff.seq` arrives last) and `computeRevocationPrefixCidDigest(prefixCids)` matches `cutoff.contiguousCidDigest`, the engine promotes the other staged entries from `cvq:` to `cvop:` + `cvidx:` (passing `replacesKeys: [qKey]` so quota accounting uses net byte delta) *before* storing that completing record. Promoting earlier staged records first keeps `receivedOrder` ascending and advances the room Lamport clock smoothly so prefixes whose Lamport span exceeds `VFS_MAX_LAMPORT_JUMP` (a Lamport distance of 10,000) never trigger a false Lamport-gap hold on the completing record. On digest mismatch, all `cvq:` keys for that device are deleted and the record is rejected with `VFS_EPOCH_UNAUTHORIZED`.

## 2. Known Trade-Off: Member Removal by a Host Without Canvas Enabled

If the room host does **not** have canvas enabled (for example, an older pre-Canvas build or a bridge started with the `MESHROOMS_CANVAS=0` operator off-switch) when removing a member and rotating the room epoch, the host's `key-grant` carries VFS cutoffs but omits `canvasRevocationCutoffs`.

Under this configuration, `CanvasRoomEngine` applies the following split behavior:

- **Existing canvas members** preserve canvas records from the removed device that they already held in local KV prior to removal (`ensureHydrated` folds already-stored local records without re-checking a missing cutoff), and reject any **new** inbound records claiming to be from the revoked device.
- **Newcomers joining after removal** have no local copy of the removed member's pre-removal records and no host-signed `canvasRevocationCutoffs` to distinguish legitimate pre-removal records from post-removal forgeries signed with the revoked device's old key. Consequently, newcomers reject inbound canvas records from the revoked device.

Round 10: with the removal marked `cut` in the roster, newcomers hold such records as pending (bounded, five minutes) rather than refusing them, and existing members do not offer them (they would not take them now), so the outcome below is unchanged.

**Resulting trade-off:** existing canvas members keep the departed member's pre-removal canvas work, while newcomers joining after a non-canvas host removes that member will see `0` records from that device and will not converge with existing members on those pre-removal objects.

This is a known pre-launch product trade-off. Closing the gap requires one of two product decisions before general availability:

1. **Host capability requirement:** once canvas ships broadly, require the room host to emit `canvasRevocationCutoffs` (either by enabling canvas cutoff signing unconditionally on all hosts or gating room canvas activation on host support).
2. **Peer-attested fallback cutoffs:** allow active canvas members to co-sign a fallback cutoff when the epoch host does not advertise canvas capability.

## 3. Canvas Storage Quotas & Fair-Share Isolation

Canvas records share the device's `hotKvMaxBytes` budget with chat and VFS, governed by layered ceilings in `src/browser/canvas/constants.ts` and `CanvasRoomEngine.assertCanvasRoomQuota`:

| Layer | Constant | Default Limit | Purpose |
| --- | --- | --- | --- |
| Room canvas share | `CANVAS_ROOM_MAX_BYTES` | `min(50% of hotKvMaxBytes, 16 MiB)` | Prevents canvas from crowding out chat or VFS on the same device. |
| Combined agent pool | `CANVAS_AGENTS_COMBINED_SHARE_FRACTION` | `50%` of room canvas share | Guarantees human members always retain at least `50%` of the room's canvas share regardless of agent count. |
| Per-agent pool cap | `getAdmittedAgentCount` / `CANVAS_AGENT_POOL_DEFAULT_SLOTS` | `min(perMemberCap, floor(agentPool / slots))` where `slots = admitted <= 1 ? active : max(active, min(admitted, active + 2))` (or `max(3, active)` when omitted); plus guaranteed floor `floor(agentPool / (2 * admitted))` reserved per remaining admitted agent when `admitted >= 2` | Divides active pressure dynamically so 2 active + 8 idle agents are not frozen to `1/10`, guarantees every late-starting admitted agent keeps at least a `1/(2 * admitted)` floor with zero lockouts (lone agent still reaches the full `40%` single-member cap when `admitted === 1`, wired on the bridge via `openBridgeVfsRuntime`), and notes that under storage pressure exact per-agent bytes above floor can vary with delivery order (bridges back off `canvas-have` on full-page `CANVAS_FULL` rejection until quota inputs change). |
| Connector label limit | `CANVAS_MAX_CONNECTOR_LABEL_CHARS` / `maxTextBytesForObjectType('connector')` | `<= 200` UTF-16 code units (e.g. `100` emoji) | Pre-validated in `connectObjects` and `updateObject` before emitting ops so oversized connector labels fail cleanly (`CANVAS_LIMIT_EXCEEDED`) instead of creating empty-label connectors; remote truncation in `fold.ts` avoids splitting UTF-16 surrogate pairs. |
| Single-member hard cap | `CANVAS_PER_MEMBER_SHARE_FRACTION` | `40%` of room canvas share | Prevents any single human member from monopolizing the room's canvas share. |
| Reserved room headroom | `CANVAS_RESERVED_HEADROOM_FRACTION` | `25%` of room canvas share; fair share = `roomShare / max(6, activeMembers * 2)` | Keeps room headroom available for honest members even if multiple other members fill aggressively. |

All quota checks track `cvop:`, `cvidx:`, `cvhead:`, `cvcommit:`, `cvshare:`, and `cvq:` keys on a per-key, per-member, and per-agent basis and reconstruct exact accounting on startup from persisted KV entries.

## 4. Bridge Activation & Durable Off Switch

Multiplayer Canvas is **enabled by default** on the agent bridge (`DEFAULT_CANVAS_ENABLED = true`) whenever Room VFS is enabled.

- **Foreground runs:** unset `MESHROOMS_CANVAS` (or empty) enables Canvas; `0`, `false`, `off`, or `no` disables it. Any other non-empty unrecognised value fails closed (Canvas disabled) and logs once.
- **Daemon-managed & desktop-launched runners (`vfs-config.json`):** `daemon start` and the desktop app isolate runner environments via `bridgeEnv()`, which strips inherited `MESHROOMS_*` variables. To persist a Canvas opt-out across daemon restarts, either pass `--no-canvas` to `connect`, `run`, `person-run`, or `bind`, or set `"canvasEnabled": false` inside `<roomDir>/vfs-config.json` (per room) or `<agentHome>/vfs-config.json` (per agent/person home). Precedence matches VFS: explicit flag (`--no-canvas` / `--canvas`) > `MESHROOMS_CANVAS` env > live `runner-alive.json` proof (`canvas` boolean) > `<roomDir>/vfs-config.json` > `<agentHome>/vfs-config.json` > default ON.
- **When Room VFS is disabled** (via `--no-vfs`, `MESHROOMS_VFS=0`, or `vfsEnabled: false` in `vfs-config.json`): daemon-started runners automatically receive `MESHROOMS_CANVAS=0` and run without Canvas; foreground runs automatically disable Canvas unless `MESHROOMS_CANVAS=1` or `--canvas` is explicitly forced on alongside disabled VFS, which refuses to start (`CANVAS_REQUIRES_VFS`).
