import { Component, DestroyRef, computed, inject, input, output } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { JoinRequest } from '@domain/browser/protocol';
import { Clock } from '../../platform/clock';
import { Copy } from '../../platform/i18n/copy';
import { Button } from '../../ui/button/button';
import { CodeDisplay } from '../../ui/code-display/code-display';
import { Countdown } from '../../ui/countdown/countdown';
import { Icon } from '../../ui/icon/icon';
import { RichSlot } from '../../ui/rich-text/rich-slot';
import { RichText } from '../../ui/rich-text/rich-text';
import { Steps, type StepItem } from '../../ui/steps/steps';

/** The room service holds a join request for ten minutes (`server/browser/lobby.ts`). */
const REQUEST_LIFE_MS = 600_000;
/** Under a minute left, the ring and the clock turn to the warning colour. */
const LATE_MS = 60_000;
/** Circumference of the seal's ring (r = 33 in a 72-unit box); `--ring` in the CSS is the same number. */
const RING = 2 * Math.PI * 33;

/**
 * A pending join request, after "Ask to join". A seal lands once to say the request went out; the ring around it is
 * the request's real remaining life, from its `expiresAt`; then the three steps to the room and a live countdown.
 */
@Component({
  selector: 'mr-join-waiting',
  imports: [Button, CodeDisplay, Countdown, Icon, RichSlot, RichText, RouterLink, Steps],
  templateUrl: './join-waiting.html',
  styleUrl: './join-waiting.css',
  host: {
    class: 'mr-join-wait',
    '[class.is-late]': 'late()',
    '[class.is-away]': 'away()',
    '[style.--ring-left]': 'ringLeft()',
  },
})
export class JoinWaiting {
  private readonly clock = inject(Clock);
  private readonly copy = inject(Copy);

  protected readonly text = this.copy.select('room');

  readonly request = input.required<JoinRequest>();
  readonly hostOnline = input<boolean>(false);
  readonly busy = input<boolean>(false);

  readonly cancelPending = output();

  /** Eight sparks; their angles are in the CSS. */
  protected readonly sparks = [1, 2, 3, 4, 5, 6, 7, 8] as const;

  protected readonly companion = computed(() => {
    const req = this.request();
    return req.kind === 'companion' && !req.linkedMemberId;
  });
  protected readonly away = computed(() => !this.companion() && !this.hostOnline());

  protected readonly remaining = computed(() =>
    Math.min(REQUEST_LIFE_MS, Math.max(0, this.request().expiresAt - this.clock.second())),
  );
  protected readonly late = computed(() => this.remaining() < LATE_MS);
  protected readonly ringLeft = computed(() => RING * (1 - this.remaining() / REQUEST_LIFE_MS));

  protected readonly heading = computed(() => {
    const l = this.text().lobby;
    if (this.companion()) return l.confirmOtherDeviceHeading;
    return this.hostOnline() ? l.waitingApprovalHeading : l.waitingHostHeading;
  });

  protected readonly steps = computed<readonly StepItem[]>(() => {
    const l = this.text().lobby;
    if (this.companion()) {
      return [
        { status: 'done', label: l.stepSentThisDevice },
        { status: 'now', label: l.stepConfirmOther },
        { status: 'todo', label: l.stepDeviceJoins },
      ];
    }
    return [
      { status: 'done', label: this.copy.format(l.stepSentAs, { name: this.request().name }) },
      {
        status: 'now',
        label: this.hostOnline() ? l.stepHostReviews : l.stepHostReturns,
        note: this.hostOnline() ? l.hostOnlineNote : l.hostOfflineNote,
      },
      { status: 'todo', label: l.stepYouJoin },
    ];
  });

  constructor() {
    const release = this.clock.acquireSecond();
    inject(DestroyRef).onDestroy(release);
  }

  protected askCancel(): void {
    if (!this.busy()) this.cancelPending.emit();
  }
}
