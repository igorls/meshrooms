import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { readSidePanel, saveSidePanel } from '@domain/browser/prefs';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import enPane from '../../../../i18n/en/pane.json';
import ptBrPane from '../../../../i18n/pt-BR/pane.json';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import type { SessionCall } from '../../../data-plane/protocol.model';
import { Copy } from '../../../platform/i18n/copy';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { pseudoDictionary } from '../../../platform/i18n/pseudo';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { AttentionStore } from '../../../state/room/attention-store';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { FilesStore } from '../../../state/room/files-store';
import { PresenceStore } from '../../../state/room/presence-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { TimelineStore } from '../../../state/room/timeline-store';
import { PaneCopy, SidePane } from './side-pane';

const ROOM = '11111111-1111-4111-8111-111111111111';

function flattenJson(
  obj: unknown,
  prefix = '',
  out = new Map<string, unknown>()
): Map<string, unknown> {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) return out;
  for (const [k, v] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${k}` : k;
    if (typeof v === 'string') {
      out.set(path, v);
    } else if (typeof v === 'object' && v !== null && !Array.isArray(v)) {
      const keys = Object.keys(v);
      if (keys.some(p => p === 'one' || p === 'other' || p === '=0' || p === 'few' || p === 'many')) {
        out.set(path, v);
      } else {
        flattenJson(v, path, out);
      }
    }
  }
  return out;
}

function placeholdersOf(text: string): string[] {
  return [...text.matchAll(/\{([a-zA-Z0-9_]+)\}/g)].map(m => m[1]).sort();
}

function makeFakePlane(sessionCalls: SessionCall[] = []): DataPlane {
  return {
    isLocal: false,
    label: 'Test plane',
    start: () => Promise.resolve({ deviceId: 'dev-1', recent: [], name: 'Ada' }),
    health: () => Promise.resolve({}),
    roomInfo: () => Promise.resolve({ title: 'Side Pane Room', historyForNewcomers: true }),
    roomOrigin: () => 'http://localhost',
    open: () => Promise.resolve(),
    close: () => Promise.resolve(),
    leave: () => undefined,
    forget: () => Promise.resolve([]),
    setView: () => undefined,
    page: () =>
      Promise.resolve({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
    command: () => Promise.resolve({}),
    session: (_roomId, call) => {
      sessionCalls.push(call);
      return Promise.resolve(undefined as never);
    },
    avatars: { acquire: () => '', release: () => undefined },
    livePort: () => Promise.resolve(new MessageChannel().port1),
    setVisibility: () => undefined,
    events: () => () => undefined,
  };
}

@Component({
  imports: [SidePane],
  template: `
    <button id="opener-btn" type="button" (click)="openPanel()">Open</button>
    <mr-side-pane [needsYouOverride]="needsYou()" />
  `,
})
class SidePaneHost {
  readonly needsYou = signal<number | undefined>(undefined);
  openPanel(): void {
    // Handled via SidePanelStore in test.
  }
}

describe('SidePane, PaneSwitch, and pane i18n copy', () => {
  beforeEach(() => {
    if (typeof window !== 'undefined' && typeof window.matchMedia !== 'function') {
      Object.defineProperty(window, 'matchMedia', {
        writable: true,
        configurable: true,
        value: (query: string) => ({
          matches: false,
          media: query,
          onchange: null,
          addListener: () => undefined,
          removeListener: () => undefined,
          addEventListener: () => undefined,
          removeEventListener: () => undefined,
          dispatchEvent: () => false,
        }),
      });
    }
    saveSidePanel('none');
  });

  afterEach(() => {
    saveSidePanel('none');
  });

  it('keeps EN and pt-BR pane.json keys and placeholders aligned with no empty strings', () => {
    const enFlat = flattenJson(enPane);
    const ptFlat = flattenJson(ptBrPane);
    expect([...enFlat.keys()].sort()).toEqual([...ptFlat.keys()].sort());

    for (const [key, enVal] of enFlat) {
      const ptVal = ptFlat.get(key);
      if (typeof enVal === 'string') {
        expect(enVal.trim().length, `empty EN key: ${key}`).toBeGreaterThan(0);
        expect(typeof ptVal, `missing pt-BR string key: ${key}`).toBe('string');
        expect((ptVal as string).trim().length, `empty pt-BR key: ${key}`).toBeGreaterThan(0);
        expect(placeholdersOf(ptVal as string), `placeholders mismatch for ${key}`).toEqual(
          placeholdersOf(enVal)
        );
      } else {
        const enForms = enVal as Record<string, string>;
        const ptForms = ptVal as Record<string, string>;
        expect('one' in ptForms && 'other' in ptForms, `missing plural forms for ${key}`).toBe(
          true
        );
        const ref = placeholdersOf(enForms.other ?? '');
        for (const text of Object.values(ptForms)) {
          expect(placeholdersOf(text), `plural placeholders mismatch for ${key}`).toEqual(ref);
        }
      }
    }
  });

  it('switches PaneCopy between en, pt-BR, and en-XA pseudo-locale', async () => {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR', 'en-XA'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: async (lang, ns) =>
            lang === 'en-XA' ? pseudoDictionary(await loadCatalog('en', ns)) : loadCatalog(lang, ns),
          detectLanguage: false,
        }),
        { provide: DATA_PLANE, useValue: makeFakePlane() },
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces([...BOOT_NAMESPACES, 'room', 'pane', 'pairing']);
    TestBed.inject(Copy);
    const paneCopy = TestBed.inject(PaneCopy);

    expect(paneCopy.text().sidePane.thisWorkTab).toBe('This work');
    await i18n.setLang('pt-BR');
    expect(paneCopy.text().sidePane.thisWorkTab).toBe('Este trabalho');
    await i18n.setLang('en-XA');
    expect(paneCopy.text().sidePane.thisWorkTab).toContain('⟦');
  });

  it('restores #165/#181 panel state at >=1151px and preserves saved state under ?work= (D16)', () => {
    TestBed.configureTestingModule({
      providers: [SidePanelStore],
    });
    const store = TestBed.inject(SidePanelStore);

    saveSidePanel('details:rules');
    store.restoreOnOpen(false);
    expect(store.kind()).toBe('none');
    expect(readSidePanel(true)).toEqual({ panel: 'details', tab: 'rules' });

    store.restoreOnOpen(true);
    expect(store.panel()).toEqual({ kind: 'details', tab: 'rules' });

    store.restoreOnOpen(true, 'decision:dec-9');
    expect(store.panel()).toEqual({
      kind: 'work',
      selectedWork: { kind: 'decision', key: 'dec-9' },
    });
    expect(readSidePanel(true)).toEqual({ panel: 'details', tab: 'rules' });
  });

  it('renders mr-pane-switch, toggles + Invite on Room side only, keeps work panel in DOM, and restores focus on Escape', async () => {
    TestBed.configureTestingModule({
      imports: [SidePaneHost],
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        { provide: DATA_PLANE, useValue: makeFakePlane() },
        { provide: ROOM_ID, useValue: ROOM },
        RoomStore,
        BoardStore,
        DecisionsStore,
        PresenceStore,
        FilesStore,
        AttentionStore,
        TimelineStore,
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces([...BOOT_NAMESPACES, 'room', 'pane', 'pairing']);
    TestBed.inject(Copy);

    const roomStore = TestBed.inject(RoomStore);
    roomStore.applyStatus(1, {
      title: 'Core',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-1',
      ownerId: 'm-1',
      deviceId: 'd-1',
      requests: [],
      members: [{ id: 'm-1', name: 'Ada', role: 'human' }],
      devices: [{ id: 'd-1', label: 'Chrome', memberId: 'm-1', publicKey: 'pk-1', admittedAt: 1000 }],
      formerDevices: [],
      renames: [],
      settings: DEFAULT_ROOM_SETTINGS,
      historyForNewcomers: true,
      repositories: [],
      claims: [],
      agentInvites: [],
    });

    const fixture = TestBed.createComponent(SidePaneHost);
    const sidePanel = TestBed.inject(SidePanelStore);
    fixture.detectChanges();
    await fixture.whenStable();

    const opener = (fixture.nativeElement as HTMLElement).querySelector('#opener-btn') as HTMLButtonElement;
    opener.focus();

    sidePanel.openWork(undefined, 'opener-btn');
    fixture.detectChanges();
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    const aside = el.querySelector('#browser-room-details') as HTMLElement;
    expect(aside.hidden).toBe(false);
    expect(aside.querySelector('button[aria-label="Close this work"]')).not.toBeNull();
    expect(aside.textContent).not.toContain('+ Invite');

    const tabs = Array.from(aside.querySelectorAll('mr-pane-switch button[role="tab"]'));
    expect(tabs.map(t => t.textContent?.trim())).toEqual(['This work', 'Room details']);

    // Switch to Room details
    (tabs[1] as HTMLButtonElement).click();
    fixture.detectChanges();
    await fixture.whenStable();

    expect(sidePanel.kind()).toBe('details');
    expect(aside.textContent).toContain('+ Invite');
    expect(aside.querySelector('button[aria-label="Close room details"]')).not.toBeNull();

    // Work panel remains in DOM when hidden
    const workPanel = aside.querySelector('#pane-panel-work') as HTMLElement;
    expect(workPanel).not.toBeNull();
    expect(workPanel.hidden).toBe(true);

    // Escape closes and returns focus to opener
    aside.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    fixture.detectChanges();
    await fixture.whenStable();

    expect(aside.hidden).toBe(true);
    expect(sidePanel.kind()).toBe('none');
    expect(document.activeElement).toBe(opener);
  });
});
