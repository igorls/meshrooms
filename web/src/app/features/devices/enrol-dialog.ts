import { Component, OnInit, computed, effect, inject, signal } from '@angular/core';
import { errorCodeOf } from '@domain/browser/errors';
import type { MachineRecord } from '../../state/devices/control-storage';
import { DevicesStore } from '../../state/devices/devices-store';
import { Button } from '../../ui/button/button';
import { CopyField } from '../../ui/copy-field/copy-field';
import { Countdown } from '../../ui/countdown/countdown';
import { DIALOG_DATA, DIALOG_REF, type DialogRef } from '../../ui/dialog/dialog.model';
import { Field } from '../../ui/field/field';
import { Icon } from '../../ui/icon/icon';
import { InlineConfirm } from '../../ui/inline-confirm/inline-confirm';
import { Notice } from '../../ui/notice/notice';
import { WordGrid } from '../../ui/word-grid/word-grid';
import { DevicesCopy } from './devices-copy';
import type { EnrolDialogData } from './devices.model';

@Component({
  selector: 'mr-enrol-dialog',
  imports: [
    Button,
    CopyField,
    Countdown,
    Field,
    Icon,
    InlineConfirm,
    Notice,
    WordGrid,
  ],
  providers: [DevicesCopy],
  templateUrl: './enrol-dialog.html',
  styleUrl: './enrol-dialog.css',
})
export class EnrolDialog implements OnInit {
  private readonly store = inject(DevicesStore);
  private readonly devicesCopy = inject(DevicesCopy);
  private readonly ref = inject<DialogRef<MachineRecord | undefined>>(DIALOG_REF);
  private readonly data = inject<EnrolDialogData | undefined>(DIALOG_DATA, { optional: true });

  protected readonly t = this.devicesCopy.text;
  protected readonly common = this.devicesCopy.common;
  protected readonly enrolment = this.store.enrolment;
  protected readonly machines = this.store.machines;
  protected readonly offers = this.store.offers;
  protected readonly hellos = this.store.hellos;
  protected readonly busy = this.store.busy;
  protected readonly supported = this.store.supported;

  protected readonly browserName = signal(this.data?.defaultBrowserName ?? '');
  protected readonly revokingDeviceId = signal<string | null>(null);
  protected readonly newlyEnrolled = signal<MachineRecord | null>(null);
  protected readonly enrolFailed = signal<boolean>(false);

  private readonly seenDevicesOnOpen = new Set<string>(this.store.machines().map(m => m.device));

  protected readonly origin = this.store.serviceOrigin;

  /** What the person typed from the Meshrooms app on the other computer. */
  protected readonly code = signal('');

  /** The five words for the app: none until the code it shows is typed here. */
  protected readonly words = computed<readonly string[]>(() => {
    const words = this.enrolment() ? this.store.words() : null;
    return words ? words.split(/\s+/).filter(Boolean) : [];
  });

  protected readonly offersLabel = computed(() =>
    this.devicesCopy.plural(this.t().enrol.offersSeen, this.offers().length)
  );

  protected readonly errorText = computed(() => {
    const err = this.store.error();
    if (!err && !this.enrolFailed()) return null;
    const code = errorCodeOf(err);
    return this.devicesCopy.errorMessage(code, this.t().enrol.errorNotice);
  });

  protected readonly enrolledBannerText = computed(() => {
    const machine = this.newlyEnrolled();
    if (!machine) return '';
    return this.devicesCopy.format(this.t().enrol.enrolledNotice, {
      name: machine.name || machine.device.slice(0, 8),
      platform: machine.platform || '-',
    });
  });

  constructor() {
    effect(() => {
      const list = this.machines();
      const added = list.find(m => !this.seenDevicesOnOpen.has(m.device));
      if (added) {
        this.seenDevicesOnOpen.add(added.device);
        this.newlyEnrolled.set(added);
        this.enrolFailed.set(false);
      }
    });
  }

  ngOnInit(): void {
    if (!this.browserName()) {
      const placeholder = this.t().enrol.browserNamePlaceholder;
      if (typeof placeholder === 'string' && placeholder) {
        this.browserName.set(placeholder);
      }
    }
    if (this.supported() && !this.enrolment() && !this.newlyEnrolled()) {
      void this.generateLink();
    }
  }

  protected onBrowserNameInput(event: Event): void {
    const el = event.target as HTMLInputElement;
    this.browserName.set(el.value);
  }

  protected onCodeInput(event: Event): void {
    this.code.set((event.target as HTMLInputElement).value);
    // Words for the code as it was must not stay up: the person could type them into the app.
    this.store.codeChanged();
  }

  protected async showWords(event: Event): Promise<void> {
    event.preventDefault();
    if (this.code().trim()) await this.store.showWords(this.code());
  }

  protected async generateLink(): Promise<void> {
    this.code.set('');
    this.enrolFailed.set(false);
    this.newlyEnrolled.set(null);
    const placeholder = this.t().enrol.browserNamePlaceholder;
    const fallback = typeof placeholder === 'string' ? placeholder : '';
    const name = this.browserName().trim() || fallback;
    const created = await this.store.startEnrolment(this.origin(), name);
    if (!created) {
      this.enrolFailed.set(true);
    }
  }

  protected cancelActiveEnrolment(): void {
    this.store.cancelEnrolment();
    this.code.set('');
    this.enrolFailed.set(false);
  }

  protected async checkMachineStatus(deviceId: string): Promise<void> {
    await this.store.fetchHello(deviceId).catch(() => undefined);
  }

  protected requestRevoke(deviceId: string): void {
    this.revokingDeviceId.set(deviceId);
  }

  protected cancelRevoke(): void {
    this.revokingDeviceId.set(null);
  }

  protected async confirmRevoke(deviceId: string): Promise<void> {
    await this.store.removeMachine(deviceId);
    this.revokingDeviceId.set(null);
  }

  protected revokePrompt(name: string): string {
    return this.devicesCopy.format(this.t().enrol.revokeInlineMessage, { name });
  }

  protected close(): void {
    this.ref.close(this.newlyEnrolled() ?? undefined);
  }
}
