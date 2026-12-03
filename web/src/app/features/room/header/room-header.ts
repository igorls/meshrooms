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
import { joinLink } from '@domain/browser/desktop-join';
import type { UnreadCount } from '@domain/browser/unread';
import { DeferError } from '../../../boot/defer-error';
import { Copy } from '../../../platform/i18n/copy';
import { LayoutState } from '../../../platform/layout-state';
import { SidePanelStore } from '../../../state/prefs/side-panel-store';
import { RoomsStore } from '../../../state/rooms/rooms-store';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { RoomBadges } from '../../shell/room-badges';
import { Inbox } from '../../shell/shell';
import { RoomActionsMenu, type RoomMenuAction } from './room-actions-menu';
import { Tooltip } from '../../../ui/tooltip/tooltip';

@Component({
  selector: 'mr-room-header',
  imports: [RouterLink, Button, Icon, Inbox, RoomActionsMenu, RoomBadges, Tooltip, DeferError],
  templateUrl: './room-header.html',
  styleUrl: './room-header.css',
  host: {
    class: 'mr-room-header',
    '[class.is-compact]': 'compact()',
  },
})
export class RoomHeader {
  private readonly doc = inject(DOCUMENT);
  private readonly injector = inject(Injector);
  private readonly copy = inject(Copy);
  private readonly layout = inject(LayoutState);
  protected readonly sidePanel = inject(SidePanelStore);

  protected readonly text = this.copy.select('room');

  private readonly decisionsBtn = viewChild<ElementRef<HTMLButtonElement>>('decisionsBtn');
  private readonly tasksBtn = viewChild<ElementRef<HTMLButtonElement>>('tasksBtn');
  private readonly documentsBtn = viewChild<ElementRef<HTMLButtonElement>>('documentsBtn');
  private readonly canvasBtn = viewChild<ElementRef<HTMLButtonElement>>('canvasBtn');
  private readonly detailsBtn = viewChild<ElementRef<HTMLButtonElement>>('detailsBtn');

  readonly roomId = input.required<string>();
  readonly title = input<string>('');
  readonly peopleCount = input<number>(0);
  readonly agentsCount = input<number>(0);
  readonly workingCount = input<number>(0);
  readonly historyForNewcomers = input<boolean>(false);
  readonly openDecisions = input<number>(0);
  readonly openTasks = input<number>(0);
  readonly isLocal = input<boolean>(false);
  readonly appPaired = input<boolean>(false);
  /** Whether the room's shared documents are offered here (the data plane runs them). */
  readonly documentsAvailable = input<boolean>(false);
  /** Whether the room's shared Canvas is offered here (data plane provides a canvas adapter). */
  readonly canvasAvailable = input<boolean>(false);
  /** Whether the paired app is in this room: Open in Meshrooms if so, else Add to Meshrooms. */
  readonly appInRoom = input<boolean>(true);
  readonly addingToApp = input<boolean>(false);

  readonly inviteRequested = output<'person' | 'phone'>();
  readonly meshRequested = output();
  /** Find in the conversation, picked from the phone's actions menu (wide layouts keep the Find button over the transcript). */
  readonly findRequested = output();
  /** Add to Meshrooms, pressed in the header or its menu. */
  readonly addToApp = output();
  /** The desktop app's dialog: what it is, its installer, and pairing this browser with it. */
  readonly desktopApp = output();
  /** A row of the bell's panel was pressed: show that message, thread, decision (its key) or task (its id). */
  readonly openMessage = output<string>();
  readonly openThread = output<string>();
  readonly openDecision = output<string>();
  readonly openTask = output<string>();

  /** Single compact layout decision (`<= 760px` viewport OR `< 600px` room pane). */
  protected readonly compact = this.layout.compact;

  private readonly rooms = inject(RoomsStore);
  /** What waits in the other rooms, on the phone's back link: inside a room the rooms bar is not shown. */
  protected readonly otherRooms = computed<UnreadCount>(() => {
    const openId = this.roomId();
    const waiting = Object.entries(this.rooms.counts())
      .filter(([id]) => id !== openId)
      .flatMap(([, entry]) => entry.waiting ?? []);
    return { unread: this.rooms.otherUnread(), mentions: this.rooms.otherMentions(), waiting };
  });

  protected readonly decisionsOpen = computed(
    () => this.sidePanel.kind() === 'decisions'
  );
  protected readonly workOpen = computed(() => this.sidePanel.kind() === 'work');
  protected readonly tasksOpen = computed(() => this.sidePanel.kind() === 'tasks');
  protected readonly documentsOpen = computed(() => this.sidePanel.kind() === 'documents');
  protected readonly canvasOpen = computed(() => this.sidePanel.kind() === 'canvas');
  protected readonly detailsOpen = computed(
    () => this.sidePanel.kind() === 'details'
  );

  protected readonly appJoinHref = computed(() =>
    joinLink(this.doc.location.origin, this.roomId())
  );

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
    const historyPart = this.historyForNewcomers()
      ? ` \u00b7 ${h.historyNewcomersOn}`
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
    const historyPart = this.historyForNewcomers()
      ? ` \u00b7 ${h.historyOnShort}`
      : '';
    return `${people}${agentsPart}${workingPart}${historyPart}`;
  });

  private wasPanelOpen = false;
  private lastOpener: string | undefined;

  constructor() {
    effect(() => {
      const panel = this.sidePanel.panel();
      const open = panel.kind !== 'none';
      if (open) {
        this.lastOpener = panel.opener;
      } else if (this.wasPanelOpen && this.lastOpener) {
        const target = this.lastOpener;
        this.lastOpener = undefined;
        afterNextRender(() => {
          const btn =
            target === 'decisions' ? this.decisionsBtn()
            : target === 'tasks' ? this.tasksBtn()
            : target === 'documents' ? this.documentsBtn()
            : target === 'canvas' ? this.canvasBtn()
            : target === 'details' ? this.detailsBtn()
            : undefined;
          btn?.nativeElement.focus({ preventScroll: true });
        }, { injector: this.injector });
      }
      this.wasPanelOpen = open;
    });
  }

  protected togglePanel(kind: 'decisions' | 'documents' | 'canvas' | 'tasks' | 'details' | 'work'): void {
    if (this.sidePanel.kind() === kind) {
      this.sidePanel.close();
      return;
    }
    if (kind === 'decisions') this.sidePanel.openDecisions('decisions');
    else if (kind === 'documents') this.sidePanel.openDocuments('documents');
    else if (kind === 'canvas') this.sidePanel.openCanvas(undefined, 'canvas');
    else if (kind === 'tasks') this.sidePanel.openTasks('tasks');
    else if (kind === 'details') this.sidePanel.openDetails('members', 'details');
    else this.sidePanel.openWork(undefined, 'work');
  }

  protected onMenuAction(action: RoomMenuAction): void {
    if (action === 'invite') this.inviteRequested.emit('person');
    else if (action === 'find') this.findRequested.emit();
    else if (action === 'phone') this.inviteRequested.emit('phone');
    else if (action === 'mesh') this.meshRequested.emit();
    else if (action === 'add-to-app') this.addToApp.emit();
    else if (action === 'desktop') this.desktopApp.emit();
    else this.togglePanel(action);
  }
}
