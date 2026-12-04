import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, effect, inject, input, output, signal } from '@angular/core';
import { Clock } from '../../../platform/clock';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { RichSlot } from '../../../ui/rich-text/rich-slot';
import { RichText } from '../../../ui/rich-text/rich-text';
import { InviteCopy } from './invite-copy';

const COPY_RESET_MS = 4_000;

@Component({
  selector: 'mr-person-invite',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Button, Icon, RichText, RichSlot],
  templateUrl: './person-invite.html',
  styleUrl: './person-invite.css',
})
export class PersonInvite {
  private readonly doc = inject(DOCUMENT);
  private readonly clock = inject(Clock);
  private readonly copy = inject(InviteCopy);
  private readonly destroyRef = inject(DestroyRef);

  readonly shareUrl = input.required<string>();
  readonly historyForNewcomers = input<boolean>(false);
  readonly canConnectPhone = input<boolean>(false);

  readonly copied = output<string>();
  readonly switchToAgent = output();
  readonly connectPhone = output();
  readonly done = output();

  protected readonly text = this.copy.text;
  protected readonly common = this.copy.common;
  protected readonly copiedState = signal(false);

  private resetAt = 0;

  constructor() {
    let releaseClock: (() => void) | undefined;

    effect(() => {
      if (!this.copiedState()) {
        releaseClock?.();
        releaseClock = undefined;
        return;
      }
      if (!releaseClock) {
        releaseClock = this.clock.acquireSecond();
      }
      if (this.clock.second() >= this.resetAt) {
        this.copiedState.set(false);
      }
    });

    this.destroyRef.onDestroy(() => {
      releaseClock?.();
    });
  }

  protected selectAll(el: HTMLInputElement): void {
    el.select();
  }

  protected async copyLink(el: HTMLInputElement): Promise<void> {
    const p = this.text().person;
    try {
      const nav = this.doc.defaultView?.navigator;
      if (!nav) throw new Error('clipboard_unavailable');
      await nav.clipboard.writeText(this.shareUrl());
      this.resetAt = Date.now() + COPY_RESET_MS;
      this.copiedState.set(true);
      this.copied.emit(p.copiedStatus);
    } catch {
      el.focus();
      el.select();
      this.copied.emit(p.copyFallback);
    }
  }
}
