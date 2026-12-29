import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { Decision } from '@domain/browser/decisions';
import { DEFAULT_ROOM_SETTINGS } from '@domain/browser/protocol';
import axe from 'axe-core';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { Copy } from '../../../platform/i18n/copy';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { BoardStore } from '../../../state/room/board-store';
import { DecisionsStore } from '../../../state/room/decisions-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { DecisionCard, DecisionsPanel } from './decisions';

const ROOM = '44444444-4444-4444-8444-444444444445';

@Component({
  imports: [DecisionsPanel, DecisionCard],
  template: `
    <mr-decision-list [decisions]="decisions()" />
    @for (d of decisions(); track d.key) {
      <article mrDecisionCard [decision]="d" viewerId="m-1" ownerId="m-1"></article>
    }
  `,
})
class DecisionsBrowserHost {
  readonly decisions = signal<readonly Decision[]>([]);
}

describe('DecisionsPanel & DecisionCard (browser mode)', () => {
  afterEach(() => {
    document.documentElement.removeAttribute('data-theme');
  });

  it('renders scaleX tally bars (P-15), SVG close button (P-26), and passes light + dark axe', async () => {
    const plane: DataPlane = {
      isLocal: false,
      label: 'Test plane',
      start: () => Promise.resolve({ deviceId: 'd-1', recent: [], name: 'Ada' }),
      health: () => Promise.resolve({}),
      roomInfo: () => Promise.resolve({ title: 'Decisions Room', newcomers: 'since' as const }),
      roomOrigin: () => 'http://localhost',
      open: () => Promise.resolve(),
      close: () => Promise.resolve(),
      leave: () => undefined,
      forget: () => Promise.resolve([]),
      setView: () => undefined,
      page: () =>
        Promise.resolve({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
      command: () => Promise.resolve({}),
      session: () => Promise.resolve(undefined as never),
      avatars: { acquire: () => '', release: () => undefined },
      livePort: () => Promise.resolve(new MessageChannel().port1),
      setVisibility: () => undefined,
      events: () => () => undefined,
    };

    TestBed.configureTestingModule({
      imports: [DecisionsBrowserHost],
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        { provide: DATA_PLANE, useValue: plane },
        { provide: ROOM_ID, useValue: ROOM },
        RoomStore,
        DecisionsStore,
        BoardStore,
      ],
    });

    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces([...BOOT_NAMESPACES, 'room', 'pane']);
    TestBed.inject(Copy);

    const roomStore = TestBed.inject(RoomStore);
    roomStore.applyStatus(1, {
      title: 'Decisions Room',
      epoch: '1',
      hostOnline: true,
      memberId: 'm-1',
      ownerId: 'm-1',
      deviceId: 'd-1',
      requests: [],
      members: [{ id: 'm-1', name: 'Ada', role: 'human' }],
      devices: [],
      formerDevices: [],
      renames: [],
      settings: DEFAULT_ROOM_SETTINGS,
      historyForNewcomers: true,
      repositories: [],
      claims: [],
      agentInvites: [],
    });

    const now = Date.now();
    const dec: Decision = {
      id: 'msg-dec-1',
      key: 'dec-1',
      question: 'Ship scaleX tally bars?',
      context: '',
      mode: 'choice',
      state: 'open',
      options: [
        { id: 'opt-1', label: 'Yes', addedBy: 'm-1' },
        { id: 'opt-2', label: 'No', addedBy: 'm-1' },
      ],
      askAgents: false,
      closesAt: now + 3_600_000,
      createdBy: 'm-1',
      createdAt: now - 60_000,
      updatedAt: now - 60_000,
      revision: 1,
      votes: [
        {
          op: 'v-1',
          memberId: 'm-1',
          optionId: 'opt-1',
          comment: '',
          at: now - 10_000,
          counts: true,
        },
      ],
      tally: {
        result: 'decided',
        optionIds: ['opt-1'],
        tally: { 'opt-1': 1, 'opt-2': 0 },
        voters: 1,
        people: 1,
      },
      settled: false,
      verified: true,
      uncounted: 0,
    };
    const decMulti: Decision = {
      ...dec,
      id: 'msg-dec-2',
      key: 'dec-2',
      question: 'Pick supported runtimes',
      multiSelect: true,
      options: [
        { id: 'opt-1', label: 'Web', addedBy: 'm-1' },
        { id: 'opt-2', label: 'CLI', addedBy: 'm-1' },
        { id: 'opt-3', label: 'Desktop', addedBy: 'm-1' },
      ],
      votes: [
        {
          op: 'v-2',
          memberId: 'm-1',
          optionId: 'opt-1',
          optionIds: ['opt-1', 'opt-3'],
          comment: '',
          at: now - 5_000,
          counts: true,
        },
      ],
      tally: {
        result: 'draw',
        optionIds: ['opt-1', 'opt-3'],
        tally: { 'opt-1': 1, 'opt-2': 0, 'opt-3': 1 },
        voters: 1,
        people: 2,
      },
    };
    TestBed.inject(SidePanelStore).openDecisions();

    const fixture = TestBed.createComponent(DecisionsBrowserHost);
    fixture.componentInstance.decisions.set([dec, decMulti]);
    fixture.detectChanges();
    await fixture.whenStable();

    const hostEl = fixture.nativeElement as HTMLElement;
    const fill = hostEl.querySelector('.mr-decision-card__fill') as HTMLElement;
    expect(fill.style.getPropertyValue('--share')).toBe('1');
    expect(getComputedStyle(fill).transform).toContain('matrix');
    expect(hostEl.querySelector('aside[mrSidePanel] button[mrButton] svg')).not.toBeNull();
    const multiChecks = hostEl.querySelectorAll('#decision-dec-2 button[role="checkbox"]');
    expect(multiChecks.length).toBe(3);
    expect(Array.from(multiChecks).map(c => c.getAttribute('aria-checked'))).toEqual(['true', 'false', 'true']);

    const lightAxe = await axe.run(hostEl);
    expect(lightAxe.violations.filter(v => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);

    document.documentElement.setAttribute('data-theme', 'dark');
    await Promise.all(document.getAnimations().map(a => a.finished));
    fixture.detectChanges();
    await fixture.whenStable();
    const darkAxe = await axe.run(hostEl);
    expect(darkAxe.violations.filter(v => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);
  });
});
