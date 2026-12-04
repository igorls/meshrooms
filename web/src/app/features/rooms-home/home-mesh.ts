import { ChangeDetectionStrategy, Component, computed, inject, input, model } from '@angular/core';
import { RouterLink } from '@angular/router';
import type { UnreadCount } from '@domain/browser/unread';
import { RoomTones } from '../../state/prefs/room-tones';
import { Icon } from '../../ui/icon/icon';
import { needsAttention, roomMonogram } from '../shell/shell';
import { MeshLink, MeshSeat } from './home-mesh-place';

export interface MeshRoomRef {
  readonly id: string;
  readonly title: string;
}

/** What the map says besides the rooms: reading them, or unable to reach them. */
export type HomeMeshState = 'idle' | 'busy' | 'lost';

/** The gate on the way to the room being created: the beta invite, asked for or turned down. */
export type HomeMeshGate = 'none' | 'shut' | 'refused';

interface Slot {
  /** Degrees from the hub, clockwise from pointing right. */
  readonly angle: number;
  /** Distance from the hub's centre, in pixels. */
  readonly reach: number;
}

interface MeshNode {
  readonly key: string;
  readonly kind: 'room' | 'more' | 'seat';
  readonly text: string;
  readonly tone: number | null;
  readonly x: number;
  readonly y: number;
  readonly angle: number;
  readonly reach: number;
  readonly order: number;
  readonly unread: boolean;
  readonly attention: boolean;
  readonly hot: boolean;
}

const HUB = { x: 44, y: 110 } as const;

/** Six places around the hub, spread so that no link runs through another place. */
const SLOTS: readonly Slot[] = [
  { angle: -38, reach: 120 },
  { angle: -17, reach: 235 },
  { angle: -3, reach: 150 },
  { angle: 9, reach: 270 },
  { angle: 24, reach: 185 },
  { angle: 40, reach: 115 },
];

/** Which places a given number of rooms takes, so that few rooms still read as a balanced figure. */
const LAYOUTS: readonly (readonly number[])[] = [
  [],
  [2],
  [1, 4],
  [0, 3, 5],
  [0, 1, 3, 5],
  [0, 1, 2, 4, 5],
  [0, 1, 2, 3, 4, 5],
];

/** Where the seat of a room being created goes: the first free place, nearest the middle first. */
const SEAT_ORDER: readonly number[] = [2, 1, 4, 3, 0, 5];

const initialOf = (name: string): string => (Array.from(name.trim())[0] ?? '').toUpperCase();

function place(slot: Slot): { x: number; y: number } {
  const rad = (slot.angle * Math.PI) / 180;
  return {
    x: Math.round(HUB.x + slot.reach * Math.cos(rad)),
    y: Math.round(HUB.y + slot.reach * Math.sin(rad)),
  };
}

/**
 * The person's rooms as a small map: they are the round seat, each room a rounded square in its rail tone, linked to them.
 * A room with unread messages sends a signal along its link, a room that needs them rings in amber, and the room under the
 * pointer in the list lights up. While a room is being created its seat waits, dashed, and takes the letters of the name
 * as they are typed and the colour the room will keep; a gate stands on its link while the invite is asked for, and the
 * link goes solid and carries a signal while the room is made. A room's seat opens the room on a click. The list below says every fact in words and holds the same
 * links for the keyboard and for assistive tech, so the map is hidden from both.
 */
@Component({
  selector: 'mr-home-mesh',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [RouterLink, Icon, MeshLink, MeshSeat],
  templateUrl: './home-mesh.html',
  styleUrl: './home-mesh.css',
  host: {
    'aria-hidden': 'true',
    '[attr.data-state]': 'state()',
    '[attr.data-hot]': "hot() ? '' : null",
  },
})
export class HomeMesh {
  private readonly tones = inject(RoomTones);

  readonly rooms = input<readonly MeshRoomRef[]>([]);
  readonly counts = input<Readonly<Record<string, UnreadCount>>>({});
  readonly you = input<string>('');
  /** The room under the pointer or the keyboard focus, here or in the list. */
  readonly hot = model<string | null>(null);
  /** Whether a room is being created: its seat is drawn while there is a free place for it. */
  readonly seat = input<boolean>(false);
  readonly seatTitle = input<string>('');
  /** The rail tone the room will keep, which its seat takes once it has a name. */
  readonly seatTone = input<number | null>(null);
  readonly gate = input<HomeMeshGate>('none');
  /** The room is being made: its link goes solid and carries a signal out to the seat. */
  readonly creating = input<boolean>(false);
  readonly state = input<HomeMeshState>('idle');

  protected readonly hub = HUB;
  protected readonly youInitial = computed(() => initialOf(this.you()));

  protected readonly nodes = computed<readonly MeshNode[]>(() => {
    const counts = this.counts();
    const countOf = (id: string): UnreadCount | undefined => (Object.hasOwn(counts, id) ? counts[id] : undefined);
    const hot = this.hot();
    const all = this.rooms();
    const sorted = [
      ...all.filter(r => needsAttention(countOf(r.id))),
      ...all.filter(r => !needsAttention(countOf(r.id))),
    ];
    const overflow = sorted.length > SLOTS.length;
    const shown = overflow ? sorted.slice(0, SLOTS.length - 1) : sorted;
    const places = LAYOUTS[overflow ? SLOTS.length : shown.length];

    const nodes: MeshNode[] = shown.map((room, index) => {
      const slot = SLOTS[places[index]];
      const count = countOf(room.id);
      return {
        key: room.id,
        kind: 'room',
        text: roomMonogram(room.title),
        tone: this.tones.tone(room.id),
        ...place(slot),
        angle: slot.angle,
        reach: slot.reach,
        order: index,
        unread: (count?.unread ?? 0) > 0,
        attention: needsAttention(count),
        hot: room.id === hot,
      };
    });

    if (overflow) {
      const slot = SLOTS[places[places.length - 1]];
      nodes.push({
        key: '+',
        kind: 'more',
        text: `+${String(sorted.length - shown.length)}`,
        tone: null,
        ...place(slot),
        angle: slot.angle,
        reach: slot.reach,
        order: nodes.length,
        unread: false,
        attention: false,
        hot: false,
      });
    }

    const free = SEAT_ORDER.find(index => !places.includes(index));
    if ((this.seat() || this.state() === 'lost') && free !== undefined) {
      const slot = SLOTS[free];
      const title = this.seatTitle().trim();
      nodes.push({
        key: 'seat',
        kind: 'seat',
        text: title ? roomMonogram(title) : '',
        tone: title ? this.seatTone() : null,
        ...place(slot),
        angle: slot.angle,
        reach: slot.reach,
        order: nodes.length,
        unread: false,
        attention: false,
        hot: false,
      });
    }

    return nodes;
  });

  protected setHot(id: string | null): void {
    this.hot.set(id);
  }
}
