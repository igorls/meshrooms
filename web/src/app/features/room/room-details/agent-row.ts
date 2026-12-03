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
import type { BrowserMember } from '@domain/browser/protocol';
import { canRenameAgent } from '@domain/browser/rename-state';
import type { Task } from '@domain/collab';
import type { LocalAgentsStore } from '../../../state/local/local-agents-store';
import { Avatar } from '../../../ui/avatar/avatar';
import { InlineConfirm } from '../../../ui/inline-confirm/inline-confirm';
import { MemberMenu } from '../../../ui/member-menu/member-menu';
import type { MemberMenuAction, MemberMenuTarget } from '../../../ui/member-menu/member-menu.model';
import { PaneCopy, formatShortDuration, toMemberView } from '../side-pane/shared/shared';
import { AgentRename } from './agent-rename';
import { Tooltip } from '../../../ui/tooltip/tooltip';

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
  imports: [AgentRename, Avatar, InlineConfirm, MemberMenu, Tooltip],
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

  readonly renameAgent = output<{ readonly member: BrowserMember; readonly name: string }>();
  readonly setPicture = output<BrowserMember>();
  readonly removePicture = output<BrowserMember>();
  readonly removeAgent = output<BrowserMember>();
  readonly toggleCuratorOptIn = output<{ readonly member: BrowserMember; readonly optedIn: boolean }>();
  readonly openTask = output<string>();
  readonly showMessage = output<string>();
  readonly openSessions = output<string>();

  protected readonly renaming = signal(false);
  protected readonly confirmingRemove = signal(false);
  protected readonly renameSubmitting = signal(false);
  private readonly memberMenu = viewChild(MemberMenu);

  protected readonly avatarView = computed(() =>
    toMemberView(this.member(), this.member().name, this.avatarUrl())
  );

  protected readonly isHost = computed(
    () => !!this.self() && this.self()?.id === this.ownerId()
  );

  protected readonly operatesIt = computed(
    () => !!this.self() && this.member().operatorId === this.self()?.id
  );

  protected readonly removable = computed(
    () => this.isHost() || this.operatesIt()
  );

  protected readonly renameable = computed(() =>
    canRenameAgent(this.member(), this.self(), this.ownerId())
  );

  protected readonly dotClass = computed(() => {
    const a = this.activity();
    const quiet = a.state !== 'offline' && a.state !== 'online' && a.quiet !== undefined;
    return `mr-agent-row__dot is-${a.state}${quiet ? ' is-quiet' : ''}`;
  });

  protected readonly stateView = computed(() => {
    const a = this.activity();
    const states = this.t().roomDetails.members.states;
    if (a.state === 'offline') return { text: states.offline, quietTitle: null, isWorking: false };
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

  protected readonly runtimeLabel = computed(() => {
    const m = this.member();
    const rm = this.t().roomDetails.members;
    const runtime = [m.harness, m.model].filter(Boolean).join(' · ') || rm.runtimeNotReported;
    const operator = this.operatorName();
    return this.paneCopy.format(rm.runtimeByOperator, { runtime, operator });
  });

  protected readonly runtimeTooltip = computed(() => {
    const m = this.member();
    const rm = this.t().roomDetails.members;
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
    return a.state !== 'offline' && a.state !== 'online' ? (a.note ?? null) : null;
  });

  protected readonly wakesText = computed(() => {
    const managed = this.managedAgent();
    if (!managed) return null;
    const binding = managed.binding;
    const w = this.t().roomDetails.members.wakes;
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
    this.paneCopy.format(this.t().roomDetails.members.actionsFor, { name: this.member().name })
  );

  protected readonly menuActions = computed<readonly MemberMenuAction[]>(() => {
    const rm = this.t().roomDetails.members;
    const actions: MemberMenuAction[] = [];
    if (this.renameable()) {
      actions.push({ id: 'rename', label: rm.renameAgent });
    }
    if (this.operatesIt()) {
      actions.push({
        id: 'set-avatar',
        label: this.member().avatar ? rm.changePicture : rm.setPicture,
      });
    }
    if (this.member().avatar && (this.operatesIt() || this.isHost())) {
      actions.push({ id: 'clear-avatar', label: rm.removePicture });
    }
    if (this.operatesIt()) {
      actions.push({
        id: 'curator-opt-in',
        label: this.curatorOptedIn() ? rm.curatorOptOut : rm.curatorOptIn,
      });
    } else if ((this.isHost() || this.self()?.id === this.member().id) && this.curatorOptedIn()) {
      actions.push({
        id: 'curator-opt-out',
        label: rm.curatorOptOut,
      });
    }
    if (this.removable()) {
      actions.push({ id: 'remove', label: rm.removeAgent, tone: 'danger' });
    }
    return actions;
  });

  protected readonly confirmRemoveMessage = computed(() =>
    this.paneCopy.format(this.t().roomDetails.members.confirmRemoveMember, {
      name: this.member().name,
    })
  );

  closeRename(): void {
    this.renameSubmitting.set(false);
    this.renaming.set(false);
    this.restoreMenuFocus();
  }

  protected openTaskTitle(title: string): string {
    return this.paneCopy.format(this.t().roomDetails.members.openTaskTitle, { title });
  }

  protected onMenuChose(actionId: string): void {
    if (actionId === 'rename') {
      this.renaming.set(true);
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
    } else if (actionId === 'remove') {
      this.confirmingRemove.set(true);
    }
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
