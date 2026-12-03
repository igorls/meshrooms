import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';
import { Button } from '../../ui/button/button';
import { Icon } from '../../ui/icon/icon';

export interface SetupStep {
  readonly status: 'done' | 'now' | 'todo';
  readonly label: string;
  /** What to do, and where: only the step that blocks carries one. */
  readonly note?: string;
}

/**
 * What stands between a linked machine and its first prompt, in the order it has to happen. The step that blocks is the
 * only one spelled out, since most of these are done on the other computer.
 */
@Component({
  selector: 'mr-machine-setup',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Button, Icon],
  templateUrl: './machine-setup.html',
  styleUrl: './machine-setup.css',
})
export class MachineSetup {
  readonly title = input.required<string>();
  readonly steps = input.required<readonly SetupStep[]>();
  readonly recheckLabel = input.required<string>();
  readonly busy = input<boolean>(false);

  /** The person did the step elsewhere and asks the page to look again. */
  readonly recheck = output();
}
