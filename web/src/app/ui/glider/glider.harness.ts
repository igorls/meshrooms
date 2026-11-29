import { ComponentHarness } from '@angular/cdk/testing';

export class GliderHarness extends ComponentHarness {
  static hostSelector = '[mrGlider]';

  async getIndex(): Promise<string | null> {
    return (await this.host()).getCssValue('--at');
  }

  async getCount(): Promise<string | null> {
    return (await this.host()).getCssValue('--count');
  }
}
