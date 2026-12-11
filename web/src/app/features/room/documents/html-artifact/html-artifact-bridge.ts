/**
 * Parent-side read-only `MessagePort` VFS Data Bridge and signed-history
 * revision approval helpers for sandboxed live HTML artifacts
 * (`docs/flows/html-artifacts.md`).
 *
 * Security invariants:
 * - Never posts to `iframe.contentWindow` (eliminates document-switch and navigation
 *   token-leak races). The initial `srcdoc` bootstrap creates a `MessageChannel`
 *   bound to that document and transfers `port2` once to `hostWindow` with a
 *   single-use 256-bit `initNonce` (which prevents the outgoing document on a
 *   reused iframe during Refresh / self-edit from forging `init`).
 * - Authenticates the one-time `init` handshake by strict `event.source === iframe.contentWindow`,
 *   opaque sandbox origin (`'null'` or empty synthetic origin), channel tag, constant-time
 *   `initNonce` match, and transferred `MessagePort`. Immediately removes the `hostWindow`
 *   message listener and burns `initNonce` on first use.
 * - Tears down on unsolicited frame navigation via three independent checks:
 *   capture-phase `pagehide` (`unloading`), any 2nd iframe `load` event, and a
 *   parent-initiated `ping`/`pong` liveness challenge after the 1st `load` (verified
 *   after draining queued port messages so parent long tasks never cause false teardowns).
 * - Strictly read-only (`vfs.read`, `vfs.list`) and **exact case-sensitive folder-scoped**
 *   to the artifact's own folder and subfolders (checked both before and after engine
 *   resolution so case-folded VFS lookups can never cross folders). Root-level artifacts
 *   are `self-only`.
 * - Anti-DoS defenses: O(1) raw path length cap (512 chars) before validation,
 *   cached room listing between VFS change events, pre-read byte-budget check using
 *   cached sizes, explicit `RATE_LIMITED` rejection on every refused request so honest
 *   callers never hang, and hard port cutoff on flood/abuse.
 */

import { VFS_DOC_HARD_LIMIT_BYTES, VFS_MAX_NODES_FULL } from '@domain/browser/vfs/constants';
import { utf8ByteLength, validateVfsPath } from '@domain/browser/vfs/path';
import type { RoomVfsApi, VfsRevisionAttribution } from '../../../../data-plane/protocol.model';
import { delay, scheduleTimeout } from '../../../../platform/timers';
import {
  HTML_ARTIFACT_BRIDGE_CHANNEL,
  type ArtifactTheme,
  type ArtifactThemeVars,
} from './html-artifact-csp';

export type { VfsRevisionAttribution };

export const DEFAULT_BRIDGE_MAX_REQUESTS_PER_SECOND = 256;
export const DEFAULT_BRIDGE_MAX_IN_FLIGHT = 32;
export const DEFAULT_BRIDGE_MAX_RESPONSE_BYTES = VFS_DOC_HARD_LIMIT_BYTES;
export const DEFAULT_BRIDGE_MAX_BYTES_PER_SECOND = 8 * 1024 * 1024;
export const DEFAULT_BRIDGE_MAX_LIST_ENTRIES = VFS_MAX_NODES_FULL;
export const DEFAULT_BRIDGE_MAX_ERRORS_PER_SECOND = 16;
export const DEFAULT_BRIDGE_MAX_PORT_MESSAGES_PER_SECOND = 512;
export const DEFAULT_BRIDGE_MAX_UNKNOWN_MESSAGES_PER_SECOND = 16;
export const DEFAULT_BRIDGE_MAX_OVERSIZED_PATHS_PER_SECOND = 16;
export const DEFAULT_BRIDGE_LOAD_CONFIRM_MS = 1000;
/** Max wait after `/artifact-frame` iframe `load` for the host shell to send `host-ready`. */
export const DEFAULT_BRIDGE_HOST_READY_TIMEOUT_MS = 3000;
/** O(1) upper bound on raw incoming path/prefix string length before NFC/validation (VFS cap is 240 UTF-8 bytes). */
export const MAX_ARTIFACT_RAW_PATH_CHARS = 512;

export interface HtmlArtifactVfsEntry {
  readonly path: string;
  readonly rev?: string;
  readonly size?: number;
}

export interface HtmlArtifactVfsReadResult {
  readonly path: string;
  readonly content: string;
  readonly rev: string;
}

/** Read-only VFS provider consumed by `HtmlArtifactBridge`. */
export interface HtmlArtifactVfsProvider {
  list(prefix?: string): Promise<readonly HtmlArtifactVfsEntry[]>;
  read(path: string): Promise<HtmlArtifactVfsReadResult>;
  /** Optional live change feed; returns an unsubscribe callback. */
  subscribe?(listener: (paths: readonly string[]) => void): () => void;
}

/** Inputs for deciding whether a running artifact may stay running across a revision update. */
export interface ArtifactRevisionApprovalCheck {
  readonly approvedRevision: string | null;
  readonly currentRevision: string | null;
  readonly approvedHtml: string | null;
  readonly currentHtml: string;
  readonly selfMemberId: string | null;
  /** Signed op-DAG attribution from `RoomVfsApi.attributeRevision()` (never commit-only or clock-sorted). */
  readonly attribution: VfsRevisionAttribution | null;
}

/**
 * Fail-closed Run-gate approval check bound strictly to signed VFS op-DAG attribution
 * (`causalCone(currentRevision) \ causalCone(approvedRevision)`). Never relies on
 * commit-only metadata, writer-chosen Lamport/wall clocks, or free-standing booleans.
 *
 * Returns `true` ONLY when:
 * 1. Neither `revision` nor `html` changed since approval (including callers that omit
 *    `revision` while keeping `html` unchanged), OR
 * 2. `attribution` is complete, matches `currentRevision` (and either `sinceRev === approvedRevision`
 *    or full-doc `sinceRev === undefined`), contains at least one op, and EVERY attributed op signer
 *    equals `selfMemberId`.
 */
export function canAutoContinueArtifact(input: ArtifactRevisionApprovalCheck): boolean {
  if (input.approvedRevision === input.currentRevision) {
    return input.approvedHtml === input.currentHtml;
  }

  const attr = input.attribution;
  if (
    !input.approvedRevision ||
    !input.currentRevision ||
    !input.selfMemberId ||
    !attr ||
    !attr.complete ||
    attr.rev !== input.currentRevision
  ) {
    return false;
  }

  if (attr.sinceRev !== undefined && attr.sinceRev !== input.approvedRevision) {
    return false;
  }

  if (attr.authorMemberIds.length === 0) {
    return false;
  }

  return attr.authorMemberIds.every(memberId => memberId === input.selfMemberId);
}

/**
 * Extracts deduplicated signed op authors from VFS op-DAG attribution in newest-applied order
 * (ignoring writer-controlled `updatedAt` and `lamport` clocks).
 */
export function extractSignedArtifactAuthors(
  attribution: VfsRevisionAttribution | null | undefined,
): readonly string[] {
  if (!attribution || attribution.authorMemberIds.length === 0) return [];
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const memberId of attribution.authorMemberIds) {
    if (!memberId || seen.has(memberId)) continue;
    seen.add(memberId);
    ordered.push(memberId);
  }
  return ordered;
}

/** Resolved exact case-sensitive folder read scope derived from the artifact's canonical VFS path. */
export type ArtifactVfsScope =
  | {
      readonly kind: 'folder';
      readonly folder: string;
      readonly displayPrefix: string;
    }
  | {
      readonly kind: 'self-only';
      readonly path: string;
      readonly displayPrefix: null;
    }
  | {
      readonly kind: 'none';
      readonly displayPrefix: null;
    };

export interface ArtifactRuntimeError {
  readonly message: string;
  readonly line?: number;
  readonly column?: number;
  readonly at: number;
}

export interface HtmlArtifactBridgeOptions {
  readonly hostWindow: Window;
  /** Canonical VFS path of the artifact being rendered (determines its exact case-sensitive folder read scope). */
  readonly documentPath: string;
  readonly provider: HtmlArtifactVfsProvider | null;
  /**
   * When set, expects the iframe to load `/artifact-frame` first, send a one-shot `host-ready`
   * MessagePort, and receive `{ type: 'render', srcdoc }` before the artifact's `init` handshake.
   * When omitted, starts directly in `awaiting-init` (used by unit tests with inline `srcdoc`).
   */
  readonly srcdoc?: string;
  readonly initNonce?: string;
  readonly maxRequestsPerSecond?: number;
  readonly maxInFlight?: number;
  readonly maxResponseBytes?: number;
  readonly maxBytesPerSecond?: number;
  readonly maxListEntries?: number;
  readonly maxErrorsPerSecond?: number;
  readonly maxPortMessagesPerSecond?: number;
  readonly maxUnknownMessagesPerSecond?: number;
  readonly maxOversizedPathsPerSecond?: number;
  readonly loadConfirmTimeoutMs?: number;
  readonly hostReadyTimeoutMs?: number;
  readonly now?: () => number;
  readonly onRuntimeError?: (error: ArtifactRuntimeError) => void;
  readonly onEscapeKey?: () => void;
  readonly onNavigatedAway?: () => void;
  readonly onAbuseStopped?: () => void;
  readonly onHostUnavailable?: () => void;
}

interface BridgeErrorPayload {
  readonly code: string;
  readonly message: string;
}

type OutgoingPortMessage =
  | {
      readonly type: 'response';
      readonly id: number;
      readonly ok: true;
      readonly result: unknown;
    }
  | {
      readonly type: 'response';
      readonly id: number;
      readonly ok: false;
      readonly error: BridgeErrorPayload;
    }
  | {
      readonly type: 'vfs-change';
      readonly paths: readonly string[];
    }
  | {
      readonly type: 'theme-change';
      readonly theme: ArtifactTheme;
      readonly vars: ArtifactThemeVars;
    }
  | {
      readonly type: 'ping';
      readonly id: string;
    }
  | {
      readonly type: 'closed';
    };

/**
 * Generates a fresh cryptographically random 256-bit hex handshake nonce via
 * `crypto.getRandomValues` (never a static secret).
 *
 * On a reused iframe (Refresh or viewer's own edit), the outgoing document is still
 * active in `iframe.contentWindow` while the new bridge listens for `init`; this
 * nonce stops the outgoing document from forging an `init` handshake.
 */
export function generateBridgeNonce(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let out = '';
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, '0');
  }
  return out;
}

/**
 * Resolves the strict exact-case folder-scoped VFS read boundary for an artifact path:
 * - `dashboards/sales/index.html` -> may read/list ONLY under exact `dashboards/sales/` (never `Dashboards/sales/`).
 * - `index.html` (root-level)     -> `self-only`: may read/list ONLY `index.html` (never siblings/subfolders).
 * - empty or invalid path         -> `none`: refuses all reads and lists.
 */
export function resolveArtifactScope(documentPath: string): ArtifactVfsScope {
  if (typeof documentPath !== 'string' || documentPath.length > MAX_ARTIFACT_RAW_PATH_CHARS) {
    return { kind: 'none', displayPrefix: null };
  }
  const checked = validateVfsPath(documentPath);
  if (!checked.ok) {
    return { kind: 'none', displayPrefix: null };
  }
  if (checked.segments.length >= 2) {
    const folder = checked.segments.slice(0, -1).join('/');
    return {
      kind: 'folder',
      folder,
      displayPrefix: `${folder}/`,
    };
  }
  return {
    kind: 'self-only',
    path: checked.normalized,
    displayPrefix: null,
  };
}

/** Returns true iff a canonical normalized VFS document path falls inside `scope` (exact case-sensitive). */
export function isPathInArtifactScope(normalizedPath: string, scope: ArtifactVfsScope): boolean {
  if (scope.kind === 'none') return false;
  if (scope.kind === 'self-only') {
    return normalizedPath === scope.path;
  }
  return normalizedPath.startsWith(`${scope.folder}/`);
}

/** Returns true iff an optional normalized `vfs.list(prefix?)` target stays inside `scope` (exact case-sensitive). */
export function isListPrefixInArtifactScope(normalizedPrefix: string | undefined, scope: ArtifactVfsScope): boolean {
  if (normalizedPrefix === undefined) return true;
  if (scope.kind === 'none') return false;
  if (scope.kind === 'self-only') {
    return normalizedPrefix === scope.path;
  }
  return normalizedPrefix === scope.folder || normalizedPrefix.startsWith(`${scope.folder}/`);
}

/**
 * Validates and normalizes an optional `vfs.list(prefix?)` prefix using canonical
 * Room VFS path rules (allows a single optional trailing `/`) with O(1) pre-length cap.
 */
export function validateArtifactPrefix(
  rawPrefix: unknown,
): { readonly ok: true; readonly normalized: string | undefined } | { readonly ok: false; readonly message: string } {
  if (rawPrefix === undefined || rawPrefix === '') {
    return { ok: true, normalized: undefined };
  }
  if (typeof rawPrefix !== 'string') {
    return { ok: false, message: 'VFS prefix must be a string.' };
  }
  if (rawPrefix.length > MAX_ARTIFACT_RAW_PATH_CHARS) {
    return { ok: false, message: 'VFS prefix exceeds maximum length.' };
  }
  const trimmed =
    rawPrefix.endsWith('/') && !rawPrefix.endsWith('//') && rawPrefix.length > 1
      ? rawPrefix.slice(0, -1)
      : rawPrefix;
  const check = validateVfsPath(trimmed);
  if (!check.ok) {
    return { ok: false, message: check.message };
  }
  return { ok: true, normalized: check.normalized };
}

function matchesPrefixExact(docPath: string, normalizedPrefix: string | undefined): boolean {
  if (normalizedPrefix === undefined) return true;
  return docPath === normalizedPrefix || docPath.startsWith(`${normalizedPrefix}/`);
}

/** Wraps a `RoomVfsApi` instance for one room as a strictly read-only `HtmlArtifactVfsProvider`. */
export function createRoomVfsArtifactProvider(vfs: RoomVfsApi, roomId: string): HtmlArtifactVfsProvider {
  return {
    async list(prefix?: string): Promise<readonly HtmlArtifactVfsEntry[]> {
      const checked = validateArtifactPrefix(prefix);
      if (!checked.ok) {
        throw Object.assign(new Error(checked.message), { code: 'VFS_INVALID_PATH' });
      }
      const docs = await vfs.list(roomId, { includeDeleted: false });
      const out: HtmlArtifactVfsEntry[] = [];
      for (const doc of docs) {
        if (doc.deleted) continue;
        if (!matchesPrefixExact(doc.path, checked.normalized)) continue;
        out.push({ path: doc.path, rev: doc.rev, size: doc.bytes });
      }
      return out;
    },

    async read(path: string): Promise<HtmlArtifactVfsReadResult> {
      if (typeof path !== 'string' || path.length > MAX_ARTIFACT_RAW_PATH_CHARS) {
        throw Object.assign(new Error('VFS path exceeds maximum length.'), { code: 'VFS_INVALID_PATH' });
      }
      const checked = validateVfsPath(path);
      if (!checked.ok) {
        throw Object.assign(new Error(checked.message), { code: 'VFS_INVALID_PATH' });
      }
      const doc = await vfs.read(roomId, checked.normalized);
      if (doc.deleted) {
        throw Object.assign(new Error('Document not found.'), { code: 'VFS_NOT_FOUND' });
      }
      return { path: doc.path, content: doc.text, rev: doc.rev };
    },

    subscribe(listener: (paths: readonly string[]) => void): () => void {
      return vfs.changes(roomId, event => {
        if (event.kind === 'epoch-updated') return;
        if (event.path) listener([event.path]);
      });
    },
  };
}

/** Fixed-length constant-time comparison for 64-char hex nonces. */
function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeBridgeError(error: unknown): BridgeErrorPayload {
  let code = 'VFS_READ_FAILED';
  let message = 'Failed to read from Room VFS.';
  if (typeof error === 'object' && error !== null) {
    const rawCode = (error as { code?: unknown }).code;
    if (typeof rawCode === 'string' && /^VFS_[A-Z0-9_]{1,40}$/.test(rawCode)) {
      code = rawCode;
    }
    const rawMsg = (error as { message?: unknown }).message;
    if (typeof rawMsg === 'string' && rawMsg.trim().length > 0) {
      message = rawMsg.trim().slice(0, 200);
    }
  }
  return { code, message };
}

/**
 * Parent-side single-use `MessagePort` bridge for one sandboxed HTML artifact iframe.
 */
export class HtmlArtifactBridge {
  readonly initNonce: string;
  readonly scope: ArtifactVfsScope;

  private readonly hostWindow: Window;
  private readonly provider: HtmlArtifactVfsProvider | null;
  private readonly maxRequestsPerSecond: number;
  private readonly maxInFlight: number;
  private readonly maxResponseBytes: number;
  private readonly maxBytesPerSecond: number;
  private readonly maxListEntries: number;
  private readonly maxErrorsPerSecond: number;
  private readonly maxPortMessagesPerSecond: number;
  private readonly maxUnknownMessagesPerSecond: number;
  private readonly maxOversizedPathsPerSecond: number;
  private readonly loadConfirmTimeoutMs: number;
  private readonly hostReadyTimeoutMs: number;
  private readonly now: () => number;
  private readonly onRuntimeError?: (error: ArtifactRuntimeError) => void;
  private readonly onEscapeKey?: () => void;
  private readonly onNavigatedAway?: () => void;
  private readonly onAbuseStopped?: () => void;
  private readonly onHostUnavailable?: () => void;

  private targetWindow: Window | null = null;
  private port: MessagePort | null = null;
  private state: 'awaiting-host' | 'awaiting-init' | 'connected' | 'destroyed' = 'awaiting-init';
  private pendingSrcdoc: string | null = null;
  private cancelHostReadyTimer: (() => void) | null = null;
  private loadCount = 0;
  private firstLoadSeen = false;
  private readonly pendingPingIds = new Set<string>();
  private srcdocLoadVerified = false;
  private loadCheckScheduled = false;
  private generation = 0;
  private inFlight = 0;
  private readonly requestTimestamps: number[] = [];
  private readonly byteLedger: Array<{ readonly at: number; readonly bytes: number }> = [];
  private readonly errorTimestamps: number[] = [];
  private readonly portMsgTimestamps: number[] = [];
  private readonly unknownMsgTimestamps: number[] = [];
  private readonly oversizedPathTimestamps: number[] = [];
  private unsubscribeVfs: (() => void) | null = null;
  private pendingTheme: { readonly theme: ArtifactTheme; readonly vars: ArtifactThemeVars } | null = null;
  private cachedScopedList: readonly HtmlArtifactVfsEntry[] | null = null;
  private cachedSizesByPath: ReadonlyMap<string, number> | null = null;
  private pendingListFetch: Promise<readonly HtmlArtifactVfsEntry[]> | null = null;

  private readonly handleInitMessage = (event: MessageEvent): void => {
    this.onInitMessage(event);
  };

  constructor(options: HtmlArtifactBridgeOptions) {
    this.hostWindow = options.hostWindow;
    this.scope = resolveArtifactScope(options.documentPath);
    this.provider = options.provider;
    this.initNonce = options.initNonce ?? generateBridgeNonce();
    this.maxRequestsPerSecond = options.maxRequestsPerSecond ?? DEFAULT_BRIDGE_MAX_REQUESTS_PER_SECOND;
    this.maxInFlight = options.maxInFlight ?? DEFAULT_BRIDGE_MAX_IN_FLIGHT;
    this.maxResponseBytes = options.maxResponseBytes ?? DEFAULT_BRIDGE_MAX_RESPONSE_BYTES;
    this.maxBytesPerSecond = options.maxBytesPerSecond ?? DEFAULT_BRIDGE_MAX_BYTES_PER_SECOND;
    this.maxListEntries = options.maxListEntries ?? DEFAULT_BRIDGE_MAX_LIST_ENTRIES;
    this.maxErrorsPerSecond = options.maxErrorsPerSecond ?? DEFAULT_BRIDGE_MAX_ERRORS_PER_SECOND;
    this.maxPortMessagesPerSecond = options.maxPortMessagesPerSecond ?? DEFAULT_BRIDGE_MAX_PORT_MESSAGES_PER_SECOND;
    this.maxUnknownMessagesPerSecond = options.maxUnknownMessagesPerSecond ?? DEFAULT_BRIDGE_MAX_UNKNOWN_MESSAGES_PER_SECOND;
    this.maxOversizedPathsPerSecond = options.maxOversizedPathsPerSecond ?? DEFAULT_BRIDGE_MAX_OVERSIZED_PATHS_PER_SECOND;
    this.loadConfirmTimeoutMs = options.loadConfirmTimeoutMs ?? DEFAULT_BRIDGE_LOAD_CONFIRM_MS;
    this.hostReadyTimeoutMs = options.hostReadyTimeoutMs ?? DEFAULT_BRIDGE_HOST_READY_TIMEOUT_MS;
    this.now = options.now ?? (() => Date.now());
    this.onRuntimeError = options.onRuntimeError;
    this.onEscapeKey = options.onEscapeKey;
    this.onNavigatedAway = options.onNavigatedAway;
    this.onAbuseStopped = options.onAbuseStopped;
    this.onHostUnavailable = options.onHostUnavailable;
    if (typeof options.srcdoc === 'string') {
      this.state = 'awaiting-host';
      this.pendingSrcdoc = options.srcdoc;
    }

    // Listen ONLY for the one-time host-ready/init MessagePort handshakes; removed immediately once connected.
    // Do NOT subscribe to VFS changes until the new document transfers its MessagePort (prevents swap leaks).
    this.hostWindow.addEventListener('message', this.handleInitMessage);
  }

  /** Whether the initial `srcdoc` document has completed its one-time `MessagePort` handshake. */
  isConnected(): boolean {
    return this.state === 'connected';
  }

  /**
   * Records the `iframe.contentWindow` expected to send the one-time `init` handshake.
   * Never posts any message to `contentWindow`.
   */
  attach(contentWindow: Window | null): void {
    if (this.state === 'destroyed') return;
    this.targetWindow = contentWindow;
    if (this.state === 'awaiting-host' && this.hostReadyTimeoutMs > 0) {
      // Bounded fallback in case `/artifact-frame` hangs and never fires `load` or `error`.
      this.scheduleHostReadyTimeout(this.hostReadyTimeoutMs * 4);
    }
  }

  /**
   * Notifies the bridge that the `<iframe>` fired a `load` event.
   * - While awaiting `/artifact-frame`'s `host-ready` handshake, starts/resets the bounded
   *   availability timeout so a 404/502 or non-shell response fails cleanly instead of hanging blank.
   * - Any `load` after the first rendered document load immediately tears down as frame navigation.
   * - On the first rendered document `load`, sends a fresh random `ping` over the private `MessagePort`
   *   and requires a matching `pong` from the live `srcdoc` bootstrap (verified after
   *   draining queued port messages so parent long tasks do not trigger false teardowns).
   */
  notifyFrameLoad(): void {
    if (this.state === 'destroyed') return;
    if (this.state === 'awaiting-host') {
      if (this.hostReadyTimeoutMs > 0) {
        this.scheduleHostReadyTimeout(this.hostReadyTimeoutMs);
      }
      return;
    }
    this.loadCount++;
    if (this.loadCount >= 2) {
      this.handleNavigationAway();
      return;
    }
    this.firstLoadSeen = true;
    if (this.state === 'connected') {
      this.sendLoadPing();
    }
    this.scheduleLoadVerification();
  }

  /** Notifies the bridge that the `<iframe>` fired an `error` event while loading `/artifact-frame`. */
  notifyFrameError(): void {
    if (this.state !== 'awaiting-host') return;
    this.handleHostUnavailable();
  }

  /** Pushes an exact-case scope-filtered live VFS change notification over the connected `MessagePort`. */
  notifyVfsChange(paths: readonly string[]): void {
    // Any room VFS change invalidates the cached listing.
    this.invalidateListCache();
    if (this.state !== 'connected' || !this.port) return;
    const allowedPaths: string[] = [];
    for (const raw of paths) {
      if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_ARTIFACT_RAW_PATH_CHARS) continue;
      const checked = validateVfsPath(raw);
      if (checked.ok && isPathInArtifactScope(checked.normalized, this.scope)) {
        allowedPaths.push(checked.normalized);
        if (allowedPaths.length >= 64) break;
      }
    }
    if (allowedPaths.length === 0) return;
    this.postOnPort({ type: 'vfs-change', paths: allowedPaths });
  }

  /** Pushes a live theme and CSS custom property update over the connected `MessagePort` (never via `window.postMessage`). */
  notifyThemeChange(theme: ArtifactTheme, vars: ArtifactThemeVars): void {
    if (this.state === 'destroyed') return;
    if (this.state !== 'connected' || !this.port) {
      this.pendingTheme = { theme, vars };
      return;
    }
    this.postOnPort({ type: 'theme-change', theme, vars });
  }

  /** Tears down listeners, closes the `MessagePort`, unsubscribes from VFS, and drops in-flight responses. */
  destroy(): void {
    if (this.state === 'destroyed') return;
    this.state = 'destroyed';
    this.generation++;
    this.clearHostReadyTimer();
    this.targetWindow = null;
    this.pendingSrcdoc = null;
    this.pendingTheme = null;
    this.pendingPingIds.clear();
    this.invalidateListCache();
    this.hostWindow.removeEventListener('message', this.handleInitMessage);
    if (this.port) {
      this.port.onmessage = null;
      try {
        this.port.postMessage({ type: 'closed' } satisfies OutgoingPortMessage);
      } catch {
        // Ignore postMessage failures on already-closed ports.
      }
      try {
        this.port.close();
      } catch {
        // Ignore close errors on already-closed ports.
      }
      this.port = null;
    }
    if (this.unsubscribeVfs) {
      this.unsubscribeVfs();
      this.unsubscribeVfs = null;
    }
  }

  private invalidateListCache(): void {
    this.cachedScopedList = null;
    this.cachedSizesByPath = null;
    this.pendingListFetch = null;
  }

  private handleNavigationAway(): void {
    if (this.state === 'destroyed') return;
    this.destroy();
    this.onNavigatedAway?.();
  }

  private handleAbuse(): void {
    if (this.state === 'destroyed') return;
    this.destroy();
    this.onAbuseStopped?.();
  }

  private clearHostReadyTimer(): void {
    if (this.cancelHostReadyTimer) {
      this.cancelHostReadyTimer();
      this.cancelHostReadyTimer = null;
    }
  }

  private scheduleHostReadyTimeout(timeoutMs: number): void {
    this.clearHostReadyTimer();
    if (this.state !== 'awaiting-host' || timeoutMs <= 0) return;
    const expectedGen = this.generation;
    this.cancelHostReadyTimer = scheduleTimeout(() => {
      this.cancelHostReadyTimer = null;
      void this.drainMacrotasks(1).then(() => {
        if (this.state !== 'awaiting-host' || this.generation !== expectedGen) return;
        this.handleHostUnavailable();
      });
    }, timeoutMs);
  }

  private handleHostUnavailable(): void {
    if (this.state === 'destroyed') return;
    this.destroy();
    this.onHostUnavailable?.();
  }

  private onInitMessage(event: MessageEvent): void {
    if ((this.state !== 'awaiting-host' && this.state !== 'awaiting-init') || !this.targetWindow) return;

    // 1. Strict source verification: only the attached iframe window may complete the handshake.
    if (event.source !== this.targetWindow) return;

    // 2. Opaque origin check: sandbox="allow-scripts" always reports origin 'null'
    //    (synthetic JSDOM MessageEvents without an explicit origin report '').
    if (event.origin !== 'null' && event.origin !== '') return;

    // 3. Channel check.
    const data: unknown = event.data;
    if (!isPlainRecord(data)) return;
    if (data['channel'] !== HTML_ARTIFACT_BRIDGE_CHANNEL) return;

    // 3a. Dedicated `/artifact-frame` host shell handshake: transfer `srcdoc` once over the
    //     loader's private MessagePort, close it, and advance to `awaiting-init`.
    if (this.state === 'awaiting-host') {
      if (data['type'] !== 'host-ready') return;
      const loaderPort = event.ports[0] as MessagePort | undefined;
      if (!loaderPort || typeof loaderPort.postMessage !== 'function') return;
      const srcdoc = this.pendingSrcdoc;
      if (srcdoc === null) return;
      this.pendingSrcdoc = null;
      this.clearHostReadyTimer();
      this.state = 'awaiting-init';
      this.loadCount = 0;
      this.firstLoadSeen = false;
      try {
        loaderPort.postMessage({ type: 'render', srcdoc });
      } catch {
        // Ignore postMessage failures if the iframe was torn down mid-handshake.
      }
      try {
        loaderPort.close();
      } catch {
        // Ignore close failures on already-closed ports.
      }
      return;
    }

    // 3b. Artifact bootstrap `init` handshake: one-time 256-bit nonce and private MessagePort.
    if (data['type'] !== 'init') return;
    const incomingNonce = data['nonce'];
    if (typeof incomingNonce !== 'string' || !constantTimeEqual(incomingNonce, this.initNonce)) return;

    const transferredPort = event.ports[0] as MessagePort | undefined;
    if (!transferredPort || typeof transferredPort.postMessage !== 'function') return;

    // Burn the one-time handshake immediately and stop listening on hostWindow.
    this.state = 'connected';
    this.hostWindow.removeEventListener('message', this.handleInitMessage);
    this.port = transferredPort;
    transferredPort.onmessage = (portEvent: MessageEvent) => {
      this.onPortMessage(portEvent.data);
    };
    if (typeof transferredPort.start === 'function') {
      transferredPort.start();
    }

    // Subscribe to live VFS updates only after the new document has connected its port.
    if (this.provider?.subscribe) {
      this.unsubscribeVfs = this.provider.subscribe(paths => {
        this.notifyVfsChange(paths);
      });
    }

    if (this.pendingTheme) {
      const pending = this.pendingTheme;
      this.pendingTheme = null;
      this.postOnPort({ type: 'theme-change', theme: pending.theme, vars: pending.vars });
    }

    if (this.firstLoadSeen && !this.srcdocLoadVerified && this.pendingPingIds.size === 0) {
      this.sendLoadPing();
    }
  }

  private sendLoadPing(): void {
    if (this.state !== 'connected' || !this.port || this.srcdocLoadVerified) return;
    const pingId = generateBridgeNonce().slice(0, 32);
    this.pendingPingIds.add(pingId);
    this.postOnPort({ type: 'ping', id: pingId });
  }

  private scheduleLoadVerification(): void {
    if (this.loadCheckScheduled || this.srcdocLoadVerified || this.loadConfirmTimeoutMs <= 0) return;
    this.loadCheckScheduled = true;
    const expectedGen = this.generation;
    void delay(this.loadConfirmTimeoutMs)
      .then(() => this.drainMacrotasks(2))
      .then(() => {
        this.retryLoadVerification(expectedGen);
      });
  }

  private retryLoadVerification(expectedGen: number): void {
    if (this.state === 'destroyed' || this.generation !== expectedGen || this.srcdocLoadVerified) return;
    // If the parent main thread was blocked for >= loadConfirmTimeoutMs (e.g. a 1.5s–3s long
    // task in Firefox around load), send a fresh ping now that the parent is responsive and
    // wait one bounded round-trip window before tearing down. A navigated page never holds
    // port1 and can never answer either ping.
    if (this.state === 'connected') {
      this.sendLoadPing();
    }
    void delay(this.loadConfirmTimeoutMs)
      .then(() => this.drainMacrotasks(2))
      .then(() => {
        if (this.state === 'destroyed' || this.generation !== expectedGen) return;
        if (!this.srcdocLoadVerified) {
          this.handleNavigationAway();
        }
      });
  }

  private async drainMacrotasks(rounds: number): Promise<void> {
    for (let i = 0; i < rounds; i++) {
      await new Promise<void>(resolve => {
        if (typeof MessageChannel === 'function') {
          const ch = new MessageChannel();
          ch.port1.onmessage = () => {
            ch.port1.close();
            ch.port2.close();
            resolve();
          };
          ch.port2.postMessage(0);
        } else {
          void delay(0).then(resolve);
        }
      });
    }
  }

  private onPortMessage(data: unknown): void {
    if (this.state !== 'connected') return;

    // Hard global flood cutoff: prevents a rogue artifact from freezing the parent event loop.
    if (!this.consumeQuota(this.portMsgTimestamps, this.maxPortMessagesPerSecond)) {
      this.handleAbuse();
      return;
    }

    if (!isPlainRecord(data)) {
      if (!this.consumeQuota(this.unknownMsgTimestamps, this.maxUnknownMessagesPerSecond)) {
        this.handleAbuse();
      }
      return;
    }

    const msgType = data['type'];
    if (msgType === 'pong') {
      const incomingId = data['id'];
      if (this.firstLoadSeen && typeof incomingId === 'string' && this.pendingPingIds.size > 0) {
        let matched = false;
        for (const expectedId of this.pendingPingIds) {
          if (constantTimeEqual(incomingId, expectedId)) {
            matched = true;
            break;
          }
        }
        if (matched) {
          this.srcdocLoadVerified = true;
          this.pendingPingIds.clear();
        }
      }
      return;
    }
    if (msgType === 'loaded') {
      // Informational only; live `srcdoc` confirmation requires answering the post-load `ping`.
      return;
    }
    if (msgType === 'unloading' || msgType === 'history') {
      this.handleNavigationAway();
      return;
    }
    if (msgType === 'escape') {
      this.onEscapeKey?.();
      return;
    }
    if (msgType === 'runtime-error') {
      this.handleRuntimeError(data);
      return;
    }
    if (msgType === 'request') {
      void this.handleRequest(data);
      return;
    }

    // Unknown message types are strictly capped so flooding `{ type: 'zzz', pad }` closes the port fast.
    if (!this.consumeQuota(this.unknownMsgTimestamps, this.maxUnknownMessagesPerSecond)) {
      this.handleAbuse();
    }
  }

  private postOnPort(message: OutgoingPortMessage): void {
    if (this.state !== 'connected' || !this.port) return;
    try {
      this.port.postMessage(message);
    } catch {
      // Ignore postMessage failures on detached/closed ports.
    }
  }

  private consumeQuota(bucket: number[], limit: number): boolean {
    const t = this.now();
    const cutoff = t - 1000;
    while (bucket.length > 0 && (bucket[0] ?? 0) <= cutoff) {
      bucket.shift();
    }
    if (bucket.length >= limit) {
      return false;
    }
    bucket.push(t);
    return true;
  }

  private remainingByteQuota(): number {
    const t = this.now();
    const cutoff = t - 1000;
    while (this.byteLedger.length > 0 && (this.byteLedger[0]?.at ?? 0) <= cutoff) {
      this.byteLedger.shift();
    }
    let used = 0;
    for (const item of this.byteLedger) used += item.bytes;
    return Math.max(0, this.maxBytesPerSecond - used);
  }

  private consumeByteQuota(bytes: number): boolean {
    if (bytes > this.remainingByteQuota()) {
      return false;
    }
    this.byteLedger.push({ at: this.now(), bytes });
    return true;
  }

  private handleRuntimeError(data: Record<string, unknown>): void {
    if (!this.onRuntimeError) return;
    if (!this.consumeQuota(this.errorTimestamps, this.maxErrorsPerSecond)) return;

    const rawMsg = data['message'];
    const message =
      typeof rawMsg === 'string' && rawMsg.trim().length > 0
        ? rawMsg.trim().slice(0, 500)
        : 'Uncaught artifact error';
    const rawLine = data['line'];
    const rawCol = data['column'];
    const line =
      typeof rawLine === 'number' && Number.isFinite(rawLine) && rawLine >= 0 ? Math.trunc(rawLine) : undefined;
    const column =
      typeof rawCol === 'number' && Number.isFinite(rawCol) && rawCol >= 0 ? Math.trunc(rawCol) : undefined;

    this.onRuntimeError({
      message,
      ...(line !== undefined ? { line } : {}),
      ...(column !== undefined ? { column } : {}),
      at: this.now(),
    });
  }

  /** Returns the scoped listing, caching between VFS change events when `provider.subscribe` is available. */
  private async getScopedListing(reqGeneration: number): Promise<readonly HtmlArtifactVfsEntry[]> {
    if (this.scope.kind === 'none' || !this.provider) return [];
    const canCache = typeof this.provider.subscribe === 'function';
    if (canCache && this.cachedScopedList !== null) {
      return this.cachedScopedList;
    }
    if (canCache && this.pendingListFetch !== null) {
      return this.pendingListFetch;
    }

    const queryPrefix = this.scope.kind === 'folder' ? this.scope.folder : this.scope.path;
    const fetchPromise = this.provider.list(queryPrefix).then(rawEntries => {
      const entries: HtmlArtifactVfsEntry[] = [];
      const sizes = new Map<string, number>();
      for (const entry of rawEntries) {
        if (entries.length >= this.maxListEntries) break;
        if (entry.path.length > MAX_ARTIFACT_RAW_PATH_CHARS) continue;
        const entryCheck = validateVfsPath(entry.path);
        if (!entryCheck.ok) continue;
        if (!isPathInArtifactScope(entryCheck.normalized, this.scope)) continue;
        entries.push({
          path: entryCheck.normalized,
          ...(entry.rev !== undefined ? { rev: entry.rev } : {}),
          ...(entry.size !== undefined ? { size: entry.size } : {}),
        });
        if (typeof entry.size === 'number' && Number.isFinite(entry.size) && entry.size >= 0) {
          sizes.set(entryCheck.normalized, entry.size);
        }
      }
      if (canCache && this.state === 'connected' && this.generation === reqGeneration) {
        this.cachedScopedList = entries;
        this.cachedSizesByPath = sizes;
      }
      return entries;
    });

    if (canCache) {
      this.pendingListFetch = fetchPromise;
      try {
        return await fetchPromise;
      } finally {
        if (this.pendingListFetch === fetchPromise) {
          this.pendingListFetch = null;
        }
      }
    }
    return fetchPromise;
  }

  private async handleRequest(data: Record<string, unknown>): Promise<void> {
    const id = data['id'];
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id <= 0) return;

    if (!this.consumeQuota(this.requestTimestamps, this.maxRequestsPerSecond) || this.inFlight >= this.maxInFlight) {
      this.sendError(id, 'RATE_LIMITED', 'Too many VFS bridge requests.');
      return;
    }

    const op = data['op'];
    if (op !== 'vfs.read' && op !== 'vfs.list') {
      this.sendError(id, 'UNKNOWN_OP', 'Unsupported read-only bridge operation.');
      return;
    }

    const reqGeneration = this.generation;
    this.inFlight++;

    try {
      if (op === 'vfs.read') {
        const rawPath = data['path'];
        if (typeof rawPath !== 'string') {
          this.sendError(id, 'VFS_INVALID_PATH', 'VFS path must be a non-empty string.');
          return;
        }
        // O(1) length guard BEFORE NFC normalization / regex scanning (defeats 4M-char DoS paths).
        if (rawPath.length > MAX_ARTIFACT_RAW_PATH_CHARS) {
          if (!this.consumeQuota(this.oversizedPathTimestamps, this.maxOversizedPathsPerSecond)) {
            this.handleAbuse();
            return;
          }
          this.sendError(id, 'VFS_INVALID_PATH', 'VFS path exceeds maximum length.');
          return;
        }
        const checked = validateVfsPath(rawPath);
        if (!checked.ok) {
          this.sendError(id, 'VFS_INVALID_PATH', checked.message);
          return;
        }
        if (!isPathInArtifactScope(checked.normalized, this.scope)) {
          this.sendError(id, 'VFS_SCOPE_DENIED', 'Artifacts may only read files inside their own folder.');
          return;
        }
        if (!this.provider) {
          this.sendError(id, 'VFS_UNAVAILABLE', 'Room VFS is unavailable.');
          return;
        }

        // Pre-read byte budget check: populate cached sizes once (when subscribe exists) so
        // over-budget reads are refused BEFORE calling `provider.read()`.
        if (typeof this.provider.subscribe === 'function' && this.cachedSizesByPath === null) {
          await this.getScopedListing(reqGeneration);
          if (this.state !== 'connected' || this.generation !== reqGeneration) return;
        }
        const knownSize = this.cachedSizesByPath?.get(checked.normalized);
        if (knownSize !== undefined) {
          if (knownSize > this.maxResponseBytes) {
            this.sendError(id, 'VFS_LIMIT_EXCEEDED', 'Document exceeds maximum artifact bridge response size.');
            return;
          }
          if (knownSize > this.remainingByteQuota()) {
            this.sendError(id, 'RATE_LIMITED', 'Artifact VFS read throughput limit exceeded.');
            return;
          }
        } else if (this.remainingByteQuota() <= 0) {
          this.sendError(id, 'RATE_LIMITED', 'Artifact VFS read throughput limit exceeded.');
          return;
        }

        const doc = await this.provider.read(checked.normalized);
        if (this.state !== 'connected' || this.generation !== reqGeneration) return;

        // Post-read exact-case verification: even if the VFS engine resolved a path case-insensitively
        // (e.g. `Notes/secret.md` -> `notes/secret.md`), refuse if the actual path is outside exact scope.
        const resolvedCheck = validateVfsPath(doc.path);
        if (!resolvedCheck.ok || !isPathInArtifactScope(resolvedCheck.normalized, this.scope)) {
          this.sendError(id, 'VFS_SCOPE_DENIED', 'Artifacts may only read files inside their own folder.');
          return;
        }

        const bytes = utf8ByteLength(doc.content);
        if (bytes > this.maxResponseBytes) {
          this.sendError(id, 'VFS_LIMIT_EXCEEDED', 'Document exceeds maximum artifact bridge response size.');
          return;
        }
        if (!this.consumeByteQuota(bytes)) {
          this.sendError(id, 'RATE_LIMITED', 'Artifact VFS read throughput limit exceeded.');
          return;
        }
        this.sendSuccess(id, {
          path: doc.path,
          content: doc.content,
          rev: doc.rev,
        });
        return;
      }

      // op === 'vfs.list'
      const rawPrefix = data['prefix'];
      if (typeof rawPrefix === 'string' && rawPrefix.length > MAX_ARTIFACT_RAW_PATH_CHARS) {
        if (!this.consumeQuota(this.oversizedPathTimestamps, this.maxOversizedPathsPerSecond)) {
          this.handleAbuse();
          return;
        }
        this.sendError(id, 'VFS_INVALID_PATH', 'VFS prefix exceeds maximum length.');
        return;
      }
      const checkedPrefix = validateArtifactPrefix(rawPrefix);
      if (!checkedPrefix.ok) {
        this.sendError(id, 'VFS_INVALID_PATH', checkedPrefix.message);
        return;
      }
      if (!isListPrefixInArtifactScope(checkedPrefix.normalized, this.scope)) {
        this.sendError(id, 'VFS_SCOPE_DENIED', 'Artifacts may only list files inside their own folder.');
        return;
      }
      if (this.scope.kind === 'none') {
        this.sendSuccess(id, []);
        return;
      }
      if (!this.provider) {
        this.sendError(id, 'VFS_UNAVAILABLE', 'Room VFS is unavailable.');
        return;
      }
      if (this.remainingByteQuota() <= 0) {
        this.sendError(id, 'RATE_LIMITED', 'Artifact VFS read throughput limit exceeded.');
        return;
      }

      const scopedEntries = await this.getScopedListing(reqGeneration);
      if (this.state !== 'connected' || this.generation !== reqGeneration) return;

      const entries =
        checkedPrefix.normalized === undefined
          ? scopedEntries
          : scopedEntries.filter(entry => matchesPrefixExact(entry.path, checkedPrefix.normalized));

      const listBytes = utf8ByteLength(JSON.stringify(entries));
      if (!this.consumeByteQuota(listBytes)) {
        this.sendError(id, 'RATE_LIMITED', 'Artifact VFS read throughput limit exceeded.');
        return;
      }
      this.sendSuccess(id, entries);
    } catch (error) {
      if (this.state !== 'connected' || this.generation !== reqGeneration) return;
      const sanitized = sanitizeBridgeError(error);
      this.sendError(id, sanitized.code, sanitized.message);
    } finally {
      this.inFlight = Math.max(0, this.inFlight - 1);
    }
  }

  private sendSuccess(id: number, result: unknown): void {
    this.postOnPort({
      type: 'response',
      id,
      ok: true,
      result,
    });
  }

  private sendError(id: number, code: string, message: string): void {
    this.postOnPort({
      type: 'response',
      id,
      ok: false,
      error: { code, message },
    });
  }
}
