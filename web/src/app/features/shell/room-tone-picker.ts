import { Component, ElementRef, computed, inject, input, output } from '@angular/core';
import { Copy } from '../../platform/i18n/copy';
import { RoomTones } from '../../state/prefs/room-tones';
import { IdFactory } from '../../ui/id-factory';
import { RoomGlyph } from '../../ui/room-glyph/room-glyph';

/** The six caps a room can wear, as one radio group. Picking one is kept at once: there is nothing to save. */
@Component({
  selector: 'mr-room-tone-picker',
  imports: [RoomGlyph],
  templateUrl: './room-tone-picker.html',
  styleUrl: './room-tone-picker.css',
  host: {
    class: 'mr-room-tone-picker',
  },
})
export class RoomTonePicker {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly copy = inject(Copy);
  private readonly tones = inject(RoomTones);

  protected readonly text = this.copy.select('common');
  protected readonly name = inject(IdFactory).next('mr-room-tone');

  readonly roomId = input.required<string>();
  /** A color was picked (also when it is the one the room already had). */
  readonly picked = output<number>();

  protected readonly current = computed(() => this.tones.tone(this.roomId()));

  protected readonly options = computed(() => {
    const names = this.text().roomColor.names;
    // In tone order, 0 to 5.
    const labels = [names.sky, names.teal, names.violet, names.amber, names.coral, names.cobalt];
    const current = this.current();
    return this.tones.all.map(tone => ({ tone, label: labels[tone], checked: tone === current }));
  });

  protected pick(tone: number): void {
    this.tones.choose(this.roomId(), tone);
    this.picked.emit(tone);
  }

  /** Puts the keyboard on the room's current color. */
  focus(): void {
    const radios = Array.from(this.host.nativeElement.querySelectorAll('input'));
    radios.find(radio => radio.checked)?.focus({ preventScroll: true });
  }
}
