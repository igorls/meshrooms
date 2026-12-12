/**
 * Desktop BentoKit Account login & encrypted vault sync for `person` mode.
 * Uses the machine's persistent person key (~/.meshrooms/person/identity.json) so a new computer can sign in via
 * system browser OIDC (`meshrooms://account`), unlock its zero-trust vault with its recovery passphrase, admit to all
 * human rooms, self-certify via ADK, and start background runners without needing browser pairing.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  VaultError,
  sealVault,
  unsealVault,
  unwrapVmkWithPassphrase,
  withAdkSigner,
  zeroizeAdkPrivateJwk,
  zeroizeBytes,
  type EncryptedVaultBlob,
  type PassphraseVaultSlot,
} from '../src/browser/account-vault';
import {
  DEFAULT_ROOM_ORDER,
  mergeRoomOrderPrefs,
  sanitizeRoomOrder,
  type RoomOrderPrefs,
} from '../src/browser/room-order';
import { APP_DEVICE_LABEL } from '../src/browser/pairing';
import {
  ACCOUNT_ROOM_ID,
  PUBLIC_ROOM_SERVICE,
  browserProtocol,
  encode,
  type AccountAction,
} from '../src/browser/protocol';
import { hashRosterBody, type SignedRoster } from '../src/browser/relay-crypto';
import { signAdkDelegatedEntry } from '../src/browser/roster-crypto';
import { BrowserAgent, replaceFile } from './browser-agent';
import { parseIdentity } from './identity-keys';
import { initPerson, personHome, personIdentity, personIdentityFile, recordPersonRoom } from './person';

const ACCOUNT_FILE = 'account.json';
const PENDING_LOGIN_FILE = 'account-pending.json';
const ROOM_ORDER_FILE = 'room-order.json';
const PENDING_TTL_MS = 10 * 60_000;

export function readPersonRoomOrder(home = personHome()): RoomOrderPrefs | undefined {
  const data = readJsonFile<unknown>(join(home, ROOM_ORDER_FILE));
  return data ? sanitizeRoomOrder(data) : undefined;
}

export function writePersonRoomOrder(prefs: RoomOrderPrefs, home = personHome()): RoomOrderPrefs {
  const clean = sanitizeRoomOrder(prefs);
  replaceFile(join(home, ROOM_ORDER_FILE), JSON.stringify(clean, null, 2));
  return clean;
}

export type StoredDesktopAccount = {
  origin: string;
  email?: string;
  name?: string;
  linkedAt: number;
  unlockedAdk?: string;
};

type EnsureRunner = (agent: BrowserAgent) => Promise<unknown>;

function readJsonFile<T>(file: string): T | undefined {
  try { return JSON.parse(readFileSync(file, 'utf8')) as T; } catch { return undefined; }
}

function normalizeOrigin(raw?: string): string {
  const value = (raw || PUBLIC_ROOM_SERVICE).trim().replace(/\/+$/, '');
  const url = new URL(value);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname))) {
    throw new Error('Account origin must be https:// (or http:// on loopback).');
  }
  return url.origin;
}

export function storedDesktopAccount(home = personHome()): StoredDesktopAccount | undefined {
  const data = readJsonFile<Partial<StoredDesktopAccount>>(join(home, ACCOUNT_FILE));
  if (!data || typeof data.origin !== 'string' || typeof data.linkedAt !== 'number') return undefined;
  return {
    origin: data.origin,
    ...(typeof data.email === 'string' ? { email: data.email } : {}),
    ...(typeof data.name === 'string' ? { name: data.name } : {}),
    linkedAt: data.linkedAt,
    ...(typeof data.unlockedAdk === 'string' ? { unlockedAdk: data.unlockedAdk } : {}),
  };
}

async function signAndSendAccount(
  origin: string,
  action: AccountAction,
  payload: Record<string, unknown>,
  home: string,
): Promise<Record<string, unknown>> {
  const raw = readJsonFile<unknown>(personIdentityFile(home));
  if (!raw) {
    throw new Error('This machine has no person key yet.');
  }
  const { identity } = parseIdentity(raw);
  const key = await crypto.subtle.importKey(
    'jwk',
    identity.privateJwk,
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  );
  const command = {
    protocol: browserProtocol,
    origin,
    roomId: ACCOUNT_ROOM_ID,
    action,
    id: randomUUID(),
    at: Date.now(),
    payload,
  };
  const sig = await crypto.subtle.sign(
    { name: 'ECDSA', hash: 'SHA-256' },
    key,
    encode(command),
  );
  const signature = Buffer.from(new Uint8Array(sig)).toString('base64');
  const response = await fetch(`${origin}/api/account`, {
    method: 'POST',
    signal: AbortSignal.timeout(15_000),
    headers: {
      'content-type': 'application/json',
      origin,
    },
    body: JSON.stringify({ command, publicKey: identity.publicKey, signature }),
  });
  const body = await response.json().catch(() => ({})) as Record<string, unknown>;
  if (!response.ok) {
    throw new Error(typeof body.error === 'string' ? body.error : `Account request failed (${response.status}).`);
  }
  return body;
}

export async function desktopAccountStatus(rawOrigin?: string, home = personHome()) {
  const saved = storedDesktopAccount(home);
  const origin = normalizeOrigin(rawOrigin || saved?.origin);
  if (!personIdentity(home)) {
    return { linked: false, hasVault: false, needsUnlock: false, origin };
  }
  const answer = await signAndSendAccount(origin, 'account-status', {}, home);
  const linked = answer.linked === true;
  const hasVault = answer.hasVault === true;
  const vaultVersion = typeof answer.vaultVersion === 'number' ? answer.vaultVersion : 0;
  let unlocked = false;
  if (linked && hasVault && saved?.unlockedAdk) {
    try {
      const vaultAnswer = await signAndSendAccount(origin, 'account-vault-get', {}, home);
      const vault = vaultAnswer.vault as EncryptedVaultBlob | null | undefined;
      unlocked = Boolean(vault && vault.adkPublicKey === saved.unlockedAdk);
    } catch {
      unlocked = false;
    }
  }
  if (!linked && saved) {
    try { rmSync(join(home, ACCOUNT_FILE), { force: true }); } catch { /* ignore */ }
  }
  return {
    linked,
    hasVault,
    vaultVersion,
    needsUnlock: linked && hasVault && !unlocked,
    synced: linked && hasVault && unlocked,
    origin,
    ...(linked && saved?.email ? { email: saved.email } : {}),
    ...(linked && saved?.name ? { name: saved.name } : {}),
  };
}

export async function desktopAccountLogin(rawOrigin?: string, home = personHome()) {
  const origin = normalizeOrigin(rawOrigin || storedDesktopAccount(home)?.origin);
  await initPerson(home);
  const answer = await signAndSendAccount(origin, 'account-login', { desktop: true }, home);
  const url = typeof answer.url === 'string' ? answer.url : '';
  if (!url) throw new Error('The room service did not return a sign-in address.');
  const state = new URL(url).searchParams.get('state') ?? '';
  if (!state) throw new Error('The sign-in address is missing state.');
  replaceFile(join(home, PENDING_LOGIN_FILE), JSON.stringify({ state, origin, at: Date.now() }));
  return { url, origin };
}

export async function desktopAccountComplete(
  input: { state?: string; code?: string; origin?: string },
  home = personHome(),
) {
  const state = (input.state ?? '').trim();
  const code = (input.code ?? '').trim();
  if (!state || !code) throw new Error('Sign-in callback is incomplete. Try signing in again.');
  const pendingFile = join(home, PENDING_LOGIN_FILE);
  const pending = readJsonFile<{ state?: string; origin?: string; at?: number }>(pendingFile);
  if (!pending || pending.state !== state || typeof pending.at !== 'number' || Date.now() - pending.at > PENDING_TTL_MS) {
    throw new Error('This sign-in was not started by this app or has expired. Sign in again.');
  }
  try { rmSync(pendingFile, { force: true }); } catch { /* ignore */ }
  const origin = normalizeOrigin(input.origin || pending.origin);
  const done = await signAndSendAccount(origin, 'account-complete', { state, code }, home);
  const email = typeof done.email === 'string' ? done.email : undefined;
  const name = typeof done.name === 'string' ? done.name : undefined;
  const prev = storedDesktopAccount(home);
  const stored: StoredDesktopAccount = {
    origin,
    ...(email ? { email } : {}),
    ...(name ? { name } : {}),
    linkedAt: Date.now(),
    ...(prev?.unlockedAdk ? { unlockedAdk: prev.unlockedAdk } : {}),
  };
  replaceFile(join(home, ACCOUNT_FILE), JSON.stringify(stored, null, 2));
  const status = await desktopAccountStatus(origin, home);
  return { ...status, recovered: done.recovered === true };
}

export async function desktopAccountSync(
  input: { origin?: string; passphrase: string },
  ensureRunner: EnsureRunner,
  home = personHome(),
) {
  const saved = storedDesktopAccount(home);
  const origin = normalizeOrigin(input.origin || saved?.origin);
  const passphrase = input.passphrase;
  if (!passphrase) throw new Error('Enter your recovery passphrase.');
  await initPerson(home);

  const vaultAnswer = await signAndSendAccount(origin, 'account-vault-get', {}, home);
  const blob = vaultAnswer.vault as EncryptedVaultBlob | null | undefined;
  if (!blob) throw new Error('No encrypted vault exists for this account yet. Enable Cross-device sync in your browser first.');

  const passSlots = blob.slots.filter((s): s is PassphraseVaultSlot => s.kind === 'passphrase');
  if (!passSlots.length) throw new Error('This vault has no recovery passphrase slot.');

  let vmk: Uint8Array | undefined;
  let adkPrivateJwk: JsonWebKey | undefined;
  try {
    let lastErr: unknown;
    for (const slot of passSlots) {
      try {
        vmk = await unwrapVmkWithPassphrase(slot, passphrase);
        break;
      } catch (err) {
        lastErr = err;
      }
    }
    if (!vmk) {
      if (lastErr instanceof VaultError && lastErr.code === 'wrong-passphrase') {
        throw new Error('That recovery passphrase did not unlock your vault. Try again.');
      }
      throw lastErr instanceof Error ? lastErr : new Error('Could not unlock vault.');
    }

    const payload = await unsealVault(blob, vmk);
    const adkKey = payload.adkPrivateJwk;
    adkPrivateJwk = adkKey;

    const localOrder = readPersonRoomOrder(home) ?? DEFAULT_ROOM_ORDER;
    const mergedOrder = mergeRoomOrderPrefs(localOrder, payload.roomOrder);
    if (mergedOrder.updatedAt > 0) {
      writePersonRoomOrder(mergedOrder, home);
    }
    if (mergedOrder.updatedAt > (payload.roomOrder?.updatedAt ?? 0)) {
      try {
        const nextBlob = await sealVault(
          { ...payload, roomOrder: mergedOrder },
          vmk,
          blob.slots,
          blob.version + 1,
        );
        await signAndSendAccount(origin, 'account-vault-put', {
          expectedVersion: blob.version,
          ciphertext: nextBlob.ciphertext,
          iv: nextBlob.iv,
          slots: nextBlob.slots,
          adkPublicKey: nextBlob.adkPublicKey,
        }, home);
      } catch {
        // Best-effort writeback; local room-order.json is already updated.
      }
    }

    const admitAnswer = await signAndSendAccount(origin, 'account-rooms-admit', { label: APP_DEVICE_LABEL }, home);
    const admitted = Array.isArray(admitAnswer.admitted)
      ? admitAnswer.admitted as { roomId: string; memberId: string; title?: string; roster?: SignedRoster | null }[]
      : [];

    const recorded = admitted.map(item => {
      const vaultRoom = payload.rooms.find(r => r.id === item.roomId);
      const title = item.title || vaultRoom?.title || 'Room';
      const agent = recordPersonRoom(
        { roomId: item.roomId, origin, kind: 'companion', name: title, joinedAt: Date.now() },
        home,
      );
      return { item, title, agent };
    });

    const synced = await Promise.all(recorded.map(async ({ item, title, agent }) => {
      let certified = false;
      try {
        const id = await agent.ensureIdentity();
        const enc = await agent.encBinding(item.roomId);
        await agent.command('profile', enc);
        const roster = item.roster;
        const alreadyListed = Boolean(roster?.body.devices.some(d => d.id === id.id));
        if (
          roster &&
          !alreadyListed &&
          roster.body.memberAdks?.some(a => a.memberId === item.memberId && a.adk === payload.adkPublicKey)
        ) {
          const rosterHash = await hashRosterBody(roster.body);
          const baseEntry = {
            id: id.id,
            sign: id.publicKey,
            enc: enc.enc,
            encVersion: enc.encVersion,
            encSig: enc.encSig,
            memberId: item.memberId,
            role: 'human' as const,
          };
          const cert = await withAdkSigner(adkKey, adkSign =>
            signAdkDelegatedEntry(adkSign, item.roomId, baseEntry, payload.adkPublicKey, {
              version: roster.body.version,
              hash: rosterHash,
            }),
          );
          await agent.command('roster-delegate', { entry: { ...baseEntry, cert } });
          certified = true;
        }
      } catch {
        // Room may have no roster yet or host already listed this device; still start runner.
      }
      return { roomId: item.roomId, title, certified };
    }));

    // Persist the unlocked vault state before waiting on background runners so the UI reflects sync even if a room is slow to connect.
    const updated: StoredDesktopAccount = {
      origin,
      ...(saved?.email ? { email: saved.email } : {}),
      ...(saved?.name ? { name: saved.name } : {}),
      linkedAt: saved?.linkedAt ?? Date.now(),
      unlockedAdk: payload.adkPublicKey,
    };
    replaceFile(join(home, ACCOUNT_FILE), JSON.stringify(updated, null, 2));

    await Promise.all(recorded.map(({ agent }) => ensureRunner(agent).catch(() => undefined)));
    return { synced, count: synced.length, certified: synced.filter(s => s.certified).length };
  } finally {
    zeroizeAdkPrivateJwk(adkPrivateJwk);
    zeroizeBytes(vmk);
  }
}

export async function desktopAccountSignOut(rawOrigin?: string, home = personHome()) {
  const saved = storedDesktopAccount(home);
  const origin = normalizeOrigin(rawOrigin || saved?.origin);
  if (personIdentity(home)) {
    try { await signAndSendAccount(origin, 'account-unlink', {}, home); } catch { /* still clear local */ }
  }
  if (existsSync(join(home, ACCOUNT_FILE))) rmSync(join(home, ACCOUNT_FILE), { force: true });
  if (existsSync(join(home, PENDING_LOGIN_FILE))) rmSync(join(home, PENDING_LOGIN_FILE), { force: true });
  return { linked: false };
}
