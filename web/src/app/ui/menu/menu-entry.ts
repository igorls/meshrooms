import { MenuItem } from '@angular/aria/menu';
import { Component, inject } from '@angular/core';

@Component({
  selector: 'button[mrMenuItem]',
  template: `<ng-content />`,
  styleUrl: './menu-entry.css',
  hostDirectives: [
    {
      directive: MenuItem,
      inputs: ['value', 'disabled', 'role'],
    },
  ],
  host: {
    type: 'button',
    class: 'mr-menu-entry',
    '[class.mr-menu-entry--active]': 'item.active()',
  },
})
export class MenuEntry<T = unknown> {
  protected readonly item = inject<MenuItem<T>>(MenuItem);
}
