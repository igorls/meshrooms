/**
 * Wake confinement on Windows, enforced by the operating system rather than by path spellings (issue: read denies for
 * Claude Code match how a path is written, and Windows opens one file by many names).
 *
 * The mechanism, chosen by experiment on Windows 11 (the docs say what was tried and why the others lost):
 * - Every wake the watcher spawns (and the one-time run that starts a new session) runs under a restricted token: the operator's own token with the Meshrooms wake SID and the
 *   binding's SID added as restricting SIDs (windows-confinement.ts). Windows checks each access twice, as the user and
 *   against the restricting SIDs, so an entry that denies the wake SID refuses the wake and nobody else. Every process the
 *   harness starts inherits the token, and a kill-on-close job object holds the tree.
 * - At bind, the bridge adds to the folders it owns (the `.meshrooms` folder that holds the agent's folder, or the agent's
 *   folder alone when it lives elsewhere) an inheritable entry denying the wake SID everything but reading attributes and
 *   permissions, and an OWNER RIGHTS entry, so the wake (which runs as the owner) can't rewrite the permissions to undo it.
 *   The room's own folder is opened again for its own binding's SID only (read; the folders a wake writes, modify), its
 *   identity.json denied again, and the bridge's code and Bun readable by every wake. Nothing outside those folders changes.
 * - Before every wake, the watcher asks Windows (AccessCheck, with the same token) whether the wake could read anything
 *   in those folders beyond its holes: identity.json and every other file, whatever name or link reaches it. If it
 *   could, the wake does not run and the binding pauses with the reason, until the operator binds again.
 *
 * What this is not: a boundary for native code the wake manages to run. Such code still runs as the operator's user: it
 * can open the operator's other, unconfined processes and restrict its own token again without the wake SID. Each
 * harness's own rules and sandbox stay the first layer, and the spelling rules a second.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, parse, resolve, sep } from 'node:path';

/** The subcommand the watcher runs a confined wake through: `bun <launcher> wake-confine <binding sid> -- <program> <args>`. */
export const WAKE_CONFINE = 'wake-confine';
/** The operator's command that removes every entry bind added (unconfine below). */
export const WAKE_UNCONFINE = 'wake-unconfine';
/** The folders in a room folder a wake writes (agent-watch.ts WAKE_WRITABLE; repeated here to keep this module standalone). */
const WRITABLE = ['live', 'outbox', 'files', 'wants', 'wake'];

/**
 * A SID of the resource-manager authority (S-1-9), derived from a label: application-defined, never a real account, and
 * accepted as a restricting SID (capability SIDs, S-1-15-3, are refused by CreateRestrictedToken).
 */
export function deriveSid(label: string) {
  const hash = createHash('sha256').update(`meshrooms\0${label}`).digest();
  return `S-1-9-${Array.from({ length: 6 }, (_, i) => hash.readUInt32LE(i * 4)).join('-')}`;
}
/** Every confined wake holds this SID; the protected folders deny it. */
export const WAKE_SID = deriveSid('wake');
/** The room folder of one binding (case-folded, as Windows compares paths) opens for this SID only. */
export const bindingSid = (roomDir: string) => deriveSid(`binding\0${resolve(roomDir).toLowerCase()}`);

/** Rights in the entries below: all but READ_CONTROL, SYNCHRONIZE and FILE_READ_ATTRIBUTES (stat still works). */
export const DENY_MASK = 0xd017f;
const READ_MASK = 0x1200a9, MODIFY_MASK = 0x1301bf;
/** FILE_READ_DATA (= list a folder) and FILE_ADD_FILE (= create in a folder), as AccessCheck is asked. */
export const FILE_READ_DATA = 0x1, FILE_ADD_FILE = 0x2;
const hex = (mask: number) => `0x${mask.toString(16)}`;
const OWNER_RIGHTS_ACE = '(A;OICI;FA;;;OW)';

export type ConfinementRecord =
  | { kind: 'os'; mechanism: 'restricted-token'; wakeSid: string; bindingSid: string; roots: string[]; appliedAt: number }
  | { kind: 'rules'; reason: string };

/** One path's entries: what the bridge wants there, and the SIDs whose earlier entries it replaces. */
export type PlanEntry = { path: string; aces: string[]; replace: string[] };
export type ConfinementPlan = {
  /** Folders protected as a whole, with everything below them. */
  roots: string[];
  /** Folders a wake may still use: the room's own (checked for identity.json) and runtime folders (checked for identity.json and agent/room data). */
  holes: string[];
  /** The room folder, its writable folders, and its identity.json, which must stay closed. */
  roomDir: string; writable: string[]; identity: string;
  entries: PlanEntry[];
  bindingSid: string;
};

const fold = (path: string) => resolve(path).toLowerCase();
export const inside = (inner: string, outer: string) => { const a = fold(inner), b = fold(outer); return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep); };

/**
 * The folder the bridge protects: the `.meshrooms` folder the agent's folder sits in (the machine's daemon, person and
 * other agents' folders are there too), else the agent's folder alone. Undefined, with the reason, when it isn't a folder
 * the bridge can own: the home folder, a folder holding it, or a drive root.
 */
export function protectedRoot(agentHome: string, home = homedir()): { root: string } | { problem: string } {
  const full = resolve(agentHome);
  let at = full;
  while (parse(at).base.toLowerCase() !== '.meshrooms' && dirname(at) !== at) at = dirname(at);
  if (parse(at).base.toLowerCase() !== '.meshrooms') at = full;
  if (dirname(at) === at) return { problem: `${at} is a drive root` };
  if (inside(home, at)) return { problem: `${at} holds the home folder` };
  return { root: at };
}

/**
 * What to change, for a binding: the root denied to every wake, the room folder opened for this binding,
 * identity.json closed again, and the folders a wake runs the bridge from (`runtime`: the bridge's code, the launcher's
 * folder, Bun's) opened for reading when they are inside the root.
 */
export function confinementPlan(input: { agentHome: string; roomDir: string; runtime: string[]; cwd: string; home?: string }): ConfinementPlan | { problem: string } {
  const found = protectedRoot(input.agentHome, input.home);
  if ('problem' in found) return found;
  const root = found.root, sid = bindingSid(input.roomDir);
  if (!inside(input.roomDir, root)) return { problem: `the room folder ${input.roomDir} is outside ${root}` };
  // The room folder is the wake's own (Antigravity and the new-session run work in its wake folder, DeepSeek Harness in it).
  if (inside(input.cwd, root) && !inside(input.cwd, input.roomDir)) return { problem: `the working folder ${input.cwd} is inside ${root}, which wakes may not read` };
  const writable = WRITABLE.map(sub => join(input.roomDir, sub)), identity = join(input.roomDir, 'identity.json');
  const runtime = [...new Set(input.runtime.map(path => resolve(path)))].filter(path => inside(path, root) && !inside(root, path));
  for (const path of runtime) {
    if (inside(input.agentHome, path)) return { problem: `the runtime folder ${path} contains or equals the agent folder ${input.agentHome}` };
    if (inside(input.roomDir, path)) return { problem: `the runtime folder ${path} contains or equals the room folder ${input.roomDir}` };
    if (inside(path, input.roomDir)) return { problem: `the runtime folder ${path} is inside the room folder ${input.roomDir}` };
  }
  const entries: PlanEntry[] = [
    { path: root, aces: [`(D;OICI;${hex(DENY_MASK)};;;${WAKE_SID})`, OWNER_RIGHTS_ACE], replace: [WAKE_SID] },
    { path: input.roomDir, aces: [`(A;OICI;${hex(READ_MASK)};;;${sid})`], replace: [sid] },
    ...writable.map(path => ({ path, aces: [`(A;OICI;${hex(MODIFY_MASK)};;;${sid})`], replace: [sid] })),
    { path: identity, aces: [`(D;;${hex(DENY_MASK)};;;${WAKE_SID})`], replace: [WAKE_SID] },
    // OICI is kept on runtime folders because harnesses or unbundled launchers may load modules/DLLs from subfolders;
    // overlap with the agent/room folder is refused above and the drift check still scans runtime holes for agent/room data.
    ...runtime.map(path => ({ path, aces: [`(A;OICI;${hex(READ_MASK)};;;${WAKE_SID})`], replace: [WAKE_SID] })),
  ];
  return { roots: [root], holes: [input.roomDir, ...runtime], roomDir: input.roomDir, writable, identity, entries, bindingSid: sid };
}

/** SDDL access-right aliases Windows writes for files, so entries compare by what they grant. */
const RIGHTS: Record<string, number> = { FA: 0x1f01ff, FR: 0x120089, FW: 0x120116, FX: 0x1200a0, GA: 0x10000000, GX: 0x20000000, GW: 0x40000000, GR: 0x80000000,
  RC: 0x20000, SD: 0x10000, WD: 0x40000, WO: 0x80000, RP: 0x10, WP: 0x20, CC: 0x1, DC: 0x2, LC: 0x4, SW: 0x8, LO: 0x80, DT: 0x40, CR: 0x100 };
export function rightsMask(text: string): number | undefined {
  if (/^0x[0-9a-f]+$/i.test(text)) return Number.parseInt(text.slice(2), 16);
  if (/^\d+$/.test(text)) return Number(text);
  let mask = 0;
  for (let i = 0; i < text.length; i += 2) { const bits = RIGHTS[text.slice(i, i + 2).toUpperCase()]; if (bits === undefined) return undefined; mask |= bits; }
  return mask >>> 0;
}
type Ace = { text: string; type: string; flags: string; rights: string; sid: string };
const parseAce = (text: string): Ace => { const [type = '', flags = '', rights = '', , , sid = ''] = text.slice(1, -1).split(';'); return { text, type: type.toUpperCase(), flags: flags.toUpperCase(), rights, sid: sid.toUpperCase() }; };
/** An entry as Windows would compare it: type, inheritance flags (sorted pairs), rights as a number, SID. */
const aceKey = (ace: Ace) => `${ace.type};${(ace.flags.match(/../g) ?? []).sort().join('')};${rightsMask(ace.rights) ?? ace.rights};${ace.sid}`;

/**
 * A DACL with the bridge's entries for `want` in place: its earlier entries for `replace` (and its OWNER RIGHTS entry)
 * dropped, the new ones first among the explicit ones (denies before every allow), inherited entries left to Windows.
 * `changed` is false when the explicit entries are already exactly these, so binding again touches nothing.
 */
export function editDacl(current: string, entry: Pick<PlanEntry, 'aces' | 'replace'>): { sddl: string; changed: boolean } {
  const match = /^D:([A-Z]*)((?:\([^()]*\))*)$/i.exec(current.trim());
  if (!match) throw new Error(`Unexpected permissions: ${current}`);
  const flags = match[1].toUpperCase(), aces = (match[2].match(/\([^()]*\)/g) ?? []).map(parseAce);
  const explicit = aces.filter(ace => !ace.flags.includes('ID'));
  const replaced = new Set(entry.replace.map(sid => sid.toUpperCase())), owner = aceKey(parseAce(OWNER_RIGHTS_ACE));
  const kept = explicit.filter(ace => !replaced.has(ace.sid) && !(ace.sid === 'OW' && aceKey({ ...ace, rights: 'FA' }) === owner));
  const want = entry.aces.map(parseAce);
  const ordered = [...want.filter(ace => ace.type === 'D'), ...kept.filter(ace => ace.type === 'D'), ...want.filter(ace => ace.type !== 'D'), ...kept.filter(ace => ace.type !== 'D')];
  const changed = ordered.map(aceKey).join('|') !== explicit.map(aceKey).join('|');
  return { sddl: `D:${flags.includes('P') ? 'P' : ''}${ordered.map(ace => ace.text).join('')}`, changed };
}

/** What the confinement needs from Windows; windows-confinement.ts gives the real calls, tests give fakes. */
export type ConfinementOs = {
  readDacl(path: string): string | undefined;
  writeDacl(path: string, sddl: string): void;
  /** An AccessCheck against a wake token holding these SIDs: true, false, or undefined (gone, or unreadable to the bridge too). */
  checker(sids: string[]): { can(path: string, access: number): boolean | undefined; close(): void };
  /** Runs `file args` under a wake token, without standard handles, and returns its exit code. */
  run(sids: string[], file: string, args: string[]): number;
};

/** Adds the plan's entries, path by path, where they are not already exactly so. Missing paths are left alone. */
export function applyPlan(plan: ConfinementPlan, os: Pick<ConfinementOs, 'readDacl' | 'writeDacl'>) {
  const changed: string[] = [];
  for (const entry of plan.entries) {
    const current = os.readDacl(entry.path);
    if (current === undefined) continue;
    const next = editDacl(current, entry);
    if (next.changed) { os.writeDacl(entry.path, next.sddl); changed.push(entry.path); }
  }
  return changed;
}

/** Whether a DACL has the bridge's own explicit allow entry for every wake (a runtime folder it opened). */
const bridgeHole = (dacl: string | undefined) => !!dacl && (dacl.match(/\([^()]*\)/g) ?? []).map(parseAce)
  .some(ace => ace.type === 'A' && !ace.flags.includes('ID') && ace.sid === WAKE_SID && rightsMask(ace.rights) === READ_MASK);
/** Files and folders inside a runtime hole that indicate agent or room data (matched case-insensitively). */
const RUNTIME_DATA_FILES = new Set(['identity.json', 'room.json', 'watch.json', 'reply-key', 'reply-key.json']);
const RUNTIME_DATA_DIRS = new Set(['browser-agents']);
/** The longest a check lists in its message. */
const SHOWN = 3;
/**
 * The drift check: with the wake's own token, may it read anything in the protected folders beyond its holes, or the
 * room's identity.json (or any other identity.json in the room folder), or any identity.json / recognisable agent or
 * room data inside a runtime hole? May it still read its room folder and write the folders it writes? Links are not
 * followed (what a link points to outside is readable anyway). Returns the problems, none when the confinement holds.
 */
export function confinementProblems(plan: ConfinementPlan, os: Pick<ConfinementOs, 'checker' | 'readDacl'>, options: { list?: (dir: string) => { name: string; dir: boolean; link: boolean }[] } = {}): string[] {
  const list = options.list ?? ((dir: string) => readdirSync(dir, { withFileTypes: true }).map(d => ({ name: d.name, dir: d.isDirectory(), link: d.isSymbolicLink() })));
  const checker = os.checker([WAKE_SID, plan.bindingSid]);
  const readable: string[] = [], problems: string[] = [];
  try {
    const open = (path: string) => checker.can(path, FILE_READ_DATA) === true;
    const runtimeHoles: string[] = [];
    for (const root of plan.roots) {
      if (!existsSync(root)) { problems.push(`${root} is gone`); continue; }
      if (open(root)) readable.push(root);
      const walk = (dir: string, depth: number) => {
        let entries: ReturnType<typeof list>;
        try { entries = list(dir); } catch { return; }
        for (const entry of entries) {
          if (entry.link) continue;
          const path = join(dir, entry.name);
          if (plan.holes.some(hole => inside(path, hole))) continue;
          if (open(path)) {
            // A folder the bridge itself opened for every wake (Bun's or the launcher's folder from an earlier bind) is a hole too,
            // but it is still scanned below for identity.json and recognisable agent or room data.
            if (entry.dir && bridgeHole(os.readDacl(path))) { runtimeHoles.push(path); continue; }
            readable.push(path);
          }
          if (entry.dir && depth < 64) walk(path, depth + 1);
        }
      };
      walk(root, 0);
    }
    // Walk every runtime hole (current plan and earlier-bind bridge holes) for identity.json and recognisable agent/room data.
    for (const hole of plan.holes) if (fold(hole) !== fold(plan.roomDir) && existsSync(hole)) runtimeHoles.push(hole);
    const seenRuntime = new Set<string>();
    const scanRuntimeHole = (dir: string, depth: number) => {
      const key = fold(dir);
      if (seenRuntime.has(key)) return;
      seenRuntime.add(key);
      if (RUNTIME_DATA_DIRS.has(parse(dir).base.toLowerCase()) && open(dir)) readable.push(dir);
      let entries: ReturnType<typeof list>;
      try { entries = list(dir); } catch { return; }
      for (const entry of entries) {
        if (entry.link) continue;
        const path = join(dir, entry.name);
        if (!entry.dir && RUNTIME_DATA_FILES.has(entry.name.toLowerCase())) {
          if (open(path)) readable.push(path);
        } else if (entry.dir && depth < 64) {
          scanRuntimeHole(path, depth + 1);
        }
      }
    };
    for (const hole of runtimeHoles) scanRuntimeHole(hole, 0);
    // In the room folder: no identity.json a wake can read, at any depth, under any letter case.
    const keys: string[] = [];
    const findKeys = (dir: string, depth: number) => {
      let entries: ReturnType<typeof list>;
      try { entries = list(dir); } catch { return; }
      for (const entry of entries) {
        if (entry.link) continue;
        const path = join(dir, entry.name);
        if (!entry.dir && entry.name.toLowerCase() === 'identity.json') keys.push(path);
        if (entry.dir && depth < 16) findKeys(path, depth + 1);
      }
    };
    if (existsSync(plan.roomDir)) findKeys(plan.roomDir, 0);
    for (const key of keys) if (open(key)) readable.push(key);
    if (readable.length) problems.push(`a wake could read ${readable.slice(0, SHOWN).join(', ')}${readable.length > SHOWN ? ` and ${readable.length - SHOWN} more` : ''}`);
    if (existsSync(plan.roomDir) && checker.can(plan.roomDir, FILE_READ_DATA) === false) problems.push(`a wake could not read its room folder ${plan.roomDir}`);
    for (const dir of plan.writable) if (existsSync(dir) && checker.can(dir, FILE_ADD_FILE) === false) problems.push(`a wake could not write ${dir}`);
  } finally { checker.close(); }
  return problems;
}

/** A probe the self-check runs under the wake token: exit 0 only when the first file is refused and the second readable. */
const PROBE = `const fs = require('node:fs');
let denied = 2; try { fs.readFileSync(process.argv[2]); denied = 0; } catch (e) { denied = e && (e.code === 'EPERM' || e.code === 'EACCES') ? 1 : 2; }
let allowed = 0; try { fs.readFileSync(process.argv[3]); allowed = 1; } catch {}
process.exit(denied === 1 && allowed === 1 ? 0 : 10 + denied * 2 + allowed);
`;
/**
 * The end-to-end check at bind: a process really started under a wake token is refused a file in the protected folder
 * and reads one in its own wake folder. Catches a Windows edition or policy that won't start it, or a token that isn't
 * applied. Returns the problem, if any.
 */
export function selfCheck(plan: ConfinementPlan, os: Pick<ConfinementOs, 'run'>, bun = process.execPath): string | undefined {
  const tag = randomUUID(), secret = join(plan.roots[0], `.wake-check-${tag}`), wake = join(plan.roomDir, 'wake');
  const probe = join(wake, `.wake-check-${tag}.js`), open = join(wake, `.wake-check-${tag}.txt`);
  try {
    mkdirSync(wake, { recursive: true });
    writeFileSync(secret, 'protected', { mode: 0o600 }); writeFileSync(probe, PROBE); writeFileSync(open, 'open');
    const code = os.run([WAKE_SID, plan.bindingSid], bun, [probe, secret, open]);
    if (code === 0) return undefined;
    if (code === 11 || code === 10) return 'a process under the wake token read a protected file';
    if (code === 12 || code === 14) return 'a process under the wake token could not read its own wake folder';
    return `a process under the wake token did not run as expected (exit ${code})`;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  } finally {
    for (const file of [secret, probe, open]) rmSync(file, { force: true });
  }
}

/**
 * Exactly what the operating system's confinement covers, said wherever it is reported as active: `boundary` and
 * `containsNativeCode` for programs, `scope` for people.
 */
export const CONFINEMENT_SCOPE = {
  boundary: 'file-reads',
  containsNativeCode: false,
  scope: "Stops the wake's tools reading the protected folders by any path form. It does not contain code a wake manages to run natively, which could shed the restriction or open your other processes.",
} as const;
/** The bindings table's line for it: short, with the same limit. */
export const CONFINEMENT_LINE = 'restricted token: file reads only, native code not contained';
/** What bind, watch-status and bindings say a Windows wake runs under. */
export function describeConfinement(record: ConfinementRecord | undefined) {
  if (!record) return { kind: 'rules', summary: 'best-effort read rules only', reason: 'bound before the bridge confined Windows wakes: bind again to confine them' };
  if (record.kind === 'rules') return { kind: 'rules', summary: 'best-effort read rules only', reason: record.reason };
  return { kind: 'os', summary: 'restricted token: Windows refuses the wake reads in the protected folders, whatever the path spelling', ...CONFINEMENT_SCOPE,
    protects: record.roots, appliedAt: new Date(record.appliedAt).toISOString(), undo: WAKE_UNCONFINE };
}

/**
 * Harnesses whose headless wake does not work under the wake token, and why: they keep their own rules alone, and the
 * binding says so. Measured by running each one's real wake both ways (the docs list the results).
 */
export const UNCONFINABLE: Partial<Record<string, string>> = {
  // Measured: under any restricted token Windows refuses Schannel its TLS credentials (SEC_E_NO_CREDENTIALS), and Codex
  // then can't reach its service at all. Its wakes keep Codex's own sandbox and the read rules.
  codex: "Codex can't reach its service under the wake token (Windows gives a restricted token no TLS credentials), so its wakes keep Codex's own sandbox and the read rules",
};
/** The confinement record a binding is made with, from the plan (applied and checked) or the reason it couldn't be. */
export function confine(input: Parameters<typeof confinementPlan>[0] & { harness?: string }, os: ConfinementOs | undefined, options: { now?: number; bun?: string; selfChecked?: Map<string, string | undefined> } = {}): ConfinementRecord {
  const unconfinable = input.harness ? UNCONFINABLE[input.harness] : undefined;
  if (unconfinable) return { kind: 'rules', reason: unconfinable };
  if (!os) return { kind: 'rules', reason: 'the Windows calls it needs are not available here' };
  const plan = confinementPlan(input);
  if ('problem' in plan) return { kind: 'rules', reason: `the protected folder can't be set up: ${plan.problem}` };
  try {
    for (const dir of plan.writable) mkdirSync(dir, { recursive: true });
    applyPlan(plan, os);
    const problems = confinementProblems(plan, os);
    if (problems.length) return { kind: 'rules', reason: `Windows did not keep the confinement: ${problems.join('; ')}` };
    const key = plan.roots[0].toLowerCase(), cache = options.selfChecked;
    const failed = cache?.has(key) ? cache.get(key) : selfCheck(plan, os, options.bun);
    cache?.set(key, failed);
    if (failed) return { kind: 'rules', reason: `the check under the wake token failed: ${failed}` };
  } catch (error) {
    return { kind: 'rules', reason: error instanceof Error ? error.message : String(error) };
  }
  return { kind: 'os', mechanism: 'restricted-token', wakeSid: WAKE_SID, bindingSid: plan.bindingSid, roots: plan.roots, appliedAt: options.now ?? Date.now() };
}

/**
 * Before a wake: the problem that keeps it from running, if any. The binding's record must name the same folders and
 * SIDs this plan does (a moved agent folder or room folder is drift), and the drift check must find nothing.
 */
export function wakeDrift(record: Extract<ConfinementRecord, { kind: 'os' }>, input: Parameters<typeof confinementPlan>[0], os: Pick<ConfinementOs, 'checker' | 'readDacl'>): string | undefined {
  const plan = confinementPlan(input);
  if ('problem' in plan) return plan.problem;
  if (record.wakeSid !== WAKE_SID || record.bindingSid !== plan.bindingSid) return 'the binding was made for another room folder';
  if (plan.roots.length !== record.roots.length || plan.roots.some((root, i) => fold(root) !== fold(record.roots[i]))) return `the protected folder moved (bound: ${record.roots.join(', ')}; now: ${plan.roots.join(', ')})`;
  const problems = confinementProblems(plan, os);
  return problems.length ? problems.join('; ') : undefined;
}

/** The watcher's invocation of a confined wake: the bridge's own launcher, under Bun, wraps the harness. */
export function confinedInvocation<T extends { file: string; args: string[] }>(invocation: T, record: Extract<ConfinementRecord, { kind: 'os' }>, launcher: string, bun = process.execPath): T {
  return { ...invocation, file: bun, args: [launcher, WAKE_CONFINE, record.bindingSid, '--', invocation.file, ...invocation.args] };
}

/** The folders a wake runs the bridge from: the bridge's code, the launcher's folder, Bun's, and the harness's. */
export const wakeRuntime = (config: { binDir: string; launcher: string; program?: string }, bun = process.execPath) =>
  [config.binDir, dirname(config.launcher), dirname(bun), ...(config.program ? [dirname(config.program)] : [])];

/**
 * Before a wake on Windows: the invocation to run (wrapped, when the binding is confined by the operating
 * system) or why it must not run. `note` hears, once per watcher, that a binding has the read rules only and why.
 */
export function prepareWake<T extends { file: string; args: string[] }>(record: ConfinementRecord | undefined, input: Parameters<typeof confinementPlan>[0], invocation: T,
  options: { os: Pick<ConfinementOs, 'checker' | 'readDacl'> | undefined; launcher: string; bun?: string; note: (text: string) => void }): { invocation: T } | { drift: string } {
  if (!record || record.kind === 'rules') {
    options.note(`this wake has best-effort read rules only, not the operating system's confinement: ${describeConfinement(record).reason}`);
    return { invocation };
  }
  if (!options.os) return { drift: 'the Windows calls it needs are not available' };
  let drift: string | undefined;
  try { drift = wakeDrift(record, input, options.os); } catch (error) { drift = `it could not be checked: ${error instanceof Error ? error.message : String(error)}`; }
  return drift ? { drift } : { invocation: confinedInvocation(invocation, record, options.launcher, options.bun) };
}

/** Parses `wake-confine <binding sid> -- <program> <args...>`; throws on anything else. */
export function parseWakeConfine(argv: string[]): { bindingSid: string; file: string; args: string[] } {
  const [sid, dashes, file, ...args] = argv;
  if (!sid || !/^S-1-9(-\d+){6}$/.test(sid) || dashes !== '--' || !file) throw new Error(`Use ${WAKE_CONFINE} <binding SID> -- <program> [arguments]. Only the watcher runs this.`);
  return { bindingSid: sid, file, args };
}

/** Whether an explicit entry is one bind added at `path`: the wake SID's, or this folder's or its parent's binding SID's. */
const bridgeAce = (ace: Ace, path: string) => !ace.flags.includes('ID') && (ace.sid === WAKE_SID || ace.sid === bindingSid(path).toUpperCase() || ace.sid === bindingSid(dirname(path)).toUpperCase()
  // A room folder's own entries, after the folder moved: allow entries for a derived SID with exactly the bridge's masks.
  || (ace.type === 'A' && /^S-1-9(-\d+){6}$/.test(ace.sid) && [READ_MASK, MODIFY_MASK].includes(rightsMask(ace.rights) ?? -1)));
/**
 * `wake-unconfine`: removes every entry bind added under the protected folder `root` (and the OWNER RIGHTS entry on it),
 * leaving the operator's own and the inherited ones. Returns the paths changed. A binding that was confined then does
 * not wake (its drift check finds the folder readable) until it is bound again, which adds the entries again.
 */
export function unconfine(root: string, os: Pick<ConfinementOs, 'readDacl' | 'writeDacl'>, options: { list?: (dir: string) => { name: string; dir: boolean; link: boolean }[] } = {}): string[] {
  const list = options.list ?? ((dir: string) => readdirSync(dir, { withFileTypes: true }).map(d => ({ name: d.name, dir: d.isDirectory(), link: d.isSymbolicLink() })));
  const changed: string[] = [], owner = aceKey(parseAce(OWNER_RIGHTS_ACE));
  const clean = (path: string, isRoot: boolean) => {
    const current = os.readDacl(path);
    const match = current === undefined ? null : /^D:([A-Z]*)((?:\([^()]*\))*)$/i.exec(current.trim());
    if (!match) return;
    const explicit = (match[2].match(/\([^()]*\)/g) ?? []).map(parseAce).filter(ace => !ace.flags.includes('ID'));
    const kept = explicit.filter(ace => !bridgeAce(ace, path) && !(isRoot && aceKey(ace) === owner));
    if (kept.length === explicit.length) return;
    os.writeDacl(path, `D:${match[1].toUpperCase().includes('P') ? 'P' : ''}${kept.map(ace => ace.text).join('')}`);
    changed.push(path);
  };
  clean(root, true);
  const walk = (dir: string, depth: number) => {
    let entries: ReturnType<typeof list>;
    try { entries = list(dir); } catch { return; }
    for (const entry of entries) {
      if (entry.link) continue;
      const path = join(dir, entry.name);
      clean(path, false);
      if (entry.dir && depth < 64) walk(path, depth + 1);
    }
  };
  walk(root, 0);
  return changed;
}
