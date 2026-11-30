/**
 * The wake-mode refusals, driven through the REAL `agentCli` entry rather than through `wakeGuard`
 * directly.
 *
 * `wakeGuard` is a pure function with its own tests, but the server does not call it — the running
 * process calls `agentCli`, and the guard only bites if `agentCli` routes every wake command through
 * it. A test that calls `wakeGuard` directly would keep passing if that routing were dropped, which
 * is exactly the regression worth pinning. These call the same entry the MCP server calls.
 *
 * The wake environment is the whole boundary here: `MESHROOMS_WAKE_ROOM` present means "you are a
 * wake", and every refusal below is a consequence of it. Nothing outside this file is written.
 */
import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentCli, insideDir, readTextOptions } from './agent-cli';
import { RUNNER_ALIVE, writeVfsConfig } from './browser-agent';

const ROOM = '00000000-0000-4000-8000-000000000001';
const OTHER_ROOM = '00000000-0000-4000-8000-000000000002';

/** Runs `agentCli` with the wake environment set, and returns the message it threw (or undefined). */
const refuse = async (argv: string[], env: Record<string, string | undefined>) => {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, env);
    await agentCli(argv);
    return undefined;
  } catch (error) { return error instanceof Error ? error.message : String(error); }
  finally { for (const key of Object.keys(env)) delete process.env[key]; Object.assign(process.env, saved); }
};

describe('wake mode — the refusals hold at the real CLI entry', () => {
  test('a room other than the wake\'s own is refused, naming the wake\'s room', async () => {
    const message = await refuse(['listen', '--room', OTHER_ROOM], { MESHROOMS_WAKE_ROOM: ROOM, MESHROOMS_WAKE_DIR: '/tmp' });
    expect(message).toContain(ROOM);
    expect(message).toContain('use --room');
  });

  test('a command the wake does not have is refused, and says only its operator can run it', async () => {
    // `watch-stop` would let room text or a confused wake stop its own watcher.
    const message = await refuse(['watch-stop', '--room', ROOM], { MESHROOMS_WAKE_ROOM: ROOM, MESHROOMS_WAKE_DIR: '/tmp' });
    expect(message).toContain("isn't available");
    expect(message).toContain('operator');
  });

  test('agent identities, bindings, the person and the daemon are refused: a wake can\'t make, ask for or bind an agent', async () => {
    const env = { MESHROOMS_WAKE_ROOM: ROOM, MESHROOMS_WAKE_DIR: '/tmp' };
    for (const argv of [['agent', 'create', '--name', 'X', '--harness', 'claude'], ['agent', 'request', '--name', 'X', '--harness', 'exec', '--command', 'x {prompt_file}'],
      ['agent', 'list'], ['agent', 'approve'], ['bind', '--room', ROOM, '--harness', 'exec', '--command', 'x {prompt_file}'], ['watch', '--room', ROOM, '--harness', 'dsh'], ['unbind', '--room', ROOM],
      ['person', 'open'], ['daemon', 'status'], ['bindings']]) {
      const message = await refuse(argv, env);
      expect(message).toContain("isn't available");
    }
  });

  test('the person\'s commands are refused: a wake never pairs, creates rooms, unpairs or runs the person device', async () => {
    for (const argv of [['person', 'pair', '--room', ROOM, '--origin', 'https://rooms.example', '--rooms', ROOM, '--name', 'x', '--device', 'a'.repeat(64)],
      ['person', 'create', '--room', ROOM, '--title', 'x'], ['person', 'unpair', '--room', ROOM], ['person-run', '--room', ROOM]]) {
      const message = await refuse(argv, { MESHROOMS_WAKE_ROOM: ROOM, MESHROOMS_WAKE_DIR: '/tmp' });
      expect(message).toContain("isn't available");
    }
  });

  test('--out on an attachment is refused: a wake saves into its wake folder', async () => {
    const message = await refuse(['attachment', '--room', ROOM, '--id', 'x', '--out', '/tmp/anywhere'], { MESHROOMS_WAKE_ROOM: ROOM, MESHROOMS_WAKE_DIR: '/tmp' });
    expect(message).toContain('leave out --out');
  });

  test('a note is refused during a wake (including clearing it with an empty or blank value), because the roster is a way to speak unaddressed', async () => {
    for (const note of ['quietly setting the record straight', '', '   ']) {
      const message = await refuse(['status', '--room', ROOM, '--note', note], { MESHROOMS_WAKE_ROOM: ROOM, MESHROOMS_WAKE_DIR: '/tmp' });
      expect(message).toContain('reply in the room');
    }
  });

  test('a file outside the wake folder is refused, and the folder is named', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wake-ok-')));
    const outDir = realpathSync(mkdtempSync(join(tmpdir(), 'wake-out-')));
    const outside = join(outDir, 'note.txt');
    writeFileSync(outside, 'x');
    try {
      const message = await refuse(['send', '--room', ROOM, '--attach', outside], { MESHROOMS_WAKE_ROOM: ROOM, MESHROOMS_WAKE_DIR: dir });
      expect(message).toContain('must be in the wake folder');
      expect(message).toContain(dir);
    } finally { rmSync(dir, { recursive: true, force: true }); rmSync(outDir, { recursive: true, force: true }); }
  });

  test('a file INSIDE the wake folder is allowed past the guard (the negative control)', async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wake-in-')));
    const inside = join(dir, 'note.txt');
    writeFileSync(inside, 'a note the wake may attach');
    try {
      // It must get PAST the guard. It will fail later for want of a room to talk to, which is fine:
      // what is asserted is that the failure is not the guard's refusal.
      const message = await refuse(['send', '--room', ROOM, '--attach', inside], { MESHROOMS_WAKE_ROOM: ROOM, MESHROOMS_WAKE_DIR: dir });
      expect(message ?? '').not.toContain('must be in the wake folder');
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('outside a wake, none of this applies — the guard only exists when the room is set', async () => {
    // The control for the whole file: with no wake environment, `listen` is not refused for its room.
    const message = await refuse(['listen', '--room', OTHER_ROOM, '--wait-seconds', '0'], {});
    expect(message ?? '').not.toContain('use --room');
    expect(message ?? '').not.toContain("isn't available");
  });

  test('a path with .. is never inside the wake folder, however it is spelled', () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), 'wake-dot-')));
    try {
      expect(insideDir(join(dir, '..', 'escape.txt'), dir)).toBe(false);
      expect(insideDir(dir, dir)).toBe(false);           // a directory is not a file
      const file = join(dir, 'real.txt'); writeFileSync(file, 'x');
      expect(insideDir(file, dir)).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  test('all 8 vfs-* commands pass wakeGuard for the wake room, fail for other rooms, and refuse <roomDir>/vfs files', async () => {
    const vfsCommands = ['vfs-list', 'vfs-read', 'vfs-write', 'vfs-patch', 'vfs-history', 'vfs-diff', 'vfs-revert', 'vfs-delete'] as const;
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'wake-vfs-')));
    const wakeDir = join(root, 'wake');
    const vfsDir = join(root, 'vfs');
    mkdirSync(wakeDir, { recursive: true });
    mkdirSync(vfsDir, { recursive: true });
    const vfsFile = join(vfsDir, 'wormdb.wal');
    const wakeText = join(wakeDir, 'draft.md');
    const wakePatch = join(wakeDir, 'patch.json');
    writeFileSync(vfsFile, 'sealed-vfs-data');
    writeFileSync(wakeText, 'hello');
    writeFileSync(wakePatch, '[]');

    const env = { MESHROOMS_WAKE_ROOM: ROOM, MESHROOMS_WAKE_DIR: wakeDir, MESHROOMS_VFS: '1' };
    try {
      // Every vfs-* command is allowed past wakeGuard for the pinned wake room (never refused as non-wake or wrong room).
      for (const cmd of vfsCommands) {
        const msg = await refuse([cmd, '--room', ROOM], env);
        expect(msg ?? '').not.toContain("isn't available");
        expect(msg ?? '').not.toContain('use --room');
      }

      // Every vfs-* command for another room is refused by wakeGuard.
      for (const cmd of vfsCommands) {
        const msg = await refuse([cmd, '--room', OTHER_ROOM], env);
        expect(msg).toContain('use --room');
        expect(msg).toContain(ROOM);
      }

      // Direct file flags pointing into <roomDir>/vfs are strictly refused.
      for (const argv of [
        ['vfs-write', '--room', ROOM, '--content-file', vfsFile],
        ['vfs-patch', '--room', ROOM, '--edits-file', vfsFile],
        ['send', '--room', ROOM, '--attach', vfsFile],
      ]) {
        const msg = await refuse(argv, env);
        expect(msg).toContain('must be in the wake folder');
      }

      // Symlink inside wakeDir pointing into <roomDir>/vfs is strictly refused.
      if (process.platform !== 'win32') {
        const link = join(wakeDir, 'escape-vfs.wal');
        symlinkSync(vfsFile, link);
        expect(insideDir(link, wakeDir)).toBe(false);
        expect(await refuse(['vfs-patch', '--room', ROOM, '--edits-file', link], env)).toContain('must be in the wake folder');
        expect(await refuse(['vfs-write', '--room', ROOM, '--content-file', link], env)).toContain('must be in the wake folder');
      }

      // Regular files inside wakeDir pass the wakeGuard file check.
      for (const argv of [
        ['vfs-write', '--room', ROOM, '--content-file', wakeText],
        ['vfs-patch', '--room', ROOM, '--edits-file', wakePatch],
      ]) {
        const msg = await refuse(argv, env);
        expect(msg ?? '').not.toContain('must be in the wake folder');
        expect(msg ?? '').not.toContain("isn't available");
      }

      // F8: `--content-file` preserves trailing newline while `--text-file` strips one trailing newline.
      const trailingFile = join(wakeDir, 'trailing.md');
      writeFileSync(trailingFile, '# Doc\nline 2\n');
      const contentVals: Record<string, string> = { '--content-file': trailingFile };
      await readTextOptions(contentVals);
      expect(contentVals['--content']).toBe('# Doc\nline 2\n');
      const textVals: Record<string, string> = { '--text-file': trailingFile };
      await readTextOptions(textVals);
      expect(textVals['--text']).toBe('# Doc\nline 2');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('R2-B6: wakeGuard immediately refuses all vfs-* commands with VFS_DISABLED when disabled via env, vfs-config.json, or runner-alive.json', async () => {
    const vfsCommands = ['vfs-list', 'vfs-read', 'vfs-write', 'vfs-patch', 'vfs-history', 'vfs-diff', 'vfs-revert', 'vfs-delete'] as const;
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'wake-vfs-off-')));
    const wakeDir = join(root, 'wake');
    mkdirSync(wakeDir, { recursive: true });
    const saved = { ...process.env };
    try {
      const callWithCode = async (argv: string[], env: Record<string, string | undefined>) => {
        Object.assign(process.env, env);
        try {
          await agentCli(argv);
          return undefined;
        } catch (err) {
          return err as { message?: string; code?: string; status?: number };
        } finally {
          for (const key of Object.keys(env)) delete process.env[key];
          Object.assign(process.env, saved);
        }
      };

      // 1. MESHROOMS_VFS=0
      for (const cmd of vfsCommands) {
        const err = await callWithCode([cmd, '--room', ROOM], { MESHROOMS_WAKE_ROOM: ROOM, MESHROOMS_WAKE_DIR: wakeDir, MESHROOMS_VFS: '0' });
        expect(err?.code).toBe('VFS_DISABLED');
        expect(err?.status).toBe(403);
      }

      // 2. Persisted <roomDir>/vfs-config.json
      writeVfsConfig(root, false);
      const errCfg = await callWithCode(['vfs-list', '--room', ROOM], { MESHROOMS_WAKE_ROOM: ROOM, MESHROOMS_WAKE_DIR: wakeDir });
      expect(errCfg?.code).toBe('VFS_DISABLED');

      // 3. Re-enabled in vfs-config.json, disabled in fresh runner-alive.json
      writeVfsConfig(root, true);
      writeFileSync(join(root, RUNNER_ALIVE), JSON.stringify({ pid: process.pid, at: Date.now(), vfsEnabled: false }));
      const errProof = await callWithCode(['vfs-read', '--room', ROOM, '--path', 'a.md'], { MESHROOMS_WAKE_ROOM: ROOM, MESHROOMS_WAKE_DIR: wakeDir });
      expect(errProof?.code).toBe('VFS_DISABLED');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test('wakeGuard allows all 8 vfs-* commands by default WITHOUT MESHROOMS_VFS in env', async () => {
    const vfsCommands = ['vfs-list', 'vfs-read', 'vfs-write', 'vfs-patch', 'vfs-history', 'vfs-diff', 'vfs-revert', 'vfs-delete'] as const;
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'wake-vfs-default-')));
    const wakeDir = join(root, 'wake');
    mkdirSync(wakeDir, { recursive: true });
    const savedVfs = process.env.MESHROOMS_VFS;
    const savedHome = process.env.MESHROOMS_AGENT_HOME;
    try {
      delete process.env.MESHROOMS_VFS;
      process.env.MESHROOMS_AGENT_HOME = root;
      const env = { MESHROOMS_WAKE_ROOM: ROOM, MESHROOMS_WAKE_DIR: wakeDir };
      for (const cmd of vfsCommands) {
        const msg = await refuse([cmd, '--room', ROOM], env);
        expect(msg ?? '').not.toContain('VFS_DISABLED');
        expect(msg ?? '').not.toContain("isn't available");
        expect(msg ?? '').not.toContain('use --room');
      }
    } finally {
      if (savedVfs === undefined) delete process.env.MESHROOMS_VFS; else process.env.MESHROOMS_VFS = savedVfs;
      if (savedHome === undefined) delete process.env.MESHROOMS_AGENT_HOME; else process.env.MESHROOMS_AGENT_HOME = savedHome;
      rmSync(root, { recursive: true, force: true });
    }
  });
});
