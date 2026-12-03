import { Component, input, output } from '@angular/core';
import { Icon } from '../../../ui/icon/icon';
import type { AttentionChipView } from './needs-you.model';
import { Tooltip } from '../../../ui/tooltip/tooltip';

@Component({
  selector: 'mr-attention-chip',
  imports: [Icon, Tooltip],
  templateUrl: './attention-chip.html',
  styleUrl: './attention-chip.css',
  host: {
    class: 'mr-attention-chip',
    '[class.is-message]': 'chip().kind === "message"',
  },
})
export class AttentionChip {
  readonly chip = input.required<AttentionChipView>();
  readonly activate = output();
}
