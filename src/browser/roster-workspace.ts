/**
 * Who has the room's workspace: its documents, files, folder tree and canvas (docs/flows/history-replication.md,
 * "The workspace"). Judged from the verified roster only:
 *
 * - with history for newcomers on, every member;
 * - in a roster that records no member joins (one written by older code), every member, as before;
 * - otherwise the host's member, and each member whose join record carries `workspace` (MemberJoin.workspace): set on
 *   every member when the record starts (the first roster that records members, so at an upgrade the members of the
 *   room keep what they hold) and when a roster turns history off, and on a member the host shares it with, at
 *   admission or later. It is per member, so every device of a member follows it, and it is never taken back: the host
 *   removes the member instead.
 *
 * A member without it is granted no room key, is wrapped no new epoch, is served and sent no document or canvas
 * record, and its own devices start no document or canvas engine.
 */
import type { MemberJoin, SignedRoster } from './relay-crypto';

type RosterLike = { body: Pick<SignedRoster['body'], 'host' | 'devices' | 'memberJoins' | 'historyForNewcomers'> };

/**
 * Whether `memberId` has the workspace by `roster`. With no verified roster nothing is judged here (true): no device
 * grants a room key without one.
 */
export function hasWorkspace(roster: RosterLike | undefined, memberId: string | undefined): boolean {
  if (!roster) return true;
  const b = roster.body;
  if (b.historyForNewcomers === true || !b.memberJoins) return true;
  if (memberId === undefined) return false;
  return b.devices.some(d => d.id === b.host && d.memberId === memberId) || b.memberJoins.some(j => j.id === memberId && j.workspace === true);
}

/** What a device without the workspace is told when it asks for a document, a file or the canvas. */
export const NOT_SHARED_MESSAGE = 'The room’s documents and canvas are not shared with you yet. The host can share them with you.';

/** Whether `roster` opens the workspace to every member: history for newcomers on, or a record from older code. */
export const workspaceOpen = (roster: RosterLike): boolean => roster.body.historyForNewcomers === true || !roster.body.memberJoins;

/**
 * Whether the device `deviceId` has the workspace by `roster`, the roster this device verified (none: no). While the
 * workspace is open to every member, every device the roster does not remove, as before (a device another member
 * certified included). Otherwise only a device the roster lists, of a member that has it: a device certified but not
 * listed yet waits for the host's roster, whoever's it is.
 */
export function deviceHasWorkspace(roster: (RosterLike & { body: { removed?: readonly { id: string }[] } }) | undefined, deviceId: string, memberId?: string): boolean {
  if (!roster || roster.body.removed?.some(r => r.id === deviceId)) return false;
  if (workspaceOpen(roster)) return true;
  const listed = roster.body.devices.find(d => d.id === deviceId);
  return !!listed && (memberId === undefined || listed.memberId === memberId) && hasWorkspace(roster, listed.memberId);
}

/**
 * Whether `deviceId` has the workspace as a device judges it from `roster`, the roster it verified (deviceHasWorkspace).
 * With none, every device only while the judging device has never held a roster for the room (`anchored` false: no
 * anchor kept, no host pin, none lost), as before rosters; a device that has ever been anchored waits instead. Browser
 * and bridge both judge by this (peers.ts and browser-agent.ts workspacePeer and their own workspace).
 */
export function workspaceGate(roster: Parameters<typeof deviceHasWorkspace>[0], anchored: boolean, deviceId: string, memberId?: string): boolean {
  return roster ? deviceHasWorkspace(roster, deviceId, memberId) : !anchored;
}

/**
 * The members of `shares` the next roster flags: member ids as they are, and a device asked for at its admission
 * (`device:<id>`, before the room service names its member) as the member `devices` lists it under.
 */
export function shareMembers(shares: Iterable<string>, devices: readonly { id: string; memberId: string }[]): Set<string> {
  const out = new Set<string>();
  for (const id of shares) {
    if (!id.startsWith(DEVICE_SHARE)) { out.add(id); continue; }
    const listed = devices.find(d => d.id === id.slice(DEVICE_SHARE.length));
    if (listed) out.add(listed.memberId);
  }
  return out;
}
/**
 * What a device's page shows of the workspace by `roster`, the roster it verified: `noWorkspace` when this device does
 * not have it ("not shared with you yet"), and the members in the room without it (`withoutWorkspace`, for the host's
 * share action). Nothing while it is open to every member, or with no verified roster.
 */
export function workspaceView(roster: (RosterLike & { body: { removed?: readonly { id: string }[] } }) | undefined, selfDeviceId: string): { noWorkspace?: true; withoutWorkspace?: string[] } {
  if (!roster || workspaceOpen(roster)) return {};
  const without = (roster.body.memberJoins ?? []).filter(j => !j.left && !hasWorkspace(roster, j.id)).map(j => j.id);
  return { ...(deviceHasWorkspace(roster, selfDeviceId) ? {} : { noWorkspace: true as const }), ...(without.length ? { withoutWorkspace: without } : {}) };
}
/** The prefix of a share asked for by device, at its admission (shareMembers). */
export const DEVICE_SHARE = 'device:';

/**
 * Whether a share the host asked for is done with by `roster`: its member has the workspace or has left; for one asked by
 * device, the device was removed, or the roster lists it under a member that has it. A device not listed yet waits.
 */
export function shareDone(roster: RosterLike & { body: { removed?: readonly { id: string }[] } }, id: string): boolean {
  if (id.startsWith(DEVICE_SHARE)) {
    const deviceId = id.slice(DEVICE_SHARE.length);
    if (roster.body.removed?.some(r => r.id === deviceId)) return true;
    const listed = roster.body.devices.find(d => d.id === deviceId);
    return !!listed && hasWorkspace(roster, listed.memberId);
  }
  return hasWorkspace(roster, id) || !!roster.body.memberJoins?.some(j => j.id === id && j.left);
}

/**
 * The member record of the host's next roster with the workspace flag (see the module comment): kept for a member that
 * has it while its membership lasts (same join time); set on the members in `share`; and set when the record starts or
 * history turns off, but only on members the roster before already held: a member admitted in that same roster gets it
 * only by the host's own share. In a room's first roster (no roster before) every member listed has it: they were in
 * the room before it had one.
 */
export function withWorkspace(
  current: { body: Pick<SignedRoster['body'], 'memberJoins' | 'historyForNewcomers'> & { devices?: readonly { memberId: string }[] } } | undefined,
  joins: readonly MemberJoin[],
  history: boolean,
  share: ReadonlySet<string> = new Set(),
): MemberJoin[] {
  const before = current?.body.memberJoins;
  const had = new Map((before ?? []).map(j => [j.id, j]));
  // Who keeps what they hold when the record starts (an upgrade: the members of the roster before) or history turns off
  // (the members the roster before recorded, under the same join), and nobody else.
  const held = (j: MemberJoin) => !current ? true
    : !before ? !!current.body.devices?.some(d => d.memberId === j.id)
    : current.body.historyForNewcomers === true && !history && had.get(j.id)?.at === j.at && !had.get(j.id)?.left;
  return joins.map(j => {
    const was = had.get(j.id);
    const keep = !!was?.workspace && was.at === j.at;
    const { workspace: _, ...rest } = j;
    return keep || (!j.left && (held(j) || share.has(j.id))) ? { ...rest, workspace: true as const } : rest;
  });
}
