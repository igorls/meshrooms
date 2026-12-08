import { DOCUMENT } from '@angular/common';
import { Component, ElementRef, Injector, afterNextRender, computed, inject, signal, viewChild } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { deviceLabel } from '@domain/browser/phone-pairing';
import { DATA_PLANE } from '../../data-plane/data-plane';
import { Copy } from '../../platform/i18n/copy';
import { ErrorCopy } from '../../platform/i18n/error-copy';
import { mediaMatches } from '../../platform/media-query';
import { PrefsStore } from '../../state/prefs/prefs-store';
import { RoomCommands } from '../../state/rooms/room-commands';
import { RoomsStore } from '../../state/rooms/rooms-store';
import { Button } from '../../ui/button/button';
import { EmptyMushrooms } from '../../ui/empty-mushrooms/empty-mushrooms';
import { Icon } from '../../ui/icon/icon';
import { IdFactory } from '../../ui/id-factory';
import {
  PENDING_CREATE_PREF,
  createRoom,
  isInviteError,
  isPendingCreate,
  type PendingCreate,
} from '../create-room/create-operation';
import { roomTone } from '../shell/shell';
import { fungusPersonName, fungusRoomName } from './fungi-names';

/** The room page shows its welcome banner to whoever made the room this way, until they close it. */
export function welcomePref(roomId: string): string {
  return `room-welcome:${roomId}`;
}

type Phase = 'making' | 'invite' | 'failed';

/**
 * "Get a room", from the site: the room is made at once, with a name picked for it and, when this browser has none
 * yet, one for the person. The only question is the beta invite code, and only when the room service wants one. Behind
 * the question the room is already drawn, so the page reads as the room that is about to open.
 */
@Component({
  selector: 'mr-get-room',
  imports: [Button, EmptyMushrooms, Icon, RouterLink],
  templateUrl: './get-room.html',
  styleUrl: './get-room.css',
})
export class GetRoom {
  private readonly doc = inject(DOCUMENT);
  private readonly plane = inject(DATA_PLANE);
  private readonly commands = inject(RoomCommands);
  private readonly rooms = inject(RoomsStore);
  private readonly prefs = inject(PrefsStore);
  private readonly router = inject(Router);
  private readonly copy = inject(Copy);
  private readonly errorCopy = inject(ErrorCopy);
  private readonly injector = inject(Injector);

  protected readonly text = this.copy.select('home');
  protected readonly common = this.copy.select('common');

  private readonly ids = inject(IdFactory);
  protected readonly titleId = this.ids.next('mr-get-room-title');
  protected readonly inviteId = `${this.titleId}-invite`;
  protected readonly hintId = `${this.titleId}-hint`;
  protected readonly errorId = `${this.titleId}-error`;

  protected readonly phase = signal<Phase>('making');
  protected readonly busy = signal(false);
  protected readonly invite = signal('');
  protected readonly error = signal<string | null>(null);
  private readonly inviteField = viewChild<ElementRef<HTMLInputElement>>('inviteField');

  private readonly operation = signal<PendingCreate>(this.firstOperation());
  protected readonly roomTitle = computed(() => this.operation().title);
  protected readonly personName = computed(() => this.operation().name);
  protected readonly tone = computed(() => roomTone(this.operation().id));

  protected readonly heading = computed(() => {
    const t = this.text().getRoom;
    const params = { room: this.roomTitle() };
    if (this.phase() === 'invite') return this.copy.format(t.unlockTitle, params);
    if (this.phase() === 'failed') return t.failedTitle;
    return this.copy.format(t.making, params);
  });

  protected readonly namesLine = computed(() =>
    this.copy.format(this.text().getRoom.names, { person: this.personName(), room: this.roomTitle() })
  );

  constructor() {
    afterNextRender(() => {
      void this.start();
    });
  }

  /** A room this browser already started making is the one it finishes; otherwise new names are picked. */
  private firstOperation(): PendingCreate {
    const pending = this.prefs.readLocalPref(PENDING_CREATE_PREF);
    if (isPendingCreate(pending)) return pending;
    const lang = this.copy.lang();
    const stored = this.prefs.readLocalPref('display-name');
    const known = (typeof stored === 'string' && stored.trim()) || this.rooms.name().trim();
    return {
      id: crypto.randomUUID(),
      name: known || fungusPersonName(lang),
      title: fungusRoomName(lang),
    };
  }

  private async start(): Promise<void> {
    const health = this.rooms.health() ?? (await this.rooms.refreshHealth().catch(() => null));
    if (health?.inviteRequired === true) {
      this.askForInvite();
      return;
    }
    await this.make();
  }

  /** Another name for the room, before it is made. */
  protected reroll(): void {
    if (this.busy()) return;
    const current = this.operation();
    this.operation.set({ ...current, title: fungusRoomName(this.copy.lang(), Math.random, current.title) });
  }

  protected onInput(event: Event): void {
    this.invite.set((event.target as HTMLInputElement).value);
    if (this.error()) this.error.set(null);
  }

  protected async submit(event: Event): Promise<void> {
    event.preventDefault();
    if (this.busy()) return;
    const code = this.invite().trim();
    if (!code) {
      this.error.set(this.text().inviteCodeRequired);
      this.focusInvite();
      return;
    }
    await this.make(code);
  }

  protected async retry(): Promise<void> {
    this.error.set(null);
    await this.make(this.invite().trim() || undefined);
  }

  private async make(invite?: string): Promise<void> {
    const operation = this.operation();
    this.busy.set(true);
    this.error.set(null);
    if (this.phase() === 'failed') this.phase.set('making');
    this.prefs.writeLocalPref(PENDING_CREATE_PREF, operation);
    this.prefs.writeLocalPref('display-name', operation.name);

    const view = this.doc.defaultView;
    const label = deviceLabel(view?.navigator.userAgent ?? '', view?.navigator.maxTouchPoints ?? 0);
    try {
      await createRoom(this.plane, this.commands, operation, { label, invite });
    } catch (err) {
      this.busy.set(false);
      if (isInviteError(err)) {
        // Without a code, the room service just asked for one: that is the question, not an error.
        this.askForInvite(invite ? this.errorCopy.messageFor(err) : null);
      } else {
        this.error.set(this.errorCopy.messageFor(err));
        this.phase.set('failed');
      }
      return;
    }

    this.prefs.writeLocalPref(PENDING_CREATE_PREF, null);
    this.prefs.writeLocalPref(welcomePref(operation.id), true);
    this.rooms.setDisplayName(operation.name);
    await this.router.navigate(['/r', operation.id], { replaceUrl: true });
  }

  private askForInvite(error: string | null = null): void {
    this.phase.set('invite');
    this.error.set(error);
    this.focusInvite();
  }

  private focusInvite(): void {
    // On a phone the keyboard would cover the room the code opens: the field waits to be tapped.
    if (!mediaMatches(this.doc.defaultView, '(pointer: fine)')) return;
    afterNextRender(
      () => {
        const field = this.inviteField()?.nativeElement;
        field?.focus({ preventScroll: true });
        field?.select();
      },
      { injector: this.injector }
    );
  }
}
