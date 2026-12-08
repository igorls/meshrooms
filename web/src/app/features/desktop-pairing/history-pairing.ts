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
import { admittedListing, confirmDeviceLabel, deviceListing } from '../../state/room/device-listing';
import { RoomStore } from '../../state/room/room-store';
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
  /** The room this is shown in, open here: its trust says when the device the code linked is listed. */
  private readonly roomStore = inject(RoomStore, { optional: true });
  private readonly confirmLabel = confirmDeviceLabel();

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
  /** What the last code linked: the device, and whether the room service let it in (or it waits for the host). */
  private readonly linked = signal<{ readonly device?: string; readonly admitted: boolean } | null>(null);
  /**
   * Approved only once the room's verified roster lists the device; until then, what it waits for: the host admitting
   * its request (the room's host approves devices), the host's device signing the next list on its own, or the host's
   * "Confirm their device". Follows the room, so no reload is needed, on either path.
   */
  protected readonly noticeMessage = computed(() => {
    const done = this.linked();
    if (!done) return null;
    const t = this.text();
    const store = this.roomStore;
    const room = store ? { id: this.roomId(), trust: store.trust, devices: store.devices } : undefined;
    const listing = done.admitted ? deviceListing(room, this.roomId(), done.device) : admittedListing(room, this.roomId(), done.device);
    if (!listing) return t.history.confirmedNotice;
    return listing === 'listed' ? t.history.approvedNotice : this.copy.format(t.listing[listing], { action: this.confirmLabel() });
  });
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
    if (this.linked()) this.linked.set(null);
  }

  protected async submit(event: Event): Promise<void> {
    event.preventDefault();
    const cleaned = this.trimmedCode();
    if (cleaned.length !== 16 || this.submitting()) return;

    this.submitting.set(true);
    this.errorMessage.set(null);
    this.linked.set(null);
    try {
      const answer = await this.plane.command(this.roomId(), 'link', { code: cleaned }) as { admitted?: unknown; linked?: { id?: unknown } } | undefined;
      this.code.set('');
      const device = answer?.linked?.id;
      this.linked.set({
        ...(typeof device === 'string' ? { device } : {}),
        admitted: typeof answer?.admitted === 'boolean' ? answer.admitted : this.canSelfApprove(),
      });
      this.approved.emit(this.noticeMessage() ?? '');
    } catch (err) {
      const msg = this.errorCopy.messageFor(err);
      this.errorMessage.set(msg);
      this.failed.emit(msg);
    } finally {
      this.submitting.set(false);
    }
  }
}
