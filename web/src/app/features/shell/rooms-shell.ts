import { DOCUMENT, NgTemplateOutlet } from '@angular/common';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  DestroyRef,
  type TemplateRef,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { TranslationService } from '@angular-translation-service/core';
import type { UnreadCount } from '@domain/browser/unread';
import { LoadFailure } from '../../boot/load-failure';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { Copy } from '../../platform/i18n/copy';
import { ErrorCopy } from '../../platform/i18n/error-copy';
import { watchKeyboard } from '../../platform/keyboard-watch';
import { LayoutState } from '../../platform/layout-state';
import { PwaService } from '../../platform/pwa.service';
import { Transitions } from '../../platform/transitions';
import { VisualViewport } from '../../platform/visual-viewport';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { RoomTones } from '../../state/prefs/room-tones';
import type { NotifyWatch } from '../../state/notify/notify-watch';
import {
  OperatorRequestsStore,
  type OperatorRequestView,
} from '../../state/rooms/operator-requests-store';
import { RoomsStore } from '../../state/rooms/rooms-store';
import type { MemberView } from '../../ui/avatar/avatar';
import { Button } from '../../ui/button/button';
import { DialogService, type DialogRef } from '../../ui/dialog/dialog';
import { Icon } from '../../ui/icon/icon';
import { Tooltip } from '../../ui/tooltip/tooltip';
import { Wordmark } from '../../ui/wordmark/wordmark';
import { BannerStack } from './banner-stack';
import { MobileRoomsBar } from './mobile-rooms-bar';
import { RailPresence, type RailAgent } from './rail-presence';
import { glideRail, measureRail, railTiming } from './rail-motion';
import type { RoomJumpEntry } from './room-jump-dialog';
import { type NavRoomItem, RoomNav, needsAttention } from './room-nav';
import { SelfCard } from './self-card';
import { OperatorRequestToast } from '../operator-requests/operator-requests';

@Component({
  selector: 'mr-rooms-shell',
  imports: [
    NgTemplateOutlet,
    RouterLink,
    Button,
    Icon,
    Tooltip,
    Wordmark,
    BannerStack,
    MobileRoomsBar,
    RoomNav,
    RailPresence,
    SelfCard,
    OperatorRequestToast,
  ],
  templateUrl: './rooms-shell.html',
  styleUrl: './rooms-shell.css',
  host: {
    class: 'mr-shell',
    '[class.is-joined]': 'joined()',
    '[class.is-rail-collapsed]': 'railCollapsed()',
    '[class.is-rail-moving]': 'railMoving()',
    '[class.is-compact]': 'compactChrome()',
    '[class.has-nav]': 'showNav()',
    '[class.is-desktop-embedded]': 'desktopEmbedded',
    '(document:keydown)': 'onShortcut($event)',
  },
})
export class RoomsShell {
  private readonly hostEl = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly destroyRef = inject(DestroyRef);
  private readonly doc = inject(DOCUMENT);
  private readonly dialogs = inject(DialogService);
  private readonly i18n = inject(TranslationService);
  private readonly loadFailure = inject(LoadFailure);
  private readonly plane = inject(DATA_PLANE);
  private readonly copy = inject(Copy);
  private readonly errorCopy = inject(ErrorCopy);
  private readonly layout = inject(LayoutState);
  private readonly viewport = inject(VisualViewport);
  private readonly transitions = inject(Transitions);
  private readonly injector = inject(Injector);
  protected readonly rooms = inject(RoomsStore);
  protected readonly operatorRequests = inject(OperatorRequestsStore);
  /**
   * What this page tells the person outside it (state/notify). It is started here so it runs on every page of the
   * shell, and fetched after the shell is drawn: nothing on screen waits for it.
   */
  protected readonly notify = signal<NotifyWatch | null>(null);
  protected readonly prefs = inject(PrefsStore);
  protected readonly pwa = inject(PwaService);
  private readonly tones = inject(RoomTones);

  protected readonly text = this.copy.select('common');
  protected readonly isLocal = this.plane.isLocal;
  /** True when the local UI is embedded inside the native Tauri desktop shell (which draws its own brand titlebar). */
  protected readonly desktopEmbedded = this.isLocal && typeof window !== 'undefined' && window.self !== window.top;
  /** Past this many rooms the phone's header offers the quick switcher: the list no longer fits one screen. */
  protected readonly jumpFrom = 6;

  readonly joined = input<boolean>(false);
  readonly openRoomId = input<string | null>(null);
  readonly roomTitle = input<string>('');
  readonly selfMember = input<MemberView | null>(null);
  readonly isHost = input<boolean>(false);
  readonly isAdmin = input<boolean>(false);
  readonly roomLost = input<boolean>(false);
  readonly hasStatus = input<boolean>(false);
  readonly roomBusy = input<boolean>(false);
  readonly roomNotice = input<string | null>(null);
  readonly roomError = input<unknown>(null);
  readonly connectionProblem = input<unknown>(null);
  readonly openingError = input<boolean>(false);
  readonly upgradeRequired = input<boolean>(false);
  readonly signInRequired = input<boolean>(false);
  /** Agents in the open room for the rail's "Active in room" card (shown only when at least one is actively working). */
  readonly activeAgents = input<readonly RailAgent[]>([]);
  readonly inboxRail = input<TemplateRef<unknown> | null>(null);
  /** Topics have their own scroll area so their number never displaces room links. */
  readonly roomRail = input<TemplateRef<unknown> | null>(null);

  readonly roomSelected = output();
  readonly dismissError = output();
  readonly dismissNotice = output();
  readonly retryConnection = output();
  readonly connectPhone = output();
  readonly openMesh = output();

  private readonly fullPageRooms =
    (globalThis as { MR_FULL_PAGE_ROOMS?: boolean }).MR_FULL_PAGE_ROOMS === true;
  private jumpRef: DialogRef<string | undefined> | 'loading' | null = null;
  /** The create-a-room dialog while it is open, or on its way (its form and copy load on the first press). */
  private createRef: DialogRef<string | undefined> | 'loading' | null = null;
  private settingsRef: DialogRef | 'loading' | null = null;
  private requestsInboxRef: DialogRef<undefined> | 'loading' | null = null;
  private requestReviewRef: DialogRef<string | undefined> | 'loading' | null = null;
  /** True while the rail folds or unfolds: its width, padding and parts glide only then, never on load. */
  protected readonly railMoving = signal(false);
  private stopRailSettle: (() => void) | null = null;

  /**
   * The room list stays in the rail whenever there are rooms to list, not only once a room opened: a room that fails to
   * open (already open in another tab, closed, unreachable) must never take the way to the other rooms with it.
   */
  protected readonly showNav = computed(() => this.joined() || this.navRooms().length > 0);

  protected readonly railCollapsed = computed(
    () => this.showNav() && this.prefs.railCollapsed()
  );

  protected readonly showPresence = computed(
    () => this.joined() && !this.railCollapsed() && this.activeAgents().some(a => a.working)
  );

  protected readonly showSelf = computed(() => this.joined() || Boolean(this.rooms.name()));

  private readonly isApple = (() => {
    const agent = this.doc.defaultView?.navigator.userAgent ?? '';
    return /Macintosh|Mac OS X|iPhone|iPad|iPod/i.test(agent);
  })();

  protected readonly shortcutLabel = computed(() =>
    this.isApple ? this.text().shell.shortcutApple : this.text().shell.shortcutOther
  );
  protected readonly shortcutKeys = this.isApple ? 'Meta+K' : 'Control+K';

  protected readonly compactChrome = computed(
    () => this.joined() && this.layout.compact()
  );

  protected readonly navRooms = computed<readonly NavRoomItem[]>(() => {
    const openId = this.openRoomId();
    const recent = this.rooms.recent();
    if (!openId) {
      return recent.map(r => ({ id: r.id, title: r.title }));
    }
    const current = recent.find(room => room.id === openId);
    const currentTitle = this.roomTitle() || current?.title || this.text().shell.jumpCurrent;
    const mapped = recent.map(r => ({
      id: r.id,
      title: r.id === openId ? currentTitle : r.title,
    }));
    return current ? mapped : [{ id: openId, title: currentTitle }, ...mapped];
  });

  protected readonly mobileSummaryCount = computed<UnreadCount>(() => {
    const openId = this.openRoomId();
    const counts = this.rooms.counts();
    const waiting = Object.entries(counts)
      .filter(([id]) => id !== openId)
      .flatMap(([, entry]) => entry.waiting ?? []);
    return {
      unread: this.rooms.otherUnread(),
      mentions: this.rooms.otherMentions(),
      waiting,
    };
  });

  protected readonly resolvedError = computed<string | null>(() => {
    const err = this.roomError();
    if (!err) return null;
    return this.errorCopy.messageFor(err);
  });

  protected readonly resolvedConnectionProblem = computed<string | null>(() => {
    const err = this.connectionProblem();
    if (!err) return null;
    return this.errorCopy.messageFor(err);
  });

  constructor() {
    effect(() => {
      if (!this.joined()) return;
      const win = this.doc.defaultView;
      if (win && (win.scrollX !== 0 || win.scrollY !== 0)) {
        win.scrollTo(0, 0);
      }
    });

    afterNextRender(() => {
      const detach = this.viewport.attach(this.hostEl.nativeElement);
      this.destroyRef.onDestroy(detach);
      // The shell says when an on-screen keyboard is up: a phone's room gives the keyboard's height back then.
      this.destroyRef.onDestroy(watchKeyboard(this.hostEl.nativeElement));
      let gone = false;
      this.destroyRef.onDestroy(() => {
        gone = true;
      });
      void import('../../state/notify/notify-watch').then(
        ({ NotifyWatch: watch }) => {
          if (!gone) this.notify.set(this.injector.get(watch));
        },
        // Offline with the code not fetched yet: the page works without notifications until it is reloaded.
        () => undefined
      );
    });
  }

  /** The quick switcher's rows: rooms that need the person first, each group in its rail order. */
  private readonly jumpRooms = computed<readonly RoomJumpEntry[]>(() => {
    const openId = this.openRoomId();
    const counts = this.rooms.counts();
    const t = this.text().shell;
    const rows = this.navRooms().map(room => {
      const current = room.id === openId;
      const count = current ? undefined : counts[room.id];
      const waiting = count?.waiting?.length ?? 0;
      const mentions = count?.mentions ?? 0;
      const unread = count?.unread ?? 0;
      const meta =
        waiting > 0
          ? this.copy.plural(t.joinRequestCount, waiting)
          : mentions > 0
            ? this.copy.format(t.mentionShort, { n: mentions })
            : unread > 0
              ? this.copy.plural(t.unreadCount, unread)
              : null;
      return {
        id: room.id,
        title: room.title,
        tone: this.tones.tone(room.id),
        meta,
        attention: needsAttention(count),
        current,
      };
    });
    return [...rows.filter(r => r.attention), ...rows.filter(r => !r.attention)];
  });

  protected toggleRail(): void {
    const host = this.hostEl.nativeElement;
    const rail = host.querySelector('.mr-shell__rail');
    const before = rail && !this.layout.reducedMotion() ? measureRail(rail) : null;
    this.prefs.setRailCollapsed(!this.prefs.railCollapsed());
    if (!rail || !before) return;

    this.stopRailSettle?.();
    this.railMoving.set(true);
    afterNextRender(
      () => {
        glideRail(rail, before, railTiming(this.doc.documentElement));
        this.stopRailSettle = this.transitions.whenSettled([host, rail], () => {
          this.stopRailSettle = null;
          this.railMoving.set(false);
        });
      },
      { injector: this.injector }
    );
  }

  /**
   * Jump to a room: a dialog, whose code loads the first time it is opened. Escape, a press elsewhere or the focus
   * moving on while it loads takes the press back.
   */
  protected openJump(): void {
    if (this.jumpRef || !this.showNav()) return;
    this.jumpRef = 'loading';
    const held = new AbortController();
    const takeBack = (event: Event): void => {
      if (event instanceof KeyboardEvent && event.key !== 'Escape') return;
      if (this.jumpRef === 'loading') this.jumpRef = null;
      held.abort();
    };
    for (const type of ['keydown', 'pointerdown', 'focusin']) {
      this.doc.addEventListener(type, takeBack, { capture: true, signal: held.signal });
    }
    void import('./room-jump-dialog').then(
      ({ openRoomJumpDialog }) => {
        held.abort();
        if (this.jumpRef !== 'loading') return;
        // What could open it may have changed while it loaded.
        if (!this.showNav() || this.createRef || this.doc.querySelector('dialog[open]')) {
          this.jumpRef = null;
          return;
        }
        const ref = openRoomJumpDialog(this.dialogs, { rooms: this.jumpRooms(), fullPage: this.fullPageRooms });
        this.jumpRef = ref;
        void ref.afterClosed().then(() => {
          if (this.jumpRef === ref) this.jumpRef = null;
        });
      },
      (err: unknown) => {
        held.abort();
        this.jumpRef = null;
        this.loadFailure.fromChunk(err);
      }
    );
  }

  /** Create a room, from the rail or the phone's rooms bar: a dialog, which is a bottom sheet on a phone. */
  protected openCreate(): void {
    if (this.createRef) return;
    this.createRef = 'loading';
    void Promise.all([this.i18n.ensureNamespaces(['home']), import('../create-room/create-room-dialog')]).then(
      ([, { openCreateRoomDialog }]) => {
        const ref = openCreateRoomDialog(this.dialogs, { name: this.selfMember()?.name || this.rooms.name() });
        this.createRef = ref;
        void ref.afterClosed().then(() => {
          if (this.createRef === ref) this.createRef = null;
        });
      },
      (err: unknown) => {
        this.createRef = null;
        this.loadFailure.fromChunk(err);
      }
    );
  }

  /** Settings, from the foot of the rail: language and appearance and, on the hosted site, the desktop app and the account. */
  protected openSettings(): void {
    if (this.settingsRef) return;
    this.settingsRef = 'loading';
    void Promise.all([this.i18n.ensureNamespaces(['home', 'pairing']), import('../settings/settings-dialog')]).then(
      ([, { openSettingsDialog }]) => {
        const ref = openSettingsDialog(this.dialogs);
        this.settingsRef = ref;
        void ref.afterClosed().then(() => {
          if (this.settingsRef === ref) this.settingsRef = null;
        });
      },
      (err: unknown) => {
        this.settingsRef = null;
        this.loadFailure.fromChunk(err);
      }
    );
  }

  /** Cross-room Operator Requests inbox & private local audit log (lazy-loaded on click). */
  protected openOperatorRequestsInbox(initialTab?: 'pending' | 'audit'): void {
    if (this.requestsInboxRef) return;
    this.requestsInboxRef = 'loading';
    void Promise.all([
      this.i18n.ensureNamespaces(['requests']),
      import('../operator-requests/operator-requests-dialog'),
    ]).then(
      ([, { openOperatorRequestsInboxDialog }]) => {
        const ref = openOperatorRequestsInboxDialog(this.dialogs, { initialTab });
        this.requestsInboxRef = ref;
        void ref.afterClosed().then(() => {
          if (this.requestsInboxRef === ref) this.requestsInboxRef = null;
        });
      },
      (err: unknown) => {
        this.requestsInboxRef = null;
        this.loadFailure.fromChunk(err);
      }
    );
  }

  /** Focused approval dialog for a single private operator request (lazy-loaded on click). */
  protected openOperatorRequest(req: OperatorRequestView): void {
    if (this.requestReviewRef) return;
    this.requestReviewRef = 'loading';
    void Promise.all([
      this.i18n.ensureNamespaces(['requests']),
      import('../operator-requests/operator-requests-dialog'),
    ]).then(
      ([, { openOperatorRequestDialog }]) => {
        const ref = openOperatorRequestDialog(this.dialogs, {
          requestId: req.requestId,
          initial: req,
        });
        this.requestReviewRef = ref;
        void ref.afterClosed().then(() => {
          if (this.requestReviewRef === ref) this.requestReviewRef = null;
        });
      },
      (err: unknown) => {
        this.requestReviewRef = null;
        this.loadFailure.fromChunk(err);
      }
    );
  }

  protected installApp(): void {
    void this.pwa.promptInstall();
  }

  protected dismissInstall(): void {
    this.pwa.dismissInstall();
  }

  /** ⌘K on Apple devices, Ctrl+K elsewhere, unless another dialog is open or an input method is composing. */
  protected onShortcut(event: KeyboardEvent): void {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return;
    if (event.key.toLowerCase() !== 'k') return;
    if (this.isApple ? !event.metaKey || event.ctrlKey : !event.ctrlKey || event.metaKey) return;
    // Pressed again while the switcher's code loads: it opens once, and the browser does not take the shortcut.
    if (this.jumpRef === 'loading') {
      event.preventDefault();
      return;
    }
    if (!this.showNav() || this.jumpRef || this.doc.querySelector('dialog[open]')) return;
    event.preventDefault();
    this.openJump();
  }
}
