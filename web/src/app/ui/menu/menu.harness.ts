import { ComponentHarness, TestElement } from '@angular/cdk/testing';
import { MenuHarness, MenuItemHarness } from '@angular/aria/menu/testing';

export class MrMenuHarness extends ComponentHarness {
  static hostSelector = 'body';

  async getTrigger(selector = 'button[mrMenuTrigger]'): Promise<TestElement> {
    return this.locatorFor(selector)();
  }

  async getMenu(): Promise<MenuHarness> {
    return this.locatorFor(MenuHarness)();
  }

  async getItems(): Promise<MenuItemHarness[]> {
    return this.locatorForAll(MenuItemHarness)();
  }
}
