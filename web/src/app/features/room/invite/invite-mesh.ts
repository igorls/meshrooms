import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import type { BrowserMember } from '@domain/browser/protocol';
import { Icon } from '../../../ui/icon/icon';
import { InviteCopy } from './invite-copy';
import type { InviteAgentSeat, InviteTab } from './invite.model';

interface Seat {
  readonly key: string;
  readonly text: string;
  readonly kind: 'person' | 'agent' | 'more';
  /** Places from the viewer's own seat, counting leftwards. */
  readonly offset: number;
}

const MAX_SEATS = 3;

const initialOf = (name: string): string => (Array.from(name.trim())[0] ?? '?').toUpperCase();

/**
 * The room as the rail draws it, with a seat for whoever is being invited, in the shape and link they will have: a person
 * comes in through the host's approval, an agent is tethered to you as its operator, and your phone docks onto you (it is
 * you, not a new member). Decorative: every fact it shows is also said in words, so it is hidden from assistive tech.
 */
@Component({
  selector: 'mr-invite-mesh',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon],
  templateUrl: './invite-mesh.html',
  styleUrl: './invite-mesh.css',
  host: {
    'aria-hidden': 'true',
    '[attr.data-tab]': 'tab()',
    '[attr.data-filled]': "filled() ? '' : null",
  },
})
export class InviteMesh {
  private readonly copy = inject(InviteCopy);

  readonly tab = input.required<InviteTab>();
  readonly members = input<readonly BrowserMember[]>([]);
  readonly selfId = input<string | undefined>(undefined);
  readonly host = input<boolean>(false);
  readonly agent = input<InviteAgentSeat | null>(null);
  /** Room-link copies so far: each new one sends a burst out to the invitee. */
  readonly sends = input<number>(0);

  protected readonly filled = computed(() => this.tab() === 'agent' && !!this.agent()?.joined);

  protected readonly you = computed(() => {
    const self = this.members().find(m => m.id === this.selfId());
    return initialOf(self?.name ?? '');
  });

  protected readonly seats = computed<readonly Seat[]>(() => {
    const others = this.members().filter(m => m.id !== this.selfId());
    const shown = others.slice(0, others.length > MAX_SEATS ? MAX_SEATS - 1 : MAX_SEATS);
    const more = others.length - shown.length;
    const list: Omit<Seat, 'offset'>[] = shown.map(m => ({
      key: m.id,
      text: initialOf(m.name),
      kind: m.role === 'agent' ? 'agent' : 'person',
    }));
    if (more > 0) list.push({ key: '+', text: `+${String(more)}`, kind: 'more' });
    return list.map((seat, index) => ({ ...seat, offset: list.length - index }));
  });

  protected readonly agentInitial = computed(() => {
    const seat = this.agent();
    return seat ? initialOf(seat.name) : null;
  });

  protected readonly caption = computed(() => {
    const m = this.copy.text().mesh;
    const tab = this.tab();
    if (tab === 'person') return this.host() ? m.approvalHost : m.approvalGuest;
    if (tab === 'phone') return m.sameYou;
    const seat = this.agent();
    return seat?.joined ? this.copy.format(m.joined, { name: seat.name }) : m.operated;
  });
}
