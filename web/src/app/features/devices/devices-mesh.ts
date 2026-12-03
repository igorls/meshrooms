import { ChangeDetectionStrategy, Component, Directive, computed, input } from '@angular/core';
import { Icon } from '../../ui/icon/icon';

export interface MeshMachine {
  readonly id: string;
  readonly name: string;
  readonly online: boolean;
  /** The machine whose session is open in the pane. */
  readonly selected: boolean;
  /** A remote turn is running on it. */
  readonly working: boolean;
}

export type MeshConnection = 'ready' | 'connecting' | 'closed';

interface MeshSlot {
  readonly key: string;
  readonly kind: 'machine' | 'more' | 'seat';
  readonly index: number;
  readonly text: string;
  readonly label: string;
  readonly x: number;
  readonly y: number;
  readonly path: string;
  readonly state: string;
}

const MAX_SLOTS = 5;
const HUB_X = 36;
const HUB_Y = 74;
const REACH = 216;
const NODE_HALF = 14;

const initialOf = (name: string): string => (Array.from(name.trim())[0] ?? '?').toUpperCase();

/** Puts one drawn piece of the mesh at its place, and gives it its turn in the entrance. */
@Directive({
  selector: '[mrMeshPlace]',
  host: {
    '[style.--i]': 'turn()',
    '[style.inset-inline-start.px]': 'x()',
    '[style.inset-block-start.px]': 'y()',
    '[style.max-inline-size.px]': 'room()',
  },
})
export class MeshPlace {
  readonly turn = input.required<number>({ alias: 'mrMeshPlace' });
  readonly x = input<number | null>(null);
  readonly y = input<number | null>(null);
  readonly room = input<number | null>(null);
}

/**
 * The control mesh in the devices masthead: this browser at the hub, and a line out to every linked
 * machine. A line carries what the page says in words below it: presence flows in from an online machine, prompts flow
 * out to one that is working, an offline machine's line is broken, and a machine waiting to be controlled is an open
 * seat. Decorative, so it is hidden from assistive tech. Geometry is fixed and drawn left to right in every language.
 */
@Component({
  selector: 'mr-devices-mesh',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, MeshPlace],
  templateUrl: './devices-mesh.html',
  styleUrl: './devices-mesh.css',
  host: {
    'aria-hidden': 'true',
    '[attr.data-connection]': 'connection()',
  },
})
export class DevicesMesh {
  readonly machines = input<readonly MeshMachine[]>([]);
  /** Machines offering control that are not linked yet: drawn as one open seat. */
  readonly offers = input<number>(0);
  readonly connection = input<MeshConnection>('closed');
  /** The machine under the pointer in the list below. */
  readonly focusId = input<string | null>(null);

  protected readonly slots = computed<readonly MeshSlot[]>(() => {
    const all = this.machines();
    const wantsSeat = this.offers() > 0 || all.length === 0;
    const room = MAX_SLOTS - (wantsSeat ? 1 : 0);
    const shown = all.slice(0, all.length > room ? room - 1 : room);
    const more = all.length - shown.length;
    const focus = this.focusId();

    const drafts: Omit<MeshSlot, 'index' | 'x' | 'y' | 'path'>[] = shown.map(machine => ({
      key: machine.id,
      kind: 'machine',
      text: initialOf(machine.name),
      label: machine.name,
      state: [
        machine.online ? 'is-online' : 'is-offline',
        machine.selected ? 'is-selected' : '',
        machine.working ? 'is-working' : '',
        focus === machine.id ? 'is-focus' : '',
      ]
        .filter(Boolean)
        .join(' '),
    }));
    if (more > 0) {
      drafts.push({ key: '+', kind: 'more', text: `+${String(more)}`, label: '', state: 'is-offline is-more' });
    }
    if (wantsSeat) {
      drafts.push({
        key: 'seat',
        kind: 'seat',
        text: '',
        label: '',
        state: this.offers() > 0 ? 'is-seat is-offered' : 'is-seat',
      });
    }

    const count = drafts.length;
    const step = count <= 3 ? 40 : 28;
    return drafts.map((draft, index) => {
      const y = HUB_Y + (index - (count - 1) / 2) * step;
      const dy = y - HUB_Y;
      const x = Math.round(HUB_X + Math.sqrt(REACH * REACH - dy * dy));
      const end = x - NODE_HALF - 3;
      return {
        ...draft,
        index,
        x,
        y,
        path: `M58 ${String(HUB_Y)} C 132 ${String(HUB_Y)}, 152 ${String(y)}, ${String(end)} ${String(y)}`,
      };
    });
  });
}
