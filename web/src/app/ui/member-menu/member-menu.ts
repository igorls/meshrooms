import { CdkConnectedOverlay, type ConnectedPosition } from '@angular/cdk/overlay';
import { Component, ElementRef, computed, input, output, viewChild } from '@angular/core';
import { Button } from '../button/button';
import { Icon } from '../icon/icon';
import { MenuEntry } from '../menu/menu-entry';
import { MenuOpener } from '../menu/menu-opener';
import { MenuPanel } from '../menu/menu-panel';
import type { MemberMenuAction, MemberMenuTarget } from './member-menu.model';

const MENU_POSITIONS: ConnectedPosition[] = [
  { originX: 'end', originY: 'bottom', overlayX: 'end', overlayY: 'top', offsetY: 4 },
  { originX: 'end', originY: 'top', overlayX: 'end', overlayY: 'bottom', offsetY: -4 },
];

@Component({
  selector: 'mr-member-menu',
  imports: [CdkConnectedOverlay, Button, Icon, MenuOpener, MenuPanel, MenuEntry],
  templateUrl: './member-menu.html',
  styleUrl: './member-menu.css',
  host: {
    class: 'mr-member-menu',
  },
})
export class MemberMenu {
  readonly member = input.required<MemberMenuTarget>();
  readonly actions = input.required<readonly MemberMenuAction[]>();
  readonly actionAriaLabel = input<string | null>(null);
  readonly disabled = input<boolean>(false);

  readonly chose = output<string>();

  protected readonly positions = MENU_POSITIONS;
  private readonly triggerBtn = viewChild.required<ElementRef<HTMLButtonElement>>('triggerBtn');
  protected readonly panel = viewChild(MenuPanel<string>);

  protected readonly ariaLabel = computed(
    () => this.actionAriaLabel() ?? `Actions for ${this.member().name}`
  );

  focusTrigger(): void {
    this.triggerBtn().nativeElement.focus({ preventScroll: true });
  }

  protected onPicked(value: unknown): void {
    if (typeof value === 'string') {
      this.chose.emit(value);
    }
  }
}
