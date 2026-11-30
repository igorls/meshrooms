import { ChangeDetectionStrategy, Component, computed, effect, inject, input, output } from '@angular/core';
import { PAIRING_MAX_ROOMS } from '@domain/browser/pairing';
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

  readonly activeChange = output<boolean>();

  protected readonly text = this.copy.text;
  protected readonly run = this.service.run;
  protected readonly downloadUrl = this.service.downloadUrl;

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

  protected confirm(): void {
    void this.service.confirm(this.linker());
  }

  protected cancel(): void {
    this.service.cancel();
  }
}
