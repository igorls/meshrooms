import { Icon } from '../../../ui/icon/icon';
import {
  Component,
  type ElementRef,
  afterRenderEffect,
  computed,
  effect,
  inject,
  input,
  model,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { DOCUMENT } from '@angular/common';
import { deriveActivity, duration, type ActivityRecord, type AgentActivity } from '@domain/browser/activity';
import type { BrowserDevice, BrowserMember } from '@domain/browser/protocol';
import type { TimelineZoom } from '@domain/browser/work-stream';
import type { Task } from '@domain/collab';
import { Clock } from '../../../platform/clock';
import { LayoutState } from '../../../platform/layout-state';
import { AgentMark } from '../../../ui/agent-mark/agent-mark';
import { agentMarkFor, type AgentMarkId } from '../../../ui/agent-mark/agent-marks';
import { Avatar } from '../../../ui/avatar/avatar';
import { StatusDot } from '../../../ui/status-dot/status-dot';
import type { MemberView } from '../../../ui/avatar/avatar';
import { AgentCard } from './agent-card';
import { AgentStripCopy } from './agent-strip-copy';
import type { AgentActivityKind, AgentCardView, AgentMessageSummary } from './agent-strip.model';
import { ZoomSwitch } from './zoom-switch';
import { Tooltip } from '../../../ui/tooltip/tooltip';

export type { AgentActivityKind, AgentCardView, AgentMessageSummary } from './agent-strip.model';
export { AgentCard } from './agent-card';
export { ZoomSwitch } from './zoom-switch';

const STRIP_ORDER: Record<AgentActivity['state'], number> = {
  working: 0,
  idle: 1,
  online: 2,
  relay: 3,
  offline: 4,
};

const MAX_STACK_FACES = 5;
/** The strip's next tighter step (see AgentStrip.tight). */
const NEXT_STEP = [1, 2, 3, 3] as const;
/** Person clusters shown before "+N". A phone draws each person as their avatar and a count, so three fit. */
const MAX_CLUSTERS = { wide: 4, compact: 3 } as const;
/** Agents shown beside their person before the rest fold into the cluster's own count. */
const MAX_CLUSTER_AGENTS = 3;

type ClusterAgent = MemberView & { readonly title: string; readonly mark: AgentMarkId | null };

/** One person and their agents in the strip, as the Mesh draws them. */
export interface AgentCluster {
  readonly id: string;
  readonly operator: MemberView;
  /** Up to MAX_CLUSTER_AGENTS agents, each with its hover text (name, state, runtime, operator) and its app's mark. */
  readonly agents: readonly ClusterAgent[];
  /** This person's agents past those. */
  readonly more: number;
}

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
  imports: [Icon, AgentMark, Avatar, AgentCard, StatusDot, ZoomSwitch, Tooltip],
  providers: [AgentStripCopy],
  templateUrl: './agent-strip.html',
  styleUrl: './agent-strip.css',
  host: {
    class: 'mr-agent-strip-host',
    '[class.roster-only]': 'rosterOnly()',
    '[class.header-roster]': 'headerRoster()',
    '[class.is-compact]': 'isCompact()',
  },
})
export class AgentStrip {
  private readonly clock = inject(Clock);
  private readonly doc = inject(DOCUMENT);
  private readonly layout = inject(LayoutState);
  private readonly stripCopy = inject(AgentStripCopy);

  protected readonly t = this.stripCopy.text;

  readonly headerRoster = input(false);
  readonly rosterOnly = input(false);
  readonly rosterBudget = input<number>();
  readonly mapLabel = input<string | null>(null);
  readonly openMap = output();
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
  /** Member photos by member id (room-page avatarUrls), so a person looks the same here as in the transcript. */
  readonly avatarUrls = input<Readonly<Record<string, string>>>({});
  readonly compact = input<boolean | undefined>(undefined);
  readonly timelineZoom = model<TimelineZoom>('focused');

  readonly openMesh = output();
  readonly openTask = output<string>();
  readonly openMessage = output<string>();

  protected readonly isCompact = computed(
    () => this.compact() ?? this.layout.compact()
  );

  private readonly stripEl = viewChild<ElementRef<HTMLElement>>('strip');
  private readonly laneEl = viewChild<ElementRef<HTMLElement>>('lane');
  private readonly pillEl = viewChild<ElementRef<HTMLElement>>('pill');
  private readonly stripWidth = signal(0);

  /**
   * How tightly the strip is packed, measured after each change so nothing in it overlaps:
   * - 0: each person's agents show as faces, and the switch says "Humans & Outcomes" / "Full stream";
   * - 1: shorten the switch and map labels first so agent faces and harness marks stay visible.
   * - 2: show counts per person and shorten the roster summary.
   * - 3: the pill shows only the people and their counts (its button still says the summary to a screen reader and in
   *   its tooltip), when that still leaves less than one whole card.
   * Past that the working agents' cards scroll.
   */
  private readonly tight = signal<0 | 1 | 2 | 3>(0);

  /** Whether some working agents' cards are past the lane's edge, so the pill's summary counts them. */
  private readonly cardsHidden = signal(false);

  /** Who is working and how the rest group by person: what changes the strip's layout (not the minute-by-minute ages). */
  private readonly shape = computed(
    () =>
      `${this.workingCards()
        .map(c => c.id)
        .join()}|${this.allClusters()
        .map(c => `${c.id}:${String(c.agents.length)}:${String(c.more)}`)
        .join()}|${String(this.isCompact())}|${this.mapLabel() ?? ''}`
  );

  /** A person and a count of their agents, instead of their agents' faces: always on a phone, elsewhere when tight. */
  protected readonly countForm = computed(() => this.isCompact() || this.tight() > 1);
  protected readonly shortZoomLabels = computed(() => this.isCompact() || this.tight() > 0);
  protected readonly showSummary = computed(() => this.tight() < 3);

  constructor() {
    effect(onCleanup => {
      const el = this.stripEl()?.nativeElement;
      if (!el) return;
      onCleanup(
        this.layout.observeWidth(el, width => {
          this.stripWidth.set(width);
        })
      );
    });

    // When the strip widens or what it holds changes, start from the roomiest form again; the check below steps it
    // down until everything fits. A narrower strip only ever needs a further step, so it doesn't start over.
    let lastWidth = 0;
    let lastShape = '';
    effect(() => {
      const width = this.stripWidth();
      const shape = this.shape();
      const startOver = width > lastWidth || shape !== lastShape;
      lastWidth = width;
      lastShape = shape;
      if (startOver) {
        untracked(() => {
          this.tight.set(0);
        });
      }
    });

    afterRenderEffect({
      read: () => {
        this.stripWidth();
        this.shape();
        const level = this.tight();
        const laneNow = this.laneEl()?.nativeElement;
        this.cardsHidden.set(!!laneNow && laneNow.scrollWidth > laneNow.clientWidth + 1);
        if (level === 3) return;
        const strip = this.stripEl()?.nativeElement;
        const summary = this.pillEl()?.nativeElement.querySelector<HTMLElement>('.mr-agent-strip__summary');
        const lane = this.laneEl()?.nativeElement;
        const firstCard = lane?.firstElementChild as HTMLElement | null | undefined;
        const overflows = !!strip && strip.scrollWidth > strip.clientWidth + 1;
        if (this.isCompact()) {
          // On small screens fold the last operator into +N until the map and view switch fit.
          if (overflows && this.mapLabel()) this.tight.set(NEXT_STEP[level]);
          return;
        }
        const cutsSummary = !!summary && summary.scrollWidth > summary.clientWidth + 1;
        const hidesCards = !!lane && lane.scrollWidth > lane.clientWidth + 1;
        const noWholeCard = !!lane && !!firstCard && lane.clientWidth + 1 < firstCard.offsetWidth;
        if (overflows || cutsSummary || (level === 0 ? hidesCards : noWholeCard)) {
          this.tight.set(NEXT_STEP[level]);
        }
      },
    });
  }

  /** A mouse wheel scrolls the working agents sideways when there are more than fit; a trackpad already does. */
  protected onLaneWheel(event: WheelEvent): void {
    const lane = event.currentTarget as HTMLElement;
    if (Math.abs(event.deltaY) <= Math.abs(event.deltaX) || lane.scrollWidth <= lane.clientWidth) return;
    const rtl = this.doc.defaultView?.getComputedStyle(lane).direction === 'rtl';
    const before = lane.scrollLeft;
    lane.scrollLeft += rtl ? -event.deltaY : event.deltaY;
    if (lane.scrollLeft !== before) event.preventDefault();
  }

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
      const agentDevices = devs.filter(d => d.memberId === agent.id);
      const onlineAtService = agentDevices.some(d => Boolean((d as { session?: string; online?: boolean }).online || (d as { session?: string }).session));
      result.set(agent.id, deriveActivity([], false, now, onlineAtService));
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
          mark: agentMarkFor(agent.harness),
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
      const quiet = a.state !== 'offline' && a.state !== 'online' && a.state !== 'relay' && a.quiet !== undefined;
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

  /**
   * The agents grouped by the person who runs them (the Mesh's model in one row): each person's avatar with their agents
   * beside it, people with a working agent first. An agent whose operator left the room groups under a former member.
   */
  private readonly allClusters = computed<readonly AgentCluster[]>(() => {
    const t = this.t().activity;
    const urls = this.avatarUrls();
    const people = new Map(this.members().map(m => [m.id, m]));
    const acts = this.activitiesByAgent();
    const now = this.clock.minute();
    const byOperator = new Map<string, ClusterAgent[]>();
    const faces = new Map(this.stackMembers().map(m => [m.id, m]));
    for (const agent of this.stackAgents()) {
      const key = agent.operatorId && people.has(agent.operatorId) ? agent.operatorId : '';
      const face = faces.get(agent.id);
      if (!face) continue;
      const a = acts.get(agent.id) ?? { state: 'offline' as const };
      const list = byOperator.get(key) ?? [];
      list.push({
        ...face,
        avatarUrl: urls[agent.id] ?? null,
        title: this.formatTooltip(agent, this.formatStateText(a, now, agent)),
        mark: agentMarkFor(agent.harness),
      });
      byOperator.set(key, list);
    }
    return [...byOperator].map(([id, agents]) => {
      const person = people.get(id);
      const name = person?.name ?? t.formerMember;
      return {
        id: id || 'former',
        operator: { id: id || 'former', name, role: 'human' as const, avatarHash: person?.avatar ?? null, avatarUrl: urls[id] ?? null },
        agents: agents.slice(0, MAX_CLUSTER_AGENTS),
        more: Math.max(0, agents.length - MAX_CLUSTER_AGENTS),
      };
    });
  });

  protected readonly clusters = computed(() => {
    const list = this.allClusters();
    const budget = this.rosterBudget();
    if (budget === undefined) {
      return list.slice(0, this.isCompact() ? MAX_CLUSTERS.compact - this.tight() : MAX_CLUSTERS.wide);
    }
    // Keep complete operator groups and harness badges. Reserve the last slot for +N.
    let used = 0;
    let count = 0;
    for (const cluster of list.slice(0, MAX_CLUSTERS.wide)) {
      const faces = cluster.agents.length + (cluster.more ? 1 : 0);
      used += 40 + 26 * faces;
      if (count && used + (count + 1 < list.length ? 30 : 0) > budget) break;
      count++;
    }
    return list.slice(0, count);
  });

  /** In the header, combine overflow within and beyond the visible groups into one count. */
  protected readonly moreAgents = computed(() => {
    const visible = this.clusters();
    const overflow = this.rosterOnly() ? visible.reduce((n, c) => n + c.more, 0) : 0;
    return this.allClusters()
      .slice(visible.length)
      .reduce((n, c) => n + c.agents.length + c.more, overflow);
  });

  protected readonly stackFaceTitles = computed(() => {
    const acts = this.activitiesByAgent();
    const now = this.clock.minute();
    return this.stackAgents()
      .slice(0, MAX_STACK_FACES)
      .map(agent => {
        const a = acts.get(agent.id) ?? { state: 'offline' as const };
        return this.formatTooltip(agent, this.formatStateText(a, now, agent));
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
      relay: 0,
      quiet: 0,
      stale: 0,
      offline: 0,
    };

    for (const agent of stack) {
      const a = acts.get(agent.id) ?? { state: 'offline' as const };
      const kind: AgentActivityKind =
        a.state === 'offline' || a.state === 'online' || a.state === 'relay'
          ? a.state
          : a.quiet === undefined
            ? a.state
            : a.state === 'idle'
              ? 'quiet'
              : 'stale';
      counts[kind]++;
    }

    const order: readonly AgentActivityKind[] = ['working', 'idle', 'online', 'relay', 'quiet', 'stale', 'offline'];
    const parts = order
      .filter(k => counts[k] > 0)
      .map(k => this.stripCopy.plural(t.states[k], counts[k]));

    const activeKinds = order.filter(k => counts[k] > 0);
    const allAgents = this.stripCopy.plural(t.agentsCount, stack.length);

    let label: string;
    const working = this.workingCards().length;
    if (working > 0) {
      label = (this.cardsHidden() ? [this.stripCopy.plural(t.states.working, working), ...parts] : parts).join(' · ');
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

    // On a phone, or where the strip is tightest, only the count that matters most: who is working, else how many.
    const busy = this.cardsHidden() ? working : counts.working;
    const text =
      this.isCompact() || this.tight() > 1
        ? busy > 0
          ? this.stripCopy.plural(t.states.working, busy)
          : allAgents
        : label;

    return { label, text };
  });

  protected readonly stackAccessibleLabel = computed(() =>
    this.stripCopy.format(this.t().showMeshSuffix, { summary: this.summary().label })
  );

  /** Each agent's latest message in the loaded timeline: what it last left the room with. */
  private readonly lastMessageByAgent = computed(() => {
    const out = new Map<string, AgentMessageSummary>();
    for (const m of this.messages()) {
      const prev = out.get(m.memberId);
      if (!prev || (m.at ?? 0) >= (prev.at ?? 0)) out.set(m.memberId, m);
    }
    return out;
  });

  /**
   * What an idle agent is doing, from its last message: a needs-human question waits on whoever it answered (its
   * operator when it answered no one), an outcome means it finished. Anything else is plain idle.
   */
  private idleLabel(agent: BrowserMember): string {
    const t = this.t().activity;
    const last = this.lastMessageByAgent().get(agent.id);
    if (last?.surface === 'outcome') return t.done;
    if (last?.surface === 'needs-human') {
      const who = last.replyToMemberId && last.replyToMemberId !== agent.id ? last.replyToMemberId : agent.operatorId;
      const person = !who ? t.formerMember : who === this.viewerId() ? t.you : (this.memberNames().get(who) ?? t.formerMember);
      return this.stripCopy.format(t.waitingOn, { person });
    }
    return t.idle;
  }

  private formatStateText(a: AgentActivity, now: number, agent?: BrowserMember): string {
    const t = this.t().activity;
    if (a.state === 'offline') return t.offline;
    if (a.state === 'relay') return t.relay;
    if (a.state === 'online') return t.online;
    if (a.quiet !== undefined) return a.state === 'idle' ? t.notListening : t.busyNoCheckIn;
    return this.stripCopy.format(t.stateWithAge, {
      label: a.state === 'idle' ? (agent ? this.idleLabel(agent) : t.idle) : t.working,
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
