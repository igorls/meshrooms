import { ComponentHarness } from '@angular/cdk/testing';

export class HistoryRailHarness extends ComponentHarness {
  static hostSelector = 'ol[mrHistoryRail]';

  async getEntryCount(): Promise<number> {
    return (await this.locatorForAll('li')()).length;
  }
}
