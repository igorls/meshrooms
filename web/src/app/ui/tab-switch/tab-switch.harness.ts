import { TabsHarness } from '@angular/aria/tabs/testing';
import { ComponentHarness } from '@angular/cdk/testing';

export class TabSwitchHarness extends ComponentHarness {
  static hostSelector = 'mr-tab-switch';

  private readonly getTabs = this.locatorFor(TabsHarness);

  async getTabLabels(): Promise<string[]> {
    const tabs = await (await this.getTabs()).getTabs();
    return Promise.all(tabs.map(t => t.getTitle()));
  }

  async getSelectedLabel(): Promise<string | null> {
    const selected = await (await this.getTabs()).getSelectedTab();
    return selected ? selected.getTitle() : null;
  }

  async selectTab(title: string | RegExp): Promise<void> {
    await (await this.getTabs()).selectTab({ title });
  }
}
