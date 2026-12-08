import { Component, ElementRef, Injector, afterNextRender, computed, inject, input, linkedSignal, output, signal, viewChild } from '@angular/core';
import { Copy } from '../../../platform/i18n/copy';
import { ErrorCopy } from '../../../platform/i18n/error-copy';
import { PrefsStore } from '../../../state/prefs/prefs-store';
import { RoomCommands } from '../../../state/rooms/room-commands';
import { RoomsStore } from '../../../state/rooms/rooms-store';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { IdFactory } from '../../../ui/id-factory';
import { Tooltip } from '../../../ui/tooltip/tooltip';
import { welcomePref } from '../../get-room/get-room';

type Editing = 'room' | 'you' | null;

const MAX_NAME = 80;

/**
 * The room made from the site's "Get a room" opens with names picked for it. This band, at the top of the room, says
 * so and lets the person change the room's name and their own in place, or invite people, until they close it.
 */
@Component({
  selector: 'mr-welcome-banner',
  imports: [Button, Icon, Tooltip],
  templateUrl: './welcome-banner.html',
  styleUrl: './welcome-banner.css',
})
export class WelcomeBanner {
  private readonly copy = inject(Copy);
  private readonly errorCopy = inject(ErrorCopy);
  private readonly prefs = inject(PrefsStore);
  private readonly commands = inject(RoomCommands);
  private readonly rooms = inject(RoomsStore);
  private readonly injector = inject(Injector);

  protected readonly text = this.copy.select('room');
  protected readonly common = this.copy.select('common');

  readonly roomId = input.required<string>();
  readonly isHost = input<boolean>(false);
  readonly admitted = input<boolean>(false);
  readonly title = input<string>('');
  readonly selfId = input<string | undefined>(undefined);
  readonly selfName = input<string>('');

  readonly invite = output();

  private readonly ids = inject(IdFactory);
  protected readonly headingId = this.ids.next('mr-welcome');
  protected readonly errorId = `${this.headingId}-error`;

  private readonly wanted = linkedSignal({
    source: this.roomId,
    computation: id => this.prefs.readLocalPref(welcomePref(id)) === true,
  });

  protected readonly shown = computed(() => this.wanted() && this.admitted() && this.isHost());

  protected readonly editing = signal<Editing>(null);
  protected readonly draft = signal('');
  protected readonly saving = signal(false);
  protected readonly error = signal<string | null>(null);
  private readonly field = viewChild<ElementRef<HTMLInputElement>>('field');

  protected edit(which: Exclude<Editing, null>): void {
    if (this.saving()) return;
    this.error.set(null);
    this.draft.set(which === 'room' ? this.title() : this.selfName());
    this.editing.set(which);
    afterNextRender(
      () => {
        const el = this.field()?.nativeElement;
        el?.focus();
        el?.select();
      },
      { injector: this.injector }
    );
  }

  protected onInput(event: Event): void {
    this.draft.set((event.target as HTMLInputElement).value);
    if (this.error()) this.error.set(null);
  }

  protected onKey(event: KeyboardEvent): void {
    if (event.key === 'Escape') {
      event.preventDefault();
      this.cancel();
    }
  }

  protected cancel(): void {
    if (this.saving()) return;
    this.editing.set(null);
    this.error.set(null);
  }

  protected async save(event: Event): Promise<void> {
    event.preventDefault();
    const which = this.editing();
    if (!which || this.saving()) return;
    const name = this.draft().trim().slice(0, MAX_NAME);
    const current = which === 'room' ? this.title() : this.selfName();
    if (!name || name === current) {
      this.editing.set(null);
      return;
    }
    this.saving.set(true);
    this.error.set(null);
    try {
      if (which === 'room') {
        await this.commands.updateSettings(this.roomId(), { title: name });
      } else {
        const selfId = this.selfId();
        if (!selfId) return;
        await this.commands.renameMember(this.roomId(), selfId, name);
        // New rooms take the name this browser knows the person by.
        this.prefs.writeLocalPref('display-name', name);
        this.rooms.setDisplayName(name);
      }
      this.editing.set(null);
    } catch (err) {
      this.error.set(this.errorCopy.messageFor(err));
    } finally {
      this.saving.set(false);
    }
  }

  protected dismiss(): void {
    this.wanted.set(false);
    this.prefs.writeLocalPref(welcomePref(this.roomId()), null);
  }
}
