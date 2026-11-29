import { ComponentHarness } from '@angular/cdk/testing';

export class FactsHarness extends ComponentHarness {
  static hostSelector = 'dl[mrFacts]';

  async getTerms(): Promise<string[]> {
    const dts = await this.locatorForAll('dt')();
    return Promise.all(dts.map(dt => dt.text()));
  }

  async getValues(): Promise<string[]> {
    const dds = await this.locatorForAll('dd')();
    return Promise.all(dds.map(dd => dd.text()));
  }
}
