import { DOCUMENT } from '@angular/common';
import { Component, computed, effect, inject, input, output, signal } from '@angular/core';
import { FormField, form, validate } from '@angular/forms/signals';
import { Router } from '@angular/router';
import { deviceLabel } from '@domain/browser/phone-pairing';
import { INVITE_ERRORS, PUBLIC_ROOM_SERVICES } from '@domain/browser/protocol';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { Copy } from '../../platform/i18n/copy';
import { ErrorCopy } from '../../platform/i18n/error-copy';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { RoomCommands } from '../../state/rooms/room-commands';
import { Button } from '../../ui/button/button';
import { Field } from '../../ui/field/field';
import { RichSlot } from '../../ui/rich-text/rich-slot';
import { RichText } from '../../ui/rich-text/rich-text';

interface PendingCreate {
  readonly id: string;
  readonly name: string;
  readonly title: string;
}

function isPendingCreate(value: unknown): value is PendingCreate {
  if (!value || typeof value !== 'object') return false;
  return (
    'id' in value &&
    'name' in value &&
    'title' in value &&
    typeof value.id === 'string' &&
    typeof value.name === 'string' &&
    typeof value.title === 'string'
  );
}

@Component({
  selector: 'mr-create-room',
  imports: [FormField, Button, Field, RichText, RichSlot],
  templateUrl: './create-room.html',
  styleUrl: './create-room.css',
  host: {
    '[class.is-dialog]': 'surface() === "dialog"',
  },
})
export class CreateRoom {
  private readonly doc = inject(DOCUMENT);
  private readonly plane = inject(DATA_PLANE);
  private readonly commands = inject(RoomCommands);
  private readonly prefs = inject(PrefsStore);
  private readonly router = inject(Router);
  private readonly copy = inject(Copy);
  private readonly errorCopy = inject(ErrorCopy);

  protected readonly text = this.copy.select('home');
  protected readonly common = this.copy.select('common');

  /** Where the form stands: on the page, or in a dialog, where its actions close it and Cancel joins them. */
  readonly surface = input<'page' | 'dialog'>('page');
  readonly initialName = input<string>('');
  readonly inviteRequired = input<boolean>(false);
  readonly isLocal = input<boolean>(false);
  readonly roomService = input<string | undefined>(undefined);

  readonly inviteNeeded = output();
  readonly created = output<string>();
  readonly cancelled = output();
  /** The room name as it is typed. */
  readonly titleDraft = output<string>();

  protected readonly busy = signal(false);
  protected readonly submitError = signal<string | null>(null);

  protected readonly model = signal({
    name: '',
    title: '',
    invite: '',
  });

  protected readonly createForm = form(this.model, path => {
    validate(path.name, ({ value }) => {
      const trimmed = value().trim();
      if (!trimmed) {
        return { kind: 'required', message: this.text().yourNameRequired };
      }
      if (trimmed.length > 80) {
        return { kind: 'maxLength', message: this.text().yourNameMaxLength };
      }
      return undefined;
    });
    validate(path.title, ({ value }) => {
      const trimmed = value().trim();
      if (!trimmed) {
        return { kind: 'required', message: this.text().roomNameRequired };
      }
      if (trimmed.length > 80) {
        return { kind: 'maxLength', message: this.text().roomNameMaxLength };
      }
      return undefined;
    });
    validate(path.invite, ({ value }) => {
      if (!this.inviteRequired()) return undefined;
      if (!value().trim()) {
        return { kind: 'required', message: this.text().inviteCodeRequired };
      }
      return undefined;
    });
  });

  protected readonly showLocalServiceNote = computed(() => {
    const service = this.roomService();
    return (
      this.isLocal() &&
      Boolean(service) &&
      !PUBLIC_ROOM_SERVICES.some(entry => entry === service)
    );
  });

  private seededPending = false;

  constructor() {
    effect(() => {
      this.titleDraft.emit(this.model().title);
    });

    const pending = this.prefs.readLocalPref('pending-create');
    if (isPendingCreate(pending)) {
      this.seededPending = true;
      this.model.set({
        name: pending.name,
        title: pending.title,
        invite: '',
      });
    }

    effect(() => {
      const initial = this.initialName();
      if (!this.seededPending && initial && !this.model().name && !this.createForm.name().dirty()) {
        this.model.update(current => ({ ...current, name: initial }));
      }
    });
  }

  /** Cancel is not leaving a field: pressing it must not turn an empty field into an error on the way out. */
  protected keepFocus(event: Event): void {
    event.preventDefault();
  }

  protected async onSubmit(event: Event): Promise<void> {
    event.preventDefault();
    if (this.busy()) return;

    this.createForm.name().markAsTouched();
    this.createForm.title().markAsTouched();
    this.createForm.invite().markAsTouched();

    if (
      this.createForm.name().invalid() ||
      this.createForm.title().invalid() ||
      this.createForm.invite().invalid()
    ) {
      return;
    }

    const raw = this.model();
    const name = raw.name.trim();
    const title = raw.title.trim();
    const invite = raw.invite.trim();

    this.busy.set(true);
    this.submitError.set(null);

    const previous = this.prefs.readLocalPref('pending-create');
    const operation: PendingCreate =
      isPendingCreate(previous) && previous.name === name && previous.title === title
        ? previous
        : { id: crypto.randomUUID(), name, title };

    this.prefs.writeLocalPref('pending-create', operation);
    this.prefs.writeLocalPref('display-name', name);

    const label = deviceLabel(
      this.doc.defaultView?.navigator.userAgent ?? '',
      this.doc.defaultView?.navigator.maxTouchPoints ?? 0
    );

    try {
      try {
        await this.commands.run(operation.id, 'create', {
          name,
          title,
          label,
          ...(invite ? { invite } : {}),
        });
      } catch (err) {
        const recovered = await this.plane
          .command(operation.id, 'status', { session: crypto.randomUUID() })
          .catch(() => null);
        if (!recovered?.memberId) {
          const rawCode =
            err && typeof err === 'object' && 'code' in err
              ? (err as { code?: unknown }).code
              : undefined;
          const code = typeof rawCode === 'string' ? rawCode : '';
          if ((INVITE_ERRORS as readonly string[]).includes(code)) {
            this.inviteNeeded.emit();
          }
          throw err;
        }
      }

      this.prefs.writeLocalPref('pending-create', null);
      this.created.emit(operation.id);
      await this.router.navigate(['/r', operation.id]);
    } catch (err) {
      this.submitError.set(this.errorCopy.messageFor(err));
    } finally {
      this.busy.set(false);
    }
  }
}
