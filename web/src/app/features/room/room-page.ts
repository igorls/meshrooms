import { DOCUMENT } from '@angular/common';
import {
  Component,
  DestroyRef,
  ElementRef,
  Injector,
  afterEveryRender,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  linkedSignal,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { TranslationService } from '@angular-translation-service/core';
import { agentActivities } from '@domain/browser/agent-presence';
import { BOARD_DEFAULT, BOARD_MIN, BOARD_STEP, boardLimits } from '@domain/browser/panel';
import { APP_DEVICE_LABEL } from '@domain/browser/pairing';
import { deviceLabel } from '@domain/browser/phone-pairing';
import { deviceFingerprint, type BrowserMember, type NewcomerMode } from '@domain/browser/protocol';
import { parseThreadId } from '@domain/browser/work-threads';
import type { TimelineZoom } from '@domain/browser/work-stream';
import { DeferError } from '../../boot/defer-error';
import type { LeaveRoomCheck } from '../../boot/leave-room-guard';
import { LoadFailure } from '../../boot/load-failure';
import { TabTitle } from '../../boot/tab-title';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { Clock } from '../../platform/clock';
import { Copy } from '../../platform/i18n/copy';
import { ErrorCopy } from '../../platform/i18n/error-copy';
import { errorCodeOf } from '@domain/browser/errors';
import { LayoutState } from '../../platform/layout-state';
import { LocalAgentsStore } from '../../state/local/local-agents-store';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { forgetRoomLink } from '../../state/prefs/room-link-pref';
import { SidePanelStore, type SidePanelKind } from '../../state/prefs/side-panel-store';
import { AttentionStore } from '../../state/room/attention-store';
import { BoardStore } from '../../state/room/board-store';
import { DecisionsStore } from '../../state/room/decisions-store';
import { FilesStore } from '../../state/room/files-store';
import { PresenceStore } from '../../state/room/presence-store';
import { admittedListing } from '../../state/room/device-listing';
import { RoomStore } from '../../state/room/room-store';
import { ThreadStore } from '../../state/room/thread-store';
import { TimelineStore } from '../../state/room/timeline-store';
import { TopicStore } from '../../state/room/topic-store';
import { RoomCommands } from '../../state/rooms/room-commands';
import { RoomSessions } from '../../state/rooms/room-sessions';
import { NotifyWatch } from '../../state/notify/notify-watch';
import { RoomsStore } from '../../state/rooms/rooms-store';
import type { MemberView } from '../../ui/avatar/avatar';
import { Button } from '../../ui/button/button';
import { DialogService, type ConfirmDialogOptions, type DialogRef } from '../../ui/dialog/dialog';
import { DesktopRoomAdd } from '../desktop-pairing/desktop-pairing';
import { openDesktopPairingDialog, type DesktopPairingDialogData } from '../desktop-pairing/desktop-pairing-dialog';
import { Lobby } from '../lobby/lobby';
// Keep this import separate so Angular can defer the reader without loading it with the shell.
import { InboxPanel } from '../shell/inbox-panel';
import { Inbox, RoomsShell, type RailAgent } from '../shell/shell';
import type { RoomMapEntry } from '../../data-plane/protocol.model';
import { RoomMap } from './room-map/room-map';
import { newMapPlace } from './room-map/room-map.model';
import { AgentStrip } from './agent-strip/agent-strip';
import { ResizeHandle } from '../../ui/resize-handle/resize-handle';
import { TaskBoard } from './board/board';
import { CanvasPanel } from './canvas/canvas';
import { WorkspaceNotShared } from './workspace/workspace-not-shared';
import { Composer } from './composer/composer';
import { Conversation } from './conversation/conversation';
import { RoomAvatarUrls } from './conversation/room-avatar-urls';
import { RoomImages } from './room-images';
import { DecisionsPanel } from './decisions/decisions';
import { DocumentsPanel } from './documents/documents';
import { RoomHeader } from './header/room-header';
import type { LocalAgentFocusRequest } from './local-agents/local-agents';
import { NeedsYou } from './needs-you/needs-you';
import { panelPush, type PanelPush } from './panel-push';
import { AgentCta, BecameHostNotice, BridgeNotice, ExpiryNotice, PauseBanner, WelcomeBanner } from './notices/notices';
// Imported from their own files, not the notices barrel: the room page loads them in a @defer block.
import { JoinRequests, type JoinRequestDecision } from './notices/join-requests';
import { TrustNotice } from './notices/trust-notice';
import { ReachNotice } from './notices/reach-notice';
import type { ReplyAuthorLink } from './room-settings/agent-row';
import type { RoomSettingsNext, RoomSettingsPage } from './room-settings/room-settings-dialog';
import { SidePane } from './side-pane/side-pane';
import { AwayStrip, TopicBar, TopicTree } from './topics/topics';
import { RecentRooms } from '../rooms-home/rooms-home';

/** Each side panel's element id, for the one resize handle they share. */
const SIDEBAR_IDS: Readonly<Record<SidePanelKind, string>> = {
  none: '',
  home: 'browser-work',
  work: 'browser-work',
  tasks: 'task-board',
  decisions: 'browser-decisions',
  documents: 'browser-documents',
  canvas: 'browser-canvas',
};

/** How many faces the header's Members button shows. */
const HEADER_FACES = 4;

@Component({
  selector: 'mr-room-page',
  imports: [
    RouterLink,
    Button,
    Inbox,
    InboxPanel,
    RoomsShell,
    Lobby,
    RoomHeader,
    Conversation,
    Composer,
    ExpiryNotice,
    TrustNotice,
    PauseBanner,
    AgentCta,
    BecameHostNotice,
    BridgeNotice,
    ReachNotice,
    JoinRequests,
    WelcomeBanner,
    AgentStrip,
    RoomMap,
    NeedsYou,
    AwayStrip,
    TopicBar,
    TopicTree,
    SidePane,
    DecisionsPanel,
    DocumentsPanel,
    CanvasPanel,
    WorkspaceNotShared,
    TaskBoard,
    ResizeHandle,
    DeferError,
    RecentRooms,
  ],
  providers: [
    RoomStore,
    TimelineStore,
    ThreadStore,
    PresenceStore,
    BoardStore,
    DecisionsStore,
    FilesStore,
    AttentionStore,
    TopicStore,
    RoomAvatarUrls,
    RoomImages,
    DesktopRoomAdd,
  ],
  templateUrl: './room-page.html',
  styleUrl: './room-page.css',
})
export class RoomPage implements LeaveRoomCheck {
  private readonly doc = inject(DOCUMENT);
  private readonly hostEl = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly router = inject(Router);
  private readonly i18n = inject(TranslationService);

  private readonly workspaceEl = viewChild<ElementRef<HTMLElement>>('workspaceEl');
  private readonly injector = inject(Injector);
  private panelPush: PanelPush | undefined;
  private readonly header = viewChild(RoomHeader);

  protected readonly replyToId = signal<string | null>(null);
  protected readonly inboxRoom = linkedSignal<string | null>(() => { this.id(); return null; });
  protected readonly inboxOpen = computed(() => this.inboxRoom() === this.id() && this.roomStore.admitted());
  protected toggleInbox(): void {
    this.inboxRoom.set(this.inboxOpen() ? null : this.id());
    if (!this.inboxOpen()) {
      afterNextRender(() => this.hostEl.nativeElement.querySelector<HTMLElement>('.inbox-link, .mr-inbox--header button')?.focus(), { injector: this.injector });
    }
  }
  protected readonly mapOpen = linkedSignal(() => ({ room: this.id(), open: false }));
  protected readonly mapPlace = linkedSignal(() => ({
    room: this.id(),
    place: signal(newMapPlace()),
  }));

  protected showMap(open: boolean): void {
    const restoreTrigger = this.mapOpen().open && !open;
    this.mapOpen.set({ room: this.id(), open });
    if (restoreTrigger) {
      afterNextRender(() => {
        this.hostEl.nativeElement.querySelector<HTMLElement>('.room-map-button')?.focus({preventScroll:true});
      }, {injector:this.injector});
    }
  }

  protected openMapEntry(entry: RoomMapEntry): void {
    this.mapOpen.set({ room: this.id(), open: false });
    if (entry.decision) {
      this.openDecisionWork(entry.decision);
      return;
    }
    if (entry.threadId) {
      this.openThread(entry.threadId);
      return;
    }
    this.topicStore.setActiveTopic(null);
    // Let the full topic projection settle before looking up the canonical device/message key.
    const id = this.id();
    afterNextRender(
      () => {
        if (this.id() === id) this.onOpenMessage(entry.key);
      },
      { injector: this.injector },
    );
  }

  protected readonly jumpLatestTick = signal(0);
  /** Find, asked for from the phone's room actions menu. */
  protected readonly findTick = signal(0);
  protected readonly findOpen = signal(false);
  protected readonly jumpToKeyRequest = signal<{ readonly seq: number; readonly key: string } | null>(null);
  protected readonly mentionRequest = signal<{ readonly seq: number; readonly name: string } | null>(null);
  protected readonly droppedFiles = signal<{ readonly seq: number; readonly files: readonly File[] } | null>(null);
  protected readonly localAgentFocusRequest = signal<LocalAgentFocusRequest | null>(null);
  protected readonly paneI18nReady = signal(false);
  /**
   * "Request sent." for screen readers only: the waiting screen already shows the request visibly, so a banner on top of
   * it would say the same thing twice. Spoken through a polite live region while the request waits.
   */
  private readonly joinRequestSent = signal(false);
  protected readonly joinAnnouncement = computed(() =>
    this.joinRequestSent() && !this.roomStore.admitted() ? this.text().lobby.requestSent : ''
  );

  private readonly destroyRef = inject(DestroyRef);
  private readonly plane = inject(DATA_PLANE);
  private readonly dialogs = inject(DialogService);
  private readonly clock = inject(Clock);
  private readonly copy = inject(Copy);
  private readonly paneText = this.copy.select('pane');
  private readonly errorCopy = inject(ErrorCopy);
  protected readonly layout = inject(LayoutState);
  private readonly loadFailure = inject(LoadFailure);
  private readonly roomImages = inject(RoomImages);
  private readonly tabTitle = inject(TabTitle);
  private readonly localAgentsStore = inject(LocalAgentsStore, { optional: true });
  private readonly roomAvatarUrls = inject(RoomAvatarUrls);

  protected readonly prefs = inject(PrefsStore);
  protected readonly sidePanel = inject(SidePanelStore);
  protected readonly rooms = inject(RoomsStore);
  private readonly notifyWatch = inject(NotifyWatch);
  protected readonly commands = inject(RoomCommands);
  protected readonly sessions = inject(RoomSessions);

  protected readonly roomStore = inject(RoomStore);
  protected readonly timelineStore = inject(TimelineStore);
  protected readonly threadStore = inject(ThreadStore);
  protected readonly presenceStore = inject(PresenceStore);
  protected readonly boardStore = inject(BoardStore);
  protected readonly decisionsStore = inject(DecisionsStore);
  protected readonly filesStore = inject(FilesStore);
  protected readonly attentionStore = inject(AttentionStore);
  protected readonly topicStore = inject(TopicStore);
  protected readonly desktopAdd = inject(DesktopRoomAdd);

  protected readonly text = this.copy.select('room');
  protected readonly common = this.copy.select('common');
  protected readonly isLocal = this.plane.isLocal;
  /** Whether this data plane provides a room-shared Canvas adapter (enabled once canvas-substrate wires DataPlane.canvasAdapter). */
  protected readonly canvasAvailable = !!this.plane.canvasAdapter;
  /** A Canvas panel saved from another visit reopens only where this data plane enables shared Canvas. */
  private readonly closeUnavailableCanvas = effect(() => {
    if (!this.canvasAvailable && this.sidePanel.kind() === 'canvas') {
      untracked(() => { this.sidePanel.closeWithoutSaving(); });
    }
  });
  /**
   * The desktop app's device an Add to desktop app linked here: the room page says it is added only once the room's
   * verified roster lists it (state/room/device-listing.ts admittedListing), not on the room service's answer.
   */
  private readonly appLinked = signal<{ readonly room: string; readonly device: string } | null>(null);
  private readonly followAppLinked = effect(() => {
    const linked = this.appLinked();
    if (!linked) return;
    if (this.id() !== linked.room) {
      untracked(() => { this.appLinked.set(null); });
      return;
    }
    const room = { id: linked.room, trust: this.roomStore.trust, devices: this.roomStore.devices };
    // Listed, and as this person's device: the app was linked as their companion. With a verified roster, its own entry
    // says whose device it is (trust.ownDevices); only a room with no roster at all has nothing but the service's lists.
    if (admittedListing(room, linked.room, linked.device) !== 'listed') return;
    const trust = this.roomStore.trust(), me = this.roomStore.memberId();
    const mine = trust.host !== undefined
      ? !!trust.ownDevices?.includes(linked.device)
      : !!me && this.roomStore.devices().some(d => d.id === linked.device && d.memberId === me);
    if (!mine) return;
    const added = this.text().header.addedToApp;
    untracked(() => {
      this.appLinked.set(null);
      this.roomStore.setNotice(added);
    });
  });
  protected readonly boardMin = BOARD_MIN;
  protected readonly boardStep = BOARD_STEP;
  protected readonly boardDefault = BOARD_DEFAULT;

  readonly id = input.required<string>();
  readonly work = input<string | undefined>(undefined);

  protected readonly initialTitle = signal('');
  protected readonly initialNewcomers = signal<NewcomerMode>('after');
  protected readonly closedReason = signal<string | null>(null);
  protected readonly openFailure = signal<unknown>(null);
  protected readonly infoLoaded = signal(false);
  protected readonly everJoined = signal(false);
  protected readonly retryTick = signal(0);

  protected readonly displayTitle = computed(
    () => this.roomStore.title() || this.initialTitle()
  );

  protected readonly effectiveClosed = computed(
    () => this.closedReason() ?? this.roomStore.closed()
  );

  protected readonly ready = computed(
    () =>
      Boolean(this.effectiveClosed()) ||
      this.roomStore.hasStatus() ||
      Boolean(this.openFailure()) ||
      Boolean(this.roomStore.network())
  );

  protected readonly connectionProblem = computed(() => {
    const net = this.roomStore.network();
    if (net) {
      return net.code ? { code: net.code, message: net.problem } : net.problem;
    }
    return this.openFailure();
  });

  protected readonly signInRequired = computed(() => {
    const net = this.roomStore.network();
    if (net?.signInRequired) return true;
    const err = this.openFailure();
    if (err && typeof err === 'object' && 'code' in err) {
      const code = (err as { code?: unknown }).code;
      return code === 'local-session-expired' || code === 'local-sign-in-link-failed';
    }
    return false;
  });

  protected readonly upgradeRequired = computed(() => {
    if (this.roomStore.network()?.upgrade) return true;
    const err = this.openFailure();
    if (err && typeof err === 'object') {
      const rec = err as { code?: unknown; status?: unknown };
      return rec.code === 'upgrade-required' || rec.status === 426;
    }
    return false;
  });

  protected readonly effectiveError = computed(
    () => this.roomStore.error() ?? this.commands.error()
  );

  /** Another tab of this browser holds the room: it said so, or a write here was fenced off. */
  protected readonly roomLost = computed(
    () => this.roomStore.lost() || errorCodeOf(this.effectiveError()) === 'storage-fenced'
  );

  /**
   * A lost room shows one banner, the way back (reload). The error and the reconnect banner behind it would say the
   * same, and "Reconnecting…" under the composer would promise something this tab won't do.
   */
  protected readonly shellError = computed(() => (this.roomLost() ? null : this.effectiveError()));
  protected readonly shellConnectionProblem = computed(() => (this.roomLost() ? null : this.connectionProblem()));

  protected readonly effectiveNotice = computed(
    () => this.roomStore.notice() ?? this.commands.notice()
  );

  protected readonly effectiveBusy = computed(
    () => this.roomStore.busy() || this.commands.busy()
  );

  protected readonly unavailableHeading = computed(() => {
    const t = this.text();
    if (this.upgradeRequired()) return this.common().notices.updateAvailable;
    if (this.signInRequired()) return t.unavailableSignInHeading;
    return this.isLocal ? t.unavailableLocalHeading : t.unavailableHeading;
  });

  /** The person's other rooms, so a room that can't open (open in another tab, say) still leaves a way on. */
  protected readonly otherRooms = computed(() => this.rooms.recent().filter(room => room.id !== this.id()));

  protected readonly unavailableDetail = computed(() => {
    const prob = this.connectionProblem();
    return prob ? this.errorCopy.messageFor(prob) : '';
  });

  protected readonly selfMember = computed<MemberView | null>(() => {
    const memberId = this.roomStore.memberId();
    if (!memberId) return null;
    const match = this.roomStore.members().find(m => m.id === memberId);
    if (!match) return null;
    return {
      id: match.id,
      name: match.name,
      role: match.role ?? 'human',
      avatarHash: match.avatar ?? null,
    };
  });

  protected readonly peopleCount = computed(
    () =>
      this.roomStore
        .members()
        .filter(m => (m.role ?? 'human') === 'human').length
  );

  protected readonly agentsList = computed(() =>
    this.roomStore.members().filter(m => m.role === 'agent')
  );

  protected readonly workingCount = computed(() =>
    this.railAgents().filter(agent => agent.working).length
  );

  /**
   * Each agent's activity as this device sees it. The rail, the header's count and the reach notice all go by it, so an
   * agent that stopped checking in is never counted as working in one place and flagged in another.
   */
  protected readonly now = this.clock.minute;

  protected readonly agentActivities = computed(() =>
    agentActivities(
      this.agentsList(),
      this.roomStore.devices(),
      this.presenceStore.connected(),
      this.presenceStore.activity(),
      this.now()
    )
  );

  /** The agents whose own session has to be there for them to answer: not those the room service can wake. */
  protected readonly sessionAgents = computed(() => {
    const wakeable = new Set(this.roomStore.devices().filter(d => d.wakeable).map(d => d.memberId));
    return this.agentsList().filter(agent => !wakeable.has(agent.id));
  });

  /** The rail's "Active in room" card: the agents working now, each with its own note. */
  protected readonly railAgents = computed<readonly RailAgent[]>(() => {
    const activities = this.agentActivities();
    return this.agentsList().map(agent => {
      const a = activities.get(agent.id);
      const working = a?.state === 'working' && a.quiet === undefined;
      return {
        id: agent.id,
        name: agent.name,
        working,
        ...(working && a.note ? { note: a.note } : {}),
      };
    });
  });

  /** The host ticks per admission whether the member gets the room's documents and canvas, where not everyone does. */
  protected readonly offerShare = computed(
    () => this.roomStore.hasStatus() && this.roomStore.canOfferWorkspace()
  );

  /** Likewise its earlier messages, tasks and decisions. */
  protected readonly offerHistory = computed(
    () => this.roomStore.hasStatus() && this.roomStore.canOfferHistory()
  );

  /** What new members can see of the room's past; from the room service until the room's own status is here. */
  protected readonly newcomers = computed(() =>
    this.roomStore.hasStatus() ? this.roomStore.newcomers() : this.initialNewcomers()
  );

  /** The person's own name in this room, for the welcome banner to offer to change. */
  protected readonly selfName = computed(() => {
    const memberId = this.roomStore.memberId();
    return (memberId && this.roomStore.members().find(m => m.id === memberId)?.name) ?? '';
  });

  protected readonly selfIsHuman = computed(() => {
    const memberId = this.roomStore.memberId();
    if (!memberId) return false;
    return this.roomStore.members().find(m => m.id === memberId)?.role !== 'agent';
  });

  protected readonly hasOwnAgent = computed(() => {
    const memberId = this.roomStore.memberId();
    return Boolean(memberId && this.agentsList().some(a => a.operatorId === memberId));
  });

  protected readonly hasAgentInvite = computed(() => this.roomStore.agentInvites().length > 0);

  protected readonly hasMessages = computed(() => this.timelineStore.keys().length > 0);

  /** Needs you or Since you were away is on screen. */
  protected readonly attentionShown = computed(() => {
    const a = this.attentionStore.attention();
    const needsYou = a.messages.length + a.decisions.length + a.tasks.length + (a.roles?.length ?? 0) > 0;
    return needsYou || this.topicStore.awayVisible();
  });

  protected readonly hasAgentMessages = this.timelineStore.hasAgentMessages;

  protected readonly messageSummaries = this.timelineStore.messageSummaries;

  /** When each member last wrote, among the messages loaded. */
  protected readonly lastWrote = computed<Readonly<Record<string, number>>>(() => {
    const out: Record<string, number> = {};
    for (const message of this.messageSummaries()) {
      out[message.memberId] = Math.max(Object.hasOwn(out, message.memberId) ? out[message.memberId] : 0, message.at);
    }
    return out;
  });

  protected readonly avatarUrls = computed<Readonly<Record<string, string>>>(() => {
    const roomId = this.id();
    const out: Record<string, string> = {};
    for (const member of this.roomStore.members()) {
      const url = this.roomAvatarUrls.urlSignal(roomId, member.id, member.avatar)?.();
      if (url) out[member.id] = url;
    }
    return out;
  });

  /** Who the Members button shows: the agents at work first, then the people, then the other agents. */
  protected readonly headerFaces = computed<readonly MemberView[]>(() => {
    const urls = this.avatarUrls();
    const working = new Set(this.railAgents().filter(agent => agent.working).map(agent => agent.id));
    const rank = (m: BrowserMember): number => (working.has(m.id) ? 0 : m.role === 'agent' ? 2 : 1);
    return [...this.roomStore.members()]
      .sort((a, b) => rank(a) - rank(b))
      .slice(0, HEADER_FACES)
      .map(m => ({
        id: m.id,
        name: m.name,
        role: m.role ?? 'human',
        avatarHash: m.avatar ?? null,
        avatarUrl: urls[m.id] ?? null,
        ...(working.has(m.id) ? { status: 'working' as const } : {}),
      }));
  });

  protected readonly replyAuthorsByMember = computed<Readonly<Record<string, readonly ReplyAuthorLink[]>>>(() => {
    // Activity is reported by device. Use the same live device and freshness checks as the roster.
    const activity = this.agentActivities();
    const names = new Map(this.roomStore.members().map(m => [m.id, m.name]));
    const out: Record<string, ReplyAuthorLink[]> = {};

    for (const agent of this.agentsList()) {
      const act = activity.get(agent.id);
      if (act?.state !== 'working' || act.quiet !== undefined || !act.on.messages?.length) continue;
      const msgIds = act.on.messages;
      const msgById = this.timelineStore.messageSummaryById();
      const links: ReplyAuthorLink[] = [];
      for (const msgId of msgIds) {
        const msg = msgById.get(msgId);
        const name = msg ? names.get(msg.memberId) : undefined;
        if (msg && name) {
          links.push({ messageId: msg.id, name });
        }
      }
      if (links.length > 0) out[agent.id] = links;
    }
    return out;
  });

  protected readonly wakeLabels = computed<Readonly<Record<string, string>>>(() => {
    if (!this.isLocal || !this.localAgentsStore) return {};
    const roomId = this.id();
    const out: Record<string, string> = {};
    for (const agent of this.localAgentsStore.agents()) {
      const here = agent.rooms.find(r => r.roomId === roomId);
      if (here?.memberId && here.binding.state) {
        out[here.memberId] = here.binding.state;
      }
    }
    return out;
  });

  private readonly olderAvailable = computed(() => this.timelineStore.window().hasOlder);

  protected readonly highlightedTaskId = computed(() => {
    const w = this.sidePanel.panel().selectedWork;
    return w?.kind === 'task' ? w.key : undefined;
  });

  /** The workspace's width (conversation and side panel), kept current as the window and the rooms rail change it. */
  private readonly workspaceWidth = signal(0);

  /** The widest the side panel may be: the same bound the CSS draws it with, so the handle reports what is shown. */
  protected readonly boardMax = computed(() => {
    this.layout.paneBeside();
    const measured = this.workspaceWidth();
    const viewport = this.doc.defaultView?.innerWidth ?? 1280;
    const avail = measured || this.workspaceEl()?.nativeElement.clientWidth || viewport;
    return boardLimits(avail, viewport).max;
  });

  protected readonly docRequest = signal<{roomId:string; nodeId:string} | null>(null);
  protected showDocument(nodeId: string): void {
    this.docRequest.set({roomId:this.id(),nodeId});
    this.sidePanel.openDocuments();
  }
  /** Below the side-by-side width, an open panel takes the conversation's place. */
  protected readonly panelCovering = computed(() => {
    const kind = this.sidePanel.kind();
    return !this.layout.paneBeside() && kind !== 'none';
  });

  /**
   * Whether the last change went from one open panel to another, rather than opening or closing one: the new panel is
   * then in place at once and the old one fades off it instead of sliding (styles/panel-motion.css).
   */
  protected readonly panelSwitching = linkedSignal<SidePanelKind, boolean>({
    source: () => this.sidePanel.kind(),
    computation: (kind, previous) => kind !== 'none' && (previous?.source ?? 'none') !== 'none',
  });

  /** The id of the panel beside the conversation, which the resize handle controls; empty when none is open. */
  protected readonly sidebarId = computed(() => SIDEBAR_IDS[this.sidePanel.kind()]);

  protected readonly boardResizeLabel = computed(() =>
    this.paneI18nReady() ? this.paneText().board.resizeHandle : ''
  );

  private activeRoomCleanup: ((next?: string) => void) | undefined;
  private activeBootToken: object | undefined;
  private paneI18nPromise: Promise<void> | undefined;

  constructor() {
    this.roomImages.onChosen = ({ action, messageId }) => {
      // An answer to a message further back than what is loaded brings it into view first.
      if (action === 'show' || this.timelineStore.resolveRowKey(messageId) === null) this.showInConversation(messageId);
      if (action === 'reply') {
        this.uncoverConversation();
        this.onReplyRequested(messageId);
      }
    };

    effect(() => {
      const roomId = this.id();
      this.retryTick();
      const workParam = untracked(() => this.work());
      this.bindStores(roomId);
      this.sidePanel.restoreOnOpen(untracked(() => this.layout.paneBeside()), workParam);
      untracked(() => { void this.bootRoom(roomId); });
    });

    effect(() => {
      this.timelineStore.setViewerId(this.roomStore.memberId());
    });

    // Once this device is in the room, the tab no longer keeps the secret and pin of the link it joined with.
    effect(() => {
      if (this.roomStore.admitted()) forgetRoomLink(untracked(() => this.id()));
    });

    // A row of the bell pointed here from another room: show what it named, once the room is on the page.
    effect(() => {
      const roomId = this.id();
      if (!this.roomStore.admitted() || this.rooms.openTarget()?.roomId !== roomId) return;
      untracked(() => {
        const target = this.rooms.takeOpenTarget(roomId);
        if (!target) return;
        if (target.kind === 'invite') this.openInvite('person');
        else if (target.kind === 'decision') this.openDecisionWork(target.key);
        else if (target.kind === 'message') this.onOpenMessage(target.id);
        else if (target.kind === 'thread') this.openThread(target.id);
        else this.openTask(target.id);
      });
    });

    effect(() => {
      this.timelineStore.setTopic(this.topicStore.activeTopic());
    });

    effect(() => {
      if (this.roomStore.admitted()) {
        this.everJoined.set(true);
      }
      if (this.roomStore.admitted() || this.sidePanel.kind() !== 'none') {
        untracked(() => {
          void this.ensurePaneI18n();
        });
      }
    });

    effect(() => {
      const el = this.workspaceEl()?.nativeElement;
      const width = this.prefs.boardWidth();
      if (el) {
        el.style.setProperty('--board-width', `${String(width)}px`);
      }
    });

    effect(() => {
      const title = this.displayTitle();
      this.tabTitle.setBaseTitle(title || null);
    });

    effect(onCleanup => {
      const el = this.workspaceEl()?.nativeElement;
      if (!el) return;
      onCleanup(this.layout.observeWidth(el, width => {
        this.workspaceWidth.set(width);
      }));
    });

    // A panel opening or closing beside the conversation moves the conversation's edge with it (panel-push.ts).
    // Going from one panel to another leaves the conversation where it is, and below the side-by-side width a panel
    // covers the conversation instead of sitting beside it.
    effect(onCleanup => {
      const el = this.workspaceEl()?.nativeElement;
      if (!el) return;
      const push = panelPush(el);
      this.panelPush = push;
      onCleanup(() => {
        push.dispose();
        if (this.panelPush === push) this.panelPush = undefined;
      });
    });

    let shownKind: SidePanelKind | undefined;
    effect(() => {
      const kind = this.sidePanel.kind();
      const before = shownKind;
      shownKind = kind;
      if (before === undefined || before === kind) return;
      if (before !== 'none' && kind !== 'none') return;
      if (!untracked(() => this.layout.paneBeside())) return;
      const settle = this.panelPush?.measure();
      if (settle) afterNextRender({ read: settle }, { injector: this.injector });
    });

    // On a phone a sideways swipe across the room shows the view beside the one on screen.
    effect(onCleanup => {
      const el = this.workspaceEl()?.nativeElement;
      if (!el || !this.layout.viewportCompact()) return;
      // The gesture's code arrives only where the phone layout is on screen.
      let detach: (() => void) | undefined;
      let gone = false;
      void import('./header/view-swipe').then(
        ({ attachViewSwipe }) => {
          if (gone) return;
          detach = attachViewSwipe(el, by => {
            this.header()?.stepView(by);
          });
        },
        (err: unknown) => {
          this.loadFailure.fromChunk(err);
        }
      );
      onCleanup(() => {
        gone = true;
        detach?.();
      });
    });

    // Room settings goes with the room it is about.
    effect(() => {
      this.id();
      if (this.settingsAllowed()) return;
      this.settingsDialog?.close();
    });
    effect(onCleanup => {
      this.id();
      onCleanup(() => {
        this.settingsDialog?.close();
      });
    });

    // The panel that came with the room gives way when the window becomes too narrow to show it beside the
    // conversation, and comes back with the width for it. One the person opened stays, over the conversation.
    let wasBeside: boolean | undefined;
    effect(() => {
      const beside = this.layout.paneBeside();
      const before = wasBeside;
      wasBeside = beside;
      if (before === undefined || before === beside) return;
      untracked(() => {
        const panel = this.sidePanel.panel();
        if (!beside && panel.restored) this.sidePanel.closeWithoutSaving();
        else if (beside && panel.kind === 'none') this.sidePanel.restoreOnOpen(true);
      });
    });

    afterNextRender(() => {
      const detach = this.layout.observeRoomPane(this.hostEl.nativeElement);
      this.destroyRef.onDestroy(detach);
    });

    if (typeof MR_PERF_HOOKS !== 'undefined' && MR_PERF_HOOKS) {
      afterEveryRender(() => {
        const win = this.doc.defaultView as
          | (Window & { __mrPerf?: { cdPasses?: number } })
          | null;
        if (!win) return;
        const perf = (win.__mrPerf ??= {});
        perf.cdPasses = (perf.cdPasses ?? 0) + 1;
      });
    }

    this.destroyRef.onDestroy(() => {
      const route = this.router.currentNavigation()?.finalUrl?.root.children['primary']?.segments;
      const next = route?.[0]?.path === 'r' ? route[1]?.path : undefined;
      this.settingsDialog?.close();
      this.activeRoomCleanup?.(next);
      this.sidePanel.resetInMemory();
    });
  }

  hasUnsavedRoomWork(): boolean {
    return this.roomStore.hasUnsavedExitBlocker();
  }

  leaveConfirmOptions(): ConfirmDialogOptions {
    const t = this.text();
    const c = this.common();
    return {
      title: t.leaveConfirmTitle,
      message: t.leaveConfirmMessage,
      confirmLabel: t.leaveConfirmLeave,
      cancelLabel: c.actions.cancel,
      tone: 'danger',
    };
  }

  protected retryOpen(): void {
    this.retryTick.update(n => n + 1);
  }

  protected clearError(): void {
    this.roomStore.setError(null);
    this.commands.clearFeedback();
    if (!this.roomStore.hasStatus()) {
      this.retryOpen();
    }
  }

  protected clearNotice(): void {
    this.roomStore.setNotice(null);
    this.commands.clearNotice();
  }

  protected reload(): void {
    this.loadFailure.reload();
  }

  protected async onAskJoin(event: { readonly kind: 'person' | 'companion'; readonly name: string }): Promise<void> {
    const roomId = this.id();
    const requestName = event.kind === 'person' ? event.name : 'Companion device';
    const label = deviceLabel(
      this.doc.defaultView?.navigator.userAgent ?? '',
      this.doc.defaultView?.navigator.maxTouchPoints ?? 0
    );
    try {
      await this.commands.run(roomId, 'request', { name: requestName, kind: event.kind, label });
      if (event.kind === 'person') {
        this.prefs.writeLocalPref('display-name', event.name);
        this.rooms.setDisplayName(event.name);
      }
      this.joinRequestSent.set(true);
    } catch {
      // Captured in RoomCommands.error and displayed in BannerStack.
    }
  }

  protected async onCancelJoin(requestId: string): Promise<void> {
    try {
      await this.commands.cancelJoin(this.id(), requestId);
      // An abandoned invite: a reload no longer carries the link's secret and pin (entry-context.ts RoomLink).
      forgetRoomLink(this.id());
      this.joinRequestSent.set(false);
      this.roomStore.setNotice(this.text().lobby.requestCanceled);
    } catch {
      // Captured in RoomCommands.error and displayed in BannerStack.
    }
  }

  protected async decideJoin(decision: JoinRequestDecision): Promise<void> {
    try {
      await this.commands.decideJoin(
        this.id(),
        decision.requestId,
        decision.admit,
        Boolean(decision.block),
        decision.expectKey,
        { workspace: decision.shareWorkspace === true, history: decision.shareHistory === true }
      );
    } catch {
      // Captured in RoomCommands.error and displayed in BannerStack.
    }
  }

  /** Room settings › Members › Replace agent: the invite dialog, making a link that hands this agent's place to another agent app. */
  protected openReplaceAgent(member: BrowserMember): void {
    this.openInvite('agent', { memberId: member.id, name: member.name });
  }

  protected openInvite(tab: 'person' | 'agent', replace?: { readonly memberId: string; readonly name: string }): void {
    const roomId = this.id();
    const roomOrigin = this.plane.roomOrigin(roomId);
    // The room link carries this device's link secret and the host's pin (BrowserPeers.inviteFragment), which the
    // room service never sees: a request made with it proves its key to the host.
    const trust = this.roomStore.trust();
    const shareUrl = `${roomOrigin}/r/${roomId}${trust.invite ? `#${trust.invite}` : ''}`;
    const hostPin = trust.host && /^[0-9a-f]{64}$/.test(trust.host) ? trust.host.slice(0, 32) : undefined;
    const device = this.phoneDevice();
    const ns = ['invite', ...(this.isLocal ? ['local'] : [])] as const;

    void Promise.all([this.i18n.ensureNamespaces([...ns]), import('./invite/invite-dialog')])
      .then(([, { openInviteDialog }]) => {
        openInviteDialog(this.dialogs, {
          roomId,
          roomTitle: this.displayTitle(),
          roomOrigin,
          shareUrl,
          isLocal: this.isLocal,
          newcomers: this.newcomers(),
          newcomersSince: trust.newcomers?.since,
          host: this.roomStore.canManageRoom(),
          viewerMemberId: this.roomStore.memberId(),
          agentVersion: this.rooms.health()?.currentAgentVersion ?? '',
          ...(hostPin ? { hostPin } : {}),
          initialTab: tab,
          ...(replace ? { replace } : {}),
          store: this.roomStore,
          onOpenLocalAgents: () => {
            this.openRoomSettings('members');
          },
          ...(device
            ? {
                onConnectPhone: () => {
                  this.openConnectPhone();
                },
              }
            : {}),
          onNotice: message => {
            this.roomStore.setNotice(message);
          },
        });
      })
      .catch((err: unknown) => {
        this.loadFailure.fromChunk(err);
      });
  }

  /**
   * The device a phone pairs with from this room: this browser's, or in the app the person device's (the room's own id
   * there, else the one the app's health names). Empty until known.
   */
  protected readonly phoneDevice = computed(() => {
    const own = this.roomStore.deviceId();
    return own && own !== 'local' ? own : this.rooms.pairingDevice();
  });

  protected openConnectPhone(): void {
    const device = this.phoneDevice();
    if (!device) return;
    const recent = this.rooms.recent();
    const rooms = recent.length > 0 ? recent : [{ id: this.id(), title: this.displayTitle() }];
    const askingReq = this.roomStore.requests().find(r => r.kind === 'companion');

    void Promise.all([this.i18n.ensureNamespaces(['pairing']), import('../phone/phone-dialog')])
      .then(([, { openPhoneDialog }]) => {
        openPhoneDialog(this.dialogs, {
          rooms,
          name: this.selfMember()?.name || this.rooms.name() || '',
          device,
          ...(askingReq
            ? {
                asking: {
                  label: askingReq.device.label,
                  fingerprint: deviceFingerprint(askingReq.device.id),
                },
              }
            : {}),
          openRoom: { id: this.id(), trust: this.roomStore.trust, devices: this.roomStore.devices },
          onUseCode: () => {
            this.openRoomSettings('you');
          },
          onNotice: message => {
            this.roomStore.setNotice(message);
          },
        });
      })
      .catch((err: unknown) => {
        this.loadFailure.fromChunk(err);
      });
  }

  private readonly settingsPage = signal<RoomSettingsPage>('general');
  private settingsDialog: DialogRef<RoomSettingsNext> | null = null;
  /** A press is waiting for the dialog's code: another one only changes the page it opens on. */
  private settingsOpening = false;

  /** Room settings, on one of its pages. While it is open, it turns to that page. */
  protected openRoomSettings(page: RoomSettingsPage): void {
    this.settingsPage.set(page);
    if (page !== 'members') this.localAgentFocusRequest.set(null);
    if (this.settingsDialog || this.settingsOpening) return;
    this.settingsOpening = true;
    const roomId = this.id();
    void Promise.all([this.ensurePaneI18n(), import('./room-settings/room-settings-dialog')])
      .then(([, { openRoomSettingsDialog }]) => {
        // The room was left, or its copy could not be fetched, while this was on its way.
        if (!this.paneI18nReady() || this.id() !== roomId || !this.settingsAllowed()) return;
        const ref = openRoomSettingsDialog(
          this.dialogs,
          {
            roomId,
            page: this.settingsPage,
            title: this.displayTitle,
            selfName: this.selfName,
            avatarUrls: this.avatarUrls,
            replyAuthorsByMember: this.replyAuthorsByMember,
            offerShare: this.offerShare,
            offerHistory: this.offerHistory,
            localAgentFocusRequest: this.localAgentFocusRequest,
          },
          this.injector
        );
        this.settingsDialog = ref;
        void ref.afterClosed().then(next => {
          if (this.settingsDialog === ref) this.settingsDialog = null;
          this.localAgentFocusRequest.set(null);
          if (next && this.id() === roomId && !this.destroyRef.destroyed) this.afterRoomSettings(next);
        });
      })
      .catch((err: unknown) => {
        this.loadFailure.fromChunk(err);
      })
      .finally(() => {
        this.settingsOpening = false;
      });
  }

  /** Room settings is about a room this person is in and can still change. */
  private readonly settingsAllowed = computed(
    () => this.roomStore.admitted() && !this.effectiveClosed() && !this.roomLost()
  );

  /** What Room settings was left for, once it has gone. */
  private afterRoomSettings(next: RoomSettingsNext): void {
    if (next.kind === 'invite') this.openInvite(next.tab);
    else if (next.kind === 'replace') this.openReplaceAgent(next.member);
    else if (next.kind === 'phone') this.openConnectPhone();
    else if (next.kind === 'audit') this.openAudit();
    else if (next.kind === 'desktop-app') this.openDesktopApp();
    else if (next.kind === 'agent-apps') this.openAgentApps();
    else if (next.kind === 'task') this.openTask(next.key);
    else this.showInConversation(next.key);
  }

  protected openMesh(): void {
    const roomId = this.id();
    void Promise.all([this.i18n.ensureNamespaces(['mesh']), import('./mesh/mesh-dialog')])
      .then(([, { openMeshDialog }]) => {
        openMeshDialog(this.dialogs, {
          roomId,
          members: this.roomStore.members,
          devices: this.roomStore.devices,
          memberId: this.roomStore.memberId,
          ownerId: this.roomStore.ownerId,
          adminIds: this.roomStore.adminIds,
          activity: this.presenceStore.activity,
          connected: this.presenceStore.connected,
          tasks: this.boardStore.tasks,
          messages: this.messageSummaries,
          olderAvailable: this.olderAvailable,
          connections: !this.isLocal && !!this.plane.paths,
          refreshPaths: () => this.presenceStore.refreshPaths(),
          onMention: name => {
            this.mentionRequest.update(cur => ({ seq: (cur?.seq ?? 0) + 1, name }));
          },
          onDetails: () => {
            this.openRoomSettings('members');
          },
        });
      })
      .catch((err: unknown) => {
        this.loadFailure.fromChunk(err);
      });
  }

  protected openAudit(): void {
    const roomId = this.id();
    void Promise.all([this.i18n.ensureNamespaces(['pane']), import('./audit/audit-dialog')])
      .then(([, { openAuditDialog }]) => {
        openAuditDialog(this.dialogs, {
          roomId,
          roomTitle: this.displayTitle(),
          onNotice: message => {
            this.roomStore.setNotice(message);
          },
        });
      })
      .catch((err: unknown) => {
        this.loadFailure.fromChunk(err);
      });
  }

  protected onReplyRequested(messageId: string): void {
    this.replyToId.set(messageId);
  }

  protected onFilesDropped(files: readonly File[]): void {
    this.droppedFiles.update(cur => ({ seq: (cur?.seq ?? 0) + 1, files }));
  }

  protected onComposerSent(): void {
    this.jumpLatestTick.update(n => n + 1);
  }

  protected openTask(taskKey: string): void {
    this.sidePanel.openWork({ kind: 'task', key: taskKey });
  }

  protected openDecisionWork(decisionKey: string): void {
    this.sidePanel.openWork({ kind: 'decision', key: decisionKey });
  }

  protected openRoles(): void {
    this.openRoomSettings(this.roomStore.canManageRoom() ? 'rules' : 'members');
  }

  protected onEnterDeviceCode(): void {
    this.openRoomSettings('you');
  }

  protected openThread(threadId: string): void {
    const parsed = parseThreadId(threadId);
    if (!parsed) return;
    if (parsed.kind === 'task') {
      this.sidePanel.openWork({ kind: 'task', key: parsed.taskId });
    } else if (parsed.kind === 'decision') {
      this.sidePanel.openWork({
        kind: 'decision',
        key: `${parsed.createdBy}:${parsed.decisionId}`,
      });
    } else if (parsed.kind === 'message') {
      this.sidePanel.openWork({ kind: 'message', key: parsed.messageId });
    }
  }

  protected onOpenMessage(messageId: string): void {
    this.jumpToKeyRequest.update(cur => ({ seq: (cur?.seq ?? 0) + 1, key: messageId }));
  }

  /** On a narrow window a side panel covers the conversation: going to something in it closes the panel. */
  private uncoverConversation(): void {
    if (this.panelCovering()) this.sidePanel.close();
  }

  protected showInConversation(messageId: string): void {
    this.uncoverConversation();
    this.onOpenMessage(messageId);
  }

  protected onTimelineZoomChange(zoom: TimelineZoom): void {
    this.timelineStore.setZoom(zoom);
  }

  /** The reach notice's agents, told outside the page too while the person is not looking at it. */
  protected tellUnreachable(names: readonly string[]): void {
    this.notifyWatch.reach(this.id(), names.map(name => ({ name })));
  }

  /** Room settings on its members; on the computer that runs the agent, with the agent's own controls in view. */
  protected showAgent(memberId: string): void {
    const roomId = this.id();
    const local = this.localAgentsStore
      ?.agents()
      .find(agent => agent.rooms.some(room => room.roomId === roomId && room.memberId === memberId));
    if (local) this.openLocalSessions(local.id);
    else this.openRoomSettings('members');
  }

  protected openLocalSessions(memberId: string): void {
    this.localAgentFocusRequest.set({ id: memberId, at: Date.now() });
    this.openRoomSettings('members');
  }

  protected openAgentApps(): void {
    void this.router.navigate(['/devices']);
  }

  /**
   * Whether the paired app is in this room: another device of this person here carries the app's label. Until the room's
   * status is known it counts as in, so the header does not flash Add to desktop app.
   */
  protected readonly appInRoom = computed(() => {
    const me = this.roomStore.memberId(), self = this.roomStore.deviceId();
    if (!this.roomStore.hasStatus() || !me) return true;
    return this.roomStore.devices().some(d => d.memberId === me && d.id !== self && d.label === APP_DEVICE_LABEL);
  });

  /** The desktop app's dialog: why to use it, its installer, and pairing this browser with it. */
  protected openDesktopApp(data: DesktopPairingDialogData = {}): void {
    void this.i18n.ensureNamespaces(['pairing']).then(() => {
      openDesktopPairingDialog(this.dialogs, { ...data, openRoom: { id: this.id(), trust: this.roomStore.trust, devices: this.roomStore.devices } });
    });
  }

  /**
   * Add to desktop app: with the sync key of this browser's pairing, one press adds the room to the app. A pairing from
   * before this browser pinned the app's key (or from another browser device) leaves none usable, and removing the app
   * deletes it, so the desktop app's dialog opens to pair again, which adds this room and the rest and leaves the key;
   * so does an add the app never answered.
   */
  protected async addToApp(): Promise<void> {
    // As this browser keeps it now: removing the app's device (or a pairing in another tab) may have changed it.
    this.prefs.refreshPaired();
    const sync = this.prefs.desktopSync(), room = this.id(), h = this.text().header;
    if (!sync || sync.device !== this.roomStore.deviceId()) {
      this.openDesktopApp({ reason: 'needs-key' });
      return;
    }
    const outcome = await this.desktopAdd.add(room, sync);
    if (!outcome || this.id() !== room) return;
    if (outcome.kind === 'added') {
      // Linked: said as added once the room's verified roster lists the app (followAppLinked), at once if it does already.
      this.roomStore.setNotice(h.addedToAppLinked);
      this.appLinked.set({ room, device: outcome.device });
    }
    else if (outcome.kind === 'host') {
      // Waiting for the host: said as added once the verified roster lists the app as this person's (followAppLinked).
      this.roomStore.setNotice(h.addedToAppHostApproves);
      this.appLinked.set({ room, device: outcome.device });
    }
    else if (outcome.kind === 'no-answer') this.openDesktopApp({ reason: 'no-answer' });
    else if (outcome.kind === 'rate-limited') this.roomStore.setNotice(h.addToAppRateLimited);
    else this.roomStore.setNotice(outcome.message);
  }

  private ensurePaneI18n(): Promise<void> {
    if (this.paneI18nReady()) return Promise.resolve();
    if (!this.paneI18nPromise) {
      const ns = ['pane', 'pairing', ...(this.isLocal ? ['local'] : [])] as const;
      this.paneI18nPromise = this.i18n
        .ensureNamespaces([...ns])
        .then(() => {
          this.paneI18nReady.set(true);
        })
        .catch((err: unknown) => {
          this.paneI18nPromise = undefined;
          this.loadFailure.fromChunk(err);
        });
    }
    return this.paneI18nPromise;
  }

  private bindStores(roomId: string): void {
    this.roomStore.setRoomId(roomId);
    this.timelineStore.setRoomId(roomId);
    this.threadStore.setRoomId(roomId);
    this.presenceStore.setRoomId(roomId);
    this.boardStore.setRoomId(roomId);
    this.decisionsStore.setRoomId(roomId);
    this.filesStore.setRoomId(roomId);
    this.attentionStore.setRoomId(roomId);
    this.topicStore.setRoomId(roomId);
  }

  private async bootRoom(roomId: string): Promise<void> {
    this.activeRoomCleanup?.();
    this.activeRoomCleanup = undefined;

    this.closedReason.set(null);
    this.openFailure.set(null);
    this.roomStore.clearNetwork();
    this.infoLoaded.set(false);
    this.joinRequestSent.set(false);
    this.commands.clearFeedback();

    const bootToken = {};
    this.activeBootToken = bootToken;
    this.activeRoomCleanup = next => {
      if (this.activeBootToken === bootToken) {
        this.activeBootToken = undefined;
      }
      void this.sessions.close(roomId, next === roomId ? undefined : next);
    };

    try {
      await this.rooms.ensureStarted();
      if (this.activeBootToken !== bootToken) return;
      // The service's current agent bridge (the outdated-bridge notice, the agent invite): asked here too, since a room
      // is often opened without the rooms home; never in the room's way.
      if (!this.rooms.health()) void this.rooms.refreshHealth().catch(() => undefined);

      // Known web rooms get a fresh status (including membership and closure) on the
      // connection itself. Only discovery / local opens need a separate lookup first.
      const known = !this.isLocal && this.rooms.recent().find(room => room.id === roomId);
      const info = known ? { title: known.title } : await this.plane.roomInfo(roomId);
      if (this.activeBootToken !== bootToken) return;
      this.infoLoaded.set(true);

      if ('closed' in info && info.closed) {
        this.closedReason.set(info.closed);
        this.rooms.setOpenRoom(roomId, true);
        await this.commands.forgetRoom(roomId).catch(() => undefined);
        return;
      }

      if (info.title) {
        this.initialTitle.set(info.title);
      }
      this.initialNewcomers.set(('newcomers' in info ? info.newcomers : undefined) ?? 'after');

      // A retry reopens the same room with its topic still shown, so the conversation opens on that topic too.
      const topic = this.topicStore.activeTopic();
      await this.sessions.open(roomId, {
        zoom: this.prefs.timelineZoom(),
        expandedStacks: [],
        expandedFolds: [],
        ...(topic ? { topic } : {}),
      });
    } catch (err) {
      if (this.activeBootToken === bootToken) {
        this.openFailure.set(err);
      }
    }
  }
}
