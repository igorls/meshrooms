import { Service, signal } from '@angular/core';
import type { PromptHarness } from '@domain/browser/agent-prompt';
import { loadSeen, markSeen, onSeenChanged } from '@domain/browser/attention';
import { desktopSync, pairedHere, type DesktopSync } from '@domain/browser/desktop-join';
import { saveBoardWidth, savedBoardWidth } from '@domain/browser/panel';
import {
  readAnnouncedRequests,
  readBoardDone,
  readInviteHarness,
  readRailCollapsed,
  readTimelineZoom,
  saveAnnouncedRequests,
  saveBoardDone,
  saveInviteHarness,
  saveRailCollapsed,
  saveTimelineZoom,
} from '@domain/browser/prefs';
import type { TimelineZoom } from '@domain/browser/work-stream';
import { STORAGE_PREFIXES } from './storage-names';

const HOST_JOIN_NOTIFICATIONS_KEY = 'host-join-notifications';

@Service()
export class PrefsStore {
  private readonly _railCollapsed = signal<boolean>(readRailCollapsed());
  private readonly _boardWidth = signal<number>(savedBoardWidth());
  private readonly _boardDone = signal<boolean>(readBoardDone());
  private readonly _inviteHarness = signal<PromptHarness>(readInviteHarness());
  private readonly _timelineZoom = signal<TimelineZoom>(readTimelineZoom());
  private readonly _paired = signal<boolean>(pairedHere());
  private readonly _desktopSync = signal<DesktopSync | undefined>(desktopSync());
  private readonly _announced = signal<ReadonlySet<string>>(readAnnouncedRequests());
  private readonly _attentionSeenRev = signal(0);
  private readonly _hostJoinNotifications = signal<boolean>(
    this.readLocalPref(HOST_JOIN_NOTIFICATIONS_KEY) === true
  );

  readonly railCollapsed = this._railCollapsed.asReadonly();
  readonly boardWidth = this._boardWidth.asReadonly();
  readonly boardDone = this._boardDone.asReadonly();
  readonly inviteHarness = this._inviteHarness.asReadonly();
  readonly timelineZoom = this._timelineZoom.asReadonly();
  readonly paired = this._paired.asReadonly();
  /** The sync key Add to Meshrooms uses (desktop-join.ts), once a pairing left one. */
  readonly desktopSync = this._desktopSync.asReadonly();
  readonly announced = this._announced.asReadonly();
  /** Opt-in browser-wide alerts for incoming join requests in hosted rooms. */
  readonly hostJoinNotifications = this._hostJoinNotifications.asReadonly();
  /** Moves whenever a seen mark is set, here or in another tab: what reads `loadAttentionSeen` reads it again. */
  readonly attentionSeenRev = this._attentionSeenRev.asReadonly();

  constructor() {
    if (typeof addEventListener === 'function') {
      onSeenChanged(() => {
        this._attentionSeenRev.update(rev => rev + 1);
      });
    }
  }

  setRailCollapsed(collapsed: boolean): void {
    this._railCollapsed.set(collapsed);
    saveRailCollapsed(collapsed);
  }

  setBoardWidth(width: number | undefined): void {
    if (width === undefined) {
      saveBoardWidth(undefined);
      this._boardWidth.set(savedBoardWidth());
      return;
    }
    this._boardWidth.set(width);
    saveBoardWidth(width);
  }

  setBoardDone(open: boolean): void {
    this._boardDone.set(open);
    saveBoardDone(open);
  }

  setInviteHarness(harness: PromptHarness): void {
    this._inviteHarness.set(harness);
    saveInviteHarness(harness);
  }

  setTimelineZoom(zoom: TimelineZoom): void {
    this._timelineZoom.set(zoom);
    saveTimelineZoom(zoom);
  }

  refreshPaired(): boolean {
    const next = pairedHere();
    this._paired.set(next);
    this._desktopSync.set(desktopSync());
    return next;
  }

  markAnnounced(ids: Iterable<string>): void {
    const next = new Set(this._announced());
    for (const id of ids) next.add(id);
    this._announced.set(next);
    saveAnnouncedRequests(next);
  }

  setHostJoinNotifications(enabled: boolean): void {
    this._hostJoinNotifications.set(enabled);
    this.writeLocalPref(HOST_JOIN_NOTIFICATIONS_KEY, enabled);
  }

  readLocalPref(key: string): unknown {
    try {
      const value = localStorage.getItem(`${STORAGE_PREFIXES.pref}${key}`);
      return value === null ? undefined : (JSON.parse(value) as unknown);
    } catch {
      return undefined;
    }
  }

  writeLocalPref(key: string, value: unknown): void {
    try {
      if (value === null || value === undefined) {
        localStorage.removeItem(`${STORAGE_PREFIXES.pref}${key}`);
      } else {
        localStorage.setItem(`${STORAGE_PREFIXES.pref}${key}`, JSON.stringify(value));
      }
    } catch {
      // Storage may be unavailable.
    }
  }

  loadAttentionSeen(roomId: string): ReadonlySet<string> {
    return loadSeen(roomId);
  }

  saveAttentionSeen(roomId: string, current: ReadonlySet<string>, marks: readonly string[]): ReadonlySet<string> {
    const next = markSeen(roomId, current, [...marks]);
    this._attentionSeenRev.update(rev => rev + 1);
    return next;
  }
}
