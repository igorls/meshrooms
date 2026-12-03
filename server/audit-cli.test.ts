import { afterEach, describe, expect, test } from 'bun:test';
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentCli } from './agent-cli';
import { BrowserAgent } from './browser-agent';
import { verifyAuditJsonl } from '../src/browser/audit-trail';
import { signRoster, type RosterBody } from '../src/browser/relay-crypto';

const tempDirs: string[] = [];
const prevHome = process.env.MESHROOMS_AGENT_HOME;

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'meshrooms-audit-cli-'));
  tempDirs.push(dir);
  process.env.MESHROOMS_AGENT_HOME = dir;
  return dir;
}

afterEach(() => {
  if (prevHome === undefined) delete process.env.MESHROOMS_AGENT_HOME;
  else process.env.MESHROOMS_AGENT_HOME = prevHome;
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('meshrooms audit CLI', () => {
  test('exports signed hash-chained JSONL and formula-safe CSV from local persisted room state', async () => {
    const agentHome = makeTempHome();
    const roomId = '11111111-1111-4111-8111-111111111111';
    const memberId = '22222222-2222-4222-8222-222222222222';
    const agent = new BrowserAgent(agentHome, 'https://meshrooms.test', roomId);
    const id = await agent.ensureIdentity();

    mkdirSync(agent.dir, { recursive: true });
    writeFileSync(join(agent.dir, 'room.json'), JSON.stringify({ origin: 'https://meshrooms.test', roomId }));
    writeFileSync(join(agent.dir, 'members.json'), JSON.stringify({
      title: 'CLI Audit Room',
      memberId,
      ownerId: memberId,
      members: [{ id: memberId, name: '=Alice', role: 'human' }],
      devices: [{ id: id.id, memberId }],
    }));

    const rosterBody: RosterBody = {
      v: 1,
      room: roomId,
      version: 1,
      prev: '0'.repeat(64),
      at: 1_700_000_001_000,
      host: id.id,
      devices: [{
        id: id.id,
        sign: id.publicKey,
        enc: id.encPublicKey,
        encVersion: id.encVersion,
        encSig: (await agent.encBinding()).encSig,
        memberId,
        role: 'human',
      }],
      removed: [],
    };
    const signedRoster = await signRoster(rosterBody, v => agent.sign(v));
    agent.recordVerifiedRoster(signedRoster);

    const taskBody = {
      kind: 'task' as const,
      roomId,
      id: 'aaaa0001-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      deviceId: id.id,
      memberId,
      at: 1_700_000_005_000,
      taskId: 'aaaa0002-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      revision: 1,
      title: 'Export audit log',
      notes: '',
      status: 'todo' as const,
      assigneeId: null,
    };
    writeFileSync(join(agent.dir, 'tasks.json'), JSON.stringify([
      { body: taskBody, signature: await agent.sign(taskBody) },
    ]));

    const msgBody = {
      kind: 'message' as const,
      roomId,
      id: 'bbbb0001-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      deviceId: id.id,
      memberId,
      text: 'Private chat text',
      at: 1_700_000_006_000,
      seq: 1,
    };
    writeFileSync(join(agent.dir, 'messages.json'), JSON.stringify([
      { packet: { body: msgBody, signature: await agent.sign(msgBody) }, targets: [], receipts: [] },
    ]));

    // 1. Default JSONL export excludes chat messages and signs the footer
    const jsonlOut = join(agentHome, 'export.jsonl');
    const res = await agentCli(['audit', '--room', roomId, '--out', jsonlOut]) as {
      ok: boolean;
      format: string;
      eventCount: number;
      signed: boolean;
      chainHash: string;
      includeMessages: boolean;
      includeProofs: boolean;
    };
    expect(res.ok).toBe(true);
    expect(res.format).toBe('jsonl');
    expect(res.eventCount).toBe(2); // roster.genesis + task.create (message excluded!)
    expect(res.signed).toBe(true);
    expect(res.includeMessages).toBe(false);
    expect(res.includeProofs).toBe(false);

    const jsonlRaw = readFileSync(jsonlOut, 'utf8');
    expect(jsonlRaw).not.toContain('Private chat text');
    const check = await verifyAuditJsonl(jsonlRaw, { exporterPublicKey: id.publicKey });
    expect(check).toEqual({
      ok: true,
      roomId,
      eventCount: 2,
      chainHash: res.chainHash,
      status: 'verified',
      signed: true,
      signatureVerified: true,
    });

    // 1b. Overwriting an existing --out file without --force is refused; --force succeeds
    await expect(agentCli(['audit', '--room', roomId, '--out', jsonlOut])).rejects.toThrow('--force');
    const forcedRes = await agentCli(['audit', '--room', roomId, '--out', jsonlOut, '--force']) as { ok: boolean };
    expect(forcedRes.ok).toBe(true);

    // 1c. Without --out, writes raw export directly to stdout and returns undefined
    let stdoutBuf = '';
    const origWrite = process.stdout.write.bind(process.stdout);
    process.stdout.write = ((chunk: string | Uint8Array) => {
      stdoutBuf += typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      return true;
    }) as typeof process.stdout.write;
    try {
      const stdoutRes = await agentCli(['audit', '--room', roomId]);
      expect(stdoutRes).toBeUndefined();
    } finally {
      process.stdout.write = origWrite;
    }
    const stdoutCheck = await verifyAuditJsonl(stdoutBuf, { exporterPublicKey: id.publicKey });
    expect(stdoutCheck.ok).toBe(true);

    // 2. JSONL with --include-messages --include-proofs includes the chat message & proofs
    const fullOut = join(agentHome, 'full.jsonl');
    const fullRes = await agentCli(['audit', '--room', roomId, '--include-messages', '--include-proofs', '--out', fullOut]) as {
      eventCount: number;
      includeMessages: boolean;
      includeProofs: boolean;
    };
    expect(fullRes.eventCount).toBe(3);
    expect(fullRes.includeMessages).toBe(true);
    expect(fullRes.includeProofs).toBe(true);
    const fullRaw = readFileSync(fullOut, 'utf8');
    expect(fullRaw).toContain('Private chat text');
    expect(fullRaw).toContain('"rosterChain"');

    // 3. CSV export neutralizes leading '=' formula injection in actorName
    const csvOut = join(agentHome, 'export.csv');
    const csvRes = await agentCli(['audit', '--room', roomId, '--format', 'csv', '--out', csvOut]) as {
      format: string;
      eventCount: number;
    };
    expect(csvRes.format).toBe('csv');
    expect(csvRes.eventCount).toBe(2);
    const csvRaw = readFileSync(csvOut, 'utf8');
    expect(csvRaw).toContain("'=Alice");

    // 4. Help output lists audit command
    const help = await agentCli(['help']) as { usage: string[] };
    expect(help.usage.some(line => line.startsWith('audit --room ROOM'))).toBe(true);

    // 5. Invalid format fails cleanly
    await expect(agentCli(['audit', '--room', roomId, '--format', 'xml'])).rejects.toThrow('--format jsonl or --format csv');

    // 6. N-r2-6: dangling symlink at --out is refused without --force, and replaced atomically with --force
    const danglingOut = join(agentHome, 'dangling.jsonl');
    const nonexistentTarget = join(agentHome, 'does-not-exist.jsonl');
    symlinkSync(nonexistentTarget, danglingOut);
    await expect(agentCli(['audit', '--room', roomId, '--out', danglingOut])).rejects.toThrow('Output file already exists');
    await agentCli(['audit', '--room', roomId, '--out', danglingOut, '--force']);
    expect(lstatSync(danglingOut).isSymbolicLink()).toBe(false);
    expect(() => lstatSync(nonexistentTarget)).toThrow();
  });

  test('recordVerifiedRoster refuses to overwrite a corrupt roster-history.json', async () => {
    const agentHome = makeTempHome();
    const roomId = '33333333-3333-4333-8333-333333333333';
    const memberId = '44444444-4444-4444-8444-444444444444';
    const agent = new BrowserAgent(agentHome, 'https://meshrooms.test', roomId);
    const id = await agent.ensureIdentity();
    mkdirSync(agent.dir, { recursive: true });
    const historyFile = join(agent.dir, 'roster-history.json');
    const corrupt = '[{"body":{"v":1';
    writeFileSync(historyFile, corrupt);
    const signedRoster = await signRoster({
      v: 1, room: roomId, version: 5, prev: 'a'.repeat(64), at: 1_700_000_005_000,
      host: id.id,
      devices: [{
        id: id.id, sign: id.publicKey, enc: id.encPublicKey, encVersion: id.encVersion,
        encSig: (await agent.encBinding()).encSig, memberId, role: 'human',
      }],
      removed: [],
    }, v => agent.sign(v));
    expect(() => agent.recordVerifiedRoster(signedRoster)).toThrow();
    expect(readFileSync(historyFile, 'utf8')).toBe(corrupt);
  });
});
