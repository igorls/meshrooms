import { TestBed } from '@angular/core/testing';
import { SidePanelStore } from './side-panel-store';
import { STORAGE_KEYS } from './storage-names';

describe('SidePanelStore (#165 + D16)', () => {
  beforeEach(() => {
    localStorage.removeItem(STORAGE_KEYS.sidePanel);
  });

  it('restores saved panel only when wide, never writes on restore, and applies ?work= override without overwriting saved pref', () => {
    localStorage.setItem(STORAGE_KEYS.sidePanel, 'details:rules');
    TestBed.configureTestingModule({ providers: [SidePanelStore] });
    const store = TestBed.inject(SidePanelStore);

    // Narrow viewport -> does not restore, does not erase saved pref
    store.restoreOnOpen(false);
    expect(store.panel()).toEqual({ kind: 'none' });
    expect(localStorage.getItem(STORAGE_KEYS.sidePanel)).toBe('details:rules');

    // Wide viewport with ?work= override -> opens work without overwriting saved pref
    store.restoreOnOpen(true, 'task:t-42');
    expect(store.panel()).toEqual({ kind: 'work', selectedWork: { kind: 'task', key: 't-42' } });
    expect(localStorage.getItem(STORAGE_KEYS.sidePanel)).toBe('details:rules');

    // Deep link to a message thread -> opens work on message ref without overwriting saved pref
    store.restoreOnOpen(true, 'message:m-99');
    expect(store.panel()).toEqual({ kind: 'work', selectedWork: { kind: 'message', key: 'm-99' } });
    expect(localStorage.getItem(STORAGE_KEYS.sidePanel)).toBe('details:rules');

    // Wide viewport without override -> restores saved details tab
    store.restoreOnOpen(true, null);
    expect(store.panel()).toEqual({ kind: 'details', tab: 'rules' });

    // Unknown value (e.g., future canvas:<id>) -> restores none, leaves storage untouched
    localStorage.setItem(STORAGE_KEYS.sidePanel, 'canvas:abc-123');
    store.restoreOnOpen(true, null);
    expect(store.panel()).toEqual({ kind: 'none' });
    expect(localStorage.getItem(STORAGE_KEYS.sidePanel)).toBe('canvas:abc-123');

    // Explicit open writes storage
    store.openTasks('tasks-btn');
    expect(store.panel()).toEqual({ kind: 'tasks', opener: 'tasks-btn' });
    expect(localStorage.getItem(STORAGE_KEYS.sidePanel)).toBe('tasks');
  });
});
