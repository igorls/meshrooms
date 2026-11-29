import { ComponentHarness } from '@angular/cdk/testing';
import { ButtonHarness } from '../button/button.harness';

export class SidePanelHarness extends ComponentHarness {
  static hostSelector = 'aside[mrSidePanel]';

  async getHeadingText(): Promise<string> {
    return (await (await this.locatorFor('.mr-side-panel__heading')()).text()).trim();
  }

  async isOpen(): Promise<boolean> {
    return (await (await this.host()).getAttribute('hidden')) === null;
  }

  async close(): Promise<void> {
    const closeBtn = await this.locatorFor(ButtonHarness.with({ selector: 'button[mrButton]' }))();
    await closeBtn.click();
  }
}
