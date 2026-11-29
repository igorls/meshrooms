import { ComponentHarness } from '@angular/cdk/testing';

export class CountdownHarness extends ComponentHarness {
  static hostSelector = 'time[mrCountdown]';

  async getText(): Promise<string> {
    return (await (await this.host()).text()).trim();
  }

  async isLow(): Promise<boolean> {
    return (await this.host()).hasClass('is-low');
  }

  async getDatetime(): Promise<string | null> {
    return (await this.host()).getAttribute('datetime');
  }
}
