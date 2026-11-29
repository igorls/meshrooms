import { ToolbarHarness, ToolbarWidgetGroupHarness } from '@angular/aria/toolbar/testing';
import { ComponentHarness } from '@angular/cdk/testing';

export class SegmentedToggleHarness extends ComponentHarness {
  static hostSelector = 'mr-segmented-toggle';

  private readonly getToolbar = this.locatorFor(ToolbarHarness);
  private readonly getGroup = this.locatorFor(ToolbarWidgetGroupHarness);

  async getGroupLabel(): Promise<string | null> {
    return (await this.locatorFor('[role="group"]')()).getAttribute('aria-label');
  }

  async getOptionLabels(): Promise<string[]> {
    const widgets = await (await this.getGroup()).getWidgets();
    return Promise.all(widgets.map(w => w.getText()));
  }

  async selectByText(label: string): Promise<void> {
    const widgets = await (await this.getToolbar()).getWidgets({ text: label });
    const target = widgets.at(0);
    if (!target) throw new Error(`Segmented option "${label}" not found`);
    await target.click();
  }

  async getPressedLabel(): Promise<string | null> {
    const buttons = await this.locatorForAll('button[aria-pressed="true"]')();
    return buttons[0] ? (await buttons[0].text()).trim() : null;
  }
}
