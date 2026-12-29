import { Component, inject, input } from '@angular/core';
import { IdFactory } from '../../../ui/id-factory';

/** One group of a Room settings page: its heading, what it is about, and its controls. */
@Component({
  selector: 'section[mrSettingsGroup]',
  templateUrl: './settings-group.html',
  styleUrl: './settings-group.css',
  host: {
    class: 'mr-settings-group',
    '[attr.aria-labelledby]': 'headingId',
  },
})
export class SettingsGroup {
  readonly heading = input.required<string>();
  readonly hint = input<string | null>(null);

  protected readonly headingId = inject(IdFactory).next('mr-settings-group');
}
