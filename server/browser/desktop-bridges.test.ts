import { expect, test } from 'bun:test';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { signRoster, type RosterEntry } from '../../src/browser/relay-crypto';
import { type DaemonRoom, type RoomRef } from '../agent-daemon';
import { BrowserAgent, RUNNER_ALIVE } from '../browser-agent';
import { desktopBridges, verifyPersonalHost } from '../desktop-bridges';
import { initPerson, personAgent, recordPersonRoom } from '../person';
import { claimRunner } from '../runner-guard';
import { tempDir, useTempDirs } from './bridge-runner-kit';

useTempDirs();
const write = (dir: string, file: string, value: unknown) => writeFileSync(join(dir, file), JSON.stringify(value));
const origin = 'https://example.test';

async function fixture(origin = 'https://example.test') {
  const home = tempDir(), agentHome = tempDir(), dir = tempDir(), registry = tempDir();
  const person = await initPerson(home), alice = crypto.randomUUID();
  const installed = new Map<number, string>(), actions: number[] = [], status: DaemonRoom[] = [];
  const make = () => desktopBridges({ home, dir, registry, alive: pid => pid === process.pid, status: () => status,
    installed: async () => installed, restart: async (_ref: RoomRef, pid, current) => { if (current()) actions.push(pid); return ''; } });
  async function add(linked = true, operatorId = alice) {
    const roomId = crypto.randomUUID(), bot = crypto.randomUUID();
    const agent = new BrowserAgent(agentHome, origin, roomId), device = await agent.ensureIdentity();
    write(agent.dir, 'room.json', { origin, roomId });
    write(agent.dir, RUNNER_ALIVE, { pid: process.pid, at: Date.now() });
    expect(claimRunner({ roomDir: agent.dir, registryDir: registry, roomId, deviceId: device.id }).ok).toBe(true);
    installed.set(process.pid, roomId);
    if (!linked) return { agent, roomId };
    recordPersonRoom({ roomId, origin, joinedAt: 1, kind: 'person' }, home, person.deviceId);
    const self = personAgent(roomId, home), owner = await self.ensureIdentity();
    const devices: RosterEntry[] = [
      { id: owner.id, sign: owner.publicKey, ...await self.encBinding(), role: 'human', memberId: alice },
      { id: device.id, sign: device.publicKey, ...await agent.encBinding(), role: 'agent', memberId: bot, operatorId },
    ];
    const roster = await signRoster({ v: 1, room: roomId, at: Date.now(), host: owner.id, version: 1, prev: '',
      devices: devices.sort((a, b) => a.id.localeCompare(b.id)), removed: [] }, input => self.sign(input));
    self.recordVerifiedRoster(roster, owner.id);
    write(self.dir, 'members.json', { memberId: alice, title: 'Test room', members: [
      { id: alice, name: 'Alex', role: 'human' }, { id: bot, name: 'Finch', role: 'agent', operatorId: alice }], devices: [] });
    return { agent, roomId };
  }
  return { home, agentHome, dir, registry, add, actions, installed, status, make };
}

test('a preview adopts one device without importing a sibling room or copying credentials, and survives daemon restart', async () => {
  const f = await fixture();
  await f.add(false);
  const good = await f.add(), manager = f.make();
  const before = await manager.request();
  expect(before.bridges).toHaveLength(2);
  const row = before.bridges!.find(b => !b.issue);
  expect(row).toMatchObject({ name: 'Finch', room: 'Test room', managed: false, running: true });
  expect(JSON.stringify(before)).not.toContain(f.agentHome);
  const after = await manager.request('manage-all', before.preview);
  expect(after.bridges!.filter(r => r.managed)).toHaveLength(1);
  const selected = await f.make().additional([]);
  expect(selected).toMatchObject([{ home: f.agentHome, roomId: good.roomId, dir: good.agent.dir, scoped: true }]);
  expect(selected[0].current?.()).toBe(true);
  expect(await f.make().additional([f.agentHome])).toEqual([]);
  expect(existsSync(join(f.home, 'agents'))).toBe(false);
  expect((await manager.request('manage-all', before.preview)).problem).toBeDefined();
  const managed = after.bridges!.find(r => r.managed)!;
  await manager.request('release', managed.id);
  expect(selected[0].current?.()).toBe(false);
  expect(await f.make().additional([])).toEqual([]);
  expect(f.actions).toEqual([]);
  expect(readFileSync(join(good.agent.dir, 'runner.run.lock'), 'utf8').trim()).toBe(String(process.pid));
});

test('signed operator overrides a matching display roster, and a held room cannot grant control', async () => {
  const f = await fixture();
  await f.add(true, crypto.randomUUID());
  expect((await f.make().request()).bridges![0].issue).toBeTruthy();
  const g = await fixture(), { roomId } = await g.add();
  const manager = g.make(), first = await manager.request();
  write(personAgent(roomId, g.home).dir, 'status.json', { trust: { stale: true } });
  expect((await manager.request('manage', first.bridges![0].id)).problem).toBeTruthy();
  expect(await manager.additional([])).toEqual([]);
});

test('a managed independent bridge loses desktop supervision on roster or identity loss', async () => {
  const f = await fixture(), { roomId } = await f.add();
  const service = f.make();
  await service.request('manage', (await service.request()).bridges![0].id);
  expect(await service.additional([])).toHaveLength(1);
  write(personAgent(roomId, f.home).dir, 'roster-history.json', []);
  expect(await service.additional([])).toHaveLength(0);
  expect((await service.request()).bridges![0].issue).toBeDefined();
  unlinkSync(join(f.home, 'identity.json'));
  expect(await service.additional([])).toEqual([]);
});

test('auto-management is opt-in, remembers releases, and never adopts an unverified process', async () => {
  const f = await fixture(), { roomId } = await f.add();
  const service = f.make();
  expect(await service.additional([])).toEqual([]);
  const enabled = await service.request('enable', (await service.request()).preview);
  expect(enabled.bridges[0].managed).toBe(true);
  f.installed.clear();
  expect(await f.make().additional([])).toEqual([]);
  f.installed.set(process.pid, roomId);
  const auto = f.make();
  expect(await auto.additional([])).toHaveLength(1);
  await auto.request('release', (await auto.request()).bridges![0].id);
  expect(await f.make().additional([])).toEqual([]);
});

test('auto-management waits for the host and picks up a verified bridge after the hold clears', async () => {
  const f = await fixture(), { roomId } = await f.add();
  const personal = personAgent(roomId, f.home).dir, service = f.make();
  write(personal, 'trust.json', { trust: { stale: true, held: true } });
  const enabled = await service.request('enable', (await service.request()).preview);
  expect(enabled).toMatchObject({ auto: true });
  expect(enabled.bridges[0]).toMatchObject({ managed: false, issue: expect.stringContaining('host device') });
  // The personal runner has a valid signed history. Only the runner can lift its hold.
  write(personal, 'trust.json', { trust: {} });
  expect(await service.additional([])).toMatchObject([{ roomId, scoped: true }]);
  expect((await service.request()).bridges[0].managed).toBe(true);
  expect(f.actions).toEqual([]);
});

test('missing personal membership and an unverified host give distinct recovery steps', async () => {
  const f = await fixture();
  const { roomId } = await f.add(false);
  expect((await f.make().request()).bridges[0].issue).toContain('Join this room');
  recordPersonRoom({ roomId, origin, joinedAt: 1, kind: 'person' }, f.home);
  expect((await f.make().request()).bridges[0].issue).toContain('room link');
});

test('only public room services expose recovery and the action follows the current hold', async () => {
  const custom = await fixture();
  await custom.add(false);
  expect((await custom.make().request()).bridges[0].recovery).toBeUndefined();
  const origin = 'https://meshrooms.ai', f = await fixture(origin);
  const { roomId } = await f.add(false);
  const manager = f.make(), row = async () => (await manager.request()).bridges[0];
  const first = await row();
  expect(first.recovery).toEqual({ kind: 'join', roomId, origin });
  const self = recordPersonRoom({ roomId, origin, joinedAt: 1, kind: 'person' }, f.home);
  expect((await row()).recovery?.kind).toBe('verify');
  write(self.dir, 'trust.json', { trust: { stale: true, held: true } });
  const stale = await row();
  expect(stale.id).not.toBe(first.id);
  expect(stale.recovery).toEqual({ kind: 'renew', roomId, origin });
  expect((await manager.request('manage', stale.id)).problem).toBeTruthy();
});

test('a room link verifies only a missing pin against a signed list containing this personal device', async () => {
  const f = await fixture(), { roomId } = await f.add();
  const self = personAgent(roomId, f.home), owner = await self.ensureIdentity();
  const roster = self.rosterHistory({ strict: true }).at(-1)!;
  const url = origin + '/r/' + roomId + '#h=';
  const link = url + owner.id.slice(0, 32);
  await expect(verifyPersonalHost(f.home, link)).rejects.toThrow();
  unlinkSync(join(self.dir, 'roster-anchor.json'));
  write(self.dir, 'room.json', { origin, roomId, person: true });
  write(self.dir, 'roster-history.json', []);
  write(self.dir, 'status.json', { roster });
  await expect(verifyPersonalHost(f.home, url + 'b'.repeat(32))).rejects.toThrow();
  await expect(verifyPersonalHost(f.home, link.replace('example.test', 'other.test'))).rejects.toThrow();
  write(self.dir, 'status.json', { roster: { ...roster, signature: 'invalid' } });
  await expect(verifyPersonalHost(f.home, link)).rejects.toThrow();
  expect(personAgent(roomId, f.home).hostPin).toBeUndefined();
  write(self.dir, 'status.json', { roster });
  expect(await verifyPersonalHost(f.home, link)).toEqual({ verified: true });
  expect(personAgent(roomId, f.home).hostPin).toBe(owner.id.slice(0, 32));
  expect((await f.make().request()).bridges[0].managed).toBe(false);
  expect(f.actions).toEqual([]);
});

test('a pending local removal and a runner hold both invalidate an open preview immediately', async () => {
  const f = await fixture(), { agent, roomId } = await f.add();
  const service = f.make(), first = await service.request();
  const personal = personAgent(roomId, f.home).dir;
  write(personal, 'removals.json', [{ id: (await agent.ensureIdentity()).id, at: Date.now() }]);
  expect((await service.request('manage-all', first.preview)).problem).toBeDefined();
  unlinkSync(join(personal, 'removals.json'));
  write(personal, 'trust.json', { trust: { stale: true } });
  const latest = await service.request('manage', first.bridges[0].id);
  expect(latest.bridges[0]).toMatchObject({ room: 'Test room', managed: false, issue: expect.stringContaining('renew') });
  expect(await service.additional([])).toEqual([]);
});

test('an independent runner with a conflicting or unreadable live lock is left alone', async () => {
  const f = await fixture(), { agent } = await f.add();
  const service = f.make();
  await service.request('manage', (await service.request()).bridges[0].id);
  writeFileSync(join(agent.dir, 'runner.run.lock'), '');
  expect(await service.additional([])).toEqual([]);
  unlinkSync(join(agent.dir, 'runner.run.lock'));
  expect(await service.additional([])).toEqual([]);
});

test('restarting requires a managed current device and its two live locks', async () => {
  const f = await fixture(), { agent, roomId } = await f.add();
  f.status.push({ roomId, home: f.agentHome, state: 'supervised', runner: { pid: process.pid }, watcher: { wakes: 'off' } } as DaemonRoom);
  const service = f.make(), first = (await service.request()).bridges![0];
  expect((await service.request('restart', first.id)).problem).toBeTruthy();
  const now = (await service.request('manage', first.id)).bridges![0];
  await service.request('restart', now.id);
  expect(f.actions).toEqual([process.pid]);
  unlinkSync(join(agent.dir, 'runner.run.lock'));
  expect((await service.request('restart', now.id)).problem).toBeTruthy();
  expect(f.actions).toEqual([process.pid]);
});
