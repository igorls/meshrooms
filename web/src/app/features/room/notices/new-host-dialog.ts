import { Component, computed, inject, signal, type Signal } from '@angular/core';
import type { TakeNewHostError } from '@domain/browser/protocol';
import { DATA_PLANE } from '../../../data-plane/data-plane';
import { Copy } from '../../../platform/i18n/copy';
import { Button } from '../../../ui/button/button';
import { DIALOG_DATA, DIALOG_REF, type DialogRef } from '../../../ui/dialog/dialog.model';
import { Field } from '../../../ui/field/field';
import { Icon } from '../../../ui/icon/icon';
import { Notice } from '../../../ui/notice/notice';

export interface NewHostDialogData {
  readonly roomId: string;
  /** The host this device holds the room under: the only fingerprint the dialog shows. */
  readonly anchored: string;
  /** A room link opened in this page load can be used to take the new host; it follows the room while the dialog is open. */
  readonly hasFreshHostLink: Signal<boolean>;
}

/** A host's fingerprint as the host reads it out: 32 to 64 hex characters, spaces, colons and dashes ignored. */
export function normalizeHostFingerprint(typed: string): string | undefined {
  const value = typed.replace(/[\s:-]/g, '').toLowerCase();
  return /^[0-9a-f]{32,64}$/.test(value) ? value : undefined;
}

/** The first 32 hex characters of a device id, in groups of four, as the trust notice shows it. */
export function hostFingerprintLine(id: string): string {
  return (id.slice(0, 32).match(/.{1,4}/g) ?? []).join(' ');
}

type Problem = TakeNewHostError | 'invalid' | 'same-host';

/**
 * The person vouches for a new host of a room this device holds on a change of host (issue #424): they type the new
 * host's fingerprint as the host read it out to them outside the room, and the room link they opened on this device
 * must name the same host. The dialog shows only the host this device already trusts, never a value from the room
 * service or the link, so there is nothing to copy across.
 */
@Component({
  selector: 'mr-new-host-dialog',
  imports: [Button, Field, Icon, Notice],
  templateUrl: './new-host-dialog.html',
  styleUrl: './new-host-dialog.css',
})
export class NewHostDialog {
  private readonly copy = inject(Copy);
  private readonly plane = inject(DATA_PLANE);
  private readonly ref = inject<DialogRef<boolean>>(DIALOG_REF);
  protected readonly data = inject<NewHostDialogData>(DIALOG_DATA);

  protected readonly t = computed(() => this.copy.select('room')().newHost);
  protected readonly common = this.copy.select('common');
  protected readonly kept = hostFingerprintLine(this.data.anchored);

  protected readonly typed = signal('');
  protected readonly busy = signal(false);
  protected readonly problem = signal<Problem | undefined>(undefined);
  /**
   * The fingerprint field, while a room link can be used or an answer is on its way: a link that stops being usable
   * mid-request leaves the form until the answer is shown, then the dialog asks for the link again.
   */
  protected readonly asking = computed(() => this.data.hasFreshHostLink() || this.busy());

  protected readonly problemText = computed(() => {
    const problem = this.problem();
    if (!problem) return null;
    const t = this.t().problems;
    switch (problem) {
      case 'invalid': return t.invalid;
      case 'same-host': return t.sameHost;
      case 'not-held': return t.notHeld;
      case 'no-link': return t.noLink;
      case 'link-expired': return t.linkExpired;
      case 'fingerprint-mismatch': return t.mismatch;
      case 'already-used': return t.alreadyUsed;
      default: return t.failed;
    }
  });

  protected onInput(event: Event): void {
    this.typed.set((event.target as HTMLInputElement).value);
    if (this.problem() === 'invalid' || this.problem() === 'same-host') this.problem.set(undefined);
  }

  protected async confirm(): Promise<void> {
    if (this.busy()) return;
    const fingerprint = normalizeHostFingerprint(this.typed());
    if (!fingerprint) {
      this.problem.set('invalid');
      return;
    }
    // The host this device already trusts, read out again: the host did not change, and there is nothing to take.
    if (this.data.anchored.startsWith(fingerprint) || fingerprint.startsWith(this.data.anchored)) {
      this.problem.set('same-host');
      return;
    }
    // Until the answer is here, nothing but the answer closes the dialog: a failure must be read, and a success must
    // not follow what looked like a cancel.
    this.busy.set(true);
    this.ref.setDismissible?.(false);
    this.problem.set(undefined);
    try {
      const result = this.plane.takeNewHost
        ? await this.plane.takeNewHost(this.data.roomId, fingerprint)
        : { ok: false as const, code: 'failed' as const };
      if (result.ok) this.ref.close(true);
      else this.problem.set(result.code);
    } catch {
      this.problem.set('failed');
    } finally {
      this.busy.set(false);
      this.ref.setDismissible?.(true);
    }
  }

  protected close(): void {
    if (this.busy()) return;
    this.ref.close(false);
  }
}
