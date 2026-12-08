/**
 * What Meshrooms tells a person about outside the page, in one list: the desktop app's notifications (the daemon's
 * feed, server/notifications.ts), the browser's (web/src/app/state/notify) and the Notifications page of Settings all
 * read it, so an event has one tier, one default and one switch wherever it is shown.
 *
 * Three tiers decide how an event is shown, never whether it is:
 * - `urgent`: someone or something waits on the person and will stop waiting (a join request expires, an agent's
 *   request too). It stays on screen until dismissed, makes a sound, and is never merged away.
 * - `for-you`: addressed to the person, with no deadline. One notification per room, replaced as more arrives.
 * - `info`: worth knowing, silent.
 * None of them goes past the system's own Do Not Disturb.
 *
 * Settings are kept per device: by the daemon for the desktop app (notifications.json in the person folder), and in
 * this browser's storage for the hosted page. Nothing here is sent to the room service.
 */
export const NOTIFY_TIERS = ['urgent', 'for-you', 'info'] as const;
export type NotifyTier = typeof NOTIFY_TIERS[number];
export type NotifySurface = 'desktop' | 'browser';

export const NOTIFY_KINDS = [
  'agent-request', 'join-request', 'approval', 'agent-stopped', 'agent-security',
  'mention', 'reply', 'needs-person', 'decision', 'task', 'agent-unreachable', 'admitted', 'message',
  'agents-live', 'room-closed', 'remote-control', 'update', 'service', 'decision-closed', 'member-joined',
] as const;
export type NotifyKind = typeof NOTIFY_KINDS[number];

export type NotifyKindInfo = {
  tier: NotifyTier;
  /** On unless the person turns it off. */
  on: boolean;
  /** Where it can be told at all: the desktop app, the browser, or both. */
  surfaces: readonly NotifySurface[];
  /** Security notices: always on. The page that could turn them off is the one they guard against. */
  locked?: true;
  /** Decided per room (its message level), so it has no switch of its own. */
  perRoom?: true;
};

const BOTH = ['desktop', 'browser'] as const, DESKTOP = ['desktop'] as const;
export const NOTIFY_CATALOG: Readonly<Record<NotifyKind, NotifyKindInfo>> = {
  // Urgent: someone waits, and stops waiting.
  'agent-request': { tier: 'urgent', on: true, surfaces: BOTH },
  'join-request': { tier: 'urgent', on: true, surfaces: BOTH },
  approval: { tier: 'urgent', on: true, surfaces: DESKTOP, locked: true },
  'agent-stopped': { tier: 'urgent', on: true, surfaces: DESKTOP },
  'agent-security': { tier: 'urgent', on: true, surfaces: DESKTOP, locked: true },
  // For you: addressed to the person.
  mention: { tier: 'for-you', on: true, surfaces: BOTH },
  reply: { tier: 'for-you', on: true, surfaces: BOTH },
  'needs-person': { tier: 'for-you', on: true, surfaces: BOTH },
  decision: { tier: 'for-you', on: true, surfaces: BOTH },
  task: { tier: 'for-you', on: true, surfaces: BOTH },
  'agent-unreachable': { tier: 'for-you', on: true, surfaces: BOTH },
  admitted: { tier: 'for-you', on: true, surfaces: BOTH },
  message: { tier: 'for-you', on: true, surfaces: BOTH, perRoom: true },
  // Informational: silent.
  'agents-live': { tier: 'info', on: true, surfaces: DESKTOP },
  'room-closed': { tier: 'info', on: true, surfaces: BOTH },
  'remote-control': { tier: 'info', on: true, surfaces: DESKTOP },
  update: { tier: 'info', on: true, surfaces: DESKTOP },
  service: { tier: 'info', on: true, surfaces: DESKTOP },
  'decision-closed': { tier: 'info', on: false, surfaces: DESKTOP },
  'member-joined': { tier: 'info', on: false, surfaces: DESKTOP },
};

/** The kinds a surface offers a switch for, in the order the settings page lists them, by tier. */
export function notifyKindsFor(surface: NotifySurface): Record<NotifyTier, NotifyKind[]> {
  const out: Record<NotifyTier, NotifyKind[]> = { urgent: [], 'for-you': [], info: [] };
  for (const kind of NOTIFY_KINDS) {
    const info = NOTIFY_CATALOG[kind];
    if (info.surfaces.includes(surface) && !info.perRoom) out[info.tier].push(kind);
  }
  return out;
}

/** Which messages of a room notify: those for the person (the default), every one, or none. */
export const NOTIFY_LEVELS = ['mentions', 'all', 'off'] as const;
export type NotifyLevel = typeof NOTIFY_LEVELS[number];

export const NOTIFY_SOUNDS = ['all', 'urgent', 'none'] as const;
export type NotifySound = typeof NOTIFY_SOUNDS[number];
/** Quiet hours, in minutes from local midnight. `from` after `to` runs past midnight (22:00 to 07:00). */
export type NotifyQuiet = { enabled: boolean; from: number; to: number };
export type NotifySettings = {
  /** The master switch. Off, only the locked kinds are told. */
  enabled: boolean;
  /** Only what differs from the catalogue's defaults. */
  kinds: Partial<Record<NotifyKind, boolean>>;
  sound: NotifySound;
  /** Whether a notification may quote what was written. Off, it says who and where only. */
  previews: boolean;
  /** The count on the app's icon, the tray and the tab. */
  badge: boolean;
  quiet: NotifyQuiet;
  /** Paused until this time (epoch ms); 0 when not paused. */
  pausedUntil: number;
};

const MINUTES_A_DAY = 24 * 60;
export const defaultNotifySettings = (): NotifySettings => ({
  enabled: true, kinds: {}, sound: 'all', previews: true, badge: true, quiet: { enabled: false, from: 22 * 60, to: 7 * 60 }, pausedUntil: 0,
});

const minute = (value: unknown, fallback: number) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < MINUTES_A_DAY ? value : fallback;
/** Settings read from storage or sent by a page: anything unknown falls back to its default, and locked kinds can't be turned off. */
export function normalizeNotifySettings(value: unknown): NotifySettings {
  const base = defaultNotifySettings(), v = (value && typeof value === 'object' && !Array.isArray(value) ? value : {}) as Record<string, unknown>;
  const kinds: Partial<Record<NotifyKind, boolean>> = {};
  const given = v.kinds && typeof v.kinds === 'object' && !Array.isArray(v.kinds) ? v.kinds as Record<string, unknown> : {};
  for (const kind of NOTIFY_KINDS) {
    const info = NOTIFY_CATALOG[kind], set = Object.hasOwn(given, kind) ? given[kind] : undefined;
    if (typeof set === 'boolean' && set !== info.on && !info.locked && !info.perRoom) kinds[kind] = set;
  }
  const quiet = (v.quiet && typeof v.quiet === 'object' ? v.quiet : {}) as Record<string, unknown>;
  return {
    enabled: typeof v.enabled === 'boolean' ? v.enabled : base.enabled,
    kinds,
    sound: NOTIFY_SOUNDS.includes(v.sound as NotifySound) ? v.sound as NotifySound : base.sound,
    previews: typeof v.previews === 'boolean' ? v.previews : base.previews,
    badge: typeof v.badge === 'boolean' ? v.badge : base.badge,
    quiet: { enabled: quiet.enabled === true, from: minute(quiet.from, base.quiet.from), to: minute(quiet.to, base.quiet.to) },
    pausedUntil: typeof v.pausedUntil === 'number' && Number.isFinite(v.pausedUntil) && v.pausedUntil > 0 ? Math.floor(v.pausedUntil) : 0,
  };
}

/** Whether the person left a kind on (its own switch only: the master switch and quiet hours are `notifyAllows`). */
export function notifyKindOn(settings: NotifySettings, kind: NotifyKind): boolean {
  const info = NOTIFY_CATALOG[kind];
  return info.locked ? true : settings.kinds[kind] ?? info.on;
}

/** Whether `minutes` (from local midnight) falls in the quiet hours. Equal ends mean the whole day. */
export function inQuietHours(quiet: NotifyQuiet, minutes: number): boolean {
  if (!quiet.enabled) return false;
  if (quiet.from === quiet.to) return true;
  return quiet.from < quiet.to ? minutes >= quiet.from && minutes < quiet.to : minutes >= quiet.from || minutes < quiet.to;
}

/** Paused, or inside the quiet hours, at `now` on this device's clock. */
export function notifyHeld(settings: NotifySettings, now: number): boolean {
  if (settings.pausedUntil > now) return true;
  const at = new Date(now);
  return inQuietHours(settings.quiet, at.getHours() * 60 + at.getMinutes());
}

/**
 * Whether a kind may be told now. What is held (the master switch off, a pause, quiet hours) is dropped, not kept for
 * later: the bell still lists it, and nobody wants last night's pile at seven. Locked kinds are always told.
 */
export function notifyAllows(settings: NotifySettings, kind: NotifyKind, now: number): boolean {
  if (NOTIFY_CATALOG[kind].locked) return true;
  return settings.enabled && notifyKindOn(settings, kind) && !notifyHeld(settings, now);
}

/** Whether a notification of this tier is shown without a sound. */
export function notifySilent(settings: NotifySettings, tier: NotifyTier): boolean {
  if (settings.sound === 'none' || tier === 'info') return true;
  return settings.sound === 'urgent' && tier !== 'urgent';
}

/** The end of a pause asked for at `now`: in an hour, or at 8 the next morning. */
export function pauseUntil(choice: 'hour' | 'tomorrow', now: number): number {
  if (choice === 'hour') return now + 60 * 60_000;
  const at = new Date(now);
  at.setDate(at.getDate() + 1);
  at.setHours(8, 0, 0, 0);
  return at.getTime();
}

/** "22:00" for a time of day in minutes, and back; undefined for anything that isn't one. */
export const minutesToClock = (minutes: number) => `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;
export function clockToMinutes(text: string): number | undefined {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(text);
  return match ? Number(match[1]) * 60 + Number(match[2]) : undefined;
}

const INVISIBLE = /[\p{Cf}\p{Co}\p{Cs}]/gu, BREAKS = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
/**
 * One clean line of at most `limit` code points for a notification: what someone wrote is shown outside the page, by
 * the system, so controls, bidi overrides and zero-width characters are gone and line breaks are spaces.
 */
export function notifyLine(value: unknown, limit = 80): string {
  if (typeof value !== 'string') return '';
  const text = value.replace(INVISIBLE, '').replace(BREAKS, ' ').replace(/\s+/g, ' ').trim(), points = Array.from(text);
  return points.length <= limit ? text : `${points.slice(0, limit - 1).join('').trimEnd()}…`;
}
