import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  inject,
  input,
  model,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { ErrorCopy } from '../../platform/i18n/error-copy';
import { Button } from '../../ui/button/button';
import { Disclosure } from '../../ui/disclosure/disclosure';
import { Field } from '../../ui/field/field';
import { Notice } from '../../ui/notice/notice';
import { RichText } from '../../ui/rich-text/rich-text';
import { DesktopPairingCopy } from './desktop-pairing-copy';

@Component({
  selector: 'mr-history-pairing',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [DesktopPairingCopy],
  imports: [Disclosure, Field, Button, Notice, RichText],
  templateUrl: './history-pairing.html',
  styleUrl: './history-pairing.css',
})
export class HistoryPairing {
  private readonly plane = inject(DATA_PLANE);
  private readonly copy = inject(DesktopPairingCopy);
  private readonly errorCopy = inject(ErrorCopy);

  readonly roomId = input.required<string>();
  readonly isLocal = input<boolean>(false);
  readonly canSelfApprove = input<boolean>(true);
  readonly open = model<boolean>(false);

  readonly approved = output<string>();
  readonly failed = output<string>();

  protected readonly text = this.copy.text;
  private readonly codeInput = viewChild<ElementRef<HTMLInputElement>>('codeInput');
  protected readonly code = signal('');
  protected readonly submitting = signal(false);
  protected readonly noticeMessage = signal<string | null>(null);
  protected readonly errorMessage = signal<string | null>(null);

  protected readonly trimmedCode = computed(() => this.code().trim().toLowerCase());
  protected readonly summaryLabel = computed(() =>
    this.isLocal() ? this.text().history.summaryLocal : this.text().history.summaryHosted
  );

  focusInput(): void {
    this.codeInput()?.nativeElement.focus({ preventScroll: false });
  }

  protected onCodeInput(event: Event): void {
    const target = event.target as HTMLInputElement;
    this.code.set(target.value);
    if (this.errorMessage()) this.errorMessage.set(null);
    if (this.noticeMessage()) this.noticeMessage.set(null);
  }

  protected async submit(event: Event): Promise<void> {
    event.preventDefault();
    const cleaned = this.trimmedCode();
    if (cleaned.length !== 16 || this.submitting()) return;

    this.submitting.set(true);
    this.errorMessage.set(null);
    this.noticeMessage.set(null);
    try {
      await this.plane.command(this.roomId(), 'link', { code: cleaned });
      this.code.set('');
      const h = this.text().history;
      const msg = this.canSelfApprove() ? h.approvedNotice : h.confirmedNotice;
      this.noticeMessage.set(msg);
      this.approved.emit(msg);
    } catch (err) {
      const msg = this.errorCopy.messageFor(err);
      this.errorMessage.set(msg);
      this.failed.emit(msg);
    } finally {
      this.submitting.set(false);
    }
  }
}
