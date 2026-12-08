import { describe, expect, test } from 'bun:test';
import {
  ANNOUNCED_KEY, BOARD_DONE_KEY, INVITE_HARNESS_KEY, LOCALE_KEY, RAIL_KEY, SIDE_PANEL_KEY, THEME_KEY, TIMELINE_ZOOM_KEY,
  readAnnouncedRequests, readBoardDone, readInviteHarness, readLocalePref, readRailCollapsed, readSidePanel, readThemePref, readTimelineZoom,
  DISPLAY_NAME_KEY, readDisplayName,
  saveAnnouncedRequests, saveBoardDone, saveInviteHarness, saveRailCollapsed, saveSidePanel, saveTimelineZoom, writeLocalePref, writeThemePref,
} from './prefs';

function memoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() { return map.size; },
    clear() { map.clear(); },
    getItem(k: string) { return map.get(k) ?? null; },
    key(i: number) { return [...map.keys()][i] ?? null; },
    removeItem(k: string) { map.delete(k); },
    setItem(k: string, v: string) { map.set(k, v); },
  };
}

describe('prefs storage keys and helpers', () => {
  test('exports exact canonical storage keys', () => {
    expect(ANNOUNCED_KEY).toBe('meshrooms:announced');
    expect(SIDE_PANEL_KEY).toBe('meshrooms:side-panel');
    expect(TIMELINE_ZOOM_KEY).toBe('meshrooms:timeline-zoom');
    expect(RAIL_KEY).toBe('meshrooms:rail');
    expect(INVITE_HARNESS_KEY).toBe('meshrooms:invite-harness');
    expect(BOARD_DONE_KEY).toBe('meshrooms:board-done');
    expect(LOCALE_KEY).toBe('meshrooms:locale');
    expect(THEME_KEY).toBe('meshrooms:theme');
  });

  test('reads the name the page stored as JSON, and nothing from a missing, malformed or non-text value', () => {
    const store = memoryStorage();
    expect(readDisplayName(store)).toBe('');
    store.setItem(DISPLAY_NAME_KEY, JSON.stringify('  Robin Lee '));
    expect(readDisplayName(store)).toBe('Robin Lee');
    for (const raw of ['Robin', '{"name":"Robin"}', '42', 'null']) {
      store.setItem(DISPLAY_NAME_KEY, raw);
      expect(readDisplayName(store)).toBe('');
    }
    expect(readDisplayName(undefined)).toBe('');
  });

  test('round-trips every preference safely', () => {
    const store = memoryStorage();
    saveAnnouncedRequests(['a', 'b'], store);
    expect([...readAnnouncedRequests(store)]).toEqual(['a', 'b']);

    saveSidePanel('details:shared', store);
    expect(readSidePanel(true, store)).toEqual({ panel: 'details', tab: 'shared' });
    expect(readSidePanel(false, store)).toEqual({});

    saveTimelineZoom('full', store);
    expect(readTimelineZoom(store)).toBe('full');

    saveRailCollapsed(true, store);
    expect(readRailCollapsed(store)).toBe(true);
    saveRailCollapsed(false, store);
    expect(readRailCollapsed(store)).toBe(false);

    saveInviteHarness('codex', store);
    expect(readInviteHarness(store)).toBe('codex');

    saveBoardDone(true, store);
    expect(readBoardDone(store)).toBe(true);

    writeLocalePref('pt-BR', store);
    expect(readLocalePref(store)).toBe('pt-BR');
    writeLocalePref(null, store);
    expect(readLocalePref(store)).toBeUndefined();

    writeThemePref('dark', store);
    expect(readThemePref(store)).toBe('dark');
    writeThemePref(null, store);
    expect(readThemePref(store)).toBeUndefined();
  });
});
