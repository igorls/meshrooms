import { Component, computed, effect, inject, input, linkedSignal, output, signal, untracked } from '@angular/core';
import type { AgentActivity } from '@domain/browser/activity';
import { agentTrouble, type AgentTrouble } from '@domain/browser/agent-presence';
import type { BrowserMember } from '@domain/browser/protocol';
import { Clock } from '../../../platform/clock';
import { Copy } from '../../../platform/i18n/copy';
import { Formatters } from '../../../platform/i18n/formatters';
import { PrefsStore } from '../../../state/prefs/prefs-store';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';

/**
 * How long a state has to hold before it is believed: an agent off the room may only be reconnecting, and one just
 * connected shows as online for a moment before its first report arrives.
 */
export const REACH_GRACE_MS = 30_000;

const dismissKey = (roomId: string, agentId: string) => `reach-notice-dismissed:${roomId}:${agentId}`;

/** What this page last saw of an agent, and since when. `present` is listening or working, with a recent check-in. */
type Seen = { readonly state: 'offline' | 'relay' | 'online' | 'quiet' | 'present'; readonly since: number };

interface Unreachable {
  readonly agent: BrowserMember;
  readonly trouble: AgentTrouble;
}

/**
 * Tells a person when an agent they operate would not answer: its bridge is off the room, its session stopped
 * listening, or it went quiet in the middle of work. Until now only a faded dot said so. Only the agent's operator
 * sees it, since only they can bring it back.
 *
 * Dismissed, it stays away for that agent through the same absence, also across visits: it comes back once the agent
 * has checked in or written again, and then dropped out once more.
 */
@Component({
  selector: 'mr-reach-notice',
  imports: [Button, Icon],
  templateUrl: './reach-notice.html',
  styleUrl: './reach-notice.css',
})
export class ReachNotice {
  private readonly clock = inject(Clock);
  private readonly copy = inject(Copy);
  private readonly formatters = inject(Formatters);
  private readonly prefs = inject(PrefsStore);

  protected readonly text = this.copy.select('room');

  readonly roomId = input.required<string>();
  /** The room's agents whose own session has to be there for them to answer. */
  readonly agents = input<readonly BrowserMember[]>([]);
  /** The person looking at the room: only the agents they operate count. */
  readonly selfId = input<string | undefined>(undefined);
  /** Each agent's activity as this device sees it, and the time it was worked out for. */
  readonly activities = input<ReadonlyMap<string, AgentActivity>>(new Map());
  readonly now = input<number>(Date.now());
  /** When each agent last wrote in the room, among the messages loaded. */
  readonly lastWrote = input<Readonly<Record<string, number>>>({});
  /** This device is in the room and reaches the room service. Until then every agent looks offline. */
  readonly connected = input<boolean>(false);

  /** The member id of the agent to show in Room settings. */
  readonly review = output<string>();
  /** The names of the agents that would not answer now, as the notice shows them: empty once every one is back. */
  readonly gone = output<readonly string[]>();

  private readonly mine = computed(() => {
    const me = this.selfId();
    return me ? this.agents().filter(a => a.role === 'agent' && a.operatorId === me) : [];
  });

  private readonly seen = signal<ReadonlyMap<string, Seen>>(new Map());

  /** When the person dismissed the notice for each agent, kept across visits. */
  private readonly dismissedAt = linkedSignal<string, Readonly<Record<string, number>>>({
    source: () => `${this.roomId()}|${this.mine().map(a => a.id).join()}`,
    computation: source => {
      const [roomId, ids] = source.split('|'), out: Record<string, number> = {};
      for (const id of ids ? ids.split(',') : []) {
        const at = this.prefs.readLocalPref(dismissKey(roomId, id));
        if (typeof at === 'number') out[id] = at;
      }
      return out;
    },
  });

  constructor() {
    // Note when each agent's state changes, so a state is acted on only once it has held.
    effect(() => {
      const connected = this.connected(), activities = this.activities(), mine = this.mine();
      untracked(() => {
        const before = this.seen(), next = new Map<string, Seen>();
        let changed = false;
        for (const agent of connected ? mine : []) {
          const a = activities.get(agent.id);
          if (!a) continue;
          const state = a.state === 'offline' || a.state === 'online' || a.state === 'relay' ? a.state : a.quiet === undefined ? 'present' : 'quiet';
          const prev = before.get(agent.id);
          next.set(agent.id, prev?.state === state ? prev : { state, since: Date.now() });
          changed ||= prev?.state !== state;
        }
        if (changed || next.size !== before.size) this.seen.set(next);
      });
    });

    // Whoever tells the person outside the page (state/notify) hears who is gone, and when everyone is back.
    effect(() => {
      const names = this.unreachable().map(u => u.agent.name);
      untracked(() => {
        this.gone.emit(names);
      });
    });

    // An agent that is back takes its dismissal with it, so its next absence is told again.
    effect(() => {
      const seen = this.seen(), tick = this.clock.halfMinute(), roomId = this.roomId();
      const back = Object.keys(this.dismissedAt()).filter(id => {
        const s = seen.get(id);
        return s?.state === 'present' || (s?.state === 'online' && tick - s.since >= REACH_GRACE_MS);
      });
      if (back.length === 0) return;
      untracked(() => {
        for (const id of back) this.prefs.writeLocalPref(dismissKey(roomId, id), null);
        this.dismissedAt.update(prev => Object.fromEntries(Object.entries(prev).filter(([id]) => !back.includes(id))));
      });
    });
  }

  protected readonly unreachable = computed<readonly Unreachable[]>(() => {
    if (!this.connected()) return [];
    const activities = this.activities(), dismissed = this.dismissedAt(), lastWrote = this.lastWrote();
    const seen = this.seen(), now = this.now(), tick = this.clock.halfMinute();
    return this.mine().flatMap(agent => {
      const activity = activities.get(agent.id);
      const trouble = activity && agentTrouble(activity);
      if (!trouble) return [];
      const wrote = Object.hasOwn(lastWrote, agent.id) ? lastWrote[agent.id] : 0;
      // The last sign of it: a message, or the check-in its activity still reports.
      const lastSign = trouble.kind === 'offline' || trouble.kind === 'relay-only' ? wrote : Math.max(wrote, now - trouble.quiet);
      if (trouble.kind === 'offline' || trouble.kind === 'relay-only') {
        const s = seen.get(agent.id);
        const expected = trouble.kind === 'offline' ? 'offline' : 'relay';
        if (s?.state !== expected || tick - s.since < REACH_GRACE_MS) return [];
      }
      // Dismissed after that last sign: the same absence, already told.
      if (Object.hasOwn(dismissed, agent.id) && lastSign <= dismissed[agent.id]) return [];
      return [{ agent, trouble }];
    });
  });

  protected readonly title = computed(() => {
    const list = this.unreachable(), names = this.formatters.current().list.format(list.map(u => u.agent.name));
    return this.copy.plural(this.text().notices.reachTitle, list.length, { names });
  });

  protected readonly body = computed(() => {
    const list = this.unreachable(), t = this.text().notices;
    if (list.length !== 1) return t.reachSeveral;
    const trouble = list[0].trouble;
    if (trouble.kind === 'offline') return t.reachOffline;
    if (trouble.kind === 'relay-only') return t.reachRelayOnly;
    return this.copy.format(trouble.kind === 'not-listening' ? t.reachNotListening : t.reachNoCheckIn, {
      duration: this.ago(trouble.quiet),
    });
  });

  protected show(): void {
    const first = this.unreachable().at(0);
    if (first) this.review.emit(first.agent.id);
  }

  protected dismiss(): void {
    const at = Date.now(), roomId = this.roomId(), ids = this.unreachable().map(u => u.agent.id);
    for (const id of ids) this.prefs.writeLocalPref(dismissKey(roomId, id), at);
    this.dismissedAt.update(prev => ({ ...prev, ...Object.fromEntries(ids.map(id => [id, at])) }));
  }

  /** "12 minutes", "3 hours", "2 days": how long ago, in the unit a person would say it in. */
  private ago(ms: number): string {
    const t = this.text().notices, minutes = Math.max(1, Math.floor(ms / 60_000));
    if (minutes < 60) return this.copy.plural(t.reachMinutes, minutes);
    if (minutes < 48 * 60) return this.copy.plural(t.reachHours, Math.floor(minutes / 60));
    return this.copy.plural(t.reachDays, Math.floor(minutes / 1440));
  }
}
