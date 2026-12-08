import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { Page } from '@playwright/test';
import { PROTOCOL_VERSION } from '@domain/browser/protocol';

export interface SeedMessageInput {
  id: string;
  text: string;
  at: number;
  replyTo?: string;
  memberId?: string;
  deviceId?: string;
  publicKey?: string;
  seq?: number;
  signature?: string;
}

export interface SeedHistoryOptions {
  roomId: string;
  count: number;
  memberId?: string;
  roomTitle?: string;
  baseTimeMs?: number;
  mixedHeights?: boolean;
  markReadLast?: boolean;
  verifyAll?: boolean;
}

export interface SeedHistoryResult {
  deviceId: string;
  publicKey: string;
  memberId: string;
  roomId: string;
  count: number;
  firstMessageId: string;
  lastMessageId: string;
  verifiedCount: number;
  elapsedMs: number;
}

let cachedSeederIife: string | undefined;

/**
 * Bundles the domain storage and protocol modules into a browser IIFE string once per process.
 * Evaluated via Playwright's `page.evaluate(string)` (CDP Runtime.evaluate), which is never
 * governed by page CSP and never sets `bypassCSP`.
 */
export async function buildHistorySeederIife(): Promise<string> {
  if (cachedSeederIife) return cachedSeederIife;

  const bridgePort = process.env['MR_HOST_BRIDGE_PORT'];
  if (bridgePort) {
    const bridgeHost = process.env['MR_HOST_BRIDGE_HOST'] || 'meshrooms-host';
    const res = await fetch(`http://${bridgeHost}:${bridgePort}/history/seeder-iife`, { method: 'POST' });
    if (!res.ok) {
      throw new Error(`Host bridge /history/seeder-iife failed (${res.status}): ${await res.text()}`);
    }
    const payload = (await res.json()) as { iife: string };
    cachedSeederIife = payload.iife;
    return cachedSeederIife;
  }

  const repoRoot = resolve(import.meta.dirname, '..', '..', '..');
  const tmpDir = mkdtempSync(join(tmpdir(), 'mr-history-seeder-'));
  const entryPath = join(tmpDir, 'entry.ts');

  const source = `
import { identity, read, readArray, write } from ${JSON.stringify(resolve(repoRoot, 'src/browser/storage.ts'))};
import { base64, encode, verify } from ${JSON.stringify(resolve(repoRoot, 'src/browser/protocol.ts'))};

type SeedItem = {
  id: string;
  text: string;
  at: number;
  replyTo?: string;
};

type SeedRequest = {
  roomId: string;
  roomTitle?: string;
  memberId: string;
  items: SeedItem[];
  markReadLast: boolean;
  verifyAll: boolean;
};

async function seedHistoryInBrowser(req: SeedRequest) {
  const started = performance.now();
  const id = await identity();
  const key = \`messages:\${id.id}:\${req.roomId}\`;
  const seqKey = \`seq:\${id.id}:\${req.roomId}\`;
  const readKey = \`read:\${id.id}:\${req.roomId}\`;

  const saved: Array<{
    packet: { body: Record<string, unknown>; signature: string };
    targets: string[];
    receipts: string[];
    receivedAt: number;
  }> = [];

  for (let i = 0; i < req.items.length; i++) {
    const item = req.items[i]!;
    const seq = i + 1;
    const body: Record<string, unknown> = {
      kind: 'message',
      roomId: req.roomId,
      id: item.id,
      deviceId: id.id,
      memberId: req.memberId,
      text: item.text,
      at: item.at,
      visibility: 'room',
      seq,
    };
    if (item.replyTo) body['replyTo'] = item.replyTo;

    const sigBytes = await crypto.subtle.sign(
      { name: 'ECDSA', hash: 'SHA-256' },
      id.keys.privateKey,
      encode(body),
    );
    const signature = base64(sigBytes);
    saved.push({
      packet: { body, signature },
      targets: [],
      receipts: [],
      receivedAt: item.at,
    });
  }

  await write(key, saved);
  await write(seqKey, req.items.length);

  const last = req.items[req.items.length - 1];
  if (req.markReadLast && last) {
    await write(readKey, { id: last.id, at: last.at });
  }

  if (req.roomTitle) {
    const recent = (await readArray<{ id: string; title: string }>('recent-rooms', (v): v is { id: string; title: string } => !!v && typeof v === 'object' && typeof (v as { id?: unknown }).id === 'string')) ?? [];
    const nextRecent = [{ id: req.roomId, title: req.roomTitle }, ...recent.filter(r => r.id !== req.roomId)].slice(0, 64);
    await write('recent-rooms', nextRecent);
    const opened = (await read<Record<string, number>>('rooms-opened')) ?? {};
    await write('rooms-opened', { ...opened, [req.roomId]: Date.now() });
  }

  let verifiedCount = 0;
  if (req.verifyAll) {
    for (const msg of saved) {
      if (await verify(id.publicKey, msg.packet.body, msg.packet.signature)) verifiedCount++;
    }
  } else if (saved.length > 0) {
    const sampleIndices = [0, Math.floor(saved.length / 2), saved.length - 1];
    const unique = [...new Set(sampleIndices)];
    for (const idx of unique) {
      const msg = saved[idx]!;
      if (await verify(id.publicKey, msg.packet.body, msg.packet.signature)) verifiedCount++;
    }
  }

  return {
    deviceId: id.id,
    publicKey: id.publicKey,
    memberId: req.memberId,
    roomId: req.roomId,
    count: saved.length,
    firstMessageId: req.items[0]?.id ?? '',
    lastMessageId: last?.id ?? '',
    verifiedCount,
    elapsedMs: Math.round(performance.now() - started),
  };
}

(globalThis as unknown as { __mrSeedHistory?: typeof seedHistoryInBrowser }).__mrSeedHistory = seedHistoryInBrowser;
`;

  const outPath = join(tmpDir, 'bundle.js');
  try {
    writeFileSync(entryPath, source, 'utf8');
    const build = spawnSync('bun', ['build', entryPath, '--format=iife', '--target=browser', '--minify', '--outfile', outPath], {
      cwd: repoRoot,
      encoding: 'utf8',
    });
    if (build.status !== 0) {
      throw new Error(`Failed to bundle history seeder IIFE: ${build.stderr || build.stdout}`);
    }
    cachedSeederIife = readFileSync(outPath, 'utf8');
    return cachedSeederIife;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

export function syntheticMessageId(index: number): string {
  const hex = index.toString(16).padStart(12, '0');
  return `00000000-0000-4000-8000-${hex}`;
}

export function buildSyntheticItems(
  count: number,
  options: { baseTimeMs?: number; mixedHeights?: boolean } = {},
): Array<{ id: string; text: string; at: number; replyTo?: string }> {
  const baseTimeMs = options.baseTimeMs ?? Date.UTC(2026, 10, 1, 12, 0, 0);
  const mixed = options.mixedHeights ?? true;
  const items: Array<{ id: string; text: string; at: number; replyTo?: string }> = [];

  for (let i = 0; i < count; i++) {
    const id = syntheticMessageId(i + 1);
    const at = baseTimeMs + i * 15_000;
    let text = `Message #${i + 1}: routine update on build status.`;
    let replyTo: string | undefined;

    if (mixed) {
      const kind = i % 10;
      if (kind === 1) {
        text = `Message #${i + 1}: multi-line summary\n- Checked protocol invariants\n- Verified history order\n- Confirmed receipt state`;
      } else if (kind === 3 && i > 0) {
        replyTo = items[i - 1]!.id;
        text = `Replying to #${i}: looks consistent across devices.`;
      } else if (kind === 5) {
        text = `Message #${i + 1}:\n\`\`\`ts\nconst seq = ${i + 1};\nexport function check(n: number) { return n === seq; }\n\`\`\``;
      } else if (kind === 7) {
        text = `Message #${i + 1}: | Item | Status |\n|---|---|\n| Check A | Pass |\n| Check B | Pass |`;
      } else if (kind === 9) {
        text = `Message #${i + 1}: @Host please review https://example.com/item/${i + 1} when ready.`;
      }
    }

    items.push({ id, text, at, ...(replyTo ? { replyTo } : {}) });
  }
  return items;
}

/**
 * Seeds `count` signed, verified messages into IndexedDB `messages:<deviceId>:<roomId>`
 * on `page`'s current origin using a Bun-built domain IIFE via `page.evaluate`.
 */
export async function seedRoomHistory(page: Page, options: SeedHistoryOptions): Promise<SeedHistoryResult> {
  const iife = await buildHistorySeederIife();
  const memberId = options.memberId ?? createHash('sha256').update(`member:${options.roomId}`).digest('hex').slice(0, 32);
  const items = buildSyntheticItems(options.count, {
    baseTimeMs: options.baseTimeMs,
    mixedHeights: options.mixedHeights,
  });

  // Register the bundled IIFE via CDP Runtime.evaluate (no bypassCSP).
  await page.evaluate(iife);

  return page.evaluate(
    async (req) => {
      const fn = (globalThis as unknown as {
        __mrSeedHistory?: (r: typeof req) => Promise<SeedHistoryResult>;
      }).__mrSeedHistory;
      if (!fn) throw new Error('History seeder IIFE failed to register __mrSeedHistory');
      return fn(req);
    },
    {
      roomId: options.roomId,
      roomTitle: options.roomTitle,
      memberId,
      items,
      markReadLast: options.markReadLast ?? true,
      verifyAll: options.verifyAll ?? false,
    },
  );
}

/**
 * Creates a real ECDSA P-256 device identity in Bun for coordinator/room tests
 * and registers a room through the coordinator API, returning host credentials.
 */
export async function createScriptedHostRoom(
  origin: string,
  options: { hostName?: string; roomTitle?: string } = {},
): Promise<{
  roomId: string;
  roomUrl: string;
  memberId: string;
  deviceId: string;
  publicKey: string;
  admitDevice(requestId: string): Promise<void>;
}> {
  const keyPair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
  const rawPub = await crypto.subtle.exportKey('raw', keyPair.publicKey);
  const publicKey = Buffer.from(rawPub).toString('base64');
  const hashBuf = await crypto.subtle.digest('SHA-256', rawPub);
  const deviceId = Array.from(new Uint8Array(hashBuf), b => b.toString(16).padStart(2, '0')).join('');
  const roomId = randomUUID();

  async function command(action: string, payload: Record<string, unknown>) {
    const cmd = {
      protocol: 'meshrooms-browser-v1',
      origin,
      id: randomUUID(),
      at: Date.now(),
      action,
      roomId,
      payload,
    };
    const encoded = new TextEncoder().encode(JSON.stringify(cmd));
    const sig = Buffer.from(
      await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keyPair.privateKey, encoded),
    ).toString('base64');
    const res = await fetch(`${origin}/api/lobby`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Meshrooms-Protocol': String(PROTOCOL_VERSION),
        'X-Real-IP': '198.51.100.250',
      },
      body: JSON.stringify({ command: cmd, publicKey, signature: sig }),
    });
    if (!res.ok) {
      throw new Error(`Coordinator ${action} failed (${res.status}): ${await res.text()}`);
    }
    return res.json() as Promise<Record<string, unknown>>;
  }

  const created = await command('create', {
    name: options.hostName ?? 'Host',
    title: options.roomTitle ?? 'Sample room',
    label: 'Scripted host',
  });

  return {
    roomId,
    roomUrl: `${origin}/r/${roomId}`,
    memberId: String(created['memberId'] ?? ''),
    deviceId,
    publicKey,
    async admitDevice(requestId: string) {
      await command('decide', { requestId, admit: true });
    },
  };
}
