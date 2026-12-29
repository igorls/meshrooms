import { DOCUMENT } from '@angular/common';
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
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import type { NewcomerMode } from '@domain/browser/protocol';
import type { UnreadCount } from '@domain/browser/unread';
import { DeferError } from '../../../boot/defer-error';
import { Copy } from '../../../platform/i18n/copy';
import { LayoutState } from '../../../platform/layout-state';
import { RoomTones } from '../../../state/prefs/room-tones';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { RoomsStore } from '../../../state/rooms/rooms-store';
import type { MemberView } from '../../../ui/avatar/avatar';
import { AvatarStack } from '../../../ui/avatar-stack/avatar-stack';
import { Button } from '../../../ui/button/button';
import { Count } from '../../../ui/count/count';
import { Icon } from '../../../ui/icon/icon';
import { RoomGlyph } from '../../../ui/room-glyph/room-glyph';
import { RoomBadges } from '../../shell/room-badges';
import { Inbox } from '../../shell/shell';
import { RoomActionsMenu, type RoomMenuAction } from './room-actions-menu';
import type { RoomSettingsPage } from '../room-settings/room-settings-dialog';
import { RoomViews } from './room-views';
import { Tooltip } from '../../../ui/tooltip/tooltip';

@Component({
  selector: 'mr-room-header',
  imports: [
    RouterLink,
    AvatarStack,
    Button,
    Count,
    Icon,
    Inbox,
    RoomActionsMenu,
    RoomBadges,
    RoomGlyph,
    RoomViews,
    Tooltip,
    DeferError,
  ],
  templateUrl: './room-header.html',
  styleUrl: './room-header.css',
  host: {
    class: 'mr-room-header',
    '[class.is-compact]': 'compact()',
    '[class.is-phone]': 'phone()',
  },
})
export class RoomHeader {
  private readonly doc = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly copy = inject(Copy);
  private readonly layout = inject(LayoutState);
  private readonly element = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  /**
   * What Find hangs from when it was opened from the room actions menu: the header's buttons at its end, where the
   * menu came from (not the whole header, whose start is the window's own edge).
   */
  findAnchor(): Element {
    return this.element.querySelector('.mr-room-header__actions') ?? this.element;
  }
  protected readonly sidePanel = inject(SidePanelStore);

  protected readonly text = this.copy.select('room');
  protected readonly common = this.copy.select('common');

  private readonly workBtn = viewChild<string, ElementRef<HTMLButtonElement>>('workBtn', { read: ElementRef });

  readonly roomId = input.required<string>();
  readonly title = input<string>('');
  readonly peopleCount = input<number>(0);
  readonly agentsCount = input<number>(0);
  readonly workingCount = input<number>(0);
  /** The first of the room's members to show on the Members button. */
  readonly faces = input<readonly MemberView[]>([]);
  /** How many things in the room wait for this person: on the Work button while the panel is closed. */
  readonly needsYou = input<number>(0);
  /** The element id of the open panel, which the Work button controls. */
  readonly panelId = input<string>('');
  readonly newcomers = input<NewcomerMode>('after');
  readonly openDecisions = input<number>(0);
  readonly openTasks = input<number>(0);
  /** Find is open: its button shows it, and pressing it again closes Find. */
  readonly findOpen = input<boolean>(false);
  readonly isLocal = input<boolean>(false);
  readonly appPaired = input<boolean>(false);
  /** Whether the room's shared Canvas is offered here (data plane provides a canvas adapter). */
  readonly canvasAvailable = input<boolean>(false);
  /** Whether the paired app is in this room: Open in desktop app if so, else Add to desktop app. */
  readonly appInRoom = input<boolean>(true);
  readonly addingToApp = input<boolean>(false);

  readonly inviteRequested = output<'person'>();
  /** Room settings: from the room's name on its own page, from Members on the members'. */
  readonly settingsRequested = output<RoomSettingsPage>();
  readonly connectPhoneRequested = output();
  readonly meshRequested = output();
  readonly findButton = viewChild<ElementRef<HTMLButtonElement>>('findButton');
  readonly findRequested = output();
  /** Add to desktop app, picked from the header's menu. */
  readonly addToApp = output();
  /** The desktop app's dialog: what it is, its installer, and pairing this browser with it. */
  readonly desktopApp = output();
  /** A row of the bell's panel was pressed: show that message, thread, decision (its key) or task (its id). */
  readonly openMessage = output<string>();
  readonly openThread = output<string>();
  readonly openDecision = output<string>();
  protected readonly wide = this.layout.paneBeside;
  readonly history = input(false);
  readonly inboxRequested = output();
  readonly openTask = output<string>();

  /** Single compact layout decision (`<= 760px` viewport OR `< 600px` room pane). */
  protected readonly compact = this.layout.compact;
  /** The phone layout, where a panel covers the conversation: the room's views are one row of tabs under the bar. */
  protected readonly phone = this.layout.viewportCompact;
  /** The row of views, once its code has arrived. */
  private readonly views = viewChild<{ step(by: 1 | -1): void }>('views');
  /** The room's actions menu, once its code has arrived (until then its placeholder holds the button's place). */
  private readonly actionsMenu = viewChild<string, ElementRef<HTMLElement>>('actionsMenu', { read: ElementRef });
  /** The placeholder's button was pressed: the menu opens as soon as it has arrived. */
  private menuPressed = false;
  /** Listens, while a press waits for the menu, for what takes it back. */
  private menuPressHeld: AbortController | null = null;
  /** The placeholder's button has the focus: the menu's own button takes it over. */
  private menuSlotFocused = false;

  private readonly rooms = inject(RoomsStore);
  private readonly tones = inject(RoomTones);

  /** The room's cap beside its name: the color the room list shows it in. */
  protected readonly tone = computed(() => this.tones.tone(this.roomId()));

  /** What waits in the other rooms, on the phone's back link: inside a room the rooms bar is not shown. */
  protected readonly otherRooms = computed<UnreadCount>(() => {
    const openId = this.roomId();
    const waiting = Object.entries(this.rooms.counts())
      .filter(([id]) => id !== openId)
      .flatMap(([, entry]) => entry.waiting ?? []);
    return { unread: this.rooms.otherUnread(), mentions: this.rooms.otherMentions(), waiting };
  });

  /** The Work panel is open, on whichever of its parts. */
  protected readonly workOpen = this.sidePanel.isOpen;

  /** What waits for the person, in words, after the Work button's name. */
  protected readonly needsYouLabel = computed(() => this.copy.plural(this.text().header.workNeedsYou, this.needsYou()));

  protected readonly fullSubtitle = computed(() => {
    const h = this.text().header;
    const people = this.copy.plural(h.peopleCount, this.peopleCount());
    const agents = this.agentsCount();
    const base =
      agents > 0
        ? `${people} + ${this.copy.plural(h.agentsCount, agents)} ${h.inThisRoom}`
        : `${people} ${h.inThisRoom}`;
    const working = this.workingCount();
    const workingPart =
      working > 0
        ? ` \u00b7 ${this.copy.format(h.workingCount, { n: working })}`
        : '';
    const historyPart = this.newcomers() !== 'after'
      ? ` \u00b7 ${h.newcomersOpen}`
      : '';
    return `${base}${workingPart}${historyPart}`;
  });

  protected readonly shortSubtitle = computed(() => {
    const h = this.text().header;
    const people = this.copy.plural(h.peopleCount, this.peopleCount());
    const agents = this.agentsCount();
    const agentsPart =
      agents > 0 ? ` \u00b7 ${this.copy.plural(h.agentsCount, agents)}` : '';
    const working = this.workingCount();
    const workingPart =
      working > 0
        ? ` \u00b7 ${this.copy.format(h.workingCount, { n: working })}`
        : '';
    const historyPart = this.newcomers() !== 'after'
      ? ` \u00b7 ${h.newcomersOpenShort}`
      : '';
    return `${people}${agentsPart}${workingPart}${historyPart}`;
  });

  private wasPanelOpen = false;

  constructor() {
    // The actions menu has arrived: what was done to its placeholder's button carries over to the menu's own.
    effect(() => {
      const menu = this.actionsMenu();
      if (!menu) return;
      afterNextRender(
        () => {
          const button = menu.nativeElement.querySelector<HTMLButtonElement>('.mr-room-actions-menu__trigger');
          this.menuPressHeld?.abort();
          this.menuPressHeld = null;
          if (this.menuSlotFocused) button?.focus({ preventScroll: true });
          if (this.menuPressed) button?.click();
          this.menuSlotFocused = false;
          this.menuPressed = false;
        },
        { injector: this.injector }
      );
    });

    // The panel closed: the focus goes back to the Work button, unless it is already somewhere else on the page.
    effect(() => {
      const open = this.sidePanel.isOpen();
      if (this.wasPanelOpen && !open) {
        afterNextRender(
          () => {
            const active = this.doc.activeElement;
            if (active && active !== this.doc.body && active.isConnected && !active.closest('[hidden], [inert]')) return;
            this.workBtn()?.nativeElement.focus({ preventScroll: true });
          },
          { injector: this.injector }
        );
      }
      this.wasPanelOpen = open;
    });
  }

  protected toggleWork(): void {
    if (this.sidePanel.isOpen()) this.sidePanel.close();
    else this.sidePanel.openHome('work');
  }

  /** The view beside the one shown, for a sideways swipe across the room on a phone. */
  stepView(step: 1 | -1): void {
    this.views()?.step(step);
  }

  protected onMenuAction(action: RoomMenuAction): void {
    if (action === 'invite') this.inviteRequested.emit('person');
    else if (action === 'find') this.findRequested.emit();
    else if (action === 'phone') this.connectPhoneRequested.emit();
    else if (action === 'mesh') this.meshRequested.emit();
    else if (action === 'add-to-app') this.addToApp.emit();
    else if (action === 'desktop') this.desktopApp.emit();
    else if (action === 'members') this.settingsRequested.emit('members');
    else if (action === 'settings') this.settingsRequested.emit('general');
    else this.toggleWork();
  }

  /**
   * A press (click, Enter or Space) on the menu's button before the menu arrived: it opens once it has, unless
   * Escape, a press elsewhere or the focus moving on takes it back first.
   */
  protected onMenuSlotPress(event: MouseEvent): void {
    this.menuPressed = true;
    if (this.menuPressHeld) return;
    const slot = event.currentTarget as HTMLElement;
    const held = new AbortController();
    this.menuPressHeld = held;
    const takeBack = (e: Event): void => {
      if (e instanceof KeyboardEvent ? e.key !== 'Escape' : slot.contains(e.target as Node)) return;
      this.dropMenuPress();
    };
    for (const type of ['keydown', 'pointerdown', 'focusin']) {
      this.doc.addEventListener(type, takeBack, { capture: true, signal: held.signal });
    }
  }

  private dropMenuPress(): void {
    this.menuPressed = false;
    this.menuPressHeld?.abort();
    this.menuPressHeld = null;
  }

  protected onMenuSlotFocus(): void {
    this.menuSlotFocused = true;
  }

  /**
   * The focus left the placeholder's button. Chrome also says so when the button leaves the page as the menu arrives:
   * that blur is not the person's, so the menu's own button still takes the focus.
   */
  protected onMenuSlotBlur(event: FocusEvent): void {
    const button = event.target as HTMLElement;
    queueMicrotask(() => {
      if (!button.isConnected) return;
      this.menuSlotFocused = false;
      this.dropMenuPress();
    });
  }
}
