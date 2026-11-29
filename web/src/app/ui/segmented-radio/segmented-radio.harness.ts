import { ComponentHarness } from '@angular/cdk/testing';

export class SegmentedRadioHarness extends ComponentHarness {
  static hostSelector = 'mr-segmented-radio';

  async getGroupLabel(): Promise<string | null> {
    return (await this.locatorFor('[role="radiogroup"]')()).getAttribute('aria-label');
  }

  async getSelectedLabel(): Promise<string | null> {
    const el = await this.locatorForOptional('.mr-segmented-radio__option.is-checked')();
    return el ? (await el.text()).trim() : null;
  }

  async selectByText(label: string): Promise<void> {
    const options = await this.locatorForAll('.mr-segmented-radio__option')();
    for (const opt of options) {
      if ((await opt.text()).trim() === label) {
        await opt.click();
        return;
      }
    }
    throw new Error(`Radio option "${label}" not found`);
  }
}
