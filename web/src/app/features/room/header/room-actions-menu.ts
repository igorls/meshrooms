import { DOCUMENT } from '@angular/common';
import { CdkConnectedOverlay } from '@angular/cdk/overlay';
import { Component, computed, inject, input, output, viewChild } from '@angular/core';
import { joinLink } from '@domain/browser/desktop-join';
import { Copy } from '../../../platform/i18n/copy';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { MenuEntry } from '../../../ui/menu/menu-entry';
import { MenuOpener } from '../../../ui/menu/menu-opener';
import { MenuPanel } from '../../../ui/menu/menu-panel';

export type RoomMenuAction =
  | 'invite'
  | 'phone'
  | 'work'
  | 'decisions'
  | 'tasks'
  | 'details'
  | 'mesh'
  | 'desktop';

@Component({
  selector: 'mr-room-actions-menu',
  imports: [CdkConnectedOverlay, Button, Icon, MenuOpener, MenuPanel, MenuEntry],
  templateUrl: './room-actions-menu.html',
  styleUrl: './room-actions-menu.css',
})
export class RoomActionsMenu {
  private readonly doc = inject(DOCUMENT);
  private readonly copy = inject(Copy);
  protected readonly text = this.copy.select('room');

  protected readonly menuPanel = viewChild(MenuPanel<RoomMenuAction>);
  protected readonly menuTrigger = viewChild(MenuOpener<RoomMenuAction>);

  readonly roomId = input.required<string>();
  readonly isLocal = input<boolean>(false);
  readonly appPaired = input<boolean>(false);
  readonly desktopPairingActive = input<boolean>(false);
  readonly agentsCount = input<number>(0);
  readonly openDecisions = input<number>(0);
  readonly openTasks = input<number>(0);
  readonly workOpen = input<boolean>(false);
  readonly decisionsOpen = input<boolean>(false);
  readonly tasksOpen = input<boolean>(false);
  readonly detailsOpen = input<boolean>(false);

  readonly actionPicked = output<RoomMenuAction>();

  protected readonly totalBadgeCount = computed(
    () => this.openDecisions() + this.openTasks()
  );

  protected readonly triggerAriaLabel = computed(() => {
    const label = this.text().header.roomActions;
    const count = this.totalBadgeCount();
    return count > 0 ? `${label} ${String(count)}` : label;
  });

  protected readonly appJoinHref = computed(() =>
    joinLink(this.doc.location.origin, this.roomId())
  );

  protected onPicked(action: unknown): void {
    this.menuTrigger()?.close();
    if (
      action === 'invite' ||
      action === 'phone' ||
      action === 'work' ||
      action === 'decisions' ||
      action === 'tasks' ||
      action === 'details' ||
      action === 'mesh' ||
      action === 'desktop'
    ) {
      this.actionPicked.emit(action);
    }
  }

  protected close(): void {
    this.menuTrigger()?.close();
  }
}
