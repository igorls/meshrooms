import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output } from '@angular/core';
import { PAIRING_MAX_ROOMS } from '@domain/browser/pairing';
import { admittedListing, confirmDeviceLabel, deviceListing, waitingFor, type OpenRoomTrust } from '../../state/room/device-listing';
import { Button } from '../../ui/button/button';
import { CodeDisplay } from '../../ui/code-display/code-display';
import { Notice } from '../../ui/notice/notice';
import { RichSlot } from '../../ui/rich-text/rich-slot';
import { RichText } from '../../ui/rich-text/rich-text';
import { DesktopPairingCopy } from './desktop-pairing-copy';
import { DesktopPairingRun } from './desktop-pairing-run';
import type { DesktopLinker, RecentRoom } from './desktop-pairing.model';

export { DesktopPairingCopy } from './desktop-pairing-copy';
export { DesktopPairingRun } from './desktop-pairing-run';
export { DesktopRoomAdd } from './desktop-room-add';
export type {
  DesktopLinker,
  DesktopPairingRunState,
  DesktopRoomRow,
  DesktopRoomState,
  RecentRoom,
} from './desktop-pairing.model';
export { HistoryPairing } from './history-pairing';

@Component({
  selector: 'mr-desktop-pairing',
  changeDetection: ChangeDetectionStrategy.OnPush,
  providers: [DesktopPairingCopy, DesktopPairingRun],
  imports: [Button, CodeDisplay, Notice, RichText, RichSlot],
  templateUrl: './desktop-pairing.html',
  styleUrl: './desktop-pairing.css',
})
export class DesktopPairing {
  private readonly copy = inject(DesktopPairingCopy);
  private readonly service = inject(DesktopPairingRun);

  readonly rooms = input.required<readonly RecentRoom[]>();
  readonly name = input.required<string>();
  readonly device = input<string | undefined>(undefined);
  readonly linker = input<DesktopLinker | undefined>(undefined);
  /** The room open on this device, if the dialog opened in one: it shows when the app is listed there. */
  readonly openRoom = input<OpenRoomTrust | undefined>(undefined);

  readonly activeChange = output<boolean>();

  protected readonly text = this.copy.text;
  protected readonly run = this.service.run;
  protected readonly downloadUrl = this.service.downloadUrl;
  protected readonly windows = this.service.windows;
  private readonly confirmLabel = confirmDeviceLabel();

  /**
   * The rows as shown: a linked room says `joined` only once its roster lists the app; until then what the app waits
   * for (the host's device signing, the host confirming it by hand, or, for a room not open here, either).
   */
  protected readonly rows = computed(() => (this.run()?.rooms ?? []).map(row => {
    if (row.state === 'host') {
      // Waiting for the host to admit it: once the host did, what it waits for now, and `joined` once listed.
      const admitted = admittedListing(this.openRoom(), row.id, row.device);
      return !admitted ? row : { ...row, state: admitted === 'listed' ? 'joined' as const : admitted };
    }
    if (row.state !== 'joined') return row;
    const listing = row.byHand ? 'confirm' : deviceListing(this.openRoom(), row.id, row.device);
    return listing === 'listed' ? row : { ...row, state: listing };
  }));
  /** What the app still waits for where it is linked and not listed, naming the host's action as the members list does. */
  protected readonly waitingText = computed(() => {
    const waits = waitingFor(this.rows().map(row => row.state));
    return waits ? this.copy.format(this.text().listing[waits], { action: this.confirmLabel() }) : '';
  });

  protected readonly introText = computed(() => {
    const count = Math.min(this.rooms().length, PAIRING_MAX_ROOMS);
    return this.copy.plural(this.text().desktop.intro, count, { n: count });
  });

  protected readonly waiting = computed(() => {
    const current = this.run();
    if (!current || current.outcome) return false;
    return current.rooms.some(r => r.state !== 'joined' && r.state !== 'host');
  });

  constructor() {
    effect(() => {
      this.activeChange.emit(this.service.active());
    });
  }

  protected start(): void {
    void this.service.start({
      rooms: this.rooms(),
      name: this.name(),
      device: this.device(),
    });
  }

  protected showWords(): void {
    void this.service.showWords(this.linker());
  }

  protected confirm(): void {
    void this.service.confirm(this.linker());
  }

  protected cancel(): void {
    this.service.cancel(this.linker());
  }
}
