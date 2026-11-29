import { CdkOverlayOrigin } from '@angular/cdk/overlay';
import { MenuTrigger } from '@angular/aria/menu';
import { Directive, inject } from '@angular/core';

@Directive({
  selector: 'button[mrMenuTrigger]',
  exportAs: 'mrMenuTrigger',
  hostDirectives: [
    {
      directive: MenuTrigger,
      inputs: ['menu', 'disabled'],
    },
    CdkOverlayOrigin,
  ],
})
export class MenuOpener<T = unknown> {
  private readonly trigger = inject<MenuTrigger<T>>(MenuTrigger);
  readonly origin = inject(CdkOverlayOrigin);

  readonly expanded = this.trigger.expanded;

  open(): void {
    this.trigger.open();
  }

  close(): void {
    this.trigger.close();
  }
}
