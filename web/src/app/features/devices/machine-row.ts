import { ChangeDetectionStrategy, Component, computed, inject, input, output } from '@angular/core';
import { Icon } from '../../ui/icon/icon';
import { TimeAgo } from '../../ui/time-ago/time-ago';
import { DevicesCopy } from './devices-copy';
import { machineStateOf, type DeviceCardView } from './devices.model';

/**
 * One linked machine in the list: its name, where it stands in one phrase, and the one thing to do next. Everything
 * else about it waits on its own screen.
 */
@Component({
  selector: 'mr-machine-row',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, TimeAgo],
  templateUrl: './machine-row.html',
  styleUrl: './machine-row.css',
})
export class MachineRow {
  private readonly devicesCopy = inject(DevicesCopy);

  readonly machine = input.required<DeviceCardView>();
  /** This row's name travels to the machine's screen (and back): it holds the transition's name. */
  readonly morph = input<boolean>(false);

  readonly opened = output();

  protected readonly t = this.devicesCopy.text;
  protected readonly state = computed(() => machineStateOf(this.machine()));

  protected readonly name = computed(() => {
    const m = this.machine();
    return m.record.name || m.record.device;
  });

  protected readonly initial = computed(() => (Array.from(this.name().trim())[0] ?? '?').toUpperCase());

  protected readonly phrase = computed(() => {
    const copy = this.t().machines;
    switch (this.state()) {
      case 'ready':
        return copy.state.ready;
      case 'checking':
        return copy.state.checking;
      case 'offline':
        return copy.offline;
      case 'needsApproval':
        return copy.untrusted;
      case 'remoteOff':
        return copy.policyOff;
    }
  });

  protected readonly needsSetup = computed(() => {
    const state = this.state();
    return state === 'needsApproval' || state === 'remoteOff';
  });
}
