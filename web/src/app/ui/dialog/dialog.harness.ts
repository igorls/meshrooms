import { ComponentHarness } from '@angular/cdk/testing';

export class DialogHarness extends ComponentHarness {
  static hostSelector = 'dialog[mrDialog]';

  async isOpen(): Promise<boolean> {
    return (await this.host()).getProperty<boolean>('open');
  }

  async isModal(): Promise<boolean> {
    return (await this.host()).matchesSelector(':modal');
  }

  async getTitleText(): Promise<string> {
    const title = await this.locatorForOptional('.mr-dialog-title')();
    return title ? title.text() : '';
  }

  async getBodyText(): Promise<string> {
    const body = await this.locatorForOptional('.mr-dialog-body')();
    return body ? body.text() : '';
  }

  async getClasses(): Promise<string> {
    return (await (await this.host()).getAttribute('class')) ?? '';
  }

  async confirm(): Promise<void> {
    const btns = await this.locatorForAll('footer button')();
    const target = btns.at(-1);
    if (!target) throw new Error('Confirm button not found');
    await target.click();
  }

  async cancel(): Promise<void> {
    const btn = await this.locatorForOptional('footer button')();
    if (!btn) throw new Error('Cancel button not found');
    await btn.click();
  }
}
