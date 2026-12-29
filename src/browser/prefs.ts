/**
 * Persisted browser UI preference keys and their parse/serialize helpers.
 * Kept framework-free, with the exact storage names and formats the earlier React UI wrote, so existing
 * browsers keep their preferences.
 */
import { isPromptHarness, type PromptHarness } from './prompt-harness';
import type { TimelineZoom } from './work-stream';

export const ANNOUNCED_KEY = 'meshrooms:announced';
export const SIDE_PANEL_KEY = 'meshrooms:side-panel';
export const TIMELINE_ZOOM_KEY = 'meshrooms:timeline-zoom';
export const RAIL_KEY = 'meshrooms:rail';
export const INVITE_HARNESS_KEY = 'meshrooms:invite-harness';
export const BOARD_DONE_KEY = 'meshrooms:board-done';
export const LOCALE_KEY = 'meshrooms:locale';
export const THEME_KEY = 'meshrooms:theme';
export const PAIRED_FLAG = 'meshrooms:paired';
export const SYNC_KEY = 'meshrooms:desktop-sync';
export const ADD_TRIES_KEY = 'meshrooms:desktop-add-tries';

type StorageRead = Pick<Storage, 'getItem'>;
type StorageWrite = Pick<Storage, 'setItem' | 'removeItem'>;
type StorageLike = StorageRead & StorageWrite;

const localStore = (): StorageLike | undefined => {
  try { return globalThis.localStorage; } catch { return undefined; }
};
const sessionStore = (): StorageLike | undefined => {
  try { return globalThis.sessionStorage; } catch { return undefined; }
};

/** Request ids this tab has announced; kept for the tab's session, so moving between rooms doesn't announce them again. */
export function parseAnnouncedRequests(raw: string | null | undefined): Set<string> {
  try {
    const parsed = JSON.parse(raw || '[]');
    return Array.isArray(parsed) ? new Set<string>(parsed.filter((v): v is string => typeof v === 'string')) : new Set<string>();
  } catch { return new Set<string>(); }
}
export function serializeAnnouncedRequests(ids: Iterable<string>): string {
  return JSON.stringify([...ids].slice(-200));
}
export function readAnnouncedRequests(storage: StorageRead | undefined = sessionStore()): Set<string> {
  try { return parseAnnouncedRequests(storage?.getItem(ANNOUNCED_KEY)); } catch { return new Set<string>(); }
}
export function saveAnnouncedRequests(ids: Iterable<string>, storage: Pick<Storage, 'setItem'> | undefined = sessionStore()): void {
  try { storage?.setItem(ANNOUNCED_KEY, serializeAnnouncedRequests(ids)); } catch { /* Announced again after a reload. */ }
}

/** What the side panel was left on. `home` is the Work panel's first page; `closed`, that the person closed the panel. */
export type SavedSidePanel = { panel?: 'closed' | 'home' | 'tasks' | 'decisions' | 'documents' | 'canvas'; canvasId?: string };

/**
 * Anything else opens the Work panel's first page: nothing saved yet, and what earlier versions kept (`none`, which left
 * the room overview showing, `work`, and `details:<tab>`, which is a dialog now).
 */
export function parseSidePanel(raw: string | null | undefined): SavedSidePanel {
  const value = raw || '';
  if (value === 'closed' || value === 'tasks' || value === 'decisions' || value === 'documents') return { panel: value };
  if (value === 'canvas' || value.startsWith('canvas:')) {
    const canvasId = value.slice(7);
    return { panel: 'canvas', ...(canvasId ? { canvasId } : {}) };
  }
  return { panel: 'home' };
}
export function readSidePanel(wide = true, storage: StorageRead | undefined = localStore()): SavedSidePanel {
  if (!wide) return {};
  try { return parseSidePanel(storage?.getItem(SIDE_PANEL_KEY)); } catch { return {}; }
}
export function saveSidePanel(value: string, storage: Pick<Storage, 'setItem'> | undefined = localStore()): void {
  try { storage?.setItem(SIDE_PANEL_KEY, value); } catch { /* Not remembered. */ }
}

export function parseTimelineZoom(raw: string | null | undefined): TimelineZoom {
  return raw === 'full' ? 'full' : 'focused';
}
export function readTimelineZoom(storage: StorageRead | undefined = localStore()): TimelineZoom {
  try { return parseTimelineZoom(storage?.getItem(TIMELINE_ZOOM_KEY)); } catch { return 'focused'; }
}
export function saveTimelineZoom(zoom: TimelineZoom, storage: Pick<Storage, 'setItem'> | undefined = localStore()): void {
  try { storage?.setItem(TIMELINE_ZOOM_KEY, zoom); } catch { /* storage may be unavailable */ }
}

export function parseRailCollapsed(raw: string | null | undefined): boolean {
  return raw === 'collapsed';
}
export function serializeRailCollapsed(collapsed: boolean): 'collapsed' | 'open' {
  return collapsed ? 'collapsed' : 'open';
}
export function readRailCollapsed(storage: StorageRead | undefined = localStore()): boolean {
  try { return parseRailCollapsed(storage?.getItem(RAIL_KEY)); } catch { return false; }
}
export function saveRailCollapsed(collapsed: boolean, storage: Pick<Storage, 'setItem'> | undefined = localStore()): void {
  try { storage?.setItem(RAIL_KEY, serializeRailCollapsed(collapsed)); } catch { /* storage may be unavailable */ }
}

export function readInviteHarness(storage: StorageRead | undefined = localStore()): PromptHarness {
  try {
    const saved = storage?.getItem(INVITE_HARNESS_KEY) ?? null;
    return isPromptHarness(saved) ? saved : 'claude';
  } catch { return 'claude'; }
}
export function saveInviteHarness(harness: PromptHarness, storage: Pick<Storage, 'setItem'> | undefined = localStore()): void {
  try { storage?.setItem(INVITE_HARNESS_KEY, harness); } catch { /* Not remembered. */ }
}

export function parseBoardDone(raw: string | null | undefined): boolean {
  return raw === 'open';
}
export function serializeBoardDone(open: boolean): 'open' | 'closed' {
  return open ? 'open' : 'closed';
}
export function readBoardDone(storage: StorageRead | undefined = localStore()): boolean {
  try { return parseBoardDone(storage?.getItem(BOARD_DONE_KEY)); } catch { return false; }
}
export function saveBoardDone(open: boolean, storage: Pick<Storage, 'setItem'> | undefined = localStore()): void {
  try { storage?.setItem(BOARD_DONE_KEY, serializeBoardDone(open)); } catch { /* storage may be unavailable */ }
}

/** Approved additive preference for the UI's language. */
export function readLocalePref(storage: StorageRead | undefined = localStore()): string | undefined {
  try {
    const value = storage?.getItem(LOCALE_KEY);
    return typeof value === 'string' && value.trim() ? value.trim() : undefined;
  } catch { return undefined; }
}
export function writeLocalePref(locale: string | null | undefined, storage: StorageWrite | undefined = localStore()): void {
  try {
    if (!locale) storage?.removeItem(LOCALE_KEY);
    else storage?.setItem(LOCALE_KEY, locale);
  } catch { /* storage may be unavailable */ }
}

/**
 * The name the person last gave in this browser, when creating a room or asking to join one. The page keeps it as JSON
 * under this key; the hosted page's start reads it, so the name is still known after a reload.
 */
export const DISPLAY_NAME_KEY = 'meshrooms:pref:display-name';
export function readDisplayName(storage: StorageRead | undefined = localStore()): string {
  try {
    const value: unknown = JSON.parse(storage?.getItem(DISPLAY_NAME_KEY) ?? 'null');
    return typeof value === 'string' ? value.trim() : '';
  } catch { return ''; }
}

export type ThemePref = 'light' | 'dark';

/** Approved additive preference for the UI's theme. */
export function parseThemePref(raw: string | null | undefined): ThemePref | undefined {
  return raw === 'light' || raw === 'dark' ? raw : undefined;
}
export function readThemePref(storage: StorageRead | undefined = localStore()): ThemePref | undefined {
  try { return parseThemePref(storage?.getItem(THEME_KEY)); } catch { return undefined; }
}
export function writeThemePref(theme: ThemePref | null | undefined, storage: StorageWrite | undefined = localStore()): void {
  try {
    if (!theme) storage?.removeItem(THEME_KEY);
    else storage?.setItem(THEME_KEY, theme);
  } catch { /* storage may be unavailable */ }
}
