import { MenuHarness, MenuItemHarness } from '@angular/aria/menu/testing';
import { ComponentHarness, type TestElement } from '@angular/cdk/testing';

export class MemberMenuHarness extends ComponentHarness {
  static hostSelector = 'mr-member-menu';

  async getTrigger(): Promise<TestElement> {
    return this.locatorFor('button[mrMenuTrigger]')();
  }

  async isExpanded(): Promise<boolean> {
    return (await (await this.getTrigger()).getAttribute('aria-expanded')) === 'true';
  }

  async open(): Promise<void> {
    if (!(await this.isExpanded())) {
      await (await this.getTrigger()).click();
    }
  }

  async getMenu(): Promise<MenuHarness> {
    return this.locatorFor(MenuHarness)();
  }

  async getItems(): Promise<MenuItemHarness[]> {
    return this.locatorForAll(MenuItemHarness)();
  }

  async pickById(id: string): Promise<void> {
    await this.open();
    const items = await this.locatorForAll('button[mrMenuItem]')();
    for (const item of items) {
      if ((await item.getProperty<string>('value')) === id) {
        await item.click();
        return;
      }
    }
    throw new Error(`Action "${id}" not found`);
  }
}
