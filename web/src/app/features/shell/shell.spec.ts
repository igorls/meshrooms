import { ApplicationRef } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { By } from '@angular/platform-browser';
import { Router, provideRouter } from '@angular/router';
import { provideTranslation, TranslationService } from '@angular-translation-service/core';
import { vi } from 'vitest';
import { BOOT_NAMESPACES } from '../../../i18n/catalog.generated';
import { loadCatalog } from '../../platform/i18n/catalog-loader';
import { ThemeStore } from '../../platform/theme-store';
import { DATA_PLANE, type DataPlane } from '../../data-plane/data-plane';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { DialogService } from '../../ui/dialog/dialog';
import { Tooltip } from '../../ui/tooltip/tooltip';
import { BannerStack, SUCCESS_NOTICE_DURATION_MS } from './banner-stack';
import { LocalePicker } from './locale-picker';
import { RailPresence } from './rail-presence';
import { RoomBadges } from './room-badges';
import { openRoomJumpDialog, type RoomJumpData } from './room-jump-dialog';
import { matchesRoomQuery, roomMonogram, roomTone } from './room-monogram';
import { RoomNav } from './room-nav';
import { RoomsShell } from './rooms-shell';
import { SelfCard } from './self-card';
import { ThemePicker } from './theme-picker';
import { DarkPalettePicker } from './dark-palette-picker';

const ROOM_A = '11111111-1111-4111-8111-111111111111';
const ROOM_B = '22222222-2222-4222-8222-222222222222';
const ROOM_C = '33333333-3333-4333-8333-333333333333';
const ROOM_D = '44444444-4444-4444-8444-444444444444';

/** The trimmed text of each child element (Angular drops whitespace between elements, so textContent runs words together). */
function childTexts(el: Element): string[] {
  return Array.from(el.children)
    .map(child => child.textContent?.trim() ?? '')
    .filter(Boolean);
}

function stubDialogAndScroll(): void {
  if (typeof Element.prototype.scrollIntoView !== 'function') {
    Element.prototype.scrollIntoView = function scrollIntoView() {
      return undefined;
    };
  }
  if (typeof HTMLDialogElement !== 'undefined' && typeof HTMLDialogElement.prototype.showModal !== 'function') {
    HTMLDialogElement.prototype.showModal = function showModal() {
      this.setAttribute('open', '');
    };
    HTMLDialogElement.prototype.close = function close() {
      this.removeAttribute('open');
    };
  }
}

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

describe('M1 Shell components', () => {
  beforeEach(async () => {
    TestBed.configureTestingModule({
      providers: [
        provideTranslation({
          defaultLang: 'en',
          supportedLangs: ['en', 'pt-BR'],
          coreNamespaces: [...BOOT_NAMESPACES],
          loader: loadCatalog,
          detectLanguage: false,
        }),
        provideRouter([]),
        { provide: DATA_PLANE, useValue: createStubPlane() },
      ],
    });
    const i18n = TestBed.inject(TranslationService);
    await i18n.ensureNamespaces([...BOOT_NAMESPACES, 'inbox']);
  });

  it('renders custom mr-select without native <select> in LocalePicker and ThemePicker', async () => {
    const localeFixture = TestBed.createComponent(LocalePicker);
    const themeFixture = TestBed.createComponent(ThemePicker);
    await localeFixture.whenStable();
    await themeFixture.whenStable();

    expect(localeFixture.nativeElement.querySelector('select')).toBeNull();
    expect(themeFixture.nativeElement.querySelector('select')).toBeNull();
    expect(localeFixture.nativeElement.querySelector('mr-select')).toBeTruthy();
    expect(themeFixture.nativeElement.querySelector('mr-select')).toBeTruthy();

    const themeStore = TestBed.inject(ThemeStore);
    themeStore.choose('dark');
    await themeFixture.whenStable();
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark');
    themeStore.choose('system');
    await themeFixture.whenStable();
    expect(document.documentElement.hasAttribute('data-theme')).toBe(false);
  });

  it('puts the chosen dark palette on the document and counts it as a change of appearance', async () => {
    const fixture = TestBed.createComponent(DarkPalettePicker);
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('mr-select')).toBeTruthy();

    const themeStore = TestBed.inject(ThemeStore);
    themeStore.choose('dark');
    expect(themeStore.darkPalette()).toBe('navy');
    themeStore.chooseDarkPalette('graphite');
    await fixture.whenStable();
    expect(document.documentElement.getAttribute('data-dark-palette')).toBe('graphite');
    expect(themeStore.resolved()).toBe('dark');
    expect(themeStore.appearance()).toBe('graphite');

    themeStore.choose('light');
    expect(themeStore.appearance()).toBe('light');

    themeStore.chooseDarkPalette('navy');
    themeStore.choose('system');
    await fixture.whenStable();
    expect(document.documentElement.hasAttribute('data-dark-palette')).toBe(false);
  });

  it('renders unread, mention, and waiting badges with screen-reader labels', async () => {
    const fixture = TestBed.createComponent(RoomBadges);
    fixture.componentRef.setInput('count', {
      unread: 120,
      mentions: 2,
      waiting: [{ id: 'r1', name: 'Grace', kind: 'person' }],
    });
    await fixture.whenStable();

    const el = fixture.nativeElement as HTMLElement;
    expect(el.textContent).toContain('99+');
    expect(el.textContent).toContain('120 unread, 2 mentions');
    expect(el.textContent).toContain('1 waiting to join');
  });

  it('auto-dismisses success notices after 6s while pausing on hover/focus and keeping errors persistent (P-11)', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T12:00:00.000Z'));
    try {
      const fixture = TestBed.createComponent(BannerStack);
      let dismissed = 0;
      fixture.componentInstance.dismissNotice.subscribe(() => {
        dismissed += 1;
      });
      fixture.componentRef.setInput('notice', 'Room updated');
      fixture.componentRef.setInput('errorMessage', 'Something went wrong');
      TestBed.tick();

      const el = fixture.nativeElement as HTMLElement;
      const noticeEl = () => el.querySelector('.mr-notice--success');
      const errorEl = () => el.querySelector('.mr-notice--error');
      expect(noticeEl()?.textContent).toContain('Room updated');
      expect(errorEl()?.textContent).toContain('Something went wrong');

      vi.advanceTimersByTime(3_000);
      TestBed.tick();
      expect(noticeEl()).toBeTruthy();

      noticeEl()!.dispatchEvent(new Event('pointerenter'));
      vi.advanceTimersByTime(10_000);
      TestBed.tick();
      expect(noticeEl()).toBeTruthy();
      expect(dismissed).toBe(0);

      noticeEl()!.dispatchEvent(new Event('pointerleave'));
      vi.advanceTimersByTime(SUCCESS_NOTICE_DURATION_MS);
      TestBed.tick();
      expect(noticeEl()).toBeNull();
      expect(dismissed).toBe(1);
      expect(errorEl()).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  describe('Live Gate Board rail', () => {
    beforeEach(() => {
      stubDialogAndScroll();
    });

    afterEach(() => {
      for (const dialog of Array.from(document.querySelectorAll('mr-dialog-host, dialog[mrDialog]'))) dialog.remove();
    });

    it('builds distinct two-letter monograms, stable tones and accent-insensitive matches', () => {
      expect(roomMonogram('Core Team')).toBe('CT');
      expect(roomMonogram('Core testing with Wren')).toBe('CT');
      expect(roomMonogram('Launch checklist')).toBe('LC');
      expect(roomMonogram('Northstar')).toBe('NO');
      expect(roomMonogram('  [beta]  sandbox ')).toBe('BS');
      expect(roomMonogram('ação rápida')).toBe('AR');
      expect(roomMonogram('   ')).toBe('#');
      expect(roomMonogram('🚀')).toBe('#');

      const tone = roomTone(ROOM_A);
      expect(tone).toBeGreaterThanOrEqual(0);
      expect(tone).toBeLessThan(6);
      expect(roomTone(ROOM_A)).toBe(tone);
      expect(new Set([ROOM_A, ROOM_B, ROOM_C, ROOM_D, 'x', 'y', 'z'].map(roomTone)).size).toBeGreaterThan(1);

      expect(matchesRoomQuery('São Paulo planning', 'sao plan')).toBe(true);
      expect(matchesRoomQuery('Core Team', 'team core')).toBe(true);
      expect(matchesRoomQuery('Core Team', 'launch')).toBe(false);
      expect(matchesRoomQuery('Core Team', '   ')).toBe(true);
    });

    it('keeps rooms in stable order with in-place attention state, second-line status, monograms, tones and tooltips', async () => {
      const fixture = TestBed.createComponent(RoomNav);
      fixture.componentRef.setInput('rooms', [
        { id: ROOM_A, title: 'Core Team' },
        { id: ROOM_B, title: 'Testing with Wren' },
        { id: ROOM_C, title: 'Launch checklist' },
        { id: ROOM_D, title: 'Quiet corner' },
      ]);
      fixture.componentRef.setInput('openRoomId', ROOM_A);
      fixture.componentRef.setInput('counts', {
        [ROOM_A]: { unread: 9, mentions: 9 },
        [ROOM_B]: { unread: 3, mentions: 2, waiting: [{ id: 'r1', name: 'Grace', kind: 'person' }] },
        [ROOM_C]: { unread: 4, mentions: 0 },
      });
      fixture.componentRef.setInput('shortcutLabel', 'Ctrl+K');
      await fixture.whenStable();

      const el = fixture.nativeElement as HTMLElement;
      const headings = Array.from(el.querySelectorAll('.mr-room-nav__heading')).map(childTexts);
      expect(headings).toEqual([['Your rooms', '1']]);
      expect(el.querySelector('.mr-room-nav__divider')).toBeNull();

      const rooms = Array.from(el.querySelectorAll<HTMLAnchorElement>('a.mr-room-nav__room'));
      expect(rooms.map(a => a.querySelector('.mr-room-nav__label')?.textContent?.trim())).toEqual([
        'Core Team',
        'Testing with Wren',
        'Launch checklist',
        'Quiet corner',
      ]);
      expect(rooms.map(a => a.querySelector('.mr-room-nav__mono')?.textContent?.trim())).toEqual(['CT', 'TW', 'LC', 'QC']);
      expect(rooms[1].querySelector('.mr-room-nav__mono')?.getAttribute('data-tone')).toBe(String(roomTone(ROOM_B)));
      // In the wide rail the sign is the cap, lit for the open room and for rooms with something new; a quiet room's rests.
      const glyphs = rooms.map(a => a.querySelector('mr-room-glyph')!);
      expect(glyphs.every(g => !g.classList.contains('is-tile') && g.classList.contains('is-on-rail'))).toBe(true);
      expect(glyphs.map(g => g.classList.contains('is-resting'))).toEqual([false, false, false, true]);
      // Folded, each becomes the tile with the room's initials.
      fixture.componentRef.setInput('collapsed', true);
      await fixture.whenStable();
      expect(glyphs.every(g => g.classList.contains('is-tile'))).toBe(true);
      fixture.componentRef.setInput('collapsed', false);
      await fixture.whenStable();
      // The open room never counts as needing you, and quiet rooms stay on one line.
      expect(rooms[0].getAttribute('aria-current')).toBe('page');
      expect(rooms[0].classList).not.toContain('needs-you');
      expect(rooms[0].querySelector('.mr-room-nav__status')).toBeNull();
      // Attention renders in place on ROOM_B without moving it above ROOM_A.
      expect(rooms[1].classList).toContain('needs-you');
      expect(rooms[1].querySelector('.mr-room-nav__status-text')?.textContent).toContain('1 join request · 2 for you');
      expect(rooms[1].querySelector('mr-room-badges')?.textContent).toContain('1 waiting to join');
      expect(rooms[2].querySelector('.mr-room-nav__status')?.textContent).toContain('4 unread');
      expect(rooms[3].querySelector('.mr-room-nav__status')).toBeNull();
      expect(el.querySelector('.mr-room-nav__kbd')?.textContent).toContain('Ctrl+K');

      // Each row's tooltip spells its numbers out; a quiet room in the wide rail has none.
      const tips = fixture.debugElement
        .queryAll(By.css('a.mr-room-nav__room'))
        .map(row => row.injector.get(Tooltip).text());
      expect(tips).toEqual([
        null,
        'Testing with Wren\n3 unread messages. 2 things here need you (mentions, replies, votes or finished tasks). 1 join request is waiting for you.',
        'Launch checklist\n4 unread messages.',
        null,
      ]);
      expect(rooms.every(a => !a.hasAttribute('title'))).toBe(true);

      const countTip = fixture.debugElement.query(By.css('.mr-room-nav__heading-count')).injector.get(Tooltip).text();
      expect(countTip).toContain('Rooms where something waits for you');

      fixture.componentRef.setInput('counts', {});
      await fixture.whenStable();
      expect(Array.from(el.querySelectorAll('.mr-room-nav__heading')).map(childTexts)).toEqual([['Your rooms']]);
      expect(el.querySelector('.mr-room-nav__heading-count')).toBeNull();
    });

    it('never reorders sidebar rooms when mentions arrive, clear, or when switching to a room that needs you', async () => {
      const store = TestBed.inject(RoomsStore);
      store.applyRecent([
        { id: ROOM_A, title: 'Core Team' },
        { id: ROOM_B, title: 'Testing with Wren' },
        { id: ROOM_C, title: 'Launch checklist' },
        { id: ROOM_D, title: 'Quiet corner' },
      ]);
      const fixture = TestBed.createComponent(RoomsShell);
      fixture.componentRef.setInput('joined', true);
      fixture.componentRef.setInput('openRoomId', ROOM_A);
      fixture.componentRef.setInput('roomTitle', 'Core Team');
      await fixture.whenStable();

      const el = fixture.nativeElement as HTMLElement;
      const expectedOrder = ['Core Team', 'Testing with Wren', 'Launch checklist', 'Quiet corner'];
      const roomLabels = () =>
        Array.from(el.querySelectorAll<HTMLAnchorElement>('a.mr-room-nav__room')).map(
          a => a.querySelector('.mr-room-nav__label')?.textContent?.trim()
        );
      const roomLinks = () => Array.from(el.querySelectorAll<HTMLAnchorElement>('a.mr-room-nav__room'));

      expect(roomLabels()).toEqual(expectedOrder);
      expect(el.querySelectorAll('.mr-room-nav__heading').length).toBe(1);

      // Mentions and a join request arrive in ROOM_C and ROOM_D while ROOM_A is open.
      store.applyCounts({
        [ROOM_C]: { unread: 5, mentions: 2 },
        [ROOM_D]: { unread: 1, mentions: 0, waiting: [{ id: 'w1', name: 'Grace', kind: 'person' }] },
      });
      await fixture.whenStable();

      expect(roomLabels()).toEqual(expectedOrder);
      expect(el.querySelectorAll('.mr-room-nav__heading').length).toBe(1);
      expect(el.querySelector('.mr-room-nav__heading-count')?.textContent?.trim()).toBe('2');
      expect(roomLinks()[0].getAttribute('aria-current')).toBe('page');
      expect(roomLinks()[2].classList).toContain('needs-you');
      expect(roomLinks()[2].querySelector('.mr-room-nav__status-text')?.textContent).toContain('2 for you');
      expect(roomLinks()[2].querySelector('mr-room-badges')?.textContent).toContain('2 mentions');
      expect(roomLinks()[3].classList).toContain('needs-you');
      expect(roomLinks()[3].querySelector('.mr-room-nav__status-text')?.textContent).toContain('1 join request');

      // Opening ROOM_C clears its attention state in place without moving ROOM_C or any other room.
      fixture.componentRef.setInput('openRoomId', ROOM_C);
      fixture.componentRef.setInput('roomTitle', 'Launch checklist');
      await fixture.whenStable();

      expect(roomLabels()).toEqual(expectedOrder);
      expect(el.querySelectorAll('.mr-room-nav__heading').length).toBe(1);
      expect(el.querySelector('.mr-room-nav__heading-count')?.textContent?.trim()).toBe('1');
      expect(roomLinks()[2].getAttribute('aria-current')).toBe('page');
      expect(roomLinks()[2].classList).not.toContain('needs-you');
      expect(roomLinks()[3].classList).toContain('needs-you');

      // Clearing remaining mentions removes only the inline counter pill; every room keeps its index.
      store.applyCounts({});
      await fixture.whenStable();

      expect(roomLabels()).toEqual(expectedOrder);
      expect(el.querySelectorAll('.mr-room-nav__heading').length).toBe(1);
      expect(el.querySelector('.mr-room-nav__heading-count')).toBeNull();
      expect(roomLinks()[2].getAttribute('aria-current')).toBe('page');
    });

    it('names the current room link on reload before its title arrives', async () => {
      const fixture = TestBed.createComponent(RoomsShell);
      fixture.componentRef.setInput('joined', true);
      fixture.componentRef.setInput('openRoomId', ROOM_A);
      await fixture.whenStable();
      const currentLink = () => (fixture.nativeElement as HTMLElement)
        .querySelector<HTMLAnchorElement>('a.mr-room-nav__room[aria-current="page"]');
      // The expanded link takes its name from the visible title, even before the room loads.
      expect(currentLink()?.querySelector('.mr-room-nav__label')?.textContent).toBe('Current room');
      expect(currentLink()?.hasAttribute('aria-label')).toBe(false);

      fixture.componentRef.setInput('roomTitle', 'Attention Suite');
      await fixture.whenStable();
      expect(currentLink()?.querySelector('.mr-room-nav__label')?.textContent).toBe('Attention Suite');
    });

    it('keeps the room list in the rail when the open room failed to load (not joined)', async () => {
      const store = TestBed.inject(RoomsStore);
      store.applyRecent([
        { id: ROOM_A, title: 'Core Team' },
        { id: ROOM_B, title: 'Launch checklist' },
      ]);
      const fixture = TestBed.createComponent(RoomsShell);
      fixture.componentRef.setInput('joined', false);
      fixture.componentRef.setInput('openRoomId', ROOM_A);
      fixture.componentRef.setInput('openingError', true);
      await fixture.whenStable();

      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('mr-room-nav')).toBeTruthy();
      expect(el.querySelector('mr-mobile-rooms-bar')).toBeTruthy();
      expect(el.querySelector('.mr-shell__rail-toggle')).toBeTruthy();
      expect(el.querySelector('.mr-shell__intro')).toBeNull();
      expect(el.querySelectorAll('a.mr-room-nav__room').length).toBe(2);
      expect(el.querySelector('mr-rail-presence')).toBeNull();

      store.applyRecent([]);
      fixture.componentRef.setInput('openRoomId', null);
      await fixture.whenStable();
      expect(el.querySelector('mr-room-nav')).toBeNull();
      expect(el.querySelector('.mr-shell__intro')).toBeTruthy();
    });

    it('opens the quick switcher with Ctrl+K and the rail button, once at a time', async () => {
      TestBed.inject(RoomsStore).applyRecent([
        { id: ROOM_A, title: 'Core Team' },
        { id: ROOM_B, title: 'Launch checklist' },
      ]);
      const fixture = TestBed.createComponent(RoomsShell);
      fixture.componentRef.setInput('joined', true);
      fixture.componentRef.setInput('openRoomId', ROOM_A);
      await fixture.whenStable();

      const event = new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });
      document.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      // The switcher's code loads on the first press.
      await vi.waitFor(() => {
        expect(document.querySelectorAll('mr-room-jump-dialog').length).toBe(1);
      });
      await fixture.whenStable();
      const options = Array.from(document.querySelectorAll('mr-room-jump-dialog [role="option"]'));
      expect(options.map(o => o.querySelector('.mr-room-jump__title')?.textContent?.trim())).toEqual(['Core Team', 'Launch checklist']);
      expect(options[0].textContent).toContain('Current room');

      // A second shortcut, or the rail button, never stacks another switcher.
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true }));
      (fixture.nativeElement as HTMLElement).querySelector<HTMLButtonElement>('.mr-room-nav__jump')?.click();
      await fixture.whenStable();
      expect(document.querySelectorAll('mr-room-jump-dialog').length).toBe(1);

      // Plain K, or Ctrl+Shift+K, is not the shortcut.
      const plain = new KeyboardEvent('keydown', { key: 'k', bubbles: true, cancelable: true });
      document.dispatchEvent(plain);
      expect(plain.defaultPrevented).toBe(false);
    });

    it('lets Escape take a press back while the switcher loads, and keeps a second Ctrl+K from the browser', async () => {
      TestBed.inject(RoomsStore).applyRecent([{ id: ROOM_A, title: 'Core Team' }]);
      const fixture = TestBed.createComponent(RoomsShell);
      fixture.componentRef.setInput('joined', true);
      fixture.componentRef.setInput('openRoomId', ROOM_A);
      await fixture.whenStable();
      const shortcut = () => new KeyboardEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true });

      // Pressed, then taken back with Escape before the code arrived: nothing opens.
      document.dispatchEvent(shortcut());
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      await import('./room-jump-dialog');
      await Promise.resolve();
      await fixture.whenStable();
      expect(document.querySelector('mr-room-jump-dialog')).toBeNull();

      // Pressed twice while it loads: the browser gets neither press, and the switcher opens once.
      const first = shortcut();
      document.dispatchEvent(first);
      const second = shortcut();
      document.dispatchEvent(second);
      expect(first.defaultPrevented).toBe(true);
      expect(second.defaultPrevented).toBe(true);
      await vi.waitFor(() => {
        expect(document.querySelectorAll('mr-room-jump-dialog').length).toBe(1);
      });
    });

    it('opens the create-a-room dialog from the rail and the phone header, once at a time', async () => {
      TestBed.inject(RoomsStore).applyRecent([{ id: ROOM_A, title: 'Core Team' }]);
      const fixture = TestBed.createComponent(RoomsShell);
      fixture.componentRef.setInput('joined', true);
      fixture.componentRef.setInput('openRoomId', ROOM_A);
      await fixture.whenStable();

      const el = fixture.nativeElement as HTMLElement;
      const create = el.querySelector<HTMLButtonElement>('.mr-room-nav__create')!;
      expect(create.tagName).toBe('BUTTON');
      expect(create.getAttribute('aria-haspopup')).toBe('dialog');

      // A second press while the form loads, or the phone header's button, never stacks another dialog.
      create.click();
      create.click();
      await vi.waitFor(() => {
        expect(document.querySelectorAll('mr-create-room-dialog').length).toBe(1);
      });
      el.querySelector<HTMLButtonElement>('.mr-shell__phone-actions [data-create-room]')!.click();
      await fixture.whenStable();
      expect(document.querySelectorAll('mr-create-room-dialog').length).toBe(1);

      const dialog = document.querySelector<HTMLDialogElement>('dialog[mrDialog]')!;
      expect(dialog.classList).toContain('mr-dialog--sheet-compact');
      expect(dialog.classList).toContain('mr-dialog--form');
      expect(document.getElementById(dialog.getAttribute('aria-labelledby')!)?.textContent).toContain('Create a room');
      expect(dialog.querySelectorAll('mr-create-room input').length).toBeGreaterThanOrEqual(2);
      expect(dialog.querySelector('mr-create-room button[type="submit"]')?.textContent).toContain('Create room');

      // Cancel closes it, and the rail opens it again.
      Array.from(dialog.querySelectorAll<HTMLButtonElement>('mr-create-room button'))
        .find(button => button.textContent.includes('Cancel'))!
        .click();
      await vi.waitFor(() => {
        expect(document.querySelector('mr-create-room-dialog')).toBeNull();
      });
      create.click();
      await vi.waitFor(() => {
        expect(document.querySelectorAll('mr-create-room-dialog').length).toBe(1);
      });
      document.querySelector<HTMLButtonElement>('mr-create-room-dialog .mr-btn--close')!.click();
      await vi.waitFor(() => {
        expect(document.querySelector('mr-create-room-dialog')).toBeNull();
      });
    });

    it('filters, moves with the arrows and opens the highlighted room with Enter', async () => {
      const data: RoomJumpData = {
        fullPage: false,
        rooms: [
          { id: ROOM_B, title: 'Testing with Wren', tone: 1, meta: '2 for you', attention: true, current: false },
          { id: ROOM_A, title: 'Core Team', tone: 2, meta: null, attention: false, current: true },
          { id: ROOM_C, title: 'Launch checklist', tone: 3, meta: '4 unread', attention: false, current: false },
          { id: ROOM_D, title: 'Launch retro', tone: 4, meta: null, attention: false, current: false },
        ],
      };
      const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
      const appRef = TestBed.inject(ApplicationRef);
      const ref = openRoomJumpDialog(TestBed.inject(DialogService), data);
      await appRef.whenStable();

      const el = document.querySelector('mr-room-jump-dialog') as HTMLElement;
      const input = el.querySelector<HTMLInputElement>('input[role="combobox"]')!;
      const type = async (value: string) => {
        input.value = value;
        input.dispatchEvent(new Event('input'));
        await appRef.whenStable();
      };
      const press = async (key: string) => {
        input.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
        await appRef.whenStable();
      };
      expect(input.getAttribute('aria-activedescendant')).toBe(`mr-room-jump-opt-${ROOM_B}`);

      await type('zzz');
      expect(el.querySelector('.mr-room-jump__empty')?.textContent).toContain('No rooms match');
      expect(input.getAttribute('aria-activedescendant')).toBeNull();
      await press('Enter');
      expect(navigate).not.toHaveBeenCalled();

      await type('LAUNCH');
      expect(Array.from(el.querySelectorAll('[role="option"]')).map(childTexts)).toEqual([
        ['Launch checklist', '4 unread'],
        ['Launch retro'],
      ]);
      await press('ArrowDown');
      expect(input.getAttribute('aria-activedescendant')).toBe(`mr-room-jump-opt-${ROOM_D}`);
      await press('ArrowDown');
      expect(input.getAttribute('aria-activedescendant')).toBe(`mr-room-jump-opt-${ROOM_C}`);
      await press('ArrowUp');
      await press('Enter');
      expect(await ref.afterClosed()).toBe(ROOM_D);
      expect(navigate).toHaveBeenCalledWith(['/r', ROOM_D]);
      expect(document.querySelector('mr-room-jump-dialog')).toBeNull();
    });

    it('shows only actively working agents with their notes, collapses when idle, and opens the Mesh', async () => {
      const fixture = TestBed.createComponent(RailPresence);
      let meshOpened = 0;
      fixture.componentInstance.openMesh.subscribe(() => {
        meshOpened += 1;
      });
      fixture.componentRef.setInput('agents', [
        { id: 'a1', name: 'Wren', working: true, note: 'Redesigning the sidebar' },
        { id: 'a2', name: 'Scout', working: true },
        { id: 'a3', name: 'Lark', working: false },
        { id: 'a4', name: 'Atlas', working: true },
        { id: 'a5', name: 'Cedar', working: true },
      ]);
      await fixture.whenStable();

      const el = fixture.nativeElement as HTMLElement;
      expect(el.textContent).toContain('Active in room');
      const rows = Array.from(el.querySelectorAll('.mr-rail-presence__row'));
      expect(rows.map(childTexts)).toEqual([
        ['Wren', 'Redesigning the sidebar'],
        ['Scout', 'Working'],
        ['Atlas', 'Working'],
      ]);
      expect(el.querySelector('.mr-rail-presence__more')?.textContent).toContain('+1 more working');
      (rows[0] as HTMLButtonElement).click();
      expect(meshOpened).toBe(1);

      fixture.componentRef.setInput('agents', [
        { id: 'a1', name: 'Wren', working: false },
        { id: 'a3', name: 'Lark', working: false },
      ]);
      await fixture.whenStable();
      expect(el.querySelector('.mr-rail-presence__card')).toBeNull();
    });

    it('names the room role inside a room, and shows Connect phone with rooms or inside a room', async () => {
      const fixture = TestBed.createComponent(SelfCard);
      fixture.componentRef.setInput('fallbackName', 'Ada Lovelace-Byron');
      fixture.componentRef.setInput('inRoom', true);
      fixture.componentRef.setInput('isHost', true);
      await fixture.whenStable();
      const el = fixture.nativeElement as HTMLElement;
      expect(el.querySelector('.mr-self-card__name')?.textContent).toContain('Ada Lovelace-Byron');
      expect(el.querySelector('.mr-self-card__role')?.textContent).toContain('Room host');
      expect(el.querySelectorAll('.mr-self-card__btn').length).toBe(2);
      expect(el.querySelector('[data-connect-phone] svg')?.getAttribute('data-icon')).toBe('phone');

      fixture.componentRef.setInput('inRoom', true);
      fixture.componentRef.setInput('isHost', false);
      fixture.componentRef.setInput('isAdmin', true);
      await fixture.whenStable();
      expect(el.querySelector('.mr-self-card__role')?.textContent).toContain('Room admin');

      fixture.componentRef.setInput('isAdmin', false);
      await fixture.whenStable();
      expect(el.querySelector('.mr-self-card__role')?.textContent).toContain('Room member');

      fixture.componentRef.setInput('inRoom', false);
      fixture.componentRef.setInput('canConnectPhone', false);
      await fixture.whenStable();
      expect(el.querySelector('.mr-self-card__role')?.textContent).toContain('In this browser');
      expect(el.querySelectorAll('.mr-self-card__btn').length).toBe(1);

      fixture.componentRef.setInput('canConnectPhone', true);
      await fixture.whenStable();
      expect(el.querySelectorAll('.mr-self-card__btn').length).toBe(2);
    });
  });
});
