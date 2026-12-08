import { Component, computed, inject, input, output } from '@angular/core';
import type { AgentAppEntry, CodexDelivery } from '@domain/browser/agent-app-listing';
import type { SessionRoomLink } from '../../state/local/session-rooms';
import { AgentMark } from '../../ui/agent-mark/agent-mark';
import type { AgentMarkId } from '../../ui/agent-mark/agent-marks';
import { CheckboxRow } from '../../ui/checkbox-row/checkbox-row';
import { Disclosure } from '../../ui/disclosure/disclosure';
import { Icon } from '../../ui/icon/icon';
import { Notice } from '../../ui/notice/notice';
import { Select } from '../../ui/select/select';
import type { SelectOption } from '../../ui/select/select.model';
import { TimeAgo } from '../../ui/time-ago/time-ago';
import { AgentAppsCopy } from './agent-apps-copy';
import type { HarnessId, SessionListing } from './agent-apps.model';

interface SessionRow {
  readonly id: string;
  readonly title: string | null;
  readonly folder: string | null;
  readonly activeAtMs: number | null;
  readonly activeLabel: string | null;
  readonly rooms: readonly SessionRoomLink[];
}

/**
 * One agent app on this computer. Closed, it says what the app is, whether it is ready, and whether new bindings may
 * use it; how to connect it, how its messages arrive and its recent sessions each open on request.
 */
@Component({
  selector: 'mr-agent-app-card',
  imports: [AgentMark, CheckboxRow, Disclosure, Icon, Notice, Select, TimeAgo],
  templateUrl: './agent-app-card.html',
  styleUrl: './agent-app-card.css',
})
export class AgentAppCard {
  private readonly devicesCopy = inject(AgentAppsCopy);

  readonly app = input.required<AgentAppEntry>();
  readonly busy = input<boolean>(false);
  /** This app's sessions, once asked for; undefined until then. */
  readonly sessions = input<SessionListing | undefined>(undefined);
  readonly roomsBySession = input<ReadonlyMap<string, readonly SessionRoomLink[]>>(new Map());

  readonly configure = output<{
    readonly id: HarnessId;
    readonly enabled: boolean;
    readonly codexDelivery?: CodexDelivery;
  }>();
  /** The sessions fold was opened: the page fetches this app's sessions. */
  readonly sessionsWanted = output<HarnessId>();

  protected readonly t = this.devicesCopy.text;

  protected readonly isDesktopCodex = computed(() => {
    const entry = this.app();
    return entry.id === 'codex' && entry.codexDelivery === 'desktop';
  });

  protected readonly isDetected = computed(() => {
    const entry = this.app();
    return this.isDesktopCodex() ? !!entry.desktop?.available : !!entry.scan?.detected;
  });

  /** Enabled, but not found on this computer: the connect steps open by themselves. */
  protected readonly needsSetup = computed(() => {
    const entry = this.app();
    return entry.enabled && entry.id !== 'exec' && !this.isDetected();
  });

  protected readonly listsSessions = computed(() => {
    const entry = this.app();
    return entry.id !== 'exec' && !!entry.scan?.detected && entry.scan.sessionsAvailable;
  });

  /** The app's brand mark; null for the custom command, which keeps its text glyph. */
  protected readonly mark = computed<AgentMarkId | null>(() => {
    const id = this.app().id;
    return id === 'exec' ? null : id;
  });

  protected readonly statusLabel = computed(() => {
    const entry = this.app();
    const copy = this.t().localMachine.appStatus;
    if (!entry.enabled) return copy.disabled;
    if (entry.id === 'exec') return copy.customSetup;
    if (this.isDetected()) {
      return this.isDesktopCodex() ? copy.desktopAvailable : copy.detected;
    }
    return copy.setupNeeded;
  });

  protected readonly subtitle = computed(() => {
    const entry = this.app();
    const copy = this.t().localMachine;
    if (entry.scan?.version) {
      return this.devicesCopy.format(copy.versionLabel, { version: entry.scan.version });
    }
    if (entry.id === 'exec') return copy.customHarnessHint;
    if (this.isDesktopCodex() && this.isDetected()) return copy.desktopConnectionHint;
    return copy.noVersionHint;
  });

  protected readonly enableAriaLabel = computed(() =>
    this.devicesCopy.format(this.t().localMachine.enableLabel, { label: this.app().label })
  );

  protected readonly deliveryOptions = computed<readonly SelectOption<CodexDelivery>[]>(() => {
    const copy = this.t().localMachine;
    return [
      { value: 'desktop', label: copy.deliveryDesktop },
      { value: 'headless', label: copy.deliveryHeadless },
    ];
  });

  /** The sessions that serve a room come first; within each group the listing's own order (newest first) holds. */
  protected readonly sessionRows = computed<readonly SessionRow[]>(() => {
    const listing = this.sessions();
    if (!listing) return [];
    const harness = this.app().id;
    const roomMap = this.roomsBySession();
    const rows = listing.sessions.map(session => {
      const parsedMs = session.lastActiveAt ? Date.parse(session.lastActiveAt) : Number.NaN;
      return {
        id: session.id,
        title: session.title ?? null,
        folder: session.folder ?? null,
        activeAtMs: Number.isFinite(parsedMs) ? parsedMs : null,
        activeLabel: session.lastActiveLabel ?? null,
        rooms: roomMap.get(`${harness}:${session.id}`) ?? [],
      };
    });
    return [...rows.filter(row => row.rooms.length > 0), ...rows.filter(row => row.rooms.length === 0)];
  });

  protected onToggleEnabled(enabled: boolean): void {
    const entry = this.app();
    this.configure.emit({
      id: entry.id,
      enabled,
      ...(entry.id === 'codex' ? { codexDelivery: entry.codexDelivery ?? 'headless' } : {}),
    });
  }

  protected onCodexDeliveryChange(mode: CodexDelivery | null): void {
    if (!mode) return;
    const entry = this.app();
    this.configure.emit({
      id: entry.id,
      enabled: entry.enabled,
      codexDelivery: mode,
    });
  }

  protected onSessionsToggle(event: Event): void {
    const fold = event.target;
    if (fold instanceof HTMLDetailsElement && fold.open && !this.sessions()) {
      this.sessionsWanted.emit(this.app().id);
    }
  }
}
