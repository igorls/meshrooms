import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
} from '@angular/core';
import { scrollIntoNearestContainer } from '../../../platform/scroll-into-container';
import { AgentMark } from '../../../ui/agent-mark/agent-mark';
import { agentMarkFor } from '../../../ui/agent-mark/agent-marks';
import { Button } from '../../../ui/button/button';
import { InlineConfirm } from '../../../ui/inline-confirm/inline-confirm';
import { LocalCopy } from './local-copy';
import type {
  HarnessSession,
  LocalAgent,
  PendingSessionApproval,
  SessionListing,
} from './local-agents.model';
import { SessionsList } from './sessions-list';

@Component({
  selector: 'li[mrLocalAgent]',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [AgentMark, Button, InlineConfirm, SessionsList],
  templateUrl: './local-agent-row.html',
  styleUrl: './local-agent-row.css',
  host: {
    class: 'mr-local-agent-row',
    tabindex: '-1',
    '[class.is-here]': '!!here()',
  },
})
export class LocalAgentRow {
  private readonly hostEl = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly copy = inject(LocalCopy);

  readonly agent = input.required<LocalAgent>();
  readonly roomId = input.required<string>();
  readonly busy = input<boolean>(false);
  readonly pendingSession = input<PendingSessionApproval | null>(null);
  readonly listing = input<SessionListing | null>(null);
  readonly loadingSessions = input<boolean>(false);
  readonly expandedSessions = input<boolean>(false);
  readonly confirmDelete = input<boolean>(false);
  readonly focused = input<boolean>(false);

  readonly putIntoRoom = output();
  readonly startNewSession = output();
  readonly toggleSessions = output();
  readonly pickSession = output<HarnessSession>();
  readonly stopWaking = output();
  readonly requestDelete = output();
  readonly confirmDeleteAction = output();
  readonly cancelDelete = output();

  protected readonly text = this.copy.text;
  protected readonly common = this.copy.common;

  protected readonly here = computed(() =>
    this.agent().rooms.find(r => r.roomId === this.roomId())
  );

  protected readonly inRoom = computed(() => {
    const r = this.here();
    return !!r && r.state !== 'closed' && r.state !== 'removed';
  });

  /** The agent app's mark in the badge; null for a custom command. */
  protected readonly mark = computed(() => agentMarkFor(this.agent().harness));

  protected readonly badgeLabel = computed(() => {
    const a = this.agent();
    return a.model ? `${a.model} · ${a.label}` : a.label;
  });

  protected readonly roomStateText = computed(() => {
    const r = this.here();
    return r ? this.copy.roomStateLine(r) : '';
  });

  protected readonly bindingLines = computed(() => {
    const r = this.here();
    if (!r || !this.inRoom()) return [];
    return this.copy.bindingLines(r.binding);
  });

  protected readonly otherRoomsLabel = computed(() => {
    const t = this.text();
    const other = this.agent()
      .rooms.filter(r => r.roomId !== this.roomId() && r.state !== 'closed' && r.state !== 'removed')
      .map(r => r.title || t.fallbackRoomTitle);
    if (other.length > 0) {
      return this.copy.format(this.inRoom() ? t.alsoIn : t.inOtherRooms, {
        rooms: other.join(', '),
      });
    }
    return this.inRoom() ? null : t.inNoRoomYet;
  });

  protected readonly deleteAria = computed(() =>
    this.copy.format(this.text().deleteAria, { name: this.agent().name })
  );

  protected readonly deleteConfirmAria = computed(() =>
    this.copy.format(this.text().deleteConfirmAria, { name: this.agent().name })
  );

  protected readonly deleteConfirmMessage = computed(() =>
    this.copy.format(this.text().deleteConfirmMessage, { name: this.agent().name })
  );

  constructor() {
    effect(() => {
      if (!this.focused()) return;
      const el = this.hostEl.nativeElement;
      scrollIntoNearestContainer(el);
      el.focus({ preventScroll: true });
    });
  }

  protected pendingLabel(): string {
    return this.text().waitingApproval;
  }
}
