/**
 * Desktop control of existing agent-room devices. The daemon owns this file and serves the
 * inventory only to the native shell. A reference never imports a folder, secret or binding.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { resumeRosterAnchor } from '../src/browser/roster-check';
import { PUBLIC_ROOM_SERVICES, roomSyncPaused, sameRoomService } from '../src/browser/protocol';
import { rosterUsable, verifyRoster } from '../src/browser/roster-crypto';
import { excludesEntry, exclusionsOf, ROSTER_MAX_AHEAD_MS, ROSTER_STALE_MS } from '../src/browser/roster-trust';
import { heldReason } from './agents';
import { ROOM_RETIRED, ROOM_STOPPED, type DaemonRoom, type RoomRef } from './agent-daemon';
import { HOST_CHANGED_FILE, LOCAL_REMOVALS_FILE, PERSON_STATUS_FILE, type PersonStatus, parseRoomUrl, readJson, readJsonStrict, readLocalRemovals,
  RELINK_FILE, replaceFile, ROOM_CLOSED_FILE, RUNNER_ALIVE, RUNNER_TRUST_FILE, type RunnerTrust } from './browser-agent';
import { plainText } from './detectors/harnesses';
import { personAgent, personIdentity, personRooms, recordPersonRoom } from './person';
import { deviceKey, RUNNER_RUN_LOCK, type RunnerRegistryEntry } from './runner-guard';

const hex = /^[a-f0-9]{64}$/, uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
const digest = (...parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const fold = (path: string) => process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path);
const pidOf = (path: string) => { try { return Number(readFileSync(path, 'utf8')); } catch { return NaN; } };
const stamp = (path: string) => { try { const s = statSync(path, { bigint: true }); return s.mtimeNs + ':' + s.size; } catch { return ''; } };
const roomDir = (home: string, roomId: string) => join(home, 'browser-agents', roomId);
type Target = { home: string; roomId: string; deviceId: string };
type Policy = { auto: boolean; managed: Target[]; excluded: string[] };
type Options = {
  home: string; dir: string; registry: string; alive(pid: number): boolean;
  status(): DaemonRoom[];
  installed(pids: number[]): Promise<Map<number, string>>;
  /**
   * Whether the entry names a runner the daemon hosts in its own process (runner-host.ts): verified by the host, as
   * `installed` verifies a runner process by its command line. Many rooms share the daemon's pid, so no lookup could.
   */
  hosted?(entry: RunnerRegistryEntry): boolean;
  restart(ref: RoomRef, pid: number, stillCurrent: () => boolean): Promise<string>;
};
const valid = (t: Target) => !!t && typeof t.home === 'string' && isAbsolute(t.home) && uuid.test(t.roomId) && hex.test(t.deviceId);
const keyOf = (t: Target) => digest(fold(t.home), t.roomId, t.deviceId);
const blank = (): Policy => ({ auto: false, managed: [], excluded: [] });
// Only the two public service addresses may become browser destinations.
// Never pass a free-form URL, a join secret or a local agent path to the drawer.
function recovery(kind: 'renew' | 'join' | 'verify', roomId: string, origin?: string) {
  return origin && PUBLIC_ROOM_SERVICES.includes(origin) ? { kind, roomId, origin } : undefined;
}
const stopFiles = [ROOM_CLOSED_FILE, ROOM_STOPPED, ROOM_RETIRED];
const trustFiles = ['room.json', 'roster-history.json', 'roster-anchor.json', 'members.json', PERSON_STATUS_FILE,
  RUNNER_TRUST_FILE, LOCAL_REMOVALS_FILE, HOST_CHANGED_FILE, RELINK_FILE, ...stopFiles];

/** Confirm a missing pin against an existing membership. Never sends a join
 * request, starts a runner, replaces an anchor or grants desktop control. */
export async function verifyPersonalHost(home: string, link: string) {
  const { roomId, origin, hostPin } = parseRoomUrl(link);
  const room = personRooms(home).find(r => r.roomId === roomId && sameRoomService(r.origin, origin));
  const self = personIdentity(home);
  if (!room || !hostPin || !self) throw Error('Use a pinned link for an existing personal room.');
  const agent = personAgent(roomId, home, room.origin, { mkdir: false });
  const member = agent.members().memberId;
  const current = () => !agent.rosterAnchorHost() && !agent.rosterHighWater() && !agent.rosterHistory({ strict: true }).length
    && !personAgent(roomId, home, room.origin, { mkdir: false }).hostPin
    && !stopFiles.some(file => existsSync(join(agent.dir, file))) && personIdentity(home)?.id === self.id
    && personRooms(home).some(r => r.roomId === roomId && r.origin === room.origin) && agent.members().memberId === member;
  if (!member || !current() || await heldReason(agent, Date.now(), self.id)) throw Error('Check the room’s current verification status.');
  const { roster } = readJsonStrict<Partial<PersonStatus>>(join(agent.dir, PERSON_STATUS_FILE), {});
  if (!roster || !(await verifyRoster(roster, { roomId, expectedHostPin: hostPin })).ok
    || !rosterUsable(roster) || Date.now() - roster.body.at > ROSTER_STALE_MS || roster.body.at > Date.now() + ROSTER_MAX_AHEAD_MS
    || !roster.body.devices.some(d => d.role === 'human' && d.id === self.id && d.sign === self.publicKey && d.memberId === member)
    || !current()) throw Error('A current signed device list must match both the host and this device.');
  recordPersonRoom(room, home, hostPin);
  return { verified: true };
}

/** Resolve the person's own signed membership, including host hand-offs and the saved rollback floor. */
async function operator(home: string, owner: string, roomId: string, origin: string) {
  const person = personAgent(roomId, home, origin, { mkdir: false });
  const trust = readJsonStrict<RunnerTrust>(join(person.dir, RUNNER_TRUST_FILE), {}).trust;
  if (trust?.stale) return { recovery: recovery('renew', roomId, origin),
    issue: 'The device list expired. Open this room on the host device or hosting browser profile to renew it.' };
  if (roomSyncPaused(trust) || await heldReason(person, Date.now(), owner))
    return { issue: 'Room sync is paused. Open the room to check its device list.' };
  const anchorHost = person.rosterAnchorHost(), linkPin = person.hostPin;
  if (!anchorHost && !linkPin) return { recovery: recovery('verify', roomId, origin),
    issue: 'This computer cannot verify the host yet. Open a fresh room link from the host.' };
  const history = person.rosterHistory({ strict: true });
  const { roster, highest } = await resumeRosterAnchor({ roomId, history, anchorHost, linkPin });
  if (!roster || highest < (person.rosterHighWater() ?? 0)) return;
  if (!rosterUsable(roster)) return { issue: 'The device list needs an update. Ask the host to open this room in the latest Meshrooms.' };
  const self = roster.body.devices.find(d => d.id === owner && d.role === 'human');
  const members = person.members();
  if (!self || self.sign !== personIdentity(home)?.publicKey || self.memberId !== members.memberId) return;
  const excluded = exclusionsOf(readLocalRemovals(person.dir), owner);
  return { devices: roster.body.devices.filter(d => !excludesEntry(excluded, d)), member: self.memberId, members };
}

export function desktopBridges(options: Options) {
  const { home, dir, registry } = options;
  // The registry also holds stale entries after crashes. Read new entry files once, and
  // check both locks and the current heartbeat again before using any cached discovery.
  let discovered: Target[] = [], registryStamp = '', lastScan = 0, nextAuto = 0;
  let writing = false;
  const checked = new Map<number, { room: string; started: number }>();
  async function inspect(entries: (RunnerRegistryEntry | undefined)[]) {
    const pending = entries.filter((entry): entry is RunnerRegistryEntry =>
      !!entry && !options.hosted?.(entry) && checked.get(entry.pid)?.started !== entry.startedAt);
    if (!pending.length) return;
    const found = await options.installed(pending.map(e => e.pid));
    for (const e of pending) if (found.get(e.pid) === e.roomId) checked.set(e.pid, { room: e.roomId, started: e.startedAt });
  }
  const installed = (e: RunnerRegistryEntry) => !!options.hosted?.(e) || (checked.get(e.pid)?.room === e.roomId && checked.get(e.pid)?.started === e.startedAt);
  const cache = new Map<string, { stamp: string; until: number; value: ReturnType<typeof operator> }>();
  function discover() {
    const current = stamp(registry);
    if (current === registryStamp && Date.now() - lastScan < 60_000) return discovered;
    const next: Target[] = [];
    for (const name of current ? readdirSync(registry) : []) {
      if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
      try {
        const entry = JSON.parse(readFileSync(join(registry, name), 'utf8')) as RunnerRegistryEntry;
        if (!Number.isSafeInteger(entry.pid) || entry.pid <= 1 || !options.alive(entry.pid) || !isAbsolute(entry.folder)) continue;
        const t = { roomId: entry.roomId, deviceId: entry.deviceId, home: dirname(dirname(entry.folder)) };
        if (valid(t) && name === deviceKey(t.roomId, t.deviceId) + '.json' && fold(t.home) !== fold(home)
          && fold(entry.folder) === fold(roomDir(t.home, t.roomId))) next.push(t);
      } catch { /* Retired while listing, or not an entry. */ }
    }
    registryStamp = current;
    lastScan = Date.now();
    return discovered = next;
  }

  function live(t: Target) {
    const folder = roomDir(t.home, t.roomId), base = join(registry, deviceKey(t.roomId, t.deviceId));
    const pid = pidOf(base + '.lock');
    if (!Number.isSafeInteger(pid) || pid <= 1 || pidOf(join(folder, RUNNER_RUN_LOCK)) !== pid || !options.alive(pid)) return;
    const entry = readJson<RunnerRegistryEntry | null>(base + '.json', null);
    if (!entry || entry.pid !== pid || entry.roomId !== t.roomId || entry.deviceId !== t.deviceId ||
        typeof entry.folder !== 'string' || fold(entry.folder) !== fold(folder) || !Number.isFinite(entry.startedAt)) return;
    const proof = readJson<{ pid?: number; at?: number; removedSince?: number }>(join(folder, RUNNER_ALIVE), {});
    if (proof?.pid !== pid || typeof proof.at !== 'number' || Math.abs(Date.now() - proof.at) >= 15_000 || proof.removedSince !== undefined) return;
    return entry;
  }

  const policyFile = (owner: string) => join(dir, 'bridges-' + owner + '.json');
  function settings(owner: string) {
    const file = policyFile(owner);
    const policy = readJsonStrict<Policy>(file, blank());
    if (typeof policy?.auto !== 'boolean' || !Array.isArray(policy.managed) || !policy.managed.every(valid)
      || !Array.isArray(policy.excluded) || !policy.excluded.every(k => hex.test(k))) throw Error('Cannot read bridge settings.');
    return { policy, save: () => replaceFile(file, JSON.stringify(policy)) };
  }

  function access(owner: string) {
    const rooms = new Map(personRooms(home).map(r => [r.roomId, r.origin]));
    return async (t: Target) => {
      const folder = roomDir(t.home, t.roomId), personal = roomDir(home, t.roomId), origin = rooms.get(t.roomId);
      if (stopFiles.some(file => existsSync(join(folder, file)) || existsSync(join(personal, file))))
        return { issue: 'A room is stopped, closed or retired.' };
      const room = readJson<{ origin?: string; roomId?: string }>(join(folder, 'room.json'), {});
      if (!room?.origin || room.roomId !== t.roomId || (origin && !sameRoomService(room.origin, origin))) return { issue: 'Room service or room ID differs.' };
      const identity = readJson<{ id?: string; publicKey?: string }>(join(folder, 'identity.json'), {});
      if (identity?.id !== t.deviceId) return { issue: 'The bridge device has changed.' };
      if (!origin) return { recovery: recovery('join', t.roomId, room.origin),
        issue: 'No personal membership on this computer. Join this room with your personal device to manage the bridge.' };
      const trustStamp = () => digest(owner, origin, stamp(join(home, 'identity.json')), ...trustFiles.map(f => stamp(join(personal, f))));
      const deviceStamp = () => digest(...['identity.json', 'room.json', ...stopFiles].map(f => stamp(join(folder, f))));
      const version = trustStamp(), source = deviceStamp();
      const current = () => version === trustStamp() && source === deviceStamp()
        && personRooms(home).some(r => r.roomId === t.roomId && r.origin === origin);
      let item = cache.get(t.roomId);
      if (!item || item.stamp !== version || item.until <= Date.now()) {
        item = { stamp: version, until: Date.now() + 15_000, value: operator(home, owner, t.roomId, origin).catch(() => undefined) };
        cache.set(t.roomId, item);
      }
      const roster = await item.value;
      if (!roster || !roster.devices) {
        const label = readJson<{ title?: string }>(join(personal, 'members.json'), {});
        return { room: plainText(label?.title, 100), recovery: roster?.recovery,
          issue: roster?.issue || 'Waiting for a current, verified room roster.' };
      }
      const title = plainText(roster.members.title, 100) || t.roomId.slice(0, 8);
      const device = roster.devices.find(d => d.id === t.deviceId && d.sign === identity.publicKey);
      if (!device || device.role !== 'agent' || device.operatorId !== roster.member)
        return { room: title, issue: 'This device is not listed as your agent.' };
      const member = roster.members.members.find(m => m.id === device.memberId);
      if (!member || member.unconfirmed || member.role !== 'agent' || member.operatorId !== roster.member)
        return { room: title, issue: 'Waiting for confirmed agent membership.' };
      return { name: plainText(member.name, 72) || 'Agent', room: title, current };
    };
  }
  // Browser clients get neither this inventory nor any commands. Preview IDs bind each
  // action to the local person, bridge device, process generation and current consent.
  async function inventory(owner: string, policy: Policy) {
    const status = new Map(options.status().map(r => [fold(roomDir(r.home, r.roomId)), r]));
    const targets = new Map([...policy.managed, ...discover()].map(t => [keyOf(t), t]));
    const managed = new Set(policy.managed.map(keyOf)), check = access(owner);
    await inspect([...targets.values()].map(live));
    const rows = [];
    for (const [key, target] of targets) {
      const folder = roomDir(target.home, target.roomId);
      const entry = live(target), selected = managed.has(key);
      if (!entry && !selected) continue;
      const info = await check(target), service = status.get(fold(folder));
      const issue = info.issue || (!entry ? 'Waiting for a live bridge and both device locks.'
        : !installed(entry) ? 'Development, parent-bound or unverified runner.' : undefined);
      const id = digest(owner, key, entry?.pid, entry?.startedAt, selected, issue, info.recovery);
      const current = () => {
        const next = live(target);
        return !!entry && next?.pid === entry.pid && next.startedAt === entry.startedAt && !!info.current?.();
      };
      rows.push({ target, key, current, view: { id, managed: selected, issue, recovery: info.recovery, name: info.name || 'Unverified bridge',
        room: info.room || 'Room ' + target.roomId.slice(0, 8), running: !!entry,
        tracked: !!entry && service?.runner.pid === entry.pid, registered: !!service && !service.scoped,
        version: service?.runner.pid === entry?.pid ? service?.runner.version : undefined,
        wakes: service?.watcher.wakes, waiting: service?.runner.replacement?.waitingFor,
        pid: entry?.pid, device: target.deviceId.slice(0, 8) } });
    }
    return rows;
  }

  async function run(action = 'list', id?: string) {
    const owner = personIdentity(home)?.id;
    if (!owner || !hex.test(owner)) return { bridges: [], preview: undefined, problem: 'Connect your personal device first.' };
    const { policy, save } = settings(owner);
    const rows = await inventory(owner, policy);
    const ready = rows.filter(r => !r.view.issue && !r.view.managed);
    const preview = digest(owner, policy.auto, ready.map(r => r.view.id).sort());
    const view = (problem?: string) => ({ bridges: rows.map(r => r.view), auto: policy.auto, preview, problem });
    if (action === 'list') return view();
    const stale = () => view('The bridge list changed. Refresh and review it again.');
    if (owner !== personIdentity(home)?.id) return stale();
    if (action === 'enable' || action === 'disable') {
      if (id !== preview) return stale();
      policy.auto = action === 'enable';
      nextAuto = 0;
    } else if (action === 'manage-all' || action === 'manage' || action === 'automatic') {
      if (action === 'manage-all' && id !== preview) return stale();
      const chosen = ready.filter(r => action === 'manage-all' || (action === 'automatic'
        ? policy.auto && !policy.excluded.includes(r.key) : r.view.id === id));
      if (!chosen.length) return action === 'automatic' ? view() : stale();
      for (const row of chosen) {
        if (!row.current()) return stale();
        policy.managed.push(row.target);
        policy.excluded = policy.excluded.filter(k => k !== row.key);
      }
    } else {
      const row = rows.find(r => r.view.id === id && r.view.managed);
      if (!row) return stale();
      if (action === 'release') {
        policy.managed = policy.managed.filter(t => keyOf(t) !== row.key);
        policy.excluded.push(row.key);
      } else if (action === 'restart') {
        const { home: agentHome, roomId } = row.target;
        if (row.view.issue || !row.view.pid || !row.view.tracked) return stale();
        const ref = { home: agentHome, roomId, dir: roomDir(agentHome, roomId) };
        const problem = await options.restart(ref, row.view.pid, () =>
          personIdentity(home)?.id === owner && row.current());
        if (problem) return view(problem);
        registryStamp = '';
        return run('list');
      } else return stale();
    }
    save();
    if (action === 'enable') return run('automatic');
    return run('list');
  }

  async function request(action = 'list', id?: string) {
    if (writing) return { bridges: [], preview: undefined, problem: 'A bridge change is in progress. Refresh in a moment.' };
    writing = true;
    try { return await run(action, id); }
    finally { writing = false; }
  }

  // Already registered homes keep their original CLI supervision. Independent runners
  // join only at room granularity, and cannot confer authority over adjacent folders.
  async function additional(registered: string[]): Promise<RoomRef[]> {
    const owner = personIdentity(home)?.id;
    if (!owner || !hex.test(owner)) return [];
    let { policy } = settings(owner);
    if (policy.auto && Date.now() >= nextAuto && !writing) {
      nextAuto = Date.now() + 30_000;
      await request('automatic');
      policy = settings(owner).policy;
    }
    if (!policy.managed.length) return [];
    const file = policyFile(owner), selected = stamp(file);
    const known = new Set(registered.map(fold)), check = access(owner), refs: RoomRef[] = [];
    const candidates = policy.managed.filter(t => !known.has(fold(t.home)));
    await inspect(candidates.map(live));
    for (const t of candidates) {
      const { current } = await check(t);
      if (!current) continue;
      const folder = roomDir(t.home, t.roomId);
      const entry = live(t);
      if (entry && !installed(entry)) continue;
      // A dead runner may be repaired. A live or unreadable lock without corroboration
      // might belong to a new process or another copy of the device.
      if (!entry && [join(folder, RUNNER_RUN_LOCK), join(registry, deviceKey(t.roomId, t.deviceId) + '.lock')].some(path => {
        if (!existsSync(path)) return false;
        const pid = pidOf(path);
        return !Number.isSafeInteger(pid) || pid <= 1 || options.alive(pid);
      })) continue;
      refs.push({ home: t.home, roomId: t.roomId, dir: folder, scoped: true,
        current: () => !!selected && stamp(file) === selected && personIdentity(home)?.id === owner && current() });
    }
    return personIdentity(home)?.id === owner ? refs : [];
  }
  return { request, additional };
}
