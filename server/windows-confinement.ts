/**
 * The Windows calls behind wake confinement (wake-confinement.ts), through bun:ffi to kernel32 and advapi32: nothing to
 * install, no helper program. Only ever loaded on Windows.
 *
 * - A wake token: the bridge's own token, restricted (CreateRestrictedToken) with every SID it already holds plus the
 *   Meshrooms wake SID and the binding's SID as restricting SIDs. Windows then checks every access twice, once as the
 *   user and once against the restricting SIDs only, so a deny entry for the wake SID refuses the wake whatever path
 *   spelling reached the file, while everything the user may use stays usable. Children inherit the token.
 * - DACL reads and writes in SDDL (Windows names no SID it can't map, so icacls can't write these entries).
 * - AccessCheck of a file's security descriptor against that token: what the drift check before every wake asks.
 * - Running a program under the token in a kill-on-close job object, with this process's standard handles.
 */
import { dlopen, ptr, toBuffer } from 'bun:ffi';
import { isAbsolute, toNamespacedPath } from 'node:path';
import { WAKE_CONFINE, WAKE_SID, parseWakeConfine } from './wake-confinement';

/** Windows error codes that mean "the path is not there" or "the bridge itself can't look": not a finding. */
const NOT_FOUND = new Set([2, 3, 123, 161]), ACCESS_DENIED = 5;

let libraries: ReturnType<typeof load> | undefined;
function load() {
  const kernel32 = dlopen('kernel32.dll', {
    GetCurrentProcess: { args: [], returns: 'u64' },
    CloseHandle: { args: ['u64'], returns: 'i32' },
    GetLastError: { args: [], returns: 'u32' },
    LocalFree: { args: ['u64'], returns: 'u64' },
    CreateJobObjectW: { args: ['ptr', 'ptr'], returns: 'u64' },
    SetInformationJobObject: { args: ['u64', 'i32', 'ptr', 'u32'], returns: 'i32' },
    AssignProcessToJobObject: { args: ['u64', 'u64'], returns: 'i32' },
    ResumeThread: { args: ['u64'], returns: 'u32' },
    TerminateProcess: { args: ['u64', 'u32'], returns: 'i32' },
    WaitForSingleObject: { args: ['u64', 'u32'], returns: 'u32' },
    GetExitCodeProcess: { args: ['u64', 'ptr'], returns: 'i32' },
    GetStdHandle: { args: ['u32'], returns: 'u64' },
    SetHandleInformation: { args: ['u64', 'u32', 'u32'], returns: 'i32' },
  });
  const advapi32 = dlopen('advapi32.dll', {
    OpenProcessToken: { args: ['u64', 'u32', 'ptr'], returns: 'i32' },
    GetTokenInformation: { args: ['u64', 'i32', 'ptr', 'u32', 'ptr'], returns: 'i32' },
    CreateRestrictedToken: { args: ['u64', 'u32', 'u32', 'ptr', 'u32', 'ptr', 'u32', 'ptr', 'ptr'], returns: 'i32' },
    DuplicateToken: { args: ['u64', 'i32', 'ptr'], returns: 'i32' },
    CreateProcessAsUserW: { args: ['u64', 'ptr', 'ptr', 'ptr', 'ptr', 'i32', 'u32', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'i32' },
    ConvertStringSidToSidW: { args: ['ptr', 'ptr'], returns: 'i32' },
    GetFileSecurityW: { args: ['ptr', 'u32', 'ptr', 'u32', 'ptr'], returns: 'i32' },
    AccessCheck: { args: ['ptr', 'u64', 'u32', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'i32' },
    GetNamedSecurityInfoW: { args: ['ptr', 'i32', 'u32', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr'], returns: 'u32' },
    SetNamedSecurityInfoW: { args: ['ptr', 'i32', 'u32', 'ptr', 'ptr', 'u64', 'ptr'], returns: 'u32' },
    ConvertSecurityDescriptorToStringSecurityDescriptorW: { args: ['u64', 'u32', 'u32', 'ptr', 'ptr'], returns: 'i32' },
    ConvertStringSecurityDescriptorToSecurityDescriptorW: { args: ['ptr', 'u32', 'ptr', 'ptr'], returns: 'i32' },
    GetSecurityDescriptorDacl: { args: ['u64', 'ptr', 'ptr', 'ptr'], returns: 'i32' },
  });
  return { k: kernel32.symbols, a: advapi32.symbols };
}
const api = () => (libraries ??= load());
const wide = (text: string) => Buffer.from(`${text}\0`, 'utf16le');
const longPath = (path: string) => wide(toNamespacedPath(path));
const fail = (what: string, code = api().k.GetLastError()) => new Error(`${what} failed (Windows error ${code})`);

/** TOKEN_INFORMATION_CLASS values, token access rights, group attributes and process flags used below. */
const TokenUser = 1, TokenGroups = 2, TokenRestrictedSids = 11;
const MAXIMUM_ALLOWED = 0x02000000, SE_GROUP_ENABLED = 0x4, SE_GROUP_USE_FOR_DENY_ONLY = 0x10, SE_GROUP_INTEGRITY = 0x20;
const DISABLE_MAX_PRIVILEGE = 0x1, SecurityImpersonation = 2;
const CREATE_SUSPENDED = 0x4, DETACHED_PROCESS = 0x8, CREATE_NEW_PROCESS_GROUP = 0x200;
const STARTF_USESHOWWINDOW = 0x1, STARTF_USESTDHANDLES = 0x100, HANDLE_FLAG_INHERIT = 0x1;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000, JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION = 0x400, JobObjectExtendedLimitInformation = 9;
const SE_FILE_OBJECT = 1, DACL_SECURITY_INFORMATION = 0x4, PROTECTED_DACL = 0x80000000, UNPROTECTED_DACL = 0x20000000;
/** FILE_GENERIC_READ, _WRITE, _EXECUTE and FILE_ALL_ACCESS: how generic rights map onto files. */
const FILE_MAPPING = [0x120089, 0x120116, 0x1200a0, 0x1f01ff];

function processToken() {
  const out = new BigUint64Array(1);
  if (!api().a.OpenProcessToken(api().k.GetCurrentProcess(), MAXIMUM_ALLOWED, ptr(out))) throw fail('OpenProcessToken');
  return out[0];
}
function tokenInformation(token: bigint, kind: number) {
  const size = new Uint32Array(1);
  api().a.GetTokenInformation(token, kind, null, 0, ptr(size));
  const buffer = Buffer.alloc(Math.max(size[0], 8));
  if (!api().a.GetTokenInformation(token, kind, ptr(buffer), buffer.length, ptr(size))) throw fail('GetTokenInformation');
  return buffer;
}
/** A SID from its string form, allocated by Windows; freed by the caller with LocalFree. */
function sidFrom(text: string) {
  const out = new BigUint64Array(1);
  if (!api().a.ConvertStringSidToSidW(ptr(wide(text)), ptr(out))) throw fail(`ConvertStringSidToSid(${text})`);
  return out[0];
}

/** Whether this process already runs under a restricted token (a wake, or anything confined like one). */
export function tokenIsRestricted(): boolean {
  const token = processToken();
  try { return tokenInformation(token, TokenRestrictedSids).readUInt32LE(0) > 0; } finally { api().k.CloseHandle(token); }
}

/**
 * A primary token for a wake: this process's own, with all privileges but bypass-traverse dropped and, as restricting
 * SIDs, its user, every group it holds enabled (not deny-only, not its integrity label) and `extra` (the wake and binding
 * SIDs). A deny entry for one of `extra` then refuses the wake; nothing else changes for it.
 */
export function wakeToken(extra: string[]): bigint {
  const token = processToken(), allocated: bigint[] = [];
  try {
    const user = tokenInformation(token, TokenUser), groups = tokenInformation(token, TokenGroups);
    const sids: bigint[] = [user.readBigUInt64LE(0)];
    for (let i = 0, count = groups.readUInt32LE(0); i < count; i++) {
      const attributes = groups.readUInt32LE(16 + i * 16);
      if ((attributes & SE_GROUP_ENABLED) && !(attributes & (SE_GROUP_USE_FOR_DENY_ONLY | SE_GROUP_INTEGRITY))) sids.push(groups.readBigUInt64LE(8 + i * 16));
    }
    for (const text of extra) { const sid = sidFrom(text); allocated.push(sid); sids.push(sid); }
    const list = Buffer.alloc(16 * sids.length);
    sids.forEach((sid, i) => list.writeBigUInt64LE(sid, i * 16));
    const out = new BigUint64Array(1);
    if (!api().a.CreateRestrictedToken(token, DISABLE_MAX_PRIVILEGE, 0, null, 0, null, sids.length, ptr(list), ptr(out))) throw fail('CreateRestrictedToken');
    return out[0];
  } finally {
    for (const sid of allocated) api().k.LocalFree(sid);
    api().k.CloseHandle(token);
  }
}
export const closeHandle = (handle: bigint) => { api().k.CloseHandle(handle); };

/** The DACL of a file or folder in SDDL (`D:...`), or undefined when it isn't there. */
export function readDacl(path: string): string | undefined {
  const dacl = new BigUint64Array(1), descriptor = new BigUint64Array(1);
  const code = api().a.GetNamedSecurityInfoW(ptr(longPath(path)), SE_FILE_OBJECT, DACL_SECURITY_INFORMATION, null, null, ptr(dacl), null, ptr(descriptor));
  if (NOT_FOUND.has(code)) return undefined;
  if (code !== 0) throw fail(`Reading the permissions of ${path}`, code);
  try {
    const text = new BigUint64Array(1), length = new Uint32Array(1);
    if (!api().a.ConvertSecurityDescriptorToStringSecurityDescriptorW(descriptor[0], 1, DACL_SECURITY_INFORMATION, ptr(text), ptr(length))) throw fail('ConvertSecurityDescriptorToStringSecurityDescriptor');
    try { return toBuffer(Number(text[0]), 0, length[0] * 2).toString('utf16le').replace(/\0+$/, ''); } finally { api().k.LocalFree(text[0]); }
  } finally { api().k.LocalFree(descriptor[0]); }
}
/**
 * Sets the explicit entries of a DACL from SDDL. Inherited entries in it are ignored: Windows adds the parent's again,
 * unless the DACL is protected (`D:P`), and passes inheritable entries on to everything below.
 */
export function writeDacl(path: string, sddl: string) {
  const descriptor = new BigUint64Array(1);
  if (!api().a.ConvertStringSecurityDescriptorToSecurityDescriptorW(ptr(wide(sddl)), 1, ptr(descriptor), null)) throw fail('ConvertStringSecurityDescriptorToSecurityDescriptor');
  try {
    const present = new Int32Array(1), dacl = new BigUint64Array(1), defaulted = new Int32Array(1);
    if (!api().a.GetSecurityDescriptorDacl(descriptor[0], ptr(present), ptr(dacl), ptr(defaulted)) || !present[0]) throw fail('GetSecurityDescriptorDacl');
    const protect = /^D:[A-Z]*P/.test(sddl) ? PROTECTED_DACL : UNPROTECTED_DACL;
    const code = api().a.SetNamedSecurityInfoW(ptr(longPath(path)), SE_FILE_OBJECT, (DACL_SECURITY_INFORMATION | protect) >>> 0, null, null, dacl[0], null);
    if (code !== 0) throw fail(`Setting the permissions of ${path}`, code);
  } finally { api().k.LocalFree(descriptor[0]); }
}

/**
 * Answers, for a path, whether a token holding these restricting SIDs may open it with `access` (FILE_READ_DATA,
 * FILE_ADD_FILE, ...): true, false, or undefined when the path is gone or the bridge itself may not read its
 * permissions (then a wake, with less, may not open it either).
 */
export function accessChecker(extra: string[]) {
  const primary = wakeToken(extra), impersonation = new BigUint64Array(1);
  try { if (!api().a.DuplicateToken(primary, SecurityImpersonation, ptr(impersonation))) throw fail('DuplicateToken'); }
  finally { api().k.CloseHandle(primary); }
  const token = impersonation[0], mapping = Buffer.alloc(16), privileges = Buffer.alloc(256);
  FILE_MAPPING.forEach((value, i) => mapping.writeUInt32LE(value, i * 4));
  let descriptor = Buffer.alloc(4096);
  return {
    can(path: string, access: number): boolean | undefined {
      const name = longPath(path), needed = new Uint32Array(1);
      // Owner, group and DACL: AccessCheck needs all three.
      while (!api().a.GetFileSecurityW(ptr(name), 0x7, ptr(descriptor), descriptor.length, ptr(needed))) {
        const code = api().k.GetLastError();
        if (code === 122 && needed[0] > descriptor.length) { descriptor = Buffer.alloc(needed[0]); continue; }
        if (NOT_FOUND.has(code) || code === ACCESS_DENIED) return undefined;
        throw fail(`Reading the permissions of ${path}`, code);
      }
      const privilegeLength = new Uint32Array([privileges.length]), granted = new Uint32Array(1), status = new Int32Array(1);
      if (!api().a.AccessCheck(ptr(descriptor), token, access, ptr(mapping), ptr(privileges), ptr(privilegeLength), ptr(granted), ptr(status))) throw fail(`AccessCheck on ${path}`);
      return status[0] !== 0;
    },
    close() { api().k.CloseHandle(token); },
  };
}

/** Windows command-line quoting, as CommandLineToArgvW and the C runtime read it back. */
export function quoteWindowsArgument(arg: string) {
  if (arg !== '' && !/[ \t\n\v"]/.test(arg)) return arg;
  let out = '"';
  for (let i = 0; ; i++) {
    let slashes = 0;
    while (i < arg.length && arg[i] === '\\') { slashes++; i++; }
    if (i === arg.length) { out += '\\'.repeat(slashes * 2); break; }
    out += arg[i] === '"' ? `${'\\'.repeat(slashes * 2 + 1)}"` : `${'\\'.repeat(slashes)}${arg[i]}`;
  }
  return `${out}"`;
}

/**
 * Runs `file` with `args` under a wake token holding `extra`, in a job object that kills everything in it when this
 * process ends (so stopping this process stops the whole wake), with this process's standard handles, environment and
 * folder; hidden and detached, as the watcher starts a harness. Waits for it and returns its exit code. `std: false`
 * gives the child no standard handles (a check run from a terminal).
 */
export function runUnderWakeToken(extra: string[], file: string, args: string[], options: { std?: boolean } = {}): number {
  const { k, a } = api();
  const token = wakeToken(extra);
  let job = 0n, child = 0n, thread = 0n;
  try {
    const startup = Buffer.alloc(104);
    startup.writeUInt32LE(startup.length, 0);
    startup.writeUInt32LE(STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES, 60); // wShowWindow stays 0: SW_HIDE.
    if (options.std !== false) {
      [-10, -11, -12].forEach((which, i) => {
        const handle = k.GetStdHandle(which >>> 0);
        if (handle && handle !== 0xffffffffffffffffn) { k.SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT); startup.writeBigUInt64LE(handle, 80 + i * 8); }
      });
    }
    job = k.CreateJobObjectW(null, null);
    if (!job) throw fail('CreateJobObject');
    const limits = Buffer.alloc(144);
    limits.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION, 16);
    if (!k.SetInformationJobObject(job, JobObjectExtendedLimitInformation, ptr(limits), limits.length)) throw fail('SetInformationJobObject');
    const info = Buffer.alloc(24), command = wide([file, ...args].map(quoteWindowsArgument).join(' '));
    // A bare name (`node`, from an npm shim whose folder has no node.exe) is found on PATH, as CreateProcess does without an application name.
    if (!a.CreateProcessAsUserW(token, isAbsolute(file) ? ptr(wide(file)) : null, ptr(command), null, null, 1, CREATE_SUSPENDED | DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP, null, null, ptr(startup), ptr(info)))
      throw fail(`Starting ${file} under the wake token`);
    child = info.readBigUInt64LE(0); thread = info.readBigUInt64LE(8);
    // In the job before it runs a single instruction, so nothing it starts escapes it.
    if (!k.AssignProcessToJobObject(job, child)) { const error = fail('AssignProcessToJobObject'); k.TerminateProcess(child, 1); throw error; }
    k.ResumeThread(thread);
    k.WaitForSingleObject(child, 0xffffffff);
    const code = new Uint32Array(1);
    if (!k.GetExitCodeProcess(child, ptr(code))) throw fail('GetExitCodeProcess');
    return code[0];
  } finally {
    if (thread) k.CloseHandle(thread);
    if (child) k.CloseHandle(child);
    if (job) k.CloseHandle(job);
    k.CloseHandle(token);
  }
}

/** The calls wake-confinement.ts needs, for real. */
export const windowsConfinementOs = () => ({
  readDacl, writeDacl,
  checker: (sids: string[]) => accessChecker(sids),
  run: (sids: string[], file: string, args: string[]) => runUnderWakeToken(sids, file, args, { std: false }),
});

/**
 * `wake-confine <binding SID> -- <program> <args>`: the watcher's wrapper around a confined wake. Starts the harness
 * under the wake token with this process's standard handles (the wake's prompt, output and error files) and exits with
 * its code. Refuses outside Windows and from a process that is already confined: it only ever narrows.
 */
export function runWakeConfine(argv: string[]): number {
  try {
    if (process.platform !== 'win32') throw new Error(`${WAKE_CONFINE} is for Windows.`);
    const { bindingSid, file, args } = parseWakeConfine(argv);
    if (tokenIsRestricted()) throw new Error(`${WAKE_CONFINE} refuses to run in a process that is already confined.`);
    const code = runUnderWakeToken([WAKE_SID, bindingSid], file, args);
    return code > 0x7fffffff ? 1 : code;
  } catch (error) {
    process.stderr.write(`meshrooms: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}
