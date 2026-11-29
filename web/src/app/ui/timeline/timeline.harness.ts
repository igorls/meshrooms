import { ComponentHarness, type TestElement } from '@angular/cdk/testing';

export class TimelineHarness extends ComponentHarness {
  static hostSelector = 'mr-timeline';

  async getScroller(): Promise<TestElement> {
    return this.locatorFor('section[role="log"]')();
  }

  async getMountedRowKeys(): Promise<string[]> {
    const items = await this.locatorForAll('.mr-timeline__item')();
    return Promise.all(
      items.map(async el => (await el.getAttribute('data-key')) ?? '')
    );
  }

  async getRow(key: string): Promise<TestElement | null> {
    return this.locatorForOptional(`[data-key="${key}"]`)();
  }

  async isBusy(): Promise<boolean> {
    const scroller = await this.getScroller();
    return (await scroller.getAttribute('aria-busy')) === 'true';
  }
}
