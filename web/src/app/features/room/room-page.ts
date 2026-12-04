import { DOCUMENT } from '@angular/common';
import {
  Component,
  DestroyRef,
  ElementRef,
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
import { BOARD_DEFAULT, BOARD_MIN, BOARD_STEP, boardLimits } from '@domain/browser/panel';
import { APP_DEVICE_LABEL } from '@domain/browser/pairing';
import { deviceLabel } from '@domain/browser/phone-pairing';
import { deviceFingerprint } from '@domain/browser/protocol';
import { parseThreadId } from '@domain/browser/work-threads';
import type { TimelineZoom } from '@domain/browser/work-stream';
import { DeferError } from '../../boot/defer-error';
import type { LeaveRoomCheck } from '../../boot/leave-room-guard';
import { LoadFailure } from '../../boot/load-failure';
import { TabTitle } from '../../boot/tab-title';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { Copy } from '../../platform/i18n/copy';
import { ErrorCopy } from '../../platform/i18n/error-copy';
import { errorCodeOf } from '@domain/browser/errors';
import { LayoutState } from '../../platform/layout-state';
import { LocalAgentsStore } from '../../state/local/local-agents-store';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { SidePanelStore, type SidePanelKind } from '../../state/prefs/side-panel-store';
import { AttentionStore } from '../../state/room/attention-store';
import { BoardStore } from '../../state/room/board-store';
import { DecisionsStore } from '../../state/room/decisions-store';
import { FilesStore } from '../../state/room/files-store';
import { PresenceStore } from '../../state/room/presence-store';
import { RoomStore } from '../../state/room/room-store';
import { ThreadStore } from '../../state/room/thread-store';
import { TimelineStore } from '../../state/room/timeline-store';
import { TopicStore } from '../../state/room/topic-store';
import { RoomCommands } from '../../state/rooms/room-commands';
import { RoomSessions } from '../../state/rooms/room-sessions';
import { RoomsStore } from '../../state/rooms/rooms-store';
import type { MemberView } from '../../ui/avatar/avatar';
import { Button } from '../../ui/button/button';
import { DialogService, type ConfirmDialogOptions } from '../../ui/dialog/dialog';
import { DesktopRoomAdd } from '../desktop-pairing/desktop-pairing';
import { openDesktopPairingDialog, type DesktopPairingDialogData } from '../desktop-pairing/desktop-pairing-dialog';
import { Lobby } from '../lobby/lobby';
import { RoomsShell, type RailAgent } from '../shell/shell';
import { AgentStrip, type AgentMessageSummary } from './agent-strip/agent-strip';
import { ResizeHandle } from '../../ui/resize-handle/resize-handle';
import { TaskBoard } from './board/board';
import { CanvasPanel } from './canvas/canvas';
import { Composer } from './composer/composer';
import { Conversation } from './conversation/conversation';
import { RoomAvatarUrls } from './conversation/room-avatar-urls';
import { DecisionsPanel } from './decisions/decisions';
import { DocumentsPanel } from './documents/documents';
import { RoomHeader } from './header/room-header';
import { LocalAgents, type LocalAgentFocusRequest } from './local-agents/local-agents';
import { NeedsYou } from './needs-you/needs-you';
import {
  AgentCta,
  BridgeNotice,
  ExpiryNotice,
  JoinRequests,
  PauseBanner,
  type JoinRequestDecision,
} from './notices/notices';
import type { ReplyAuthorLink } from './room-details/room-details';
import { SidePane } from './side-pane/side-pane';
import { AwayStrip, TopicBar, TopicTree } from './topics/topics';
import { RecentRooms } from '../rooms-home/rooms-home';

/** Each side panel's element id, for the one resize handle they share. */
const SIDEBAR_IDS: Readonly<Record<SidePanelKind, string>> = {
  none: '',
  tasks: 'task-board',
  decisions: 'browser-decisions',
  documents: 'browser-documents',
  canvas: 'browser-canvas',
  details: 'browser-room-details',
  work: 'browser-room-details',
};

@Component({
  selector: 'mr-room-page',
  imports: [
    RouterLink,
    Button,
    RoomsShell,
    Lobby,
    RoomHeader,
    Conversation,
    Composer,
    ExpiryNotice,
    PauseBanner,
    AgentCta,
    BridgeNotice,
    JoinRequests,
    AgentStrip,
    NeedsYou,
    AwayStrip,
    TopicBar,
    TopicTree,
    SidePane,
    DecisionsPanel,
    DocumentsPanel,
    CanvasPanel,
    TaskBoard,
    ResizeHandle,
    LocalAgents,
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

  protected readonly replyToId = signal<string | null>(null);
  protected readonly jumpLatestTick = signal(0);
  /** Find, asked for from the phone's room actions menu. */
  protected readonly findTick = signal(0);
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
  private readonly copy = inject(Copy);
  private readonly paneText = this.copy.select('pane');
  private readonly errorCopy = inject(ErrorCopy);
  protected readonly layout = inject(LayoutState);
  private readonly loadFailure = inject(LoadFailure);
  private readonly tabTitle = inject(TabTitle);
  private readonly localAgentsStore = inject(LocalAgentsStore, { optional: true });
  private readonly roomAvatarUrls = inject(RoomAvatarUrls);

  protected readonly prefs = inject(PrefsStore);
  protected readonly sidePanel = inject(SidePanelStore);
  protected readonly rooms = inject(RoomsStore);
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
  /** Whether this data plane runs the room's shared documents (Room VFS): only then does the header offer them. */
  protected readonly documentsAvailable = !!this.plane.vfs;
  /** Whether this data plane provides a room-shared Canvas adapter (enabled once canvas-substrate wires DataPlane.canvasAdapter). */
  protected readonly canvasAvailable = !!this.plane.canvasAdapter;
  /** A Documents panel saved from another visit reopens only where this data plane runs them. */
  private readonly closeUnavailableDocuments = effect(() => {
    if (!this.documentsAvailable && this.sidePanel.kind() === 'documents') {
      untracked(() => { this.sidePanel.close(); });
    }
  });
  /** A Canvas panel saved from another visit reopens only where this data plane enables shared Canvas. */
  private readonly closeUnavailableCanvas = effect(() => {
    if (!this.canvasAvailable && this.sidePanel.kind() === 'canvas') {
      untracked(() => { this.sidePanel.closeWithoutSaving(); });
    }
  });
  protected readonly boardMin = BOARD_MIN;
  protected readonly boardStep = BOARD_STEP;
  protected readonly boardDefault = BOARD_DEFAULT;

  readonly id = input.required<string>();
  readonly work = input<string | undefined>(undefined);

  protected readonly initialTitle = signal('');
  protected readonly initialHistoryForNewcomers = signal(false);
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
      Boolean(this.openFailure())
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

  /** The rail's "Active in room" card: resolves each agent's device activity (falling back to member id in synthetic specs). */
  protected readonly railAgents = computed<readonly RailAgent[]>(() => {
    const activity = new Map(Object.entries(this.presenceStore.activity()));
    const devicesByMember = new Map<string, string[]>();
    for (const dev of this.roomStore.devices()) {
      const list = devicesByMember.get(dev.memberId) ?? [];
      list.push(dev.id);
      devicesByMember.set(dev.memberId, list);
    }
    return this.agentsList().map(agent => {
      const devIds = devicesByMember.get(agent.id) ?? [];
      const records = devIds
        .map(id => activity.get(id))
        .filter((rec): rec is NonNullable<typeof rec> => Boolean(rec));
      const direct = activity.get(agent.id);
      if (direct) records.push(direct);
      const workingAct = records.find(rec => rec.state === 'working');
      const working = Boolean(workingAct);
      return {
        id: agent.id,
        name: agent.name,
        working,
        ...(workingAct?.note ? { note: workingAct.note } : {}),
      };
    });
  });

  protected readonly historyForNewcomers = computed(() =>
    this.roomStore.hasStatus()
      ? this.roomStore.settings().historyForNewcomers
      : this.initialHistoryForNewcomers()
  );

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

  protected readonly hasAgentMessages = computed(() =>
    this.timelineStore.keys().some(k => {
      const row = this.timelineStore.maybeRow(k)?.();
      return (
        row?.kind === 'stack' ||
        row?.kind === 'fold' ||
        row?.kind === 'task-line' ||
        (row?.kind === 'message' && row.authorRole === 'agent')
      );
    })
  );

  protected readonly messageSummaries = computed<readonly (AgentMessageSummary & { readonly at: number })[]>(() => {
    const out: (AgentMessageSummary & { readonly at: number })[] = [];
    for (const k of this.timelineStore.keys()) {
      const row = this.timelineStore.maybeRow(k)?.();
      if (row?.kind === 'message') {
        out.push({
          id: row.id,
          memberId: row.memberId,
          at: row.at,
          ...(row.surface ? { surface: row.surface } : {}),
          replyToMemberId: row.replyTo?.authorMemberId ?? null,
        });
      }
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

  protected readonly replyAuthorsByMember = computed<Readonly<Record<string, readonly ReplyAuthorLink[]>>>(() => {
    const activity = this.presenceStore.activity();
    const msgById = new Map<string, AgentMessageSummary>();
    for (const msg of this.messageSummaries()) msgById.set(msg.id, msg);
    const names = new Map(this.roomStore.members().map(m => [m.id, m.name]));
    const out: Record<string, ReplyAuthorLink[]> = {};

    for (const agent of this.agentsList()) {
      const act = Object.prototype.hasOwnProperty.call(activity, agent.id)
        ? activity[agent.id]
        : undefined;
      const msgIds = act?.on?.messages ?? [];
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

  /**
   * Below the side-by-side width, an open panel takes the conversation's place. On a phone, room details stays the
   * full-screen sheet it is, over the room's banners too.
   */
  protected readonly panelCovering = computed(() => {
    const kind = this.sidePanel.kind();
    if (this.layout.paneBeside() || kind === 'none') return false;
    return !(this.layout.viewportCompact() && (kind === 'work' || kind === 'details'));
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

  private activeRoomCleanup: (() => void) | undefined;
  private activeBootToken: object | undefined;
  private paneI18nPromise: Promise<void> | undefined;

  constructor() {
    effect(() => {
      const roomId = this.id();
      this.retryTick();
      const workParam = untracked(() => this.work());
      this.bindStores(roomId);
      this.sidePanel.restoreOnOpen(untracked(() => this.layout.paneBeside()), workParam);
      void this.bootRoom(roomId);
    });

    effect(() => {
      this.timelineStore.setViewerId(this.roomStore.memberId());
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
      this.activeRoomCleanup?.();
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
        Boolean(decision.block)
      );
    } catch {
      // Captured in RoomCommands.error and displayed in BannerStack.
    }
  }

  protected openInvite(tab: 'person' | 'agent'): void {
    const roomId = this.id();
    const roomOrigin = this.plane.roomOrigin(roomId);
    const shareUrl = `${roomOrigin}/r/${roomId}`;
    const device = this.roomStore.deviceId();
    const ns = ['invite', ...(this.isLocal ? ['local'] : [])] as const;

    void Promise.all([this.i18n.ensureNamespaces([...ns]), import('./invite/invite-dialog')])
      .then(([, { openInviteDialog }]) => {
        openInviteDialog(this.dialogs, {
          roomId,
          roomTitle: this.displayTitle(),
          roomOrigin,
          shareUrl,
          isLocal: this.isLocal,
          historyForNewcomers: this.historyForNewcomers(),
          host: this.roomStore.isHost(),
          viewerMemberId: this.roomStore.memberId(),
          agentVersion: this.rooms.health()?.currentAgentVersion ?? '',
          initialTab: tab,
          store: this.roomStore,
          onOpenLocalAgents: () => {
            this.sidePanel.openDetails('members');
          },
          ...(!this.isLocal && device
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

  protected openConnectPhone(): void {
    if (this.isLocal) return;
    const device = this.roomStore.deviceId();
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
          onUseCode: () => {
            this.sidePanel.openDetails('you');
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
            this.sidePanel.openDetails('members', 'mesh');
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
    this.sidePanel.openDetails(this.roomStore.isHost() ? 'rules' : 'members');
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

  protected openTaskBoardFromWork(): void {
    this.sidePanel.openTasks('work');
  }

  protected onOpenMessage(messageId: string): void {
    this.jumpToKeyRequest.update(cur => ({ seq: (cur?.seq ?? 0) + 1, key: messageId }));
  }

  protected onTimelineZoomChange(zoom: TimelineZoom): void {
    this.timelineStore.setZoom(zoom);
  }

  protected openLocalSessions(memberId: string): void {
    this.sidePanel.openDetails('members');
    this.localAgentFocusRequest.set({ id: memberId, at: Date.now() });
  }

  protected openAgentApps(): void {
    void this.router.navigate(['/devices']);
  }

  protected onChildNotice(message: string): void {
    this.roomStore.setNotice(message);
  }

  /**
   * Whether the paired app is in this room: another device of this person here carries the app's label. Until the room's
   * status is known it counts as in, so the header does not flash Add to Meshrooms.
   */
  protected readonly appInRoom = computed(() => {
    const me = this.roomStore.memberId(), self = this.roomStore.deviceId();
    if (!this.roomStore.hasStatus() || !me) return true;
    return this.roomStore.devices().some(d => d.memberId === me && d.id !== self && d.label === APP_DEVICE_LABEL);
  });

  /** The desktop app's dialog: why to use it, its installer, and pairing this browser with it. */
  protected openDesktopApp(data: DesktopPairingDialogData = {}): void {
    void this.i18n.ensureNamespaces(['pairing']).then(() => {
      openDesktopPairingDialog(this.dialogs, data);
    });
  }

  /**
   * Add to Meshrooms: with the sync key of this browser's pairing, one press adds the room to the app. A pairing from
   * before sync keys (or from another browser device) left none, so the desktop app's dialog opens to pair again, which
   * adds this room and the rest and leaves the key; so does an add the app never answered.
   */
  protected async addToApp(): Promise<void> {
    const sync = this.prefs.desktopSync(), room = this.id(), h = this.text().header;
    if (!sync || sync.device !== this.roomStore.deviceId()) {
      this.openDesktopApp({ reason: 'needs-key' });
      return;
    }
    const outcome = await this.desktopAdd.add(room, sync);
    if (!outcome || this.id() !== room) return;
    if (outcome.kind === 'added') this.roomStore.setNotice(h.addedToApp);
    else if (outcome.kind === 'host') this.roomStore.setNotice(h.addedToAppHostApproves);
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
    this.activeRoomCleanup = () => {
      if (this.activeBootToken === bootToken) {
        this.activeBootToken = undefined;
      }
      void this.sessions.close(roomId);
    };

    try {
      await this.rooms.ensureStarted();
      if (this.activeBootToken !== bootToken) return;
      // The service's current agent bridge (the outdated-bridge notice, the agent invite): asked here too, since a room
      // is often opened without the rooms home; never in the room's way.
      if (!this.rooms.health()) void this.rooms.refreshHealth().catch(() => undefined);

      const info = await this.plane.roomInfo(roomId);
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
      this.initialHistoryForNewcomers.set(Boolean(info.historyForNewcomers));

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
