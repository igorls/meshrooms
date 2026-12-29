import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { Clock } from '../../../platform/clock';
import { ErrorCopy } from '../../../platform/i18n/error-copy';
import { Visibility } from '../../../platform/visibility';
import { LocalAgentsStore } from '../../../state/local/local-agents-store';
import { Button } from '../../../ui/button/button';
import { CheckboxRow } from '../../../ui/checkbox-row/checkbox-row';
import { DialogService } from '../../../ui/dialog/dialog';
import { Icon } from '../../../ui/icon/icon';
import { Notice } from '../../../ui/notice/notice';
import { RichSlot } from '../../../ui/rich-text/rich-slot';
import { RichText } from '../../../ui/rich-text/rich-text';
import { LocalAgentRow } from './local-agent-row';
import { LocalCopy } from './local-copy';
import type {
  HarnessId,
  HarnessSession,
  LocalAgent,
  LocalAgentFocusRequest,
  PendingSessionApproval,
} from './local-agents.model';
import { openNewAgentDialog } from './new-agent-dialog';

export { LocalAgentRow } from './local-agent-row';
export { LocalCopy } from './local-copy';
export type {
  AgentBinding,
  AgentRoom,
  CreateLocalAgentInput,
  HarnessId,
  HarnessScan,
  HarnessSession,
  LocalAgent,
  LocalAgentFocusRequest,
  PendingSessionApproval,
  SessionListing,
} from './local-agents.model';
export { NewAgentDialog, openNewAgentDialog } from './new-agent-dialog';
export { SessionsList } from './sessions-list';

const POLL_FAST_MS = 1_500;
const POLL_NORMAL_MS = 4_000;
const PENDING_APPROVAL_TTL_MS = 10 * 60_000;

@Component({
  selector: 'mr-local-agents',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [LocalCopy],
  imports: [Button, CheckboxRow, Icon, Notice, RichText, RichSlot, LocalAgentRow],
  templateUrl: './local-agents.html',
  styleUrl: './local-agents.css',
})
export class LocalAgents {
  private readonly store = inject(LocalAgentsStore);
  private readonly visibility = inject(Visibility);
  private readonly clock = inject(Clock);
  private readonly copy = inject(LocalCopy);
  private readonly errorCopy = inject(ErrorCopy);
  private readonly destroyRef = inject(DestroyRef);
  private readonly dialogs = inject(DialogService);

  readonly roomId = input.required<string>();
  readonly selfName = input<string | undefined>(undefined);
  readonly active = input<boolean>(true);
  readonly focusRequest = input<LocalAgentFocusRequest | null>(null);
  /** The host: one tick shares the room's documents and canvas with the agents it adds, where not everyone gets them. */
  readonly offerShare = input<boolean>(false);
  /** Likewise the room's earlier messages, tasks and decisions. */
  readonly offerHistory = input<boolean>(false);
  /** Both unticked by default, whatever the room's setting for people. */
  protected readonly shareWorkspace = signal(false);
  protected readonly shareHistory = signal(false);

  readonly openAgentApps = output();
  readonly notice = output<string>();

  protected readonly text = this.copy.text;
  protected readonly agents = this.store.agents;
  protected readonly approvalsWaiting = this.store.approvalsWaiting;
  protected readonly harnesses = this.store.harnesses;
  protected readonly busy = computed(() => this.store.busy() || this.actionBusy());

  protected readonly actionBusy = signal(false);
  protected readonly actionError = signal<string | null>(null);
  protected readonly actionNotice = signal<string | null>(null);
  protected readonly expandedAgentId = signal<string | null>(null);
  protected readonly loadingHarness = signal<HarnessId | null>(null);
  protected readonly confirmingAgentId = signal<string | null>(null);
  protected readonly pendingByAgent = signal<Readonly<Partial<Record<string, PendingSessionApproval>>>>({});

  protected readonly introText = computed(() => {
    const t = this.text();
    const who = this.selfName()?.trim();
    return who ? this.copy.format(t.introNamed, { name: who }) : t.intro;
  });

  protected readonly approvalsNotice = computed(() => {
    const count = this.approvalsWaiting();
    return this.copy.plural(this.text().approvalsWaiting, count, { n: count });
  });

  protected readonly visibleError = computed(() => {
    const localErr = this.actionError();
    if (localErr) return localErr;
    const storeErr = this.store.error();
    return storeErr ? this.errorCopy.messageFor(storeErr) : null;
  });

  protected readonly fastPolling = computed(() => {
    const id = this.roomId();
    const now = this.clock.second();
    const pendingMap = this.pendingByAgent();
    if (this.approvalsWaiting() > 0) return true;
    return this.agents().some(agent => {
      const here = agent.rooms.find(r => r.roomId === id);
      if (here?.binding.state === 'starting') return true;
      const pending = pendingMap[agent.id];
      return !!pending && pending.until > now;
    });
  });

  private lastPollAt = 0;

  constructor() {
    let releaseClock: (() => void) | undefined;
    let wasActiveAndVisible = false;

    effect(() => {
      const shouldPoll = this.active() && this.visibility.visible();
      if (!shouldPoll) {
        wasActiveAndVisible = false;
        releaseClock?.();
        releaseClock = undefined;
        return;
      }

      if (!releaseClock) {
        releaseClock = this.clock.acquireSecond();
      }

      const now = this.clock.second();
      if (!wasActiveAndVisible) {
        wasActiveAndVisible = true;
        this.lastPollAt = now;
        untracked(() => {
          void this.store.refresh();
          void this.store.refreshHarnesses();
        });
        return;
      }

      const interval = this.fastPolling() ? POLL_FAST_MS : POLL_NORMAL_MS;
      if (now - this.lastPollAt >= interval) {
        this.lastPollAt = now;
        untracked(() => {
          void this.store.refresh();
        });
      }
    });

    effect(() => {
      const now = this.clock.second();
      const map = untracked(() => this.pendingByAgent());
      const entries = Object.entries(map);
      if (entries.length === 0) return;

      let changed = false;
      const next: Record<string, PendingSessionApproval> = {};
      for (const [agentId, entry] of entries) {
        if (!entry) continue;
        const here = this.agents()
          .find(a => a.id === agentId)
          ?.rooms.find(r => r.roomId === this.roomId());
        const resolved = here?.binding.kind === 'existing' && here.binding.wakes === 'on';
        if (entry.until <= now || resolved) {
          changed = true;
        } else {
          next[agentId] = entry;
        }
      }
      if (changed) {
        this.pendingByAgent.set(next);
      }
    });

    this.destroyRef.onDestroy(() => {
      releaseClock?.();
    });
  }

  protected pendingFor(agentId: string): PendingSessionApproval | null {
    const entry = this.pendingByAgent()[agentId];
    return entry && entry.until > this.clock.second() ? entry : null;
  }

  protected listingFor(agent: LocalAgent) {
    return this.store.sessions()[agent.harness] ?? null;
  }

  protected async addToRoom(agent: LocalAgent): Promise<void> {
    await this.runAction(async () => {
      const res = await this.store.putIntoRoom(this.roomId(), agent.id, {
        workspace: this.offerShare() && this.shareWorkspace(),
        history: this.offerHistory() && this.shareHistory(),
      });
      if (!res) return;
      const t = this.text().notices;
      this.publishNotice(
        this.copy.format(res.state === 'waiting' ? t.waitingHost : t.joined, { name: agent.name })
      );
    });
  }

  protected async startNew(agent: LocalAgent): Promise<void> {
    await this.runAction(async () => {
      const res = await this.store.bindSession(this.roomId(), this.memberRef(agent), 'new');
      if (res && 'state' in res && res.state === 'bound') {
        this.publishNotice(this.copy.format(this.text().notices.boundNew, { name: agent.name }));
      }
    });
  }

  protected async toggleSessions(agent: LocalAgent): Promise<void> {
    if (this.expandedAgentId() === agent.id) {
      this.expandedAgentId.set(null);
      return;
    }
    this.expandedAgentId.set(agent.id);
    this.loadingHarness.set(agent.harness);
    try {
      await this.store.loadSessions(agent.harness);
    } finally {
      if (this.loadingHarness() === agent.harness) {
        this.loadingHarness.set(null);
      }
    }
  }

  protected async bindExisting(agent: LocalAgent, session: HarnessSession): Promise<void> {
    await this.runAction(async () => {
      const res = await this.store.bindSession(this.roomId(), this.memberRef(agent), session.id);
      if (res && 'approval' in res) {
        this.pendingByAgent.update(prev => ({
          ...prev,
          [agent.id]: {
            sessionId: session.id,
            title: session.title,
            until: Date.now() + PENDING_APPROVAL_TTL_MS,
          },
        }));
      }
      this.expandedAgentId.set(null);
    });
  }

  protected async stopWaking(agent: LocalAgent): Promise<void> {
    await this.runAction(async () => {
      await this.store.unbindSession(this.roomId(), this.memberRef(agent));
      this.publishNotice(this.copy.format(this.text().notices.stopped, { name: agent.name }));
    });
  }

  protected async removeAgent(agent: LocalAgent): Promise<void> {
    await this.runAction(async () => {
      await this.store.removeAgent(agent.id);
      this.confirmingAgentId.set(null);
      this.publishNotice(this.copy.format(this.text().notices.deleted, { name: agent.name }));
    });
  }

  protected async openNewAgent(): Promise<void> {
    this.actionError.set(null);
    this.actionNotice.set(null);
    const created = await openNewAgentDialog(this.dialogs).afterClosed();
    if (created) {
      this.publishNotice(this.copy.format(this.text().notices.created, { name: created.name }));
    }
  }

  protected onOpenAgentApps(event: Event): void {
    event.preventDefault();
    this.openAgentApps.emit();
  }

  private memberRef(agent: LocalAgent): string {
    const here = agent.rooms.find(r => r.roomId === this.roomId());
    return here?.memberId ?? agent.id;
  }

  private async runAction(work: () => Promise<void>): Promise<void> {
    this.actionBusy.set(true);
    this.actionError.set(null);
    this.actionNotice.set(null);
    try {
      await work();
    } catch (err) {
      this.actionError.set(this.errorCopy.messageFor(err));
    } finally {
      this.actionBusy.set(false);
    }
  }

  private publishNotice(text: string): void {
    this.actionNotice.set(text);
    this.notice.emit(text);
  }
}
