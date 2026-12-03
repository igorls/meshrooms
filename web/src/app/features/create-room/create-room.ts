import { DOCUMENT } from '@angular/common';
import {
  Component,
  ElementRef,
  Injector,
  afterNextRender,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { FormField, form, validate } from '@angular/forms/signals';
import { Router } from '@angular/router';
import { deviceLabel } from '@domain/browser/phone-pairing';
import { INVITE_ERRORS, PUBLIC_ROOM_SERVICES } from '@domain/browser/protocol';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { Copy } from '../../platform/i18n/copy';
import { ErrorCopy } from '../../platform/i18n/error-copy';
import { AccountSignInStore } from '../../state/prefs/account-sign-in-store';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { RoomCommands } from '../../state/rooms/room-commands';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { Button } from '../../ui/button/button';
import { Field } from '../../ui/field/field';
import { Icon } from '../../ui/icon/icon';
import { IdFactory } from '../../ui/id-factory';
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

/** One question of the first-run flow. */
export type StepId = 'name' | 'title' | 'invite';

@Component({
  selector: 'mr-create-room',
  imports: [FormField, Button, Field, Icon, RichText, RichSlot],
  templateUrl: './create-room.html',
  styleUrl: './create-room.css',
  host: {
    '[class.is-dialog]': 'surface() === "dialog"',
    '[class.is-steps]': 'stepped()',
  },
})
export class CreateRoom {
  private readonly doc = inject(DOCUMENT);
  private readonly plane = inject(DATA_PLANE);
  private readonly commands = inject(RoomCommands);
  private readonly rooms = inject(RoomsStore);
  private readonly prefs = inject(PrefsStore);
  private readonly router = inject(Router);
  private readonly copy = inject(Copy);
  private readonly errorCopy = inject(ErrorCopy);
  private readonly pendingSignIn = inject(AccountSignInStore);
  private readonly injector = inject(Injector);
  private readonly ids = inject(IdFactory);

  protected readonly text = this.copy.select('home');
  protected readonly common = this.copy.select('common');

  /**
   * How the form stands: whole on the page, whole in a dialog (its actions close it and Cancel joins them), or as steps
   * before there is a room, one question at a time. The rooms page draws the row of steps itself, in its masthead.
   */
  readonly surface = input<'page' | 'dialog' | 'steps'>('page');
  readonly initialName = input<string>('');
  readonly inviteRequired = input<boolean>(false);
  readonly isLocal = input<boolean>(false);
  readonly roomService = input<string | undefined>(undefined);
  /** The room service takes a BentoKit sign-in in place of an invite code, for someone who had access before. */
  readonly accountSignIn = input<boolean>(false);

  readonly inviteNeeded = output();
  readonly created = output<string>();
  readonly cancelled = output();
  /** The room name as it is typed. */
  readonly titleDraft = output<string>();

  readonly busy = signal(false);
  protected readonly submitError = signal<string | null>(null);
  protected readonly signingIn = signal(false);
  /** The room service turned the invite code down; cleared when the person tries again. */
  readonly inviteRefused = signal(false);
  /** The id the room will have, known before it exists, so the map can give its seat the colour the room keeps. */
  readonly draftId = signal<string>(crypto.randomUUID());

  protected readonly stepped = computed(() => this.surface() === 'steps');
  /** The questions, in order. The invite is asked last, and only where the room service asks for one. */
  readonly steps = computed<readonly StepId[]>(() =>
    this.inviteRequired() ? ['name', 'title', 'invite'] : ['name', 'title']
  );
  private readonly step = signal<StepId>('name');
  /** The question whose answer was refused on the way to the next one. Leaving its field alone is not an answer. */
  private readonly refused = signal<StepId | null>(null);
  readonly current = computed<StepId>(() => (this.steps().includes(this.step()) ? this.step() : 'title'));
  readonly stepIndex = computed(() => this.steps().indexOf(this.current()));
  protected readonly lastStep = computed(() => this.stepIndex() === this.steps().length - 1);

  private readonly stepInput = viewChild<ElementRef<HTMLInputElement>>('stepInput');
  protected readonly inputId = this.ids.next('mr-create-step');
  protected readonly hintId = `${this.inputId}-hint`;
  protected readonly errorId = `${this.inputId}-error`;

  protected readonly model = signal({
    name: '',
    title: '',
    invite: '',
  });

  /** The person's name as it is typed. */
  readonly nameDraft = computed(() => this.model().name);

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

  /** The question on screen: what it asks, and the line under its field. */
  protected readonly question = computed(() => {
    const t = this.text();
    switch (this.current()) {
      case 'name':
        return { ask: t.stepNameAsk, hint: t.stepNameHint };
      case 'title':
        return { ask: t.stepRoomAsk, hint: t.stepRoomHint };
      case 'invite':
        return { ask: t.stepInviteAsk, hint: t.stepInviteHint };
    }
  });

  /** What is wrong with the answer on screen, once the person has tried to move on from it. */
  protected readonly stepErrors = computed<readonly string[]>(() => {
    const state = this.createForm[this.current()]();
    if (!state.invalid() || this.refused() !== this.current()) return [];
    return state
      .errors()
      .map(err => err.message)
      .filter((msg): msg is string => typeof msg === 'string' && msg.length > 0);
  });

  protected readonly describedBy = computed(() => (this.stepErrors().length > 0 ? `${this.errorId} ${this.hintId}` : this.hintId));

  private seededPending = false;
  private askInvite = false;

  constructor() {
    effect(() => {
      this.titleDraft.emit(this.model().title);
    });

    const pending = this.prefs.readLocalPref('pending-create');
    if (isPendingCreate(pending)) {
      this.seededPending = true;
      this.draftId.set(pending.id);
      this.model.set({
        name: pending.name,
        title: pending.title,
        invite: '',
      });
      if (pending.name.trim()) this.step.set('title');
    }

    effect(() => {
      const initial = this.initialName();
      if (!this.seededPending && initial && !this.model().name && !this.createForm.name().dirty()) {
        this.model.update(current => ({ ...current, name: initial }));
        // A name already known is not asked for again; its step stays in the row, to go back to.
        if (this.step() === 'name') this.step.set('title');
      }
    });

    // On a computer the caret waits in the question's field. A phone would raise its keyboard over the page.
    afterNextRender(() => {
      if (this.stepped() && this.doc.defaultView?.matchMedia('(pointer: fine)').matches) this.focusStep();
    });
  }

  stepLabel(id: StepId): string {
    const t = this.text();
    return id === 'name' ? t.stepNameLabel : id === 'title' ? t.stepRoomLabel : t.stepInviteLabel;
  }

  /** Shows a question and puts the caret in its field. Answers already given are kept. */
  go(id: StepId): void {
    if (this.busy()) return;
    this.refused.set(null);
    this.step.set(id);
    afterNextRender(
      () => {
        this.focusStep();
      },
      { injector: this.injector }
    );
  }

  protected back(): void {
    const index = this.stepIndex();
    if (index > 0) this.go(this.steps()[index - 1]);
  }

  private focusStep(): void {
    const field = this.stepInput()?.nativeElement;
    if (!field) return;
    field.focus({ preventScroll: true });
    field.select();
  }

  /** Signing in with the BentoKit Account, for someone whose access is with their account and not with this browser. */
  protected async signIn(): Promise<void> {
    const account = this.plane.account;
    if (!account || this.signingIn() || this.busy()) return;
    this.signingIn.set(true);
    this.submitError.set(null);
    try {
      const url = await account.login();
      const state = new URL(url).searchParams.get('state');
      if (state) this.pendingSignIn.remember(state);
      this.doc.defaultView?.location.assign(url);
    } catch (err) {
      this.submitError.set(this.errorCopy.messageFor(err));
      this.signingIn.set(false);
    }
  }

  /** Cancel is not leaving a field: pressing it must not turn an empty field into an error on the way out. */
  protected keepFocus(event: Event): void {
    event.preventDefault();
  }

  protected async onSubmit(event: Event): Promise<void> {
    event.preventDefault();
    if (this.busy()) return;

    // One question at a time: Enter or Continue checks the answer on screen and moves to the next.
    if (this.stepped() && !this.lastStep()) {
      if (this.createForm[this.current()]().invalid()) {
        this.refused.set(this.current());
        return;
      }
      this.go(this.steps()[this.stepIndex() + 1]);
      return;
    }

    this.createForm.name().markAsTouched();
    this.createForm.title().markAsTouched();
    this.createForm.invite().markAsTouched();

    if (
      this.createForm.name().invalid() ||
      this.createForm.title().invalid() ||
      this.createForm.invite().invalid()
    ) {
      // An earlier answer no longer holds (the stored name, say): go back to the first one that doesn't.
      if (this.stepped()) {
        const wrong = this.steps().find(id => this.createForm[id]().invalid());
        if (wrong && wrong !== this.current()) this.go(wrong);
        if (wrong) this.refused.set(wrong);
      }
      return;
    }

    const raw = this.model();
    const name = raw.name.trim();
    const title = raw.title.trim();
    const invite = raw.invite.trim();

    this.busy.set(true);
    this.submitError.set(null);
    this.inviteRefused.set(false);
    // The first room is a room of one: once inside, the way to bring someone in opens by itself, this once.
    const first = this.rooms.recent().length === 0;

    const previous = this.prefs.readLocalPref('pending-create');
    const operation: PendingCreate =
      isPendingCreate(previous) && previous.name === name && previous.title === title
        ? previous
        : {
            // An attempt with other answers already used the drafted id: this one gets its own.
            id: isPendingCreate(previous) && previous.id === this.draftId() ? crypto.randomUUID() : this.draftId(),
            name,
            title,
          };
    this.draftId.set(operation.id);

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
            this.inviteRefused.set(Boolean(invite));
            if (this.stepped()) this.askInvite = true;
          }
          throw err;
        }
      }

      this.prefs.writeLocalPref('pending-create', null);
      if (first) this.rooms.requestOpen({ roomId: operation.id, kind: 'invite' });
      this.created.emit(operation.id);
      await this.router.navigate(['/r', operation.id]);
    } catch (err) {
      this.submitError.set(this.errorCopy.messageFor(err));
    } finally {
      this.busy.set(false);
      // The room service turned out to want an invite: that is the question now.
      if (this.askInvite) {
        this.askInvite = false;
        this.go('invite');
      }
    }
  }
}
