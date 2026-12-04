import { Component, input } from '@angular/core';

/** The cap is the room's sign beside its name; the tile holds its initials where there is no name to read. */
export type RoomGlyphShape = 'cap' | 'tile';

/**
 * A room's sign: one cap of the logo, in the room's tone. Where only the sign shows (the folded rail) it is a tile with
 * the room's initials instead, and the cap changes into the tile as `shape` changes.
 *
 * The cap is the logo's own (`M-29 0 C-29 -35 29 -35 29 0 …` in the wordmark), written with the same commands as the
 * tile so the browser can draw every shape between the two. `room-glyph.css` holds both paths.
 */
@Component({
  selector: 'mr-room-glyph',
  templateUrl: './room-glyph.html',
  styleUrl: './room-glyph.css',
  host: {
    class: 'mr-room-glyph',
    'aria-hidden': 'true',
    '[attr.data-tone]': 'tone()',
    '[class.is-tile]': "shape() === 'tile'",
    '[class.is-on-rail]': "ground() === 'rail'",
    '[class.is-resting]': '!lit()',
  },
})
export class RoomGlyph {
  /** The room's tone, 0 to 5. */
  readonly tone = input.required<number>();
  /** The room's initials, for the tile. A glyph that is only ever a cap needs none. */
  readonly mono = input<string>('');
  readonly shape = input<RoomGlyphShape>('cap');
  /** What it is drawn on: the navy of the rail, or a surface of the page. */
  readonly ground = input<'rail' | 'surface'>('surface');
  /** A cap at rest is drawn softer; one that is lit (the open room, a room with something new) in full colour. */
  readonly lit = input<boolean>(true);
}
