import { Component } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { Decision } from '@domain/browser/decisions';
import { saveSidePanel } from '@domain/browser/prefs';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import type { Task } from '@domain/collab';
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
import { DecisionsPanel } from '../decisions/decisions-panel';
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
    roomInfo: () => Promise.resolve({ title: 'Side Pane Room', newcomers: 'since' as const }),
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
    <button id="opener-btn" type="button">Open</button>
    <mr-side-pane [roomId]="roomId" (showMessage)="shown.push($event)" />
  `,
})
class SidePaneHost {
  readonly roomId = ROOM;
  readonly shown: string[] = [];
}

function makeTask(id: string, title: string, status: Task['status'], assigneeId?: string): Task {
  const at = new Date().toISOString();
  return { id, title, notes: '', status, assigneeId, createdBy: 'm-1', updatedBy: 'm-2', updatedAt: at, revision: 1 };
}

function makeDecision(key: string, question: string): Decision {
  return {
    id: `msg-${key}`,
    key,
    question,
    context: '',
    mode: 'choice',
    state: 'open',
    options: [
      { id: 'a', label: 'Yes', addedBy: 'm-2' },
      { id: 'b', label: 'No', addedBy: 'm-2' },
    ],
    askAgents: false,
    closesAt: Date.now() + 3_600_000,
    createdBy: 'm-2',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    revision: 1,
    votes: [],
    tally: { result: 'no-votes', optionIds: [], tally: {}, voters: 0, people: 2 },
    settled: false,
    verified: true,
    uncounted: 0,
  };
}

describe('SidePane (the Work panel) and pane i18n copy', () => {
  beforeEach(() => {
    saveSidePanel('closed');
  });

  afterEach(() => {
    saveSidePanel('closed');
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

    expect(paneCopy.text().work.title).toBe('Activity');
    await i18n.setLang('pt-BR');
    expect(paneCopy.text().work.title).toBe('Atividade');
    await i18n.setLang('en-XA');
    expect(paneCopy.text().work.title).toContain('⟦');
  });

  async function setup() {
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
      members: [
        { id: 'm-1', name: 'Ada', role: 'human' },
        { id: 'm-2', name: 'Bia', role: 'human' },
      ],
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
    sidePanel.resetInMemory();
    await fixture.whenStable();
    const el = fixture.nativeElement as HTMLElement;
    const pane = el.querySelector<HTMLElement>('#browser-work')!;
    return {
      fixture,
      sidePanel,
      el,
      pane,
      press: async (selector: string) => {
        pane.querySelector<HTMLButtonElement>(selector)!.click();
        await fixture.whenStable();
      },
      texts: (selector: string) =>
        Array.from(pane.querySelectorAll(selector)).map(n => n.textContent?.replace(/\s+/g, ' ').trim()),
    };
  }

  it('opens on its four sections in one order, takes the focus, and gives it back on Escape', async () => {
    const { fixture, sidePanel, el, pane, texts } = await setup();
    expect(pane.hidden).toBe(true);
    const opener = el.querySelector<HTMLButtonElement>('#opener-btn')!;
    opener.focus();
    sidePanel.openHome('opener-btn');
    await fixture.whenStable();

    expect(pane.hidden).toBe(false);
    expect(document.activeElement).toBe(pane.querySelector('h2'));
    expect(texts('.mr-work-home__label').slice(0, 3)).toEqual(['Decisions', 'Tasks', 'Files']);
    expect(texts('.mr-work-home__count')).toEqual([]);
    expect(texts('.mr-work-home__empty')).toEqual(['Nothing is waiting for you.', 'Nobody is working on a task.']);

    pane.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await fixture.whenStable();
    expect(pane.hidden).toBe(true);
    expect(sidePanel.isOpen()).toBe(false);
    expect(document.activeElement).toBe(opener);
  });

  it('takes no focus when it opens with the room', async () => {
    const { fixture, sidePanel, pane } = await setup();
    (document.activeElement as HTMLElement | null)?.blur();
    saveSidePanel('home');
    sidePanel.restoreOnOpen(true, null);
    await fixture.whenStable();
    expect(pane.hidden).toBe(false);
    expect(pane.contains(document.activeElement)).toBe(false);
  });

  it('stays three lines a list however much is in the room, and says how much more there is', async () => {
    const { fixture, sidePanel, pane, press, texts } = await setup();
    const doing = Array.from({ length: 5 }, (_, i) => makeTask(`t-${String(i)}`, `Task ${String(i)}`, 'doing', i ? undefined : 'm-2'));
    const decisions = Array.from({ length: 5 }, (_, i) => makeDecision(`d-${String(i)}`, `Question ${String(i)}?`));
    TestBed.inject(BoardStore).apply(1, { tasks: doing, ops: [] });
    TestBed.inject(DecisionsStore).apply(1, decisions);
    TestBed.inject(AttentionStore).apply(1, decisions.map(decision => ({ kind: 'decision' as const, decision })));
    sidePanel.openHome();
    await fixture.whenStable();

    expect(texts('.mr-work-home__count')).toEqual(['5 open', '5 open']);
    expect(pane.querySelectorAll('[data-work-need]').length).toBe(3);
    expect(pane.querySelectorAll('[data-work-doing]').length).toBe(3);
    expect(texts('[data-work-doing]')[0]).toContain('Bia');
    expect(texts('.mr-work-home__more')).toEqual(['Show 2 more', '2 more in Tasks']);

    await press('.mr-work-home__more');
    expect(pane.querySelectorAll('[data-work-need]').length).toBe(5);
    expect(texts('.mr-work-home__more')[0]).toBe('Show fewer');

    await press('[data-work-need]');
    expect(sidePanel.panel()).toMatchObject({ kind: 'work', selectedWork: { kind: 'decision', key: decisions[0].key }, from: 'home' });
    expect(pane.querySelector('mr-work-home')).toBeNull();
    await press('[data-work-back]');
    expect(sidePanel.kind()).toBe('home');
    expect(document.activeElement).toBe(pane.querySelector('h2'));
  });

  it('shows a message that waits in the conversation, and clears the list', async () => {
    const { fixture, sidePanel, pane, press, texts } = await setup();
    const attention = TestBed.inject(AttentionStore);
    attention.apply(1, [
      { kind: 'message', id: 'msg-1', memberId: 'm-2', how: 'mention', at: Date.now() },
      { kind: 'message', id: 'msg-2', memberId: 'm-2', how: 'reply', at: Date.now() },
    ]);
    sidePanel.openHome();
    await fixture.whenStable();
    expect(texts('[data-work-need]')[0]).toContain('Bia');
    await press('[data-work-need]');
    expect(fixture.componentInstance.shown).toEqual(['msg-1']);
    expect(pane.querySelectorAll('[data-work-need]').length).toBe(1);
    await press('.mr-work-home__clear');
    expect(attention.count()).toBe(0);
    expect(pane.querySelectorAll('[data-work-need]').length).toBe(0);
  });

  it('turns to another section from the title of the one shown, and Escape in that list leaves the panel open', async () => {
    const { sidePanel } = await setup();
    const panel = TestBed.createComponent(DecisionsPanel);
    panel.componentRef.setInput('open', true);
    sidePanel.openDecisions();
    await panel.whenStable();
    const el = panel.nativeElement as HTMLElement;
    const title = el.querySelector<HTMLButtonElement>('[data-work-sections]')!;
    expect(title.textContent).toContain('Decisions');
    title.click();
    await panel.whenStable();
    const items = () => Array.from(document.querySelectorAll<HTMLElement>('.mr-work-nav__menu [data-work-section]'));
    expect(items().map(i => i.dataset['workSection']).slice(0, 3)).toEqual(['decisions', 'tasks', 'documents']);
    expect(items()[0].getAttribute('aria-current')).toBe('true');
    items()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await panel.whenStable();
    expect(sidePanel.kind()).toBe('decisions');
    title.click();
    await panel.whenStable();
    items()[1].click();
    await panel.whenStable();
    expect(sidePanel.kind()).toBe('tasks');
  });
});
