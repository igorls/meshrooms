import { DOCUMENT } from '@angular/common';
import { Component, computed, effect, inject, input, output, signal } from '@angular/core';
import { FormField, form, validate } from '@angular/forms/signals';
import { RouterLink } from '@angular/router';
import { joinLink } from '@domain/browser/desktop-join';
import { ENTRY_CONTEXT, linkProofOf } from '../../boot/entry-context';
import type { JoinRequest, NewcomerMode } from '@domain/browser/protocol';
import { Copy } from '../../platform/i18n/copy';
import { Button } from '../../ui/button/button';
import { Field } from '../../ui/field/field';
import { Notice } from '../../ui/notice/notice';
import { RichSlot } from '../../ui/rich-text/rich-slot';
import { RichText } from '../../ui/rich-text/rich-text';
import { LocalePicker, ThemePicker } from '../shell/shell';
import { JoinWaiting } from './join-waiting';

@Component({
  selector: 'mr-lobby',
  imports: [
    FormField,
    RouterLink,
    Button,
    Field,
    Notice,
    RichText,
    RichSlot,
    LocalePicker,
    ThemePicker,
    JoinWaiting,
  ],
  templateUrl: './lobby.html',
  styleUrl: './lobby.css',
})
export class Lobby {
  private readonly doc = inject(DOCUMENT);
  private readonly copy = inject(Copy);
  private readonly entry = inject(ENTRY_CONTEXT, { optional: true });

  protected readonly text = this.copy.select('room');
  protected readonly common = this.copy.select('common');

  readonly roomId = input.required<string>();
  readonly title = input<string>('');
  readonly hostOnline = input<boolean>(false);
  readonly hasStatus = input<boolean>(false);
  readonly request = input<JoinRequest | undefined>(undefined);
  readonly everJoined = input<boolean>(false);
  readonly newcomers = input<NewcomerMode>('after');
  readonly isLocal = input<boolean>(false);
  readonly busy = input<boolean>(false);
  readonly initialName = input<string>('');
  readonly hasRecentRooms = input<boolean>(false);
  readonly appPaired = input<boolean>(false);

  readonly askJoin = output<{ readonly kind: 'person' | 'companion'; readonly name: string }>();
  readonly cancelJoin = output<string>();

  protected readonly model = signal({ name: '' });

  protected readonly joinForm = form(this.model, path => {
    validate(path.name, ({ value }) => {
      if (!value().trim()) {
        return { kind: 'required', message: this.text().lobby.yourNameRequired };
      }
      return undefined;
    });
  });

  protected readonly pendingRequest = computed(() => {
    const req = this.request();
    return req?.state === 'pending' ? req : null;
  });

  protected readonly promptCopy = computed(() => {
    const l = this.text().lobby;
    const req = this.request();
    if (req?.state === 'expired') return l.expiredPrompt;
    if (this.everJoined()) return l.lostAccessPrompt;
    if (req?.state === 'declined') return l.declinedPrompt;
    return l.defaultPrompt;
  });

  protected readonly disclosureNote = computed(() => {
    const l = this.text().lobby;
    const devicePart = this.isLocal() ? l.localDeviceNote : l.browserDeviceNote;
    const mode = this.newcomers();
    const historyPart =
      mode === 'after' ? l.historyAfterNote : mode === 'all' ? l.historyAllNote : l.historySinceNote;
    return `${devicePart} ${historyPart}`;
  });

  protected readonly appJoinHref = computed(() => {
    const origin = this.doc.location.origin;
    // The secret and pin of the link this page was opened from go to the app too (desktop-join.ts joinLink).
    return joinLink(origin, this.roomId(), linkProofOf(this.entry, this.roomId()));
  });

  constructor() {
    effect(() => {
      const initial = this.initialName();
      if (initial && !this.model().name && !this.joinForm.name().dirty()) {
        this.model.set({ name: initial });
      }
    });
  }

  protected onAskPerson(event: Event): void {
    event.preventDefault();
    if (this.busy() || !this.hasStatus()) return;
    this.joinForm.name().markAsTouched();
    if (this.joinForm.name().invalid()) return;
    this.askJoin.emit({ kind: 'person', name: this.model().name.trim() });
  }

  protected onAskCompanion(): void {
    if (this.busy() || !this.hasStatus()) return;
    this.askJoin.emit({ kind: 'companion', name: '' });
  }

  protected onCancelPending(): void {
    const req = this.pendingRequest();
    if (!req || this.busy()) return;
    this.cancelJoin.emit(req.id);
  }
}
