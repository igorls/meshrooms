import { CdkConnectedOverlay } from '@angular/cdk/overlay';
import { Component, inject, input, output, viewChild } from '@angular/core';
import { Copy } from '../../../platform/i18n/copy';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { MenuEntry } from '../../../ui/menu/menu-entry';
import { MenuOpener } from '../../../ui/menu/menu-opener';
import { MenuPanel } from '../../../ui/menu/menu-panel';

export type ComposeMenuAction = 'attach' | 'decide';

@Component({
  selector: 'mr-compose-menu',
  imports: [CdkConnectedOverlay, Button, Icon, MenuOpener, MenuPanel, MenuEntry],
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

  readonly attach = output();
  readonly toggleDecide = output();

  protected onPicked(action: unknown): void {
    this.menuTrigger()?.close();
    if (action === 'attach') {
      this.attach.emit();
    } else if (action === 'decide') {
      this.toggleDecide.emit();
    }
  }
}
