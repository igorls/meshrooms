import { Service, inject } from '@angular/core';
import { RouterStateSnapshot, TitleStrategy } from '@angular/router';
import { TabTitle } from './tab-title';

@Service()
export class TabTitleStrategy extends TitleStrategy {
  private readonly tabTitle = inject(TabTitle);

  override updateTitle(snapshot: RouterStateSnapshot): void {
    const title = this.buildTitle(snapshot);
    this.tabTitle.setBaseTitle(title ?? null);
  }
}
