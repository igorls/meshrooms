import { ComponentHarness } from '@angular/cdk/testing';

export class SkeletonHarness extends ComponentHarness {
  static hostSelector = 'mr-skeleton';

  async isBusy(): Promise<boolean> {
    return (await (await this.host()).getAttribute('aria-busy')) === 'true';
  }

  async getRowCount(): Promise<number> {
    return (await this.locatorForAll('.mr-skeleton__row')()).length;
  }

  async getMinHeight(): Promise<string | null> {
    return (await this.host()).getCssValue('min-block-size');
  }
}
