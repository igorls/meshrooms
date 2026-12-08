/**
 * How BrowserPeers (peers.ts) takes rosters: resuming from the kept ones after a reload, judging and adopting the one
 * the room service serves, roster gossip (what the claims other devices make about the roster they hold do to this
 * device's, roster-trust.ts judgeClaim), and the removals this device, as host, asked for. These are BrowserPeers methods
 * kept here, which the room page loads with roster-check.ts on first use, out of its first page load; they reach the
 * members of the BrowserPeers they are given as its own methods would.
 *
 * The chain (catch-ups, claims, the host's removals) runs from the newest roster verified (`rosterAnchor`); the roster
 * trusted by (`verifiedRoster`) is that one only while every device it lists carries a capability (roster-crypto.ts,
 * rosterUsable). A roster from a host on an older release anchors the chain, and nobody is trusted by it.
 */
import type { BrowserPeers } from './peers';
import { hashRosterBody, type SignedRoster } from './relay-crypto';
import { catchUpToRoster, judgeIncomingRoster, proveClaim, resumeRosterAnchor, ROSTER_NOTICES, samePin, hostArrival, keptOnHostArrival } from './roster-check';
import { rosterKnown, rosterUsable } from './roster-crypto';
import { read } from './storage';
import { judgeClaim, MAX_LOCAL_REMOVALS, MAX_LOCAL_ROSTER_HISTORY, newlyRemoved, ROSTER_CATCH_UP_RETRY_MS, ROSTER_UNPROVEN_CATCH_UP_MS, type LocalRemoval, type RosterClaim } from './roster-trust';
import { newJoinKey } from './join-proof';
import { deviceHasWorkspace, shareDone } from './roster-workspace';
import { answerFields } from './answer-fields';
import { domainError } from './errors';
import type { RoomStatus } from './protocol';

/**
 * A device's signed claim (peers.ts noteClaim: its hello or relay envelope). Only a device the verified roster lists
 * counts, and only a claim to hold a newer roster (`behind`) or another one under this device's version (`fork`).
 * Proven (its head verifies under the host of the roster this device holds, proveClaim): behind holds this device and
 * catches up from the room service (catchUpToClaim); a fork is two rosters the host's key signed under one version, and
 * holds the room as lost. Unproven, it holds nothing and says nothing: a newer one sends this device to the room service
 * once (at most once per claiming device every ROSTER_UNPROVEN_CATCH_UP_MS), which is how a handoff this device has not
 * seen is picked up; whatever that brings is verified as any roster is.
 */
export async function noteClaim(p: BrowserPeers, from: string, said: unknown): Promise<void> {
  const roster = p['rosterAnchor'];
  if (!roster || !roster.body.devices.some(d => d.id === from)) return;
  const verdict = judgeClaim({ v: roster.body.version, h: await p['rosterHashOf'](roster) }, said);
  // The last claim each listed device made is kept, to be judged again under every roster this device adopts
  // (settleClaims): one unproven now may prove under the host a handoff brings.
  if (verdict !== undefined) p['heardClaims'].set(from, said as RosterClaim);
  if (verdict !== 'behind' && verdict !== 'fork') return;
  const claim = said as RosterClaim;
  if (!await proveClaim(p['roomId'], roster, claim, p['claimProofs'])) {
    if (verdict === 'behind') await unprovenCatchUp(p, from, claim);
    return;
  }
  if (p['stopped'] || p['rosterAnchor'] !== roster) return;
  if (verdict === 'behind') {
    const behind = p['rosterBehind'];
    if (!behind || behind.claim.v < claim.v) { p['rosterBehind'] = { claim, from, at: 0 }; await saveHold(p); }
    void catchUpToClaim(p);
  } else if (!p['rosterFork']) {
    p['rosterFork'] = { version: roster.body.version, from };
    p['trustNotice'](`roster-claim-fork:${roster.body.version}:${from}`, ROSTER_NOTICES.claimFork(roster.body.version, from));
    p['holdChanged']();
    await saveHold(p);
  }
}

/** Where the holds are kept: with the room's kept roster state, written by the tab that holds the room (the leader). */
const holdKey = (p: BrowserPeers) => `roster-hold:${p['deviceId']}:${p['roomId']}`;

/**
 * Keeps the roster gossip's holds (a proven newer claim and who made it, a proven fork, a newer roster dated ahead), so
 * a reload, or a tab that takes the room over, starts held as this one was (loadHold); none left, the record goes.
 */
async function saveHold(p: BrowserPeers): Promise<void> {
  if (!p['fence'] || p['stopped']) return;
  const behind = p['rosterBehind'], fork = p['rosterFork'], ahead = p['rosterAhead'];
  const hold = {
    ...(behind ? { behind: { claim: behind.claim, from: behind.from, ...(behind.failed ? { failed: behind.failed } : {}) } } : {}),
    ...(fork ? { fork } : {}), ...(ahead ? { ahead } : {}),
  };
  await (Object.keys(hold).length ? p['put']([[holdKey(p), hold]]) : p['put']([], [holdKey(p)])).catch(() => {});
}

/**
 * The holds kept (saveHold), taken again against the roster this device resumed at before anything is sent: a newer
 * claim from a device it lists whose head its host signed, a fork under its own version, a newer roster dated ahead.
 * Anything else ended with a roster since (or is not this device's) and is dropped.
 */
async function loadHold(p: BrowserPeers, roster: SignedRoster): Promise<void> {
  const kept = await read<Record<string, any>>(holdKey(p), (v): v is Record<string, any> => !!v && typeof v === 'object').catch(() => undefined);
  if (!kept) return;
  const { version, devices } = roster.body, listed = (id: unknown) => devices.some(d => d.id === id);
  const behind = kept.behind;
  if (behind && listed(behind.from) && behind.claim?.v > version && await proveClaim(p['roomId'], roster, behind.claim, p['claimProofs'])) {
    p['rosterBehind'] = { claim: behind.claim, from: behind.from, at: 0, ...(typeof behind.failed === 'string' ? { failed: behind.failed } : {}) };
  }
  if (kept.fork?.version === version && listed(kept.fork.from)) p['rosterFork'] = { version, from: kept.fork.from };
  if (Number.isSafeInteger(kept.ahead) && kept.ahead > version) p['rosterAhead'] = kept.ahead;
}

/** The one catch-up an unproven newer claim earns (noteClaim): from the room service, adopted only if it verifies. */
async function unprovenCatchUp(p: BrowserPeers, from: string, claim: RosterClaim): Promise<void> {
  const tries = p['unprovenTries'], now = p['now'](), last = tries.get(from), anchor = p['rosterAnchor'];
  if (!anchor || (last !== undefined && now - last < ROSTER_UNPROVEN_CATCH_UP_MS)) return;
  if (tries.size >= 256) tries.clear();
  tries.set(from, now);
  const caught = await catchUpToRoster({
    roomId: p['roomId'], anchor, anchorHost: p['pinnedHost'] ?? anchor.body.host, target: claim, entryChecks: p['rosterEntryChecks'],
    fetch: async since => answerFields('roster-chain', { since }, await p['api'].command('roster-chain', p['roomId'], { since })),
  }).catch(() => undefined);
  if (caught?.reached && caught.host && !p['stopped'] && p['rosterAnchor'] === anchor) await adoptRoster(p, anchor, caught.reached, caught.host, caught.before);
}

/**
 * Catches up to the roster a device claimed (rosterBehind), from the room service only (catchUpToRoster with the claim
 * as target): the chain must verify step by step from this device's anchor and reach a roster with the claimed version
 * and hash. Steps are never taken from the device that made the claim. If the service does not supply them, the device
 * stays behind and held, says so, and asks again ROSTER_CATCH_UP_RETRY_MS later.
 */
export async function catchUpToClaim(p: BrowserPeers): Promise<void> {
  const behind = p['rosterBehind'], anchor = p['rosterAnchor'];
  if (!behind || behind.running || !anchor || p['stopped']) return;
  if (behind.failed && p['now']() - behind.at < ROSTER_CATCH_UP_RETRY_MS) return;
  behind.running = true;
  let caught: { reached?: SignedRoster; host?: string; before?: SignedRoster; reason?: string };
  try {
    caught = await catchUpToRoster({
      roomId: p['roomId'], anchor, anchorHost: p['pinnedHost'] ?? anchor.body.host, target: behind.claim, entryChecks: p['rosterEntryChecks'],
      fetch: async since => answerFields('roster-chain', { since }, await p['api'].command('roster-chain', p['roomId'], { since })),
    });
  } catch (error) {
    caught = { reason: error instanceof Error ? error.message : String(error) };
  } finally {
    behind.running = false;
    behind.at = p['now']();
  }
  if (p['stopped'] || p['rosterBehind'] !== behind) return;
  if (caught.reached && caught.host && p['rosterAnchor'] === anchor) {
    await adoptRoster(p, anchor, caught.reached, caught.host, caught.before);
    return;
  }
  if (p['rosterAnchor'] !== anchor) return;
  behind.failed = caught.reason ?? 'the room service did not send the rosters in between';
  p['trustNotice'](`roster-claim-behind:${anchor.body.version}:${behind.claim.v}:${behind.failed}`, ROSTER_NOTICES.claimBehind(anchor.body.version, behind.claim.v, behind.from, behind.failed));
  p['holdChanged']();
  await saveHold(p);
}

/**
 * What a newly adopted roster settles of the gossip: a claim it reaches (or passes) is no longer behind, one it reaches
 * under another hash is a fork, and a fork ends with a newer roster. A claim still ahead is proved again under the host
 * of the adopted roster, and ends if it no longer proves. A claim or fork from a device the roster no longer lists ends
 * with it. Then the last claim heard from each device the roster lists is judged again under it (rejudgeClaims).
 * Whether a hold was set.
 */
export async function settleClaims(p: BrowserPeers, roster: SignedRoster): Promise<boolean> {
  const behind = p['rosterBehind'];
  if (behind) {
    const listed = roster.body.devices.some(d => d.id === behind.from);
    if (!listed || roster.body.version > behind.claim.v) p['rosterBehind'] = undefined;
    // A claim still ahead holds only if it proves under the host of this roster: one a former host signed past its
    // handoff does not. Cleared only if it is still the hold read: a newer claim proven meanwhile stays.
    else if (roster.body.version < behind.claim.v) {
      if (!await proveClaim(p['roomId'], roster, behind.claim, p['claimProofs']) && p['rosterBehind'] === behind) p['rosterBehind'] = undefined;
    } else if (roster.body.version === behind.claim.v) {
      p['rosterBehind'] = undefined;
      if (await p['rosterHashOf'](roster) !== behind.claim.h && !p['rosterFork']) {
        p['rosterFork'] = { version: roster.body.version, from: behind.from };
        p['trustNotice'](`roster-claim-fork:${roster.body.version}:${behind.from}`, ROSTER_NOTICES.claimFork(roster.body.version, behind.from));
      }
    }
  }
  const fork = p['rosterFork'];
  if (fork && (roster.body.version > fork.version || !roster.body.devices.some(d => d.id === fork.from))) p['rosterFork'] = undefined;
  return rejudgeClaims(p, roster);
}

/**
 * The last claim heard from each device `roster` lists (noteClaim), judged again under it: a newer one that proves
 * under its host holds this device (behind), one under its version with another hash is a fork. A claim unproven before
 * a handoff can prove under the new host once this device adopts the handoff, which the service could otherwise serve
 * while withholding the roster after it. Claims of devices the roster no longer lists are dropped: the map is bounded
 * by the roster. Kept in memory only: every device sends its claim again on each hello and relay envelope, so a reload
 * hears them again. Whether a hold was set.
 */
async function rejudgeClaims(p: BrowserPeers, roster: SignedRoster): Promise<boolean> {
  const heard = p['heardClaims'];
  for (const from of [...heard.keys()]) if (!roster.body.devices.some(d => d.id === from)) heard.delete(from);
  if (!heard.size) return false;
  const own = { v: roster.body.version, h: await p['rosterHashOf'](roster) };
  let held = false;
  for (const [from, claim] of [...heard]) {
    const verdict = judgeClaim(own, claim);
    if (verdict !== 'behind' && verdict !== 'fork') continue;
    if (!await proveClaim(p['roomId'], roster, claim, p['claimProofs'])) continue;
    if (p['stopped'] || p['verifiedRoster'] !== roster) return held;
    if (verdict === 'behind') {
      const behind = p['rosterBehind'];
      if (!behind || behind.claim.v < claim.v) { p['rosterBehind'] = { claim, from, at: 0 }; held = true; }
    } else if (!p['rosterFork']) {
      p['rosterFork'] = { version: roster.body.version, from };
      p['trustNotice'](`roster-claim-fork:${roster.body.version}:${from}`, ROSTER_NOTICES.claimFork(roster.body.version, from));
      held = true;
    }
  }
  return held;
}

/**
 * Records the devices a removal this device, as the room's host, asks the room service for takes out (`{ memberId }`:
 * the member's devices, and the agents it operates; `{ deviceId }`: that device), before the service answers. Its next
 * rosters leave them out and name them as removed whatever the service answers or keeps listing (ignoredRemovals says
 * so); only an admission this device decides after the removal brings one back.
 * Holding no roster yet, one of the host's devices (peers.ts noteRemoval) records it as well, as a bridge does: it applies
 * once this device holds a roster it hosts. While its kept rosters could not be read, a member is not removed as a whole
 * (its devices would come from them): refused before the room service hears of it, as the bridge refuses.
 */
export async function noteRemoval(p: BrowserPeers, payload: Record<string, unknown>): Promise<void> {
  const roster = p['rosterAnchor'];
  if (p['stopped'] || (roster && roster.body.host !== p['deviceId'])) return;
  if (!roster && p['rosterHistoryUnreadable'] && payload.memberId !== undefined) {
    throw domainError('roster-history-unreadable', "This device can't read the room's device list it keeps, so it removes no member as a whole until it can. Nothing was removed.");
  }
  // Never written over a record that could not be read (removalsUnreadable): read again, and refused if it still cannot.
  if (p['removalsUnreadable']) await p['loadLocalRemovals']();
  if (p['removalsUnreadable']) throw domainError('removals-unreadable', 'The removals this device recorded for the room cannot be read, so it records no other removal over them. Nothing was removed.');
  // Resolved once, now, from what this host verified (its roster, the devices it keeps waiting for a capability included
  // (RosterBody.waiting), and the certificates it accepted against it), with members and operators as those list them:
  // never from the room service's status, which could name an honest device under the removed member or leave one of
  // the member's devices out.
  const listed = [...p['trust'].entries, ...(roster ? rosterKnown(roster.body) : [])];
  const ids = new Set<string>();
  if (typeof payload.deviceId === 'string') ids.add(payload.deviceId);
  // A member removed whole: also no certificate brings in a device for it, or by one of its devices (TrustedDevices).
  const member = typeof payload.memberId === 'string' && payload.memberId.length > 0 && payload.memberId.length <= 128 ? payload.memberId : undefined;
  if (member) {
    const memberId = member;
    const agents = new Set(listed.filter(d => d.operatorId === memberId).map(d => d.memberId));
    for (const d of listed) if (d.memberId === memberId || agents.has(d.memberId)) ids.add(d.id);
    // And the devices this host admitted for the member, or for an agent it operates, that no roster lists yet (the
    // service may hold one back until after the removal), as a bridge does from its own admissions.
    for (const v of p['vouches']) {
      const m = v.member;
      if (v.device && m?.memberId !== undefined && (m.memberId === memberId || agents.has(m.memberId) || (m.role === 'agent' && m.operatorId === memberId))) ids.add(v.device.id);
    }
  }
  ids.delete(p['deviceId']);
  if (!ids.size) return;
  // An admission the removal ends goes with it: only one decided after it brings the device back.
  if (p['vouches'].some(v => v.device && ids.has(v.device.id))) {
    p['vouches'] = p['vouches'].filter(v => !v.device || !ids.has(v.device.id));
    await p['saveVouches']();
  }
  const at = p['now']();
  const kept = p['localRemovals'].filter(r => !ids.has(r.id));
  p['localRemovals'] = [...kept, ...[...ids].map(id => ({ id, at, ...(member ? { member } : {}) }))].slice(-MAX_LOCAL_REMOVALS);
  await p['put']([[p['localRemovalsKey'], p['localRemovals']]]).catch(() => {});
  // Out of this host's trust at once (refreshTrust, removedHere): nothing more goes to them over the relay or a direct
  // connection, nothing queued for them before goes, and no connection to them stays open, whether or not a roster
  // naming the removal gets signed. With them, every device that drops out of the trust (certified by one of them, or for
  // the member removed).
  const before = p['trust'];
  await p['refreshTrust'](p['status']);
  for (const e of before.entries) if (!p['trust'].has(e.id) && e.id !== p['deviceId']) ids.add(e.id);
  // What already waits in the relay client for them goes to the others only (RelayClient.withdraw).
  p['relayClient']?.withdraw?.(ids);
  for (const id of ids) {
    const peer = p['peers'].get(id);
    if (peer) p['dropPeer'](id, peer);
  }
  p['notify']();
}

/** Whether this device admitted the removed device again after it asked for its removal. */
const readmitted = (p: BrowserPeers, r: LocalRemoval) => p['vouches'].some(v => v.decided && v.device?.id === r.id && v.at > r.at);

/** Says which devices this device, as host, asked to remove the room service still lists: its rosters leave them out regardless. */
export function ignoredRemovals(p: BrowserPeers, status: RoomStatus): void {
  if (p['rosterAnchor']?.body.host !== p['deviceId']) return;
  for (const r of p['localRemovals']) {
    if (status.devices?.some(d => d.id === r.id) && !readmitted(p, r)) p['trustNotice'](`removal-ignored:${r.id}`, ROSTER_NOTICES.removalIgnored(r.id));
  }
}

/**
 * Takes `adopted` (verified against `anchor`, the roster held when its check began; `host` signed it, `before` is the
 * roster before it) as this device's roster, unless another one was taken meanwhile: kept across reloads, with what a
 * removal in it means for admissions and link secrets, and what it settles of the roster gossip (settleClaims).
 */
export async function adoptRoster(p: BrowserPeers, anchor: SignedRoster | undefined, adopted: SignedRoster, host: string, before: SignedRoster | undefined, status?: RoomStatus): Promise<void> {
  await p['rosterHashOf'](adopted);
  // Another, newer roster may have been verified while this one was.
  if (p['rosterAnchor'] !== anchor || (p['rosterAnchor'] && p['rosterAnchor'].body.version >= adopted.body.version)) return;
  // A roster listing a device without a capability (from a host on an older release) anchors the chain and the host
  // pin, but this device trusts nobody by it until the host publishes one that lists capable devices only.
  p['rosterAnchor'] = adopted;
  p['verifiedRoster'] = rosterUsable(adopted) ? adopted : undefined;
  p['highestRosterVersion'] = Math.max(p['highestRosterVersion'], adopted.body.version);
  p['pinnedHost'] = host;
  p['rosterUnlisted'] = false;
  p['rosterRelink'] = false;
  p['rosterHostChanged'] = undefined;
  // Once this device holds a marked roster, a re-anchor never takes a legacy one (reanchorRoster).
  if (adopted.body.hv === 1 && !p['everMarked']) {
    p['everMarked'] = true;
    if (p['fence'] && !p['stopped']) await p['put']([[p['rosterMarkedKey'], true]]).catch(() => {});
  }
  await carryAsked(p, adopted);
  const held = p['rosterHeld'](), kept = !!(p['rosterBehind'] || p['rosterFork'] || p['rosterAhead']);
  p['rosterAhead'] = undefined;
  const heldNow = await settleClaims(p, adopted);
  if (kept || heldNow) await saveHold(p);
  if (heldNow) {
    p['holdChanged']();
    void catchUpToClaim(p);
  }
  // A device the roster now removes takes every admission this device holds for it along, whatever the times say: it
  // comes back only on an admission made after this.
  const removedNow = new Set(newlyRemoved(anchor, adopted));
  if (removedNow.size && p['vouches'].some(v => v.device && removedNow.has(v.device.id))) {
    p['vouches'] = p['vouches'].filter(v => !v.device || !removedNow.has(v.device.id));
    await p['saveVouches']();
  }
  // The host role reaches this device's member: an admission made before it on a key the room service named is not
  // the host's word, so it is neither certified nor listed without a fresh look (roster-check.ts keptOnHostArrival).
  const arrival = hostArrival(anchor, adopted, p['deviceId']);
  const keptVouches = arrival ? keptOnHostArrival(p['vouches'], arrival) : p['vouches'];
  if (keptVouches.length !== p['vouches'].length) {
    p['vouches'] = keptVouches;
    await p['saveVouches']();
  }
  // A removal also retires this device's room link secret (inviteFragment): a link it shared before no longer marks a
  // request as coming with its link, so whoever holds an old one (the removed person among them), with the room service,
  // cannot ask again looking invited. Links shared from now on carry the new secret. Only a removal this device saw
  // happen after a roster it held counts.
  if (anchor && removedNow.size && p['joinKey'] && p['fence'] && !p['stopped']) {
    p['joinKey'] = newJoinKey();
    await p['put']([[p['joinKeyKey'], p['joinKey']]]).catch(() => {});
  }
  const prevLatest = p['rosterHistoryCache'].find(r => r.body.version === adopted.body.version);
  if (!prevLatest || prevLatest.signature !== adopted.signature) {
    // The roster before a handoff stays with it: the handoff verifies only against it (seedRosterAnchor).
    if (before && before !== anchor) p['rosterHistoryCache'] = mergeRosterHistory(p['rosterHistoryCache'], before);
    p['rosterHistoryCache'] = mergeRosterHistory(p['rosterHistoryCache'], adopted);
    if (p['fence'] && !p['stopped']) {
      await p['put']([[p['rosterHistoryKey'], p['rosterHistoryCache']], [p['anchorHostKey'], host], [p['rosterHighKey'], p['highestRosterVersion']]]).catch(() => {});
    }
  }
  p['syncHistoryViaRelay']();
  p['syncVfsViaRelay']();
  const currentRevoked = adopted.body.removed.filter(r => r.revoked).map(r => r.id);
  let hasNewRevocation = false;
  if (!p['vfsInitialRosterObserved']) {
    p['vfsInitialRosterObserved'] = true;
    for (const revokedId of currentRevoked) p['vfsKnownRevokedIds'].add(revokedId);
  } else {
    for (const revokedId of currentRevoked) {
      if (!p['vfsKnownRevokedIds'].has(revokedId)) {
        p['vfsKnownRevokedIds'].add(revokedId);
        hasNewRevocation = true;
      }
    }
  }
  await p['refreshTrust'](p['status'] ?? status);
  if (held && !p['rosterHeld']()) { p['notify'](); p['flush'](); }
  // Workspace frames buffered before the engine attached, kept while they waited, go to it by this roster's rules.
  p['drainBufferedVfsFrames']();
  if (p['vfsEngine'] && p['vfsManageEpochs']) {
    p['scheduleVfsEpochAndGrants']();
  } else if (hasNewRevocation && !p['vfsEngine'] && p['onVfsRosterHint'] && adopted.body.host === p['deviceId']) {
    try { p['onVfsRosterHint'](adopted); } catch { /* Hint listener must never break roster verification. */ }
  }
  // The room's documents and canvas were just shared with this device (or its first roster verified it has them): what
  // waited for that opens now.
  if (p['onWorkspaceShared'] && deviceHasWorkspace(adopted, p['deviceId']) && !(anchor && deviceHasWorkspace(anchor, p['deviceId']))) {
    try { p['onWorkspaceShared'](); } catch { /* Hint listener must never break roster verification. */ }
  }
}

function mergeRosterHistory(current: readonly SignedRoster[], incoming: SignedRoster): SignedRoster[] {
  const byVersion = new Map<number, SignedRoster>();
  for (const snap of current) byVersion.set(snap.body.version, snap);
  byVersion.set(incoming.body.version, incoming);
  const sorted = [...byVersion.values()].sort((a, b) => a.body.version - b.body.version);
  return sorted.length > MAX_LOCAL_ROSTER_HISTORY ? sorted.slice(-MAX_LOCAL_ROSTER_HISTORY) : sorted;
}

/**
 * The newest roster this device verified for the room, from its local history, is where verification resumes after a
 * reload: nothing older, and nothing else under the same version, is taken from the room service again.
 */
export async function seedRosterAnchor(p: BrowserPeers, unreadable = false, pinUnusable = false, floorUnknown = false): Promise<void> {
  if (p['rosterAnchor']) return;
  const anchorHost = await read<string>(p['anchorHostKey'], (v): v is string => typeof v === 'string' && /^[0-9a-f]{64}$/.test(v)).catch(() => undefined);
  // Without a verified anchor, the floor is the mark: unreadable, no roster is taken until a link with a full host pin
  // is opened (rosterFloorLost); the person opening that link is what brings the room back.
  const floorLost = () => { if (floorUnknown && !p['linkPinned']) p['rosterFloorLost'] = true; };
  if (!p['rosterHistoryCache'].length) {
    // Fails closed: a device that verified a roster before (it kept the host it reached) but holds no history now stays
    // pinned to that host and trusts nobody the service lists until a roster from it verifies. One whose kept history
    // could not be read, with no host to pin, takes no roster at all (rosterLost).
    if (anchorHost) p['pinnedHost'] = anchorHost;
    else if ((unreadable || pinUnusable) && !p['pinnedHost']) p['rosterLost'] = true;
    floorLost();
    return;
  }
  // A host transfer's roster verifies only with the roster before it, so the kept chain is walked (roster-check.ts).
  const resumed = await resumeRosterAnchor({ roomId: p['roomId'], history: p['rosterHistoryCache'], anchorHost, linkPin: p['pinnedHost'] });
  // The newest version kept is refused to go back below, whether or not the chain to it still verifies.
  p['highestRosterVersion'] = Math.max(p['highestRosterVersion'], resumed.highest);
  const latest = resumed.roster;
  if (!latest || !resumed.host || p['rosterAnchor']) {
    if (resumed.reason) p['trustNotice'](`resume:${resumed.reason}`, ROSTER_NOTICES.resume(resumed.reason));
    if (anchorHost) p['pinnedHost'] = anchorHost;
    else if (!p['pinnedHost'] && !p['rosterAnchor']) p['rosterLost'] = true;
    if (!p['rosterAnchor']) floorLost();
    return;
  }
  await p['rosterHashOf'](latest);
  p['rosterAnchor'] = latest;
  p['verifiedRoster'] = rosterUsable(latest) ? latest : undefined;
  p['pinnedHost'] = resumed.host;
  p['vfsInitialRosterObserved'] = true;
  for (const r of latest.body.removed) if (r.revoked) p['vfsKnownRevokedIds'].add(r.id);
  await loadHold(p, latest);
}

/** Whether `roster` is one this device keeps (its history, or its own not yet delivered), signature and body alike. */
async function keptHere(p: BrowserPeers, roster: SignedRoster): Promise<boolean> {
  const mine = [...p['rosterHistoryCache'], ...p['unpublished']].find(r => r.body.version === roster.body.version && r.signature === roster.signature);
  if (!mine) return false;
  try { return await p['rosterHashOf'](mine) === await hashRosterBody(roster.body); } catch { return false; }
}

/** BrowserPeers.verifyIncomingRoster: judges the roster the room service serves (judgeIncomingRoster), and takes it if it verifies. */
export async function verifyIncomingRoster(p: BrowserPeers, status: RoomStatus, incoming: SignedRoster): Promise<void> {
  const anchor = p['rosterAnchor'];
  const judged = await judgeIncomingRoster({
    roomId: p['roomId'], incoming, anchor, highest: p['highestRosterVersion'], pinnedHost: p['pinnedHost'],
    lost: p['rosterLost'], floorLost: p['rosterFloorLost'], entryChecks: p['rosterEntryChecks'],
    tried: p['rosterCatchUp'], mark: attempt => { p['rosterCatchUp'] = attempt; }, retryMs: ROSTER_CATCH_UP_RETRY_MS,
    fetch: async since => answerFields('roster-chain', { since }, await p['api'].command('roster-chain', p['roomId'], { since })),
    selfId: p['deviceId'], delegations: status.delegations, now: p['now'](), everMarked: p['everMarked'],
    ...(p['freshPin'] ? { reanchor: { pin: p['freshPin'] } } : {}),
  });
  // A room link opened in this page load counts for the first roster judged after it, and for no other: used or
  // refused, or not needed because this device is not past the service's history, it is gone (a catch-up still
  // running decides nothing yet).
  const linkPin = p['freshPin'];
  if (!('pending' in judged && judged.pending)) p['freshPin'] = undefined;
  if (!('adopted' in judged)) {
    // The service's history no longer reaches this device's roster: a room link from the same host brings it back.
    if (judged.relink && !p['rosterRelink']) { p['rosterRelink'] = true; p['holdChanged'](); p['notify'](); }
    // ... and a change of host while it was away is never taken from a link: the page says how to continue.
    if (judged.hostChanged) {
      const link = linkPin && !samePin(linkPin, judged.hostChanged.anchored) ? linkPin : p['rosterHostChanged']?.link;
      const next = { ...judged.hostChanged, ...(link ? { link } : {}) };
      const was = p['rosterHostChanged'];
      if (!was || was.anchored !== next.anchored || was.served !== next.served || was.link !== next.link) { p['rosterHostChanged'] = next; p['holdChanged'](); p['notify'](); }
    }
    // The roster before the first one this device, as host, signed and the service has not taken yet is no news.
    // Only the very roster this device holds at that version (signature and hash): a version alone says nothing.
    const waiting = p['unpublished'][0];
    const known = !!waiting && !!judged.notice?.[0].startsWith('roster-old:') && incoming.body.version >= waiting.body.version - 1
      && await keptHere(p, incoming);
    // The host ignoring a roster it did not sign is no connection problem: said in the room's trust notes, not as a network
    // notice, and nothing is held.
    if (judged.ignoredAsHost) { if (!p['rosterIgnoredAsHost']) { p['rosterIgnoredAsHost'] = true; p['notify'](); } }
    else if (judged.notice && !known) p['trustNotice'](...judged.notice);
    if (judged.unlisted && !p['rosterAnchor']) p['rosterUnlisted'] = true;
    if (judged.ahead && p['rosterAnchor'] === anchor && !p['rosterAhead']) { p['rosterAhead'] = incoming.body.version; p['holdChanged'](); await saveHold(p); }
    return;
  }
  if (judged.reanchored) {
    await reanchor(p, judged.adopted, judged.host, judged.reanchored.hostChanged);
    // The holds proved past the roster taken again stay: adoptRoster settles only what that roster settles.
    const ahead = p['rosterAhead'];
    await adoptRoster(p, anchor, judged.adopted, judged.host, undefined, status);
    if (ahead !== undefined && ahead > judged.adopted.body.version && p['verifiedRoster'] === judged.adopted && !p['rosterAhead']) {
      p['rosterAhead'] = ahead;
      p['holdChanged']();
      await saveHold(p);
    }
    return;
  }
  await adoptRoster(p, anchor, judged.adopted, judged.host, judged.before, status);
}

/** At most this many members are kept asked to share with at once (BrowserPeers.workspaceShares). */
export const MAX_ASKED_SHARES = 256;
const askedKey = (p: BrowserPeers) => `roster-asked:${p['deviceId']}:${p['roomId']}`;

/**
 * What the host asked for on this device and its roster does not carry yet (BrowserPeers.historyWanted, workspaceShares),
 * against `roster`, this device's newest: a request is signed into the roster after the one it is stamped with
 * (roster-publish.ts, wanted). A roster this device signed without it (a pass already signing when it was asked, or
 * one signed before a reload) carries it to the next pass, stamped with that roster; once a roster carries it, it is
 * done. Only a roster another device hosts drops it, and the host's page says so (askDropped) until it asks again: the
 * room never stays more open, or less, than the host asked without the host seeing it.
 */
export async function carryAsked(p: BrowserPeers, roster: SignedRoster): Promise<void> {
  const history = p['historyWanted'], shares = p['workspaceShares'];
  if (!history && !shares) return;
  const version = roster.body.version;
  if (roster.body.host !== p['deviceId']) {
    p['historyWanted'] = undefined;
    p['workspaceShares'] = undefined;
    p['askDropped'] = true;
  } else {
    if (history && version > history.version) {
      p['historyWanted'] = (roster.body.historyForNewcomers === true) === history.on ? undefined : { on: history.on, version };
    }
    if (shares && version > shares.version) {
      // A member that has the workspace now, or has left the room, is done with; one not listed yet waits for its admission.
      const ids = new Set([...shares.ids].filter(id => !shareDone(roster, id)));
      p['workspaceShares'] = ids.size ? { ids, version } : undefined;
    }
    if (p['historyWanted'] === history && p['workspaceShares'] === shares) return;
  }
  await saveAsked(p);
}

/** Keeps what the host asked for (carryAsked) across a reload, with a request dropped for another host's roster. */
export async function saveAsked(p: BrowserPeers): Promise<void> {
  const history = p['historyWanted'], shares = p['workspaceShares'], dropped = p['askDropped'];
  const record = { ...(history ? { history } : {}), ...(shares ? { shares: { ids: [...shares.ids], version: shares.version } } : {}), ...(dropped ? { dropped: true } : {}) };
  await (Object.keys(record).length ? p['put']([[askedKey(p), record]]) : p['put']([], [askedKey(p)])).catch(() => {});
}

/** Reads what the host asked for before a reload (saveAsked) and carries it against the roster this device holds. */
export async function loadAsked(p: BrowserPeers): Promise<void> {
  const saved = await read<unknown>(askedKey(p)).catch(() => undefined) as { history?: { on?: unknown; version?: unknown }; shares?: { ids?: unknown; version?: unknown }; dropped?: unknown } | undefined;
  if (!saved || typeof saved !== 'object') return;
  const stamp = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  if (typeof saved.history?.on === 'boolean' && stamp(saved.history.version)) p['historyWanted'] = { on: saved.history.on, version: saved.history.version as number };
  if (Array.isArray(saved.shares?.ids) && stamp(saved.shares.version)) {
    const ids = saved.shares.ids.filter((id): id is string => typeof id === 'string' && id.length > 0 && id.length <= 128).slice(0, MAX_ASKED_SHARES);
    if (ids.length) p['workspaceShares'] = { ids: new Set(ids), version: saved.shares.version as number };
  }
  p['askDropped'] = saved.dropped === true;
  if (p['rosterAnchor']) await carryAsked(p, p['rosterAnchor']);
}

/**
 * Taking the room's current roster again from a room link of the same host opened on this device (judgeIncomingRoster
 * `reanchored`): what this device kept of the old chain goes (the history and rosters it signed that the service never
 * took). The roster gossip stays: the claims heard and the holds they proved are judged again under the roster taken
 * (adoptRoster, settleClaims), so a hold naming a version above it stays. A browser never takes another host this way.
 */
async function reanchor(p: BrowserPeers, roster: SignedRoster, host: string, hostChanged: boolean): Promise<void> {
  p['rosterRelink'] = false;
  p['rosterHostChanged'] = undefined;
  p['rosterHistoryCache'] = [];
  p['unpublished'] = [];
  p['unpublishedTries'] = 0;
  if (p['fence'] && !p['stopped']) {
    await p['put']([[p['rosterHistoryKey'], []], [p['unpublishedKey'], []]]).catch(() => {});
  }
  if (hostChanged) {
    p['vfsInitialRosterObserved'] = false;
    p['vfsKnownRevokedIds'].clear();
    p['trustNotice'](`roster-reanchored:${roster.body.version}`, ROSTER_NOTICES.reanchoredHost(roster.body.version, host));
  }
}
