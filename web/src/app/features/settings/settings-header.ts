import { Component, inject, input, output } from '@angular/core';
import { Copy } from '../../platform/i18n/copy';
import { Button } from '../../ui/button/button';
import type { IconName } from '../../ui/icon/icons';
import { Icon } from '../../ui/icon/icon';

// A single path for the strands, drawn once for all settings dialogs.
const STRANDS = Array.from({ length: 36 }, (_, i) => {
  const t = i / 35;
  return [
    'M0', 133 - 98 * t, 'C48', 151 - 142 * t, 66, 10 + 111 * t,
    '137 69 C185', 109 - 91 * t, 208, 104 - 136 * t, 262, 143 - 102 * t,
  ].join(' ');
}).join(' ');

/** Shared Signal artwork and close control. Account projects its identity in place of the description. */
@Component({
  selector: 'mr-settings-header',
  imports: [Button, Icon],
  templateUrl: './settings-header.html',
  styleUrl: './settings-header.css',
})
export class SettingsHeader {
  readonly title = input.required<string>();
  readonly icon = input.required<IconName>();
  readonly description = input<string>();
  readonly tone = input<'neutral' | 'positive' | 'warning'>('neutral');
  readonly closeRequested = output();
  protected readonly common = inject(Copy).select('common');
  protected readonly strands = STRANDS;
}
