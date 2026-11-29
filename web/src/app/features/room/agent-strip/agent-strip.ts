import { Component, computed, inject, input, model, output } from '@angular/core';
import { deriveActivity, duration, type ActivityRecord, type AgentActivity } from '@domain/browser/activity';
import type { BrowserDevice, BrowserMember } from '@domain/browser/protocol';
import type { TimelineZoom } from '@domain/browser/work-stream';
import type { Task } from '@domain/collab';
import { Clock } from '../../../platform/clock';
import { LayoutState } from '../../../platform/layout-state';
import { AvatarStack } from '../../../ui/avatar-stack/avatar-stack';
import type { MemberView } from '../../../ui/avatar/avatar';
import { AgentCard } from './agent-card';
import { AgentStripCopy } from './agent-strip-copy';
import type { AgentActivityKind, AgentCardView, AgentMessageSummary } from './agent-strip.model';
import { ZoomSwitch } from './zoom-switch';

export type { AgentActivityKind, AgentCardView, AgentMessageSummary } from './agent-strip.model';
export { AgentCard } from './agent-card';
export { ZoomSwitch } from './zoom-switch';

const STRIP_ORDER: Record<AgentActivity['state'], number> = {
  working: 0,
  idle: 1,
  online: 2,
  offline: 3,
};

const MAX_STACK_FACES = 5;

function runtimeOf(member: BrowserMember): string | undefined {
  if (member.role !== 'agent') return undefined;
  return (
    [
      member.harness,
      member.model,
      member.reasoningEffort && `Reasoning effort: ${member.reasoningEffort}`,
      member.serviceTier && `Service tier: ${member.serviceTier}`,
    ]
      .filter(Boolean)
      .join(' · ') || undefined
  );
}

@Component({
  selector: 'mr-agent-strip',
  imports: [AvatarStack, AgentCard, ZoomSwitch],
  providers: [AgentStripCopy],
  templateUrl: './agent-strip.html',
  styleUrl: './agent-strip.css',
  host: {
    class: 'mr-agent-strip-host',
    '[class.is-compact]': 'isCompact()',
    '[class.is-short-landscape]': 'isShortLandscape()',
  },
})
export class AgentStrip {
  private readonly clock = inject(Clock);
  private readonly layout = inject(LayoutState);
  private readonly stripCopy = inject(AgentStripCopy);

  protected readonly t = this.stripCopy.text;

  readonly agents = input.required<readonly BrowserMember[]>();
  readonly activity = input<Readonly<Record<string, ActivityRecord>>>({});
  readonly connected = input<readonly string[]>([]);
  readonly devices = input<readonly BrowserDevice[]>([]);
  readonly tasks = input<readonly Task[]>([]);
  readonly messages = input<readonly AgentMessageSummary[]>([]);
  readonly members = input<readonly BrowserMember[]>([]);
  readonly viewerId = input<string | undefined>(undefined);
  readonly hasAgentMessages = input<boolean>(false);
  readonly wakeLabels = input<Readonly<Record<string, string>>>({});
  readonly compact = input<boolean | undefined>(undefined);
  readonly timelineZoom = model<TimelineZoom>('focused');

  readonly openMesh = output();
  readonly openTask = output<string>();
  readonly openMessage = output<string>();

  protected readonly isCompact = computed(
    () => this.compact() ?? (this.layout.compact() || this.layout.shortLandscape())
  );
  protected readonly isShortLandscape = this.layout.shortLandscape;

  private readonly messageById = computed(() => {
    const map = new Map<string, AgentMessageSummary>();
    for (const m of this.messages()) {
      map.set(m.id, m);
    }
    return map;
  });

  private readonly memberNames = computed(() => {
    const map = new Map<string, string>();
    for (const m of this.members()) map.set(m.id, m.name);
    for (const a of this.agents()) map.set(a.id, a.name);
    return map;
  });

  private readonly activitiesByAgent = computed(() => {
    const now = this.clock.minute();
    const act = this.activity();
    const connSet = new Set(this.connected());
    const devs = this.devices();
    const result = new Map<string, AgentActivity>();

    for (const agent of this.agents()) {
      const agentConnectedDevices = devs.filter(d => d.memberId === agent.id && connSet.has(d.id));
      if (agentConnectedDevices.length > 0) {
        result.set(
          agent.id,
          deriveActivity(agentConnectedDevices.map(d => act[d.id]), true, now)
        );
        continue;
      }
      const directRecord = Object.prototype.hasOwnProperty.call(act, agent.id)
        ? act[agent.id]
        : undefined;
      if (directRecord && (devs.every(d => d.memberId !== agent.id) || connSet.has(agent.id))) {
        result.set(agent.id, deriveActivity([directRecord], true, now));
        continue;
      }
      result.set(agent.id, deriveActivity([], false, now));
    }
    return result;
  });

  private readonly presentAgents = computed(() => {
    const acts = this.activitiesByAgent();
    return this.agents()
      .filter(a => acts.get(a.id)?.state !== 'offline')
      .sort(
        (a, b) =>
          STRIP_ORDER[acts.get(a.id)?.state ?? 'offline'] -
          STRIP_ORDER[acts.get(b.id)?.state ?? 'offline']
      );
  });

  protected readonly workingCards = computed<readonly AgentCardView[]>(() => {
    if (this.isCompact()) return [];
    const now = this.clock.minute();
    const acts = this.activitiesByAgent();
    const taskList = this.tasks();
    const msgMap = this.messageById();
    const names = this.memberNames();
    const viewer = this.viewerId();
    const t = this.t();

    return this.presentAgents().flatMap(agent => {
      const a = acts.get(agent.id);
      if (a?.state !== 'working' || a.quiet !== undefined) return [];
      const since = a.since;
      const taskId = a.on.tasks?.find(id => taskList.some(tk => tk.id === id));
      const task = taskId ? taskList.find(tk => tk.id === taskId) : undefined;

      const msgIds = a.on.messages ?? [];
      const wokeMsgs = msgIds.map(id => msgMap.get(id)).filter((m): m is AgentMessageSummary => !!m);
      const latestMsg = wokeMsgs.at(-1);
      const authorIds = [...new Set(wokeMsgs.map(m => m.memberId))];
      const authorNames = authorIds.map(id =>
        id === viewer ? t.activity.you : (names.get(id) ?? t.activity.formerMember)
      );

      return [
        {
          id: agent.id,
          member: {
            id: agent.id,
            name: agent.name,
            role: 'agent' as const,
            avatarHash: agent.avatar ?? null,
            status: 'working' as const,
          },
          name: agent.name,
          title: this.formatTooltip(agent),
          age: duration(now - since),
          ...(task ? { taskId: task.id, taskTitle: task.title } : {}),
          ...(latestMsg && authorNames.length > 0
            ? { replyMessageId: latestMsg.id, replyAuthorsText: this.stripCopy.formatList(authorNames) }
            : {}),
        },
      ];
    });
  });

  protected readonly stackAgents = computed(() => {
    const acts = this.activitiesByAgent();
    const cardIds = new Set(this.workingCards().map(c => c.id));
    const present = this.presentAgents().filter(a => !cardIds.has(a.id));
    const offline = this.agents().filter(a => acts.get(a.id)?.state === 'offline');
    return [...present, ...offline];
  });

  protected readonly stackMembers = computed<readonly MemberView[]>(() => {
    const acts = this.activitiesByAgent();
    return this.stackAgents().map(agent => {
      const a = acts.get(agent.id) ?? { state: 'offline' as const };
      const quiet = a.state !== 'offline' && a.state !== 'online' && a.quiet !== undefined;
      return {
        id: agent.id,
        name: agent.name,
        role: 'agent',
        avatarHash: agent.avatar ?? null,
        status: a.state,
        quiet,
      };
    });
  });

  protected readonly stackFaceTitles = computed(() => {
    const acts = this.activitiesByAgent();
    const now = this.clock.minute();
    return this.stackAgents()
      .slice(0, MAX_STACK_FACES)
      .map(agent => {
        const a = acts.get(agent.id) ?? { state: 'offline' as const };
        return this.formatTooltip(agent, this.formatStateText(a, now));
      });
  });

  protected readonly summary = computed(() => {
    const stack = this.stackAgents();
    const acts = this.activitiesByAgent();
    const t = this.t();
    const counts: Record<AgentActivityKind, number> = {
      working: 0,
      idle: 0,
      online: 0,
      quiet: 0,
      stale: 0,
      offline: 0,
    };

    for (const agent of stack) {
      const a = acts.get(agent.id) ?? { state: 'offline' as const };
      const kind: AgentActivityKind =
        a.state === 'offline' || a.state === 'online'
          ? a.state
          : a.quiet === undefined
            ? a.state
            : a.state === 'idle'
              ? 'quiet'
              : 'stale';
      counts[kind]++;
    }

    const order: readonly AgentActivityKind[] = ['working', 'idle', 'online', 'quiet', 'stale', 'offline'];
    const parts = order
      .filter(k => counts[k] > 0)
      .map(k => this.stripCopy.plural(t.states[k], counts[k]));

    const activeKinds = order.filter(k => counts[k] > 0);
    const allAgents = this.stripCopy.plural(t.agentsCount, stack.length);

    let label: string;
    if (this.workingCards().length > 0) {
      label = parts.join(' · ');
    } else if (activeKinds.length === 1) {
      const onlyKind = activeKinds[0];
      const stateWord = this.stripCopy.plural(t.stateWords[onlyKind], stack.length);
      label = this.stripCopy.format(t.summarySingle, { agents: allAgents, state: stateWord });
    } else if (parts.length > 0) {
      label = this.stripCopy.format(t.summaryMultiple, {
        agents: allAgents,
        parts: parts.join(' · '),
      });
    } else {
      label = allAgents;
    }

    const text = this.isCompact()
      ? counts.working > 0
        ? this.stripCopy.plural(t.states.working, counts.working)
        : allAgents
      : label;

    return { label, text };
  });

  protected readonly stackAccessibleLabel = computed(() =>
    this.stripCopy.format(this.t().showMeshSuffix, { summary: this.summary().label })
  );

  private formatStateText(a: AgentActivity, now: number): string {
    const t = this.t().activity;
    if (a.state === 'offline') return t.offline;
    if (a.state === 'online') return t.online;
    if (a.quiet !== undefined) return a.state === 'idle' ? t.notListening : t.busyNoCheckIn;
    return this.stripCopy.format(t.stateWithAge, {
      label: a.state === 'idle' ? t.idle : t.working,
      age: duration(now - a.since),
    });
  }

  private formatTooltip(agent: BrowserMember, state?: string): string {
    const t = this.t().activity;
    const runtime = runtimeOf(agent) || t.agentFallback;
    const names = this.memberNames();
    const viewer = this.viewerId();
    const operator = !agent.operatorId
      ? t.formerMember
      : agent.operatorId === viewer
        ? t.you
        : (names.get(agent.operatorId) ?? t.formerMember);
    const wake = this.wakeLabels()[agent.id];

    if (state && wake) {
      return this.stripCopy.format(t.agentTitleFull, {
        name: agent.name,
        state,
        runtime,
        operator,
        wake,
      });
    }
    if (state) {
      return this.stripCopy.format(t.agentTitleWithState, {
        name: agent.name,
        state,
        runtime,
        operator,
      });
    }
    if (wake) {
      return this.stripCopy.format(t.agentTitleWithWake, {
        name: agent.name,
        runtime,
        operator,
        wake,
      });
    }
    return this.stripCopy.format(t.agentTitle, {
      name: agent.name,
      runtime,
      operator,
    });
  }
}
