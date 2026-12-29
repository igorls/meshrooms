import { Component, computed, inject, input, output, signal } from '@angular/core';
import { deviceFingerprint, type BrowserMember, type JoinRequest, type NewcomerMode } from '@domain/browser/protocol';
import { Copy } from '../../../platform/i18n/copy';
import { Avatar, type MemberView } from '../../../ui/avatar/avatar';
import { Button } from '../../../ui/button/button';
import { CodeDisplay } from '../../../ui/code-display/code-display';
import { Icon } from '../../../ui/icon/icon';
import { Tooltip } from '../../../ui/tooltip/tooltip';

export interface JoinRequestDecision {
  readonly requestId: string;
  readonly admit: boolean;
  readonly block?: boolean;
  /** The key of the request's device as shown (its fingerprint): this device vouches only for that key. */
  readonly expectKey?: string;
  /** Share the room's documents and canvas with the member admitted, earlier ones included (roster-workspace.ts). */
  readonly shareWorkspace?: boolean;
  /** Share the room's earlier messages, tasks and decisions with the member admitted (roster-newcomers.ts). */
  readonly shareHistory?: boolean;
}

type Share = 'workspace' | 'history';

@Component({
  selector: 'mr-join-requests',
  imports: [Avatar, Button, CodeDisplay, Icon, Tooltip],
  templateUrl: './join-requests.html',
  styleUrl: './join-requests.css',
})
export class JoinRequests {
  private readonly copy = inject(Copy);

  protected readonly text = this.copy.select('room');

  readonly isHost = input<boolean>(false);
  /** Whether the viewer is the host or a verified room admin. */
  readonly isAdmin = input<boolean>(false);
  readonly selfId = input<string | undefined>(undefined);
  readonly ownerId = input<string | undefined>(undefined);
  readonly adminIds = input<readonly string[]>([]);
  readonly requests = input<readonly JoinRequest[]>([]);
  readonly members = input<readonly BrowserMember[]>([]);
  /** Requests whose device proved it holds this device's room link secret (BrowserPeers, join-proof.ts). */
  readonly linkedRequests = input<readonly string[]>([]);
  /**
   * Waiting companions whose member's device signed that they are theirs, checked on this device against its roster for
   * exactly the key shown (companion-attest.ts). Only these are confirmed; the room service's link alone is not.
   */
  readonly attestedRequests = input<readonly string[]>([]);
  readonly busy = input<boolean>(false);
  /** The host chooses, per admission, whether the member gets the room's documents and canvas (RoomStore.canOfferWorkspace). */
  readonly offerShare = input<boolean>(false);
  /** Likewise its earlier messages, tasks and decisions (RoomStore.canOfferHistory). */
  readonly offerHistory = input<boolean>(false);
  /** What new members can see: with everything, both come ticked for a person, and never for an agent. */
  readonly newcomers = input<NewcomerMode>('after');

  readonly decide = output<JoinRequestDecision>();
  readonly enterDeviceCode = output();

  protected readonly canDecide = computed(() => this.isHost() || this.isAdmin());

  /**
   * Actionable join requests for the host or admin: unlinked companion requests have not yet been confirmed by their
   * owner on an existing device, and non-host admins cannot decide companion requests targeting the host or another
   * listed admin (`lobby.ts` enforces 403).
   */
  protected readonly visibleRequests = computed(() => {
    const nonHostAdmin = this.isAdmin() && !this.isHost();
    const ownerId = this.ownerId();
    const selfId = this.selfId();
    const admins = this.adminIds();
    return this.requests().filter(req => {
      if (req.kind !== 'companion') return true;
      if (!req.linkedMemberId) return false;
      if (
        nonHostAdmin
        && (req.linkedMemberId === ownerId
          || (req.linkedMemberId !== selfId && admins.includes(req.linkedMemberId)))
      ) {
        return false;
      }
      return true;
    });
  });

  protected readonly liveText = computed(() => {
    if (!this.canDecide()) return '';
    const count = this.visibleRequests().length;
    if (count === 0) return '';
    return this.copy.plural(this.text().requests.liveCount, count);
  });

  protected displayName(req: JoinRequest): string {
    // A "Replace agent" request: admitting it hands that agent's place to this device, so it goes by the agent's name now.
    const known = req.linkedMemberId ?? req.replaceMemberId;
    if (known) {
      return this.members().find(m => m.id === known)?.name || req.name;
    }
    return req.name;
  }

  /** Who is knocking, drawn as they will appear in the room once admitted: an agent's monogram, a person's initial. */
  private readonly knockers = computed(
    () =>
      new Map<string, MemberView>(
        this.visibleRequests().map(req => [
          req.id,
          { id: req.id, name: this.displayName(req), role: req.kind === 'agent' ? 'agent' : 'human' },
        ])
      )
  );

  protected asMember(req: JoinRequest): MemberView {
    return this.knockers().get(req.id) ?? { id: req.id, name: req.name, role: 'human' };
  }

  protected kindLabel(req: JoinRequest): string {
    const r = this.text().requests;
    if (req.kind === 'person') return r.newPerson;
    if (req.kind === 'agent') {
      const operator =
        this.members().find(m => m.id === req.operatorId)?.name || r.formerMember;
      if (req.replaceMemberId) {
        return this.copy.format(r.agentReplaces, { agent: this.displayName(req), operator });
      }
      return this.copy.format(r.agentOperatedBy, { operator });
    }
    if (!req.linkedMemberId) return r.waitingConfirmation;
    return this.attestedRequests().includes(req.id) ? r.confirmedCompanion : r.unconfirmedCompanion;
  }

  /** The ticks the host changed, by request and what is shared; the others stand as the room's setting has them. */
  private readonly ticked = signal<ReadonlyMap<string, boolean>>(new Map());

  protected tick(req: JoinRequest, what: Share, on: boolean): void {
    this.ticked.set(new Map(this.ticked()).set(`${what}:${req.id}`, on));
  }

  protected isTicked(req: JoinRequest, what: Share): boolean {
    return this.offers(req, what) && (this.ticked().get(`${what}:${req.id}`) ?? (this.newcomers() === 'all' && req.kind === 'person'));
  }

  /**
   * Whether the request gets this tick: only a new member's does (a person, or an agent not taking another's place; not
   * another device of a member).
   */
  protected offers(req: JoinRequest, what: Share): boolean {
    const offered = what === 'history' ? this.offerHistory() : this.offerShare();
    return offered && !req.linkedMemberId && (req.kind === 'person' || (req.kind === 'agent' && !req.replaceMemberId));
  }

  /** Admits the request under the key shown, sharing only what is ticked. */
  protected admit(req: JoinRequest): void {
    this.decide.emit({
      requestId: req.id,
      admit: true,
      expectKey: req.device.publicKey,
      ...(this.isTicked(req, 'workspace') ? { shareWorkspace: true } : {}),
      ...(this.isTicked(req, 'history') ? { shareHistory: true } : {}),
    });
  }

  /** Whether a person's request came with a room link made on this device, as its join proof shows. */
  protected fromOwnLink(req: JoinRequest): boolean {
    return this.linkedRequests().includes(req.id);
  }

  protected keyLabel(req: JoinRequest): string {
    return this.copy.format(this.text().requests.keyLabel, {
      fingerprint: deviceFingerprint(req.device.id),
    });
  }

  protected keyTitle(req: JoinRequest): string {
    return this.copy.format(this.text().requests.keyTitle, {
      fingerprint: deviceFingerprint(req.device.id),
    });
  }
}
