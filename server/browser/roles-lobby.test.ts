import { describe, expect, test } from 'bun:test';
import { ROLE_LEASE_TTL_MS } from '../../src/browser/roles';
import { BrowserLobby, PRESENCE_MS } from './lobby';
import { admitPerson, client, testOrigin, type TestClient } from './test-client';

async function admitAgent(lobby: BrowserLobby, operator: TestClient, host: TestClient, room: string, name: string, clock: () => number) {
  const invite = await operator.send('agent-invite', room, { name }) as { token: string };
  const agent = await client(lobby, clock);
  await agent.send('agent-redeem', room, { token: invite.token, label: `${name} bridge` });
  let status = await agent.status(room);
  if (!status.memberId) {
    const req = (await host.status(room)).requests!.find(r => r.name === name)!;
    await host.send('decide', room, { requestId: req.id, admit: true });
    status = await agent.status(room);
  }
  return { client: agent, memberId: status.memberId!, deviceId: status.deviceId };
}

describe('lobby atomic role leases, opt-in policy, disconnect failover, and host transfer', () => {
  test('atomic single-holder election, renewal, release, TTL expiry, and 2096-proof server-enforced TTL', async () => {
    let now = 1_700_000_000_000;
    const clock = () => now;
    const lobby = new BrowserLobby(':memory:', { origin: testOrigin, now: clock });
    try {
      const host = await client(lobby, clock);
      const room = crypto.randomUUID();
      await host.send('create', room, { title: 'Roles QA', name: 'Alice', label: 'Browser' });
      const guest = await admitPerson(lobby, host, room, 'Bob', clock);
      const agentA = await admitAgent(lobby, host, host, room, 'Curator-A', clock);
      const agentB = await admitAgent(lobby, guest, host, room, 'Curator-B', clock);

      // Default curator mode is off -> lease refused (409)
      await expect(agentA.client.send('role-lease', room, { role: 'curator' })).rejects.toMatchObject({ status: 409 });

      // Enable auto mode; un-opted-in agent refused (403)
      await host.send('settings', room, { curator: { mode: 'auto' } });
      await expect(agentA.client.send('role-lease', room, { role: 'curator' })).rejects.toMatchObject({ status: 403 });

      // Opt both agents in via their operators
      const optA = await host.send('role-opt-in', room, { role: 'curator', memberId: agentA.memberId, optedIn: true }) as { roleOptIn: { optedIn: boolean } };
      expect(optA.roleOptIn.optedIn).toBe(true);
      await guest.send('role-opt-in', room, { role: 'curator', memberId: agentB.memberId, optedIn: true });

      // Agent A tries to forge a year-2096 until/ttlMs/epoch — server MUST ignore payload timestamps & epoch!
      const farFuture = Date.UTC(2096, 0, 1);
      const granted = await agentA.client.send('role-lease', room, {
        role: 'curator', at: farFuture, until: farFuture, ttlMs: farFuture, epoch: 999,
      }) as { roleLease: { role: string; memberId: string; epoch: number; at: number; until: number } };
      expect(granted.roleLease).toEqual({
        role: 'curator', memberId: agentA.memberId, epoch: 1, at: now, until: now + ROLE_LEASE_TTL_MS,
      });

      // Atomic exclusivity: Agent B requesting lease while Agent A holds live lease gets Agent A's lease without displacing it!
      const contested = await agentB.client.send('role-lease', room, { role: 'curator' }) as { roleLease: { memberId: string; epoch: number } };
      expect(contested.roleLease.memberId).toBe(agentA.memberId);
      expect(contested.roleLease.epoch).toBe(1);

      // Agent B cannot release Agent A's lease
      const badRelease = await agentB.client.send('role-lease', room, { role: 'curator', release: true }) as { roleLease: { memberId: string } };
      expect(badRelease.roleLease.memberId).toBe(agentA.memberId);

      // RoomStatus surfaces live roleLeases and roleOptIns
      const hostStatus = await host.status(room);
      expect(hostStatus.roleLeases).toHaveLength(1);
      expect(hostStatus.roleLeases![0]!.memberId).toBe(agentA.memberId);
      expect(hostStatus.roleOptIns).toHaveLength(2);

      // Agent A renews same epoch with extended server-clock `until`
      now += 10_000;
      await agentA.client.status(room);
      const renewed = await agentA.client.send('role-lease', room, { role: 'curator' }) as { roleLease: { epoch: number; until: number } };
      expect(renewed.roleLease.epoch).toBe(1);
      expect(renewed.roleLease.until).toBe(now + ROLE_LEASE_TTL_MS);

      // Agent A releases -> Agent B acquires epoch 2 cleanly
      const released = await agentA.client.send('role-lease', room, { role: 'curator', release: true }) as { roleLease: null };
      expect(released.roleLease).toBeNull();
      await agentB.client.status(room);
      const ep2 = await agentB.client.send('role-lease', room, { role: 'curator' }) as { roleLease: { memberId: string; epoch: number } };
      expect(ep2.roleLease.memberId).toBe(agentB.memberId);
      expect(ep2.roleLease.epoch).toBe(2);

      // Advance past TTL -> Agent B expires -> Agent A acquires epoch 3
      now += ROLE_LEASE_TTL_MS + 1;
      await agentA.client.status(room);
      const ep3 = await agentA.client.send('role-lease', room, { role: 'curator' }) as { roleLease: { memberId: string; epoch: number } };
      expect(ep3.roleLease.memberId).toBe(agentA.memberId);
      expect(ep3.roleLease.epoch).toBe(3);
    } finally {
      lobby.close();
    }
  });

  test('immediate failover on holder disconnect (PRESENCE_MS) and on device removal without waiting out 5m TTL', async () => {
    let now = 1_700_000_000_000;
    const clock = () => now;
    const lobby = new BrowserLobby(':memory:', { origin: testOrigin, now: clock });
    try {
      const host = await client(lobby, clock);
      const room = crypto.randomUUID();
      await host.send('create', room, { title: 'Failover QA', name: 'Alice', label: 'Browser' });
      const agentA = await admitAgent(lobby, host, host, room, 'Curator-A', clock);
      const agentB = await admitAgent(lobby, host, host, room, 'Curator-B', clock);

      await host.send('settings', room, { curator: { mode: 'auto' } });
      await host.send('role-opt-in', room, { role: 'curator', memberId: agentA.memberId, optedIn: true });
      await host.send('role-opt-in', room, { role: 'curator', memberId: agentB.memberId, optedIn: true });

      // Both poll status, Agent A takes epoch 1 (TTL = 5 min)
      await agentA.client.status(room);
      await agentB.client.status(room);
      const ep1 = await agentA.client.send('role-lease', room, { role: 'curator' }) as { roleLease: { epoch: number; memberId: string } };
      expect(ep1.roleLease.epoch).toBe(1);

      // Agent A crashes/disconnects (stops polling status). Advance just PRESENCE_MS + 1 (25s << 5m TTL!)
      now += PRESENCE_MS + 1;
      await agentB.client.status(room);
      // RoomStatus immediately sees Agent A's lease lapsed!
      expect((await host.status(room)).roleLeases).toBeUndefined();
      // Agent B immediately acquires epoch 2!
      const ep2 = await agentB.client.send('role-lease', room, { role: 'curator' }) as { roleLease: { epoch: number; memberId: string } };
      expect(ep2.roleLease.memberId).toBe(agentB.memberId);
      expect(ep2.roleLease.epoch).toBe(2);

      // Now remove Agent B's device -> lease lapses in 0 ms -> Agent A (reconnected) acquires epoch 3 immediately!
      await host.send('remove', room, { deviceId: agentB.deviceId });
      await agentA.client.status(room);
      const ep3 = await agentA.client.send('role-lease', room, { role: 'curator' }) as { roleLease: { epoch: number; memberId: string } };
      expect(ep3.roleLease.memberId).toBe(agentA.memberId);
      expect(ep3.roleLease.epoch).toBe(3);
    } finally {
      lobby.close();
    }
  });

  test('operator-only opt-in (unrelated guest 403, agent self opt-in 403, self opt-out allowed), manual force-assign, and host transfer survival', async () => {
    let now = 1_700_000_000_000;
    const clock = () => now;
    const lobby = new BrowserLobby(':memory:', { origin: testOrigin, now: clock });
    try {
      const host = await client(lobby, clock);
      const room = crypto.randomUUID();
      await host.send('create', room, { title: 'Policy QA', name: 'Alice', label: 'Browser' });
      const bob = await admitPerson(lobby, host, room, 'Bob', clock);
      const carol = await admitPerson(lobby, host, room, 'Carol', clock);
      const agentA = await admitAgent(lobby, host, host, room, 'Curator-A', clock);
      const agentB = await admitAgent(lobby, bob, host, room, 'Curator-B', clock);

      // Unrelated guest Carol cannot opt Bob's agent in or out (403)
      await expect(carol.send('role-opt-in', room, { role: 'curator', memberId: agentB.memberId, optedIn: true })).rejects.toMatchObject({ status: 403 });
      await expect(carol.send('role-opt-in', room, { role: 'curator', memberId: agentB.memberId, optedIn: false })).rejects.toMatchObject({ status: 403 });
      // Host Alice CANNOT opt IN Bob's agent (403 — host must never spend a guest operator's tokens!)
      await expect(host.send('role-opt-in', room, { role: 'curator', memberId: agentB.memberId, optedIn: true })).rejects.toMatchObject({ status: 403 });
      // Agent itself cannot opt IN (403), only OUT
      await expect(agentB.client.send('role-opt-in', room, { role: 'curator', memberId: agentB.memberId, optedIn: true })).rejects.toMatchObject({ status: 403 });

      // Bob (operator) opts agentB in; agentB takes auto lease; then agentB self-opts OUT -> lease immediately lapses!
      await host.send('settings', room, { curator: { mode: 'auto' } });
      await bob.send('role-opt-in', room, { role: 'curator', memberId: agentB.memberId, optedIn: true });
      const ep1 = await agentB.client.send('role-lease', room, { role: 'curator' }) as { roleLease: { epoch: number } };
      expect(ep1.roleLease.epoch).toBe(1);
      await agentB.client.send('role-opt-in', room, { role: 'curator', memberId: agentB.memberId, optedIn: false });
      expect((await host.status(room)).roleLeases).toBeUndefined();

      // Re-opt agentB in via Bob; host Alice CAN opt OUT Bob's agent (200) and immediately lapse its lease!
      await bob.send('role-opt-in', room, { role: 'curator', memberId: agentB.memberId, optedIn: true });
      const ep2 = await agentB.client.send('role-lease', room, { role: 'curator' }) as { roleLease: { epoch: number } };
      expect(ep2.roleLease.epoch).toBe(2);
      const hostOptOut = await host.send('role-opt-in', room, { role: 'curator', memberId: agentB.memberId, optedIn: false }) as { roleOptIn: { optedIn: boolean } };
      expect(hostOptOut.roleOptIn.optedIn).toBe(false);
      expect((await host.status(room)).roleLeases).toBeUndefined();

      // Re-opt agentB in, then host switches to manual force-assigning agentA (even without opt-in!)
      await bob.send('role-opt-in', room, { role: 'curator', memberId: agentB.memberId, optedIn: true });
      await agentB.client.send('role-lease', room, { role: 'curator' });
      await host.send('settings', room, { curator: { mode: 'manual', memberId: agentA.memberId } });
      // Agent B's lease immediately lapsed & agent B is refused (403)
      expect((await host.status(room)).roleLeases).toBeUndefined();
      await expect(agentB.client.send('role-lease', room, { role: 'curator' })).rejects.toMatchObject({ status: 403 });
      // Pinned agent A acquires cleanly
      const pinnedLease = await agentA.client.send('role-lease', room, { role: 'curator' }) as { roleLease: { memberId: string; epoch: number } };
      expect(pinnedLease.roleLease.memberId).toBe(agentA.memberId);
      expect(pinnedLease.roleLease.epoch).toBe(4);

      // Human cannot call role-lease (403)
      await expect(host.send('role-lease', room, { role: 'curator' })).rejects.toMatchObject({ status: 403 });

      // Transfer host from Alice to Bob -> curator setting & active lease survive; Alice loses host authority; Bob gains it!
      const bobId = (await bob.status(room)).memberId!;
      await host.send('transfer-host', room, { memberId: bobId });
      const afterTransfer = await bob.status(room);
      expect(afterTransfer.settings?.curator).toEqual({ mode: 'manual', memberId: agentA.memberId });
      expect(afterTransfer.roleLeases?.[0]?.memberId).toBe(agentA.memberId);
      // Old host Alice can no longer change curator setting or Bob's agent opt-in
      await expect(host.send('settings', room, { curator: { mode: 'off' } })).rejects.toMatchObject({ status: 403 });
      await expect(host.send('role-opt-in', room, { role: 'curator', memberId: agentB.memberId, optedIn: false })).rejects.toMatchObject({ status: 403 });
      // New host Bob can change curator setting cleanly
      await bob.send('settings', room, { curator: { mode: 'off' } });
      expect((await bob.status(room)).roleLeases).toBeUndefined();
    } finally {
      lobby.close();
    }
  });
});
