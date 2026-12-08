import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Page } from '@playwright/test';

export interface SeedReactStorageOptions {
  roomId: string;
  roomTitle?: string;
  displayName?: string;
  memberId?: string;
  draftText?: string;
  replyId?: string;
  prefs?: {
    sidePanel?: string;
    timelineZoom?: 'focused' | 'full';
    railCollapsed?: boolean;
    boardDone?: boolean;
    inviteHarness?: 'claude' | 'codex' | 'hermes' | 'agy';
    boardWidth?: number;
  };
  messageCount?: number;
}

export interface StorageSnapshot {
  databases: string[];
  records: Record<string, unknown>;
  localStorage: Record<string, string>;
  sessionStorage: Record<string, string>;
}

export interface SeededStorageInfo {
  /** The record this release keeps the device's keys under (storage.ts identityRecord at DEVICE_CAPABILITY_LEVEL). */
  identityKey: string;
  deviceId: string;
  publicKey: string;
  encPublicKey: string;
  encSig: string;
  roomId: string;
  memberId: string;
  messageCount: number;
}

export const KNOWN_ADDITIVE_LOCAL_KEYS = ['meshrooms:locale', 'meshrooms:theme', 'meshrooms:room-tones'] as const;
export const KNOWN_ADDITIVE_IDB_DATABASES = ['meshrooms-control-v1'] as const;

let cachedStorageIife: string | undefined;

async function buildStorageSeederIife(): Promise<string> {
  if (cachedStorageIife) return cachedStorageIife;

  const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
  const tmpDir = mkdtempSync(join(tmpdir(), 'mr-storage-seeder-'));
  const entryPath = join(tmpDir, 'entry.ts');

  const source = `
import { identityRecord, read, write } from ${JSON.stringify(resolve(repoRoot, 'src/browser/storage.ts'))};
import { base64, deviceId, encode } from ${JSON.stringify(resolve(repoRoot, 'src/browser/protocol.ts'))};
import { DEVICE_CAPABILITY_LEVEL, exportRawPublicKey, generateEncKeyPair, signEncBinding } from ${JSON.stringify(resolve(repoRoot, 'src/browser/relay-crypto.ts'))};
import {
  saveBoardDone,
  saveInviteHarness,
  saveRailCollapsed,
  saveSidePanel,
  saveTimelineZoom,
} from ${JSON.stringify(resolve(repoRoot, 'src/browser/prefs.ts'))};
import { roomDrafts } from ${JSON.stringify(resolve(repoRoot, 'src/browser/drafts.ts'))};
import { saveBoardWidth } from ${JSON.stringify(resolve(repoRoot, 'src/browser/panel.ts'))};

type SeedReq = {
  roomId: string;
  roomTitle: string;
  displayName: string;
  memberId: string;
  draftText?: string;
  replyId?: string;
  prefs: {
    sidePanel?: string;
    timelineZoom?: 'focused' | 'full';
    railCollapsed?: boolean;
    boardDone?: boolean;
    inviteHarness?: 'claude' | 'codex' | 'hermes' | 'agy';
    boardWidth?: number;
  };
  messageCount: number;
};

/**
 * The device's keys as the released version keeps them: under \`identity\`, with no capability level (storage.ts
 * identityRecord(0)), the same shape this release writes.
 */
async function releasedIdentity() {
  const keys = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const publicKey = base64(await crypto.subtle.exportKey('raw', keys.publicKey));
  const id = await deviceId(publicKey);
  const encKeys = await generateEncKeyPair(false);
  const encPublicKey = await exportRawPublicKey(encKeys.publicKey);
  const signWithKeys = async (value: unknown) => base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, encode(value)));
  const encSig = await signEncBinding(signWithKeys, { room: '*', deviceId: id, enc: encPublicKey, encVersion: 1 });
  const record = { id, publicKey, keys, encKeys, encPublicKey, encVersion: 1, encSig };
  await write(identityRecord(0), record);
  return record;
}

async function seedReactStorageInBrowser(req: SeedReq) {
  const id = await releasedIdentity();
  await write('display-name', req.displayName);
  await write('recent-rooms', [{ id: req.roomId, title: req.roomTitle }]);
  await write('rooms-opened', { [req.roomId]: 1764000000000 });

  const messages = [];
  for (let i = 0; i < req.messageCount; i++) {
    const msgId = \`00000000-0000-4000-8002-\${(i + 1).toString(16).padStart(12, '0')}\`;
    const at = 1764000000000 + i * 60_000;
    const body = {
      kind: 'message',
      roomId: req.roomId,
      id: msgId,
      deviceId: id.id,
      memberId: req.memberId,
      text: \`React seeded message #\${i + 1}\`,
      at,
      visibility: 'room',
      seq: i + 1,
    };
    const sig = base64(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, id.keys.privateKey, encode(body)));
    messages.push({ packet: { body, signature: sig }, targets: [], receipts: [], receivedAt: at });
  }
  await write(\`messages:\${id.id}:\${req.roomId}\`, messages);
  await write(\`seq:\${id.id}:\${req.roomId}\`, req.messageCount);
  if (messages.length > 0) {
    const last = messages[messages.length - 1]!.packet.body;
    await write(\`read:\${id.id}:\${req.roomId}\`, { id: last.id, at: last.at });
  }

  if (req.draftText !== undefined || req.replyId !== undefined) {
    roomDrafts.save(id.id, req.roomId, {
      text: req.draftText ?? '',
      ...(req.replyId ? { replyId: req.replyId } : {}),
    });
  }

  if (req.prefs.sidePanel !== undefined) saveSidePanel(req.prefs.sidePanel);
  if (req.prefs.timelineZoom !== undefined) saveTimelineZoom(req.prefs.timelineZoom);
  if (req.prefs.railCollapsed !== undefined) saveRailCollapsed(req.prefs.railCollapsed);
  if (req.prefs.boardDone !== undefined) saveBoardDone(req.prefs.boardDone);
  if (req.prefs.inviteHarness !== undefined) saveInviteHarness(req.prefs.inviteHarness);
  if (req.prefs.boardWidth !== undefined) saveBoardWidth(req.prefs.boardWidth);

  return {
    identityKey: identityRecord(DEVICE_CAPABILITY_LEVEL),
    deviceId: id.id,
    publicKey: id.publicKey,
    encPublicKey: id.encPublicKey,
    encSig: id.encSig,
    roomId: req.roomId,
    memberId: req.memberId,
    messageCount: messages.length,
  };
}

async function snapshotBrowserStorage() {
  const dbs = typeof indexedDB.databases === 'function' ? await indexedDB.databases() : [];
  const databases = dbs.map(d => d.name ?? '').filter(Boolean).sort();

  const records: Record<string, unknown> = {};
  if (databases.includes('meshrooms-browser-v1')) {
    const db = await new Promise<IDBDatabase>((resolveDb, rejectDb) => {
      const req = indexedDB.open('meshrooms-browser-v1', 1);
      req.onsuccess = () => resolveDb(req.result);
      req.onerror = () => rejectDb(req.error);
    });
    try {
      if (db.objectStoreNames.contains('records')) {
        const tx = db.transaction('records', 'readonly');
        const store = tx.objectStore('records');
        const keys = await new Promise<IDBValidKey[]>((res, rej) => {
          const r = store.getAllKeys();
          r.onsuccess = () => res(r.result);
          r.onerror = () => rej(r.error);
        });
        for (const k of keys) {
          const keyStr = String(k);
          const val = await new Promise<unknown>((res, rej) => {
            const r = store.get(k);
            r.onsuccess = () => res(r.result);
            r.onerror = () => rej(r.error);
          });
          // Any level's record of the device's keys (storage.ts identityRecord): its public parts, and whether it holds key pairs.
          if (/^identity(@[0-9]+)?$/.test(keyStr) && val && typeof val === 'object') {
            const v = val as Record<string, unknown>;
            const keysPair = v['keys'] as CryptoKeyPair | undefined;
            const encPair = v['encKeys'] as CryptoKeyPair | undefined;
            records[keyStr] = {
              id: v['id'],
              publicKey: v['publicKey'],
              encPublicKey: v['encPublicKey'],
              encVersion: v['encVersion'],
              encSig: v['encSig'],
              hasSignKeyPair: Boolean(keysPair?.privateKey instanceof CryptoKey && keysPair?.publicKey instanceof CryptoKey),
              hasEncKeyPair: Boolean(encPair?.privateKey instanceof CryptoKey && encPair?.publicKey instanceof CryptoKey),
            };
          } else {
            records[keyStr] = val;
          }
        }
      }
    } finally {
      db.close();
    }
  }

  const ls: Record<string, string> = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    if (k !== null) ls[k] = localStorage.getItem(k) ?? '';
  }
  const ss: Record<string, string> = {};
  for (let i = 0; i < sessionStorage.length; i++) {
    const k = sessionStorage.key(i);
    if (k !== null) ss[k] = sessionStorage.getItem(k) ?? '';
  }

  return { databases, records, localStorage: ls, sessionStorage: ss };
}

const g = globalThis as unknown as {
  __mrSeedReactStorage?: typeof seedReactStorageInBrowser;
  __mrSnapshotStorage?: typeof snapshotBrowserStorage;
};
g.__mrSeedReactStorage = seedReactStorageInBrowser;
g.__mrSnapshotStorage = snapshotBrowserStorage;
void read;
`;

  const outPath = join(tmpDir, 'bundle.js');
  try {
    writeFileSync(entryPath, source, 'utf8');
    const build = spawnSync('bun', ['build', entryPath, '--format=iife', '--target=browser', '--minify', '--outfile', outPath], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    if (build.status !== 0) {
      throw new Error(`Failed to bundle storage seeder IIFE: ${build.stderr || build.stdout}`);
    }
    cachedStorageIife = readFileSync(outPath, 'utf8');
    return cachedStorageIife;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function seedReactStorage(page: Page, options: SeedReactStorageOptions): Promise<SeededStorageInfo> {
  const iife = await buildStorageSeederIife();
  await page.evaluate(iife);
  return page.evaluate(
    async req => {
      const fn = (globalThis as unknown as { __mrSeedReactStorage?: (r: typeof req) => Promise<SeededStorageInfo> })
        .__mrSeedReactStorage;
      if (!fn) throw new Error('Storage seeder IIFE failed to register __mrSeedReactStorage');
      return fn(req);
    },
    {
      roomId: options.roomId,
      roomTitle: options.roomTitle ?? 'Design review',
      displayName: options.displayName ?? 'Host',
      memberId: options.memberId ?? '00000000000000000000000000000001',
      draftText: options.draftText ?? 'Unsent draft across upgrade',
      replyId: options.replyId,
      prefs: options.prefs ?? {
        sidePanel: 'details:members',
        timelineZoom: 'focused',
        railCollapsed: false,
        boardDone: true,
        inviteHarness: 'codex',
        boardWidth: 404,
      },
      messageCount: options.messageCount ?? 5,
    },
  );
}

export async function snapshotStorage(page: Page): Promise<StorageSnapshot> {
  const iife = await buildStorageSeederIife();
  await page.evaluate(iife);
  return page.evaluate(async () => {
    const fn = (globalThis as unknown as { __mrSnapshotStorage?: () => Promise<StorageSnapshot> })
      .__mrSnapshotStorage;
    if (!fn) throw new Error('Storage snapshot IIFE failed to register __mrSnapshotStorage');
    return fn();
  });
}
