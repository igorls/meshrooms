import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeStorage, installFakeIndexedDB } from './test-indexeddb';
import {
  VAULT_MIN_PBKDF2_ITERATIONS,
  generateAccountDelegationKey,
  generateVaultMasterKey,
  sealVault,
  unsealVault,
  unwrapVmkWithPassphrase,
  wrapVmkWithPassphrase,
  zeroizeBytes,
  type PassphraseVaultSlot,
} from './account-vault';
import { BrowserApi } from './client';
import type { RoomStatus } from './protocol';
import { DEVICE_CAPABILITY_LEVEL } from './relay-crypto';
import { acceptDelegations } from './roster-check';
import { signDeviceCapability, verifyMemberAdk, verifyRoster } from './roster-crypto';
import { nextHostRoster } from './roster-publish';
import { TrustedDevices } from './roster-trust';
import { ACCOUNT_ADK_PUBLIC_KEY_STORAGE, BrowserSource } from './source';
import { identity, resetIdentityCache, sign, signDeviceEncKey } from './storage';
import { testDirectory } from '../../server/test-directory';
import { AccountService } from '../../server/browser/account';
import { browserHandler } from '../../server/browser/http';
import { BrowserLobby } from '../../server/browser/lobby';

installFakeIndexedDB();

function makeMemoryLocalStorage(): Storage {
  const store = new Map<string, string>();
  return {
    get length() { return store.size; },
    clear: () => { store.clear(); },
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => [...store.keys()][index] ?? null,
    removeItem: (key: string) => { store.delete(key); },
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
  };
}

describe('BrowserSource cached adkPublicKey auto-registration', () => {
  const originalLocalStorage = globalThis.localStorage;

  beforeEach(() => {
    fakeStorage.records.clear();
    resetIdentityCache();
    Object.defineProperty(globalThis, 'localStorage', {
      value: makeMemoryLocalStorage(),
      configurable: true,
      writable: true,
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'localStorage', {
      value: originalLocalStorage,
      configurable: true,
      writable: true,
    });
  });

  test('caches adkPublicKey on vaultPut, auto-registers on room create, and clears cache on signOut', async () => {
    const dev = await identity();
    const memberId = crypto.randomUUID();
    const room1 = crypto.randomUUID();
    const room2 = crypto.randomUUID();
    const profileCalls: { roomId: string; adk?: unknown; adkSig?: unknown }[] = [];

    const fakeApi = {
      account: async (action: string) => {
        if (action === 'account-vault-put') return { version: 1, updatedAt: Date.now() };
        if (action === 'account-unlink') return { linked: false };
        return {};
      },
      command: async (action: string, roomId: string, payload: Record<string, unknown> = {}) => {
        if (action === 'create') return {};
        if (action === 'status') {
          return {
            roomId,
            title: 'Created Room',
            epoch: 'e1',
            hostOnline: true,
            memberId,
            ownerId: memberId,
            deviceId: dev.id,
            members: [{ id: memberId, name: 'Alice', role: 'human', joinedAt: 1 }],
            devices: [{ id: dev.id, publicKey: dev.publicKey, label: 'Browser', memberId, admittedAt: 1 }],
            signals: [],
            iceServers: [],
          } satisfies RoomStatus;
        }
        if (action === 'profile') {
          profileCalls.push({ roomId, adk: payload.adk, adkSig: payload.adkSig });
          return {};
        }
        return {};
      },
    } as unknown as BrowserApi;

    const source = new BrowserSource(fakeApi, 15, 100, 15);
    const { adkPublicKey, adkPrivateJwk } = await generateAccountDelegationKey();
    const vmk = generateVaultMasterKey();
    const slot = await wrapVmkWithPassphrase(vmk, 'test-passphrase-123', { iterations: VAULT_MIN_PBKDF2_ITERATIONS });
    const blob = await sealVault({ v: 1, adkPublicKey, adkPrivateJwk, rooms: [] }, vmk, [slot], 1);

    await source.account.vaultPut!(0, blob);
    expect(localStorage.getItem(ACCOUNT_ADK_PUBLIC_KEY_STORAGE)).toBe(adkPublicKey);

    // Creating a new room after enabling Account Sync auto-registers profile { adk, adkSig }.
    await source.command('create', room1, { title: 'Post-Sync Room', name: 'Alice' });
    expect(profileCalls.length).toBe(1);
    expect(profileCalls[0]!.roomId).toBe(room1);
    expect(profileCalls[0]!.adk).toBe(adkPublicKey);
    expect(
      await verifyMemberAdk(dev.publicKey, room1, {
        memberId,
        adk: profileCalls[0]!.adk as string,
        by: dev.id,
        sig: profileCalls[0]!.adkSig as string,
      }),
    ).toBe(true);

    // Signing out (account-unlink) clears the cached adkPublicKey; subsequent room creation does not register ADK.
    await source.account.signOut();
    expect(localStorage.getItem(ACCOUNT_ADK_PUBLIC_KEY_STORAGE)).toBeNull();

    await source.command('create', room2, { title: 'Unlinked Room', name: 'Alice' });
    expect(profileCalls.length).toBe(1);
  });

  test('auto-registers profile { adk, adkSig } when opening a room missing this member ADK (or signed by a retired device)', async () => {
    const dev = await identity();
    const memberId = crypto.randomUUID();
    const roomId = crypto.randomUUID();
    const { adkPublicKey } = await generateAccountDelegationKey();
    localStorage.setItem(ACCOUNT_ADK_PUBLIC_KEY_STORAGE, adkPublicKey);

    let registeredAdk: { memberId: string; adk: string; by: string; sig: string } | undefined;
    const profileCalls: { adk?: unknown; adkSig?: unknown }[] = [];

    const fakeApi = {
      command: async (action: string, _roomId: string, payload: Record<string, unknown> = {}) => {
        if (action === 'profile') {
          profileCalls.push({ adk: payload.adk, adkSig: payload.adkSig });
          if (typeof payload.adk === 'string' && typeof payload.adkSig === 'string') {
            registeredAdk = { memberId, adk: payload.adk, by: dev.id, sig: payload.adkSig };
          }
          return {};
        }
        return {
          roomId,
          title: 'Joined Room',
          epoch: 'e1',
          hostOnline: true,
          memberId,
          ownerId: 'other-owner',
          deviceId: dev.id,
          members: [{ id: memberId, name: 'Alice', role: 'human', joinedAt: 1 }],
          devices: [{ id: dev.id, publicKey: dev.publicKey, label: 'Browser', memberId, admittedAt: 1 }],
          // Initially contains an ADK signed by a retired device NOT in `devices`, so this device must re-register.
          memberAdks: registeredAdk
            ? [registeredAdk]
            : [{ memberId, adk: adkPublicKey, by: 'retired-device-id', sig: 'A'.repeat(88) }],
          signals: [],
          iceServers: [],
        } satisfies RoomStatus;
      },
    } as unknown as BrowserApi;

    const source = new BrowserSource(fakeApi, 15, 100, 15);
    const handle = source.open(roomId, dev.id, {
      ready: () => {},
      status: () => {},
      messages: () => {},
      network: () => {},
      board: () => {},
      files: () => {},
      activity: () => {},
      decisions: () => {},
      reactions: () => {},
      position: () => {},
      closed: () => {},
      recent: () => {},
      lost: () => {},
    });

    try {
      const deadline = Date.now() + 2000;
      while (profileCalls.length === 0 && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 15));
      }
      expect(profileCalls.length).toBe(1);
      expect(profileCalls[0]!.adk).toBe(adkPublicKey);
      expect(
        await verifyMemberAdk(dev.publicKey, roomId, {
          memberId,
          adk: profileCalls[0]!.adk as string,
          by: dev.id,
          sig: profileCalls[0]!.adkSig as string,
        }),
      ).toBe(true);
    } finally {
      handle.dispose();
      await handle.done;
    }
  });

  test('falls back to in-memory ADK cache when localStorage throws SecurityError', async () => {
    const dev = await identity();
    const memberId = crypto.randomUUID();
    const roomId = crypto.randomUUID();
    const profileCalls: { roomId: string; adk?: unknown; adkSig?: unknown }[] = [];

    Object.defineProperty(globalThis, 'localStorage', {
      value: {
        getItem: () => { throw new DOMException('Blocked', 'SecurityError'); },
        setItem: () => { throw new DOMException('Blocked', 'SecurityError'); },
        removeItem: () => { throw new DOMException('Blocked', 'SecurityError'); },
      },
      configurable: true,
      writable: true,
    });

    const fakeApi = {
      account: async (action: string) => {
        if (action === 'account-vault-put') return { version: 1, updatedAt: Date.now() };
        return {};
      },
      command: async (action: string, rId: string, payload: Record<string, unknown> = {}) => {
        if (action === 'status') {
          return {
            roomId: rId,
            title: 'Private Mode Room',
            epoch: 'e1',
            hostOnline: true,
            memberId,
            ownerId: memberId,
            deviceId: dev.id,
            members: [{ id: memberId, name: 'Alice', role: 'human', joinedAt: 1 }],
            devices: [{ id: dev.id, publicKey: dev.publicKey, label: 'Browser', memberId, admittedAt: 1 }],
            signals: [],
            iceServers: [],
          } satisfies RoomStatus;
        }
        if (action === 'profile') {
          profileCalls.push({ roomId: rId, adk: payload.adk, adkSig: payload.adkSig });
        }
        return {};
      },
    } as unknown as BrowserApi;

    const source = new BrowserSource(fakeApi, 15, 100, 15);
    const { adkPublicKey, adkPrivateJwk } = await generateAccountDelegationKey();
    const vmk = generateVaultMasterKey();
    const slot = await wrapVmkWithPassphrase(vmk, 'private-mode-pass', { iterations: VAULT_MIN_PBKDF2_ITERATIONS });
    const blob = await sealVault({ v: 1, adkPublicKey, adkPrivateJwk, rooms: [] }, vmk, [slot], 1);

    await source.account.vaultPut!(0, blob);
    await source.command('create', roomId, { title: 'Private Mode Room', name: 'Alice' });
    expect(profileCalls.length).toBe(1);
    expect(profileCalls[0]!.adk).toBe(adkPublicKey);
  });

  test('re-registers ADK in an open room if a later device replaces ADK and is subsequently retired', async () => {
    const dev = await identity();
    const memberId = crypto.randomUUID();
    const roomId = crypto.randomUUID();
    const { adkPublicKey } = await generateAccountDelegationKey();
    localStorage.setItem(ACCOUNT_ADK_PUBLIC_KEY_STORAGE, adkPublicKey);

    let phase: 'missing' | 'registered-by-self' | 'replaced-by-retired' = 'missing';
    const profileCalls: { adk?: unknown; adkSig?: unknown }[] = [];

    const fakeApi = {
      command: async (action: string, _roomId: string, payload: Record<string, unknown> = {}) => {
        if (action === 'profile') {
          profileCalls.push({ adk: payload.adk, adkSig: payload.adkSig });
          phase = 'registered-by-self';
          return {};
        }
        const memberAdks = phase === 'registered-by-self'
          ? [{ memberId, adk: adkPublicKey, by: dev.id, sig: 'B'.repeat(88) }]
          : phase === 'replaced-by-retired'
            ? [{ memberId, adk: adkPublicKey, by: 'later-retired-device', sig: 'C'.repeat(88) }]
            : [];
        return {
          roomId,
          title: 'Open Room',
          epoch: 'e1',
          hostOnline: true,
          memberId,
          ownerId: 'other-owner',
          deviceId: dev.id,
          members: [{ id: memberId, name: 'Alice', role: 'human', joinedAt: 1 }],
          devices: [{ id: dev.id, publicKey: dev.publicKey, label: 'Browser', memberId, admittedAt: 1 }],
          memberAdks,
          signals: [],
          iceServers: [],
        } satisfies RoomStatus;
      },
    } as unknown as BrowserApi;

    const source = new BrowserSource(fakeApi, 15, 100, 15);
    const handle = source.open(roomId, dev.id, {
      ready: () => {},
      status: () => {},
      messages: () => {},
      network: () => {},
      board: () => {},
      files: () => {},
      activity: () => {},
      decisions: () => {},
      reactions: () => {},
      position: () => {},
      closed: () => {},
      recent: () => {},
      lost: () => {},
    });

    try {
      // Phase 1: initial auto-registration
      const deadline1 = Date.now() + 2000;
      while (profileCalls.length < 1 && Date.now() < deadline1) {
        await new Promise(r => setTimeout(r, 15));
      }
      expect(profileCalls.length).toBe(1);
      // Let one status poll observe `registered-by-self` so `adkAutoRegisteredKey` resets.
      await new Promise(r => setTimeout(r, 40));
      // Phase 2: another device had registered ADK and was then retired while this room stayed open.
      phase = 'replaced-by-retired';
      const deadline2 = Date.now() + 2000;
      while (profileCalls.length < 2 && Date.now() < deadline2) {
        await new Promise(r => setTimeout(r, 15));
      }
      expect(profileCalls.length).toBe(2);
    } finally {
      handle.dispose();
      await handle.done;
    }
  });

  test('full BrowserSource <-> BrowserLobby + AccountService two-device E2E with Device A offline', async () => {
    const dir = testDirectory('browser-source-two-device-e2e');
    const path = join(dir.path, 'admission.sqlite');
    const dist = join(dir.path, 'dist');
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, 'index.html'), '<!doctype html>');
    const origin = 'http://127.0.0.1:4321';

    // Stand-in OIDC provider for BentoKit Account sign-in.
    const rsa = await crypto.subtle.generateKey(
      { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
      true,
      ['sign', 'verify'],
    );
    const publicJwk = { ...(await crypto.subtle.exportKey('jwk', rsa.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
    const codes = new Map<string, { challenge: string; redirectUri: string; idToken: string }>();
    const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const signJwt = async (claims: Record<string, unknown>) => {
      const input = `${b64({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${b64(claims)}`;
      const sig = Buffer.from(
        await crypto.subtle.sign('RSASSA-PKCS1-v1_5', rsa.privateKey, new TextEncoder().encode(input)),
      ).toString('base64url');
      return `${input}.${sig}`;
    };
    const idp = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: async (request): Promise<Response> => {
        const url = new URL(request.url);
        if (url.pathname === '/.well-known/openid-configuration') {
          return Response.json({
            issuer,
            authorization_endpoint: `${issuer}/auth`,
            token_endpoint: `${issuer}/token`,
            jwks_uri: `${issuer}/jwks`,
          });
        }
        if (url.pathname === '/jwks') return Response.json({ keys: [publicJwk] });
        if (url.pathname === '/token' && request.method === 'POST') {
          const form = new URLSearchParams(await request.text());
          const grant = codes.get(form.get('code') ?? '');
          codes.delete(form.get('code') ?? '');
          const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
          if (!grant || grant.challenge !== challenge || grant.redirectUri !== form.get('redirect_uri')) {
            return Response.json({ error: 'invalid_grant' }, { status: 400 });
          }
          return Response.json({ id_token: grant.idToken, token_type: 'Bearer' });
        }
        return new Response('not found', { status: 404 });
      },
    });
    const issuer: string = `http://127.0.0.1:${idp.port}`;

    let clockAt = Date.now();
    const now = () => clockAt;
    const lobby = new BrowserLobby(path, { origin, relayEnabled: true, now });
    const account = new AccountService(path, { issuer, clientId: 'meshrooms' }, {
      now,
      admitRooms: (dev, memberships) => lobby.admitAccountRooms(dev, memberships),
    });
    const handler = browserHandler(lobby, origin, dist, { account, log: () => {}, now });

    const origFetch = globalThis.fetch;
    const origDevOrigin = (globalThis as { __MR_DEV_ORIGIN__?: string }).__MR_DEV_ORIGIN__;
    (globalThis as { __MR_DEV_ORIGIN__?: string }).__MR_DEV_ORIGIN__ = origin;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('/api/')) {
        const headers = new Headers(init?.headers);
        headers.set('origin', origin);
        return handler(new Request(`${origin}${url}`, { ...init, headers }), '127.0.0.1');
      }
      return origFetch(input, init);
    }) as typeof fetch;

    const signInViaSource = async (src: BrowserSource, sub: string) => {
      const authUrl = new URL(await src.account.login());
      const state = authUrl.searchParams.get('state')!;
      const nonce = authUrl.searchParams.get('nonce')!;
      const challenge = authUrl.searchParams.get('code_challenge')!;
      const redirectUri = authUrl.searchParams.get('redirect_uri')!;
      const code = crypto.randomUUID();
      const idToken = await signJwt({
        iss: issuer,
        sub,
        aud: 'meshrooms',
        nonce,
        email: 'alice@example.test',
        exp: Math.floor(now() / 1000) + 600,
      });
      codes.set(code, { challenge, redirectUri, idToken });
      const completed = await src.account.complete(state, code);
      expect(completed.linked).toBe(true);
    };

    const publishHostRosterFor = async (api: BrowserApi, roomId: string) => {
      const dev = await identity();
      const enc = await signDeviceEncKey(roomId);
      const cap = await signDeviceCapability(sign, {
        room: roomId,
        deviceId: dev.id,
        enc: enc.enc,
        encVersion: enc.encVersion,
        level: DEVICE_CAPABILITY_LEVEL,
        at: now(),
      });
      await api.command('profile', roomId, { ...enc, cap });
      const status = await api.command('status', roomId, { session: crypto.randomUUID() });
      const next = await nextHostRoster({
        roomId,
        deviceId: dev.id,
        now: now(),
        status,
        current: status.roster,
        refreshMs: 60_000,
        lastCheck: undefined,
        trust: () => new TrustedDevices(status.roster),
        vouches: () => [],
        vouchHolds: () => true,
        savePinnedVouches: async () => {},
        encBindingCache: new Map(),
        stats: { encVerify: 0, canonicalCompare: 0 },
        ownCapability: async () => cap,
      });
      expect(next.roster).toBeDefined();
      await api.command('roster-publish', roomId, { roster: next.roster! });
      return next.roster!;
    };

    try {
      // --- Device A ---
      const apiA = new BrowserApi(128, 300_000, now);
      const sourceA = new BrowserSource(apiA, 15, 100, 15);
      const devA = await identity();

      // 1. Device A creates Room 1 (before Account Sync) and publishes Room 1 roster v1 (no ADK).
      const room1Id = crypto.randomUUID();
      await sourceA.command('create', room1Id, { title: 'Room One', name: 'Alice', label: 'Laptop A' });
      const r1v1 = await publishHostRosterFor(apiA, room1Id);
      expect(r1v1.body.version).toBe(1);
      expect(r1v1.body.memberAdks).toBeUndefined();

      // 2. Device A signs in with BentoKit, seals & uploads vault via BrowserSource.account.vaultPut,
      //    and registers ADK in Room 1 via BrowserSource.account.registerAdkInRooms (publishes roster v2).
      await signInViaSource(sourceA, 'acc_source_e2e_alice');
      const passphrase = 'correct-horse-battery-staple';
      const { adkPublicKey, adkPrivateJwk } = await generateAccountDelegationKey();
      const vmk = generateVaultMasterKey();
      const passSlot = await wrapVmkWithPassphrase(vmk, passphrase, { iterations: VAULT_MIN_PBKDF2_ITERATIONS });
      const blob = await sealVault(
        { v: 1, adkPublicKey, adkPrivateJwk, rooms: [{ id: room1Id, title: 'Room One' }] },
        vmk,
        [passSlot],
        1,
      );
      zeroizeBytes(vmk);
      const saved = await sourceA.account.vaultPut!(0, blob);
      expect(saved.version).toBe(1);
      expect(localStorage.getItem(ACCOUNT_ADK_PUBLIC_KEY_STORAGE)).toBe(adkPublicKey);

      clockAt += 1000;
      const reg = await sourceA.account.registerAdkInRooms!([room1Id], adkPublicKey);
      expect(reg).toEqual({ registered: 1, failed: 0 });
      const r1Status = await apiA.command('status', room1Id, { session: crypto.randomUUID() });
      expect(r1Status.roster?.body.version).toBe(2);
      expect(r1Status.roster?.body.memberAdks?.some(a => a.adk === adkPublicKey && a.by === devA.id)).toBe(true);

      // 3. Device A creates Room 2 AFTER enabling Account Sync: BrowserSource.command('create', ...)
      //    automatically registers ADK in Room 2, and host roster v1 folds it in.
      const room2Id = crypto.randomUUID();
      await sourceA.command('create', room2Id, { title: 'Room Two', name: 'Alice', label: 'Laptop A' });
      clockAt += 1000;
      const r2v1 = await publishHostRosterFor(apiA, room2Id);
      expect(r2v1.body.version).toBe(1);
      expect(r2v1.body.memberAdks?.some(a => a.adk === adkPublicKey && a.by === devA.id)).toBe(true);

      // --- Device A goes completely offline; switch to fresh Device B ---
      clockAt += 5000;
      fakeStorage.records.clear();
      resetIdentityCache();
      localStorage.clear();

      const apiB = new BrowserApi(128, 300_000, now);
      const sourceB = new BrowserSource(apiB, 15, 100, 15);
      const devB = await identity();
      expect(devB.id).not.toBe(devA.id);

      // 4. Device B signs in with BentoKit, fetches vault via BrowserSource.account.vaultGet,
      //    unlocks with recovery passphrase, and calls BrowserSource.account.syncRoomsFromVault.
      await signInViaSource(sourceB, 'acc_source_e2e_alice');
      const fetchedVault = await sourceB.account.vaultGet!();
      expect(fetchedVault).not.toBeNull();
      expect(localStorage.getItem(ACCOUNT_ADK_PUBLIC_KEY_STORAGE)).toBe(adkPublicKey);

      const fetchedSlot = fetchedVault!.slots.find((s): s is PassphraseVaultSlot => s.kind === 'passphrase')!;
      const unlockedVmk = await unwrapVmkWithPassphrase(fetchedSlot, passphrase);
      const payload = await unsealVault(fetchedVault!, unlockedVmk);
      zeroizeBytes(unlockedVmk);

      const syncResult = await sourceB.account.syncRoomsFromVault!(payload, 'Phone B');
      expect(syncResult.certified).toBe(2);
      expect(syncResult.synced.map(r => r.id).sort()).toEqual([room1Id, room2Id].sort());

      // 5. Verify BOTH Room 1 and Room 2 independently trust Device B via ADK delegation with Device A offline.
      for (const rId of [room1Id, room2Id]) {
        const stB = await apiB.command('status', rId, { session: crypto.randomUUID() });
        expect(stB.roster).toBeDefined();
        expect(await verifyRoster(stB.roster!, { roomId: rId })).toMatchObject({ ok: true });
        expect(stB.delegations?.length).toBe(1);
        const accepted = await acceptDelegations({
          roomId: rId,
          roster: stB.roster!,
          candidates: stB.delegations,
          devices: stB.devices,
          members: stB.members,
        });
        expect(accepted.rejected).toEqual([]);
        expect(accepted.entries.map(e => e.id)).toEqual([devB.id]);
        const trust = new TrustedDevices(stB.roster!, accepted.entries);
        expect(trust.has(devB.id)).toBe(true);
        expect(trust.isDelegated(devB.id)).toBe(true);
      }
    } finally {
      globalThis.fetch = origFetch;
      (globalThis as { __MR_DEV_ORIGIN__?: string }).__MR_DEV_ORIGIN__ = origDevOrigin;
      account.close();
      lobby.close();
      idp.stop(true);
      dir.cleanup();
    }
  });
});
