import { ComponentHarness } from '@angular/cdk/testing';

export class TimeAgoHarness extends ComponentHarness {
  static hostSelector = 'time[mrTimeAgo]';

  async getText(): Promise<string> {
    return (await (await this.host()).text()).trim();
  }

  async getDatetime(): Promise<string | null> {
    return (await this.host()).getAttribute('datetime');
  }
}
