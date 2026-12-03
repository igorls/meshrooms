// A development stand-in for the Meshrooms desktop app: this checkout's bridge daemon, serving this checkout's built UI
// (dist/) on http://127.0.0.1:4316, as a person device of its own that talks to the production room service.
// Everything it keeps (identity, rooms, logs) lives in .local/dev-desktop (gitignored), apart from the installed app's
// ~/.meshrooms, so the two never share a lock, a port or an identity.
//
//   bun .vscode/dev-desktop.ts daemon   the daemon, in the foreground (Ctrl+C stops it)
//   bun .vscode/dev-desktop.ts pair     pairs with your browser: copy its meshrooms://pair link first (read from the
//                                       clipboard, never the command line); you compare four words, then confirm in the browser
//   bun .vscode/dev-desktop.ts open     opens the local page in your browser with a fresh one-time ticket
//   bun .vscode/dev-desktop.ts rooms    the rooms this dev person is in
//
// UI loop: change web/, run `MESHROOMS_LOCALES=en bun run build`, reload the page. The daemon reads dist/ per request.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';

const repo = resolve(import.meta.dir, '..');
const home = join(repo, '.local', 'dev-desktop');
mkdirSync(home, { recursive: true });
// The registry's folder decides the daemon's and the person's folders (agent-daemon.ts daemonDir, person.ts personHome).
process.env.MESHROOMS_AGENT_REGISTRY = join(home, 'agent-homes.json');
process.env.MESHROOMS_LOCAL_PORT ??= '4316';
delete process.env.MESHROOMS_DAEMON_DIR;
delete process.env.MESHROOMS_PERSON_HOME;

const cli = join(repo, 'server', 'agent-cli.ts');
const { readLocalApi, localControlToken } = await import('../server/local-api');
const { daemonDir } = await import('../server/agent-daemon');
const { decodeSecret, pairingPhrase } = await import('../src/browser/pairing');

/** Runs a bridge command and returns its JSON answer; `input` goes to its stdin. */
function bridge(args: string[], input?: string) {
  const run = spawnSync(process.execPath, [cli, ...args], { cwd: repo, env: process.env, input, encoding: 'utf8' });
  const out = (run.stdout || '').trim(), err = (run.stderr || '').trim();
  if (run.status !== 0) throw new Error(err || out || `${args.join(' ')} failed (${run.status})`);
  try { return JSON.parse(out); } catch { return out; }
}

function proof() {
  const api = readLocalApi(daemonDir());
  if (!api) throw new Error('The dev daemon is not running. Start it first: bun .vscode/dev-desktop.ts daemon');
  return localControlToken(api.secret);
}

function clipboard() {
  const read = process.platform === 'win32' ? spawnSync('powershell', ['-NoProfile', '-Command', 'Get-Clipboard -Raw'], { encoding: 'utf8' })
    : process.platform === 'darwin' ? spawnSync('pbpaste', { encoding: 'utf8' }) : spawnSync('xclip', ['-o', '-selection', 'clipboard'], { encoding: 'utf8' });
  return (read.stdout || '').trim();
}

async function pair() {
  const text = clipboard();
  // Windows adds a slash after the host (meshrooms://pair/?…); it is the same link.
  const match = /^meshrooms:\/\/pair\/?\?(.+)$/i.exec(text);
  if (!match) throw new Error('Copy the meshrooms://pair link from your browser first (Use the desktop app, then copy its link).');
  const q = new URLSearchParams(match[1]);
  const secret = decodeSecret(q.get('secret')), sync = q.get('sync') ?? '';
  const origin = q.get('origin') ?? '', name = q.get('name') ?? '', device = q.get('device') ?? '', rooms = q.get('rooms') ?? '';
  if (!secret || !origin || !device || !rooms) throw new Error('That pairing link is incomplete.');
  const titles = bridge(['person', 'titles', '--origin', origin, '--rooms', rooms]);
  console.log(`\nA browser calling itself "${name}", at ${origin}, asks to add ${rooms.split(',').length} room(s):`);
  for (const row of Object.values(titles?.rooms ?? titles ?? {})) console.log(`  - ${typeof row === 'string' ? row : (row as { title?: string }).title ?? JSON.stringify(row)}`);
  console.log(`\nYour browser should show these four words:  ${await pairingPhrase(secret)}\n`);
  const ask = createInterface({ input: process.stdin, output: process.stdout });
  const yes = (await ask.question('Do they match? Pair this dev app with that browser [y/N] ')).trim().toLowerCase() === 'y';
  ask.close();
  if (!yes) { console.log('Nothing was paired.'); return; }
  const answer = bridge(['person', 'pair', '--origin', origin, '--rooms', rooms, '--name', name, '--device', device], `${proof()}\n${q.get('secret')}\n${sync ? `${sync}\n` : ''}`);
  console.log(JSON.stringify(answer, null, 2));
  console.log('\nNow confirm in your browser. Then: bun .vscode/dev-desktop.ts open');
}

function open() {
  const { url } = bridge(['person', 'open']) as { url: string };
  const opener = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] as const : process.platform === 'darwin' ? ['open', [url]] as const : ['xdg-open', [url]] as const;
  spawnSync(opener[0], [...opener[1]]);
  console.log('Opened the dev page (the link is one-time, so it is not printed).');
}

const command = process.argv[2];
try {
  if (command === 'daemon') {
    console.log(`Dev daemon: data in ${home}, page on http://127.0.0.1:${process.env.MESHROOMS_LOCAL_PORT}, UI from ${join(repo, 'dist')}`);
    const child = spawn(process.execPath, [cli, 'daemon', 'run'], { cwd: repo, env: process.env, stdio: 'inherit' });
    child.on('exit', code => process.exit(code ?? 0));
  } else if (command === 'pair') await pair();
  else if (command === 'open') open();
  else if (command === 'rooms') console.log(JSON.stringify(bridge(['person', 'rooms']), null, 2));
  else console.log('Use: daemon, pair, open or rooms.');
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
