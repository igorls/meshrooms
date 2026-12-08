import { DestroyRef, Service, computed, effect, inject, signal, untracked } from '@angular/core';
import { domainError } from '@domain/browser/errors';
import type {
  OperatorAuditEntry,
  OperatorRequestKind,
  OperatorRequestOption,
  OperatorRequestRecord,
  OperatorRequestResolution,
  OperatorRequestRisk,
  OperatorRequestSnapshot,
  OperatorRequestStatus,
  OperatorResponsePacket,
} from '@domain/browser/operator-requests';
import type { BrowserMember } from '@domain/browser/protocol';

const OPERATOR_REQUEST_MAX_HISTORY = 50;
const OPERATOR_REQUEST_HISTORY_TTL_MS = 24 * 60 * 60_000;
import { DataBridge } from '../../data-plane/data-bridge';
import { DATA_PLANE } from '../../data-plane/data-plane';
import type { DataEvent } from '../../data-plane/protocol.model';
import { Clock } from '../../platform/clock';
import { PwaService } from '../../platform/pwa.service';
import { OperatorAuditPref } from '../prefs/operator-audit-pref';
import { RoomsStore } from './rooms-store';

export interface OperatorRequestView {
  readonly record: OperatorRequestRecord;
  readonly requestId: string;
  readonly roomId: string;
  readonly roomTitle: string;
  readonly agentMemberId: string;
  readonly agentDeviceId: string;
  readonly agentName: string;
  readonly agentAvatarHash: string | null;
  readonly operatorId: string;
  readonly requestKind: OperatorRequestKind;
  readonly risk: OperatorRequestRisk;
  readonly title: string;
  readonly summary: string;
  readonly command?: string;
  readonly options: readonly OperatorRequestOption[];
  readonly allowReply: boolean;
  readonly at: number;
  readonly expiresAt: number;
  readonly status: OperatorRequestStatus;
  readonly resolution?: OperatorRequestResolution;
  /** True when the room has multiple human members (or membership is not yet loaded). */
  readonly isSharedRoom: boolean;
}

interface CachedRoomContext {
  readonly title?: string;
  readonly members?: readonly BrowserMember[];
}

function sortPending(items: OperatorRequestView[]): OperatorRequestView[] {
  return items.sort((a, b) => {
    const ra = a.risk === 'high' ? 0 : 1;
    const rb = b.risk === 'high' ? 0 : 1;
    if (ra !== rb) return ra - rb;
    if (a.at !== b.at) return b.at - a.at;
    return a.requestId.localeCompare(b.requestId);
  });
}

function sortAuditEntries(entries: OperatorAuditEntry[]): OperatorAuditEntry[] {
  return entries.sort((a, b) => {
    const ta = a.resolvedAt ?? a.receivedAt;
    const tb = b.resolvedAt ?? b.receivedAt;
    if (ta !== tb) return tb - ta;
    return a.requestId.localeCompare(b.requestId);
  });
}

function recordToAuditEntry(
  rec: OperatorRequestRecord,
  roomTitle: string,
  agentName: string
): OperatorAuditEntry {
  const req = rec.request;
  return {
    requestId: req.requestId,
    roomId: req.roomId,
    ...(roomTitle ? { roomTitle } : {}),
    agentMemberId: req.agentMemberId,
    ...(agentName ? { agentName } : {}),
    agentDeviceId: req.agentDeviceId,
    operatorId: req.operatorId,
    requestKind: req.requestKind,
    risk: req.risk,
    title: req.title,
    summary: req.summary,
    ...(req.command !== undefined ? { command: req.command } : {}),
    options: req.options,
    ...(req.allowReply ? { allowReply: true } : {}),
    requestedAt: req.at,
    expiresAt: req.expiresAt,
    receivedAt: rec.receivedAt,
    status: rec.status,
    optionId: rec.resolution?.optionId ?? null,
    ...(rec.resolution?.optionLabel !== undefined ? { optionLabel: rec.resolution.optionLabel } : {}),
    ...(rec.resolution?.note !== undefined ? { note: rec.resolution.note } : {}),
    ...(rec.resolution?.responderDeviceId ? { responderDeviceId: rec.resolution.responderDeviceId } : {}),
    ...(rec.resolution?.cancelReason ? { cancelReason: rec.resolution.cancelReason } : {}),
    ...(rec.resolution?.at !== undefined ? { resolvedAt: rec.resolution.at } : {}),
  };
}

@Service()
export class OperatorRequestsStore {
  private readonly plane = inject(DATA_PLANE);
  private readonly bridge = inject(DataBridge);
  private readonly rooms = inject(RoomsStore);
  private readonly badgeTaken = signal(false);
  private readonly clock = inject(Clock);
  private readonly pwa = inject(PwaService);
  private readonly auditPref = inject(OperatorAuditPref);
  private readonly destroyRef = inject(DestroyRef);

  private readonly _snapshot = signal<OperatorRequestSnapshot>({ pending: [], history: [] });
  private readonly _persistedAudit = signal<readonly OperatorAuditEntry[]>([]);
  private readonly _liveAudit = signal<readonly OperatorAuditEntry[]>([]);
  private readonly _roomContext = signal<Readonly<Record<string, CachedRoomContext | undefined>>>({});
  private readonly _activeReviewId = signal<string | null>(null);
  private readonly _submittingId = signal<string | null>(null);

  /** Currently focused requestId in the approval dialog (if open). */
  readonly activeReviewId = this._activeReviewId.asReadonly();
  /** Request ID currently submitting a signed operator response. */
  readonly submittingId = this._submittingId.asReadonly();

  /** Live pending requests across rooms, automatically pruning expired ones on the 1s clock tick. */
  readonly pending = computed<readonly OperatorRequestView[]>(() => {
    const raw = this._snapshot().pending;
    if (raw.length === 0) return [];
    const now = this.clock.second();
    const ctx = this._roomContext();
    const recent = this.rooms.recent();
    const liveAudit = this._liveAudit();
    const views: OperatorRequestView[] = [];
    for (const rec of raw) {
      if (rec.status !== 'pending' || now >= rec.request.expiresAt) continue;
      views.push(this.toView(rec, ctx, recent, liveAudit));
    }
    return sortPending(views);
  });

  readonly pendingCount = computed(() => this.pending().length);
  readonly hasHighRiskPending = computed(() => this.pending().some(item => item.risk === 'high'));
  readonly topPending = computed<OperatorRequestView | null>(() => this.pending()[0] ?? null);

  readonly history = computed<readonly OperatorRequestView[]>(() => {
    const snap = this._snapshot();
    const now = snap.pending.length > 0 ? this.clock.second() : Date.now();
    const ctx = this._roomContext();
    const recent = this.rooms.recent();
    const liveAudit = this._liveAudit();
    const expiredNow = snap.pending
      .filter(rec => rec.status === 'pending' && now >= rec.request.expiresAt)
      .map<OperatorRequestRecord>(rec => ({
        ...rec,
        status: 'expired',
        resolution: { status: 'expired', at: rec.request.expiresAt, optionId: null },
      }));
    return [...expiredNow, ...snap.history].map(rec => this.toView(rec, ctx, recent, liveAudit));
  });

  /**
   * Operator's private local audit log (strictly on this device, never shared with the room).
   * Merges live open-room records with local persisted history across rooms, bounded to 50 entries / 24h.
   */
  readonly auditLog = computed<readonly OperatorAuditEntry[]>(() => {
    const now = this._snapshot().pending.length > 0 ? this.clock.second() : Date.now();
    const byId = new Map<string, OperatorAuditEntry>();
    for (const entry of this._persistedAudit()) {
      const ts = entry.resolvedAt ?? entry.receivedAt;
      if (now - ts < OPERATOR_REQUEST_HISTORY_TTL_MS) {
        byId.set(entry.requestId, entry);
      }
    }
    for (const entry of this._liveAudit()) {
      if (entry.status === 'pending' && now >= entry.expiresAt) {
        byId.set(entry.requestId, {
          ...entry,
          status: 'expired',
          optionId: null,
          resolvedAt: entry.expiresAt,
        });
      } else {
        byId.set(entry.requestId, entry);
      }
    }
    // Also fold settled records from snapshot so tests using applySnapshot see them immediately.
    const ctx = this._roomContext();
    const recent = this.rooms.recent();
    for (const rec of [...this._snapshot().history]) {
      if (byId.has(rec.request.requestId)) continue;
      const resolved = this.resolveRoomAndAgent(rec.request.roomId, rec.request.agentMemberId, ctx, recent, []);
      byId.set(rec.request.requestId, recordToAuditEntry(rec, resolved.roomTitle, resolved.agentName));
    }
    for (const rec of this._snapshot().pending) {
      if (now < rec.request.expiresAt) continue;
      const existing = byId.get(rec.request.requestId);
      if (existing && existing.status !== 'pending') continue;
      const resolved = this.resolveRoomAndAgent(rec.request.roomId, rec.request.agentMemberId, ctx, recent, []);
      byId.set(
        rec.request.requestId,
        recordToAuditEntry(
          {
            ...rec,
            status: 'expired',
            resolution: { status: 'expired', at: rec.request.expiresAt, optionId: null },
          },
          resolved.roomTitle,
          resolved.agentName
        )
      );
    }
    const settled = [...byId.values()].filter(e => e.status !== 'pending');
    return sortAuditEntries(settled).slice(0, OPERATOR_REQUEST_MAX_HISTORY);
  });

  constructor() {
    const api = this.plane.operatorRequests;
    if (api) {
      this.syncFromApi(api.snapshot());
      this.destroyRef.onDestroy(
        api.subscribe(snapshot => {
          this.syncFromApi(snapshot);
        })
      );
    }

    this.destroyRef.onDestroy(
      this.bridge.registerSink({
        applyEvents: events => {
          this.applyEvents(events);
        },
      })
    );

    // Load persisted private audit log once deviceId is known.
    effect(() => {
      const deviceId = this.rooms.deviceId();
      if (!deviceId) return;
      untracked(() => {
        const stored = this.auditPref.read(deviceId);
        if (stored.length > 0) {
          this._persistedAudit.set(stored);
        }
      });
    });

    // Acquire 1s clock tick only while at least one request is pending (zero background timers when idle).
    effect(onCleanup => {
      if (this._snapshot().pending.length === 0) return;
      const release = this.clock.acquireSecond();
      onCleanup(release);
    });

    // The installed app's badge counts these requests until what tells the person outside the page is loaded
    // (state/notify/notify-watch.ts), which then counts everything that waits on them and takes the badge over.
    effect(() => {
      if (!this.badgeTaken()) this.pwa.setAppBadge(this.pendingCount());
    });
  }

  /** Whoever counts everything that waits on the person sets the app's badge from now on. */
  takeBadge(): void {
    this.badgeTaken.set(true);
  }

  /** Looks up the latest view for a request (whether still pending or already settled). */
  findById(requestId: string): OperatorRequestView | null {
    const pendingHit = this.pending().find(item => item.requestId === requestId);
    if (pendingHit) return pendingHit;
    const historyHit = this.history().find(item => item.requestId === requestId);
    if (historyHit) return historyHit;
    const auditHit = this.auditLog().find(item => item.requestId === requestId);
    if (!auditHit) return null;
    const record: OperatorRequestRecord = {
      request: {
        kind: 'operator-request',
        roomId: auditHit.roomId,
        requestId: auditHit.requestId,
        agentMemberId: auditHit.agentMemberId,
        agentDeviceId: auditHit.agentDeviceId,
        operatorId: auditHit.operatorId,
        requestKind: auditHit.requestKind,
        risk: auditHit.risk,
        title: auditHit.title,
        summary: auditHit.summary,
        ...(auditHit.command !== undefined ? { command: auditHit.command } : {}),
        options: auditHit.options,
        ...(auditHit.allowReply ? { allowReply: true } : {}),
        at: auditHit.requestedAt,
        expiresAt: auditHit.expiresAt,
        signature: '',
      },
      status: auditHit.status,
      receivedAt: auditHit.receivedAt,
      ...(auditHit.status !== 'pending'
        ? {
            resolution: {
              status: auditHit.status,
              at: auditHit.resolvedAt ?? auditHit.receivedAt,
              optionId: auditHit.optionId,
              ...(auditHit.optionLabel !== undefined ? { optionLabel: auditHit.optionLabel } : {}),
              ...(auditHit.note !== undefined ? { note: auditHit.note } : {}),
              ...(auditHit.responderDeviceId ? { responderDeviceId: auditHit.responderDeviceId } : {}),
              ...(auditHit.cancelReason ? { cancelReason: auditHit.cancelReason } : {}),
            },
          }
        : {}),
    };
    return this.toView(record, this._roomContext(), this.rooms.recent(), this._liveAudit());
  }

  setActiveReview(requestId: string | null): void {
    this._activeReviewId.set(requestId);
  }

  registerRoomContext(roomId: string, context: CachedRoomContext): void {
    this._roomContext.update(prev => {
      const existing = prev[roomId];
      const next: CachedRoomContext = {
        title: context.title ?? existing?.title,
        members: context.members ?? existing?.members,
      };
      return { ...prev, [roomId]: next };
    });
  }

  applySnapshot(snapshot: OperatorRequestSnapshot): void {
    this.syncFromApi(snapshot);
  }

  async respond(
    roomId: string,
    requestId: string,
    response: { readonly optionId: string | null; readonly note?: string }
  ): Promise<OperatorResponsePacket> {
    const api = this.plane.operatorRequests;
    if (!api) {
      throw domainError('operator-request-not-joined', 'Open the room before responding to an operator request.');
    }
    this._submittingId.set(requestId);
    try {
      const packet = await api.respond(roomId, requestId, response);
      this.syncFromApi(api.snapshot());
      return packet;
    } finally {
      if (this._submittingId() === requestId) {
        this._submittingId.set(null);
      }
    }
  }

  async clearAuditLog(roomId?: string): Promise<void> {
    const api = this.plane.operatorRequests;
    if (api) {
      await api.clearHistory(roomId);
    }
    const deviceId = this.rooms.deviceId();
    if (roomId) {
      const nextPersisted = this._persistedAudit().filter(e => e.roomId !== roomId);
      this._persistedAudit.set(nextPersisted);
      if (deviceId) this.auditPref.write(deviceId, nextPersisted);
      this._liveAudit.set(this._liveAudit().filter(e => e.roomId !== roomId || e.status === 'pending'));
      this._snapshot.update(snap => ({
        pending: snap.pending,
        history: snap.history.filter(rec => rec.request.roomId !== roomId),
      }));
    } else {
      this._persistedAudit.set([]);
      if (deviceId) this.auditPref.clear(deviceId);
      this._liveAudit.set(this._liveAudit().filter(e => e.status === 'pending'));
      this._snapshot.update(snap => ({ pending: snap.pending, history: [] }));
    }
    if (api) {
      this.syncFromApi(api.snapshot(), false);
    }
  }

  exportAuditJsonl(): string {
    const entries = this.auditLog();
    return entries.map(e => JSON.stringify(e)).join('\n') + (entries.length ? '\n' : '');
  }

  private applyEvents(events: readonly DataEvent[]): void {
    for (const event of events) {
      if (event.t === 'operator.requests') {
        this.syncFromApi(event.snapshot);
      } else if (event.t === 'room.status') {
        if (event.parts.title !== undefined || event.parts.members !== undefined) {
          this.registerRoomContext(event.roomId, {
            title: event.parts.title,
            members: event.parts.members,
          });
        }
      }
    }
  }

  private syncFromApi(snapshot: OperatorRequestSnapshot, mergeIntoLocal = true): void {
    this._snapshot.set(snapshot);
    const api = this.plane.operatorRequests;
    const live = api ? api.auditLog() : [];
    this._liveAudit.set(live);

    if (!mergeIntoLocal) return;
    const settledIncoming: OperatorAuditEntry[] = [];
    for (const entry of live) {
      if (entry.status !== 'pending') settledIncoming.push(entry);
    }
    const ctx = this._roomContext();
    const recent = this.rooms.recent();
    for (const rec of snapshot.history) {
      if (settledIncoming.some(e => e.requestId === rec.request.requestId)) continue;
      const resolved = this.resolveRoomAndAgent(rec.request.roomId, rec.request.agentMemberId, ctx, recent, live);
      settledIncoming.push(recordToAuditEntry(rec, resolved.roomTitle, resolved.agentName));
    }
    if (settledIncoming.length === 0) return;

    const mergedMap = new Map<string, OperatorAuditEntry>();
    for (const existing of this._persistedAudit()) {
      mergedMap.set(existing.requestId, existing);
    }
    for (const entry of settledIncoming) {
      mergedMap.set(entry.requestId, entry);
    }
    const merged = sortAuditEntries([...mergedMap.values()]).slice(0, OPERATOR_REQUEST_MAX_HISTORY);
    this._persistedAudit.set(merged);
    const deviceId = this.rooms.deviceId();
    if (deviceId) {
      this.auditPref.write(deviceId, merged);
    }
  }

  private resolveRoomAndAgent(
    roomId: string,
    agentMemberId: string,
    ctx: Readonly<Record<string, CachedRoomContext | undefined>>,
    recent: readonly { readonly id: string; readonly title: string }[],
    liveAudit: readonly OperatorAuditEntry[]
  ): {
    readonly roomTitle: string;
    readonly agentName: string;
    readonly agentAvatarHash: string | null;
    readonly isSharedRoom: boolean;
  } {
    const roomCtx = ctx[roomId];
    const recentRoom = recent.find(r => r.id === roomId);
    const auditMatch = liveAudit.find(e => e.roomId === roomId && e.agentMemberId === agentMemberId);
    const roomTitle = roomCtx?.title || recentRoom?.title || auditMatch?.roomTitle || '';
    const member = roomCtx?.members?.find(m => m.id === agentMemberId);
    const agentName = member?.name || auditMatch?.agentName || '';
    const humans = roomCtx?.members?.filter(m => (m.role ?? 'human') === 'human');
    // Default true when room membership is not yet loaded so high-risk caution is never silently suppressed.
    const isSharedRoom = humans ? humans.length > 1 : true;
    const agentAvatarHash = member?.avatar ?? null;
    return { roomTitle, agentName, agentAvatarHash, isSharedRoom };
  }

  private toView(
    record: OperatorRequestRecord,
    ctx: Readonly<Record<string, CachedRoomContext | undefined>>,
    recent: readonly { readonly id: string; readonly title: string }[],
    liveAudit: readonly OperatorAuditEntry[]
  ): OperatorRequestView {
    const req = record.request;
    const resolved = this.resolveRoomAndAgent(req.roomId, req.agentMemberId, ctx, recent, liveAudit);
    return {
      record,
      requestId: req.requestId,
      roomId: req.roomId,
      roomTitle: resolved.roomTitle,
      agentMemberId: req.agentMemberId,
      agentDeviceId: req.agentDeviceId,
      agentName: resolved.agentName,
      agentAvatarHash: resolved.agentAvatarHash,
      operatorId: req.operatorId,
      requestKind: req.requestKind,
      risk: req.risk,
      title: req.title,
      summary: req.summary,
      ...(req.command !== undefined ? { command: req.command } : {}),
      options: req.options,
      allowReply: Boolean(req.allowReply),
      at: req.at,
      expiresAt: req.expiresAt,
      status: record.status,
      ...(record.resolution ? { resolution: record.resolution } : {}),
      isSharedRoom: resolved.isSharedRoom,
    };
  }
}
