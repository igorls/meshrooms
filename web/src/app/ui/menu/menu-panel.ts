import { Menu } from '@angular/aria/menu';
import { Component, inject } from '@angular/core';

@Component({
  selector: 'div[mrMenu]',
  exportAs: 'mrMenu',
  template: `<ng-content />`,
  styleUrl: './menu-panel.css',
  hostDirectives: [
    {
      directive: Menu,
      inputs: ['disabled', 'wrap'],
      outputs: ['itemSelected: picked'],
    },
  ],
  host: {
    class: 'mr-menu-panel mr-popover-surface',
  },
})
export class MenuPanel<T = unknown> {
  readonly ariaMenu = inject<Menu<T>>(Menu);
}
