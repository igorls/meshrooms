import {
  Component,
  Injector,
  afterNextRender,
  computed,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import type { AgentActivity } from '@domain/browser/activity';
import { deviceFingerprint, type BrowserMember } from '@domain/browser/protocol';
import type { ConfirmDevices, WaitingDevice } from './waiting-devices';
import { canRenameAgent, canReplaceAgent } from '@domain/browser/rename-state';
import type { Task } from '@domain/collab';
import type { LocalAgentsStore } from '../../../state/local/local-agents-store';
import { AgentMark } from '../../../ui/agent-mark/agent-mark';
import { agentMarkFor } from '../../../ui/agent-mark/agent-marks';
import { Avatar } from '../../../ui/avatar/avatar';
import { InlineConfirm } from '../../../ui/inline-confirm/inline-confirm';
import { MemberMenu } from '../../../ui/member-menu/member-menu';
import type { MemberMenuAction, MemberMenuTarget } from '../../../ui/member-menu/member-menu.model';
import { PaneCopy, formatShortDuration, toMemberView } from '../side-pane/shared/shared';
import { AgentRename } from './agent-rename';
import { WorkspaceShareConfirm } from '../workspace/workspace-share-confirm';
import { Tooltip } from '../../../ui/tooltip/tooltip';
import { DeferError } from '../../../boot/defer-error';

export interface ReplyAuthorLink {
  readonly messageId: string;
  readonly name: string;
}

type BridgeAgent = ReturnType<LocalAgentsStore['agents']>[number];

export interface ManagedAgentRoomInfo {
  readonly id: string;
  readonly binding: BridgeAgent['rooms'][number]['binding'];
}

export interface AgentWorkDetail {
  readonly kind: 'task' | 'reply';
  readonly task?: Task;
  readonly replies?: readonly ReplyAuthorLink[];
}

@Component({
  selector: 'mr-agent-row',
  imports: [AgentMark, AgentRename, Avatar, DeferError, InlineConfirm, MemberMenu, Tooltip, WorkspaceShareConfirm],
  templateUrl: './agent-row.html',
  styleUrl: './agent-row.css',
})
export class AgentRow {
  private readonly paneCopy = inject(PaneCopy);
  private readonly injector = inject(Injector);
  protected readonly t = this.paneCopy.text;

  readonly member = input.required<BrowserMember>();
  readonly self = input<BrowserMember | undefined>(undefined);
  readonly ownerId = input<string | undefined>(undefined);
  readonly isAdminViewer = input<boolean>(false);
  readonly canSignAdmin = input<boolean | undefined>(undefined);
  readonly members = input<readonly BrowserMember[]>([]);
  readonly reservedNames = input<readonly string[]>([]);
  readonly tasks = input<readonly Task[]>([]);
  readonly activity = input.required<AgentActivity>();
  readonly now = input<number>(Date.now());
  readonly replyAuthors = input<readonly ReplyAuthorLink[]>([]);
  readonly managedAgent = input<ManagedAgentRoomInfo | undefined>(undefined);
  readonly busy = input<boolean>(false);
  readonly renamingError = input<string | null>(null);
  readonly avatarUrl = input<string | null | undefined>(undefined);
  readonly isCurator = input<boolean>(false);
  readonly curatorOptedIn = input<boolean>(false);
  /** A replacement of this agent was used and waits for the host: its operator can still cancel it. */
  readonly replacementWaiting = input<boolean>(false);
  /** One of this agent's devices is listed but not yet confirmed by the host's roster. */
  readonly deviceAwaitingHost = input<boolean>(false);
  /** Those devices, with the key each is listed under. */
  readonly awaitingDevices = input<readonly WaitingDevice[]>([]);
  /** The room's documents and canvas are not shared with this agent yet (history for newcomers off). */
  readonly withoutWorkspace = input<boolean>(false);

  readonly renameAgent = output<{ readonly member: BrowserMember; readonly name: string }>();
  readonly setPicture = output<BrowserMember>();
  readonly removePicture = output<BrowserMember>();
  readonly removeAgent = output<BrowserMember>();
  /** Replace agent: hand this agent's place to another agent app (its operator only). */
  readonly replaceAgent = output<BrowserMember>();
  readonly cancelReplacement = output<BrowserMember>();
  /** The host confirms this agent's devices its roster does not list yet. */
  readonly confirmDevice = output<ConfirmDevices>();
  /** The host shares the room's documents and canvas with this agent (confirmed: it cannot be taken back). */
  readonly shareWorkspace = output<BrowserMember>();
  readonly toggleCuratorOptIn = output<{ readonly member: BrowserMember; readonly optedIn: boolean }>();
  readonly openTask = output<string>();
  readonly showMessage = output<string>();
  readonly openSessions = output<string>();

  protected readonly renaming = signal(false);
  protected readonly confirmingRemove = signal(false);
  protected readonly confirmingShare = signal(false);
  /** The devices, with their keys, as shown when the host chose to confirm them: exactly these are confirmed. */
  protected readonly confirmingDevices = signal<readonly WaitingDevice[]>([]);
  protected readonly renameSubmitting = signal(false);
  private readonly memberMenu = viewChild(MemberMenu);

  protected readonly avatarView = computed(() =>
    toMemberView(this.member(), this.member().name, this.avatarUrl())
  );

  protected readonly isHost = computed(
    () => !!this.self() && this.self()?.id === this.ownerId()
  );

  protected readonly isAdmin = computed(() => this.isHost() || this.isAdminViewer());

  protected readonly canSign = computed(() => this.canSignAdmin() ?? this.isHost());

  protected readonly operatesIt = computed(
    () => !!this.self() && this.member().operatorId === this.self()?.id
  );

  protected readonly removable = computed(
    () => this.isAdmin() || this.operatesIt()
  );

  protected readonly renameable = computed(
    () =>
      canRenameAgent(this.member(), this.self(), this.ownerId())
      || (this.isAdminViewer() && this.member().role === 'agent' && (this.self()?.role ?? 'human') === 'human')
  );

  protected readonly replaceable = computed(() => canReplaceAgent(this.member(), this.self()));

  protected readonly dotClass = computed(() => {
    const a = this.activity();
    const quiet = a.state !== 'offline' && a.state !== 'online' && a.state !== 'relay' && a.quiet !== undefined;
    return `mr-agent-row__dot is-${a.state}${quiet ? ' is-quiet' : ''}`;
  });

  protected readonly stateView = computed(() => {
    const a = this.activity();
    const states = this.t().roomSettings.members.states;
    if (a.state === 'offline') return { text: states.offline, quietTitle: null, isWorking: false };
    if (a.state === 'relay') return { text: states.relay, quietTitle: null, isWorking: false };
    if (a.state === 'online') return { text: states.online, quietTitle: null, isWorking: false };
    if (a.quiet !== undefined) {
      return {
        text: a.state === 'idle' ? states.notListening : states.busy,
        quietTitle: this.paneCopy.format(states.noCheckIn, {
          duration: formatShortDuration(a.quiet, this.paneCopy),
        }),
        isWorking: false,
      };
    }
    const elapsed = formatShortDuration(this.now() - a.since, this.paneCopy);
    return {
      text: this.paneCopy.format(a.state === 'idle' ? states.idle : states.working, {
        duration: elapsed,
      }),
      quietTitle: null,
      isWorking: a.state === 'working',
    };
  });

  /** The agent app's mark ahead of the runtime line, when the app is one Meshrooms knows. */
  protected readonly harnessMark = computed(() => agentMarkFor(this.member().harness));

  protected readonly runtimeLabel = computed(() => {
    const m = this.member();
    const rm = this.t().roomSettings.members;
    const runtime = [m.harness, m.model].filter(Boolean).join(' · ') || rm.runtimeNotReported;
    const operator = this.operatorName();
    return this.paneCopy.format(rm.runtimeByOperator, { runtime, operator });
  });

  protected readonly runtimeTooltip = computed(() => {
    const m = this.member();
    const rm = this.t().roomSettings.members;
    const runtime = [m.harness, m.model].filter(Boolean).join(' · ') || rm.runtimeSettingsNotReported;
    return this.paneCopy.format(rm.runtimeTitle, { runtime, operator: this.operatorName() });
  });

  protected readonly activeTask = computed(() => {
    const a = this.activity();
    if (a.state !== 'working' || a.quiet !== undefined) return null;
    const ids = a.on.tasks ?? [];
    for (const id of ids) {
      const task = this.tasks().find(t => t.id === id);
      if (task) return task;
    }
    return null;
  });

  protected readonly activeNote = computed(() => {
    const a = this.activity();
    return a.state !== 'offline' && a.state !== 'online' && a.state !== 'relay' ? (a.note ?? null) : null;
  });

  protected readonly wakesText = computed(() => {
    const managed = this.managedAgent();
    if (!managed) return null;
    const binding = managed.binding;
    const w = this.t().roomSettings.members.wakes;
    if (binding.state === 'starting') return w.startingNew;
    if (binding.state === 'failed') return w.failed;
    if (binding.wakes === 'on' && binding.listening === false) return w.starting;
    if (binding.wakes === 'on' && binding.delivery === 'desktop') return w.codexDesktop;
    return w[binding.wakes];
  });

  protected readonly menuTarget = computed<MemberMenuTarget>(() => ({
    id: this.member().id,
    name: this.member().name,
  }));

  protected readonly actionsAriaLabel = computed(() =>
    this.paneCopy.format(this.t().roomSettings.members.actionsFor, { name: this.member().name })
  );

  protected readonly menuActions = computed<readonly MemberMenuAction[]>(() => {
    const rm = this.t().roomSettings.members;
    const actions: MemberMenuAction[] = [];
    if (this.renameable()) {
      actions.push({ id: 'rename', label: rm.renameAgent });
    }
    if (this.canSign() && this.awaitingDevices().length) {
      actions.push({ id: 'confirm-device', label: rm.confirmDevice });
    }
    if (this.canSign() && this.withoutWorkspace()) {
      actions.push({ id: 'share-workspace', label: rm.shareWorkspace });
    }
    if (this.operatesIt()) {
      actions.push({
        id: 'set-avatar',
        label: this.member().avatar ? rm.changePicture : rm.setPicture,
      });
    }
    if (this.member().avatar && (this.operatesIt() || this.isAdmin())) {
      actions.push({ id: 'clear-avatar', label: rm.removePicture });
    }
    if (this.operatesIt()) {
      actions.push({
        id: 'curator-opt-in',
        label: this.curatorOptedIn() ? rm.curatorOptOut : rm.curatorOptIn,
      });
    } else if ((this.isAdmin() || this.self()?.id === this.member().id) && this.curatorOptedIn()) {
      actions.push({
        id: 'curator-opt-out',
        label: rm.curatorOptOut,
      });
    }
    if (this.replaceable()) {
      actions.push(
        this.replacementWaiting()
          ? { id: 'cancel-replace', label: rm.cancelReplacement }
          : { id: 'replace', label: rm.replaceAgent }
      );
    }
    if (this.removable()) {
      actions.push({ id: 'remove', label: rm.removeAgent, tone: 'danger' });
    }
    return actions;
  });

  protected readonly confirmRemoveMessage = computed(() =>
    this.paneCopy.format(this.t().roomSettings.members.confirmRemoveMember, {
      name: this.member().name,
    })
  );

  closeRename(): void {
    this.renameSubmitting.set(false);
    this.renaming.set(false);
    this.restoreMenuFocus();
  }

  protected openTaskTitle(title: string): string {
    return this.paneCopy.format(this.t().roomSettings.members.openTaskTitle, { title });
  }

  protected onMenuChose(actionId: string): void {
    if (actionId === 'rename') {
      this.renaming.set(true);
    } else if (actionId === 'confirm-device') {
      this.openConfirmDevices();
    } else if (actionId === 'set-avatar') {
      this.restoreMenuFocus();
      this.setPicture.emit(this.member());
    } else if (actionId === 'clear-avatar') {
      this.removePicture.emit(this.member());
      this.restoreMenuFocus();
    } else if (actionId === 'curator-opt-in') {
      this.toggleCuratorOptIn.emit({ member: this.member(), optedIn: !this.curatorOptedIn() });
      this.restoreMenuFocus();
    } else if (actionId === 'curator-opt-out') {
      this.toggleCuratorOptIn.emit({ member: this.member(), optedIn: false });
      this.restoreMenuFocus();
    } else if (actionId === 'replace') {
      this.restoreMenuFocus();
      this.replaceAgent.emit(this.member());
    } else if (actionId === 'cancel-replace') {
      this.restoreMenuFocus();
      this.cancelReplacement.emit(this.member());
    } else if (actionId === 'share-workspace') {
      this.confirmingShare.set(true);
    } else if (actionId === 'remove') {
      this.confirmingRemove.set(true);
    }
  }

  protected onConfirmShare(): void {
    this.confirmingShare.set(false);
    this.shareWorkspace.emit(this.member());
    this.restoreMenuFocus();
  }

  protected onCancelShare(): void {
    this.confirmingShare.set(false);
    this.restoreMenuFocus();
  }

  protected onRenameSubmitted(name: string): void {
    this.renameSubmitting.set(true);
    this.renameAgent.emit({ member: this.member(), name });
  }

  protected onRenameClosed(): void {
    this.renameSubmitting.set(false);
    this.renaming.set(false);
    this.restoreMenuFocus();
  }

  protected readonly confirmDeviceMessage = computed(() =>
    this.paneCopy.format(this.t().roomSettings.members.confirmDeviceMessage, {
      name: this.member().name,
      fingerprints: this.confirmingDevices().map(d => deviceFingerprint(d.id)).join(', '),
    })
  );

  protected openConfirmDevices(): void {
    this.confirmingRemove.set(false);
    this.confirmingDevices.set(this.awaitingDevices());
  }

  protected onConfirmDevices(): void {
    const devices = this.confirmingDevices();
    this.confirmingDevices.set([]);
    this.confirmDevice.emit({ member: this.member(), devices });
    this.restoreMenuFocus();
  }

  protected onCancelDevices(): void {
    this.confirmingDevices.set([]);
    this.restoreMenuFocus();
  }

  protected onConfirmRemove(): void {
    this.confirmingRemove.set(false);
    this.removeAgent.emit(this.member());
  }

  protected onCancelRemove(): void {
    this.confirmingRemove.set(false);
    this.restoreMenuFocus();
  }

  private operatorName(): string {
    const opId = this.member().operatorId;
    if (!opId) return this.t().thisWork.formerMember;
    if (opId === this.self()?.id) return this.t().thisWork.youObject;
    return this.members().find(m => m.id === opId)?.name ?? this.t().thisWork.formerMember;
  }

  private restoreMenuFocus(): void {
    afterNextRender(
      () => {
        this.memberMenu()?.focusTrigger();
      },
      { injector: this.injector }
    );
  }
}
