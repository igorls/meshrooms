/**
 * Work Threads (`docs/flows/work-threads.md`): pure, deterministic validation, parsing, and formatting for
 * optional `threadId` and `surface` fields on signed `MessageBody` packets.
 *
 * Known thread kinds carry strict lowercase UUID parts and never fall through to unknown-kind parsing:
 *   - `task:<taskId>`
 *   - `decision:<createdBy>:<decisionId>`
 *   - `message:<messageId>` (never self-referencing `message:<ownMessageId>`)
 *
 * Unknown kinds follow a bounded lowercase prefix + 1..4 segments grammar so future anchors stay forward-compatible.
 */

export const MAX_THREAD_ID_LEN = 160;
export const THREAD_SURFACES = ['thread', 'needs-human', 'outcome'] as const;
export type ThreadSurface = (typeof THREAD_SURFACES)[number];

export type SendThreadOptions = {
  threadId?: string;
  surface?: string;
  topicTag?: string;
};

export type ParsedThreadId =
  | { readonly kind: 'task'; readonly taskId: string; readonly raw: string }
  | {
      readonly kind: 'decision';
      readonly createdBy: string;
      readonly decisionId: string;
      readonly decisionKey: string;
      readonly raw: string;
    }
  | { readonly kind: 'message'; readonly messageId: string; readonly raw: string }
  | {
      readonly kind: 'unknown';
      readonly prefix: string;
      readonly parts: readonly string[];
      readonly raw: string;
    };

const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const UNKNOWN_THREAD_RE = /^[a-z][a-z-]{0,15}(:[A-Za-z0-9-]{1,64}){1,4}$/;
const SURFACE_RE = /^[a-z][a-z-]{0,15}$/;
const KNOWN_PREFIXES = new Set(['task', 'decision', 'message']);

/** Parse and validate a `threadId`. Returns `null` if invalid or if a known kind has malformed parts. */
export function parseThreadId(raw: unknown): ParsedThreadId | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_THREAD_ID_LEN) return null;
  const colon = raw.indexOf(':');
  if (colon <= 0) return null;
  const prefix = raw.slice(0, colon);
  const rest = raw.slice(colon + 1);
  if (!rest) return null;

  if (KNOWN_PREFIXES.has(prefix)) {
    const parts = rest.split(':');
    if (prefix === 'task') {
      if (parts.length !== 1 || !UUID_RE.test(parts[0]!)) return null;
      return { kind: 'task', taskId: parts[0]!, raw };
    }
    if (prefix === 'decision') {
      if (parts.length !== 2 || !UUID_RE.test(parts[0]!) || !UUID_RE.test(parts[1]!)) return null;
      return {
        kind: 'decision',
        createdBy: parts[0]!,
        decisionId: parts[1]!,
        decisionKey: `${parts[0]!}:${parts[1]!}`,
        raw,
      };
    }
    // prefix === 'message'
    if (parts.length !== 1 || !UUID_RE.test(parts[0]!)) return null;
    return { kind: 'message', messageId: parts[0]!, raw };
  }

  if (!UNKNOWN_THREAD_RE.test(raw)) return null;
  const parts = rest.split(':');
  return { kind: 'unknown', prefix, parts, raw };
}

/** Whether `surface` matches the allowed wire grammar (`^[a-z][a-z-]{0,15}$`). */
export function isValidThreadSurface(surface: unknown): surface is string {
  return typeof surface === 'string' && SURFACE_RE.test(surface);
}

/** Whether `surface` is one of the known surfaces (`'thread' | 'needs-human' | 'outcome'`). */
export function isKnownThreadSurface(surface: unknown): surface is ThreadSurface {
  return surface === 'thread' || surface === 'needs-human' || surface === 'outcome';
}

/** Absent `surface` means `'thread'`; unrecognized valid values map to `'unknown'`. */
export function effectiveSurface(surface?: string): ThreadSurface | 'unknown' {
  if (surface === undefined) return 'thread';
  return isKnownThreadSurface(surface) ? surface : 'unknown';
}

/**
 * Validates optional `threadId` and `surface` fields on a message packet (both send and receive).
 * - `surface` without `threadId` is refused.
 * - Self-thread `message:<ownMessageId>` is refused when `id` is provided.
 */
export function validateThreadFields(fields: {
  id?: string;
  threadId?: unknown;
  surface?: unknown;
}): boolean {
  const { id, threadId, surface } = fields;
  if (threadId === undefined) return surface === undefined;
  const parsed = parseThreadId(threadId);
  if (!parsed) return false;
  if (parsed.kind === 'message' && id !== undefined && parsed.messageId === id) return false;
  if (surface !== undefined && !isValidThreadSurface(surface)) return false;
  return true;
}

export const formatTaskThreadId = (taskId: string) => `task:${taskId}`;
export const formatDecisionThreadId = (createdBy: string, decisionId: string) =>
  `decision:${createdBy}:${decisionId}`;
export const formatDecisionKeyThreadId = (decisionKey: string) => `decision:${decisionKey}`;
export const formatMessageThreadId = (messageId: string) => `message:${messageId}`;

/** Structural, locale-independent short label for missing roots and unknown thread kinds. */
export function shortThreadLabel(threadId: string): string {
  const parsed = parseThreadId(threadId);
  if (!parsed) return threadId.slice(0, 24);
  if (parsed.kind === 'task') return `task:${parsed.taskId.slice(0, 8)}`;
  if (parsed.kind === 'decision') return `decision:${parsed.decisionId.slice(0, 8)}`;
  if (parsed.kind === 'message') return `message:${parsed.messageId.slice(0, 8)}`;
  return `${parsed.prefix}:${parsed.parts[0]!.slice(0, 8)}`;
}
