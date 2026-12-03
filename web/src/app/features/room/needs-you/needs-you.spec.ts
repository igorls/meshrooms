import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import type { Decision } from '@domain/browser/decisions';
import type { BrowserMember } from '@domain/browser/protocol';
import type { Task } from '@domain/collab';
import { BOOT_NAMESPACES } from '../../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../../data-plane/data-plane';
import { loadCatalog } from '../../../platform/i18n/catalog-loader';
import { PrefsStore } from '../../../state/prefs/prefs-store';
import { ROOM_ID } from '../../../state/room/room-context';
import { RoomStore } from '../../../state/room/room-store';
import { AttentionStore, roleVacantMark, type AttentionState } from '../../../state/room/attention-store';
import { AttentionChip, NeedsYou } from './needs-you';

@Component({
  imports: [NeedsYou],
  template: `
    <mr-needs-you
      [attention]="attention()"
      [members]="members()"
      (openMessage)="openedMessages.push($event)"
      (openDecision)="openedDecisions.push($event.id)"
      (openTask)="openedTasks.push($event.id)"
      (openRoles)="openedRoles = openedRoles + 1"
      (clearAll)="cleared = cleared + 1"
    />
  `,
})
class NeedsYouHost {
  readonly attention = signal<AttentionState>({ messages: [], decisions: [], tasks: [] });
  readonly members = signal<readonly BrowserMember[]>([
    { id: 'm-ada', name: 'Ada', role: 'agent' },
    { id: 'm-grace', name: 'Grace', role: 'human' },
  ]);

  readonly openedMessages: string[] = [];
  readonly openedDecisions: string[] = [];
  readonly openedTasks: string[] = [];
  openedRoles = 0;
  cleared = 0;
}

describe('mr-needs-you', () => {
  async function setup() {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    vi.setSystemTime(new Date('2026-11-28T12:00:00Z'));
    const fakePlane = {
      isLocal: false,
      label: 'test',
      events: () => () => undefined,
      setVisibility: () => undefined,
    } as unknown as DataPlane;
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
        }),
        { provide: DATA_PLANE, useValue: fakePlane },
        { provide: ROOM_ID, useValue: 'room-needs-you-spec' },
        RoomStore,
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'mesh']);
    const fixture = TestBed.createComponent(NeedsYouHost);
    await fixture.whenStable();
    return { fixture, roomStore: TestBed.inject(RoomStore) };
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('renders message, decision, and task chips, emits actions, and rate-limits polite announcements to 30s', async () => {
    const { fixture } = await setup();
    const host = fixture.componentInstance;
    const now = Date.now();

    const dec: Decision = {
      key: 'm-grace:d-1',
      id: 'd-1',
      question: 'Ship M4?',
      context: '',
      state: 'open',
      mode: 'choice',
      askAgents: false,
      closesAt: null,
      createdAt: now - 10_000,
      updatedAt: now - 10_000,
      revision: 1,
      createdBy: 'm-grace',
      options: [
        { id: 'o-1', label: 'Yes', addedBy: 'm-grace' },
        { id: 'o-2', label: 'No', addedBy: 'm-grace' },
      ],
      votes: [],
      tally: { result: 'no-votes', optionIds: [], tally: {}, voters: 0, people: 1 },
      settled: false,
      verified: true,
      uncounted: 0,
    };
    const task: Task = {
      id: 't-1',
      title: 'Fix CSS logical properties',
      notes: '',
      status: 'done',
      assigneeId: 'm-ada',
      finished: { by: 'm-ada', at: new Date(now - 5_000).toISOString(), revision: 2 },
      createdBy: 'm-grace',
      updatedBy: 'm-ada',
      updatedAt: new Date(now - 5_000).toISOString(),
      revision: 2,
    };

    host.attention.set({
      messages: [],
      decisions: [dec],
      tasks: [],
    });
    await fixture.whenStable();

    const status = fixture.nativeElement.querySelector('[aria-live="polite"]') as HTMLElement;
    expect(status.textContent).toContain('1 thing needs you');

    vi.advanceTimersByTime(10_000);
    host.attention.set({ messages: [], decisions: [dec], tasks: [task] });
    await fixture.whenStable();
    expect(status.textContent).toContain('1 thing needs you');

    vi.advanceTimersByTime(25_000);
    host.attention.set({
      messages: [{ id: 'msg-1', memberId: 'm-ada', how: 'mention' }],
      decisions: [dec],
      tasks: [task],
    });
    await fixture.whenStable();
    expect(status.textContent).toContain('3 things need you');

    const chips = fixture.nativeElement.querySelectorAll('mr-attention-chip button');
    expect(chips.length).toBe(3);

    (chips[0] as HTMLButtonElement).click();
    (chips[1] as HTMLButtonElement).click();
    (chips[2] as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(host.openedMessages).toEqual(['msg-1']);
    expect(host.openedDecisions).toEqual(['d-1']);
    expect(host.openedTasks).toEqual(['t-1']);

    const clearBtn = fixture.nativeElement.querySelector('.mr-needs-you__clear') as HTMLButtonElement;
    clearBtn.click();
    await fixture.whenStable();
    expect(host.cleared).toBe(1);
  });

  it('renders vacant-Curator chip with role-accurate tooltip (Rules for host vs Members for operator) and emits openRoles', async () => {
    const { fixture, roomStore } = await setup();
    const host = fixture.componentInstance;
    const now = Date.now();

    roomStore.applyStatus(1, { memberId: 'm-grace', ownerId: 'm-host' });
    host.attention.set({
      messages: [],
      decisions: [],
      tasks: [],
      roles: [{ role: 'curator', mode: 'auto', epoch: 0, sinceAt: now }],
    });
    await fixture.whenStable();

    const chips = fixture.nativeElement.querySelectorAll('mr-attention-chip button');
    expect(chips.length).toBe(1);
    const chipBtn = chips[0] as HTMLButtonElement;
    const chipCmp = fixture.debugElement.query(By.directive(AttentionChip)).componentInstance as AttentionChip;
    expect(chipBtn.textContent).toContain('Curator vacant');
    expect(chipCmp.chip().title).toContain('Members');

    roomStore.applyStatus(2, { memberId: 'm-host', ownerId: 'm-host' });
    await fixture.whenStable();
    expect(chipCmp.chip().title).toContain('Rules');

    chipBtn.click();
    await fixture.whenStable();
    expect(host.openedRoles).toBe(1);
  });
});

describe('AttentionStore role-vacant epoch seen tracking', () => {
  it('persists Curator lease epoch across reloads so seen marks stay dismissed and re-alert only on newer epochs or manual vacancy', () => {
    const roomId = `room-roles-attn-${String(Date.now())}`;
    const fakePlane = {
      isLocal: false,
      label: 'test',
      events: () => () => undefined,
      setVisibility: () => undefined,
    } as unknown as DataPlane;

    const createStore = () => {
      TestBed.resetTestingModule();
      TestBed.configureTestingModule({
        providers: [
          { provide: DATA_PLANE, useValue: fakePlane },
          { provide: ROOM_ID, useValue: roomId },
          PrefsStore,
          RoomStore,
          AttentionStore,
        ],
      });
      return {
        room: TestBed.inject(RoomStore),
        store: TestBed.inject(AttentionStore),
      };
    };

    const now = Date.now();
    const first = createStore();
    // Observe active lease epoch 2 -> persisted via PrefsStore
    first.room.applyStatus(1, {
      roleLeases: [{ role: 'curator', memberId: 'm-ada', epoch: 2, at: now, until: now + 60_000 }],
    });
    first.store.apply(1, [{ kind: 'role-vacant', role: 'curator', mode: 'auto', epoch: 2, sinceAt: now }]);
    expect(first.store.count()).toBe(1);
    first.store.markSeen([roleVacantMark('curator', 2, 'auto')]);
    expect(first.store.count()).toBe(0);

    // Simulated reload: fresh AttentionStore starts with persisted epoch 2, so stale epoch 0 candidate stays dismissed
    const reloaded = createStore();
    reloaded.store.apply(1, [{ kind: 'role-vacant', role: 'curator', mode: 'auto', epoch: 0, sinceAt: now + 5_000 }]);
    expect(reloaded.store.count()).toBe(0);

    // New vacancy at epoch 3 re-alerts
    reloaded.store.apply(2, [{ kind: 'role-vacant', role: 'curator', mode: 'auto', epoch: 3, sinceAt: now + 60_000 }]);
    expect(reloaded.store.count()).toBe(1);
    expect(reloaded.store.attention().roles).toEqual([
      { role: 'curator', mode: 'auto', epoch: 3, sinceAt: now + 60_000 },
    ]);

    // Manual pinned-agent vacancy has distinct seen mark from auto vacancy
    reloaded.store.clearAll();
    expect(reloaded.store.count()).toBe(0);
    reloaded.store.apply(3, [
      {
        kind: 'role-vacant',
        role: 'curator',
        mode: 'manual',
        pinnedMemberId: 'm-ada',
        epoch: 3,
        sinceAt: now + 90_000,
      },
    ]);
    expect(reloaded.store.count()).toBe(1);
    reloaded.store.clearAll();
    expect(reloaded.store.count()).toBe(0);
  });
});
