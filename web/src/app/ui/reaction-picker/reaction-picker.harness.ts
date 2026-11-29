import { ListboxHarness } from '@angular/aria/listbox/testing';
import { ComponentHarness, type TestElement } from '@angular/cdk/testing';

export class ReactionPickerHarness extends ComponentHarness {
  static hostSelector = 'mr-reaction-picker';

  async getTrigger(): Promise<TestElement> {
    return this.locatorFor('button.mr-reaction-picker__trigger')();
  }

  async isOpen(): Promise<boolean> {
    return (await (await this.getTrigger()).getAttribute('aria-expanded')) === 'true';
  }

  async open(): Promise<void> {
    if (!(await this.isOpen())) {
      await (await this.getTrigger()).click();
    }
  }

  async getListbox(): Promise<ListboxHarness> {
    return this.locatorFor(ListboxHarness)();
  }

  async getEmojiOptions(): Promise<string[]> {
    const lb = await this.getListbox();
    const opts = await lb.getOptions();
    return Promise.all(opts.map(async o => (await o.getText()).trim()));
  }

  async pickEmoji(emoji: string): Promise<void> {
    await this.open();
    const lb = await this.getListbox();
    const opts = await lb.getOptions();
    for (const o of opts) {
      if ((await o.getText()).trim() === emoji) {
        await o.click();
        return;
      }
    }
    throw new Error(`Reaction emoji "${emoji}" not found`);
  }
}
