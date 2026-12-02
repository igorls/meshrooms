/**
 * Pure, zero-secret diagnostic bundle builder and plain-text formatter (PB-14).
 *
 * Uses a strict allowlist for every field and value: room IDs (which act as
 * join-link capabilities), secrets, tokens, invite codes, keys, emails, and
 * message bodies are never emitted.
 */

import { errorCodeOf, isDomainErrorCode } from './errors';

export const DIAGNOSTICS_SCHEMA_VERSION = 1 as const;
export const MAX_DIAGNOSTIC_ERRORS = 20;
const HARD_MAX_DIAGNOSTIC_ERRORS = 50;
const MAX_VERSION_LENGTH = 40;
const MAX_EPOCH_MS = 8.64e15;
export const REDACTED = '[redacted]';

export const DIAGNOSTIC_CONNECTION_ROUTES = ['direct', 'turn', 'relay', 'offline'] as const;
export type DiagnosticConnectionRoute = (typeof DIAGNOSTIC_CONNECTION_ROUTES)[number];

const CONNECTION_ROUTE_SET = new Set<string>(DIAGNOSTIC_CONNECTION_ROUTES);

const EXTRA_ALLOWED_ERROR_CODES = new Set<string>([
  'unknown-error',
  'other-error',
  'network-error',
  'timeout',
  'aborted',
  'offline',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'ENOTFOUND',
]);

const HTTP_STATUS_ERROR_CODE_RE = /^http-[1-5]\d{2}$/;
// Build metadata is capped at 7–12 lowercase hex chars (short git SHA) so a 16-hex companion join code cannot fit.
const STRICT_VERSION_RE =
  /^\d{1,4}\.\d{1,4}\.\d{1,4}(?:-(?:alpha|beta|rc)\.\d{1,4})?(?:\+[0-9a-f]{7,12})?$/;

export interface DiagnosticErrorEntry {
  readonly code: string;
  readonly at: string;
}

export type DiagnosticErrorInput =
  | DiagnosticErrorEntry
  | {
      readonly code?: unknown;
      readonly at?: number | string | Date | null;
      readonly error?: unknown;
      readonly [extra: string]: unknown;
    }
  | Error
  | null
  | undefined;

export interface DiagnosticsInput {
  /** App or UI build version (strict semver with optional alpha/beta/rc prerelease and 7–12 hex commit metadata). */
  readonly appVersion?: unknown;
  /** Local bridge version when running against a local daemon; omit or null when remote. */
  readonly bridgeVersion?: unknown;
  /** Active connection route ('direct' | 'turn' | 'relay' | 'offline'). */
  readonly connectionRoute?: unknown;
  /** Alias for `connectionRoute`. */
  readonly route?: unknown;
  /** Optional peer path map (e.g. from `RoomSession.paths()`) used when route is not explicitly provided. */
  readonly peerPaths?: Readonly<Record<string, unknown>> | null;
  /** Number of currently connected peers. */
  readonly peerCount?: unknown;
  /** Total number of members in the room. */
  readonly memberCount?: unknown;
  /** Whether VFS is enabled for this room/session. */
  readonly vfsEnabled?: unknown;
  /** Recent errors; only allowlisted error codes and valid ISO timestamps are retained. */
  readonly recentErrors?: readonly DiagnosticErrorInput[] | null;
  /** Maximum recent errors to keep (default 20, clamped to 0..50). */
  readonly maxErrors?: number;
  /** Reference timestamp for `generatedAt` (defaults to `Date.now()`). */
  readonly now?: number | string | Date;
  /** Extra properties (including `roomId`, tokens, etc.) are accepted for ergonomics and always dropped. */
  readonly [extra: string]: unknown;
}

export interface DiagnosticBundle {
  readonly schemaVersion: typeof DIAGNOSTICS_SCHEMA_VERSION;
  readonly generatedAt: string;
  readonly appVersion: string;
  readonly bridgeVersion: string | null;
  readonly connectionRoute: DiagnosticConnectionRoute;
  readonly peerCount: number;
  readonly memberCount: number;
  readonly vfsEnabled: boolean;
  readonly recentErrors: readonly DiagnosticErrorEntry[];
}

/**
 * Derives an aggregate connection route from a peer path map (e.g. `RoomSession.paths()`).
 * Prefers the best active path: `direct` > `turn` > `relay`, falling back to `offline`.
 */
export function deriveConnectionRoute(
  peerPaths: Readonly<Record<string, unknown>> | null | undefined,
): DiagnosticConnectionRoute {
  if (!peerPaths || typeof peerPaths !== 'object') return 'offline';
  let hasTurn = false;
  let hasRelay = false;
  for (const value of Object.values(peerPaths)) {
    if (value === 'direct') return 'direct';
    if (value === 'turn') hasTurn = true;
    else if (value === 'relay') hasRelay = true;
  }
  if (hasTurn) return 'turn';
  if (hasRelay) return 'relay';
  return 'offline';
}

function sanitizeConnectionRoute(
  explicit: unknown,
  peerPaths: Readonly<Record<string, unknown>> | null | undefined,
): DiagnosticConnectionRoute {
  if (typeof explicit === 'string' && CONNECTION_ROUTE_SET.has(explicit)) {
    return explicit as DiagnosticConnectionRoute;
  }
  if (peerPaths) {
    return deriveConnectionRoute(peerPaths);
  }
  return 'offline';
}

function sanitizeVersion(value: unknown, emptyFallback: string): string;
function sanitizeVersion(value: unknown, emptyFallback: null): string | null;
function sanitizeVersion(value: unknown, emptyFallback: string | null): string | null {
  if (value === undefined || value === null) return emptyFallback;
  if (typeof value !== 'string') return REDACTED;
  const trimmed = value.trim();
  if (!trimmed) return emptyFallback;
  if (trimmed.length <= MAX_VERSION_LENGTH && STRICT_VERSION_RE.test(trimmed)) {
    return trimmed;
  }
  return REDACTED;
}

function sanitizeNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return 0;
  return Math.floor(value);
}

function isValidEpochMs(ms: number): boolean {
  return Number.isFinite(ms) && Math.abs(ms) <= MAX_EPOCH_MS;
}

function parseTimestampMs(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return isValidEpochMs(value) ? value : undefined;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return isValidEpochMs(ms) ? ms : undefined;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Date.parse(value);
    return isValidEpochMs(parsed) ? parsed : undefined;
  }
  return undefined;
}

function formatTimestamp(value: unknown, fallbackMs: number): string {
  const ms = parseTimestampMs(value) ?? fallbackMs;
  return new Date(ms).toISOString();
}

/**
 * Sanitizes an error code for diagnostics using a strict allowlist:
 * only `DOMAIN_ERROR_CODES`, a tiny static set of transport/runtime codes, and
 * `http-[1-5]XX` pass through; any other non-empty code maps to `'other-error'`.
 */
export function sanitizeDiagnosticErrorCode(value: unknown): string {
  let raw: unknown;
  try {
    raw = typeof value === 'string' ? value : errorCodeOf(value);
  } catch {
    return 'other-error';
  }
  if (typeof raw !== 'string') return 'unknown-error';
  const trimmed = raw.trim();
  if (!trimmed) return 'unknown-error';
  if (
    isDomainErrorCode(trimmed) ||
    EXTRA_ALLOWED_ERROR_CODES.has(trimmed) ||
    HTTP_STATUS_ERROR_CODE_RE.test(trimmed)
  ) {
    return trimmed;
  }
  return 'other-error';
}

function sanitizeErrorEntry(entry: DiagnosticErrorInput, fallbackMs: number): DiagnosticErrorEntry | undefined {
  if (entry === undefined || entry === null) return undefined;
  try {
    if (entry instanceof Error) {
      return {
        code: sanitizeDiagnosticErrorCode(entry),
        at: formatTimestamp(undefined, fallbackMs),
      };
    }
    if (typeof entry !== 'object') {
      return {
        code: 'unknown-error',
        at: formatTimestamp(undefined, fallbackMs),
      };
    }
    const codeSource = entry.code !== undefined ? entry.code : 'error' in entry ? entry.error : undefined;
    return {
      code: sanitizeDiagnosticErrorCode(codeSource),
      at: formatTimestamp(entry.at, fallbackMs),
    };
  } catch {
    return {
      code: 'other-error',
      at: new Date(fallbackMs).toISOString(),
    };
  }
}

/**
 * Builds a pure, strictly allowlisted, zero-secret diagnostic bundle.
 */
export function buildDiagnostics(input: DiagnosticsInput = {}): DiagnosticBundle {
  const safeInput = input && typeof input === 'object' ? input : {};
  const nowMs = parseTimestampMs(safeInput.now) ?? Date.now();
  const limit =
    typeof safeInput.maxErrors === 'number' && Number.isFinite(safeInput.maxErrors)
      ? Math.max(0, Math.min(HARD_MAX_DIAGNOSTIC_ERRORS, Math.floor(safeInput.maxErrors)))
      : MAX_DIAGNOSTIC_ERRORS;

  const recentErrors: DiagnosticErrorEntry[] = [];
  if (limit > 0 && Array.isArray(safeInput.recentErrors)) {
    const rawErrors = safeInput.recentErrors;
    for (let i = 0; i < rawErrors.length; i++) {
      try {
        if (!(i in rawErrors)) continue;
        const sanitized = sanitizeErrorEntry(rawErrors[i], nowMs);
        if (sanitized) recentErrors.push(sanitized);
      } catch {
        recentErrors.push({ code: 'other-error', at: new Date(nowMs).toISOString() });
      }
    }
    if (recentErrors.length > limit) {
      recentErrors.splice(0, recentErrors.length - limit);
    }
  }

  const explicitRoute =
    safeInput.connectionRoute !== undefined ? safeInput.connectionRoute : safeInput.route;

  return {
    schemaVersion: DIAGNOSTICS_SCHEMA_VERSION,
    generatedAt: new Date(nowMs).toISOString(),
    appVersion: sanitizeVersion(safeInput.appVersion, 'unknown'),
    bridgeVersion: sanitizeVersion(safeInput.bridgeVersion, null),
    connectionRoute: sanitizeConnectionRoute(explicitRoute, safeInput.peerPaths),
    peerCount: sanitizeNonNegativeInt(safeInput.peerCount),
    memberCount: sanitizeNonNegativeInt(safeInput.memberCount),
    vfsEnabled: Boolean(safeInput.vfsEnabled),
    recentErrors,
  };
}

function resanitizeBundle(bundle: DiagnosticBundle): DiagnosticBundle {
  const safeBundle = bundle && typeof bundle === 'object' ? bundle : ({} as DiagnosticBundle);
  const errorLen = Array.isArray(safeBundle.recentErrors) ? safeBundle.recentErrors.length : 0;
  return buildDiagnostics({
    appVersion: safeBundle.appVersion,
    bridgeVersion: safeBundle.bridgeVersion,
    connectionRoute: safeBundle.connectionRoute,
    peerCount: safeBundle.peerCount,
    memberCount: safeBundle.memberCount,
    vfsEnabled: safeBundle.vfsEnabled,
    recentErrors: safeBundle.recentErrors,
    maxErrors: Math.max(MAX_DIAGNOSTIC_ERRORS, errorLen),
    now: safeBundle.generatedAt,
  });
}

/**
 * Formats a diagnostic bundle as compact plain text suitable for 1-click "Copy diagnostics".
 * Re-sanitizes defensively so manually constructed bundles still cannot leak secrets.
 */
export function formatDiagnosticsText(bundle: DiagnosticBundle): string {
  const safe = resanitizeBundle(bundle);

  const lines: string[] = [
    `Meshrooms Diagnostics (v${safe.schemaVersion})`,
    `Generated: ${safe.generatedAt}`,
    `App: ${safe.appVersion}`,
    `Bridge: ${safe.bridgeVersion ?? 'none'}`,
    `Route: ${safe.connectionRoute}`,
    `Peers: ${safe.peerCount} | Members: ${safe.memberCount}`,
    `VFS: ${safe.vfsEnabled ? 'enabled' : 'disabled'}`,
  ];

  if (safe.recentErrors.length === 0) {
    lines.push('Errors: none');
  } else {
    lines.push(`Errors (${safe.recentErrors.length}):`);
    for (const err of safe.recentErrors) {
      lines.push(`- ${err.at} ${err.code}`);
    }
  }

  return lines.join('\n');
}

/**
 * Serializes a diagnostic bundle to JSON after defensive re-sanitization.
 */
export function formatDiagnosticsJson(bundle: DiagnosticBundle, pretty = true): string {
  return JSON.stringify(resanitizeBundle(bundle), null, pretty ? 2 : undefined);
}
