import { DOCUMENT } from '@angular/common';
import { DestroyRef, Injectable, computed, inject, signal } from '@angular/core';
import type {
  AgentHandoff,
  AgentInvite,
  BrowserDevice,
  BrowserMember,
  FormerDevice,
  JoinRequest,
  RenameNotice,
  RoomSettings,
} from '@domain/browser/protocol';
import { DEFAULT_ROOM_SETTINGS, newcomersOf } from '@domain/browser/protocol';
import type { RoleLease, RoleOptIn } from '@domain/browser/roles';
import type { Claim } from '@domain/collab';
import { DataBridge } from '../../data-plane/data-bridge';
import type { DataEvent, NetworkState, StatusParts } from '../../data-plane/protocol.model';
import { forgetCardAdmissions } from '../prefs/card-trust-forget';
import { ROOM_ID } from './room-context';

@Injectable()
export class RoomStore {
  private readonly bridge = inject(DataBridge);
  private readonly destroyRef = inject(DestroyRef);
  private readonly doc = inject(DOCUMENT);
  private roomId = inject(ROOM_ID, { optional: true }) ?? '';

  private statusRev = 0;

  private readonly _title = signal('');
  private readonly _epoch = signal('');
  private readonly _hostOnline = signal(false);
  private readonly _memberId = signal<string | undefined>(undefined);
  private readonly _ownerId = signal<string | undefined>(undefined);
  private readonly _adminIds = signal<readonly string[]>([]);
  private readonly _deviceId = signal('');
  private readonly _request = signal<JoinRequest | undefined>(undefined);
  private readonly _requests = signal<readonly JoinRequest[]>([]);
  private readonly _members = signal<readonly BrowserMember[]>([]);
  private readonly _devices = signal<readonly (BrowserDevice & { readonly session?: string })[]>([]);
  private readonly _formerDevices = signal<readonly FormerDevice[]>([]);
  private readonly _renames = signal<readonly RenameNotice[]>([]);
  private readonly _handoffs = signal<readonly AgentHandoff[]>([]);
  private readonly _settings = signal<RoomSettings>(DEFAULT_ROOM_SETTINGS);
  private readonly _historyForNewcomers = signal(false);
  private readonly _repositories = signal<readonly string[]>([]);
  private readonly _claims = signal<readonly Claim[]>([]);
  private readonly _roleLeases = signal<readonly RoleLease[]>([]);
  private readonly _roleOptIns = signal<readonly RoleOptIn[]>([]);
  private readonly _agentInvites = signal<readonly AgentInvite[]>([]);
  private readonly _replacementsWaiting = signal<StatusParts['replacementsWaiting']>([]);
  private readonly _trust = signal<StatusParts['trust']>({ unconfirmed: [], waiting: false });
  private readonly _expiresAt = signal<number | undefined>(undefined);
  private readonly _relayUrl = signal<string | undefined>(undefined);
  private readonly _hasStatus = signal(false);

  private readonly _closed = signal<string | null>(null);
  private readonly _lost = signal(false);
  private readonly _network = signal<NetworkState | null>(null);
  private readonly _busy = signal(false);
  private readonly _notice = signal<string | null>(null);
  private readonly _error = signal<unknown>(null);
  private readonly _sendInFlight = signal(false);
  private readonly _pendingFilesCount = signal(0);
  private readonly _draftSaveFailed = signal(false);

  readonly title = this._title.asReadonly();
  readonly epoch = this._epoch.asReadonly();
  readonly hostOnline = this._hostOnline.asReadonly();
  readonly memberId = this._memberId.asReadonly();
  readonly ownerId = this._ownerId.asReadonly();
  /** Verified room admin member IDs (never includes the host). */
  readonly adminIds = this._adminIds.asReadonly();
  readonly deviceId = this._deviceId.asReadonly();
  readonly request = this._request.asReadonly();
  readonly requests = this._requests.asReadonly();
  readonly members = this._members.asReadonly();
  readonly devices = this._devices.asReadonly();
  readonly formerDevices = this._formerDevices.asReadonly();
  readonly renames = this._renames.asReadonly();
  /** Agents whose place in the room went to another agent app ("Replace agent"). */
  readonly handoffs = this._handoffs.asReadonly();
  readonly settings = this._settings.asReadonly();
  readonly historyForNewcomers = this._historyForNewcomers.asReadonly();
  readonly repositories = this._repositories.asReadonly();
  readonly claims = this._claims.asReadonly();
  readonly roleLeases = this._roleLeases.asReadonly();
  readonly roleOptIns = this._roleOptIns.asReadonly();
  readonly agentInvites = this._agentInvites.asReadonly();
  /** Replacements of the viewer's agents waiting for the host's approval, which the viewer can still cancel. */
  readonly replacementsWaiting = this._replacementsWaiting.asReadonly();
  /** Devices the host has not confirmed yet, and whether this device is one of them (rooms held to a host roster). */
  readonly trust = this._trust.asReadonly();
  readonly expiresAt = this._expiresAt.asReadonly();
  readonly relayUrl = this._relayUrl.asReadonly();
  readonly hasStatus = this._hasStatus.asReadonly();

  readonly admitted = computed(() => !!this._memberId());
  /** What new members can see of the room's past (roster-newcomers.ts). */
  readonly newcomers = computed(() => newcomersOf(this._settings()));
  readonly isHost = computed(() => !!this._memberId() && this._memberId() === this._ownerId());
  /** Host OR verified room admin. */
  readonly isAdmin = computed(() => {
    const id = this._memberId();
    return !!id && (id === this._ownerId() || this._adminIds().includes(id));
  });
  /** Whether the viewer can manage room settings, join requests, and regular members/agents (Host OR Admin). */
  readonly canManageRoom = computed(() => this.isAdmin());
  /** Whether this device can sign cryptographic roster-backed admin actions right now (Host, failover host, or capable Admin). */
  readonly canAdminSign = computed(() => {
    if (!this.isAdmin()) return false;
    const trust = this._trust();
    if (!this.isTrustHealthy(trust)) return false;
    if (trust.host) {
      if (this.isHost()) {
        return trust.host === this._deviceId() || trust.canFailoverHost === true;
      }
      return trust.canAdminRoster === true;
    }
    return !this._relayUrl();
  });
  /** Only a roster-signing device (host, failover host, or capable admin) can share earlier messages, tasks and decisions. */
  readonly canOfferHistory = computed(() => {
    const trust = this._trust();
    if (!trust.host || !this.isTrustHealthy(trust)) return false;
    return (
      trust.host === this._deviceId()
      || (this.isHost() && trust.canFailoverHost === true)
      || (this.isAdmin() && trust.canAdminRoster === true)
    );
  });
  /** Likewise its documents and canvas, which everyone gets while new members see all that is sent meanwhile. */
  readonly canOfferWorkspace = computed(() => this.canOfferHistory() && !this._historyForNewcomers());
  /** Whether this device can sign and commit a host transfer right now (strictly Host only). */
  readonly canTransferHost = computed(() => {
    if (!this.isHost()) return false;
    const trust = this._trust();
    if (!this.isTrustHealthy(trust)) return false;
    if (trust.host) {
      return trust.host === this._deviceId() || trust.canFailoverHost === true;
    }
    return !this._relayUrl();
  });
  /** Strictly Host-only: whether this device can promote or demote room admins (`set-admins`). */
  readonly canManageAdmins = computed(() => this.canTransferHost());
  readonly closed = this._closed.asReadonly();
  readonly lost = this._lost.asReadonly();
  readonly network = this._network.asReadonly();
  readonly busy = this._busy.asReadonly();
  readonly notice = this._notice.asReadonly();
  readonly error = this._error.asReadonly();
  readonly hasUnsavedExitBlocker = computed(
    () => this._sendInFlight() || this._pendingFilesCount() > 0 || this._draftSaveFailed()
  );

  constructor() {
    this.destroyRef.onDestroy(
      this.bridge.registerSink({
        applyEvents: events => { this.applyEvents(events); },
      })
    );
  }

  private isTrustHealthy(trust: StatusParts['trust']): boolean {
    return !(
      trust.waiting
      || trust.stale
      || trust.behind
      || trust.held
      || trust.relink
      || trust.hostChanged
      || trust.lost
    );
  }

  private verifiedTrust(roomId: string): StatusParts['trust'] | undefined {
    const trust = this._trust();
    if (roomId !== this.roomId || this._network() || !this.isTrustHealthy(trust)) return undefined;
    return trust;
  }

  cardAdmission(roomId: string, deviceId: string): number | undefined {
    const admissions = this.verifiedTrust(roomId)?.deviceAdmissions;
    if (!admissions || !Object.hasOwn(admissions, deviceId)) return undefined;
    const admission = admissions[deviceId];
    return typeof admission === 'number' ? admission : undefined;
  }

  /**
   * Verified host-signed roster trust for card operator checks in `roomId`, or `undefined` whenever this store is
   * for another room, has a network problem, or its verified roster is waiting, stale, behind, held, relinking,
   * host-changed or lost.
   */
  cardOperatorTrust(roomId: string): StatusParts['trust'] | undefined {
    return this.verifiedTrust(roomId);
  }

  setRoomId(roomId: string): void {
    this.roomId = roomId;
  }

  setBusy(busy: boolean): void {
    this._busy.set(busy);
  }

  setNotice(notice: string | null): void {
    this._notice.set(notice);
  }

  setError(error: unknown): void {
    this._error.set(error);
  }

  clearNetwork(): void {
    this._network.set(null);
  }

  setExitBlockers(state: { readonly sendInFlight?: boolean; readonly pendingFilesCount?: number; readonly draftSaveFailed?: boolean }): void {
    if (state.sendInFlight !== undefined) this._sendInFlight.set(state.sendInFlight);
    if (state.pendingFilesCount !== undefined) this._pendingFilesCount.set(state.pendingFilesCount);
    if (state.draftSaveFailed !== undefined) this._draftSaveFailed.set(state.draftSaveFailed);
  }

  applyEvents(events: readonly DataEvent[]): void {
    for (const event of events) {
      if (!('roomId' in event) || (this.roomId && event.roomId !== this.roomId)) continue;
      if (event.t === 'room.status') {
        this.applyStatus(event.rev, event.parts);
      } else if (event.t === 'network') {
        this._network.set(
          event.problem
            ? {
                problem: event.problem,
                ...(event.code ? { code: event.code } : {}),
                ...(event.signInRequired !== undefined ? { signInRequired: event.signInRequired } : {}),
                ...(event.upgrade !== undefined ? { upgrade: event.upgrade } : {}),
              }
            : null
        );
      } else if (event.t === 'room.closed') {
        this._closed.set(event.reason);
      } else if (event.t === 'room.lost') {
        this._lost.set(true);
      }
    }
  }

  applyStatus(rev: number, parts: Partial<StatusParts>): void {
    if (rev <= this.statusRev) return;
    this.statusRev = rev;
    this._hasStatus.set(true);

    if ('title' in parts && parts.title !== undefined) this._title.set(parts.title);
    if ('epoch' in parts && parts.epoch !== undefined) this._epoch.set(parts.epoch);
    if ('hostOnline' in parts && parts.hostOnline !== undefined) this._hostOnline.set(parts.hostOnline);
    if ('memberId' in parts) this._memberId.set(parts.memberId);
    if ('ownerId' in parts) this._ownerId.set(parts.ownerId);
    if ('adminIds' in parts && parts.adminIds !== undefined) this._adminIds.set(parts.adminIds);
    if ('deviceId' in parts && parts.deviceId !== undefined) this._deviceId.set(parts.deviceId);
    if ('request' in parts) this._request.set(parts.request);
    if ('requests' in parts && parts.requests !== undefined) this._requests.set(parts.requests);
    if ('members' in parts && parts.members !== undefined) this._members.set(parts.members);
    if ('devices' in parts && parts.devices !== undefined) this._devices.set(parts.devices);
    if ('formerDevices' in parts && parts.formerDevices !== undefined) this._formerDevices.set(parts.formerDevices);
    if ('renames' in parts && parts.renames !== undefined) this._renames.set(parts.renames);
    if ('handoffs' in parts && parts.handoffs !== undefined) this._handoffs.set(parts.handoffs);
    if ('settings' in parts && parts.settings !== undefined) this._settings.set(parts.settings);
    if ('historyForNewcomers' in parts && parts.historyForNewcomers !== undefined) {
      this._historyForNewcomers.set(parts.historyForNewcomers);
    }
    if ('repositories' in parts && parts.repositories !== undefined) this._repositories.set(parts.repositories);
    if ('claims' in parts && parts.claims !== undefined) this._claims.set(parts.claims);
    if ('roleLeases' in parts && parts.roleLeases !== undefined) this._roleLeases.set(parts.roleLeases);
    if ('roleOptIns' in parts && parts.roleOptIns !== undefined) this._roleOptIns.set(parts.roleOptIns);
    if ('agentInvites' in parts && parts.agentInvites !== undefined) this._agentInvites.set(parts.agentInvites);
    if ('replacementsWaiting' in parts && parts.replacementsWaiting !== undefined) this._replacementsWaiting.set(parts.replacementsWaiting);
    if ('trust' in parts && parts.trust !== undefined) {
      const previous = this._trust().deviceAdmissions;
      const current = parts.trust.deviceAdmissions;
      this._trust.set(parts.trust);
      if (this.roomId && previous && current) {
        const ended = Object.entries(previous).filter(([id, at]) => current[id] !== at);
        if (ended.length) forgetCardAdmissions(this.doc, this.roomId, ended);
      }
    }
    if ('expiresAt' in parts) this._expiresAt.set(parts.expiresAt);
    if ('relayUrl' in parts) this._relayUrl.set(parts.relayUrl);
  }
}
