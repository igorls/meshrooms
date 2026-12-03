import { Component, computed, signal } from '@angular/core';
import { TestBed, type ComponentFixture } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { AttentionStore, type AttentionState } from '../../state/room/attention-store';
import { RoomStore } from '../../state/room/room-store';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { Inbox } from './inbox';

const ROOM_A = '11111111-1111-4111-8111-111111111111';
const ROOM_B = '22222222-2222-4222-8222-222222222222';
const ROOM_C = '33333333-3333-4333-8333-333333333333';

function createStubPlane(): DataPlane {
  return {
    isLocal: false,
    label: 'Meshrooms',
    start: async () => ({ deviceId: 'dev-1', recent: [], name: 'Ada' }),
    health: async () => ({}),
    roomInfo: async () => ({ title: 'Room' }),
    roomOrigin: () => 'http://localhost',
    open: async () => undefined,
    close: async () => undefined,
    leave: () => undefined,
    forget: async () => [],
    setView: () => undefined,
    page: async () => ({ ops: [], window: { hasOlder: false, hasNewer: false, newerUnread: 0 } }),
    command: async () => ({}),
    session: async () => undefined as never,
    avatars: { acquire: () => '', release: () => undefined },
    livePort: async () => new MessageChannel().port1,
    setVisibility: () => undefined,
    events: () => () => undefined,
  };
}

const NOW = Date.now();

const attention = signal<AttentionState>({ messages: [], decisions: [], tasks: [] });
const seen: string[][] = [];
let cleared = 0;

const attentionStub = {
  attention,
  count: computed(() => {
    const a = attention();
    return a.messages.length + a.decisions.length + a.tasks.length;
  }),
  markSeen: (marks: readonly string[]) => {
    seen.push([...marks]);
  },
  clearAll: () => {
    cleared++;
  },
};

const roomStub = {
  members: signal([
    { id: 'm-igor', name: 'Igor', role: 'human' },
    { id: 'm-sol', name: 'Sol', role: 'agent' },
  ]),
};

/** The bell inside a room: the room's own stores are in reach, as they are under the room page. */
@Component({
  imports: [Inbox],
  providers: [
    { provide: AttentionStore, useValue: attentionStub },
    { provide: RoomStore, useValue: roomStub },
  ],
  template: `
    <mr-inbox
      [roomId]="roomId"
      roomTitle="Core Team"
      (openMessage)="opened.push('message:' + $event)"
      (openThread)="opened.push('thread:' + $event)"
      (openDecision)="opened.push('decision:' + $event)"
      (openTask)="opened.push('task:' + $event)"
    />
  `,
})
class InRoomHost {
  readonly roomId = ROOM_A;
  readonly opened: string[] = [];
}

/** The bell on the rooms page: no room is open, so only the counts speak. */
@Component({
  imports: [Inbox],
  template: `<mr-inbox surface="rail" />`,
})
class HomeHost {}

/** Where a row for another room leads: the router only has to find the room's route. */
@Component({ template: '' })
class RoomStub {}

const panel = (): HTMLElement | null => document.querySelector('.mr-inbox__panel');
const rows = (): HTMLElement[] =>
  Array.from(document.querySelectorAll<HTMLElement>('[data-inbox-item]'));
const texts = (selector: string): string[] =>
  Array.from(document.querySelectorAll(selector)).map((el) => el.textContent.trim());

async function gone(): Promise<void> {
  await expect.poll(() => panel(), { timeout: 2000 }).toBeNull();
}

describe('mr-inbox', () => {
  let fixture: ComponentFixture<unknown>;

  beforeEach(async () => {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        provideRouter([{ path: 'r/:id', component: RoomStub }]),
        { provide: DATA_PLANE, useValue: createStubPlane() },
      ],
    });
    await TestBed.inject(TranslationService).ensureNamespaces([...BOOT_NAMESPACES, 'inbox']);
    attention.set({ messages: [], decisions: [], tasks: [] });
    seen.length = 0;
    cleared = 0;
  });

  afterEach(() => {
    fixture.destroy();
    (fixture.nativeElement as HTMLElement).remove();
  });

  async function mount<T>(host: new () => T): Promise<ComponentFixture<T>> {
    const created = TestBed.createComponent(host);
    fixture = created;
    document.body.appendChild(created.nativeElement);
    await created.whenStable();
    return created;
  }

  function bell(): HTMLButtonElement {
    return (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('[data-inbox]')!;
  }

  it('is quiet with nothing waiting, and says so when opened', async () => {
    await mount(HomeHost);
    expect(bell().querySelector('.mr-inbox__badge')).toBeNull();
    expect(bell().getAttribute('aria-label')).toBe('Needs you');

    bell().click();
    await fixture.whenStable();
    expect(panel()?.querySelector('.mr-inbox__empty-title')?.textContent).toContain(
      'all caught up',
    );
    expect(rows()).toEqual([]);
  });

  it('lists the open room row by row under its topics, then the other rooms that need the person', async () => {
    attention.set({
      messages: [
        { id: 'msg-1', memberId: 'm-igor', how: 'mention', at: NOW - 60_000 },
        {
          id: 'msg-2',
          memberId: 'm-sol',
          how: 'needs-human',
          at: NOW - 30_000,
          threadId: 'task:t-9',
        },
        { id: 'msg-3', memberId: 'm-gone', how: 'reply', at: NOW - 10_000 },
      ],
      decisions: [],
      tasks: [],
    });
    const rooms = TestBed.inject(RoomsStore);
    // The open room's own digest says how each message opens and which topic it is under.
    rooms.applyDigests({
      [ROOM_A]: {
        memberId: 'me',
        items: [
          {
            kind: 'message',
            id: 'msg-1',
            memberId: 'm-igor',
            name: 'Igor',
            how: 'mention',
            at: NOW - 60_000,
            excerpt: 'Can you look at the avatar spacing?',
          },
          {
            kind: 'message',
            id: 'msg-2',
            memberId: 'm-sol',
            name: 'Sol',
            how: 'needs-human',
            at: NOW - 30_000,
            threadId: 'task:t-9',
            topicTag: 'design/tooltips',
          },
          {
            kind: 'message',
            id: 'msg-3',
            memberId: 'm-gone',
            name: '',
            how: 'reply',
            at: NOW - 10_000,
            topicTag: 'design/tooltips',
          },
        ],
      },
    });
    rooms.applyRecent([
      { id: ROOM_A, title: 'Core Team' },
      { id: ROOM_B, title: 'Skaldheim' },
      { id: ROOM_C, title: 'Quiet corner' },
    ]);
    rooms.applyCounts({
      // The open room's own count is not repeated: its rows already say it.
      [ROOM_A]: { unread: 40, mentions: 9 },
      [ROOM_B]: { unread: 12, mentions: 2, waiting: [{ id: 'r1', name: 'Grace', kind: 'person' }] },
      [ROOM_C]: { unread: 5, mentions: 0 },
    });
    await mount(InRoomHost);

    expect(bell().querySelector('.mr-inbox__badge')?.textContent.trim()).toBe('6');
    expect(bell().getAttribute('aria-label')).toBe('Needs you: 6 items');

    bell().click();
    await fixture.whenStable();

    expect(panel()?.getAttribute('role')).toBe('dialog');
    await expect.poll(() => document.activeElement).toBe(panel());
    expect(texts('.mr-inbox__room-title')).toEqual(['Core Team', 'Skaldheim']);
    expect(texts('.mr-inbox__topic')).toEqual(['#design › tooltips']);
    expect(texts('.mr-inbox__what')).toEqual([
      'Igor mentioned you',
      'Sol needs your input',
      'Former member replied to you',
      'Grace asked to join',
      '2 messages for you',
    ]);
    expect(texts('.mr-inbox__detail')[0]).toBe('Can you look at the avatar spacing?');
    // Rows of the open room act in place; rows of another room are links into it.
    expect(rows().map((row) => row.tagName)).toEqual(['BUTTON', 'BUTTON', 'BUTTON', 'A', 'A']);
    expect(rows()[3].getAttribute('href')).toBe(`/r/${ROOM_B}`);
  });

  it('shows what a row is about, marks it seen and closes; the arrow keys walk the rows', async () => {
    attention.set({
      messages: [
        { id: 'msg-1', memberId: 'm-igor', how: 'mention', at: NOW - 60_000 },
        {
          id: 'msg-2',
          memberId: 'm-sol',
          how: 'needs-human',
          at: NOW - 30_000,
          threadId: 'task:t-9',
        },
      ],
      decisions: [],
      tasks: [],
    });
    const host = await mount(InRoomHost);

    bell().click();
    await fixture.whenStable();
    panel()!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    expect(document.activeElement).toBe(rows()[0]);
    rows()[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(document.activeElement).toBe(rows()[1]);

    rows()[1].click();
    await fixture.whenStable();
    expect(host.componentInstance.opened).toEqual(['thread:task:t-9']);
    expect(seen).toEqual([['message:msg-2']]);
    await gone();

    bell().click();
    await fixture.whenStable();
    rows()[0].click();
    await fixture.whenStable();
    expect(host.componentInstance.opened).toEqual(['thread:task:t-9', 'message:msg-1']);
    await gone();
  });

  it('clears the open room, and Escape closes the panel and gives the focus back to the bell', async () => {
    attention.set({
      messages: [{ id: 'msg-1', memberId: 'm-igor', how: 'mention', at: NOW - 60_000 }],
      decisions: [],
      tasks: [],
    });
    await mount(InRoomHost);

    bell().click();
    await fixture.whenStable();
    document.querySelector<HTMLButtonElement>('.mr-inbox__clear')!.click();
    expect(cleared).toBe(1);

    await expect.poll(() => document.activeElement).toBe(panel());
    panel()!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
    );
    await fixture.whenStable();
    await gone();
    expect(document.activeElement).toBe(bell());
    expect(bell().getAttribute('aria-expanded')).toBe('false');
  });

  it("lists another room's own rows from its digest, opens the room at the row and marks it seen", async () => {
    const rooms = TestBed.inject(RoomsStore);
    rooms.applyRecent([{ id: ROOM_B, title: 'Skaldheim' }]);
    rooms.applyCounts({ [ROOM_B]: { unread: 12, mentions: 1 } });
    rooms.applyDigests({
      [ROOM_B]: {
        memberId: 'me',
        items: [
          {
            kind: 'message',
            id: 'b-1',
            memberId: 'm-wren',
            name: 'Wren',
            how: 'mention',
            at: NOW - 60_000,
            topicTag: 'launch',
            excerpt: 'Ready to ship?',
          },
          {
            kind: 'decision',
            key: 'm-wren:d1',
            question: 'Ship Friday?',
            at: NOW - 120_000,
            closesAt: null,
          },
          {
            kind: 'task',
            id: 't-1',
            title: 'Write the notes',
            mark: 'task:t-1@3',
            memberId: 'm-wren',
            name: 'Wren',
            at: NOW - 90_000,
          },
        ],
      },
    });
    await mount(HomeHost);

    // The room list's number for the room is the digest's: the bell, the list and the room agree.
    expect(rooms.counts()[ROOM_B].mentions).toBe(3);
    expect(bell().querySelector('.mr-inbox__badge')?.textContent.trim()).toBe('3');

    bell().click();
    await fixture.whenStable();
    expect(texts('.mr-inbox__topic')).toEqual(['#launch']);
    expect(texts('.mr-inbox__what')).toEqual([
      'Vote on “Ship Friday?”',
      'Review “Write the notes”',
      'Wren mentioned you',
    ]);
    expect(texts('.mr-inbox__detail')).toEqual([
      'A decision is waiting for your vote',
      'Done by Wren',
      'Ready to ship?',
    ]);
    expect(
      rows().every((row) => row.tagName === 'A' && row.getAttribute('href') === `/r/${ROOM_B}`),
    ).toBe(true);

    rows()[2].click();
    await fixture.whenStable();
    expect(rooms.openTarget()).toEqual({ roomId: ROOM_B, kind: 'message', id: 'b-1' });
    // The room takes what it was asked to show exactly once.
    expect(rooms.takeOpenTarget(ROOM_A)).toBeNull();
    expect(rooms.takeOpenTarget(ROOM_B)).toEqual({ roomId: ROOM_B, kind: 'message', id: 'b-1' });
    expect(rooms.openTarget()).toBeNull();
    expect(rooms.counts()[ROOM_B].mentions).toBe(2);
    await gone();
    expect(bell().querySelector('.mr-inbox__badge')?.textContent.trim()).toBe('2');

    // Clear marks what can be marked seen from here; a vote still has to be cast.
    bell().click();
    await fixture.whenStable();
    document.querySelector<HTMLButtonElement>('.mr-inbox__clear')!.click();
    await fixture.whenStable();
    expect(texts('.mr-inbox__what')).toEqual(['Vote on “Ship Friday?”']);
    expect(rooms.counts()[ROOM_B].mentions).toBe(1);
  });
});
