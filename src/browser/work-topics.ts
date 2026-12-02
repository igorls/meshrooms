/**
 * Nested Topic Tags: pure, deterministic validation, normalization, hierarchy helpers,
 * and prefix-matching for optional `topicTag` fields on messages, tasks, and decisions.
 *
 * Wire format: lowercase slash-separated path up to 3 levels deep (`a/b/c`), max 80 chars,
 * each segment matching `^[a-z0-9][a-z0-9-]{0,31}$` and never a prototype-pollution key.
 */

export const MAX_TOPIC_TAG_LEN = 80;
export const MAX_TOPIC_DEPTH = 3;
export const MAX_TOPIC_SEGMENT_LEN = 32;

const SEGMENT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

export interface ParsedTopicTag {
  readonly path: string;
  readonly segments: readonly string[];
  readonly parentPath: string | null;
  readonly slug: string;
  readonly depth: number;
}

/** Parse and validate a wire-format `topicTag`. Returns `null` for any invalid input. */
export function parseTopicTag(raw: unknown): ParsedTopicTag | null {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_TOPIC_TAG_LEN) return null;
  const segments = raw.split('/');
  if (segments.length === 0 || segments.length > MAX_TOPIC_DEPTH) return null;
  for (const seg of segments) {
    if (seg.length === 0 || seg.length > MAX_TOPIC_SEGMENT_LEN) return null;
    if (FORBIDDEN_SEGMENTS.has(seg)) return null;
    if (!SEGMENT_RE.test(seg)) return null;
  }
  const depth = segments.length;
  const slug = segments[depth - 1]!;
  const parentPath = depth > 1 ? segments.slice(0, depth - 1).join('/') : null;
  return { path: raw, segments, parentPath, slug, depth };
}

/** Type guard for a valid wire-format `topicTag`. */
export function isValidTopicTag(raw: unknown): raw is string {
  return parseTopicTag(raw) !== null;
}

/**
 * Normalizes human-entered topic text into a valid wire-format `topicTag`, or `null` if invalid.
 * Strips leading `#`, splits on `/` or `›`, trims, lowercases, maps whitespace/underscores to `-`,
 * collapses repeated dashes, and validates via `parseTopicTag`.
 */
export function normalizeTopicTag(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const stripped = raw.trim().replace(/^#+/, '').trim();
  if (!stripped) return null;
  const rawSegments = stripped.split(/[\/›]/);
  const normalized: string[] = [];
  for (const part of rawSegments) {
    const trimmedLower = part.trim().toLowerCase();
    if (FORBIDDEN_SEGMENTS.has(trimmedLower)) return null;
    const seg = trimmedLower
      .replace(/[\s_]+/g, '-')
      .replace(/-+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!seg) return null;
    normalized.push(seg);
  }
  const joined = normalized.join('/');
  return isValidTopicTag(joined) ? joined : null;
}

/** Returns all ancestor paths including `path` itself, shallowest first (e.g. `['a', 'a/b', 'a/b/c']`). */
export function topicAncestors(path: string): readonly string[] {
  const parsed = parseTopicTag(path);
  if (!parsed) return [];
  const out: string[] = [];
  for (let i = 1; i <= parsed.segments.length; i++) {
    out.push(parsed.segments.slice(0, i).join('/'));
  }
  return out;
}

/**
 * True iff `itemTopic` matches `activeFilter`:
 * - `activeFilter === null` matches everything (including untagged items).
 * - `'room-ui'` matches `'room-ui'` and `'room-ui/...'`, never `'room-ui2'` or `undefined`.
 */
export function topicMatchesFilter(itemTopic: string | undefined, activeFilter: string | null): boolean {
  if (activeFilter === null) return true;
  if (!itemTopic) return false;
  return itemTopic === activeFilter || itemTopic.startsWith(`${activeFilter}/`);
}

/** Formats a validated topic path for display (e.g. `'room-ui/product'` -> `'#room-ui › product'`). */
export function formatTopicDisplay(path: string): string {
  const parsed = parseTopicTag(path);
  if (!parsed) return `#${path}`;
  return `#${parsed.segments.join(' › ')}`;
}
