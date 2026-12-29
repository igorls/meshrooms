/**
 * Room VFS peer transport, relay pacing, anti-entropy sync, pre-attach frame buffering,
 * and host Epoch-1 bootstrap / revocation rotation / key grants for `BrowserPeers` (`peers.ts`).
 *
 * Loaded lazily on first VFS engine attachment, VFS packet send, or inbound `vfs-*` frame so
 * chat-only rooms and the initial page load download zero VFS envelope/wire/pacing code.
 */
import type { BrowserPeers } from './peers';
import { deviceId as deriveDeviceId, keyRotationDue, type FormerDevice } from './protocol';
import { VfsServeCostLimiter } from './quota';
import type { SendPacketOptions } from './relay-client';
import { canDeviceAdminRoster } from './roster-trust';
import { VFS_PROTOCOL_VERSION, VfsError } from './vfs/constants';
import type { VfsSignerInfo } from './vfs/engine';
import { utf8Bytes } from './vfs/envelope';
import { VfsKeyTurnPacer, VfsRelayBudget, VfsSyncTracker, type VfsRelayBudgetLane } from './vfs/pacing';
import {
  VFS_RELAY_SEND_OPTS,
  assertVfsRelaySafeOptions,
  buildKeyGrantPackets,
  isVfsHavePacket,
  isVfsKeyEpochPacket,
  isVfsKeyGrantPacket,
  isVfsKeyWrapPacket,
  isVfsOpsPacket,
  isVfsPacketKind,
  isVfsRecordPacket,
  vfsPacketRelayLane,
  type VfsHavePacket,
  type VfsOpsPacket,
  type VfsPacket,
} from './vfs/wire';

export { isVfsHavePacket };

/** Bounded outbound relay backlog for VFS frames paused by `VfsRelayBudget` or chat priority. */
export const VFS_RELAY_QUEUE_MAX = 128;
/** Minimum interval between periodic relay `vfs-have` probes to the same peer. */
const VFS_RELAY_RETRY_MS = 15_000;
/** Bounded cooldown before retrying a paused relay-only peer so it never stalls at `nextRetryAt = Infinity` (M1). */
const VFS_PAUSED_RETRY_BASE_MS = 30_000;
const VFS_PAUSED_RETRY_MAX_MS = 120_000;
/** TTL for matching inbound `vfs-ops` pages against outbound `vfs-have` probes (R2-B1). */
const VFS_PENDING_HAVE_TTL_MS = 60_000;
/** Initial backoff interval between active `vfs-have` key-grant probes to the same human peer (doubles up to 5 min). */
const VFS_KEY_PROBE_BASE_MS = 10_000;
const VFS_KEY_PROBE_MAX_MS = 300_000;

const isVfsRejection = (err: unknown): boolean =>
  err instanceof VfsError || (err instanceof Error && (err as { code?: unknown }).code === 'VFS_UNAUTHORIZED');

/** High-priority VFS control/sync packets prioritized ahead of `vfs-record` bursts on the relay. */
export const isVfsControlPacket = (packet: VfsPacket): boolean =>
  packet.kind === 'vfs-key-epoch'
  || packet.kind === 'vfs-key-wrap'
  || packet.kind === 'vfs-key-grant'
  || packet.kind === 'vfs-have'
  || packet.kind === 'vfs-ops';

/** Priority rank inside `vfsRelayControlQueue`: key frames (0) > `vfs-ops` (1) > `vfs-have` (2). */
export const vfsControlPriority = (packet: VfsPacket): 0 | 1 | 2 =>
  packet.kind === 'vfs-key-epoch' || packet.kind === 'vfs-key-wrap' || packet.kind === 'vfs-key-grant'
    ? 0
    : packet.kind === 'vfs-ops'
      ? 1
      : 2;

type PeerHandle = Parameters<BrowserPeers['serveVfsHave']>[2];

export function ensureBudget(p: BrowserPeers): VfsRelayBudget {
  let budget = p['vfsRelayBudget'];
  if (!budget) {
    budget = new VfsRelayBudget({ now: () => p['now']() });
    budget.setChatPriorityPending(() => p['hasChatRelayPriorityPending']());
    p['vfsRelayBudget'] = budget;
  }
  return budget;
}

export function ensureTracker(p: BrowserPeers): VfsSyncTracker {
  let tracker = p['vfsSyncTracker'];
  if (!tracker) {
    tracker = new VfsSyncTracker({ now: () => p['now']() });
    p['vfsSyncTracker'] = tracker;
  }
  return tracker;
}

export function ensureKeyTurnPacer(p: BrowserPeers, engine: NonNullable<BrowserPeers['vfsEngine']>): VfsKeyTurnPacer {
  let pacer = p['vfsKeyTurnPacer'];
  if (!pacer) {
    pacer = new VfsKeyTurnPacer({ now: () => p['now']() });
    p['vfsKeyTurnPacer'] = pacer;
  }
  if (p['vfsKeyTurnPacerEngine'] !== engine) {
    const turnTimes: number[] = [];
    for (const ep of engine.keyring.listEpochs()) {
      if (ep < 2) continue;
      const rec = engine.keyring.getRecord(ep);
      if (rec) turnTimes.push(rec.createdAt);
    }
    if (turnTimes.length > 0) pacer.seed(turnTimes, p['now']());
    p['vfsKeyTurnPacerEngine'] = engine;
  }
  return pacer;
}

export function ensureInitialized(p: BrowserPeers): void {
  ensureBudget(p);
  ensureTracker(p);
}

/**
 * Enqueues a VFS control packet into `vfsRelayControlQueue`:
 * - Inserts `vfs-key-*` (priority 0) ahead of `vfs-ops` (1) and `vfs-have` (2).
 * - On overflow (`>= VFS_RELAY_QUEUE_MAX`), evicts oldest `vfs-have` then `vfs-ops` first;
 *   lower-priority frames NEVER evict `vfs-key-*`.
 */
export function enqueueVfsControlPacket(p: BrowserPeers, packet: VfsPacket, targetIds?: readonly string[]): boolean {
  const q = p['vfsRelayControlQueue'];
  const prio = vfsControlPriority(packet);
  if (q.length >= VFS_RELAY_QUEUE_MAX) {
    let evictIdx = q.findIndex(e => vfsControlPriority(e.packet) === 2);
    if (evictIdx < 0 && prio <= 1) evictIdx = q.findIndex(e => vfsControlPriority(e.packet) === 1);
    if (evictIdx < 0 && prio === 0) evictIdx = 0;
    if (evictIdx < 0) return false;
    q.splice(evictIdx, 1);
  }
  if (prio === 0) {
    let insertAt = 0;
    while (insertAt < q.length && vfsControlPriority(q[insertAt]!.packet) === 0) insertAt++;
    q.splice(insertAt, 0, { packet, targetIds });
  } else {
    q.push({ packet, targetIds });
  }
  return true;
}

/** Schedules a bounded timer to drain queued VFS relay frames once budget or chat priority clears. */
export function scheduleVfsRelayDrain(p: BrowserPeers, rawBytes: number, budgetLane: VfsRelayBudgetLane, recipientCount = 1): void {
  if (p['stopped'] || p['vfsRelayTimer'] || (!p['vfsRelayControlQueue'].length && !p['vfsRelayQueue'].length)) return;
  const wait = ensureBudget(p).nextAvailableMs(rawBytes, p['now'](), budgetLane, { recipientCount });
  if (!Number.isFinite(wait)) return;
  const delay = Math.max(25, Math.min(30_000, Math.ceil(wait)));
  p['vfsRelayTimer'] = setTimeout(() => {
    p['vfsRelayTimer'] = undefined;
    drainVfsRelayQueue(p);
  }, delay);
}

/** Drains queued VFS relay frames (control/key/sync frames ALWAYS before `vfs-record` frames) whenever `VfsRelayBudget` admits them. */
export function drainVfsRelayQueue(p: BrowserPeers): void {
  if (p['stopped'] || !p['relayClient'] || !p['verifiedRoster']) return;
  const budget = ensureBudget(p);
  while (p['vfsRelayControlQueue'].length > 0 || p['vfsRelayQueue'].length > 0) {
    const queue = p['vfsRelayControlQueue'].length > 0 ? p['vfsRelayControlQueue'] : p['vfsRelayQueue'];
    const head = queue[0]!;
    const recipients = p['relayRecipients'](head.targetIds);
    if (!recipients.length) {
      queue.shift();
      continue;
    }
    const lane = vfsPacketRelayLane(head.packet);
    const budgetLane: VfsRelayBudgetLane = lane === 'file' ? 'block' : 'ops';
    const rawBytes = utf8Bytes(JSON.stringify(head.packet)).byteLength;
    const chargeOpts = { recipientCount: recipients.length };
    if (!Number.isFinite(budget.nextAvailableMs(rawBytes, p['now'](), budgetLane, chargeOpts))) {
      queue.shift();
      continue;
    }
    if (sendVfsViaRelay(p, head.packet, head.targetIds, true)) {
      queue.shift();
    } else {
      scheduleVfsRelayDrain(p, rawBytes, budgetLane, recipients.length);
      break;
    }
  }
}

/** True iff `peerId` is reachable right now via open WebRTC data channel OR connected relay with an active session. */
function canDeliverVfsToPeer(p: BrowserPeers, peerId: string): boolean {
  const active = p['peers'].get(peerId);
  if (active && p['hasLiveWebRtc'](peerId) && active.channel?.readyState === 'open') return true;
  return !!(
    p['relayClient']?.isConnected()
    && p['trust'].has(peerId)
    && p['status']?.devices?.some(d => d.id === peerId && Boolean(d.session))
  );
}

/**
 * Sends a single VFS packet over the E2E relay with strict pacing (`VfsRelayBudget`) and hard
 * Decision 1 + loop-safety guards: NEVER sets `hold: true` and NEVER sets `wake`.
 */
export function sendVfsViaRelay(p: BrowserPeers, packet: VfsPacket, targetIds?: readonly string[], bypassQueue = false): boolean {
  const relayClient = p['relayClient'];
  const verifiedRoster = p['verifiedRoster'];
  if (!relayClient || !verifiedRoster || p['stopped'] || !p.hasWorkspace()) return false;
  const recipients = p['relayRecipients'](targetIds).filter(e => p['workspacePeer'](e.id));
  if (!recipients.length) return false;
  const budget = ensureBudget(p);
  const lane = vfsPacketRelayLane(packet);
  const budgetLane: VfsRelayBudgetLane = lane === 'file' ? 'block' : 'ops';
  // M4: pass raw JSON bytes + recipientCount so VfsRelayBudget applies post-padding wire sizing ONCE.
  const rawBytes = utf8Bytes(JSON.stringify(packet)).byteLength;
  const chargeOpts = { recipientCount: recipients.length };
  const isControl = isVfsControlPacket(packet);
  const blockedByHigherOrSame = isControl
    ? p['vfsRelayControlQueue'].length > 0
    : (p['vfsRelayControlQueue'].length > 0 || p['vfsRelayQueue'].length > 0);
  if (!bypassQueue && blockedByHigherOrSame) {
    if (isControl) {
      if (!enqueueVfsControlPacket(p, packet, targetIds)) return false;
    } else {
      if (p['vfsRelayQueue'].length >= VFS_RELAY_QUEUE_MAX) p['vfsRelayQueue'].shift();
      p['vfsRelayQueue'].push({ packet, targetIds });
    }
    scheduleVfsRelayDrain(p, rawBytes, budgetLane, recipients.length);
    return false;
  }
  if (!budget.consume(rawBytes, p['now'](), budgetLane, chargeOpts)) {
    if (!bypassQueue) {
      if (isControl) {
        if (!enqueueVfsControlPacket(p, packet, targetIds)) return false;
      } else {
        if (p['vfsRelayQueue'].length >= VFS_RELAY_QUEUE_MAX) p['vfsRelayQueue'].shift();
        p['vfsRelayQueue'].push({ packet, targetIds });
      }
      scheduleVfsRelayDrain(p, rawBytes, budgetLane, recipients.length);
    }
    return false;
  }
  assertVfsRelaySafeOptions(VFS_RELAY_SEND_OPTS);
  const enqueueOpts: SendPacketOptions = {
    ...p['rosterStamp'](verifiedRoster),
    lane,
    recipients,
  };
  assertVfsRelaySafeOptions(enqueueOpts);
  try {
    const beforePrimary = relayClient.pendingPrimaryCount;
    const id = relayClient.enqueuePacket(packet, enqueueOpts);
    if (lane === 'primary') {
      p['vfsPrimaryQueued'] += Math.max(0, relayClient.pendingPrimaryCount - beforePrimary);
      p['pendingVfsRelayIds'].add(id);
      if (p['pendingVfsRelayIds'].size > 1024) p['pendingVfsRelayIds'].delete(p['pendingVfsRelayIds'].values().next().value!);
    }
    return true;
  } catch {
    return false;
  }
}

export function sendVfsPacketsRelay(p: BrowserPeers, packets: readonly VfsPacket[], targetIds: readonly string[]): { attempted: boolean; allAccepted: boolean } {
  let allAccepted = true;
  let attempted = false;
  for (const packet of packets) {
    const recipients = p['relayRecipients'](targetIds);
    if (recipients.length > 0 && p['relayClient']?.isConnected()) {
      attempted = true;
      const isControl = isVfsControlPacket(packet);
      const q = isControl ? p['vfsRelayControlQueue'] : p['vfsRelayQueue'];
      const queuedBefore = q.length;
      const sentNow = sendVfsViaRelay(p, packet, targetIds);
      const acceptedQueued = isControl
        ? q.some(e => e.packet === packet)
        : q.length > queuedBefore;
      if (!sentNow && !acceptedQueued) allAccepted = false;
    }
  }
  return { attempted, allAccepted };
}

/** Sends VFS packets to one peer (WebRTC-first, paced relay fallback without `hold` or `wake`). */
export function sendVfsPacketsToPeer(p: BrowserPeers, peerId: string, packets: readonly VfsPacket[], peer?: PeerHandle): boolean {
  if (p['stopped'] || !packets.length || !p.hasWorkspace() || !p['workspacePeer'](peerId)) return false;
  const active = peer ?? p['peers'].get(peerId);
  if (active?.queue && p['hasLiveWebRtc'](peerId) && active.channel?.readyState === 'open') {
    return active.queue.push(packets.map(pkt => JSON.stringify(pkt)));
  }
  if (p['relayClient']?.isConnected() && p['trust'].has(peerId)) {
    let acceptedAll = true;
    for (const packet of packets) {
      const isControl = isVfsControlPacket(packet);
      const q = isControl ? p['vfsRelayControlQueue'] : p['vfsRelayQueue'];
      const queuedBefore = q.length;
      const sentNow = sendVfsViaRelay(p, packet, [peerId]);
      const acceptedQueued = isControl
        ? q.some(e => e.packet === packet)
        : q.length > queuedBefore;
      if (!sentNow && !acceptedQueued) acceptedAll = false;
    }
    return acceptedAll;
  }
  return false;
}

export function onVfsEngineAttached(p: BrowserPeers): void {
  ensureInitialized(p);
  syncVfsViaRelay(p);
  for (const [id, peer] of p['peers']) {
    if (p['hasLiveWebRtc'](id) && peer.channel?.readyState === 'open') {
      void sendVfsHave(p, id, peer, undefined, true).catch(() => {});
    }
  }
}

export async function ensureVfsEpochAndGrantsUnlocked(p: BrowserPeers): Promise<void> {
  if (p['stopped'] || !p['vfsEngine'] || !p['verifiedRoster'] || !p['status']?.memberId) return;
  ensureInitialized(p);
  const engine = p['vfsEngine'];
  const roster = p['verifiedRoster'];
  const checkFresh = (): 'ok' | 'stopped' | 'roster-changed' => {
    if (p['stopped'] || p['vfsEngine'] !== engine) return 'stopped';
    if (p['verifiedRoster'] !== roster) return 'roster-changed';
    return 'ok';
  };
  const safeIntersectionTargets = (): string[] => {
    const fresh = p['verifiedRoster'];
    if (!fresh) return [];
    const freshRevoked = new Set(fresh.body.removed.filter(r => r.revoked).map(r => r.id));
    const freshActive = new Set(fresh.body.devices.map(d => d.id));
    return roster.body.devices
      .map(d => d.id)
      .filter(id => id !== p['deviceId'] && freshActive.has(id) && !freshRevoked.has(id) && (p['trust'].roster !== fresh || p['trust'].has(id)));
  };
  const isRosterHost = roster.body.host === p['deviceId'];
  const isRosterAdmin = canDeviceAdminRoster(roster.body, p['deviceId']) !== undefined;
  const hostDeviceOnline = Boolean(p['status']?.devices?.some(d => d.id === roster.body.host && d.session));
  const canRotateEpoch = isRosterHost || (isRosterAdmin && (!hostDeviceOnline || roster.body.by === p['deviceId']));
  // 1. Bootstrap Epoch 1 automatically on host startup once the host-signed roster is ready (when allowed).
  if (engine.keyring.activeEpoch === 0 && isRosterHost && p['vfsAllowBootstrapEpoch1']) {
    try {
      const boot = await engine.bootstrapEpoch1(roster);
      const freshness = checkFresh();
      if (freshness === 'stopped') return;
      if (freshness === 'roster-changed') {
        const safeTargets = safeIntersectionTargets();
        if (safeTargets.length > 0) p.sendVfsPackets(boot.packets, safeTargets);
        p['scheduleVfsEpochAndGrants']();
        return;
      }
      p.sendVfsPackets(boot.packets);
    } catch {
      // Retried on next roster/status update.
    }
    return;
  }
  // 2. Host (or an eligible room admin when host is offline / admin signed the removal) rotates to Epoch e+1 when a
  //    newly revoked device appears in the verified roster, or one a handoff retired. Rate-limited per room (#422).
  if (engine.keyring.activeEpoch >= 1 && canRotateEpoch) {
    const due = keyRotationDue(roster.body.removed, p['status']?.handoffs, engine.keyring);
    if (due.revoked.length > 0 || due.retired.length > 0) {
      const pacer = ensureKeyTurnPacer(p, engine);
      const waitMs = pacer.nextTurnInMs(p['now']());
      if (waitMs > 0) {
        if (!p['vfsKeyTurnTimer'] && !p['stopped']) {
          p['vfsKeyTurnTimer'] = setTimeout(() => {
            p['vfsKeyTurnTimer'] = undefined;
            if (!p['stopped']) p['scheduleVfsEpochAndGrants']();
          }, Math.max(1, Math.ceil(waitMs)));
        }
      } else {
        if (p['vfsKeyTurnTimer']) { clearTimeout(p['vfsKeyTurnTimer']); p['vfsKeyTurnTimer'] = undefined; }
        try {
          if (p['onCanvasRevocationHint']) {
            try { await p['onCanvasRevocationHint'](); } catch { /* Best-effort canvas wakeup for revocation cutoffs. */ }
          }
          const rot = await engine.rotateEpoch(roster, due.retired.length ? { retiredIds: due.retired } : undefined);
          pacer.recordTurn(p['now']());
          const freshness = checkFresh();
          if (freshness === 'stopped') return;
          if (freshness === 'roster-changed') {
            const safeTargets = safeIntersectionTargets();
            if (safeTargets.length > 0) p.sendVfsPackets(rot.packets, safeTargets);
            p['scheduleVfsEpochAndGrants']();
            return;
          }
          p.sendVfsPackets(rot.packets);
          return;
        } catch {
          // Retried on next roster/status update.
        }
      }
    }
  }
  // 3. Admitted humans grant keys ONLY to currently deliverable devices (open DC or relay + active session), and only on
  //    a roster that is not stale: a device it no longer lists could still be on it.
  if (engine.keyring.activeEpoch >= 1 && engine.selfRole === 'human' && !p['rosterHeld']() && engine.keyring.missingEpochs(1).length === 0) {
    const activeEpoch = engine.keyring.activeEpoch;
    for (const entry of p['trust'].roster === roster ? p['trust'].entries : roster.body.devices) {
      const preFresh = checkFresh();
      if (preFresh === 'roster-changed') {
        p['scheduleVfsEpochAndGrants']();
        return;
      }
      if (preFresh === 'stopped') return;
      if (entry.id === p['deviceId']) continue;
      if (!engine.keyring.needsKeyGrant(entry.id, entry.encVersion ?? 1, activeEpoch)) continue;
      if (!p['workspacePeer'](entry.id) || !p.hasWorkspace()) continue;
      if (!canDeliverVfsToPeer(p, entry.id)) continue;
      try {
        const grants = await buildKeyGrantPackets(engine.keyring, { recipient: entry, roster });
        const postFresh = checkFresh();
        if (postFresh === 'roster-changed') {
          p['scheduleVfsEpochAndGrants']();
          return;
        }
        if (postFresh === 'stopped') return;
        if (grants.length === 0) continue;
        if (p.sendVfsPackets(grants.length > 1 ? [...grants].reverse() : grants, [entry.id])) {
          await engine.confirmKeyGrantSent(entry.id, entry.encVersion ?? 1, activeEpoch);
        }
      } catch {
        // Retried on next roster/status update.
      }
    }
  }
}

/** Resolves a VFS record signer against verified roster + authenticated `formerDevices` (R2-M4). */
export async function lookupVfsSigner(p: BrowserPeers, fromRelay: boolean, deviceId: string): Promise<VfsSignerInfo | undefined> {
  const roleOf = (memberId: string, former?: { role?: 'human' | 'agent' }): 'human' | 'agent' => {
    const m = p['status']?.members?.find(member => member.id === memberId);
    if (m?.role === 'agent' || m?.role === 'human') return m.role;
    if (former?.role === 'agent' || former?.role === 'human') return former.role;
    // R2-M4: Least privilege — missing/unknown roles default to `'agent'`, NEVER `'human'`.
    return 'agent';
  };
  const verifiedFormer = async <T extends Pick<FormerDevice, 'id' | 'publicKey'>>(former: T | undefined): Promise<T | undefined> => {
    if (!former || typeof former.publicKey !== 'string' || former.publicKey.length !== 88) return undefined;
    try {
      const derived = await deriveDeviceId(former.publicKey);
      return derived === former.id ? former : undefined;
    } catch {
      return undefined;
    }
  };
  const verifiedRoster = p['verifiedRoster'];
  if (verifiedRoster) {
    const active = p['trust'].get(deviceId);
    if (active) {
      return {
        deviceId: active.id,
        memberId: active.memberId,
        signPublicKey: active.sign,
        role: active.role,
        revoked: false,
        listed: true,
      };
    }
    const removed = verifiedRoster.body.removed.find(r => r.id === deviceId);
    const former = await verifiedFormer(p['rosterCheckMod']?.formerSigner({
      roster: verifiedRoster,
      history: p['rosterHistoryCache'],
      formerDevices: p['status']?.formerDevices,
      deviceId,
    }));
    if (!removed) return undefined;
    const cut = removed.cut === true;
    if (removed.revoked) {
      return {
        deviceId: removed.id,
        memberId: former?.memberId ?? '',
        signPublicKey: former?.publicKey ?? '',
        role: former?.role ?? 'agent',
        revoked: true,
        listed: false,
        cut,
      };
    }
    if (former) {
      return {
        deviceId: former.id,
        memberId: former.memberId,
        signPublicKey: former.publicKey,
        role: former.role ?? 'agent',
        revoked: former.revoked,
        listed: false,
        cut,
      };
    }
    return undefined;
  }
  if (fromRelay || p['trust'].anchored) return undefined;
  const dev = p['status']?.devices?.find(d => d.id === deviceId);
  if (dev) {
    return {
      deviceId: dev.id,
      memberId: dev.memberId,
      signPublicKey: dev.publicKey,
      role: roleOf(dev.memberId),
      revoked: false,
    };
  }
  const former = await verifiedFormer(p['status']?.formerDevices?.find(d => d.id === deviceId));
  if (former) {
    const formerRole = roleOf(former.memberId, former);
    return {
      deviceId: former.id,
      memberId: former.memberId,
      signPublicKey: former.publicKey,
      role: formerRole,
      revoked: !!former.revoked,
    };
  }
  return undefined;
}

/** Returns `true` when `peerId` is answering a recent outbound `vfs-have` we sent (R2-B1). */
function isSolicitedVfsOps(p: BrowserPeers, peerId: string, at: number): boolean {
  const sentAt = p['vfsPendingHavePeers'].get(peerId);
  if (sentAt === undefined) return false;
  if (at - sentAt > VFS_PENDING_HAVE_TTL_MS) {
    p['vfsPendingHavePeers'].delete(peerId);
    return false;
  }
  return true;
}

/** Sends a `vfs-have` anti-entropy probe to `peerId` when allowed by `VfsSyncTracker` (or forced). */
export async function sendVfsHave(p: BrowserPeers, peerId: string, peer?: PeerHandle, cursor?: string, force = false): Promise<boolean> {
  const engine = p['vfsEngine'];
  if (p['stopped'] || !engine) return false;
  const tracker = ensureTracker(p);
  const frontierHash = await engine.getFrontierHash();
  if (p['stopped'] || p['vfsEngine'] !== engine) return false;
  if (!force && cursor === undefined && !tracker.shouldSendHave(peerId, frontierHash, p['now']())) {
    return false;
  }
  const have = await engine.buildHave({ peerId, cursor });
  if (p['stopped'] || p['vfsEngine'] !== engine) return false;
  const active = peer ?? p['peers'].get(peerId);
  const isWebRtc = !!(active?.queue && p['hasLiveWebRtc'](peerId) && active.channel?.readyState === 'open');
  const sent = p['sendVfsPacketsToPeer'](peerId, [have], active);
  if (!sent) return false;
  const at = p['now']();
  tracker.markHaveSent(peerId, have.frontierHash, at);
  p['vfsPendingHavePeers'].set(peerId, at);
  if (cursor === undefined) p['vfsSyncCycleIncomplete'].delete(peerId);
  if (!isWebRtc) p['relayVfsSynced'].set(peerId, at);
  return true;
}

/** Initiates peer-to-peer VFS sync over the E2E relay for online verified-roster peers without live WebRTC. */
export function syncVfsViaRelay(p: BrowserPeers): void {
  if (p['stopped'] || !p['vfsEngine'] || !p['relayClient']?.isConnected() || !p['verifiedRoster']) return;
  const tracker = ensureTracker(p);
  const at = p['now']();
  for (const entry of p['trust'].entries) {
    if (entry.id === p['deviceId'] || p['hasLiveWebRtc'](entry.id)) continue;
    if (!p['status']?.devices?.some(d => d.id === entry.id && d.session)) {
      p['relayVfsSynced'].delete(entry.id);
      p['relayVfsPausedRetryAt'].delete(entry.id);
      p['relayVfsPauseCount'].delete(entry.id);
      tracker.removePeer(entry.id);
      continue;
    }
    const lastSent = p['relayVfsSynced'].get(entry.id);
    if (lastSent !== undefined && at - lastSent < VFS_RELAY_RETRY_MS) continue;
    void sendVfsHave(p, entry.id).catch(() => {});
  }
}

/** Explicitly triggers a fresh `vfs-have` anti-entropy exchange with `peerId` or all reachable peers. */
export async function syncVfsNow(p: BrowserPeers, peerId?: string): Promise<void> {
  if (p['stopped'] || !p['vfsEngine']) return;
  const tracker = ensureTracker(p);
  if (peerId !== undefined) {
    tracker.resetPeer(peerId);
    p['relayVfsPausedRetryAt'].delete(peerId);
    p['relayVfsPauseCount'].delete(peerId);
    await sendVfsHave(p, peerId, p['peers'].get(peerId), undefined, true);
    return;
  }
  const targets = new Set<string>();
  for (const [id, peer] of p['peers']) {
    if (p['hasLiveWebRtc'](id) && peer.channel?.readyState === 'open') targets.add(id);
  }
  if (p['relayClient']?.isConnected() && p['verifiedRoster']) {
    for (const entry of p['trust'].entries) {
      if (entry.id !== p['deviceId']) targets.add(entry.id);
    }
  }
  for (const id of targets) {
    tracker.resetPeer(id);
    p['relayVfsPausedRetryAt'].delete(id);
    p['relayVfsPauseCount'].delete(id);
    await sendVfsHave(p, id, p['peers'].get(id), undefined, true);
  }
}

/** Computes a bounded jittered retry delay for a paused relay-only peer (30s -> 60s -> 120s + 0..25% jitter). */
function nextPausedRetryDelayMs(peerId: string, pauseCount: number): number {
  const base = Math.min(VFS_PAUSED_RETRY_MAX_MS, VFS_PAUSED_RETRY_BASE_MS * (2 ** Math.min(2, pauseCount)));
  const hashByte = Number.parseInt(peerId.slice(0, 2), 16);
  const jitterRatio = Number.isFinite(hashByte) ? (hashByte / 255) * 0.25 : 0.125;
  return Math.min(VFS_PAUSED_RETRY_MAX_MS, Math.round(base * (1 + jitterRatio)));
}

/** Sends a lightweight `vfs-have` key-grant probe without arming `vfsSyncTracker`'s 6-round timeout loop. */
export async function sendVfsKeyProbe(p: BrowserPeers, peerId: string): Promise<boolean> {
  const engine = p['vfsEngine'];
  if (p['stopped'] || !engine) return false;
  const have = await engine.buildHave({ peerId });
  if (p['stopped'] || p['vfsEngine'] !== engine) return false;
  const active = p['peers'].get(peerId);
  const isWebRtc = !!(active?.queue && p['hasLiveWebRtc'](peerId) && active.channel?.readyState === 'open');
  const sent = p['sendVfsPacketsToPeer'](peerId, [have], active);
  if (!sent) return false;
  const at = p['now']();
  p['vfsPendingHavePeers'].set(peerId, at);
  if (!isWebRtc) p['relayVfsSynced'].set(peerId, at);
  return true;
}

/**
 * Probes reachable admitted human peers (host first) with `vfs-have` under per-human exponential backoff
 * (10 s -> 20 s -> 40 s -> 80 s -> 160 s -> 300 s).
 */
export function requestVfsKeyGrant(p: BrowserPeers, opts?: { resetBackoff?: boolean; maxTargets?: number }): void {
  const engine = p['vfsEngine'];
  if (p['stopped'] || !engine || !engine.keyring) return;
  if (opts?.resetBackoff) p['vfsKeyProbeBackoff'].clear();
  const roster = p['verifiedRoster'];
  if (!roster) return;
  const hasMissingEpochs = engine.keyring.missingEpochs(1).length > 0;
  const activeEpoch = engine.keyring.activeEpoch;
  const at = p['now']();
  const humans = roster.body.devices
    .filter(d => d.role === 'human' && d.id !== p['deviceId'] && canDeliverVfsToPeer(p, d.id))
    .sort((a, b) => (a.id === roster.body.host ? -1 : b.id === roster.body.host ? 1 : 0));
  const limit = opts?.maxTargets ?? humans.length;
  let probed = 0;
  for (const human of humans) {
    if (probed >= limit) break;
    const st = p['vfsKeyProbeBackoff'].get(human.id);
    if (st) {
      if (!hasMissingEpochs && activeEpoch >= 1 && st.confirmedAtEpoch !== undefined && st.confirmedAtEpoch >= activeEpoch) continue;
      const waitMs = Math.min(VFS_KEY_PROBE_MAX_MS, VFS_KEY_PROBE_BASE_MS * (2 ** Math.min(5, Math.max(0, st.attempts - 1))));
      if (at - st.lastAt < waitMs) continue;
    }
    p['vfsKeyProbeBackoff'].set(human.id, {
      lastAt: at,
      attempts: (st?.attempts ?? 0) + 1,
      ...(st?.confirmedAtEpoch !== undefined ? { confirmedAtEpoch: st.confirmedAtEpoch } : {}),
    });
    probed++;
    void p['sendVfsKeyProbe'](human.id).catch(() => {});
  }
}

/** Drives VFS relay queue draining, round timeout collection, bounded paused-peer retries (WebRTC + relay), and key-grant probing. */
export function flushVfsSync(p: BrowserPeers): void {
  drainVfsRelayQueue(p);
  const engine = p['vfsEngine'];
  if (p['stopped'] || !engine) return;
  const tracker = ensureTracker(p);
  const at = p['now']();
  tracker.collectTimeouts(at);
  const reachable = new Set<string>();
  for (const [id, peer] of p['peers']) {
    if (p['hasLiveWebRtc'](id) && peer.channel?.readyState === 'open') reachable.add(id);
  }
  if (p['relayClient']?.isConnected() && p['verifiedRoster']) {
    for (const entry of p['trust'].entries) {
      if (entry.id !== p['deviceId']) reachable.add(entry.id);
    }
  }
  for (const peerId of reachable) {
    const state = tracker.getPeerState(peerId);
    if (!state) continue;
    const exhausted = state.paused || !Number.isFinite(state.nextRetryAt) || state.roundsUsed >= tracker.maxRounds;
    if (exhausted) {
      let retryAt = p['relayVfsPausedRetryAt'].get(peerId);
      if (retryAt === undefined) {
        const count = p['relayVfsPauseCount'].get(peerId) ?? 0;
        retryAt = at + nextPausedRetryDelayMs(peerId, count);
        p['relayVfsPausedRetryAt'].set(peerId, retryAt);
        p['relayVfsPauseCount'].set(peerId, count + 1);
      }
      if (at >= retryAt) {
        p['relayVfsPausedRetryAt'].delete(peerId);
        const savedCursor = state.cursor;
        tracker.resetPeer(peerId);
        void sendVfsHave(p, peerId, p['peers'].get(peerId), savedCursor, false).catch(() => {});
      }
      continue;
    }
    if (!state.inFlight && state.nextRetryAt > 0 && at >= state.nextRetryAt) {
      void sendVfsHave(p, peerId, p['peers'].get(peerId), state.cursor, false).catch(() => {});
    }
  }
  if (engine.keyring) {
    const highestObserved = typeof (engine as unknown as { highestObservedEpoch?: number }).highestObservedEpoch === 'number'
      ? engine.highestObservedEpoch
      : engine.keyring.activeEpoch;
    if (engine.keyring.activeEpoch === 0 || engine.keyring.activeEpoch < highestObserved || engine.keyring.missingEpochs(1).length > 0) {
      requestVfsKeyGrant(p);
    }
  }
}

/** Promotes a revocation-check-opened host engine to allow Epoch-1 bootstrap once an authorized peer sends any `vfs-*` frame. */
export function promoteVfsBootstrapOnInboundFrame(p: BrowserPeers, packet: VfsPacket, fromDeviceId: string, fromRelay: boolean): void {
  if (!p['vfsEngine'] || p['vfsAllowBootstrapEpoch1'] || p['stopped']) return;
  p['vfsAllowBootstrapEpoch1'] = true;
  try {
    p['onVfsFrameHint']?.(packet, fromDeviceId, fromRelay ? 'relay' : 'webrtc');
  } catch {
    // Hint listener must never break receive path.
  }
  if (p['vfsManageEpochs']) p['scheduleVfsEpochAndGrants']();
}

/** Answers an inbound `vfs-have` probe outside `this.transaction` with cost-based rate limiting (B1). */
export async function serveVfsHave(
  p: BrowserPeers,
  peerId: string,
  have: VfsHavePacket,
  peer?: PeerHandle,
  fromRelay = false,
): Promise<boolean> {
  const engine = p['vfsEngine'];
  if (!engine || p['stopped']) return false;
  const tracker = ensureTracker(p);
  if (!p['isVfsPeerAuthorized'](peerId, fromRelay)) return fromRelay;
  const limiter = p['vfsServeLimiter'];
  if (!limiter.admit(peerId, 1)) {
    if (limiter.report(peerId)) console.debug(`Meshrooms: rate-limited vfs-have requests from ${peerId.slice(0, 8)}`);
    if (limiter.maySendRetryHint(peerId)) {
      const retryOps: VfsOpsPacket = {
        kind: 'vfs-ops',
        v: VFS_PROTOCOL_VERSION,
        roomId: p['roomId'],
        deviceId: p['deviceId'],
        records: [],
        more: false,
        retryAfterMs: limiter.retryAfterMs(peerId, 1),
      };
      p['sendVfsPacketsToPeer'](peerId, [retryOps], peer);
    }
    return true;
  }
  const selfFrontier = await engine.getFrontierHash();
  if (p['stopped'] || p['vfsEngine'] !== engine) return false;
  const { matched } = tracker.recordRemoteHave(peerId, have.frontierHash, selfFrontier);
  if (matched) {
    p['relayVfsPausedRetryAt'].delete(peerId);
    p['relayVfsPauseCount'].delete(peerId);
  }
  if (engine.keyring) {
    if (have.latestEpoch > engine.keyring.activeEpoch) {
      requestVfsKeyGrant(p, engine.keyring.activeEpoch >= 1 ? { maxTargets: 1 } : undefined);
    } else if (
      engine.keyring.activeEpoch >= 1
      && p['verifiedRoster']?.body.devices.some(d => d.id === peerId && d.role === 'human')
    ) {
      const prev = p['vfsKeyProbeBackoff'].get(peerId);
      p['vfsKeyProbeBackoff'].set(peerId, {
        lastAt: prev?.lastAt ?? p['now'](),
        attempts: prev?.attempts ?? 0,
        confirmedAtEpoch: engine.keyring.activeEpoch,
      });
    }
  }
  const haveResult = await engine.handleHave(have);
  const { keyPackets, opsPages } = haveResult;
  const scannedRecords = haveResult.scannedRecords ?? 0;
  if (p['stopped'] || p['vfsEngine'] !== engine) return false;
  if (!p['isVfsPeerAuthorized'](peerId, fromRelay)) return fromRelay;
  const outbound: VfsPacket[] = [];
  let pendingGrantTarget: { deviceId: string; epoch: number; encVersion: number } | undefined;
  let grantCostUnits = 0;
  let grantedEpochs: Set<number> | undefined;
  if (
    engine.keyring && engine.selfRole === 'human' && p['verifiedRoster'] && !p['rosterHeld']()
    && (have.latestEpoch < engine.keyring.activeEpoch || (have.missingEpochs?.length ?? 0) > 0)
  ) {
    const delegated = await (await p['rosterGossip']()).serveDelegatedHaveGrant(p, peerId, have, keyPackets, fromRelay);
    if (delegated.aborted) return delegated.result;
    if (delegated.grants) outbound.push(...delegated.grants);
    grantedEpochs = delegated.grantedEpochs;
    grantCostUnits = delegated.grantCostUnits;
    pendingGrantTarget = delegated.pendingGrantTarget;
  }
  for (const kp of keyPackets) {
    const ep = kp.kind === 'vfs-key-epoch' ? kp.header.body.epoch : kp.chunk.body.epoch;
    if (grantedEpochs?.has(ep)) continue;
    outbound.push(kp);
  }
  let servedRecords = 0;
  if (opsPages.length > 0) {
    outbound.push(opsPages[0]!);
    servedRecords = opsPages[0]!.records.length;
  } else if (have.cursor !== undefined) {
    outbound.push({
      kind: 'vfs-ops',
      v: VFS_PROTOCOL_VERSION,
      roomId: p['roomId'],
      deviceId: p['deviceId'],
      records: [],
      more: false,
    });
  }
  const responseBytes = outbound.reduce((sum, pkt) => sum + utf8Bytes(JSON.stringify(pkt)).byteLength, 0);
  const extraCost = VfsServeCostLimiter.responseExtraCost(responseBytes, servedRecords, scannedRecords) + grantCostUnits;
  if (extraCost > 0) {
    limiter.charge(peerId, extraCost);
  }
  if (outbound.length > 0) {
    const delivered = p['sendVfsPacketsToPeer'](peerId, outbound, peer);
    if (delivered && pendingGrantTarget && !p['stopped'] && p['vfsEngine'] === engine) {
      await engine.confirmKeyGrantSent(pendingGrantTarget.deviceId, pendingGrantTarget.encVersion, pendingGrantTarget.epoch);
    }
  } else if (!opsPages.length && engine.keyring && engine.keyring.missingEpochs(1).length > 0) {
    requestVfsKeyGrant(p, { maxTargets: 1 });
  }
  if (!matched && opsPages.length === 0 && tracker.shouldSendHave(peerId, selfFrontier, p['now']())) {
    await sendVfsHave(p, peerId, peer);
  }
  return true;
}

/** Dispatches an authenticated inbound `vfs-*` packet into `VfsRoomEngine`, quotas, and sync state. */
export async function acceptVfsPacket(
  p: BrowserPeers,
  id: string,
  memberId: string,
  packet: unknown,
  fromRelay: boolean,
  peer?: PeerHandle,
  prepaidQuota = false,
): Promise<boolean> {
  const engine = p['vfsEngine'];
  if (!engine || p['stopped']) return false;
  const tracker = ensureTracker(p);
  const roomId = p['roomId'];
  if (isVfsHavePacket(packet, roomId)) {
    if (packet.deviceId !== id) return false;
    promoteVfsBootstrapOnInboundFrame(p, packet, id, fromRelay);
    return serveVfsHave(p, id, packet, peer, fromRelay);
  }
  if (isVfsOpsPacket(packet, roomId)) {
    if (packet.deviceId !== id) return false;
    promoteVfsBootstrapOnInboundFrame(p, packet, id, fromRelay);
    const at = p['now']();
    const solicited = isSolicitedVfsOps(p, id, at);
    if (packet.retryAfterMs !== undefined && packet.records.length === 0) {
      const st = tracker.getPeerState(id);
      if (!st?.inFlight || !solicited) return true;
      const frontierHash = await engine.getFrontierHash();
      if (p['stopped'] || p['vfsEngine'] !== engine) return false;
      tracker.recordOpsReceived(id, {
        more: packet.more,
        nextCursor: packet.nextCursor,
        retryAfterMs: packet.retryAfterMs,
        currentFrontierHash: frontierHash,
      }, at);
      return true;
    }
    const cost = Math.max(1, packet.records.length);
    if (!prepaidQuota && !p['allowed'](memberId, 'vfs-sync', id, cost)) return true;
    const res = await engine.acceptOps(packet, p['vfsSignerLookup'](fromRelay), { catchUpMode: solicited });
    if (p['stopped'] || p['vfsEngine'] !== engine) return false;
    const frontierHash = await engine.getFrontierHash();
    if (p['stopped'] || p['vfsEngine'] !== engine) return false;
    const deferredCount = res.deferred ?? 0;
    if (res.applied > 0 || res.buffered > 0) {
      tracker.notifyFrontierChanged(frontierHash);
    }
    const unknownEpochRejected = res.rejected.some(r => r.code === 'VFS_EPOCH_UNKNOWN');
    if (unknownEpochRejected) {
      requestVfsKeyGrant(p, engine.keyring && engine.keyring.activeEpoch >= 1 ? { maxTargets: 1 } : undefined);
    }
    if (!solicited) {
      if (unknownEpochRejected && tracker.shouldSendHave(id, frontierHash, at)) {
        await sendVfsHave(p, id, peer);
      }
      return true;
    }
    const pageHadIncomplete = res.rejected.length > 0 || deferredCount > 0;
    if (pageHadIncomplete) {
      p['vfsSyncCycleIncomplete'].add(id);
    }
    if (!packet.more) {
      p['vfsPendingHavePeers'].delete(id);
    }
    const cycleIncomplete = !packet.more && p['vfsSyncCycleIncomplete'].has(id);
    if (!packet.more) {
      p['vfsSyncCycleIncomplete'].delete(id);
    }
    const decision = tracker.recordOpsReceived(id, {
      more: packet.more,
      nextCursor: packet.nextCursor,
      ...(cycleIncomplete ? { retryAfterMs: 5_000 } : {}),
      currentFrontierHash: frontierHash,
    }, at);
    if (decision.action !== 'paused') {
      p['relayVfsPausedRetryAt'].delete(id);
      p['relayVfsPauseCount'].delete(id);
    }
    if (decision.action === 'continue') {
      await sendVfsHave(p, id, peer, decision.cursor);
    } else if (unknownEpochRejected) {
      tracker.resetPeer(id);
      await sendVfsHave(p, id, peer);
    }
    return true;
  }
  if (isVfsRecordPacket(packet, roomId)) {
    promoteVfsBootstrapOnInboundFrame(p, packet, id, fromRelay);
    if (!prepaidQuota && !p['allowed'](memberId, 'vfs', id)) return true;
    try {
      const res = await engine.acceptRecord(packet, p['vfsSignerLookup'](fromRelay));
      if (p['stopped'] || p['vfsEngine'] !== engine) return false;
      if (res.accepted) {
        const frontierHash = await engine.getFrontierHash();
        if (p['stopped'] || p['vfsEngine'] !== engine) return false;
        tracker.notifyFrontierChanged(frontierHash);
      }
    } catch (err) {
      if (p['stopped'] || p['vfsEngine'] !== engine) return false;
      if (err instanceof VfsError && err.code === 'VFS_EPOCH_UNKNOWN') {
        requestVfsKeyGrant(p, engine.keyring && engine.keyring.activeEpoch >= 1 ? { maxTargets: 1 } : undefined);
        const frontierHash = await engine.getFrontierHash();
        if (p['stopped'] || p['vfsEngine'] !== engine) return false;
        if (tracker.shouldSendHave(id, frontierHash, p['now']())) {
          await sendVfsHave(p, id, peer);
        }
        return true;
      }
      if (isVfsRejection(err)) return true;
      throw err;
    }
    return true;
  }
  if (isVfsKeyEpochPacket(packet, roomId) || isVfsKeyWrapPacket(packet, roomId) || isVfsKeyGrantPacket(packet, roomId)) {
    promoteVfsBootstrapOnInboundFrame(p, packet, id, fromRelay);
    if (!prepaidQuota && !p['allowed'](memberId, 'vfs-key', id)) return true;
    if (!p['verifiedRoster']) return true;
    return (await p['rosterGossip']()).acceptVfsKeyPacket(p, id, packet, peer, tracker, () => requestVfsKeyGrant(p, { resetBackoff: true }));
  }
  return true;
}
