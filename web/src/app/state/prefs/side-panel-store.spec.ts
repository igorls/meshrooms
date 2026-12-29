import { TestBed } from '@angular/core/testing';
import { SidePanelStore } from './side-panel-store';
import { STORAGE_KEYS } from './storage-names';

const saved = () => localStorage.getItem(STORAGE_KEYS.sidePanel);

describe('SidePanelStore (#165 + D16)', () => {
  let store: SidePanelStore;

  beforeEach(() => {
    localStorage.removeItem(STORAGE_KEYS.sidePanel);
    store = TestBed.inject(SidePanelStore);
  });

  it('restores the saved panel only when wide, never writes on restore, and applies ?work= without overwriting it', () => {
    localStorage.setItem(STORAGE_KEYS.sidePanel, 'tasks');

    store.restoreOnOpen(false);
    expect(store.panel()).toEqual({ kind: 'none' });
    expect(saved()).toBe('tasks');

    store.restoreOnOpen(true, 'task:t-42');
    expect(store.panel()).toEqual({ kind: 'work', selectedWork: { kind: 'task', key: 't-42' } });
    store.restoreOnOpen(true, 'message:m-99');
    expect(store.panel()).toEqual({ kind: 'work', selectedWork: { kind: 'message', key: 'm-99' } });
    expect(saved()).toBe('tasks');

    store.restoreOnOpen(true, null);
    expect(store.panel()).toEqual({ kind: 'tasks', restored: true });

    localStorage.setItem(STORAGE_KEYS.sidePanel, 'canvas:abc-123');
    store.restoreOnOpen(true, null);
    expect(store.panel()).toEqual({ kind: 'canvas', canvasId: 'abc-123', restored: true });
    expect(saved()).toBe('canvas:abc-123');
  });

  it('opens the first page where nothing was saved or the saved panel is gone, and stays closed once the person closed it', () => {
    store.restoreOnOpen(true, null);
    expect(store.panel()).toEqual({ kind: 'home', restored: true });
    expect(saved()).toBeNull();

    localStorage.setItem(STORAGE_KEYS.sidePanel, 'details:rules');
    store.restoreOnOpen(true, null);
    expect(store.panel()).toEqual({ kind: 'home', restored: true });
    expect(saved()).toBe('details:rules');

    store.close();
    expect(saved()).toBe('closed');
    store.restoreOnOpen(true, null);
    expect(store.isOpen()).toBe(false);
  });

  it('remembers what the person opens, a canvas with its id, and one task as the first page', () => {
    store.openCanvas('cv-7', 'canvas-btn');
    expect(store.panel()).toEqual({ kind: 'canvas', canvasId: 'cv-7', opener: 'canvas-btn' });
    expect(saved()).toBe('canvas:cv-7');
    store.openTasks('tasks-btn');
    expect(store.panel()).toEqual({ kind: 'tasks', opener: 'tasks-btn' });
    expect(saved()).toBe('tasks');
    store.openWork({ kind: 'task', key: 't-1' });
    expect(saved()).toBe('home');
  });

  it('goes back from a task to where it was opened and then to the first page, keeping what opened the panel', () => {
    store.openHome('work-btn');
    expect(store.parent()).toBeNull();
    store.open('tasks');
    expect(store.parent()).toBe('home');
    store.openWork({ kind: 'task', key: 't-1' });
    store.openWork({ kind: 'task', key: 't-2' });
    expect(store.parent()).toBe('tasks');
    store.back();
    expect(store.kind()).toBe('tasks');
    store.back();
    expect(store.panel()).toEqual({ kind: 'home', opener: 'work-btn' });
    store.back();
    expect(store.kind()).toBe('home');

    // Opened from the conversation: back leads to the section it belongs to.
    store.close();
    store.openWork({ kind: 'decision', key: 'd-1' });
    expect(store.parent()).toBe('decisions');
  });
});
