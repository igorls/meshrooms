import { Component, inject, input, output, viewChild } from '@angular/core';
import { Copy } from '../../../platform/i18n/copy';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { MenuEntry } from '../../../ui/menu/menu-entry';
import { MenuOpener } from '../../../ui/menu/menu-opener';
import { MenuPanel } from '../../../ui/menu/menu-panel';
import { Popover } from '../../../ui/popover/popover';
import { Tooltip } from '../../../ui/tooltip/tooltip';

export type ComposeMenuAction = 'attach' | 'direct' | 'decide';

@Component({
  selector: 'mr-compose-menu',
  imports: [Popover, Button, Icon, MenuOpener, MenuPanel, MenuEntry, Tooltip],
  templateUrl: './compose-menu.html',
  styleUrl: './compose-menu.css',
})
export class ComposeMenu {
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('room');

  protected readonly menuPanel = viewChild(MenuPanel<ComposeMenuAction>);
  protected readonly menuTrigger = viewChild(MenuOpener<ComposeMenuAction>);

  readonly deciding = input<boolean>(false);
  readonly disabled = input<boolean>(false);
  /** Offers Send directly: this page connects to peers itself. */
  readonly canDirect = input<boolean>(false);

  readonly attach = output();
  readonly sendDirect = output();
  readonly toggleDecide = output();

  protected onPicked(action: unknown): void {
    this.menuTrigger()?.close();
    if (action === 'attach') {
      this.attach.emit();
    } else if (action === 'direct') {
      this.sendDirect.emit();
    } else if (action === 'decide') {
      this.toggleDecide.emit();
    }
  }
}
