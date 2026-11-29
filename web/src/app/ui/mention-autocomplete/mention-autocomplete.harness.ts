import { ComponentHarness, type TestElement } from '@angular/cdk/testing';

export class MentionAutocompleteHarness extends ComponentHarness {
  static hostSelector = 'textarea[mrMentionAutocomplete]';

  async isExpanded(): Promise<boolean> {
    return (await (await this.host()).getAttribute('aria-expanded')) === 'true';
  }

  async getActiveDescendant(): Promise<string | null> {
    return (await this.host()).getAttribute('aria-activedescendant');
  }

  async typeText(value: string): Promise<void> {
    const el = await this.host();
    await el.focus();
    await el.setInputValue(value);
    await el.dispatchEvent('input');
  }
}

export class MentionListHarness extends ComponentHarness {
  static hostSelector = 'ul[mrMentionList]';

  async getOptionLabels(): Promise<string[]> {
    const items = await this.locatorForAll('.mr-mention-list__name')();
    return Promise.all(items.map(i => i.text()));
  }

  async getActiveIndex(): Promise<number> {
    const items = await this.locatorForAll('li[role="option"]')();
    for (let i = 0; i < items.length; i++) {
      if ((await items[i].getAttribute('aria-selected')) === 'true') {
        return i;
      }
    }
    return -1;
  }

  async getOptions(): Promise<TestElement[]> {
    return this.locatorForAll('li[role="option"]')();
  }
}
