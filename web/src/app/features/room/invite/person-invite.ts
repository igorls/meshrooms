import { DOCUMENT } from '@angular/common';
import { ChangeDetectionStrategy, Component, DestroyRef, computed, effect, inject, input, output, signal } from '@angular/core';
import type { NewcomerMode } from '@domain/browser/protocol';
import { Clock } from '../../../platform/clock';
import { Formatters } from '../../../platform/i18n/formatters';
import { LayoutState } from '../../../platform/layout-state';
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
  private readonly formatters = inject(Formatters);
  private readonly destroyRef = inject(DestroyRef);

  readonly shareUrl = input.required<string>();
  /** What the invited person will see of the room's past, and since when where the setting says so. */
  readonly newcomers = input<NewcomerMode>('after');
  readonly newcomersSince = input<number | undefined>(undefined);
  readonly canConnectPhone = input<boolean>(false);

  readonly copied = output<string>();
  readonly switchToAgent = output();
  readonly connectPhone = output();
  readonly done = output();

  protected readonly text = this.copy.text;
  protected readonly common = this.copy.common;
  protected readonly historyFact = computed(() => {
    const p = this.text().person;
    const mode = this.newcomers();
    if (mode === 'after') return p.factHistoryAfter;
    if (mode === 'all') return p.factHistoryAll;
    const since = this.newcomersSince();
    return since === undefined
      ? p.factHistorySinceUnknown
      : this.copy.format(p.factHistorySince, { date: this.formatters.dayAndTime(since) });
  });
  protected readonly copiedState = signal(false);
  /**
   * A phone hands a link to its own share sheet (Messages, mail, AirDrop): offered on a touch screen whose browser has
   * one, ahead of Copy link, which stays.
   */
  protected readonly canShare =
    inject(LayoutState).coarse() && typeof this.doc.defaultView?.navigator.share === 'function';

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

  /** Opens the phone's share sheet with the room's link. Closing the sheet without sharing is not an error. */
  protected async shareLink(): Promise<void> {
    try {
      await this.doc.defaultView?.navigator.share({ url: this.shareUrl() });
    } catch {
      // Dismissed, or refused by the browser: Copy link is beside it.
    }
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
