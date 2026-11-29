import { ComponentHarness } from '@angular/cdk/testing';

export class WordGridHarness extends ComponentHarness {
  static hostSelector = 'mr-word-grid';

  async getWords(): Promise<string[]> {
    const els = await this.locatorForAll('.mr-word-grid__word')();
    return Promise.all(els.map(e => e.text()));
  }

  async getAriaLabel(): Promise<string | null> {
    return (await this.host()).getAttribute('aria-label');
  }
}
