import { ComponentHarness } from '@angular/cdk/testing';

export class NoticeHarness extends ComponentHarness {
  static hostSelector = '[mrNotice]';

  async getText(): Promise<string> {
    return (await this.locatorFor('.mr-notice__body')()).text();
  }

  async getRole(): Promise<string | null> {
    return (await this.host()).getAttribute('role');
  }
}
