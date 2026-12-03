import { Component, ElementRef, computed, effect, inject, input, output, signal, viewChild } from '@angular/core';
import type { RemoteTurnRecord } from '../../state/devices/control-storage';
import { Button } from '../../ui/button/button';
import { Field } from '../../ui/field/field';
import { Icon } from '../../ui/icon/icon';
import { Notice } from '../../ui/notice/notice';
import { StatusDot } from '../../ui/status-dot/status-dot';
import { TimeAgo } from '../../ui/time-ago/time-ago';
import { DevicesCopy } from './devices-copy';
import type { SessionPaneContext } from './devices.model';

const MAX_PROMPT_BYTES = 32 * 1024;
const MAX_AGY_CHARS = 30_000;
const utf8Encoder = new TextEncoder();

@Component({
  selector: 'mr-session-pane',
  imports: [Button, Field, Icon, Notice, StatusDot, TimeAgo],
  templateUrl: './session-pane.html',
  styleUrl: './session-pane.css',
})
export class SessionPane {
  private readonly devicesCopy = inject(DevicesCopy);

  readonly context = input<SessionPaneContext | null>(null);
  readonly sending = input<boolean>(false);
  readonly cancellingTurnId = input<string | null>(null);

  readonly sendPrompt = output<string>();
  readonly cancelTurn = output<string>();

  protected readonly t = this.devicesCopy.text;
  protected readonly draft = signal('');

  private readonly thread = viewChild<ElementRef<HTMLElement>>('thread');
  /** Changes whenever the thread gains a turn or its last turn moves on, so the newest stays in view. */
  private readonly threadTail = computed(() => {
    const ctx = this.context();
    const last = ctx?.turns.at(-1);
    return ctx ? `${ctx.machineDevice}:${ctx.sessionId}:${String(ctx.turns.length)}:${last?.status ?? ''}` : '';
  });

  constructor() {
    let seenSession = '';
    effect(() => {
      const tail = this.threadTail();
      const el = this.thread()?.nativeElement;
      if (!tail || !el || typeof el.scrollTo !== 'function') return;
      const session = tail.split(':').slice(0, 2).join(':');
      const smooth = session === seenSession;
      seenSession = session;
      const view = el.ownerDocument.defaultView;
      const toEnd = (): void => {
        el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
      };
      if (typeof view?.requestAnimationFrame === 'function') view.requestAnimationFrame(toEnd);
      else toEnd();
    });
  }

  protected readonly blockingNotice = computed<string | null>(() => {
    const ctx = this.context();
    if (!ctx) return null;
    const copy = this.t().sessionPane;
    if (!ctx.online) {
      return this.devicesCopy.format(copy.offlineNotice, { machine: ctx.machineName });
    }
    if (!ctx.policyEnabled) {
      return this.devicesCopy.format(copy.policyOffNotice, { machine: ctx.machineName });
    }
    if (!ctx.trusted) {
      return this.devicesCopy.format(copy.untrustedNotice, { machine: ctx.machineName });
    }
    if (!ctx.harnessAllowed) {
      return this.devicesCopy.format(copy.harnessBlockedNotice, {
        harness: ctx.harnessLabel,
        machine: ctx.machineName,
      });
    }
    return null;
  });

  protected readonly promptTooLong = computed(() => {
    const ctx = this.context();
    const text = this.draft();
    if (!ctx || !text) return false;
    if (ctx.harness === 'agy' && text.length > MAX_AGY_CHARS) {
      return true;
    }
    return utf8Encoder.encode(text).length > MAX_PROMPT_BYTES;
  });

  protected readonly canSend = computed(() => {
    const ctx = this.context();
    if (!ctx) return false;
    return (
      !this.sending() &&
      !this.blockingNotice() &&
      this.draft().trim().length > 0 &&
      !this.promptTooLong()
    );
  });

  protected readonly promptError = computed(() =>
    this.promptTooLong() ? this.t().sessionPane.promptTooLong : null
  );

  protected onDraftInput(event: Event): void {
    const el = event.target as HTMLTextAreaElement;
    this.draft.set(el.value);
  }

  protected onKeyDown(event: KeyboardEvent): void {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      event.preventDefault();
      this.submit();
    }
  }

  protected submit(): void {
    if (!this.canSend()) return;
    const text = this.draft().trim();
    this.draft.set('');
    this.sendPrompt.emit(text);
  }

  protected onCancelTurn(turnId: string): void {
    this.cancelTurn.emit(turnId);
  }

  protected turnErrorLabel(turn: RemoteTurnRecord): string {
    return this.devicesCopy.errorMessage(
      turn.errorCode,
      turn.errorMessage || this.t().sessionPane.errorFallback
    );
  }
}
