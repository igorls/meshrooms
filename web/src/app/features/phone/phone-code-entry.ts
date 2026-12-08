import { Component, computed, inject, input, output, signal } from '@angular/core';
import { OFFER_CODE_LENGTH } from '@domain/browser/pairing';
import {
  redeemOffer,
  typedOfferCode,
  type PairCommander,
  type PhoneLink,
} from '@domain/browser/phone-pairing';
import { DATA_PLANE } from '../../data-plane/data-plane';
import type { RoomAction } from '../../data-plane/protocol.model';
import { ErrorCopy } from '../../platform/i18n/error-copy';
import { Button } from '../../ui/button/button';
import { Disclosure } from '../../ui/disclosure/disclosure';
import { Field } from '../../ui/field/field';
import { Icon } from '../../ui/icon/icon';
import { Notice } from '../../ui/notice/notice';
import { RichText } from '../../ui/rich-text/rich-text';
import { PhoneCopy } from './phone-copy';

@Component({
  selector: 'mr-phone-code-entry',
  imports: [Button, Disclosure, Field, Icon, Notice, RichText],
  providers: [PhoneCopy],
  templateUrl: './phone-code-entry.html',
  styleUrl: './phone-code-entry.css',
})
export class PhoneCodeEntry {
  private readonly plane = inject(DATA_PLANE);
  private readonly phoneCopy = inject(PhoneCopy);
  private readonly errorCopy = inject(ErrorCopy);

  protected readonly t = this.phoneCopy.text;

  readonly defaultOpen = input<boolean>(false);
  readonly command = input<PairCommander | undefined>(undefined);
  readonly linked = output<PhoneLink>();

  /** The code with a dash between each group of four. */
  protected readonly maxLength = OFFER_CODE_LENGTH + Math.ceil(OFFER_CODE_LENGTH / 4) - 1;
  protected readonly code = signal('');
  protected readonly busy = signal(false);
  protected readonly problem = signal<string | null>(null);

  protected readonly ready = computed(
    () => this.code().replaceAll('-', '').length === OFFER_CODE_LENGTH
  );

  protected onCodeInput(event: Event): void {
    const target = event.target as HTMLInputElement;
    const formatted = typedOfferCode(target.value);
    this.code.set(formatted);
    if (target.value !== formatted) {
      target.value = formatted;
    }
    this.problem.set(null);
  }

  protected async onSubmit(event: Event): Promise<void> {
    event.preventDefault();
    if (this.busy() || !this.ready()) return;

    this.busy.set(true);
    this.problem.set(null);

    const cmd: PairCommander =
      this.command() ??
      ((action, roomId, payload) =>
        this.plane.command(roomId, action satisfies RoomAction, payload));

    try {
      const link = await redeemOffer(this.code(), cmd);
      this.linked.emit(link);
    } catch (err) {
      this.problem.set(this.errorCopy.messageFor(err, this.t().codeEntry.reachError));
    } finally {
      this.busy.set(false);
    }
  }
}
