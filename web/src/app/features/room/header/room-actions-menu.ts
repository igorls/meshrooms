import { DOCUMENT } from '@angular/common';
import { Component, computed, inject, input, output, viewChild } from '@angular/core';
import { joinLink } from '@domain/browser/desktop-join';
import { ENTRY_CONTEXT, linkProofOf } from '../../../boot/entry-context';
import { Copy } from '../../../platform/i18n/copy';
import { Button } from '../../../ui/button/button';
import { Icon } from '../../../ui/icon/icon';
import { MenuEntry } from '../../../ui/menu/menu-entry';
import { MenuOpener } from '../../../ui/menu/menu-opener';
import { MenuPanel } from '../../../ui/menu/menu-panel';
import { Popover } from '../../../ui/popover/popover';
import { Tooltip } from '../../../ui/tooltip/tooltip';

export type RoomMenuAction =
  | 'find'
  | 'invite'
  | 'phone'
  | 'work'
  | 'decisions'
  | 'tasks'
  | 'documents'
  | 'canvas'
  | 'details'
  | 'mesh'
  | 'desktop'
  | 'add-to-app';

@Component({
  selector: 'mr-room-actions-menu',
  imports: [Popover, Button, Icon, MenuOpener, MenuPanel, MenuEntry, Tooltip],
  templateUrl: './room-actions-menu.html',
  styleUrl: './room-actions-menu.css',
})
export class RoomActionsMenu {
  private readonly doc = inject(DOCUMENT);
  private readonly copy = inject(Copy);
  private readonly entry = inject(ENTRY_CONTEXT, { optional: true });
  protected readonly text = this.copy.select('room');

  protected readonly menuPanel = viewChild(MenuPanel<RoomMenuAction>);
  protected readonly menuTrigger = viewChild(MenuOpener<RoomMenuAction>);

  /** Wide layouts: the bar shows Find, Invite and the panels, so the menu lists only the rest. */
  readonly wide = input<boolean>(false);
  /** The phone's row of views already offers the panels: the menu keeps the actions (Find, Invite, the mesh, the app). */
  readonly views = input<boolean>(false);
  readonly roomId = input.required<string>();
  readonly isLocal = input<boolean>(false);
  readonly appPaired = input<boolean>(false);
  /** Whether the paired app is in this room: Open in desktop app if so, else Add to desktop app. */
  readonly appInRoom = input<boolean>(true);
  readonly addingToApp = input<boolean>(false);
  readonly agentsCount = input<number>(0);
  readonly openDecisions = input<number>(0);
  readonly openTasks = input<number>(0);
  readonly workOpen = input<boolean>(false);
  readonly decisionsOpen = input<boolean>(false);
  readonly tasksOpen = input<boolean>(false);
  /** Whether the room's shared documents are offered here (the data plane runs them). */
  readonly documentsAvailable = input<boolean>(false);
  readonly documentsOpen = input<boolean>(false);
  readonly canvasAvailable = input<boolean>(false);
  readonly canvasOpen = input<boolean>(false);
  readonly detailsOpen = input<boolean>(false);

  readonly actionPicked = output<RoomMenuAction>();

  /** The trigger names itself only: the counts it once summed (decisions + tasks) read as one unexplained number,
   *  so they stay beside Decisions and Tasks inside the menu. */
  protected readonly triggerAriaLabel = computed(() => this.text().header.roomActions);

  protected readonly appJoinHref = computed(() =>
    // The secret and pin of the link this page was opened from go to the app too (desktop-join.ts joinLink).
    joinLink(this.doc.location.origin, this.roomId(), linkProofOf(this.entry, this.roomId()))
  );

  protected onPicked(action: unknown): void {
    this.menuTrigger()?.close();
    if (
      action === 'find' ||
      action === 'invite' ||
      action === 'phone' ||
      action === 'work' ||
      action === 'decisions' ||
      action === 'tasks' ||
      action === 'documents' ||
      action === 'canvas' ||
      action === 'details' ||
      action === 'mesh' ||
      action === 'desktop' ||
      action === 'add-to-app'
    ) {
      this.actionPicked.emit(action);
    }
  }

  protected close(): void {
    this.menuTrigger()?.close();
  }
}
